import { createHash } from "node:crypto";
import {
  DEFAULT_HEALTHY_READ_WINDOW_MS,
  L2_STALL_SUGGESTIONS,
  buildStallTriagePrompt,
  computeActivityRepetitionStats,
  evaluateLayer1TelemetryFunnel,
  evaluateSweepTick,
  formatHardCeilingSummary,
  formatStallTriageCard,
  parseStallTriageResult,
  redactSensitiveTrace,
  resolveHardZeroOutputWallMs,
  resolveRoleRouteEndpoint,
  resolveStallTriageConfig,
  resolveStallTriageRole,
  type RoleRouteEndpoint,
  type FunnelToolCallSample,
  type Layer1TelemetryDecision,
  type LivenessDecision,
  type LivenessPolicy,
  type TriageActivityItem,
} from "@baton/core";
import {
  CAPTAIN_OUTBOX_MAX_TEXT_CHARS,
  STALL_TRIAGE_RESULT_JSON_SCHEMA,
  resolveStallAlertsEnabled,
  type AgentRef,
  type AttemptLease,
  type OrchEvent,
  type RunState,
  type StallTriageClassification,
  type StallTriageConfig,
  type StallTriagePhase,
  type StallTriageReport,
  type StallTriageSignalSource,
  type TaskContract,
  type TeamRole,
} from "@baton/protocol";
import type {
  AgentActivityItem,
  AgentActivitySnapshot,
  ProviderErrorTrigger,
  ResolvedAgentProfile,
} from "./driver.js";
import type { OrchestratorEngine } from "./engine.js";

export const TRIAGE_LOG_SCOPE = "stall-triage";
export const MAX_TRIAGE_TIMEOUT_MS = 20_000;
export const FALLBACK_MIN_REMAINING_MS = 4_000;
export const CIRCUIT_FAILURE_THRESHOLD = 5;
export const CIRCUIT_OPEN_DURATION_MS = 5 * 60_000;
export const STALE_INFLIGHT_REAP_GRACE_MS = 5_000;
export const SNAPSHOT_PREV_TARGET_AGE_MS = 90_000;
export const SNAPSHOT_HISTORY_MAX_AGE_MS = 5 * 60_000;
export const SNAPSHOT_HISTORY_MAX_ENTRIES = 16;

export interface InFlightTriageEntry {
  runId: string;
  taskId: string;
  attemptId: string;
  startedAt: number;
  deadlineAt: number;
  controller: AbortController;
  promise: Promise<void>;
}

export type SidecarRunOutcome =
  | "ok"
  | "timeout"
  | "invalid_json"
  | "route_missing"
  | "skipped_disabled"
  | "skipped_unsafe_provider"
  | "skipped_budget"
  | "skipped_stale"
  | "circuit_open"
  | "driver_missing"
  | "error";

export interface LeaseTelemetrySample {
  agentState: "idle" | "working" | "attention" | "closed" | "offline" | null;
  hasTelemetrySource: boolean;
  activitySnapshot: AgentActivitySnapshot | null;
  contextTokens: number | null;
  latestSeqEnd: number | null;
  activeTurnId: string | null;
  contextTokensDelta: number | null;
  timelineSeqDelta: number | null;
  hasCompletedNonErrorToolCallInTail: boolean;
  signalSource: StallTriageSignalSource;
  doubleGateValid: boolean;
  doubleGateReason: string;
  recentToolCalls: FunnelToolCallSample[];
  priorToolTargetKeys: string[];
  triageActivities: TriageActivityItem[];
  snapshotPrevText: string;
  snapshotNowText: string;
  noStreamOrUsageDeltaMs: number;
  monologueDurationMs: number;
  idleDurationMs: number;
  newBaselineTokens: number | null;
  newBaselineSeq: number | null;
  newBaselineActivityAt: number | null;
}

export interface StallTriageMetrics {
  runsTotal: Record<string, number>;
  classTotal: Record<string, number>;
  graceTotal: Record<string, number>;
  graceOutcomeTotal: Record<string, number>;
  latencyMs: number[];
  promptTokensEst: number[];
}

export interface SidecarExecutionResult {
  ok: boolean;
  outcome: SidecarRunOutcome;
  report: StallTriageReport | null;
  card: string | null;
  latencyMs: number;
  promptTokensEst: number;
  modelUsed: {
    hostId: string;
    provider: string;
    model: string;
    reasoningEffort: "low" | "medium";
  } | null;
}

interface SnapshotHistoryEntry {
  at: number;
  text: string;
}

function makeMetricKey(...parts: string[]): string {
  return parts.join("|");
}

function incrementMetric(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

function shortArgHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return name === "AbortError" || name === "TimeoutError";
}

function classifyFallbackTrigger(err: unknown): ProviderErrorTrigger {
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();
  if (isAbortError(err) || lower.includes("timeout") || lower.includes("timed out")) {
    return "TIMEOUT";
  }
  if (lower.includes("429") || lower.includes("rate limit") || lower.includes("rate_limit")) {
    return "RATE_LIMIT";
  }
  if (lower.includes("quota") || lower.includes("insufficient_quota")) {
    return "QUOTA";
  }
  if (lower.includes("401") || lower.includes("403") || lower.includes("auth") || lower.includes("api key")) {
    return "AUTH";
  }
  return "SERVER";
}

function composeMergedL2Message(baseL2: string, appendix: string): string {
  const combined = `${baseL2}\n\n${appendix}`;
  if (combined.length <= CAPTAIN_OUTBOX_MAX_TEXT_CHARS) return combined;
  const remaining = CAPTAIN_OUTBOX_MAX_TEXT_CHARS - baseL2.length - 3;
  if (remaining <= 32) {
    return baseL2.length <= CAPTAIN_OUTBOX_MAX_TEXT_CHARS
      ? baseL2
      : `${baseL2.slice(0, CAPTAIN_OUTBOX_MAX_TEXT_CHARS - 1)}…`;
  }
  return `${baseL2}\n\n${appendix.slice(0, remaining - 1)}…`;
}

function toTriageActivities(
  items: readonly AgentActivityItem[],
): TriageActivityItem[] {
  return items.map((item) => {
    const isError = item.kind === "error" || item.status === "failed";
    const keySource = `${item.name ?? ""}\0${item.text.slice(0, 200)}`;
    return {
      seq: item.seq,
      at: item.at,
      kind: item.kind,
      ...(item.name !== undefined ? { name: item.name } : {}),
      ...(item.status !== undefined ? { status: item.status } : {}),
      text: item.text,
      ...(item.kind === "tool_call" || item.kind === "tool_result"
        ? { argHash: shortArgHash(keySource) }
        : {}),
      isError,
    };
  });
}

function toFunnelToolCalls(
  items: readonly AgentActivityItem[],
): FunnelToolCallSample[] {
  const out: FunnelToolCallSample[] = [];
  for (const item of items) {
    if (item.kind !== "tool_call") continue;
    const toolName = item.name?.trim() || "tool";
    out.push({
      at: item.at,
      toolName,
      argHash: shortArgHash(`${toolName}\0${item.text.slice(0, 200)}`),
      isError: item.status === "failed",
    });
  }
  return out;
}

function extractReasoningFullText(items: readonly AgentActivityItem[]): string {
  const parts: string[] = [];
  for (const item of items) {
    if (item.kind === "thinking" || item.kind === "assistant_message") {
      const trimmed = item.text.trim();
      if (trimmed.length > 0) parts.push(trimmed);
    }
  }
  return parts.join("\n");
}

function extractReasoningTailText(items: readonly AgentActivityItem[]): string {
  return extractReasoningFullText(items).slice(-1_200);
}

