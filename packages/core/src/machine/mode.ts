import {
  agentRefEquals,
  err,
  ok,
  type HumanGate,
  type KernelResult,
  type OrchEvent,
  type PromoteTaskInput,
  type RunMode,
  type RunOverlay,
  type RunState,
  type TaskContract,
  type TaskGrade,
  type TaskIsolation,
  type TaskKind,
  type VerificationPolicy,
} from "@baton/protocol";

export type TierLabel = "L0" | "L1" | "L2" | "L3";

export interface ModePolicy {
  readonly tier: TierLabel;
  readonly mode: RunMode;
  readonly defaultGate: HumanGate;
  readonly lockedGate: HumanGate | null;
  readonly skipBriefAndKickoff: boolean;
  readonly maxActiveTasks: number | null;
  readonly maxConcurrentWriters: number | null;
  readonly allowedGrades: readonly TaskGrade[];
  readonly phase2WriteGrade: TaskGrade | null;
  readonly defaultWriteIsolation: TaskIsolation;
  readonly allowedWriteIsolations: readonly TaskIsolation[];
  readonly allowWorktree: boolean;
  readonly autoEscalateConcurrentWritersToWorktree: boolean;
  readonly allowSharedNotes: boolean;
  readonly allowReviewTasks: boolean;
  readonly allowMergeQueue: boolean;
  readonly requireIndependentReviewForMerge: boolean;
  readonly requireTwoPhasePlanning: boolean;
  readonly verificationPolicy: VerificationPolicy;
}

export interface TierPolicySummary {
  tier: TierLabel;
  mode: RunMode;
  skipBriefAndKickoff: boolean;
  maxActiveTasks: number | null;
  maxConcurrentWriters: number | null;
  allowWorktree: boolean;
  allowSharedNotes: boolean;
  allowReviewTasks: boolean;
  allowMergeQueue: boolean;
  requireIndependentReviewForMerge: boolean;
  allowedWriteIsolations: readonly TaskIsolation[];
}

export const MODE_RANK: Readonly<Record<RunMode, number>> = {
  none: 0,
  delegation: 1,
  team: 2,
  contract: 3,
};

