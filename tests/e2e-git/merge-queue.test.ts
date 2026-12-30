import { execFile as execFileCb } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { GitExec, MergeQueue, WorktreeManager } from "@baton/isolation";
import type { MergeQueueEntry, TaskContract } from "@baton/protocol";

const execFile = promisify(execFileCb);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
  return stdout.trim();
}

async function createTempRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dpo-e2e-mq-"));
  await runGit(dir, ["init", "-b", "main"]);
  await runGit(dir, ["config", "user.name", "Test Author"]);
  await runGit(dir, ["config", "user.email", "test@orchestrator.local"]);
  await runGit(dir, ["config", "commit.gpgsign", "false"]);
  await fs.writeFile(path.join(dir, "shared.txt"), "line1=base\nline2=base\n", "utf8");
  await fs.writeFile(path.join(dir, "a.txt"), "a-base\n", "utf8");
  await fs.writeFile(path.join(dir, "b.txt"), "b-base\n", "utf8");
  await runGit(dir, ["add", "-A"]);
  await runGit(dir, ["commit", "-m", "initial commit"]);
  return dir;
}

function makeTask(id: string): TaskContract {
  const now = Date.now();
  return {
    id,
    grade: "contract",
    kind: "implementation",
    title: `Task ${id}`,
    objective: `Edit for ${id}`,
    role: `engineer-${id}`,
    after: [],
    inScope: ["**/*"],
    outOfScope: [],
    acceptance: ["merged"],
    verifyCommands: [],
    isolation: "worktree",
    maxRepairRounds: 2,
    repairRound: 0,
    contractRevision: 1,
    status: "done",
    planApprovalRequired: false,
    plan: null,
    activeAttemptId: `att-${id}`,
    leaseEpoch: 1,
    authorAgentRef: null,
    authorRole: null,
    evidence: null,
    verdict: null,
    summary: "",
    failureStreak: 0,
    createdAt: now,
    updatedAt: now,
  };
}

function makeEntry(
  id: string,
  taskId: string,
  branchName: string,
  resultTreeHash: string,
): MergeQueueEntry {
  const now = Date.now();
  return {
    id,
    taskId,
    attemptId: `att-${taskId}`,
    branchName,
    resultTreeHash,
    status: "queued",
    conflictFiles: [],
    enqueuedAt: now,
    updatedAt: now,
  };
}

