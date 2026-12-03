import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  createAgentSessionFromServices, createAgentSessionServices, ModelRuntime, SessionManager,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

import type { ControlRequestReport } from "../src/control-request-evidence.ts";
import type { PindieControlInputResult, PindieControlSnapshot } from "../src/control-client.ts";
import { startControlMcpProcess } from "../src/control-mcp-process.ts";
import { createPindieHost, type PindieHost } from "../src/host.ts";
import type { PindieState } from "../src/state.ts";
import { FileStateStore } from "../src/store.ts";
import type { UiTimelineBlock } from "../src/ui-projection.ts";

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function taskState(completed: boolean): PindieState {
  return { task: {
    goal: "Isolated P0 semantic fixture", constraints: [],
    successCriteria: [{ id: "c1", description: "Fixture evidence" }],
    openLoops: { blockers: [], questions: [], nextIntent: null },
    verification: { stale: false, checks: completed
      ? [{ name: "fixture", status: "passed", covers: ["c1"], evidence: "fixture-only" }] : [] },
    humanGate: null, completed,
  } };
}

/** Real HTTP server, workspace, Host, Control client, adapter and pinned Pi loop.
 * Only provider responses and an extension agent_end barrier are controlled.
 * All storage/auth/preferences are fixture-local; no production port/provider.
 */
async function fixture(completed = false, provider = "p0-fixture") {
  const root = await mkdtemp(join(tmpdir(), "pindie-mcp-p0-"));
  const workspaceRoot = join(root, "workspace");
  const project = join(workspaceRoot, "project");
  const agentDir = join(root, "agent");
  const storageRoots = {
    projectsBaseDir: join(root, "states"), globalBaseDir: join(root, "global"),
    remoteRoutingBaseDir: join(root, "routing"),
  };
  const endReached = barrier(), releaseEnd = barrier();
  const events: string[] = [];
  let host: PindieHost | undefined;
  let handle: Awaited<ReturnType<typeof startControlMcpProcess>> | undefined;
  const peer = new Client({ name: "p0-regression", version: "1" });
  const faux = fauxProvider({ provider });
  try {
    await mkdir(project, { recursive: true });
    await mkdir(agentDir);
    await new FileStateStore({ baseDir: storageRoots.projectsBaseDir }).save(project, taskState(completed));
    const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
    modelRuntime.registerNativeProvider(faux.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    handle = await startControlMcpProcess({ workspaceRoot, port: 0,
      createHost: async (options) => {
        host = await createPindieHost({ ...options, agentDir, storageRoots,
          sessionManager: SessionManager.inMemory(options.cwd),
          featureSelection: { remote: false, workMemory: false, bundledSkills: false },
          env: { PINDIE_BROWSER_ENABLED: "false" },
          dependencies: {
            createAgentSessionServices: (input) => createAgentSessionServices({ ...input, modelRuntime,
              resourceLoaderOptions: { ...input.resourceLoaderOptions, extensionFactories: [
                ...input.resourceLoaderOptions?.extensionFactories ?? [],
                { name: "p0-end-barrier", factory: (pi) => {
                  pi.on("agent_end", async () => { endReached.release(); await releaseEnd.promise; });
                } },
              ] },
            }),
            createAgentSessionFromServices: (input) => createAgentSessionFromServices({ ...input, model: faux.getModel() }),
            createInteractiveMode: () => ({ run: async () => {} }),
          },
        });
        host.runtime.subscribeActiveSession((event) => { events.push(event.type); });
        return host;
      },
    });
    await peer.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${handle.port}/mcp`)));
  } catch (error) {
    releaseEnd.release(); await peer.close(); await handle?.close(); await host?.dispose();
    await rm(root, { recursive: true, force: true }); throw error;
  }
  const call = (name: string, args: Record<string, unknown> = {}) => peer.callTool({ name: `pindie_${name}`, arguments: args });
  const ok = async <T>(name: string, args: Record<string, unknown> = {}): Promise<T> => {
    const result = await call(name, args);
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.ok(result.structuredContent);
    // Both supported MCP representations must preserve the exact same facts.
    assert.deepEqual(JSON.parse((result.content as { text: string }[])[0]!.text), result.structuredContent);
    return result.structuredContent as T;
  };
  const observe = async () => (await ok<{ control: PindieControlSnapshot }>("observe")).control;
  return { root, project, peer, endpoint: new URL(`http://127.0.0.1:${handle.port}/mcp`), faux, events, endReached, releaseEnd, call, ok, observe, stopServer: async () => { await peer.close(); await handle!.close(); },
    disableRetry: () => host!.runtime.activeSession.setAutoRetryEnabled(false),
    nativeSteer: (text: string) => host!.runtime.activeSession.steer(text),
    open: async () => { await ok("open_project", { project: "project" }); return observe(); },
    close: async () => {
      releaseEnd.release();
      try { await peer.close(); } finally {
        try { await handle!.close(); } finally { await rm(root, { recursive: true, force: true }); }
      }
    },
  };
}

function durableMeaning(snapshot: PindieControlSnapshot) {
  // Run authority legitimately changes stale→coherent at native agent_start.
  const { authority: _authority, ...meaning } = snapshot.semantic;
  return meaning;
}

function withoutDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutDescriptions);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== "description").map(([key, item]) => [key, withoutDescriptions(item)]));
  return value;
}

