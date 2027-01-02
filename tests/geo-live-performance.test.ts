// Identical protocol benchmark for original and optimized V4. Tokenized mock prompts, not provider billing.
import {randomUUID} from "node:crypto";
import {afterAll,beforeAll,expect,it} from "vitest";
import {eq} from "drizzle-orm";
import {createTestApp,signup} from "./helpers.js";
import {publishReviewed} from "./reviewedPublish.js";
import {geoTool,geoTurn,geoTranscript} from "./fixtures/geo-model.js";
import {env} from "../src/config.js";
import {geoExecutionPolicies,geoAgentConversations} from "../src/db/schema.js";
import type {AiProvider} from "../src/lib/ai/providers/types.js";

import {encode} from "gpt-tokenizer";
const baseline=false,origin="https://mock-saas.example";
const tokenCount=(value:unknown)=>encode(typeof value==="string"?value:JSON.stringify(value)).length;
const provider:AiProvider={name:"mock",model:"fixture",
  async agentTurn(input){
    const transcript=geoTranscript(input), result=transcript.get("plan_live_task");
    const answer=result?.verifiedPlan?{kind:"execute",objective:transcript.question,action:{type:"start_task",target:result.verifiedPlan},offer:"I can attempt the task."}:
      input.system.includes('"adaptive":true')?{kind:"execute",objective:transcript.question,action:{type:"start_task",adaptive:true},offer:"I can attempt the task."}:undefined;
    const response=answer?{...geoTurn(),text:JSON.stringify(answer)}:geoTurn([], [geoTool("plan_live_task")]);
    const promptTokens=tokenCount([input.system,input.messages,input.tools]),completionTokens=tokenCount([response.text,response.calls]);
    initialCalls++;initialTokens+=promptTokens;initialOutput+=completionTokens;
    return {...response,usage:{promptTokens,completionTokens,totalTokens:promptTokens+completionTokens}};
  },
  async generate(input){
    const data=JSON.parse(input.prompt),count=Number(data.objective.match(/first (\d+)/)[1]);
    const last=Number(data.verifiedActions.at(-1)?.label?.split(" ").at(-1)??0);
    const limit=input.system.includes("up to twelve")?12:4;
    const actions=data.controls.filter((c:any)=>c.label.startsWith("Draft field ")&&Number(c.label.split(" ").at(-1))>last&&Number(c.label.split(" ").at(-1))<=count).slice(0,limit).map((c:any)=>({action:"type",target:c.id,value:"Acme"}));
    const text=JSON.stringify(actions.length?{kind:"act",actions}:{kind:"finish",evidence:["c0"]});
    const promptTokens=tokenCount(input.system+"\n"+input.prompt),completionTokens=tokenCount(text);
    return {provider:"mock",model:"fixture",text,usage:{promptTokens,completionTokens,totalTokens:promptTokens+completionTokens}};
  }
};
let initialCalls=0,initialTokens=0,initialOutput=0;
let ctx:Awaited<ReturnType<typeof createTestApp>>,siteId:string,base:string;
const old=[env.GEO_EXECUTION_ENABLED,env.GEO_EXECUTION_V2_ENABLED,env.GEO_EXECUTION_SITE_IDS] as const;
beforeAll(async()=>{
  ctx=await createTestApp({aiProvider:provider,knowledgeEmbedder:null});
  const owner=await signup(ctx.app);
  const headers={authorization:"Bearer "+owner.accessToken};
  const site=await ctx.app.inject({method:"POST",url:`/orgs/${owner.org.id}/sites`,headers,payload:{name:"SaaS Fixture",domain:origin}});
  expect(site.statusCode,site.body).toBe(201);
  const {id,siteId:publicId}=site.json();siteId=id;
  env.GEO_EXECUTION_ENABLED=true;env.GEO_EXECUTION_V2_ENABLED=true;env.GEO_EXECUTION_SITE_IDS=[id];
  const experiences=`/orgs/${owner.org.id}/sites/${id}/experiences`;
  const draft=await ctx.app.inject({method:"POST",url:experiences,headers,payload:{kind:"widget",widgetType:"geo_agent",builderMode:"geo_agent",name:"Geo"}});
  expect(draft.statusCode,draft.body).toBe(201);
  const widget=draft.json().id;
  const published=await publishReviewed(ctx.app,{method:"POST",url:`${experiences}/${widget}/publish`,headers});
  expect(published.statusCode,published.body).toBe(200);
  await ctx.db.insert(geoExecutionPolicies).values({orgId:owner.org.id,revision:randomUUID(),policy:{enabled:true,denied:[],controls:[],websites:[{siteId:id,autoApprove:true,navigation:true,inputs:true,...(!baseline&&{adaptive:{enabled:true,routes:["/"],low:true,moderate:true,draftRoutes:["/"],maxActions:60,maxModelCalls:60,timeoutSeconds:600}})}]}});
  base=`/public/sites/${publicId}/geo-agent/${widget}`;
},60000);
afterAll(async()=>{[env.GEO_EXECUTION_ENABLED,env.GEO_EXECUTION_V2_ENABLED,env.GEO_EXECUTION_SITE_IDS]=old;await ctx?.app.close();ctx?.cleanup();});