describe("E2E real-git MergeQueue & GC", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function setup() {
    const repoRoot = await createTempRepo();
    tempDirs.push(repoRoot);
    const git = new GitExec();
    const wt = new WorktreeManager(git, repoRoot);
    const mq = new MergeQueue(git, wt, repoRoot);
    return { repoRoot, git, wt, mq };
  }

  it("auto-rebases and merges 2 disjoint branches, cleans task worktrees, and delivers to main", async () => {
    const { repoRoot, git, wt, mq } = await setup();
    const runId = "run-disjoint";
    const integration = await wt.ensureIntegrationBranch(runId, "main");

    const wsA = await wt.provisionWorkspace(runId, makeTask("ta"));
    const wsB = await wt.provisionWorkspace(runId, makeTask("tb"));

    await fs.writeFile(path.join(wsA.worktreePath!, "a.txt"), "a-from-ta\n", "utf8");
    const commitA = await wt.commitTaskChanges(wsA.worktreePath!, "feat(ta): update a.txt");

    await fs.writeFile(path.join(wsB.worktreePath!, "b.txt"), "b-from-tb\n", "utf8");
    const commitB = await wt.commitTaskChanges(wsB.worktreePath!, "feat(tb): update b.txt");

    const mergeA = await mq.processEntry({
      runId,
      integrationBranch: integration.branchName,
      entry: makeEntry("mq-a", "ta", wsA.branchName!, commitA.treeHash),
      smokeCommands: ["node -e \"process.exit(0)\""],
    });
    expect(mergeA.outcome).toBe("merged");

    const mergeB = await mq.processEntry({
      runId,
      integrationBranch: integration.branchName,
      entry: makeEntry("mq-b", "tb", wsB.branchName!, commitB.treeHash),
      smokeCommands: ["node -e \"process.exit(0)\""],
    });
    expect(mergeB.outcome).toBe("merged");

    // Task worktrees & branches auto-cleaned
    await expect(fs.access(wsA.worktreePath!)).rejects.toThrow();
    await expect(fs.access(wsB.worktreePath!)).rejects.toThrow();
    const branches = await runGit(repoRoot, ["branch", "--list", `orch/${runId}/*`]);
    expect(branches).toBe(integration.branchName);

    // Integration branch contains both edits in linear rebased history
    expect(await runGit(repoRoot, ["show", `${integration.branchName}:a.txt`])).toBe("a-from-ta");
    expect(await runGit(repoRoot, ["show", `${integration.branchName}:b.txt`])).toBe("b-from-tb");

    // Deliver to dirty main fails when requireClean=true
    await fs.writeFile(path.join(repoRoot, "untracked.tmp"), "dirty", "utf8");
    const dirtyDeliver = await mq.deliverToBranch({
      integrationBranch: integration.branchName,
      targetBranch: "main",
      requireClean: true,
    });
    expect(dirtyDeliver.ok).toBe(false);
    await fs.rm(path.join(repoRoot, "untracked.tmp"));

    // Clean delivery to checked-out main succeeds
    const delivered = await mq.deliverToBranch({
      integrationBranch: integration.branchName,
      targetBranch: "main",
      requireClean: true,
    });
    expect(delivered.ok).toBe(true);
    if (mergeB.outcome === "merged") {
      expect(delivered.commit).toBe(mergeB.integrationCommit);
    }
    expect(await git.getHeadCommit(repoRoot)).toBe(delivered.commit);
    expect(await fs.readFile(path.join(repoRoot, "a.txt"), "utf8")).toBe("a-from-ta\n");
    expect(await fs.readFile(path.join(repoRoot, "b.txt"), "utf8")).toBe("b-from-tb\n");
  });

  it("reports conflict and exact conflictFiles when 2 branches modify the same line", async () => {
    const { repoRoot, wt, mq } = await setup();
    const runId = "run-conflict";
    const integration = await wt.ensureIntegrationBranch(runId, "main");

    const ws1 = await wt.provisionWorkspace(runId, makeTask("c1"));
    const ws2 = await wt.provisionWorkspace(runId, makeTask("c2"));

    await fs.writeFile(path.join(ws1.worktreePath!, "shared.txt"), "line1=from-c1\nline2=base\n", "utf8");
    const commit1 = await wt.commitTaskChanges(ws1.worktreePath!, "c1 change");

    await fs.writeFile(path.join(ws2.worktreePath!, "shared.txt"), "line1=from-c2\nline2=base\n", "utf8");
    const commit2 = await wt.commitTaskChanges(ws2.worktreePath!, "c2 change");

    const res1 = await mq.processEntry({
      runId,
      integrationBranch: integration.branchName,
      entry: makeEntry("mq-c1", "c1", ws1.branchName!, commit1.treeHash),
      smokeCommands: [],
    });
    expect(res1.outcome).toBe("merged");

    const intCommitBefore = await runGit(repoRoot, ["rev-parse", integration.branchName]);

    const res2 = await mq.processEntry({
      runId,
      integrationBranch: integration.branchName,
      entry: makeEntry("mq-c2", "c2", ws2.branchName!, commit2.treeHash),
      smokeCommands: [],
    });
    expect(res2.outcome).toBe("conflict");
    if (res2.outcome === "conflict") {
      expect(res2.conflictFiles).toEqual(["shared.txt"]);
    }

    // Integration branch was not moved by failed conflicting merge
    const intCommitAfter = await runGit(repoRoot, ["rev-parse", integration.branchName]);
    expect(intCommitAfter).toBe(intCommitBefore);

    // Temp merge worktree was cleaned up
    await expect(
      fs.access(path.join(repoRoot, ".orchestrator", "wt", runId, "_merge-mq-c2")),
    ).rejects.toThrow();
  });

  it("rolls back / refuses integration update when smokeCommands fail", async () => {
    const { repoRoot, wt, mq } = await setup();
    const runId = "run-smoke";
    const integration = await wt.ensureIntegrationBranch(runId, "main");
    const ws = await wt.provisionWorkspace(runId, makeTask("s1"));

    await fs.writeFile(path.join(ws.worktreePath!, "a.txt"), "bad-change\n", "utf8");
    const commit = await wt.commitTaskChanges(ws.worktreePath!, "bad change");

    const res = await mq.processEntry({
      runId,
      integrationBranch: integration.branchName,
      entry: makeEntry("mq-s1", "s1", ws.branchName!, commit.treeHash),
      smokeCommands: ["node -e \"console.error('smoke fail'); process.exit(1)\""],
    });
    expect(res.outcome).toBe("smoke_failed");
    if (res.outcome === "smoke_failed") {
      expect(res.results).toHaveLength(1);
      expect(res.results[0]!.exitCode).toBe(1);
      expect(res.results[0]!.passed).toBe(false);
    }

    // Integration branch remains at baseCommit
    const intCommit = await runGit(repoRoot, ["rev-parse", integration.branchName]);
    expect(intCommit).toBe(integration.baseCommit);
    expect(await runGit(repoRoot, ["show", `${integration.branchName}:a.txt`])).toBe("a-base");
  });

  it("merge strategy creates 3-way merge commits and reports conflicts without moving integration", async () => {
    const { repoRoot, wt, mq } = await setup();
    const runId = "run-merge-strategy";
    const integration = await wt.ensureIntegrationBranch(runId, "main");

    const ws1 = await wt.provisionWorkspace(runId, makeTask("m1"));
    await fs.writeFile(
      path.join(ws1.worktreePath!, "shared.txt"),
      "line1=from-m1\nline2=base\n",
      "utf8",
    );
    const commit1 = await wt.commitTaskChanges(ws1.worktreePath!, "m1 change");
    const merged1 = await mq.processEntry({
      runId,
      integrationBranch: integration.branchName,
      entry: { ...makeEntry("mq-m1", "m1", ws1.branchName!, commit1.treeHash), strategy: "merge" },
      smokeCommands: [],
      strategy: "merge",
    });
    expect(merged1.outcome).toBe("merged");
    if (merged1.outcome === "merged") {
      const parents = (
        await runGit(repoRoot, [
          "rev-list",
          "--parents",
          "-n",
          "1",
          merged1.integrationCommit,
        ])
      ).split(" ");
      expect(parents).toHaveLength(3);
    }

    // A follow-up commit is merged even though its branch is based on the
    // previous integration tip; --no-ff still records a merge commit.
    const ws2 = await wt.provisionWorkspace(runId, makeTask("m2"));
    await fs.writeFile(
      path.join(ws2.worktreePath!, "shared.txt"),
      "line1=from-m1\nline2=from-m2\n",
      "utf8",
    );
    const commit2 = await wt.commitTaskChanges(ws2.worktreePath!, "m2 change");
    const merged2 = await mq.processEntry({
      runId,
      integrationBranch: integration.branchName,
      entry: { ...makeEntry("mq-m2", "m2", ws2.branchName!, commit2.treeHash), strategy: "merge" },
      smokeCommands: [],
      strategy: "merge",
    });
    expect(merged2.outcome).toBe("merged");
    expect(
      await runGit(repoRoot, ["show", `${integration.branchName}:shared.txt`]),
    ).toBe("line1=from-m1\nline2=from-m2");

    // Advance integration independently, then merge a branch editing the same
    // line: the conflict is reported and integration stays untouched.
    const ws3 = await wt.provisionWorkspace(runId, makeTask("m3"));
    await fs.writeFile(
      path.join(ws3.worktreePath!, "shared.txt"),
      "line1=from-m3\nline2=from-m2\n",
      "utf8",
    );
    const commit3 = await wt.commitTaskChanges(ws3.worktreePath!, "m3 change");
    const ws4 = await wt.provisionWorkspace(runId, makeTask("m4"));
    await fs.writeFile(
      path.join(ws4.worktreePath!, "shared.txt"),
      "line1=from-m4\nline2=from-m2\n",
      "utf8",
    );
    const commit4 = await wt.commitTaskChanges(ws4.worktreePath!, "m4 change");
    const merged4 = await mq.processEntry({
      runId,
      integrationBranch: integration.branchName,
      entry: makeEntry("mq-m4", "m4", ws4.branchName!, commit4.treeHash),
      smokeCommands: [],
    });
    expect(merged4.outcome).toBe("merged");
    const beforeConflict = await runGit(repoRoot, ["rev-parse", integration.branchName]);

    const conflicted = await mq.processEntry({
      runId,
      integrationBranch: integration.branchName,
      entry: { ...makeEntry("mq-m3", "m3", ws3.branchName!, commit3.treeHash), strategy: "merge" },
      smokeCommands: [],
      strategy: "merge",
    });
    expect(conflicted.outcome).toBe("conflict");
    if (conflicted.outcome === "conflict") {
      expect(conflicted.conflictFiles).toEqual(["shared.txt"]);
    }
    expect(await runGit(repoRoot, ["rev-parse", integration.branchName])).toBe(beforeConflict);
  });

  it("deliverToBranch requires merge strategy for a diverged target branch", async () => {
    const { repoRoot, wt, mq } = await setup();
    await runGit(repoRoot, ["checkout", "-b", "release"]);
    await fs.writeFile(path.join(repoRoot, "release.txt"), "release-only\n", "utf8");
    await runGit(repoRoot, ["add", "-A"]);
    await runGit(repoRoot, ["commit", "-m", "release base change"]);
    await runGit(repoRoot, ["checkout", "main"]);

    const runId = "run-deliver-merge";
    const integration = await wt.ensureIntegrationBranch(runId, "main");
    const ws = await wt.provisionWorkspace(runId, makeTask("d1"));
    await fs.writeFile(path.join(ws.worktreePath!, "a.txt"), "a-from-delivery\n", "utf8");
    const commit = await wt.commitTaskChanges(ws.worktreePath!, "delivery change");
    const merged = await mq.processEntry({
      runId,
      integrationBranch: integration.branchName,
      entry: makeEntry("mq-d1", "d1", ws.branchName!, commit.treeHash),
      smokeCommands: [],
    });
    expect(merged.outcome).toBe("merged");

    const rebaseDelivery = await mq.deliverToBranch({
      integrationBranch: integration.branchName,
      targetBranch: "release",
      requireClean: true,
    });
    expect(rebaseDelivery.ok).toBe(false);
    expect(rebaseDelivery.error).toContain("cannot be fast-forwarded");

    const mergeDelivery = await mq.deliverToBranch({
      integrationBranch: integration.branchName,
      targetBranch: "release",
      requireClean: true,
      strategy: "merge",
    });
    expect(mergeDelivery.ok).toBe(true);
    if (mergeDelivery.ok) {
      const parents = (
        await runGit(repoRoot, ["rev-list", "--parents", "-n", "1", "release"])
      ).split(" ");
      expect(parents).toHaveLength(3);
      expect(await runGit(repoRoot, ["show", "release:a.txt"])).toBe("a-from-delivery");
      expect(await runGit(repoRoot, ["show", "release:release.txt"])).toBe("release-only");
    }
  });

  it("gcStaleWorktrees removes stale run worktrees and branches while preserving active runs", async () => {
    const { repoRoot, wt } = await setup();
    await wt.ensureIntegrationBranch("run-active", "main");
    const activeWs = await wt.provisionWorkspace("run-active", makeTask("keep"));

    await wt.ensureIntegrationBranch("run-stale-1", "main");
    const staleWs1 = await wt.provisionWorkspace("run-stale-1", makeTask("old1"));

    await wt.ensureIntegrationBranch("run-stale-2", "main");
    const staleWs2 = await wt.provisionWorkspace("run-stale-2", makeTask("old2"));

    const gc = await wt.gcStaleWorktrees(new Set(["run-active"]));
    expect(gc.removedPaths).toContain(staleWs1.worktreePath!);
    expect(gc.removedPaths).toContain(staleWs2.worktreePath!);
    expect(gc.removedBranches).toEqual(
      expect.arrayContaining([
        "orch/run-stale-1/main",
        "orch/run-stale-1/old1",
        "orch/run-stale-2/main",
        "orch/run-stale-2/old2",
      ]),
    );

    // Active worktree and branches are untouched
    await fs.access(activeWs.worktreePath!);
    const remaining = (
      await runGit(repoRoot, ["for-each-ref", "--format=%(refname:short)", "refs/heads/orch/"])
    )
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .sort();
    expect(remaining).toEqual(["orch/run-active/keep", "orch/run-active/main"]);
  });
});
