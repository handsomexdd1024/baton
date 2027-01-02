import { randomBytes, randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import {
  MODE_POLICY_TABLE,
  REVIEW_QUORUM_TRAILING_WINDOW_MS,
  applyReviewVerdict,
  clearCaptainDedupPrefix,
  confirmBriefAndKickoff,
  createConcurrencyTracker,
  deriveRunDisplayName,
  enqueueCaptainOutbox,
  evaluateLayer1TelemetryFunnel,
  evaluateSweepTick,
  evaluateTurnFinished,
  finalizeNonTerminalLeases,
  findExpiredTrailingReviewQuorums,
  hasRunnableOrInFlightMerge,
  isLegacyUnboundedEnabledRoles,
  isLiveLease,
  isMergeQueueEntryReady,
  isNonTerminalLeaseStatus,
  markLeaseHostOffline,
  migrateLegacyOrchestratorDirs,
  noopLogger,
  buildRunRoleSkillMask,
  normalizeCustomDisplayName,
  reconcileColdBoot,
  recordCommLog,
  resetInflightCaptainOutbox,
  resolveHardZeroOutputWallMs,
  resolveAllowedReviewRoles,
  resolveFinalReviewQuorum,
  resolveLaunchEnabledRoles,
  resolveRunReviewPolicy,
  restoreHostOnline,
  revokeActiveLease,
  setCaptainWakePaused,
  setRunGate,
  type CaptainOutboxPolicy,
  type ConcurrencyTracker,
  FsStore,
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
  formatAgentRef,
  isTerminalRunStatus,
  resolveEffectiveReviewPolicy,
  resolveStallAlertsEnabled,
  validateReviewPolicyForTopology,
  type AgentRef,
  type AttemptLease,
  type CaptainOutboxSource,
  type CommKind,
  type HumanGate,
  type MergeStrategy,
  type MergeQueueEntry,
  type OrchEvent,
  type PromptLanguage,
  type ReviewPolicy,
  type RunMode,
  type RunOverlay,
  type RunState,
  type TaskContract,
  type TeamTopology,
  type ToolCallResult,
  type WorkspaceRoleSkills,
  type WorkspaceTeamConfig,
} from "@baton/protocol";
import { captureRunBaseSnapshot } from "./run-baseline.js";
import {
  evaluateFinalReviewGate,
  finalReviewScopeForMode,
  hasSliceTasksRequiringFinalReview,
  type FinalReviewBlocker,
  type FinalReviewBlockerReason,
} from "./run-review.js";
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
import {
  DEFAULT_SHARED_NOTE_MAX_BYTES,
  normalizeMcpHostSettings,
  resolveCaptainKeepaliveIntervalsMs,
  type McpHostSettings,
} from "./mcp-settings.js";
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
  finalReviewBlocker?: FinalReviewBlocker | null,
): { message: string; dedupKey: string } | null {
  if (state.status !== "active") return null;
  const tasks = Object.values(state.tasks);
  if (tasks.length === 0) return null;
  if (tasks.some((t) => !TERMINAL_TASK_STATUSES.has(t.status))) return null;
  if (hasRunnableOrInFlightMerge(state)) return null;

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
  const blockedQueuedMerges = state.mergeQueue.filter(
    (e) => e.status === "queued" && !isMergeQueueEntryReady(state, e),
  );
  const mergeHintParts: string[] = [];
  if (badMerges.length > 0) {
    mergeHintParts.push(
      ` Unresolved merge entries: ${badMerges.map((e) => `${e.id}(${e.status})`).join(", ")}.`,
    );
  }
  if (blockedQueuedMerges.length > 0) {
    mergeHintParts.push(
      ` Blocked queued merge entries: ${blockedQueuedMerges.map((e) => `${e.id}(task=${e.taskId}, mergeAfter=[${(e.mergeAfter ?? []).join(",")}])`).join(", ")}.`,
    );
  }
  let dedupSuffix = "";
  const keepAliveHint =
    " Keep the run active and reuse current team members by default (do not call orch_run(close) unless the user explicitly requests disbanding or rebuilding the team).";
  let mergeHint: string;
  if (mergeHintParts.length > 0) {
    mergeHint = mergeHintParts.join("");
  } else if (finalReviewBlocker) {
    const d = finalReviewBlocker.details;
    const reason = typeof d.reason === "string" ? d.reason : "final_review_required";
    const scope =
      d.scope === "run" || d.scope === "delivery"
        ? d.scope
        : (finalReviewScopeForMode(state.mode) ?? "delivery");
    const quorum = typeof d.quorum === "number" ? d.quorum : 1;
    const passedCount = typeof d.passedCount === "number" ? d.passedCount : 0;
    const remainingCount =
      typeof d.remainingCount === "number"
        ? d.remainingCount
        : Math.max(1, quorum - passedCount);
    const allowedRoles = Array.isArray(d.allowedRoles)
      ? d.allowedRoles.filter((r): r is string => typeof r === "string")
      : [];
    const rolesText = allowedRoles.length > 0 ? allowedRoles.join(", ") : "reviewer";
    const targetHead =
      typeof d.targetHead === "string" ? d.targetHead : "none";
    const actionLabel =
      scope === "delivery" ? "calling orch_merge(deliver)" : "completing the run";
    dedupSuffix = `:final_review_${reason}:${passedCount}/${quorum}:${targetHead}`;
    if (reason === "final_review_target_unavailable") {
      mergeHint = ` Merge queue is clean, but final review target is unavailable (${finalReviewBlocker.message}).${keepAliveHint}`;
    } else {
      mergeHint =
        ` Merge queue is clean, but ${scope} final review gate is still pending (${passedCount}/${quorum} passed, allowedRoles=[${rolesText}]).` +
        ` Dispatch ${remainingCount} review task(s) with kind="review", reviewScope="${scope}", and role in [${rolesText}] before ${actionLabel}.` +
        keepAliveHint;
    }
  } else {
    mergeHint = ` Merge queue is clean and ready for delivery.${keepAliveHint}`;
  }

  const message =
    `[all_tasks_terminal] Run "${runId}" reached terminal state for all ${tasks.length} task(s) ` +
    `(done=${doneCount}, escalated=${escalatedCount}, failed=${failedCount}, cancelled=${cancelledCount}).${mergeHint}`;

  return {
    message,
    dedupKey: `all_tasks_terminal:${signature}${dedupSuffix}`,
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
        message: `[review_verdict] Review "${ev.taskId}" submitted verdict "${ev.verdict}" for ${ev.reviewedTaskId ? `task "${ev.reviewedTaskId}"` : `${ev.reviewScope ?? "task"} target "${ev.reviewTargetHead ?? ev.taskId}"`}.`,
        dedupKey: `review.verdict:${ev.taskId}:${ev.reviewedTaskId ?? ev.reviewTargetHead ?? ev.taskId}:${ev.verdict}`,
        checkTerminal:
          (ev.reviewedTaskId !== undefined ||
            ev.reviewScope === "run" ||
            ev.reviewScope === "delivery") &&
          ev.verdict === "pass",
        taskId: ev.reviewedTaskId ?? null,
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
  /** Host-scoped MCP advertisement settings supplied by the daemon/plugin. */
  getMcpSettings?: () => McpHostSettings | Promise<McpHostSettings>;
  resolveWorkspaceTeam?: (workspaceId: string) => Promise<WorkspaceTeamConfig | null>;
  /**
   * Optional workspace-level per-role skill mount resolver used by
   * `createRun` when `input.workspaceRoleSkills` is not explicitly supplied.
   */
  resolveWorkspaceRoleSkills?: (params: {
    workspaceId?: string;
    repoRoot: string;
    teamId: string;
  }) => Promise<WorkspaceRoleSkills | undefined> | WorkspaceRoleSkills | undefined;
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
  reviewPolicy?: ReviewPolicy;
  integrationSmokeCommands?: string[];
  enabledRoles?: string[];
  roleSkillMask?: RunState["roleSkillMask"];
  /**
   * Optional workspace-level additive per-role skill mounts merged (union,
   * `"*"` absorbing) into the frozen Run role-skill mask at creation.
   */
  workspaceRoleSkills?: WorkspaceRoleSkills;
  testAuthorExempt?: boolean;
}

const WRITABLE_ZERO_BYTE_TASK_KINDS: ReadonlySet<TaskContract["kind"]> = new Set([
  "implementation",
  "repair",
  "integration",
  "skeleton",
  "custom",
]);

/** Per-run role-family concurrency slot key: isolates runs sharing one engine. */
export function formatRoleConcurrencyKey(
  runId: string,
  roleFamily: string,
): string {
  return `${runId}:${roleFamily}`;
}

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
  private readonly leaseRoleMap = new Map<string, string>();
  private readonly leaseBaselineDirty = new Map<string, Record<string, string>>();
  private readonly intentionallyArchivedAgents = new Set<string>();
  private readonly pendingEventNotifications = new Set<Promise<void>>();
  private readonly advanceInFlight = new Map<string, Promise<void>>();
  private readonly advanceQueued = new Set<string>();
  private readonly abortBarriers = new Map<string, Set<Promise<void>>>();
  private unsubscribeDriver: (() => void) | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private sweepInFlight: Promise<void> | null = null;
  private started = false;
  private startPromise: Promise<void> | null = null;
  private sharedNoteMaxBytes: number = DEFAULT_SHARED_NOTE_MAX_BYTES;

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

  async resolveMcpHostSettings(): Promise<McpHostSettings> {
    if (!this.deps.getMcpSettings) return normalizeMcpHostSettings(undefined);
    try {
      return normalizeMcpHostSettings(await this.deps.getMcpSettings());
    } catch {
      return normalizeMcpHostSettings(undefined);
    }
  }

  getSharedNoteMaxBytes(): number {
    return this.sharedNoteMaxBytes;
  }

  /**
   * Applies host runtime settings (dynamic shared-note size cap and Captain
   * keepalive intervals) to the live engine without restarting it.
   */
  applyRuntimeSettings(settings: McpHostSettings): void {
    const normalized = normalizeMcpHostSettings(settings);
    this.sharedNoteMaxBytes = normalized.sharedNoteMaxBytes;
    this.captainOutbox.updateKeepaliveIntervals(
      resolveCaptainKeepaliveIntervalsMs(normalized.captainKeepaliveIntervalSec),
    );
  }

  isStarted(): boolean {
    return this.started;
  }

  registerLeaseRole(attemptId: string, role: string): void {
    this.leaseRoleMap.set(attemptId, role);
  }

  releaseLeaseRole(attemptId: string): void {
    this.leaseBaselineDirty.delete(attemptId);
    this.stallTriage.clearAttemptState(attemptId, { clearGraceOutcome: false });
    const role = this.leaseRoleMap.get(attemptId);
    if (!role) return;
    this.leaseRoleMap.delete(attemptId);
    this.concurrency.release(role);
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
    const latestState = (await this.deps.store.loadSnapshot(runId)) ?? updatedState;
    if (!latestState || latestState.status !== "active") {
      return {
        ok: true,
        ...(latestState ? { state: latestState } : {}),
        flushed: false,
      };
    }
    this.captainOutbox.resetSendBackoff(runId);
    const flushed = await this.flushCaptainOutbox(runId);
    const latest = (await this.deps.store.loadSnapshot(runId)) ?? latestState;
    return { ok: true, ...(latest ? { state: latest } : {}), flushed };
  }

  /**
   * Trusted human UI confirmation for a run awaiting brief approval.
   * Transitions the run to `active`, clears any `captainWakePaused` latch,
   * enqueues a wake-required readiness notice, flushes `CaptainOutbox`, and
   * advances task dispatch immediately.
   */
  async confirmRunBriefFromUi(
    runId: string,
    options?: { userConfirmation?: string },
  ): Promise<{
    ok: boolean;
    state?: RunState;
    flushed: boolean;
    code?: string;
    message?: string;
    details?: Record<string, unknown>;
  }> {
    let failure: { code: string; message: string; details?: Record<string, unknown> } | null = null;
    let confirmedState: RunState | undefined;
    let shouldNotify = false;

    await this.deps.store.withRunLock(runId, async () => {
      const state = await this.deps.store.loadSnapshot(runId);
      if (!state) {
        failure = { code: "ERR_NOT_FOUND", message: `Run "${runId}" not found` };
        return;
      }
      const ts = this.now();
      const res = confirmBriefAndKickoff(
        state,
        {
          ...(options?.userConfirmation !== undefined
            ? { userConfirmation: options.userConfirmation }
            : {}),
          recentUserMessages: [],
          confirmedByUi: true,
        },
        ts,
      );
      if (!res.ok) {
        failure = {
          code: res.error.code,
          message: res.error.message,
          ...(res.error.details ? { details: res.error.details } : {}),
        };
        return;
      }
      let nextState = res.value.state;
      const events: OrchEvent[] = [...res.value.events];
      if (nextState.captainWakePaused) {
        const wakeRes = setCaptainWakePaused(nextState, false, "brief_confirmed_ui", ts);
        nextState = wakeRes.state;
        events.push(...wakeRes.events);
      }
      if (events.length > 0) {
        await this.persistAndEmit(nextState, events);
      }
      confirmedState = nextState;
      shouldNotify = res.value.events.length > 0 || state.captainWakePaused;
    });

    if (failure) {
      const errInfo = failure as { code: string; message: string; details?: Record<string, unknown> };
      return { ok: false, flushed: false, ...errInfo };
    }

    this.captainOutbox.resetSendBackoff(runId);
    let flushed = false;
    if (shouldNotify && confirmedState) {
      const titleSuffix = confirmedState.brief?.title
        ? ` ("${confirmedState.brief.title}")`
        : "";
      const dedupStamp = confirmedState.brief?.confirmedAt ?? confirmedState.updatedAt;
      await this.notifyCaptain(
        runId,
        `[brief_confirmed] User confirmed the run brief${titleSuffix} in Baton UI. Run "${runId}" is now active — proceed with dispatching tasks immediately.`,
        `brief.confirmed:${runId}:${dedupStamp}`,
        { kind: "brief_confirmed", wakeRequired: true, immediate: true },
      );
      flushed = await this.flushCaptainOutbox(runId);
    } else {
      flushed = await this.flushCaptainOutbox(runId);
    }
    await this.advanceRun(runId);
    const latest = (await this.deps.store.loadSnapshot(runId)) ?? confirmedState;
    return { ok: true, ...(latest ? { state: latest } : {}), flushed };
  }

  /**
   * Trusted human UI action to switch `gateMode` on an active/draft/awaiting_brief run.
   * When switching to `auto` while awaiting human confirmation, automatically
   * releases the confirmation gate, clears `captainWakePaused`, wakes Captain via
   * `CaptainOutbox`, and advances ready task dispatch.
   */
  async setRunGateFromUi(
    runId: string,
    gate: HumanGate,
    options?: { reason?: string },
  ): Promise<{
    ok: boolean;
    state?: RunState;
    releasedGate: boolean;
    flushed: boolean;
    code?: string;
    message?: string;
    details?: Record<string, unknown>;
  }> {
    let failure: { code: string; message: string; details?: Record<string, unknown> } | null = null;
    let updatedState: RunState | undefined;
    let releasedGate = false;
    let previousGate: HumanGate | null = null;
    let changed = false;

    await this.deps.store.withRunLock(runId, async () => {
      const state = await this.deps.store.loadSnapshot(runId);
      if (!state) {
        failure = { code: "ERR_NOT_FOUND", message: `Run "${runId}" not found` };
        return;
      }
      previousGate = state.gate;
      const ts = this.now();
      const res = setRunGate(state, gate, ts, options);
      if (!res.ok) {
        failure = {
          code: res.error.code,
          message: res.error.message,
          ...(res.error.details ? { details: res.error.details } : {}),
        };
        return;
      }
      let nextState = res.value.state;
      const events: OrchEvent[] = [...res.value.events];
      releasedGate = res.value.releasedGate;
      if ((releasedGate || gate === "auto") && nextState.captainWakePaused) {
        const wakeRes = setCaptainWakePaused(nextState, false, "gate_switched_to_auto", ts);
        nextState = wakeRes.state;
        events.push(...wakeRes.events);
      }
      if (events.length > 0) {
        await this.persistAndEmit(nextState, events);
        changed = true;
      }
      updatedState = nextState;
    });

    if (failure) {
      const errInfo = failure as { code: string; message: string; details?: Record<string, unknown> };
      return { ok: false, releasedGate: false, flushed: false, ...errInfo };
    }

    let flushed = false;
    if (releasedGate || (changed && gate === "auto")) {
      this.captainOutbox.resetSendBackoff(runId);
      const stamp = updatedState?.updatedAt ?? this.now();
      const msg = releasedGate
        ? `[gate_changed] User switched gate mode for run "${runId}" from "${previousGate ?? "brief-confirm"}" to "${gate}". Pending human confirmation gate has been released and run "${runId}" is now active — proceed with dispatching tasks immediately.`
        : `[gate_changed] User switched gate mode for run "${runId}" from "${previousGate ?? "brief-confirm"}" to "${gate}". Routine confirmation gates are now automatic.`;
      await this.notifyCaptain(
        runId,
        msg,
        `run.gate_changed:${runId}:${gate}:${stamp}`,
        { kind: "gate_changed", wakeRequired: true, immediate: true },
      );
      flushed = await this.flushCaptainOutbox(runId);
      await this.advanceRun(runId);
    }
    const latest = (await this.deps.store.loadSnapshot(runId)) ?? updatedState;
    return { ok: true, ...(latest ? { state: latest } : {}), releasedGate, flushed };
  }

  /**
   * Normal completion / delivery exit (STRICT BUSINESS GATE).
   * Enforces: all tasks terminal (done/cancelled), MergeQueue drained, and active ReviewPolicy gate passed.
   * Used by Captain `orch_run(complete)` and UI "Deliver & Complete". Never accepts a force bypass.
   */
  async completeRun(
    runId: string,
    options?: { reason?: string },
  ): Promise<{
    ok: boolean;
    state?: RunState;
    code?: string;
    message?: string;
    hint?: string;
    nextSteps?: string[];
    details?: Record<string, unknown>;
    revokedLeases?: number;
    pendingOutboxCount?: number;
  }> {
    let failure: {
      code: string;
      message: string;
      hint?: string;
      nextSteps?: string[];
      details?: Record<string, unknown>;
    } | null = null;
    let completedState: RunState | undefined;
    let closedReason = "";
    let revokedLeaseIds: string[] = [];
    let attemptIdsToClear: string[] = [];
    let pendingOutboxCount = 0;
    const toArchive = new Map<string, AgentRef>();

    await this.deps.store.withRunLock(runId, async () => {
      toArchive.clear();
      revokedLeaseIds = [];
      attemptIdsToClear = [];
      const state = await this.deps.store.loadSnapshot(runId);
      if (!state) {
        failure = { code: "ERR_NOT_FOUND", message: `Run "${runId}" not found` };
        return;
      }
      if (isTerminalRunStatus(state.status)) {
        failure = {
          code: "ERR_INVALID_STATE",
          message: `Run "${state.runId}" is already closed`,
        };
        return;
      }

      const unfinishedTasks = Object.values(state.tasks).filter(
        (task) => task.status !== "done" && task.status !== "cancelled",
      );
      if (unfinishedTasks.length > 0) {
        failure = {
          code: "ERR_REVIEW_GATE_PENDING",
          message: `Cannot complete run "${state.runId}" while ${unfinishedTasks.length} task(s) are unfinished`,
          hint: "Complete or cancel all unfinished tasks before completing the run.",
          nextSteps: [
            `Unfinished tasks: ${unfinishedTasks.map((t) => `${t.id}(${t.status})`).join(", ")}.`,
            "Finish or cancel remaining tasks, then retry orch_run(action=\"complete\").",
          ],
          details: {
            reason: "tasks_incomplete",
            taskIds: unfinishedTasks.map((t) => t.id),
          },
        };
        return;
      }

      const activeMergeEntries = state.mergeQueue.filter(
        (entry) => entry.status !== "merged" && entry.status !== "aborted",
      );
      if (activeMergeEntries.length > 0) {
        failure = {
          code: "ERR_REVIEW_GATE_PENDING",
          message: `Cannot complete run "${state.runId}" while MergeQueue has ${activeMergeEntries.length} unmerged entry(s)`,
          hint: "Drain or resolve all MergeQueue entries before completing the run.",
          nextSteps: [
            `Unmerged entries: ${activeMergeEntries.map((e) => `${e.id}(${e.status})`).join(", ")}.`,
            "Resolve conflicts or wait for MergeQueue to finish, then retry.",
          ],
          details: {
            reason: "merge_queue_not_empty",
            entryIds: activeMergeEntries.map((e) => e.id),
          },
        };
        return;
      }

      const reviewScope = finalReviewScopeForMode(state.mode);
      if (reviewScope) {
        const blocker = await evaluateFinalReviewGate(
          this.deps.verifier,
          state,
          reviewScope,
        );
        if (blocker) {
          failure = {
            code: blocker.code,
            message: blocker.message,
            hint: blocker.hint,
            nextSteps: blocker.nextSteps,
            details: blocker.details,
          };
          return;
        }
      }

      const reason = options?.reason?.trim() || "completed";
      const ts = this.now();
      const finalized = finalizeNonTerminalLeases(
        state,
        { reason: `run_completed:${reason}`, target: "revoked", retireMembers: true },
        ts,
      );
      for (const leaseId of finalized.leaseIds) {
        revokedLeaseIds.push(leaseId);
        const lease = state.leases[leaseId];
        if (lease) toArchive.set(formatAgentRef(lease.agentRef), lease.agentRef);
      }
      for (const member of Object.values(state.members)) {
        if (member.state !== "retired") {
          toArchive.set(formatAgentRef(member.agentRef), member.agentRef);
        }
      }
      attemptIdsToClear = Object.keys(finalized.state.leases);
      pendingOutboxCount = state.captainOutbox.filter(
        (item) => item.status === "pending",
      ).length;

      const closeSeq = finalized.state.eventSeq + 1;
      const closeEvent: OrchEvent = {
        seq: closeSeq,
        runId,
        at: ts,
        type: "run.state_changed",
        from: state.status,
        to: "closed",
        reason,
      };
      const nextState: RunState = {
        ...finalized.state,
        status: "closed",
        closeReason: reason,
        eventSeq: closeSeq,
        updatedAt: ts,
      };
      await this.persistAndEmit(nextState, [...finalized.events, closeEvent]);
      completedState = nextState;
      closedReason = reason;
    });

    if (failure) {
      return { ok: false, ...(failure as object) } as {
        ok: false;
        code: string;
        message: string;
        hint?: string;
        nextSteps?: string[];
        details?: Record<string, unknown>;
      };
    }

    for (const leaseId of revokedLeaseIds) {
      this.releaseLeaseRole(leaseId);
    }
    this.leaseRegistry.revokeRun(runId, `run_completed:${closedReason}`, this.now());
    this.captainOutbox.cancelTimer(runId);
    for (const ref of toArchive.values()) {
      this.leaseRegistry.revokeByAgent(
        ref,
        `run_completed:${closedReason}`,
        this.now(),
      );
      await this.deps.driver.abortAgent(ref).catch(() => undefined);
      await this.deps.driver.archiveAgent(ref).catch(() => undefined);
    }
    for (const attemptId of attemptIdsToClear) {
      this.stallTriage.clearAttemptState(attemptId);
    }

    return {
      ok: true,
      ...(completedState ? { state: completedState } : {}),
      revokedLeases: revokedLeaseIds.length,
      pendingOutboxCount,
    };
  }

  /**
   * Unconditional human termination / close (BYPASSES ALL BUSINESS GATES).
   * Crash-Only state unlock priority: inside the run lock, revokes all active AttemptLeases
   * (incrementing leaseEpoch), cancels CaptainOutbox / keepalive timers, and persists terminal
   * status (`closed` or `aborted`) BEFORE any external abortAgent / archiveAgent / worktree cleanup.
   * Each cleanup step is isolated in its own try/catch so zombie sessions or git errors can NEVER
   * leave a workspace locked.
   */
  async abortOrCloseRun(
    runId: string,
    options?: { reason?: string; force?: boolean; status?: "closed" | "aborted" },
  ): Promise<{
    ok: boolean;
    state?: RunState;
    forced?: boolean;
    warnings?: string[];
    code?: string;
    message?: string;
    details?: Record<string, unknown>;
  }> {
    let failure: {
      code: string;
      message: string;
      details?: Record<string, unknown>;
    } | null = null;
    let closedState: RunState | undefined;
    let closedReason = "";
    const forced = options?.force === true;
    let targetRepoRoot = "";
    let worktreeTaskIds: string[] = [];
    let reviewTaskIds: string[] = [];
    let revokedLeaseIds: string[] = [];
    let attemptIdsToClear: string[] = [];
    const toArchive = new Map<string, AgentRef>();

    await this.deps.store.withRunLock(runId, async () => {
      toArchive.clear();
      revokedLeaseIds = [];
      attemptIdsToClear = [];
      worktreeTaskIds = [];
      reviewTaskIds = [];
      const state = await this.deps.store.loadSnapshot(runId);
      if (!state) {
        failure = { code: "ERR_NOT_FOUND", message: `Run "${runId}" not found` };
        return;
      }
      if (isTerminalRunStatus(state.status)) {
        if (forced) {
          closedState = state;
          closedReason = state.closeReason ?? "already_closed";
          return;
        }
        failure = {
          code: "ERR_INVALID_STATE",
          message: `Run "${state.runId}" is already closed`,
        };
        return;
      }

      const baseReason =
        options?.reason?.trim() || (forced ? "ui_force_close" : "ui_close");
      const targetStatus: "closed" | "aborted" =
        options?.status ?? (forced ? "aborted" : "closed");
      const ts = this.now();

      // 1. Revoke ALL active AttemptLeases (incrementing leaseEpoch) & retire members atomically.
      const finalized = finalizeNonTerminalLeases(
        state,
        { reason: `run_${targetStatus}:${baseReason}`, target: "revoked", retireMembers: true },
        ts,
      );
      for (const leaseId of finalized.leaseIds) {
        revokedLeaseIds.push(leaseId);
        const lease = state.leases[leaseId];
        if (lease) toArchive.set(formatAgentRef(lease.agentRef), lease.agentRef);
      }
      for (const member of Object.values(state.members)) {
        if (member.state !== "retired") {
          toArchive.set(formatAgentRef(member.agentRef), member.agentRef);
        }
      }
      attemptIdsToClear = Object.keys(finalized.state.leases);
      targetRepoRoot = state.repoRoot;
      worktreeTaskIds = Object.values(state.tasks)
        .filter((task) => task.isolation === "worktree")
        .map((task) => task.id);
      reviewTaskIds = Object.values(state.tasks)
        .filter((task) => task.kind === "review")
        .map((task) => task.id);

      // 2. Stop CaptainOutbox / keepalive timers immediately before persisting terminal state.
      this.captainOutbox.cancelTimer(runId);

      // 3. Persist terminal state FIRST so the workspace active-run slot is guaranteed released.
      const closeSeq = finalized.state.eventSeq + 1;
      const closeEvent: OrchEvent = {
        seq: closeSeq,
        runId,
        at: ts,
        type: "run.state_changed",
        from: state.status,
        to: targetStatus,
        reason: baseReason,
      };
      const nextState: RunState = {
        ...finalized.state,
        status: targetStatus,
        closeReason: baseReason,
        closeWarnings: [],
        eventSeq: closeSeq,
        updatedAt: ts,
      };

      await this.persistAndEmit(nextState, [...finalized.events, closeEvent]);
      closedState = nextState;
      closedReason = baseReason;
    });

    if (failure) {
      return { ok: false, ...(failure as object) } as {
        ok: false;
        code: string;
        message: string;
        details?: Record<string, unknown>;
      };
    }

    const warnings: string[] = [];
    for (const leaseId of revokedLeaseIds) {
      try {
        this.releaseLeaseRole(leaseId);
      } catch (error) {
        warnings.push(`releaseLeaseRole(${leaseId}): ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    try {
      this.leaseRegistry.revokeRun(runId, `run_closed:${closedReason}`, this.now());
    } catch (error) {
      warnings.push(`leaseRegistry.revokeRun: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      this.captainOutbox.cancelTimer(runId);
    } catch (error) {
      warnings.push(`captainOutbox.cancelTimer: ${error instanceof Error ? error.message : String(error)}`);
    }
    for (const ref of toArchive.values()) {
      try {
        this.leaseRegistry.revokeByAgent(ref, `run_closed:${closedReason}`, this.now());
      } catch (error) {
        warnings.push(`revokeByAgent(${formatAgentRef(ref)}): ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        await this.deps.driver.abortAgent(ref);
      } catch (error) {
        warnings.push(`abortAgent(${formatAgentRef(ref)}): ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        await this.deps.driver.archiveAgent(ref);
      } catch (error) {
        warnings.push(`archiveAgent(${formatAgentRef(ref)}): ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    for (const attemptId of attemptIdsToClear) {
      try {
        this.stallTriage.clearAttemptState(attemptId);
      } catch (error) {
        warnings.push(`clearAttemptState(${attemptId}): ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (targetRepoRoot && (worktreeTaskIds.length > 0 || reviewTaskIds.length > 0)) {
      const wt = this.worktreesFor(targetRepoRoot);
      for (const taskId of worktreeTaskIds) {
        try {
          await wt.removeTaskWorktree(runId, taskId);
        } catch (error) {
          warnings.push(`removeTaskWorktree(${taskId}): ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      for (const reviewTaskId of reviewTaskIds) {
        try {
          await wt.removeDetachedReviewWorktree(runId, reviewTaskId);
        } catch (error) {
          warnings.push(`removeDetachedReviewWorktree(${reviewTaskId}): ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }

    if (warnings.length > 0 && closedState) {
      try {
        await this.deps.store.withRunLock(runId, async () => {
          const latest = await this.deps.store.loadSnapshot(runId);
          if (!latest) return;
          const patched: RunState = {
            ...latest,
            closeWarnings: [...(latest.closeWarnings ?? []), ...warnings],
            updatedAt: this.now(),
          };
          await this.persistAndEmit(patched, []);
          closedState = patched;
        });
      } catch {
        // Best-effort warning persistence; terminal state is already on disk.
      }
    }

    return {
      ok: true,
      ...(closedState ? { state: closedState } : {}),
      forced,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  /**
   * Trusted human UI action to close/terminate a run unconditionally.
   * Delegates directly to `abortOrCloseRun` so business review gates can never trap the human close button.
   */
  async closeRunFromUi(
    runId: string,
    options?: { reason?: string; force?: boolean; status?: "closed" | "aborted" },
  ): Promise<{
    ok: boolean;
    state?: RunState;
    forced?: boolean;
    warnings?: string[];
    code?: string;
    message?: string;
    details?: Record<string, unknown>;
  }> {
    return await this.abortOrCloseRun(runId, options);
  }

  /**
   * Hot-update the active run's ReviewPolicy (escape hatch during an active run).
   * If lowering quorum (e.g. to 0) or existing passes now satisfy the active gate, immediately
   * wakes Captain to advance completion/delivery; if new allowedRoles were added, notifies Captain
   * so failed/blocked review tasks can be reassigned immediately.
   */
  async setReviewPolicyFromUi(
    runId: string,
    reviewPolicy: ReviewPolicy,
    options?: { reason?: string },
  ): Promise<{
    ok: boolean;
    state?: RunState;
    finalGateReleased: boolean;
    addedAllowedRoles: string[];
    flushed: boolean;
    code?: string;
    message?: string;
    details?: Record<string, unknown>;
  }> {
    let failure: {
      code: string;
      message: string;
      details?: Record<string, unknown>;
    } | null = null;
    let updatedState: RunState | undefined;
    let finalGateReleased = false;
    let addedAllowedRoles: string[] = [];
    let prevPolicy: ReviewPolicy | null = null;
    let nextPolicy: ReviewPolicy | null = null;

    await this.deps.store.withRunLock(runId, async () => {
      const state = await this.deps.store.loadSnapshot(runId);
      if (!state) {
        failure = { code: "ERR_NOT_FOUND", message: `Run "${runId}" not found` };
        return;
      }
      if (isTerminalRunStatus(state.status)) {
        failure = {
          code: "ERR_INVALID_STATE",
          message: `Cannot change review policy for closed run "${state.runId}"`,
          details: { runId: state.runId, status: state.status },
        };
        return;
      }
      const topology = await this.resolveRunTopology(state);
      const roles = topology?.roles ?? [];
      const normalized = resolveEffectiveReviewPolicy(reviewPolicy, roles);
      if (topology) {
        const modesToValidate: Array<"team" | "contract"> =
          state.mode === "team"
            ? ["team"]
            : state.mode === "contract"
              ? ["contract"]
              : [];
        const validationErrors = validateReviewPolicyForTopology(
          normalized,
          topology,
          {
            modes: modesToValidate,
            ...(isLegacyUnboundedEnabledRoles(state)
              ? {}
              : { enabledRolesMask: state.enabledRoles }),
          },
        );
        if (validationErrors.length > 0) {
          const describeIssue = (item: (typeof validationErrors)[number]): string =>
            item.code === "allowed_roles_empty"
              ? `${item.gate} requires at least one allowed review role when quorum=${item.required}`
              : `${item.gate} requires total review concurrency >= ${item.required} in mode "${item.mode}" (available: ${item.available})`;
          failure = {
            code: "ERR_CONTRACT_VIOLATION",
            message: validationErrors.map(describeIssue).join("; "),
            details: {
              runId: state.runId,
              issues: validationErrors,
            },
          };
          return;
        }
      }

      prevPolicy = resolveRunReviewPolicy(state);
      nextPolicy = normalized;

      const scope = finalReviewScopeForMode(state.mode);
      const prevAllowed = scope
        ? new Set(resolveAllowedReviewRoles(state, scope))
        : new Set<string>();
      const prevBlocker = scope
        ? await evaluateFinalReviewGate(this.deps.verifier, state, scope)
        : null;

      const ts = this.now();
      const nextSeq = state.eventSeq + 1;
      const ev: OrchEvent = {
        seq: nextSeq,
        runId,
        at: ts,
        type: "run.review_policy_changed",
        from: prevPolicy,
        to: nextPolicy,
        ...(options?.reason ? { reason: options.reason } : {}),
      };
      const candidateState: RunState = {
        ...state,
        reviewPolicy: nextPolicy,
        eventSeq: nextSeq,
        updatedAt: ts,
      };
      const nextAllowed = scope
        ? resolveAllowedReviewRoles(candidateState, scope)
        : [];
      addedAllowedRoles = nextAllowed.filter((r) => !prevAllowed.has(r));

      const nextBlocker = scope
        ? await evaluateFinalReviewGate(this.deps.verifier, candidateState, scope)
        : null;
      finalGateReleased = prevBlocker !== null && nextBlocker === null;

      await this.persistAndEmit(candidateState, [ev]);
      updatedState = candidateState;
    });

    if (failure !== null) {
      const f = failure as {
        code: string;
        message: string;
        details?: Record<string, unknown>;
      };
      return {
        ok: false,
        finalGateReleased: false,
        addedAllowedRoles: [],
        flushed: false,
        code: f.code,
        message: f.message,
        ...(f.details !== undefined ? { details: f.details } : {}),
      };
    }

    let flushed = false;
    if (updatedState && nextPolicy) {
      this.captainOutbox.resetSendBackoff(runId);
      const stamp = updatedState.updatedAt;
      const activeScope = finalReviewScopeForMode(updatedState.mode);
      const summaryParts: string[] = [
        `[review_policy_changed] User updated ReviewPolicy for run "${runId}".`,
      ];
      if (finalGateReleased) {
        const nextAction =
          updatedState.mode === "contract"
            ? 'orch_merge(action="deliver") / orch_run(action="complete")'
            : 'orch_run(action="complete")';
        summaryParts.push(
          `The active ${activeScope ?? "final"} review gate is now SATISFIED and released — proceed with ${nextAction} immediately.`,
        );
      }
      if (addedAllowedRoles.length > 0) {
        summaryParts.push(
          `Newly authorized review role(s): [${addedAllowedRoles.join(", ")}]. You may reassign any blocked/failed review task to these roles via orch_tasks(action="reassign").`,
        );
      }
      await this.notifyCaptain(
        runId,
        summaryParts.join(" "),
        `run.review_policy_changed:${runId}:${stamp}`,
        { kind: "review_policy_changed", wakeRequired: true, immediate: true },
      );
      flushed = await this.flushCaptainOutbox(runId);
      await this.advanceRun(runId);
    }

    const latest = (await this.deps.store.loadSnapshot(runId)) ?? updatedState;
    return {
      ok: true,
      ...(latest ? { state: latest } : {}),
      finalGateReleased,
      addedAllowedRoles,
      flushed,
    };
  }

  async retryMemberPendingDeliveries(runId: string, role: string): Promise<number> {
    let targetRef: AgentRef | null = null;
    let sourceAgentId = "";
    let candidates: RunState["members"][string]["pendingDeliveries"] = [];

    await this.deps.store.withRunLock(runId, async () => {
      const state = await this.deps.store.loadSnapshot(runId);
      if (!state || isTerminalRunStatus(state.status)) return;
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
        const preCheck = buildAllTasksTerminalNotice(state, runId);
        if (preCheck) {
          const finalReviewBlocker = await this.evaluateTerminalFinalReviewBlocker(state);
          const terminal = buildAllTasksTerminalNotice(state, runId, finalReviewBlocker);
          if (terminal && !state.captainDedupKeys.includes(terminal.dedupKey)) {
            finalMessage = `${finalMessage}\n${terminal.message}`;
            extraDedupKeys.push(terminal.dedupKey);
            wakeRequired = true;
          }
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

  private async evaluateTerminalFinalReviewBlocker(
    state: RunState,
  ): Promise<FinalReviewBlocker | null> {
    const scope = finalReviewScopeForMode(state.mode);
    if (!scope) return null;
    if (!hasSliceTasksRequiringFinalReview(state)) return null;
    if (resolveFinalReviewQuorum(state, scope) === 0) return null;
    const hasMergeIssues = state.mergeQueue.some(
      (e) =>
        e.status === "conflict" ||
        e.status === "smoke_failed" ||
        e.status === "failed" ||
        (e.status === "queued" && !isMergeQueueEntryReady(state, e)),
    );
    if (hasMergeIssues) return null;
    return await evaluateFinalReviewGate(this.deps.verifier, state, scope);
  }

  /**
   * Notifies Captain once when every task in an active run is in a terminal
   * state and no merge queue entries remain `queued` or `merging`.
   */
  async notifyIfAllTasksTerminal(runId: string): Promise<boolean> {
    const state = await this.deps.store.loadSnapshot(runId);
    if (!state) return false;
    const preCheck = buildAllTasksTerminalNotice(state, runId);
    if (!preCheck) return false;
    const finalReviewBlocker = await this.evaluateTerminalFinalReviewBlocker(state);
    const terminal = buildAllTasksTerminalNotice(state, runId, finalReviewBlocker);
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
        this.releaseLeaseRole(leaseId);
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

  /**
   * Fault-isolated legacy `.orchestrator` -> `.baton` migration invoked at
   * engine startup and run/workspace initialization. Active worktree paths from
   * active/paused runs are always passed so live worktrees are never relocated.
   * Any failure is logged and never blocks startup or run creation.
   */
  private async migrateLegacyRepoDirsSafe(repoRoot: string): Promise<void> {
    try {
      const legacyRunsDir = path.resolve(repoRoot, ".orchestrator", "runs");
      const storeBaseDir = path.resolve(this.deps.store.baseDir);
      const runIds = await this.deps.store.listRunIds().catch(() => [] as string[]);
      const activeWorktreePaths = new Set<string>();
      const collectActiveWorktreePaths = async (
        store: Pick<FsStore, "listRunIds" | "loadSnapshot">,
        ids: string[],
      ): Promise<void> => {
        for (const runId of ids) {
          const state = await store.loadSnapshot(runId).catch(() => null);
          if (!state) continue;
          if (state.status !== "active" && state.status !== "paused") continue;
          for (const lease of Object.values(state.leases)) {
            if (!lease.worktreePath) continue;
            if (isLiveLease(state, lease)) {
              activeWorktreePaths.add(lease.worktreePath);
            }
          }
        }
      };
      await collectActiveWorktreePaths(this.deps.store, runIds);
      if (storeBaseDir !== legacyRunsDir) {
        const legacyRunsDirExists = await stat(legacyRunsDir)
          .then((info) => info.isDirectory())
          .catch(() => false);
        if (legacyRunsDirExists) {
          // Fault-tolerant scan of not-yet-migrated legacy runs so their live
          // worktrees are protected before the runs directory is relocated.
          const legacyStore = new FsStore(legacyRunsDir);
          const legacyRunIds = await legacyStore
            .listRunIds()
            .catch(() => [] as string[]);
          await collectActiveWorktreePaths(legacyStore, legacyRunIds);
        }
      }
      if (storeBaseDir === legacyRunsDir && runIds.length > 0) {
        // Never relocate the runs directory out from under an attached legacy store.
        this.logger.debug(
          "engine",
          "legacy_dir_migration_skipped",
          `Skipped legacy dir migration for "${repoRoot}" because the engine store uses the legacy runs directory`,
          { details: { repoRoot, activeWorktreePaths: [...activeWorktreePaths] } },
        );
        return;
      }
      const result = await migrateLegacyOrchestratorDirs({
        repoRoot,
        activeWorktreePaths,
        logger: this.logger,
      });
      if (result.warnings.length > 0 || result.errors.length > 0) {
        this.logger.warn(
          "engine",
          "legacy_dir_migration",
          `Legacy dir migration completed with warnings/errors for "${repoRoot}"`,
          {
            details: {
              migrated: result.migrated,
              warnings: result.warnings,
              errors: result.errors,
            },
          },
        );
      } else if (result.migrated) {
        this.logger.info(
          "engine",
          "legacy_dir_migration",
          `Migrated legacy .orchestrator directories for "${repoRoot}"`,
          { details: { repoRoot } },
        );
      }
    } catch (error) {
      this.logger.warn(
        "engine",
        "legacy_dir_migration_failed",
        `Legacy dir migration failed for "${repoRoot}" (non-fatal): ${
          error instanceof Error ? error.message : String(error)
        }`,
        { details: { repoRoot } },
      );
    }
  }

  start(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    if (this.started) return Promise.resolve();
    const promise = this.runStart().finally(() => {
      if (this.startPromise === promise) {
        this.startPromise = null;
      }
    });
    this.startPromise = promise;
    return promise;
  }

  private async runStart(): Promise<void> {
    this.started = true;
    this.stallTriage.reset();
    this.logger.info("engine", "start", `Engine starting (bootId=${this.bootId})`, {
      details: { bootId: this.bootId, sweepIntervalMs: this.deps.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS },
    });

    if (this.deps.worktrees?.repoRoot) {
      await this.migrateLegacyRepoDirsSafe(this.deps.worktrees.repoRoot);
    }
    const runIds = await this.deps.store.listRunIds();
    const ts = this.now();
    for (const runId of runIds) {
      let coldBootInfo: {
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
            // Cold-boot pause must not wake Captain: persist state/events and
            // sync the outbox, but leave wake-up to explicit resume.
            this.captainOutbox.syncRunState(nextState, ts);
            coldBootInfo = {
              interruptedLeaseIds: reconciled.interruptedLeaseIds,
              resetMergingIds,
            };
          } else if (resetMergingIds.length > 0) {
            this.captainOutbox.syncRunState(nextState, ts);
            if (nextState.status === "active" && !nextState.captainWakePaused) {
              mergeRecoveryInfo = {
                captainRef: nextState.captainRef,
                resetMergingIds,
              };
            }
          }
        } else {
          this.captainOutbox.syncRunState(nextState, ts);
        }
      });

      if (coldBootInfo) {
        const info = coldBootInfo as {
          interruptedLeaseIds: string[];
          resetMergingIds: string[];
        };
        const mergingNote =
          info.resetMergingIds.length > 0
            ? `; reset stuck merging entries to queued: ${info.resetMergingIds.join(", ")}`
            : "";
        this.logger.warn(
          "engine",
          "cold_boot_paused",
          `Run "${runId}" paused during cold-boot recovery (interrupted lease(s): ${
            info.interruptedLeaseIds.length === 0
              ? "none"
              : info.interruptedLeaseIds.join(", ")
          }${mergingNote}); Captain wake suppressed until explicit resume`,
          {
            runId,
            details: {
              interruptedLeaseIds: info.interruptedLeaseIds,
              resetMergingIds: info.resetMergingIds,
            },
          },
        );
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

    if (!this.started) return;
    if (this.deps.getMcpSettings) {
      this.applyRuntimeSettings(await this.resolveMcpHostSettings());
      if (!this.started) return;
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
    this.started = false;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.unsubscribeDriver) {
      this.unsubscribeDriver();
      this.unsubscribeDriver = null;
    }
    this.advanceQueued.clear();
    const pendingStart = this.startPromise;
    const outboxDispose = this.captainOutbox.dispose();
    await Promise.allSettled([
      ...(pendingStart ? [pendingStart] : []),
      ...(this.sweepInFlight ? [this.sweepInFlight] : []),
      ...this.advanceInFlight.values(),
      ...this.pendingEventNotifications,
      this.stallTriage.dispose(),
      outboxDispose,
    ]);
    this.started = false;
    this.pendingEventNotifications.clear();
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

  async createRun(input: CreateRunInput): Promise<RunState> {
    const ts = this.now();
    const runId = input.runId ?? `run-${ts}-${randomBytes(3).toString("hex")}`;
    const wt = this.worktreesFor(input.repoRoot);
    await this.migrateLegacyRepoDirsSafe(input.repoRoot);
    const baseBranch = await this.resolveDefaultBaseBranch(wt, input.baseBranch);
    const effectiveMode = input.mode ?? input.teamTopology?.defaultMode ?? "team";
    const modePolicy = MODE_POLICY_TABLE[effectiveMode];
    const effectiveGate =
      modePolicy.lockedGate ??
      input.gate ??
      input.teamTopology?.defaultGate ??
      modePolicy.defaultGate;
    const effectiveStatus =
      modePolicy.skipBriefAndKickoff || effectiveGate === "auto"
        ? "active"
        : "draft";
    // Only L3 (allowMergeQueue === true) eagerly initializes orch/<runId>/main;
    // L1/L2 stay in-place on the user's working branch without creating a git branch.
    // Keep the schema-required placeholder string because RunStateSchema.integrationBranch
    // in @baton/protocol is currently z.string().min(1) (outside Wave 1B scope).
    const integration = modePolicy.allowMergeQueue
      ? await wt.ensureIntegrationBranch(runId, baseBranch)
      : null;
    const integrationBranch = integration?.branchName ?? `orch/${runId}/main`;
    let mergeStrategy = input.mergeStrategy ?? input.teamTopology?.mergeStrategy;
    let resolvedTopology = input.teamTopology;
    if (resolvedTopology === undefined) {
      try {
        const teams = await this.deps.loadTeams(input.repoRoot);
        resolvedTopology = teams[input.teamName];
      } catch {
        // Teams may be supplied lazily by a remote workspace binding.
      }
    }
    if (mergeStrategy === undefined) {
      mergeStrategy = resolvedTopology?.mergeStrategy;
    }
    if (resolvedTopology === undefined) {
      throw new Error(
        `ERR_NOT_FOUND: Team topology "${input.teamName}" not found; configure a flat team with roles and create a new run`,
      );
    }
    const resolvedRolesResult = resolveLaunchEnabledRoles(
      resolvedTopology,
      effectiveMode,
      input.enabledRoles,
    );
    if (!resolvedRolesResult.ok) {
      throw new Error(
        `${resolvedRolesResult.error.code}: ${resolvedRolesResult.error.message}`,
      );
    }
    const enabledRoles = resolvedRolesResult.value;
    let effectiveWorkspaceRoleSkills = input.workspaceRoleSkills;
    if (
      effectiveWorkspaceRoleSkills === undefined &&
      this.deps.resolveWorkspaceRoleSkills !== undefined
    ) {
      try {
        const resolved = await this.deps.resolveWorkspaceRoleSkills({
          ...(input.captainRef.workspaceId !== undefined
            ? { workspaceId: input.captainRef.workspaceId }
            : {}),
          repoRoot: input.repoRoot,
          teamId: input.teamName,
        });
        if (resolved !== undefined) effectiveWorkspaceRoleSkills = resolved;
      } catch {
        // Workspace binding may be unavailable (e.g. remote workspace not yet
        // synced); fall back to team-declared skill lists only.
      }
    }
    // Flatten Captain skills for the locked Run mode, union workspace mounts
    // across every team role and Captain, then freeze the deterministic mask.
    const roleSkillMask = buildRunRoleSkillMask({
      mask: input.roleSkillMask,
      topology: resolvedTopology,
      mode: effectiveMode,
      workspaceRoleSkills: effectiveWorkspaceRoleSkills,
    });
    const runBase = effectiveMode === "team"
      ? await captureRunBaseSnapshot({ git: wt.git, repoRoot: input.repoRoot, runId })
      : { head: null, snapshotCommit: null, dirty: {} };

    const effectiveLanguage =
      input.language ??
      resolvedTopology.language ??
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

    const effectiveReviewPolicy = resolveEffectiveReviewPolicy(
      input.reviewPolicy ?? resolvedTopology.reviewPolicy,
      resolvedTopology.roles,
    );
    const activeReviewModes: Array<"team" | "contract"> =
      effectiveMode === "team"
        ? ["team"]
        : effectiveMode === "contract"
          ? ["contract"]
          : [];
    if (activeReviewModes.length > 0 && input.reviewPolicy !== undefined) {
        const policyIssues = validateReviewPolicyForTopology(
          effectiveReviewPolicy,
          resolvedTopology,
          {
            modes: activeReviewModes,
            enabledRolesMask: enabledRoles,
          },
        );
        if (policyIssues.length > 0) {
          const describeIssue = (item: (typeof policyIssues)[number]): string =>
            item.code === "allowed_roles_empty"
              ? `${item.gate} requires at least one allowed review role when quorum=${item.required}`
              : `${item.gate} requires total review concurrency >= ${item.required} in mode "${item.mode}" (available: ${item.available})`;
          throw new Error(
            `ERR_CONTRACT_VIOLATION: Invalid reviewPolicy for run (${effectiveMode}): ${policyIssues.map(describeIssue).join("; ")}`,
          );
        }
    }

    const state: RunState = {
      runId,
      bootId: this.bootId,
      repoRoot: input.repoRoot,
      baseBranch,
      integrationBranch,
      teamName: input.teamName,
      displayName: effectiveDisplayName,
      customDisplayName,
      // The resolved flat topology snapshot and bounded role mask freeze at creation.
      teamTopology: resolvedTopology,
      mode: effectiveMode,
      modeLocked: true,
      enabledRoles,
      enabledRolesBounded: true,
      roleSkillMask,
      reviewPolicy: effectiveReviewPolicy,
      ...(input.testAuthorExempt !== undefined
        ? { testAuthorExempt: input.testAuthorExempt }
        : {}),
      ...((runBase.head ?? integration?.baseCommit) !== null &&
      (runBase.head ?? integration?.baseCommit) !== undefined
        ? { runBaseHead: runBase.head ?? integration!.baseCommit }
        : {}),
      ...(runBase.snapshotCommit !== null
        ? { runBaseSnapshotCommit: runBase.snapshotCommit }
        : {}),
      runBaseDirty: runBase.dirty,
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

      const triageConfig = this.stallTriage.resolveConfig(snapshot.runOverlay);
      const stallAlertsActive = resolveStallAlertsEnabled(
        snapshot.mode,
        snapshot.teamTopology?.stallAlertsEnabled,
      );

      const hasTelemetryDriver =
        typeof this.deps.driver.readRecentActivities === "function" ||
        typeof this.deps.driver.getAgentContextTokens === "function";
      const telemetryByAttempt = new Map<string, LeaseTelemetrySample>();

      if (stallAlertsActive) {
        for (const lease of Object.values(snapshot.leases)) {
        if (lease.status !== "active") continue;
        // Members blocked on permission approval (attention) are not stalled:
        // skip telemetry + dirtyBytes stall checks entirely while attention holds.
        if (snapshot.members[lease.role]?.state === "attention") continue;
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

          // Sweep member-state reconciliation: a member still marked working with
          // no live (active/waiting_dependency) lease drifted from a terminal lease;
          // reset it to idle even when stall alerts are disabled for this mode/team.
          let reconciledBeforeGate = false;
          let reconciledMembers = working.members;
          for (const [role, member] of Object.entries(working.members)) {
            if (member.state !== "working") continue;
            const boundLease = member.activeAttemptId
              ? working.leases[member.activeAttemptId]
              : undefined;
            const hasLiveLease =
              boundLease !== undefined &&
              (boundLease.status === "active" ||
                boundLease.status === "waiting_dependency");
            if (hasLiveLease) continue;
            reconciledMembers = {
              ...reconciledMembers,
              [role]: {
                ...member,
                state: "idle",
                activeTaskId: null,
                activeAttemptId: null,
                lastSeenAt: now,
              },
            };
            reconciledBeforeGate = true;
          }
          if (reconciledBeforeGate) {
            working = { ...working, members: reconciledMembers, updatedAt: now };
          }

          if (
            !resolveStallAlertsEnabled(
              current.mode,
              current.teamTopology?.stallAlertsEnabled,
            )
          ) {
            // Stall alerts hard-gated off (L0/L1 or team-level disabled): keep
            // review-quorum trailing handling and member reconciliation above,
            // skip all stall sweep logic.
            if (reconciledBeforeGate) {
              await this.persistAndEmit(working, []);
            }
            return;
          }
          const excludedFromSweep = new Set<string>();
          const baselineUpdates = new Map<string, AttemptLease>();
          const resetRemindersIds = new Set<string>();
          const forcedEvents: OrchEvent[] = [];
          const forcedReleasedAttempts: string[] = [];
          let mutatedWithoutSweep = reconciledBeforeGate;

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
            // Attention members are waiting on permission approval, not stalled.
            if (working.members[lease.role]?.state === "attention") {
              excludedFromSweep.add(attemptId);
              continue;
            }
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
              const funnel = evaluateLayer1TelemetryFunnel({
                now,
                task,
                leaseStartedAt: lease.startedAt,
                dirtyBytes,
                activeTurn: sample.agentState === "working",
                idleDurationMs: sample.idleDurationMs,
                idleGraceMs: this.livenessPolicy.idleGraceMs,
                noStreamOrUsageDeltaMs: sample.noStreamOrUsageDeltaMs,
                monologueDurationMs: sample.monologueDurationMs,
                recentToolCalls: sample.recentToolCalls,
                priorToolTargetKeys: sample.priorToolTargetKeys,
                hardZeroOutputWallMsSM: triageConfig.hardZeroOutputWallMsSM,
                hardZeroOutputWallMsLXExplore: triageConfig.hardZeroOutputWallMsLXExplore,
                isPermissionWaiting:
                  working.members[lease.role]?.state === "attention",
              });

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

          // Sweep member-state reconciliation: a member still marked working with
          // no live (active/waiting_dependency) lease drifted from a terminal lease;
          // reset it to idle so new work can be dispatched.
          let reconciledIdleMember = false;
          for (const [role, member] of Object.entries(nextMembers)) {
            if (member.state !== "working") continue;
            const boundLease = member.activeAttemptId
              ? nextLeases[member.activeAttemptId]
              : undefined;
            const hasLiveLease =
              boundLease !== undefined &&
              (boundLease.status === "active" ||
                boundLease.status === "waiting_dependency");
            if (hasLiveLease) continue;
            nextMembers = {
              ...nextMembers,
              [role]: {
                ...member,
                state: "idle",
                activeTaskId: null,
                activeAttemptId: null,
                lastSeenAt: now,
              },
            };
            reconciledIdleMember = true;
          }
          if (reconciledIdleMember) mutatedWithoutSweep = true;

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
              this.releaseLeaseRole(attId);
              this.leaseRegistry.unbindByAttempt(runId, attId, { now });
            }
            for (const decision of immediateDecisions) {
              if (decision.action === "escalate_l2_stalled") {
                // AUD-20: release tier concurrency slot on L2 stall escalation.
                this.releaseLeaseRole(decision.attemptId);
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
              this.releaseLeaseRole(attemptId);
              this.leaseRegistry.unbindByAttempt(runId, attemptId, { now });
            }
          }
        }
      });
      for (const early of earlyGreyZoneQueue) {
        this.stallTriage.launchEarlyGreyZoneTriage({
          runId,
          task: early.task,
          lease: early.lease,
          sample: early.sample,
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
          config: triageConfig,
          now,
        });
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
              this.releaseLeaseRole(attemptId);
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
              this.releaseLeaseRole(attemptId);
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
          const stallAlertsActive = resolveStallAlertsEnabled(
            state.mode,
            state.teamTopology?.stallAlertsEnabled,
          );
          const turned: ReturnType<typeof evaluateTurnFinished> = stallAlertsActive
            ? evaluateTurnFinished(
                state,
                memberEntry.role,
                this.livenessPolicy,
                ev.at,
              )
            : { state, decisions: [], events: [] };
          let nextState = turned.state;
          let clearedAttentionState = false;
          let clearedMemberIdle = false;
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
          // If the turn ended without a live lease (e.g. lease was revoked,
          // stalled or completed before this event arrived), reset the drifted
          // working/stalled member to idle. Never override a stall escalation
          // that evaluateTurnFinished just decided in this same event.
          const currentMemberAfterTurn = nextState.members[memberEntry.role];
          const escalatedThisTurn = turned.decisions.some(
            (d) =>
              d.action === "escalate_l2_stalled" &&
              d.role === memberEntry.role,
          );
          if (
            currentMemberAfterTurn &&
            !escalatedThisTurn &&
            (currentMemberAfterTurn.state === "working" ||
              currentMemberAfterTurn.state === "stalled")
          ) {
            const boundLease = currentMemberAfterTurn.activeAttemptId
              ? nextState.leases[currentMemberAfterTurn.activeAttemptId]
              : undefined;
            const hasLiveLease =
              boundLease !== undefined &&
              (boundLease.status === "active" ||
                boundLease.status === "waiting_dependency");
            if (!hasLiveLease) {
              nextState = {
                ...nextState,
                members: {
                  ...nextState.members,
                  [memberEntry.role]: {
                    ...currentMemberAfterTurn,
                    state: "idle",
                    activeTaskId: null,
                    activeAttemptId: null,
                    lastSeenAt: ev.at,
                  },
                },
                updatedAt: ev.at,
              };
              clearedMemberIdle = true;
            }
          }
          if (
            turned.decisions.length > 0 ||
            turned.events.length > 0 ||
            clearedAttentionState ||
            clearedMemberIdle
          ) {
            await this.persistAndEmit(nextState, turned.events);
            for (const d of turned.decisions) {
              if (d.action === "escalate_l2_stalled") {
                this.releaseLeaseRole(d.attemptId);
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
          const releaseClosedIdleSlot =
            state.status === "active" &&
            !hadActiveLease &&
            !hasLiveLeaseRecord &&
            memberEntry.state !== "retired";
          const nextMembers = { ...state.members };
          if (releaseClosedIdleSlot) {
            // Unexpected closure of an idle session in an active run releases the
            // role slot so later tasks can respawn cleanly; `retired` is reserved
            // for run-close/terminal lifecycle retirement.
            delete nextMembers[memberEntry.role];
          } else {
            nextMembers[memberEntry.role] = {
              ...memberEntry,
              state: "retired",
              activeTaskId: null,
              activeAttemptId: null,
              lastSeenAt: ev.at,
            };
          }
          let nextState: RunState = {
            ...state,
            members: nextMembers,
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
            this.releaseLeaseRole(revokedAttemptToRelease);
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

          const revoked = revokeActiveLease(
            state,
            taskId,
            `provider_error:${ev.trigger}`,
            ev.at,
          );
          if (revoked.ok) {
            let nextState = revoked.value.state;
            const events: OrchEvent[] = [...revoked.value.events];
            const failedTask = nextState.tasks[taskId];
            if (
              failedTask &&
              failedTask.status !== "done" &&
              failedTask.status !== "cancelled" &&
              failedTask.status !== "failed"
            ) {
              const escSeq = nextState.eventSeq + 1;
              const escReason = `provider_error:${ev.trigger}: ${ev.message}; model unavailable, no fallback model substituted`;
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

            await this.persistAndEmit(nextState, events);
            this.releaseLeaseRole(attemptId);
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
              details: { attemptId, trigger: ev.trigger, message: ev.message, fallback: false },
            });
            captainNotes.push({
              text: `[provider_error] Role "${memberEntry.role}" hit ${ev.trigger} on task "${taskId}" (${ev.message}); model unavailable, no fallback model was substituted and the task was escalated. Fix provider availability or reassign the task via orch_tasks(reassign).`,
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
