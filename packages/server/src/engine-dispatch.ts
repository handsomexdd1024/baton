import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  MAX_HOT_DIRTY_FILES,
  MODE_POLICY_TABLE,
  addTasksToRun,
  buildInitialTaskPacket,
  buildMemberSystemPrompt,
  checkBudgetGuard,
  completeLease,
  computeReadyTaskIds,
  drainMemberPendingDeliveries,
  hasIndependentReviewPass,
  isFullRepoScope,
  isNonTerminalLeaseStatus,
  isPhase2WriteKind,
  isReadOnlyTaskKind,
  isWorkspaceWriterKind,
  issueLease,
  negotiateCapabilities,
  resolveEffectiveMaxConcurrentWriters,
  resolveEffectiveReviewQuorum,
  resolveTierRoute,
  revokeActiveLease,
  scopesOverlap,
  shouldMergeSuccessWakeCaptain,
  shouldTaskCompletionWakeCaptain,
} from "@baton/core";
import {
  agentRefEquals,
  type AgentRef,
  type ArtifactEntry,
  type AssertionResult,
  type AttemptLease,
  type HostRouteProfile,
  type MemberPendingDelivery,
  type MemberRecord,
  type MergeQueueEntry,
  type OrchEvent,
  type RouteEndpoint,
  type RunState,
  type TaskContract,
  type TeamTopology,
  type TierRouteSpec,
  type VerificationEvidence,
} from "@baton/protocol";
import {
  HARD_BLOCKED_SECRET_GLOBS,
  captureDirtyFingerprints,
  matchesSecretGlob,
} from "@baton/isolation";
import {
  normalizeDedupSegment,
  normalizeRepoRootKey,
  type OrchestratorEngine,
} from "./engine.js";
import type { MemberSessionRecord } from "./lease-registry.js";

const DEFAULT_TOKEN_TTL_MS = 30 * 60_000;
const DEFAULT_MCP_HOST = "127.0.0.1";
const DEFAULT_MCP_PORT = 18787;
export const HOT_DIRTY_FILE_WINDOW_MS = 60_000;

function normalizeRelPath(raw: string): string {
  return raw
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

function escapeRegExpChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function globMatchesRelPath(relPath: string, rawPattern: string): boolean {
  const file = normalizeRelPath(relPath);
  const pattern = normalizeRelPath(rawPattern);
  if (file.length === 0 || pattern.length === 0) return false;
  if (pattern === "." || pattern === "*" || pattern === "**" || pattern === "**/*") {
    return true;
  }
  if (!/[*?[\]]/.test(pattern)) {
    return file === pattern || file.startsWith(`${pattern}/`);
  }
  let regex = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else {
      regex += escapeRegExpChar(ch);
    }
  }
  regex += "$";
  return new RegExp(regex).test(file);
}

function isSharedSoftScopeParticipant(task: TaskContract): boolean {
  return task.isolation === "shared-soft" && !isReadOnlyTaskKind(task.kind);
}

function taskOwnInScopeCoversPath(task: TaskContract, relPath: string): boolean {
  // Read-only tasks with empty inScope own no write paths, so verified sibling
  // writes must still propagate into their baseline to avoid diff pollution.
  if (isReadOnlyTaskKind(task.kind) && task.inScope.length === 0) return false;
  if (isFullRepoScope(task.inScope)) return true;
  return task.inScope.some((glob) => globMatchesRelPath(relPath, glob));
}

function matchesSecretGlobLocal(relPath: string): boolean {
  return HARD_BLOCKED_SECRET_GLOBS.some((glob) => matchesSecretGlob(relPath, glob));
}

export function getActiveSharedSoftWriterLeases(
  state: RunState,
  opts?: { excludeTaskId?: string; excludeAttemptId?: string },
): Array<{ lease: AttemptLease; task: TaskContract }> {
  const out: Array<{ lease: AttemptLease; task: TaskContract }> = [];
  for (const lease of Object.values(state.leases)) {
    if (!isNonTerminalLeaseStatus(lease.status)) continue;
    if (opts?.excludeTaskId && lease.taskId === opts.excludeTaskId) continue;
    if (opts?.excludeAttemptId && lease.attemptId === opts.excludeAttemptId) {
      continue;
    }
    const leaseTask = state.tasks[lease.taskId];
    if (!leaseTask) continue;
    if (!isSharedSoftScopeParticipant(leaseTask)) continue;
    out.push({ lease, task: leaseTask });
  }
  return out;
}

export function collectOtherActiveSharedSoftScopesFromState(
  state: RunState,
  opts?: { excludeTaskId?: string; excludeAttemptId?: string },
): string[] {
  const scopes = new Set<string>();
  for (const { task } of getActiveSharedSoftWriterLeases(state, opts)) {
    // Never forward a full-repo or empty-prefix lock glob as an exclusion mask.
    if (isFullRepoScope(task.inScope)) continue;
    for (const pattern of task.inScope) {
      const trimmed = pattern.trim();
      if (trimmed.length > 0) scopes.add(trimmed);
    }
  }
  return [...scopes];
}

export async function collectOtherActiveSharedSoftScopes(
  engine: OrchestratorEngine,
  repoRoot: string,
  excludeTaskId: string,
  excludeAttemptId?: string,
  currentRunState?: RunState | null,
): Promise<string[]> {
  const targetRepo = normalizeRepoRootKey(repoRoot);
  const scopes = new Set<string>();
  const addFromState = (st: RunState, isCurrentRun: boolean): void => {
    if (normalizeRepoRootKey(st.repoRoot) !== targetRepo) return;
    // Task IDs (e.g. T1, T2) and attemptId timestamps are scoped per-run;
    // only apply excludeTaskId/excludeAttemptId to the current run so sibling
    // runs on the same repoRoot are never masked.
    for (const pattern of collectOtherActiveSharedSoftScopesFromState(st, {
      ...(isCurrentRun ? { excludeTaskId } : {}),
      ...(isCurrentRun && excludeAttemptId ? { excludeAttemptId } : {}),
    })) {
      scopes.add(pattern);
    }
  };
  if (currentRunState) {
    addFromState(currentRunState, true);
  }
  const allRuns = await engine.listRuns().catch(() => [] as RunState[]);
  for (const run of allRuns) {
    if (currentRunState && run.runId === currentRunState.runId) continue;
    if (run.status === "closed") continue;
    addFromState(run, false);
  }
  return [...scopes];
}

export type SharedSoftDispatchGateResult =
  | { allowed: true }
  | {
      allowed: false;
      reason: "max_concurrent_writers" | "full_repo_lock" | "scope_overlap";
      activeWriterCount: number;
      conflictingTaskIds: string[];
      candidateFullRepo: boolean;
    };

export function evaluateSharedSoftDispatchGate(
  state: RunState,
  task: TaskContract,
  maxConcurrentWriters: number | null,
): SharedSoftDispatchGateResult {
  const isL1Writer = isWorkspaceWriterKind(task.kind);
  const isSharedSoftWriter = isSharedSoftScopeParticipant(task);
  if (!isL1Writer && !isSharedSoftWriter) return { allowed: true };

  // L1 (delegation) keeps the strict single-writer cap across all writer kinds.
  // Never branch on effective `maxConcurrentWriters === 1`, because L2/L3 runs
  // with `runOverlay.maxConcurrentWriters: 1` must still enforce their own
  // shared-soft mutex / L3 all-writer cap semantics.
  if (MODE_POLICY_TABLE[state.mode].maxConcurrentWriters === 1) {
    if (!isL1Writer) return { allowed: true };
    const otherWriters = Object.values(state.leases).filter((lease) => {
      if (!isNonTerminalLeaseStatus(lease.status)) return false;
      if (lease.taskId === task.id) return false;
      const leaseTask = state.tasks[lease.taskId];
      return leaseTask !== undefined && isWorkspaceWriterKind(leaseTask.kind);
    });
    if (otherWriters.length > 0) {
      return {
        allowed: false,
        reason: "max_concurrent_writers",
        activeWriterCount: otherWriters.length,
        conflictingTaskIds: [...new Set(otherWriters.map((l) => l.taskId))],
        candidateFullRepo: isFullRepoScope(task.inScope),
      };
    }
    return { allowed: true };
  }

  // L3 (policy cap === null) with runOverlay.maxConcurrentWriters also caps concurrent worktree writers.
  if (
    maxConcurrentWriters !== null &&
    state.runOverlay?.maxConcurrentWriters !== undefined &&
    MODE_POLICY_TABLE[state.mode].maxConcurrentWriters === null &&
    isWorkspaceWriterKind(task.kind)
  ) {
    const otherAllWriters = Object.values(state.leases).filter((lease) => {
      if (!isNonTerminalLeaseStatus(lease.status)) return false;
      if (lease.taskId === task.id) return false;
      const leaseTask = state.tasks[lease.taskId];
      return leaseTask !== undefined && isWorkspaceWriterKind(leaseTask.kind);
    });
    if (otherAllWriters.length >= maxConcurrentWriters) {
      return {
        allowed: false,
        reason: "max_concurrent_writers",
        activeWriterCount: otherAllWriters.length,
        conflictingTaskIds: [...new Set(otherAllWriters.map((l) => l.taskId))],
        candidateFullRepo: isFullRepoScope(task.inScope),
      };
    }
  }

  if (!isSharedSoftWriter) return { allowed: true };

  const activeWriters = getActiveSharedSoftWriterLeases(state, {
    excludeTaskId: task.id,
  });
  const candidateFullRepo = isFullRepoScope(task.inScope);

  if (
    maxConcurrentWriters !== null &&
    activeWriters.length >= maxConcurrentWriters
  ) {
    return {
      allowed: false,
      reason: "max_concurrent_writers",
      activeWriterCount: activeWriters.length,
      conflictingTaskIds: [...new Set(activeWriters.map((w) => w.task.id))],
      candidateFullRepo,
    };
  }

  const conflictingTaskIds: string[] = [];
  let hasFullRepoConflict = false;
  for (const active of activeWriters) {
    const activeFullRepo = isFullRepoScope(active.task.inScope);
    if (candidateFullRepo || activeFullRepo) {
      hasFullRepoConflict = true;
      conflictingTaskIds.push(active.task.id);
      continue;
    }
    let overlaps = false;
    for (const a of task.inScope) {
      for (const b of active.task.inScope) {
        if (scopesOverlap(a, b)) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) break;
    }
    if (overlaps) {
      conflictingTaskIds.push(active.task.id);
    }
  }

  if (conflictingTaskIds.length > 0) {
    return {
      allowed: false,
      reason: hasFullRepoConflict ? "full_repo_lock" : "scope_overlap",
      activeWriterCount: activeWriters.length,
      conflictingTaskIds: [...new Set(conflictingTaskIds)],
      candidateFullRepo,
    };
  }

  return { allowed: true };
}

/**
 * Find baseline-dirty files intersecting `inScope` whose mtime is within the
 * last `windowMs` (default 60s), sorted newest-first, deduplicated, capped at
 * `maxFiles` (default 10).
 */
export async function collectHotDirtyFiles(params: {
  worktreePath: string;
  inScope: readonly string[];
  baselineDirty: Readonly<Record<string, string>>;
  now: number;
  windowMs?: number;
  maxFiles?: number;
}): Promise<string[]> {
  const {
    worktreePath,
    inScope,
    baselineDirty,
    now,
    windowMs = HOT_DIRTY_FILE_WINDOW_MS,
    maxFiles = MAX_HOT_DIRTY_FILES,
  } = params;
  const fullRepo = isFullRepoScope(inScope);
  const candidates = new Set<string>();
  for (const rawPath of Object.keys(baselineDirty)) {
    const rel = normalizeRelPath(rawPath);
    if (rel.length === 0) continue;
    if (fullRepo || inScope.some((glob) => globMatchesRelPath(rel, glob))) {
      candidates.add(rel);
    }
  }
  const hot: Array<{ path: string; mtimeMs: number }> = [];
  for (const rel of candidates) {
    const abs = path.resolve(worktreePath, rel);
    try {
      const info = await stat(abs);
      if (!info.isFile()) continue;
      if (now - info.mtimeMs <= windowMs) {
        hot.push({ path: rel, mtimeMs: info.mtimeMs });
      }
    } catch {
      // File may have been deleted or renamed after baseline capture.
    }
  }
  hot.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
  return hot.slice(0, maxFiles).map((item) => item.path);
}

export const IDLE_REUSE_TOKEN_LIMITS = {
  coding512k: 105_000,
  coding1m: 180_000,
  research: 160_000,
  review: 280_000,
} as const;

export const IDLE_REUSE_TTL_MS = {
  antigravity: 10 * 60_000,
  byrOrGateway: 30 * 60_000,
} as const;

export type IdleReuseGate = 1 | 2 | 3 | 4 | 5;
export type IdleReuseCategory =
  | "repair"
  | "rereview-r1"
  | "researcher"
  | "windows-ui-tester";

export interface IdleReuseEligibilityInput {
  captainRef: AgentRef;
  existingMember: MemberRecord | undefined;
  existingMemberLease?: AttemptLease | undefined;
  leases?: Readonly<Record<string, AttemptLease>> | undefined;
  fallbackEndpoint: RouteEndpoint | undefined;
  transportMode: TierRouteSpec["transportMode"];
  agentArchived?: boolean | undefined;
  session?: MemberSessionRecord | null | undefined;
  existingCwd?: string | null | undefined;
  targetCwd: string | null | undefined;
  routeHostId?: string | null | undefined;
  lastTaskId?: string | null | undefined;
  lastLineageRoot?: string | null | undefined;
  lastReviewedLineageRoot?: string | null | undefined;
  targetTask: TaskContract;
  tasks: Readonly<Record<string, TaskContract>>;
  contextTokens?: number | null | undefined;
  modelContextWindow?: number | undefined;
  idleSince?: number | null | undefined;
  now: number;
}

export interface IdleReuseEligibilityResult {
  eligible: boolean;
  failedGate?: IdleReuseGate;
  reason: string;
  category?: IdleReuseCategory;
  tokenLimit?: number;
  ttlLimitMs?: number;
}

function normalizeCwd(cwd: string | null | undefined): string | null {
  if (typeof cwd !== "string") return null;
  const trimmed = cwd.trim();
  if (trimmed.length === 0) return null;
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\")) {
    return trimmed.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  }
  return path.resolve(trimmed);
}

const REREVIEW_R1_PATTERN = /-rereview-r1(?:-\d+)?$/;
const REREVIEW_R2_PLUS_PATTERN = /-rereview-r(?:[2-9]|\d{2,})(?:-\d+)?$/;

function isFirstRoundRereview(task: TaskContract): boolean {
  if (task.kind !== "review") return false;
  if (REREVIEW_R2_PLUS_PATTERN.test(task.id) || task.repairRound >= 2) {
    return false;
  }
  return REREVIEW_R1_PATTERN.test(task.id);
}