export const MODE_POLICY_TABLE: Readonly<Record<RunMode, ModePolicy>> = {
  none: {
    tier: "L0",
    mode: "none",
    defaultGate: "auto",
    lockedGate: "auto",
    skipBriefAndKickoff: true,
    maxActiveTasks: 0,
    maxConcurrentWriters: 0,
    allowedGrades: [],
    phase2WriteGrade: null,
    defaultWriteIsolation: "shared-soft",
    allowedWriteIsolations: ["shared-soft"],
    allowWorktree: false,
    autoEscalateConcurrentWritersToWorktree: false,
    allowSharedNotes: false,
    allowReviewTasks: false,
    allowMergeQueue: false,
    requireIndependentReviewForMerge: false,
    requireTwoPhasePlanning: false,
    verificationPolicy: {
      allowEmptyForCodeTasks: true,
      defaultSlots: [],
      unitScope: "none",
      requireMinimumSlots: false,
      deliverProtectedBranchGate: "none",
    },
  },
  delegation: {
    tier: "L1",
    mode: "delegation",
    defaultGate: "auto",
    lockedGate: "auto",
    skipBriefAndKickoff: true,
    maxActiveTasks: 4,
    maxConcurrentWriters: 1,
    allowedGrades: ["light"],
    phase2WriteGrade: null,
    defaultWriteIsolation: "shared-soft",
    allowedWriteIsolations: ["shared-soft"],
    allowWorktree: false,
    autoEscalateConcurrentWritersToWorktree: false,
    allowSharedNotes: true,
    allowReviewTasks: false,
    allowMergeQueue: false,
    requireIndependentReviewForMerge: false,
    requireTwoPhasePlanning: false,
    verificationPolicy: {
      allowEmptyForCodeTasks: true,
      defaultSlots: ["typecheck", "lint"],
      unitScope: "none",
      requireMinimumSlots: false,
      deliverProtectedBranchGate: "none",
    },
  },
  team: {
    tier: "L2",
    mode: "team",
    defaultGate: "brief-confirm",
    lockedGate: null,
    skipBriefAndKickoff: false,
    maxActiveTasks: null,
    maxConcurrentWriters: 3,
    allowedGrades: ["light", "contract"],
    phase2WriteGrade: null,
    defaultWriteIsolation: "shared-soft",
    allowedWriteIsolations: ["shared-soft", "remote-env", "remote-git"],
    allowWorktree: false,
    autoEscalateConcurrentWritersToWorktree: false,
    allowSharedNotes: true,
    allowReviewTasks: true,
    allowMergeQueue: false,
    requireIndependentReviewForMerge: false,
    requireTwoPhasePlanning: false,
    verificationPolicy: {
      allowEmptyForCodeTasks: true,
      defaultSlots: ["typecheck", "lint", "unit"],
      unitScope: "byPathOrFast",
      requireMinimumSlots: false,
      deliverProtectedBranchGate: "none",
    },
  },
  contract: {
    tier: "L3",
    mode: "contract",
    defaultGate: "brief-confirm",
    lockedGate: null,
    skipBriefAndKickoff: false,
    maxActiveTasks: null,
    maxConcurrentWriters: null,
    allowedGrades: ["light", "contract"],
    phase2WriteGrade: "contract",
    defaultWriteIsolation: "worktree",
    allowedWriteIsolations: ["worktree", "remote-env", "remote-git"],
    allowWorktree: true,
    autoEscalateConcurrentWritersToWorktree: false,
    allowSharedNotes: true,
    allowReviewTasks: true,
    allowMergeQueue: true,
    requireIndependentReviewForMerge: true,
    requireTwoPhasePlanning: true,
    verificationPolicy: {
      allowEmptyForCodeTasks: false,
      defaultSlots: ["typecheck", "lint", "unit"],
      unitScope: "byPathOrFast",
      requireMinimumSlots: true,
      deliverProtectedBranchGate: "block_or_confirm",
    },
  },
};

export function getModePolicy(mode: RunMode): ModePolicy {
  return MODE_POLICY_TABLE[mode];
}

export function summarizeTierPolicy(mode: RunMode): TierPolicySummary {
  const policy = MODE_POLICY_TABLE[mode];
  return {
    tier: policy.tier,
    mode: policy.mode,
    skipBriefAndKickoff: policy.skipBriefAndKickoff,
    maxActiveTasks: policy.maxActiveTasks,
    maxConcurrentWriters: policy.maxConcurrentWriters,
    allowWorktree: policy.allowWorktree,
    allowSharedNotes: policy.allowSharedNotes,
    allowReviewTasks: policy.allowReviewTasks,
    allowMergeQueue: policy.allowMergeQueue,
    requireIndependentReviewForMerge: policy.requireIndependentReviewForMerge,
    allowedWriteIsolations: [...policy.allowedWriteIsolations],
  };
}

const VALID_MODES: ReadonlySet<RunMode> = new Set([
  "none",
  "delegation",
  "team",
  "contract",
]);

const READ_ONLY_KINDS: ReadonlySet<TaskKind> = new Set([
  "research",
  "review",
  "architecture",
]);

const WRITE_KINDS: ReadonlySet<TaskKind> = new Set([
  "implementation",
  "repair",
  "integration",
]);

const WORKSPACE_WRITER_KINDS: ReadonlySet<TaskKind> = new Set([
  "implementation",
  "repair",
  "integration",
  "skeleton",
]);

const REMOTE_ENV_KINDS: ReadonlySet<TaskKind> = new Set([
  "verification",
  "custom",
]);

const NON_TERMINAL_LEASE_STATUSES: ReadonlySet<string> = new Set([
  "active",
  "waiting_dependency",
  "stalled",
  "interrupted",
  "host_offline",
]);

