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
