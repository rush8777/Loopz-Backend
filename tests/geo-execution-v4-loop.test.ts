// Identical synthetic browser protocol fixture can be copied to the exact V2
// base and run with GEO_V2_BASELINE=1. No live provider or API key is needed.
import {randomUUID} from "node:crypto";
import {afterAll,beforeAll,expect,it} from "vitest";
import {eq} from "drizzle-orm";
import {createTestApp,signup} from "./helpers.js";
import {publishReviewed} from "./reviewedPublish.js";
import {geoTool,geoTurn,geoTranscript} from "./fixtures/geo-model.js";
import {env} from "../src/config.js";
import {geoExecutionPolicies,geoAgentConversations} from "../src/db/schema.js";
import type {AiProvider} from "../src/lib/ai/providers/types.js";

const baseline=process.env.GEO_V2_BASELINE==="1";
const origin="https://mock-saas.example";
const objective="Open Final area";
const provider:AiProvider={name:"mock",model:"fixture",
  async agentTurn(input){
    const transcript=geoTranscript(input);
    const result=transcript.get("plan_live_task");
    if(result?.verifiedPlan) return {...geoTurn(),text:JSON.stringify({kind:"execute",objective:transcript.question,action:{type:"start_task",target:result.verifiedPlan},offer:"I can attempt the task."})};
    if(input.tools.some(tool=>tool.name==="plan_live_task")) return geoTurn([], [geoTool("plan_live_task")]);
    // V2 cannot produce a registered page/control plan on this identical unscanned fixture.
    return {...geoTurn(),text:JSON.stringify({kind:"insufficient_evidence",intent:"guide_workflow",reason:"execution_unavailable",limitation:"No verified control is available."})};
  },
  async generate(input){
    const data=JSON.parse(input.prompt);
    const target=data.controls.find((item:{role:string})=>item.role==="link");
    return {provider:"mock",model:"fixture",text:JSON.stringify(target?{kind:"act",actions:[{target:target.id,action:"navigate"}]}:{kind:"handoff"}),usage:{promptTokens:70,completionTokens:15,totalTokens:85}};
  }
};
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
  await ctx.db.insert(geoExecutionPolicies).values({orgId:owner.org.id,revision:randomUUID(),policy:{enabled:true,denied:[],controls:[],websites:[{siteId:id,autoApprove:true,navigation:true,inputs:true,...(!baseline&&{adaptive:{enabled:true,routes:["/"],low:true,moderate:false,draftRoutes:[],maxActions:60,maxModelCalls:60,timeoutSeconds:600}})}]}});
  base=`/public/sites/${publicId}/geo-agent/${widget}`;
},60000);
afterAll(async()=>{[env.GEO_EXECUTION_ENABLED,env.GEO_EXECUTION_V2_ENABLED,env.GEO_EXECUTION_SITE_IDS]=old;await ctx?.app.close();ctx?.cleanup();});
const path=(index:number)=>"/area-"+String.fromCharCode(97+Math.floor(index/26))+String.fromCharCode(97+index%26);
for(const [domain,steps] of [["ERP",5],["CRM",10],["Project management",20],["Cloud management",32]] as const) it(domain+" unscanned task with "+steps+" actions",async()=>{
  let route=path(0); const query=()=>"?url="+encodeURIComponent(origin+route);
  const session=await ctx.app.inject({method:"POST",url:base+"/session",headers:{origin},payload:{url:origin+route}});
  expect(session.statusCode,session.body).toBe(200);
  const headers={origin,authorization:"Bearer "+session.json().token};
  async function post(url:string,payload:object,expected=200) {
    const response=await ctx.app.inject({method:"POST",url:url+query(),headers,payload});
    expect(response.statusCode,response.body).toBe(expected);
    return response;
  }
  const sessionResponse=await post(base+"/conversations",{},201);
  const conversationId=sessionResponse.json().conversationId,conversation=base+"/conversations/"+conversationId;
  const start=performance.now();
  const chat=await post(conversation+"/messages",{question:objective,requestId:randomUUID()});
  const answer=chat.body.trim().split("\n").map(line=>JSON.parse(line)).find(item=>item.type==="complete")?.result;
  if(baseline) {
    expect(answer?.actions??[]).toHaveLength(0);
    console.info("V2_UNSCANNED",JSON.stringify({domain,steps,completed:false,actions:0,ms:Math.round(performance.now()-start)}));return;
  }
  expect(answer?.actions?.[0],chat.body).toMatchObject({type:"start_task",label:"Allow Geo to act"});
  const taskId=answer.actions[0].actionId;
  const consent=(await post(conversation+"/screen-access",{revision:sessionResponse.json().screen.revision,scope:"site"})).json().consent;
  let view=(await post(conversation+"/task",{event:"accept",taskId,executionConsent:true})).json();
  expect(view.needsObservation).toBe(true);
  let firstActionMs=0;
  const latencies:number[]=[];
  for(let step=0;step<=steps;step++){
    const began=performance.now();
    const requestId=randomUUID(),ticket=(await post(conversation+"/screen-access/ticket",{consent,requestId})).json();
    const next=step===steps-1?"/final":path(step+1);
    const controls=step===steps?[{id:"c0",label:"Final area",role:"heading",selectors:[],tag:"h1",enabled:true,form:"none",submit:false,autosave:false}]:
      [{id:"c0",label:step===steps-1?"Final area":"Next area",role:"link",tag:"a",selectors:[],enabled:true,form:"none",submit:false,autosave:false,destination:next}];
    const screen={schemaVersion:1,elements:[],live:true,complete:true,page:route,revision:ticket.policy.revision,ticket:ticket.ticket,capturedAt:Date.now(),controls};
    view=(await post(conversation+"/task",{event:"extend",taskId,revision:view.revision,requestId,screen})).json();
    if(step===steps){expect(view.status,JSON.stringify(view)).toBe("completed");break;}
    expect(view.automatic,JSON.stringify(view)).toBe(true);
    const claim=(await post(conversation+"/task",{event:"claim_operation",taskId,revision:view.revision})).json();
    expect(claim.action).toBe("navigate");expect(claim.target.destination).toBe(next);
    if(step===0)firstActionMs=performance.now()-start;
    // A fresh claim is single-use. A second claim must fail before dispatch.
    if(step===0) await post(conversation+"/task",{event:"claim_operation",taskId,revision:view.revision},409);
    route=next;
    view=(await post(conversation+"/task",{event:"arrive",taskId,revision:view.revision})).json();
    expect(view.needsObservation,JSON.stringify(view)).toBe(true);
    latencies.push(performance.now()-began);
  }
  const row=(await ctx.db.select().from(geoAgentConversations).where(eq(geoAgentConversations.id,conversationId)))[0];
  const live=(row.adaptiveTask as any).live;
  expect(live.actions).toBe(steps);expect(live.modelCalls).toBe(steps-1);
  console.info("V4_UNSCANNED",JSON.stringify({domain,steps,completed:true,actions:live.actions,modelCalls:live.modelCalls,promptTokens:live.promptTokens,completionTokens:live.completionTokens,firstActionMs:Math.round(firstActionMs),totalMs:Math.round(performance.now()-start),meanActionMs:Math.round(latencies.reduce((a,b)=>a+b,0)/steps)}));
},60000);