const BLOCKING_MERGE_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "merging",
  "conflict",
  "smoke_failed",
  "failed",
]);

export function isReadOnlyTaskKind(kind: TaskKind): boolean {
  return READ_ONLY_KINDS.has(kind);
}

/**
 * Phase-2 implementation write kinds (excludes `skeleton`).
 * Used for L3 contract-grade / isolation enforcement so phase-1 `skeleton`
 * tasks may remain `light`.
 */
export function isWriteTaskKind(kind: TaskKind): boolean {
  return WRITE_KINDS.has(kind);
}

export function isPhase2WriteKind(kind: TaskKind): boolean {
  return WRITE_KINDS.has(kind);
}

/**
 * Any task kind that mutates workspace files and produces mergeable branches
 * (`implementation`, `repair`, `integration`, `skeleton`).
 */
export function isWorkspaceWriterKind(kind: TaskKind): boolean {
  return WORKSPACE_WRITER_KINDS.has(kind);
}

export function isMergeableTaskKind(kind: TaskKind): boolean {
  return WORKSPACE_WRITER_KINDS.has(kind);
}

export function resolveEffectiveReviewQuorum(
  mode: RunMode,
  task: Pick<TaskContract, "reviewQuorum" | "difficulty" | "kind">,
  runOverlay?: Pick<RunOverlay, "reviewQuorum">,
): 1 | 2 {
  const baseQuorum: 1 | 2 =
    task.reviewQuorum === 1 || task.reviewQuorum === 2
      ? task.reviewQuorum
      : mode === "contract" &&
          isPhase2WriteKind(task.kind) &&
          (task.difficulty === "L" || task.difficulty === "X")
        ? 2
        : 1;
  // RunOverlay may only tighten reviewQuorum, never downgrade the base floor.
  return Math.max(baseQuorum, runOverlay?.reviewQuorum ?? 1) as 1 | 2;
}

/**
 * Effective max concurrent writers after applying `state.runOverlay.maxConcurrentWriters`:
 * - When the mode policy has no cap (`null`, e.g. L3), use `runOverlay.maxConcurrentWriters` if set.
 * - Otherwise cap by `Math.min(policyMax, runOverlay.maxConcurrentWriters ?? Infinity)`.
 */
export function resolveEffectiveMaxConcurrentWriters(
  state: Pick<RunState, "mode" | "runOverlay">,
): number | null {
  const policyMax = MODE_POLICY_TABLE[state.mode].maxConcurrentWriters;
  const overlayMax = state.runOverlay?.maxConcurrentWriters;
  if (policyMax === null) {
    return overlayMax !== undefined ? overlayMax : null;
  }
  if (overlayMax === undefined) {
    return policyMax;
  }
  return Math.min(policyMax, overlayMax);
}

export function hasIndependentReviewPass(
  state: RunState,
  task: TaskContract,
): boolean {
  if (task.status === "escalated") {
    return false;
  }
  const required = resolveEffectiveReviewQuorum(
    state.mode,
    task,
    state.runOverlay,
  );
  const doneReviews = Object.values(state.tasks).filter((candidate) => {
    if (candidate.kind !== "review") return false;
    if (candidate.reviewedTaskId !== task.id) return false;
    if (candidate.status !== "done") return false;
    if (!candidate.verdict) return false;
    if (
      task.evidence?.kind === "git-diff" &&
      candidate.verdict.verdictStartTreeHash !== task.evidence.resultTreeHash
    ) {
      return false;
    }
    return true;
  });

  if (
    doneReviews.some(
      (candidate) =>
        candidate.verdict!.verdict === "reject" ||
        candidate.verdict!.verdict === "needs_revision",
    )
  ) {
    return false;
  }

  const qualifying = doneReviews.filter((candidate) => {
    const verdict = candidate.verdict!;
    if (verdict.verdict !== "pass") return false;
    if (candidate.role === task.role) return false;
    if (verdict.reviewerRole === task.role) return false;
    if (task.authorRole !== null && verdict.reviewerRole === task.authorRole) {
      return false;
    }
    if (
      task.authorAgentRef !== null &&
      agentRefEquals(task.authorAgentRef, verdict.reviewerRef)
    ) {
      return false;
    }
    return true;
  });

  if (required === 1) {
    return qualifying.length >= 1;
  }

  // Dual quorum requires at least 2 distinct independent review tasks whose
  // reviewers differ in both reviewerRole and reviewerRef.
  for (let i = 0; i < qualifying.length; i += 1) {
    const a = qualifying[i]!.verdict!;
    for (let j = i + 1; j < qualifying.length; j += 1) {
      const b = qualifying[j]!.verdict!;
      if (
        a.reviewerRole !== b.reviewerRole &&
        !agentRefEquals(a.reviewerRef, b.reviewerRef)
      ) {
        return true;
      }
    }
  }
  return false;
}

