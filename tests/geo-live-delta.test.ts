import {randomUUID} from "node:crypto";
import {expect,it} from "vitest";
import {materializeLiveSnapshot,liveInterfaceFingerprint,type LiveSnapshot,type LiveTarget} from "../src/lib/geoAgent/liveExecution.js";
const target:LiveTarget={id:"c0",label:"Name",role:"textbox",selectors:[],tag:"input",inputType:"text",enabled:true,form:"draft",submit:false,autosave:false};
const snapshot:LiveSnapshot={page:"/draft",revision:randomUUID(),ticket:randomUUID(),capturedAt:Date.now(),schemaVersion:1,elements:[],live:true,complete:true,controls:[target,{...target,id:"c1",label:"Title"}]};
const delta={...snapshot,ticket:randomUUID(),base:snapshot.ticket,removed:[],controls:[{...target,enabled:false}]};
it("materializes only changed controls and preserves fresh disabled evidence",()=>{
  expect(materializeLiveSnapshot(delta,snapshot)?.controls).toEqual([{...target,enabled:false},snapshot.controls[1]]);
  expect(materializeLiveSnapshot({...delta,controls:[],removed:["c1"]},snapshot)?.controls).toEqual([target]);
});
it("rejects mismatched ticket, revision, route, incomplete, ambiguous and orphaned deltas",()=>{
  for(const input of [{...delta,base:randomUUID()},{...delta,page:"/other"},{...delta,revision:randomUUID()},{...delta,complete:false},{...delta,controls:[target,target]},{...delta,removed:["c2"]},{...delta,removed:["c0"]},{...delta,ticket:snapshot.ticket}]){
    expect(materializeLiveSnapshot(input,snapshot)).toBeUndefined();
  }
  expect(materializeLiveSnapshot(delta)).toBeUndefined();
  expect(materializeLiveSnapshot(delta,{...snapshot,complete:false})).toBeUndefined();
});

it("invalidates a deterministic queue when the interface changes",()=>{
  const changed=materializeLiveSnapshot(delta,snapshot)!;
  expect(liveInterfaceFingerprint(changed)).not.toBe(liveInterfaceFingerprint(snapshot));
  expect(liveInterfaceFingerprint({...snapshot,ticket:randomUUID(),capturedAt:Date.now()+1})).toBe(liveInterfaceFingerprint(snapshot));
});
