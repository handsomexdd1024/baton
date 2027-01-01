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
import { TaskContractSchema, type AgentRef, type TaskContract, type RunMode } from "@baton/protocol";
import {
  computeFinalReviewTarget,
  inspectFinalReviewGate,
  summarizeFinalReviewProgress,
} from "../src/run-review.js";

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

function reviewerRef(agentId: string): AgentRef {
  return { hostId: "local", workspaceId: "ws-main", agentId };
}

function makeReview(overrides: {
  id: string;
  scope: "task" | "run" | "delivery";
  targetHead: string;
  treeHash: string;
  createdAt: number;
  verdict?: "pass" | "needs_revision" | "reject";
  reviewedTaskId?: string;
  reviewerRef?: AgentRef;
  reviewerRole?: string;
  submittedAt?: number;
  after?: string[];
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
    after: overrides.after ?? [],
    reviewTargetHead: overrides.targetHead,
    status: "done",
    verdict: {
      verdict: overrides.verdict ?? "pass",
      verdictStartTreeHash: overrides.treeHash,
      reviewerRef: overrides.reviewerRef ?? REVIEWER_REF,
      reviewerRole: overrides.reviewerRole ?? "reviewer",
      summary: `verdict ${overrides.verdict ?? "pass"}`,
      findings: [],
      submittedAt: overrides.submittedAt ?? overrides.createdAt,
    },
    createdAt: overrides.createdAt,
    updatedAt: overrides.createdAt,
  });
}