function isRemoteHost(host?: string): boolean {
  if (host === undefined) return false;
  const normalized = host.trim().toLowerCase();
  return normalized.length > 0 && normalized !== "local";
}

/**
 * Default isolation for a task according to MODE_POLICY_TABLE.
 *
 * `host` keeps backward compatibility with the caller-provided host label;
 * `hostIsRemote` lets callers signal a remote host without a host name
 * (optional, defaults to false).
 * `concurrentWriters` is kept for signature compatibility; auto-escalation
 * only fires if a mode policy enables `autoEscalateConcurrentWritersToWorktree`.
 * `requestedTemplateIsolation` silently clamps role-template `worktree` defaults
 * to `"shared-soft"` whenever `!policy.allowWorktree` (non-remote, non-read-only).
 */
export function resolveDefaultIsolation(
  mode: RunMode,
  kind: TaskKind,
  host?: string | boolean,
  hostIsRemote?: boolean,
  concurrentWriters?: number,
  requestedTemplateIsolation?: TaskIsolation,
): TaskIsolation {
  const remote =
    hostIsRemote === true ||
    (typeof host === "boolean" ? host : isRemoteHost(host));
  if (remote) {
    if (READ_ONLY_KINDS.has(kind)) return "read-only";
    // Device / GUI actions (CUA, Windows UI tests, custom probes) stay in the
    // remote environment; code edits sync over git into the control plane queue.
    return REMOTE_ENV_KINDS.has(kind) ? "remote-env" : "remote-git";
  }

  if (READ_ONLY_KINDS.has(kind)) return "read-only";

  const policy = MODE_POLICY_TABLE[mode];
  if (requestedTemplateIsolation !== undefined) {
    if (requestedTemplateIsolation === "worktree" && !policy.allowWorktree) {
      return "shared-soft";
    }
    if (policy.allowedWriteIsolations.includes(requestedTemplateIsolation)) {
      return requestedTemplateIsolation;
    }
    return policy.defaultWriteIsolation;
  }

  if (
    policy.autoEscalateConcurrentWritersToWorktree &&
    WORKSPACE_WRITER_KINDS.has(kind) &&
    concurrentWriters !== undefined &&
    concurrentWriters >= 2
  ) {
    return "worktree";
  }

  return policy.defaultWriteIsolation;
}

export interface ModeTransitionBlockers {
  sharedSoftWriteLeases: string[];
  activeWorktrees: string[];
  activeContractLeases: string[];
  pendingReviews: string[];
  mergeQueue: string[];
  incompatibleTasks: string[];
}

function hasMergedMergeEntry(state: RunState, taskId: string): boolean {
  return state.mergeQueue.some(
    (entry) => entry.taskId === taskId && entry.status === "merged",
  );
}

