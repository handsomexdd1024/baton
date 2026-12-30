import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GitExec } from "@baton/isolation";
import type {
  AttemptLease,
  MergeQueueEntry,
  TaskContract,
} from "@baton/protocol";

const NOW = 1_700_000_000_000;

export async function createEmptyGitRepo(
  git: GitExec,
  prefix = "orch-iso-empty-",
): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const init = await git.run(dir, ["init", "-b", "main"]);
  if (init.exitCode !== 0) {
    throw new Error(`git init failed: ${init.stderr || init.stdout}`);
  }
  for (const args of [
    ["config", "user.name", "Isolation Test"],
    ["config", "user.email", "isolation-test@orchestrator.local"],
    ["config", "commit.gpgsign", "false"],
  ]) {
    const res = await git.run(dir, args);
    if (res.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
    }
  }
  return dir;
}

export async function createTempGitRepo(
  git: GitExec,
  prefix = "orch-iso-",
): Promise<string> {
  const dir = await createEmptyGitRepo(git, prefix);
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "README.md"), "# Isolation Test\n", "utf8");
  await fs.writeFile(path.join(dir, "src", "app.ts"), "export const v = 1;\n", "utf8");
  await fs.writeFile(path.join(dir, "src", "other.ts"), "export const o = 1;\n", "utf8");
  const add = await git.run(dir, ["add", "-A"]);
  if (add.exitCode !== 0) {
    throw new Error(`git add failed: ${add.stderr || add.stdout}`);
  }
  const commit = await git.run(dir, ["commit", "-m", "initial commit"]);
  if (commit.exitCode !== 0) {
    throw new Error(`git commit failed: ${commit.stderr || commit.stdout}`);
  }
  return dir;
}

export async function commitFile(
  git: GitExec,
  cwd: string,
  relPath: string,
  content: string,
  message: string,
): Promise<string> {
  const abs = git.assertPathInsideRoot(cwd, relPath);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content, "utf8");
  const add = await git.run(cwd, ["add", "--", relPath]);
  if (add.exitCode !== 0) {
    throw new Error(`git add ${relPath} failed: ${add.stderr || add.stdout}`);
  }
  const commit = await git.run(cwd, [
    "-c", "user.name=Isolation Test",
    "-c", "user.email=isolation-test@orchestrator.local",
    "-c", "commit.gpgsign=false",
    "commit", "--no-verify", "-m", message,
  ]);
  if (commit.exitCode !== 0) {
    throw new Error(`git commit failed: ${commit.stderr || commit.stdout}`);
  }
  return await git.getHeadCommit(cwd);
}

export async function revParseOrNull(
  git: GitExec,
  cwd: string,
  spec: string,
): Promise<string | null> {
  const res = await git.run(cwd, ["rev-parse", "--verify", "--quiet", `${spec}^{commit}`]);
  if (res.exitCode !== 0) return null;
  const sha = res.stdout.trim();
  return sha.length > 0 ? sha : null;
}

export async function cleanupTempDirs(dirs: string[]): Promise<void> {
  const targets = dirs.splice(0, dirs.length);
  await Promise.all(
    targets.map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
}

export function makeTask(overrides: Partial<TaskContract> = {}): TaskContract {
  return {
    id: "task-1",
    grade: "contract",
    kind: "implementation",
    title: "Test task",
    objective: "Verify isolation behavior",
    role: "engineer-1",
    after: [],
    inScope: ["src/**"],
    outOfScope: [],
    acceptance: ["Passes verification"],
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
    authorAgentRef: {
      hostId: "local",
      workspaceId: "wks-1",
      agentId: "agent-author",
    },
    authorRole: "engineer-1",
    evidence: null,
    verdict: null,
    summary: "",
    failureStreak: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

export function makeLease(overrides: Partial<AttemptLease> = {}): AttemptLease {
  return {
    attemptId: "att-1",
    taskId: "task-1",
    role: "engineer-1",
    agentRef: {
      hostId: "local",
      workspaceId: "wks-1",
      agentId: "agent-author",
    },
    leaseEpoch: 1,
    contractRevision: 1,
    baseCommit: null,
    worktreePath: null,
    branchName: null,
    status: "active",
    startedAt: NOW,
    lastActivityAt: NOW,
    remindersSent: 0,
    degradedCapabilities: [],
    ...overrides,
  };
}

export function makeMergeEntry(
  overrides: Partial<MergeQueueEntry> = {},
): MergeQueueEntry {
  return {
    id: "mq-1",
    taskId: "task-1",
    attemptId: "att-1",
    branchName: "orch/run-1/task-1",
    resultTreeHash: "0".repeat(40),
    status: "queued",
    conflictFiles: [],
    enqueuedAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}
