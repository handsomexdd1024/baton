import { randomUUID } from "node:crypto";
import {
  completeCaptainOutboxBatch,
  computePiggybackBufferLimit,
  formatCaptainInboxBatch,
  formatCaptainKeepaliveInbox,
  isCaptainKeepaliveEligible,
  prepareCaptainOutboxBatch,
  type CaptainOutboxPolicy,
  type KeepaliveLeaseSummary,
} from "@baton/core";
import {
  CAPTAIN_OUTBOX_FAST_DEBOUNCE_MS,
  CAPTAIN_OUTBOX_FAST_MAX_WAIT_MS,
  CAPTAIN_OUTBOX_KEEPALIVE_ENDED_MS,
  CAPTAIN_OUTBOX_KEEPALIVE_STARTED_MS,
  CAPTAIN_OUTBOX_WATCHDOG_MS,
  isTerminalRunStatus,
  type AgentRef,
  type RunState,
} from "@baton/protocol";
import type { OrchestratorEngine } from "./engine.js";
import type { CaptainKeepaliveIntervalsMs } from "./mcp-settings.js";

export const DEFAULT_CAPTAIN_DEBOUNCE_MS = CAPTAIN_OUTBOX_FAST_DEBOUNCE_MS;
export const DEFAULT_CAPTAIN_MAX_WAIT_MS = CAPTAIN_OUTBOX_FAST_MAX_WAIT_MS;
export const DEFAULT_CAPTAIN_WATCHDOG_MS = CAPTAIN_OUTBOX_WATCHDOG_MS;
export const DEFAULT_CAPTAIN_KEEPALIVE_STARTED_MS = CAPTAIN_OUTBOX_KEEPALIVE_STARTED_MS;
export const DEFAULT_CAPTAIN_KEEPALIVE_ENDED_MS = CAPTAIN_OUTBOX_KEEPALIVE_ENDED_MS;
export const DEFAULT_CAPTAIN_SEND_BACKOFF_BASE_MS = 5_000;
export const DEFAULT_CAPTAIN_SEND_BACKOFF_MAX_MS = 60_000;
export const DEFAULT_CAPTAIN_SEND_MAX_CONSECUTIVE_FAILURES = 5;

const PAUSED_TRANSITION_NOTICE_KINDS = new Set(["run_paused"]);

export interface CaptainOutboxSchedulerOptions {
  debounceMs?: number;
  maxWaitMs?: number;
  watchdogIntervalMs?: number;
  keepaliveStartedMs?: number;
  keepaliveEndedMs?: number;
  sendBackoffBaseMs?: number;
  sendBackoffMaxMs?: number;
  maxConsecutiveSendFailures?: number;
  policy?: Partial<CaptainOutboxPolicy>;
}

export interface PiggybackDrainResult {
  xml: string;
  batchId: string;
  count: number;
  droppedCount: number;
  remainingCount: number;
}

export interface RunTimingSnapshot {
  turnInProgress: boolean;
  runPaused: boolean;
  lastTurnStartedAt: number | null;
  lastTurnEndedAt: number | null;
  lastAnchorAt: number | null;
  lastCompletedBasis: "turn_started" | "turn_ended" | null;
  hasPendingAny: boolean;
  hasPendingWake: boolean;
  pendingWakeSince: number | null;
  keepaliveEligible: boolean;
  keepaliveDueAt: number | null;
  fastTimerActive: boolean;
  keepaliveTimerActive: boolean;
  consecutiveSendFailures: number;
  sendBackoffUntil: number | null;
  sendCircuitOpen: boolean;
}

interface PendingTimer {
  timer: NodeJS.Timeout;
  firstEnqueuedAt: number;
}

interface RunTimingState {
  turnInProgress: boolean;
  runPaused: boolean;
  wakePaused: boolean;
  lastTurnStartedAt: number | null;
  lastTurnEndedAt: number | null;
  hasTurnStartedForCurrentTurn: boolean;
  lastActivityResetAt: number | null;
  lastAnchorAt: number | null;
  lastCompletedBasis: "turn_started" | "turn_ended" | null;
  hasPendingAny: boolean;
  hasPendingWake: boolean;
  pendingWakeSince: number | null;
  keepaliveEligible: boolean;
  keepaliveDueAt: number | null;
  keepaliveBackoffUntil: number | null;
  keepaliveTimer: NodeJS.Timeout | null;
  keepaliveInFlight: boolean;
  consecutiveSendFailures: number;
  sendBackoffUntil: number | null;
  sendCircuitOpen: boolean;
}

function isLeaseActivelyExecuting(
  state: RunState,
  lease: RunState["leases"][string],
): boolean {
  if (lease.status !== "active") return false;
  const task = state.tasks[lease.taskId];
  return task?.status === "doing" && task.activeAttemptId === lease.attemptId;
}

/**
 * Server-side N:1 Captain Outbox hybrid scheduler:
 *
 * 1. Busy-period piggybacking (0ms, zero extra turns): pauses active timers
 *    while Captain is in a turn; tool returns drain accumulated items inline
 *    and reset the slow keepalive clock.
 * 2. Fast tier (high-priority / buffer-full): micro-batch debounce
 *    (default 2s debounce / 8s maxWait) + pure in-memory watchdog (default 5s)
 *    that returns immediately when the inbox is empty or Captain is busy.
 * 3. Slow tier (low-priority drain & Prefix Cache keepalive): fires at 210s
 *    from `lastTurnStartedAt` (or 180s fallback from `lastTurnEndedAt`).
 *    Drains accumulated piggyback items when non-empty; otherwise sends a
 *    read-only `<orchestrator_inbox kind="keepalive" action_required="false">`
 *    progress heartbeat when Guardrail 1 passes.
 * 4. Guardrail 1: slow keepalive runs ONLY when `run.status === "active"`,
 *    `!captainWakePaused`, no `waiting_human` condition (no pending approvals
 *    or unconfirmed brief), and `>= 1` active lease. Stops immediately on
 *    paused / closed / waiting_human / zero active leases.
 */
export class CaptainOutboxScheduler {
  readonly debounceMs: number;
  readonly maxWaitMs: number;
  readonly watchdogIntervalMs: number;
  keepaliveStartedMs: number;
  keepaliveEndedMs: number;
  readonly sendBackoffBaseMs: number;
  readonly sendBackoffMaxMs: number;
  readonly maxConsecutiveSendFailures: number;
  readonly policy?: Partial<CaptainOutboxPolicy>;