function hasMergedRepairSuccessor(state: RunState, rootTaskId: string): boolean {
  const visited = new Set<string>([rootTaskId]);
  const queue: string[] = [rootTaskId];
  const allTasks = Object.values(state.tasks);

  while (queue.length > 0) {
    const currentId = queue.shift()!;
    const reviewIds = new Set<string>();
    for (const candidate of allTasks) {
      if (candidate.kind === "review" && candidate.reviewedTaskId === currentId) {
        reviewIds.add(candidate.id);
      }
    }
    if (reviewIds.size === 0) continue;

    for (const candidate of allTasks) {
      if (candidate.kind !== "repair" || candidate.repairRound <= 0) continue;
      if (visited.has(candidate.id)) continue;
      if (!candidate.after.some((depId) => reviewIds.has(depId))) continue;
      if (hasMergedMergeEntry(state, candidate.id)) {
        return true;
      }
      visited.add(candidate.id);
      queue.push(candidate.id);
    }
  }
  return false;
}

function buildAncestorMapForMode(
  tasks: Record<string, TaskContract>,
): Map<string, Set<string>> {
  const memo = new Map<string, Set<string>>();
  const visit = (id: string, visiting: Set<string>): Set<string> => {
    const cached = memo.get(id);
    if (cached) return cached;
    const result = new Set<string>();
    if (visiting.has(id)) return result;
    visiting.add(id);
    const task = tasks[id];
    if (task) {
      for (const dep of task.after) {
        if (!Object.prototype.hasOwnProperty.call(tasks, dep)) continue;
        result.add(dep);
        for (const anc of visit(dep, visiting)) {
          result.add(anc);
        }
      }
    }
    visiting.delete(id);
    memo.set(id, result);
    return result;
  };
  for (const id of Object.keys(tasks)) {
    visit(id, new Set());
  }
  return memo;
}