function quorum2ReviewPolicy() {
  const allowedRoles = ["reviewer", "specialist", "tech-lead"];
  return {
    l2: { finalReview: { quorum: 2 as const, allowedRoles } },
    l3: {
      sliceReview: {
        scope: "high-risk" as const,
        quorum: 1 as const,
        allowedRoles,
      },
      finalReview: { quorum: 2 as const, allowedRoles },
    },
  };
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

  it("supersedes a prior needs_revision verdict when a sequential same-role re-review passes on the same target", () => {
    const priorNeedsRevision = makeReview({
      id: "R1",
      scope: "run",
      targetHead: "candidate-tree",
      treeHash: "candidate-tree",
      createdAt: NOW + 10,
      submittedAt: NOW + 10,
      verdict: "needs_revision",
      reviewerRef: reviewerRef("ag-rev-A"),
    });
    const sequentialPass = makeReview({
      id: "R2",
      scope: "run",
      targetHead: "candidate-tree",
      treeHash: "candidate-tree",
      createdAt: NOW + 11,
      submittedAt: NOW + 11,
      reviewerRef: reviewerRef("ag-rev-B"),
    });
    const state = gateState("team", [
      makeWriteTask(),
      priorNeedsRevision,
      sequentialPass,
    ]);

    expect(summarizeFinalReviewProgress({
      state,
      scope: "run",
      targetHead: "candidate-tree",
      targetTreeHash: "candidate-tree",
    })).toMatchObject({
      passedCount: 1,
      rejectedOrNeedsRevisionCount: 0,
      blockingReviewTaskIds: [],
      satisfied: true,
    });
    expect(inspectFinalReviewGate({
      state,
      scope: "run",
      targetHead: "candidate-tree",
      targetTreeHash: "candidate-tree",
    })).toBeNull();
  });

  it("supersedes a prior non-pass verdict when the follow-up pass is linked via after despite an earlier createdAt", () => {
    const priorNeedsRevision = makeReview({
      id: "R1",
      scope: "run",
      targetHead: "candidate-tree",
      treeHash: "candidate-tree",
      createdAt: NOW + 10,
      submittedAt: NOW + 10,
      verdict: "reject",
      reviewerRef: reviewerRef("ag-rev-A"),
    });
    const linkedPass = makeReview({
      id: "R2",
      scope: "run",
      targetHead: "candidate-tree",
      treeHash: "candidate-tree",
      createdAt: NOW + 5,
      submittedAt: NOW + 20,
      after: ["R1"],
      reviewerRef: reviewerRef("ag-rev-B"),
    });
    const state = gateState("team", [
      makeWriteTask(),
      priorNeedsRevision,
      linkedPass,
    ]);

    expect(summarizeFinalReviewProgress({
      state,
      scope: "run",
      targetHead: "candidate-tree",
      targetTreeHash: "candidate-tree",
    })).toMatchObject({
      passedCount: 1,
      rejectedOrNeedsRevisionCount: 0,
      blockingReviewTaskIds: [],
      satisfied: true,
    });
    expect(inspectFinalReviewGate({
      state,
      scope: "run",
      targetHead: "candidate-tree",
      targetTreeHash: "candidate-tree",
    })).toBeNull();
  });

  it("keeps a concurrent quorum=2 sibling pass from superseding a prior needs_revision verdict", () => {
    const priorNeedsRevision = makeReview({
      id: "R1",
      scope: "run",
      targetHead: "candidate-tree",
      treeHash: "candidate-tree",
      createdAt: NOW + 10,
      submittedAt: NOW + 10,
      verdict: "needs_revision",
      reviewerRef: reviewerRef("ag-rev-A"),
    });
    const concurrentSiblingPass = makeReview({
      id: "R2",
      scope: "run",
      targetHead: "candidate-tree",
      treeHash: "candidate-tree",
      createdAt: NOW + 5,
      submittedAt: NOW + 12,
      reviewerRef: reviewerRef("ag-rev-B"),
    });
    const state = makeRunState({
      mode: "team",
      reviewPolicy: quorum2ReviewPolicy(),
      tasks: {
        ...Object.fromEntries([makeWriteTask()].map((t) => [t.id, t])),
        R1: priorNeedsRevision,
        R2: concurrentSiblingPass,
      },
    });

    const progress = summarizeFinalReviewProgress({
      state,
      scope: "run",
      targetHead: "candidate-tree",
      targetTreeHash: "candidate-tree",
    });
    expect(progress).toMatchObject({
      quorum: 2,
      passedCount: 1,
      rejectedOrNeedsRevisionCount: 1,
      blockingReviewTaskIds: ["R1"],
      satisfied: false,
    });
    const blocker = inspectFinalReviewGate({
      state,
      scope: "run",
      targetHead: "candidate-tree",
      targetTreeHash: "candidate-tree",
    });
    expect(blocker?.details).toMatchObject({
      rejectedOrNeedsRevisionCount: 1,
      blockingReviewTaskIds: ["R1"],
    });
    expect(blocker?.hint).toContain("R1");
  });

  it("allows quorum=2 to pass after a sequential same-role re-review clears the needs_revision verdict", () => {
    const priorNeedsRevision = makeReview({
      id: "R1",
      scope: "run",
      targetHead: "candidate-tree",
      treeHash: "candidate-tree",
      createdAt: NOW + 10,
      submittedAt: NOW + 10,
      verdict: "needs_revision",
      reviewerRef: reviewerRef("ag-rev-A"),
    });
    const specialistPass = makeReview({
      id: "R2",
      scope: "run",
      targetHead: "candidate-tree",
      treeHash: "candidate-tree",
      createdAt: NOW + 20,
      submittedAt: NOW + 20,
      reviewerRole: "specialist",
      reviewerRef: reviewerRef("ag-spec-B"),
    });
    const sequentialReviewerPass = makeReview({
      id: "R3",
      scope: "run",
      targetHead: "candidate-tree",
      treeHash: "candidate-tree",
      createdAt: NOW + 30,
      submittedAt: NOW + 30,
      reviewerRef: reviewerRef("ag-rev-C"),
    });
    const state = makeRunState({
      mode: "team",
      reviewPolicy: quorum2ReviewPolicy(),
      tasks: {
        T1: makeWriteTask(),
        R1: priorNeedsRevision,
        R2: specialistPass,
        R3: sequentialReviewerPass,
      },
    });

    expect(summarizeFinalReviewProgress({
      state,
      scope: "run",
      targetHead: "candidate-tree",
      targetTreeHash: "candidate-tree",
    })).toMatchObject({
      quorum: 2,
      passedCount: 2,
      rejectedOrNeedsRevisionCount: 0,
      blockingReviewTaskIds: [],
      satisfied: true,
    });
    expect(inspectFinalReviewGate({
      state,
      scope: "run",
      targetHead: "candidate-tree",
      targetTreeHash: "candidate-tree",
    })).toBeNull();
  });

  it("does not allow a different-role reviewer to supersede a needs_revision verdict on the same target", () => {
    const priorNeedsRevision = makeReview({
      id: "R1",
      scope: "run",
      targetHead: "candidate-tree",
      treeHash: "candidate-tree",
      createdAt: NOW + 10,
      submittedAt: NOW + 10,
      verdict: "needs_revision",
      reviewerRef: reviewerRef("ag-rev-A"),
    });
    const specialistPass = makeReview({
      id: "R2",
      scope: "run",
      targetHead: "candidate-tree",
      treeHash: "candidate-tree",
      createdAt: NOW + 20,
      submittedAt: NOW + 20,
      reviewerRole: "specialist",
      reviewerRef: reviewerRef("ag-spec-B"),
    });
    const state = gateState("team", [
      makeWriteTask(),
      priorNeedsRevision,
      specialistPass,
    ]);

    expect(summarizeFinalReviewProgress({
      state,
      scope: "run",
      targetHead: "candidate-tree",
      targetTreeHash: "candidate-tree",
    })).toMatchObject({
      passedCount: 1,
      rejectedOrNeedsRevisionCount: 1,
      blockingReviewTaskIds: ["R1"],
      satisfied: false,
    });
    const blocker = inspectFinalReviewGate({
      state,
      scope: "run",
      targetHead: "candidate-tree",
      targetTreeHash: "candidate-tree",
    });
    expect(blocker?.details).toMatchObject({
      rejectedOrNeedsRevisionCount: 1,
      blockingReviewTaskIds: ["R1"],
    });
    expect(blocker?.hint).toContain("a sequential same-role re-review pass");
  });

  it("blocks when an older pass is followed by a newer needs_revision from a different agent", () => {
    const oldPass = makeReview({
      id: "R-old-pass",
      scope: "run",
      targetHead: "candidate-tree",
      treeHash: "candidate-tree",
      createdAt: NOW + 1,
      submittedAt: NOW + 1,
      reviewerRef: reviewerRef("ag-rev-A"),
    });
    const newerNeedsRevision = makeReview({
      id: "R-new-needs-revision",
      scope: "run",
      targetHead: "candidate-tree",
      treeHash: "candidate-tree",
      createdAt: NOW + 20,
      submittedAt: NOW + 20,
      verdict: "needs_revision",
      reviewerRef: reviewerRef("ag-rev-B"),
    });
    const state = gateState("team", [
      makeWriteTask(),
      oldPass,
      newerNeedsRevision,
    ]);

    expect(summarizeFinalReviewProgress({
      state,
      scope: "run",
      targetHead: "candidate-tree",
      targetTreeHash: "candidate-tree",
    })).toMatchObject({
      passedCount: 1,
      rejectedOrNeedsRevisionCount: 1,
      blockingReviewTaskIds: ["R-new-needs-revision"],
      satisfied: false,
    });
    const blocker = inspectFinalReviewGate({
      state,
      scope: "run",
      targetHead: "candidate-tree",
      targetTreeHash: "candidate-tree",
    });
    expect(blocker?.details).toMatchObject({
      rejectedOrNeedsRevisionCount: 1,
      blockingReviewTaskIds: ["R-new-needs-revision"],
    });
  });

  it("does not let two pass verdicts from the same agent satisfy quorum=2", () => {
    const firstPass = makeReview({
      id: "R1",
      scope: "run",
      targetHead: "candidate-tree",
      treeHash: "candidate-tree",
      createdAt: NOW + 1,
      submittedAt: NOW + 1,
      reviewerRef: reviewerRef("ag-rev-A"),
    });
    const secondPass = makeReview({
      id: "R2",
      scope: "run",
      targetHead: "candidate-tree",
      treeHash: "candidate-tree",
      createdAt: NOW + 20,
      submittedAt: NOW + 20,
      reviewerRef: reviewerRef("ag-rev-A"),
    });
    const state = makeRunState({
      mode: "team",
      reviewPolicy: quorum2ReviewPolicy(),
      tasks: {
        T1: makeWriteTask(),
        R1: firstPass,
        R2: secondPass,
      },
    });

    expect(summarizeFinalReviewProgress({
      state,
      scope: "run",
      targetHead: "candidate-tree",
      targetTreeHash: "candidate-tree",
    })).toMatchObject({
      quorum: 2,
      passedCount: 1,
      rejectedOrNeedsRevisionCount: 0,
      blockingReviewTaskIds: [],
      satisfied: false,
    });
    const blocker = inspectFinalReviewGate({
      state,
      scope: "run",
      targetHead: "candidate-tree",
      targetTreeHash: "candidate-tree",
    });
    expect(blocker?.details).toMatchObject({
      reason: "final_review_quorum_incomplete",
      passedCount: 1,
      remainingCount: 1,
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