test("P0 HTTP: all 13 contracts reject invalid parameters and preserve no-project/stale-lease errors through real Control", { timeout: 30_000 }, async () => {
  const f = await fixture();
  try {
    const { tools } = await f.peer.listTools();
    const baseline = JSON.parse(await readFile(new URL("./fixtures/control-mcp-api-v0.1.json", import.meta.url), "utf8"));
    const schemas = withoutDescriptions(tools.map(({ name, inputSchema, annotations }) => ({ name, inputSchema, annotations }))) as typeof baseline;
    assert.equal(tools.length, 14);
    // Explicitly account for the only additions to the frozen 13-tool API.
    const input = schemas.find((x: { name: string }) => x.name === "pindie_input").inputSchema;
    assert.deepEqual(input.properties.sessionName, { type: "string", minLength: 1, maxLength: 512 });
    const observe = schemas.find((x: { name: string }) => x.name === "pindie_observe").inputSchema;
    assert.deepEqual(observe.properties.view, { type: "string", enum: ["snapshot", "models", "efficiency", "quota"] });
    assert.deepEqual(input.properties.requestId, {type:"string",pattern:"^[A-Za-z0-9_-]{16,80}$"}); const receiptIndex = schemas.findIndex(({ name }: {name: string}) => name === "pindie_read_request"); assert.ok(receiptIndex >= 0); const receiptTool = schemas.splice(receiptIndex, 1)[0]!; assert.deepEqual(receiptTool.inputSchema.properties.requestId, input.properties.requestId); assert.deepEqual(receiptTool.inputSchema.required, ["requestId"]); assert.deepEqual(receiptTool.inputSchema.properties.view, {type:"string",enum:["receipt","evidence"]}); delete input.properties.requestId; delete input.properties.sessionName; delete observe.properties.view;
    assert.deepEqual(schemas, baseline);

    const args: Record<string, Record<string, unknown>> = {
      observe: {}, read_request: {requestId:"m1_fixture_123456789"}, input: { lease: "old", text: "work" },
      respond: { lease: "old", gateKey: "gate", response: "yes" }, stop: { lease: "old" },
      fresh_session: { lease: "old" }, configure: { lease: "old", thinkingLevel: "low" },
      list_projects: {}, open_project: { project: "project" }, create_project: { project: "project" },
      list_sessions: {}, switch_session: { lease: "old", sessionId: "missing" }, read_timeline: {},
      wait: { lease: "old", until: "settled", timeoutSeconds: 1 },
    };
    assert.deepEqual(Object.keys(args).map((x) => `pindie_${x}`).sort(), tools.map((x) => x.name).sort());
    for (const tool of tools) {
      const name = tool.name.slice("pindie_".length), valid = args[name]!;
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.equal((await f.call(name, { ...valid, unknown: true })).isError, true, `${name}: unknown field`);
      for (const required of tool.inputSchema.required ?? []) {
        const missing = { ...valid }; delete missing[required];
        assert.equal((await f.call(name, missing)).isError, true, `${name}: missing ${required}`);
      }
    }
    assert.equal((await f.ok<{ state: string }>("observe")).state, "no_active_project");
    const noQuotaProject = await f.call("observe", { view: "quota" });
    assert.equal(noQuotaProject.isError, true); assert.equal(noQuotaProject.structuredContent?.code, "no_active_project");
    assert.equal((await f.ok<{ activeProject: null }>("list_projects")).activeProject, null);
    for (const name of ["input", "respond", "stop", "fresh_session", "configure", "list_sessions", "switch_session", "read_timeline", "wait"]) {
      const result = await f.call(name, args[name]);
      assert.equal(result.isError, true); assert.equal(result.structuredContent?.code, "no_active_project");
    }
    for (const [name, data, code] of [
      ["open_project", { project: "missing" }, "project_not_found"],
      ["open_project", { project: "../escape" }, "invalid_project"],
      ["create_project", { project: "project" }, "project_exists"],
    ] as const) {
      const result = await f.call(name, data); assert.equal(result.isError, true); assert.equal(result.structuredContent?.code, code);
    }
    const before = await f.open();
    for (const name of ["input", "respond", "stop", "fresh_session", "configure", "switch_session", "wait"]) {
      const result = await f.call(name, args[name]);
      assert.equal(result.isError, true); assert.equal(result.structuredContent?.code, "stale_control_lease", name);
      assert.deepEqual(result.structuredContent?.snapshot, before);
      assert.deepEqual(JSON.parse((result.content as { text: string }[])[0]!.text), result.structuredContent);
    }
    for (const [name, data] of [
      ["observe", { view: "unsupported" }], ["observe", { view: "request" }], ["observe", { requestId: "m1_invalid_12345678" }], ["input", { text: "work", timing: "later" }],
      ["input", { text: "work", sessionName: "x".repeat(513) }],
      ["configure", { model: { provider: "p", modelId: "m", unknown: true } }],
      ["configure", { thinkingLevel: "automatic" }], ["list_sessions", { offset: -1 }],
      ["list_sessions", { limit: 51 }], ["read_timeline", { limit: 0 }],
      ["wait", { until: "settled", timeoutSeconds: 0 }], ["wait", { until: "settled", timeoutSeconds: 31 }],
      ["wait", { until: "settled", timeoutSeconds: 1.5 }], ["wait", { until: "settled", dispatchId: "not-supported" }],
    ] as const) {
      const leased = "lease" in (tools.find((tool) => tool.name === `pindie_${name}`)!.inputSchema.properties ?? {});
      assert.equal((await f.call(name, { ...(leased ? { lease: before.lease } : {}), ...data })).isError, true, `${name}: ${JSON.stringify(data)}`);
    }
    const invalid = await f.call("wait", { lease: before.lease, until: "meaningful_change" });
    assert.equal(invalid.isError, true); assert.equal(invalid.structuredContent?.code, "invalid_request");
    const mismatch = await f.call("respond", { lease: before.lease, gateKey: "absent", response: "yes" });
    assert.equal(mismatch.structuredContent?.code, "human_gate_mismatch");
    const unavailable = await f.call("configure", { lease: before.lease, model: { provider: "absent", modelId: "absent" } });
    assert.equal(unavailable.structuredContent?.code, "model_unavailable");
    const missing = await f.call("switch_session", { lease: before.lease, sessionId: "absent" });
    assert.equal(missing.structuredContent?.code, "session_not_found");
    assert.deepEqual((await f.observe()).dispatches, []);
    assert.deepEqual((await f.observe()).executionConfig, before.executionConfig);
    const quota = await f.ok<{ subscription: { status: string; fiveHour: null; weekly: null }; monitor: { freshness: string } }>("observe", { view: "quota" });
    assert.equal(quota.subscription.status, "unknown");
    assert.equal(quota.subscription.fiveHour, null); assert.equal(quota.subscription.weekly, null);
    assert.equal(quota.monitor.freshness, "unavailable");
    assert.deepEqual(await f.observe(), before); // Optional quota read changes no revision, authority or execution.
    assert.equal((await f.call("observe", { view: "quota", lease: before.lease })).isError, true);
    assert.equal(f.faux.state.callCount, 0); // Rejections and quota reads never invoke even the local provider.
  } finally { await f.close(); }
});

for (const completed of [false, true]) {
  test(`P0 HTTP/native Pi: input→timeout→terminal→timeline with Task ${completed ? "done/passed" : "active/pending"}`, { timeout: 30_000 }, async () => {
    const f = await fixture(completed);
    const providerReady = barrier(), releaseProvider = barrier();
    try {
      const before = await f.open();
      assert.equal(before.semantic.taskStatus, completed ? "done" : "active");
      assert.equal(before.semantic.verificationStatus, completed ? "passed" : "pending");
      f.faux.setResponses([
        async () => { providerReady.release(); await releaseProvider.promise; return fauxAssistantMessage("P0 recorded output"); },
        fauxAssistantMessage("No further action requested"),
      ]);
      const receipt = await f.ok<PindieControlInputResult>("input", { lease: before.lease, text: "Read-only fixture work" });
      await providerReady.promise;
      const id = receipt.dispatch.dispatchId;
      assert.equal(receipt.delivery, "prompt");
      assert.equal(receipt.dispatch.acceptedRevision, before.revision);
      const running = await f.observe();
      const dispatch = running.dispatches.find((x) => x.dispatchId === id)!;
      assert.equal(dispatch.state, "running"); assert.ok(dispatch.runId);
      assert.deepEqual(dispatch.runIds, [dispatch.runId]);
      assert.equal(running.runtime.automaticWorkSettled, false);
      assert.deepEqual(durableMeaning(running), durableMeaning(before)); // Even done/passed cannot settle a live Run.
      const timeout = await f.ok<{ reason: string; snapshot: PindieControlSnapshot }>("wait", { lease: before.lease, until: "settled", timeoutSeconds: 1 });
      assert.equal(timeout.reason, "timeout");
      assert.equal(timeout.snapshot.dispatches.find((x) => x.dispatchId === id)!.state, "running");
      assert.equal(timeout.snapshot.runtime.automaticWorkSettled, false);
      assert.equal(f.faux.state.callCount, 1);

      releaseProvider.release(); await f.endReached.promise;
      const blockComplete = await f.observe();
      const output = blockComplete.dispatches.find((x) => x.dispatchId === id)!.output!;
      assert.equal(output.lifecycle, "complete"); assert.equal(output.entryIds.length, 1);
      assert.equal(blockComplete.dispatches.find((x) => x.dispatchId === id)!.state, "running");
      assert.equal(blockComplete.runtime.automaticWorkSettled, false);
      const stillRunning = await f.ok<{ reason: string; snapshot: PindieControlSnapshot }>("wait", { lease: before.lease, until: "settled", timeoutSeconds: 1 });
      assert.equal(stillRunning.reason, "timeout"); // A completed assistant block is not native settlement.
      assert.equal(stillRunning.snapshot.runtime.automaticWorkSettled, false);
      f.releaseEnd.release();
      const terminal = await f.ok<{ reason: string; snapshot: PindieControlSnapshot }>("wait", { lease: before.lease, until: "settled", timeoutSeconds: 5 });
      assert.equal(terminal.reason, "settled");
      assert.equal(terminal.snapshot.runtime.idle, true);
      assert.equal(terminal.snapshot.runtime.automaticWorkSettled, true);
      assert.equal(terminal.snapshot.runtime.pendingMessageCount, 0);
      const final = terminal.snapshot.dispatches.find((x) => x.dispatchId === id)!;
      assert.equal(final.state, "complete", JSON.stringify({ terminal, events: f.events })); assert.equal(final.runId, dispatch.runId);
      assert.deepEqual(final.runIds, dispatch.runIds);
      assert.deepEqual(final.output?.entryIds.slice(0, output.entryIds.length), output.entryIds);
      assert.equal(final.output?.lifecycle, "complete");
      assert.equal(final.output.entryIds.length, completed ? 1 : 2);
      assert.deepEqual(durableMeaning(terminal.snapshot), durableMeaning(before)); // Execution cannot complete/verify the durable Task.
      const timeline = await f.ok<{ sessionId: string; timeline: UiTimelineBlock[] }>("read_timeline", { limit: 50 });
      assert.equal(timeline.sessionId, terminal.snapshot.session.id);
      const echo = timeline.timeline.filter((b) => b.type === "message" && b.dispatchId === id);
      assert.equal(echo.length, 1); assert.equal(echo[0]!.id, id);
      for (const entryId of final.output!.entryIds) {
        const block = timeline.timeline.find((b) => b.id === entryId);
        assert.ok(block?.type === "message" && block.role === "assistant");
        assert.equal(block.lifecycle, "complete");
        assert.equal(block.text, entryId === output.entryIds[0] ? "P0 recorded output" : "No further action requested");
      }
      assert.equal(terminal.snapshot.latestAssistant?.entryId, final.output!.entryIds.at(-1));
      assert.equal(f.faux.state.callCount, completed ? 1 : 2); // Only native continuation adds a call; timeout retries never replay input.
      assert.deepEqual(f.events.filter((type) => ["agent_start", "agent_end", "agent_settled"].includes(type)),
        completed ? ["agent_start", "agent_end", "agent_settled"]
          : ["agent_start", "agent_end", "agent_start", "agent_end", "agent_settled"]);
      assert.equal(terminal.snapshot.dispatches.length, 1);
    } finally { releaseProvider.release(); await f.close(); }
  });
}