export function inspectModeTransitionBlockers(
  state: RunState,
  targetMode: RunMode,
): ModeTransitionBlockers {
  const sharedSoftWriteLeases: string[] = [];
  const activeWorktrees: string[] = [];
  const activeContractLeases: string[] = [];
  const pendingReviews: string[] = [];
  const mergeQueue: string[] = [];
  const incompatibleTasks: string[] = [];
  const worktreeTaskIds = new Set<string>();
  const targetPolicy = MODE_POLICY_TABLE[targetMode];
  const isDowngrade = MODE_RANK[targetMode] < MODE_RANK[state.mode];

  for (const lease of Object.values(state.leases)) {
    const task = state.tasks[lease.taskId];
    const isNonTerminalLease = NON_TERMINAL_LEASE_STATUSES.has(lease.status);
    if (isNonTerminalLease) {
      if (
        targetMode === "contract" &&
        task &&
        isWorkspaceWriterKind(task.kind) &&
        task.isolation === "shared-soft"
      ) {
        sharedSoftWriteLeases.push(lease.attemptId);
      }
      if (lease.branchName !== null || task?.isolation === "worktree") {
        activeWorktrees.push(lease.attemptId);
        worktreeTaskIds.add(lease.taskId);
      }
      if (task?.grade === "contract") {
        activeContractLeases.push(lease.attemptId);
      }
    } else if (lease.branchName !== null) {
      const mergedOrCancelled =
        !task ||
        task.status === "cancelled" ||
        hasMergedMergeEntry(state, task.id) ||
        (task.repairRound > 0 && hasMergedRepairSuccessor(state, task.id));
      if (!mergedOrCancelled) {
        activeWorktrees.push(lease.attemptId);
        worktreeTaskIds.add(lease.taskId);
      }
    }
  }

  const nonTerminalTasks = Object.values(state.tasks).filter(
    (task) => task.status !== "done" && task.status !== "cancelled",
  );

  for (const task of nonTerminalTasks) {
    if (task.kind === "review") {
      pendingReviews.push(task.id);
    }
    if (task.isolation === "worktree" && !worktreeTaskIds.has(task.id)) {
      activeWorktrees.push(task.id);
      worktreeTaskIds.add(task.id);
    }

    if (isDowngrade && targetMode === "none") {
      incompatibleTasks.push(`${task.id}:non-terminal(${task.status})`);
    } else if (isDowngrade && targetMode === "delegation") {
      if (task.grade !== "light") {
        incompatibleTasks.push(`${task.id}:grade=${task.grade}`);
      }
      if (task.isolation === "worktree") {
        incompatibleTasks.push(`${task.id}:isolation=worktree`);
      }
    } else if (targetMode === "contract" && isPhase2WriteKind(task.kind)) {
      const reasons: string[] = [];
      if (task.grade !== "contract") {
        reasons.push(`grade=${task.grade}`);
      }
      if (!targetPolicy.allowedWriteIsolations.includes(task.isolation)) {
        reasons.push(`isolation=${task.isolation}`);
      }
      if (!task.inScope.some((entry) => entry.trim().length > 0)) {
        reasons.push("inScope=empty");
      }
      if (reasons.length > 0) {
        incompatibleTasks.push(`${task.id}:${reasons.join(",")}`);
      }
    }
  }

  if (isDowngrade && targetMode === "delegation") {
    if (
      targetPolicy.maxActiveTasks !== null &&
      nonTerminalTasks.length > targetPolicy.maxActiveTasks
    ) {
      incompatibleTasks.push(
        `activeTasks=${nonTerminalTasks.length}>${targetPolicy.maxActiveTasks}`,
      );
    }
    const ancestors = buildAncestorMapForMode(state.tasks);
    const writers = nonTerminalTasks
      .filter((t) => isWorkspaceWriterKind(t.kind))
      .sort((a, b) => a.id.localeCompare(b.id));
    for (let i = 0; i < writers.length; i += 1) {
      for (let j = i + 1; j < writers.length; j += 1) {
        const a = writers[i]!;
        const b = writers[j]!;
        const aDependsOnB = ancestors.get(a.id)?.has(b.id) ?? false;
        const bDependsOnA = ancestors.get(b.id)?.has(a.id) ?? false;
        if (!aDependsOnB && !bDependsOnA) {
          incompatibleTasks.push(`concurrentWriters:${a.id},${b.id}`);
        }
      }
    }
  }

  for (const entry of state.mergeQueue) {
    if (BLOCKING_MERGE_STATUSES.has(entry.status)) {
      mergeQueue.push(entry.id);
    }
  }

  return {
    sharedSoftWriteLeases: sharedSoftWriteLeases.sort(),
    activeWorktrees: activeWorktrees.sort(),
    activeContractLeases: activeContractLeases.sort(),
    pendingReviews: pendingReviews.sort(),
    mergeQueue: mergeQueue.sort(),
    incompatibleTasks: incompatibleTasks.sort(),
  };
}

