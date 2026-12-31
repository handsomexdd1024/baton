import { afterEach, describe, expect, it } from "vitest";
import { GitExec, KernelVerifier, WorktreeManager } from "@baton/isolation";
import {
  REVIEWER_REF,
  makeRunState,
} from "../../core/test/fixtures.js";
import {
  cleanupTempDirs,
  commitFile,
  createTempGitRepo,
} from "../../isolation/test/helpers.js";
import { TaskContractSchema, type TaskContract, type RunMode } from "@baton/protocol";
import { computeFinalReviewTarget, inspectFinalReviewGate } from "../src/run-review.js";

const NOW = 1_735_300_000_000;

function makeWriteTask(): TaskContract {
  return TaskContractSchema.parse({
    id: "T1",
    grade: "contract",
    kind: "implementation",
    title: "Write implementation",
    objective: "Produce a change",
    role: "engineer-1",
    isolation: "worktree",
    status: "done",
    createdAt: NOW,
    updatedAt: NOW,
  });
}

function makeReview(overrides: {
  id: string;
  scope: "task" | "run" | "delivery";
  targetHead: string;
  treeHash: string;
  createdAt: number;
  verdict?: "pass" | "needs_revision" | "reject";
  reviewedTaskId?: string;
}): TaskContract {
  return TaskContractSchema.parse({
    id: overrides.id,
    grade: "contract",
    kind: "review",
    title: overrides.id,
    objective: "Review the candidate changes",
    role: "reviewer",
    isolation: "read-only",
    reviewScope: overrides.scope,
    reviewedTaskId: overrides.reviewedTaskId,
    reviewTargetHead: overrides.targetHead,
    status: "done",
    verdict: {
      verdict: overrides.verdict ?? "pass",
      verdictStartTreeHash: overrides.treeHash,
      reviewerRef: REVIEWER_REF,
      reviewerRole: "reviewer",
      summary: `verdict ${overrides.verdict ?? "pass"}`,
      findings: [],
      submittedAt: overrides.createdAt,
    },
    createdAt: overrides.createdAt,
    updatedAt: overrides.createdAt,
  });
}

async function gitText(git: GitExec, repoRoot: string, args: string[]): Promise<string> {
  const result = await git.run(repoRoot, args);
  expect(result.exitCode, result.stderr).toBe(0);
  return result.stdout.trim();
}