test("P0 HTTP/native Pi: acknowledged busy input is queued then shares the consuming Run and recorded outputs", { timeout: 30_000 }, async () => {
  const f = await fixture(); const ready = barrier(), release = barrier();
  try {
    const before = await f.open();
    f.faux.setResponses([
      async () => { ready.release(); await release.promise; return fauxAssistantMessage("Initial output"); },
      fauxAssistantMessage("Guidance output"),
      fauxAssistantMessage("No further action requested"),
    ]);
    const first = await f.ok<PindieControlInputResult>("input", { lease: before.lease, text: "Initial work" });
    await ready.promise;
    const queued = await f.ok<PindieControlInputResult>("input", { lease: before.lease, text: "Additional guidance" });
    assert.equal(queued.delivery, "steer"); assert.equal(queued.dispatch.state, "queued");
    assert.notEqual(queued.dispatch.dispatchId, first.dispatch.dispatchId);
    assert.equal(queued.snapshot.runtime.pendingMessageCount, 1);
    release.release(); await f.endReached.promise;
    const consumed = await f.observe();
    assert.equal(consumed.runtime.pendingMessageCount, 0);
    assert.deepEqual(consumed.dispatches.map((d) => d.state), ["running", "running"]);
    f.releaseEnd.release();
    const terminal = await f.ok<{ reason: string; snapshot: PindieControlSnapshot }>("wait", { lease: before.lease, until: "settled", timeoutSeconds: 5 });
    assert.equal(terminal.reason, "settled");
    const [a, b] = terminal.snapshot.dispatches;
    assert.ok(a && b); assert.equal(a.state, "complete", JSON.stringify({ terminal, events: f.events })); assert.equal(b.state, "complete", JSON.stringify(terminal));
    assert.equal(a.runId, b.runId); assert.deepEqual(a.runIds, b.runIds);
    assert.equal(a.output?.entryIds.length, 3); assert.deepEqual(a.output, b.output);
    const timeline = await f.ok<{ timeline: UiTimelineBlock[] }>("read_timeline", { limit: 50 });
    for (const id of [a.dispatchId, b.dispatchId, ...a.output!.entryIds]) assert.ok(timeline.timeline.some((block) => block.id === id), id);
    assert.equal(f.faux.state.callCount, 3); // Two consumed inputs plus the native continuation probe.
    assert.deepEqual(f.events.filter((type) => ["agent_start", "agent_end", "agent_settled"].includes(type)),
      ["agent_start", "agent_end", "agent_start", "agent_end", "agent_settled"]);
    assert.equal(terminal.snapshot.runtime.idle, true); assert.equal(terminal.snapshot.runtime.automaticWorkSettled, true);
    assert.equal(terminal.snapshot.semantic.taskStatus, "active"); assert.equal(terminal.snapshot.semantic.verificationStatus, "pending");
  } finally { release.release(); await f.close(); }
});

// P1 adds only missing real-transport/native-event boundaries. Existing mocked
// Control tests remain the evidence for deliberately impossible/lost events.
test("P1 HTTP/native Pi: a continuation error supersedes an earlier complete block without completing the Task", { timeout: 30_000 }, async () => {
  const f = await fixture();
  const continuationReady = barrier(), releaseContinuation = barrier();
  try {
    const before = await f.open();
    f.faux.setResponses([
      fauxAssistantMessage("First block is complete, not the Run"),
      async () => {
        continuationReady.release(); await releaseContinuation.promise;
        return fauxAssistantMessage([], { stopReason: "error", errorMessage: "Fixture invalid request token=p1-private" });
      },
    ]);
    const receipt = await f.ok<PindieControlInputResult>("input", { lease: before.lease, text: "Read-only error fixture" });
    await f.endReached.promise;
    const first = (await f.observe()).dispatches[0]!;
    assert.equal(first.state, "running"); assert.equal(first.output?.lifecycle, "complete");
    f.releaseEnd.release(); await continuationReady.promise;
    const continued = await f.observe();
    assert.equal(continued.dispatches[0]!.runId, first.runId);
    assert.equal(continued.dispatches[0]!.state, "running");
    const timeout = await f.ok<{ reason: string }>("wait", { lease: before.lease, until: "settled", timeoutSeconds: 1 });
    assert.equal(timeout.reason, "timeout"); assert.equal(f.faux.state.callCount, 2);
    releaseContinuation.release();
    const terminal = await f.ok<{ reason: string; snapshot: PindieControlSnapshot }>("wait", { lease: before.lease, until: "settled", timeoutSeconds: 5 });
    assert.equal(terminal.reason, "settled");
    const dispatch = terminal.snapshot.dispatches[0]!;
    assert.equal(dispatch.dispatchId, receipt.dispatch.dispatchId);
    assert.equal(dispatch.state, "error"); assert.equal(dispatch.output?.lifecycle, "error");
    assert.deepEqual(dispatch.runIds, first.runIds); assert.equal(dispatch.output.entryIds.length, 2);
    assert.equal(dispatch.output.errorMessage, "Fixture invalid request token=[REDACTED]");
    assert.equal(dispatch.output.failure?.category, "unknown");
    assert.equal(dispatch.output.failure?.provider, "p0-fixture");
    assert.deepEqual(terminal.snapshot.latestAssistant?.lifecycle === "error" && terminal.snapshot.latestAssistant.failure, dispatch.output.failure);
    assert.deepEqual(durableMeaning(terminal.snapshot), durableMeaning(before));
    assert.equal(terminal.snapshot.runtime.idle, true); assert.equal(terminal.snapshot.runtime.automaticWorkSettled, true);
    const timeline = await f.ok<{ timeline: UiTimelineBlock[] }>("read_timeline", { limit: 50 });
    for (const id of dispatch.output.entryIds) assert.ok(timeline.timeline.some((block) => block.id === id));
    assert.ok(!JSON.stringify({ terminal, timeline }).includes("p1-private"));
    assert.equal(f.faux.state.callCount, 2); assert.equal(terminal.snapshot.dispatches.length, 1);
    assert.deepEqual(f.events.filter((type) => ["agent_start", "agent_end", "agent_settled"].includes(type)),
      ["agent_start", "agent_end", "agent_start", "agent_end", "agent_settled"]);
  } finally { releaseContinuation.release(); await f.close(); }
});

