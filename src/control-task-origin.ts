import { AsyncLocalStorage } from "node:async_hooks";

import type { TaskDispatchOrigin } from "./state.ts";

/** A private witness carried by one actual Pi prompt invocation, not model text. */
export interface ControlTaskWitness {
  readonly projectRoot: string;
  readonly epoch: string;
  readonly requestId: string;
  readonly dispatchId: string;
  accepted: boolean;
  invalid: boolean;
  runId: string | null;
  userInputs: number;
  sawBaseline: boolean;
  sawAssistant: boolean;
  claimed: boolean;
}

const originContext = new AsyncLocalStorage<ControlTaskWitness>();

export function withControlTaskWitness<T>(witness: ControlTaskWitness, operation: () => T): T {
  return originContext.run(witness, operation);
}

export function currentControlTaskWitness(): ControlTaskWitness | undefined { return originContext.getStore(); }

/** Close over the one possible origin before the authoritative state save. Failure is conservative. */
export function claimControlTaskOrigin(projectRoot: string): TaskDispatchOrigin | undefined {
  const witness = currentControlTaskWitness();
  if (!witness || witness.invalid || !witness.accepted || witness.claimed || witness.projectRoot !== projectRoot ||
      witness.runId === null || witness.userInputs !== 1 || !witness.sawBaseline || !witness.sawAssistant) return undefined;
  witness.claimed = true;
  return { requestId: witness.requestId, epoch: witness.epoch, dispatchId: witness.dispatchId, runId: witness.runId };
}
