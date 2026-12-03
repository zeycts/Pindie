import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";

import {
  deriveEfficiencySnapshot,
  formatEfficiencyReport,
} from "./efficiency.ts";
import { RunActivityTracker } from "./run-activity.ts";
import { RunCostTracker, type RunCost } from "./run-cost.ts";
import { RunTimer } from "./run-timer.ts";
import type { PindieState } from "./state.ts";
import {
  TaskMetricsTracker,
  type ConsumptionMetrics,
} from "./task-metrics.ts";
import {
  deriveStatusLayout,
  renderStatusLayout,
  type PindieStatusSnapshot,
} from "./status-line.ts";
import {
  SubscriptionUsageMonitor,
  type SubscriptionUsageRefreshOptions,
  type SubscriptionUsageSnapshot,
} from "./subscription-usage.ts";
import { isQuotaResumeWaiting, type QuotaResumeWaitingStatus } from "./quota-resume-control.ts";
import type { SemanticDerivationResult } from "./semantics.ts";

const PINDIE_STATUS_ID = "pindie-status";

function snapshotPindieState(state: PindieState | null): PindieState | null {
  if (state === null) return null;
  const task = state.task;
  if (task === null) return { task: null };

  return {
    task: {
      ...(task.instanceId === undefined ? {} : { instanceId: task.instanceId }),
      ...(task.dispatchOrigin === undefined ? {} : { dispatchOrigin: { ...task.dispatchOrigin } }),
      goal: task.goal,
      constraints: [...task.constraints],
      successCriteria: task.successCriteria.map((criterion) => ({ ...criterion })),
      openLoops: {
        blockers: [...task.openLoops.blockers],
        questions: [...task.openLoops.questions],
        nextIntent: task.openLoops.nextIntent,
      },
      verification: {
        stale: task.verification.stale,
        checks: task.verification.checks.map((check) => ({
          ...check,
          covers: [...check.covers],
        })),
      },
      humanGate: task.humanGate === null
        ? null
        : {
            ...task.humanGate,
            ...(task.humanGate.options === undefined
              ? {}
              : { options: [...task.humanGate.options] }),
          },
      completed: task.completed,
    },
  };
}

function snapshotSubscriptionUsage(
  snapshot: SubscriptionUsageSnapshot | null,
): SubscriptionUsageSnapshot | null {
  if (snapshot === null) return null;
  const resetCredits = snapshot.resetCredits;
  return {
    ...snapshot,
    windows: snapshot.windows.map((window) => ({ ...window })),
    ...(resetCredits === undefined
      ? {}
      : {
          resetCredits: {
            ...resetCredits,
            ...(resetCredits.credits === undefined
              ? {}
              : { credits: resetCredits.credits.map((credit) => ({ ...credit })) }),
          },
        }),
  };
}

export interface PindiePresentationReader {
  readCommittedState?(): Promise<PindieState>;
  snapshot(): PindiePresentationSnapshot;
}

export interface PindiePresentationSnapshot {
  readonly semantic: SemanticDerivationResult;
  readonly status: PindieStatusSnapshot;
  readonly quotaResumeWaiting: QuotaResumeWaitingStatus | null;
  /**
   * Latest quota-recovery lifecycle signal, including phases that are not a
   * wait (`wake_started`, terminal abandonments). Control consumes this to
   * release dispatch protection; waiting-gated behavior uses
   * `quotaResumeWaiting` only.
   */
  readonly quotaResumeEvent?: QuotaResumeWaitingStatus | null;
  readonly projectRoot: string | null;
}