test("P1 HTTP/native Pi: stop cancels running and identical queued inputs; fresh Session rejects old lease without replay", { timeout: 30_000 }, async () => {
  const f = await fixture(); const ready = barrier(), aborted = barrier();
  try {
    const before = await f.open();
    f.faux.setResponses([async (_context, options) => {
      ready.release();
      if (!options?.signal?.aborted) await new Promise<void>((resolve) => {
        options!.signal!.addEventListener("abort", () => { aborted.release(); resolve(); }, { once: true });
      });
      return fauxAssistantMessage("Never delivered as a successful answer");
    }]);
    const main = await f.ok<PindieControlInputResult>("input", { lease: before.lease, text: "Cancellable work" });
    await ready.promise;
    const steer = await f.ok<PindieControlInputResult>("input", { lease: before.lease, text: "identical guidance" });
    const follow = await f.ok<PindieControlInputResult>("input", { lease: before.lease, text: "identical guidance", timing: "after_current_run" });
    assert.equal(steer.delivery, "steer"); assert.equal(follow.delivery, "followUp");
    assert.equal(steer.dispatch.state, "queued"); assert.equal(follow.dispatch.state, "queued");
    assert.notEqual(steer.dispatch.dispatchId, follow.dispatch.dispatchId);
    const busyFresh = await f.call("fresh_session", { lease: before.lease });
    assert.equal(busyFresh.isError, true); assert.equal(busyFresh.structuredContent?.code, "unsafe_runtime_state");
    assert.equal((await f.observe()).runtime.pendingMessageCount, 2);
    f.releaseEnd.release();
    const stopped = await f.ok<{ stopped: boolean; cleared: { steering: number; followUp: number }; snapshot: PindieControlSnapshot }>("stop", { lease: before.lease });
    await aborted.promise;
    assert.equal(stopped.stopped, true); assert.deepEqual(stopped.cleared, { steering: 1, followUp: 1 });
    assert.deepEqual(stopped.snapshot.dispatches.map((d) => d.dispatchId), [main.dispatch.dispatchId, steer.dispatch.dispatchId, follow.dispatch.dispatchId]);
    assert.deepEqual(stopped.snapshot.dispatches.map((d) => d.state), ["cancelled", "cancelled", "cancelled"]);
    assert.ok(stopped.snapshot.dispatches.every((d) => d.output?.failure === undefined));
    assert.deepEqual(durableMeaning(stopped.snapshot), durableMeaning(before));
    assert.equal(stopped.snapshot.runtime.pendingMessageCount, 0); assert.equal(f.faux.state.callCount, 1);
    const settled = await f.ok<{ reason: string; snapshot: PindieControlSnapshot }>("wait", { lease: before.lease, until: "settled", timeoutSeconds: 1 });
    assert.equal(settled.reason, "settled"); assert.equal(settled.snapshot.dispatches[0]!.state, "cancelled");
    const fresh = await f.ok<{ cancelled: boolean; snapshot: PindieControlSnapshot }>("fresh_session", { lease: before.lease });
    assert.equal(fresh.cancelled, false); assert.notEqual(fresh.snapshot.lease, before.lease);
    assert.notEqual(fresh.snapshot.session.id, before.session.id); assert.deepEqual(fresh.snapshot.dispatches, []);
    for (const [name, args] of [["input", { text: "Do not deliver" }], ["wait", { until: "settled", timeoutSeconds: 1 }], ["stop", {}]] as const) {
      const stale = await f.call(name, { lease: before.lease, ...args });
      assert.equal(stale.isError, true); assert.equal(stale.structuredContent?.code, "stale_control_lease");
    }
    assert.equal(f.faux.state.callCount, 1); assert.deepEqual((await f.observe()).dispatches, []);
  } finally { f.releaseEnd.release(); await f.close(); }
});

test("P1 HTTP/native Pi: identical steer and followUp remain distinct through real queue consumption", { timeout: 30_000 }, async () => {
  const f = await fixture(true); const ready = barrier(), release = barrier(), steerReady = barrier(), releaseSteer = barrier();
  try {
    const before = await f.open();
    f.faux.setResponses([
      async () => { ready.release(); await release.promise; return fauxAssistantMessage("Initial output"); },
      async () => { steerReady.release(); await releaseSteer.promise; return fauxAssistantMessage("Steer output"); },
      fauxAssistantMessage("Follow-up output"),
    ]);
    await f.ok<PindieControlInputResult>("input", { lease: before.lease, text: "Initial work" }); await ready.promise;
    const steer = await f.ok<PindieControlInputResult>("input", { lease: before.lease, text: "same text" });
    const follow = await f.ok<PindieControlInputResult>("input", { lease: before.lease, text: "same text", timing: "after_current_run" });
    release.release(); await steerReady.promise;
    const consuming = await f.observe();
    assert.equal(consuming.dispatches.find((d) => d.dispatchId === steer.dispatch.dispatchId)!.state, "running");
    assert.equal(consuming.dispatches.find((d) => d.dispatchId === follow.dispatch.dispatchId)!.state, "queued");
    assert.equal(consuming.runtime.pendingMessageCount, 1);
    releaseSteer.release(); await f.endReached.promise; f.releaseEnd.release();
    const terminal = await f.ok<{ reason: string; snapshot: PindieControlSnapshot }>("wait", { lease: before.lease, until: "settled", timeoutSeconds: 5 });
    assert.equal(terminal.reason, "settled");
    assert.deepEqual(terminal.snapshot.dispatches.map((d) => d.state), ["complete", "complete", "complete"]);
    assert.equal(new Set(terminal.snapshot.dispatches.map((d) => d.dispatchId)).size, 3);
    assert.equal(new Set(terminal.snapshot.dispatches.map((d) => d.runId)).size, 1);
    assert.equal(f.faux.state.callCount, 3);
    assert.deepEqual(durableMeaning(terminal.snapshot), durableMeaning(before));
    const timeline = await f.ok<{ timeline: UiTimelineBlock[] }>("read_timeline", { limit: 50 });
    for (const receipt of [steer, follow]) {
      const matches = timeline.timeline.filter((block) => block.id === receipt.dispatch.dispatchId);
      assert.equal(matches.length, 1);
    }
  } finally { release.release(); releaseSteer.release(); await f.close(); }
});