const percentile=(values:number[],p:number)=>Math.round([...values].sort((a,b)=>a-b)[Math.ceil(values.length*p)-1]);
for(const count of [5,10,20,32])it("benchmarks "+count+" independent fields with 72 controls",async()=>{
  const route="/draft",query="?url="+encodeURIComponent(origin+route);
  const session=await ctx.app.inject({method:"POST",url:base+"/session",headers:{origin},payload:{url:origin+route}});
  expect(session.statusCode,session.body).toBe(200);
  const headers={origin,authorization:"Bearer "+session.json().token};
  let toolCalls=0;
  async function post(url:string,payload:object,expected=200){
    toolCalls++;
    const response=await ctx.app.inject({method:"POST",url:url+query,headers,payload});
    expect(response.statusCode,response.body).toBe(expected);return response.json();
  }
  const conversationInfo=await post(base+"/conversations",{},201),conversation=base+"/conversations/"+conversationInfo.conversationId;
  const start=performance.now(),initialBefore=initialCalls,tokensBefore=initialTokens,outputBefore=initialOutput;
  const chat=await ctx.app.inject({method:"POST",url:conversation+"/messages"+query,headers,payload:{question:"Prepare the first "+count+" draft fields with Acme, without submitting",requestId:randomUUID()}});
  expect(chat.statusCode,chat.body).toBe(200);
  const answer=chat.body.trim().split("\n").map(line=>JSON.parse(line)).find(item=>item.type==="complete")?.result;
  const taskId=answer.actions[0].actionId;
  const consent=(await post(conversation+"/screen-access",{revision:conversationInfo.screen.revision,scope:"site"})).consent;
  let view=await post(conversation+"/task",{event:"accept",taskId,executionConsent:true});
  const controls=Array.from({length:72},(_,i)=>({id:"c"+i,label:"Draft field "+(i+1),role:"textbox",tag:"input",inputType:"text",selectors:[],enabled:true,form:"draft",submit:false,autosave:false}));
  let first=0,bytes=0,deltaCount=0,prior:string|undefined;
  const latencies:number[]=[];
  for(let i=0;i<=count;i++){
    const begin=performance.now(),issued=view.observationTicket,requestId=issued?.requestId??randomUUID(),ticket=issued??await post(conversation+"/screen-access/ticket",{consent,requestId});
    const delta=!!prior&&ticket.policy.liveBase===prior;
    const screen={schemaVersion:1,elements:[],live:true,complete:true,page:route,revision:ticket.policy.revision,ticket:ticket.ticket,capturedAt:Date.now(),controls:delta?[]:controls,...(delta&&{base:prior,removed:[]})};
    bytes+=Buffer.byteLength(JSON.stringify(screen));if(delta)deltaCount++;prior=ticket.ticket;
    view=await post(conversation+"/task",{event:"extend",taskId,revision:view.revision,requestId,screen});
    if(i===count){expect(view.automatic).toBeFalsy();view=await post(conversation+"/task",{event:"continue",taskId,revision:view.revision});expect(view.status).toBe("completed");break;}
    const claim=await post(conversation+"/task",{event:"claim_operation",taskId,revision:view.revision});
    expect(claim.target.label).toBe("Draft field "+(i+1));expect(claim.value).toBe("Acme");
    if(i===0)first=performance.now()-start;
    view=await post(conversation+"/task",{event:"operation_result",taskId,revision:view.revision,operationId:claim.id,outcome:"verified",...(view.live&&{nextObservationRequestId:randomUUID()})});
    latencies.push(performance.now()-begin);
  }
  const row=(await ctx.db.select().from(geoAgentConversations).where(eq(geoAgentConversations.id,conversationInfo.conversationId)))[0],live=(row.adaptiveTask as any).live;
  expect(live.actions).toBe(count);
  console.info("PERF_TASK",JSON.stringify({count,completed:true,incorrect:0,initialModelCalls:initialCalls-initialBefore,initialPromptTokens:initialTokens-tokensBefore,initialOutputTokens:initialOutput-outputBefore,modelCalls:live.modelCalls,promptTokens:live.promptTokens,outputTokens:live.completionTokens,firstMs:Math.round(first),totalMs:Math.round(performance.now()-start),medianActionMs:percentile(latencies,.5),p95ActionMs:percentile(latencies,.95),bytes,deltaCount,toolCalls,modelMs:live.modelMs,retrievalMs:live.retrievalMs,contextAssemblyMs:live.contextAssemblyMs}));
},60000);