describe("final-run review gate", () => {
  const git = new GitExec();
  const verifier = new KernelVerifier(git);
  const tempDirs: string[] = [];

  afterEach(async () => {
    await cleanupTempDirs(tempDirs);
  });

  function gateState(mode: RunMode, tasks: TaskContract[]) {
    return makeRunState({
      mode,
      tasks: Object.fromEntries(tasks.map((task) => [task.id, task])),
    });
  }

  it("accepts the latest L2 scoped pass when it matches the candidate tree", () => {
    const oldNeedsRevision = makeReview({
      id: "R-old-needs-revision",
      scope: "run",
      targetHead: "old-tree",
      treeHash: "old-tree",
      createdAt: NOW + 10,
      verdict: "needs_revision",
    });
    const latestPass = makeReview({
      id: "R-latest-pass",
      scope: "run",
      targetHead: "candidate-tree",
      treeHash: "candidate-tree",
      createdAt: NOW + 20,
    });
    const taskScopedReviewCreatedEvenLater = makeReview({
      id: "R-task-not-full-run",
      scope: "task",
      targetHead: "different-tree",
      treeHash: "different-tree",
      reviewedTaskId: "T1",
      createdAt: NOW + 30,
    });
    const state = gateState("team", [
      makeWriteTask(),
      oldNeedsRevision,
      latestPass,
      taskScopedReviewCreatedEvenLater,
    ]);

    expect(inspectFinalReviewGate({
      state,
      scope: "run",
      targetHead: "candidate-tree",
      targetTreeHash: "candidate-tree",
    })).toBeNull();
  });

  it("blocks L2 close when the latest scoped pass belongs to a stale target", () => {
    const state = gateState("team", [
      makeWriteTask(),
      makeReview({
        id: "R-stale-pass",
        scope: "run",
        targetHead: "old-tree",
        treeHash: "old-tree",
        createdAt: NOW + 1,
      }),
    ]);

    const blocker = inspectFinalReviewGate({
      state,
      scope: "run",
      targetHead: "new-tree",
      targetTreeHash: "new-tree",
    });
    expect(blocker?.details).toMatchObject({
      reason: "final_review_stale_or_not_passed",
      latestReviewTaskId: "R-stale-pass",
      scope: "run",
      targetHead: "new-tree",
      targetTreeHash: "new-tree",
    });
  });

  it("blocks L2 close when the latest scoped verdict needs revision despite an older pass", () => {
    const oldPass = makeReview({
      id: "R-old-pass",
      scope: "run",
      targetHead: "candidate-tree",
      treeHash: "candidate-tree",
      createdAt: NOW + 1,
    });
    const latestNeedsRevision = makeReview({
      id: "R-new-needs-revision",
      scope: "run",
      targetHead: "candidate-tree",
      treeHash: "candidate-tree",
      createdAt: NOW + 2,
      verdict: "needs_revision",
    });
    const state = gateState("team", [makeWriteTask(), oldPass, latestNeedsRevision]);

    const blocker = inspectFinalReviewGate({
      state,
      scope: "run",
      targetHead: "candidate-tree",
      targetTreeHash: "candidate-tree",
    });
    expect(blocker?.details).toMatchObject({
      reason: "final_review_stale_or_not_passed",
      latestReviewTaskId: "R-new-needs-revision",
    });
  });

  it("does not allow a passing task-scoped review to stand in for delivery review", () => {
    const state = gateState("contract", [
      makeWriteTask(),
      makeReview({
        id: "R-task-pass",
        scope: "task",
        targetHead: "integration-commit",
        treeHash: "integration-tree",
        reviewedTaskId: "T1",
        createdAt: NOW + 1,
      }),
    ]);

    const blocker = inspectFinalReviewGate({
      state,
      scope: "delivery",
      targetHead: "integration-commit",
      targetTreeHash: "integration-tree",
    });
    expect(blocker?.details).toMatchObject({
      reason: "final_review_required",
      scope: "delivery",
    });
  });

  it("computes the L3 delivery target from the integration commit and its tree", async () => {
    const repoRoot = await createTempGitRepo(git, "baton-run-review-l3-");
    tempDirs.push(repoRoot);
    const worktrees = new WorktreeManager(git, repoRoot);
    const integration = await worktrees.ensureIntegrationBranch("run-review-l3", "main");
    const state = makeRunState({
      mode: "contract",
      repoRoot,
      integrationBranch: integration.branchName,
      tasks: { T1: makeWriteTask() },
    });

    const first = await computeFinalReviewTarget(verifier, state, "delivery");
    expect(first).toEqual({
      head: integration.baseCommit,
      treeHash: await gitText(git, repoRoot, ["rev-parse", `${integration.baseCommit}^{tree}`]),
      changedPaths: [],
    });

    const nextCommit = await commitFile(
      git,
      repoRoot,
      "src/integration.ts",
      "export const merged = true;\n",
      "advance integration candidate",
    );
    const updated = await git.run(repoRoot, [
      "update-ref",
      `refs/heads/${integration.branchName}`,
      nextCommit,
      first.head,
    ]);
    expect(updated.exitCode, updated.stderr).toBe(0);

    const next = await computeFinalReviewTarget(verifier, state, "delivery");
    expect(next.head).toBe(nextCommit);
    expect(next.treeHash).toBe(await gitText(git, repoRoot, ["rev-parse", `${nextCommit}^{tree}`]));
    expect(next.head).not.toBe(first.head);
    expect(next.treeHash).not.toBe(first.treeHash);
  });
});