test("P3 HTTP/native Pi: final failure evidence is scoped, unverified and never quota telemetry", { timeout: 60_000 }, async () => {
  const f = await fixture(true, "openai");
  try {
    const before = await f.open();
    f.disableRetry(); // Fixture-local settings only: classify the final failed attempt, not a recovered retry.
    f.releaseEnd.release();
    const cases = [
      ["subscription_sharing_usage_limit_exceeded", "subscription_limit"],
      ["subscription_sharing_workplace_individual_usage_limit_exceeded", "subscription_limit"],
      ["OpenAI API error (429): rate_limit_exceeded", "rate_limit"],
      ["insufficient_quota", "billing_or_quota"],
      ["OpenAI API error (401): invalid credentials", "authentication"],
      ["OpenAI API error (403): forbidden", "permission"],
      ["ECONNRESET", "network_or_upstream"],
      ["ambiguous quota timeout permission prose", "unknown"],
    ];
    for (const [diagnostic, category] of cases) {
      f.faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: diagnostic! })]);
      const receipt = await f.ok<PindieControlInputResult>("input", { lease: before.lease, text: "identical input" });
      const terminal = await f.ok<{ reason: string; snapshot: PindieControlSnapshot }>("wait", { lease: before.lease, until: "settled", timeoutSeconds: 5 });
      assert.equal(terminal.reason, "settled");
      const latest = terminal.snapshot.latestAssistant as unknown as { failure?: Record<string, unknown> };
      assert.equal(latest.failure?.category, category);
      assert.equal(latest.failure?.provider, "openai");
      assert.equal(latest.failure?.confidence, "unverified");
      assert.equal(latest.failure?.evidenceKind, "assistant_error_message");
      assert.equal(typeof latest.failure?.observedAt, "number");
      const dispatch = terminal.snapshot.dispatches.find(d => d.dispatchId === receipt.dispatch.dispatchId)!;
      assert.equal(dispatch.state, "error");
      assert.deepEqual((dispatch.output as unknown as { failure: unknown }).failure, latest.failure);
      const timeline = await f.ok<{ timeline: (UiTimelineBlock & { failure?: unknown })[] }>("read_timeline", { limit: 50 });
      assert.deepEqual(timeline.timeline.find(b => b.id === dispatch.output!.entryIds.at(-1))?.failure, latest.failure);
      assert.deepEqual(durableMeaning(terminal.snapshot), durableMeaning(before));
      const quota = await f.ok<{ subscription: { status: string; fiveHour: null; weekly: null } }>("observe", { view: "quota" });
      assert.equal(quota.subscription.status, "unknown"); assert.equal(quota.subscription.fiveHour, null); assert.equal(quota.subscription.weekly, null);
    }
    f.faux.setResponses([fauxAssistantMessage("successful next Run")]);
    await f.ok("input", { lease: before.lease, text: "identical input" });
    const success = await f.ok<{ snapshot: PindieControlSnapshot }>("wait", { lease: before.lease, until: "settled", timeoutSeconds: 5 });
    assert.equal((success.snapshot.latestAssistant as unknown as { failure?: unknown }).failure, undefined);
    const fresh = await f.ok<{ snapshot: PindieControlSnapshot }>("fresh_session", { lease: before.lease });
    assert.equal(fresh.snapshot.latestAssistant, null);
    assert.deepEqual(fresh.snapshot.dispatches, []);
    assert.equal(f.faux.state.callCount, cases.length + 1);
  } finally { await f.close(); }
});

test("P3 HTTP/native Pi: transient retry errors are not final failure evidence", { timeout: 30_000 }, async () => {
  const f = await fixture(true, "openai");
  const retried = barrier(), release = barrier();
  try {
    const before = await f.open(); f.releaseEnd.release();
    f.faux.setResponses([
      fauxAssistantMessage([], { stopReason: "error", errorMessage: "OpenAI API error (429): rate_limit_exceeded" }),
      async () => { retried.release(); await release.promise; return fauxAssistantMessage("retry recovered"); },
    ]);
    await f.ok("input", { lease: before.lease, text: "Retry only in isolated faux provider" });
    await retried.promise;
    const during = await f.observe();
    assert.equal((during.latestAssistant as { failure?: unknown } | null)?.failure, undefined);
    assert.ok(during.dispatches.every(d => d.output?.failure === undefined));
    release.release();
    const terminal = await f.ok<{ snapshot: PindieControlSnapshot }>("wait", { lease: before.lease, until: "settled", timeoutSeconds: 5 });
    assert.equal(terminal.snapshot.dispatches[0]?.state, "complete");
    assert.equal(terminal.snapshot.dispatches[0]?.output?.failure, undefined);
    const timeline = await f.ok<{ timeline: UiTimelineBlock[] }>("read_timeline", { limit: 50 });
    assert.ok(timeline.timeline.every(b => b.type !== "message" || b.failure === undefined));
    assert.equal(f.faux.state.callCount, 2);
  } finally { release.release(); await f.close(); }
});