export interface PresentationIntegrationOptions {
  getSemanticSnapshot: () => SemanticDerivationResult;
  getState: () => PindieState | null;
  getProjectRoot: () => string | null;
  getAuthoritativeState: () => PindieState | null;
  getStateUnavailableReason: () => string | null;
  getRunStale: () => boolean;
  subscriptionUsageMonitor: SubscriptionUsageMonitor;
  getStatusWidth?: () => number | undefined;
  now?: () => number;
  activityLingerMs?: number;
  scheduleActivityRefresh?: (
    callback: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  clearActivityRefresh?: (timer: ReturnType<typeof setTimeout>) => void;
  /** Core-owned measurement sources consumed by Presentation. */
  runTimer: RunTimer;
  runCost: RunCostTracker;
  taskMetrics: TaskMetricsTracker;
  uiEnabled?: boolean;
}

/** Runtime-only activity, efficiency, and status presentation ownership. */
export class PresentationIntegration {
  private readonly pi: ExtensionAPI;
  private readonly uiEnabled: boolean;
  readonly runActivity: RunActivityTracker | null;
  readonly runCost: RunCostTracker;
  readonly runTimer: RunTimer;
  readonly taskMetrics: TaskMetricsTracker;
  private readonly getSemanticSnapshot: () => SemanticDerivationResult;
  private readonly getState: () => PindieState | null;
  private readonly getProjectRoot: () => string | null;
  private readonly getAuthoritativeState: () => PindieState | null;
  private readonly getStateUnavailableReason: () => string | null;
  private readonly getRunStale: () => boolean;
  private readonly subscriptionUsageMonitor: SubscriptionUsageMonitor;
  private readonly getStatusWidth: () => number | undefined;
  private readonly now: () => number;
  private readonly scheduleActivityRefresh: (
    callback: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  private readonly clearActivityRefresh: (
    timer: ReturnType<typeof setTimeout>,
  ) => void;
  private statusContext: ExtensionContext | null = null;
  /**
   * Current native Session identity, cached even when Presentation UI is
   * disabled. Headless Control must still session-scope quota recovery facts;
   * this never enables status-bar or notification output.
   */
  private quotaScopeSessionId: string | null = null;
  private statusContextGeneration = 0;
  private watchStatusScope: object | null = null;
  private quotaResumeWaiting: QuotaResumeWaitingStatus | null = null;
  private quotaRecoveryEvent: QuotaResumeWaitingStatus | null = null;
  private notifiedQuotaWaitingKey: string | null = null;
  private activityLingerTimer: ReturnType<typeof setTimeout> | null = null;
  private activityLingerGeneration = 0;

  constructor(pi: ExtensionAPI, options: PresentationIntegrationOptions) {
    this.pi = pi;
    this.uiEnabled = options.uiEnabled !== false;
    this.runActivity = this.uiEnabled
      ? new RunActivityTracker({
          now: options.now ?? Date.now,
          lingerMs: options.activityLingerMs,
        })
      : null;
    this.getSemanticSnapshot = options.getSemanticSnapshot;
    this.getState = options.getState;
    this.getProjectRoot = options.getProjectRoot;
    this.getAuthoritativeState = options.getAuthoritativeState;
    this.getStateUnavailableReason = options.getStateUnavailableReason;
    this.getRunStale = options.getRunStale;
    this.subscriptionUsageMonitor = options.subscriptionUsageMonitor;
    this.getStatusWidth = options.getStatusWidth ??
      (() => process.stdout.columns);
    this.now = options.now ?? Date.now;
    this.runCost = options.runCost;
    this.runTimer = options.runTimer;
    this.taskMetrics = options.taskMetrics;
    this.scheduleActivityRefresh = (callback, delayMs) =>
      options.scheduleActivityRefresh?.(callback, delayMs) ??
      (setTimeout(callback, delayMs) as ReturnType<typeof setTimeout>);
    this.clearActivityRefresh = (timer) => {
      if (options.clearActivityRefresh) options.clearActivityRefresh(timer);
      else clearTimeout(timer);
    };
  }

  snapshot(): PindiePresentationSnapshot {
    return this.readSnapshot(this.statusContext);
  }

  private readSnapshot(ctx: ExtensionContext | null): PindiePresentationSnapshot {
    const quotaResumeWaiting = this.quotaWaitingFor();
    return {
      semantic: this.getSemanticSnapshot(),
      status: {
        consumption: this.consumptionStatus(ctx),
        // Compatibility only: Pi owns explicit thinking configuration.
        reasoningMode: this.uiEnabled ? "manual" : null,
        activity: this.runActivity?.activity ?? null,
        state: snapshotPindieState(this.getState()),
        stateUnavailableReason: this.getStateUnavailableReason(),
        runStale: this.runTimer.active &&
          this.getAuthoritativeState() !== null &&
          this.getRunStale(),
        quotaResumeWaiting: quotaResumeWaiting !== null,
        subscriptionUsage: snapshotSubscriptionUsage(this.subscriptionUsageMonitor.snapshot),
      },
      quotaResumeWaiting,
      quotaResumeEvent: this.quotaRecoveryEventFor(),
      projectRoot: this.getProjectRoot(),
    };
  }

  private consumptionStatus(
    ctx: ExtensionContext | null,
  ): PindieStatusSnapshot["consumption"] {
    const runDurationMs = this.runTimer.durationMs;
    if (runDurationMs === null || ctx === null) return null;

    let entries: readonly SessionEntry[];
    try {
      entries = ctx.sessionManager.getEntries();
    } catch {
      // A stale ExtensionContext cannot provide reliable Session measurements.
      return null;
    }

    try {
      const runCost = this.runCost.snapshot(entries);
      const runMetrics = {
        durationMs: runDurationMs,
        cost: runCost?.cost ?? 0,
      };
      const taskMetrics = this.taskMetrics.snapshot(runMetrics);
      return taskMetrics === null
        ? { scope: "run", ...runMetrics }
        : { scope: "task", ...taskMetrics };
    } catch {
      // Runtime telemetry is best effort and must not make the read port unsafe.
      return null;
    }
  }

  private quotaWaitingFor(): QuotaResumeWaitingStatus | null {
    const waiting = this.quotaResumeWaiting;
    if (!isQuotaResumeWaiting(waiting)) return null;
    if (this.quotaScopeSessionId === null || waiting.sessionId !== this.quotaScopeSessionId) return null;
    return { ...waiting };
  }

  private quotaRecoveryEventFor(): QuotaResumeWaitingStatus | null {
    const event = this.quotaRecoveryEvent;
    if (event === null) return null;
    if (this.quotaScopeSessionId === null || event.sessionId !== this.quotaScopeSessionId) return null;
    return { ...event };
  }

  setStatusContext(ctx: ExtensionContext | null): void {
    this.statusContext = this.uiEnabled ? ctx : null;
    this.quotaScopeSessionId = currentSessionId(ctx);
    this.statusContextGeneration += 1;
    this.notifyQuotaWaitingBestEffort();
  }

  setQuotaResumeWaiting(status: QuotaResumeWaitingStatus | null): void {
    if (sameQuotaStatus(this.quotaResumeWaiting, status)) return;
    this.quotaResumeWaiting = status;
    this.notifiedQuotaWaitingKey = null;
    this.notifyQuotaWaitingBestEffort();
    this.refreshStatus();
  }

  setQuotaResumeEvent(status: QuotaResumeWaitingStatus | null): void {
    if (sameQuotaStatus(this.quotaRecoveryEvent, status)) return;
    this.quotaRecoveryEvent = status;
    this.refreshStatus();
  }

  resetTrackers(): void {
    if (!this.uiEnabled) return;
    this.clearActivityLingerRefresh();
    this.runActivity?.reset();
    // RunCostTracker, RunTimer, and TaskMetricsTracker are Core-owned
    // measurement sources. Presentation only consumes their current facts.
  }

  resetSubscriptionUsage(): void {
    this.subscriptionUsageMonitor.reset();
  }

  clearStatus(ctx: ExtensionContext): void {
    if (!this.uiEnabled) return;
    this.presentStatusBestEffort(ctx, () => undefined);
  }

  /** Presentation-only lease. Release always renders the latest context, never a captured Session. */
  beginWatchStatus(): () => void {
    const scope = {};
    this.watchStatusScope = scope;
    this.refreshStatus();
    return () => {
      if (this.watchStatusScope !== scope) return;
      this.watchStatusScope = null;
      this.refreshStatus();
    };
  }

  refreshStatus(ctx = this.statusContext): void {
    if (!this.uiEnabled) return;
    this.presentStatusBestEffort(ctx, (activeContext) => {
      const snapshot = this.readSnapshot(activeContext);
      const layout = deriveStatusLayout(snapshot.status, this.now());
      return renderStatusLayout(
        activeContext.ui.theme,
        this.watchStatusScope === null ? layout : {
          ...layout,
          left: [{ text: "WATCH · remote read-only", tone: "dim" }],
        },
        this.getStatusWidth(),
      );
    });
  }

  async refreshSubscriptionUsage(
    ctx: ExtensionContext,
    options: SubscriptionUsageRefreshOptions = {},
  ): Promise<void> {
    if (!this.uiEnabled) return;
    const statusContextGeneration = this.statusContextGeneration;
    await this.subscriptionUsageMonitor.refresh(ctx, options);
    if (statusContextGeneration === this.statusContextGeneration) this.refreshStatus(ctx);
  }

  clearActivityLingerRefresh(): void {
    this.activityLingerGeneration += 1;
    const timer = this.activityLingerTimer;
    this.activityLingerTimer = null;
    if (timer === null) return;
    try {
      this.clearActivityRefresh(timer);
    } catch {
      // Presentation cleanup must not alter semantic or runtime behavior.
    }
  }

  scheduleActivityLingerRefresh(): void {
    const runActivity = this.runActivity;
    if (runActivity === null) return;
    this.clearActivityLingerRefresh();
    const delayMs = runActivity.nextPresentationChangeInMs;
    if (delayMs === null) return;
    const generation = this.activityLingerGeneration;
    try {
      this.activityLingerTimer = this.scheduleActivityRefresh(() => {
        if (generation !== this.activityLingerGeneration) return;
        this.activityLingerTimer = null;
        this.refreshStatus();
      }, delayMs);
    } catch {
      // Presentation scheduling must not alter semantic or runtime behavior.
    }
  }

  startTimer(ctx: ExtensionContext): void {
    if (!this.uiEnabled) return;
    this.runTimer.start(ctx.hasUI ? () => this.refreshStatus(ctx) : undefined);
  }

  currentRunMetrics(): ConsumptionMetrics {
    const durationMs = this.runTimer.durationMs ?? 0;
    try {
      const entries = this.statusContext?.sessionManager.getEntries() ?? [];
      return {
        durationMs,
        cost: this.runCost.snapshot(entries)?.cost ?? 0,
      };
    } catch {
      // Runtime presentation telemetry must never disrupt semantic Task tools.
      return { durationMs, cost: 0 };
    }
  }

  enterSession(projectRoot: string, taskBinding: string | null): boolean {
    return this.taskMetrics.enterSession(projectRoot, taskBinding);
  }

  startRunForTask(projectRoot: string, taskBinding: string): void {
    this.taskMetrics.startRunForTask(
      projectRoot,
      taskBinding,
      this.currentRunMetrics(),
    );
  }

  startRunWithoutTask(): void {
    this.taskMetrics.startRunWithoutTask();
  }

  startTask(projectRoot: string, taskBinding: string, baseline: ConsumptionMetrics): void {
    this.taskMetrics.startTask(projectRoot, taskBinding, baseline);
  }

  refineTask(projectRoot: string, taskBinding: string): void {
    this.taskMetrics.refineTask(projectRoot, taskBinding);
  }

  completeTask(): ConsumptionMetrics | null {
    return this.taskMetrics.completeTask(this.currentRunMetrics());
  }

  settleTaskRun(metrics: ConsumptionMetrics): ConsumptionMetrics | null {
    return this.taskMetrics.settleRun(metrics);
  }

  handleEfficiencyCommand(
    args: string,
    ctx: ExtensionCommandContext,
  ): void {
    if (!this.uiEnabled) return;
    if (args.trim()) {
      ctx.ui.notify("Usage: /efficiency", "warning");
      return;
    }
    const entries = ctx.sessionManager.getEntries();
    const report = formatEfficiencyReport(deriveEfficiencySnapshot({
      entries,
      contextUsage: ctx.getContextUsage(),
      thinkingLevel: this.pi.getThinkingLevel(),
      runCost: this.runCost.snapshot(entries),
    }));
    ctx.ui.notify(report, "info");
  }

  startCost(entries: readonly SessionEntry[]): void {
    this.runCost.start(entries);
  }

  finishCost(entries: readonly SessionEntry[]): RunCost | null {
    return this.runCost.finish(entries);
  }

  private quotaWaitingMatches(): boolean {
    return this.quotaWaitingFor() !== null;
  }

  private notifyQuotaWaitingBestEffort(): void {
    const ctx = this.statusContext;
    const waiting = this.quotaResumeWaiting;
    if (!this.uiEnabled || !ctx?.hasUI || waiting === null || !this.quotaWaitingMatches()) return;
    const key = `${waiting.sessionId}\0${waiting.resumeAt}`;
    if (this.notifiedQuotaWaitingKey === key) return;
    this.notifiedQuotaWaitingKey = key;
    try {
      ctx.ui.notify(
        "Codex quota reached. Auto-resume scheduled after the current reset.",
        "info",
      );
    } catch {
      // Notification presentation must not alter runtime behavior.
    }
  }

  private presentStatusBestEffort(
    ctx: ExtensionContext | null,
    getStatus: (activeContext: ExtensionContext) => string | undefined,
  ): void {
    try {
      if (!ctx?.hasUI) return;
      ctx.ui.setStatus(PINDIE_STATUS_ID, getStatus(ctx));
    } catch {
      // Status presentation must not alter semantic or runtime behavior.
    }
  }
}

function sameQuotaStatus(
  left: QuotaResumeWaitingStatus | null,
  right: QuotaResumeWaitingStatus | null,
): boolean {
  return left?.sessionId === right?.sessionId &&
    left?.resumeAt === right?.resumeAt &&
    left?.anchorEntryId === right?.anchorEntryId &&
    left?.phase === right?.phase;
}

/** Native Session identity of the current context, or null when unavailable. */
function currentSessionId(ctx: ExtensionContext | null): string | null {
  if (ctx === null) return null;
  try {
    const sessionId = ctx.sessionManager.getSessionId();
    return typeof sessionId === "string" && sessionId !== "" ? sessionId : null;
  } catch {
    // A stale or otherwise unavailable context has no safe Session identity.
    return null;
  }
}
