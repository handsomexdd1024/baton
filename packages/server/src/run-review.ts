import type { RunState, TaskContract } from "@baton/protocol";
import type { KernelVerifier } from "@baton/isolation";
import { captureCurrentWorkingTree } from "./run-baseline.js";

export type FinalReviewScope = "run" | "delivery";

export interface FinalReviewBlocker {
  code: "ERR_CONTRACT_VIOLATION";
  message: string;
  details: Record<string, unknown>;
}

export interface FinalReviewTarget {
  head: string | null;
  treeHash: string | null;
  changedPaths: string[];
}

function scopeMatches(task: TaskContract, scope: FinalReviewScope): boolean {
  return task.kind === "review" &&
    task.role === "reviewer" &&
    (task.reviewScope === scope ||
      (task.reviewScope === undefined && task.reviewedTaskId === undefined));
}

function requiredWrites(state: RunState): TaskContract[] {
  return Object.values(state.tasks).filter(
    (task) => task.kind !== "review" && task.kind !== "research" && task.kind !== "architecture",
  );
}

/** The dedicated final review is evaluated separately from slice quorums. */
export function hasSliceTasksRequiringFinalReview(state: RunState): boolean {
  return requiredWrites(state).length > 0;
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
      code: "ERR_CONTRACT_VIOLATION",
      message: `Cannot finalize run "${state.runId}" while implementation/debugging tasks are unfinished`,
      details: { reason: "implementation_incomplete", taskIds: incomplete.map((task) => task.id) },
    };
  }

  const reviews = Object.values(state.tasks)
    .filter((task) => scopeMatches(task, scope))
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const latest = reviews.at(-1);
  const qualifies = latest?.status === "done" && latest.verdict?.verdict === "pass" &&
    (targetHead === null || latest.reviewTargetHead === targetHead) &&
    (targetTreeHash === null || latest.verdict.verdictStartTreeHash === targetTreeHash);
  if (qualifies) return null;
  const verb = state.mode === "team" ? "close" : "deliver";
  return {
    code: "ERR_CONTRACT_VIOLATION",
    message: `Cannot ${verb} run "${state.runId}" before one current full-scope reviewer review passes`,
    details: {
      reason: latest ? "final_review_stale_or_not_passed" : "final_review_required",
      scope,
      targetHead,
      targetTreeHash,
      latestReviewTaskId: latest?.id ?? null,
      latestReviewStatus: latest?.status ?? null,
      required: {
        kind: "review",
        role: "reviewer",
        reviewScope: scope,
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
      verifier.git.run(state.repoRoot, ["rev-parse", "--verify", `${ref}^{commit}`]),
      verifier.git.run(state.repoRoot, ["rev-parse", "--verify", `${ref}^{tree}`]),
    ]);
    if (commit.exitCode !== 0 || tree.exitCode !== 0) {
      throw new Error(`Cannot resolve integration branch "${state.integrationBranch}" for final review`);
    }
    return {
      head: commit.stdout.trim(),
      treeHash: tree.stdout.trim(),
      changedPaths: [],
    };
  }
  const baseCommit = state.runBaseSnapshotCommit ?? state.runBaseHead;
  if (!baseCommit) {
    throw new Error(`Run "${state.runId}" has no launch baseline for full-scope review`);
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