test("M1 HTTP: one reservation, same receipt on reconnect, rebind, and server restart", { timeout: 25_000 }, async () => {
  const f = await fixture(false, "m1-restart");
  const next = new Client({ name: "m1-restarted", version: "1" });
  let restarted: Awaited<ReturnType<typeof startControlMcpProcess>> | undefined;
  try {
    const requestId = "m1_restart_123456789";
    assert.deepEqual(await f.ok("read_request", { requestId }), { requestId, state: "not_found" });
    const before = await f.open();
    f.releaseEnd.release();
    f.faux.setResponses(Array.from({ length: 10 }, (_, i) => fauxAssistantMessage(`M1 result ${i}`)));
    const arg = { lease: before.lease, requestId, text: "M1 single dispatch", timing: "now" };
    // The first HTTP result represents the server response lost to a caller.
    const [lost, retry] = await Promise.all([f.ok("input", arg), f.ok("input", arg)]);
    assert.deepEqual(retry, lost);
    assert.match((lost as { dispatchId: string }).dispatchId, /control/);
    assert.equal((lost as { state: string }).state, "accepted");
    assert.deepEqual(await f.ok("read_request", { requestId }), lost);
    assert.deepEqual((await f.call("input", { ...arg, text: "wrong payload" })).structuredContent?.code, "request_id_conflict");
    await f.ok("wait", { lease: before.lease, until: "settled", timeoutSeconds: 5 });
    assert.equal((await f.observe()).dispatches.length, 1);
    assert.deepEqual((await f.ok<{ projects: {name:string}[] }>("list_projects")).projects.map(p => p.name), ["project"]);
    assert.equal((await f.call("open_project", {project: ".pindie-control-receipts"})).isError, true);
    await f.ok("fresh_session", { lease: before.lease });
    assert.deepEqual((await f.observe()).dispatches, []);
    assert.deepEqual(await f.ok("input", arg), lost); // original lease is stale, but this is not a new submission
    await f.stopServer();
    restarted = await startControlMcpProcess({
      workspaceRoot: join(f.root, "workspace"), port: 0,
      createHost: async () => { throw new Error("Receipt recovery must not start Pi"); },
    });
    await next.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${restarted.port}/mcp`)));
    assert.deepEqual((await next.callTool({ name: "pindie_read_request", arguments: { requestId } })).structuredContent, lost);
    assert.deepEqual((await next.callTool({ name: "pindie_input", arguments: arg })).structuredContent, lost);
    assert.equal((await next.callTool({ name: "pindie_observe", arguments: {} })).structuredContent?.state, "no_active_project");
  } finally {
    try { await next.close(); } finally { try { await restarted?.close(); } finally { await f.close(); } }
  }
});

test("M1 HTTP: a durable pre-delivery reservation never auto-replays after ambiguity", {timeout:25000}, async () => {
  const f = await fixture(false, "m1-unknown");
  try {
    const before = await f.open();
    const arg = { lease: before.lease, requestId: "m1_ambiguous_123456789", text: "uncertain native submission", timing: "now" } as const;
    const { ControlRequestStore, controlInputFingerprint } = await import("../src/control-request-store.ts");
    const original = new ControlRequestStore(join(f.root,"workspace"));
    const reopened = new ControlRequestStore(join(f.root,"workspace"));
    const [a,b] = await Promise.all([
      original.reserve(arg.requestId, controlInputFingerprint(arg)), reopened.reserve(arg.requestId, controlInputFingerprint(arg)),
    ]);
    assert.equal(Number(a.created)+Number(b.created), 1);
    assert.deepEqual(await f.ok("input",arg), {requestId:arg.requestId,state:"delivery_unknown"});
    assert.deepEqual(await f.ok("read_request",{requestId:arg.requestId}), {requestId:arg.requestId,state:"delivery_unknown"});
    assert.equal((await f.observe()).dispatches.length,0);
    assert.equal(f.faux.state.callCount,0);
  } finally {await f.close();}
});

test("M2 HTTP: request report tracks only correlated Run evidence and retains facts across rebind/restart", {timeout:25000}, async () => {
  const f = await fixture(false, "m2-evidence");
  const next = new Client({name:"m2-restarted",version:"1"});
  let restarted: Awaited<ReturnType<typeof startControlMcpProcess>> | undefined;
  const sourceReached = barrier(), sourceRelease = barrier();
  const requestId = "m2_exact_dispatch_1234567";
  const read = () => f.ok<import("../src/control-request-evidence.ts").ControlRequestReport>("read_request",{requestId,view:"evidence"});
  try {
    const before = await f.open(); f.releaseEnd.release();
    assert.deepEqual((await read()).evidence,{source:"unavailable",reason:"no_dispatch_receipt"});
    f.faux.setResponses([async()=>{sourceReached.release(); await sourceRelease.promise; return fauxAssistantMessage("M2 scoped output");},
      ...Array.from({length:8},()=>fauxAssistantMessage("M2 older run continuation"))]);
    const keyed = f.ok<import("../src/control-request-store.ts").ControlRequestReceipt>("input",
      {requestId,lease:before.lease,text:"M2 scoped input",timing:"now"});
    await sourceReached.promise;
    const receipt = await keyed;
    const during = await read();
    assert.deepEqual(during.receipt,receipt);
    assert.equal(during.evidence.source,"live");
    if(during.evidence.source !== "live") throw new Error("Expected live evidence");
    assert.equal(during.evidence.execution.state,"running");
    assert.deepEqual(during.evidence.outputPreviews,[]);
    assert.deepEqual(during.semantic,{task:"unverified",verification:"not_attributed",humanGate:"not_attributed"});
    sourceRelease.release();
    await f.ok("wait",{lease:before.lease,until:"settled",timeoutSeconds:5});
    const settled = await read();
    if(settled.evidence.source !== "live") throw new Error("Expected live settled evidence");
    assert.equal(settled.evidence.execution.state,"complete");
    assert.ok(settled.evidence.execution.runIds.length > 0);
    assert.ok(settled.evidence.outputPreviews.some(p=>p.text==="M2 scoped output"));
    assert.ok(settled.evidence.outputPreviews.every(p=>settled.evidence.source==="live" &&
      settled.evidence.execution.outputEntryIds.includes(p.entryId)));
    f.faux.setResponses(Array.from({length:8},()=>fauxAssistantMessage("M2 unrelated output")));
    await f.ok("input",{lease:before.lease,text:"M2 unrelated input"});
    await f.ok("wait",{lease:before.lease,until:"settled",timeoutSeconds:5});
    const after = await read();
    if(after.evidence.source !== "live") throw new Error("Expected correlated live evidence");
    assert.deepEqual(after.evidence.execution.outputEntryIds,settled.evidence.execution.outputEntryIds);
    assert.ok(after.evidence.outputPreviews.every(p=>p.text!=="M2 unrelated output"));
    await f.ok("fresh_session",{lease:before.lease});
    const archived = await read();
    if(archived.evidence.source !== "last_recorded") throw new Error("Expected archived execution facts");
    assert.equal(archived.evidence.execution.state,"complete");
    assert.deepEqual(archived.evidence.execution.outputEntryIds,settled.evidence.execution.outputEntryIds);
    assert.deepEqual(archived.evidence.outputPreviews,[]);
    await f.stopServer();
    restarted = await startControlMcpProcess({
      workspaceRoot:join(f.root,"workspace"),port:0,
      createHost:async()=>{throw new Error("Evidence lookup must not start Pi");},
    });
    await next.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${restarted.port}/mcp`)));
    const recovered = await next.callTool({name:"pindie_read_request",arguments:{requestId,view:"evidence"}});
    assert.deepEqual(recovered.structuredContent,archived);
  } finally {
    sourceRelease.release();
    try { await next.close(); } finally { try { await restarted?.close(); } finally { await f.close(); } }
  }
});

test("M2 receipts: old receipts and stale or foreign-epoch observations never invent newer evidence", async () => {
  const root=await mkdtemp(join(tmpdir(),"pindie-m2-receipts-"));
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const { CONTROL_RECEIPT_DIRECTORY, ControlRequestStore } = await import("../src/control-request-store.ts");
    const dir=join(root,CONTROL_RECEIPT_DIRECTORY);
    await mkdir(dir);
    const db=new DatabaseSync(join(dir,"requests.sqlite"));
    try {
      db.exec(`CREATE TABLE receipts (request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, state TEXT NOT NULL,
        dispatch_id TEXT, delivery TEXT, reason TEXT);
        INSERT INTO receipts VALUES ('m1_legacy_evidence_key','opaque','accepted','same-dispatch','prompt',NULL);`);
    } finally {db.close();}
    const store = new ControlRequestStore(root);
    assert.equal((await store.lookup("m1_legacy_evidence_key")).state,"accepted");
    assert.equal(await store.lookupExecution("m1_legacy_evidence_key"),null);
    const requestId="m2_new_evidence_key";
    const receipt={requestId,state:"accepted",dispatchId:"same-dispatch",delivery:"prompt"} as const;
    assert.equal((await store.reserve(requestId,"opaque")).created,true);
    const observed={
      project:"project", sessionId:"same-native-session",dispatchId:"same-dispatch",state:"running",observedRevision:2,
      runIds:["exact-run"],outputEntryIds:[],outputLifecycle:null,referencesTruncated:false,
    } as const;
    await store.finish(receipt,{epoch:"binding-one",execution:observed});
    await store.advanceExecution(requestId,{epoch:"binding-one",execution:{...observed,observedRevision:3,state:"complete",outputLifecycle:"complete"}});
    await store.advanceExecution(requestId,{epoch:"binding-one",execution:{...observed,observedRevision:2,state:"error"}});
    await store.advanceExecution(requestId,{epoch:"binding-two",execution:{...observed,observedRevision:900,state:"error"}});
    const evidence=await new ControlRequestStore(root).lookupExecution(requestId);
    assert.equal(evidence?.epoch,"binding-one");
    assert.equal(evidence?.execution.observedRevision,3);
    assert.equal(evidence?.execution.state,"complete");
    assert.equal(await store.lookupExecution("m1_legacy_evidence_key"),null);
  } finally {await rm(root,{recursive:true,force:true});}
});

test("semantic occurrence identity survives the actual Host presentation and Control wire", async () => {
  const f = await fixture(false,"m2-b-proof-wire");
  const instanceId="00000000-0000-4000-8000-000000000006";
  const occurrenceId="00000000-0000-4000-8000-000000000007";
  try {
    const state=taskState(false);
    state.task!.instanceId=instanceId;
    state.task!.humanGate={kind:"approval",question:"Apply this scoped change?",options:["Yes","No"],occurrenceId};
    await new FileStateStore({baseDir:join(f.root,"states")}).save(f.project,state);
    const snapshot=await f.open();
    assert.equal(snapshot.semantic.taskInstanceId,instanceId);
    assert.ok(snapshot.semantic.humanGate?.key.endsWith(`occurrence:${occurrenceId}`));
    assert.equal(f.faux.state.callCount,0);
  } finally {await f.close();}
});

