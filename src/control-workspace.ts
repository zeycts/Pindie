import { lstat, mkdir, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";

import { PindieControlClient, PindieControlError, type PindieControlSnapshot } from "./control-client.ts";
import { controlExecution, controlExecutionEpoch, type ControlRequestReport, type ControlRequestSemantic, type ControlStoredExecution } from "./control-request-evidence.ts";
import { getTaskStatus, getVerificationStatus } from "./state.ts";
import { createPindieHost, type PindieHost, type PindieHostOptions } from "./host.ts";
import { CONTROL_RECEIPT_DIRECTORY, ControlRequestStore, controlInputFingerprint, type ControlRequestReceipt } from "./control-request-store.ts";

export type PindieWorkspaceErrorCode = "no_active_project" | "invalid_project" | "project_not_found" | "project_exists" | "project_create_failed" | "project_switch_unsafe" | "project_open_failed";

export class PindieWorkspaceError extends Error {
  readonly code: PindieWorkspaceErrorCode;
  constructor(code: PindieWorkspaceErrorCode, message: string) {
    super(message);
    this.name = "PindieWorkspaceError";
    this.code = code;
  }
}

export async function resolveControlWorkspaceRoot(value: string | undefined): Promise<string> {
  if (!value?.trim()) throw new Error("PINDIE_WORKSPACE_ROOT must specify an existing workspace directory.");
  const root = await realpath(value);
  if (!(await stat(root)).isDirectory()) throw new Error("PINDIE_WORKSPACE_ROOT must be a directory.");
  return root;
}

type ActiveSlot = { name: string; host: PindieHost; client: PindieControlClient };
export type WorkspaceObservation =
  | { state: "no_active_project"; workspaceRoot: string; activeProject: null }
  | { state: "active_project"; workspaceRoot: string; activeProject: string; control: PindieControlSnapshot };

export interface PindieControlWorkspaceOptions {
  readonly workspaceRoot: string;
  readonly createHost?: (options: PindieHostOptions) => Promise<PindieHost>;
  readonly createClient?: (host: PindieHost) => PindieControlClient;
}

/** Runtime-only single active Host slot; all access and replacement share one serialization boundary. */
export class PindieControlWorkspace {
  private slot: ActiveSlot | null = null;
  private tail: Promise<void> = Promise.resolve();
  private closed = false;
  private closing = false;
  private closePromise: Promise<void> | undefined;
  readonly workspaceRoot: string;
  private readonly requestStore: ControlRequestStore;
  private readonly evidenceOwners = new Map<string, { requestId: string; epoch: string; project: string; last: string }>();
  private evidenceTail: Promise<void> = Promise.resolve();

  private readonly options: PindieControlWorkspaceOptions;
  private constructor(options: PindieControlWorkspaceOptions, root: string) {
    this.options = options;
    this.workspaceRoot = root;
    this.requestStore = new ControlRequestStore(root);
  }

  static async create(options: PindieControlWorkspaceOptions): Promise<PindieControlWorkspace> {
    return new PindieControlWorkspace(options, await resolveControlWorkspaceRoot(options.workspaceRoot));
  }

  private serialize<T>(action: () => Promise<T> | T): Promise<T> {
    if (this.closing) return Promise.reject(new PindieWorkspaceError("no_active_project", "Workspace is closed."));
    const result = this.tail.then(() => action());
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  private childPath(name: string): string {
    if (typeof name !== "string" || !name || name === "." || name === ".." || name.toLowerCase() === CONTROL_RECEIPT_DIRECTORY || isAbsolute(name) ||
        name.includes("/") || name.includes("\\") || name.includes("\0")) {
      throw new PindieWorkspaceError("invalid_project", "Project must be a direct child name.");
    }
    return join(this.workspaceRoot, name);
  }

  private async target(name: string): Promise<string> {
    const child = this.childPath(name);
    try {
      const path = await realpath(child);
      if (dirname(path) !== this.workspaceRoot || basename(path).toLowerCase() === CONTROL_RECEIPT_DIRECTORY || !(await stat(path)).isDirectory()) {
        throw new PindieWorkspaceError("invalid_project", "Project must resolve to a direct workspace child directory.");
      }
      return path;
    } catch (error) {
      if (error instanceof PindieWorkspaceError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new PindieWorkspaceError("project_not_found", "Project does not exist.");
      }
      throw error;
    }
  }

  listProjects(): Promise<{ workspaceRoot: string; activeProject: string | null; projects: { name: string; active: boolean }[] }> {
    return this.serialize(async () => {
      const entries = await readdir(this.workspaceRoot, { withFileTypes: true });
      const names: string[] = [];
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        try { await this.target(entry.name); names.push(entry.name); } catch (error) {
          if (!(error instanceof PindieWorkspaceError)) throw error;
        }
      }
      names.sort();
      return { workspaceRoot: this.workspaceRoot, activeProject: this.slot?.name ?? null,
        projects: names.map((name) => ({ name, active: name === this.slot?.name })) };
    });
  }

  observe(): Promise<WorkspaceObservation> {
    return this.serialize(() => this.project());
  }

  private project(): WorkspaceObservation {
    const slot = this.slot;
    return slot === null
      ? { state: "no_active_project", workspaceRoot: this.workspaceRoot, activeProject: null }
      : { state: "active_project", workspaceRoot: this.workspaceRoot, activeProject: slot.name, control: slot.client.observe() };
  }

  withClient<T>(action: (client: PindieControlClient) => Promise<T> | T): Promise<T> {
    return this.serialize(() => {
      if (!this.slot) throw new PindieWorkspaceError("no_active_project", "Open a project first.");
      return action(this.slot.client);
    });
  }

  readRequest(requestId: string): Promise<ControlRequestReceipt> {
    return this.requestStore.lookup(requestId);
  }

  async readRequestReport(requestId: string): Promise<ControlRequestReport> {
    const receipt = await this.requestStore.lookup(requestId);
    let semantic: ControlRequestSemantic = { task: "unverified", verification: "not_attributed", humanGate: "not_attributed" };
    if (receipt.state === "not_found" || receipt.dispatchId === undefined)
      return { receipt, semantic, evidence: { source: "unavailable", reason: "no_dispatch_receipt" } };
    const recorded = await this.requestStore.lookupExecution(requestId);
    if (recorded === null || recorded.execution.dispatchId !== receipt.dispatchId)
      return { receipt, semantic, evidence: { source: "unavailable", reason: "no_correlated_observation" } };

    const slot = this.slot;
    if (slot?.name === recorded.execution.project) {
      try {
        const proof = await slot.client.readCommittedTaskForReport().catch(() => null);
        if (this.slot !== slot) return { receipt, semantic, evidence: { source: "last_recorded",
          attribution: "run_not_task", execution: recorded.execution, outputPreviews: [] } };
        const current = proof?.snapshot ?? slot.client.observe();
        const task = proof?.task;
        const origin = task?.dispatchOrigin;
        const provenRunIds = current.session.id === recorded.execution.sessionId &&
            controlExecutionEpoch(current.lease) === recorded.epoch
          ? current.dispatches.find((item) => item.dispatchId === receipt.dispatchId)?.runIds ?? recorded.execution.runIds
          : recorded.execution.runIds;
        if (task?.instanceId && origin?.requestId === requestId && origin.epoch === recorded.epoch &&
            origin.dispatchId === receipt.dispatchId && provenRunIds.includes(origin.runId)) {
          const gate = current.semantic.humanGate;
          const committedGate = task.humanGate;
          const occurrence = committedGate?.occurrenceId;
          const criteria = new Set(task.successCriteria.map((item) => item.id));
          const covered = task.verification.stale ? new Set<string>() : new Set(task.verification.checks
            .filter((check) => check.status === "passed").flatMap((check) => check.covers.filter((id) => criteria.has(id))));
          semantic = {
            task: { source: "committed_origin", instanceId: task.instanceId, originRunId: origin.runId, status: getTaskStatus({ task }) },
            verification: { source: "pindie_task", status: getVerificationStatus(task), progress: { covered: covered.size, total: criteria.size } },
            humanGate: gate && committedGate && occurrence && gate.key === `human-gate:${current.session.id}:occurrence:${occurrence}` &&
                gate.question === committedGate.question && gate.kind === committedGate.kind &&
                JSON.stringify(gate.options ?? []) === JSON.stringify(committedGate.options ?? [])
              ? { ...gate, source: "current_task_gate", taskInstanceId: task.instanceId, occurrenceId: occurrence }
              : "not_attributed",
          };
        }
        if (current.session.id === recorded.execution.sessionId &&
            controlExecutionEpoch(current.lease) === recorded.epoch) {
          const dispatch = current.dispatches.find((item) => item.dispatchId === receipt.dispatchId);
          if (dispatch !== undefined) {
            const execution = controlExecution(slot.name, current, dispatch).execution;
            const allowed = new Set(execution.outputEntryIds);
            const timeline = slot.client.readTimeline({ limit: 50 });
            if (timeline.sessionId === current.session.id && timeline.revision === current.revision) {
              const previews = timeline.timeline.flatMap((block) => block.type === "message" &&
                block.role === "assistant" && allowed.has(block.id) && block.text.trim()
                ? [{ entryId: block.id, text: block.text.slice(0, 1200).replace(/[\uD800-\uDBFF]$/, ""), truncated: block.text.length > 1200 }] : []).slice(-3);
              return { receipt, semantic, evidence: { source: "live", attribution: "run_not_task",
                execution, outputPreviews: previews } };
            }
          }
        }
      } catch { /* Cached observation remains factual even if the live source disappeared. */ }
    }
    return { receipt, semantic, evidence: { source: "last_recorded", attribution: "run_not_task",
      execution: recorded.execution, outputPreviews: [] } };
  }

  private captureRequestEvidence(snapshot: PindieControlSnapshot): void {
    if (this.evidenceOwners.size === 0) return;
    const epoch = controlExecutionEpoch(snapshot.lease);
    for (const [id, owner] of this.evidenceOwners) {
      // A new epoch can reuse the native Session ID and running dispatch sequence.
      if (epoch !== owner.epoch) this.evidenceOwners.delete(id);
    }
    for (const dispatch of snapshot.dispatches) {
      const owner = this.evidenceOwners.get(dispatch.dispatchId);
      if (owner === undefined) continue;
      const record = controlExecution(owner.project, snapshot, dispatch);
      const { observedRevision: _revision, ...facts } = record.execution;
      const key = JSON.stringify(facts);
      if (owner.last === key) continue;
      owner.last = key;
      this.evidenceTail = this.evidenceTail
        .then(() => this.requestStore.advanceExecution(owner.requestId, record))
        .catch(() => { if (owner.last === key) owner.last = ""; });
    }
  }

  trackedInput(request: Parameters<PindieControlClient["input"]>[0] & { requestId: string }): Promise<ControlRequestReceipt> {
    return this.serialize(async () => {
      const { requestId, ...input } = request;
      if (!input.text.trim() || input.timing === undefined)
        throw new PindieControlError("invalid_request", "Tracked input requires nonempty text and explicit timing.");
      const fingerprint = controlInputFingerprint(input);
      const prior = await this.requestStore.lookup(requestId, fingerprint);
      if (prior.state !== "not_found") return prior;
      if (!this.slot) throw new PindieWorkspaceError("no_active_project", "Open a project first.");
      const { client, name: project } = this.slot;
      const before = client.observe();
      if (before.lease !== input.lease)
        throw new PindieControlError("stale_control_lease", "Control lease no longer matches the active binding.", before);
      const reservation = await this.requestStore.reserve(requestId, fingerprint);
      if (!reservation.created) return reservation.receipt;
      let receipt: Exclude<ControlRequestReceipt, { state: "not_found" }>;
      let evidence: ControlStoredExecution | undefined;
      try {
        const response = await client.input({ ...input, requestId });
        receipt = { requestId, state: "accepted", dispatchId: response.dispatch.dispatchId, delivery: response.delivery };
        if (response.snapshot.lease === before.lease)
          evidence = controlExecution(project, response.snapshot, response.dispatch);
      } catch (error) {
        if (error instanceof PindieControlError && !error.receipt &&
            ["invalid_request", "stale_control_lease", "semantic_unavailable", "human_gate_required", "dispatch_backlog_full"].includes(error.code)) {
          // Retain the reservation, even for a definitive refusal; the ID is never reusable.
          return this.requestStore.finish({ requestId, state: "rejected", reason: error.code });
        }
        const visible = error instanceof PindieControlError ? error.receipt : undefined;
        receipt = { requestId, state: "delivery_unknown", ...(visible
          ? { dispatchId: visible.dispatchId, delivery: visible.delivery } : {}) };
        const snapshot = error instanceof PindieControlError ? error.snapshot : null;
        if (visible && snapshot?.lease === before.lease) {
          const dispatch = snapshot.dispatches.find((item) => item.dispatchId === visible.dispatchId);
          if (dispatch) evidence = controlExecution(project, snapshot, dispatch);
        }
      }
      const stored = await this.requestStore.finish(receipt, evidence);
      if (evidence) {
        this.evidenceOwners.set(evidence.execution.dispatchId, { requestId, epoch: evidence.epoch, project, last: "" });
        try { this.captureRequestEvidence(client.observe()); } catch { /* The initial receipt remains valid. */ }
      }
      return stored;
    });
  }

  /** Capture the current client under serialization, then wait outside the workspace mutex. */
  async wait(request: Parameters<PindieControlClient["wait"]>[0]): ReturnType<PindieControlClient["wait"]> {
    const client = await this.serialize(() => {
      if (!this.slot) throw new PindieWorkspaceError("no_active_project", "Open a project first.");
      return this.slot.client;
    });
    return client.wait(request);
  }

  private assertSafeToLeave(): void {
    if (!this.slot) return;
    let snapshot: PindieControlSnapshot;
    try { snapshot = this.slot.client.observe(); } catch {
      throw new PindieWorkspaceError("project_switch_unsafe", "Current project cannot be observed safely.");
    }
    if (!snapshot.runtime.idle || !snapshot.runtime.automaticWorkSettled || snapshot.runtime.pendingMessageCount !== 0 ||
        snapshot.semantic.humanGate !== null || snapshot.recovery.quotaWaiting !== null) {
      throw new PindieWorkspaceError("project_switch_unsafe", "Current project is not safe to leave.");
    }
  }

  openProject(name: string): Promise<WorkspaceObservation> {
    return this.serialize(async () => {
      const target = await this.target(name);
      if (this.slot?.name === name) return this.project();
      this.assertSafeToLeave();
      return this.activate(name, target);
    });
  }

  createProject(name: string): Promise<WorkspaceObservation> {
    return this.serialize(async () => {
      const target = this.childPath(name);
      // Existence includes files and symlinks (including dangling symlinks).
      try {
        await lstat(target);
        throw new PindieWorkspaceError("project_exists", "Project already exists.");
      } catch (error) {
        if (error instanceof PindieWorkspaceError) throw error;
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new PindieWorkspaceError("project_create_failed", "Could not check project target.");
        }
      }
      this.assertSafeToLeave();
      try { await mkdir(target); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          throw new PindieWorkspaceError("project_exists", "Project already exists.");
        }
        throw new PindieWorkspaceError("project_create_failed", `Could not create project: ${error instanceof Error ? error.message : String(error)}`);
      }
      return this.activate(name, target);
    });
  }

  private async activate(name: string, target: string): Promise<WorkspaceObservation> {
      if (this.slot) {
        const old = this.slot;
        // No second Host can be constructed until old Host disposal completes.
        this.slot = null;
        try {
          try { old.client.dispose(); } finally { await old.host.dispose(); }
        } catch (error) {
          throw new PindieWorkspaceError("project_open_failed", `Could not dispose the previous project: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      let host: PindieHost | undefined;
      let client: PindieControlClient | undefined;
      try {
        host = await (this.options.createHost ?? createPindieHost)({
          cwd: target,
          dependencies: { createInteractiveMode: () => ({ run: async () => {} }) },
        });
        client = (this.options.createClient ?? ((h) => new PindieControlClient(h.runtime, h.presentation, {
          bindActiveSession: () => h.runtime.bindActiveSessionExtensions({ mode: "print" }),
          onSnapshot: (snapshot) => this.captureRequestEvidence(snapshot),
        })))(host);
        await client.start();
        // Bootstrap and the initial projection must succeed before publication.
        const control = client.observe();
        this.slot = { name, host, client };
        return { state: "active_project", workspaceRoot: this.workspaceRoot, activeProject: name, control };
      } catch (error) {
        try { client?.dispose(); } catch { /* Preserve bootstrap failure. */ }
        try { if (host) await host.dispose(); } catch { /* Preserve bootstrap failure. */ }
        throw new PindieWorkspaceError("project_open_failed", `Could not open project: ${error instanceof Error ? error.message : String(error)}`);
      }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = (async () => {
      await this.tail;
      if (this.closed) return;
      this.closed = true;
      const slot = this.slot;
      this.slot = null;
      try { if (slot) { try { slot.client.dispose(); } finally { await slot.host.dispose(); } } }
      finally { await this.evidenceTail; this.evidenceOwners.clear(); }
    })();
    return this.closePromise;
  }
}