function is1mContextModel(
  provider: string | null | undefined,
  model: string | null | undefined,
  explicitWindow: number | undefined,
): boolean {
  if (explicitWindow !== undefined && Number.isFinite(explicitWindow) && explicitWindow > 0) {
    return explicitWindow >= 900_000;
  }
  const combined = `${provider ?? ""}/${model ?? ""}`.toLowerCase();
  return /\b1m\b|[-/]1m\b|1000k|gemini|claude-sonnet|claude-opus|opus-|sonnet-/.test(
    combined,
  );
}

function resolveIdleTtlLimitMs(
  provider: string | null | undefined,
  model: string | null | undefined,
): number {
  const p = (provider ?? "").toLowerCase();
  const m = (model ?? "").toLowerCase();
  if (p.startsWith("antigravity") || m.startsWith("antigravity")) {
    return IDLE_REUSE_TTL_MS.antigravity;
  }
  return IDLE_REUSE_TTL_MS.byrOrGateway;
}

function resolveReviewedLineageRoot(
  tasks: Readonly<Record<string, TaskContract>>,
  reviewedTaskId: string,
): string {
  const reviewed = tasks[reviewedTaskId];
  if (reviewed) return resolveTaskLineageRoot(tasks, reviewed);
  return reviewedTaskId.replace(/(?:-repair-r\d+)+$/, "");
}