test("M2 origin: an actual keyed Pi prompt commits one matching Task and exposes only its current Gate", {timeout:25000}, async () => {
  const f=await fixture(true,"m2-unique-origin");
  try {
    const before=await f.open();
    f.releaseEnd.release();
    const requestId="m2_origin_exact_123456";
    f.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("pindie_task_start",{goal:"Exact request Task",successCriteria:["Test one condition"]}),{stopReason:"toolUse"}),
      fauxAssistantMessage(fauxToolCall("pindie_gate_open",{kind:"approval",question:"Apply the scoped change?"}),{stopReason:"toolUse"}),
      ...Array.from({length:6},()=>fauxAssistantMessage("Scoped evidence only.")),
    ]);
    await f.ok("input",{requestId,lease:before.lease,text:"Start a new scoped Task; ask me before applying the change.",timing:"now"});
    await f.ok("wait",{lease:before.lease,until:"settled",timeoutSeconds:5});
    const state=await new FileStateStore({baseDir:join(f.root,"states")}).load(f.project);
    assert.equal(state.task?.goal,"Exact request Task");
    assert.equal(state.task?.dispatchOrigin?.requestId,requestId);
    assert.ok(state.task?.humanGate?.occurrenceId);
    const report=await f.ok<import("../src/control-request-evidence.ts").ControlRequestReport>("read_request",{requestId,view:"evidence"});
    if(report.semantic.task==="unverified" || report.semantic.verification==="not_attributed") throw new Error("No proven task: "+JSON.stringify(report));
    assert.equal(report.semantic.task.instanceId,state.task?.instanceId);
    assert.equal(report.semantic.verification.status,"pending");
    assert.notEqual(report.semantic.humanGate,"not_attributed");
    if(report.semantic.humanGate==="not_attributed") throw new Error("No current Gate");
    assert.equal(report.semantic.humanGate.occurrenceId,state.task?.humanGate?.occurrenceId);
    // A separate authoritative writer changed the Gate; the live projection
    // must never authorize the old occurrence based on a matching question.
    const rotated=structuredClone(state);
    rotated.task!.humanGate!.occurrenceId="00000000-0000-4000-8000-000000000088";
    await new FileStateStore({baseDir:join(f.root,"states")}).save(f.project,rotated);
    const staleGate=await f.ok<import("../src/control-request-evidence.ts").ControlRequestReport>("read_request",{requestId,view:"evidence"});
    assert.notEqual(staleGate.semantic.task,"unverified");
    assert.equal(staleGate.semantic.humanGate,"not_attributed");
    const unknown=await f.ok<import("../src/control-request-evidence.ts").ControlRequestReport>("read_request",
      {requestId:"m2_unrelated_12345678",view:"evidence"});
    assert.deepEqual(unknown.semantic,{task:"unverified",verification:"not_attributed",humanGate:"not_attributed"});
  } finally {await f.close();}
});

for (const path of ["control","native"] as const)
test(`M2 origin: ${path} steering makes a shared native Run unattributable`, {timeout:25000},async()=>{
  const f=await fixture(true,"m2-mixed-origin");
  const entered=barrier(), release=barrier();
  try {
    const before=await f.open();
    f.releaseEnd.release();
    const requestId="m2_origin_mixed_123456";
    f.faux.setResponses([
      async()=>{entered.release();await release.promise;return fauxAssistantMessage("First turn");},
      fauxAssistantMessage(fauxToolCall("pindie_task_start",{goal:"Mixed input Task",successCriteria:["Test"]}),{stopReason:"toolUse"}),
      ...Array.from({length:8},()=>fauxAssistantMessage("Mixed Run report.")),
    ]);
    const original=f.ok("input",{requestId,lease:before.lease,text:"Consider starting a scoped Task.",timing:"now"});
    await entered.promise;
    await original;
    const text="Another user instruction before the Task starts.";
    if(path==="control") {
      const injected=await f.ok<PindieControlInputResult>("input",{lease:before.lease,text,timing:"now"});
      assert.equal(injected.delivery,"steer");
    } else assert.equal(await f.nativeSteer(text),"queued");
    release.release();
    await f.ok("wait",{lease:before.lease,until:"settled",timeoutSeconds:5});
    const state=await new FileStateStore({baseDir:join(f.root,"states")}).load(f.project);
    assert.equal(state.task?.goal,"Mixed input Task");
    assert.ok(state.task?.instanceId);
    assert.equal(state.task.dispatchOrigin,undefined);
    const report=await f.ok<import("../src/control-request-evidence.ts").ControlRequestReport>("read_request",{requestId,view:"evidence"});
    assert.notEqual(report.evidence.source,"unavailable");
    assert.deepEqual(report.semantic,{task:"unverified",verification:"not_attributed",humanGate:"not_attributed"});
  } finally {release.release();await f.close();}
});

test("M2 origin: verified completion comes from a real scoped observation, not assistant prose", {timeout:25000},async()=>{
  const f=await fixture(true,"m2-verified-origin");
  try {
    await writeFile(join(f.project,"evidence.txt"),"independent fixture evidence\n","utf8");
    const before=await f.open();
    f.releaseEnd.release();
    const requestId="m2_origin_verify_123456";
    const tool=(name:string,args:Record<string,unknown>)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:"toolUse"});
    f.faux.setResponses([
      tool("pindie_task_start",{goal:"Verify fixture content",successCriteria:["Observe the fixture evidence"]}),
      tool("read",{path:"evidence.txt"}),
      (context)=>{
        const text=context.messages.flatMap(m=>m.role==="toolResult"?m.content:[])
          .flatMap(p=>p.type==="text"?[p.text]:[]).join("\n");
        const ref=text.match(/Pindie evidence ref: ([^\]\s]+)/)?.[1];
        assert.ok(ref,"expected a real Pindie observation evidence ref");
        return tool("pindie_verification_record",{check:{name:"fixture file read",status:"passed",covers:["c1"],evidenceRefs:[ref]}});
      },
      tool("pindie_task_complete",{summary:"Observed fixture evidence and recorded the passing verification."}),
      ...Array.from({length:6},()=>fauxAssistantMessage("Fixture work done.")),
    ]);
    await f.ok("input",{requestId,lease:before.lease,text:"Start a new Task and verify the contents of evidence.txt; finish after recording evidence.",timing:"now"});
    await f.ok("wait",{lease:before.lease,until:"settled",timeoutSeconds:5});
    const report=await f.ok<import("../src/control-request-evidence.ts").ControlRequestReport>("read_request",{requestId,view:"evidence"});
    if(report.semantic.task==="unverified" || report.semantic.verification==="not_attributed") throw new Error(JSON.stringify(report));
    assert.equal(report.semantic.task.status,"done");
    assert.deepEqual(report.semantic.verification,{source:"pindie_task",status:"passed",progress:{covered:1,total:1}});
    assert.equal(report.semantic.humanGate,"not_attributed");
  } finally {await f.close();}
});

type PilotOption = "summary" | "checklist";
const pilotText: Record<PilotOption, string> = {
  summary: "Rerun the focused Control check before rollout.\n",
  checklist: "- [ ] Rerun the focused Control check\n- [ ] Review the evidence before rollout\n",
};

