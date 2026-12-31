import { createHash } from "node:crypto";
import { execFile as execFileCb } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { FsStore } from "@baton/core";
import { GitExec, KernelVerifier, MergeQueue, WorktreeManager } from "@baton/isolation";
import type {
  AgentRef,
  OrchEvent,
  TeamTopology,
} from "@baton/protocol";
import {
  McpAuthAuthority,
  MockHostDriver,
  OrchestratorEngine,
  ToolRouter,
  processMergeQueueForRun,
} from "@baton/server";
import { makeTaskInput, makeTeamRole, makeTopology } from "../../packages/core/test/fixtures.js";

const execFile = promisify(execFileCb);

async function createTempRepo(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const runGit = async (args: string[]) => {
    await execFile("git", args, {
      cwd: dir,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    });
  };
  await runGit(["init", "-b", "main"]);
  await runGit(["config", "user.name", "Chaos Test"]);
  await runGit(["config", "user.email", "chaos@orchestrator.local"]);
  await runGit(["config", "commit.gpgsign", "false"]);
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "README.md"), "# Chaos Repo\n", "utf8");
  await fs.writeFile(path.join(dir, "src", "base.txt"), "base\n", "utf8");
  await runGit(["add", "-A"]);
  await runGit(["commit", "-m", "initial"]);
  return dir;
}

const CAPTAIN_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-chaos",
  agentId: "captain-1",
};

function parseToolData(res: { data?: unknown; text: string }): Record<string, unknown> {
  if (res.data && typeof res.data === "object") return res.data as Record<string, unknown>;
  return JSON.parse(res.text) as Record<string, unknown>;
}

function makeChaosTopology(): TeamTopology {
  const base = makeTopology();
  return {
    ...base,
    maxActiveMembers: 10,
    roles: [
      ...base.roles,
      makeTeamRole({
        id: "cua",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 2,
        enabledInModes: ["delegation", "team", "contract"],
        host: "exusiai",
        provider: "openai",
        model: "gpt-5",
        thinking: "medium",
        whenToUse: "Execute Windows VM GUI verification and upload SHA-256 artifacts.",
      }),
      makeTeamRole({
        id: "relay",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        enabledInModes: ["delegation", "team", "contract"],
        host: "exusiai",
        provider: "openai",
        model: "gpt-5",
        thinking: "medium",
        whenToUse: "Proxy-relay Windows worker probe.",
      }),
    ],
  };
}

