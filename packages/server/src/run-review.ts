import {
  formatAgentRef,
  type RunMode,
  type RunState,
  type TaskContract,
} from "@baton/protocol";
import {
  isRoleAllowedForReview,
  resolveAllowedReviewRoles,
  resolveFinalReviewQuorum,
} from "@baton/core";
import type { KernelVerifier } from "@baton/isolation";
import { captureCurrentWorkingTree } from "./run-baseline.js";

export type FinalReviewScope = "run" | "delivery";

export type FinalReviewBlockerReason =
  | "implementation_incomplete"
  | "final_review_required"
  | "final_review_stale_or_not_passed"
  | "final_review_quorum_incomplete"
  | "final_review_target_unavailable";

export interface FinalReviewBlocker {
  code: "ERR_REVIEW_GATE_PENDING";
  message: string;
  hint: string;
  nextSteps: string[];
  details: Record<string, unknown>;
}

export interface FinalReviewTarget {
  head: string | null;
  treeHash: string | null;
  changedPaths: string[];
}

export interface FinalReviewProgress {
  scope: FinalReviewScope;
  quorum: 0 | 1 | 2;
  allowedRoles: string[];
  passedCount: number;
  passedMemberIds: string[];
  passedRoles: string[];
  rejectedOrNeedsRevisionCount: number;
  activeReviewTaskIds: string[];
  latestReviewTaskId: string | null;
  latestReviewStatus: TaskContract["status"] | null;
  satisfied: boolean;
}

export function finalReviewScopeForMode(mode: RunMode): FinalReviewScope | null {
  if (mode === "team") return "run";
  if (mode === "contract") return "delivery";
  return null;
}

export function scopeMatchesFinalReview(
  state: Pick<RunState, "mode" | "reviewPolicy" | "teamTopology">,
  task: TaskContract,
  scope: FinalReviewScope,
): boolean {
  return (
    task.kind === "review" &&
    isRoleAllowedForReview(state, task.role, scope) &&
    (task.reviewScope === scope ||
      (task.reviewScope === undefined && task.reviewedTaskId === undefined))
  );
}

function requiredWrites(state: RunState): TaskContract[] {
  return Object.values(state.tasks).filter(
    (task) =>
      task.kind !== "review" &&
      task.kind !== "research" &&
      task.kind !== "architecture",
  );
}

/** The dedicated final review is evaluated separately from slice quorums. */
export function hasSliceTasksRequiringFinalReview(state: RunState): boolean {
  return requiredWrites(state).length > 0;
}

export function summarizeFinalReviewProgress(params: {
  state: RunState;
  scope: FinalReviewScope;
  targetHead: string | null;
  targetTreeHash: string | null;
}): FinalReviewProgress {
  const { state, scope, targetHead, targetTreeHash } = params;
  const quorum = resolveFinalReviewQuorum(state, scope);
  const allowedRoles = resolveAllowedReviewRoles(state, scope);

  const reviews = Object.values(state.tasks)
    .filter(
      (task) =>
        task.status !== "cancelled" &&
        scopeMatchesFinalReview(state, task, scope),
    )
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));

  const latest = reviews.at(-1) ?? null;
  const activeReviewTaskIds = reviews
    .filter((task) => task.status !== "done")
    .map((task) => task.id);

  if (quorum === 0) {
    return {
      scope,
      quorum,
      allowedRoles,
      passedCount: 0,
      passedMemberIds: [],
      passedRoles: [],
      rejectedOrNeedsRevisionCount: 0,
      activeReviewTaskIds,
      latestReviewTaskId: latest?.id ?? null,
      latestReviewStatus: latest?.status ?? null,
      satisfied: true,
    };
  }

  // Group done verdicts matching the current target tree/HEAD by distinct member instance.
  // Keeping each member's latest verdict prevents duplicate passes from the same member
  // from satisfying quorum=2, and any new commit/tree hash automatically invalidates prior passes.
  const latestByMember = new Map<
    string,
    { verdict: "pass" | "needs_revision" | "reject"; role: string; submittedAt: number }
  >();
  for (const task of reviews) {
    if (task.status !== "done" || !task.verdict) continue;
    if (!isRoleAllowedForReview(state, task.verdict.reviewerRole, scope)) continue;
    const headMatches = targetHead === null || task.reviewTargetHead === targetHead;
    const treeMatches =
      targetTreeHash === null ||
      task.verdict.verdictStartTreeHash === targetTreeHash;
    if (!headMatches || !treeMatches) continue;
    const memberKey = formatAgentRef(task.verdict.reviewerRef);
    const prev = latestByMember.get(memberKey);
    if (!prev || task.verdict.submittedAt >= prev.submittedAt) {
      latestByMember.set(memberKey, {
        verdict: task.verdict.verdict,
        role: task.verdict.reviewerRole,
        submittedAt: task.verdict.submittedAt,
      });
    }
  }

  const passedMemberIds: string[] = [];
  const passedRoles: string[] = [];
  let rejectedOrNeedsRevisionCount = 0;
  for (const [memberKey, entry] of latestByMember.entries()) {
    if (entry.verdict === "pass") {
      passedMemberIds.push(memberKey);
      passedRoles.push(entry.role);
    } else {
      rejectedOrNeedsRevisionCount += 1;
    }
  }

  const satisfied =
    rejectedOrNeedsRevisionCount === 0 && passedMemberIds.length >= quorum;

  return {
    scope,
    quorum,
    allowedRoles,
    passedCount: passedMemberIds.length,
    passedMemberIds,
    passedRoles,
    rejectedOrNeedsRevisionCount,
    activeReviewTaskIds,
    latestReviewTaskId: latest?.id ?? null,
    latestReviewStatus: latest?.status ?? null,
    satisfied,
  };
}