  private readonly flushInFlight = new Set<string>();
  private readonly flushRetrigger = new Set<string>();
  private readonly flushRetriggerForce = new Set<string>();
  private readonly flushRetriggerBypassBackoff = new Set<string>();
  private readonly inFlightPromises = new Map<string, Promise<boolean>>();
  private readonly keepalivePromises = new Map<string, Promise<boolean>>();
  private readonly timers = new Map<string, PendingTimer>();
  private readonly timings = new Map<string, RunTimingState>();
  private watchdogTimer: NodeJS.Timeout | null = null;
  private started = false;
  private disposed = false;

  constructor(
    private readonly engine: OrchestratorEngine,
    opts: CaptainOutboxSchedulerOptions = {},
  ) {
    this.debounceMs = opts.debounceMs ?? DEFAULT_CAPTAIN_DEBOUNCE_MS;
    this.maxWaitMs = opts.maxWaitMs ?? DEFAULT_CAPTAIN_MAX_WAIT_MS;
    this.watchdogIntervalMs = opts.watchdogIntervalMs ?? DEFAULT_CAPTAIN_WATCHDOG_MS;
    this.keepaliveStartedMs = opts.keepaliveStartedMs ?? DEFAULT_CAPTAIN_KEEPALIVE_STARTED_MS;
    this.keepaliveEndedMs = opts.keepaliveEndedMs ?? DEFAULT_CAPTAIN_KEEPALIVE_ENDED_MS;
    this.sendBackoffBaseMs = opts.sendBackoffBaseMs ?? DEFAULT_CAPTAIN_SEND_BACKOFF_BASE_MS;
    this.sendBackoffMaxMs = opts.sendBackoffMaxMs ?? DEFAULT_CAPTAIN_SEND_BACKOFF_MAX_MS;
    this.maxConsecutiveSendFailures =
      opts.maxConsecutiveSendFailures ?? DEFAULT_CAPTAIN_SEND_MAX_CONSECUTIVE_FAILURES;
    this.policy = opts.policy;
  }

  start(): void {
    if (this.disposed) return;
    this.started = true;
    if (
      !this.watchdogTimer &&
      Number.isFinite(this.watchdogIntervalMs) &&
      this.watchdogIntervalMs > 0
    ) {
      this.watchdogTimer = setInterval(() => {
        void this.runWatchdogTick();
      }, this.watchdogIntervalMs);
      this.watchdogTimer.unref?.();
    }
    const now = this.engine.now();
    for (const runId of this.timings.keys()) {
      this.rearmKeepaliveTimer(runId, now);
    }
  }

  /**
   * Hot-updates keepalive intervals for all tracked runs.
   * Passing intervals with values <= 0 disables keepalive timers immediately.
   */
  updateKeepaliveIntervals(intervals: CaptainKeepaliveIntervalsMs): void {
    const nextStarted = intervals.keepaliveStartedMs;
    const nextEnded = intervals.keepaliveEndedMs;
    const changed =
      nextStarted !== this.keepaliveStartedMs || nextEnded !== this.keepaliveEndedMs;
    if (!changed) return;
    this.keepaliveStartedMs = nextStarted;
    this.keepaliveEndedMs = nextEnded;
    if (!this.started || this.disposed) return;
    const now = this.engine.now();
    for (const runId of this.timings.keys()) {
      this.cancelKeepaliveTimer(runId);
      this.rearmKeepaliveTimer(runId, now);
    }
  }

