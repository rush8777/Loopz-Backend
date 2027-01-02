// Same persisted hybrid retrieval pipeline in both V4 versions. No real API or embeddings.
import {randomUUID} from "node:crypto";
import {expect,it} from "vitest";
import {eq} from "drizzle-orm";
import {knowledgeChunks,knowledgeDocuments,knowledgeSources,sites} from "../src/db/schema.js";
import {retrieveGeoKnowledge} from "../src/lib/geoAgent/adaptiveRetrieval.js";
import {currentKnowledgeMatches,knowledgeRevisionKey} from "../src/lib/knowledge/retrieval.js";
import {createTestApp,signup} from "./helpers.js";
const origin = "https://erp-fixture.example";
const embeddingKey = "erp-synthetic:6";
const topics = [
  { title: "Supplier directory", content: "Find suppliers using Supplier search in Procurement.", exact: "supplier directory", alternate: "look up vendors" },
  { title: "Purchase order approval", content: "Purchase order approval requires a manager. An approved order is not a received order.", exact: "purchase order approval", alternate: "authorize buying requests" },
  { title: "Stock transfers", content: "Stock transfers move items between warehouses.", exact: "stock transfers", alternate: "move merchandise between depots" },
  { title: "Inventory count", content: "Inventory count reconciles physical quantities.", exact: "inventory count", alternate: "reconcile units on shelves" },
  { title: "Product catalog", content: "Product catalog lists items and variants.", exact: "product catalog", alternate: "browse merchandise variants" },
];
const median = (samples: number[]) => {
  const sorted = [...samples].sort((a, b) => a - b);
  return Number(((sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2).toFixed(2));
};
const vector = (index: number) => Array.from({ length: 6 }, (_, i) => Number(i === index));

it("benchmarks cold retrieval and revision-checked warm references across 50,000 docs",async()=>{
  const ctx=await createTestApp({aiProvider:null,knowledgeEmbedder:null});
  try{
    const account=await signup(ctx.app),[site]=await ctx.db.select().from(sites).where(eq(sites.orgId,account.org.id)).limit(1);
    const scope={orgId:account.org.id,siteId:site.id},now=new Date(),revision="active",sourceId=randomUUID();
    const sourceRow={...scope,name:"Synthetic ERP help",type:"manual" as const,config:{},activeRevision:revision,embeddingKey:JSON.stringify([embeddingKey]),createdAt:now,updatedAt:now};
    await ctx.db.insert(knowledgeSources).values([{...sourceRow,id:sourceId,visibility:"public",excludedKeys:["excluded"]},{...sourceRow,id:"erp-private",visibility:"private"}]);
    const docs=[
      ...topics.map((topic,i)=>({...topic,id:"topic-"+i,key:"topic-"+i,sourceId,revision,embedding:vector(i)})),
      ...Array.from({length:49992},(_,i)=>({id:"noise-"+i,key:"noise-"+i,sourceId,revision,title:"Workspace reference "+i,content:"General administration reference "+i,embedding:vector(5)})),
      {id:"stale",key:"topic-0",sourceId,revision:"retired",title:"Supplier directory",content:"Retired supplier directory instructions.",embedding:vector(0)},
      {id:"excluded",key:"excluded",sourceId,revision,title:"Supplier directory",content:"Excluded supplier instructions.",embedding:vector(0)},
      {id:"private",key:"private",sourceId:"erp-private",revision,title:"Supplier directory",content:"Private supplier instructions.",embedding:vector(0)}
    ];
    const seedStart=performance.now();
    for(let start=0;start<docs.length;start+=128){
      const batch=docs.slice(start,start+128);
      await ctx.db.insert(knowledgeDocuments).values(batch.map(doc=>({id:doc.id,sourceId:doc.sourceId,revision:doc.revision,key:doc.key,title:doc.title,contentHash:doc.id,createdAt:now})));
      await ctx.db.insert(knowledgeChunks).values(batch.map(doc=>({id:doc.id+"-chunk",documentId:doc.id,position:0,heading:doc.title,content:doc.content,embedding:doc.embedding})));
    }
    const stats:Record<string,{top1:number;top3:number;ms:number[];warm:number[]}>={lexical:{top1:0,top3:0,ms:[],warm:[]},hybrid:{top1:0,top3:0,ms:[],warm:[]}};
    for(const [i,topic] of topics.entries())for(const question of [topic.exact,topic.alternate])for(const [method,stat] of Object.entries(stats)){
      const embedder=method==="lexical"?null:{key:embeddingKey,dimensions:6,embed:async()=>({vectors:[vector(i)],tokens:5})};
      const query={...scope,sourceIds:[sourceId,"erp-private"],publicOnly:true,question,topK:3};
      const start=performance.now();
      const {matches}=await retrieveGeoKnowledge(ctx.db,embedder,query,false,()=>{});
      stat.ms.push(performance.now()-start);
      expect(matches.every(m=>!["stale","excluded","private"].includes(m.documentId))).toBe(true);
      if(matches[0]?.documentId==="topic-"+i)stat.top1++;
      if(matches.some(m=>m.documentId==="topic-"+i))stat.top3++;
      const warmStart=performance.now();
      await knowledgeRevisionKey(ctx.db,query);
      const warm=await currentKnowledgeMatches(ctx.db,query,matches.map(m=>m.chunkId));
      stat.warm.push(performance.now()-warmStart);
      expect(warm.map(m=>m.chunkId)).toEqual(matches.map(m=>m.chunkId));
    }
    expect(stats.hybrid.top3).toBe(10);
    const p95=(a:number[])=>Number([...a].sort((a,b)=>a-b)[Math.ceil(a.length*.95)-1].toFixed(2));
    console.info("PERF_KNOWLEDGE",JSON.stringify({docs:docs.length,seedAndQueryMs:Math.round(performance.now()-seedStart),stats:Object.fromEntries(Object.entries(stats).map(([mode,stat])=>[mode,{top1:stat.top1,top3:stat.top3,queries:stat.ms.length,coldMedian:median(stat.ms),coldP95:p95(stat.ms),warmMedian:median(stat.warm),warmP95:p95(stat.warm)}]))}));
    await ctx.db.update(knowledgeSources).set({visibility:"private"}).where(eq(knowledgeSources.id,sourceId));
    expect(await currentKnowledgeMatches(ctx.db,{...scope,sourceIds:[sourceId]},["topic-0-chunk"])).toEqual([]);
  }finally{await ctx.app.close();ctx.cleanup();}
},180000);
