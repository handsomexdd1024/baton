import { createHash } from "node:crypto";
import { execFile as execFileCb } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  GitExec,
  HARD_BLOCKED_SECRET_GLOBS,
  KernelVerifier,
  WorktreeManager,
} from "@baton/isolation";
import type {
  AgentRef,
  ArtifactEntry,
  AttemptLease,
  TaskContract,
} from "@baton/protocol";

const execFile = promisify(execFileCb);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
  return stdout.trim();
}

async function createTempRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dpo-e2e-verify-"));
  await runGit(dir, ["init", "-b", "main"]);
  await runGit(dir, ["config", "user.name", "Test Author"]);
  await runGit(dir, ["config", "user.email", "test@orchestrator.local"]);
  await runGit(dir, ["config", "commit.gpgsign", "false"]);
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "src", "app.ts"), "export const v = 1;\n", "utf8");
  await fs.writeFile(path.join(dir, "other.txt"), "untouched\n", "utf8");
  await runGit(dir, ["add", "-A"]);
  await runGit(dir, ["commit", "-m", "init"]);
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
    title: "Implement feature",
    objective: "Update src/app.ts",
    role: "engineer-1",
    after: [],
    inScope: ["src/**"],
    outOfScope: [],
    acceptance: ["passes verify"],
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
    authorAgentRef: { hostId: "local", workspaceId: "ws-1", agentId: "agent-author" },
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

function makeLease(baseCommit: string, worktreePath: string, branchName: string): AttemptLease {
  const now = Date.now();
  return {
    attemptId: "att-1",
    taskId: "task-1",
    role: "engineer-1",
    agentRef: { hostId: "local", workspaceId: "ws-1", agentId: "agent-author" },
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
  };
}

