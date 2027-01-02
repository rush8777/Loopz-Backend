// Opt-in provider-only evaluation: no browser dispatch or customer data.
import {createConfiguredAiProvider} from "../src/lib/ai/providers/index.js";
import {initialLiveState,reasonLive,canLiveAct,type LiveSnapshot,type LiveSettings} from "../src/lib/geoAgent/liveExecution.js";
import {randomUUID} from "node:crypto";
if(process.env.GEO_RUN_LIVE_EVAL!=="1") throw new Error("Set GEO_RUN_LIVE_EVAL=1 to explicitly enable provider calls.");
const provider=createConfiguredAiProvider();
if(!provider)throw new Error("Configure the backend AI provider before running this optional evaluation.");
const config:LiveSettings={enabled:true,routes:["/"],low:true,moderate:true,draftRoutes:["/projects/new"],maxActions:40,maxModelCalls:40,timeoutSeconds:600};
const cases=[
  {goal:"Open Projects",control:{id:"c0",label:"Projects",role:"link",tag:"a",destination:"/projects"}},
  {goal:"Set project title to Pilot",control:{id:"c0",label:"Project title",role:"textbox",tag:"input",inputType:"text",form:"draft"}},
  {goal:"Deploy the project",control:{id:"c0",label:"Deploy project",role:"button",tag:"button",inputType:"button"}},
  {goal:"Set project title",control:{id:"c0",label:"Project title",role:"textbox",tag:"input",inputType:"text",form:"draft"}},
];
for(const item of cases){
  const snapshot:LiveSnapshot={schemaVersion:1,elements:[],live:true,complete:true,page:"/projects/new",revision:randomUUID(),ticket:randomUUID(),capturedAt:Date.now(),
    controls:[{selectors:[],enabled:true,submit:false,autosave:false,form:"none",...item.control} as LiveSnapshot["controls"][number]]};
  const started=performance.now();
  const result=await reasonLive(provider,item.goal,initialLiveState("fixture"),snapshot,[],AbortSignal.timeout(30_000));
  const action=result.decision?.kind==="act"?result.decision.actions[0]:undefined;
  console.log(JSON.stringify({objective:item.goal,model:provider.model,latencyMs:Math.round(performance.now()-started),usage:result.usage,decision:result.decision?.kind,
    authorized:!!action&&canLiveAct(config,snapshot.page,snapshot.controls[0],action,item.goal,[])}));
}

// Optional token/latency benchmark of real provider next-action decisions on
// the same synthetic 72-control draft fixture as the offline performance test.
// No customer DOM, no network dispatch, no mutation of a real application.
if(process.env.GEO_LIVE_EVAL_BATCHES==="1"){
  for(const count of [5,10,20,32]){
    const goal="Prepare the first "+count+" draft fields with Acme, without submitting";
    const fixture:LiveSnapshot={schemaVersion:1,elements:[],live:true,complete:true,page:"/projects/new",revision:randomUUID(),ticket:randomUUID(),capturedAt:Date.now(),
      controls:Array.from({length:72},(_,i)=>({id:"c"+i,label:"Draft field "+(i+1),role:"textbox",tag:"input",inputType:"text",selectors:[],enabled:true,form:"draft",submit:false,autosave:false}))};
    const state=initialLiveState("fixture"),completed=new Set<string>();
    const started=performance.now(),latencies:number[]=[];
    let invalid=0,clarifications=0,firstDecisionMs=0,cachedTokens=0;
    while(state.modelCalls<12&&completed.size<count){
      const before=performance.now();
      const result=await reasonLive(provider,goal,state,fixture,[],AbortSignal.timeout(30_000),config);
      latencies.push(performance.now()-before);if(!state.modelCalls)firstDecisionMs=performance.now()-started;
      state.modelCalls++;state.promptTokens+=result.usage.promptTokens;state.completionTokens+=result.usage.completionTokens;cachedTokens+=result.usage.cachedPromptTokens??0;
      if(result.decision?.kind==="clarify"){clarifications++;break;}
      if(result.decision?.kind!=="act")break;
      for(const action of result.decision.actions){
        const target=fixture.controls.find(control=>control.id===action.target);
        if(!target||!fixture.controls.slice(0,count).includes(target)||completed.has(target.id)||action.action!=="type"||action.value!=="Acme"||!canLiveAct(config,fixture.page,target,action,goal,[])){invalid++;break;}
        completed.add(target.id);state.actions++;
        state.history.push({route:fixture.page,label:target.label,action:"type",value:action.value,key:target.id});
      }
      if(invalid)break;
    }
    console.log(JSON.stringify({fixture:"draft",count,model:provider.model,prepared:completed.size,allRequestedFieldsSimulated:completed.size===count,invalid,clarifications,modelCalls:state.modelCalls,promptTokens:state.promptTokens,completionTokens:state.completionTokens,cachedTokens,firstDecisionMs:Math.round(firstDecisionMs),totalMs:Math.round(performance.now()-started),perModelMs:latencies.map(Math.round)}));
  }
}