async function runBridgePilot(choose: (gate: { occurrenceId: string; question: string }) => Promise<PilotOption>) {
  const f = await fixture(true, "m3-bridge-pilot");
  const sendingPeer = new Client({ name: "m3-sender", version: "1" });
  const requestId = "m3_fixture_handoff_00001";
  const question = "Which format should the isolated handoff note use?";
  let dispatchPosts = 0;
  const tool = (name: string, args: Record<string, unknown> = {}) =>
    fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
  const read = () => f.ok<ControlRequestReport>("read_request", { requestId, view: "evidence" });
  // Control wait intentionally prioritizes a Gate even during its answer Run.
  const waitForIdle = async (expectedLease: string) => {
    const deadline = Date.now() + 5_000;
    do {
      const snapshot = await f.observe();
      assert.equal(snapshot.lease, expectedLease);
      if (snapshot.runtime.idle && snapshot.runtime.automaticWorkSettled &&
          snapshot.runtime.pendingMessageCount === 0) return snapshot;
      await delay(20);
    } while (Date.now() < deadline);
    throw new Error("Isolated Pindie did not settle");
  };
  try {
    const before = await f.open();
    f.releaseEnd.release();
    assert.ok(before.runtime.idle && before.runtime.automaticWorkSettled);
    assert.equal(before.runtime.pendingMessageCount, 0);
    assert.equal(before.semantic.humanGate, null);
    assert.equal(before.recovery.quotaWaiting, null);

    f.faux.setResponses([
      tool("pindie_task_start", { goal: "Write the isolated handoff note", successCriteria: ["Read back the chosen format"] }),
      tool("pindie_gate_open", { kind: "decision", question, options: Object.keys(pilotText) }),
    ]);
    await sendingPeer.connect(new StreamableHTTPClientTransport(f.endpoint, {
      fetch: async (url, init) => {
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
        if (body?.method !== "tools/call" || body.params?.name !== "pindie_input") return fetch(url, init);
        dispatchPosts += 1;
        const reply = await fetch(url, init);
        assert.equal(reply.ok, true);
        await reply.arrayBuffer(); // Drain the server reply; neither SDK nor operator may see its content.
        throw new Error("M3: dispatched HTTP reply dropped");
      },
    }));
    await assert.rejects(sendingPeer.callTool({ name: "pindie_input", arguments: {
      requestId, lease: before.lease, timing: "now",
      text: "Start a Task to write an isolated handoff note. Ask me which format to use before writing it.",
    } }), /dispatched HTTP reply dropped/);
    await sendingPeer.close();

    // Recover through a separate connection. Never send the original prompt again.
    const recovered = await read();
    assert.equal(recovered.receipt.state, "accepted");
    await waitForIdle(before.lease);
    const paused = await read();
    assert.deepEqual(paused.receipt, recovered.receipt);
    assert.equal((await f.observe()).dispatches.length, 1);
    assert.equal(dispatchPosts, 1);
    assert.deepEqual(await readdir(f.project), []);
    assert.notEqual(paused.semantic.task, "unverified");
    if (paused.semantic.task === "unverified") throw new Error("Task not proven");
    assert.equal(paused.semantic.task.status, "waiting_human");
    assert.equal(paused.semantic.verification.status, "pending");
    const gate = paused.semantic.humanGate;
    if (gate === "not_attributed") throw new Error("Current Gate not proven");
    assert.equal(gate.question, question);
    assert.equal(gate.taskInstanceId, paused.semantic.task.instanceId);
    assert.deepEqual(gate.options, ["summary", "checklist"]);
    assert.ok(gate.occurrenceId);
    const selection = await choose(gate);

    // Never forward a cached choice to a different occurrence or binding.
    const current = await read();
    assert.deepEqual(current.semantic.humanGate, gate);
    assert.equal((await f.observe()).lease, before.lease);
    const stale = await f.call("respond", { lease: before.lease, gateKey: gate.key + "-stale", response: selection });
    assert.equal(stale.isError, true);
    assert.equal(stale.structuredContent?.code, "human_gate_mismatch");
    assert.deepEqual(await readdir(f.project), []);

    let decodedChoice: PilotOption | undefined;
    f.faux.setResponses([
      (context) => {
        const value = context.messages.flatMap(m => m.role !== "user" ? [] :
          [typeof m.content === "string" ? m.content : m.content.flatMap(p => p.type === "text" ? [p.text] : []).join("")])
          .filter(text => !text.startsWith("<PINDIE_RUN_BASELINE>")).at(-1);
        assert.ok(value === "summary" || value === "checklist", "expected the exact human choice");
        decodedChoice = value;
        return tool("pindie_gate_resolve");
      },
      () => {
        assert.ok(decodedChoice);
        return tool("write", { path: "handoff-note.txt", content: pilotText[decodedChoice] });
      },
      tool("read", { path: "handoff-note.txt" }),
      (context) => {
        const output = context.messages.findLast(m => m.role === "toolResult" && m.toolName === "read");
        assert.ok(output?.role === "toolResult");
        const readBack = output.content.flatMap(p => p.type === "text" ? [p.text] : []).join("\n");
        assert.ok(decodedChoice);
        assert.ok(readBack.includes(pilotText[decodedChoice].trim()));
        const ref = readBack.match(/Pindie evidence ref: ([^\]\s]+)/)?.[1];
        assert.ok(ref);
        return tool("pindie_verification_record", { check: { name: "read back note", status: "passed", covers: ["c1"], evidenceRefs: [ref] } });
      },
      tool("pindie_task_complete", { summary: "Wrote and verified the chosen note format." }),
      fauxAssistantMessage("Handoff note verified."),
    ]);
    const answered = await f.ok<PindieControlInputResult>("respond", { lease: before.lease, gateKey: gate.key, response: selection });
    assert.equal(answered.delivery, "prompt");
    await waitForIdle(before.lease);
    const delivered = await read();
    assert.deepEqual(delivered.receipt, paused.receipt);
    assert.equal(paused.evidence.source, "live");
    assert.equal(delivered.evidence.source, "live");
    // Later observations may increase the global revision; they cannot claim the answer Run.
    const { observedRevision: oldRevision, ...originalRun } = paused.evidence.execution;
    const { observedRevision: newRevision, ...afterAnswer } = delivered.evidence.execution;
    assert.ok(newRevision >= oldRevision);
    assert.deepEqual(afterAnswer, originalRun);
    assert.deepEqual(delivered.evidence.outputPreviews, paused.evidence.outputPreviews);
    if (delivered.semantic.task === "unverified") throw new Error("Lost Task attribution");
    assert.equal(delivered.semantic.task.instanceId, gate.taskInstanceId);
    assert.equal(delivered.semantic.task.status, "done");
    assert.deepEqual(delivered.semantic.verification, { source: "pindie_task", status: "passed", progress: { covered: 1, total: 1 } });
    assert.equal(delivered.semantic.humanGate, "not_attributed");
    assert.equal((await f.observe()).dispatches.length, 2);
    assert.equal(dispatchPosts, 1);
    const note = await readFile(join(f.project, "handoff-note.txt"), "utf8");
    assert.equal(note, pilotText[selection]);
    assert.deepEqual(await readdir(f.project), ["handoff-note.txt"]);
    return { selection, note, originalDispatched: dispatchPosts, staleGateRejected: true, verification: "1/1" };
  } finally {
    try { await sendingPeer.close(); } finally { await f.close(); }
  }
}

for (const option of ["summary", "checklist"] as const)
  test(`M3 bridge: recover dropped HTTP reply and deliver the fixture's ${option} choice`, { timeout: 25000 }, () =>
    runBridgePilot(async () => option)); // Synthetic choice in CI, never real human approval.

const pilotDir = process.env.PINDIE_M3_PILOT_DIR;
test("M3 live isolated pilot: wait for the operator's exact choice", { skip: !pilotDir, timeout: 510_000 }, async () => {
  assert.ok(pilotDir);
  const result = await runBridgePilot(async gate => {
    await writeFile(join(pilotDir, "pending.json"), JSON.stringify(gate), { flag: "wx", mode: 0o600 });
    const expires = Date.now() + 480_000;
    while (Date.now() < expires) {
      const answer = await readFile(join(pilotDir, "answer.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (answer !== null) {
        const { occurrenceId, option } = JSON.parse(answer);
        assert.equal(occurrenceId, gate.occurrenceId);
        assert.ok(option === "summary" || option === "checklist");
        return option;
      }
      await delay(250);
    }
    throw new Error("M3 isolated pilot expired without a decision; no answer was sent.");
  });
  await writeFile(join(pilotDir, "result.json"), JSON.stringify(result, null, 2) + "\n", { flag: "wx", mode: 0o600 });
});