export function inspectFinalReviewGate(params: {
  state: RunState;
  scope: FinalReviewScope;
  targetHead: string | null;
  targetTreeHash: string | null;
}): FinalReviewBlocker | null {
  const { state, scope, targetHead, targetTreeHash } = params;
  if (!hasSliceTasksRequiringFinalReview(state)) return null;
  const incomplete = requiredWrites(state).filter(
    (task) => task.status !== "done" && task.status !== "cancelled",
  );
  if (incomplete.length > 0) {
    return {
      code: "ERR_REVIEW_GATE_PENDING",
      message: `Cannot finalize run "${state.runId}" while implementation/debugging tasks are unfinished`,
      hint: "Finish or cancel all active implementation/debugging tasks before completing or delivering the run.",
      nextSteps: [
        `Complete or cancel unfinished tasks: ${incomplete.map((t) => t.id).join(", ")}.`,
        "Once all write tasks settle, run any required final review and retry.",
      ],
      details: {
        reason: "implementation_incomplete",
        scope,
        taskIds: incomplete.map((task) => task.id),
      },
    };
  }

  const progress = summarizeFinalReviewProgress({
    state,
    scope,
    targetHead,
    targetTreeHash,
  });
  if (progress.satisfied) return null;

  const verb = state.mode === "team" ? "complete" : "deliver";
  const reason: FinalReviewBlockerReason =
    progress.passedCount > 0 && progress.passedCount < progress.quorum
      ? "final_review_quorum_incomplete"
      : progress.latestReviewTaskId
        ? "final_review_stale_or_not_passed"
        : "final_review_required";
  const rolesText =
    progress.allowedRoles.length > 0
      ? progress.allowedRoles.join(", ")
      : "reviewer";
  return {
    code: "ERR_REVIEW_GATE_PENDING",
    message:
      progress.quorum === 2
        ? `Cannot ${verb} run "${state.runId}" before ${progress.quorum} independent final reviews pass (${progress.passedCount}/${progress.quorum} passed on current target)`
        : `Cannot ${verb} run "${state.runId}" before ${progress.quorum} current full-scope review passes`,
    hint: `Current ReviewPolicy requires ${progress.quorum} independent pass verdict(s) on the current target from allowedRoles [${rolesText}].`,
    nextSteps: [
      `Dispatch ${Math.max(1, progress.quorum - progress.passedCount)} final review task(s) with kind="review", reviewScope="${scope}", and role in [${rolesText}].`,
      "Ensure each required reviewer submits member_verdict(verdict=\"pass\") against the current target HEAD/treeHash.",
      "Do not try to force-close the run as Captain; ask the human if ReviewPolicy should be adjusted.",
    ],
    details: {
      reason,
      scope,
      quorum: progress.quorum,
      passedCount: progress.passedCount,
      remainingCount: Math.max(0, progress.quorum - progress.passedCount),
      passedRoles: progress.passedRoles,
      allowedRoles: progress.allowedRoles,
      targetHead,
      targetTreeHash,
      latestReviewTaskId: progress.latestReviewTaskId,
      latestReviewStatus: progress.latestReviewStatus,
      required: {
        kind: "review",
        allowedRoles: progress.allowedRoles,
        reviewScope: scope,
        quorum: progress.quorum,
        verdict: "pass",
      },
    },
  };
}