export function transitionRunMode(
  state: RunState,
  targetMode: RunMode,
  now: number,
): KernelResult<{ state: RunState; events: OrchEvent[] }> {
  if (state.status === "closed") {
    return err(
      "ERR_INVALID_STATE",
      `Cannot change mode of closed run "${state.runId}"`,
      { runId: state.runId, mode: state.mode, targetMode },
    );
  }

  if (!VALID_MODES.has(targetMode)) {
    return err("ERR_INVALID_STATE", `Unknown run mode "${String(targetMode)}"`, {
      runId: state.runId,
      targetMode,
    });
  }

  if (state.mode === targetMode) {
    return ok({ state, events: [] });
  }

  const fromRank = MODE_RANK[state.mode];
  const toRank = MODE_RANK[targetMode];
  const blockers = inspectModeTransitionBlockers(state, targetMode);

  // Upgrade into L3 (contract) requires zero in-flight shared-soft write leases
  // and no incompatible non-terminal phase-2 write tasks.
  if (
    targetMode === "contract" &&
    (blockers.sharedSoftWriteLeases.length > 0 ||
      blockers.incompatibleTasks.length > 0)
  ) {
    const parts: string[] = [];
    if (blockers.sharedSoftWriteLeases.length > 0) {
      parts.push(
        `active shared-soft write lease(s) [${blockers.sharedSoftWriteLeases.join(", ")}]`,
      );
    }
    if (blockers.incompatibleTasks.length > 0) {
      parts.push(
        `incompatible phase-2 write task(s) [${blockers.incompatibleTasks.join(", ")}]`,
      );
    }
    return err(
      "ERR_INVALID_STATE",
      `Cannot escalate run "${state.runId}" from "${state.mode}" to "contract": ${parts.join("; ")}`,
      {
        runId: state.runId,
        from: state.mode,
        to: targetMode,
        sharedSoftWriteLeases: blockers.sharedSoftWriteLeases.length,
        incompatibleTasksCount: blockers.incompatibleTasks.length,
        blockers: {
          sharedSoftWriteLeases: blockers.sharedSoftWriteLeases,
          incompatibleTasks: blockers.incompatibleTasks,
        },
      },
    );
  }

  // Downgrade to a lower tier requires clean worktrees, contract leases, reviews, merge queue, and compatible queued tasks.
  if (toRank < fromRank) {
    const parts: string[] = [];
    if (blockers.activeWorktrees.length > 0) {
      parts.push(`activeWorktrees=${blockers.activeWorktrees.length} (${blockers.activeWorktrees.join(", ")})`);
    }
    if (blockers.activeContractLeases.length > 0) {
      parts.push(`activeContractLeases=${blockers.activeContractLeases.length} (${blockers.activeContractLeases.join(", ")})`);
    }
    if (blockers.pendingReviews.length > 0) {
      parts.push(`pendingReviews=${blockers.pendingReviews.length} (${blockers.pendingReviews.join(", ")})`);
    }
    if (blockers.mergeQueue.length > 0) {
      parts.push(`mergeQueue=${blockers.mergeQueue.length} (${blockers.mergeQueue.join(", ")})`);
    }
    if (blockers.incompatibleTasks.length > 0) {
      parts.push(`incompatibleTasks=${blockers.incompatibleTasks.length} (${blockers.incompatibleTasks.join(", ")})`);
    }
    if (parts.length > 0) {
      return err(
        "ERR_INVALID_STATE",
        `Cannot downgrade run "${state.runId}" from "${state.mode}" to "${targetMode}": ${parts.join("; ")}`,
        {
          runId: state.runId,
          from: state.mode,
          to: targetMode,
          activeWorktrees: blockers.activeWorktrees.length,
          activeContractLeases: blockers.activeContractLeases.length,
          pendingReviews: blockers.pendingReviews.length,
          mergeQueueCount: blockers.mergeQueue.length,
          incompatibleTasksCount: blockers.incompatibleTasks.length,
          blockers: {
            activeWorktrees: blockers.activeWorktrees,
            activeContractLeases: blockers.activeContractLeases,
            pendingReviews: blockers.pendingReviews,
            mergeQueue: blockers.mergeQueue,
            incompatibleTasks: blockers.incompatibleTasks,
          },
        },
      );
    }
  }

  const targetPolicy = MODE_POLICY_TABLE[targetMode];
  const nextSeq = state.eventSeq + 1;
  const events: OrchEvent[] = [
    {
      seq: nextSeq,
      runId: state.runId,
      at: now,
      type: "run.mode_changed",
      from: state.mode,
      to: targetMode,
    },
  ];

  const nextState: RunState = {
    ...state,
    mode: targetMode,
    gate: targetPolicy.lockedGate ?? state.gate,
    eventSeq: nextSeq,
    updatedAt: now,
  };

  return ok({ state: nextState, events });
}

