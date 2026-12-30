import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import {
  MODE_POLICY_TABLE,
  REVIEW_QUORUM_TRAILING_WINDOW_MS,
  applyReviewVerdict,
  applyRunRouteOverlay,
  clearCaptainDedupPrefix,
  createConcurrencyTracker,
  deriveRunDisplayName,
  enqueueCaptainOutbox,
  evaluateSweepTick,
  evaluateTurnFinished,
  finalizeNonTerminalLeases,
  findExpiredTrailingReviewQuorums,
  isNonTerminalLeaseStatus,
  markLeaseHostOffline,
  noopLogger,
  normalizeCustomDisplayName,
  reconcileColdBoot,
  recordCommLog,
  resetInflightCaptainOutbox,
  resolveHardZeroOutputWallMs,
  resolveTierRoute,
  restoreHostOnline,
  revokeActiveLease,
  selectFallbackEndpoint,
  setCaptainWakePaused,
  type CaptainOutboxPolicy,
  type ConcurrencyTracker,
  type FsStore,
  type LivenessPolicy,
  type OrchestratorLogger,
} from "@baton/core";
import {
  MergeQueue,
  WorktreeManager,
  type KernelVerifier,
} from "@baton/isolation";
import {
  CAPTAIN_DEDUP_WINDOW_SIZE,
  agentRefEquals,
  type AgentRef,
  type AttemptLease,
  type CaptainOutboxSource,
  type CommKind,
  type HostRouteProfile,
  type HumanGate,
  type MergeStrategy,
  type MergeQueueEntry,
  type OrchEvent,
  type PromptLanguage,
  type RouteEndpoint,
  type RunMode,
  type RunOverlay,
  type RunState,
  type TaskContract,
  type TeamTopology,
  type ToolCallResult,
  type WorkspaceTeamConfig,
} from "@baton/protocol";
import { CaptainOutboxScheduler } from "./captain-outbox.js";
import type { HostAgentEvent, HostDriver } from "./driver.js";
import {
  dispatchReadyTasks,
  processMergeQueueForRun,
} from "./engine-dispatch.js";
import {
  StallTriageRunner,
  type LeaseTelemetrySample,
} from "./stall-triage-runner.js";
import { routeCaptainTool } from "./tool-router-captain.js";
import {
  formatReviewVerdictNotice,
  routeMemberTool,
} from "./tool-router-member.js";
import { ActiveLeaseRegistry, redactSessionId } from "./lease-registry.js";
import { McpAuthAuthority, type McpTokenClaims } from "./transport/mcp-auth.js";

const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
const MAX_ADVANCE_ITERATIONS = 16;
const DEFAULT_LIVENESS_POLICY: LivenessPolicy = {
  maxL1Reminders: 2,
  zeroByteStallMs: 180_000,
  idleGraceMs: 15_000,
};

const TERMINAL_TASK_STATUSES: ReadonlySet<TaskContract["status"]> = new Set([
  "done",
  "cancelled",
  "failed",
  "escalated",
]);

const ACTIVE_MERGE_STATUSES: ReadonlySet<MergeQueueEntry["status"]> = new Set([
  "queued",
  "merging",
]);

export interface PauseRunOptions {
  /** Expected current status before pausing (defaults to "active"). */
  expectedStatus?: RunState["status"];
  /** Target lease status for non-terminal leases (defaults to "interrupted"). */
  leaseTarget?: "interrupted" | "revoked";
  /** Optional deduplication key for the Captain notification. */
  dedupKey?: string;
  /** Whether to enqueue a [run_paused] notice for Captain (defaults to true). */
  notifyCaptain?: boolean;
}

const STALE_PAUSE_NOTICE_KINDS: ReadonlySet<string> = new Set([
  "cold_boot_paused",
  "run_paused",
]);

/**
 * Synchronously marks leftover pending `cold_boot_paused` / `run_paused`
 * outbox entries as dropped (`superseded_by_run_active`) when a paused run
 * resumes to `active`, preventing stale pause alerts from firing post-resume.
 */
export function pruneStalePauseOutboxNotices(
  state: RunState,
  now: number,
): { state: RunState; droppedCount: number } {
  let droppedCount = 0;
  const nextOutbox = state.captainOutbox.map((item) => {
    if (item.status === "pending" && STALE_PAUSE_NOTICE_KINDS.has(item.kind)) {
      droppedCount += 1;
      return {
        ...item,
        status: "dropped" as const,
        dropReason: "superseded_by_run_active",
      };
    }
    return item;
  });
  if (droppedCount === 0) {
    return { state, droppedCount: 0 };
  }
  return {
    state: {
      ...state,
      captainOutbox: nextOutbox,
      updatedAt: now,
    },
    droppedCount,
  };
}

export interface PauseRunResult {
  ok: boolean;
  code?: string;
  message?: string;
  state?: RunState;
  interruptedLeaseIds: string[];
  resetTaskIds: string[];
  abortedRoles: string[];
}

export interface NotifyCaptainOptions {
  kind?: string;
  source?: CaptainOutboxSource;
  commKind?: CommKind;
  wakeRequired?: boolean;
  taskId?: string | null;
  attemptId?: string | null;
  leaseEpoch?: number;
  fromRole?: string;
  refs?: readonly string[];
  immediate?: boolean;
  extraDedupKeys?: readonly string[];
}

export function normalizeRepoRootKey(repoRoot: string): string {
  const trimmed = repoRoot.trim();
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\")) {
    return trimmed.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  }
  return path.resolve(trimmed);
}

export function normalizeDedupSegment(raw: string, maxLen = 120): string {
  const normalized = raw.trim().replace(/\s+/g, " ").toLowerCase().slice(0, maxLen);
  return normalized.length > 0 ? normalized : "empty";
}

function extractNoticeTag(message: string): string {
  const match = message.match(/^\[([a-z0-9_:-]+)\]/i);
  return match?.[1] ?? "notice";
}

export function buildAllTasksTerminalNotice(
  state: RunState,
  runId: string,
): { message: string; dedupKey: string } | null {
  if (state.status !== "active") return null;
  const tasks = Object.values(state.tasks);
  if (tasks.length === 0) return null;
  if (tasks.some((t) => !TERMINAL_TASK_STATUSES.has(t.status))) return null;
  if (state.mergeQueue.some((e) => ACTIVE_MERGE_STATUSES.has(e.status))) {
    return null;
  }

  const taskSig = tasks
    .map((t) => `${t.id}:${t.status}`)
    .sort()
    .join(",");
  const mqSig = state.mergeQueue
    .map((e) => `${e.id}:${e.status}`)
    .sort()
    .join(",");
  const signature = `${taskSig}|${mqSig}`;

  const doneCount = tasks.filter((t) => t.status === "done").length;
  const failedCount = tasks.filter((t) => t.status === "failed").length;
  const escalatedCount = tasks.filter((t) => t.status === "escalated").length;
  const cancelledCount = tasks.filter((t) => t.status === "cancelled").length;
  const badMerges = state.mergeQueue.filter(
    (e) =>
      e.status === "conflict" ||
      e.status === "smoke_failed" ||
      e.status === "failed",
  );

  const mergeHint =
    badMerges.length > 0
      ? ` Unresolved merge entries: ${badMerges.map((e) => `${e.id}(${e.status})`).join(", ")}.`
      : " Merge queue is clean and ready for delivery. Keep the run active and reuse current team members by default (do not call orch_run(close) unless the user explicitly requests disbanding or rebuilding the team).";

  const message =
    `[all_tasks_terminal] Run "${runId}" reached terminal state for all ${tasks.length} task(s) ` +
    `(done=${doneCount}, escalated=${escalatedCount}, failed=${failedCount}, cancelled=${cancelledCount}).${mergeHint}`;

  return {
    message,
    dedupKey: `all_tasks_terminal:${signature}`,
  };
}

export function eventToCaptainNotice(
  ev: OrchEvent,
): {
  message: string;
  dedupKey: string;
  checkTerminal?: boolean;
  taskId?: string | null;
  kind?: string;
} | null {
  switch (ev.type) {
    case "review.verdict":
      return {
        message: `[review_verdict] Review "${ev.taskId}" submitted verdict "${ev.verdict}" for task "${ev.reviewedTaskId}".`,
        dedupKey: `review.verdict:${ev.taskId}:${ev.reviewedTaskId}:${ev.verdict}`,
        checkTerminal: ev.verdict === "pass",
        taskId: ev.reviewedTaskId,
        kind: "review_verdict",
      };
    case "repair.spawned":
      return {
        message: `[repair_spawned] Spawned repair "${ev.repairTaskId}" and rereview "${ev.rereviewTaskId}" for "${ev.reviewedTaskId}" (round ${ev.round}).`,
        dedupKey: `repair.spawned:${ev.repairTaskId}:${ev.rereviewTaskId}`,
        taskId: ev.reviewedTaskId,
        kind: "repair_spawned",
      };
    case "approval.requested":
      return {
        message: `[approval_requested] Approval "${ev.approvalId}" (${ev.kind}) requested: ${ev.summary}`,
        dedupKey: `approval.requested:${ev.approvalId}`,
        taskId: null,
        kind: "approval_requested",
      };
    case "merge.delivered":
      return {
        message: `[merge_delivered] Delivered integration branch to "${ev.targetBranch}" at commit ${ev.commit}.`,
        dedupKey: `merge.delivered:${ev.targetBranch}:${ev.commit}`,
        taskId: null,
        kind: "merge_delivered",
      };
    default:
      return null;
  }
}

export interface EngineDeps {
  store: FsStore;
  driver: HostDriver;
  worktrees: WorktreeManager;
  verifier: KernelVerifier;
  mergeQueue: MergeQueue;
  loadTeams: (repoRoot: string) => Promise<Record<string, TeamTopology>>;
  loadRoutes: () => Promise<HostRouteProfile>;
  resolveWorkspaceTeam?: (workspaceId: string) => Promise<WorkspaceTeamConfig | null>;
  sweepIntervalMs?: number;
  captainDebounceMs?: number;
  captainMaxWaitMs?: number;
  captainWatchdogIntervalMs?: number;
  captainKeepaliveStartedMs?: number;
  captainKeepaliveEndedMs?: number;
  captainOutboxPolicy?: Partial<CaptainOutboxPolicy>;
  mcpAuth?: McpAuthAuthority;
  leaseRegistry?: ActiveLeaseRegistry;
  livenessPolicy?: Partial<LivenessPolicy>;
  defaultLanguage?: PromptLanguage;
  now?: () => number;
  /** Optional structured logger; defaults to a no-op logger to avoid disk pollution in tests. */
  logger?: OrchestratorLogger;
}

export interface CreateRunInput {
  runId?: string;
  repoRoot: string;
  baseBranch?: string;
  teamName: string;
  displayName?: string;
  teamTopology?: TeamTopology;
  mode?: RunMode;
  gate?: HumanGate;
  mergeStrategy?: MergeStrategy;
  language?: PromptLanguage;
  captainRef: AgentRef;
  budget?: RunState["budget"];
  runOverlay?: RunOverlay;
  integrationSmokeCommands?: string[];
}

const WRITABLE_ZERO_BYTE_TASK_KINDS: ReadonlySet<TaskContract["kind"]> = new Set([
  "implementation",
  "repair",
  "integration",
  "skeleton",
  "custom",
]);

function isZeroByteStallEligible(task: TaskContract | undefined): boolean {
  if (!task) return false;
  return task.isolation === "worktree" && WRITABLE_ZERO_BYTE_TASK_KINDS.has(task.kind);
}

export class OrchestratorEngine {
  readonly bootId: string;
  readonly concurrency: ConcurrencyTracker = createConcurrencyTracker();
  readonly mcpAuth: McpAuthAuthority;
  readonly leaseRegistry: ActiveLeaseRegistry;
  readonly livenessPolicy: LivenessPolicy;
  readonly logger: OrchestratorLogger;
  readonly captainOutbox: CaptainOutboxScheduler;
  readonly stallTriage: StallTriageRunner;

  private readonly listeners = new Map<string, Set<(ev: OrchEvent) => void>>();
  private readonly repoWorktrees = new Map<string, WorktreeManager>();
  private readonly repoMergeQueues = new Map<string, MergeQueue>();
  private readonly verifyMutexByRepo = new Map<string, Promise<void>>();
  private readonly leaseTierMap = new Map<string, string>();
  private readonly leaseBaselineDirty = new Map<string, Record<string, string>>();
  private readonly intentionallyArchivedAgents = new Set<string>();
  private readonly triedModelsByTask = new Map<string, Set<string>>();
  private readonly fallbackEndpointByTask = new Map<string, RouteEndpoint>();
  private readonly pendingEventNotifications = new Set<Promise<void>>();
  private readonly advanceInFlight = new Map<string, Promise<void>>();
  private readonly advanceQueued = new Set<string>();
  private readonly abortBarriers = new Map<string, Set<Promise<void>>>();
  private unsubscribeDriver: (() => void) | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private sweepInFlight: Promise<void> | null = null;
  private started = false;

