import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitExec, MergeQueue, WorktreeManager } from "@baton/isolation";
import {
  cleanupTempDirs,
  commitFile,
  createTempGitRepo,
  makeMergeEntry,
  makeTask,
  revParseOrNull,
} from "./helpers.js";

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

async function showFileAtRef(
  git: GitExec,
  repo: string,
  ref: string,
  relPath: string,
): Promise<string> {
  const res = await git.run(repo, ["show", `${ref}:${relPath}`]);
  if (res.exitCode !== 0) {
    throw new Error(`git show ${ref}:${relPath} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout;
}

describe("isolation/MergeQueue", () => {
  const git = new GitExec();
  const tempDirs: string[] = [];

  async function setup(): Promise<{
    repo: string;
    manager: WorktreeManager;
    queue: MergeQueue;
  }> {
    const repo = await createTempGitRepo(git, "orch-mq-test-");
    tempDirs.push(repo);
    const manager = new WorktreeManager(git, repo);
    const queue = new MergeQueue(git, manager, repo);
    return { repo, manager, queue };
  }

  afterEach(async () => {
    await cleanupTempDirs(tempDirs);
  });

  it("rebases and fast-forwards a clean non-overlapping task branch onto an advanced integration branch", async () => {
    const { repo, manager, queue } = await setup();
    const { branchName: integrationBranch } = await manager.ensureIntegrationBranch(
      "run-1",
      "main",
    );

    const ws1 = await manager.provisionWorkspace(
      "run-1",
      makeTask({ id: "t1", isolation: "worktree" }),
    );
    const ws2 = await manager.provisionWorkspace(
      "run-1",
      makeTask({ id: "t2", isolation: "worktree" }),
    );

    await fs.writeFile(path.join(ws1.worktreePath!, "src", "one.ts"), "export const one = 1;\n", "utf8");
    const c1 = await manager.commitTaskChanges(ws1.worktreePath!, "task one");

    await fs.writeFile(path.join(ws2.worktreePath!, "src", "two.ts"), "export const two = 2;\n", "utf8");
    const c2 = await manager.commitTaskChanges(ws2.worktreePath!, "task two");

    const r1 = await queue.processEntry({
      runId: "run-1",
      integrationBranch,
      entry: makeMergeEntry({
        id: "mq-1",
        taskId: "t1",
        branchName: ws1.branchName!,
        resultTreeHash: c1.treeHash,
      }),
      smokeCommands: [],
    });
    expect(r1.outcome).toBe("merged");
    if (r1.outcome !== "merged") return;
    expect(r1.integrationCommit).toBe(c1.commit);
    expect(await pathExists(ws1.worktreePath!)).toBe(false);
    expect(await revParseOrNull(git, repo, `refs/heads/${ws1.branchName!}`)).toBeNull();

    // Second task must rebase cleanly onto t1's integration commit.
    const r2 = await queue.processEntry({
      runId: "run-1",
      integrationBranch,
      entry: makeMergeEntry({
        id: "mq-2",
        taskId: "t2",
        branchName: ws2.branchName!,
        resultTreeHash: c2.treeHash,
      }),
      smokeCommands: [],
    });
    expect(r2.outcome).toBe("merged");
    if (r2.outcome !== "merged") return;

    const anc = await git.run(repo, [
      "merge-base",
      "--is-ancestor",
      r1.integrationCommit,
      r2.integrationCommit,
    ]);
    expect(anc.exitCode).toBe(0);
    expect(await showFileAtRef(git, repo, integrationBranch, "src/one.ts")).toBe(
      "export const one = 1;\n",
    );
    expect(await showFileAtRef(git, repo, integrationBranch, "src/two.ts")).toBe(
      "export const two = 2;\n",
    );
    expect(
      await pathExists(path.join(repo, ".orchestrator", "wt", "run-1", "_merge-mq-2")),
    ).toBe(false);
  });

  it("detects rebase conflict, aborts cleanly, preserves integration branch, and removes temp worktree", async () => {
    const { repo, manager, queue } = await setup();
    const { branchName: integrationBranch } = await manager.ensureIntegrationBranch(
      "run-1",
      "main",
    );
    const ws1 = await manager.provisionWorkspace(
      "run-1",
      makeTask({ id: "t1", isolation: "worktree" }),
    );
    const ws2 = await manager.provisionWorkspace(
      "run-1",
      makeTask({ id: "t2", isolation: "worktree" }),
    );

    await fs.writeFile(path.join(ws1.worktreePath!, "src", "app.ts"), "export const v = 10;\n", "utf8");
    const c1 = await manager.commitTaskChanges(ws1.worktreePath!, "t1 edit app");

    await fs.writeFile(path.join(ws2.worktreePath!, "src", "app.ts"), "export const v = 20;\n", "utf8");
    const c2 = await manager.commitTaskChanges(ws2.worktreePath!, "t2 conflicting edit app");

    const r1 = await queue.processEntry({
      runId: "run-1",
      integrationBranch,
      entry: makeMergeEntry({
        id: "mq-1",
        taskId: "t1",
        branchName: ws1.branchName!,
        resultTreeHash: c1.treeHash,
      }),
      smokeCommands: [],
    });
    expect(r1.outcome).toBe("merged");
    const tipBeforeConflict = await revParseOrNull(git, repo, `refs/heads/${integrationBranch}`);

    const r2 = await queue.processEntry({
      runId: "run-1",
      integrationBranch,
      entry: makeMergeEntry({
        id: "mq-2",
        taskId: "t2",
        branchName: ws2.branchName!,
        resultTreeHash: c2.treeHash,
      }),
      smokeCommands: [],
    });
    expect(r2.outcome).toBe("conflict");
    if (r2.outcome !== "conflict") return;
    expect(r2.conflictFiles).toEqual(["src/app.ts"]);
    expect(r2.summary).toContain("Rebase conflict");

    // Integration branch and conflicting task branch remain untouched; temp merge wt removed.
    expect(await revParseOrNull(git, repo, `refs/heads/${integrationBranch}`)).toBe(
      tipBeforeConflict,
    );
    expect(await revParseOrNull(git, repo, `refs/heads/${ws2.branchName!}`)).toBe(c2.commit);
    expect(await showFileAtRef(git, repo, integrationBranch, "src/app.ts")).toBe(
      "export const v = 10;\n",
    );
    expect(
      await pathExists(path.join(repo, ".orchestrator", "wt", "run-1", "_merge-mq-2")),
    ).toBe(false);
  });

  it("supports 3-way merge strategy preserving both parents and rolling back cleanly on conflict", async () => {
    const { repo, manager, queue } = await setup();
    const { branchName: integrationBranch } = await manager.ensureIntegrationBranch(
      "run-1",
      "main",
    );
    const ws1 = await manager.provisionWorkspace(
      "run-1",
      makeTask({ id: "t1", isolation: "worktree" }),
    );
    const ws2 = await manager.provisionWorkspace(
      "run-1",
      makeTask({ id: "t2", isolation: "worktree" }),
    );
    const ws3 = await manager.provisionWorkspace(
      "run-1",
      makeTask({ id: "t3", isolation: "worktree" }),
    );

    await fs.writeFile(path.join(ws1.worktreePath!, "src", "app.ts"), "export const v = 2;\n", "utf8");
    const c1 = await manager.commitTaskChanges(ws1.worktreePath!, "t1");
    await fs.writeFile(path.join(ws2.worktreePath!, "src", "other.ts"), "export const o = 2;\n", "utf8");
    const c2 = await manager.commitTaskChanges(ws2.worktreePath!, "t2");
    await fs.writeFile(path.join(ws3.worktreePath!, "src", "app.ts"), "export const v = 999;\n", "utf8");
    const c3 = await manager.commitTaskChanges(ws3.worktreePath!, "t3 conflict");

    const r1 = await queue.processEntry({
      runId: "run-1",
      integrationBranch,
      entry: makeMergeEntry({
        id: "mq-1",
        taskId: "t1",
        branchName: ws1.branchName!,
        resultTreeHash: c1.treeHash,
        strategy: "merge",
      }),
      smokeCommands: [],
    });
    expect(r1.outcome).toBe("merged");
    if (r1.outcome !== "merged") return;

    const r2 = await queue.processEntry({
      runId: "run-1",
      integrationBranch,
      entry: makeMergeEntry({
        id: "mq-2",
        taskId: "t2",
        branchName: ws2.branchName!,
        resultTreeHash: c2.treeHash,
        strategy: "merge",
      }),
      smokeCommands: [],
    });
    expect(r2.outcome).toBe("merged");
    if (r2.outcome !== "merged") return;

    // Both previous integration commit and task branch commit must be ancestors.
    const [ancInt, ancBranch] = await Promise.all([
      git.run(repo, ["merge-base", "--is-ancestor", r1.integrationCommit, r2.integrationCommit]),
      git.run(repo, ["merge-base", "--is-ancestor", c2.commit, r2.integrationCommit]),
    ]);
    expect(ancInt.exitCode).toBe(0);
    expect(ancBranch.exitCode).toBe(0);

    // Conflicting 3-way merge aborts cleanly and keeps r2.integrationCommit.
    const r3 = await queue.processEntry({
      runId: "run-1",
      integrationBranch,
      entry: makeMergeEntry({
        id: "mq-3",
        taskId: "t3",
        branchName: ws3.branchName!,
        resultTreeHash: c3.treeHash,
        strategy: "merge",
      }),
      smokeCommands: [],
    });
    expect(r3.outcome).toBe("conflict");
    if (r3.outcome !== "conflict") return;
    expect(r3.conflictFiles).toEqual(["src/app.ts"]);
    expect(await revParseOrNull(git, repo, `refs/heads/${integrationBranch}`)).toBe(
      r2.integrationCommit,
    );
  });

  it("blocks merge on smoke failure and forwards cacheEnv to passing smoke commands", async () => {
    const { repo, manager, queue } = await setup();
    const { branchName: integrationBranch, baseCommit } =
      await manager.ensureIntegrationBranch("run-1", "main");
    const ws = await manager.provisionWorkspace(
      "run-1",
      makeTask({ id: "t-smoke", isolation: "worktree" }),
    );
    await fs.writeFile(path.join(ws.worktreePath!, "src", "s.ts"), "export const s = 1;\n", "utf8");
    const c = await manager.commitTaskChanges(ws.worktreePath!, "smoke slice");

    const failed = await queue.processEntry({
      runId: "run-1",
      integrationBranch,
      entry: makeMergeEntry({
        id: "mq-smoke-fail",
        taskId: "t-smoke",
        branchName: ws.branchName!,
        resultTreeHash: c.treeHash,
      }),
      smokeCommands: ["echo boom >&2 && exit 3"],
    });
    expect(failed.outcome).toBe("smoke_failed");
    if (failed.outcome === "smoke_failed") {
      expect(failed.results[0]?.exitCode).toBe(3);
      expect(failed.results[0]?.stderrTail).toContain("boom");
    }
    expect(await revParseOrNull(git, repo, `refs/heads/${integrationBranch}`)).toBe(baseCommit);

    const passed = await queue.processEntry({
      runId: "run-1",
      integrationBranch,
      entry: makeMergeEntry({
        id: "mq-smoke-ok",
        taskId: "t-smoke",
        branchName: ws.branchName!,
        resultTreeHash: c.treeHash,
      }),
      smokeCommands: ['test "$CUSTOM_CACHE" = "/tmp/cache-hit"'],
      cacheEnv: { CUSTOM_CACHE: "/tmp/cache-hit" },
    });
    expect(passed.outcome).toBe("merged");
    expect(await revParseOrNull(git, repo, `refs/heads/${integrationBranch}`)).toBe(c.commit);
  });

  it("rejects tree hash drift (AUD-06), missing refs, and unsafe segments", async () => {
    const { repo, manager, queue } = await setup();
    const { branchName: integrationBranch, baseCommit } =
      await manager.ensureIntegrationBranch("run-1", "main");
    const ws = await manager.provisionWorkspace(
      "run-1",
      makeTask({ id: "t-drift", isolation: "worktree" }),
    );
    await fs.writeFile(path.join(ws.worktreePath!, "src", "d.ts"), "export const d = 1;\n", "utf8");
    const c = await manager.commitTaskChanges(ws.worktreePath!, "drift task");

    const drift = await queue.processEntry({
      runId: "run-1",
      integrationBranch,
      entry: makeMergeEntry({
        id: "mq-drift",
        taskId: "t-drift",
        branchName: ws.branchName!,
        resultTreeHash: "f".repeat(40),
      }),
      smokeCommands: [],
    });
    expect(drift.outcome).toBe("failed");
    if (drift.outcome === "failed") {
      expect(drift.summary).toContain("Tree hash mismatch");
    }
    expect(await revParseOrNull(git, repo, `refs/heads/${integrationBranch}`)).toBe(baseCommit);

    const noInt = await queue.processEntry({
      runId: "run-1",
      integrationBranch: "orch/missing/main",
      entry: makeMergeEntry({ branchName: ws.branchName!, resultTreeHash: c.treeHash }),
      smokeCommands: [],
    });
    expect(noInt.outcome).toBe("failed");

    const noBranch = await queue.processEntry({
      runId: "run-1",
      integrationBranch,
      entry: makeMergeEntry({ branchName: "orch/run-1/ghost", resultTreeHash: c.treeHash }),
      smokeCommands: [],
    });
    expect(noBranch.outcome).toBe("failed");

    const badId = await queue.processEntry({
      runId: "../escape",
      integrationBranch,
      entry: makeMergeEntry({ branchName: ws.branchName!, resultTreeHash: c.treeHash }),
      smokeCommands: [],
    });
    expect(badId.outcome).toBe("failed");
    if (badId.outcome === "failed") {
      expect(badId.summary).toContain("Invalid runId");
    }
  });

  it("deliverToBranch refuses dirty working trees (tracked and untracked) unless requireClean is false", async () => {
    const { repo, manager, queue } = await setup();
    const { branchName: integrationBranch, baseCommit } =
      await manager.ensureIntegrationBranch("run-1", "main");
    const ws = await manager.provisionWorkspace(
      "run-1",
      makeTask({ id: "t-del", isolation: "worktree" }),
    );
    await fs.writeFile(path.join(ws.worktreePath!, "src", "del.ts"), "export const del = 1;\n", "utf8");
    const c = await manager.commitTaskChanges(ws.worktreePath!, "deliverable");
    await queue.processEntry({
      runId: "run-1",
      integrationBranch,
      entry: makeMergeEntry({
        id: "mq-del",
        taskId: "t-del",
        branchName: ws.branchName!,
        resultTreeHash: c.treeHash,
      }),
      smokeCommands: [],
    });

    // Tracked modification blocks delivery.
    await fs.writeFile(path.join(repo, "README.md"), "# Dirty\n", "utf8");
    const dirtyTracked = await queue.deliverToBranch({
      integrationBranch,
      targetBranch: "main",
    });
    expect(dirtyTracked.ok).toBe(false);
    expect(dirtyTracked.error).toContain("Working tree is dirty");
    expect(await git.getHeadCommit(repo)).toBe(baseCommit);

    // Restore tracked file and add untracked file -> still blocked.
    await git.run(repo, ["checkout", "--", "README.md"]);
    await fs.writeFile(path.join(repo, "untracked.tmp"), "dirty", "utf8");
    const dirtyUntracked = await queue.deliverToBranch({
      integrationBranch,
      targetBranch: "main",
    });
    expect(dirtyUntracked.ok).toBe(false);
    expect(dirtyUntracked.error).toContain("Working tree is dirty");

    // requireClean: false bypasses the guard and fast-forwards main.
    const forced = await queue.deliverToBranch({
      integrationBranch,
      targetBranch: "main",
      requireClean: false,
    });
    expect(forced).toEqual({ ok: true, commit: c.commit });
    expect(await git.getHeadCommit(repo)).toBe(c.commit);
  });

  it("deliverToBranch handles checked-out FF, non-checked-out FF, and creating a missing target branch", async () => {
    const { repo, manager, queue } = await setup();
    const { branchName: integrationBranch } = await manager.ensureIntegrationBranch(
      "run-1",
      "main",
    );
    const ws = await manager.provisionWorkspace(
      "run-1",
      makeTask({ id: "t-ff", isolation: "worktree" }),
    );
    await fs.writeFile(path.join(ws.worktreePath!, "src", "ff.ts"), "export const ff = 1;\n", "utf8");
    const c = await manager.commitTaskChanges(ws.worktreePath!, "ff change");
    await queue.processEntry({
      runId: "run-1",
      integrationBranch,
      entry: makeMergeEntry({
        id: "mq-ff",
        taskId: "t-ff",
        branchName: ws.branchName!,
        resultTreeHash: c.treeHash,
      }),
      smokeCommands: [],
    });

    // Missing integration branch fails cleanly.
    const missingInt = await queue.deliverToBranch({
      integrationBranch: "orch/no-run/main",
      targetBranch: "main",
    });
    expect(missingInt.ok).toBe(false);

    // Non-existent target branch is created at integrationCommit.
    const created = await queue.deliverToBranch({
      integrationBranch,
      targetBranch: "release/v1",
    });
    expect(created).toEqual({ ok: true, commit: c.commit });
    expect(await revParseOrNull(git, repo, "refs/heads/release/v1")).toBe(c.commit);

    // Checked-out main fast-forwards cleanly.
    const ffCheckedOut = await queue.deliverToBranch({
      integrationBranch,
      targetBranch: "main",
    });
    expect(ffCheckedOut).toEqual({ ok: true, commit: c.commit });
    expect(await git.getHeadCommit(repo)).toBe(c.commit);

    // Non-checked-out target branch fast-forwards via CAS update-ref.
    const baseBranch = await git.run(repo, ["checkout", "-b", "other-head"]);
    expect(baseBranch.exitCode).toBe(0);
    const mainPrev = await revParseOrNull(git, repo, "refs/heads/main");
    await commitFile(git, repo, "src/next.ts", "export const n = 1;\n", "advance other-head");
    const updatedInt = await git.run(repo, ["branch", "-f", integrationBranch, "other-head"]);
    expect(updatedInt.exitCode).toBe(0);
    const newTip = await git.getHeadCommit(repo);
    expect(newTip).not.toBe(mainPrev);

    const ffDetachedTarget = await queue.deliverToBranch({
      integrationBranch,
      targetBranch: "main",
    });
    expect(ffDetachedTarget).toEqual({ ok: true, commit: newTip });
    expect(await revParseOrNull(git, repo, "refs/heads/main")).toBe(newTip);
  });

  it("deliverToBranch rejects non-FF under rebase strategy and handles merge strategy (clean & conflict rollback)", async () => {
    const { repo, manager, queue } = await setup();
    const { branchName: integrationBranch } = await manager.ensureIntegrationBranch(
      "run-1",
      "main",
    );
    const ws = await manager.provisionWorkspace(
      "run-1",
      makeTask({ id: "t-div", isolation: "worktree" }),
    );
    await fs.writeFile(path.join(ws.worktreePath!, "src", "div.ts"), "export const div = 1;\n", "utf8");
    const c = await manager.commitTaskChanges(ws.worktreePath!, "div change");
    await queue.processEntry({
      runId: "run-1",
      integrationBranch,
      entry: makeMergeEntry({
        id: "mq-div",
        taskId: "t-div",
        branchName: ws.branchName!,
        resultTreeHash: c.treeHash,
      }),
      smokeCommands: [],
    });

    // Advance main so it diverges from integrationBranch on a non-overlapping file.
    const mainCommit = await commitFile(
      git,
      repo,
      "README.md",
      "# Main Diverged\n",
      "main diverged",
    );

    const refusedFf = await queue.deliverToBranch({
      integrationBranch,
      targetBranch: "main",
      strategy: "rebase",
    });
    expect(refusedFf.ok).toBe(false);
    expect(refusedFf.error).toContain("Fast-forward merge");
    expect(await git.getHeadCommit(repo)).toBe(mainCommit);

    // 3-way merge strategy succeeds cleanly when checked out.
    const mergedCheckedOut = await queue.deliverToBranch({
      integrationBranch,
      targetBranch: "main",
      strategy: "merge",
    });
    expect(mergedCheckedOut.ok).toBe(true);
    expect(mergedCheckedOut.commit).toBeTruthy();
    expect(await showFileAtRef(git, repo, "main", "src/div.ts")).toBe(
      "export const div = 1;\n",
    );

    // Non-checked-out target branch: conflict must abort and preserve target branch ref.
    const conflictTarget = await git.run(repo, ["branch", "target-conflict", mainCommit]);
    expect(conflictTarget.exitCode).toBe(0);
    const ws2 = await manager.provisionWorkspace(
      "run-1",
      makeTask({ id: "t-conf", isolation: "worktree" }),
    );
    await fs.writeFile(path.join(ws2.worktreePath!, "README.md"), "# Integration Conflict\n", "utf8");
    const c2 = await manager.commitTaskChanges(ws2.worktreePath!, "readme conflict");
    await queue.processEntry({
      runId: "run-1",
      integrationBranch,
      entry: makeMergeEntry({
        id: "mq-conf",
        taskId: "t-conf",
        branchName: ws2.branchName!,
        resultTreeHash: c2.treeHash,
      }),
      smokeCommands: [],
    });

    const deliverConflict = await queue.deliverToBranch({
      integrationBranch,
      targetBranch: "target-conflict",
      strategy: "merge",
    });
    expect(deliverConflict.ok).toBe(false);
    expect(deliverConflict.error).toContain("README.md");
    expect(await revParseOrNull(git, repo, "refs/heads/target-conflict")).toBe(mainCommit);
  });
});
