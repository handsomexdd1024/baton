import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BASELINE_DELETED_MARKER,
  GitExec,
  KernelVerifier,
  MergeQueue,
  WorktreeManager,
  captureDirtyFingerprints,
} from "@baton/isolation";
import type { TaskContract } from "@baton/protocol";
import {
  cleanupTempDirs,
  commitFile,
  createEmptyGitRepo,
  createTempGitRepo,
  makeLease,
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

describe("isolation/WorktreeManager", () => {
  const git = new GitExec();
  const tempDirs: string[] = [];

  async function setup(): Promise<{ repo: string; manager: WorktreeManager }> {
    const repo = await createTempGitRepo(git, "orch-wt-test-");
    tempDirs.push(repo);
    return { repo, manager: new WorktreeManager(git, repo) };
  }

  afterEach(async () => {
    await cleanupTempDirs(tempDirs);
  });

  it("creates integration branch idempotently and adds .orchestrator/* and .baton/* exclude rules once", async () => {
    const { repo, manager } = await setup();
    const initialHead = await git.getHeadCommit(repo);

    const first = await manager.ensureIntegrationBranch("run-1", "main");
    expect(first).toEqual({
      branchName: "orch/run-1/main",
      baseCommit: initialHead,
    });

    // Moving main afterwards must not reset the existing integration branch.
    await commitFile(git, repo, "README.md", "# Updated\n", "advance main");
    const second = await manager.ensureIntegrationBranch("run-1", "main");
    expect(second).toEqual(first);

    const excludePath = path.join(repo, ".git", "info", "exclude");
    const excludeContent = await fs.readFile(excludePath, "utf8");
    const lines = excludeContent.split(/\r?\n/).map((line) => line.trim());
    expect(lines.filter((line) => line === ".orchestrator/*")).toHaveLength(1);
    expect(lines.filter((line) => line === "!.orchestrator/teams/")).toHaveLength(1);
    expect(lines.filter((line) => line === ".orchestrator" || line === ".orchestrator/")).toHaveLength(0);
    expect(lines.filter((line) => line === ".baton/*")).toHaveLength(1);
    expect(lines.filter((line) => line === "!.baton/teams/")).toHaveLength(1);
    expect(lines.filter((line) => line === "!.baton/skills/")).toHaveLength(1);
    expect(lines.filter((line) => line === "!.baton/skills/**")).toHaveLength(1);

    // .orchestrator/runs/ is ignored while .orchestrator/teams/ stays visible in git status.
    await fs.mkdir(path.join(repo, ".orchestrator", "runs", "run-1"), { recursive: true });
    await fs.writeFile(path.join(repo, ".orchestrator", "runs", "run-1", "state.json"), "{}", "utf8");
    await fs.mkdir(path.join(repo, ".orchestrator", "teams"), { recursive: true });
    await fs.writeFile(path.join(repo, ".orchestrator", "teams", "dev.yaml"), "name: dev\n", "utf8");
    const status = await git.getStatusPorcelain(repo);
    expect(status.some((entry) => entry.includes(".orchestrator/runs"))).toBe(false);
    expect(status.some((entry) => entry.includes(".orchestrator/teams"))).toBe(true);
  });

  it("ignores .baton/runs/* via info/exclude without .gitignore so read-only/shared-soft verification stays clean", async () => {
    const { repo, manager } = await setup();
    const verifier = new KernelVerifier(git);

    // Ensure no .gitignore exists in this external repo.
    await expect(pathExists(path.join(repo, ".gitignore"))).resolves.toBe(false);

    const task = makeTask({ id: "ro-baton-check", isolation: "read-only", inScope: [] });
    const ws = await manager.provisionWorkspace("run-ext", task);
    const lease = makeLease("run-ext", task.id, {
      isolation: "read-only",
      worktreePath: ws.worktreePath,
      baseCommit: ws.baseCommit,
      baselineDirty: ws.baselineDirty,
    });

    // Simulate baton serve writing runtime state under .baton/runs alongside user .baton/teams/.
    await fs.mkdir(path.join(repo, ".baton", "runs", "run-ext"), { recursive: true });
    await fs.writeFile(
      path.join(repo, ".baton", "runs", "run-ext", "snapshot.json"),
      JSON.stringify({ runId: "run-ext" }),
      "utf8",
    );
    await fs.mkdir(path.join(repo, ".baton", "teams"), { recursive: true });
    const teamFile = path.join(repo, ".baton", "teams", "dev.yaml");
    await fs.writeFile(teamFile, "name: dev\n", "utf8");

    // Runtime internals under .baton/runs are hidden from git status, while .baton/teams/ stays visible.
    const status = await git.getStatusPorcelain(repo);
    expect(status.some((entry) => entry.includes(".baton/runs"))).toBe(false);
    expect(status.some((entry) => entry.includes(".baton/teams"))).toBe(true);

    // Remove untracked .baton/teams/dev.yaml to verify .baton/runs alone passes read-only verification cleanly.
    await fs.rm(teamFile);
    const statusAfterTeamRemoved = await git.getStatusPorcelain(repo);
    expect(statusAfterTeamRemoved).toEqual([]);

    const ev = await verifier.verifyGitDiffTask({
      task,
      lease,
      worktreePath: ws.worktreePath!,
    });
    expect(ev.allPassed).toBe(true);
    expect(ev.outOfScopeViolations).toEqual([]);
  });

  it("rejects empty repo, missing base branch, and unsafe runId/taskId segments", async () => {
    const empty = await createEmptyGitRepo(git, "orch-wt-empty-");
    tempDirs.push(empty);
    const emptyMgr = new WorktreeManager(git, empty);

    await expect(emptyMgr.ensureIntegrationBranch("run-e", "main")).rejects.toThrow(
      /repository has no commits/,
    );
    await expect(
      emptyMgr.provisionWorkspace("run-e", makeTask({ isolation: "shared-soft" })),
    ).rejects.toThrow(/repository has no commits/);
    await expect(
      emptyMgr.provisionWorkspace("run-e", makeTask({ isolation: "worktree" })),
    ).rejects.toThrow(/repository has no commits/);

    const { manager } = await setup();
    await expect(manager.ensureIntegrationBranch("../bad", "main")).rejects.toThrow(
      /Invalid runId/,
    );
    await expect(manager.ensureIntegrationBranch("a/b", "main")).rejects.toThrow(
      /Invalid runId/,
    );
    await expect(manager.ensureIntegrationBranch("run-1", "no-such-branch")).rejects.toThrow(
      /Base branch\/ref not found/,
    );
    await expect(
      manager.provisionWorkspace("run-1", makeTask({ id: "../evil", isolation: "worktree" })),
    ).rejects.toThrow(/Invalid taskId/);
  });

  it("rejects git-invalid ref segments, whitespace-only lineageKey, and reserved name main", async () => {
    const { manager } = await setup();
    await manager.ensureIntegrationBranch("run-seg", "main");

    const invalidSegments = [
      "",
      "   ",
      ".",
      "..",
      "a..b",
      ".hidden",
      "foo.",
      "foo.lock",
      "foo@{0}",
      "foo~1",
      "foo^1",
      "foo:bar",
      "foo?bar",
      "foo*bar",
      "foo[0]",
      "foo bar",
      "@",
      "foo\tbar",
      "foo\x01bar",
      "foo\x7fbar",
      "a/b",
      "a\\b",
    ];

    for (const seg of invalidSegments) {
      await expect(manager.ensureIntegrationBranch(seg, "main")).rejects.toThrow(
        /Invalid runId/,
      );
      await expect(
        manager.provisionWorkspace("run-seg", makeTask({ id: seg, isolation: "worktree" })),
      ).rejects.toThrow(/Invalid taskId/);
      await expect(
        manager.provisionWorkspace(
          "run-seg",
          makeTask({ id: "valid-task", isolation: "worktree" }),
          { lineageKey: seg },
        ),
      ).rejects.toThrow(/Invalid lineageKey/);
    }

    // Reserved "main" must be rejected for both taskId and lineageKey so it never
    // collides with orch/<runId>/main.
    await expect(
      manager.provisionWorkspace("run-seg", makeTask({ id: "main", isolation: "worktree" })),
    ).rejects.toThrow(/reserved name "main"/);
    await expect(
      manager.provisionWorkspace(
        "run-seg",
        makeTask({ id: "valid-task", isolation: "worktree" }),
        { lineageKey: "main" },
      ),
    ).rejects.toThrow(/reserved name "main"/);
    await expect(
      manager.provisionWorkspace(
        "run-seg",
        makeTask({ id: "valid-task", isolation: "remote-git" }),
        { lineageKey: "main" },
      ),
    ).rejects.toThrow(/reserved name "main"/);
    await expect(manager.removeTaskWorktree("run-seg", "main")).rejects.toThrow(
      /reserved name "main"/,
    );

    // Valid embedded '@' and dots remain allowed.
    const okWs = await manager.provisionWorkspace(
      "run-seg",
      makeTask({ id: "feat@1.2", isolation: "worktree" }),
    );
    expect(okWs.branchName).toBe("orch/run-seg/feat@1.2");
  });

  it("provisions isolated worktree with expected branch, baseCommit, and cache env injection", async () => {
    const { repo, manager } = await setup();
    const { baseCommit } = await manager.ensureIntegrationBranch("run-1", "main");
    const task = makeTask({ id: "slice-a", isolation: "worktree" });

    const ws = await manager.provisionWorkspace("run-1", task);
    const expectedWt = path.join(repo, ".baton", "wt", "run-1", "slice-a");
    const cacheBase = path.join(repo, ".baton", "cache");

    expect(ws.isolation).toBe("worktree");
    expect(ws.worktreePath).toBe(expectedWt);
    expect(ws.branchName).toBe("orch/run-1/slice-a");
    expect(ws.baseCommit).toBe(baseCommit);
    expect(ws.env).toEqual({
      CARGO_TARGET_DIR: path.join(cacheBase, "cargo-target"),
      GOCACHE: path.join(cacheBase, "go-build"),
      PNPM_STORE_DIR: path.join(cacheBase, "pnpm-store"),
    });
    expect(await pathExists(path.join(expectedWt, ".git"))).toBe(true);
    expect(await revParseOrNull(git, repo, "refs/heads/orch/run-1/slice-a")).toBe(
      baseCommit,
    );

    // Re-provisioning the same worktree on the same branch is idempotent.
    const wsAgain = await manager.provisionWorkspace("run-1", task);
    expect(wsAgain).toEqual(ws);
  });

  it("rebuilds corrupted directory at worktree path and reattaches pre-existing branch", async () => {
    const { repo, manager } = await setup();
    const { baseCommit } = await manager.ensureIntegrationBranch("run-1", "main");
    const wtPath = path.join(repo, ".baton", "wt", "run-1", "slice-r");

    // Pre-create a branch without a checkout and an orphan non-git directory.
    const createBranch = await git.run(repo, ["branch", "orch/run-1/slice-r", baseCommit]);
    expect(createBranch.exitCode).toBe(0);
    await fs.mkdir(wtPath, { recursive: true });
    await fs.writeFile(path.join(wtPath, "stale.txt"), "junk", "utf8");

    const ws = await manager.provisionWorkspace(
      "run-1",
      makeTask({ id: "slice-r", isolation: "worktree" }),
    );
    expect(ws.worktreePath).toBe(wtPath);
    expect(await pathExists(path.join(wtPath, ".git"))).toBe(true);
    expect(await pathExists(path.join(wtPath, "stale.txt"))).toBe(false);
    expect(await revParseOrNull(git, wtPath, "HEAD")).toBe(baseCommit);
  });

  it("falls back to repo HEAD when integration branch is missing, and supports remote-env/remote-git", async () => {
    const { repo, manager } = await setup();
    const head = await git.getHeadCommit(repo);
    const fallbackWs = await manager.provisionWorkspace(
      "run-missing",
      makeTask({ id: "t1", isolation: "worktree" }),
    );
    expect(fallbackWs.baseCommit).toBe(head);
    expect(fallbackWs.branchName).toBe("orch/run-missing/t1");
    expect(fallbackWs.worktreePath).toBe(
      path.join(repo, ".baton", "wt", "run-missing", "t1"),
    );
    expect(await pathExists(path.join(fallbackWs.worktreePath!, ".git"))).toBe(true);

    const remoteEnv = await manager.provisionWorkspace(
      "run-1",
      makeTask({ id: "t-env", isolation: "remote-env" }),
    );
    expect(remoteEnv).toEqual({
      isolation: "remote-env",
      worktreePath: null,
      branchName: null,
      baseCommit: null,
      env: {},
    });

    const { baseCommit } = await manager.ensureIntegrationBranch("run-1", "main");
    const remoteGit = await manager.provisionWorkspace(
      "run-1",
      makeTask({ id: "t-git", isolation: "remote-git" }),
    );
    expect(remoteGit).toEqual({
      isolation: "remote-git",
      worktreePath: null,
      branchName: "orch/run-1/t-git",
      baseCommit,
      env: {},
    });
  });

  it("provisions read-only and shared-soft workspaces with cache env and baselineDirty snapshot", async () => {
    const { repo, manager } = await setup();
    const head = await git.getHeadCommit(repo);
    const cacheBase = path.join(repo, ".baton", "cache");

    // Seed pre-existing modified, deleted, untracked file, untracked directory, and internal file.
    await fs.writeFile(path.join(repo, "src", "app.ts"), "export const v = 99;\n", "utf8");
    await fs.rm(path.join(repo, "src", "other.ts"));
    await fs.writeFile(path.join(repo, "notes.txt"), "baseline note\n", "utf8");
    await fs.mkdir(path.join(repo, "tmp-dir"), { recursive: true });
    await fs.writeFile(path.join(repo, "tmp-dir", "a.txt"), "alpha", "utf8");
    await fs.mkdir(path.join(repo, ".orchestrator", "runs"), { recursive: true });
    await fs.writeFile(path.join(repo, ".orchestrator", "runs", "state.json"), "{}", "utf8");
    await fs.mkdir(path.join(repo, ".baton", "runs"), { recursive: true });
    await fs.writeFile(path.join(repo, ".baton", "runs", "state.json"), "{}", "utf8");

    const soft = await manager.provisionWorkspace(
      "run-soft",
      makeTask({ isolation: "shared-soft" }),
    );
    expect(soft.worktreePath).toBe(path.resolve(repo));
    expect(soft.branchName).toBeNull();
    expect(soft.baseCommit).toBe(head);
    expect(soft.env).toEqual({
      CARGO_TARGET_DIR: path.join(cacheBase, "cargo-target"),
      GOCACHE: path.join(cacheBase, "go-build"),
      PNPM_STORE_DIR: path.join(cacheBase, "pnpm-store"),
    });
    expect(soft.baselineDirty?.["src/app.ts"]).toMatch(/^[a-f0-9]{64}$/);
    expect(soft.baselineDirty?.["src/other.ts"]).toBe(BASELINE_DELETED_MARKER);
    expect(soft.baselineDirty?.["notes.txt"]).toMatch(/^[a-f0-9]{64}$/);
    expect(soft.baselineDirty?.["tmp-dir/a.txt"]).toMatch(/^[a-f0-9]{64}$/);
    expect(
      Object.keys(soft.baselineDirty ?? {}).some((p) => p.startsWith(".orchestrator")),
    ).toBe(false);
    expect(
      Object.keys(soft.baselineDirty ?? {}).some((p) => p.startsWith(".baton")),
    ).toBe(false);

    const ro = await manager.provisionWorkspace(
      "run-ro",
      makeTask({ isolation: "read-only" }),
    );
    expect(ro.worktreePath).toBe(path.resolve(repo));
    expect(ro.branchName).toBeNull();
    expect(ro.baselineDirty).toEqual(soft.baselineDirty);

    // captureDirtyFingerprints reflects content updates on dirty files.
    await fs.writeFile(path.join(repo, "notes.txt"), "changed note\n", "utf8");
    const updated = await captureDirtyFingerprints(git, repo);
    expect(updated["notes.txt"]).not.toBe(soft.baselineDirty?.["notes.txt"]);
  });

  it("measures dirty bytes across modified, untracked, nested, and deleted paths", async () => {
    const { repo, manager } = await setup();
    await manager.ensureIntegrationBranch("run-1", "main");
    const ws = await manager.provisionWorkspace(
      "run-1",
      makeTask({ id: "bytes-task", isolation: "worktree" }),
    );
    const wt = ws.worktreePath!;

    expect(await manager.measureDirtyBytes(wt)).toBe(0);

    await fs.writeFile(path.join(wt, "src", "app.ts"), "1234567890", "utf8");
    await fs.mkdir(path.join(wt, "extra"), { recursive: true });
    await fs.writeFile(path.join(wt, "extra", "new.bin"), Buffer.alloc(15, 0x61));
    await fs.rm(path.join(wt, "src", "other.ts"));

    expect(await manager.measureDirtyBytes(wt)).toBe(25);
  });

  it("commits task changes without creating empty commits on clean trees", async () => {
    const { repo, manager } = await setup();
    const { baseCommit } = await manager.ensureIntegrationBranch("run-1", "main");
    const ws = await manager.provisionWorkspace(
      "run-1",
      makeTask({ id: "commit-task", isolation: "worktree" }),
    );
    const wt = ws.worktreePath!;

    // Clean worktree yields existing commit and tree hash.
    const cleanRes = await manager.commitTaskChanges(wt, "no-op");
    expect(cleanRes.commit).toBe(baseCommit);
    expect(cleanRes.treeHash).toBe(await git.writeTree(wt));

    await fs.writeFile(path.join(wt, "src", "feature.ts"), "export const f = 1;\n", "utf8");
    const committed = await manager.commitTaskChanges(wt, "add feature");
    expect(committed.commit).not.toBe(baseCommit);
    expect(committed.treeHash).toBe(await git.writeTree(wt));
    expect(await git.getStatusPorcelain(wt)).toEqual([]);
  });

  it("removes a task worktree, deletes its branch, and removes empty run directory", async () => {
    const { repo, manager } = await setup();
    await manager.ensureIntegrationBranch("run-1", "main");
    const ws = await manager.provisionWorkspace(
      "run-1",
      makeTask({ id: "rm-task", isolation: "worktree" }),
    );
    const wt = ws.worktreePath!;
    expect(await pathExists(wt)).toBe(true);

    await manager.removeTaskWorktree("run-1", "rm-task");
    expect(await pathExists(wt)).toBe(false);
    expect(await pathExists(path.dirname(wt))).toBe(false);
    expect(await revParseOrNull(git, repo, "refs/heads/orch/run-1/rm-task")).toBeNull();
    // Integration branch remains intact after task worktree removal.
    expect(await revParseOrNull(git, repo, "refs/heads/orch/run-1/main")).not.toBeNull();
  });

  it("gcStaleWorktrees protects active and paused runs while removing closed, orphan, and branch-only stale runs", async () => {
    const { repo, manager } = await setup();
    const head = await git.getHeadCommit(repo);

    // Active run & paused run: both must be kept intact.
    await manager.ensureIntegrationBranch("run-active", "main");
    const activeWs = await manager.provisionWorkspace(
      "run-active",
      makeTask({ id: "t-act", isolation: "worktree" }),
    );
    await manager.ensureIntegrationBranch("run-paused", "main");
    const pausedWs = await manager.provisionWorkspace(
      "run-paused",
      makeTask({ id: "t-pause", isolation: "worktree" }),
    );

    // Stale closed run with registered worktree + branch.
    await manager.ensureIntegrationBranch("run-closed", "main");
    const closedWs = await manager.provisionWorkspace(
      "run-closed",
      makeTask({ id: "t-done", isolation: "worktree" }),
    );

    // Orphan directory without git worktree registration.
    const orphanDir = path.join(repo, ".baton", "wt", "run-orphan", "leftover");
    await fs.mkdir(orphanDir, { recursive: true });
    await fs.writeFile(path.join(orphanDir, "temp.txt"), "stale", "utf8");

    // Branch-only stale run without any directory on disk.
    const branchOnly = await git.run(repo, ["branch", "orch/run-branch-only/main", head]);
    expect(branchOnly.exitCode).toBe(0);

    // Unrelated user branch must never be touched.
    const userBranch = await git.run(repo, ["branch", "feature/keep-me", head]);
    expect(userBranch.exitCode).toBe(0);

    const activeRunIds = new Set(["run-active", "run-paused"]);
    const gc = await manager.gcStaleWorktrees(activeRunIds);

    expect(gc.removedPaths).toEqual(
      [closedWs.worktreePath!, orphanDir].sort(),
    );
    expect(gc.removedBranches).toEqual([
      "orch/run-branch-only/main",
      "orch/run-closed/main",
      "orch/run-closed/t-done",
    ]);

    // Active and paused worktrees + branches are preserved.
    expect(await pathExists(activeWs.worktreePath!)).toBe(true);
    expect(await pathExists(pausedWs.worktreePath!)).toBe(true);
    expect(await revParseOrNull(git, repo, "refs/heads/orch/run-active/main")).not.toBeNull();
    expect(await revParseOrNull(git, repo, "refs/heads/orch/run-active/t-act")).not.toBeNull();
    expect(await revParseOrNull(git, repo, "refs/heads/orch/run-paused/main")).not.toBeNull();
    expect(await revParseOrNull(git, repo, "refs/heads/orch/run-paused/t-pause")).not.toBeNull();

    // Closed/orphan/branch-only artifacts are removed; unrelated branch kept.
    expect(await pathExists(path.join(repo, ".baton", "wt", "run-closed"))).toBe(false);
    expect(await pathExists(path.join(repo, ".baton", "wt", "run-orphan"))).toBe(false);
    expect(await revParseOrNull(git, repo, "refs/heads/orch/run-closed/main")).toBeNull();
    expect(await revParseOrNull(git, repo, "refs/heads/orch/run-closed/t-done")).toBeNull();
    expect(await revParseOrNull(git, repo, "refs/heads/orch/run-branch-only/main")).toBeNull();
    expect(await revParseOrNull(git, repo, "refs/heads/feature/keep-me")).toBe(head);
    expect(gc.removedRefs).toEqual([]);
  });

  it("reuses lineage worktree and branch across root and repair tasks while writing rollback refs", async () => {
    const { repo, manager } = await setup();
    const { baseCommit } = await manager.ensureIntegrationBranch("run-lin", "main");

    // Initial attempt creates worktree & branch indexed by root task ID.
    const rootWs = await manager.provisionWorkspace(
      "run-lin",
      makeTask({ id: "feat-1", isolation: "worktree" }),
      { lineageKey: "feat-1", leaseEpoch: 1 },
    );
    const expectedWt = path.join(repo, ".baton", "wt", "run-lin", "feat-1");
    expect(rootWs.worktreePath).toBe(expectedWt);
    expect(rootWs.branchName).toBe("orch/run-lin/feat-1");
    expect(rootWs.baseCommit).toBe(baseCommit);
    expect(rootWs.rollbackRef).toBeUndefined();
    expect(
      await revParseOrNull(git, repo, "refs/orch/run-lin/feat-1/attempt-1"),
    ).toBeNull();

    // Commit work on attempt 1 plus leave an uncommitted file.
    const c1 = await commitFile(
      git,
      expectedWt,
      "src/app.ts",
      "export const v = 2;\n",
      "attempt 1 change",
    );
    await fs.writeFile(path.join(expectedWt, "src", "wip.ts"), "export const wip = true;\n", "utf8");

    // Repair r1 takes over using explicit lineageKey & leaseEpoch: zero cherry-pick.
    const repair1Ws = await manager.provisionWorkspace(
      "run-lin",
      makeTask({ id: "feat-1-repair-r1", kind: "repair", isolation: "worktree" }),
      { lineageKey: "feat-1", leaseEpoch: 2 },
    );
    expect(repair1Ws.worktreePath).toBe(expectedWt);
    expect(repair1Ws.branchName).toBe("orch/run-lin/feat-1");
    expect(repair1Ws.baseCommit).toBe(baseCommit);
    expect(repair1Ws.rollbackRef).toBe("refs/orch/run-lin/feat-1/attempt-2");
    expect(
      await revParseOrNull(git, repo, "refs/orch/run-lin/feat-1/attempt-2"),
    ).toBe(c1);
    expect(await fs.readFile(path.join(expectedWt, "src", "app.ts"), "utf8")).toBe(
      "export const v = 2;\n",
    );
    expect(await fs.readFile(path.join(expectedWt, "src", "wip.ts"), "utf8")).toBe(
      "export const wip = true;\n",
    );

    // Commit repair r1 work; repair r2 resolves lineage from optional rootTaskId.
    const c2 = await commitFile(
      git,
      expectedWt,
      "src/app.ts",
      "export const v = 3;\n",
      "repair r1 change",
    );
    const repair2Task = {
      ...makeTask({ id: "feat-1-repair-r2", kind: "repair", isolation: "worktree" }),
      rootTaskId: "feat-1",
    } as TaskContract;
    const repair2Ws = await manager.provisionWorkspace("run-lin", repair2Task, {
      leaseEpoch: 3,
    });
    expect(repair2Ws.worktreePath).toBe(expectedWt);
    expect(repair2Ws.branchName).toBe("orch/run-lin/feat-1");
    expect(repair2Ws.baseCommit).toBe(baseCommit);
    expect(repair2Ws.rollbackRef).toBe("refs/orch/run-lin/feat-1/attempt-3");
    expect(
      await revParseOrNull(git, repo, "refs/orch/run-lin/feat-1/attempt-2"),
    ).toBe(c1);
    expect(
      await revParseOrNull(git, repo, "refs/orch/run-lin/feat-1/attempt-3"),
    ).toBe(c2);

    // Invalid lineageKey and leaseEpoch are rejected.
    await expect(
      manager.provisionWorkspace(
        "run-lin",
        makeTask({ id: "feat-1-repair-r3", isolation: "worktree" }),
        { lineageKey: "../escape", leaseEpoch: 4 },
      ),
    ).rejects.toThrow(/Invalid lineageKey/);
    await expect(
      manager.provisionWorkspace(
        "run-lin",
        makeTask({ id: "feat-1-repair-r3", isolation: "worktree" }),
        { lineageKey: "feat-1", leaseEpoch: -1 },
      ),
    ).rejects.toThrow(/Invalid leaseEpoch/);
    await expect(
      manager.provisionWorkspace(
        "run-lin",
        makeTask({ id: "feat-1-repair-r3", isolation: "worktree" }),
        { lineageKey: "feat-1", leaseEpoch: 1.5 },
      ),
    ).rejects.toThrow(/Invalid leaseEpoch/);

    // If the worktree directory is lost while the branch still exists, reattaching writes rollback ref to branch tip.
    await fs.rm(expectedWt, { recursive: true, force: true });
    const reattachWs = await manager.provisionWorkspace(
      "run-lin",
      makeTask({ id: "feat-1-repair-r4", kind: "repair", isolation: "worktree" }),
      { lineageKey: "feat-1", leaseEpoch: 4 },
    );
    expect(reattachWs.worktreePath).toBe(expectedWt);
    expect(reattachWs.rollbackRef).toBe("refs/orch/run-lin/feat-1/attempt-4");
    expect(
      await revParseOrNull(git, repo, "refs/orch/run-lin/feat-1/attempt-4"),
    ).toBe(c2);
    expect(await revParseOrNull(git, expectedWt, "HEAD")).toBe(c2);
  });

  it("cleans residual .lock files in verified worktree gitdir while preserving locked marker and symlinks", async () => {
    const { repo, manager } = await setup();
    await manager.ensureIntegrationBranch("run-lock", "main");
    const ws = await manager.provisionWorkspace(
      "run-lock",
      makeTask({ id: "lock-task", isolation: "worktree" }),
      { lineageKey: "lock-task", leaseEpoch: 1 },
    );
    const wt = ws.worktreePath!;

    const dotGitContent = await fs.readFile(path.join(wt, ".git"), "utf8");
    const gitDirRaw = /^gitdir:\s*(.+?)\s*$/m.exec(dotGitContent)![1]!;
    const wtGitDir = path.isAbsolute(gitDirRaw)
      ? gitDirRaw
      : path.resolve(wt, gitDirRaw);

    const indexLock = path.join(wtGitDir, "index.lock");
    const headLock = path.join(wtGitDir, "HEAD.lock");
    const nestedLock = path.join(wtGitDir, "logs", "HEAD.lock");
    const adminLocked = path.join(wtGitDir, "locked");
    const symlinkLock = path.join(wtGitDir, "evil.lock");
    const readmePath = path.join(repo, "README.md");

    await fs.mkdir(path.dirname(nestedLock), { recursive: true });
    await fs.writeFile(indexLock, "", "utf8");
    await fs.writeFile(headLock, "", "utf8");
    await fs.writeFile(nestedLock, "", "utf8");
    await fs.writeFile(adminLocked, "manual lock reason\n", "utf8");
    await fs.symlink(readmePath, symlinkLock);

    // Fresh active lock written right before takeover must be preserved.
    const activeLock = path.join(wtGitDir, "active.lock");
    await fs.writeFile(activeLock, "", "utf8");

    // Backdate stale locks beyond DEFAULT_STALE_LOCK_AGE_MS (10_000ms).
    const staleDate = new Date(Date.now() - 60_000);
    await fs.utimes(indexLock, staleDate, staleDate);
    await fs.utimes(headLock, staleDate, staleDate);
    await fs.utimes(nestedLock, staleDate, staleDate);

    // Invalid staleLockAgeMs is rejected.
    await expect(
      manager.provisionWorkspace(
        "run-lock",
        makeTask({ id: "lock-task-repair-r0", kind: "repair", isolation: "worktree" }),
        { lineageKey: "lock-task", leaseEpoch: 2, staleLockAgeMs: -1 },
      ),
    ).rejects.toThrow(/Invalid staleLockAgeMs/);

    const realWtGitDir = await fs.realpath(wtGitDir);
    const takeover = await manager.provisionWorkspace(
      "run-lock",
      makeTask({ id: "lock-task-repair-r1", kind: "repair", isolation: "worktree" }),
      { lineageKey: "lock-task", leaseEpoch: 2 },
    );

    expect(takeover.cleanedLocks).toEqual(
      [
        path.join(realWtGitDir, "HEAD.lock"),
        path.join(realWtGitDir, "index.lock"),
        path.join(realWtGitDir, "logs", "HEAD.lock"),
      ].sort(),
    );
    expect(await pathExists(indexLock)).toBe(false);
    expect(await pathExists(headLock)).toBe(false);
    expect(await pathExists(nestedLock)).toBe(false);
    expect(await pathExists(activeLock)).toBe(true);
    expect(await pathExists(adminLocked)).toBe(true);
    expect(await pathExists(symlinkLock)).toBe(true);
    expect(await pathExists(readmePath)).toBe(true);
    expect(takeover.rollbackRef).toBe("refs/orch/run-lock/lock-task/attempt-2");

    // Committing after takeover succeeds without lock errors.
    await commitFile(git, wt, "src/app.ts", "export const v = 42;\n", "after lock cleanup");
  });

  it("rejects tampered .git gitdir pointing outside <commonDir>/worktrees, to sibling admin dir, or via symlink", async () => {
    const { repo, manager } = await setup();
    await manager.ensureIntegrationBranch("run-tamper", "main");
    const wsA = await manager.provisionWorkspace(
      "run-tamper",
      makeTask({ id: "t-tamper", isolation: "worktree" }),
    );
    const wsB = await manager.provisionWorkspace(
      "run-tamper",
      makeTask({ id: "t-sibling", isolation: "worktree" }),
    );
    const wt = wsA.worktreePath!;
    const wtB = wsB.worktreePath!;

    const outsideDir = await fs.mkdtemp(path.join(path.dirname(repo), "orch-outside-"));
    tempDirs.push(outsideDir);
    const outsideLock = path.join(outsideDir, "keep.lock");
    await fs.writeFile(outsideLock, "do not delete", "utf8");
    const staleDate = new Date(Date.now() - 60_000);
    await fs.utimes(outsideLock, staleDate, staleDate);

    // Build a valid fake outside gitdir (HEAD pointing to branchName + commondir
    // pointing to repo .git) so branchAt() succeeds and cleanWorktreeLocks() is entered.
    await fs.writeFile(
      path.join(outsideDir, "HEAD"),
      "ref: refs/heads/orch/run-tamper/t-tamper\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(outsideDir, "commondir"),
      `${path.join(repo, ".git")}\n`,
      "utf8",
    );

    const dotGitPath = path.join(wt, ".git");
    const origDotGit = await fs.readFile(dotGitPath, "utf8");

    // 1. Outside gitdir must be rejected and its stale lock preserved.
    await fs.writeFile(dotGitPath, `gitdir: ${outsideDir}\n`, "utf8");
    try {
      await expect(
        manager.provisionWorkspace(
          "run-tamper",
          makeTask({ id: "t-tamper", isolation: "worktree" }),
          { lineageKey: "t-tamper", leaseEpoch: 2 },
        ),
      ).rejects.toThrow(/Tampered worktree \.git pointer|outside/i);
    } finally {
      await fs.writeFile(dotGitPath, origDotGit, "utf8");
    }
    expect(await pathExists(outsideLock)).toBe(true);

    // 2. Sibling worktree admin dir must be rejected via back-link gitdir mismatch.
    const dotGitB = await fs.readFile(path.join(wtB, ".git"), "utf8");
    const siblingGitDir = /^gitdir:\s*(.+?)\s*$/m.exec(dotGitB)![1]!;
    const resolvedSiblingGitDir = path.isAbsolute(siblingGitDir)
      ? siblingGitDir
      : path.resolve(wtB, siblingGitDir);
    const siblingLock = path.join(resolvedSiblingGitDir, "sibling.lock");
    await fs.writeFile(siblingLock, "do not delete", "utf8");
    await fs.utimes(siblingLock, staleDate, staleDate);

    await fs.writeFile(dotGitPath, `gitdir: ${resolvedSiblingGitDir}\n`, "utf8");
    try {
      await expect(
        manager.provisionWorkspace(
          "run-tamper",
          makeTask({ id: "t-tamper", isolation: "worktree" }),
          { lineageKey: "t-tamper", leaseEpoch: 2 },
        ),
      ).rejects.toThrow(/Tampered worktree \.git pointer/);
    } finally {
      await fs.writeFile(dotGitPath, origDotGit, "utf8");
    }
    expect(await pathExists(siblingLock)).toBe(true);

    // 3. Symlinked .git pointer must be rejected on reuse.
    const externalDotGit = path.join(outsideDir, "dotgit-file");
    await fs.writeFile(externalDotGit, origDotGit, "utf8");
    await fs.rm(dotGitPath);
    await fs.symlink(externalDotGit, dotGitPath);
    try {
      await expect(
        manager.provisionWorkspace(
          "run-tamper",
          makeTask({ id: "t-tamper", isolation: "worktree" }),
          { lineageKey: "t-tamper", leaseEpoch: 2 },
        ),
      ).rejects.toThrow(/symlinked \.git pointer/);
    } finally {
      await fs.rm(dotGitPath, { force: true });
      await fs.writeFile(dotGitPath, origDotGit, "utf8");
    }
  });

  it("rejects symlinked worktree path pointing to sibling worktree and preserves sibling intact", async () => {
    const { repo, manager } = await setup();
    await manager.ensureIntegrationBranch("run-wt-sym", "main");
    const wsA = await manager.provisionWorkspace(
      "run-wt-sym",
      makeTask({ id: "t-a", isolation: "worktree" }),
    );
    const wsB = await manager.provisionWorkspace(
      "run-wt-sym",
      makeTask({ id: "t-b", isolation: "worktree" }),
    );
    const wtA = wsA.worktreePath!;
    const wtB = wsB.worktreePath!;

    const siblingFile = path.join(wtB, "src", "sibling.ts");
    await fs.writeFile(siblingFile, "export const intact = true;\n", "utf8");
    await manager.commitTaskChanges(wtB, "sibling commit");

    // Replace wtA with a symlink pointing directly at sibling worktree wtB.
    await fs.rm(wtA, { recursive: true, force: true });
    await fs.symlink(wtB, wtA);

    await expect(
      manager.provisionWorkspace(
        "run-wt-sym",
        makeTask({ id: "t-a", isolation: "worktree" }),
        { lineageKey: "t-a", leaseEpoch: 2 },
      ),
    ).rejects.toThrow(/symlinked worktree path/i);

    // Sibling worktree wtB, its .git pointer, committed file, and git registration stay intact.
    expect(await pathExists(wtB)).toBe(true);
    expect(await pathExists(path.join(wtB, ".git"))).toBe(true);
    expect(await fs.readFile(siblingFile, "utf8")).toBe("export const intact = true;\n");
    const wtList = await git.run(repo, ["worktree", "list", "--porcelain"]);
    expect(wtList.exitCode).toBe(0);
    expect(wtList.stdout).toContain(`worktree ${await fs.realpath(wtB)}`);

    // Dangling symlink at wtA is also rejected rather than unlinked/followed.
    await fs.rm(wtA, { force: true });
    await fs.symlink(path.join(path.dirname(wtA), "does-not-exist"), wtA);
    await expect(
      manager.provisionWorkspace(
        "run-wt-sym",
        makeTask({ id: "t-a", isolation: "worktree" }),
        { lineageKey: "t-a", leaseEpoch: 2 },
      ),
    ).rejects.toThrow(/symlinked worktree path/i);
  });

  it("uses git merge-base for remote-git when local lineage branch already exists after sibling merge", async () => {
    const { repo, manager } = await setup();
    const mergeQueue = new MergeQueue(git, manager, repo);
    const { branchName: integrationBranch, baseCommit: m0 } =
      await manager.ensureIntegrationBranch("run-rg", "main");

    // Initial remote-git provision before local branch exists returns integration commit M0.
    const rgInitial = await manager.provisionWorkspace(
      "run-rg",
      makeTask({ id: "RG1", isolation: "remote-git" }),
      { lineageKey: "RG1", leaseEpoch: 1 },
    );
    expect(rgInitial.branchName).toBe("orch/run-rg/RG1");
    expect(rgInitial.baseCommit).toBe(m0);

    // Simulate local lineage branch created from M0 with an RG1 commit.
    const rgWt = path.join(path.dirname(repo), "rg-tmp-wt");
    tempDirs.push(rgWt);
    const addRes = await git.run(repo, ["worktree", "add", "-b", "orch/run-rg/RG1", rgWt, m0]);
    expect(addRes.exitCode).toBe(0);
    await fs.writeFile(path.join(rgWt, "src", "app.ts"), "export const v = 77;\n", "utf8");
    await manager.commitTaskChanges(rgWt, "RG1 initial");

    // Advance integration branch M0 -> M1 via a parallel sibling merge.
    const sibWs = await manager.provisionWorkspace(
      "run-rg",
      makeTask({ id: "SIB", isolation: "worktree" }),
      { lineageKey: "SIB", leaseEpoch: 1 },
    );
    await fs.writeFile(path.join(sibWs.worktreePath!, "src", "other.ts"), "export const o = 9;\n", "utf8");
    const sibCommit = await manager.commitTaskChanges(sibWs.worktreePath!, "SIB change");
    const sibMerge = await mergeQueue.processEntry({
      runId: "run-rg",
      integrationBranch,
      entry: makeMergeEntry({
        id: "mq-sib",
        taskId: "SIB",
        attemptId: "att-sib-1",
        branchName: sibWs.branchName!,
        resultTreeHash: sibCommit.treeHash,
      }),
      smokeCommands: [],
    });
    expect(sibMerge.outcome).toBe("merged");
    const m1 = sibMerge.outcome === "merged" ? sibMerge.integrationCommit : "";
    expect(m1).not.toBe(m0);

    // Re-provisioning remote-git repair must return merge-base M0, not M1.
    const rgRepair = await manager.provisionWorkspace(
      "run-rg",
      makeTask({ id: "RG1-repair-r1", kind: "repair", isolation: "remote-git" }),
      { lineageKey: "RG1", leaseEpoch: 2 },
    );
    expect(rgRepair.branchName).toBe("orch/run-rg/RG1");
    expect(rgRepair.baseCommit).toBe(m0);
  });

  it("uses git merge-base as baseCommit when reusing or reattaching after sibling merge advances integration branch", async () => {
    const { repo, manager } = await setup();
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, manager, repo);
    const { branchName: integrationBranch, baseCommit: m0 } =
      await manager.ensureIntegrationBranch("run-par", "main");

    // T1 starts from M0 and modifies src/app.ts.
    const t1Task = makeTask({
      id: "T1",
      isolation: "worktree",
      inScope: ["src/app.ts"],
    });
    const t1Ws = await manager.provisionWorkspace("run-par", t1Task, {
      lineageKey: "T1",
      leaseEpoch: 1,
    });
    const t1Wt = t1Ws.worktreePath!;
    await fs.writeFile(path.join(t1Wt, "src", "app.ts"), "export const v = 100;\n", "utf8");
    await manager.commitTaskChanges(t1Wt, "T1 initial");

    // Sibling T2 also starts from M0, modifies src/other.ts, and merges into integration (M0 -> M1).
    const t2Task = makeTask({
      id: "T2",
      isolation: "worktree",
      inScope: ["src/other.ts"],
    });
    const t2Ws = await manager.provisionWorkspace("run-par", t2Task, {
      lineageKey: "T2",
      leaseEpoch: 1,
    });
    const t2Wt = t2Ws.worktreePath!;
    await fs.writeFile(path.join(t2Wt, "src", "other.ts"), "export const o = 200;\n", "utf8");
    const t2Commit = await manager.commitTaskChanges(t2Wt, "T2 sibling change");
    const t2Merge = await mergeQueue.processEntry({
      runId: "run-par",
      integrationBranch,
      entry: makeMergeEntry({
        id: "mq-t2",
        taskId: "T2",
        attemptId: "att-t2-1",
        branchName: t2Ws.branchName!,
        resultTreeHash: t2Commit.treeHash,
      }),
      smokeCommands: [],
    });
    expect(t2Merge.outcome).toBe("merged");
    const m1 = t2Merge.outcome === "merged" ? t2Merge.integrationCommit : "";
    expect(m1).not.toBe(m0);

    // T1-repair-r1 reuses T1's worktree AFTER M0 -> M1: baseCommit must stay at M0 (merge-base).
    const t1RepairTask = makeTask({
      id: "T1-repair-r1",
      kind: "repair",
      isolation: "worktree",
      inScope: ["src/app.ts"],
    });
    const repairWs = await manager.provisionWorkspace("run-par", t1RepairTask, {
      lineageKey: "T1",
      leaseEpoch: 2,
    });
    expect(repairWs.worktreePath).toBe(t1Wt);
    expect(repairWs.baseCommit).toBe(m0);

    // Reattaching after deleting the worktree directory also preserves merge-base M0.
    await fs.rm(t1Wt, { recursive: true, force: true });
    const reattachWs = await manager.provisionWorkspace("run-par", t1RepairTask, {
      lineageKey: "T1",
      leaseEpoch: 3,
    });
    expect(reattachWs.worktreePath).toBe(t1Wt);
    expect(reattachWs.baseCommit).toBe(m0);

    // Real out-of-scope edit inside T1-repair-r1 is still caught.
    await fs.writeFile(path.join(t1Wt, "README.md"), "sneaky edit\n", "utf8");
    const repairLease = makeLease({
      attemptId: "att-t1-repair-1",
      taskId: t1RepairTask.id,
      leaseEpoch: 2,
      baseCommit: reattachWs.baseCommit,
      worktreePath: reattachWs.worktreePath,
      branchName: reattachWs.branchName,
    });
    const oosEvidence = await verifier.verifyGitDiffTask({
      task: t1RepairTask,
      lease: repairLease,
      worktreePath: t1Wt,
    });
    expect(oosEvidence.allPassed).toBe(false);
    expect(oosEvidence.outOfScopeViolations).toContain("README.md");

    // Revert out-of-scope edit and make in-scope fix: KernelVerifier passes with NO false
    // outOfScopeViolations on T2's src/other.ts.
    await fs.writeFile(path.join(t1Wt, "README.md"), "# Isolation Test\n", "utf8");
    await fs.writeFile(path.join(t1Wt, "src", "app.ts"), "export const v = 101;\n", "utf8");
    const okEvidence = await verifier.verifyGitDiffTask({
      task: t1RepairTask,
      lease: repairLease,
      worktreePath: t1Wt,
    });
    expect(okEvidence.allPassed).toBe(true);
    expect(okEvidence.actualChangedPaths).toEqual(["src/app.ts"]);
    expect(okEvidence.outOfScopeViolations).toEqual([]);

    const t1RepairCommit = await manager.commitTaskChanges(t1Wt, "T1 repair r1");
    expect(t1RepairCommit.treeHash).toBe(okEvidence.resultTreeHash);

    // MergeQueue merges T1-repair-r1 cleanly onto M1 preserving both T1 and T2 changes.
    const t1Merge = await mergeQueue.processEntry({
      runId: "run-par",
      integrationBranch,
      entry: makeMergeEntry({
        id: "mq-t1-repair",
        taskId: t1RepairTask.id,
        attemptId: repairLease.attemptId,
        branchName: reattachWs.branchName!,
        resultTreeHash: okEvidence.resultTreeHash,
      }),
      smokeCommands: [],
    });
    expect(t1Merge.outcome).toBe("merged");
    if (t1Merge.outcome === "merged") {
      const appShow = await git.run(repo, ["show", `${t1Merge.integrationCommit}:src/app.ts`]);
      const otherShow = await git.run(repo, ["show", `${t1Merge.integrationCommit}:src/other.ts`]);
      expect(appShow.stdout).toBe("export const v = 101;\n");
      expect(otherShow.stdout).toBe("export const o = 200;\n");
    }
  });

  it("gcStaleWorktrees removes refs/orch/<runId>/* for closed and ref-only runs while protecting active/paused runs", async () => {
    const { repo, manager } = await setup();
    const head = await git.getHeadCommit(repo);

    await manager.ensureIntegrationBranch("run-active", "main");
    await manager.provisionWorkspace(
      "run-active",
      makeTask({ id: "t-act", isolation: "worktree" }),
      { lineageKey: "t-act", leaseEpoch: 1 },
    );
    await manager.provisionWorkspace(
      "run-active",
      makeTask({ id: "t-act-repair-r1", isolation: "worktree" }),
      { lineageKey: "t-act", leaseEpoch: 2 },
    );

    await manager.ensureIntegrationBranch("run-paused", "main");
    await manager.provisionWorkspace(
      "run-paused",
      makeTask({ id: "t-pause", isolation: "worktree" }),
      { lineageKey: "t-pause", leaseEpoch: 1 },
    );
    await manager.provisionWorkspace(
      "run-paused",
      makeTask({ id: "t-pause-repair-r1", isolation: "worktree" }),
      { lineageKey: "t-pause", leaseEpoch: 2 },
    );

    await manager.ensureIntegrationBranch("run-closed", "main");
    await manager.provisionWorkspace(
      "run-closed",
      makeTask({ id: "t-done", isolation: "worktree" }),
      { lineageKey: "t-done", leaseEpoch: 1 },
    );
    await manager.provisionWorkspace(
      "run-closed",
      makeTask({ id: "t-done-repair-r1", isolation: "worktree" }),
      { lineageKey: "t-done", leaseEpoch: 2 },
    );

    // Ref-only stale run (no directory, no branch).
    const refOnly = await git.run(repo, [
      "update-ref",
      "refs/orch/run-ref-only/task-z/attempt-3",
      head,
    ]);
    expect(refOnly.exitCode).toBe(0);

    const gc = await manager.gcStaleWorktrees(new Set(["run-active", "run-paused"]));
    expect(gc.removedRefs).toEqual([
      "refs/orch/run-closed/t-done/attempt-2",
      "refs/orch/run-ref-only/task-z/attempt-3",
    ]);

    expect(
      await revParseOrNull(git, repo, "refs/orch/run-active/t-act/attempt-2"),
    ).not.toBeNull();
    expect(
      await revParseOrNull(git, repo, "refs/orch/run-paused/t-pause/attempt-2"),
    ).not.toBeNull();
    expect(
      await revParseOrNull(git, repo, "refs/orch/run-closed/t-done/attempt-2"),
    ).toBeNull();
    expect(
      await revParseOrNull(git, repo, "refs/orch/run-ref-only/task-z/attempt-3"),
    ).toBeNull();
  });

  it("keeps KernelVerifier scope checks and MergeQueue resultTreeHash tamper protection compatible across lineage repair", async () => {
    const { repo, manager } = await setup();
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, manager, repo);
    const { branchName: integrationBranch, baseCommit } =
      await manager.ensureIntegrationBranch("run-mq", "main");

    // Attempt 1 writes src/app.ts and commits.
    const ws1 = await manager.provisionWorkspace(
      "run-mq",
      makeTask({ id: "feat-m", isolation: "worktree", inScope: ["src/**"] }),
      { lineageKey: "feat-m", leaseEpoch: 1 },
    );
    const wt = ws1.worktreePath!;
    await fs.writeFile(path.join(wt, "src", "app.ts"), "export const v = 10;\n", "utf8");
    const c1 = await manager.commitTaskChanges(wt, "feat-m initial");

    // Repair r1 reuses lineage worktree and modifies src/app.ts again.
    const repairTask = makeTask({
      id: "feat-m-repair-r1",
      kind: "repair",
      isolation: "worktree",
      inScope: ["src/**"],
    });
    const ws2 = await manager.provisionWorkspace("run-mq", repairTask, {
      lineageKey: "feat-m",
      leaseEpoch: 2,
    });
    expect(ws2.worktreePath).toBe(wt);
    expect(ws2.baseCommit).toBe(baseCommit);
    expect(await revParseOrNull(git, repo, "refs/orch/run-mq/feat-m/attempt-2")).toBe(
      c1.commit,
    );

    await fs.writeFile(path.join(wt, "src", "app.ts"), "export const v = 20;\n", "utf8");
    const repairLease = makeLease({
      attemptId: "att-repair-1",
      taskId: repairTask.id,
      leaseEpoch: 2,
      baseCommit: ws2.baseCommit,
      worktreePath: ws2.worktreePath,
      branchName: ws2.branchName,
    });
    const evidence = await verifier.verifyGitDiffTask({
      task: repairTask,
      lease: repairLease,
      worktreePath: wt,
    });
    expect(evidence.allPassed).toBe(true);
    expect(evidence.actualChangedPaths).toEqual(["src/app.ts"]);

    const c2 = await manager.commitTaskChanges(wt, "feat-m repair r1");
    expect(c2.treeHash).toBe(evidence.resultTreeHash);

    // Tampered resultTreeHash must be rejected by MergeQueue.
    const tampered = await mergeQueue.processEntry({
      runId: "run-mq",
      integrationBranch,
      entry: makeMergeEntry({
        id: "mq-tampered",
        taskId: repairTask.id,
        attemptId: repairLease.attemptId,
        branchName: ws2.branchName!,
        resultTreeHash: "a".repeat(40),
      }),
      smokeCommands: [],
    });
    expect(tampered.outcome).toBe("failed");
    if (tampered.outcome === "failed") {
      expect(tampered.error).toMatch(/Tree hash mismatch/);
    }

    // Authentic resultTreeHash merges cleanly onto the integration branch.
    const merged = await mergeQueue.processEntry({
      runId: "run-mq",
      integrationBranch,
      entry: makeMergeEntry({
        id: "mq-valid",
        taskId: repairTask.id,
        attemptId: repairLease.attemptId,
        branchName: ws2.branchName!,
        resultTreeHash: evidence.resultTreeHash,
      }),
      smokeCommands: [],
    });
    expect(merged.outcome).toBe("merged");
    if (merged.outcome === "merged") {
      const mergedContent = await git.run(repo, [
        "show",
        `${merged.integrationCommit}:src/app.ts`,
      ]);
      expect(mergedContent.exitCode).toBe(0);
      expect(mergedContent.stdout).toBe("export const v = 20;\n");
    }
  });

  it("provisions a detached read-only review worktree and removes it cleanly", async () => {
    const { repo, manager } = await setup();
    const mergedCommit = await commitFile(
      git,
      repo,
      "src/app.ts",
      "export const v = 42;\n",
      "merged integration commit",
    );
    const mainAdvanced = await commitFile(
      git,
      repo,
      "src/app.ts",
      "export const v = 99;\n",
      "advance main after merge",
    );
    expect(mainAdvanced).not.toBe(mergedCommit);
    const integrationBranch = "orch/run-rev/main";
    await git.run(repo, ["branch", integrationBranch, mergedCommit]);

    const provisioned = await manager.provisionDetachedReviewWorktree(
      "run-rev",
      "review-task",
      integrationBranch,
    );
    const expectedPath = path.join(
      repo,
      ".baton",
      "wt",
      "run-rev",
      "_review-review-task",
    );
    expect(provisioned.worktreePath).toBe(expectedPath);
    expect(provisioned.commit).toBe(mergedCommit);
    await expect(pathExists(expectedPath)).resolves.toBe(true);
    expect(await git.getHeadCommit(expectedPath)).toBe(mergedCommit);
    expect(
      await fs.readFile(path.join(expectedPath, "src", "app.ts"), "utf8"),
    ).toBe("export const v = 42;\n");
    const symbolic = await git.run(expectedPath, [
      "symbolic-ref",
      "--quiet",
      "--short",
      "HEAD",
    ]);
    expect(symbolic.exitCode).not.toBe(0);
    const listBefore = await git.run(repo, ["worktree", "list", "--porcelain"]);
    expect(listBefore.exitCode).toBe(0);
    expect(listBefore.stdout).toContain(expectedPath);

    await manager.removeDetachedReviewWorktree("run-rev", "review-task");
    await expect(pathExists(expectedPath)).resolves.toBe(false);
    const listAfter = await git.run(repo, ["worktree", "list", "--porcelain"]);
    expect(listAfter.exitCode).toBe(0);
    expect(listAfter.stdout).not.toContain(expectedPath);
    // Removal is idempotent and never deletes the reviewed branch.
    await expect(
      manager.removeDetachedReviewWorktree("run-rev", "review-task"),
    ).resolves.toBeUndefined();
    expect(
      await revParseOrNull(git, repo, `refs/heads/${integrationBranch}`),
    ).toBe(mergedCommit);
  });

  it("rejects unsafe or unresolvable detached review worktree requests", async () => {
    const { repo, manager } = await setup();

    await expect(
      manager.provisionDetachedReviewWorktree("run-rev", "../evil", "HEAD"),
    ).rejects.toThrow(/Invalid reviewTaskId/);
    await expect(
      manager.provisionDetachedReviewWorktree("run-rev", "main", "HEAD"),
    ).rejects.toThrow(/Invalid reviewTaskId/);
    await expect(
      manager.provisionDetachedReviewWorktree("run-rev", "rev-1", "refs/heads/missing-ref"),
    ).rejects.toThrow(/Cannot resolve review target ref/);
    await expect(
      pathExists(path.join(repo, ".baton", "wt", "run-rev", "_review-rev-1")),
    ).resolves.toBe(false);

    // remove is silent when nothing was provisioned.
    await expect(
      manager.removeDetachedReviewWorktree("run-rev", "rev-1"),
    ).resolves.toBeUndefined();

    // Reprovisioning over an existing detached review worktree replaces it cleanly.
    const first = await manager.provisionDetachedReviewWorktree("run-rev", "rev-1", "HEAD");
    expect(await git.getHeadCommit(first.worktreePath)).toBe(first.commit);
    const newCommit = await commitFile(
      git,
      repo,
      "src/app.ts",
      "export const v = 7;\n",
      "advance main for reprovision",
    );
    const second = await manager.provisionDetachedReviewWorktree(
      "run-rev",
      "rev-1",
      newCommit,
    );
    expect(second.commit).toBe(newCommit);
    expect(second.worktreePath).toBe(first.worktreePath);
    expect(
      await fs.readFile(path.join(second.worktreePath, "src", "app.ts"), "utf8"),
    ).toBe("export const v = 7;\n");

    await manager.removeDetachedReviewWorktree("run-rev", "rev-1");
    await expect(pathExists(second.worktreePath)).resolves.toBe(false);
  });

  it("allows .baton/verify.{yaml,yml} and .orchestrator/verify.{yaml,yml} in info/exclude while ignoring runtime files", async () => {
    const { repo, manager } = await setup();
    await manager.ensureIntegrationBranch("run-verify-exclude", "main");

    const excludePath = path.join(repo, ".git", "info", "exclude");
    const lines = (await fs.readFile(excludePath, "utf8"))
      .split(/\r?\n/)
      .map((line) => line.trim());
    expect(lines.filter((line) => line === "!.orchestrator/verify.yaml")).toHaveLength(1);
    expect(lines.filter((line) => line === "!.orchestrator/verify.yml")).toHaveLength(1);
    expect(lines.filter((line) => line === "!.baton/verify.yaml")).toHaveLength(1);
    expect(lines.filter((line) => line === "!.baton/verify.yml")).toHaveLength(1);
    expect(lines.filter((line) => line === "!.baton/skills/")).toHaveLength(1);
    expect(lines.filter((line) => line === "!.baton/skills/**")).toHaveLength(1);

    await fs.mkdir(path.join(repo, ".baton", "runs", "r1"), { recursive: true });
    await fs.writeFile(path.join(repo, ".baton", "runs", "r1", "state.json"), "{}", "utf8");
    await fs.writeFile(path.join(repo, ".baton", "verify.yaml"), "version: 1\nslots: {}\n", "utf8");
    await fs.mkdir(path.join(repo, ".baton", "skills", "alpha"), { recursive: true });
    await fs.writeFile(
      path.join(repo, ".baton", "skills", "alpha", "SKILL.md"),
      "---\nname: Alpha\n---\nAlpha skill\n",
      "utf8",
    );
    await fs.mkdir(path.join(repo, ".orchestrator"), { recursive: true });
    await fs.writeFile(path.join(repo, ".orchestrator", "verify.yml"), "version: 1\nslots: {}\n", "utf8");

    const status = await git.getStatusPorcelain(repo);
    expect(status.some((entry) => entry.includes(".baton/runs"))).toBe(false);
    expect(status.some((entry) => entry.includes(".baton/verify.yaml"))).toBe(true);
    expect(status.some((entry) => entry.includes(".baton/skills/alpha/SKILL.md"))).toBe(true);
    expect(status.some((entry) => entry.includes(".orchestrator/verify.yml"))).toBe(true);
  });
});