describe("E2E real-git KernelVerifier", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function setupWorktree(task: TaskContract) {
    const repoRoot = await createTempRepo();
    tempDirs.push(repoRoot);
    const git = new GitExec();
    const wt = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const integration = await wt.ensureIntegrationBranch("run-v", "main");
    const ws = await wt.provisionWorkspace("run-v", task);
    const lease = makeLease(integration.baseCommit, ws.worktreePath!, ws.branchName!);
    return { repoRoot, git, wt, verifier, worktreePath: ws.worktreePath!, lease };
  }

  it("passes compliant in-scope edits, returns real resultTreeHash, and leaves git index clean", async () => {
    const task = makeTask({
      inScope: ["src/**"],
      verifyCommands: ["node -e \"process.exit(0)\""],
    });
    const { git, verifier, worktreePath, lease } = await setupWorktree(task);

    const indexBefore = await git.writeTree(worktreePath);
    await fs.writeFile(path.join(worktreePath, "src", "app.ts"), "export const v = 2;\n", "utf8");
    await fs.writeFile(path.join(worktreePath, "src", "extra.ts"), "export const x = 1;\n", "utf8");

    const ev = await verifier.verifyGitDiffTask({ task, lease, worktreePath });
    expect(ev.kind).toBe("git-diff");
    expect(ev.allPassed).toBe(true);
    expect(ev.outOfScopeViolations).toEqual([]);
    expect(ev.actualChangedPaths).toEqual(["src/app.ts", "src/extra.ts"]);
    expect(ev.commandsRun).toHaveLength(1);
    expect(ev.commandsRun[0]!.exitCode).toBe(0);
    expect(ev.commandsRun[0]!.passed).toBe(true);
    expect(ev.resultTreeHash).toMatch(/^[a-f0-9]{40}$/);
    expect(ev.resultTreeHash).not.toBe(indexBefore);

    // Real index must not have been mutated by temp-index hashing
    const indexAfter = await git.writeTree(worktreePath);
    expect(indexAfter).toBe(indexBefore);
  });

  it("hard-rejects edits outside inScope and enforces outOfScope over inScope", async () => {
    const task = makeTask({
      inScope: ["src/**"],
      outOfScope: ["src/frozen/**"],
    });
    const { verifier, worktreePath, lease } = await setupWorktree(task);

    await fs.writeFile(path.join(worktreePath, "src", "app.ts"), "export const v = 2;\n", "utf8");
    await fs.writeFile(path.join(worktreePath, "other.txt"), "sneaky edit\n", "utf8");
    await fs.mkdir(path.join(worktreePath, "src", "frozen"), { recursive: true });
    await fs.writeFile(path.join(worktreePath, "src", "frozen", "lock.ts"), "nope\n", "utf8");

    const ev = await verifier.verifyGitDiffTask({ task, lease, worktreePath });
    expect(ev.allPassed).toBe(false);
    expect(ev.outOfScopeViolations).toEqual(["other.txt", "src/frozen/lock.ts"]);
  });

  it("hard-blocks .env and secret.key under HARD_BLOCKED_SECRET_GLOBS even with broad wildcard inScope", async () => {
    expect(HARD_BLOCKED_SECRET_GLOBS).toContain(".env");
    expect(HARD_BLOCKED_SECRET_GLOBS).toContain("**/*.key");

    const task = makeTask({ inScope: ["**/*"] });
    const { verifier, worktreePath, lease } = await setupWorktree(task);

    await fs.writeFile(path.join(worktreePath, "src", "app.ts"), "export const v = 3;\n", "utf8");
    await fs.writeFile(path.join(worktreePath, ".env"), "API_KEY=secret\n", "utf8");
    await fs.writeFile(path.join(worktreePath, "secret.key"), "PRIVATE\n", "utf8");
    await fs.writeFile(path.join(worktreePath, "src", ".env.local"), "TOKEN=abc\n", "utf8");
    await fs.writeFile(path.join(worktreePath, "src", "tls.pem"), "CERT\n", "utf8");

    const ev = await verifier.verifyGitDiffTask({ task, lease, worktreePath });
    expect(ev.allPassed).toBe(false);
    expect(ev.outOfScopeViolations).toEqual([
      ".env",
      "secret.key",
      "src/.env.local",
      "src/tls.pem",
    ]);

    // Also verify nested id_rsa, .p12, .orchestrator, .baton, .git are hard-blocked
    expect(HARD_BLOCKED_SECRET_GLOBS).toContain(".baton/**");
    const direct = verifier.checkScopeCompliance(
      [
        "home/u/.ssh/id_rsa",
        "certs/a.p12",
        ".orchestrator/state.json",
        ".baton/state.json",
        ".baton/runs/r1/snapshot.json",
        ".git/config",
        "src/ok.ts",
      ],
      ["**/*"],
      [],
    );
    expect(direct.ok).toBe(false);
    expect(direct.violations).toEqual([
      ".baton/runs/r1/snapshot.json",
      ".baton/state.json",
      ".git/config",
      ".orchestrator/state.json",
      "certs/a.p12",
      "home/u/.ssh/id_rsa",
    ]);

    // Explicitly pinned literal path continues to follow existing pin override rule
    const pinned = verifier.checkScopeCompliance(
      [".baton/teams/dev.yaml"],
      [".baton/teams/dev.yaml"],
      [],
    );
    expect(pinned.ok).toBe(true);
    expect(pinned.violations).toEqual([]);
  });

  it("rejects non-zero verifyCommands exit code and kills timed-out verifyCommands", async () => {
    const failTask = makeTask({
      inScope: ["src/**"],
      verifyCommands: ["node -e \"console.error('boom'); process.exit(7)\""],
    });
    const ctx1 = await setupWorktree(failTask);
    await fs.writeFile(path.join(ctx1.worktreePath, "src", "app.ts"), "export const v = 4;\n", "utf8");

    const failEv = await ctx1.verifier.verifyGitDiffTask({
      task: failTask,
      lease: ctx1.lease,
      worktreePath: ctx1.worktreePath,
    });
    expect(failEv.allPassed).toBe(false);
    expect(failEv.commandsRun[0]!.exitCode).toBe(7);
    expect(failEv.commandsRun[0]!.passed).toBe(false);
    expect(failEv.commandsRun[0]!.timedOut).toBe(false);
    expect(failEv.commandsRun[0]!.stderrTail).toContain("boom");

    const timeoutTask = makeTask({
      inScope: ["src/**"],
      verifyCommands: ["node -e \"setTimeout(() => {}, 10000)\""],
    });
    const ctx2 = await setupWorktree(timeoutTask);
    const timeoutEv = await ctx2.verifier.verifyGitDiffTask({
      task: timeoutTask,
      lease: ctx2.lease,
      worktreePath: ctx2.worktreePath,
      commandTimeoutMs: 300,
    });
    expect(timeoutEv.allPassed).toBe(false);
    expect(timeoutEv.commandsRun[0]!.timedOut).toBe(true);
    expect(timeoutEv.commandsRun[0]!.exitCode).toBe(124);
    expect(timeoutEv.commandsRun[0]!.passed).toBe(false);
  }, 15_000);

  it("verifies remote CUA artifact-bundle SHA-256 and rejects tampering, traversal, missing file, and failed assertions", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "dpo-e2e-art-"));
    tempDirs.push(root);
    const verifier = new KernelVerifier(new GitExec());

    const content = Buffer.from("PNG-FAKE-SCREENSHOT-PAYLOAD-1234", "utf8");
    const relPath = "screenshots/home.png";
    const absPath = path.join(root, relPath);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, content);

    const expected: ArtifactEntry = {
      path: relPath,
      mimeType: "image/png",
      bytes: content.byteLength,
      sha256: sha256Hex(content),
      uploadedAt: Date.now(),
    };

    // Valid bundle passes
    const valid = await verifier.verifyArtifactBundleTask({
      attemptId: "att-cua-1",
      expectedArtifacts: [expected],
      artifactRootDir: root,
      assertions: [{ name: "button_visible", passed: true }],
    });
    expect(valid.kind).toBe("artifact-bundle");
    expect(valid.allPassed).toBe(true);

    // Failed assertion rejected
    const failedAssert = await verifier.verifyArtifactBundleTask({
      attemptId: "att-cua-2",
      expectedArtifacts: [expected],
      artifactRootDir: root,
      assertions: [{ name: "button_visible", passed: false, detail: "not rendered" }],
    });
    expect(failedAssert.allPassed).toBe(false);

    // Path traversal rejected
    const traversal = await verifier.verifyArtifactBundleTask({
      attemptId: "att-cua-4",
      expectedArtifacts: [{ ...expected, path: "../escape.png" }],
      artifactRootDir: root,
      assertions: [{ name: "ok", passed: true }],
    });
    expect(traversal.allPassed).toBe(false);

    // Same-length byte tampering (SHA-256 mismatch) rejected
    const tampered = Buffer.from(content);
    tampered[0] = tampered[0]! ^ 0x01;
    expect(tampered.byteLength).toBe(content.byteLength);
    await fs.writeFile(absPath, tampered);

    const tamperRes = await verifier.verifyArtifactBundleTask({
      attemptId: "att-cua-5",
      expectedArtifacts: [expected],
      artifactRootDir: root,
      assertions: [{ name: "button_visible", passed: true }],
    });
    expect(tamperRes.allPassed).toBe(false);

    // Missing file rejected
    await fs.rm(absPath);
    const missingFile = await verifier.verifyArtifactBundleTask({
      attemptId: "att-cua-6",
      expectedArtifacts: [expected],
      artifactRootDir: root,
      assertions: [{ name: "button_visible", passed: true }],
    });
    expect(missingFile.allPassed).toBe(false);
  });

  it("accepts artifacts-only artifact-bundle and rejects a fully empty bundle (AUD-30)", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "dpo-e2e-art-empty-"));
    tempDirs.push(root);
    const verifier = new KernelVerifier(new GitExec());

    const content = Buffer.from("PNG-FAKE-SCREENSHOT-PAYLOAD-1234", "utf8");
    const relPath = "screenshots/home.png";
    const absPath = path.join(root, relPath);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, content);

    const expected: ArtifactEntry = {
      path: relPath,
      mimeType: "image/png",
      bytes: content.byteLength,
      sha256: sha256Hex(content),
      uploadedAt: Date.now(),
    };

    const artifactsOnly = await verifier.verifyArtifactBundleTask({
      attemptId: "att-cua-3",
      expectedArtifacts: [expected],
      artifactRootDir: root,
      assertions: [],
    });
    expect(artifactsOnly.allPassed).toBe(true);
    expect(artifactsOnly.violations).toEqual([]);

    const assertionsOnly = await verifier.verifyArtifactBundleTask({
      attemptId: "att-cua-4",
      expectedArtifacts: [],
      artifactRootDir: root,
      assertions: [{ name: "home_visible", passed: true }],
    });
    expect(assertionsOnly.allPassed).toBe(true);

    const emptyBundle = await verifier.verifyArtifactBundleTask({
      attemptId: "att-cua-5",
      expectedArtifacts: [],
      artifactRootDir: root,
      assertions: [],
    });
    expect(emptyBundle.allPassed).toBe(false);
    expect(emptyBundle.violations.length).toBeGreaterThan(0);
  });

  it("enforces assertReviewPreconditions against self-review and treeHash drift", () => {
    const verifier = new KernelVerifier(new GitExec());
    const authorRef: AgentRef = { hostId: "local", workspaceId: "ws-1", agentId: "agent-a" };
    const otherRef: AgentRef = { hostId: "local", workspaceId: "ws-1", agentId: "agent-b" };
    const treeHash = "a".repeat(40);

    const reviewedTask = makeTask({
      authorAgentRef: authorRef,
      authorRole: "engineer-1",
      evidence: {
        kind: "git-diff",
        attemptId: "att-1",
        baseCommit: "b".repeat(40),
        resultTreeHash: treeHash,
        actualChangedPaths: ["src/app.ts"],
        outOfScopeViolations: [],
        commandsRun: [],
        allPassed: true,
        verifiedAt: Date.now(),
      },
    });

    // Same agentRef rejected
    const sameAgent = verifier.assertReviewPreconditions({
      reviewerRef: authorRef,
      reviewerRole: "reviewer-1",
      reviewedTask,
      expectedTreeHash: treeHash,
    });
    expect(sameAgent.ok).toBe(false);
    if (!sameAgent.ok) expect(sameAgent.error.code).toBe("ERR_SELF_REVIEW_FORBIDDEN");

    // Same role rejected (even with different agentRef)
    const sameRole = verifier.assertReviewPreconditions({
      reviewerRef: otherRef,
      reviewerRole: "engineer-1",
      reviewedTask,
      expectedTreeHash: treeHash,
    });
    expect(sameRole.ok).toBe(false);
    if (!sameRole.ok) expect(sameRole.error.code).toBe("ERR_SELF_REVIEW_FORBIDDEN");

    // TreeHash drift rejected
    const drift = verifier.assertReviewPreconditions({
      reviewerRef: otherRef,
      reviewerRole: "reviewer-1",
      reviewedTask,
      expectedTreeHash: "c".repeat(40),
    });
    expect(drift.ok).toBe(false);
    if (!drift.ok) expect(drift.error.code).toBe("ERR_TREE_HASH_DRIFT");

    // Distinct reviewer + matching treeHash passes
    const valid = verifier.assertReviewPreconditions({
      reviewerRef: otherRef,
      reviewerRole: "reviewer-1",
      reviewedTask,
      expectedTreeHash: treeHash,
    });
    expect(valid.ok).toBe(true);
  });
});