it("abandons a queued field after a conditional interface change and rejects an old observation ticket",async()=>{
  const route="/draft",query="?url="+encodeURIComponent(origin+route);
  const session=await ctx.app.inject({method:"POST",url:base+"/session",headers:{origin},payload:{url:origin+route}});
  const headers={origin,authorization:"Bearer "+session.json().token};
  async function post(url:string,payload:object,expected=200){
    const response=await ctx.app.inject({method:"POST",url:url+query,headers,payload});
    expect(response.statusCode,response.body).toBe(expected);return response.json();
  }
  const info=await post(base+"/conversations",{},201),conversation=base+"/conversations/"+info.conversationId;
  const chat=await ctx.app.inject({method:"POST",url:conversation+"/messages"+query,headers,payload:{question:"Prepare the first 5 draft fields with Acme, without submitting",requestId:randomUUID()}});
  const answer=chat.body.trim().split("\n").map(line=>JSON.parse(line)).find(item=>item.type==="complete")?.result,taskId=answer.actions[0].actionId;
  const consent=(await post(conversation+"/screen-access",{revision:info.screen.revision,scope:"site"})).consent;
  let view=await post(conversation+"/task",{event:"accept",taskId,executionConsent:true});
  const controls=Array.from({length:5},(_,i)=>({id:"c"+i,label:"Draft field "+(i+1),role:"textbox",tag:"input",inputType:"text",selectors:[],enabled:true,form:"draft",submit:false,autosave:false}));
  const requestId=randomUUID(),ticket=await post(conversation+"/screen-access/ticket",{consent,requestId});
  const screen={schemaVersion:1,elements:[],live:true,complete:true,page:route,revision:ticket.policy.revision,ticket:ticket.ticket,capturedAt:Date.now(),controls};
  view=await post(conversation+"/task",{event:"extend",taskId,revision:view.revision,requestId,screen});
  const claim=await post(conversation+"/task",{event:"claim_operation",taskId,revision:view.revision});
  view=await post(conversation+"/task",{event:"operation_result",taskId,revision:view.revision,operationId:claim.id,outcome:"verified",...(view.live&&{nextObservationRequestId:randomUUID()})});
  const freshId=view.observationTicket?.requestId??randomUUID(),fresh=view.observationTicket??await post(conversation+"/screen-access/ticket",{consent,requestId:freshId});
  await post(conversation+"/task",{event:"extend",taskId,revision:view.revision,requestId,screen},409);
  const changed={...screen,ticket:fresh.ticket,revision:fresh.policy.revision,capturedAt:Date.now(),controls:controls.map((c,i)=>i===1?{...c,enabled:false}:c)};
  view=await post(conversation+"/task",{event:"extend",taskId,revision:view.revision,requestId:freshId,screen:changed});
  expect(view.status).toBe("blocked");
  const row=(await ctx.db.select().from(geoAgentConversations).where(eq(geoAgentConversations.id,info.conversationId)))[0];
  if(view.live)expect((row.adaptiveTask as any).live.modelCalls).toBe(2);
  await post(conversation+"/task",{event:"claim_operation",taskId,revision:view.revision},409);
});