  constructor(public readonly deps: EngineDeps) {
    this.bootId = randomUUID();
    this.leaseRegistry =
      deps.leaseRegistry ??
      deps.mcpAuth?.getLeaseRegistry() ??
      new ActiveLeaseRegistry({ now: () => this.now() });
    this.mcpAuth =
      deps.mcpAuth ??
      new McpAuthAuthority(randomBytes(32).toString("base64url"), {
        leaseRegistry: this.leaseRegistry,
      });
    this.mcpAuth.setLeaseRegistry(this.leaseRegistry);
    this.livenessPolicy = {
      ...DEFAULT_LIVENESS_POLICY,
      ...deps.livenessPolicy,
    };
    this.logger = deps.logger ?? noopLogger;
    this.captainOutbox = new CaptainOutboxScheduler(this, {
      ...(deps.captainDebounceMs !== undefined
        ? { debounceMs: deps.captainDebounceMs }
        : {}),
      ...(deps.captainMaxWaitMs !== undefined
        ? { maxWaitMs: deps.captainMaxWaitMs }
        : {}),
      ...(deps.captainWatchdogIntervalMs !== undefined
        ? { watchdogIntervalMs: deps.captainWatchdogIntervalMs }
        : {}),
      ...(deps.captainKeepaliveStartedMs !== undefined
        ? { keepaliveStartedMs: deps.captainKeepaliveStartedMs }
        : {}),
      ...(deps.captainKeepaliveEndedMs !== undefined
        ? { keepaliveEndedMs: deps.captainKeepaliveEndedMs }
        : {}),
      ...(deps.captainOutboxPolicy !== undefined
        ? { policy: deps.captainOutboxPolicy }
        : {}),
    });
    this.stallTriage = new StallTriageRunner(this);
  }

  now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  isStarted(): boolean {
    return this.started;
  }

  registerLeaseTier(attemptId: string, tierId: string): void {
    this.leaseTierMap.set(attemptId, tierId);
  }

  releaseLeaseTier(attemptId: string): void {
    this.leaseBaselineDirty.delete(attemptId);
    this.stallTriage.clearAttemptState(attemptId, { clearGraceOutcome: false });
    const tierId = this.leaseTierMap.get(attemptId);
    if (!tierId) return;
    this.leaseTierMap.delete(attemptId);
    this.concurrency.release(tierId);
  }

  markAgentIntentionallyArchived(ref: AgentRef): void {
    this.intentionallyArchivedAgents.add(
      `${ref.hostId}\0${ref.workspaceId}\0${ref.agentId}`,
    );
  }

  isAgentIntentionallyArchived(ref: AgentRef): boolean {
    return this.intentionallyArchivedAgents.has(
      `${ref.hostId}\0${ref.workspaceId}\0${ref.agentId}`,
    );
  }

  clearAgentIntentionallyArchived(ref: AgentRef): void {
    this.intentionallyArchivedAgents.delete(
      `${ref.hostId}\0${ref.workspaceId}\0${ref.agentId}`,
    );
  }

  setLeaseBaselineDirty(
    attemptId: string,
    baselineDirty: Record<string, string>,
  ): void {
    this.leaseBaselineDirty.set(attemptId, { ...baselineDirty });
  }

  getLeaseBaselineDirty(attemptId: string): Record<string, string> | undefined {
    return this.leaseBaselineDirty.get(attemptId);
  }

  updateLeaseBaselineDirty(
    attemptId: string,
    patch: Readonly<Record<string, string | null>>,
  ): void {
    const existing = this.leaseBaselineDirty.get(attemptId);
    if (!existing) return;
    const next = { ...existing };
    for (const [relPath, hash] of Object.entries(patch)) {
      if (hash === null) {
        delete next[relPath];
      } else {
        next[relPath] = hash;
      }
    }
    this.leaseBaselineDirty.set(attemptId, next);
  }

  clearLeaseBaselineDirty(attemptId: string): void {
    this.leaseBaselineDirty.delete(attemptId);
  }

