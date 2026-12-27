import { expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { createDb, closeDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { organizations, sites, knowledgeSources, knowledgeDocuments, knowledgeChunks, knowledgeSyncJobs } from "../src/db/schema.js";
import { retrieveKnowledge, currentPublicChunk } from "../src/lib/knowledge/retrieval.js";
import { chunkDocument, extractHtml } from "../src/lib/knowledge/extract.js";
import { enqueueSync, processKnowledgeJob } from "../src/lib/knowledge/jobs.js";
import { project, domains, questions } from "./fixtures/knowledge-context/dataset.js";

const signal = new AbortController().signal;
const now = new Date();
const scope = { orgId: "org", siteId: "site" };
async function fixture() {
  const db = createDb("file::memory:");
  await runMigrations(db);
  for (const s of [scope, {orgId:"other",siteId:"other-site"}]) {
    await db.insert(organizations).values({id:s.orgId,name:s.orgId});
    await db.insert(sites).values({id:s.siteId,orgId:s.orgId,publicId:s.siteId,name:s.siteId});
  }
  return db;
}
it("preserves hierarchy, ordered/nested list and table structure without leaking hidden content", () => {
  const out = extractHtml('<article><h1>Inventory</h1><h2>Receiving</h2><h3>Procedure</h3><ol start="4"><li><p>Open receipt.</p></li><li value="8">Check goods.<ul><li>Verify lot.</li></ul></li><li>Review.</li></ol><table><tr><th>State</th><th>Outcome</th></tr><tr><td>Blocked</td><td>Escalate</td></tr></table><div hidden>secret</div></article>',"Fixture");
  expect(out.sections[0].heading).toBe("Receiving › Procedure");
  const [chunk] = chunkDocument({...out,key:"fixture",url:null});
  for (const text of ["4. Open receipt.", "8. Check goods.", "- Verify lot.", "9. Review.", "State | Outcome", "Blocked | Escalate"]) expect(chunk.content).toContain(text);
  expect(chunk.content).not.toContain("secret");
  expect(questions).toHaveLength(500);
  expect(new Set(questions.map(q=>q.id)).size).toBe(500);
  expect(domains.every(domain=>project(domain).articles.length===20)).toBe(true);
});
it("indexes permitted revisions only at retrieval, updates and deletes FTS entries atomically", async () => {
  const db=await fixture();
  try {
    const sources = [
      {...scope,id:"public",visibility:"public" as const,excludedKeys:["excluded"]},
      {...scope,id:"private",visibility:"private" as const,excludedKeys:[]},
      {orgId:"other",siteId:"other-site",id:"other",visibility:"public" as const,excludedKeys:[]},
    ];
    await db.insert(knowledgeSources).values(sources.map(s=>({...s,name:s.id,type:"manual",config:{},activeRevision:"new",createdAt:now,updatedAt:now})));
    const rows = [
      ["current","public","new","current"],["retired","public","old","current"],["excluded","public","new","excluded"],
      ["private-doc","private","new","private"],["other-doc","other","new","other"],["conflicting","public","new","conflicting"],
    ];
    await db.insert(knowledgeDocuments).values(rows.map(([id,sourceId,revision,key])=>({id,sourceId,revision,key,title:"Approval threshold",contentHash:id,createdAt:now})));
    await db.insert(knowledgeChunks).values(rows.map(([id])=>({id:id+"-chunk",documentId:id,position:0,heading:"Procurement",content:id==="conflicting"?"Approval threshold is 500 units.":"Approval threshold is 100 units."})));
    const query = { ...scope, question:"approval threshold", topK:5, publicOnly:true };
    const first=await retrieveKnowledge(db,null,query);
    expect(new Set(first.matches.map(m=>m.documentId))).toEqual(new Set(["current","conflicting"]));
    for (const id of ["retired","excluded","private-doc","other-doc"]) expect(await currentPublicChunk(db,scope,id+"-chunk")).toBe(false);
    await db.update(knowledgeChunks).set({content:"Receiving reconciliation"}).where(eq(knowledgeChunks.id,"current-chunk"));
    expect((await retrieveKnowledge(db,null,{...query,question:"reconciliation"})).matches.map(m=>m.documentId)).toEqual(["current"]);
    await db.update(knowledgeDocuments).set({title:"Receiving reconciliation"}).where(eq(knowledgeDocuments.id,"current"));
    await db.delete(knowledgeDocuments).where(eq(knowledgeDocuments.id,"current"));
    expect((await retrieveKnowledge(db,null,{...query,question:"reconciliation"})).matches).toEqual([]);
    expect((await db.all<{count:number}>(sql`SELECT count(*) AS count FROM knowledge_chunk_fts`))[0].count).toBe(5);
  } finally {await closeDb(db);}
});
it("runs the actual sync pipeline with bounded concurrent fixture crawling and reuses unchanged embeddings", async () => {
  const db=await fixture();
  try {
    const host="https://erp.example.com", {articles}=project("erp");
    const source="crawler";
    await db.insert(knowledgeSources).values({...scope,id:source,name:"ERP",type:"website",visibility:"public",config:{url:host+"/docs/"+articles[0].id,includePaths:["/docs"],pageLimit:20},createdAt:now,updatedAt:now});
    let concurrent=0, peak=0;
    const fetcher: import("../src/lib/knowledge/http.js").KnowledgeFetch=async url=>{
      concurrent++; peak=Math.max(concurrent,peak);
      await new Promise(resolve=>setTimeout(resolve,5)); concurrent--;
      if(url.pathname==="/sitemap.xml") return {url,status:200,type:"application/xml",body:Buffer.from("<urlset>"+articles.map(a=>"<url><loc>"+host+"/docs/"+a.id+"</loc></url>").join("")+"</urlset>")};
      const article=articles.find(a=>url.pathname==="/docs/"+a.id);
      return {url,status:article?200:404,type:"text/html",body:Buffer.from(article?.html??"")};
    };
    const embed=vi.fn(async (texts:string[])=>({vectors:texts.map(()=>[1,0,0]),tokens:texts.length}));
    const embedder={key:"fixture",dimensions:3,embed};
    await enqueueSync(db,source);
    expect(await processKnowledgeJob(db,embedder,signal,fetcher)).toBe(true);
    expect(peak).toBeGreaterThan(1); expect(peak).toBeLessThanOrEqual(4);
    expect(await db.select().from(knowledgeDocuments)).toHaveLength(20);
    expect((await db.select().from(knowledgeSyncJobs))[0].status).toBe("succeeded");
    const old=(await retrieveKnowledge(db,null,{...scope,question:"purchase order",topK:5,publicOnly:true})).matches[0];
    expect(old).toBeDefined();
    embed.mockClear();
    await enqueueSync(db,source);
    expect(await processKnowledgeJob(db,embedder,signal,fetcher)).toBe(true);
    expect(embed).not.toHaveBeenCalled();
    expect(await currentPublicChunk(db,scope,old.chunkId)).toBe(false);
    expect(await db.select().from(knowledgeDocuments)).toHaveLength(20);
    const counts=await db.all<{indexed:number;chunks:number}>(sql`SELECT (SELECT count(*) FROM knowledge_chunk_fts) AS indexed,(SELECT count(*) FROM knowledge_chunks) AS chunks`);
    expect(counts[0].indexed).toBe(counts[0].chunks);
  } finally {await closeDb(db);}
});

it("backfills an existing pre-index database and retains public scope", async () => {
  const { mkdtempSync, cpSync, readFileSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { migrate } = await import("drizzle-orm/libsql/migrator");
  const folder = mkdtempSync(join(tmpdir(),"geo-fts-migration-"));
  const db=createDb("file::memory:");
  try {
    cpSync(fileURLToPath(new URL("../drizzle",import.meta.url)),folder,{recursive:true});
    const journal=join(folder,"meta","_journal.json");
    const meta=JSON.parse(readFileSync(journal,"utf8")); meta.entries=meta.entries.filter((item:{idx:number})=>item.idx<55);
    writeFileSync(journal,JSON.stringify(meta));
    await db.run(sql`PRAGMA foreign_keys = OFF`);
    await migrate(db,{migrationsFolder:folder});
    await db.run(sql`PRAGMA foreign_keys = ON`);
    await db.insert(organizations).values({id:scope.orgId,name:"Fixture"});
    await db.insert(sites).values({id:scope.siteId,orgId:scope.orgId,name:"Fixture",publicId:scope.siteId});
    await db.insert(knowledgeSources).values({...scope,id:"legacy",name:"Legacy",type:"manual",config:{},activeRevision:"current",visibility:"public",createdAt:now,updatedAt:now});
    await db.insert(knowledgeDocuments).values({id:"legacy-doc",sourceId:"legacy",revision:"current",key:"old",title:"Legacy shipment",contentHash:"fixture",createdAt:now});
    await db.insert(knowledgeChunks).values({id:"legacy-chunk",documentId:"legacy-doc",position:0,content:"Shipping reference is visible."});
    await runMigrations(db);
    expect((await retrieveKnowledge(db,null,{...scope,question:"shipping reference",publicOnly:true,topK:5})).matches[0].chunkId).toBe("legacy-chunk");
  } finally {await closeDb(db);rmSync(folder,{recursive:true,force:true});}
});