export function promoteTaskToContract(
  state: RunState,
  input: PromoteTaskInput,
  now: number,
  hostIsRemote?: boolean,
): KernelResult<{ state: RunState; task: TaskContract; events: OrchEvent[] }> {
  if (state.status === "closed") {
    return err(
      "ERR_INVALID_STATE",
      `Cannot promote tasks in closed run "${state.runId}"`,
      { runId: state.runId, taskId: input.taskId },
    );
  }

  if (input.runId !== state.runId) {
    return err(
      "ERR_INVALID_STATE",
      `Promote input targets run "${input.runId}", not "${state.runId}"`,
      { runId: state.runId, inputRunId: input.runId },
    );
  }

  const policy = MODE_POLICY_TABLE[state.mode];
  if (!policy.allowedGrades.includes("contract")) {
    return err(
      "ERR_TIER_LIMIT",
      `${policy.tier} (${state.mode}) only allows light tasks; escalate to L2 (team) before promoting task "${input.taskId}" to contract`,
      {
        runId: state.runId,
        taskId: input.taskId,
        mode: state.mode,
        tier: policy.tier,
        recommendedMode: "team",
      },
    );
  }

  const task = state.tasks[input.taskId];
  if (!task) {
    return err("ERR_NOT_FOUND", `Task "${input.taskId}" not found`, {
      runId: state.runId,
      taskId: input.taskId,
    });
  }

  if (task.grade !== "light") {
    return err(
      "ERR_INVALID_STATE",
      `Task "${task.id}" is already grade "${task.grade}"; promote applies only to light tasks`,
      { runId: state.runId, taskId: task.id, grade: task.grade },
    );
  }

  const missing: string[] = [];
  if (!input.inScope.some((entry) => entry.trim().length > 0)) {
    missing.push("inScope");
  }
  if (!input.verifyCommands.some((entry) => entry.trim().length > 0)) {
    missing.push("verifyCommands");
  }
  if (!input.acceptance.some((entry) => entry.trim().length > 0)) {
    missing.push("acceptance");
  }
  if (missing.length > 0) {
    return err(
      "ERR_CONTRACT_VIOLATION",
      `Cannot promote task "${task.id}" to contract without non-empty ${missing.join(", ")}`,
      { runId: state.runId, taskId: task.id, missing },
    );
  }

  if (input.isolation === "worktree" && !policy.allowWorktree) {
    return err(
      "ERR_TIER_LIMIT",
      `${policy.tier} (${state.mode}) forbids worktree isolation for promoting task "${task.id}"; escalate to L3 (contract)`,
      {
        runId: state.runId,
        taskId: task.id,
        mode: state.mode,
        tier: policy.tier,
        isolation: input.isolation,
        recommendedMode: "contract",
      },
    );
  }

  const nextIsolation =
    input.isolation ??
    resolveDefaultIsolation(state.mode, task.kind, undefined, hostIsRemote);

  if (
    isWriteTaskKind(task.kind) &&
    !policy.allowedWriteIsolations.includes(nextIsolation)
  ) {
    return err(
      "ERR_TIER_LIMIT",
      `${policy.tier} (${state.mode}) requires write task "${task.id}" isolation in [${policy.allowedWriteIsolations.join(", ")}], got "${nextIsolation}"`,
      {
        runId: state.runId,
        taskId: task.id,
        mode: state.mode,
        tier: policy.tier,
        isolation: nextIsolation,
        allowedWriteIsolations: [...policy.allowedWriteIsolations],
        ...(state.mode !== "contract" ? { recommendedMode: "contract" } : {}),
      },
    );
  }

  const nextRevision = task.contractRevision + 1;
  const nextTask: TaskContract = {
    ...task,
    grade: "contract",
    inScope: [...input.inScope],
    outOfScope:
      input.outOfScope !== undefined ? [...input.outOfScope] : task.outOfScope,
    acceptance: [...input.acceptance],
    verifyCommands: [...input.verifyCommands],
    isolation: nextIsolation,
    contractRevision: nextRevision,
    updatedAt: now,
  };

  const nextSeq = state.eventSeq + 1;
  const events: OrchEvent[] = [
    {
      seq: nextSeq,
      runId: state.runId,
      at: now,
      type: "task.amended",
      taskId: task.id,
      contractRevision: nextRevision,
    },
  ];

  const nextState: RunState = {
    ...state,
    tasks: { ...state.tasks, [task.id]: nextTask },
    eventSeq: nextSeq,
    updatedAt: now,
  };

  return ok({ state: nextState, task: nextTask, events });
}
