import { execFile as execFileCb } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { GitExec, WorktreeManager } from "@baton/isolation";
import type { TaskContract, TaskIsolation } from "@baton/protocol";

const execFile = promisify(execFileCb);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
  return stdout.trim();
}

async function createTempRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dpo-e2e-wt-"));
  await runGit(dir, ["init", "-b", "main"]);
  await runGit(dir, ["config", "user.name", "Test Author"]);
  await runGit(dir, ["config", "user.email", "test@orchestrator.local"]);
  await runGit(dir, ["config", "commit.gpgsign", "false"]);
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "README.md"), "# Temp Repo\n", "utf8");
  await fs.writeFile(path.join(dir, "src", "shared.txt"), "base line\n", "utf8");
  await runGit(dir, ["add", "-A"]);
  await runGit(dir, ["commit", "-m", "initial commit"]);
  return dir;
}

function makeTask(id: string, isolation: TaskIsolation = "worktree"): TaskContract {
  const now = Date.now();
  return {
    id,
    grade: "contract",
    kind: "implementation",
    title: `Task ${id}`,
    objective: `Implement ${id}`,
    role: `engineer-${id}`,
    after: [],
    inScope: [`src/${id}/**`],
    outOfScope: [],
    acceptance: ["works"],
    verifyCommands: [],
    isolation,
    maxRepairRounds: 2,
    repairRound: 0,
    contractRevision: 1,
    status: "todo",
    planApprovalRequired: false,
    plan: null,
    activeAttemptId: null,
    leaseEpoch: 0,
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

describe("E2E real-git WorktreeManager & GitExec", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function setup(): Promise<{
    repoRoot: string;
    git: GitExec;
    wt: WorktreeManager;
  }> {
    const repoRoot = await createTempRepo();
    tempDirs.push(repoRoot);
    const git = new GitExec();
    const wt = new WorktreeManager(git, repoRoot);
    return { repoRoot, git, wt };
  }

  it("provisions 4 concurrent isolated worktrees with shared cache env and accurate dirty bytes", async () => {
    const { repoRoot, git, wt } = await setup();
    const runId = "run-4way";
    const integration = await wt.ensureIntegrationBranch(runId, "main");
    expect(integration.branchName).toBe(`orch/${runId}/main`);

    const taskIds = ["t1", "t2", "t3", "t4"];
    const workspaces = await Promise.all(
      taskIds.map((id) => wt.provisionWorkspace(runId, makeTask(id, "worktree"))),
    );

    const expectedCacheRoot = path.join(repoRoot, ".orchestrator", "cache");
    const paths = new Set<string>();

    for (let i = 0; i < taskIds.length; i++) {
      const id = taskIds[i]!;
      const ws = workspaces[i]!;
      expect(ws.isolation).toBe("worktree");
      expect(ws.branchName).toBe(`orch/${runId}/${id}`);
      expect(ws.baseCommit).toBe(integration.baseCommit);
      expect(ws.worktreePath).toBe(
        path.join(repoRoot, ".orchestrator", "wt", runId, id),
      );
      expect(paths.has(ws.worktreePath!)).toBe(false);
      paths.add(ws.worktreePath!);

      // Shared cache env injection
      expect(ws.env).toEqual({
        CARGO_TARGET_DIR: path.join(expectedCacheRoot, "cargo-target"),
        GOCACHE: path.join(expectedCacheRoot, "go-build"),
        PNPM_STORE_DIR: path.join(expectedCacheRoot, "pnpm-store"),
      });

      // Clean worktree has 0 dirty bytes
      expect(await wt.measureDirtyBytes(ws.worktreePath!)).toBe(0);
    }

    // Write distinct payloads to t1 and t2; leave t3 and t4 untouched
    const payload1 = "alpha-payload-bytes\n";
    const payload2 = "beta-longer-payload-0123456789\n";
    const wt1 = workspaces[0]!.worktreePath!;
    const wt2 = workspaces[1]!.worktreePath!;
    const wt3 = workspaces[2]!.worktreePath!;
    const wt4 = workspaces[3]!.worktreePath!;

    await fs.writeFile(path.join(wt1, "only-t1.txt"), payload1, "utf8");
    await fs.mkdir(path.join(wt2, "nested"), { recursive: true });
    await fs.writeFile(path.join(wt2, "nested", "only-t2.bin"), payload2, "utf8");

    expect(await wt.measureDirtyBytes(wt1)).toBe(Buffer.byteLength(payload1, "utf8"));
    expect(await wt.measureDirtyBytes(wt2)).toBe(Buffer.byteLength(payload2, "utf8"));
    expect(await wt.measureDirtyBytes(wt3)).toBe(0);
    expect(await wt.measureDirtyBytes(wt4)).toBe(0);

    // Cross-worktree isolation: files written in t1/t2 do not appear in others or main repo
    await expect(fs.access(path.join(wt2, "only-t1.txt"))).rejects.toThrow();
    await expect(fs.access(path.join(wt3, "only-t1.txt"))).rejects.toThrow();
    await expect(fs.access(path.join(wt1, "nested", "only-t2.bin"))).rejects.toThrow();
    await expect(fs.access(path.join(repoRoot, "only-t1.txt"))).rejects.toThrow();

    // Main repo working tree stays clean because .orchestrator/ is excluded
    expect(await git.getStatusPorcelain(repoRoot)).toEqual([]);

    // Rename file in t3 and verify dirty bytes measures the renamed target once
    const renamedContent = "renamed-content-12345\n";
    await fs.writeFile(path.join(wt3, "src", "shared.txt"), renamedContent, "utf8");
    await runGit(wt3, ["mv", "src/shared.txt", "src/renamed.txt"]);
    expect(await wt.measureDirtyBytes(wt3)).toBe(
      Buffer.byteLength(renamedContent, "utf8"),
    );

    // commitTaskChanges commits t1 and is a no-op for clean t4
    const head4Before = await git.getHeadCommit(wt4);
    const commit4 = await wt.commitTaskChanges(wt4, "no-op");
    expect(commit4.commit).toBe(head4Before);

    const commit1 = await wt.commitTaskChanges(wt1, "feat: add only-t1");
    expect(commit1.commit).not.toBe(integration.baseCommit);
    expect(commit1.treeHash).toMatch(/^[a-f0-9]{40}$/);
    expect(await wt.measureDirtyBytes(wt1)).toBe(0);
  });

  it("supports all 5 isolation modes and rejects path traversal", async () => {
    const { repoRoot, git, wt } = await setup();
    const runId = "run-modes";
    const integration = await wt.ensureIntegrationBranch(runId, "main");

    const ro = await wt.provisionWorkspace(runId, makeTask("ro", "read-only"));
    expect(ro.worktreePath).toBe(repoRoot);
    expect(ro.branchName).toBeNull();
    expect(ro.baseCommit).toBe(integration.baseCommit);
    expect(ro.env.CARGO_TARGET_DIR).toContain(".orchestrator");

    const soft = await wt.provisionWorkspace(runId, makeTask("soft", "shared-soft"));
    expect(soft.worktreePath).toBe(repoRoot);
    expect(soft.branchName).toBeNull();

    const remoteEnv = await wt.provisionWorkspace(runId, makeTask("cua", "remote-env"));
    expect(remoteEnv.worktreePath).toBeNull();
    expect(remoteEnv.branchName).toBeNull();
    expect(remoteEnv.baseCommit).toBeNull();
    expect(remoteEnv.env).toEqual({});

    const remoteGit = await wt.provisionWorkspace(runId, makeTask("rgit", "remote-git"));
    expect(remoteGit.worktreePath).toBeNull();
    expect(remoteGit.branchName).toBe(`orch/${runId}/rgit`);
    expect(remoteGit.baseCommit).toBe(integration.baseCommit);
    expect(remoteGit.env).toEqual({});

    // Path traversal rejection
    expect(() => git.assertPathInsideRoot(repoRoot, "../escape.txt")).toThrow();
    await expect(wt.provisionWorkspace("../bad", makeTask("t1"))).rejects.toThrow();
    await expect(wt.provisionWorkspace(runId, makeTask("bad/id"))).rejects.toThrow();
  });

  it("enforces timeout and AbortSignal cancellation in GitExec", async () => {
    const { repoRoot, git } = await setup();
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    const aborted = await git.run(repoRoot, ["status"], { signal: abortCtrl.signal });
    expect(aborted.exitCode).toBe(130);
    expect(aborted.timedOut).toBe(false);

    // Trigger real timeout on a git alias executing sleep
    const timedOut = await git.run(
      repoRoot,
      ["-c", "alias.hang=!sleep 5", "hang"],
      { timeoutMs: 250 },
    );
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.exitCode).toBe(124);
  });
});