export async function computeFinalReviewTarget(
  verifier: KernelVerifier,
  state: RunState,
  scope: FinalReviewScope,
): Promise<FinalReviewTarget> {
  if (scope === "delivery") {
    const ref = `refs/heads/${state.integrationBranch}`;
    const [commit, tree] = await Promise.all([
      verifier.git.run(state.repoRoot, [
        "rev-parse",
        "--verify",
        `${ref}^{commit}`,
      ]),
      verifier.git.run(state.repoRoot, [
        "rev-parse",
        "--verify",
        `${ref}^{tree}`,
      ]),
    ]);
    if (commit.exitCode !== 0 || tree.exitCode !== 0) {
      throw new Error(
        `Cannot resolve integration branch "${state.integrationBranch}" for final review`,
      );
    }
    return {
      head: commit.stdout.trim(),
      treeHash: tree.stdout.trim(),
      changedPaths: [],
    };
  }
  const baseCommit = state.runBaseSnapshotCommit ?? state.runBaseHead;
  if (!baseCommit) {
    throw new Error(
      `Run "${state.runId}" has no launch baseline for full-scope review`,
    );
  }
  const [snapshot, current] = await Promise.all([
    verifier.computeGitDiffSnapshot({
      worktreePath: state.repoRoot,
      baseCommit,
      baselineDirty: state.runBaseDirty ?? {},
      ownInScope: [],
      ownOutOfScope: [],
    }),
    captureCurrentWorkingTree(verifier.git, state.repoRoot),
  ]);
  const changedPaths = snapshot.actualChangedPaths.filter(
    (p) => !/^(?:\.orchestrator|\.baton)\/runs(?:\/|$)/.test(p),
  );
  if (changedPaths.length === 0) {
    return { head: state.runBaseHead ?? null, treeHash: null, changedPaths: [] };
  }
  return { head: current.tree, treeHash: current.tree, changedPaths };
}

export async function evaluateFinalReviewGate(
  verifier: KernelVerifier,
  state: RunState,
  scopeOverride?: FinalReviewScope,
): Promise<FinalReviewBlocker | null> {
  const scope = scopeOverride ?? finalReviewScopeForMode(state.mode);
  if (!scope) return null;
  if (!hasSliceTasksRequiringFinalReview(state)) return null;
  const incomplete = requiredWrites(state).filter(
    (task) => task.status !== "done" && task.status !== "cancelled",
  );
  if (incomplete.length > 0) {
    return {
      code: "ERR_REVIEW_GATE_PENDING",
      message: `Cannot finalize run "${state.runId}" while implementation/debugging tasks are unfinished`,
      hint: "Finish or cancel all active implementation/debugging tasks before completing or delivering the run.",
      nextSteps: [
        `Complete or cancel unfinished tasks: ${incomplete.map((t) => t.id).join(", ")}.`,
        "Once all write tasks settle, run any required final review and retry.",
      ],
      details: {
        reason: "implementation_incomplete",
        scope,
        taskIds: incomplete.map((task) => task.id),
      },
    };
  }
  if (resolveFinalReviewQuorum(state, scope) === 0) {
    return null;
  }
  let target: FinalReviewTarget;
  try {
    target = await computeFinalReviewTarget(verifier, state, scope);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      code: "ERR_REVIEW_GATE_PENDING",
      message: detail,
      hint: "Ensure the target branch or baseline snapshot is available before completing final review.",
      nextSteps: [
        "Verify the repository baseline or integration branch exists.",
        "If the run is broken and needs termination, have the human close it from the UI.",
      ],
      details: {
        reason: "final_review_target_unavailable",
        scope,
        runId: state.runId,
      },
    };
  }
  return inspectFinalReviewGate({
    state,
    scope,
    targetHead: target.head,
    targetTreeHash: target.treeHash,
  });
}