describe("5 Chaos Scenarios E2E (MockHostDriver + real git/FsStore)", () => {
  const tempDirs: string[] = [];
  const engines: OrchestratorEngine[] = [];

  afterEach(async () => {
    while (engines.length > 0) {
      await engines.pop()!.stop().catch(() => undefined);
    }
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function createRig(opts?: {
    repoRoot?: string;
    now?: () => number;
    captainDebounceMs?: number;
    captainMaxWaitMs?: number;
    livenessPolicy?: { maxL1Reminders: number; zeroByteStallMs: number; idleGraceMs: number };
  }) {
    const repoRoot = opts?.repoRoot ?? (await createTempRepo("dpo-chaos-"));
    if (!opts?.repoRoot) tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver({
      hosts: [
        { hostId: "local", label: "Local Linux", online: true, os: "linux", capabilities: ["code", "test"] },
        { hostId: "exusiai", label: "Windows VM", online: true, os: "windows", capabilities: ["gui", "windows"] },
      ],
      now: opts?.now,
    });
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      mcpAuth: new McpAuthAuthority("chaos-secret-key"),
      sweepIntervalMs: 0,
      captainDebounceMs: opts?.captainDebounceMs,
      captainMaxWaitMs: opts?.captainMaxWaitMs,
      now: opts?.now,
      livenessPolicy: opts?.livenessPolicy,
      loadTeams: async () => ({ "default-dev": makeChaosTopology() }),
    });
    await engine.start();
    engines.push(engine);
    const router = new ToolRouter(engine);
    return { repoRoot, store, git, worktrees, verifier, mergeQueue, driver, engine, router };
  }

  it("Scenario (a): delegation light fix and launch-locked run rejects in-place promote", async () => {
    const { repoRoot, engine, router } = await createRig();

    const created = parseToolData(
      await router.callCaptainTool(
        "orch_run",
        {
          action: "create",
          teamName: "default-dev",
          mode: "delegation",
          gate: "risk-gate",
          enabledRoles: ["engineer"],
          testAuthorExempt: true,
          repoRoot,
        },
        CAPTAIN_REF,
      ),
    );
    const runId = String(created.runId);
    expect(created.mode).toBe("delegation");
    expect(created.gate).toBe("auto");
    expect(created.status).toBe("active");

    // L1 skips RunBrief & kickoff checks cleanly without reverting active status
    const kicked = parseToolData(
      await router.callCaptainTool("orch_run", { action: "kickoff", runId }, CAPTAIN_REF),
    );
    expect(kicked.status).toBe("active");

    // Add a light implementation task -> L1 forces shared-soft isolation (no worktree)
    const added = parseToolData(
      await router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId,
          tasks: [
            {
              id: "t-light",
              grade: "light",
              kind: "implementation",
              title: "Small typo fix",
              objective: "Update one word",
              role: "engineer-1",
              inScope: [],
              outOfScope: [],
              acceptance: [],
              verifyCommands: [],
            },
          ],
        },
        CAPTAIN_REF,
      ),
    );
    expect(added.ok).toBe(true);

    const beforePromote = (await engine.getRun(runId))!.tasks["t-light"]!;
    expect(beforePromote.grade).toBe("light");
    expect(beforePromote.isolation).toBe("shared-soft");

    // Grade and task contract are fixed at add time; no in-place L1 -> L3 promotion.
    const l1Promote = parseToolData(
      await router.callCaptainTool(
        "orch_tasks",
        {
          action: "promote",
          runId,
          taskId: "t-light",
          inScope: ["src/base.txt"],
          acceptance: ["src/base.txt contains fixed text"],
          verifyCommands: ["node -e \"process.exit(0)\""],
        },
        CAPTAIN_REF,
      ),
    );
    expect(l1Promote).toMatchObject({
      ok: false,
      code: "ERR_INVALID_STATE",
      details: { reason: "task_promotion_disabled", taskId: "t-light" },
    });

    // A Run's mode and enabled role families are also launch-locked.
    const rejectedSetMode = parseToolData(
      await router.callCaptainTool(
        "orch_run",
        { action: "set_mode", runId, mode: "team" },
        CAPTAIN_REF,
      ),
    );
    expect(rejectedSetMode).toMatchObject({ ok: false, code: "ERR_CONTRACT_VIOLATION" });
    const afterRejectedAttempts = (await engine.getRun(runId))!;
    expect(afterRejectedAttempts.mode).toBe("delegation");
    expect(afterRejectedAttempts.enabledRoles).toEqual(["engineer"]);
    expect(afterRejectedAttempts.tasks["t-light"]).toMatchObject({
      grade: "light",
      isolation: "shared-soft",
      contractRevision: beforePromote.contractRevision,
    });
    await expect(
      execFile("git", ["show-ref", "--verify", "--quiet", `refs/heads/orch/${runId}/main`], {
        cwd: repoRoot,
      }),
    ).rejects.toMatchObject({ code: 1 });

    // The known-boundary delegation task still completes without coordination or review.
    const lightAttempt = afterRejectedAttempts.tasks["t-light"]!.activeAttemptId!;
    const lightDone = parseToolData(
      await router.callMemberTool(
        "member_task",
        {
          action: "done",
          runId,
          taskId: "t-light",
          attemptId: lightAttempt,
          summary: "Small typo fixed in the shared working tree",
        },
        afterRejectedAttempts.members["engineer-1"]!.agentRef,
      ),
    );
    expect(lightDone.ok).toBe(true);
    const completedRun = (await engine.getRun(runId))!;
    expect(completedRun.mode).toBe("delegation");
    expect(completedRun.enabledRoles).toEqual(["engineer"]);
    expect(completedRun.tasks["t-light"]?.status).toBe("done");
    expect(completedRun.mergeQueue).toEqual([]);
  });

  it("Scenario (b): team mode brief-confirm anti-skip & quote-repeat guard", async () => {
    let clock = 1_735_300_000_000;
    const { repoRoot, driver, engine, router } = await createRig({ now: () => clock });

    const created = parseToolData(
      await router.callCaptainTool(
        "orch_run",
        {
          action: "create",
          teamName: "default-dev",
          mode: "team",
          gate: "brief-confirm",
          testAuthorExempt: true,
          repoRoot,
        },
        CAPTAIN_REF,
      ),
    );
    const runId = String(created.runId);

    // 1. Kickoff before brief -> ERR_BRIEF_UNCONFIRMED
    const skipBrief = await router.callCaptainTool(
      "orch_run",
      { action: "kickoff", runId },
      CAPTAIN_REF,
    );
    expect(skipBrief.isError).toBe(true);
    expect(skipBrief.text).toContain("ERR_BRIEF_UNCONFIRMED");

    // 2. Submit brief
    const briefRes = parseToolData(
      await router.callCaptainTool(
        "orch_run",
        {
          action: "brief",
          runId,
          title: "Feature rollout",
          goal: "Ship module X",
          acceptance: ["all tests green"],
        },
        CAPTAIN_REF,
      ),
    );
    expect(briefRes.status).toBe("awaiting_brief");

    // 3. Kickoff with NO user message after brief -> ERR_BRIEF_UNCONFIRMED
    const noMsg = await router.callCaptainTool(
      "orch_run",
      { action: "kickoff", runId, userConfirmation: "go ahead" },
      CAPTAIN_REF,
    );
    expect(noMsg.isError).toBe(true);
    expect(noMsg.text).toContain("ERR_BRIEF_UNCONFIRMED");

    // 4. Push quote-only user message (repeating brief) -> ERR_BRIEF_UNCONFIRMED
    clock += 1000;
    driver.pushUserMessage(CAPTAIN_REF, "> Ship module X\n> all tests green", clock);
    const quoteOnly = await router.callCaptainTool(
      "orch_run",
      { action: "kickoff", runId, userConfirmation: "> Ship module X" },
      CAPTAIN_REF,
    );
    expect(quoteOnly.isError).toBe(true);
    expect(quoteOnly.text).toContain("ERR_BRIEF_UNCONFIRMED");

    // 5. Real user confirmation, but captain passes fabricated text -> ERR_BRIEF_UNCONFIRMED
    clock += 1000;
    driver.pushUserMessage(CAPTAIN_REF, "确认启动，按计划推进", clock);
    const fabricated = await router.callCaptainTool(
      "orch_run",
      { action: "kickoff", runId, userConfirmation: "totally fabricated approval" },
      CAPTAIN_REF,
    );
    expect(fabricated.isError).toBe(true);
    expect(fabricated.text).toContain("ERR_BRIEF_UNCONFIRMED");

    // 6. Matching confirmation succeeds
    clock += 1000;
    const confirmed = parseToolData(
      await router.callCaptainTool(
        "orch_run",
        { action: "kickoff", runId, userConfirmation: "确认启动" },
        CAPTAIN_REF,
      ),
    );
    expect(confirmed.ok).toBe(true);
    expect(confirmed.status).toBe("active");
    expect((await engine.getRun(runId))!.brief?.userConfirmation).toBe("确认启动");
  });

  it("Scenario (c): 4 concurrent slices, stale attemptId ERR_LEASE_REVOKED, and review→needs_revision→repair→re-review→pass", async () => {
    let clock = 1_735_300_100_000;
    const { repoRoot, driver, engine, router } = await createRig({ now: () => (clock += 10) });

    const run = await engine.createRun({
      runId: "run-chaos-c",
      repoRoot,
      teamName: "default-dev",
      mode: "contract",
      gate: "risk-gate",
      captainRef: CAPTAIN_REF,
      testAuthorExempt: true,
      integrationSmokeCommands: ['node -e "process.exit(0)"'],
    });
    await router.callCaptainTool(
      "orch_run",
      { action: "brief", runId: run.runId, title: "4-way", goal: "parallel", acceptance: ["done"] },
      CAPTAIN_REF,
    );
    await router.callCaptainTool("orch_run", { action: "kickoff", runId: run.runId }, CAPTAIN_REF);

    // Add 4 mutually exclusive parallel slices
    await router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: ["s1", "s2", "s3", "s4"].map((id) =>
          makeTaskInput({
            id,
            title: `Slice ${id}`,
            role: `engineer-${id.slice(1)}`,
            inScope: [`src/${id}.ts`],
            verifyCommands: ['node -e "process.exit(0)"'],
            reviewQuorum: 1,
            maxRepairRounds: 2,
          }),
        ),
      },
      CAPTAIN_REF,
    );

    const stateAfterDispatch = (await engine.getRun(run.runId))!;
    const worktreePaths = new Set<string>();
    for (const id of ["s1", "s2", "s3", "s4"]) {
      const task = stateAfterDispatch.tasks[id]!;
      expect(task.status).toBe("doing");
      expect(task.activeAttemptId).toBeTruthy();
      const lease = stateAfterDispatch.leases[task.activeAttemptId!]!;
      expect(lease.worktreePath).toBeTruthy();
      worktreePaths.add(lease.worktreePath!);
    }
    expect(worktreePaths.size).toBe(4);

    // Revoke s1's first attempt via amend (inScope change triggers lease revoke & redispatch)
    const oldAttemptId = stateAfterDispatch.tasks.s1!.activeAttemptId!;
    const oldMemberRef = stateAfterDispatch.members["engineer-1"]!.agentRef;
    const amendRes = parseToolData(
      await router.callCaptainTool(
        "orch_tasks",
        {
          action: "amend",
          runId: run.runId,
          taskId: "s1",
          inScope: ["src/s1.ts", "src/s1-extra.ts"],
        },
        CAPTAIN_REF,
      ),
    );
    expect(amendRes.requiresRevoke).toBe(true);
    expect(amendRes.revokedAttemptId).toBe(oldAttemptId);

    // Late write using stale attemptId -> ERR_LEASE_REVOKED
    const staleDone = await router.callMemberTool(
      "member_task",
      {
        action: "done",
        runId: run.runId,
        taskId: "s1",
        attemptId: oldAttemptId,
        summary: "late completion",
      },
      oldMemberRef,
    );
    expect(staleDone.isError).toBe(true);
    expect(staleDone.text).toContain("ERR_LEASE_REVOKED");

    const staleReport = await router.callMemberTool(
      "member_report",
      {
        runId: run.runId,
        kind: "progress",
        text: "stale update",
        attemptId: oldAttemptId,
      },
      oldMemberRef,
    );
    expect(staleReport.isError).toBe(true);
    expect(staleReport.text).toContain("ERR_LEASE_REVOKED");

    // Complete s1 using its NEW active attemptId.
    // Note: orch_tasks(amend) revokes the lease without aborting the live agent,
    // so if MockHostDriver still considers engineer-1 "working", finish its turn
    // and advance (re-dispatching s1 with leaseEpoch 2).
    await driver.abortAgent(oldMemberRef);
    await engine.advanceRun(run.runId);
    const s1Redispatched = (await engine.getRun(run.runId))!;
    const newAttemptId = s1Redispatched.tasks.s1!.activeAttemptId!;
    expect(newAttemptId).toBeTruthy();
    expect(newAttemptId).not.toBe(oldAttemptId);
    const s1Lease = s1Redispatched.leases[newAttemptId]!;
    const s1Ref = s1Redispatched.members["engineer-1"]!.agentRef;
    await fs.writeFile(path.join(s1Lease.worktreePath!, "src", "s1.ts"), "export const s1 = 1;\n", "utf8");
    const s1Done = parseToolData(
      await router.callMemberTool(
        "member_task",
        {
          action: "done",
          runId: run.runId,
          taskId: "s1",
          attemptId: newAttemptId,
          summary: "implemented s1",
        },
        s1Ref,
      ),
    );
    expect(s1Done.ok).toBe(true);
    // L3 (contract) requires heterogeneous independent review(pass) before MergeQueue enqueue.
    expect(s1Done.enqueuedMerge).toBe(false);

    // Self-review must be rejected
    // 1) Assigning a review task to a role outside allowedRoles is blocked at dispatch time.
    const disallowedAdd = await router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "rev-self",
            kind: "review",
            title: "Self review attempt",
            role: "engineer-1",
            reviewedTaskId: "s1",
            isolation: "read-only",
            after: ["s1"],
          }),
        ],
      },
      CAPTAIN_REF,
    );
    expect(disallowedAdd.isError).toBe(true);
    expect(disallowedAdd.text).toContain("ERR_ROLE_NOT_ALLOWED_FOR_REVIEW");

    // 2) Even if engineer-1 is explicitly authorized in ReviewPolicy, self-review is still forbidden on claim.
    const currentBeforePolicy = (await engine.getRun(run.runId))!;
    await engine.setReviewPolicyFromUi(run.runId, {
      l2: { finalReview: { quorum: 1, allowedRoles: ["reviewer", "engineer-1"] } },
      l3: {
        sliceReview: {
          scope: "high-risk",
          quorum: 1,
          allowedRoles: ["reviewer", "tech-lead", "engineer-1"],
        },
        finalReview: { quorum: 1, allowedRoles: ["reviewer", "tech-lead"] },
      },
    });
    expect(currentBeforePolicy.runId).toBe(run.runId);
    const allowedAdd = await router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "rev-self",
            kind: "review",
            title: "Self review attempt",
            role: "engineer-1",
            reviewedTaskId: "s1",
            isolation: "read-only",
            after: ["s1"],
          }),
        ],
      },
      CAPTAIN_REF,
    );
    expect(allowedAdd.isError).toBeFalsy();
    const selfClaim = await router.callMemberTool(
      "member_task",
      { action: "claim", runId: run.runId, taskId: "rev-self" },
      s1Ref,
    );
    expect(selfClaim.isError).toBe(true);
    expect(selfClaim.text).toContain("ERR_SELF_REVIEW_FORBIDDEN");

    // Independent reviewer spawns & submits needs_revision
    await router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "rev-1",
            kind: "review",
            title: "Review s1",
            role: "reviewer",
            reviewedTaskId: "s1",
            isolation: "read-only",
            after: ["s1"],
          }),
        ],
      },
      CAPTAIN_REF,
    );
    const revState = (await engine.getRun(run.runId))!;
    const revAttempt = revState.tasks["rev-1"]!.activeAttemptId!;
    const revRef = revState.members["reviewer"]!.agentRef;

    const revNeedsFix = parseToolData(
      await router.callMemberTool(
        "member_verdict",
        {
          runId: run.runId,
          taskId: "rev-1",
          attemptId: revAttempt,
          verdict: "needs_revision",
          summary: "missing boundary check",
          findings: [
            {
              id: "F-1",
              severity: "high",
              file: "src/s1.ts",
              line: 1,
              problem: "Exported constant should be 2",
              requiredFix: "Change s1 to 2",
              resolved: false,
            },
          ],
        },
        revRef,
      ),
    );
    expect(revNeedsFix.ok).toBe(true);
    const repairId = String(revNeedsFix.spawnedRepairId);
    const rereviewId = String(revNeedsFix.spawnedRereviewId);
    expect(repairId).toBeTruthy();
    expect(rereviewId).toBeTruthy();

    // Advance so repair task gets dispatched (if not already)
    await engine.advanceRun(run.runId);
    const repairState = (await engine.getRun(run.runId))!;
    const repairTask = repairState.tasks[repairId]!;
    expect(repairTask.kind).toBe("repair");
    let repairAttempt = repairTask.activeAttemptId;
    if (!repairAttempt) {
      const claimRes = parseToolData(
        await router.callMemberTool(
          "member_task",
          { action: "claim", runId: run.runId, taskId: repairId },
          repairState.members[repairTask.role]!.agentRef,
        ),
      );
      repairAttempt = String(claimRes.attemptId);
    }
    const repairRef = (await engine.getRun(run.runId))!.members[repairTask.role]!.agentRef;
    const repairLease = (await engine.getRun(run.runId))!.leases[repairAttempt]!;
    await fs.writeFile(
      path.join(repairLease.worktreePath!, "src", "s1.ts"),
      "export const s1 = 2;\n",
      "utf8",
    );
    const repairDone = parseToolData(
      await router.callMemberTool(
        "member_task",
        {
          action: "done",
          runId: run.runId,
          taskId: repairId,
          attemptId: repairAttempt,
          summary: "updated s1 to 2",
        },
        repairRef,
      ),
    );
    expect(repairDone.ok).toBe(true);

    // Advance -> re-review runs and passes
    await engine.advanceRun(run.runId);
    const rereviewState = (await engine.getRun(run.runId))!;
    const rereviewTask = rereviewState.tasks[rereviewId]!;
    let rereviewAttempt = rereviewTask.activeAttemptId;
    const rereviewRef = rereviewState.members[rereviewTask.role]!.agentRef;
    if (!rereviewAttempt) {
      const claimed = parseToolData(
        await router.callMemberTool(
          "member_task",
          { action: "claim", runId: run.runId, taskId: rereviewId },
          rereviewRef,
        ),
      );
      rereviewAttempt = String(claimed.attemptId);
    }
    const passRes = parseToolData(
      await router.callMemberTool(
        "member_verdict",
        {
          runId: run.runId,
          taskId: rereviewId,
          attemptId: rereviewAttempt,
          verdict: "pass",
          summary: "verified fix",
        },
        rereviewRef,
      ),
    );
    expect(passRes.ok).toBe(true);
    expect(passRes.verdict).toBe("pass");

    // Process merge queue -> repair branch (which contains s1 + review fixes) merges cleanly into integration branch
    await processMergeQueueForRun(engine, run.runId);
    const finalState = (await engine.getRun(run.runId))!;
    expect(finalState.mergeQueue.some((e) => e.taskId === repairId && e.status === "merged")).toBe(true);
    // Avoid unused warning for driver
    expect(driver.calls.length).toBeGreaterThanOrEqual(4);
  });

  it("Scenario (d): remote Windows VM (exusiai) flat-role bindings, direct-mcp SHA-256 artifacts, host_offline suspension, and RATE_LIMIT escalation without fallback", async () => {
    let clock = 1_735_300_200_000;
    const { repoRoot, store, driver, engine, router } = await createRig({
      now: () => (clock += 100),
      captainDebounceMs: 0,
    });

    const run = await engine.createRun({
      runId: "run-chaos-d",
      repoRoot,
      teamName: "default-dev",
      mode: "contract",
      gate: "risk-gate",
      captainRef: CAPTAIN_REF,
      testAuthorExempt: true,
    });
    await router.callCaptainTool(
      "orch_run",
      { action: "brief", runId: run.runId, title: "Remote VM", goal: "verify Windows GUI", acceptance: ["sha256 verified"] },
      CAPTAIN_REF,
    );
    await router.callCaptainTool("orch_run", { action: "kickoff", runId: run.runId }, CAPTAIN_REF);

    // 1. direct-mcp remote-env task on exusiai
    await router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "cua-1",
            kind: "verification",
            title: "Windows GUI capture",
            role: "cua-1",
            isolation: "remote-env",
            inScope: [],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "relay-1",
            kind: "verification",
            title: "Proxy relay probe",
            role: "relay",
            isolation: "remote-env",
            inScope: [],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "local-rl",
            kind: "implementation",
            title: "Rate limit escalation check",
            role: "engineer-1",
            isolation: "worktree",
            inScope: ["src/rl.ts"],
            verifyCommands: ['node -e "process.exit(0)"'],
            reviewQuorum: 1,
          }),
        ],
      },
      CAPTAIN_REF,
    );

    const spawnCalls = driver.calls.filter((c) => c.method === "spawnAgent");
    const cuaSpawn = spawnCalls.find((c) => c.method === "spawnAgent" && c.spec.role === "cua-1");
    expect(cuaSpawn?.method === "spawnAgent" && cuaSpawn.spec.hostId).toBe("exusiai");
    expect(cuaSpawn?.method === "spawnAgent" && cuaSpawn.spec.transportMode).toBe("direct-mcp");
    expect(cuaSpawn?.method === "spawnAgent" && cuaSpawn.spec.mcpEndpoint?.bearerToken).toBeTruthy();
    expect(cuaSpawn?.method === "spawnAgent" && cuaSpawn.spec.mcpEndpoint?.artifactsUrl).toContain(
      `/artifacts/${run.runId}/`,
    );

    // 2. a second flat role on exusiai also dispatches direct-mcp with its own flat binding
    const relaySpawn = spawnCalls.find((c) => c.method === "spawnAgent" && c.spec.role === "relay");
    expect(relaySpawn?.method === "spawnAgent" && relaySpawn.spec.hostId).toBe("exusiai");
    expect(relaySpawn?.method === "spawnAgent" && relaySpawn.spec.transportMode).toBe("direct-mcp");
    expect(relaySpawn?.method === "spawnAgent" && relaySpawn.spec.mcpEndpoint).toBeDefined();
    expect(relaySpawn?.method === "spawnAgent" && relaySpawn.spec.endpoint.provider).toBe("openai");
    expect(relaySpawn?.method === "spawnAgent" && relaySpawn.spec.endpoint.model).toBe("gpt-5");

    // 3. Save artifact on disk via store.saveArtifact & complete cua-1 with SHA-256 verification
    const state1 = (await engine.getRun(run.runId))!;
    const cuaAttempt = state1.tasks["cua-1"]!.activeAttemptId!;
    const cuaRef = state1.members["cua-1"]!.agentRef;
    const pngBytes = Buffer.from("fake-png-bytes-exusiai-window", "utf8");
    const expectedSha = createHash("sha256").update(pngBytes).digest("hex");
    const saved = await store.saveArtifact(run.runId, cuaAttempt, "shot.png", pngBytes);
    expect(saved.sha256).toBe(expectedSha);

    const cuaDone = parseToolData(
      await router.callMemberTool(
        "member_task",
        {
          action: "done",
          runId: run.runId,
          taskId: "cua-1",
          attemptId: cuaAttempt,
          summary: "captured screenshot",
          artifactPaths: [saved.path],
          assertions: [{ name: "button-visible", passed: true, detail: "found OK" }],
        },
        cuaRef,
      ),
    );
    expect(cuaDone.ok).toBe(true);
    const completedCua = (await engine.getRun(run.runId))!.tasks["cua-1"]!;
    expect(completedCua.evidence?.kind).toBe("artifact-bundle");
    if (completedCua.evidence?.kind === "artifact-bundle") {
      expect(completedCua.evidence.artifacts[0]?.sha256).toBe(expectedSha);
    }

    // 4. host_offline on exusiai suspends relay-1 WITHOUT triggering LLM fallback
    const events: OrchEvent[] = [];
    engine.subscribe(run.runId, (e) => events.push(e));
    const relayAttempt = (await engine.getRun(run.runId))!.tasks["relay-1"]!.activeAttemptId!;
    driver.setHostOnline("exusiai", false);
    await new Promise((r) => setTimeout(r, 30));

    const afterOffline = (await engine.getRun(run.runId))!;
    expect(afterOffline.leases[relayAttempt]?.status).toBe("host_offline");
    expect(afterOffline.members["relay"]?.state).toBe("offline");
    expect(events.some((e) => e.type === "lease.host_offline" && e.hostId === "exusiai")).toBe(true);
    const captainMsgs = driver.calls.filter(
      (c) => c.method === "sendMessage" && c.agentRef.agentId === CAPTAIN_REF.agentId,
    );
    expect(
      captainMsgs.some((c) => c.method === "sendMessage" && c.text.includes("No automatic failure or fallback")),
    ).toBe(true);

    // Sweep must NOT misclassify host_offline as stalled
    clock += 1_000_000;
    await engine.reconcileSweep();
    expect((await engine.getRun(run.runId))!.leases[relayAttempt]?.status).toBe("host_offline");

    // 5. RATE_LIMIT revokes the lease and escalates without substituting a fallback model
    const rlRef = (await engine.getRun(run.runId))!.members["engineer-1"]!.agentRef;
    const rlAttemptBefore = (await engine.getRun(run.runId))!.tasks["local-rl"]!.activeAttemptId!;
    driver.emitProviderError(rlRef, "RATE_LIMIT", "429 Too Many Requests");
    await new Promise((r) => setTimeout(r, 50));

    const afterRl = (await engine.getRun(run.runId))!;
    expect(afterRl.leases[rlAttemptBefore]?.status).toBe("revoked");
    expect(afterRl.tasks["local-rl"]?.status).toBe("escalated");
    const rlNote = driver.calls.find(
      (c) =>
        c.method === "sendMessage" &&
        c.agentRef.agentId === CAPTAIN_REF.agentId &&
        c.text.includes("RATE_LIMIT"),
    );
    expect(rlNote).toBeDefined();
    expect(rlNote?.method === "sendMessage" && rlNote.text).toContain(
      "no fallback model was substituted",
    );
  });

  it("Scenario (e): L1 graduated reminders → L2 notification escalation + crash restart L3 paused cold recovery", async () => {
    let clock = 1_735_300_300_000;
    const repoRoot = await createTempRepo("dpo-chaos-e-");
    tempDirs.push(repoRoot);
    const rig1 = await createRig({
      repoRoot,
      now: () => clock,
      livenessPolicy: { maxL1Reminders: 2, zeroByteStallMs: 10_000, idleGraceMs: 1_000 },
    });

    const run = await rig1.engine.createRun({
      runId: "run-chaos-e",
      repoRoot,
      teamName: "default-dev",
      mode: "contract",
      gate: "risk-gate",
      captainRef: CAPTAIN_REF,
      testAuthorExempt: true,
    });
    await rig1.router.callCaptainTool(
      "orch_run",
      { action: "brief", runId: run.runId, title: "Liveness", goal: "test L1/L2/L3", acceptance: ["recovered"] },
      CAPTAIN_REF,
    );
    await rig1.router.callCaptainTool("orch_run", { action: "kickoff", runId: run.runId }, CAPTAIN_REF);
    await rig1.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({ id: "t-stall", title: "Zero byte task", role: "engineer-1", inScope: ["src/stall.ts"], reviewQuorum: 1 }),
          makeTaskInput({ id: "t-draft", title: "Draft task", role: "engineer-2", inScope: ["src/draft.ts"], reviewQuorum: 1 }),
        ],
      },
      CAPTAIN_REF,
    );

    const s0 = (await rig1.engine.getRun(run.runId))!;
    const stallAtt = s0.tasks["t-stall"]!.activeAttemptId!;
    const draftAtt = s0.tasks["t-draft"]!.activeAttemptId!;
    const draftWt = s0.leases[draftAtt]!.worktreePath!;
    const draftFile = path.join(draftWt, "src", "draft.ts");
    await fs.writeFile(draftFile, "export const wip = true;\n", "utf8");

    const events: OrchEvent[] = [];
    rig1.engine.subscribe(run.runId, (e) => events.push(e));

    // L1 reminder 1/2
    clock += 11_000;
    await rig1.engine.reconcileSweep();
    let cur = (await rig1.engine.getRun(run.runId))!;
    expect(cur.leases[stallAtt]?.remindersSent).toBe(1);
    expect(cur.leases[stallAtt]?.status).toBe("active");
    // t-draft has dirty bytes, so it must NOT get L1 reminded
    expect(cur.leases[draftAtt]?.remindersSent).toBe(0);

    // L1 reminder 2/2
    await rig1.engine.reconcileSweep();
    cur = (await rig1.engine.getRun(run.runId))!;
    expect(cur.leases[stallAtt]?.remindersSent).toBe(2);
    expect(cur.leases[stallAtt]?.status).toBe("active");

    // L2 is the stall-triage notification level, not a switch of the contract Run's mode.
    await rig1.engine.reconcileSweep();
    cur = (await rig1.engine.getRun(run.runId))!;
    expect(cur.leases[stallAtt]?.status).toBe("stalled");
    expect(cur.members["engineer-1"]?.state).toBe("stalled");
    const stalledEvt = events.find((e) => e.type === "lease.stalled" && e.taskId === "t-stall");
    expect(stalledEvt).toBeDefined();
    if (stalledEvt && stalledEvt.type === "lease.stalled") {
      expect(stalledEvt.dirtyBytes).toBe(0);
      expect(stalledEvt.suggestions).toEqual(["amend/split", "reassign"]);
    }

    // Simulate process crash (stop rig1 without closing run) and L3 cold boot with new OrchestratorEngine (new bootId)
    await rig1.engine.stop();
    clock += 5_000;
    const rig2 = await createRig({
      repoRoot,
      now: () => clock,
      livenessPolicy: { maxL1Reminders: 2, zeroByteStallMs: 10_000, idleGraceMs: 1_000 },
    });
    expect(rig2.engine.bootId).not.toBe(rig1.engine.bootId);

    const afterBoot = (await rig2.engine.getRun(run.runId))!;
    expect(afterBoot.status).toBe("paused");
    expect(afterBoot.leases[draftAtt]?.status).toBe("interrupted");
    // Uncommitted worktree draft MUST remain intact on disk
    expect(await fs.readFile(draftFile, "utf8")).toBe("export const wip = true;\n");

    // Explicit resume adopts new bootId and resets interrupted task to dispatchable
    const resumed = parseToolData(
      await rig2.router.callCaptainTool(
        "orch_run",
        { action: "resume", runId: run.runId },
        CAPTAIN_REF,
      ),
    );
    expect(resumed.ok).toBe(true);
    expect(resumed.status).toBe("active");
    const afterResume = (await rig2.engine.getRun(run.runId))!;
    expect(afterResume.bootId).toBe(rig2.engine.bootId);
    expect(afterResume.tasks["t-draft"]?.activeAttemptId).not.toBe(draftAtt);
    // Draft bytes still preserved!
    expect(await fs.readFile(draftFile, "utf8")).toBe("export const wip = true;\n");
  });

  it("Scenario (f): Captain cancel latch blocks premature wakes & coalesces concurrent reports into a single <orchestrator_inbox> batch", async () => {
    let clock = 1_735_300_400_000;
    const { repoRoot, store, driver, engine, router } = await createRig({
      now: () => (clock += 50),
      captainDebounceMs: 120,
      captainMaxWaitMs: 500,
    });

    const run = await engine.createRun({
      runId: "run-chaos-f",
      repoRoot,
      teamName: "default-dev",
      mode: "contract",
      gate: "risk-gate",
      captainRef: CAPTAIN_REF,
      testAuthorExempt: true,
    });
    await router.callCaptainTool(
      "orch_run",
      { action: "brief", runId: run.runId, title: "Cancel latch", goal: "test micro-batching", acceptance: ["coalesced"] },
      CAPTAIN_REF,
    );
    await router.callCaptainTool("orch_run", { action: "kickoff", runId: run.runId }, CAPTAIN_REF);
    await router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({ id: "t-b1", title: "Slice 1", role: "engineer-1", inScope: ["src/b1.ts"], reviewQuorum: 1 }),
          makeTaskInput({ id: "t-b2", title: "Slice 2", role: "engineer-2", inScope: ["src/b2.ts"], reviewQuorum: 1 }),
          makeTaskInput({ id: "t-b3", title: "Slice 3", role: "engineer-3", inScope: ["src/b3.ts"], reviewQuorum: 1 }),
        ],
      },
      CAPTAIN_REF,
    );

    const s0 = (await engine.getRun(run.runId))!;
    const ref1 = s0.members["engineer-1"]!.agentRef;
    const ref2 = s0.members["engineer-2"]!.agentRef;
    const ref3 = s0.members["engineer-3"]!.agentRef;
    const att1 = s0.tasks["t-b1"]!.activeAttemptId!;
    const att2 = s0.tasks["t-b2"]!.activeAttemptId!;
    const att3 = s0.tasks["t-b3"]!.activeAttemptId!;

    const events: OrchEvent[] = [];
    engine.subscribe(run.runId, (e) => events.push(e));

    const captainSendsBeforeCancel = driver.calls.filter(
      (c) => c.method === "sendMessage" && c.agentRef.agentId === CAPTAIN_REF.agentId,
    ).length;

    // 1. User cancels Captain's turn -> captainWakePaused latches to true
    driver.emitEvent({
      type: "turn_canceled",
      agentRef: CAPTAIN_REF,
      reason: "user_cancel",
      at: clock,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect((await engine.getRun(run.runId))!.captainWakePaused).toBe(true);
    expect(events.some((e) => e.type === "captain.wake_paused")).toBe(true);

    // 2. Concurrent member_report calls (mix of wakeRequired blocker & piggyback progress)
    const [r1, r2, r3] = await Promise.all([
      router.callMemberTool(
        "member_report",
        { runId: run.runId, kind: "blocker", text: "Blocked on API schema mismatch", attemptId: att1 },
        ref1,
      ),
      router.callMemberTool(
        "member_report",
        { runId: run.runId, kind: "progress", text: "Halfway through b2 parser", attemptId: att2 },
        ref2,
      ),
      router.callMemberTool(
        "member_report",
        { runId: run.runId, kind: "progress", text: "b3 scaffolding committed", attemptId: att3 },
        ref3,
      ),
    ]);
    expect(r1.isError).toBe(false);
    expect(r2.isError).toBe(false);
    expect(r3.isError).toBe(false);

    // Even after waiting past debounceMs, Captain MUST NOT be woken while latched
    await new Promise((r) => setTimeout(r, 180));
    const pausedState = (await engine.getRun(run.runId))!;
    expect(pausedState.captainWakePaused).toBe(true);
    expect(pausedState.captainOutbox).toHaveLength(3);
    const captainSendsWhilePaused = driver.calls.filter(
      (c) => c.method === "sendMessage" && c.agentRef.agentId === CAPTAIN_REF.agentId,
    );
    expect(captainSendsWhilePaused).toHaveLength(captainSendsBeforeCancel);

    // 3. Captain's next normal turn_finished releases latch and flushes ALL 3 in ONE <orchestrator_inbox> batch
    driver.emitTurnFinished(CAPTAIN_REF);
    await new Promise((r) => setTimeout(r, 80));

    const flushedState = (await engine.getRun(run.runId))!;
    expect(flushedState.captainWakePaused).toBe(false);
    expect(flushedState.captainOutbox).toHaveLength(0);
    expect(events.some((e) => e.type === "captain.wake_resumed")).toBe(true);
    expect(events.some((e) => e.type === "captain.batch_delivered" && e.count === 3)).toBe(true);

    const captainSendsAfterFlush = driver.calls.filter(
      (c) => c.method === "sendMessage" && c.agentRef.agentId === CAPTAIN_REF.agentId,
    );
    expect(captainSendsAfterFlush).toHaveLength(captainSendsBeforeCancel + 1);
    const batchCall = captainSendsAfterFlush[captainSendsAfterFlush.length - 1]!;
    expect(batchCall.method).toBe("sendMessage");
    if (batchCall.method === "sendMessage") {
      expect(batchCall.text).toContain("<orchestrator_inbox");
      expect(batchCall.text).toContain('batch_size="3"');
      expect(batchCall.text).toContain("<member_reports>");
      expect(batchCall.text).toContain("Blocked on API schema mismatch");
      expect(batchCall.text).toContain('<progress_summary count="2">');
      expect(batchCall.text).toContain("Halfway through b2 parser");
      expect(batchCall.text).toContain("b3 scaffolding committed");
    }

    // 4. Verify append-only audit trail persisted in comm-log.jsonl
    const commLog = await store.readCommLog(run.runId);
    expect(commLog.filter((e) => e.direction === "member_to_captain")).toHaveLength(3);

    // 5. Second cancel cycle: verify explicit orch_run(resume_wake) clears latch and flushes queued reports
    driver.emitEvent({
      type: "turn_canceled",
      agentRef: CAPTAIN_REF,
      reason: "manual_stop",
      at: (clock += 50),
    });
    await new Promise((r) => setTimeout(r, 30));
    expect((await engine.getRun(run.runId))!.captainWakePaused).toBe(true);

    await router.callMemberTool(
      "member_report",
      { runId: run.runId, kind: "question", text: "Need enum naming decision", attemptId: att1 },
      ref1,
    );
    expect((await engine.getRun(run.runId))!.captainOutbox).toHaveLength(1);

    const resumed = parseToolData(
      await router.callCaptainTool(
        "orch_run",
        { action: "resume_wake", runId: run.runId, reason: "operator_resume" },
        CAPTAIN_REF,
      ),
    );
    expect(resumed.ok).toBe(true);
    expect(resumed.captainWakePaused).toBe(false);
    expect(resumed.flushed).toBe(true);
    expect((await engine.getRun(run.runId))!.captainOutbox).toHaveLength(0);
  });

  it("Scenario (g): Shared Notes cross-member pointer passing with optimistic lock, <=4K inline, and >4K pointer downgrade", async () => {
    let clock = 1_735_300_500_000;
    const { repoRoot, store, driver, engine, router } = await createRig({
      now: () => (clock += 50),
      captainDebounceMs: 0,
    });

    const run = await engine.createRun({
      runId: "run-chaos-g",
      repoRoot,
      teamName: "default-dev",
      mode: "contract",
      gate: "risk-gate",
      captainRef: CAPTAIN_REF,
      testAuthorExempt: true,
    });
    await router.callCaptainTool(
      "orch_run",
      { action: "brief", runId: run.runId, title: "Shared notes", goal: "claim-check pointers", acceptance: ["inlined"] },
      CAPTAIN_REF,
    );
    await router.callCaptainTool("orch_run", { action: "kickoff", runId: run.runId }, CAPTAIN_REF);
    await router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({ id: "t-a", title: "Author notes", role: "engineer-1", inScope: ["src/a.ts"], reviewQuorum: 1 }),
          makeTaskInput({ id: "t-b", title: "Consume notes", role: "engineer-2", inScope: ["src/b.ts"], reviewQuorum: 1 }),
        ],
      },
      CAPTAIN_REF,
    );

    const s0 = (await engine.getRun(run.runId))!;
    const refA = s0.members["engineer-1"]!.agentRef;
    const refB = s0.members["engineer-2"]!.agentRef;
    const attA = s0.tasks["t-a"]!.activeAttemptId!;

    // 1. Member A writes a compact shared note (<= 4000 chars)
    const compactBody = "export interface UserDTO { id: string; role: 'admin' | 'member'; }";
    const writeCompact = parseToolData(
      await router.callMemberTool(
        "member_note",
        {
          action: "write",
          runId: run.runId,
          key: "api-contract",
          title: "UserDTO contract",
          body: compactBody,
        },
        refA,
      ),
    );
    expect(writeCompact.meta).toMatchObject({ key: "api-contract", revision: 1 });

    // Optimistic lock rejects stale expectedRevision
    const staleWrite = await router.callMemberTool(
      "member_note",
      {
        action: "write",
        runId: run.runId,
        key: "api-contract",
        title: "UserDTO contract v2",
        body: "stale",
        expectedRevision: 99,
      },
      refA,
    );
    expect(staleWrite.isError).toBe(true);
    expect(staleWrite.text).toContain("ERR_CONTRACT_VIOLATION");

    // Valid expectedRevision increments revision cleanly
    const compactBodyV2 = `${compactBody}\nexport type UserId = UserDTO['id'];`;
    const writeV2 = parseToolData(
      await router.callMemberTool(
        "member_note",
        {
          action: "write",
          runId: run.runId,
          key: "api-contract",
          title: "UserDTO contract v2",
          body: compactBodyV2,
          expectedRevision: 1,
        },
        refA,
      ),
    );
    expect(writeV2.meta).toMatchObject({ key: "api-contract", revision: 2 });

    // 2. Member A also writes a large note (> 4000 chars) to test Claim-Check pointer downgrade
    const largeBody = `LARGE_SPEC_START\n${"x".repeat(4_500)}\nLARGE_SPEC_END`;
    const writeLarge = parseToolData(
      await router.callMemberTool(
        "member_note",
        {
          action: "write",
          runId: run.runId,
          key: "full-dump",
          title: "Oversized diagnostic dump",
          body: largeBody,
        },
        refA,
      ),
    );
    expect(writeLarge.meta).toMatchObject({ key: "full-dump", revision: 1 });

    // 3. Member A reports note pointers to Captain via member_report (does NOT push note bodies into inbox)
    const reportRes = parseToolData(
      await router.callMemberTool(
        "member_report",
        {
          runId: run.runId,
          kind: "blocker",
          text: "Need engineer-2 to align on UserDTO before continuing",
          refs: ["note:api-contract", "note:full-dump"],
          attemptId: attA,
        },
        refA,
      ),
    );
    expect(reportRes.reported).toBe(true);
    expect(reportRes.wakeRequired).toBe(true);

    const captainInboxMsg = [...driver.calls]
      .reverse()
      .find((c) => c.method === "sendMessage" && c.agentRef.agentId === CAPTAIN_REF.agentId);
    expect(captainInboxMsg?.method).toBe("sendMessage");
    if (captainInboxMsg?.method === "sendMessage") {
      expect(captainInboxMsg.text).toContain('refs="note:api-contract,note:full-dump"');
      expect(captainInboxMsg.text).not.toContain(compactBodyV2);
      expect(captainInboxMsg.text).not.toContain("LARGE_SPEC_START");
    }

    // 4. Captain reads note on demand via orch_note & verifies orch_tasks(detail)
    const captainRead = parseToolData(
      await router.callCaptainTool(
        "orch_note",
        { action: "read", runId: run.runId, key: "api-contract" },
        CAPTAIN_REF,
      ),
    );
    expect(captainRead.body).toBe(compactBodyV2);

    const taskDetail = parseToolData(
      await router.callCaptainTool(
        "orch_tasks",
        { action: "detail", runId: run.runId, taskId: "t-a" },
        CAPTAIN_REF,
      ),
    );
    expect(taskDetail.task).toMatchObject({ id: "t-a", role: "engineer-1" });

    // 5. Captain relays compact note to Member B -> INLINED into delivery message
    const relayCompact = parseToolData(
      await router.callCaptainTool(
        "orch_message",
        {
          action: "direct",
          runId: run.runId,
          targetRole: "engineer-2",
          text: "Implement client against this UserDTO contract",
          refs: ["note:api-contract"],
          busyBehavior: "steer",
        },
        CAPTAIN_REF,
      ),
    );
    expect(relayCompact.delivered).toBe(true);
    const msgToBCompact = [...driver.calls]
      .reverse()
      .find(
        (c) =>
          c.method === "sendMessage" &&
          c.agentRef.agentId === refB.agentId &&
          c.text.includes("UserDTO contract"),
      );
    expect(msgToBCompact?.method).toBe("sendMessage");
    if (msgToBCompact?.method === "sendMessage") {
      expect(msgToBCompact.text).toContain("[note:api-contract] (rev=2, UserDTO contract v2)");
      expect(msgToBCompact.text).toContain(compactBodyV2);
      expect(msgToBCompact.opts.busyBehavior).toBe("steer");
    }

    // 6. Captain relays >4K note to Member B -> DOWNGRADED to pull pointer
    const relayLarge = parseToolData(
      await router.callCaptainTool(
        "orch_message",
        {
          action: "direct",
          runId: run.runId,
          targetRole: "engineer-2",
          text: "Review oversized diagnostic dump on demand",
          refs: ["note:full-dump"],
        },
        CAPTAIN_REF,
      ),
    );
    expect(relayLarge.delivered).toBe(true);
    const msgToBLarge = [...driver.calls]
      .reverse()
      .find(
        (c) =>
          c.method === "sendMessage" &&
          c.agentRef.agentId === refB.agentId &&
          c.text.includes("oversized diagnostic dump"),
      );
    expect(msgToBLarge?.method).toBe("sendMessage");
    if (msgToBLarge?.method === "sendMessage") {
      expect(msgToBLarge.text).toContain('member_note(action="read", key="full-dump")');
      expect(msgToBLarge.text).not.toContain("LARGE_SPEC_START");
    }

    // 7. Member B pulls full note body on demand via member_note(read)
    const readLarge = parseToolData(
      await router.callMemberTool(
        "member_note",
        { action: "read", runId: run.runId, key: "full-dump" },
        refB,
      ),
    );
    expect(readLarge.body).toBe(largeBody);

    // 8. Verify comm-log.jsonl captures both directions without coupling to SharedNotes body
    const commLog = await store.readCommLog(run.runId);
    expect(commLog.some((e) => e.direction === "member_to_captain" && e.refs.includes("note:api-contract"))).toBe(true);
    expect(commLog.some((e) => e.direction === "captain_to_member" && e.toRole === "engineer-2" && e.refs.includes("note:full-dump"))).toBe(true);
  });
});