/** Redacts secrets, strips control characters/newlines, and clamps length before injecting model text into member steer prompts. */
export function sanitizePromptHint(raw: string | null | undefined, maxChars = 160): string {
  if (!raw || raw.trim().length === 0) return "";
  const redacted = redactSensitiveTrace(raw);
  const cleaned = redacted
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1))}…`;
}

interface StreamProgressState {
  lastTextLen: number;
  lastTextHash: string;
  lastSeqEnd: number | null;
  lastProgressAt: number;
}

function linkAbortSignals(
  signals: readonly (AbortSignal | undefined)[],
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const active = signals.filter((s): s is AbortSignal => s !== undefined);
  const cleanups: Array<() => void> = [];

  for (const s of active) {
    if (s.aborted) {
      controller.abort(s.reason);
      break;
    }
    const onAbort = () => controller.abort(s.reason);
    s.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => s.removeEventListener("abort", onAbort));
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      for (const fn of cleanups) fn();
    },
  };
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal?.aborted);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve(true);
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      resolve(false);
    };
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ timedOut: true });
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve({ timedOut: true });
    };
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
    };

    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });

    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanup();
        resolve({ timedOut: false, value });
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanup();
        reject(error);
      },
    );
  });
}

export class StallTriageRunner {
  readonly triageInFlightByAttempt = new Map<string, InFlightTriageEntry>();
  readonly pendingTriageTasks = new Set<Promise<void>>();
  readonly metrics: StallTriageMetrics = {
    runsTotal: {},
    classTotal: {},
    graceTotal: {},
    graceOutcomeTotal: {},
    latencyMs: [],
    promptTokensEst: [],
  };

  private readonly pendingControllers = new Set<AbortController>();
  private readonly cooldownUntilByAttempt = new Map<string, number>();
  private readonly priorTargetKeysByAttempt = new Map<string, Map<string, number>>();
  private readonly streamProgressByAttempt = new Map<string, StreamProgressState>();
  private readonly snapshotHistoryByAttempt = new Map<string, SnapshotHistoryEntry[]>();
  private readonly graceOutcomeRecorded = new Set<string>();
  private activeTriageCount = 0;
  private consecutiveFailures = 0;
  private circuitOpenUntil = 0;
  private disposed = false;

  constructor(private readonly engine: OrchestratorEngine) {}

  reset(): void {
    this.disposed = false;
  }

  resolveConfig(overlay: Parameters<typeof resolveStallTriageConfig>[0]): StallTriageConfig {
    const cfg = resolveStallTriageConfig(overlay);
    return {
      ...cfg,
      timeoutMs: Math.min(cfg.timeoutMs, MAX_TRIAGE_TIMEOUT_MS),
    };
  }

  isCircuitOpen(now: number): boolean {
    return now < this.circuitOpenUntil;
  }

  getActiveTriageCount(): number {
    return this.activeTriageCount;
  }

  getConsecutiveFailures(): number {
    return this.consecutiveFailures;
  }

  getCircuitOpenUntil(): number {
    return this.circuitOpenUntil;
  }

  isAttemptInFlight(attemptId: string): boolean {
    return this.triageInFlightByAttempt.has(attemptId);
  }

  isInCooldown(attemptId: string, now: number): boolean {
    return now < (this.cooldownUntilByAttempt.get(attemptId) ?? 0);
  }

  markAttemptCooldown(attemptId: string, cooldownMs: number, now: number): void {
    if (cooldownMs <= 0) return;
    this.cooldownUntilByAttempt.set(attemptId, now + cooldownMs);
  }

  reapStaleInFlight(now: number): void {
    for (const [attemptId, entry] of this.triageInFlightByAttempt) {
      if (now > entry.deadlineAt + STALE_INFLIGHT_REAP_GRACE_MS) {
        this.engine.logger.warn(
          TRIAGE_LOG_SCOPE,
          "inflight_stale_abort",
          `Aborting stale in-flight triage for attempt "${attemptId}"`,
          {
            runId: entry.runId,
            taskId: entry.taskId,
            details: { attemptId, startedAt: entry.startedAt, deadlineAt: entry.deadlineAt, now },
          },
        );
        entry.controller.abort(new Error("stale_triage_reaped"));
      }
    }
  }

  clearAttemptState(attemptId: string, opts?: { clearGraceOutcome?: boolean }): void {
    this.cooldownUntilByAttempt.delete(attemptId);
    this.priorTargetKeysByAttempt.delete(attemptId);
    this.streamProgressByAttempt.delete(attemptId);
    this.snapshotHistoryByAttempt.delete(attemptId);
    if (opts?.clearGraceOutcome !== false) {
      this.graceOutcomeRecorded.delete(attemptId);
    }
  }

  recordGraceOutcome(
    attemptId: string,
    outcome: "progressed_or_done" | "escalated_after_ttl",
  ): void {
    if (this.graceOutcomeRecorded.has(attemptId)) return;
    this.graceOutcomeRecorded.add(attemptId);
    incrementMetric(this.metrics.graceOutcomeTotal, outcome);
    this.engine.logger.info(
      TRIAGE_LOG_SCOPE,
      "grace_outcome",
      `Grace outcome for "${attemptId}": ${outcome}`,
      { details: { attemptId, outcome } },
    );
  }

  private recordSnapshotHistory(
    attemptId: string,
    text: string,
    now: number,
  ): { prevText: string; nowText: string } {
    const trimmed = text.trim();
    const list = this.snapshotHistoryByAttempt.get(attemptId) ?? [];
    const cutoff = now - SNAPSHOT_HISTORY_MAX_AGE_MS;
    const retained = list.filter((e) => e.at >= cutoff);
    const prevTarget = now - SNAPSHOT_PREV_TARGET_AGE_MS;

    // Pick the entry closest to (and <=) T_-90s; otherwise fall back to oldest retained entry.
    let prevCandidate: SnapshotHistoryEntry | undefined;
    for (const entry of retained) {
      if (entry.at <= prevTarget) {
        prevCandidate = entry;
      }
    }
    if (!prevCandidate && retained.length > 0) {
      prevCandidate = retained[0];
    }

    if (trimmed.length > 0) {
      const last = retained[retained.length - 1];
      if (!last || last.text !== trimmed) {
        retained.push({ at: now, text: trimmed });
      }
      if (retained.length > SNAPSHOT_HISTORY_MAX_ENTRIES) {
        retained.splice(0, retained.length - SNAPSHOT_HISTORY_MAX_ENTRIES);
      }
      this.snapshotHistoryByAttempt.set(attemptId, retained);
    }

    return {
      prevText: prevCandidate?.text ?? "",
      nowText: trimmed || retained[retained.length - 1]?.text || "",
    };
  }

  private recordFailure(
    phase: StallTriagePhase,
    outcome: SidecarRunOutcome,
    now: number,
    message: string,
    meta?: { runId?: string; taskId?: string; attemptId?: string; details?: Record<string, unknown> },
  ): void {
    incrementMetric(this.metrics.runsTotal, makeMetricKey(phase, outcome));
    if (
      outcome === "timeout" ||
      outcome === "invalid_json" ||
      outcome === "error"
    ) {
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
        this.circuitOpenUntil = now + CIRCUIT_OPEN_DURATION_MS;
        this.engine.logger.warn(
          TRIAGE_LOG_SCOPE,
          "circuit_opened",
          `Stall triage circuit breaker opened for ${CIRCUIT_OPEN_DURATION_MS}ms after ${this.consecutiveFailures} consecutive failures`,
          {
            ...(meta?.runId ? { runId: meta.runId } : {}),
            ...(meta?.taskId ? { taskId: meta.taskId } : {}),
            details: { consecutiveFailures: this.consecutiveFailures, openUntil: this.circuitOpenUntil },
          },
        );
      }
    }
    this.engine.logger.warn(TRIAGE_LOG_SCOPE, `triage_${outcome}`, message, {
      ...(meta?.runId ? { runId: meta.runId } : {}),
      ...(meta?.taskId ? { taskId: meta.taskId } : {}),
      details: {
        phase,
        outcome,
        ...(meta?.attemptId ? { attemptId: meta.attemptId } : {}),
        ...(meta?.details ?? {}),
      },
    });
  }

  /**
   * Samples initial baseline tokens & timeline seq right after lease issuance
   * (outside `withRunLock`) and persists them if the lease is still active.
   */
  async sampleAndPersistLeaseBaseline(
    runId: string,
    attemptId: string,
    agentRef: AgentRef,
  ): Promise<void> {
    const driver = this.engine.deps.driver;
    if (!driver.getAgentContextTokens && !driver.readRecentActivities) return;

    const now = this.engine.now();
    let contextTokens: number | null = null;
    let latestSeqEnd: number | null = null;

    if (driver.readRecentActivities) {
      try {
        const snap = await driver.readRecentActivities(agentRef, {
          limit: 8,
          maxCharsPerItem: 400,
        });
        if (snap) {
          latestSeqEnd = snap.latestSeqEnd;
          if (typeof snap.contextTokens === "number" && Number.isFinite(snap.contextTokens)) {
            contextTokens = snap.contextTokens;
          }
          const text = extractReasoningTailText(snap.activities);
          if (text.length > 0) this.recordSnapshotHistory(attemptId, text, now);
        }
      } catch {
        // Best-effort baseline sampling never breaks dispatch.
      }
    }

    if (contextTokens === null && driver.getAgentContextTokens) {
      try {
        const tok = await driver.getAgentContextTokens(agentRef);
        if (typeof tok === "number" && Number.isFinite(tok) && tok >= 0) {
          contextTokens = tok;
        }
      } catch {
        // Best-effort baseline sampling never breaks dispatch.
      }
    }

    await this.engine.deps.store.withRunLock(runId, async () => {
      const state = await this.engine.deps.store.loadSnapshot(runId);
      if (!state || state.status !== "active") return;
      if (
        !resolveStallAlertsEnabled(
          state.mode,
          state.teamTopology?.stallAlertsEnabled,
        )
      ) {
        return;
      }
      const lease = state.leases[attemptId];
      if (!lease || lease.status !== "active") return;

      const updated: AttemptLease = {
        ...lease,
        lastObservedContextTokens: contextTokens ?? lease.lastObservedContextTokens ?? null,
        lastObservedTimelineSeq: latestSeqEnd ?? lease.lastObservedTimelineSeq ?? null,
        lastObservedActivityAt: now,
      };
      await this.engine.persistAndEmit(
        {
          ...state,
          leases: { ...state.leases, [attemptId]: updated },
          updatedAt: now,
        },
        [],
      );
    }).catch(() => undefined);
  }

  /**
   * Collects live telemetry and computes deltas strictly against the lease's
   * previously persisted baseline before returning new baseline values.
   */
  async collectTelemetrySample(
    lease: AttemptLease,
    config: StallTriageConfig,
    now: number,
  ): Promise<LeaseTelemetrySample> {
    const driver = this.engine.deps.driver;
    const hasActivityFn = typeof driver.readRecentActivities === "function";
    const hasTokensFn = typeof driver.getAgentContextTokens === "function";
    const hasTelemetrySource = hasActivityFn || hasTokensFn;

    let agentState: LeaseTelemetrySample["agentState"] = null;
    try {
      agentState = await driver.getAgentState(lease.agentRef);
    } catch {
      agentState = "offline";
    }

    let activitySnapshot: AgentActivitySnapshot | null = null;
    if (hasActivityFn) {
      try {
        activitySnapshot = await driver.readRecentActivities!(lease.agentRef, {
          limit: Math.min(Math.max(config.maxActivities * 3, 20), 40),
          maxCharsPerItem: Math.max(config.snapshotNowChars, 1_200),
        });
      } catch {
        activitySnapshot = null;
      }
    }

    let contextTokens: number | null =
      activitySnapshot?.contextTokens !== undefined &&
      activitySnapshot?.contextTokens !== null &&
      Number.isFinite(activitySnapshot.contextTokens)
        ? activitySnapshot.contextTokens
        : null;

    if (contextTokens === null && hasTokensFn) {
      try {
        const tok = await driver.getAgentContextTokens!(lease.agentRef);
        if (typeof tok === "number" && Number.isFinite(tok) && tok >= 0) {
          contextTokens = tok;
        }
      } catch {
        contextTokens = null;
      }
    }

    const latestSeqEnd =
      activitySnapshot?.latestSeqEnd !== undefined &&
      activitySnapshot?.latestSeqEnd !== null &&
      Number.isFinite(activitySnapshot.latestSeqEnd)
        ? activitySnapshot.latestSeqEnd
        : null;
    const activeTurnId = activitySnapshot?.activeTurnId ?? null;
    const hasCompletedNonErrorToolCallInTail =
      activitySnapshot?.hasCompletedNonErrorToolCallInTail === true;

    const prevTokens = lease.lastObservedContextTokens ?? null;
    const prevSeq = lease.lastObservedTimelineSeq ?? null;
    const contextTokensDelta =
      contextTokens !== null && prevTokens !== null
        ? contextTokens - prevTokens
        : null;
    const timelineSeqDelta =
      latestSeqEnd !== null && prevSeq !== null ? latestSeqEnd - prevSeq : null;

    const isUsageDeltaPositive =
      contextTokensDelta !== null && contextTokensDelta > 0;
    const isSeqFallbackEligible =
      config.allowTimelineSeqFallbackWhenNoUsageDelta === true &&
      (contextTokensDelta === null || contextTokensDelta === 0) &&
      timelineSeqDelta !== null &&
      timelineSeqDelta > 0 &&
      hasCompletedNonErrorToolCallInTail;

    let signalSource: StallTriageSignalSource = "none";
    if (isUsageDeltaPositive) {
      signalSource = "usage_delta";
    } else if (isSeqFallbackEligible) {
      signalSource = "timeline_seq_delta";
    }

    const liveTurnValid =
      agentState === "working" &&
      (hasActivityFn ? activeTurnId !== null : true);

    let doubleGateValid = false;
    let doubleGateReason = "ok";
    if (!liveTurnValid) {
      doubleGateReason =
        agentState !== "working"
          ? `agent_state_${agentState ?? "unknown"}`
          : "missing_active_turn_id";
    } else if (signalSource === "none") {
      if (contextTokensDelta === null) {
        doubleGateReason = "missing_usage_baseline_or_current";
      } else if (contextTokensDelta <= 0) {
        doubleGateReason = "non_positive_usage_delta";
      } else {
        doubleGateReason = "no_progress_signal";
      }
    } else {
      doubleGateValid = true;
    }

    const rawActivities = activitySnapshot?.activities ?? [];
    const recentToolCalls = toFunnelToolCalls(rawActivities);
    const triageActivities = toTriageActivities(rawActivities);

    // Track first-seen timestamp per target key so targets first read inside the
    // current 120s healthy-read window are NOT prematurely classified as prior repeats.
    const healthyWindowStart = now - DEFAULT_HEALTHY_READ_WINDOW_MS;
    const priorTargetMap =
      this.priorTargetKeysByAttempt.get(lease.attemptId) ?? new Map<string, number>();
    const priorToolTargetKeys: string[] = [];
    for (const [key, firstSeenAt] of priorTargetMap) {
      if (firstSeenAt < healthyWindowStart) {
        priorToolTargetKeys.push(key);
      }
    }
    if (recentToolCalls.length > 0) {
      const nextMap = new Map(priorTargetMap);
      for (const call of recentToolCalls) {
        if (!call.isError) {
          const key = `${call.toolName}\u0000${call.argHash}`;
          if (!nextMap.has(key)) {
            nextMap.set(key, call.at > 0 ? call.at : now);
          }
        }
      }
      this.priorTargetKeysByAttempt.set(lease.attemptId, nextMap);
    }

    // Track dual time-slice snapshots (T_-90s vs T_now) and full streaming text progress.
    const nowReasoningFull = extractReasoningFullText(rawActivities);
    const nowReasoningHash = shortArgHash(nowReasoningFull);
    const nowReasoningText = nowReasoningFull.slice(-1_200);
    const { prevText: snapshotPrevText, nowText: snapshotNowText } =
      this.recordSnapshotHistory(lease.attemptId, nowReasoningText, now);

    // Derive activity timestamps for Layer 1 funnel checks.
    const latestActivityAt = rawActivities.reduce(
      (maxAt, item) => (item.at > maxAt ? item.at : maxAt),
      0,
    );
    const lastToolAt = rawActivities.reduce(
      (maxAt, item) =>
        item.kind === "tool_call" && item.at > maxAt ? item.at : maxAt,
      0,
    );
    const prevObservedAt = lease.lastObservedActivityAt ?? null;
    const prevStream = this.streamProgressByAttempt.get(lease.attemptId);

    const isFirstTimelineAppearance =
      prevSeq === null &&
      latestSeqEnd !== null &&
      (prevStream === undefined || prevStream.lastSeqEnd === null);
    const hasStreamTextProgress =
      prevStream !== undefined &&
      nowReasoningFull.length > 0 &&
      (nowReasoningFull.length !== prevStream.lastTextLen ||
        nowReasoningHash !== prevStream.lastTextHash);
    const hasProgressDelta =
      isUsageDeltaPositive ||
      (timelineSeqDelta !== null && timelineSeqDelta > 0) ||
      isFirstTimelineAppearance ||
      hasStreamTextProgress;

    const fallbackAnchor =
      latestActivityAt > 0
        ? latestActivityAt
        : prevObservedAt !== null
          ? prevObservedAt
          : now;
    const lastProgressAt = hasProgressDelta
      ? now
      : prevStream !== undefined
        ? prevStream.lastProgressAt
        : fallbackAnchor;

    this.streamProgressByAttempt.set(lease.attemptId, {
      lastTextLen: nowReasoningFull.length,
      lastTextHash: nowReasoningHash,
      lastSeqEnd: latestSeqEnd,
      lastProgressAt,
    });

    let noStreamOrUsageDeltaMs = 0;
    if (hasTelemetrySource && !hasProgressDelta) {
      const anchor =
        prevStream !== undefined
          ? prevStream.lastProgressAt
          : latestActivityAt > 0
            ? latestActivityAt
            : prevObservedAt;
      if (anchor !== null && now >= anchor) {
        noStreamOrUsageDeltaMs = now - anchor;
      }
    }

    let monologueDurationMs = 0;
    if (agentState === "working" && nowReasoningText.length > 0) {
      const anchor = lastToolAt > 0 ? lastToolAt : lease.lastActivityAt;
      monologueDurationMs = Math.max(0, now - anchor);
    }

    const idleDurationMs =
      agentState === "idle"
        ? Math.max(
            0,
            now - (latestActivityAt > 0 ? latestActivityAt : lease.lastActivityAt),
          )
        : 0;

    const newBaselineActivityAt = hasProgressDelta
      ? now
      : prevStream !== undefined
        ? prevStream.lastProgressAt
        : latestActivityAt > 0
          ? latestActivityAt
          : prevObservedAt ?? now;

    return {
      agentState,
      hasTelemetrySource,
      activitySnapshot,
      contextTokens,
      latestSeqEnd,
      activeTurnId,
      contextTokensDelta,
      timelineSeqDelta,
      hasCompletedNonErrorToolCallInTail,
      signalSource,
      doubleGateValid,
      doubleGateReason,
      recentToolCalls,
      priorToolTargetKeys,
      triageActivities,
      snapshotPrevText,
      snapshotNowText,
      noStreamOrUsageDeltaMs,
      monologueDurationMs,
      idleDurationMs,
      newBaselineTokens: contextTokens ?? prevTokens,
      newBaselineSeq: latestSeqEnd ?? prevSeq,
      newBaselineActivityAt,
    };
  }

  evaluateLayer1(
    lease: AttemptLease,
    task: TaskContract,
    dirtyBytes: number,
    sample: LeaseTelemetrySample,
    config: StallTriageConfig,
    idleGraceMs: number,
    now: number,
  ): Layer1TelemetryDecision {
    return evaluateLayer1TelemetryFunnel({
      now,
      task,
      leaseStartedAt: lease.startedAt,
      dirtyBytes,
      activeTurn: sample.agentState === "working",
      idleDurationMs: sample.idleDurationMs,
      idleGraceMs,
      noStreamOrUsageDeltaMs: sample.noStreamOrUsageDeltaMs,
      monologueDurationMs: sample.monologueDurationMs,
      recentToolCalls: sample.recentToolCalls,
      priorToolTargetKeys: sample.priorToolTargetKeys,
      hardZeroOutputWallMsSM: config.hardZeroOutputWallMsSM,
      hardZeroOutputWallMsLXExplore: config.hardZeroOutputWallMsLXExplore,
    });
  }

  async executeSidecar(params: {
    phase: StallTriagePhase;
    runId: string;
    task: TaskContract;
    lease: AttemptLease;
    dirtyBytes: number;
    sample: LeaseTelemetrySample;
    config: StallTriageConfig;
    livenessPolicy: LivenessPolicy;
    now: number;
    graceGranted?: boolean;
    graceUntil?: number | null;
    signal?: AbortSignal;
  }): Promise<SidecarExecutionResult> {
    const {
      phase,
      runId,
      task,
      lease,
      dirtyBytes,
      sample,
      config,
      livenessPolicy,
      now,
    } = params;

    const empty = (outcome: SidecarRunOutcome, latencyMs = 0, promptTokensEst = 0): SidecarExecutionResult => ({
      ok: false,
      outcome,
      report: null,
      card: null,
      latencyMs,
      promptTokensEst,
      modelUsed: null,
    });

    if (!config.enabled) {
      incrementMetric(this.metrics.runsTotal, makeMetricKey(phase, "skipped_disabled"));
      return empty("skipped_disabled");
    }
    if (this.disposed || params.signal?.aborted) {
      incrementMetric(this.metrics.runsTotal, makeMetricKey(phase, "timeout"));
      return empty("timeout");
    }
    const driver = this.engine.deps.driver;
    if (typeof driver.runStatelessTriage !== "function") {
      this.recordFailure(
        phase,
        "driver_missing",
        now,
        "HostDriver does not implement runStatelessTriage; silently degrading",
        { runId, taskId: task.id, attemptId: lease.attemptId },
      );
      return empty("driver_missing");
    }
    if (this.isCircuitOpen(now)) {
      incrementMetric(this.metrics.runsTotal, makeMetricKey(phase, "circuit_open"));
      this.engine.logger.warn(
        TRIAGE_LOG_SCOPE,
        "triage_circuit_open",
        `Skipped stall triage for "${lease.attemptId}" because circuit breaker is open`,
        { runId, taskId: task.id, details: { attemptId: lease.attemptId, openUntil: this.circuitOpenUntil } },
      );
      return empty("circuit_open");
    }
    if (this.activeTriageCount >= config.maxConcurrentTriage) {
      incrementMetric(this.metrics.runsTotal, makeMetricKey(phase, "skipped_budget"));
      this.engine.logger.warn(
        TRIAGE_LOG_SCOPE,
        "triage_semaphore_full",
        `Skipped stall triage for "${lease.attemptId}" (active=${this.activeTriageCount}/${config.maxConcurrentTriage})`,
        { runId, taskId: task.id, details: { attemptId: lease.attemptId } },
      );
      return empty("skipped_budget");
    }

    // Acquire semaphore slot synchronously BEFORE any await (eliminates check-then-await race).
    this.activeTriageCount += 1;
    let cleanup: (() => void) | undefined;
    try {
      // Flat-role stall triage binding: the frozen team's researcher role directly
      // owns provider/model/thinking. No tier routing, route profile or fallback model.
      const hostsOnline = new Map<string, boolean>();
      const providersReady = new Map<string, boolean>();
      const providerSandboxSupport = new Map<string, boolean>();
      try {
        const hosts = await driver.listHosts();
        for (const h of hosts) hostsOnline.set(h.hostId, h.online);
        const providers = await driver.listProviders();
        for (const p of providers) {
          const key = `${p.hostId}\0${p.provider}`;
          providersReady.set(key, p.ready);
          if (
            p.capabilities.supportsReadOnlySandbox === false ||
            p.capabilities.supportsToolPolicies === false
          ) {
            providerSandboxSupport.set(key, false);
          } else {
            providerSandboxSupport.set(key, true);
          }
        }
      } catch {
        // Proceed with best-effort check; offline host/provider will fail inside driver.
      }
      const triageRunState = await this.engine.deps.store.loadSnapshot(runId).catch(() => null);
      let triageRole: TeamRole | undefined;
      if (triageRunState) {
        try {
          const topology = await this.engine.resolveRunTopology(triageRunState);
          triageRole = topology ? resolveStallTriageRole(topology) : undefined;
        } catch {
          triageRole = undefined;
        }
      }
      if (!triageRole) {
        this.recordFailure(
          phase,
          "route_missing",
          now,
          `No flat-team researcher role bound for stall triage in run "${runId}"; configure the team researcher role or disable triage (no tier routing or fallback model is available)`,
          {
            runId,
            taskId: task.id,
            attemptId: lease.attemptId,
            details: { reason: "ERR_TRIAGE_ROLE_UNRESOLVED" },
          },
        );
        return empty("route_missing");
      }
      let baseEndpoint = resolveRoleRouteEndpoint(triageRole);
      let triageRoleProfile: ResolvedAgentProfile | undefined;
      if (triageRole.profileId !== undefined) {
        const profileId = triageRole.profileId;
        const resolveProfile = driver.resolveAgentProfile;
        if (typeof resolveProfile !== "function") {
          this.recordFailure(
            phase,
            "route_missing",
            now,
            `ERR_ROLE_UNRESOLVED: stall triage role "${triageRole.id}" binds native AgentProfile "${profileId}" on host "${baseEndpoint.host}", but the host driver cannot resolve native profiles`,
            {
              runId,
              taskId: task.id,
              attemptId: lease.attemptId,
              details: {
                reason: "ERR_ROLE_UNRESOLVED",
                role: triageRole.id,
                profileId,
                host: baseEndpoint.host,
              },
            },
          );
          return empty("route_missing");
        }
        try {
          const profile = await resolveProfile.call(
            driver,
            baseEndpoint.host,
            profileId,
          );
          if (!profile || profile.id !== profileId || !profile.provider.trim()) {
            throw new Error(
              `native AgentProfile "${profileId}" resolution returned an invalid profile`,
            );
          }
          triageRoleProfile = profile;
          baseEndpoint = {
            ...baseEndpoint,
            provider: profile.provider,
            model: profile.model ?? "",
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const full = message.startsWith("ERR_ROLE_UNRESOLVED")
            ? message
            : `ERR_ROLE_UNRESOLVED: stall triage role "${triageRole.id}" cannot resolve native AgentProfile "${profileId}" on host "${baseEndpoint.host}": ${message}`;
          this.recordFailure(
            phase,
            "route_missing",
            now,
            full,
            {
              runId,
              taskId: task.id,
              attemptId: lease.attemptId,
              details: {
                reason: "ERR_ROLE_UNRESOLVED",
                role: triageRole.id,
                profileId,
                host: baseEndpoint.host,
              },
            },
          );
          return empty("route_missing");
        }
      }
      const triageHost = baseEndpoint.host;
      const providerKey = `${triageHost}\0${baseEndpoint.provider}`;
      if (hostsOnline.size > 0 && hostsOnline.get(triageHost) === false) {
        this.recordFailure(
          phase,
          "route_missing",
          now,
          `Stall triage role "${triageRole.id}" host "${triageHost}" is offline; no fallback model is substituted`,
          { runId, taskId: task.id, attemptId: lease.attemptId, details: { host: triageHost } },
        );
        return empty("route_missing");
      }
      if (providersReady.size > 0 && providersReady.get(providerKey) === false) {
        this.recordFailure(
          phase,
          "route_missing",
          now,
          `Stall triage role "${triageRole.id}" provider "${baseEndpoint.provider}" is unavailable; no fallback model is substituted`,
          {
            runId,
            taskId: task.id,
            attemptId: lease.attemptId,
            details: { host: triageHost, provider: baseEndpoint.provider, model: baseEndpoint.model },
          },
        );
        return empty("route_missing");
      }
      if (providerSandboxSupport.get(providerKey) === false) {
        this.recordFailure(
          phase,
          "skipped_unsafe_provider",
          now,
          `Stall triage role "${triageRole.id}" provider lacks read-only sandbox/tool policy support`,
          {
            runId,
            taskId: task.id,
            attemptId: lease.attemptId,
            details: { host: triageHost, provider: baseEndpoint.provider },
          },
        );
        return empty("skipped_unsafe_provider");
      }
      const triageEndpoint: RoleRouteEndpoint = {
        ...baseEndpoint,
        ...(triageRoleProfile === undefined
          ? { thinking: config.reasoningEffort }
          : {}),
      };

      const timeoutMs = Math.min(config.timeoutMs, MAX_TRIAGE_TIMEOUT_MS);
      const silentMs = Math.max(0, now - lease.lastActivityAt);
      const promptBundle = buildStallTriagePrompt({
        runId,
        taskId: task.id,
        attemptId: lease.attemptId,
        role: lease.role,
        taskKind: task.kind,
        isolation: task.isolation,
        silentMs,
        dirtyBytes,
        agentState: sample.agentState ?? "unknown",
        activeTurnId: sample.activeTurnId,
        contextTokens: sample.contextTokens,
        contextTokensDelta: sample.contextTokensDelta,
        timelineSeqDelta: sample.timelineSeqDelta,
        signalSource: sample.signalSource,
        remindersSent: lease.remindersSent,
        maxL1Reminders: livenessPolicy.maxL1Reminders,
        stallGraceCount: lease.stallGraceCount ?? 0,
        activities: sample.triageActivities,
        snapshotPrevText: sample.snapshotPrevText,
        snapshotNowText: sample.snapshotNowText,
        maxActivities: config.maxActivities,
        maxInputChars: config.maxInputChars,
        snapshotPrevChars: config.snapshotPrevChars,
        snapshotNowChars: config.snapshotNowChars,
        maxOutputTokens: config.maxOutputTokens,
      });
      this.metrics.promptTokensEst.push(promptBundle.promptTokensEst);

      const startWall = Date.now();
      const deadlineWall = startWall + timeoutMs;
      const timeoutController = new AbortController();
      const linked = linkAbortSignals([params.signal, timeoutController.signal]);
      const signal = linked.signal;
      cleanup = linked.cleanup;
      const tryEndpoint = async (
        endpoint: RoleRouteEndpoint,
        remainingMs: number,
      ): Promise<{ ok: true; rawText: string; durationMs: number; endpointUsed: RoleRouteEndpoint } | { ok: false; outcome: SidecarRunOutcome; trigger: ProviderErrorTrigger; error: string }> => {
        try {
          const race = await raceWithTimeout(
            driver.runStatelessTriage!({
              hostId: endpoint.host,
              endpoint,
              ...(triageRoleProfile !== undefined
                ? { profile: triageRoleProfile }
                : {}),
              ...(triageRunState &&
              triageRunState.captainRef.workspaceId &&
              triageRunState.captainRef.workspaceId !== "paseo"
                ? { workspaceId: triageRunState.captainRef.workspaceId }
                : {}),
              systemPrompt: promptBundle.systemPrompt,
              userPayload: promptBundle.userPayload,
              outputSchema: STALL_TRIAGE_RESULT_JSON_SCHEMA,
              timeoutMs: remainingMs,
              signal,
            }),
            remainingMs,
            signal,
          );
          if (race.timedOut) {
            timeoutController.abort(new Error("stall_triage_timeout"));
            return {
              ok: false,
              outcome: "timeout",
              trigger: "TIMEOUT",
              error: `Timed out after ${remainingMs}ms`,
            };
          }
          if (!race.value) {
            return {
              ok: false,
              outcome: "skipped_unsafe_provider",
              trigger: "SERVER",
              error: "Driver declined stateless triage (returned null)",
            };
          }
          return {
            ok: true,
            rawText: race.value.rawText,
            durationMs: race.value.durationMs,
            endpointUsed: race.value.endpointUsed,
          };
        } catch (err) {
          const trigger = classifyFallbackTrigger(err);
          const outcome: SidecarRunOutcome =
            trigger === "TIMEOUT" ? "timeout" : "error";
          return {
            ok: false,
            outcome,
            trigger,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      };

      let runRes = await tryEndpoint(triageEndpoint, timeoutMs);

      const latencyMs = Math.max(0, Date.now() - startWall);
      this.metrics.latencyMs.push(latencyMs);

      if (!runRes.ok) {
        this.recordFailure(
          phase,
          runRes.outcome,
          now,
          `Stall triage failed (${runRes.outcome}): ${runRes.error}`,
          {
            runId,
            taskId: task.id,
            attemptId: lease.attemptId,
            details: { latencyMs, trigger: runRes.trigger },
          },
        );
        return empty(runRes.outcome, latencyMs, promptBundle.promptTokensEst);
      }

      const parsed = parseStallTriageResult(runRes.rawText);
      if (!parsed.ok) {
        this.recordFailure(
          phase,
          "invalid_json",
          now,
          `Stall triage output failed strict validation: ${parsed.error.message}`,
          {
            runId,
            taskId: task.id,
            attemptId: lease.attemptId,
            details: { latencyMs },
          },
        );
        return empty("invalid_json", latencyMs, promptBundle.promptTokensEst);
      }

      // Reset consecutive failures on first clean triage success.
      this.consecutiveFailures = 0;

      const modelUsed = {
        hostId: runRes.endpointUsed.host,
        provider: runRes.endpointUsed.provider,
        model: runRes.endpointUsed.model,
        reasoningEffort: (
          runRes.endpointUsed.thinking === "low"
            ? "low"
            : "medium"
        ) as "low" | "medium",
      };

      const report: StallTriageReport = {
        attemptId: lease.attemptId,
        taskId: task.id,
        role: lease.role,
        phase,
        signalSnapshot: {
          dirtyBytes,
          silentMs,
          agentState: sample.agentState ?? "unknown",
          activeTurnId: sample.activeTurnId,
          contextTokensDelta: sample.contextTokensDelta,
          timelineSeqDelta: sample.timelineSeqDelta,
          signalSource: sample.signalSource,
          activityCount: promptBundle.includedActivities,
        },
        modelUsed,
        latencyMs: runRes.durationMs || latencyMs,
        promptTokensEst: promptBundle.promptTokensEst,
        graceGranted: params.graceGranted ?? false,
        graceUntil: params.graceUntil ?? null,
        result: parsed.value,
      };

      const card = formatStallTriageCard({
        taskId: task.id,
        attemptId: lease.attemptId,
        role: lease.role,
        silentMs,
        dirtyBytes,
        agentState: sample.agentState ?? "unknown",
        contextTokensDelta: sample.contextTokensDelta,
        timelineSeqDelta: sample.timelineSeqDelta,
        signalSource: sample.signalSource,
        activityCount: promptBundle.includedActivities,
        stallGraceCount: lease.stallGraceCount ?? 0,
        modelUsed,
        latencyMs: report.latencyMs,
        result: parsed.value,
        graceGranted: report.graceGranted,
      });

      incrementMetric(this.metrics.runsTotal, makeMetricKey(phase, "ok"));
      incrementMetric(this.metrics.classTotal, parsed.value.classification);

      this.engine.logger.info(
        TRIAGE_LOG_SCOPE,
        "triage_completed",
        `Stall triage completed for "${lease.attemptId}": ${parsed.value.classification} (conf=${parsed.value.confidence.toFixed(2)})`,
        {
          runId,
          taskId: task.id,
          role: lease.role,
          details: {
            phase,
            attemptId: lease.attemptId,
            classification: parsed.value.classification,
            confidence: parsed.value.confidence,
            recommendedAction: parsed.value.recommendedAction,
            latencyMs: report.latencyMs,
          },
        },
      );

      return {
        ok: true,
        outcome: "ok",
        report,
        card,
        latencyMs: report.latencyMs,
        promptTokensEst: promptBundle.promptTokensEst,
        modelUsed,
      };
    } finally {
      cleanup?.();
      this.activeTriageCount = Math.max(0, this.activeTriageCount - 1);
    }
  }

  /**
   * Phase 1 annotation delivery:
   * - When `config.l2AttachWindowMs <= 0` (default Strategy B): returns `null`
   *   synchronously (so native `l2_stalled` fires at 0ms) and dispatches the
   *   sidecar fire-and-forget; upon completion, TOCTOU-verifies the lease is
   *   still `stalled` and delivers `kind: "l2_stalled_triage"`,
   *   `dedupKey: "l2_triage:${attemptId}"`, `wakeRequired: true`.
   * - When `config.l2AttachWindowMs > 0` (Strategy A): waits up to the attach
   *   window for the card so caller can merge it into the native L2 message;
   *   if the window expires first, returns `null` and lets the background task
   *   deliver the annotation via Strategy B when it finishes.
   */
  async triggerPhase1Annotation(params: {
    runId: string;
    task: TaskContract;
    lease: AttemptLease;
    dirtyBytes: number;
    sample?: LeaseTelemetrySample;
    now: number;
  }): Promise<string | null> {
    if (this.disposed) return null;
    const runState = await this.engine.deps.store.loadSnapshot(params.runId).catch(() => null);
    const config = this.resolveConfig(runState?.runOverlay);
    if (
      !runState ||
      !resolveStallAlertsEnabled(
        runState.mode,
        runState.teamTopology?.stallAlertsEnabled,
      )
    ) {
      incrementMetric(this.metrics.runsTotal, makeMetricKey("phase1_annotate", "skipped_disabled"));
      return null;
    }
    if (!config.enabled) {
      incrementMetric(this.metrics.runsTotal, makeMetricKey("phase1_annotate", "skipped_disabled"));
      return null;
    }

    const controller = new AbortController();
    this.pendingControllers.add(controller);

    let attachedResolved = false;
    let markWindowDone: () => void = () => undefined;
    const windowDonePromise =
      config.l2AttachWindowMs > 0
        ? new Promise<void>((resolve) => {
            markWindowDone = resolve;
          })
        : Promise.resolve();

    const work = async (): Promise<SidecarExecutionResult> => {
      const sample =
        params.sample ??
        (await this.collectTelemetrySample(params.lease, config, params.now));
      return await this.executeSidecar({
        phase: "phase1_annotate",
        runId: params.runId,
        task: params.task,
        lease: params.lease,
        dirtyBytes: params.dirtyBytes,
        sample,
        config,
        livenessPolicy: this.engine.livenessPolicy,
        now: params.now,
        signal: controller.signal,
      });
    };

    const sidecarPromise = work();
    const deliveryPromise = Promise.all([sidecarPromise, windowDonePromise])
      .then(async ([res]) => {
        if (attachedResolved) return; // Already merged into native L2 message.
        if (!res.ok || !res.card) return;
        if (this.disposed || controller.signal.aborted) return;

        // TOCTOU check before delivering l2_stalled_triage.
        const latest = await this.engine.deps.store.loadSnapshot(params.runId).catch(() => null);
        const latestTask = latest?.tasks[params.task.id];
        const latestLease = latest?.leases[params.lease.attemptId];
        if (
          !latest ||
          latest.status !== "active" ||
          !latestTask ||
          latestTask.activeAttemptId !== params.lease.attemptId ||
          !latestLease ||
          latestLease.status !== "stalled"
        ) {
          incrementMetric(this.metrics.runsTotal, makeMetricKey("phase1_annotate", "skipped_stale"));
          this.engine.logger.debug(
            TRIAGE_LOG_SCOPE,
            "triage_skipped_stale",
            `Dropped stale Phase 1 triage annotation for "${params.lease.attemptId}"`,
            {
              runId: params.runId,
              taskId: params.task.id,
              details: {
                attemptId: params.lease.attemptId,
                runStatus: latest?.status ?? "missing",
                leaseStatus: latestLease?.status ?? "missing",
                activeAttemptId: latestTask?.activeAttemptId ?? null,
              },
            },
          );
          return;
        }

        await this.engine.notifyCaptain(
          params.runId,
          res.card,
          `l2_triage:${params.lease.attemptId}`,
          {
            kind: "l2_stalled_triage",
            taskId: params.task.id,
            attemptId: params.lease.attemptId,
            wakeRequired: true,
          },
        );
      })
      .catch(() => undefined)
      .finally(() => {
        this.pendingControllers.delete(controller);
        this.pendingTriageTasks.delete(deliveryPromise);
      });

    this.pendingTriageTasks.add(deliveryPromise);

    if (config.l2AttachWindowMs > 0) {
      try {
        const windowResult = await Promise.race([
          sidecarPromise.then((res) => ({ fromWindow: false as const, res })),
          sleepWithAbort(config.l2AttachWindowMs, controller.signal).then(() => ({
            fromWindow: true as const,
          })),
        ]);
        if (!windowResult.fromWindow && windowResult.res.ok && windowResult.res.card) {
          attachedResolved = true;
          return windowResult.res.card;
        }
      } finally {
        markWindowDone();
      }
    }

    return null;
  }

  /**
   * Phase 2 non-blocking two-phase grace gate:
   * Immediately registers the attempt in `triageInFlightByAttempt` and returns.
   * When the sidecar resolves, re-acquires `withRunLock`, re-checks state and
   * live `measureDirtyBytes`, then either grants the single Quiet Grace
   * (without touching `lastActivityAt` and without sending steer), sends an
   * immediate L1 steer for `overthinking_no_write`, or runs native L2 escalation
   * and `advanceRun`.
   */
  launchPhase2Gate(params: {
    runId: string;
    task: TaskContract;
    lease: AttemptLease;
    sample: LeaseTelemetrySample;
    config: StallTriageConfig;
    now: number;
  }): boolean {
    const { runId, task, lease, sample, config, now } = params;
    const attemptId = lease.attemptId;

    if (this.disposed || this.triageInFlightByAttempt.has(attemptId)) {
      return false;
    }

    const controller = new AbortController();
    this.pendingControllers.add(controller);
    const timeoutMs = Math.min(config.timeoutMs, MAX_TRIAGE_TIMEOUT_MS);
    const entry: InFlightTriageEntry = {
      runId,
      taskId: task.id,
      attemptId,
      startedAt: now,
      deadlineAt: now + timeoutMs,
      controller,
      promise: Promise.resolve(),
    };

    const taskPromise = (async () => {
      try {
        const gateState = await this.engine.deps.store
          .loadSnapshot(runId)
          .catch(() => null);
        if (
          !gateState ||
          !resolveStallAlertsEnabled(
            gateState.mode,
            gateState.teamTopology?.stallAlertsEnabled,
          )
        ) {
          incrementMetric(this.metrics.runsTotal, makeMetricKey("phase2_gate", "skipped_disabled"));
          return;
        }
        const res = await this.executeSidecar({
          phase: "phase2_gate",
          runId,
          task,
          lease,
          dirtyBytes: 0,
          sample,
          config,
          livenessPolicy: this.engine.livenessPolicy,
          now,
          signal: controller.signal,
        });

        if (this.disposed || controller.signal.aborted) return;

        let captainL2Text: string | null = null;
        let shouldAdvance = false;

        await this.engine.deps.store.withRunLock(runId, async () => {
          const current = await this.engine.deps.store.loadSnapshot(runId);
          if (!current || current.status !== "active") return;
          const curTask = current.tasks[task.id];
          const curLease = current.leases[attemptId];
          if (
            !curTask ||
            !curLease ||
            curLease.status !== "active" ||
            curTask.activeAttemptId !== attemptId
          ) {
            return;
          }
          if ((curLease.stallGraceCount ?? 0) >= 1 || curLease.triageGraceUsed === true) {
            incrementMetric(this.metrics.graceTotal, makeMetricKey("denied_cap", sample.signalSource));
            return;
          }

          // Re-measure live dirty bytes inside the lock before granting grace or escalating.
          let liveDirtyBytes = 0;
          if (curLease.worktreePath) {
            try {
              liveDirtyBytes = await this.engine
                .worktreesFor(current.repoRoot)
                .measureDirtyBytes(curLease.worktreePath);
            } catch {
              liveDirtyBytes = 0;
            }
          }
          if (liveDirtyBytes > 0) {
            this.engine.logger.info(
              TRIAGE_LOG_SCOPE,
              "phase2_aborted_dirty_nonzero",
              `Skipping Phase 2 gate decision for "${attemptId}" because dirtyBytes=${liveDirtyBytes}`,
              { runId, taskId: task.id, details: { attemptId, liveDirtyBytes } },
            );
            return;
          }

          const settleNow = this.engine.now();
          const hardCeilingMs = resolveHardZeroOutputWallMs(curTask, config);
          const elapsedWallMs = Math.max(0, settleNow - curLease.startedAt);
          const hitHardCeiling = elapsedWallMs >= hardCeilingMs;

          const classification: StallTriageClassification | null =
            res.ok && res.report ? res.report.result.classification : null;
          const confidence = res.ok && res.report ? res.report.result.confidence : 0;

          // Branch 1: Quiet Grace (productive_deep_read && conf >= threshold && doubleGateValid && under wall ceiling)
          if (
            !hitHardCeiling &&
            classification === "productive_deep_read" &&
            confidence >= config.minConfidenceForGrace &&
            sample.doubleGateValid
          ) {
            const isExplore =
              curTask.kind === "architecture" ||
              curTask.kind === "research" ||
              curTask.kind === "review" ||
              (curTask.planApprovalRequired === true && curTask.plan === null);
            const rawTtl = isExplore ? config.graceExploreTtlMs : config.graceWriteTtlMs;
            const cappedUntil = Math.min(
              settleNow + rawTtl,
              curLease.startedAt + hardCeilingMs,
            );
            // NEVER modify lease.lastActivityAt so TTL expiry triggers L2 immediately.
            const gracedLease: AttemptLease = {
              ...curLease,
              triageGraceUsed: true,
              stallGraceCount: 1,
              stallGraceUntil: cappedUntil,
            };
            await this.engine.persistAndEmit(
              {
                ...current,
                leases: { ...current.leases, [attemptId]: gracedLease },
                updatedAt: settleNow,
              },
              [],
            );
            incrementMetric(this.metrics.graceTotal, makeMetricKey("granted", sample.signalSource));
            this.engine.logger.info(
              TRIAGE_LOG_SCOPE,
              "quiet_grace_granted",
              `Granted single Quiet Grace for "${attemptId}" until ${cappedUntil} (lastActivityAt preserved)`,
              {
                runId,
                taskId: task.id,
                role: curLease.role,
                details: {
                  attemptId,
                  confidence,
                  signalSource: sample.signalSource,
                  stallGraceUntil: cappedUntil,
                  preservedLastActivityAt: curLease.lastActivityAt,
                },
              },
            );
            return;
          }

          // Branch 2: All non-productive_deep_read outcomes (including overthinking_no_write,
          // looping_or_stuck, blocked_external, uncertain), low confidence, failure, or hard ceiling
          // proceed directly to native L2 escalation at the L1→L2 boundary (no infinite steer loop).
          const denyKey = !sample.doubleGateValid
            ? "denied_double_gate"
            : classification === "productive_deep_read" && confidence < config.minConfidenceForGrace
              ? "denied_conf"
              : "denied_class";
          incrementMetric(this.metrics.graceTotal, makeMetricKey(denyKey, sample.signalSource));
          this.markAttemptCooldown(attemptId, config.cooldownMsPerAttempt, settleNow);

          const escalated = this.forceEscalateSingleLease(
            current,
            attemptId,
            settleNow,
            0,
          );
          if (!escalated.decision) return;
          const decision: LivenessDecision = escalated.decision;
          const mergedState: RunState = escalated.state;

          const events: OrchEvent[] = escalated.events;
          let released = false;
          const release = (): void => {
            if (released) return;
            released = true;
            this.engine.releaseLeaseRole(attemptId);
            this.engine.leaseRegistry.unbindByAttempt(runId, attemptId, { now: settleNow });
          };
          await this.engine.persistAndEmit(mergedState, events, {
            onSnapshotSaved: release,
          });
          release();
          shouldAdvance = true;

          const stats = computeActivityRepetitionStats(sample.triageActivities);
          const appendix = hitHardCeiling
            ? formatHardCeilingSummary({
                taskId: curTask.id,
                role: curLease.role,
                classification: classification ?? "unavailable",
                confidence: res.ok && res.report ? res.report.result.confidence : null,
                elapsedWallMs,
                ceilingWallMs: hardCeilingMs,
                uniqueArgHashes: stats.uniqueArgHashes,
                toolWindowCount: Math.min(config.maxActivities, sample.triageActivities.length),
                dirtyBytes: 0,
                triageGraceUsed: Boolean(curLease.triageGraceUsed),
                evidenceNote: res.report?.result.summary ?? "触及绝对零产出挂钟红线",
              })
            : res.card;

          captainL2Text = appendix
            ? composeMergedL2Message(decision.message ?? "", appendix)
            : (decision.message ?? `[L2 停滞升级] 任务 ${curTask.id} (${attemptId}) 已升级为 stalled。`);
        });

        if (captainL2Text) {
          await this.engine.notifyCaptain(
            runId,
            captainL2Text,
            `l2_stalled:${attemptId}`,
            {
              kind: "l2_stalled",
              taskId: task.id,
              attemptId,
              wakeRequired: true,
            },
          );
        }

        if (shouldAdvance) {
          await this.engine.advanceRun(runId);
        }
      } finally {
        this.triageInFlightByAttempt.delete(attemptId);
        this.pendingControllers.delete(controller);
        this.pendingTriageTasks.delete(entry.promise);
      }
    })();

    entry.promise = taskPromise;
    this.triageInFlightByAttempt.set(attemptId, entry);
    this.pendingTriageTasks.add(taskPromise);
    return true;
  }

  /**
   * Early grey-zone sidecar (`remindersSent < maxL1Reminders` on monologue/loop):
   * Strictly separated from the L1→L2 Phase 2 grace gate. Only sends a bounded
   * L1 write-to-disk steer (advancing `remindersSent`) when `overthinking_no_write`
   * is diagnosed; timeouts, errors, uncertain, or other classifications silently
   * fall back to the normal L1 ladder and NEVER force-escalate to L2.
   */
  launchEarlyGreyZoneTriage(params: {
    runId: string;
    task: TaskContract;
    lease: AttemptLease;
    sample: LeaseTelemetrySample;
    config: StallTriageConfig;
    now: number;
  }): boolean {
    const { runId, task, lease, sample, config, now } = params;
    const attemptId = lease.attemptId;

    if (this.disposed || this.triageInFlightByAttempt.has(attemptId)) {
      return false;
    }

    const controller = new AbortController();
    this.pendingControllers.add(controller);
    const timeoutMs = Math.min(config.timeoutMs, MAX_TRIAGE_TIMEOUT_MS);
    const entry: InFlightTriageEntry = {
      runId,
      taskId: task.id,
      attemptId,
      startedAt: now,
      deadlineAt: now + timeoutMs,
      controller,
      promise: Promise.resolve(),
    };

    const taskPromise = (async () => {
      try {
        const gateState = await this.engine.deps.store
          .loadSnapshot(runId)
          .catch(() => null);
        if (
          !gateState ||
          !resolveStallAlertsEnabled(
            gateState.mode,
            gateState.teamTopology?.stallAlertsEnabled,
          )
        ) {
          incrementMetric(this.metrics.runsTotal, makeMetricKey("phase2_gate", "skipped_disabled"));
          return;
        }
        const res = await this.executeSidecar({
          phase: "phase2_gate",
          runId,
          task,
          lease,
          dirtyBytes: 0,
          sample,
          config,
          livenessPolicy: this.engine.livenessPolicy,
          now,
          signal: controller.signal,
        });

        if (this.disposed || controller.signal.aborted) return;

        let memberSteerRef: AgentRef | null = null;
        let memberSteerText: string | null = null;
        let sourceAgentId: string | null = null;

        await this.engine.deps.store.withRunLock(runId, async () => {
          if (this.disposed || controller.signal.aborted) return;
          const current = await this.engine.deps.store.loadSnapshot(runId);
          if (!current || current.status !== "active") return;
          const curLease = current.leases[attemptId];
          const curTask = current.tasks[task.id];
          if (
            !curLease ||
            curLease.status !== "active" ||
            !curTask ||
            curTask.activeAttemptId !== attemptId
          ) {
            return;
          }
          // Stay strictly inside the L1 ladder: never escalate to L2 here.
          if (curLease.remindersSent >= this.engine.livenessPolicy.maxL1Reminders) {
            return;
          }

          let liveDirtyBytes = 0;
          if (curLease.worktreePath) {
            try {
              liveDirtyBytes = await this.engine
                .worktreesFor(current.repoRoot)
                .measureDirtyBytes(curLease.worktreePath);
            } catch {
              liveDirtyBytes = 0;
            }
          }
          if (liveDirtyBytes > 0) return;

          const settleNow = this.engine.now();
          if (!res.ok || !res.report) {
            this.markAttemptCooldown(attemptId, config.cooldownMsPerAttempt, settleNow);
            return;
          }

          if (res.report.result.classification === "overthinking_no_write") {
            const member = current.members[curLease.role];
            if (!member) return;
            const nextLease: AttemptLease = {
              ...curLease,
              remindersSent: curLease.remindersSent + 1,
            };
            await this.engine.persistAndEmit(
              {
                ...current,
                leases: { ...current.leases, [attemptId]: nextLease },
                updatedAt: settleNow,
              },
              [],
            );
            this.markAttemptCooldown(attemptId, config.cooldownMsPerAttempt, settleNow);
            const safeHint = sanitizePromptHint(res.report.result.suggestedPromptHint);
            memberSteerRef = member.agentRef;
            sourceAgentId = current.captainRef.agentId;
            memberSteerText =
              `[L1 催写盘提示] 任务 ${curTask.id}（attempt ${attemptId}）检测到过度思考但仍 0 字节落盘。` +
              `请立即停止重复推演，先将当前分析结论或可编译骨架分段写盘，随后回报进度；` +
              (safeHint ? `建议：${safeHint}` : "完成后调用 member_task(done)。");
            return;
          }

          // All other classifications silently fall back to the normal L1 ladder.
          this.markAttemptCooldown(attemptId, config.cooldownMsPerAttempt, settleNow);
        });

        if (memberSteerRef && memberSteerText) {
          await this.engine.deps.driver
            .sendMessage(memberSteerRef, memberSteerText, {
              queueIfBusy: true,
              busyBehavior: "steer",
              ...(sourceAgentId ? { sourceAgentId } : {}),
            })
            .catch(() => false);
        }
      } finally {
        this.triageInFlightByAttempt.delete(attemptId);
        this.pendingControllers.delete(controller);
        this.pendingTriageTasks.delete(entry.promise);
      }
    })();

    entry.promise = taskPromise;
    this.triageInFlightByAttempt.set(attemptId, entry);
    this.pendingTriageTasks.add(taskPromise);
    return true;
  }

  /**
   * Builds a 3-line hard ceiling / silent_dead attribution summary for
   * `<orchestrator_inbox>` and merges it into the native L2 notification text.
   */
  buildDeterministicL2Summary(params: {
    baseL2Message: string;
    task: TaskContract;
    lease: AttemptLease;
    classification: StallTriageClassification | "silent_dead" | "unavailable";
    elapsedWallMs: number;
    ceilingWallMs: number;
    dirtyBytes: number;
    sample?: LeaseTelemetrySample;
    evidenceNote?: string;
    maxActivities?: number;
  }): string {
    const stats = params.sample
      ? computeActivityRepetitionStats(params.sample.triageActivities)
      : null;
    const summary3 = formatHardCeilingSummary({
      taskId: params.task.id,
      role: params.lease.role,
      classification: params.classification,
      elapsedWallMs: params.elapsedWallMs,
      ceilingWallMs: params.ceilingWallMs,
      uniqueArgHashes: stats ? stats.uniqueArgHashes : null,
      toolWindowCount: params.maxActivities ?? 8,
      dirtyBytes: params.dirtyBytes,
      triageGraceUsed: params.lease.triageGraceUsed === true,
      evidenceNote: params.evidenceNote,
    });
    return composeMergedL2Message(params.baseL2Message, summary3);
  }

  /**
   * Force-escalates a single active lease immediately to L2 (`stalled`) inside
   * a working RunState snapshot, returning the updated state, decision, and event.
   * Reuses `evaluateSweepTick` for standard worktree write tasks and applies the
   * identical canonical L2 transition for non-worktree / exploration tasks.
   */
  forceEscalateSingleLease(
    state: RunState,
    attemptId: string,
    now: number,
    dirtyBytes = 0,
  ): { state: RunState; decision: LivenessDecision | null; events: OrchEvent[] } {
    const lease = state.leases[attemptId];
    if (!lease || lease.status !== "active") {
      return { state, decision: null, events: [] };
    }
    const singleState: RunState = {
      ...state,
      leases: { [attemptId]: lease },
    };
    const forcePolicy: LivenessPolicy = {
      ...this.engine.livenessPolicy,
      maxL1Reminders: lease.remindersSent,
      zeroByteStallMs: -1,
    };
    const out = evaluateSweepTick(singleState, { [lease.taskId]: dirtyBytes }, forcePolicy, now);
    const decision = out.decisions.find((d) => d.action === "escalate_l2_stalled") ?? null;
    if (decision) {
      return {
        state: {
          ...state,
          leases: {
            ...state.leases,
            ...out.state.leases,
          },
          tasks: out.state.tasks,
          members: out.state.members,
          eventSeq: out.state.eventSeq,
          updatedAt: now,
        },
        decision,
        events: out.events,
      };
    }

    // Fallback for non-worktree / read-only tasks hitting the hard wall ceiling or Phase 2 fallback.
    const existingTask = state.tasks[lease.taskId];
    const nextTasks =
      existingTask &&
      existingTask.status !== "done" &&
      existingTask.status !== "cancelled" &&
      existingTask.status !== "failed"
        ? {
            ...state.tasks,
            [lease.taskId]: {
              ...existingTask,
              status: "escalated" as const,
              updatedAt: now,
            },
          }
        : state.tasks;
    const member = state.members[lease.role];
    const nextMembers =
      member && member.activeAttemptId === attemptId
        ? {
            ...state.members,
            [lease.role]: {
              ...member,
              state: member.state === "retired" ? ("retired" as const) : ("stalled" as const),
              lastSeenAt: now,
            },
          }
        : state.members;
    const suggestions = [...L2_STALL_SUGGESTIONS];
    const nextSeq = state.eventSeq + 1;
    const maxReminders = Math.max(0, this.engine.livenessPolicy.maxL1Reminders);
    const fallbackDecision: LivenessDecision = {
      action: "escalate_l2_stalled",
      taskId: lease.taskId,
      attemptId,
      role: lease.role,
      message: `[L2 停滞升级] 任务 ${lease.taskId}（attempt ${attemptId}，角色 ${lease.role}）在 ${lease.remindersSent}/${maxReminders} 次 L1 提醒后仍无进展，租约已标记为 stalled。请队长立即从建议动作中选择：amend/split 或通过扁平角色执行目标 reassign（保留原任务 worktree，不做原位模型升级）。`,
      suggestions,
    };
    const event: OrchEvent = {
      seq: nextSeq,
      runId: state.runId,
      at: now,
      type: "lease.stalled",
      taskId: lease.taskId,
      attemptId,
      role: lease.role,
      dirtyBytes,
      suggestions,
    };
    return {
      state: {
        ...state,
        leases: {
          ...state.leases,
          [attemptId]: { ...lease, status: "stalled" },
        },
        tasks: nextTasks,
        members: nextMembers,
        eventSeq: nextSeq,
        updatedAt: now,
      },
      decision: fallbackDecision,
      events: [event],
    };
  }

  /**
   * Composes a merged L2 notification keeping total length strictly under
   * `CAPTAIN_OUTBOX_MAX_TEXT_CHARS` (1,200).
   */
  mergeL2Appendix(baseL2: string, appendix: string): string {
    return composeMergedL2Message(baseL2, appendix);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const allPromises = new Set<Promise<void>>(this.pendingTriageTasks);
    for (const entry of this.triageInFlightByAttempt.values()) {
      entry.controller.abort(new Error("engine_stopped"));
      allPromises.add(entry.promise);
    }
    for (const controller of this.pendingControllers) {
      controller.abort(new Error("engine_stopped"));
    }
    await Promise.allSettled([...allPromises]);
    this.triageInFlightByAttempt.clear();
    this.pendingTriageTasks.clear();
    this.pendingControllers.clear();
    this.cooldownUntilByAttempt.clear();
    this.priorTargetKeysByAttempt.clear();
    this.streamProgressByAttempt.clear();
    this.snapshotHistoryByAttempt.clear();
    this.graceOutcomeRecorded.clear();
  }
}
