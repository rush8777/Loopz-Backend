import { performance } from "node:perf_hooks";
import { createDb, closeDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { organizations, sites, knowledgeSources, knowledgeDocuments, knowledgeChunks } from "../src/db/schema.js";
import { chunkDocument, documentHash, extractHtml } from "../src/lib/knowledge/extract.js";
import { readSource } from "../src/lib/knowledge/sources.js";
import { sourceInput } from "../src/lib/knowledge/contracts.js";
import { retrieveKnowledge } from "../src/lib/knowledge/retrieval.js";
import { createKnowledgeEmbedder, type KnowledgeEmbedder } from "../src/lib/knowledge/embeddings.js";
import { domains, project, questions } from "../tests/fixtures/knowledge-context/dataset.js";
import { createHash } from "node:crypto";
import { OpenAiProvider } from "../src/lib/ai/providers/openai.js";
import { answerFromKnowledge } from "../src/lib/geoAgent/answer.js";
import { geoAgentConfig } from "../src/lib/geoAgent/config.js";
import { agentTools } from "../src/lib/geoAgent/agent/tools.js";

const mode = process.argv.includes("--live") ? "live" : process.argv.includes("--synthetic") ? "synthetic" : "lexical";
const sizes = (process.env.KNOWLEDGE_EVAL_SIZES ?? "100,1000,10000,50000").split(",").map(Number);
const liveAgent = process.argv.includes("--live-agent");
if (liveAgent && mode !== "live") throw Error("--live-agent requires --live and explicit live opt-in");
if (sizes.some((n,i)=>!Number.isSafeInteger(n)||n<100||n>50000||(i>0&&n<sizes[i-1]))) throw Error("Sizes must be ascending integers between 100 and 50000");
const agentLimit = Number(process.env.KNOWLEDGE_LIVE_AGENT_LIMIT ?? "20");
if (liveAgent && (!Number.isSafeInteger(agentLimit)||agentLimit<1||agentLimit>500)) throw Error("Agent limit must be 1–500");
if (mode === "live" && process.env.KNOWLEDGE_LIVE_EVAL !== "true") throw Error("Explicitly set KNOWLEDGE_LIVE_EVAL=true for paid embedding requests");
let calls = 0, embeddingTokens = 0;
const synthetic: KnowledgeEmbedder = { key: "synthetic-hash-128", dimensions: 128, async embed(texts) {
  return { tokens: 0, vectors: texts.map(text => {
    const v = Array(128).fill(0); for (const token of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
      const hash = createHash("sha256").update(token).digest(); v[hash[0] % v.length] += hash[1] % 2 ? 1 : -1;
    } return v.some(Boolean) ? v : [1,...v.slice(1)];
  }) };
} };
const raw = mode === "live" ? createKnowledgeEmbedder() : mode === "synthetic" ? synthetic : null;
if (mode === "live" && !raw) throw Error("Set OPENAI_API_KEY in local environment");
const embedder = raw && { key: raw.key, dimensions: raw.dimensions, async embed(texts: string[], signal: AbortSignal) {
  const result = await raw.embed(texts, signal); calls++; embeddingTokens += result.tokens; return result;
} };
if (mode === "live" && sizes.some(n => n > 1000)) throw Error("Live evaluation capped at 1000 documents; use KNOWLEDGE_EVAL_SIZES=100");
const signal = AbortSignal.timeout(20 * 60 * 1000);
const db = createDb("file::memory:");
const percentile = (samples: number[], p: number) => +samples.slice().sort((a,b)=>a-b)[Math.ceil(samples.length*p)-1].toFixed(2);
const now = new Date();
try {
  await runMigrations(db);
  let extractionMs = 0, extracted = 0, checks = 0, passed = 0, ingestionMs = 0, crawlMs = 0, docCount = 0;
  const insert = async (domain: string, records: { key:string; title:string; url:string|null; sections:{heading:string|null;content:string}[] }[]) => {
    const started = performance.now();
    const docs = records.map(doc => ({ id: doc.key, sourceId: "source-"+domain, revision:"current", key:doc.key, title:doc.title, url:doc.url, contentHash:documentHash(doc), createdAt:now }));
    const rows = records.flatMap(doc => chunkDocument(doc).map((chunk, position) => ({ ...chunk, id:doc.key+"-"+position, documentId:doc.key, position, embedding:null as number[]|null })));
    if (embedder) for (let i=0;i<rows.length;i+=64) {
      const batch=rows.slice(i,i+64); const result=await embedder.embed(batch.map(row=>[docs.find(doc=>doc.id===row.documentId)?.title,row.heading,row.content].join("\n")),signal);
      batch.forEach((row,j) => row.embedding=result.vectors[j]);
    }
    await db.transaction(async tx => {
      for (let i=0;i<docs.length;i+=100) await tx.insert(knowledgeDocuments).values(docs.slice(i,i+100));
      for (let i=0;i<rows.length;i+=100) await tx.insert(knowledgeChunks).values(rows.slice(i,i+100));
    });
    ingestionMs += performance.now()-started; docCount+=docs.length;
  };
  for (const domain of domains) {
    await db.insert(organizations).values({id:"org-"+domain,name:domain});
    await db.insert(sites).values({id:"site-"+domain,orgId:"org-"+domain,publicId:"public-"+domain,name:domain});
    await db.insert(knowledgeSources).values({ id:"source-"+domain,orgId:"org-"+domain,siteId:"site-"+domain,name:domain,type:"website",config:{},visibility:"public",activeRevision:"current",embeddingKey:JSON.stringify([embedder?.key??"keyword"]),createdAt:now,updatedAt:now });
    const {articles}=project(domain);
    for (const article of articles) {
      const start=performance.now(); const result=extractHtml(article.html,article.id); extractionMs+=performance.now()-start; extracted++;
      for (const expected of article.expected) { checks++; if(result.sections.map(s=>s.content).join("\n").includes(expected)) passed++; }
    }
    const urls=new Map(articles.map(a=>["/docs/"+a.id,a]));
    const host="https://"+domain+".example.com";
    const started=performance.now();
    const crawled=await readSource(sourceInput.parse({name:domain,type:"website",config:{url:host+"/docs/"+articles[0].id,includePaths:["/docs"],pageLimit:articles.length}}),
      async url => url.pathname==="/sitemap.xml" ? {url,status:200,type:"application/xml",body:Buffer.from("<urlset>"+articles.map(a=>"<url><loc>"+host+"/docs/"+a.id+"</loc></url>").join("")+"</urlset>")} :
        {url,status:urls.has(url.pathname)?200:404,type:"text/html",body:Buffer.from(urls.get(url.pathname)?.html??"")},signal,async()=>{},1000000);
    crawlMs+=performance.now()-started;
    if(crawled.length!==articles.length) throw Error("Incomplete crawl "+domain);
    await insert(domain,crawled.map(doc=>({...doc,key:doc.key.split("/").at(-1)!})));
  }
  console.log(JSON.stringify({mode,extracted,checks,passed,extractionMs:+extractionMs.toFixed(2),crawlMs:+crawlMs.toFixed(2),ingestionMs:+ingestionMs.toFixed(2)}));
  for (const size of sizes) {
    const before=docCount, start=performance.now();
    for (let n=before;n<size;) {
      const domain=domains[Math.floor(n/250)%domains.length]; const batch=[];
      for(let j=0;j<Math.min(250,size-n);j++) {const id="reference-"+(n+j); batch.push({key:id,title:"Administration reference "+id,url:null,sections:[{heading:"Workspace preferences",content:"General appearance settings, screen layout, notification preferences and keyboard shortcuts. Reference "+id+"."}]});}
      await insert(domain,batch); n+=batch.length;
    }
    const cases=size===100?questions:questions.filter((q,i)=>i%25===0);
    const times:number[]=[]; let hits=0,top=0,complete=0,positive=0,noMatch=0,negatives=0,chars=0,ambiguous=0,ambiguousCandidates=0;
    for(const q of cases) {
      const begin=performance.now();
      const result=await retrieveKnowledge(db,embedder,{orgId:"org-"+q.domain,siteId:"site-"+q.domain,question:q.question,topK:5,publicOnly:true,signal});
      times.push(performance.now()-begin);
      const ids=result.matches.map(row=>row.documentId); chars+=JSON.stringify(result.matches).length;
      if(q.kind==="ambiguous"){ambiguous++; if(new Set(ids).size>1)ambiguousCandidates++;}
      else if(q.relevant.length){positive++; if(ids.some(id=>q.relevant.includes(id)))hits++; if(q.relevant.includes(ids[0]))top++; else if(process.env.KNOWLEDGE_EVAL_DETAILS==="true") console.log(JSON.stringify({miss:q.id,kind:q.kind,question:q.question,expected:q.relevant,ids})); if(q.relevant.every(id=>ids.includes(id)))complete++;}
      else {negatives++; if(!ids.length)noMatch++;}
    }
    console.log(JSON.stringify({mode,documents:docCount,added:docCount-before,addedMs:+(performance.now()-start-times.reduce((a,b)=>a+b,0)).toFixed(2),indexMs:+ingestionMs.toFixed(2),queries:cases.length,positive,hits,top,complete,negatives,noMatch,ambiguous,ambiguousCandidates,medianMs:percentile(times,.5),p95Ms:percentile(times,.95),averagePayloadChars:Math.round(chars/cases.length),estimatedTokens:Math.round(chars/cases.length/4),embeddingCalls:calls,embeddingTokens}));
  }
  if (process.argv.includes("--context")) {
    let bytes=0, matched=0, positives=0, complete=0;
    const times:number[]=[];
    for (const q of questions) {
      const scope={orgId:"org-"+q.domain,siteId:"site-"+q.domain};
      const tools=agentTools({db,scope,provider:null,embedder,config:geoAgentConfig.parse({schemaVersion:1,appearance:{},sourceIds:["source-"+q.domain]}),
        question:q.question,history:[],signal,onDelta:()=>{},access:{permitted:true,canStart:false}},signal);
      const started=performance.now();
      const context=await tools.initialContext(); times.push(performance.now()-started);
      bytes+=Buffer.byteLength(JSON.stringify(context));
      const ids=[...tools.knowledge.values()].map(row=>row.documentId);
      if(q.relevant.length){positives++;if(q.relevant.some(id=>ids.includes(id)))matched++;if(q.relevant.every(id=>ids.includes(id)))complete++;}
      tools.embeds.finish();
    }
    console.log(JSON.stringify({mode:"context-assembly",queries:questions.length,positives,matched,complete,averageBytes:Math.round(bytes/questions.length),estimatedTokens:Math.round(bytes/questions.length/4),medianMs:percentile(times,.5),p95Ms:percentile(times,.95)}));
  }
  if (liveAgent) {
    // The same labelled dataset; no production account, execution or live screen access.
    const provider = new OpenAiProvider(process.env.OPENAI_MODEL ?? "gpt-5-mini", process.env.OPENAI_API_KEY!);
    let modelCalls=0,inputTokens=0,outputTokens=0,cited=0,complete=0,positive=0,clarified=0,unsupported=0;
    const times:number[]=[];
    // Fixed traversal covers every label exactly once when limit is 500.
    for(let i=0;i<agentLimit;i++) {
      const q=questions[(i*23)%questions.length];
      const scope={orgId:"org-"+q.domain,siteId:"site-"+q.domain};
      const started=performance.now();
      const result=await answerFromKnowledge({db,scope,provider,embedder,config:geoAgentConfig.parse({schemaVersion:1,appearance:{},sourceIds:["source-"+q.domain]}),
        question:q.question,history:[],signal,onDelta:()=>{},access:{permitted:true,canStart:false}});
      times.push(performance.now()-started);
      modelCalls+=result.reasoning.providerCalls; inputTokens+=result.reasoning.inputTokens; outputTokens+=result.reasoning.outputTokens;
      const ids=result.citations.map(item=>item.documentId);
      if(q.relevant.length){positive++; if(q.relevant.some(id=>ids.includes(id)))cited++; if(q.relevant.every(id=>ids.includes(id)))complete++;}
      else if(result.actionDecision.outcome==="clarification") clarified++;
      if(q.kind==="unanswerable"&&ids.length) unsupported++;
      console.log(JSON.stringify({mode:"live-agent",id:q.id,kind:q.kind,citedIds:ids,decision:result.actionDecision.outcome,calls:result.reasoning.providerCalls,input:result.reasoning.inputTokens,output:result.reasoning.outputTokens,latencyMs:times.at(-1)}));
    }
    console.log(JSON.stringify({mode:"live-agent-summary",queries:agentLimit,positive,cited,complete,clarified,unsupported,modelCalls,inputTokens,outputTokens,medianMs:percentile(times,.5),p95Ms:percentile(times,.95),embeddingCalls:calls,embeddingTokens}));
  }
} finally { await closeDb(db); }
