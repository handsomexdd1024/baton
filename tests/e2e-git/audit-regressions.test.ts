import { execFile as execFileCb } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  GitExec,
  KernelVerifier,
  MergeQueue,
  WorktreeManager,
  computeArtifactBundleDigest,
  computeBaselineFilteredTreeHash,
} from "@baton/isolation";
import type {
  AgentRef,
  ArtifactEntry,
  AttemptLease,
  MergeQueueEntry,
  TaskContract,
  TaskIsolation,
} from "@baton/protocol";

const execFile = promisify(execFileCb);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
  return stdout.trim();
}

async function createTempRepo(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  await runGit(dir, ["init", "-b", "main"]);
  await runGit(dir, ["config", "user.name", "Audit Test"]);
  await runGit(dir, ["config", "user.email", "audit@orchestrator.local"]);
  await runGit(dir, ["config", "commit.gpgsign", "false"]);
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "src", "app.ts"), "export const v = 1;\n", "utf8");
  await fs.writeFile(path.join(dir, "unrelated.txt"), "base-unrelated\n", "utf8");
  await runGit(dir, ["add", "-A"]);
  await runGit(dir, ["commit", "-m", "initial commit"]);
  return dir;
}

function sha256Hex(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makeTask(overrides: Partial<TaskContract> = {}): TaskContract {
  const now = Date.now();
  return {
    id: "task-1",
    grade: "contract",
    kind: "implementation",
    title: "Task 1",
    objective: "Edit src/app.ts",
    role: "engineer-1",
    after: [],
    inScope: ["src/**"],
    outOfScope: [],
    acceptance: ["passes checks"],
    verifyCommands: [],
    isolation: "worktree",
    maxRepairRounds: 2,
    repairRound: 0,
    contractRevision: 1,
    status: "doing",
    planApprovalRequired: false,
    plan: null,
    activeAttemptId: "att-1",
    leaseEpoch: 1,
    authorAgentRef: { hostId: "local", workspaceId: "ws-1", agentId: "author-1" },
    authorRole: "engineer-1",
    evidence: null,
    verdict: null,
    summary: "",
    failureStreak: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeLease(
  baseCommit: string | null,
  worktreePath: string | null,
  branchName: string | null,
  overrides: Partial<AttemptLease> = {},
): AttemptLease {
  const now = Date.now();
  return {
    attemptId: "att-1",
    taskId: "task-1",
    role: "engineer-1",
    agentRef: { hostId: "local", workspaceId: "ws-1", agentId: "author-1" },
    leaseEpoch: 1,
    contractRevision: 1,
    baseCommit,
    worktreePath,
    branchName,
    status: "active",
    startedAt: now,
    lastActivityAt: now,
    remindersSent: 0,
    degradedCapabilities: [],
    ...overrides,
  };
}

describe("Audit regressions (real git isolation & verifier)", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function setup(prefix = "dpo-audit-git-") {
    const repoRoot = await createTempRepo(prefix);
    tempDirs.push(repoRoot);
    const git = new GitExec();
    const wt = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mq = new MergeQueue(git, wt, repoRoot);
    return { repoRoot, git, wt, verifier, mq };
  }

  it("AUD-19: baselineDirty filters pre-existing dirty/untracked files on shared-soft/read-only while still catching new edits", async () => {
    const { repoRoot, wt, verifier } = await setup("dpo-aud19-");
    const integration = await wt.ensureIntegrationBranch("run-19", "main");

    // Pre-existing dirty tracked file + untracked file outside task scope
    await fs.writeFile(path.join(repoRoot, "unrelated.txt"), "pre-existing-mod\n", "utf8");
    await fs.writeFile(path.join(repoRoot, "pre-existing-untracked.log"), "noise\n", "utf8");

    for (const isolation of ["read-only", "shared-soft"] as TaskIsolation[]) {
      const task = makeTask({
        id: `t-${isolation}`,
        isolation,
        inScope: ["src/**"],
      });
      const ws = await wt.provisionWorkspace("run-19", task);
      expect(ws.worktreePath).toBe(repoRoot);
      expect(ws.branchName).toBeNull();
      expect(ws.baselineDirty).toBeDefined();
      expect(Object.keys(ws.baselineDirty!).sort()).toEqual([
        "pre-existing-untracked.log",
        "unrelated.txt",
      ]);

      // In-scope edit only: unchanged baseline dirty files MUST NOT trigger out-of-scope violation
      await fs.writeFile(path.join(repoRoot, "src", "app.ts"), `export const v = "${isolation}";\n`, "utf8");
      const lease = makeLease(integration.baseCommit, ws.worktreePath, null, {
        taskId: task.id,
        attemptId: `att-${isolation}`,
      });
      const evClean = await verifier.verifyGitDiffTask({
        task,
        lease,
        worktreePath: repoRoot,
        baselineDirty: ws.baselineDirty,
      });
      expect(evClean.allPassed).toBe(true);
      expect(evClean.outOfScopeViolations).toEqual([]);
      expect(evClean.actualChangedPaths).toEqual(["src/app.ts"]);
      // Reset in-scope edit so the next isolation mode starts from the same baseline dirt
      await runGit(repoRoot, ["checkout", "--", "src/app.ts"]);
    }

    // Now modify a pre-existing baseline dirty file and add a brand-new out-of-scope file -> MUST flag both
    const task = makeTask({ id: "t-detect", isolation: "shared-soft", inScope: ["src/**"] });
    const ws = await wt.provisionWorkspace("run-19", task);
    await fs.writeFile(path.join(repoRoot, "unrelated.txt"), "modified-after-baseline\n", "utf8");
    await fs.writeFile(path.join(repoRoot, "new-escape.txt"), "escaped\n", "utf8");
    const evViol = await verifier.verifyGitDiffTask({
      task,
      lease: makeLease(integration.baseCommit, repoRoot, null, { taskId: task.id }),
      worktreePath: repoRoot,
      baselineDirty: ws.baselineDirty,
    });
    expect(evViol.allPassed).toBe(false);
    expect(evViol.outOfScopeViolations).toEqual(["new-escape.txt", "unrelated.txt"]);
  });

  it("AUD-04: branchless baseline-filtered tree hash & artifact-bundle digest pass when unchanged and fail on drift", async () => {
    const { repoRoot, git, wt, verifier } = await setup("dpo-aud04-");
    const integration = await wt.ensureIntegrationBranch("run-04", "main");
    await fs.writeFile(path.join(repoRoot, "baseline-dirty.tmp"), "dirty-at-start\n", "utf8");

    const task = makeTask({
      id: "t-soft",
      isolation: "shared-soft",
      inScope: ["src/**"],
    });
    const ws = await wt.provisionWorkspace("run-04", task);
    await fs.writeFile(path.join(repoRoot, "src", "app.ts"), "export const v = 42;\n", "utf8");

    const ev = await verifier.verifyGitDiffTask({
      task,
      lease: makeLease(integration.baseCommit, repoRoot, null),
      worktreePath: repoRoot,
      baselineDirty: ws.baselineDirty,
    });
    expect(ev.allPassed).toBe(true);

    const liveSame = await computeBaselineFilteredTreeHash(
      git,
      repoRoot,
      integration.baseCommit,
      ev.actualChangedPaths,
    );
    expect(liveSame).toBe(ev.resultTreeHash);

    const reviewerRef: AgentRef = { hostId: "local", workspaceId: "ws-1", agentId: "reviewer-1" };
    const reviewedTask = makeTask({ ...task, evidence: ev });

    const okReview = verifier.assertReviewPreconditions({
      reviewerRef,
      reviewerRole: "reviewer-1",
      reviewedTask,
      expectedTreeHash: liveSame,
    });
    expect(okReview.ok).toBe(true);

    // Mutate src/app.ts -> live hash drifts and review precondition rejects with ERR_TREE_HASH_DRIFT
    await fs.writeFile(path.join(repoRoot, "src", "app.ts"), "export const v = 999;\n", "utf8");
    const liveDrifted = await computeBaselineFilteredTreeHash(
      git,
      repoRoot,
      integration.baseCommit,
      ev.actualChangedPaths,
    );
    expect(liveDrifted).not.toBe(ev.resultTreeHash);
    const driftedReview = verifier.assertReviewPreconditions({
      reviewerRef,
      reviewerRole: "reviewer-1",
      reviewedTask,
      expectedTreeHash: liveDrifted,
    });
    expect(driftedReview.ok).toBe(false);
    if (!driftedReview.ok) expect(driftedReview.error.code).toBe("ERR_TREE_HASH_DRIFT");

    // artifact-bundle digest verification (accepts artifact:<digest>, rejects tampered digest)
    const artDir = await fs.mkdtemp(path.join(os.tmpdir(), "dpo-aud04-art-"));
    tempDirs.push(artDir);
    const bytes = Buffer.from("proof-payload", "utf8");
    await fs.writeFile(path.join(artDir, "proof.txt"), bytes);
    const artifact: ArtifactEntry = {
      path: "proof.txt",
      mimeType: "text/plain",
      bytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
      uploadedAt: Date.now(),
    };
    const artEv = await verifier.verifyArtifactBundleTask({
      attemptId: "att-art",
      expectedArtifacts: [artifact],
      artifactRootDir: artDir,
      assertions: [{ name: "render_ok", passed: true }],
    });
    expect(artEv.allPassed).toBe(true);
    const digest = computeArtifactBundleDigest(artEv);
    expect(digest.startsWith("artifact:")).toBe(true);

    const artReviewedTask = makeTask({ id: "t-art", evidence: artEv });
    const artOk = verifier.assertReviewPreconditions({
      reviewerRef,
      reviewerRole: "reviewer-1",
      reviewedTask: artReviewedTask,
      expectedTreeHash: digest,
    });
    expect(artOk.ok).toBe(true);

    const artDrift = verifier.assertReviewPreconditions({
      reviewerRef,
      reviewerRole: "reviewer-1",
      reviewedTask: artReviewedTask,
      expectedTreeHash: `artifact:${"0".repeat(64)}`,
    });
    expect(artDrift.ok).toBe(false);
    if (!artDrift.ok) expect(artDrift.error.code).toBe("ERR_TREE_HASH_DRIFT");
  });

  it("AUD-06: MergeQueue.processEntry returns structured { outcome: 'failed' } on missing branch or tree hash mismatch", async () => {
    const { wt, mq } = await setup("dpo-aud06-");
    const runId = "run-06";
    const integration = await wt.ensureIntegrationBranch(runId, "main");
    const now = Date.now();

    // 1. Missing entry branch -> returns failed (never throws)
    const missingEntry: MergeQueueEntry = {
      id: "mq-missing",
      taskId: "t-miss",
      attemptId: "att-miss",
      branchName: `orch/${runId}/does-not-exist`,
      resultTreeHash: "a".repeat(40),
      status: "merging",
      conflictFiles: [],
      enqueuedAt: now,
      updatedAt: now,
    };
    const missOutcome = await mq.processEntry({
      runId,
      integrationBranch: integration.branchName,
      entry: missingEntry,
      smokeCommands: [],
    });
    expect(missOutcome.outcome).toBe("failed");
    if (missOutcome.outcome === "failed") {
      expect(missOutcome.summary).toContain("does not exist");
    }

    // 2. Branch exists, but branch^{tree} does not match recorded resultTreeHash -> returns failed
    const ws = await wt.provisionWorkspace(runId, makeTask({ id: "t-drift", isolation: "worktree" }));
    await fs.writeFile(path.join(ws.worktreePath!, "src", "app.ts"), "export const v = 7;\n", "utf8");
    const committed = await wt.commitTaskChanges(ws.worktreePath!, "drift commit");
    const mismatchEntry: MergeQueueEntry = {
      id: "mq-mismatch",
      taskId: "t-drift",
      attemptId: "att-drift",
      branchName: ws.branchName!,
      resultTreeHash: committed.treeHash === "b".repeat(40) ? "c".repeat(40) : "b".repeat(40),
      status: "merging",
      conflictFiles: [],
      enqueuedAt: now,
      updatedAt: now,
    };
    const mismatchOutcome = await mq.processEntry({
      runId,
      integrationBranch: integration.branchName,
      entry: mismatchEntry,
      smokeCommands: [],
    });
    expect(mismatchOutcome.outcome).toBe("failed");
    if (mismatchOutcome.outcome === "failed") {
      expect(mismatchOutcome.summary.toLowerCase()).toContain("tree hash mismatch");
    }
  });

  it("AUD-30: verifyArtifactBundleTask returns structured missingArtifacts/failedAssertions/violations details", async () => {
    const artDir = await fs.mkdtemp(path.join(os.tmpdir(), "dpo-aud30-art-"));
    tempDirs.push(artDir);
    const verifier = new KernelVerifier(new GitExec());

    const res = await verifier.verifyArtifactBundleTask({
      attemptId: "att-30",
      expectedArtifacts: [
        {
          path: "missing/shot.png",
          mimeType: "image/png",
          bytes: 100,
          sha256: "a".repeat(64),
          uploadedAt: Date.now(),
        },
      ],
      artifactRootDir: artDir,
      assertions: [{ name: "login_button_visible", passed: false, detail: "button hidden" }],
    });
    expect(res.allPassed).toBe(false);
    expect(res.missingArtifacts).toContain("missing/shot.png");
    expect(res.failedAssertions).toEqual(["login_button_visible"]);
    expect(res.details).toContainEqual({
      kind: "assertion",
      name: "login_button_visible",
      reason: "failed (button hidden)",
    });
    expect(res.violations.length).toBeGreaterThanOrEqual(2);
    expect(res.details.length).toBeGreaterThanOrEqual(2);
  });
});