  cancelTimer(runId: string): void {
    const entry = this.timers.get(runId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.timers.delete(runId);
  }

  cancelKeepaliveTimer(runId: string): void {
    const timing = this.timings.get(runId);
    if (!timing) return;
    if (timing.keepaliveTimer) {
      clearTimeout(timing.keepaliveTimer);
      timing.keepaliveTimer = null;
    }
    timing.keepaliveDueAt = null;
  }

  cancelAllTimers(runId: string): void {
    this.cancelTimer(runId);
    this.cancelKeepaliveTimer(runId);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.started = false;
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    for (const entry of this.timers.values()) {
      clearTimeout(entry.timer);
    }
    this.timers.clear();
    for (const timing of this.timings.values()) {
      if (timing.keepaliveTimer) {
        clearTimeout(timing.keepaliveTimer);
        timing.keepaliveTimer = null;
      }
      timing.keepaliveDueAt = null;
    }
    this.flushRetrigger.clear();
    this.flushRetriggerForce.clear();
    this.flushRetriggerBypassBackoff.clear();
    await Promise.allSettled([
      ...this.inFlightPromises.values(),
      ...this.keepalivePromises.values(),
    ]);
  }

  /**
   * Clears consecutive send-failure backoff and resets the circuit breaker for
   * a run (e.g. after explicit resume_wake or Captain activity).
   */
  resetSendBackoff(runId: string): void {
    const timing = this.timings.get(runId);
    if (!timing) return;
    this.resetTimingSendBackoff(timing);
    if (
      this.started &&
      !this.disposed &&
      timing.keepaliveEligible &&
      !timing.turnInProgress &&
      !timing.runPaused &&
      !timing.keepaliveTimer
    ) {
      this.rearmKeepaliveTimer(runId, this.engine.now());
    }
  }

  getRunTimingSnapshot(runId: string): RunTimingSnapshot | null {
    const timing = this.timings.get(runId);
    if (!timing) return null;
    return {
      turnInProgress: timing.turnInProgress,
      runPaused: timing.runPaused,
      lastTurnStartedAt: timing.lastTurnStartedAt,
      lastTurnEndedAt: timing.lastTurnEndedAt,
      lastAnchorAt: timing.lastAnchorAt,
      lastCompletedBasis: timing.lastCompletedBasis,
      hasPendingAny: timing.hasPendingAny,
      hasPendingWake: timing.hasPendingWake,
      pendingWakeSince: timing.pendingWakeSince,
      keepaliveEligible: timing.keepaliveEligible,
      keepaliveDueAt: timing.keepaliveDueAt,
      fastTimerActive: this.timers.has(runId),
      keepaliveTimerActive: timing.keepaliveTimer !== null,
      consecutiveSendFailures: timing.consecutiveSendFailures,
      sendBackoffUntil: timing.sendBackoffUntil,
      sendCircuitOpen: timing.sendCircuitOpen,
    };
  }

  /**
   * Pure in-memory state sync invoked whenever a run snapshot is persisted.
   * Updates pending flags and immediately stops timers when the run is paused,
   * closed, wake-paused, or Guardrail 1 no longer holds.
   */
  syncRunState(state: RunState, now: number = this.engine.now()): void {
    if (this.disposed) return;
    if (isTerminalRunStatus(state.status)) {
      this.cancelAllTimers(state.runId);
      this.timings.delete(state.runId);
      this.flushRetrigger.delete(state.runId);
      this.flushRetriggerForce.delete(state.runId);
      this.flushRetriggerBypassBackoff.delete(state.runId);
      return;
    }

    const prevTiming = this.timings.get(state.runId);
    const prevWakePaused = prevTiming?.wakePaused ?? false;
    const prevRunPaused = prevTiming?.runPaused ?? false;
    const timing = this.ensureTiming(state.runId);
    timing.runPaused = state.status === "paused";
    timing.wakePaused = state.captainWakePaused;
    if (
      (prevWakePaused && !state.captainWakePaused) ||
      (prevRunPaused && state.status === "active")
    ) {
      this.resetTimingSendBackoff(timing);
    }

    this.updatePendingFlags(timing, state, now);

    const eligible = isCaptainKeepaliveEligible(state);
    timing.keepaliveEligible = eligible;

    if (timing.runPaused) {
      this.cancelAllTimers(state.runId);
      return;
    }

    if (!eligible) {
      this.cancelKeepaliveTimer(state.runId);
      if (state.captainWakePaused || timing.sendCircuitOpen) {
        this.cancelTimer(state.runId);
      }
      return;
    }

    if (timing.sendCircuitOpen) {
      this.cancelAllTimers(state.runId);
      return;
    }

    if (timing.lastAnchorAt === null) {
      timing.lastAnchorAt = now;
      timing.lastCompletedBasis = "turn_ended";
    }
    if (this.started && !timing.turnInProgress && !timing.keepaliveTimer) {
      this.rearmKeepaliveTimer(state.runId, now);
    }
  }

  /**
   * Marks Captain `turn_in_progress`: records `lastTurnStartedAt` and pauses
   * active fast/slow timers until tool return or turn completion.
   */
  onCaptainTurnStarted(runId: string, at: number = this.engine.now()): void {
    if (this.disposed) return;
    const timing = this.ensureTiming(runId);
    timing.turnInProgress = true;
    timing.lastTurnStartedAt = at;
    timing.hasTurnStartedForCurrentTurn = true;
    timing.lastActivityResetAt = at;
    timing.lastAnchorAt = at;
    timing.lastCompletedBasis = "turn_started";
    timing.keepaliveBackoffUntil = null;
    this.resetTimingSendBackoff(timing);
    this.cancelAllTimers(runId);
  }

  /**
   * Marks Captain turn completion: clears `turnInProgress`, records
   * `lastTurnEndedAt`, keeps `lastTurnStartedAt` as the 210s anchor when known
   * (falling back to `lastTurnEndedAt` with 180s otherwise), flushes pending
   * outbox items, and re-arms the slow keepalive timer when eligible.
   */
  async onCaptainTurnFinished(
    runId: string,
    at: number = this.engine.now(),
  ): Promise<boolean> {
    if (this.disposed) return false;
    const timing = this.ensureTiming(runId);
    timing.turnInProgress = false;
    timing.lastTurnEndedAt = at;
    timing.keepaliveBackoffUntil = null;
    this.resetTimingSendBackoff(timing);
    if (timing.hasTurnStartedForCurrentTurn) {
      timing.lastCompletedBasis = "turn_started";
      timing.lastAnchorAt = Math.max(
        timing.lastTurnStartedAt ?? at,
        timing.lastActivityResetAt ?? -Infinity,
      );
    } else {
      timing.lastCompletedBasis = "turn_ended";
      timing.lastAnchorAt = at;
    }
    timing.hasTurnStartedForCurrentTurn = false;

    const flushed = await this.flushCaptainOutbox(runId);
    if (!this.disposed) {
      this.rearmKeepaliveTimer(runId, this.engine.now());
    }
    return flushed;
  }

  /**
   * Marks Captain turn cancellation: clears `turnInProgress` and stops all
   * active fast/slow timers without allocating state for unknown/closed runs.
   */
  onCaptainTurnCanceled(runId: string, _at: number = this.engine.now()): void {
    const timing = this.timings.get(runId);
    if (!timing) return;
    timing.turnInProgress = false;
    timing.hasTurnStartedForCurrentTurn = false;
    this.cancelAllTimers(runId);
  }

  /**
   * Clears stale `turnInProgress` (e.g. on provider_error, agent_closed,
   * non-active turn_finished, or reconcileSweep idle detection) without
   * altering wake-pause state or allocating entries for unknown/closed runs.
   */
  clearTurnInProgress(
    runId: string,
    opts?: { cancelTimers?: boolean },
  ): void {
    const timing = this.timings.get(runId);
    if (!timing) return;
    timing.turnInProgress = false;
    timing.hasTurnStartedForCurrentTurn = false;
    if (opts?.cancelTimers) {
      this.cancelAllTimers(runId);
    }
  }

  /**
   * Tool-return piggyback hook for busy Captains:
   * resets the slow keepalive clock and, when Captain is busy (`turnInProgress`
   * or driver reports `"working"`), drains all pending outbox items inline so
   * they ride on the tool response with zero extra turns.
   */
  async onCaptainToolReturn(
    runId: string,
    now: number = this.engine.now(),
  ): Promise<PiggybackDrainResult | null> {
    if (this.disposed) return null;
    const timing = this.ensureTiming(runId);

    timing.lastActivityResetAt = now;
    timing.lastAnchorAt = now;
    timing.keepaliveBackoffUntil = null;
    if (!timing.runPaused) {
      this.resetTimingSendBackoff(timing);
    }
    if (timing.lastCompletedBasis === null) {
      timing.lastCompletedBasis = "turn_ended";
    }
    if (!timing.turnInProgress && !timing.runPaused && timing.keepaliveEligible && this.started) {
      this.rearmKeepaliveTimer(runId, now);
    }

    if (!timing.hasPendingAny || timing.runPaused) {
      return null;
    }

    let isBusy = timing.turnInProgress;
    if (!isBusy) {
      const snapshot = await this.engine.deps.store.loadSnapshot(runId);
      if (this.disposed || this.timings.get(runId) !== timing) {
        return null;
      }
      if (
        !snapshot ||
        isTerminalRunStatus(snapshot.status) ||
        snapshot.status === "paused" ||
        snapshot.captainWakePaused
      ) {
        if (snapshot) this.syncRunState(snapshot, now);
        return null;
      }
      const agentState = await this.engine.deps.driver
        .getAgentState(snapshot.captainRef)
        .catch(() => "idle" as const);
      if (this.disposed || this.timings.get(runId) !== timing) {
        return null;
      }
      if (agentState === "working") {
        isBusy = true;
        timing.turnInProgress = true;
        this.cancelAllTimers(runId);
      }
    }

    if (!isBusy) {
      return null;
    }

    const batchId = `obx-piggy-${now}-${randomUUID().slice(0, 8)}`;
    let drained: PiggybackDrainResult | null = null;

    await this.engine.deps.store.withRunLock(runId, async () => {
      const state = await this.engine.deps.store.loadSnapshot(runId);
      if (
        !state ||
        isTerminalRunStatus(state.status) ||
        state.status === "paused" ||
        state.captainWakePaused
      ) {
        if (state) this.syncRunState(state, now);
        return;
      }

      const prepared = prepareCaptainOutboxBatch(
        state,
        batchId,
        now,
        this.policy,
        { forceDrainPiggyback: true },
      );

      if (!prepared.shouldSend || prepared.batchItems.length === 0) {
        if (prepared.state !== state) {
          await this.engine.persistAndEmit(prepared.state, []);
        } else {
          this.syncRunState(prepared.state, now);
        }
        return;
      }

      const done = completeCaptainOutboxBatch(
        prepared.state,
        batchId,
        true,
        now,
        prepared.droppedItems.length,
      );
      await this.engine.persistAndEmit(done.state, done.events);
      const xml = formatCaptainInboxBatch(runId, batchId, prepared.batchItems, {
        remaining: prepared.remainingCount,
      });
      drained = {
        xml,
        batchId,
        count: prepared.batchItems.length,
        droppedCount: prepared.droppedItems.length,
        remainingCount: prepared.remainingCount,
      };
    });

    if (drained) {
      const resetAt = this.engine.now();
      if (!this.disposed && this.timings.get(runId) === timing) {
        timing.lastActivityResetAt = resetAt;
        timing.lastAnchorAt = resetAt;
        timing.keepaliveBackoffUntil = null;
        if (!timing.turnInProgress && timing.keepaliveEligible && this.started) {
          this.rearmKeepaliveTimer(runId, resetAt);
        }
      }
    }

    return drained;
  }

  /**
   * Pure in-memory anti-miss watchdog tick.
   * Performs zero store reads, zero driver state checks, and zero LLM calls
   * when the inbox is empty (and keepalive is not overdue) or Captain is busy.
   */
  runWatchdogTick(now: number = this.engine.now()): number {
    if (this.disposed) return 0;
    let triggered = 0;

    for (const [runId, timing] of this.timings.entries()) {
      if (timing.turnInProgress || timing.runPaused || timing.sendCircuitOpen) {
        continue;
      }
      if (this.isSendBackoffActive(timing, now)) {
        continue;
      }

      if (
        timing.hasPendingWake &&
        !this.timers.has(runId) &&
        !this.flushInFlight.has(runId) &&
        (timing.pendingWakeSince === null ||
          now - timing.pendingWakeSince >= Math.max(0, this.debounceMs))
      ) {
        triggered += 1;
        void this.flushCaptainOutbox(runId, { respectBackoff: true }).catch(
          () => undefined,
        );
        continue;
      }

      if (
        timing.keepaliveEligible &&
        timing.keepaliveDueAt !== null &&
        now >= timing.keepaliveDueAt &&
        !timing.keepaliveInFlight &&
        !this.flushInFlight.has(runId)
      ) {
        triggered += 1;
        void this.runKeepaliveTick(runId).catch(() => undefined);
      }
    }

    return triggered;
  }

  async scheduleFlush(
    runId: string,
    opts?: { immediate?: boolean },
  ): Promise<boolean> {
    if (this.disposed) return false;
    const timing = this.ensureTiming(runId);
    if (timing.runPaused || timing.sendCircuitOpen) {
      this.cancelAllTimers(runId);
      return false;
    }
    if (opts?.immediate) {
      return await this.flushCaptainOutbox(runId);
    }
    if (this.debounceMs <= 0) {
      const now = this.engine.now();
      if (this.isSendBackoffActive(timing, now)) {
        if (timing.turnInProgress) {
          this.cancelAllTimers(runId);
          return false;
        }
        const backoffRemaining =
          timing.sendBackoffUntil !== null
            ? Math.max(0, timing.sendBackoffUntil - now)
            : 0;
        const existing = this.timers.get(runId);
        if (existing) {
          clearTimeout(existing.timer);
        }
        const firstEnqueuedAt = existing?.firstEnqueuedAt ?? now;
        const timer = setTimeout(() => {
          this.timers.delete(runId);
          void this.flushCaptainOutbox(runId, { respectBackoff: true }).catch(
            () => undefined,
          );
        }, backoffRemaining);
        timer.unref?.();
        this.timers.set(runId, { timer, firstEnqueuedAt });
        return false;
      }
      return await this.flushCaptainOutbox(runId, { respectBackoff: true });
    }

    if (timing.turnInProgress) {
      this.cancelAllTimers(runId);
      return false;
    }

    const state = await this.engine.deps.store.loadSnapshot(runId);
    if (this.disposed || this.timings.get(runId) !== timing) {
      return false;
    }
    if (
      !state ||
      isTerminalRunStatus(state.status) ||
      state.status === "paused" ||
      state.captainWakePaused
    ) {
      if (state) this.syncRunState(state, this.engine.now());
      return false;
    }
    if (timing.turnInProgress || timing.runPaused || timing.sendCircuitOpen) {
      this.cancelAllTimers(runId);
      return false;
    }
    this.updatePendingFlags(timing, state, this.engine.now());
    if (!timing.hasPendingWake) {
      return false;
    }

    const agentState = await this.engine.deps.driver
      .getAgentState(state.captainRef)
      .catch(() => "idle" as const);
    if (this.disposed || this.timings.get(runId) !== timing) {
      return false;
    }
    if (agentState === "working") {
      timing.turnInProgress = true;
      this.cancelAllTimers(runId);
      this.engine.logger.debug(
        "captain-outbox",
        "defer_while_working",
        `Deferred outbox flush for run "${runId}" while Captain is working`,
        { runId, agentId: state.captainRef.agentId },
      );
      return false;
    }
    if (
      timing.turnInProgress ||
      timing.runPaused ||
      timing.sendCircuitOpen ||
      !timing.hasPendingWake
    ) {
      if (timing.turnInProgress || timing.runPaused || timing.sendCircuitOpen) {
        this.cancelAllTimers(runId);
      }
      return false;
    }

    const now = this.engine.now();
    const existing = this.timers.get(runId);
    const firstEnqueuedAt = existing?.firstEnqueuedAt ?? now;
    const elapsed = Math.max(0, now - firstEnqueuedAt);
    const remainingMaxWait = Math.max(0, this.maxWaitMs - elapsed);
    const debounceDelay = Math.min(this.debounceMs, remainingMaxWait);
    const backoffRemaining =
      timing.sendBackoffUntil !== null
        ? Math.max(0, timing.sendBackoffUntil - now)
        : 0;
    const delay = Math.max(debounceDelay, backoffRemaining);

    if (existing) {
      clearTimeout(existing.timer);
    }

    const timer = setTimeout(() => {
      this.timers.delete(runId);
      void this.flushCaptainOutbox(runId, { respectBackoff: true }).catch(
        () => undefined,
      );
    }, delay);
    timer.unref?.();
    this.timers.set(runId, { timer, firstEnqueuedAt });
    return false;
  }

  async flushCaptainOutbox(
    runId: string,
    opts?: { forceDrainPiggyback?: boolean; respectBackoff?: boolean },
  ): Promise<boolean> {
    if (this.disposed) return false;
    this.cancelTimer(runId);

    const forceDrain = opts?.forceDrainPiggyback === true;
    const respectBackoff = opts?.respectBackoff === true;
    if (this.flushInFlight.has(runId)) {
      this.flushRetrigger.add(runId);
      if (forceDrain) this.flushRetriggerForce.add(runId);
      if (!respectBackoff) this.flushRetriggerBypassBackoff.add(runId);
      return false;
    }

    this.flushInFlight.add(runId);
    const promise = (async (): Promise<boolean> => {
      let anyDelivered = false;
      let shouldRun = true;
      let nextForce = forceDrain;
      let nextRespectBackoff = respectBackoff;
      while (shouldRun && !this.disposed) {
        shouldRun = false;
        this.flushRetrigger.delete(runId);
        this.flushRetriggerForce.delete(runId);
        this.flushRetriggerBypassBackoff.delete(runId);
        const delivered = await this.flushOnce(
          runId,
          nextForce,
          nextRespectBackoff,
        );
        if (delivered) anyDelivered = true;
        if (this.flushRetrigger.has(runId) && !this.disposed) {
          const currentTiming = this.timings.get(runId);
          nextForce = this.flushRetriggerForce.has(runId);
          nextRespectBackoff = !this.flushRetriggerBypassBackoff.has(runId);
          this.flushRetrigger.delete(runId);
          this.flushRetriggerForce.delete(runId);
          this.flushRetriggerBypassBackoff.delete(runId);
          if (
            !delivered &&
            (nextRespectBackoff || currentTiming?.sendCircuitOpen)
          ) {
            break;
          }
          shouldRun = true;
        }
      }
      return anyDelivered;
    })();

    this.inFlightPromises.set(runId, promise);
    try {
      return await promise;
    } finally {
      this.flushInFlight.delete(runId);
      this.inFlightPromises.delete(runId);
    }
  }

  /**
   * Executes a slow-tier tick:
   * - Enforces Guardrail 1 (active, !wakePaused, no waiting_human, >=1 active lease).
   * - Pauses when Captain is busy.
   * - Drains accumulated piggyback messages when non-empty.
   * - Otherwise sends a read-only `<orchestrator_inbox kind="keepalive" action_required="false">`
   *   heartbeat with active lease durations and worktree dirty-byte summaries.
   */
  async runKeepaliveTick(runId: string): Promise<boolean> {
    if (this.disposed) return false;
    const timing = this.ensureTiming(runId);
    if (timing.keepaliveInFlight) return false;

    this.cancelKeepaliveTimer(runId);
    timing.keepaliveInFlight = true;

    const promise = this.executeKeepaliveTick(runId, timing);
    this.keepalivePromises.set(runId, promise);
    try {
      return await promise;
    } finally {
      timing.keepaliveInFlight = false;
      this.keepalivePromises.delete(runId);
    }
  }

  private async executeKeepaliveTick(
    runId: string,
    timing: RunTimingState,
  ): Promise<boolean> {
    if (this.disposed || this.timings.get(runId) !== timing) return false;
    const state = await this.engine.deps.store.loadSnapshot(runId);
    if (this.disposed || this.timings.get(runId) !== timing) return false;
    if (!state) return false;
    const now = this.engine.now();
    this.updatePendingFlags(timing, state, now);
    const eligible = isCaptainKeepaliveEligible(state);
    timing.keepaliveEligible = eligible;
    if (!eligible) {
      if (isTerminalRunStatus(state.status) || state.status === "paused") {
        this.syncRunState(state, now);
      } else {
        this.cancelKeepaliveTimer(runId);
      }
      return false;
    }

    if (timing.turnInProgress || timing.runPaused || timing.sendCircuitOpen) {
      if (timing.runPaused || timing.sendCircuitOpen) {
        this.cancelKeepaliveTimer(runId);
      }
      return false;
    }
    if (this.isSendBackoffActive(timing, now)) {
      if (this.started && timing.keepaliveEligible) {
        this.rearmKeepaliveTimer(runId, now);
      }
      return false;
    }

    const agentState = await this.engine.deps.driver
      .getAgentState(state.captainRef)
      .catch(() => "idle" as const);
    if (this.disposed || this.timings.get(runId) !== timing) return false;
    if (agentState === "working") {
      timing.turnInProgress = true;
      this.cancelAllTimers(runId);
      return false;
    }
    if (
      agentState === "closed" ||
      agentState === "offline" ||
      agentState === "attention"
    ) {
      this.engine.logger.debug(
        "captain-outbox",
        "keepalive_skipped_agent_state",
        `Skipped keepalive for run "${runId}" while Captain agentState="${agentState}"`,
        { runId, agentId: state.captainRef.agentId, details: { agentState } },
      );
      if (this.started && timing.keepaliveEligible && !timing.turnInProgress) {
        this.rearmKeepaliveTimer(runId, this.engine.now(), { failureBackoff: true });
      }
      return false;
    }

    // If any pending messages exist (low-priority piggyback or wake), drain them now.
    if (state.captainOutbox.some((item) => item.status === "pending")) {
      const drained = await this.flushCaptainOutbox(runId, {
        forceDrainPiggyback: true,
        respectBackoff: true,
      });
      if (drained) {
        return true;
      }
      if (this.disposed || this.timings.get(runId) !== timing) return false;
      // Pending items may have been pruned as stale; reload snapshot to decide whether heartbeat is needed.
    }

    const fresh = await this.engine.deps.store.loadSnapshot(runId);
    if (this.disposed || this.timings.get(runId) !== timing) return false;
    if (!fresh || !isCaptainKeepaliveEligible(fresh)) {
      if (fresh) this.syncRunState(fresh, this.engine.now());
      else this.cancelKeepaliveTimer(runId);
      return false;
    }
    if (timing.turnInProgress || !timing.keepaliveEligible) {
      if (!timing.keepaliveEligible) this.cancelKeepaliveTimer(runId);
      return false;
    }
    if (fresh.captainOutbox.some((item) => item.status === "pending")) {
      // Failed send left items pending; back off before retrying to avoid 0ms spin loop.
      if (
        this.started &&
        timing.keepaliveEligible &&
        !timing.turnInProgress &&
        !timing.runPaused &&
        !timing.sendCircuitOpen
      ) {
        this.rearmKeepaliveTimer(runId, this.engine.now(), { failureBackoff: true });
      }
      return false;
    }

    const activeLeases = Object.values(fresh.leases).filter((lease) =>
      isLeaseActivelyExecuting(fresh, lease),
    );
    if (activeLeases.length === 0) {
      this.syncRunState(fresh, this.engine.now());
      this.cancelKeepaliveTimer(runId);
      return false;
    }

    const leaseSummaries: KeepaliveLeaseSummary[] = [];
    for (const lease of activeLeases) {
      let dirtyBytes: number | null = null;
      if (lease.worktreePath) {
        try {
          dirtyBytes = await this.engine
            .worktreesFor(fresh.repoRoot)
            .measureDirtyBytes(lease.worktreePath);
        } catch {
          dirtyBytes = null;
        }
      }
      if (
        this.disposed ||
        this.timings.get(runId) !== timing ||
        timing.turnInProgress ||
        !timing.keepaliveEligible
      ) {
        if (!timing.keepaliveEligible) this.cancelKeepaliveTimer(runId);
        return false;
      }
      leaseSummaries.push({
        attemptId: lease.attemptId,
        taskId: lease.taskId,
        role: lease.role,
        elapsedMs: Math.max(0, this.engine.now() - lease.startedAt),
        dirtyBytes,
      });
    }

    // TOCTOU re-validation after async git measureDirtyBytes subprocesses.
    if (
      this.disposed ||
      this.timings.get(runId) !== timing ||
      timing.turnInProgress ||
      !timing.keepaliveEligible
    ) {
      if (!timing.keepaliveEligible) this.cancelKeepaliveTimer(runId);
      return false;
    }

    const latest = await this.engine.deps.store.loadSnapshot(runId);
    const sendNow = this.engine.now();
    if (
      this.disposed ||
      this.timings.get(runId) !== timing ||
      timing.turnInProgress ||
      timing.runPaused ||
      timing.sendCircuitOpen ||
      !latest ||
      !isCaptainKeepaliveEligible(latest)
    ) {
      if (latest) {
        this.syncRunState(latest, sendNow);
      } else {
        this.cancelKeepaliveTimer(runId);
      }
      return false;
    }
    if (this.isSendBackoffActive(timing, sendNow)) {
      if (this.started && timing.keepaliveEligible) {
        this.rearmKeepaliveTimer(runId, sendNow);
      }
      return false;
    }

    this.updatePendingFlags(timing, latest, sendNow);
    if (latest.captainOutbox.some((item) => item.status === "pending")) {
      if (this.started && timing.keepaliveEligible && !timing.turnInProgress) {
        this.rearmKeepaliveTimer(runId, sendNow, { failureBackoff: true });
      }
      return false;
    }

    const latestActiveLeaseIds = new Set(
      Object.values(latest.leases)
        .filter((lease) => isLeaseActivelyExecuting(latest, lease))
        .map((lease) => lease.attemptId),
    );
    const filteredSummaries = leaseSummaries
      .filter((summary) => latestActiveLeaseIds.has(summary.attemptId))
      .map((summary) => {
        const latestLease = latest.leases[summary.attemptId];
        return latestLease
          ? { ...summary, elapsedMs: Math.max(0, sendNow - latestLease.startedAt) }
          : summary;
      });
    if (filteredSummaries.length === 0) {
      this.syncRunState(latest, sendNow);
      this.cancelKeepaliveTimer(runId);
      return false;
    }

    const basis: "turn_started" | "turn_ended" =
      timing.lastCompletedBasis ?? "turn_ended";
    const anchor = timing.lastAnchorAt ?? sendNow;
    const batchId = `obx-ka-${sendNow}-${randomUUID().slice(0, 8)}`;
    const xml = formatCaptainKeepaliveInbox({
      runId,
      batchId,
      activeLeases: filteredSummaries,
      basis,
      elapsedSinceTurnMs: Math.max(0, sendNow - anchor),
      timestamp: sendNow,
      reason: "prefix_cache_keepalive",
    });

    let sent = false;
    try {
      sent = await this.engine.deps.driver.sendMessage(latest.captainRef, xml, {
        queueIfBusy: true,
        busyBehavior: "queue",
      });
    } catch (err) {
      this.engine.logger.error(
        "captain-outbox",
        "keepalive_send_failed",
        `Captain keepalive heartbeat failed for run "${runId}"`,
        {
          runId,
          agentId: latest.captainRef.agentId,
          details: { error: err instanceof Error ? err.message : String(err) },
        },
      );
      sent = false;
    }

    const afterNow = this.engine.now();
    if (this.disposed || this.timings.get(runId) !== timing) {
      return sent;
    }

    if (sent) {
      timing.lastActivityResetAt = afterNow;
      timing.lastAnchorAt = afterNow;
      timing.lastCompletedBasis = "turn_ended";
      timing.hasTurnStartedForCurrentTurn = false;
      timing.keepaliveBackoffUntil = null;
      this.resetTimingSendBackoff(timing);
      this.engine.logger.debug(
        "captain-outbox",
        "keepalive_sent",
        `Sent Captain keepalive heartbeat for run "${runId}" (${filteredSummaries.length} active lease(s))`,
        {
          runId,
          agentId: latest.captainRef.agentId,
          details: { batchId, activeLeases: filteredSummaries.length, basis },
        },
      );
      if (
        this.started &&
        timing.keepaliveEligible &&
        !timing.turnInProgress &&
        !timing.runPaused
      ) {
        this.rearmKeepaliveTimer(runId, afterNow);
      }
    } else {
      this.recordSendFailure(runId, timing, afterNow);
      if (
        this.started &&
        timing.keepaliveEligible &&
        !timing.turnInProgress &&
        !timing.runPaused &&
        !timing.sendCircuitOpen
      ) {
        this.rearmKeepaliveTimer(runId, afterNow, { failureBackoff: true });
      }
    }
    return sent;
  }

  private async flushOnce(
    runId: string,
    forceDrainPiggyback: boolean,
    respectBackoff = false,
  ): Promise<boolean> {
    const initialTiming = this.timings.get(runId);
    if (
      initialTiming &&
      (initialTiming.sendCircuitOpen ||
        (respectBackoff &&
          this.isSendBackoffActive(initialTiming, this.engine.now())))
    ) {
      return false;
    }

    const batchId = `obx-batch-${this.engine.now()}-${randomUUID().slice(0, 8)}`;
    let captainRef: AgentRef | null = null;
    let batchItems: ReturnType<typeof prepareCaptainOutboxBatch>["batchItems"] = [];
    let droppedCount = 0;
    let remainingCount = 0;

    await this.engine.deps.store.withRunLock(runId, async () => {
      const state = await this.engine.deps.store.loadSnapshot(runId);
      const lockNow = this.engine.now();
      if (!state || isTerminalRunStatus(state.status) || state.captainWakePaused) {
        if (state) this.syncRunState(state, lockNow);
        return;
      }

      const timing = this.timings.get(runId);
      if (
        timing &&
        (timing.sendCircuitOpen ||
          (respectBackoff && this.isSendBackoffActive(timing, lockNow)))
      ) {
        return;
      }

      let candidateState = state;
      let heldItems: RunState["captainOutbox"] = [];
      if (state.status === "paused") {
        // Allow only a single fresh pause-transition notice ([run_paused]) from
        // an explicit non-watchdog flush; block all other items and retries
        // while paused. Cold-boot pauses leave the run paused without waking
        // Captain, so [cold_boot_paused] is intentionally not allowed here.
        const isFreshPauseNotice = (item: RunState["captainOutbox"][number]): boolean =>
          item.status === "pending" &&
          item.retryCount === 0 &&
          PAUSED_TRANSITION_NOTICE_KINDS.has(item.kind);
        const canSendFreshPauseNotice =
          !respectBackoff &&
          !timing?.sendCircuitOpen &&
          state.captainOutbox.some(isFreshPauseNotice);
        if (!canSendFreshPauseNotice) {
          this.syncRunState(state, lockNow);
          return;
        }
        const heldIds = new Set<string>();
        for (const item of state.captainOutbox) {
          if (item.status === "pending" && !isFreshPauseNotice(item)) {
            heldIds.add(item.id);
          }
        }
        if (heldIds.size > 0) {
          heldItems = state.captainOutbox.filter((item) => heldIds.has(item.id));
          candidateState = {
            ...state,
            captainOutbox: state.captainOutbox.filter((item) => !heldIds.has(item.id)),
          };
        }
      }

      const prepared = prepareCaptainOutboxBatch(
        candidateState,
        batchId,
        lockNow,
        this.policy,
        { forceDrainPiggyback },
      );

      const nextState =
        heldItems.length > 0
          ? {
              ...prepared.state,
              captainOutbox: [...prepared.state.captainOutbox, ...heldItems].sort(
                (a, b) => a.seq - b.seq,
              ),
            }
          : prepared.state;

      if (!prepared.shouldSend) {
        if (prepared.state !== candidateState) {
          await this.engine.persistAndEmit(nextState, []);
          this.engine.logger.debug(
            "captain-outbox",
            "batch_pruned_empty",
            `Pruned ${prepared.droppedItems.length} stale outbox item(s) for run "${runId}"; nothing to wake`,
            {
              runId,
              details: { droppedCount: prepared.droppedItems.length },
            },
          );
        } else {
          this.syncRunState(state, lockNow);
        }
        return;
      }

      await this.engine.persistAndEmit(nextState, []);
      captainRef = nextState.captainRef;
      batchItems = prepared.batchItems;
      droppedCount = prepared.droppedItems.length;
      remainingCount = prepared.remainingCount;
    });

    if (!captainRef || batchItems.length === 0) {
      return false;
    }

    const xml = formatCaptainInboxBatch(runId, batchId, batchItems, {
      remaining: remainingCount,
    });
    const targetRef: AgentRef = captainRef;
    let sent = false;
    try {
      sent = await this.engine.deps.driver.sendMessage(targetRef, xml, {
        queueIfBusy: true,
        busyBehavior: "queue",
      });
    } catch (err) {
      this.engine.logger.error(
        "captain-outbox",
        "batch_send_failed",
        `Captain outbox batch "${batchId}" sendMessage threw`,
        {
          runId,
          agentId: targetRef.agentId,
          details: {
            batchId,
            count: batchItems.length,
            error: err instanceof Error ? err.message : String(err),
          },
        },
      );
      sent = false;
    }

    await this.engine.deps.store.withRunLock(runId, async () => {
      const current = await this.engine.deps.store.loadSnapshot(runId);
      if (!current) return;
      const done = completeCaptainOutboxBatch(
        current,
        batchId,
        sent,
        this.engine.now(),
        droppedCount,
      );
      await this.engine.persistAndEmit(done.state, done.events);
    });

    if (sent) {
      const timing = this.timings.get(runId);
      const sentAt = this.engine.now();
      if (timing && !this.disposed) {
        timing.lastActivityResetAt = sentAt;
        timing.lastAnchorAt = sentAt;
        timing.lastCompletedBasis = "turn_ended";
        timing.hasTurnStartedForCurrentTurn = false;
        timing.keepaliveBackoffUntil = null;
        this.resetTimingSendBackoff(timing);
        if (timing.hasPendingWake) {
          timing.pendingWakeSince = sentAt;
        }
        if (
          this.started &&
          timing.keepaliveEligible &&
          !timing.turnInProgress &&
          !timing.runPaused
        ) {
          this.rearmKeepaliveTimer(runId, sentAt);
        }
      }
      this.engine.logger.debug(
        "captain-outbox",
        "batch_delivered",
        `Delivered Captain outbox batch "${batchId}" (${batchItems.length} item(s), dropped=${droppedCount}, remaining=${remainingCount})`,
        {
          runId,
          agentId: targetRef.agentId,
          details: { batchId, count: batchItems.length, droppedCount, remainingCount },
        },
      );
    } else {
      const timing = this.timings.get(runId);
      const failAt = this.engine.now();
      if (timing && !this.disposed) {
        this.recordSendFailure(runId, timing, failAt);
      }
      this.engine.logger.warn(
        "captain-outbox",
        "batch_reverted",
        `Captain outbox batch "${batchId}" reverted to pending`,
        {
          runId,
          agentId: targetRef.agentId,
          details: {
            batchId,
            count: batchItems.length,
            ...(timing
              ? {
                  consecutiveSendFailures: timing.consecutiveSendFailures,
                  sendBackoffUntil: timing.sendBackoffUntil,
                  sendCircuitOpen: timing.sendCircuitOpen,
                }
              : {}),
          },
        },
      );
    }

    return sent;
  }

  private ensureTiming(runId: string): RunTimingState {
    let timing = this.timings.get(runId);
    if (!timing) {
      timing = {
        turnInProgress: false,
        runPaused: false,
        wakePaused: false,
        lastTurnStartedAt: null,
        lastTurnEndedAt: null,
        hasTurnStartedForCurrentTurn: false,
        lastActivityResetAt: null,
        lastAnchorAt: null,
        lastCompletedBasis: null,
        hasPendingAny: false,
        hasPendingWake: false,
        pendingWakeSince: null,
        keepaliveEligible: false,
        keepaliveDueAt: null,
        keepaliveBackoffUntil: null,
        keepaliveTimer: null,
        keepaliveInFlight: false,
        consecutiveSendFailures: 0,
        sendBackoffUntil: null,
        sendCircuitOpen: false,
      };
      this.timings.set(runId, timing);
    }
    return timing;
  }

  private isSendBackoffActive(timing: RunTimingState, now: number): boolean {
    return (
      timing.sendCircuitOpen ||
      (timing.sendBackoffUntil !== null && now < timing.sendBackoffUntil)
    );
  }

  private resetTimingSendBackoff(timing: RunTimingState): void {
    timing.consecutiveSendFailures = 0;
    timing.sendBackoffUntil = null;
    timing.sendCircuitOpen = false;
    timing.keepaliveBackoffUntil = null;
  }

  private recordSendFailure(
    runId: string,
    timing: RunTimingState,
    now: number,
  ): void {
    timing.consecutiveSendFailures += 1;
    const baseMs =
      Number.isFinite(this.sendBackoffBaseMs) && this.sendBackoffBaseMs > 0
        ? this.sendBackoffBaseMs
        : DEFAULT_CAPTAIN_SEND_BACKOFF_BASE_MS;
    const maxMs = Math.max(
      baseMs,
      Number.isFinite(this.sendBackoffMaxMs) && this.sendBackoffMaxMs > 0
        ? this.sendBackoffMaxMs
        : DEFAULT_CAPTAIN_SEND_BACKOFF_MAX_MS,
    );
    const backoffMs = Math.min(
      maxMs,
      baseMs * 2 ** Math.max(0, timing.consecutiveSendFailures - 1),
    );
    timing.sendBackoffUntil = now + backoffMs;
    this.cancelTimer(runId);

    const threshold =
      Number.isFinite(this.maxConsecutiveSendFailures) &&
      this.maxConsecutiveSendFailures > 0
        ? Math.floor(this.maxConsecutiveSendFailures)
        : DEFAULT_CAPTAIN_SEND_MAX_CONSECUTIVE_FAILURES;
    if (timing.consecutiveSendFailures >= threshold) {
      const wasOpen = timing.sendCircuitOpen;
      timing.sendCircuitOpen = true;
      this.cancelKeepaliveTimer(runId);
      if (!wasOpen) {
        this.engine.logger.warn(
          "captain-outbox",
          "send_circuit_opened",
          `Paused automatic Captain outbox retries for run "${runId}" after ${timing.consecutiveSendFailures} consecutive send failure(s)`,
          {
            runId,
            details: {
              consecutiveSendFailures: timing.consecutiveSendFailures,
              maxConsecutiveSendFailures: threshold,
              sendBackoffUntil: timing.sendBackoffUntil,
            },
          },
        );
      }
    } else if (
      timing.keepaliveTimer &&
      timing.keepaliveDueAt !== null &&
      timing.keepaliveDueAt < timing.sendBackoffUntil
    ) {
      this.rearmKeepaliveTimer(runId, now);
    }
  }

  private updatePendingFlags(
    timing: RunTimingState,
    state: RunState,
    now: number = this.engine.now(),
  ): void {
    const prevWake = timing.hasPendingWake;
    let hasAny = false;
    let hasWakeItem = false;
    let pendingPiggybackCount = 0;
    for (const item of state.captainOutbox) {
      if (item.status !== "pending") continue;
      hasAny = true;
      if (item.wakeRequired) {
        hasWakeItem = true;
      } else {
        pendingPiggybackCount += 1;
      }
    }
    const bufferLimit = computePiggybackBufferLimit(state, this.policy);
    const bufferFull = pendingPiggybackCount >= bufferLimit;
    const suppressed =
      isTerminalRunStatus(state.status) ||
      state.status === "paused" ||
      state.captainWakePaused;
    const hasWake = !suppressed && (hasWakeItem || bufferFull);

    timing.hasPendingAny = hasAny;
    timing.hasPendingWake = hasWake;
    if (hasWake && !prevWake) {
      timing.pendingWakeSince = now;
    } else if (!hasWake) {
      timing.pendingWakeSince = null;
    }
  }

  private rearmKeepaliveTimer(
    runId: string,
    now: number,
    opts?: { failureBackoff?: boolean },
  ): void {
    const timing = this.timings.get(runId);
    if (!timing) return;
    if (timing.keepaliveTimer) {
      clearTimeout(timing.keepaliveTimer);
      timing.keepaliveTimer = null;
    }
    timing.keepaliveDueAt = null;

    if (
      this.disposed ||
      !this.started ||
      !timing.keepaliveEligible ||
      timing.turnInProgress ||
      timing.runPaused ||
      timing.sendCircuitOpen
    ) {
      return;
    }

    const basis: "turn_started" | "turn_ended" =
      timing.lastCompletedBasis ?? "turn_ended";
    const intervalMs =
      basis === "turn_started"
        ? this.keepaliveStartedMs
        : this.keepaliveEndedMs;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      return;
    }

    let dueAt: number;
    if (opts?.failureBackoff) {
      const floorMs =
        Number.isFinite(this.watchdogIntervalMs) && this.watchdogIntervalMs > 0
          ? this.watchdogIntervalMs
          : DEFAULT_CAPTAIN_WATCHDOG_MS;
      const backoffMs = Math.max(intervalMs, floorMs);
      dueAt = now + backoffMs;
      timing.keepaliveBackoffUntil = dueAt;
    } else {
      const anchor = timing.lastAnchorAt ?? now;
      timing.lastAnchorAt = anchor;
      timing.lastCompletedBasis = basis;
      dueAt = anchor + intervalMs;
      if (timing.keepaliveBackoffUntil !== null && timing.keepaliveBackoffUntil > dueAt) {
        dueAt = timing.keepaliveBackoffUntil;
      }
    }
    if (timing.sendBackoffUntil !== null && timing.sendBackoffUntil > dueAt) {
      dueAt = timing.sendBackoffUntil;
    }

    const delayMs = Math.max(0, dueAt - now);
    timing.keepaliveDueAt = dueAt;

    const timer = setTimeout(() => {
      timing.keepaliveTimer = null;
      void this.runKeepaliveTick(runId).catch(() => undefined);
    }, delayMs);
    timer.unref?.();
    timing.keepaliveTimer = timer;
  }
}