  /**
   * Per-repo FIFO async mutex used to serialize shared-soft verifyGitDiffTask
   * runs across concurrent tasks/runs targeting the same repository root.
   * The lock is released unconditionally in `finally`.
   */
  async withRepoVerifyMutex<T>(
    repoRoot: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = normalizeRepoRootKey(repoRoot);
    const prev = this.verifyMutexByRepo.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => current);
    this.verifyMutexByRepo.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.verifyMutexByRepo.get(key) === tail) {
        this.verifyMutexByRepo.delete(key);
      }
    }
  }

  getFallbackEndpoint(runId: string, taskId: string): RouteEndpoint | undefined {
    return this.fallbackEndpointByTask.get(`${runId}:${taskId}`);
  }

  clearFallbackEndpoint(runId: string, taskId: string): void {
    this.fallbackEndpointByTask.delete(`${runId}:${taskId}`);
  }

  clearFallbackState(runId: string, taskId: string): void {
    const key = `${runId}:${taskId}`;
    this.fallbackEndpointByTask.delete(key);
    this.triedModelsByTask.delete(key);
  }

  getTriedModels(runId: string, taskId: string): ReadonlySet<string> | undefined {
    return this.triedModelsByTask.get(`${runId}:${taskId}`);
  }

  async flushCaptainOutbox(runId: string): Promise<boolean> {
    return await this.captainOutbox.flushCaptainOutbox(runId);
  }

  async resumeCaptainWake(
    runId: string,
    reason?: string,
  ): Promise<{ ok: boolean; state?: RunState; flushed: boolean }> {
    let found = false;
    let updatedState: RunState | undefined;
    await this.deps.store.withRunLock(runId, async () => {
      const state = await this.deps.store.loadSnapshot(runId);
      if (!state) return;
      found = true;
      const resumed = setCaptainWakePaused(state, false, reason, this.now());
      if (resumed.events.length > 0) {
        await this.persistAndEmit(resumed.state, resumed.events);
      }
      updatedState = resumed.state;
    });
    if (!found) return { ok: false, flushed: false };
    this.captainOutbox.resetSendBackoff(runId);
    const flushed = await this.flushCaptainOutbox(runId);
    const latest = (await this.deps.store.loadSnapshot(runId)) ?? updatedState;
    return { ok: true, ...(latest ? { state: latest } : {}), flushed };
  }

  async retryMemberPendingDeliveries(runId: string, role: string): Promise<number> {
    let targetRef: AgentRef | null = null;
    let sourceAgentId = "";
    let candidates: RunState["members"][string]["pendingDeliveries"] = [];

    await this.deps.store.withRunLock(runId, async () => {
      const state = await this.deps.store.loadSnapshot(runId);
      if (!state || state.status === "closed") return;
      const member = state.members[role];
      if (!member || member.state === "retired" || member.pendingDeliveries.length === 0) {
        return;
      }

      const now = this.now();
      const unexpired = member.pendingDeliveries.filter((item) => item.expiresAt > now);
      if (unexpired.length !== member.pendingDeliveries.length) {
        await this.persistAndEmit(
          {
            ...state,
            members: {
              ...state.members,
              [role]: { ...member, pendingDeliveries: unexpired },
            },
            updatedAt: now,
          },
          [],
        );
      }
      if (unexpired.length === 0) return;

      const currentAttemptId = member.activeAttemptId;
      const activeLease =
        currentAttemptId !== null ? state.leases[currentAttemptId] : undefined;
      const currentEpoch =
        activeLease &&
        (activeLease.status === "active" ||
          activeLease.status === "waiting_dependency")
          ? activeLease.leaseEpoch
          : 0;
      const currentTaskId =
        currentAttemptId !== null
          ? (state.leases[currentAttemptId]?.taskId ?? member.activeTaskId ?? null)
          : (member.activeTaskId ?? null);

      const eligible = unexpired.filter((item) => {
        if (item.leaseEpoch === 0) {
          if (item.taskId === null && item.attemptId === null) return true;
          const attemptMatches =
            item.attemptId === null || item.attemptId === currentAttemptId;
          const taskMatches = item.taskId === null || item.taskId === currentTaskId;
          return attemptMatches && taskMatches;
        }
        if (item.leaseEpoch !== currentEpoch) return false;
        const attemptMatches =
          item.attemptId === null || item.attemptId === currentAttemptId;
        const taskMatches = item.taskId === null || item.taskId === currentTaskId;
        return attemptMatches && taskMatches;
      });

      if (eligible.length === 0) return;
      targetRef = member.agentRef;
      sourceAgentId = state.captainRef.agentId;
      candidates = eligible;
    });

    if (!targetRef || candidates.length === 0) return 0;

    let deliveredCount = 0;
    const ref: AgentRef = targetRef;
    for (const item of candidates) {
      let sent = false;
      try {
        sent = await this.deps.driver.sendMessage(ref, item.text, {
          queueIfBusy: true,
          busyBehavior: "queue",
          ...(sourceAgentId ? { sourceAgentId } : {}),
        });
      } catch {
        sent = false;
      }

      if (sent) {
        deliveredCount += 1;
        await this.deps.store.withRunLock(runId, async () => {
          const current = await this.deps.store.loadSnapshot(runId);
          const mem = current?.members[role];
          if (!current || !mem) return;
          const nextPending = mem.pendingDeliveries.filter((d) => d.id !== item.id);
          if (nextPending.length !== mem.pendingDeliveries.length) {
            await this.persistAndEmit(
              {
                ...current,
                members: {
                  ...current.members,
                  [role]: { ...mem, pendingDeliveries: nextPending },
                },
                updatedAt: this.now(),
              },
              [],
            );
          }
        });
      } else {
        await this.deps.store.withRunLock(runId, async () => {
          const current = await this.deps.store.loadSnapshot(runId);
          const mem = current?.members[role];
          if (!current || !mem) return;
          let changed = false;
          const nextPending = mem.pendingDeliveries.map((d) => {
            if (d.id !== item.id) return d;
            changed = true;
            return { ...d, retryCount: d.retryCount + 1 };
          });
          if (changed) {
            await this.persistAndEmit(
              {
                ...current,
                members: {
                  ...current.members,
                  [role]: { ...mem, pendingDeliveries: nextPending },
                },
                updatedAt: this.now(),
              },
              [],
            );
          }
        });
        break;
      }
    }

    return deliveredCount;
  }

  private async enqueueCaptainNotice(
    runId: string,
    message: string,
    dedupKey?: string,
    opts?: NotifyCaptainOptions & { checkTerminal?: boolean },
  ): Promise<boolean> {
    let enqueued = false;
    let shouldScheduleFlush = false;
    let forceImmediate = opts?.immediate === true;

    await this.deps.store.withRunLock(runId, async () => {
      const state = await this.deps.store.loadSnapshot(runId);
      if (!state || state.status === "closed") {
        this.logger.debug(
          "engine",
          "captain_notice_suppressed",
          `Suppressed Captain notice for missing/closed run "${runId}"`,
          {
            runId,
            details: { reason: state ? "run_closed" : "not_found", tag: extractNoticeTag(message), dedupKey },
          },
        );
        return;
      }

      const ts = this.now();
      let finalMessage = message;
      let wakeRequired = opts?.wakeRequired ?? true;
      const extraDedupKeys = [...(opts?.extraDedupKeys ?? [])];

      if (opts?.checkTerminal) {
        const terminal = buildAllTasksTerminalNotice(state, runId);
        if (terminal && !state.captainDedupKeys.includes(terminal.dedupKey)) {
          finalMessage = `${finalMessage}\n${terminal.message}`;
          extraDedupKeys.push(terminal.dedupKey);
          wakeRequired = true;
        }
      }

      const kind = opts?.kind ?? extractNoticeTag(finalMessage);
      const source: CaptainOutboxSource = opts?.source ?? "kernel_event";
      const fromRole = opts?.fromRole ?? "kernel";
      const taskId = opts?.taskId ?? null;
      const attemptId = opts?.attemptId ?? null;
      const leaseEpoch = opts?.leaseEpoch ?? 0;
      const refs = opts?.refs ? [...opts.refs] : [];

      const logged = recordCommLog(
        state,
        {
          direction: "kernel_to_captain",
          fromRole,
          toRole: "captain",
          kind: opts?.commKind ?? "kernel_notice",
          text: finalMessage,
          taskId,
          attemptId,
          leaseEpoch,
          refs,
          deliveryStatus: "pending",
        },
        ts,
      );

      const enq = enqueueCaptainOutbox(
        logged.state,
        {
          ...(dedupKey !== undefined ? { dedupKey } : {}),
          source,
          kind,
          fromRole,
          taskId,
          attemptId,
          leaseEpoch,
          refs,
          text: finalMessage,
          wakeRequired,
        },
        ts,
        this.captainOutbox.policy,
      );

      if (!enq.enqueued) {
        this.logger.debug(
          "engine",
          "captain_notice_dedup",
          `Skipped Captain notice for run "${runId}" (${enq.reason})`,
          {
            runId,
            details: { reason: enq.reason, tag: kind, dedupKey },
          },
        );
        return;
      }

      let nextState = enq.state;
      if (extraDedupKeys.length > 0) {
        const dedupSet = new Set(nextState.captainDedupKeys);
        const appended = [...nextState.captainDedupKeys];
        for (const extra of extraDedupKeys) {
          if (extra.length > 0 && !dedupSet.has(extra)) {
            dedupSet.add(extra);
            appended.push(extra);
          }
        }
        nextState = {
          ...nextState,
          captainDedupKeys:
            appended.length > CAPTAIN_DEDUP_WINDOW_SIZE
              ? appended.slice(-CAPTAIN_DEDUP_WINDOW_SIZE)
              : appended,
        };
      }

      await this.deps.store.appendCommLog(runId, {
        ...logged.entry,
        outboxId: enq.item.id,
      });
      await this.persistAndEmit(nextState, logged.events);
      enqueued = true;
      shouldScheduleFlush = enq.shouldScheduleFlush;
    });

    if (!enqueued) return false;
    if (!shouldScheduleFlush) return true;
    if (forceImmediate) {
      return await this.captainOutbox.flushCaptainOutbox(runId);
    }
    if (this.captainOutbox.debounceMs <= 0) {
      return await this.captainOutbox.flushCaptainOutbox(runId, {
        respectBackoff: true,
      });
    }
    await this.captainOutbox.scheduleFlush(runId);
    return true;
  }

  /**
   * Persistent N:1 Captain Outbox notification bus. Always routes through
   * `RunState.captainOutbox` and `comm-log.jsonl` (blocks closed runs, never
   * blocks paused runs).
   */
  async notifyCaptain(
    runId: string,
    message: string,
    dedupKey?: string,
    opts?: NotifyCaptainOptions,
  ): Promise<boolean> {
    return await this.enqueueCaptainNotice(runId, message, dedupKey, opts);
  }

  /**
   * Enqueues a Captain notice and, when all tasks are already terminal with no
   * active merge queue entries, coalesces `[all_tasks_terminal]` into the same
   * notice and forces `wakeRequired: true`.
   */
  async notifyCaptainWithOptionalTerminal(
    runId: string,
    message: string,
    dedupKey?: string,
    opts?: NotifyCaptainOptions,
  ): Promise<boolean> {
    return await this.enqueueCaptainNotice(runId, message, dedupKey, {
      ...opts,
      checkTerminal: true,
    });
  }

  /**
   * Dispatches Captain notices derived from persisted events through the single
   * `eventToCaptainNotice` path. Used as a fallback when `engine.start()` has
   * not been called so callers never duplicate notice formatting.
   */
  async dispatchEventNotices(
    runId: string,
    events: readonly OrchEvent[],
  ): Promise<void> {
    for (const ev of events) {
      const notice = eventToCaptainNotice(ev);
      if (!notice) continue;
      if (notice.checkTerminal) {
        await this.notifyCaptainWithOptionalTerminal(
          runId,
          notice.message,
          notice.dedupKey,
          { kind: notice.kind, taskId: notice.taskId ?? null },
        );
      } else {
        await this.notifyCaptain(runId, notice.message, notice.dedupKey, {
          kind: notice.kind,
          taskId: notice.taskId ?? null,
        });
      }
    }
  }

  /**
   * Notifies Captain once when every task in an active run is in a terminal
   * state and no merge queue entries remain `queued` or `merging`.
   */
  async notifyIfAllTasksTerminal(runId: string): Promise<boolean> {
    const state = await this.deps.store.loadSnapshot(runId);
    if (!state) return false;
    const terminal = buildAllTasksTerminalNotice(state, runId);
    if (!terminal) return false;
    return await this.enqueueCaptainNotice(
      runId,
      terminal.message,
      terminal.dedupKey,
      { kind: "all_tasks_terminal", wakeRequired: true },
    );
  }

  /**
   * Unified pause handler (AUD-22): settles all non-terminal leases, releases
   * tier concurrency slots, clears task.activeAttemptId, moves doing -> todo,
   * aborts active members outside the lock, and notifies Captain.
   */
  async pauseRun(
    runId: string,
    reason: string,
    options: PauseRunOptions = {},
  ): Promise<PauseRunResult> {
    const expectedStatus = options.expectedStatus ?? "active";
    const leaseTarget = options.leaseTarget ?? "interrupted";
    const toAbort: Array<{ role: string; ref: AgentRef }> = [];
    let outcome: PauseRunResult = {
      ok: false,
      code: "ERR_NOT_FOUND",
      message: `Run "${runId}" not found`,
      interruptedLeaseIds: [],
      resetTaskIds: [],
      abortedRoles: [],
    };
    let captainRef: AgentRef | null = null;

    await this.deps.store.withRunLock(runId, async () => {
      const state = await this.deps.store.loadSnapshot(runId);
      if (!state) return;
      if (state.status !== expectedStatus) {
        outcome = {
          ok: false,
          code: "ERR_INVALID_STATE",
          message: `Cannot pause run "${runId}" in status "${state.status}" (expected "${expectedStatus}")`,
          state,
          interruptedLeaseIds: [],
          resetTaskIds: [],
          abortedRoles: [],
        };
        return;
      }

      const ts = this.now();
      const nonTerminalAttemptIds = new Set(
        Object.values(state.leases)
          .filter((l) => isNonTerminalLeaseStatus(l.status))
          .map((l) => l.attemptId),
      );
      for (const member of Object.values(state.members)) {
        if (
          member.state !== "retired" &&
          member.activeAttemptId !== null &&
          nonTerminalAttemptIds.has(member.activeAttemptId)
        ) {
          toAbort.push({ role: member.role, ref: member.agentRef });
        }
      }

      const finalized = finalizeNonTerminalLeases(
        state,
        { reason, target: leaseTarget, retireMembers: false },
        ts,
      );

      const pauseSeq = finalized.state.eventSeq + 1;
      const pauseEvent: OrchEvent = {
        seq: pauseSeq,
        runId,
        at: ts,
        type: "run.state_changed",
        from: state.status,
        to: "paused",
        reason,
      };
      const pausedState: RunState = {
        ...finalized.state,
        status: "paused",
        eventSeq: pauseSeq,
        updatedAt: ts,
      };

      await this.persistAndEmit(pausedState, [...finalized.events, pauseEvent]);
      for (const leaseId of finalized.leaseIds) {
        this.releaseLeaseTier(leaseId);
        if (leaseTarget === "revoked") {
          const lease = state.leases[leaseId];
          if (lease) {
            this.leaseRegistry.revokeByAgent(lease.agentRef, reason, ts);
          }
        } else {
          this.leaseRegistry.unbindByAttempt(runId, leaseId, { now: ts });
        }
      }
      captainRef = pausedState.captainRef;
      outcome = {
        ok: true,
        state: pausedState,
        interruptedLeaseIds: finalized.leaseIds,
        resetTaskIds: finalized.taskIds,
        abortedRoles: toAbort.map((item) => item.role),
      };
    });

    if (!outcome.ok) return outcome;
    this.logger.info("engine", "run_paused", `Run "${runId}" paused: ${reason}`, {
      runId,
      details: {
        interruptedLeases: outcome.interruptedLeaseIds.length,
        resetTasks: outcome.resetTaskIds.length,
        abortedRoles: outcome.abortedRoles,
      },
    });

    for (const item of toAbort) {
      await this.deps.driver.abortAgent(item.ref).catch(() => undefined);
    }
    if (captainRef && options.notifyCaptain !== false) {
      await this.notifyCaptain(
        runId,
        `[run_paused] Run "${runId}" paused: ${reason} (interrupted ${outcome.interruptedLeaseIds.length} lease(s), reset ${outcome.resetTaskIds.length} task(s) to todo).`,
        options.dedupKey ?? `run_paused:${outcome.state?.eventSeq ?? "unknown"}`,
        { kind: "run_paused", immediate: true, wakeRequired: true },
      );
    }
    return outcome;
  }

  requestAdvance(runId: string): void {
    if (this.advanceInFlight.has(runId)) {
      this.advanceQueued.add(runId);
      return;
    }
    void this.advanceRun(runId).catch((err) => {
      const detail = err instanceof Error ? err.stack ?? err.message : String(err);
      const summary = err instanceof Error ? err.message : String(err);
      if (this.deps.logger) {
        this.logger.error("engine", "request_advance_failed", `requestAdvance(${runId}) failed: ${summary}`, {
          runId,
          details: { error: detail },
        });
      } else {
        console.error(`[orchestrator] requestAdvance(${runId}) failed:`, detail);
      }
      void this.notifyCaptain(
        runId,
        `[advance_failed] Orchestrator advance loop failed for run "${runId}": ${summary}`,
        `advance_failed:${runId}:${normalizeDedupSegment(summary)}`,
      );
    });
  }

  async validateActiveLease(
    claims: McpTokenClaims,
    options?: { allowParked?: boolean },
  ): Promise<{ ok: boolean; reason?: string }> {
    const allowParked = options?.allowParked ?? true;
    let sessionAgentRef: AgentRef | null = null;
    if (claims.sessionId !== undefined) {
      const sessionRef = redactSessionId(claims.sessionId);
      const session = this.leaseRegistry.resolveSession(claims.sessionId);
      if (!session) {
        return { ok: false, reason: `Session "${sessionRef}" not found` };
      }
      if (session.revoked) {
        return {
          ok: false,
          reason: session.revokedReason
            ? `Session "${sessionRef}" is revoked: ${session.revokedReason}`
            : `Session "${sessionRef}" is revoked`,
        };
      }
      if (session.activeLease === null) {
        return {
          ok: false,
          reason: `Session "${sessionRef}" has no active lease (unbound)`,
        };
      }
      if (session.runId !== claims.runId) {
        return {
          ok: false,
          reason: `Session "${sessionRef}" runId mismatch`,
        };
      }
      if (session.role !== claims.role) {
        return {
          ok: false,
          reason: `Session "${sessionRef}" role mismatch`,
        };
      }
      if (
        session.activeLease.attemptId !== claims.attemptId ||
        session.activeLease.taskId !== claims.taskId ||
        session.activeLease.leaseEpoch !== claims.leaseEpoch
      ) {
        return {
          ok: false,
          reason: `Session "${sessionRef}" activeLease no longer matches attempt "${claims.attemptId}"`,
        };
      }
      if (!allowParked && session.activeLease.status !== "active") {
        return {
          ok: false,
          reason: `Attempt lease "${claims.attemptId}" is not active (${session.activeLease.status})`,
        };
      }
      sessionAgentRef = session.agentRef;
    }
    const state = await this.deps.store.loadSnapshot(claims.runId);
    if (!state) {
      return { ok: false, reason: `Run "${claims.runId}" not found` };
    }
    if (state.status !== "active") {
      return {
        ok: false,
        reason: `Run "${claims.runId}" is "${state.status}", not active`,
      };
    }
    const lease = state.leases[claims.attemptId];
    if (
      !lease ||
      (lease.status !== "active" &&
        (!allowParked || lease.status !== "waiting_dependency"))
    ) {
      return {
        ok: false,
        reason: `Attempt lease "${claims.attemptId}" is not active`,
      };
    }
    if (lease.taskId !== claims.taskId) {
      return {
        ok: false,
        reason: `Attempt lease "${claims.attemptId}" does not match task "${claims.taskId}"`,
      };
    }
    if (lease.leaseEpoch !== claims.leaseEpoch) {
      return {
        ok: false,
        reason: `Attempt lease "${claims.attemptId}" epoch mismatch`,
      };
    }
    if (lease.role !== claims.role) {
      return {
        ok: false,
        reason: `Attempt lease "${claims.attemptId}" role mismatch (expected "${lease.role}", got "${claims.role}")`,
      };
    }
    if (sessionAgentRef !== null && !agentRefEquals(sessionAgentRef, lease.agentRef)) {
      return {
        ok: false,
        reason: `Session "${claims.sessionId ? redactSessionId(claims.sessionId) : "unknown"}" agentRef does not match lease "${claims.attemptId}" agentRef`,
      };
    }
    const member = state.members[claims.role];
    if (member) {
      if (member.state === "retired") {
        return {
          ok: false,
          reason: `Member role "${claims.role}" is retired`,
        };
      }
      if (member.activeAttemptId !== claims.attemptId) {
        return {
          ok: false,
          reason: `Member role "${claims.role}" activeAttemptId does not match "${claims.attemptId}"`,
        };
      }
    }
    return { ok: true };
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stallTriage.reset();
    this.logger.info("engine", "start", `Engine starting (bootId=${this.bootId})`, {
      details: { bootId: this.bootId, sweepIntervalMs: this.deps.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS },
    });

    const runIds = await this.deps.store.listRunIds();
    const ts = this.now();
    for (const runId of runIds) {
      let pausedInfo: {
        captainRef: AgentRef;
        interruptedLeaseIds: string[];
        resetMergingIds: string[];
      } | null = null;
      let mergeRecoveryInfo: {
        captainRef: AgentRef;
        resetMergingIds: string[];
      } | null = null;

      await this.deps.store.withRunLock(runId, async () => {
        const state = await this.deps.store.loadSnapshot(runId);
        if (!state) return;
        const reconciled = reconcileColdBoot(state, this.bootId, ts);

        // AUD-06: reset any leftover "merging" queue entries back to "queued" on boot.
        const resetMergingIds: string[] = [];
        const nextQueue = reconciled.state.mergeQueue.map((entry) => {
          if (entry.status !== "merging") return entry;
          resetMergingIds.push(entry.id);
          return { ...entry, status: "queued" as const, updatedAt: ts };
        });

        const mergedState: RunState =
          resetMergingIds.length > 0
            ? { ...reconciled.state, mergeQueue: nextQueue, updatedAt: ts }
            : reconciled.state;

        const outboxReset = resetInflightCaptainOutbox(mergedState, ts);
        const nextState = outboxReset.state;

        if (
          reconciled.paused ||
          resetMergingIds.length > 0 ||
          outboxReset.resetCount > 0
        ) {
          await this.persistAndEmit(nextState, reconciled.events);
          if (reconciled.paused) {
            pausedInfo = {
              captainRef: nextState.captainRef,
              interruptedLeaseIds: reconciled.interruptedLeaseIds,
              resetMergingIds,
            };
          } else if (resetMergingIds.length > 0) {
            mergeRecoveryInfo = {
              captainRef: nextState.captainRef,
              resetMergingIds,
            };
          }
        } else {
          this.captainOutbox.syncRunState(nextState, ts);
        }
      });

      if (pausedInfo) {
        const info = pausedInfo as {
          captainRef: AgentRef;
          interruptedLeaseIds: string[];
          resetMergingIds: string[];
        };
        const mergingNote =
          info.resetMergingIds.length > 0
            ? `; reset stuck merging entries to queued: ${info.resetMergingIds.join(", ")}`
            : "";
        await this.notifyCaptain(
          runId,
          `[cold_boot_paused] Run "${runId}" was paused during cold-boot recovery (interrupted lease(s): ${
            info.interruptedLeaseIds.length === 0
              ? "none"
              : info.interruptedLeaseIds.join(", ")
          }${mergingNote}). Resume explicitly to continue.`,
          `cold_boot_paused:${this.bootId}`,
          { kind: "cold_boot_paused", immediate: true, wakeRequired: true },
        );
        this.logger.warn("engine", "cold_boot_paused", `Run "${runId}" paused during cold-boot recovery`, {
          runId,
          details: { interruptedLeaseIds: info.interruptedLeaseIds, resetMergingIds: info.resetMergingIds },
        });
      } else if (mergeRecoveryInfo) {
        const info = mergeRecoveryInfo as {
          captainRef: AgentRef;
          resetMergingIds: string[];
        };
        await this.notifyCaptain(
          runId,
          `[merge_recovery] Run "${runId}" reset ${info.resetMergingIds.length} stuck "merging" queue entry/entries to "queued": ${info.resetMergingIds.join(", ")}.`,
          `merge_recovery:${this.bootId}:${info.resetMergingIds.join(",")}`,
          { kind: "merge_recovery", immediate: true, wakeRequired: true },
        );
        this.logger.warn("engine", "merge_recovery", `Run "${runId}" reset stuck merging queue entries`, {
          runId,
          details: { resetMergingIds: info.resetMergingIds },
        });
      }
    }

    this.unsubscribeDriver = this.deps.driver.subscribeEvents((ev) => {
      void this.handleHostEvent(ev);
    });

    this.captainOutbox.start();

    const intervalMs = this.deps.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
    if (Number.isFinite(intervalMs) && intervalMs > 0) {
      this.sweepTimer = setInterval(() => {
        void this.reconcileSweep();
      }, intervalMs);
      this.sweepTimer.unref?.();
    }
  }

  async stop(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.unsubscribeDriver) {
      this.unsubscribeDriver();
      this.unsubscribeDriver = null;
    }
    this.started = false;
    this.advanceQueued.clear();
    await Promise.allSettled([
      ...(this.sweepInFlight ? [this.sweepInFlight] : []),
      ...this.advanceInFlight.values(),
      ...this.pendingEventNotifications,
      this.stallTriage.dispose(),
    ]);
    this.pendingEventNotifications.clear();
    await this.captainOutbox.dispose();
    this.logger.info("engine", "stop", `Engine stopped (bootId=${this.bootId})`, {
      details: { bootId: this.bootId },
    });
  }

  worktreesFor(repoRoot: string): WorktreeManager {
    const resolved = path.resolve(repoRoot);
    if (resolved === path.resolve(this.deps.worktrees.repoRoot)) {
      return this.deps.worktrees;
    }
    let cached = this.repoWorktrees.get(resolved);
    if (!cached) {
      cached = new WorktreeManager(this.deps.worktrees.git, resolved);
      this.repoWorktrees.set(resolved, cached);
    }
    return cached;
  }

  mergeQueueFor(repoRoot: string): MergeQueue {
    const resolved = path.resolve(repoRoot);
    if (resolved === path.resolve(this.deps.mergeQueue.repoRoot)) {
      return this.deps.mergeQueue;
    }
    let cached = this.repoMergeQueues.get(resolved);
    if (!cached) {
      const wt = this.worktreesFor(resolved);
      cached = new MergeQueue(this.deps.mergeQueue.git, wt, resolved);
      this.repoMergeQueues.set(resolved, cached);
    }
    return cached;
  }

  private async resolveDefaultBaseBranch(
    wt: WorktreeManager,
    explicit?: string,
  ): Promise<string> {
    if (explicit && explicit.trim().length > 0) return explicit.trim();
    try {
      const head = await wt.git.run(wt.repoRoot, [
        "rev-parse",
        "--abbrev-ref",
        "HEAD",
      ]);
      const name = head.stdout.trim();
      if (head.exitCode === 0 && name.length > 0 && name !== "HEAD") {
        return name;
      }
      const commit = await wt.git.run(wt.repoRoot, [
        "rev-parse",
        "--verify",
        "--quiet",
        "HEAD^{commit}",
      ]);
      if (commit.exitCode === 0) return "HEAD";
    } catch {
      // Fall back to "main" below.
    }
    return "main";
  }

  async resolveRunTopology(state: RunState): Promise<TeamTopology | null> {
    if (state.teamTopology) return state.teamTopology;
    const teams = await this.deps.loadTeams(state.repoRoot);
    return teams[state.teamName] ?? null;
  }

  /**
   * Resolve effective host routes for a run by overlaying `state.runOverlay`
   * on top of global/workspace routes (`RunOverlay > Workspace > Global`).
   * Never mutates or writes back to disk config files.
   */
  async resolveEffectiveRoutes(
    state?: Pick<RunState, "runOverlay"> | null,
  ): Promise<HostRouteProfile> {
    const baseRoutes = await this.deps.loadRoutes();
    if (!state?.runOverlay) return baseRoutes;
    const applied = applyRunRouteOverlay(baseRoutes, state.runOverlay);
    if (!applied.ok) {
      throw new Error(`${applied.error.code}: ${applied.error.message}`);
    }
    return applied.value;
  }

  async createRun(input: CreateRunInput): Promise<RunState> {
    const ts = this.now();
    const runId = input.runId ?? `run-${ts}-${randomBytes(3).toString("hex")}`;
    const wt = this.worktreesFor(input.repoRoot);
    const baseBranch = await this.resolveDefaultBaseBranch(wt, input.baseBranch);
    const effectiveMode = input.mode ?? input.teamTopology?.defaultMode ?? "team";
    const modePolicy = MODE_POLICY_TABLE[effectiveMode];
    const effectiveGate =
      modePolicy.lockedGate ??
      input.gate ??
      input.teamTopology?.defaultGate ??
      modePolicy.defaultGate;
    const effectiveStatus = modePolicy.skipBriefAndKickoff ? "active" : "draft";
    // Only L3 (allowMergeQueue === true) eagerly initializes orch/<runId>/main;
    // L1/L2 stay in-place on the user's working branch without creating a git branch.
    // Keep the schema-required placeholder string because RunStateSchema.integrationBranch
    // in @baton/protocol is currently z.string().min(1) (outside Wave 1B scope).
    const integrationBranch = modePolicy.allowMergeQueue
      ? (await wt.ensureIntegrationBranch(runId, baseBranch)).branchName
      : `orch/${runId}/main`;
    let mergeStrategy = input.mergeStrategy ?? input.teamTopology?.mergeStrategy;
    if (mergeStrategy === undefined) {
      try {
        const teams = await this.deps.loadTeams(input.repoRoot);
        mergeStrategy = teams[input.teamName]?.mergeStrategy;
      } catch {
        // Team topology may not be loadable yet; fall back to the safe linear history strategy.
      }
    }

    const effectiveLanguage =
      input.language ??
      input.teamTopology?.language ??
      this.deps.defaultLanguage ??
      "zh";
    const explicitDisplayName = normalizeCustomDisplayName(input.displayName);
    const effectiveDisplayName =
      explicitDisplayName !== null
        ? explicitDisplayName
        : deriveRunDisplayName({
            teamName: input.teamName,
            mode: effectiveMode,
            language: effectiveLanguage,
          });
    const customDisplayName = explicitDisplayName !== null;

    const state: RunState = {
      runId,
      bootId: this.bootId,
      repoRoot: input.repoRoot,
      baseBranch,
      integrationBranch,
      teamName: input.teamName,
      displayName: effectiveDisplayName,
      customDisplayName,
      ...(input.teamTopology !== undefined ? { teamTopology: input.teamTopology } : {}),
      mode: effectiveMode,
      gate: effectiveGate,
      mergeStrategy: mergeStrategy ?? "rebase",
      status: effectiveStatus,
      language: effectiveLanguage,
      captainRef: input.captainRef,
      brief: null,
      budget: input.budget ?? {},
      ...(input.runOverlay !== undefined ? { runOverlay: input.runOverlay } : {}),
      integrationSmokeCommands: input.integrationSmokeCommands ?? [],
      tasks: {},
      leases: {},
      members: {},
      mergeQueue: [],
      approvals: {},
      commSeq: 0,
      captainWakePaused: false,
      captainOutbox: [],
      captainDedupKeys: [],
      sharedNotes: {},
      eventSeq: 1,
      createdAt: ts,
      updatedAt: ts,
    };

    const createdEvent: OrchEvent = {
      seq: 1,
      runId,
      at: ts,
      type: "run.created",
      teamName: state.teamName,
      mode: state.mode,
      gate: state.gate,
    };

    await this.deps.store.withRunLock(runId, async () => {
      await this.persistAndEmit(state, [createdEvent]);
    });
    this.logger.info("engine", "run_created", `Created run "${runId}" (team=${state.teamName}, mode=${state.mode})`, {
      runId,
      agentId: state.captainRef.agentId,
      details: { teamName: state.teamName, mode: state.mode, gate: state.gate, baseBranch, integrationBranch },
    });
    return state;
  }

  async getRun(runId: string): Promise<RunState | null> {
    return await this.deps.store.loadSnapshot(runId);
  }

  async listRuns(): Promise<RunState[]> {
    const runIds = await this.deps.store.listRunIds();
    const runs: RunState[] = [];
    for (const runId of runIds) {
      const state = await this.deps.store.loadSnapshot(runId);
      if (state) runs.push(state);
    }
    return runs;
  }

  async persistAndEmit(
    state: RunState,
    events: readonly OrchEvent[],
    options?: {
      suppressEventNoticeTypes?: ReadonlySet<OrchEvent["type"]>;
      onSnapshotSaved?: () => void;
    },
  ): Promise<void> {
    await this.deps.store.saveSnapshotAtomic(state);
    options?.onSnapshotSaved?.();
    this.captainOutbox.syncRunState(state, this.now());
    if (events.length > 0) {
      await this.deps.store.appendWalEvents(state.runId, events);
      for (const ev of events) {
        this.emitEvent(ev);
        if (options?.suppressEventNoticeTypes?.has(ev.type)) continue;
        const notice = eventToCaptainNotice(ev);
        if (notice) {
          const runId = state.runId;
          const task = Promise.resolve().then(async () => {
            if (!this.started) return;
            if (notice.checkTerminal) {
              await this.notifyCaptainWithOptionalTerminal(
                runId,
                notice.message,
                notice.dedupKey,
                { kind: notice.kind, taskId: notice.taskId ?? null },
              );
            } else {
              await this.notifyCaptain(runId, notice.message, notice.dedupKey, {
                kind: notice.kind,
                taskId: notice.taskId ?? null,
              });
            }
          }).catch(() => undefined);
          this.pendingEventNotifications.add(task);
          void task.finally(() => {
            this.pendingEventNotifications.delete(task);
          });
        }
      }
    }
  }

  private emitEvent(ev: OrchEvent): void {
    const runListeners = this.listeners.get(ev.runId);
    if (runListeners) {
      for (const listener of runListeners) {
        try {
          listener(ev);
        } catch {
          // Listener failures must not break orchestration state transitions.
        }
      }
    }
    const wildcard = this.listeners.get("*");
    if (wildcard) {
      for (const listener of wildcard) {
        try {
          listener(ev);
        } catch {
          // Listener failures must not break orchestration state transitions.
        }
      }
    }
  }

  async runWithAbortBarrier<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    let settle!: () => void;
    const barrier = new Promise<void>((resolve) => {
      settle = resolve;
    });
    let set = this.abortBarriers.get(runId);
    if (!set) {
      set = new Set();
      this.abortBarriers.set(runId, set);
    }
    set.add(barrier);
    try {
      return await fn();
    } finally {
      set.delete(barrier);
      if (set.size === 0 && this.abortBarriers.get(runId) === set) {
        this.abortBarriers.delete(runId);
      }
      settle();
    }
  }

  private async waitForAbortBarriers(runId: string): Promise<void> {
    while (true) {
      const pending = this.abortBarriers.get(runId);
      if (!pending || pending.size === 0) return;
      await Promise.all([...pending]);
    }
  }

  async advanceRun(runId: string): Promise<void> {
    const existing = this.advanceInFlight.get(runId);
    if (existing) {
      this.advanceQueued.add(runId);
      return existing;
    }
    const loop = (async () => {
      let iterations = 0;
      let hitCap = false;
      try {
        do {
          this.advanceQueued.delete(runId);
          iterations += 1;
          while ((this.abortBarriers.get(runId)?.size ?? 0) > 0) {
            await this.waitForAbortBarriers(runId);
          }
          await dispatchReadyTasks(this, runId);
          const mergeOutcome = await processMergeQueueForRun(this, runId);
          if (mergeOutcome.processed && mergeOutcome.hasMoreQueued) {
            this.advanceQueued.add(runId);
          }
          if (this.advanceQueued.has(runId) && iterations >= MAX_ADVANCE_ITERATIONS) {
            hitCap = true;
            break;
          }
        } while (this.advanceQueued.has(runId));
      } catch (err) {
        const detail = err instanceof Error ? err.stack ?? err.message : String(err);
        const summary = err instanceof Error ? err.message : String(err);
        if (this.deps.logger) {
          this.logger.error("engine", "advance_failed", `advanceRun(${runId}) failed: ${summary}`, {
            runId,
            details: { error: detail, iterations },
          });
        } else {
          console.error(`[orchestrator] advanceRun(${runId}) failed:`, detail);
        }
        await this.notifyCaptain(
          runId,
          `[advance_failed] Orchestrator advance loop failed for run "${runId}": ${summary}`,
          `advance_failed:${runId}:${normalizeDedupSegment(summary)}`,
        );
      } finally {
        this.advanceInFlight.delete(runId);
        this.advanceQueued.delete(runId);
      }
      if (hitCap) {
        if (this.deps.logger) {
          this.logger.error("engine", "advance_loop_capped", `advanceRun(${runId}) reached loop cap (${MAX_ADVANCE_ITERATIONS})`, {
            runId,
            details: { maxIterations: MAX_ADVANCE_ITERATIONS },
          });
        } else {
          console.error(
            `[orchestrator] advanceRun(${runId}) reached loop cap (${MAX_ADVANCE_ITERATIONS})`,
          );
        }
        const snap = await this.deps.store.loadSnapshot(runId).catch(() => null);
        await this.notifyCaptain(
          runId,
          `[advance_loop_capped] Orchestrator advance loop for run "${runId}" stopped after ${MAX_ADVANCE_ITERATIONS} iterations to prevent an infinite dispatch/merge loop. Inspect recent conflicts or smoke failures.`,
          `advance_loop_capped:${runId}:${MAX_ADVANCE_ITERATIONS}:${snap?.eventSeq ?? 0}`,
        );
      }
    })();
    this.advanceInFlight.set(runId, loop);
    return loop;
  }

  async reconcileSweep(): Promise<void> {
    if (this.sweepInFlight) {
      return this.sweepInFlight;
    }
    const promise = this.runReconcileSweep().finally(() => {
      if (this.sweepInFlight === promise) {
        this.sweepInFlight = null;
      }
    });
    this.sweepInFlight = promise;
    return promise;
  }

  private async runReconcileSweep(): Promise<void> {
    const runIds = await this.deps.store.listRunIds();
    const now = this.now();
    this.stallTriage.reapStaleInFlight(now);
    const baseRouteProfile = await this.deps.loadRoutes().catch(() => null);
    const sweepIntervalMs = this.deps.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;

    for (const runId of runIds) {
      const dirtyBytesByTask: Record<string, number> = {};
      let snapshot = await this.deps.store.loadSnapshot(runId);
      if (!snapshot) continue;
      if (snapshot.status !== "active") {
        if (this.captainOutbox.getRunTimingSnapshot(runId)?.turnInProgress) {
          const capState = await this.deps.driver
            .getAgentState(snapshot.captainRef)
            .catch(() => "idle" as const);
          if (capState !== "working") {
            this.captainOutbox.clearTurnInProgress(runId, {
              cancelTimers: true,
            });
          }
        }
        continue;
      }

      const routeProfile = baseRouteProfile
        ? snapshot.runOverlay
          ? (() => {
              const applied = applyRunRouteOverlay(baseRouteProfile, snapshot.runOverlay);
              return applied.ok ? applied.value : baseRouteProfile;
            })()
          : baseRouteProfile
        : null;
      const triageConfig = this.stallTriage.resolveConfig(routeProfile);

      const hasTelemetryDriver =
        typeof this.deps.driver.readRecentActivities === "function" ||
        typeof this.deps.driver.getAgentContextTokens === "function";
      const telemetryByAttempt = new Map<string, LeaseTelemetrySample>();

      for (const lease of Object.values(snapshot.leases)) {
        if (lease.status !== "active") continue;
        const task = snapshot.tasks[lease.taskId];
        const zeroByteEligible = isZeroByteStallEligible(task);
        let dirtyBytes: number | undefined;
        // Strictly restrict dirtyBytes===0 stall checks to isolated writable worktree tasks;
        // read-only and shared-soft leases share repoRoot and must never be killed as zero-output.
        if (lease.worktreePath && zeroByteEligible) {
          try {
            dirtyBytes = await this.worktreesFor(snapshot.repoRoot).measureDirtyBytes(
              lease.worktreePath,
            );
            dirtyBytesByTask[lease.taskId] = dirtyBytes;
            if (dirtyBytes > 0 && (lease.stallGraceCount ?? 0) >= 1) {
              this.stallTriage.recordGraceOutcome(lease.attemptId, "progressed_or_done");
            }
          } catch {
            // Missing or unreadable worktree is skipped rather than throwing sweep.
          }
        }
        const needsInitialBaseline =
          zeroByteEligible && hasTelemetryDriver && lease.lastObservedActivityAt == null;
        const needsPeriodicBaseline =
          zeroByteEligible &&
          hasTelemetryDriver &&
          lease.lastObservedActivityAt != null &&
          now - lease.lastObservedActivityAt >= sweepIntervalMs;
        const needsStallTelemetry =
          zeroByteEligible &&
          dirtyBytes === 0 &&
          (hasTelemetryDriver || triageConfig.phase2AutoGraceEnabled);
        if (needsInitialBaseline || needsPeriodicBaseline || needsStallTelemetry) {
          const sample = await this.stallTriage.collectTelemetrySample(
            lease,
            triageConfig,
            now,
          );
          telemetryByAttempt.set(lease.attemptId, sample);
        }
      }

      const memberNotes: Array<{ ref: AgentRef; text: string; sourceAgentId?: string }> = [];
      const captainNotes: Array<{
        text: string;
        dedupKey: string;
        kind?: string;
        taskId: string;
        attemptId?: string;
        wakeRequired?: boolean;
        phase1Trigger?: {
          task: TaskContract;
          lease: AttemptLease;
          dirtyBytes: number;
          sample?: LeaseTelemetrySample;
        };
      }> = [];
      const earlyGreyZoneQueue: Array<{
        task: TaskContract;
        lease: AttemptLease;
        sample: LeaseTelemetrySample;
      }> = [];
      const phase2GateQueue: Array<{
        task: TaskContract;
        lease: AttemptLease;
        sample: LeaseTelemetrySample;
      }> = [];
      const abortedSiblingRefs: AgentRef[] = [];
      const abortedSiblingAttemptIds: string[] = [];
      const trailingEventsToDispatch: OrchEvent[] = [];
      await this.runWithAbortBarrier(runId, async () => {
        try {
          await this.deps.store.withRunLock(runId, async () => {
          const current = await this.deps.store.loadSnapshot(runId);
          if (!current || current.status !== "active") return;

          let working = current;
          const expiredQuorums = findExpiredTrailingReviewQuorums(
            working,
            now,
            REVIEW_QUORUM_TRAILING_WINDOW_MS,
          );
          for (const candidate of expiredQuorums) {
            const triggerTask = working.tasks[candidate.triggerReviewTaskId];
            const triggerVerdict = triggerTask?.verdict;
            if (!triggerTask || !triggerVerdict) continue;
            const prevState = working;
            const finalized = applyReviewVerdict(
              working,
              candidate.triggerReviewTaskId,
              triggerVerdict,
              now,
              {
                forceFinalizeTrailing: true,
                trailingWindowMs: REVIEW_QUORUM_TRAILING_WINDOW_MS,
              },
            );
            if (!finalized.ok) continue;

            const cancelledIds = finalized.value.cancelledSiblingReviewIds ?? [];
            let recordedCancelled = false;
            const recordCancelledSiblings = (): void => {
              if (recordedCancelled) return;
              recordedCancelled = true;
              for (const sibId of cancelledIds) {
                const sibAttemptId = prevState.tasks[sibId]?.activeAttemptId;
                if (sibAttemptId) {
                  abortedSiblingAttemptIds.push(sibAttemptId);
                  const sibLease = prevState.leases[sibAttemptId];
                  if (sibLease) abortedSiblingRefs.push(sibLease.agentRef);
                }
              }
            };
            working = finalized.value.state;
            await this.persistAndEmit(working, finalized.value.events, {
              suppressEventNoticeTypes: new Set(
                finalized.value.events.map((ev) => ev.type),
              ),
              onSnapshotSaved: recordCancelledSiblings,
            });
            recordCancelledSiblings();
            const mergedFindings =
              finalized.value.mergedFindings ?? triggerVerdict.findings;
            const isEscalated = finalized.value.escalated === true;
            const isTrailingTimeout =
              candidate.inFlightSiblingIds.length > 0 ||
              cancelledIds.length > 0 ||
              now >=
                candidate.earliestNeedsRevisionAt +
                  REVIEW_QUORUM_TRAILING_WINDOW_MS;
            const roundDoneReviews = Object.values(working.tasks)
              .filter(
                (t) =>
                  t.kind === "review" &&
                  t.reviewedTaskId === candidate.reviewedTaskId &&
                  t.status === "done" &&
                  t.verdict !== null,
              )
              .sort((a, b) => a.id.localeCompare(b.id));
            const nonPassReviews = roundDoneReviews.filter(
              (t) => t.verdict!.verdict !== "pass",
            );
            const attributed =
              nonPassReviews.length > 0 ? nonPassReviews : roundDoneReviews;
            const reviewerRoles = [
              ...new Set(attributed.map((t) => t.verdict!.reviewerRole)),
            ];
            const summaryParts = attributed
              .map((t) => {
                const s = t.verdict!.summary.trim();
                if (s.length === 0) return "";
                return attributed.length > 1
                  ? `[${t.id}/${t.verdict!.reviewerRole}] ${s}`
                  : s;
              })
              .filter((s) => s.length > 0);
            const mergedSummary =
              summaryParts.length > 0 ? summaryParts.join("; ") : undefined;
            const noticeText = formatReviewVerdictNotice(
              candidate.triggerReviewTaskId,
              candidate.reviewedTaskId,
              triggerVerdict,
              {
                quorumStatus: finalized.value.quorumStatus ?? "needs_revision",
                effectiveQuorum: finalized.value.effectiveQuorum ?? 2,
                mergedFindings,
                ...(cancelledIds.length > 0
                  ? { cancelledSiblingReviewIds: cancelledIds }
                  : {}),
                trailingTimedOut: isTrailingTimeout,
                verdictOverride: "needs_revision",
                escalated: isEscalated,
                reviewerRoles,
                ...(mergedSummary !== undefined ? { mergedSummary } : {}),
              },
            );
            captainNotes.push({
              text: noticeText,
              dedupKey: `review.verdict.trailing:${candidate.triggerReviewTaskId}:${candidate.reviewedTaskId}:${isEscalated ? "escalated" : "needs_revision"}`,
              kind: "review_verdict",
              taskId: candidate.reviewedTaskId,
            });
            trailingEventsToDispatch.push(
              ...finalized.value.events.filter((ev) => ev.type !== "review.verdict"),
            );
          }

          const excludedFromSweep = new Set<string>();
          const baselineUpdates = new Map<string, AttemptLease>();
          const resetRemindersIds = new Set<string>();
          const forcedEvents: OrchEvent[] = [];
          const forcedReleasedAttempts: string[] = [];
          let mutatedWithoutSweep = false;

          const recordBaseline = (lease: AttemptLease, sample: LeaseTelemetrySample): AttemptLease => {
            const nextLease: AttemptLease = {
              ...lease,
              lastObservedContextTokens: sample.newBaselineTokens,
              lastObservedTimelineSeq: sample.newBaselineSeq,
              lastObservedActivityAt: sample.newBaselineActivityAt ?? now,
            };
            baselineUpdates.set(lease.attemptId, nextLease);
            return nextLease;
          };

          for (const attemptId of Object.keys(working.leases).sort()) {
            const lease = working.leases[attemptId];
            if (!lease || lease.status !== "active") continue;
            const task = working.tasks[lease.taskId];
            if (!task || task.status === "waiting_dependency") continue;

            const sample = telemetryByAttempt.get(attemptId);
            const dirtyBytes = dirtyBytesByTask[lease.taskId];

            // Persist initial or periodic baseline even if dirtyBytes > 0.
            if (
              sample &&
              sample.hasTelemetrySource &&
              (lease.lastObservedActivityAt == null ||
                now - lease.lastObservedActivityAt >= sweepIntervalMs)
            ) {
              recordBaseline(lease, sample);
            }

            // Active Quiet Grace TTL: pause escalation without modifying lastActivityAt.
            if (
              lease.stallGraceUntil !== null &&
              lease.stallGraceUntil !== undefined &&
              now < lease.stallGraceUntil
            ) {
              excludedFromSweep.add(attemptId);
              continue;
            }

            // In-flight Phase 2 sidecar: skip (never re-dispatch, never hit cooldown -> L2).
            if (this.stallTriage.isAttemptInFlight(attemptId)) {
              excludedFromSweep.add(attemptId);
              continue;
            }

            if (
              sample &&
              sample.hasTelemetrySource &&
              dirtyBytes !== undefined &&
              isZeroByteStallEligible(task)
            ) {
              const funnel = this.stallTriage.evaluateLayer1(
                lease,
                task,
                dirtyBytes,
                sample,
                triageConfig,
                this.livenessPolicy.idleGraceMs,
                now,
              );

              if (funnel.verdict === "healthy_fast_pass") {
                recordBaseline(lease, sample);
                resetRemindersIds.add(attemptId);
                excludedFromSweep.add(attemptId);
                mutatedWithoutSweep = true;
                continue;
              }

              if (funnel.verdict === "exploration_baseline_skip") {
                recordBaseline(lease, sample);
                excludedFromSweep.add(attemptId);
                mutatedWithoutSweep = true;
                continue;
              }

              if (
                funnel.verdict === "hard_ceiling_l2" ||
                funnel.verdict === "silent_dead"
              ) {
                excludedFromSweep.add(attemptId);
                const escalated = this.stallTriage.forceEscalateSingleLease(
                  working,
                  attemptId,
                  now,
                  dirtyBytes,
                );
                if (escalated.decision) {
                  working = escalated.state;
                  forcedEvents.push(...escalated.events);
                  forcedReleasedAttempts.push(attemptId);
                  if ((lease.stallGraceCount ?? 0) >= 1) {
                    this.stallTriage.recordGraceOutcome(attemptId, "escalated_after_ttl");
                  }
                  const ceilingMs = resolveHardZeroOutputWallMs(task, triageConfig);
                  const summaryText = this.stallTriage.buildDeterministicL2Summary({
                    baseL2Message: escalated.decision.message ?? "",
                    task,
                    lease,
                    classification:
                      funnel.verdict === "silent_dead" ? "silent_dead" : "unavailable",
                    elapsedWallMs: funnel.elapsedZeroOutputMs,
                    ceilingWallMs: ceilingMs,
                    dirtyBytes,
                    sample,
                    evidenceNote:
                      funnel.verdict === "silent_dead"
                        ? `activeTurn=true 且连续 ${Math.round(sample.noStreamOrUsageDeltaMs / 1000)}s 无流式/usage 增量`
                        : "触及绝对零产出挂钟红线，强制升级 L2",
                    maxActivities: triageConfig.maxActivities,
                  });
                  captainNotes.push({
                    text: summaryText,
                    dedupKey: `l2_stalled:${attemptId}`,
                    kind: "l2_stalled",
                    taskId: task.id,
                    attemptId,
                    wakeRequired: true,
                  });
                  mutatedWithoutSweep = true;
                }
                continue;
              }

              if (funnel.verdict === "idle_l1_reminder") {
                excludedFromSweep.add(attemptId);
                const singleState: RunState = {
                  ...working,
                  leases: { [attemptId]: lease },
                };
                const idlePolicy: LivenessPolicy = {
                  ...this.livenessPolicy,
                  zeroByteStallMs: -1,
                };
                const idleOut = evaluateSweepTick(
                  singleState,
                  { [task.id]: dirtyBytes },
                  idlePolicy,
                  now,
                );
                if (idleOut.decisions.length > 0) {
                  working = {
                    ...working,
                    leases: { ...working.leases, ...idleOut.state.leases },
                    tasks: idleOut.state.tasks,
                    members: idleOut.state.members,
                    eventSeq: idleOut.state.eventSeq,
                    updatedAt: now,
                  };
                  forcedEvents.push(...idleOut.events);
                  mutatedWithoutSweep = true;
                  for (const dec of idleOut.decisions) {
                    if (dec.action === "send_l1_reminder" && dec.message) {
                      const updatedLease = working.leases[attemptId];
                      if (updatedLease) recordBaseline(updatedLease, sample);
                      const member = working.members[dec.role];
                      if (member) {
                        memberNotes.push({
                          ref: member.agentRef,
                          text: dec.message,
                          sourceAgentId: working.captainRef.agentId,
                        });
                      }
                    } else if (dec.action === "escalate_l2_stalled" && dec.message) {
                      forcedReleasedAttempts.push(attemptId);
                      if ((lease.stallGraceCount ?? 0) >= 1) {
                        this.stallTriage.recordGraceOutcome(attemptId, "escalated_after_ttl");
                      }
                      captainNotes.push({
                        text: dec.message,
                        dedupKey: `l2_stalled:${attemptId}`,
                        kind: "l2_stalled",
                        taskId: dec.taskId,
                        attemptId,
                        wakeRequired: true,
                      });
                    }
                  }
                }
                continue;
              }

              if (
                (funnel.verdict === "trigger_sidecar_monologue" ||
                  funnel.verdict === "trigger_sidecar_loop") &&
                dirtyBytes === 0 &&
                triageConfig.phase2AutoGraceEnabled &&
                routeProfile &&
                lease.remindersSent < this.livenessPolicy.maxL1Reminders &&
                !this.stallTriage.isInCooldown(attemptId, now)
              ) {
                // Early grey-zone (remindersSent < maxL1Reminders): strictly separate from
                // Phase 2 grace gate. Only sends bounded L1 steer on overthinking_no_write
                // and NEVER force-escalates to L2 on timeout/error/uncertain.
                recordBaseline(lease, sample);
                earlyGreyZoneQueue.push({ task, lease, sample });
                excludedFromSweep.add(attemptId);
                mutatedWithoutSweep = true;
                continue;
              }
            }
          }

          const sweepInputLeases: Record<string, AttemptLease> = {};
          for (const [id, lease] of Object.entries(working.leases)) {
            if (!excludedFromSweep.has(id)) {
              sweepInputLeases[id] = lease;
            }
          }
          const swept = evaluateSweepTick(
            { ...working, leases: sweepInputLeases },
            dirtyBytesByTask,
            this.livenessPolicy,
            now,
          );

          // Separate Phase 2 deferred L2 escalations from immediate native L2 escalations.
          const immediateDecisions: typeof swept.decisions = [];
          const deferredAttemptIds = new Set<string>();
          for (const decision of swept.decisions) {
            if (decision.action === "escalate_l2_stalled") {
              const origLease = working.leases[decision.attemptId];
              const origTask = working.tasks[decision.taskId];
              const sample = telemetryByAttempt.get(decision.attemptId);
              if (
                origLease &&
                origTask &&
                isZeroByteStallEligible(origTask) &&
                sample &&
                triageConfig.phase2AutoGraceEnabled &&
                routeProfile &&
                (origLease.stallGraceCount ?? 0) === 0 &&
                origLease.triageGraceUsed !== true &&
                !this.stallTriage.isAttemptInFlight(decision.attemptId) &&
                !this.stallTriage.isInCooldown(decision.attemptId, now) &&
                sample.doubleGateValid
              ) {
                deferredAttemptIds.add(decision.attemptId);
                phase2GateQueue.push({ task: origTask, lease: origLease, sample });
                continue;
              }
            }
            immediateDecisions.push(decision);
          }

          // Rebuild next state preserving excluded & deferred leases untouched.
          const nextLeases: Record<string, AttemptLease> = { ...working.leases };
          let nextTasks = working.tasks;
          let nextMembers = working.members;
          let nextEventSeq = working.eventSeq;
          const nextEvents: OrchEvent[] = [...forcedEvents];

          if (deferredAttemptIds.size === 0) {
            for (const [id, lease] of Object.entries(swept.state.leases)) {
              nextLeases[id] = lease;
            }
            nextTasks = swept.state.tasks;
            nextMembers = swept.state.members;
            nextEventSeq = swept.state.eventSeq;
            nextEvents.push(...swept.events);
          } else {
            // Re-run evaluateSweepTick without deferred leases so eventSeq/tasks/members stay exact.
            const nonDeferredLeases: Record<string, AttemptLease> = {};
            for (const [id, lease] of Object.entries(sweepInputLeases)) {
              if (!deferredAttemptIds.has(id)) nonDeferredLeases[id] = lease;
            }
            const recomputed = evaluateSweepTick(
              { ...working, leases: nonDeferredLeases },
              dirtyBytesByTask,
              this.livenessPolicy,
              now,
            );
            for (const [id, lease] of Object.entries(recomputed.state.leases)) {
              nextLeases[id] = lease;
            }
            nextTasks = recomputed.state.tasks;
            nextMembers = recomputed.state.members;
            nextEventSeq = recomputed.state.eventSeq;
            nextEvents.push(...recomputed.events);
          }

          // Apply baseline updates (computed against old baseline prior to this tick).
          let hasBaselineChanges = false;
          for (const [attemptId, updatedLease] of baselineUpdates) {
            const cur = nextLeases[attemptId];
            if (!cur || cur.status !== "active") continue;
            nextLeases[attemptId] = {
              ...cur,
              ...(resetRemindersIds.has(attemptId) ? { remindersSent: 0 } : {}),
              lastObservedContextTokens: updatedLease.lastObservedContextTokens,
              lastObservedTimelineSeq: updatedLease.lastObservedTimelineSeq,
              lastObservedActivityAt: updatedLease.lastObservedActivityAt,
            };
            hasBaselineChanges = true;
          }

          // For L1 reminders emitted by evaluateSweepTick, also persist latest sampled baseline.
          for (const decision of immediateDecisions) {
            if (decision.action === "send_l1_reminder") {
              const sample = telemetryByAttempt.get(decision.attemptId);
              const cur = nextLeases[decision.attemptId];
              if (cur && sample && sample.hasTelemetrySource) {
                nextLeases[decision.attemptId] = {
                  ...cur,
                  lastObservedContextTokens: sample.newBaselineTokens,
                  lastObservedTimelineSeq: sample.newBaselineSeq,
                  lastObservedActivityAt: sample.newBaselineActivityAt ?? now,
                };
                hasBaselineChanges = true;
              }
            }
          }

          if (
            immediateDecisions.length === 0 &&
            nextEvents.length === 0 &&
            !hasBaselineChanges &&
            !mutatedWithoutSweep
          ) {
            return;
          }

          const finalState: RunState = {
            ...working,
            leases: nextLeases,
            tasks: nextTasks,
            members: nextMembers,
            eventSeq: nextEventSeq,
            updatedAt: now,
          };

          let releasedSweptStalls = false;
          const releaseSweptStalls = (): void => {
            if (releasedSweptStalls) return;
            releasedSweptStalls = true;
            for (const attId of forcedReleasedAttempts) {
              this.releaseLeaseTier(attId);
              this.leaseRegistry.unbindByAttempt(runId, attId, { now });
            }
            for (const decision of immediateDecisions) {
              if (decision.action === "escalate_l2_stalled") {
                // AUD-20: release tier concurrency slot on L2 stall escalation.
                this.releaseLeaseTier(decision.attemptId);
                this.leaseRegistry.unbindByAttempt(runId, decision.attemptId, { now });
              }
            }
          };

          await this.persistAndEmit(finalState, nextEvents, {
            onSnapshotSaved: releaseSweptStalls,
          });
          releaseSweptStalls();

          for (const decision of immediateDecisions) {
            if (decision.action === "send_l1_reminder" && decision.message) {
              const member = finalState.members[decision.role];
              if (member) {
                memberNotes.push({
                  ref: member.agentRef,
                  text: decision.message,
                  sourceAgentId: finalState.captainRef.agentId,
                });
              }
            } else if (
              decision.action === "escalate_l2_stalled" &&
              decision.message
            ) {
              const origLease = finalState.leases[decision.attemptId];
              const origTask = finalState.tasks[decision.taskId];
              if ((origLease?.stallGraceCount ?? 0) >= 1) {
                this.stallTriage.recordGraceOutcome(decision.attemptId, "escalated_after_ttl");
              }
              captainNotes.push({
                text: decision.message,
                dedupKey: `l2_stalled:${decision.attemptId}`,
                kind: "l2_stalled",
                taskId: decision.taskId,
                attemptId: decision.attemptId,
                wakeRequired: true,
                ...(origLease && origTask
                  ? {
                      phase1Trigger: {
                        task: origTask,
                        lease: origLease,
                        dirtyBytes: dirtyBytesByTask[decision.taskId] ?? 0,
                        sample: telemetryByAttempt.get(decision.attemptId),
                      },
                    }
                  : {}),
              });
            }
          }
        });
        } finally {
          try {
            for (const ref of abortedSiblingRefs) {
              try {
                await this.deps.driver.abortAgent(ref);
              } catch {
                /* best-effort abort: handles both async rejections and synchronous throws */
              }
            }
          } finally {
            for (const attemptId of abortedSiblingAttemptIds) {
              this.releaseLeaseTier(attemptId);
              this.leaseRegistry.unbindByAttempt(runId, attemptId, { now });
            }
          }
        }
      });
      if (routeProfile) {
        for (const early of earlyGreyZoneQueue) {
          this.stallTriage.launchEarlyGreyZoneTriage({
            runId,
            task: early.task,
            lease: early.lease,
            sample: early.sample,
            profile: routeProfile,
            config: triageConfig,
            now,
          });
        }
        for (const gate of phase2GateQueue) {
          this.stallTriage.launchPhase2Gate({
            runId,
            task: gate.task,
            lease: gate.lease,
            sample: gate.sample,
            profile: routeProfile,
            config: triageConfig,
            now,
          });
        }
      }
      for (const note of memberNotes) {
        await this.deps.driver
          .sendMessage(note.ref, note.text, {
            queueIfBusy: true,
            busyBehavior: "steer",
            ...(note.sourceAgentId ? { sourceAgentId: note.sourceAgentId } : {}),
          })
          .catch(() => false);
      }
      for (const note of captainNotes) {
        let finalText = note.text;
        if (note.phase1Trigger) {
          const attachedCard = await this.stallTriage.triggerPhase1Annotation({
            runId,
            task: note.phase1Trigger.task,
            lease: note.phase1Trigger.lease,
            dirtyBytes: note.phase1Trigger.dirtyBytes,
            sample: note.phase1Trigger.sample,
            now,
          });
          if (attachedCard) {
            finalText = this.stallTriage.mergeL2Appendix(note.text, attachedCard);
          }
        }
        await this.notifyCaptain(runId, finalText, note.dedupKey, {
          kind: note.kind ?? "l2_stalled",
          taskId: note.taskId,
          ...(note.attemptId !== undefined ? { attemptId: note.attemptId } : {}),
          ...(note.wakeRequired !== undefined ? { wakeRequired: note.wakeRequired } : {}),
        });
      }
      if (trailingEventsToDispatch.length > 0) {
        await this.dispatchEventNotices(runId, trailingEventsToDispatch);
      }

      await this.advanceRun(runId);

      // Reconcile stale Captain turnInProgress and flush pending Captain outbox items.
      const latest = await this.deps.store.loadSnapshot(runId);
      if (latest && latest.status === "active") {
        const timingSnap = this.captainOutbox.getRunTimingSnapshot(runId);
        const hasPendingOutbox = latest.captainOutbox.some(
          (item) => item.status === "pending",
        );
        const skipForCircuit =
          !timingSnap?.turnInProgress && Boolean(timingSnap?.sendCircuitOpen);
        const shouldCheckCapState =
          !skipForCircuit &&
          (Boolean(timingSnap?.turnInProgress) ||
            (!latest.captainWakePaused && hasPendingOutbox));
        if (shouldCheckCapState) {
          const capState = await this.deps.driver
            .getAgentState(latest.captainRef)
            .catch(() => "idle" as const);
          if (capState !== "working") {
            if (timingSnap?.turnInProgress) {
              this.captainOutbox.clearTurnInProgress(runId);
              this.captainOutbox.syncRunState(latest, this.now());
            }
            if (!latest.captainWakePaused && hasPendingOutbox) {
              await this.captainOutbox.flushCaptainOutbox(runId, {
                respectBackoff: true,
              });
            }
          }
        }
      }
    }
  }

  async handleHostEvent(ev: HostAgentEvent): Promise<void> {
    const runIds = await this.deps.store.listRunIds();

    if (ev.type === "host_status_changed") {
      for (const runId of runIds) {
        if (!ev.online) {
          let affected: string[] = [];
          let affectedAttempts: string[] = [];
          await this.deps.store.withRunLock(runId, async () => {
            const state = await this.deps.store.loadSnapshot(runId);
            if (!state || state.status !== "active") return;
            const offline = markLeaseHostOffline(state, ev.hostId, ev.at);
            if (offline.affectedTaskIds.length === 0) return;
            // AUD-21: release tier slots for all suspended offline attempts.
            for (const attemptId of offline.affectedAttemptIds) {
              this.releaseLeaseTier(attemptId);
            }
            affected = offline.affectedTaskIds;
            affectedAttempts = offline.affectedAttemptIds;
            await this.persistAndEmit(offline.state, offline.events);
          });
          if (affected.length > 0) {
            this.logger.warn("engine", "host_offline", `Remote host "${ev.hostId}" went offline; suspended ${affected.length} task(s)`, {
              runId,
              details: { hostId: ev.hostId, affectedTasks: affected, affectedAttempts },
            });
            await this.notifyCaptain(
              runId,
              `[host_offline] Remote host "${ev.hostId}" went offline; suspended task(s): ${affected.join(", ")}. No automatic failure or fallback applied.`,
              `host_offline:${ev.hostId}:${affectedAttempts.join(",")}`,
              { kind: "host_offline" },
            );
          }
        } else {
          // AUD-21: restore offline members to idle and re-dispatch on host online.
          let restoredRoles: string[] = [];
          let restoredTasks: string[] = [];
          let restoredLeaseIds: string[] = [];
          let rolesToRetry: string[] = [];
          let shouldAdvance = false;
          await this.deps.store.withRunLock(runId, async () => {
            const state = await this.deps.store.loadSnapshot(runId);
            if (!state || state.status !== "active") return;
            const restored = restoreHostOnline(state, ev.hostId, ev.at);
            const activeState =
              restored.restoredLeaseIds.length > 0 ||
              restored.restoredMemberRoles.length > 0
                ? restored.state
                : state;
            rolesToRetry = Object.values(activeState.members)
              .filter(
                (m) =>
                  m.state !== "retired" &&
                  m.agentRef.hostId === ev.hostId &&
                  m.pendingDeliveries.length > 0,
              )
              .map((m) => m.role);
            if (
              restored.restoredLeaseIds.length === 0 &&
              restored.restoredMemberRoles.length === 0
            ) {
              return;
            }
            restoredRoles = restored.restoredMemberRoles;
            restoredTasks = restored.restoredTaskIds;
            restoredLeaseIds = restored.restoredLeaseIds;
            shouldAdvance = true;
            await this.persistAndEmit(restored.state, restored.events);
            for (const attemptId of restored.restoredLeaseIds) {
              this.releaseLeaseTier(attemptId);
              this.leaseRegistry.unbindByAttempt(runId, attemptId, { now: ev.at });
            }
          });
          if (shouldAdvance) {
            this.logger.info("engine", "host_online", `Remote host "${ev.hostId}" back online; restored ${restoredTasks.length} task(s)`, {
              runId,
              details: { hostId: ev.hostId, restoredRoles, restoredTasks, restoredLeaseIds },
            });
            const leaseKey = [...restoredLeaseIds].sort().join(",");
            const taskKey = [...restoredTasks].sort().join(",");
            await this.notifyCaptain(
              runId,
              `[host_online] Remote host "${ev.hostId}" is back online; restored member(s): [${restoredRoles.join(", ")}] and task(s): [${restoredTasks.join(", ")}]. Re-dispatch scheduled.`,
              `host_online:${ev.hostId}:${leaseKey}:${taskKey}`,
              { kind: "host_online" },
            );
            await this.advanceRun(runId);
          }
          for (const role of rolesToRetry) {
            await this.retryMemberPendingDeliveries(runId, role);
          }
        }
      }
      return;
    }

    for (const runId of runIds) {
      let matched = false;
      let matchedCaptain = false;
      let captainCancelTimer = false;
      let captainClearTurnInProgress = false;
      let captainClearCancelTimers = false;
      let captainShouldFlush = false;
      let memberRetryRole: string | null = null;
      const memberNotes: Array<{ ref: AgentRef; text: string; sourceAgentId?: string }> = [];
      const captainNotes: Array<{
        text: string;
        dedupKey?: string;
        kind?: string;
        taskId?: string | null;
        attemptId?: string | null;
        wakeRequired?: boolean;
        phase1Trigger?: {
          task: TaskContract;
          lease: AttemptLease;
          dirtyBytes: number;
        };
      }> = [];
      let archiveFailedRef: AgentRef | null = null;
      let shouldAdvance = false;

      await this.deps.store.withRunLock(runId, async () => {
        const state = await this.deps.store.loadSnapshot(runId);
        if (!state) return;

        // 1. Prioritize Captain events.
        //    Clear Captain turnInProgress on turn_finished / turn_canceled /
        //    provider_error / agent_closed even when run is not active so it
        //    can never get stranded permanently. Keep wake-pause resume and
        //    outbox flush strictly gated on state.status === "active".
        if (agentRefEquals(state.captainRef, ev.agentRef)) {
          matchedCaptain = true;
          if (state.status !== "active") {
            if (
              ev.type === "turn_finished" ||
              ev.type === "turn_canceled" ||
              ev.type === "provider_error" ||
              ev.type === "agent_closed"
            ) {
              captainClearTurnInProgress = true;
              captainClearCancelTimers = true;
            }
            return;
          }
          if (ev.type === "turn_canceled") {
            const paused = setCaptainWakePaused(
              state,
              true,
              ev.reason ?? "turn_canceled",
              ev.at,
            );
            if (paused.events.length > 0) {
              await this.persistAndEmit(paused.state, paused.events);
            }
            captainCancelTimer = true;
            this.logger.info(
              "engine",
              "captain_wake_paused",
              `Paused Captain auto-wake for run "${runId}" (${ev.reason ?? "turn_canceled"})`,
              { runId, agentId: ev.agentRef.agentId },
            );
          } else if (ev.type === "turn_finished") {
            if (state.captainWakePaused) {
              const resumed = setCaptainWakePaused(
                state,
                false,
                "captain_turn_completed",
                ev.at,
              );
              if (resumed.events.length > 0) {
                await this.persistAndEmit(resumed.state, resumed.events);
              }
            }
            captainShouldFlush = true;
          } else if (ev.type === "provider_error" || ev.type === "agent_closed") {
            captainClearTurnInProgress = true;
            captainClearCancelTimers = ev.type === "agent_closed";
          }
          return;
        }

        if (state.status !== "active") return;

        const memberEntry = Object.values(state.members).find((m) =>
          agentRefEquals(m.agentRef, ev.agentRef),
        );
        if (!memberEntry) return;
        matched = true;

        // Member turn_canceled is logged only — NEVER triggers evaluateTurnFinished.
        if (ev.type === "turn_canceled") {
          this.logger.debug(
            "engine",
            "member_turn_canceled",
            `Role "${memberEntry.role}" turn canceled (${ev.reason ?? "unspecified"})`,
            {
              runId,
              role: memberEntry.role,
              agentId: ev.agentRef.agentId,
              details: { reason: ev.reason },
            },
          );
          return;
        }

        if (ev.type === "turn_finished") {
          const leftAttention = memberEntry.state === "attention";
          const turned = evaluateTurnFinished(
            state,
            memberEntry.role,
            this.livenessPolicy,
            ev.at,
          );
          let nextState = turned.state;
          let clearedAttentionState = false;
          if (leftAttention) {
            const beforeLen = nextState.captainDedupKeys.length;
            nextState = clearCaptainDedupPrefix(
              nextState,
              `permission_waiting:${runId}:${memberEntry.role}:`,
            );
            if (nextState.captainDedupKeys.length !== beforeLen) {
              clearedAttentionState = true;
            }
            const currentMember = nextState.members[memberEntry.role];
            if (currentMember && currentMember.state === "attention") {
              const activeLease = currentMember.activeAttemptId
                ? nextState.leases[currentMember.activeAttemptId]
                : undefined;
              const nextMemberState =
                activeLease?.status === "waiting_dependency"
                  ? "attention"
                  : activeLease &&
                      (activeLease.status === "active" ||
                        activeLease.status === "stalled")
                    ? "working"
                    : "idle";
              nextState = {
                ...nextState,
                members: {
                  ...nextState.members,
                  [memberEntry.role]: {
                    ...currentMember,
                    state: nextMemberState,
                    lastSeenAt: ev.at,
                  },
                },
                updatedAt: ev.at,
              };
              clearedAttentionState = true;
            }
          }
          if (
            turned.decisions.length > 0 ||
            turned.events.length > 0 ||
            clearedAttentionState
          ) {
            await this.persistAndEmit(nextState, turned.events);
            for (const d of turned.decisions) {
              if (d.action === "escalate_l2_stalled") {
                this.releaseLeaseTier(d.attemptId);
                this.leaseRegistry.unbindByAttempt(runId, d.attemptId, { now: ev.at });
                shouldAdvance = true;
              }
            }
            for (const d of turned.decisions) {
              if (d.action === "send_l1_reminder" && d.message) {
                memberNotes.push({ ref: memberEntry.agentRef, text: d.message });
              } else if (d.action === "escalate_l2_stalled" && d.message) {
                const origLease = nextState.leases[d.attemptId];
                const origTask = nextState.tasks[d.taskId];
                if ((origLease?.stallGraceCount ?? 0) >= 1) {
                  this.stallTriage.recordGraceOutcome(d.attemptId, "escalated_after_ttl");
                }
                captainNotes.push({
                  text: d.message,
                  dedupKey: `l2_stalled:${d.attemptId}`,
                  kind: "l2_stalled",
                  taskId: d.taskId,
                  attemptId: d.attemptId,
                  wakeRequired: true,
                  ...(origLease && origTask
                    ? {
                        phase1Trigger: {
                          task: origTask,
                          lease: origLease,
                          dirtyBytes: 0,
                        },
                      }
                    : {}),
                });
              }
            }
          }
          const latestMember = nextState.members[memberEntry.role];
          if (
            latestMember &&
            latestMember.state !== "retired" &&
            latestMember.pendingDeliveries.length > 0
          ) {
            memberRetryRole = memberEntry.role;
          }
          return;
        }

        if (ev.type === "permission_waiting") {
          const nextState: RunState = {
            ...state,
            members: {
              ...state.members,
              [memberEntry.role]: {
                ...memberEntry,
                state: "attention",
                lastSeenAt: ev.at,
              },
            },
            updatedAt: ev.at,
          };
          await this.persistAndEmit(nextState, []);
          this.logger.info("engine", "permission_waiting", `Role "${memberEntry.role}" waiting for permission: ${ev.reason}`, {
            runId,
            role: memberEntry.role,
            agentId: ev.agentRef.agentId,
            details: { reason: ev.reason },
          });
          captainNotes.push({
            text: `[permission_waiting] Role "${memberEntry.role}" needs attention: ${ev.reason}`,
            dedupKey: `permission_waiting:${runId}:${memberEntry.role}:${memberEntry.activeAttemptId ?? "idle"}:${normalizeDedupSegment(ev.reason)}`,
            kind: "permission_waiting",
            taskId: memberEntry.activeTaskId,
            attemptId: memberEntry.activeAttemptId,
          });
          return;
        }

        if (ev.type === "agent_closed") {
          const hadActiveLease = Boolean(
            memberEntry.activeTaskId && memberEntry.activeAttemptId,
          );
          const hasLiveLeaseRecord = Object.values(state.leases).some(
            (lease) =>
              agentRefEquals(lease.agentRef, ev.agentRef) &&
              (lease.status === "active" ||
                lease.status === "waiting_dependency" ||
                ((lease.status === "stalled" || lease.status === "host_offline") &&
                  state.tasks[lease.taskId]?.activeAttemptId === lease.attemptId)),
          );
          if (
            !hadActiveLease &&
            !hasLiveLeaseRecord &&
            (memberEntry.state === "retired" ||
              this.isAgentIntentionallyArchived(ev.agentRef))
          ) {
            this.logger.debug(
              "engine",
              "agent_closed_expected",
              `Ignoring expected agent_closed for ${memberEntry.state === "retired" ? "retired" : "intentionally archived"} agent "${ev.agentRef.agentId}" (role "${memberEntry.role}")`,
              {
                runId,
                role: memberEntry.role,
                agentId: ev.agentRef.agentId,
              },
            );
            return;
          }
          let nextState: RunState = {
            ...state,
            members: {
              ...state.members,
              [memberEntry.role]: {
                ...memberEntry,
                state: "retired",
                activeTaskId: null,
                activeAttemptId: null,
                lastSeenAt: ev.at,
              },
            },
            updatedAt: ev.at,
          };
          const events: OrchEvent[] = [];
          let revokedAttemptToRelease: string | null = null;
          if (memberEntry.activeTaskId && memberEntry.activeAttemptId) {
            const revoked = revokeActiveLease(
              nextState,
              memberEntry.activeTaskId,
              "agent_closed",
              ev.at,
            );
            if (revoked.ok) {
              nextState = revoked.value.state;
              events.push(...revoked.value.events);
              revokedAttemptToRelease = memberEntry.activeAttemptId;
            }
          }
          await this.persistAndEmit(nextState, events);
          if (revokedAttemptToRelease) {
            this.releaseLeaseTier(revokedAttemptToRelease);
          }
          this.leaseRegistry.revokeByAgent(ev.agentRef, "agent_closed", ev.at);
          this.logger.warn("engine", "agent_closed", `Role "${memberEntry.role}" closed unexpectedly`, {
            runId,
            role: memberEntry.role,
            agentId: ev.agentRef.agentId,
            details: { activeTaskId: memberEntry.activeTaskId, activeAttemptId: memberEntry.activeAttemptId },
          });
          captainNotes.push({
            text: `[agent_closed] Role "${memberEntry.role}" closed unexpectedly.`,
            dedupKey: `agent_closed:${memberEntry.role}:${memberEntry.activeAttemptId ?? ev.at}`,
            kind: "agent_closed",
            taskId: memberEntry.activeTaskId,
            attemptId: memberEntry.activeAttemptId,
            wakeRequired: hadActiveLease,
          });
          return;
        }

        if (ev.type === "provider_error") {
          if (!memberEntry.activeTaskId || !memberEntry.activeAttemptId) return;
          const taskId = memberEntry.activeTaskId;
          const attemptId = memberEntry.activeAttemptId;

          const topology = await this.resolveRunTopology(state).catch(() => null);
          const routes = await this.resolveEffectiveRoutes(state).catch(() => null);
          const resolved =
            topology && routes
              ? resolveTierRoute(topology, routes, memberEntry.tier)
              : null;

          let nextEndpoint: RouteEndpoint | null = null;
          let fallbackSummary = `no fallback available for trigger "${ev.trigger}"`;
          if (resolved?.ok) {
            const triedKey = `${runId}:${taskId}`;
            const tried =
              this.triedModelsByTask.get(triedKey) ?? new Set<string>();
            const currentModel =
              this.fallbackEndpointByTask.get(triedKey)?.model ??
              resolved.value.route.primary.model;
            tried.add(currentModel);
            this.triedModelsByTask.set(triedKey, tried);

            nextEndpoint = selectFallbackEndpoint(
              resolved.value.route,
              ev.trigger,
              tried,
            );
            if (nextEndpoint) {
              tried.add(nextEndpoint.model);
              this.fallbackEndpointByTask.set(triedKey, nextEndpoint);
              archiveFailedRef = memberEntry.agentRef;
              fallbackSummary = `scheduled retry via fallback ${nextEndpoint.provider}/${nextEndpoint.model}`;
              shouldAdvance = true;
            }
          }

          const revoked = revokeActiveLease(
            state,
            taskId,
            `provider_error:${ev.trigger}`,
            ev.at,
          );
          if (revoked.ok) {
            let nextState = revoked.value.state;
            const events: OrchEvent[] = [...revoked.value.events];

            // AUD-29: when no fallback exists, escalate the task instead of
            // retrying the same broken model every 60s sweep.
            if (!nextEndpoint) {
              const failedTask = nextState.tasks[taskId];
              if (
                failedTask &&
                failedTask.status !== "done" &&
                failedTask.status !== "cancelled" &&
                failedTask.status !== "failed"
              ) {
                const escSeq = nextState.eventSeq + 1;
                const escReason = `provider_error:${ev.trigger} (no fallback available): ${ev.message}`;
                nextState = {
                  ...nextState,
                  tasks: {
                    ...nextState.tasks,
                    [taskId]: {
                      ...failedTask,
                      status: "escalated",
                      updatedAt: ev.at,
                    },
                  },
                  eventSeq: escSeq,
                  updatedAt: ev.at,
                };
                events.push({
                  seq: escSeq,
                  runId,
                  at: ev.at,
                  type: "task.escalated",
                  taskId,
                  reason: escReason,
                });
              }
              this.clearFallbackState(runId, taskId);
              fallbackSummary += "; task escalated to halt retry loop";
            }

            await this.persistAndEmit(nextState, events);
            this.releaseLeaseTier(attemptId);
            this.leaseRegistry.revokeByAgent(
              memberEntry.agentRef,
              `provider_error:${ev.trigger}`,
              ev.at,
            );
            this.logger.warn("engine", "provider_error", `Role "${memberEntry.role}" hit ${ev.trigger} on task "${taskId}"`, {
              runId,
              taskId,
              role: memberEntry.role,
              agentId: ev.agentRef.agentId,
              details: { attemptId, trigger: ev.trigger, message: ev.message, fallback: Boolean(nextEndpoint), fallbackSummary },
            });
            captainNotes.push({
              text: `[provider_error] Role "${memberEntry.role}" hit ${ev.trigger} on task "${taskId}" (${ev.message}); ${fallbackSummary}.`,
              dedupKey: `provider_error:${attemptId}:${ev.trigger}`,
              kind: "provider_error",
              taskId,
              attemptId,
            });
          }
        }
      });

      if (matchedCaptain) {
        if (captainCancelTimer) {
          this.captainOutbox.onCaptainTurnCanceled(runId, ev.at);
        } else if (captainClearTurnInProgress) {
          this.captainOutbox.clearTurnInProgress(runId, {
            cancelTimers: captainClearCancelTimers,
          });
        }
        if (captainShouldFlush) {
          await this.captainOutbox.onCaptainTurnFinished(runId, ev.at);
        }
        continue;
      }

      for (const note of memberNotes) {
        await this.deps.driver
          .sendMessage(note.ref, note.text, {
            queueIfBusy: true,
            busyBehavior: "steer",
            ...(note.sourceAgentId ? { sourceAgentId: note.sourceAgentId } : {}),
          })
          .catch(() => false);
      }
      for (const note of captainNotes) {
        let finalText = note.text;
        if (note.phase1Trigger) {
          const attachedCard = await this.stallTriage.triggerPhase1Annotation({
            runId,
            task: note.phase1Trigger.task,
            lease: note.phase1Trigger.lease,
            dirtyBytes: note.phase1Trigger.dirtyBytes,
            now: ev.at,
          });
          if (attachedCard) {
            finalText = this.stallTriage.mergeL2Appendix(note.text, attachedCard);
          }
        }
        await this.notifyCaptain(runId, finalText, note.dedupKey, {
          kind: note.kind,
          taskId: note.taskId ?? null,
          attemptId: note.attemptId ?? null,
          ...(note.wakeRequired !== undefined
            ? { wakeRequired: note.wakeRequired }
            : {}),
        });
      }
      if (memberRetryRole) {
        await this.retryMemberPendingDeliveries(runId, memberRetryRole);
      }
      if (archiveFailedRef) {
        this.markAgentIntentionallyArchived(archiveFailedRef);
        await this.deps.driver.archiveAgent(archiveFailedRef).catch(() => undefined);
      }
      if (shouldAdvance) {
        await this.advanceRun(runId);
      }
      if (matched) return;
    }
  }

  async handleCaptainTool(
    name: string,
    input: unknown,
    callerRef: AgentRef,
    opts?: { allowPiggyback?: boolean; suppressSelfEcho?: boolean },
  ): Promise<ToolCallResult> {
    const allowPiggyback = opts?.allowPiggyback === true;
    const suppressSelfEcho = opts?.suppressSelfEcho ?? allowPiggyback;
    const result = await routeCaptainTool(this, name, input, callerRef, {
      suppressSelfEcho,
    });
    const runId =
      typeof input === "object" &&
      input !== null &&
      typeof (input as Record<string, unknown>).runId === "string"
        ? ((input as Record<string, unknown>).runId as string)
        : null;
    const isClosingRun =
      name === "orch_run" &&
      typeof input === "object" &&
      input !== null &&
      (input as Record<string, unknown>).action === "close";

    if (isClosingRun && runId && !result.isError) {
      const closed = await this.deps.store.loadSnapshot(runId);
      if (closed) {
        for (const attemptId of Object.keys(closed.leases)) {
          this.stallTriage.clearAttemptState(attemptId);
        }
      }
    }

    if (allowPiggyback && runId && !isClosingRun && !result.isError) {
      const state = await this.deps.store.loadSnapshot(runId);
      if (state && agentRefEquals(state.captainRef, callerRef)) {
        const piggyback = await this.captainOutbox.onCaptainToolReturn(
          runId,
          this.now(),
        );
        if (piggyback) {
          if (result.data) {
            const nextData = {
              ...result.data,
              piggybackInbox: piggyback.xml,
              piggybackBatchId: piggyback.batchId,
              piggybackCount: piggyback.count,
            };
            return {
              ...result,
              data: nextData,
              text: JSON.stringify(nextData),
            };
          }
          return {
            ...result,
            text: `${result.text}\n\n${piggyback.xml}`,
          };
        }
      }
    }
    return result;
  }

  async handleMemberTool(
    name: string,
    input: unknown,
    callerRef: AgentRef,
  ): Promise<ToolCallResult> {
    return await routeMemberTool(this, name, input, callerRef);
  }

  subscribe(runId: string, listener: (ev: OrchEvent) => void): () => void {
    let set = this.listeners.get(runId);
    if (!set) {
      set = new Set();
      this.listeners.set(runId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(runId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(runId);
      }
    };
  }
}
