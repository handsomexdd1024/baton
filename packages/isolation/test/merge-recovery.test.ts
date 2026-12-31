import { execFile as execFileCb } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { TaskContractSchema, type AttemptLease, type TaskContract } from "@baton/protocol";
import { GitExec, KernelVerifier, WorktreeManager } from "@baton/isolation";

const execFile = promisify(execFileCb);
const NOW = 1_735_900_000_000;

async function git(cwd: string, args: string[], extraEnv?: Record<string, string>): Promise<string> {
  const { stdout } = await execFile("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...extraEnv },
  });
  return stdout.trim();
}

function makeTask(id: string): TaskContract {
  return TaskContractSchema.parse({
    id,
    grade: "contract",
    kind: "implementation",
    title: id,
    objective: "exercise merge recovery",
    role: "engineer-1",
    after: [],
    inScope: ["src/**"],
    outOfScope: [],
    acceptance: ["fix the integration"],
    verifyCommands: [],
    isolation: "worktree",
    status: "todo",
    createdAt: NOW,
    updatedAt: NOW,
  });
}

describe("isolation/WorktreeManager merge recovery", () => {
  const repos: string[] = [];

  afterEach(async () => {
    while (repos.length > 0) {
      await fs.rm(repos.pop()!, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 30,
      });
    }
  });

  async function setup() {
    const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "baton-merge-recovery-"));
    repos.push(repoRoot);
    await git(repoRoot, ["init", "-b", "main"]);
    await git(repoRoot, ["config", "user.name", "Merge Recovery Test"]);
    await git(repoRoot, ["config", "user.email", "recovery@orchestrator.local"]);
    await git(repoRoot, ["config", "commit.gpgsign", "false"]);
    await fs.mkdir(path.join(repoRoot, "src"), { recursive: true });
    await fs.writeFile(path.join(repoRoot, "src", "app.ts"), "export const value = 1;\n", "utf8");
    await git(repoRoot, ["add", "-A"]);
    await git(repoRoot, ["commit", "-m", "initial"]);
    const worktrees = new WorktreeManager(new GitExec(), repoRoot);
    const runId = "run-recovery";
    await worktrees.ensureIntegrationBranch(runId, "main");
    const integrationBranch = `orch/${runId}/main`;
    const task = makeTask("T1");
    const workspace = await worktrees.provisionWorkspace(runId, task);
    expect(workspace.worktreePath).not.toBeNull();
    return { repoRoot, worktrees, runId, integrationBranch, task, workspace };
  }

  it("freezes dirty state in refs/baton without changing the real index or branch", async () => {
    const { repoRoot, worktrees, runId, task, workspace } = await setup();
    const wt = workspace.worktreePath!;
    const originalHead = await git(wt, ["rev-parse", "HEAD"]);
    await fs.writeFile(path.join(wt, "src", "app.ts"), "export const value = 2;\n", "utf8");
    expect(await git(wt, ["diff", "--cached", "--name-only"])).toBe("");

    const first = await worktrees.capturePreDebuggerCheckpoint({
      runId,
      taskId: task.id,
      worktreePath: wt,
    });
    const expectedRef = `refs/baton/${runId}/${task.id}/pre-debugger`;
    expect(first.ref).toBe(expectedRef);
    expect(first.commit).not.toBe(originalHead);
    expect(await git(repoRoot, ["show", `${expectedRef}:src/app.ts`])).toContain("value = 2");
    expect(await git(wt, ["rev-parse", "HEAD"])).toBe(originalHead);
    expect(await git(wt, ["diff", "--cached", "--name-only"])).toBe("");

    await fs.writeFile(path.join(wt, "src", "app.ts"), "export const value = 3;\n", "utf8");
    const retry = await worktrees.capturePreDebuggerCheckpoint({
      runId,
      taskId: task.id,
      worktreePath: wt,
    });
    expect(retry).toEqual(first);
    expect(await git(repoRoot, ["show", `${expectedRef}:src/app.ts`])).toContain("value = 2");
    expect(await fs.readFile(path.join(wt, "src", "app.ts"), "utf8")).toContain("value = 3");
  });

  it("replays a real rebase conflict in the original task worktree for debugger takeover", async () => {
    const { repoRoot, worktrees, runId, integrationBranch, workspace } = await setup();
    const wt = workspace.worktreePath!;
    const branchName = workspace.branchName!;
    await fs.writeFile(path.join(wt, "src", "app.ts"), "export const taskChange = 2;\n", "utf8");
    await worktrees.commitTaskChanges(wt, "task change");
    const taskBranchCommit = await git(wt, ["rev-parse", "HEAD"]);

    await fs.writeFile(path.join(repoRoot, "src", "app.ts"), "export const integrationChange = 3;\n", "utf8");
    await git(repoRoot, ["add", "-A"]);
    await git(repoRoot, ["commit", "-m", "conflicting integration change"]);
    await git(repoRoot, ["update-ref", `refs/heads/${integrationBranch}`, "main"]);

    const prepared = await worktrees.prepareLineageForMergeRecovery({
      runId,
      branchName,
      worktreePath: wt,
      integrationBranch,
      strategy: "rebase",
    });
    expect(prepared.integrated).toBe(false);
    expect(prepared.conflictFiles).toEqual(["src/app.ts"]);
    expect(await git(wt, ["diff", "--name-only", "--diff-filter=U"])).toBe("src/app.ts");
    // rebase-merge intentionally detaches HEAD while conflicts are open, but
    // keeps the original branch identity in rebase-merge/head-name.
    const headNamePath = await git(wt, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "rebase-merge/head-name",
    ]);
    expect((await fs.readFile(headNamePath, "utf8")).trim()).toBe(`refs/heads/${branchName}`);
    expect(await git(wt, ["rev-parse", `refs/heads/${branchName}`])).toBe(taskBranchCommit);

    // The normal linked-worktree fast path must not treat its intentional
    // detached rebase HEAD as foreign and delete the unresolved worktree.
    const integrationTip = await git(repoRoot, ["rev-parse", `refs/heads/${integrationBranch}`]);
    const reProvisioned = await worktrees.provisionWorkspace(runId, {
      ...makeTask("T1"),
      kind: "repair",
      role: "debugger",
      rootTaskId: "T1",
      repairRound: 1,
    }, {
      preserveInProgressIntegration: true,
      leaseEpoch: 2,
    });
    expect(reProvisioned.worktreePath).toBe(wt);
    expect(reProvisioned.branchName).toBe(branchName);
    expect(reProvisioned.baseCommit).toBe(integrationTip);
    expect(await git(wt, ["diff", "--name-only", "--diff-filter=U"])).toBe("src/app.ts");

    // Resolve/continue as the debugger is instructed to do, then verify only
    // this lineage's delta against the integrated base: another task's files
    // on the integration branch are not attributed to this task.
    await fs.writeFile(path.join(wt, "src", "app.ts"), "export const recovered = 4;\n", "utf8");
    await git(wt, ["add", "-A"]);
    await git(wt, ["-c", "core.editor=true", "rebase", "--continue"], { GIT_EDITOR: "true" });
    expect(await git(wt, ["symbolic-ref", "--quiet", "--short", "HEAD"])).toBe(branchName);
    const recoveredTask = makeTask("T1");
    recoveredTask.verifyCommands = [
      'node -e "if (!require(\'fs\').readFileSync(\'src/app.ts\', \'utf8\').includes(\'recovered\')) process.exit(3)"',
    ];
    const lease: AttemptLease = {
      attemptId: "att-recovered-debugger",
      taskId: "T1",
      role: "debugger",
      agentRef: { hostId: "local", workspaceId: "ws-recovery", agentId: "ag-debugger" },
      leaseEpoch: 2,
      contractRevision: 2,
      baseCommit: integrationTip,
      worktreePath: wt,
      branchName,
      status: "active",
      startedAt: NOW,
      lastActivityAt: NOW,
      remindersSent: 0,
      degradedCapabilities: [],
    };
    const verified = await new KernelVerifier(new GitExec()).verifyGitDiffTask({
      task: recoveredTask,
      lease,
      worktreePath: wt,
    });
    expect(verified.allPassed).toBe(true);
    expect(verified.outOfScopeViolations).toEqual([]);
    expect(verified.actualChangedPaths).toEqual(["src/app.ts"]);
    expect(verified.baseCommit).toBe(integrationTip);
  });
});