if(!baseline) it("binds live claims to the visitor, prevents replay, and never resumes an uncertain action",async()=>{
  const route=path(0),query="?url="+encodeURIComponent(origin+route);
  async function newSession(){
    const session=await ctx.app.inject({method:"POST",url:base+"/session",headers:{origin},payload:{url:origin+route}});
    expect(session.statusCode).toBe(200);return {origin,authorization:"Bearer "+session.json().token};
  }
  const headers=await newSession(),other=await newSession();
  async function post(url:string,payload:object,expected=200,auth=headers) {
    const response=await ctx.app.inject({method:"POST",url:url+query,headers:auth,payload});expect(response.statusCode,response.body).toBe(expected);return response;
  }
  const session=(await post(base+"/conversations",{},201)).json();
  const conversation=base+"/conversations/"+session.conversationId;
  const response=await post(conversation+"/messages",{question:objective,requestId:randomUUID()});
  const taskId=response.body.trim().split("\n").map(line=>JSON.parse(line)).find(item=>item.type==="complete")?.result.actions[0].actionId;
  await post(conversation+"/task",{event:"accept",taskId,executionConsent:true},404,other);
  const consent=(await post(conversation+"/screen-access",{revision:session.screen.revision,scope:"site"})).json().consent;
  let view=(await post(conversation+"/task",{event:"accept",taskId,executionConsent:true})).json();
  const requestId=randomUUID(),ticket=(await post(conversation+"/screen-access/ticket",{consent,requestId})).json();
  const screen={schemaVersion:1,elements:[],live:true,complete:true,page:route,revision:ticket.policy.revision,ticket:ticket.ticket,capturedAt:Date.now(),controls:[
    {id:"c0",label:"Next area",role:"link",tag:"a",selectors:[],enabled:true,form:"none",submit:false,autosave:false,destination:"/next"}]};
  view=(await post(conversation+"/task",{event:"extend",taskId,revision:view.revision,requestId,screen})).json();
  expect(view.automatic).toBe(true);
  await post(conversation+"/task",{event:"extend",taskId,revision:view.revision,requestId,screen},409);
  const claim=(await post(conversation+"/task",{event:"claim_operation",taskId,revision:view.revision})).json();
  expect(claim.id).toBeDefined();
  view=(await post(conversation+"/task",{event:"pause",taskId,revision:view.revision})).json();
  expect(view).toMatchObject({status:"paused",uncertain:true,automatic:false});
  view=(await post(conversation+"/task",{event:"resume",taskId,revision:view.revision})).json();
  expect(view).toMatchObject({status:"paused",uncertain:true,automatic:false});
  await post(conversation+"/task",{event:"claim_operation",taskId,revision:view.revision},409);
  view=(await post(conversation+"/task",{event:"cancel",taskId,revision:view.revision})).json();
  expect(view.status).toBe("cancelled");
});
