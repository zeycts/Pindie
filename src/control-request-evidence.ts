import { createHash } from "node:crypto";

import type { PindieControlDispatch, PindieControlSnapshot } from "./control-client.ts";
import type { ControlRequestReceipt } from "./control-request-store.ts";

export type ControlRequestRun = {
  readonly project: string;
  readonly sessionId: string;
  readonly dispatchId: string;
  readonly state: PindieControlDispatch["state"];
  readonly observedRevision: number;
  readonly runIds: readonly string[];
  readonly outputEntryIds: readonly string[];
  readonly outputLifecycle: "complete" | "error" | null;
  readonly referencesTruncated: boolean;
};

export type ControlStoredExecution = { readonly epoch: string; readonly execution: ControlRequestRun };

export type ControlRequestSemantic =
  | { readonly task: "unverified"; readonly verification: "not_attributed"; readonly humanGate: "not_attributed" }
  | {
      readonly task: { readonly source: "committed_origin"; readonly instanceId: string;
        readonly originRunId: string; readonly status: PindieControlSnapshot["semantic"]["taskStatus"] };
      readonly verification: { readonly source: "pindie_task";
        readonly status: PindieControlSnapshot["semantic"]["verificationStatus"];
        readonly progress: PindieControlSnapshot["semantic"]["verificationProgress"] };
      readonly humanGate: "not_attributed" | (NonNullable<PindieControlSnapshot["semantic"]["humanGate"]> & {
        readonly source: "current_task_gate"; readonly taskInstanceId: string; readonly occurrenceId: string;
      });
    };

export type ControlRequestReport = {
  readonly receipt: ControlRequestReceipt;
  readonly evidence:
    | { readonly source: "unavailable"; readonly reason: "no_dispatch_receipt" | "no_correlated_observation" }
    | { readonly source: "live" | "last_recorded"; readonly attribution: "run_not_task";
        readonly execution: ControlRequestRun;
        readonly outputPreviews: readonly { entryId: string; text: string; truncated: boolean }[] };
  readonly semantic: ControlRequestSemantic;
};

export function controlExecutionEpoch(lease: string): string {
  return createHash("sha256").update("control-execution-v1\0").update(lease).digest("hex");
}

export function controlExecution(
  project: string, snapshot: PindieControlSnapshot, dispatch: PindieControlDispatch,
): ControlStoredExecution {
  const entries = dispatch.output?.entryIds ?? [];
  return {
    epoch: controlExecutionEpoch(snapshot.lease),
    execution: {
      project, sessionId: snapshot.session.id, dispatchId: dispatch.dispatchId,
      state: dispatch.state, observedRevision: snapshot.revision,
      runIds: dispatch.runIds.slice(-16), outputEntryIds: entries.slice(-24),
      outputLifecycle: dispatch.output?.lifecycle ?? null,
      referencesTruncated: dispatch.runIds.length > 16 || entries.length > 24,
    },
  };
}