function hasLiveLeaseForAgent(
  leases: Readonly<Record<string, AttemptLease>> | undefined,
  agentRef: AgentRef,
): boolean {
  if (!leases) return false;
  for (const lease of Object.values(leases)) {
    if (
      (lease.status === "active" || lease.status === "waiting_dependency") &&
      agentRefEquals(lease.agentRef, agentRef)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Pure 5-gate layered hot-reuse eligibility evaluator shared by dispatch and unit tests.
 * - Gate 1: Safety state (not captain, same role, idle, no active/parked lease, no fallback, session live)
 * - Gate 2: Physical directory match (existingCwd === targetCwd, neither unknown)
 * - Gate 3: High-coupling whitelist (same-lineage repair, same-lineage rereview-r1, researcher-*, windows-ui-tester-*)
 * - Gate 4: DCP token watermark (512K coding 105k, 1M coding 180k, research 160k, review 280k)
 * - Gate 5: Dual-plane idle TTL (antigravity* 10m, byr/dsh-pi/llmgw 30m)
 */
export function evaluateIdleReuseEligibility(
  input: IdleReuseEligibilityInput,
): IdleReuseEligibilityResult {
  const {
    captainRef,
    existingMember,
    existingMemberLease,
    leases,
    fallbackEndpoint,
    transportMode,
    session,
    targetTask,
    tasks,
    contextTokens,
    modelContextWindow,
    now,
  } = input;

  // Gate 1: Safety state
  if (!existingMember) {
    return { eligible: false, failedGate: 1, reason: "no_existing_member" };
  }
  if (agentRefEquals(captainRef, existingMember.agentRef)) {
    return { eligible: false, failedGate: 1, reason: "is_captain" };
  }
  if (existingMember.role !== targetTask.role) {
    return { eligible: false, failedGate: 1, reason: "role_mismatch" };
  }
  if (existingMember.state !== "idle") {
    return {
      eligible: false,
      failedGate: 1,
      reason: `member_state_${existingMember.state}`,
    };
  }
  if (
    existingMemberLease?.status === "active" ||
    existingMemberLease?.status === "waiting_dependency"
  ) {
    return {
      eligible: false,
      failedGate: 1,
      reason: `member_lease_${existingMemberLease.status}`,
    };
  }
  if (hasLiveLeaseForAgent(leases, existingMember.agentRef)) {
    return {
      eligible: false,
      failedGate: 1,
      reason: "agent_holds_live_lease",
    };
  }
  if (fallbackEndpoint !== undefined) {
    return {
      eligible: false,
      failedGate: 1,
      reason: "fallback_endpoint_override",
    };
  }
  if (existingMember.transportMode !== transportMode) {
    return {
      eligible: false,
      failedGate: 1,
      reason: "transport_mode_mismatch",
    };
  }
  if (input.agentArchived === true) {
    return {
      eligible: false,
      failedGate: 1,
      reason: "agent_archived",
    };
  }
  if (transportMode === "direct-mcp") {
    if (!session) {
      return {
        eligible: false,
        failedGate: 1,
        reason: "direct_mcp_session_missing",
      };
    }
    if (session.revoked) {
      return {
        eligible: false,
        failedGate: 1,
        reason: "direct_mcp_session_revoked",
      };
    }
    if (session.activeLease !== null) {
      return {
        eligible: false,
        failedGate: 1,
        reason: "direct_mcp_session_has_active_lease",
      };
    }
    if (session.role !== existingMember.role) {
      return {
        eligible: false,
        failedGate: 1,
        reason: "direct_mcp_session_role_mismatch",
      };
    }
    if (
      session.agentRef !== null &&
      !agentRefEquals(session.agentRef, existingMember.agentRef)
    ) {
      return {
        eligible: false,
        failedGate: 1,
        reason: "direct_mcp_session_agent_mismatch",
      };
    }
  } else if (session?.revoked) {
    return {
      eligible: false,
      failedGate: 1,
      reason: "session_revoked",
    };
  }

  // Gate 2: Physical cwd match (remote-env with targetCwd === null matches same hostId)
  const rawExistingCwd =
    input.existingCwd !== undefined ? input.existingCwd : (session?.cwd ?? null);
  const normExisting = normalizeCwd(rawExistingCwd);
  const normTarget = normalizeCwd(input.targetCwd);
  if (targetTask.isolation === "remote-env" && normTarget === null) {
    if (normExisting !== null) {
      return { eligible: false, failedGate: 2, reason: "cwd_mismatch" };
    }
    const existingHostKey = normalizeHostKey(existingMember.agentRef.hostId);
    const targetHostKey = normalizeHostKey(input.routeHostId);
    if (!existingHostKey || !targetHostKey) {
      return { eligible: false, failedGate: 2, reason: "unknown_remote_host" };
    }
    if (existingHostKey !== targetHostKey) {
      return { eligible: false, failedGate: 2, reason: "remote_host_mismatch" };
    }
  } else {
    if (normExisting === null || normTarget === null) {
      return { eligible: false, failedGate: 2, reason: "unknown_cwd" };
    }
    if (normExisting !== normTarget) {
      return { eligible: false, failedGate: 2, reason: "cwd_mismatch" };
    }
  }

  // Gate 3: High-coupling whitelist
  const lastTaskId =
    input.lastTaskId !== undefined ? input.lastTaskId : (session?.lastTaskId ?? null);
  const lastTask = lastTaskId ? tasks[lastTaskId] : undefined;
  const lastLineageRoot =
    input.lastLineageRoot !== undefined
      ? input.lastLineageRoot
      : (session?.lastLineageRoot ??
          (lastTask && lastTask.kind !== "review"
            ? resolveTaskLineageRoot(tasks, lastTask)
            : null));
  const lastReviewedLineageRoot =
    input.lastReviewedLineageRoot !== undefined
      ? input.lastReviewedLineageRoot
      : (session?.lastReviewedLineageRoot ??
          (lastTask?.kind === "review" && lastTask.reviewedTaskId
            ? resolveReviewedLineageRoot(tasks, lastTask.reviewedTaskId)
            : null));

  let category: IdleReuseCategory | undefined;
  if (targetTask.kind === "repair") {
    const targetRoot = resolveTaskLineageRoot(tasks, targetTask);
    if (lastLineageRoot !== null && lastLineageRoot === targetRoot) {
      category = "repair";
    } else {
      return {
        eligible: false,
        failedGate: 3,
        reason: "repair_lineage_mismatch",
      };
    }
  } else if (targetTask.kind === "review") {
    if (REREVIEW_R2_PLUS_PATTERN.test(targetTask.id) || targetTask.repairRound >= 2) {
      return {
        eligible: false,
        failedGate: 3,
        reason: "rereview_r2_plus_forbidden",
      };
    }
    if (!isFirstRoundRereview(targetTask) || !targetTask.reviewedTaskId) {
      return {
        eligible: false,
        failedGate: 3,
        reason: "cross_task_or_initial_review_forbidden",
      };
    }
    const targetReviewedRoot = resolveReviewedLineageRoot(
      tasks,
      targetTask.reviewedTaskId,
    );
    if (
      lastReviewedLineageRoot !== null &&
      lastReviewedLineageRoot === targetReviewedRoot
    ) {
      category = "rereview-r1";
    } else {
      return {
        eligible: false,
        failedGate: 3,
        reason: "rereview_lineage_mismatch",
      };
    }
  } else if (
    existingMember.role.startsWith("researcher-") &&
    !MERGEABLE_KINDS.has(targetTask.kind)
  ) {
    category = "researcher";
  } else if (
    existingMember.role.startsWith("windows-ui-tester-") &&
    !MERGEABLE_KINDS.has(targetTask.kind)
  ) {
    category = "windows-ui-tester";
  } else {
    return {
      eligible: false,
      failedGate: 3,
      reason: "not_in_reuse_whitelist",
    };
  }

  // Gate 4: DCP token watermark
  const provider = existingMember.provider ?? session?.provider ?? null;
  const model = existingMember.model ?? session?.model ?? null;
  const tokenLimit =
    category === "rereview-r1" || targetTask.kind === "review"
      ? IDLE_REUSE_TOKEN_LIMITS.review
      : category === "researcher" || targetTask.kind === "research"
        ? IDLE_REUSE_TOKEN_LIMITS.research
        : is1mContextModel(provider, model, modelContextWindow)
          ? IDLE_REUSE_TOKEN_LIMITS.coding1m
          : IDLE_REUSE_TOKEN_LIMITS.coding512k;

  if (contextTokens !== undefined && contextTokens !== null) {
    if (!Number.isFinite(contextTokens) || contextTokens < 0) {
      return {
        eligible: false,
        failedGate: 4,
        reason: "invalid_context_tokens",
        category,
        tokenLimit,
      };
    }
    if (contextTokens > tokenLimit) {
      return {
        eligible: false,
        failedGate: 4,
        reason: "context_tokens_exceeded",
        category,
        tokenLimit,
      };
    }
  }

  // Gate 5: Dual-plane idle TTL
  const ttlLimitMs = resolveIdleTtlLimitMs(provider, model);
  const idleSince =
    input.idleSince !== undefined
      ? input.idleSince
      : (session?.idleSince ?? existingMember.lastSeenAt);
  if (idleSince === null || idleSince === undefined || !Number.isFinite(idleSince)) {
    return {
      eligible: false,
      failedGate: 5,
      reason: "unknown_idle_since",
      category,
      tokenLimit,
      ttlLimitMs,
    };
  }
  const idleDurationMs = Math.max(0, now - idleSince);
  if (idleDurationMs > ttlLimitMs) {
    return {
      eligible: false,
      failedGate: 5,
      reason: "idle_ttl_expired",
      category,
      tokenLimit,
      ttlLimitMs,
    };
  }

  return {
    eligible: true,
    reason: `eligible:${category}`,
    category,
    tokenLimit,
    ttlLimitMs,
  };
}

function findLastAgentLeaseMeta(
  state: RunState,
  agentRef: AgentRef,
): {
  cwd: string | null;
  lastTaskId: string | null;
  lastLineageRoot: string | null;
  lastReviewedLineageRoot: string | null;
  idleSince: number | null;
} {
  let latest: AttemptLease | null = null;
  for (const lease of Object.values(state.leases)) {
    if (!agentRefEquals(lease.agentRef, agentRef)) continue;
    if (
      !latest ||
      lease.lastActivityAt > latest.lastActivityAt ||
      (lease.lastActivityAt === latest.lastActivityAt &&
        lease.leaseEpoch > latest.leaseEpoch)
    ) {
      latest = lease;
    }
  }
  if (!latest) {
    return {
      cwd: null,
      lastTaskId: null,
      lastLineageRoot: null,
      lastReviewedLineageRoot: null,
      idleSince: null,
    };
  }
  const lastTask = state.tasks[latest.taskId];
  const lastLineageRoot =
    lastTask && lastTask.kind !== "review"
      ? resolveTaskLineageRoot(state.tasks, lastTask)
      : null;
  const lastReviewedLineageRoot =
    lastTask?.kind === "review" && lastTask.reviewedTaskId
      ? resolveReviewedLineageRoot(state.tasks, lastTask.reviewedTaskId)
      : null;
  return {
    cwd: latest.worktreePath,
    lastTaskId: latest.taskId,
    lastLineageRoot,
    lastReviewedLineageRoot,
    idleSince: latest.lastActivityAt,
  };
}

const MERGEABLE_KINDS: ReadonlySet<TaskContract["kind"]> = new Set([
  "implementation",
  "repair",
  "integration",
  "skeleton",
]);

const BUSY_OR_UNAVAILABLE_MEMBER_STATES: ReadonlySet<string> = new Set([
  "working",
  "attention",
  "stalled",
  "offline",
]);

const ACTIVE_MERGE_STATUSES: ReadonlySet<MergeQueueEntry["status"]> = new Set([
  "queued",
  "merging",
]);

function usesLineageBranch(isolation: TaskContract["isolation"]): boolean {
  return isolation === "worktree" || isolation === "remote-git";
}

function isLeaseHoldingLineage(state: RunState, lease: AttemptLease): boolean {
  if (lease.status === "active" || lease.status === "waiting_dependency") {
    return true;
  }
  const leaseTask = state.tasks[lease.taskId];
  if (!leaseTask) return false;
  if (lease.status === "stalled" || lease.status === "interrupted") {
    return leaseTask.activeAttemptId === lease.attemptId;
  }
  if (lease.status === "host_offline") {
    return (
      leaseTask.status !== "done" &&
      leaseTask.status !== "cancelled" &&
      leaseTask.status !== "failed" &&
      leaseTask.leaseEpoch === lease.leaseEpoch
    );
  }
  return false;
}

function hasLineageConflict(
  state: RunState,
  runId: string,
  candidate: TaskContract,
): boolean {
  if (!usesLineageBranch(candidate.isolation)) return false;
  const lineageKey = resolveTaskLineageRoot(state.tasks, candidate);
  const targetBranch = `orch/${runId}/${lineageKey}`;

  // (a) Another task holds an active lineage-owning lease on the same branch
  // or same lineageKey (for worktree/remote-git tasks). Detached historical
  // interrupted/stalled leases and superseded/settled host_offline leases do
  // not block follow-up tasks or repairs.
  for (const lease of Object.values(state.leases)) {
    if (!isLeaseHoldingLineage(state, lease)) continue;
    if (lease.taskId === candidate.id) continue;
    if (lease.branchName === targetBranch) return true;
    const leaseTask = state.tasks[lease.taskId];
    if (
      leaseTask &&
      usesLineageBranch(leaseTask.isolation) &&
      resolveTaskLineageRoot(state.tasks, leaseTask) === lineageKey
    ) {
      return true;
    }
  }

  // (b) An in-flight (non-pending, non-terminal) review task is reviewing any
  // task in that lineageKey. Allow a never-dispatched task to start alongside
  // an independent review targeting it without an `after` edge (no worktree or
  // branch exists yet), while blocking all lineage siblings, reassignments, and
  // reviews that depend on the candidate.
  for (const other of Object.values(state.tasks)) {
    if (other.kind !== "review") continue;
    if (!other.reviewedTaskId) continue;
    const isSameFreshTaskWithoutDep =
      other.reviewedTaskId === candidate.id &&
      candidate.leaseEpoch === 0 &&
      !other.after.includes(candidate.id);
    if (isSameFreshTaskWithoutDep) continue;
    const activeLease = other.activeAttemptId
      ? state.leases[other.activeAttemptId]
      : undefined;
    const isReviewInFlight =
      other.status === "todo" ||
      other.status === "doing" ||
      other.status === "waiting_dependency" ||
      (activeLease !== undefined && isNonTerminalLeaseStatus(activeLease.status));
    if (!isReviewInFlight) continue;
    const reviewed = state.tasks[other.reviewedTaskId];
    const reviewedRoot = reviewed
      ? resolveTaskLineageRoot(state.tasks, reviewed)
      : other.reviewedTaskId.replace(/(?:-repair-r\d+)+$/, "");
    if (reviewedRoot === lineageKey) {
      return true;
    }
  }

  // (c) A queued/merging MergeQueueEntry targets orch/<runId>/<lineageKey>.
  for (const entry of state.mergeQueue) {
    if (!ACTIVE_MERGE_STATUSES.has(entry.status)) continue;
    if (entry.branchName === targetBranch) return true;
  }

  return false;
}

/**
 * Compute a lineage-monotonic attempt number for rollback anchor refs so
 * sequential repair rounds (each starting at task-local leaseEpoch = 0) never
 * clobber earlier `refs/orch/<runId>/<lineageKey>/attempt-<n>` refs, while
 * preserving identical numbering for single-task reassign/upgrade.
 */
function computeLineageAttemptNumber(
  tasks: Readonly<Record<string, TaskContract>>,
  lineageKey: string,
  task: TaskContract,
): number {
  let lineageEpochSum = 0;
  for (const t of Object.values(tasks)) {
    if (t.kind === "review") continue;
    if (resolveTaskLineageRoot(tasks, t) === lineageKey) {
      lineageEpochSum += t.leaseEpoch;
    }
  }
  return Math.max(task.leaseEpoch + 1, lineageEpochSum + 1);
}

/**
 * Resolve the task-family lineage root ID used for in-place worktree and
 * branch continuity. Prefers an explicit `rootTaskId` on the task contract,
 * then walks `repair -> after review -> reviewedTaskId` chains, and finally
 * falls back to stripping `-repair-rN` suffixes.
 */
export function resolveTaskLineageRoot(
  tasks: Readonly<Record<string, TaskContract>>,
  task: TaskContract,
): string {
  const visited = new Set<string>();
  let current: TaskContract | undefined = task;
  let lastId = task.id;

  while (current !== undefined && !visited.has(current.id)) {
    const node: TaskContract = current;
    visited.add(node.id);
    lastId = node.id;

    const explicitRoot = (node as TaskContract & { rootTaskId?: unknown }).rootTaskId;
    if (typeof explicitRoot === "string" && explicitRoot.trim().length > 0) {
      return explicitRoot.trim();
    }

    if (node.kind === "repair") {
      let parentId: string | null = null;
      for (const depId of node.after) {
        const dep: TaskContract | undefined = tasks[depId];
        if (
          dep &&
          dep.kind === "review" &&
          dep.reviewedTaskId &&
          dep.reviewedTaskId !== node.id
        ) {
          parentId = dep.reviewedTaskId;
          break;
        }
      }
      if (!parentId) {
        const stripped: string = node.id.replace(/-repair-r\d+$/, "");
        if (stripped !== node.id && stripped.length > 0) {
          parentId = stripped;
        }
      }
      if (parentId) {
        const parentTask: TaskContract | undefined = tasks[parentId];
        if (parentTask) {
          current = parentTask;
          continue;
        }
        let fallbackId: string = parentId;
        let resolvedTask: TaskContract | undefined;
        while (true) {
          const next: string = fallbackId.replace(/-repair-r\d+$/, "");
          if (next === fallbackId || next.length === 0) return fallbackId;
          const found: TaskContract | undefined = tasks[next];
          if (found) {
            resolvedTask = found;
            break;
          }
          fallbackId = next;
        }
        current = resolvedTask;
        continue;
      }
    }

    break;
  }

  return lastId;
}

function deriveMergeFixScope(
  state: RunState,
  taskId: string,
  conflictFiles: readonly string[],
): string[] {
  const scope = new Set<string>();
  for (const file of conflictFiles) {
    const trimmed = file.trim();
    if (trimmed.length > 0) scope.add(trimmed);
  }
  const origTask = state.tasks[taskId];
  if (origTask) {
    for (const pattern of origTask.inScope) {
      const trimmed = pattern.trim();
      if (trimmed.length > 0) scope.add(trimmed);
    }
    if (origTask.evidence?.kind === "git-diff") {
      for (const changed of origTask.evidence.actualChangedPaths) {
        const trimmed = changed.trim();
        if (trimmed.length > 0) scope.add(trimmed);
      }
    }
  }
  if (scope.size === 0) {
    return ["**"];
  }
  return [...scope].sort();
}

function resolveRoleConfig(
  topology: TeamTopology,
  role: string,
): { tierId: string; instructions: string } {
  const anchor = topology.anchors.find((a) => a.role === role);
  if (anchor) {
    return {
      tierId: anchor.tier,
      instructions: anchor.instructions ?? "",
    };
  }
  const dynamic = topology.dynamicRoles.find((d) => {
    const escaped = d.pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replaceAll("*", ".*");
    return new RegExp(`^${escaped}$`).test(role);
  });
  if (dynamic) {
    return {
      tierId: dynamic.tier,
      instructions: dynamic.instructions ?? "",
    };
  }
  const baseRole = role.replace(/-\d+$/, "");
  const firstTier = Object.keys(topology.tiers)[0] ?? "engineer";
  return {
    tierId: topology.tiers[baseRole] ? baseRole : firstTier,
    instructions: "",
  };
}

export function buildMcpEndpointForLease(
  engine: OrchestratorEngine,
  profile: HostRouteProfile,
  route: TierRouteSpec,
  claims: {
    runId: string;
    taskId: string;
    attemptId: string;
    leaseEpoch: number;
    role: string;
    sessionId?: string;
  },
): { url: string; bearerToken: string; artifactsUrl: string } | undefined {
  if (route.transportMode !== "direct-mcp") {
    return undefined;
  }
  const host = profile.mcpAdvertiseHost ?? DEFAULT_MCP_HOST;
  const port = profile.mcpPort ?? DEFAULT_MCP_PORT;
  const bearerToken =
    claims.sessionId !== undefined
      ? engine.mcpAuth.signSessionToken(claims.sessionId)
      : engine.mcpAuth.mintToken({
          runId: claims.runId,
          taskId: claims.taskId,
          attemptId: claims.attemptId,
          leaseEpoch: claims.leaseEpoch,
          role: claims.role,
          ttlMs: DEFAULT_TOKEN_TTL_MS,
        });
  const baseUrl = `http://${host}:${port}`;
  return {
    url: `${baseUrl}/mcp`,
    bearerToken,
    artifactsUrl: `${baseUrl}/artifacts/${encodeURIComponent(claims.runId)}/${encodeURIComponent(claims.attemptId)}`,
  };
}

async function resolveProviderCaps(
  engine: OrchestratorEngine,
  hostId: string,
  provider: string,
): Promise<{
  supportsReasoningEffort: boolean;
  supportsToolPolicies: boolean;
  supportsMcpServers: boolean;
  supportsAppendSystemPrompt: boolean;
}> {
  try {
    const catalog = await engine.deps.driver.listProviders(hostId);
    const match = catalog.find(
      (entry) => entry.hostId === hostId && entry.provider === provider,
    );
    if (match) return match.capabilities;
  } catch {
    // Fall back to permissive defaults when catalog probing is unavailable.
  }
  return {
    supportsReasoningEffort: true,
    supportsToolPolicies: true,
    supportsMcpServers: true,
    supportsAppendSystemPrompt: true,
  };
}

type OrchEventBody = OrchEvent extends infer E
  ? E extends { seq: number; runId: string; at: number }
    ? Omit<E, "seq" | "runId" | "at">
    : never
  : never;

function appendSystemEvent(
  state: RunState,
  eventBody: OrchEventBody,
  now: number,
): { state: RunState; event: OrchEvent } {
  const nextSeq = state.eventSeq + 1;
  const event: OrchEvent = {
    ...eventBody,
    seq: nextSeq,
    runId: state.runId,
    at: now,
  };
  return {
    state: {
      ...state,
      eventSeq: nextSeq,
      updatedAt: now,
    },
    event,
  };
}

function normalizeHostKey(raw: string | null | undefined): string {
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

/**
 * Determine whether a target route host refers to the same Paseo host as the
 * captain. Compares trimmed lowercase keys first, then resolves unambiguous
 * host aliases (`hostId`, `label`, `registrationId`, optional `serverId`) via
 * `driver.listHosts()`. Fails closed (`false`) if listing fails or an alias
 * matches more than one host.
 */
export async function isSameHostAsCaptain(
  engine: OrchestratorEngine,
  routeHost: string,
  captainHostId: string,
): Promise<boolean> {
  const a = normalizeHostKey(routeHost);
  const b = normalizeHostKey(captainHostId);
  if (!a || !b) return false;
  if (a === b) return true;
  try {
    const hosts = await engine.deps.driver.listHosts();
    const aliasMatches = new Map<string, Set<string>>();
    for (const host of hosts) {
      const canonical = normalizeHostKey(host.hostId);
      if (!canonical) continue;
      const serverId = (host as { serverId?: string | null }).serverId;
      for (const alias of [host.hostId, host.label, host.registrationId, serverId]) {
        const key = normalizeHostKey(alias);
        if (!key) continue;
        let matches = aliasMatches.get(key);
        if (!matches) {
          matches = new Set();
          aliasMatches.set(key, matches);
        }
        matches.add(canonical);
      }
    }
    const matchesA = aliasMatches.get(a);
    const matchesB = aliasMatches.get(b);
    if (!matchesA || !matchesB || matchesA.size !== 1 || matchesB.size !== 1) {
      return false;
    }
    const [canonicalA] = matchesA;
    const [canonicalB] = matchesB;
    return canonicalA !== undefined && canonicalA === canonicalB;
  } catch {
    return false;
  }
}

export async function dispatchReadyTasks(
  engine: OrchestratorEngine,
  runId: string,
): Promise<void> {
  const now = engine.now();

  let initialState: RunState | null = null;
  let budgetPauseReason: string | null = null;
  let budgetPauseDedupSeq = 0;
  let topology: TeamTopology | null = null;
  let routes: HostRouteProfile | null = null;

  await engine.deps.store.withRunLock(runId, async () => {
    const loaded = await engine.deps.store.loadSnapshot(runId);
    if (!loaded || loaded.status !== "active") return;

    const budgetCheck = checkBudgetGuard(loaded, now);
    if (!budgetCheck.ok) {
      budgetPauseReason = budgetCheck.error.message;
      budgetPauseDedupSeq = loaded.eventSeq;
      return;
    }

    initialState = loaded;
  });

  if (budgetPauseReason !== null) {
    // AUD-22: reuse unified pauseRun outside initial lock to interrupt active
    // leases, release tier slots, abort active members, and notify Captain.
    await engine.pauseRun(runId, budgetPauseReason, {
      expectedStatus: "active",
      leaseTarget: "interrupted",
      dedupKey: `budget_paused:${budgetPauseDedupSeq}`,
    });
    return;
  }

  if (!initialState) return;
  const seedSnapshot = initialState as RunState;

  try {
    topology = await engine.resolveRunTopology(seedSnapshot);
    routes = await engine.resolveEffectiveRoutes(seedSnapshot);
  } catch (err) {
    if (engine.deps.logger) {
      engine.logger.error("dispatch", "load_config_failed", `dispatchReadyTasks(${runId}): loadTeams/loadRoutes failed`, {
        runId,
        details: { error: err instanceof Error ? err.message : String(err) },
      });
    } else {
      console.error(`[orchestrator] dispatchReadyTasks(${runId}): loadTeams/loadRoutes failed:`, err);
    }
    return;
  }

  if (!topology || !routes) {
    if (engine.deps.logger) {
      engine.logger.error("dispatch", "missing_topology_or_routes", `dispatchReadyTasks(${runId}): missing topology="${seedSnapshot.teamName}" or routes`, {
        runId,
        details: { teamName: seedSnapshot.teamName, hasTopology: Boolean(topology), hasRoutes: Boolean(routes) },
      });
    } else {
      console.error(
        `[orchestrator] dispatchReadyTasks(${runId}): missing topology="${seedSnapshot.teamName}" (${Boolean(topology)}) or routes (${Boolean(routes)})`,
      );
    }
    return;
  }

  const readyIds = computeReadyTaskIds(seedSnapshot);
  if (readyIds.length === 0) return;
  const logDeferredScopeLock = (
    targetTask: TaskContract,
    policyMaxWriters: number | null,
    gate: Extract<SharedSoftDispatchGateResult, { allowed: false }>,
  ): void => {
    engine.logger.info(
      "dispatch",
      "dispatch_deferred_scope_lock",
      `Deferred task "${targetTask.id}" (${gate.reason}); staying in todo until active shared-soft writer(s) release`,
      {
        runId,
        taskId: targetTask.id,
        role: targetTask.role,
        details: {
          reason: gate.reason,
          activeWriterCount: gate.activeWriterCount,
          maxConcurrentWriters: policyMaxWriters,
          candidateFullRepo: gate.candidateFullRepo,
          conflictingTaskIds: gate.conflictingTaskIds,
        },
      },
    );
  };
  const isTaskCompatibleWithMode = (state: RunState, candidate: TaskContract): boolean => {
    const policy = MODE_POLICY_TABLE[state.mode];
    if (state.mode === "none") return false;
    if (state.mode === "delegation") {
      if (candidate.kind === "review") return false;
      if (candidate.grade !== "light") return false;
    }
    if (!policy.allowWorktree && candidate.isolation === "worktree") {
      return false;
    }
    if (state.mode === "contract" && isPhase2WriteKind(candidate.kind)) {
      if (candidate.grade !== "contract") return false;
      if (!policy.allowedWriteIsolations.includes(candidate.isolation)) return false;
    }
    return true;
  };

  for (const taskId of readyIds) {
    // AUD-23: reload latest snapshot per task so multi-task dispatches never
    // overwrite a member that became working/attention/stalled/retired/offline.
    const snapshot = await engine.deps.store.loadSnapshot(runId);
    if (!snapshot || snapshot.status !== "active") break;

    const task = snapshot.tasks[taskId];
    if (!task || task.status !== "todo" || task.activeAttemptId !== null) continue;
    const effectiveTask: TaskContract = task;

    const modePolicy = MODE_POLICY_TABLE[snapshot.mode];
    if (!isTaskCompatibleWithMode(snapshot, task)) {
      continue;
    }

    const effectiveMaxWriters = resolveEffectiveMaxConcurrentWriters(snapshot);
    const scopeGate = evaluateSharedSoftDispatchGate(
      snapshot,
      task,
      effectiveMaxWriters,
    );
    if (!scopeGate.allowed) {
      logDeferredScopeLock(task, effectiveMaxWriters, scopeGate);
      continue;
    }

    if (hasLineageConflict(snapshot, runId, task)) {
      continue;
    }

    const existingMember = snapshot.members[task.role];
    if (existingMember) {
      if (existingMember.state === "retired") {
        if (engine.deps.logger) {
          engine.logger.warn("dispatch", "skip_retired_role", `Skipping retired role "${task.role}" for task "${taskId}"`, {
            runId,
            taskId,
            role: task.role,
          });
        } else {
          console.warn(
            `[orchestrator] dispatchReadyTasks(${runId}, ${taskId}): skipping retired role "${task.role}"`,
          );
        }
        await engine.notifyCaptain(
          runId,
          `[member_retired] Cannot dispatch task "${taskId}" to retired role "${task.role}". Reassign or respawn the role to continue.`,
          `member_retired:${taskId}:${task.role}`,
        );
        continue;
      }
      if (BUSY_OR_UNAVAILABLE_MEMBER_STATES.has(existingMember.state)) {
        continue;
      }
      const existingMemberLease = existingMember.activeAttemptId
        ? snapshot.leases[existingMember.activeAttemptId]
        : undefined;
      if (existingMemberLease?.status === "waiting_dependency") {
        continue;
      }
    }

    // Never auto-dispatch a review task to the author of its reviewed task
    if (task.kind === "review" && task.reviewedTaskId !== undefined) {
      const reviewed = snapshot.tasks[task.reviewedTaskId];
      if (
        reviewed &&
        ((reviewed.authorRole !== null && reviewed.authorRole === task.role) ||
          (reviewed.authorAgentRef !== null &&
            existingMember !== undefined &&
            agentRefEquals(reviewed.authorAgentRef, existingMember.agentRef)))
      ) {
        continue;
      }
      if (
        reviewed &&
        resolveEffectiveReviewQuorum(snapshot.mode, reviewed, snapshot.runOverlay) === 2
      ) {
        const conflictingSibling = Object.values(snapshot.tasks).find(
          (candidate) => {
            if (candidate.id === taskId) return false;
            if (candidate.kind !== "review") return false;
            if (candidate.reviewedTaskId !== reviewed.id) return false;
            if (candidate.status === "cancelled") return false;
            if (candidate.status === "done" && candidate.verdict) {
              return (
                candidate.verdict.reviewerRole === task.role ||
                (existingMember !== undefined &&
                  agentRefEquals(
                    candidate.verdict.reviewerRef,
                    existingMember.agentRef,
                  ))
              );
            }
            if (candidate.activeAttemptId !== null) {
              const sibLease = snapshot.leases[candidate.activeAttemptId];
              if (
                sibLease &&
                sibLease.status !== "revoked" &&
                (sibLease.role === task.role ||
                  (existingMember !== undefined &&
                    agentRefEquals(sibLease.agentRef, existingMember.agentRef)))
              ) {
                return true;
              }
            }
            return false;
          },
        );
        if (conflictingSibling) {
          await engine.notifyCaptain(
            runId,
            `[review_quorum_conflict] Cannot dispatch review task "${taskId}" to role "${task.role}" because sibling review "${conflictingSibling.id}" already uses the same reviewer for "${reviewed.id}". Reassign "${taskId}" to an independent reviewer role to continue.`,
            `review_quorum_conflict:${taskId}:${task.role}:${conflictingSibling.id}`,
            { kind: "review_quorum_conflict", taskId, wakeRequired: true },
          );
          continue;
        }
      }
    }
    const roleCfg = resolveRoleConfig(topology, task.role);
    // F-M1: preserve member tier upgraded via orch_role(upgrade)
    const effectiveTierId = existingMember?.tier ?? roleCfg.tierId;
    const routeResult = resolveTierRoute(topology, routes, effectiveTierId);
    if (!routeResult.ok) {
      if (engine.deps.logger) {
        engine.logger.error("dispatch", "resolve_route_failed", `resolveTierRoute(${effectiveTierId}) failed: ${routeResult.error.code}`, {
          runId,
          taskId,
          role: task.role,
          details: { tier: effectiveTierId, code: routeResult.error.code, message: routeResult.error.message },
        });
      } else {
        console.error(
          `[orchestrator] dispatchReadyTasks(${runId}, ${taskId}): resolveTierRoute(${effectiveTierId}) failed: ${routeResult.error.code} ${routeResult.error.message}`,
        );
      }
      continue;
    }

    const { tierSpec, route } = routeResult.value;
    if (!engine.concurrency.acquire(effectiveTierId, route.maxConcurrency)) {
      if (engine.deps.logger) {
        engine.logger.warn("dispatch", "concurrency_limit", `Concurrency limit reached for tier "${effectiveTierId}"`, {
          runId,
          taskId,
          role: task.role,
          details: { tier: effectiveTierId, maxConcurrency: route.maxConcurrency },
        });
      } else {
        console.error(
          `[orchestrator] dispatchReadyTasks(${runId}, ${taskId}): concurrency limit reached for tier "${effectiveTierId}" (max=${route.maxConcurrency})`,
        );
      }
      continue;
    }

    let acquired = true;
    const releaseSlot = (): void => {
      if (!acquired) return;
      acquired = false;
      engine.concurrency.release(effectiveTierId);
    };

    let spawnedAgentRef: AgentRef | null = null;
    let issuedSessionId: string | null = null;
    let leased = false;
    try {
      const fallbackEndpoint = engine.getFallbackEndpoint(runId, task.id);
      const selectedEndpoint = fallbackEndpoint ?? route.primary;
      const providerCaps = await resolveProviderCaps(
        engine,
        route.host,
        selectedEndpoint.provider,
      );
      const { effective: endpoint, degraded } = negotiateCapabilities(
        {
          provider: selectedEndpoint.provider,
          model: selectedEndpoint.model,
          ...(selectedEndpoint.reasoningEffort !== undefined
            ? { reasoningEffort: selectedEndpoint.reasoningEffort }
            : {}),
          ...(selectedEndpoint.modeId !== undefined
            ? { modeId: selectedEndpoint.modeId }
            : {}),
          ...(selectedEndpoint.features !== undefined
            ? { features: selectedEndpoint.features }
            : {}),
        },
        providerCaps,
      );

      const preProvisionSnap = await engine.deps.store.loadSnapshot(runId);
      if (!preProvisionSnap || preProvisionSnap.status !== "active") {
        releaseSlot();
        break;
      }
      const preProvisionTask = preProvisionSnap.tasks[task.id];
      if (
        !preProvisionTask ||
        preProvisionTask.status !== "todo" ||
        preProvisionTask.activeAttemptId !== null ||
        preProvisionTask.isolation !== effectiveTask.isolation ||
        !isTaskCompatibleWithMode(preProvisionSnap, preProvisionTask)
      ) {
        releaseSlot();
        continue;
      }
      const preProvisionPolicy = MODE_POLICY_TABLE[preProvisionSnap.mode];
      const preProvisionMaxWriters = resolveEffectiveMaxConcurrentWriters(preProvisionSnap);
      const preProvisionGate = evaluateSharedSoftDispatchGate(
        preProvisionSnap,
        preProvisionTask,
        preProvisionMaxWriters,
      );
      if (!preProvisionGate.allowed) {
        logDeferredScopeLock(
          preProvisionTask,
          preProvisionMaxWriters,
          preProvisionGate,
        );
        releaseSlot();
        continue;
      }
      if (hasLineageConflict(preProvisionSnap, runId, preProvisionTask)) {
        releaseSlot();
        continue;
      }

      if (preProvisionTask.isolation === "worktree" && preProvisionPolicy.allowWorktree) {
        await engine.worktreesFor(preProvisionSnap.repoRoot).ensureIntegrationBranch(runId, preProvisionSnap.baseBranch);
      }

      const lineageKey = resolveTaskLineageRoot(preProvisionSnap.tasks, preProvisionTask);
      const lineageAttempt = computeLineageAttemptNumber(
        preProvisionSnap.tasks,
        lineageKey,
        preProvisionTask,
      );
      const ws = await engine.worktreesFor(preProvisionSnap.repoRoot).provisionWorkspace(
        runId,
        preProvisionTask,
        {
          lineageKey,
          leaseEpoch: lineageAttempt,
        },
      );
      const hotDirtyFiles =
        preProvisionTask.isolation === "shared-soft" &&
        !isReadOnlyTaskKind(preProvisionTask.kind) &&
        ws.worktreePath !== null &&
        ws.baselineDirty !== undefined
          ? await collectHotDirtyFiles({
              worktreePath: ws.worktreePath,
              inScope: preProvisionTask.inScope,
              baselineDirty: ws.baselineDirty,
              now: engine.now(),
            })
          : [];
      const packetOpts =
        hotDirtyFiles.length > 0 ? { hotDirtyFiles } : undefined;
      // AUD-43: cryptographic suffix prevents attemptId collisions.
      let freshLeaseEpoch = preProvisionTask.leaseEpoch + 1;
      let attemptId = `att-${preProvisionTask.id}-e${freshLeaseEpoch}-${engine.now()}-${randomUUID().slice(0, 8)}`;

      const completedDeps = task.after
        .map((depId) => snapshot.tasks[depId])
        .filter((dep): dep is TaskContract => dep !== undefined && dep.status === "done");

      const degradedCapsBase = [...degraded];

      const taskLineageRoot =
        preProvisionTask.kind !== "review"
          ? resolveTaskLineageRoot(preProvisionSnap.tasks, preProvisionTask)
          : null;
      const taskReviewedLineageRoot =
        preProvisionTask.kind === "review" && preProvisionTask.reviewedTaskId
          ? resolveReviewedLineageRoot(
              preProvisionSnap.tasks,
              preProvisionTask.reviewedTaskId,
            )
          : null;

      // 5-gate layered hot reuse (Gate 1-5) — removes direct-mcp hard exclusion.
      const existingMemberLease = existingMember?.activeAttemptId
        ? preProvisionSnap.leases[existingMember.activeAttemptId]
        : undefined;
      const existingSession = existingMember
        ? engine.leaseRegistry.getSessionByAgent(existingMember.agentRef)
        : null;
      const lastLeaseMeta = existingMember
        ? findLastAgentLeaseMeta(preProvisionSnap, existingMember.agentRef)
        : null;
      let contextTokens: number | null = null;
      if (
        existingMember &&
        existingMember.state === "idle" &&
        typeof engine.deps.driver.getAgentContextTokens === "function"
      ) {
        contextTokens = await engine.deps.driver
          .getAgentContextTokens(existingMember.agentRef)
          .catch(() => null);
      }
      const reuseCheck = evaluateIdleReuseEligibility({
        captainRef: preProvisionSnap.captainRef,
        existingMember,
        existingMemberLease,
        leases: preProvisionSnap.leases,
        fallbackEndpoint,
        transportMode: route.transportMode,
        agentArchived: existingMember
          ? engine.isAgentIntentionallyArchived(existingMember.agentRef)
          : false,
        session: existingSession,
        existingCwd: existingSession?.cwd ?? lastLeaseMeta?.cwd ?? null,
        targetCwd: ws.worktreePath,
        routeHostId: route.host,
        lastTaskId: existingSession?.lastTaskId ?? lastLeaseMeta?.lastTaskId ?? null,
        lastLineageRoot:
          existingSession?.lastLineageRoot ?? lastLeaseMeta?.lastLineageRoot ?? null,
        lastReviewedLineageRoot:
          existingSession?.lastReviewedLineageRoot ??
          lastLeaseMeta?.lastReviewedLineageRoot ??
          null,
        targetTask: preProvisionTask,
        tasks: preProvisionSnap.tasks,
        contextTokens,
        idleSince:
          existingSession?.idleSince ??
          lastLeaseMeta?.idleSince ??
          existingMember?.lastSeenAt ??
          null,
        now: engine.now(),
      });
      const canReuseIdle = reuseCheck.eligible && existingMember !== undefined;
      if (existingMember && !reuseCheck.eligible) {
        engine.logger.debug(
          "dispatch",
          "idle_reuse_rejected",
          `Idle reuse rejected for role "${task.role}" task "${taskId}" at Gate ${reuseCheck.failedGate}: ${reuseCheck.reason}`,
          {
            runId,
            taskId,
            role: task.role,
            agentId: existingMember.agentRef.agentId,
            details: {
              failedGate: reuseCheck.failedGate,
              reason: reuseCheck.reason,
              transportMode: route.transportMode,
            },
          },
        );
      }

      if (canReuseIdle) {
        // Issue lease + drain epoch-safe pendingDeliveries + update leaseRegistry
        // dynamically inside the lock, THEN send the FULL initial task packet
        // outside the lock; roll back lease, slot, drained deliveries, AND
        // leaseRegistry session pointer on send failure.
        let reuseLeased = false;
        let initialPacketText = "";
        let reuseAgentRef: AgentRef = existingMember.agentRef;
        let prevPendingDeliveries = [...existingMember.pendingDeliveries];
        let drainedIds = new Set<string>();
        const prevSessionSnapshot = existingSession
          ? {
              activeLease: existingSession.activeLease
                ? { ...existingSession.activeLease }
                : null,
              idleSince: existingSession.idleSince,
              lastTaskId: existingSession.lastTaskId,
              lastLineageRoot: existingSession.lastLineageRoot,
              lastReviewedLineageRoot: existingSession.lastReviewedLineageRoot,
              cwd: existingSession.cwd,
              provider: existingSession.provider,
              model: existingSession.model,
            }
          : null;
        const reuseSessionId = existingSession?.sessionId ?? null;

        await engine.deps.store.withRunLock(runId, async () => {
          const current = await engine.deps.store.loadSnapshot(runId);
          if (!current || current.status !== "active") return;
          const curTask = current.tasks[task.id];
          const curMember = current.members[task.role];
          if (!curTask || curTask.status !== "todo" || curTask.activeAttemptId !== null) {
            return;
          }
          if (!curMember || curMember.state !== "idle") return;
          if (!agentRefEquals(curMember.agentRef, existingMember.agentRef)) return;
          if (curMember.transportMode !== route.transportMode) return;
          if (engine.isAgentIntentionallyArchived(curMember.agentRef)) return;
          const curMemberLease = curMember.activeAttemptId
            ? current.leases[curMember.activeAttemptId]
            : undefined;
          if (
            curMemberLease?.status === "waiting_dependency" ||
            curMemberLease?.status === "active"
          ) {
            return;
          }
          if (hasLiveLeaseForAgent(current.leases, curMember.agentRef)) return;
          if (route.transportMode === "direct-mcp") {
            const liveSess = reuseSessionId
              ? engine.leaseRegistry.resolveSession(reuseSessionId)
              : null;
            if (
              !liveSess ||
              liveSess.revoked ||
              liveSess.activeLease !== null ||
              liveSess.agentRef === null ||
              !agentRefEquals(liveSess.agentRef, curMember.agentRef)
            ) {
              return;
            }
          }
          if (!isTaskCompatibleWithMode(current, curTask)) return;
          if (curTask.isolation !== effectiveTask.isolation) return;
          if (hasLineageConflict(current, runId, curTask)) return;
          const curMaxWriters = resolveEffectiveMaxConcurrentWriters(current);
          const curGate = evaluateSharedSoftDispatchGate(
            current,
            curTask,
            curMaxWriters,
          );
          if (!curGate.allowed) {
            logDeferredScopeLock(curTask, curMaxWriters, curGate);
            return;
          }

          const ts = engine.now();
          const issued = issueLease(
            current,
            {
              attemptId,
              taskId: task.id,
              role: task.role,
              agentRef: curMember.agentRef,
              baseCommit: ws.baseCommit,
              worktreePath: ws.worktreePath,
              branchName: ws.branchName,
              degradedCapabilities: degradedCapsBase,
            },
            ts,
          );
          if (!issued.ok) {
            if (engine.deps.logger) {
              engine.logger.error("dispatch", "idle_reuse_lease_failed", `Idle reuse issueLease failed: ${issued.error.code}`, {
                runId,
                taskId,
                role: task.role,
                details: { attemptId, code: issued.error.code, message: issued.error.message },
              });
            } else {
              console.error(
                `[orchestrator] dispatchReadyTasks(${runId}, ${taskId}): idle reuse issueLease failed: ${issued.error.code} ${issued.error.message}`,
              );
            }
            return;
          }

          prevPendingDeliveries = [...curMember.pendingDeliveries];

          const drained = drainMemberPendingDeliveries(
            issued.value.state,
            task.role,
            ts,
            {
              epochOverride: issued.value.lease.leaseEpoch,
              attemptIdOverride: issued.value.lease.attemptId,
            },
          );
          drainedIds = new Set(drained.deliveries.map((d) => d.id));

          const drainedMember = drained.state.members[task.role]!;
          const nextState: RunState = {
            ...drained.state,
            members: {
              ...drained.state.members,
              [task.role]: {
                ...drainedMember,
                provider: drainedMember.provider ?? endpoint.provider,
                model: drainedMember.model ?? endpoint.model,
                ...((drainedMember.reasoningEffort ?? endpoint.reasoningEffort) !== undefined
                  ? { reasoningEffort: drainedMember.reasoningEffort ?? endpoint.reasoningEffort }
                  : {}),
                tier: effectiveTierId,
                transportMode: route.transportMode,
                degradedCapabilities: degradedCapsBase,
              },
            },
          };

          initialPacketText = buildInitialTaskPacket(
            nextState.tasks[task.id]!,
            issued.value.lease,
            completedDeps,
            nextState.language,
            drained.deliveries,
            { runId, ...packetOpts },
          );
          reuseAgentRef = curMember.agentRef;

          await engine.persistAndEmit(nextState, issued.value.events);
          if (reuseSessionId) {
            engine.leaseRegistry.bindLease(
              reuseSessionId,
              {
                attemptId: issued.value.lease.attemptId,
                taskId: task.id,
                leaseEpoch: issued.value.lease.leaseEpoch,
                status: "active",
              },
              {
                agentRef: curMember.agentRef,
                cwd: ws.worktreePath,
                provider: drainedMember.provider ?? endpoint.provider,
                model: drainedMember.model ?? endpoint.model,
                lastTaskId: task.id,
                ...(taskLineageRoot !== null ? { lastLineageRoot: taskLineageRoot } : {}),
                ...(taskReviewedLineageRoot !== null
                  ? { lastReviewedLineageRoot: taskReviewedLineageRoot }
                  : {}),
                idleSince: null,
              },
            );
          }
          engine.registerLeaseTier(issued.value.lease.attemptId, effectiveTierId);
          acquired = false;
        if (ws.baselineDirty) {
          engine.setLeaseBaselineDirty(issued.value.lease.attemptId, ws.baselineDirty);
        }
        reuseLeased = true;
        });

        if (!reuseLeased) {
          releaseSlot();
          continue;
        }
        if (
          engine.deps.driver.getAgentContextTokens ||
          engine.deps.driver.readRecentActivities
        ) {
          await engine.stallTriage.sampleAndPersistLeaseBaseline(
            runId,
            attemptId,
            reuseAgentRef,
          );
        }

        let sent = false;
        let sendThrew = false;
        try {
          sent = await engine.deps.driver.sendMessage(
            reuseAgentRef,
            initialPacketText,
            { queueIfBusy: false },
          );
          engine.logger.info("dispatch", "idle_reuse_dispatched", `Dispatched task "${taskId}" via idle reuse to "${task.role}"`, {
            runId,
            taskId,
            role: task.role,
            agentId: reuseAgentRef.agentId,
            details: { attemptId, sent, category: reuseCheck.category },
          });
        } catch (sendErr) {
          if (engine.deps.logger) {
            engine.logger.error("dispatch", "idle_reuse_send_threw", `Idle reuse sendMessage threw for "${task.role}"`, {
              runId,
              taskId,
              role: task.role,
              agentId: reuseAgentRef.agentId,
              details: { attemptId, error: sendErr instanceof Error ? sendErr.message : String(sendErr) },
            });
          } else {
            console.error(
              `[orchestrator] dispatchReadyTasks(${runId}, ${taskId}): idle reuse sendMessage threw:`,
              sendErr,
            );
          }
          sent = false;
          sendThrew = true;
        }

        if (!sent) {
          let rolledBackOk = false;
          let revocationPersisted = false;
          let postRollbackLeaseEpoch = preProvisionTask.leaseEpoch;
          await engine.deps.store.withRunLock(runId, async () => {
            const current = await engine.deps.store.loadSnapshot(runId);
            if (!current) return;
            if (current.tasks[task.id]?.activeAttemptId !== attemptId) return;
            const revoked = revokeActiveLease(
              current,
              task.id,
              "idle_reuse_send_failed",
              engine.now(),
            );
            if (!revoked.ok) return;
            let nextState = revoked.value.state;
            const mem = nextState.members[task.role];
            if (mem) {
              const existingIds = new Set(mem.pendingDeliveries.map((d) => d.id));
              const restoredDeliveries = prevPendingDeliveries.filter(
                (d) => drainedIds.has(d.id) && !existingIds.has(d.id),
              );
              nextState = {
                ...nextState,
                members: {
                  ...nextState.members,
                  [task.role]: {
                    ...mem,
                    pendingDeliveries: [...restoredDeliveries, ...mem.pendingDeliveries],
                  },
                },
              };
            }
            await engine.persistAndEmit(nextState, revoked.value.events);
            revocationPersisted = true;
            const rolledTask = nextState.tasks[task.id];
            if (rolledTask) {
              postRollbackLeaseEpoch = rolledTask.leaseEpoch;
            }
            rolledBackOk =
              nextState.status === "active" &&
              rolledTask?.status === "todo" &&
              rolledTask.activeAttemptId === null;
          });
          if (revocationPersisted) {
            if (reuseSessionId && prevSessionSnapshot) {
              engine.leaseRegistry.restoreLeaseState(
                reuseSessionId,
                prevSessionSnapshot,
                attemptId,
              );
            }
            engine.releaseLeaseTier(attemptId);
            engine.clearLeaseBaselineDirty(attemptId);
          }

          if (sendThrew || !rolledBackOk) {
            continue;
          }
          // sendMessage returned false (e.g. previous turn_finished not landed
          // yet): roll back the hot-reuse lease cleanly and fall back to fresh
          // spawn instead of leaving the task stranded in todo.
          if (!engine.concurrency.acquire(effectiveTierId, route.maxConcurrency)) {
            continue;
          }
          acquired = true;
          const prevAttemptId = attemptId;
          freshLeaseEpoch = postRollbackLeaseEpoch + 1;
          attemptId = `att-${preProvisionTask.id}-e${freshLeaseEpoch}-${engine.now()}-${randomUUID().slice(0, 8)}`;
          engine.logger.warn(
            "dispatch",
            "idle_reuse_fallback_spawn",
            `Idle reuse sendMessage returned false for role "${task.role}" task "${taskId}"; rolled back "${prevAttemptId}" and falling back to fresh spawn`,
            {
              runId,
              taskId,
              role: task.role,
              agentId: reuseAgentRef.agentId,
              details: {
                rolledBackAttemptId: prevAttemptId,
                nextAttemptId: attemptId,
                nextLeaseEpoch: freshLeaseEpoch,
                transportMode: route.transportMode,
              },
            },
          );
        } else {
          continue;
        }
      }

      const issuedSession =
        route.transportMode === "direct-mcp"
          ? engine.leaseRegistry.issueSession({
              runId,
              role: preProvisionTask.role,
              cwd: ws.worktreePath,
              provider: endpoint.provider,
              model: endpoint.model,
              lastTaskId: preProvisionTask.id,
              lastLineageRoot: taskLineageRoot,
              lastReviewedLineageRoot: taskReviewedLineageRoot,
              idleSince: null,
              now: engine.now(),
            })
          : null;
      issuedSessionId = issuedSession?.sessionId ?? null;
      const mcpEndpoint = buildMcpEndpointForLease(engine, routes, route, {
        runId,
        taskId: preProvisionTask.id,
        attemptId,
        leaseEpoch: freshLeaseEpoch,
        role: preProvisionTask.role,
        ...(issuedSession ? { sessionId: issuedSession.sessionId } : {}),
      });

      const previewLease: AttemptLease = {
        attemptId,
        taskId: preProvisionTask.id,
        role: preProvisionTask.role,
        agentRef: {
          hostId: route.host,
          workspaceId: "pending",
          agentId: "pending",
        },
        leaseEpoch: freshLeaseEpoch,
        contractRevision: preProvisionTask.contractRevision,
        baseCommit: ws.baseCommit,
        worktreePath: ws.worktreePath,
        branchName: ws.branchName,
        status: "active",
        startedAt: engine.now(),
        lastActivityAt: engine.now(),
        remindersSent: 0,
        degradedCapabilities: degradedCapsBase,
      };
      // AUD-37: pass snapshot.teamName as 5th argument.
      const systemPrompt = buildMemberSystemPrompt(
        preProvisionTask.role,
        tierSpec,
        roleCfg.instructions,
        snapshot.language,
        snapshot.teamName,
      );
      const initialPrompt = buildInitialTaskPacket(
        preProvisionTask,
        previewLease,
        completedDeps,
        snapshot.language,
        undefined,
        { runId, ...packetOpts },
      );
      const sameHostAsCaptain = await isSameHostAsCaptain(
        engine,
        route.host,
        snapshot.captainRef.hostId,
      );
      let spawned: { agentRef: AgentRef; degraded: string[] };
      try {
        spawned = await engine.deps.driver.spawnAgent({
          runId,
          role: task.role,
          hostId: route.host,
          ...(sameHostAsCaptain
            ? {
                workspaceId: snapshot.captainRef.workspaceId,
                parentAgentId: snapshot.captainRef.agentId,
              }
            : {}),
          title: task.role,
          cwd: ws.worktreePath,
          endpoint,
          systemPrompt,
          initialPrompt,
          env: ws.env,
          labels: {
            runId,
            taskId: task.id,
            role: task.role,
            tier: effectiveTierId,
            ...(sameHostAsCaptain
              ? { "orchestrator.parent": snapshot.captainRef.agentId }
              : {}),
          },
          ...(mcpEndpoint !== undefined ? { mcpEndpoint } : {}),
          transportMode: route.transportMode,
        });
      } catch (spawnErr) {
        if (issuedSession) {
          engine.leaseRegistry.revokeSession(
            issuedSession.sessionId,
            "spawn_failed",
            engine.now(),
          );
        }
        throw spawnErr;
      }
      spawnedAgentRef = spawned.agentRef;
      const degradedCaps = [...new Set([...degradedCapsBase, ...spawned.degraded])];
      engine.logger.info("dispatch", "agent_spawned", `Spawned agent for task "${taskId}" role "${task.role}"`, {
        runId,
        taskId,
        role: task.role,
        agentId: spawned.agentRef.agentId,
        details: {
          attemptId,
          hostId: route.host,
          sameHostAsCaptain,
          parentAgentId: sameHostAsCaptain ? snapshot.captainRef.agentId : undefined,
          provider: endpoint.provider,
          model: endpoint.model,
          degraded: degradedCaps,
        },
      });

      let supersededIdleRef: AgentRef | null = null;
      await engine.deps.store.withRunLock(runId, async () => {
        const current = await engine.deps.store.loadSnapshot(runId);
        if (!current || current.status !== "active") return;
        const curTask = current.tasks[task.id];
        const curMember = current.members[task.role];
        if (!curTask || curTask.status !== "todo" || curTask.activeAttemptId !== null) {
          return;
        }
        if (
          curMember &&
          (curMember.state === "retired" ||
            BUSY_OR_UNAVAILABLE_MEMBER_STATES.has(curMember.state))
        ) {
          return;
        }
        const curMemberLease = curMember?.activeAttemptId
          ? current.leases[curMember.activeAttemptId]
          : undefined;
        if (curMemberLease?.status === "waiting_dependency") {
          return;
        }
        if (!isTaskCompatibleWithMode(current, curTask)) return;
        if (curTask.isolation !== effectiveTask.isolation) return;
        if (hasLineageConflict(current, runId, curTask)) return;
        const curMaxWriters = resolveEffectiveMaxConcurrentWriters(current);
        const curGate = evaluateSharedSoftDispatchGate(
          current,
          curTask,
          curMaxWriters,
        );
        if (!curGate.allowed) {
          logDeferredScopeLock(curTask, curMaxWriters, curGate);
          return;
        }
        const ts = engine.now();
        const issued = issueLease(
          current,
          {
            attemptId,
            taskId: task.id,
            role: task.role,
            agentRef: spawned.agentRef,
            baseCommit: ws.baseCommit,
            worktreePath: ws.worktreePath,
            branchName: ws.branchName,
            degradedCapabilities: degradedCaps,
          },
          ts,
        );
        if (!issued.ok) {
          if (engine.deps.logger) {
            engine.logger.error("dispatch", "issue_lease_failed", `issueLease failed: ${issued.error.code}`, {
              runId,
              taskId,
              role: task.role,
              details: { attemptId, code: issued.error.code, message: issued.error.message },
            });
          } else {
            console.error(
              `[orchestrator] dispatchReadyTasks(${runId}, ${taskId}): issueLease failed: ${issued.error.code} ${issued.error.message}`,
            );
          }
          return;
        }

        const prevMember = issued.value.state.members[task.role];
        const nextMember = {
          role: task.role,
          tier: effectiveTierId,
          provider: endpoint.provider,
          model: endpoint.model,
          ...(endpoint.reasoningEffort !== undefined
            ? { reasoningEffort: endpoint.reasoningEffort }
            : {}),
          agentRef: spawned.agentRef,
          transportMode: route.transportMode,
          state: "working" as const,
          activeTaskId: task.id,
          activeAttemptId: issued.value.lease.attemptId,
          degradedCapabilities: degradedCaps,
          pendingDeliveries: prevMember?.pendingDeliveries ?? [],
          spawnedAt: prevMember?.spawnedAt ?? ts,
          lastSeenAt: ts,
        };
        const nextState: RunState = {
          ...issued.value.state,
          members: {
            ...issued.value.state.members,
            [task.role]: nextMember,
          },
        };
        const candidateSupersededRef =
          curMember &&
          curMember.state === "idle" &&
          curMember.agentRef.agentId !== spawned.agentRef.agentId &&
          !agentRefEquals(current.captainRef, curMember.agentRef) &&
          !Object.values(nextState.leases).some(
            (lease) =>
              agentRefEquals(lease.agentRef, curMember.agentRef) &&
              (lease.status === "active" ||
                lease.status === "waiting_dependency" ||
                ((lease.status === "stalled" || lease.status === "host_offline") &&
                  nextState.tasks[lease.taskId]?.activeAttemptId === lease.attemptId)),
          ) &&
          !Object.values(nextState.members).some(
            (m) =>
              m.role !== task.role &&
              agentRefEquals(m.agentRef, curMember.agentRef),
          )
            ? curMember.agentRef
            : null;
        await engine.persistAndEmit(nextState, issued.value.events);
        if (issuedSession) {
          engine.leaseRegistry.bindLease(
            issuedSession.sessionId,
            {
              attemptId: issued.value.lease.attemptId,
              taskId: task.id,
              leaseEpoch: issued.value.lease.leaseEpoch,
              status: "active",
            },
            {
              agentRef: spawned.agentRef,
              cwd: ws.worktreePath,
              provider: endpoint.provider,
              model: endpoint.model,
              lastTaskId: task.id,
              lastLineageRoot: taskLineageRoot,
              lastReviewedLineageRoot: taskReviewedLineageRoot,
              idleSince: null,
            },
          );
        }
        leased = true;
        supersededIdleRef = candidateSupersededRef;
        if (fallbackEndpoint) {
          engine.clearFallbackEndpoint(runId, task.id);
        }
        engine.registerLeaseTier(issued.value.lease.attemptId, effectiveTierId);
        acquired = false;
        if (ws.baselineDirty) {
          engine.setLeaseBaselineDirty(issued.value.lease.attemptId, ws.baselineDirty);
        }
        engine.logger.info("dispatch", "lease_issued", `Issued lease "${issued.value.lease.attemptId}" (epoch=${issued.value.lease.leaseEpoch}) for "${taskId}"`, {
          runId,
          taskId,
          role: task.role,
          agentId: spawned.agentRef.agentId,
          details: { attemptId: issued.value.lease.attemptId, leaseEpoch: issued.value.lease.leaseEpoch, tier: effectiveTierId },
        });
      });

      const toArchiveSuperseded = supersededIdleRef as AgentRef | null;
      if (!leased) {
        if (issuedSession) {
          engine.leaseRegistry.revokeSession(
            issuedSession.sessionId,
            "lease_not_persisted",
            engine.now(),
          );
        }
        if (spawnedAgentRef) {
          await engine.deps.driver.archiveAgent(spawnedAgentRef).catch(() => undefined);
        }
        releaseSlot();
      } else {
        if (
          spawnedAgentRef &&
          (engine.deps.driver.getAgentContextTokens ||
            engine.deps.driver.readRecentActivities)
        ) {
          await engine.stallTriage.sampleAndPersistLeaseBaseline(
            runId,
            attemptId,
            spawnedAgentRef,
          );
        }
        if (toArchiveSuperseded) {
        engine.leaseRegistry.revokeByAgent(
          toArchiveSuperseded,
          "superseded_idle",
          engine.now(),
        );
        const alreadyArchived = engine.isAgentIntentionallyArchived(toArchiveSuperseded);
        engine.markAgentIntentionallyArchived(toArchiveSuperseded);
        const alreadyClosed =
          alreadyArchived ||
          (await engine.deps.driver
            .getAgentState(toArchiveSuperseded)
            .catch(() => null)) === "closed";
        if (!alreadyClosed) {
          let archived = false;
          let archiveError: unknown = null;
          try {
            await engine.deps.driver.archiveAgent(toArchiveSuperseded);
            archived = true;
          } catch (archiveErr) {
            archiveError = archiveErr;
          }
          if (archived) {
            engine.logger.info(
              "dispatch",
              "superseded_idle_archived",
              `Archived superseded idle agent "${toArchiveSuperseded.agentId}" for role "${task.role}"`,
              {
                runId,
                taskId,
                role: task.role,
                agentId: toArchiveSuperseded.agentId,
                details: {
                  attemptId,
                  replacedByAgentId: spawned.agentRef.agentId,
                  transportMode: route.transportMode,
                  fallbackReplaced: fallbackEndpoint !== undefined,
                },
              },
            );
          } else {
            engine.logger.warn(
              "dispatch",
              "superseded_idle_archive_failed",
              `Failed to archive superseded idle agent "${toArchiveSuperseded.agentId}" for role "${task.role}"`,
              {
                runId,
                taskId,
                role: task.role,
                agentId: toArchiveSuperseded.agentId,
                details: {
                  attemptId,
                  replacedByAgentId: spawned.agentRef.agentId,
                  transportMode: route.transportMode,
                  fallbackReplaced: fallbackEndpoint !== undefined,
                  error:
                    archiveError instanceof Error
                      ? archiveError.message
                      : String(archiveError),
                },
              },
            );
          }
        }
        }
      }
    } catch (err) {
      if (engine.deps.logger) {
        engine.logger.error("dispatch", "dispatch_failed", `dispatchReadyTasks(${runId}, ${taskId}) role="${task.role}" failed`, {
          runId,
          taskId,
          role: task.role,
          details: { error: err instanceof Error ? err.message : String(err) },
        });
      } else {
        console.error(
          `[orchestrator] dispatchReadyTasks(${runId}, ${taskId}) role="${task.role}" failed:`,
          err,
        );
      }
      if (!leased && issuedSessionId) {
        engine.leaseRegistry.revokeSession(
          issuedSessionId,
          "dispatch_failed",
          engine.now(),
        );
      }
      if (!leased && spawnedAgentRef) {
        await engine.deps.driver.archiveAgent(spawnedAgentRef).catch(() => undefined);
      }
      releaseSlot();
    }
  }
}

export async function verifyAndCompleteTask(
  engine: OrchestratorEngine,
  params: {
    runId: string;
    taskId: string;
    attemptId: string;
    summary: string;
    expectedArtifacts?: readonly ArtifactEntry[];
    assertions?: readonly AssertionResult[];
    artifactRootDir?: string;
  },
): Promise<
  | {
      ok: true;
      evidence: VerificationEvidence | null;
      enqueuedMerge: boolean;
      piggybackMessages: MemberPendingDelivery[];
    }
  | {
      ok: false;
      code: string;
      message: string;
      details?: Record<string, unknown>;
      hint?: string;
      nextSteps?: string[];
    }
> {
  const { runId, taskId, attemptId, summary } = params;
  const verifyHint =
    "Verification failed; read the failing output, fix it, rerun verifyCommands, and do not resubmit identical evidence.";
  const verifyNextSteps = [
    "Read the failed verification output/evidence via member_task(action=\"show\") or orch_tasks(detail).",
    "Fix the failures and rerun verifyCommands to exit 0; keep the git diff within inScope.",
    "Call member_task(done) with the same active attemptId and corrected evidence; artifact-bundle paths must be under artifacts/<attemptId>/ and in the manifest.",
  ];
  let task: TaskContract | undefined;
  let lease: AttemptLease | undefined;
  let runRepoRoot = engine.deps.worktrees.repoRoot;
  let runNotActiveStatus: RunState["status"] | null = null;
  let parkedLeaseTaskStatus: string | null = null;
  const parkedCompleteFailure = (taskStatus: string | null) => ({
    ok: false as const,
    code: "ERR_INVALID_STATE",
    message: `Task "${taskId}" (attempt "${attemptId}") is parked in "waiting_dependency"; cannot complete task until the captain calls orch_tasks(unpark). Your lease is NOT revoked—keep your work and wait to be resumed, or call member_report.`,
    details: {
      runId,
      taskId,
      attemptId,
      leaseStatus: "waiting_dependency",
      taskStatus,
    },
    hint: `Lease "${attemptId}" is parked in waiting_dependency (not revoked). Do not discard work or re-claim; wait for orch_tasks(action="unpark", taskId="${taskId}") before calling member_task(done), and use member_report for status updates.`,
    nextSteps: [
      `Wait for the captain to call orch_tasks(action="unpark", taskId="${taskId}") to resume your lease in-place`,
      `Use member_report(kind="progress"|"question"|"blocker") to communicate with the captain while parked`,
    ],
  });

  await engine.deps.store.withRunLock(runId, async () => {
    const state = await engine.deps.store.loadSnapshot(runId);
    if (!state) return;
    if (state.status !== "active") {
      runNotActiveStatus = state.status;
      return;
    }
    runRepoRoot = state.repoRoot;
    task = state.tasks[taskId];
    const active = state.leases[attemptId];
    if (
      task &&
      active &&
      task.activeAttemptId === attemptId &&
      active.status === "waiting_dependency"
    ) {
      parkedLeaseTaskStatus = task.status;
      return;
    }
    if (
      task &&
      active &&
      task.activeAttemptId === attemptId &&
      active.status === "active"
    ) {
      lease = active;
    }
  });

  if (runNotActiveStatus !== null) {
    return {
      ok: false,
      code: "ERR_INVALID_STATE",
      message: `Cannot complete task "${taskId}" while run "${runId}" is "${runNotActiveStatus}"`,
      details: { runId, taskId, attemptId, status: runNotActiveStatus },
      hint:
        runNotActiveStatus === "paused"
          ? `Run "${runId}" is paused; stop writing and do not resubmit until it resumes.`
          : `Run "${runId}" is "${runNotActiveStatus}"; actions are blocked until it is active.`,
      nextSteps: [
        "Inspect run status with member_task(action=\"show\") or orch_status.",
        "Stop writing; wait for the run to become active before retrying.",
        "Report a blocker to the Captain if the run stays inactive.",
      ],
    };
  }

  if (parkedLeaseTaskStatus !== null) {
    return parkedCompleteFailure(parkedLeaseTaskStatus);
  }

  if (!task || !lease) {
    return {
      ok: false,
      code: "ERR_LEASE_REVOKED",
      message: `Active lease "${attemptId}" for task "${taskId}" not found`,
      details: { runId, taskId, attemptId },
      hint:
        "This attempt is no longer active; stop writing and never retry with a stale attemptId.",
      nextSteps: [
        "Call member_task(action=\"show\") to inspect current status and attemptId.",
        "Wait for a fresh lease; re-claim only when instructed.",
        "Report a blocker via member_report and do not reuse the old attemptId.",
      ],
    };
  }

  if (task.kind === "review") {
    return {
      ok: false,
      code: "ERR_INVALID_STATE",
      message: `Task "${taskId}" is a review task; submit its verdict via member_verdict instead of member_task(done)`,
      details: { runId, taskId, attemptId, kind: "review" },
      hint: "Review tasks must be concluded with member_verdict, never member_task(done).",
      nextSteps: [
        "Call member_verdict({ runId, taskId, attemptId, verdict: \"pass\" | \"needs_revision\" | \"reject\", summary, findings }).",
        "Use your active review lease attemptId; inspect it with member_task(action=\"show\").",
        "Never call member_task(done) to close a review task.",
      ],
    };
  }

  const baselineDirty = engine.getLeaseBaselineDirty(attemptId);

  let evidence: VerificationEvidence | null = null;
  if (
    task.isolation === "remote-env" ||
    (params.expectedArtifacts && params.expectedArtifacts.length > 0)
  ) {
    const artifactRoot =
      params.artifactRootDir ?? path.join(engine.deps.store.baseDir, runId);
    evidence = await engine.deps.verifier.verifyArtifactBundleTask({
      attemptId,
      expectedArtifacts: params.expectedArtifacts ?? [],
      artifactRootDir: artifactRoot,
      assertions: params.assertions ?? [],
    });
  } else if (task.isolation === "remote-git" && lease.worktreePath === null) {
    // F-M2: fetch remote-git branch into a temporary detached worktree and verify independently
    if (!lease.branchName) {
      return {
        ok: false,
        code: "ERR_VERIFY_FAILED",
        message: `remote-git task "${taskId}" has no branchName to fetch for verification`,
        details: { runId, taskId, attemptId },
        hint: verifyHint,
        nextSteps: verifyNextSteps,
      };
    }
    const repoRoot = runRepoRoot;
    const git = engine.deps.verifier.git;
    const fetched = await git.run(repoRoot, [
      "fetch",
      "origin",
      `${lease.branchName}:refs/heads/${lease.branchName}`,
    ]);
    let refToVerify = `refs/heads/${lease.branchName}`;
    if (fetched.exitCode !== 0) {
      const localCheck = await git.run(repoRoot, [
        "rev-parse",
        "--verify",
        "--quiet",
        refToVerify,
      ]);
      if (localCheck.exitCode !== 0) {
        return {
          ok: false,
          code: "ERR_VERIFY_FAILED",
          message: `Failed to fetch remote-git branch "${lease.branchName}" for independent verification: ${fetched.stderr.trim() || fetched.stdout.trim()}`,
          details: { runId, taskId, attemptId, branchName: lease.branchName },
          hint: verifyHint,
          nextSteps: verifyNextSteps,
        };
      }
    }
    const tmpWtRoot = await mkdtemp(path.join(tmpdir(), "dpo-remote-git-"));
    const tmpWt = path.join(tmpWtRoot, "wt");
    try {
      const added = await git.run(repoRoot, [
        "worktree",
        "add",
        "--detach",
        tmpWt,
        refToVerify,
      ]);
      if (added.exitCode !== 0) {
        return {
          ok: false,
          code: "ERR_VERIFY_FAILED",
          message: `Failed to checkout remote-git branch "${lease.branchName}" for verification: ${added.stderr.trim() || added.stdout.trim()}`,
          details: { runId, taskId, attemptId, branchName: lease.branchName },
          hint: verifyHint,
          nextSteps: verifyNextSteps,
        };
      }
      evidence = await engine.deps.verifier.verifyGitDiffTask({
        task,
        lease,
        worktreePath: tmpWt,
      });
    } finally {
      await git.run(repoRoot, ["worktree", "remove", "--force", tmpWt]).catch(() => undefined);
      await rm(tmpWtRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  const verifiedLease = lease!;
  const verifiedTask = task!;
  const completedRole = verifiedLease.role;
  const completedEpoch = verifiedLease.leaseEpoch;
  let shouldWakeCaptain = true;

  const isBranchlessSharedWorkspace =
    verifiedLease.branchName === null &&
    verifiedLease.worktreePath !== null &&
    (verifiedTask.isolation === "shared-soft" ||
      verifiedTask.isolation === "read-only" ||
      isReadOnlyTaskKind(verifiedTask.kind));

  const completeAfterVerify = async (
    verifiedEvidence: VerificationEvidence | null,
    postDirtyPatch: Readonly<Record<string, string | null>> | null,
    preservedBaseline?: Readonly<Record<string, string>>,
  ): Promise<
    | {
        ok: true;
        evidence: VerificationEvidence | null;
        enqueuedMerge: boolean;
        piggybackMessages: MemberPendingDelivery[];
      }
    | {
        ok: false;
        code: string;
        message: string;
        details?: Record<string, unknown>;
        hint?: string;
        nextSteps?: string[];
      }
  > => {
    const evidence = verifiedEvidence;
    if (evidence && !evidence.allPassed) {
    const verificationDetails =
      evidence.kind === "git-diff"
        ? {
            outOfScopeViolations: evidence.outOfScopeViolations.slice(0, 20),
            failedCommands: evidence.commandsRun
              .filter((run) => !run.passed || run.exitCode !== 0 || run.timedOut)
              .map((run) => ({
                command: run.command,
                exitCode: run.exitCode,
                timedOut: run.timedOut,
              })),
          }
        : {
            failedAssertions: evidence.assertions
              .filter((assertion) => !assertion.passed)
              .map((assertion) => assertion.name)
              .slice(0, 20),
            artifactCount: evidence.artifacts.length,
          };
    return {
      ok: false,
      code: "ERR_VERIFY_FAILED",
      message: `Independent verification failed for task "${taskId}" (attempt "${attemptId}")`,
      details: { runId, taskId, attemptId, ...verificationDetails },
      hint: verifyHint,
      nextSteps: verifyNextSteps,
    };
  }

  if (
    evidence?.kind === "git-diff" &&
    verifiedLease.worktreePath &&
    verifiedLease.branchName &&
    MERGEABLE_KINDS.has(verifiedTask.kind)
  ) {
    // Re-check lease state under lock right before committing so a concurrent
    // park/revoke never mutates the parked branch or returns ERR_LEASE_REVOKED.
    let preCommitFailure:
      | {
          ok: false;
          code: string;
          message: string;
          details?: Record<string, unknown>;
          hint?: string;
          nextSteps?: string[];
        }
      | null = null;
    await engine.deps.store.withRunLock(runId, async () => {
      const current = await engine.deps.store.loadSnapshot(runId);
      if (!current) {
        preCommitFailure = {
          ok: false,
          code: "ERR_LEASE_REVOKED",
          message: `Active lease "${attemptId}" for task "${taskId}" not found`,
          details: { runId, taskId, attemptId },
          hint: "This attempt is no longer active; stop writing and never retry with a stale attemptId.",
          nextSteps: [
            "Call member_task(action=\"show\") to inspect current status and attemptId.",
            "Wait for a fresh lease; re-claim only when instructed.",
            "Report a blocker via member_report and do not reuse the old attemptId.",
          ],
        };
        return;
      }
      if (current.status !== "active") {
        preCommitFailure = {
          ok: false,
          code: "ERR_INVALID_STATE",
          message: `Cannot complete task "${taskId}" while run "${runId}" is "${current.status}"`,
          details: { runId, taskId, attemptId, status: current.status },
          hint:
            current.status === "paused"
              ? `Run "${runId}" is paused; stop writing and do not resubmit until it resumes.`
              : `Run "${runId}" is "${current.status}"; actions are blocked until it is active.`,
          nextSteps: [
            "Inspect run status with member_task(action=\"show\") or orch_status.",
            "Stop writing; wait for the run to become active before retrying.",
            "Report a blocker to the Captain if the run stays inactive.",
          ],
        };
        return;
      }
      const curTask = current.tasks[taskId];
      const curLease = current.leases[attemptId];
      if (
        curTask &&
        curLease &&
        curTask.activeAttemptId === attemptId &&
        curLease.status === "waiting_dependency"
      ) {
        preCommitFailure = parkedCompleteFailure(curTask.status);
        return;
      }
      if (
        !curTask ||
        !curLease ||
        curTask.activeAttemptId !== attemptId ||
        curLease.status !== "active"
      ) {
        preCommitFailure = {
          ok: false,
          code: "ERR_LEASE_REVOKED",
          message: `Active lease "${attemptId}" for task "${taskId}" not found`,
          details: { runId, taskId, attemptId },
          hint: "This attempt is no longer active; stop writing and never retry with a stale attemptId.",
          nextSteps: [
            "Call member_task(action=\"show\") to inspect current status and attemptId.",
            "Wait for a fresh lease; re-claim only when instructed.",
            "Report a blocker via member_report and do not reuse the old attemptId.",
          ],
        };
      }
    });
    if (preCommitFailure) return preCommitFailure;

    // AUD-06: never swallow commitTaskChanges failure; return ERR_VERIFY_FAILED.
    try {
      await engine.worktreesFor(runRepoRoot).commitTaskChanges(
        verifiedLease.worktreePath,
        `orch(${runId}): ${verifiedTask.id} ${verifiedTask.title}`,
      );
    } catch (commitErr) {
      return {
        ok: false,
        code: "ERR_VERIFY_FAILED",
        message: `Failed to commit task changes for "${taskId}" (attempt "${attemptId}"): ${
          commitErr instanceof Error ? commitErr.message : String(commitErr)
        }`,
        details: { runId, taskId, attemptId },
        hint: verifyHint,
        nextSteps: verifyNextSteps,
      };
    }
  }

  let result:
    | {
        ok: true;
        evidence: VerificationEvidence | null;
        enqueuedMerge: boolean;
        piggybackMessages: MemberPendingDelivery[];
      }
    | {
        ok: false;
        code: string;
        message: string;
        details?: Record<string, unknown>;
        hint?: string;
        nextSteps?: string[];
      } = {
    ok: false,
    code: "ERR_LEASE_REVOKED",
    message: "Lease superseded during verification",
    details: { runId, taskId, attemptId },
    hint: "This attempt is no longer active; stop writing and never retry with a stale attemptId.",
    nextSteps: [
      "Call member_task(action=\"show\") to inspect current status and attemptId.",
      "Wait for a fresh lease; re-claim only when instructed.",
      "Report a blocker via member_report and do not reuse the old attemptId.",
    ],
  };

  await engine.deps.store.withRunLock(runId, async () => {
    const current = await engine.deps.store.loadSnapshot(runId);
    if (!current) return;
    const curTask = current.tasks[taskId];
    const curLease = current.leases[attemptId];
    if (
      curTask &&
      curLease &&
      curTask.activeAttemptId === attemptId &&
      curLease.status === "waiting_dependency"
    ) {
      result = parkedCompleteFailure(curTask.status);
      return;
    }
    const ts = engine.now();
    // Drain deliveries scoped to the completing lease BEFORE completeLease
    // calls pruneStaleMemberDeliveries; only persist if completeLease succeeds.
    const drained = drainMemberPendingDeliveries(current, completedRole, ts, {
      epochOverride: completedEpoch,
      attemptIdOverride: attemptId,
    });
    const completed = completeLease(
      drained.state,
      taskId,
      attemptId,
      evidence,
      summary,
      ts,
    );
    if (!completed.ok) {
      result = {
        ok: false,
        code: completed.error.code,
        message: completed.error.message,
        ...(completed.error.details ? { details: completed.error.details } : {}),
      };
      return;
    }

    let nextState = completed.value.state;
    const events: OrchEvent[] = [...completed.value.events];
    let enqueuedMerge = false;

    // F-B2 & L1/L3 merge gating:
    // - L0/L1 forbid MergeQueue entirely.
    // - L3 (contract) requires a completed heterogeneous independent review(pass).
    // - Pending (non-cancelled) review always blocks premature enqueue.
    const modePolicy = MODE_POLICY_TABLE[current.mode];
    const hasPendingReview = Object.values(current.tasks).some(
      (candidate) =>
        candidate.kind === "review" &&
        candidate.reviewedTaskId === taskId &&
        candidate.status !== "cancelled",
    );
    const doneTaskCandidate = nextState.tasks[taskId] ?? task!;
    const requiresIndependentReview =
      modePolicy.requireIndependentReviewForMerge ||
      resolveEffectiveReviewQuorum(current.mode, doneTaskCandidate, current.runOverlay) > 1;
    const reviewSatisfied =
      !requiresIndependentReview ||
      hasIndependentReviewPass(nextState, doneTaskCandidate);

    if (
      modePolicy.allowMergeQueue &&
      reviewSatisfied &&
      evidence?.kind === "git-diff" &&
      lease?.branchName &&
      MERGEABLE_KINDS.has(task!.kind) &&
      !hasPendingReview
    ) {
      const entry: MergeQueueEntry = {
        id: `mq-${taskId}-${ts}`,
        taskId,
        attemptId,
        branchName: lease.branchName,
        resultTreeHash: evidence.resultTreeHash,
        status: "queued",
        conflictFiles: [],
        enqueuedAt: ts,
        updatedAt: ts,
      };
      const mqEvt = appendSystemEvent(
        nextState,
        {
          type: "merge.enqueued",
          entryId: entry.id,
          taskId,
          branchName: entry.branchName,
        },
        ts,
      );
      nextState = {
        ...mqEvt.state,
        mergeQueue: [...mqEvt.state.mergeQueue, entry],
      };
      events.push(mqEvt.event);
      enqueuedMerge = true;
    }

    const doneTask = nextState.tasks[taskId];
    if (doneTask) {
      shouldWakeCaptain = shouldTaskCompletionWakeCaptain(nextState, doneTask);
    }

    engine.releaseLeaseTier(attemptId);
    if (
      isBranchlessSharedWorkspace &&
      verifiedEvidence?.kind === "git-diff" &&
      preservedBaseline !== undefined
    ) {
      // Restore the live baseline captured inside VerifyMutex before releasing
      // the lock so concurrent member_task(done) calls neither expose an
      // undefined window nor overwrite sibling propagations with stale copies.
      engine.setLeaseBaselineDirty(attemptId, { ...preservedBaseline });
    }
    engine.clearFallbackState(runId, taskId);
    await engine.persistAndEmit(nextState, events);
    engine.leaseRegistry.unbindByAttempt(runId, attemptId, {
      lastTaskId: taskId,
      lastLineageRoot:
        doneTaskCandidate.kind !== "review"
          ? resolveTaskLineageRoot(nextState.tasks, doneTaskCandidate)
          : null,
      idleSince: ts,
    });
    result = {
      ok: true,
      evidence,
      enqueuedMerge,
      piggybackMessages: drained.deliveries,
    };
  });

    const completedOut = result as
      | {
          ok: true;
          evidence: VerificationEvidence | null;
          enqueuedMerge: boolean;
          piggybackMessages: MemberPendingDelivery[];
        }
      | {
          ok: false;
          code: string;
          message: string;
          details?: Record<string, unknown>;
          hint?: string;
          nextSteps?: string[];
        };
    // W1-B1: Propagate post-completion hashes of verified shared-soft writes
    // into all other active and review-pending branchless leases on the same
    // repoRoot BEFORE releasing VerifyMutex.
    if (
      completedOut.ok &&
      postDirtyPatch &&
      Object.keys(postDirtyPatch).length > 0
    ) {
      const targetRepo = normalizeRepoRootKey(runRepoRoot);
      const runsToPatch: RunState[] = [];
      const curRunSnap = await engine.deps.store.loadSnapshot(runId).catch(() => null);
      if (curRunSnap) runsToPatch.push(curRunSnap);
      const otherRuns = await engine.listRuns().catch(() => [] as RunState[]);
      for (const r of otherRuns) {
        if (r.runId === runId) continue;
        if (r.status === "closed") continue;
        if (normalizeRepoRootKey(r.repoRoot) !== targetRepo) continue;
        runsToPatch.push(r);
      }
      for (const st of runsToPatch) {
        const isCurrentRun = st.runId === runId;
        for (const otherLease of Object.values(st.leases)) {
          if (isCurrentRun && otherLease.attemptId === attemptId) continue;
          if (otherLease.branchName !== null || otherLease.worktreePath === null) {
            continue;
          }
          if (engine.getLeaseBaselineDirty(otherLease.attemptId) === undefined) {
            continue;
          }
          const otherTask = st.tasks[otherLease.taskId];
          if (!otherTask) continue;
          const isActiveSibling = isNonTerminalLeaseStatus(otherLease.status);
          const isReviewPending =
            otherLease.status === "completed" &&
            otherTask.evidence?.kind === "git-diff" &&
            (otherTask.verdict === null ||
              Object.values(st.tasks).some(
                (t) =>
                  t.kind === "review" &&
                  t.reviewedTaskId === otherTask.id &&
                  t.status !== "cancelled",
              ));
          if (!isActiveSibling && !isReviewPending) continue;
          const filteredPatch: Record<string, string | null> = {};
          for (const [relPath, hash] of Object.entries(postDirtyPatch)) {
            if (matchesSecretGlobLocal(relPath)) continue;
            if (taskOwnInScopeCoversPath(otherTask, relPath)) continue;
            filteredPatch[relPath] = hash;
          }
          if (Object.keys(filteredPatch).length > 0) {
            engine.updateLeaseBaselineDirty(otherLease.attemptId, filteredPatch);
          }
        }
      }
    }
    return completedOut;
  };

  let finalResult: Awaited<ReturnType<typeof completeAfterVerify>>;
  if (isBranchlessSharedWorkspace && !evidence) {
    const wtPath = lease.worktreePath!;
    finalResult = await engine.withRepoVerifyMutex(runRepoRoot, async () => {
      const freshState = await engine.deps.store
        .loadSnapshot(runId)
        .catch(() => null);
      const otherActiveScopes = await collectOtherActiveSharedSoftScopes(
        engine,
        runRepoRoot,
        taskId,
        attemptId,
        freshState,
      );
      const freshBaseline = engine.getLeaseBaselineDirty(attemptId);
      const verifiedEvidence = await engine.deps.verifier.verifyGitDiffTask({
        task: task!,
        lease: lease!,
        worktreePath: wtPath,
        ...(freshBaseline ? { baselineDirty: freshBaseline } : {}),
        ...(otherActiveScopes.length > 0 ? { otherActiveScopes } : {}),
      });
      let postDirtyPatch: Record<string, string | null> | null = null;
      if (
        verifiedEvidence.allPassed &&
        verifiedEvidence.kind === "git-diff" &&
        !isReadOnlyTaskKind(task!.kind) &&
        verifiedEvidence.actualChangedPaths.length > 0
      ) {
        const currentDirty = await captureDirtyFingerprints(
          engine.deps.verifier.git,
          wtPath,
        ).catch(() => null);
        if (currentDirty) {
          postDirtyPatch = {};
          for (const rawPath of verifiedEvidence.actualChangedPaths) {
            const rel = normalizeRelPath(rawPath);
            if (rel.length === 0 || matchesSecretGlobLocal(rel)) continue;
            postDirtyPatch[rel] = currentDirty[rel] ?? null;
          }
        }
      }
      return await completeAfterVerify(verifiedEvidence, postDirtyPatch, freshBaseline);
    });
  } else {
    if (!evidence && lease.worktreePath !== null) {
      evidence = await engine.deps.verifier.verifyGitDiffTask({
        task,
        lease,
        worktreePath: lease.worktreePath,
        ...(baselineDirty ? { baselineDirty } : {}),
      });
    }
    finalResult = await completeAfterVerify(evidence, null);
  }
  if (finalResult.ok) {
    await engine.notifyCaptainWithOptionalTerminal(
      runId,
      `[task_completed] Task "${taskId}" completed by "${completedRole}"${
        finalResult.enqueuedMerge ? " (enqueued for merge)" : ""
      }. Summary: ${summary}`,
      `task_completed:${taskId}:${attemptId}`,
      {
        kind: "task_completed",
        wakeRequired: shouldWakeCaptain,
        taskId,
        attemptId,
        fromRole: completedRole,
      },
    );
  }

  return finalResult;
}

export async function processMergeQueueForRun(
  engine: OrchestratorEngine,
  runId: string,
): Promise<{ processed: boolean; hasMoreQueued: boolean }> {
  let targetEntry: MergeQueueEntry | undefined;
  let integrationBranch = "";
  let smokeCommands: readonly string[] = [];
  let mergeStrategy: RunState["mergeStrategy"] = "rebase";
  let runRepoRoot = engine.deps.mergeQueue.repoRoot;

  await engine.deps.store.withRunLock(runId, async () => {
    const state = await engine.deps.store.loadSnapshot(runId);
    if (!state || state.status !== "active") return;
    runRepoRoot = state.repoRoot;
    const idx = state.mergeQueue.findIndex((e) => e.status === "queued");
    if (idx === -1) return;

    const entry = state.mergeQueue[idx]!;
    const ts = engine.now();
    const updated: MergeQueueEntry = {
      ...entry,
      status: "merging",
      updatedAt: ts,
    };
    const nextQueue = [...state.mergeQueue];
    nextQueue[idx] = updated;
    targetEntry = updated;
    integrationBranch = state.integrationBranch;
    smokeCommands = state.integrationSmokeCommands;
    mergeStrategy = state.mergeStrategy;
    await engine.persistAndEmit(
      { ...state, mergeQueue: nextQueue, updatedAt: ts },
      [],
    );
  });

  if (!targetEntry) return { processed: false, hasMoreQueued: false };
  const entry = targetEntry;

  // AUD-06: outer try/catch guarantees a merge entry never stays stuck in "merging".
  let outcome: Awaited<ReturnType<ReturnType<OrchestratorEngine["mergeQueueFor"]>["processEntry"]>>;
  try {
    outcome = await engine.mergeQueueFor(runRepoRoot).processEntry({
      runId,
      integrationBranch,
      entry,
      smokeCommands,
      strategy: mergeStrategy,
    });
  } catch (err) {
    const summary = `Merge entry "${entry.id}" threw unexpected error: ${
      err instanceof Error ? err.message : String(err)
    }`;
    outcome = { outcome: "failed", summary, error: summary };
  }

  let captainNotice: {
    message: string;
    dedupKey: string;
    kind: string;
    wakeRequired: boolean;
  } | null = null;
  let addedFixTask = false;
  let unblockedLineageTask = false;
  let checkTerminal = false;
  let hasMoreQueued = false;

  await engine.deps.store.withRunLock(runId, async () => {
    const state = await engine.deps.store.loadSnapshot(runId);
    if (!state) return;
    const idx = state.mergeQueue.findIndex((e) => e.id === entry.id);
    if (idx === -1) return;

    const ts = engine.now();
    const nextQueue = [...state.mergeQueue];
    let nextState = state;
    const events: OrchEvent[] = [];

    if (outcome.outcome === "merged") {
      const updated: MergeQueueEntry = {
        ...entry,
        status: "merged",
        conflictFiles: [],
        updatedAt: ts,
      };
      nextQueue[idx] = updated;
      const evt = appendSystemEvent(
        nextState,
        {
          type: "merge.succeeded",
          entryId: updated.id,
          taskId: updated.taskId,
          integrationCommit: outcome.integrationCommit,
        },
        ts,
      );
      nextState = { ...evt.state, mergeQueue: nextQueue };
      events.push(evt.event);
      const wakeRequired = shouldMergeSuccessWakeCaptain(
        nextState,
        entry.taskId,
      );
      captainNotice = {
        message: `[merge_succeeded] Task "${updated.taskId}" merged into "${integrationBranch}" at commit ${outcome.integrationCommit}.`,
        dedupKey: `merge_succeeded:${updated.id}:${outcome.integrationCommit}`,
        kind: "merge_succeeded",
        wakeRequired,
      };
      checkTerminal = true;
    } else if (outcome.outcome === "conflict") {
      const updated: MergeQueueEntry = {
        ...entry,
        status: "conflict",
        conflictFiles: outcome.conflictFiles,
        error: outcome.summary,
        updatedAt: ts,
      };
      nextQueue[idx] = updated;
      const evt = appendSystemEvent(
        nextState,
        {
          type: "merge.conflict",
          entryId: updated.id,
          taskId: updated.taskId,
          conflictFiles: outcome.conflictFiles,
        },
        ts,
      );
      nextState = { ...evt.state, mergeQueue: nextQueue };
      events.push(evt.event);

      const fixScope = deriveMergeFixScope(nextState, entry.taskId, outcome.conflictFiles);
      const fixTaskId = `integrate-${entry.taskId}-${ts}`;
      const added = addTasksToRun(
        nextState,
        [
          {
            id: fixTaskId,
            title: `Resolve merge conflict for ${entry.taskId}`,
            role: "integrator",
            kind: "integration",
            grade: "contract",
            difficulty: "M",
            isolation: "worktree",
            objective: outcome.summary,
            inScope: fixScope,
            outOfScope: [],
            acceptance: ["Resolve all conflict markers and pass smoke checks"],
            verifyCommands: [...smokeCommands],
            after: [],
            maxRepairRounds: 2,
            planApprovalRequired: false,
          },
        ],
        ts,
      );
      let fixNote = "";
      if (added.ok) {
        nextState = added.value.state;
        events.push(...added.value.events);
        addedFixTask = true;
        fixNote = ` Spawned integrator task "${fixTaskId}".`;
      } else {
        const failReason = `Failed to enqueue conflict fix task "${fixTaskId}": ${added.error.code} ${added.error.message}`;
        const escEvt = appendSystemEvent(
          nextState,
          { type: "task.escalated", taskId: updated.taskId, reason: failReason },
          ts,
        );
        nextState = escEvt.state;
        events.push(escEvt.event);
        fixNote = ` ${failReason}`;
      }
      captainNotice = {
        message: `[merge_conflict] Task "${updated.taskId}" hit merge conflict on [${outcome.conflictFiles.join(", ")}]: ${outcome.summary}.${fixNote}`,
        dedupKey: `merge_conflict:${updated.id}:${updated.taskId}:${normalizeDedupSegment([...outcome.conflictFiles].sort().join(","))}`,
        kind: "merge_conflict",
        wakeRequired: true,
      };
    } else if (outcome.outcome === "smoke_failed") {
      const failedSummary = outcome.results
        .filter((r) => !r.passed)
        .map((r) => `${r.command} (exit ${r.exitCode})`)
        .join("; ");
      const updated: MergeQueueEntry = {
        ...entry,
        status: "smoke_failed",
        conflictFiles: [],
        error: failedSummary || "Integration smoke check failed",
        updatedAt: ts,
      };
      nextQueue[idx] = updated;
      const evt = appendSystemEvent(
        nextState,
        {
          type: "task.escalated",
          taskId: updated.taskId,
          reason: `Integration smoke failed: ${updated.error}`,
        },
        ts,
      );
      nextState = { ...evt.state, mergeQueue: nextQueue };
      events.push(evt.event);

      const fixScope = deriveMergeFixScope(nextState, entry.taskId, []);
      const fixTaskId = `smoke-fix-${entry.taskId}-${ts}`;
      const added = addTasksToRun(
        nextState,
        [
          {
            id: fixTaskId,
            title: `Fix integration smoke failure for ${entry.taskId}`,
            role: "integrator",
            kind: "integration",
            grade: "contract",
            difficulty: "M",
            isolation: "worktree",
            objective: `Smoke checks failed after integrating ${entry.taskId}: ${failedSummary}`,
            inScope: fixScope,
            outOfScope: [],
            acceptance: ["All integration smoke commands exit 0"],
            verifyCommands: [...smokeCommands],
            after: [],
            maxRepairRounds: 2,
            planApprovalRequired: false,
          },
        ],
        ts,
      );
      let fixNote = "";
      if (added.ok) {
        nextState = added.value.state;
        events.push(...added.value.events);
        addedFixTask = true;
        fixNote = ` Spawned smoke-fix task "${fixTaskId}".`;
      } else {
        const failReason = `Failed to enqueue smoke-fix task "${fixTaskId}": ${added.error.code} ${added.error.message}`;
        const escEvt = appendSystemEvent(
          nextState,
          { type: "task.escalated", taskId: updated.taskId, reason: failReason },
          ts,
        );
        nextState = escEvt.state;
        events.push(escEvt.event);
        fixNote = ` ${failReason}`;
      }
      captainNotice = {
        message: `[merge_smoke_failed] Task "${updated.taskId}" failed integration smoke checks: ${updated.error}.${fixNote}`,
        dedupKey: `merge_smoke_failed:${updated.id}:${updated.taskId}:${normalizeDedupSegment(updated.error ?? "smoke_failed")}`,
        kind: "merge_smoke_failed",
        wakeRequired: true,
      };
    } else {
      const errorDetail = outcome.error || outcome.summary || "Merge entry failed";
      const updated: MergeQueueEntry = {
        ...entry,
        status: "failed",
        conflictFiles: [],
        error: errorDetail,
        updatedAt: ts,
      };
      nextQueue[idx] = updated;
      const evt = appendSystemEvent(
        nextState,
        {
          type: "task.escalated",
          taskId: updated.taskId,
          reason: `Merge failed for entry "${updated.id}": ${errorDetail}`,
        },
        ts,
      );
      nextState = { ...evt.state, mergeQueue: nextQueue };
      events.push(evt.event);
      captainNotice = {
        message: `[merge_failed] Merge entry "${updated.id}" for task "${updated.taskId}" failed: ${errorDetail}. Status set to "failed"; retry with orch_merge after fixing.`,
        dedupKey: `merge_failed:${updated.id}:${updated.taskId}:${normalizeDedupSegment(errorDetail)}`,
        kind: "merge_failed",
        wakeRequired: true,
      };
      checkTerminal = true;
    }

    const isTerminalMergeOutcome =
      outcome.outcome === "merged" ||
      (outcome.outcome !== "conflict" && outcome.outcome !== "smoke_failed");
    if (isTerminalMergeOutcome && nextState.status === "active") {
      unblockedLineageTask = computeReadyTaskIds(nextState).some((id) => {
        const candidate = nextState.tasks[id];
        if (!candidate || !usesLineageBranch(candidate.isolation)) return false;
        const candidateBranch = `orch/${runId}/${resolveTaskLineageRoot(nextState.tasks, candidate)}`;
        if (candidateBranch !== entry.branchName) return false;
        return !hasLineageConflict(nextState, runId, candidate);
      });
    }

    hasMoreQueued =
      nextState.status === "active" &&
      nextState.mergeQueue.some((e) => e.status === "queued");
    await engine.persistAndEmit(nextState, events);
    engine.logger.info("merge", `entry_${outcome.outcome}`, `Merge entry "${entry.id}" for task "${entry.taskId}" -> ${outcome.outcome}`, {
      runId,
      taskId: entry.taskId,
      details: {
        entryId: entry.id,
        outcome: outcome.outcome,
        addedFixTask,
        integrationBranch,
      },
    });
  });

  if (captainNotice) {
    const notice = captainNotice as {
      message: string;
      dedupKey: string;
      kind: string;
      wakeRequired: boolean;
    };
    if (checkTerminal) {
      await engine.notifyCaptainWithOptionalTerminal(
        runId,
        notice.message,
        notice.dedupKey,
        {
          kind: notice.kind,
          wakeRequired: notice.wakeRequired,
          taskId: entry.taskId,
        },
      );
    } else {
      await engine.notifyCaptain(runId, notice.message, notice.dedupKey, {
        kind: notice.kind,
        wakeRequired: notice.wakeRequired,
        taskId: entry.taskId,
      });
    }
  } else if (checkTerminal) {
    await engine.notifyIfAllTasksTerminal(runId);
  }
  if (addedFixTask || unblockedLineageTask) {
    engine.requestAdvance(runId);
  }
  return { processed: true, hasMoreQueued };
}
