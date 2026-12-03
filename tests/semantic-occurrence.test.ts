import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { classifyHumanSignal } from "../src/human-signal.ts";
import { PindieRuntime } from "../src/runtime.ts";
import { getTaskStatus, isSemanticOccurrenceId, type HumanGate } from "../src/state.ts";
import { FileStateStore } from "../src/store.ts";

const definition = { goal: "Verify one scoped change", constraints: [], successCriteria: ["check passes"] };
const gate: HumanGate = { kind: "approval", question: "Perform the change?", options: ["Yes", "No"] };

function gateKey(runtime: PindieRuntime): string | undefined {
  return classifyHumanSignal({
    phase: "current", sessionId: "same-native-session", authority: "coherent",
    authorityUnavailableReason: null, taskStatus: getTaskStatus(runtime.state),
    task: runtime.state.task, isIdle: true, automaticWorkSettled: true,
    pendingMessageCount: 0, quotaResumeWaiting: false,
  })?.key;
}

test("committed Task instances survive reload/refinement but never reuse identity on same-title replacement", async () => {
  const baseDir = await mkdtemp(join(tmpdir(), "pindie-occurrence-"));
  try {
    const store = new FileStateStore({ baseDir });
    const runtime = new PindieRuntime(store);
    const root = join(baseDir, "project");
    await runtime.load(root);
    assert.equal((await runtime.dispatch({ type:"start_task", ...definition })).ok, true);
    const first = runtime.state.task?.instanceId;
    assert.ok(isSemanticOccurrenceId(first));
    const secondProcess = new PindieRuntime(store);
    await secondProcess.load(root);
    assert.equal(secondProcess.state.task?.instanceId, first);
    assert.equal((await secondProcess.dispatch({ type:"refine_task", constraints:["do not deploy"] })).ok, true);
    assert.equal(secondProcess.state.task?.instanceId, first);
    assert.equal((await secondProcess.dispatch({ type:"replace_task", ...definition })).ok, true);
    assert.ok(isSemanticOccurrenceId(secondProcess.state.task?.instanceId));
    assert.notEqual(secondProcess.state.task?.instanceId, first);
  } finally { await rm(baseDir,{recursive:true,force:true}); }
});

test("an identically worded reopen has a different response key; restart keeps the currently open occurrence", async () => {
  const baseDir = await mkdtemp(join(tmpdir(), "pindie-gate-occurrence-"));
  try {
    const store = new FileStateStore({baseDir});
    const root = join(baseDir,"project");
    const runtime = new PindieRuntime(store);
    await runtime.load(root);
    await runtime.dispatch({type:"start_task",...definition});
    const taskId = runtime.state.task?.instanceId;
    assert.equal((await runtime.dispatch({type:"open_human_gate",gate})).ok,true);
    const first = gateKey(runtime);
    assert.match(first!,/^human-gate:same-native-session:occurrence:/);
    assert.equal(first!.includes(gate.question),false); // the key is an occurrence, not copy of the approval text
    const restarted = new PindieRuntime(store);
    await restarted.load(root);
    assert.equal(gateKey(restarted),first);
    assert.equal((await restarted.dispatch({type:"resolve_human_gate"})).ok,true);
    assert.equal((await restarted.dispatch({type:"open_human_gate",gate})).ok,true);
    assert.equal(restarted.state.task?.instanceId,taskId);
    assert.notEqual(gateKey(restarted),first);
  } finally {await rm(baseDir,{recursive:true,force:true});}
});

test("legacy State is unchanged on read; a failed atomic replacement never publishes a minted ID", async () => {
  const baseDir = await mkdtemp(join(tmpdir(), "pindie-legacy-occurrence-"));
  let fail = false;
  try {
    const store = new FileStateStore({baseDir,onBeforeRename:async()=>{if(fail) throw new Error("fixture write failure");}});
    const root=join(baseDir,"project");
    const legacy = {task:{goal:definition.goal,constraints:[],successCriteria:[{id:"c1",description:"check passes"}],
      openLoops:{blockers:[],questions:[],nextIntent:null},verification:{stale:false,checks:[]},humanGate:gate,completed:false}};
    await store.save(root,legacy);
    const runtime=new PindieRuntime(store);
    await runtime.load(root);
    assert.deepEqual(runtime.state,legacy);
    assert.equal(runtime.state.task?.instanceId,undefined);
    assert.match(gateKey(runtime)!,/human-gate:same-native-session:\["approval",/);
    fail=true;
    await assert.rejects(runtime.dispatch({type:"replace_task",...definition}),/fixture write failure/);
    assert.deepEqual(runtime.state,legacy);
    assert.deepEqual(await store.load(root),legacy);
  } finally {await rm(baseDir,{recursive:true,force:true});}
});
