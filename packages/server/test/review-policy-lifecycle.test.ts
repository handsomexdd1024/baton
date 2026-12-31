import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_STANDARD_TEAM,
  OrchRunInputSchema,
  type AgentRef,
  type ReviewPolicy,
} from "@baton/protocol";
import { GitExec, KernelVerifier, MergeQueue, WorktreeManager } from "@baton/isolation";
import { FsStore } from "@baton/core";
import {
  McpAuthAuthority,
  MockHostDriver,
  OrchestratorEngine,
  routeCaptainTool,
  routeMemberTool,
} from "../src/index.js";

const execFile = promisify(execFileCb);
const CAPTAIN_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-policy",
  agentId: "captain-policy-1",
};

const tempDirs: string[] = [];
const engines: OrchestratorEngine[] = [];

afterEach(async () => {
  while (engines.length > 0) {
    await engines.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

async function createTempRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "baton-review-policy-"));
  tempDirs.push(dir);
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
  await execFile("git", ["init", "-b", "main"], { cwd: dir, env });
  await execFile("git", ["config", "user.name", "Test"], { cwd: dir, env });
  await execFile("git", ["config", "user.email", "test@example.com"], { cwd: dir, env });
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "src", "index.ts"), "export const v = 1;\n", "utf8");
  await execFile("git", ["add", "."], { cwd: dir, env });
  await execFile("git", ["commit", "-m", "initial"], { cwd: dir, env });
  return dir;
}

function resultData(res: { data?: unknown; text: string }): Record<string, unknown> {
  if (res.data && typeof res.data === "object") {
    return res.data as Record<string, unknown>;
  }
  try {
    return JSON.parse(res.text) as Record<string, unknown>;
  } catch {
    return { text: res.text };
  }
}

async function setupRig(opts: {
  mode: "team" | "contract";
  reviewPolicy?: ReviewPolicy;
  failAbortAgent?: boolean;
}) {
  const repoRoot = await createTempRepo();
  const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
  const git = new GitExec();
  const worktrees = new WorktreeManager(git, repoRoot);
  const verifier = new KernelVerifier(git);
  const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
  const driver = new MockHostDriver();
  if (opts.failAbortAgent) {
    const origAbort = driver.abortAgent.bind(driver);
    driver.abortAgent = async (ref, reason) => {
      await origAbort(ref, reason);
      throw new Error("simulated zombie abortAgent failure");
    };
  }
  const mcpAuth = new McpAuthAuthority("review-policy-test-secret");
  const engine = new OrchestratorEngine({
    store,
    driver,
    worktrees,
    verifier,
    mergeQueue,
    mcpAuth,
    sweepIntervalMs: 0,
    loadTeams: async () => ({
      "standard-team": DEFAULT_STANDARD_TEAM,
    }),
  });
  engines.push(engine);

  const run = await engine.createRun({
    repoRoot,
    baseBranch: "main",
    teamName: "standard-team",
    mode: opts.mode,
    gate: "auto",
    language: "en",
    captainRef: CAPTAIN_REF,
    ...(opts.reviewPolicy ? { reviewPolicy: opts.reviewPolicy } : {}),
  });

  // Mark run active with one completed implementation task so final review gate is engaged
  await store.withRunLock(run.runId, async () => {
    const snap = (await store.loadSnapshot(run.runId))!;
    const now = engine.now();
    await engine.persistAndEmit(
      {
        ...snap,
        status: "active",
        brief: {
          title: "Test run",
          goal: "Verify review policy lifecycle",
          acceptance: ["passes"],
          confirmed: true,
          submittedAt: now - 2000,
        },
        tasks: {
          T1: {
            id: "T1",
            grade: opts.mode === "team" ? "light" : "contract",
            kind: "implementation",
            title: "Done slice",
            objective: "Change src/index.ts",
            role: "engineer",
            difficulty: "M",
            isolation: opts.mode === "team" ? "shared-soft" : "worktree",
            inScope: ["src/index.ts"],
            outOfScope: [],
            acceptance: ["ok"],
            verifyCommands: [],
            dependsOn: [],
            status: "done",
            activeAttemptId: null,
            contractRevision: 1,
            failureStreak: 0,
            repairRound: 0,
            maxRepairRounds: 2,
            planApprovalRequired: false,
            createdAt: now - 1000,
            updatedAt: now - 500,
          },
        },
      },
      [],
    );
  });

  return { repoRoot, store, git, worktrees, verifier, driver, engine, run };
}

describe("ReviewPolicy, Reassign Guard & Complete vs Force-Close Split", () => {
  it("blocks Captain complete without review and never exposes force_close, while human close/force_close unconditionally unlocks even on abortAgent error", async () => {
    // Captain schema strictly forbids force_close action
    expect(
      OrchRunInputSchema.safeParse({ action: "force_close", runId: "run-1" }).success,
    ).toBe(false);

    const rig = await setupRig({ mode: "team", failAbortAgent: true });

    // Add an active review task + active lease so revocation & zombie abort isolation are exercised
    const addRev = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "add",
        runId: rig.run.runId,
        tasks: [
          {
            id: "REV-FINAL",
            grade: "light",
            kind: "review",
            title: "L2 final review",
            objective: "Verify changes",
            role: "reviewer",
            isolation: "read-only",
            reviewScope: "run",
          },
        ],
      },
      CAPTAIN_REF,
    );
    expect(addRev.isError, addRev.text).toBeFalsy();
    await rig.engine.advanceRun(rig.run.runId);

    const beforeClose = (await rig.store.loadSnapshot(rig.run.runId))!;
    const activeLease = Object.values(beforeClose.leases)[0]!;
    expect(activeLease.status).toBe("active");
    const epochBefore = activeLease.leaseEpoch;

    // Captain complete is strictly blocked by unfinished task / review gate
    const captainComplete = await routeCaptainTool(
      rig.engine,
      "orch_run",
      { action: "complete", runId: rig.run.runId, reason: "ship" },
      CAPTAIN_REF,
    );
    expect(captainComplete.isError).toBe(true);
    expect(resultData(captainComplete).code).toBe("ERR_REVIEW_GATE_PENDING");

    // Human force_close bypasses all gates AND survives abortAgent throwing
    const forced = await rig.engine.abortOrCloseRun(rig.run.runId, {
      force: true,
      reason: "human_force_unlock",
    });
    expect(forced.ok).toBe(true);
    expect(forced.forced).toBe(true);
    expect(forced.state?.status).toBe("aborted");
    expect(forced.warnings.some((w) => w.includes("abortAgent"))).toBe(true);

    const afterClose = (await rig.store.loadSnapshot(rig.run.runId))!;
    expect(afterClose.status).toBe("aborted");
    expect(afterClose.closeReason).toBe("human_force_unlock");
    expect(afterClose.closeWarnings?.length).toBeGreaterThan(0);
    expect(afterClose.leases[activeLease.attemptId]?.status).toBe("revoked");
    expect(afterClose.leases[activeLease.attemptId]?.leaseEpoch).toBe(epochBefore + 1);
  });

  it("rejects reassigning review to researcher when not in allowedRoles, then accepts after adding researcher/tech-lead with read-only fence", async () => {
    const rig = await setupRig({ mode: "team" });

    // Create final review task for reviewer
    const addRev = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "add",
        runId: rig.run.runId,
        tasks: [
          {
            id: "REV-1",
            grade: "light",
            kind: "review",
            title: "L2 final review",
            objective: "Audit changes",
            role: "reviewer",
            isolation: "read-only",
            reviewScope: "run",
          },
        ],
      },
      CAPTAIN_REF,
    );
    expect(addRev.isError, addRev.text).toBeFalsy();

    // Hard reject reassign to researcher (not in default allowedRoles)
    const badReassign = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "reassign",
        runId: rig.run.runId,
        taskId: "REV-1",
        targetRole: "researcher",
        reason: "reviewer model errored",
      },
      CAPTAIN_REF,
    );
    expect(badReassign.isError).toBe(true);
    expect(resultData(badReassign)).toMatchObject({
      code: "ERR_ROLE_NOT_ALLOWED_FOR_REVIEW",
      details: {
        targetRole: "researcher",
        allowedRoles: ["reviewer", "specialist", "tech-lead"],
      },
    });

    // Hot-update ReviewPolicy to authorize researcher
    const updated = await rig.engine.setReviewPolicyFromUi(rig.run.runId, {
      l2: {
        finalReview: {
          quorum: 1,
          allowedRoles: ["reviewer", "researcher"],
        },
      },
      l3: {
        sliceReview: { scope: "high-risk", quorum: 1, allowedRoles: ["reviewer", "tech-lead"] },
        finalReview: { quorum: 1, allowedRoles: ["reviewer", "tech-lead"] },
      },
    });
    expect(updated.ok).toBe(true);
    expect(updated.addedAllowedRoles).toContain("researcher");

    // Reassign to researcher now succeeds and dispatches with read-only permissions
    const goodReassign = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "reassign",
        runId: rig.run.runId,
        taskId: "REV-1",
        targetRole: "researcher",
        reason: "authorized via ReviewPolicy",
      },
      CAPTAIN_REF,
    );
    expect(goodReassign.isError, goodReassign.text).toBeFalsy();

    await rig.engine.advanceRun(rig.run.runId);
    const snap = (await rig.store.loadSnapshot(rig.run.runId))!;
    const attId = snap.tasks["REV-1"]!.activeAttemptId!;
    const lease = snap.leases[attId]!;
    expect(lease.role).toBe("researcher");

    // Verify spawn call enforced read-only fence
    const spawnCall = rig.driver.calls.find(
      (c) => c.method === "spawnAgent" && c.spec.role === "researcher",
    );
    expect(spawnCall?.method === "spawnAgent" ? spawnCall.spec.effectivePermissions : undefined).toEqual({
      permissions: "read-only",
      allowBash: false,
    });

    // Researcher submits member_verdict(pass) -> accepted and satisfies L2 final gate
    const verdict = await routeMemberTool(
      rig.engine,
      "member_verdict",
      {
        runId: rig.run.runId,
        taskId: "REV-1",
        attemptId: attId,
        verdict: "pass",
        summary: "Looks clean",
        findings: [],
      },
      lease.agentRef,
    );
    expect(verdict.isError, verdict.text).toBeFalsy();

    const completed = await routeCaptainTool(
      rig.engine,
      "orch_run",
      { action: "complete", runId: rig.run.runId, reason: "verified by researcher" },
      CAPTAIN_REF,
    );
    expect(completed.isError, completed.text).toBeFalsy();
    expect((await rig.store.loadSnapshot(rig.run.runId))?.status).toBe("closed");
  });

  it("allows L2 complete with zero reviews when finalReview.quorum = 0", async () => {
    const rig = await setupRig({
      mode: "team",
      reviewPolicy: {
        l2: { finalReview: { quorum: 0, allowedRoles: ["reviewer"] } },
        l3: {
          sliceReview: { scope: "high-risk", quorum: 1, allowedRoles: ["reviewer", "tech-lead"] },
          finalReview: { quorum: 1, allowedRoles: ["reviewer", "tech-lead"] },
        },
      },
    });

    const completed = await routeCaptainTool(
      rig.engine,
      "orch_run",
      { action: "complete", runId: rig.run.runId, reason: "quorum zero" },
      CAPTAIN_REF,
    );
    expect(completed.isError, completed.text).toBeFalsy();
    expect((await rig.store.loadSnapshot(rig.run.runId))?.status).toBe("closed");
  });

  it("enforces L3 finalReview.quorum = 2 across two distinct member instances on same HEAD and invalidates votes on HEAD drift", async () => {
    const rig = await setupRig({
      mode: "contract",
      reviewPolicy: {
        l2: { finalReview: { quorum: 1, allowedRoles: ["reviewer"] } },
        l3: {
          sliceReview: { scope: "off", quorum: 1, allowedRoles: ["reviewer", "tech-lead"] },
          finalReview: { quorum: 2, allowedRoles: ["reviewer", "tech-lead"] },
        },
      },
    });

    // Add two final review tasks (reviewer + tech-lead)
    const addDual = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "add",
        runId: rig.run.runId,
        tasks: [
          {
            id: "FIN-1",
            grade: "contract",
            kind: "review",
            title: "Delivery review seat 1",
            objective: "Audit delivery branch",
            role: "reviewer",
            isolation: "read-only",
            reviewScope: "delivery",
          },
          {
            id: "FIN-2",
            grade: "contract",
            kind: "review",
            title: "Delivery review seat 2",
            objective: "Independent tech-lead audit",
            role: "tech-lead",
            isolation: "read-only",
            reviewScope: "delivery",
          },
        ],
      },
      CAPTAIN_REF,
    );
    expect(addDual.isError, addDual.text).toBeFalsy();
    await rig.engine.advanceRun(rig.run.runId);

    const s1 = (await rig.store.loadSnapshot(rig.run.runId))!;
    const att1 = s1.tasks["FIN-1"]!.activeAttemptId!;
    const att2 = s1.tasks["FIN-2"]!.activeAttemptId!;
    const lease1 = s1.leases[att1]!;
    const lease2 = s1.leases[att2]!;

    // Verify write role tech-lead got read-only file fence during review lease
    const techLeadSpawn = rig.driver.calls.find(
      (c) => c.method === "spawnAgent" && c.spec.role === "tech-lead",
    );
    expect(techLeadSpawn?.method === "spawnAgent" ? techLeadSpawn.spec.effectivePermissions : undefined).toEqual({
      permissions: "read-only",
      allowBash: false,
    });

    // Seat 1 passes -> still blocked at 1/2
    const v1 = await routeMemberTool(
      rig.engine,
      "member_verdict",
      {
        runId: rig.run.runId,
        taskId: "FIN-1",
        attemptId: att1,
        verdict: "pass",
        summary: "Seat 1 passed",
        findings: [],
      },
      lease1.agentRef,
    );
    expect(v1.isError, v1.text).toBeFalsy();

    const blocked1 = await rig.engine.completeRun(rig.run.runId);
    expect(blocked1.ok).toBe(false);
    expect(blocked1.code).toBe("ERR_REVIEW_GATE_PENDING");

    // Duplicate vote from the exact same reviewer agentRef must NOT satisfy quorum=2
    const targetHead = s1.tasks["FIN-1"]!.reviewTargetHead!;
    await rig.store.withRunLock(rig.run.runId, async () => {
      const cur = (await rig.store.loadSnapshot(rig.run.runId))!;
      const now = rig.engine.now();
      await rig.engine.persistAndEmit(
        {
          ...cur,
          tasks: {
            ...cur.tasks,
            "FIN-DUP": {
              id: "FIN-DUP",
              grade: "contract",
              kind: "review",
              title: "Duplicate seat by same reviewer instance",
              objective: "Should be rejected by quorum distinct-member guard",
              role: "reviewer",
              isolation: "read-only",
              reviewScope: "delivery",
              reviewTargetHead: targetHead,
              inScope: [],
              outOfScope: [],
              acceptance: [],
              verifyCommands: [],
              dependsOn: [],
              status: "doing",
              activeAttemptId: "att-dup-same-member",
              leaseEpoch: lease1.leaseEpoch,
              contractRevision: 1,
              failureStreak: 0,
              repairRound: 0,
              maxRepairRounds: 2,
              planApprovalRequired: false,
              createdAt: now,
              updatedAt: now,
            },
          },
          leases: {
            ...cur.leases,
            "att-dup-same-member": {
              ...lease1,
              attemptId: "att-dup-same-member",
              taskId: "FIN-DUP",
              status: "active",
              endedAt: undefined,
            },
          },
          members: {
            ...cur.members,
            reviewer: {
              ...cur.members["reviewer"]!,
              state: "working",
              currentTaskId: "FIN-DUP",
              currentAttemptId: "att-dup-same-member",
            },
          },
        },
        [],
      );
    });

    const dupVerdict = await routeMemberTool(
      rig.engine,
      "member_verdict",
      {
        runId: rig.run.runId,
        taskId: "FIN-DUP",
        attemptId: "att-dup-same-member",
        verdict: "pass",
        summary: "Duplicate pass from same reviewer instance",
        findings: [],
      },
      lease1.agentRef,
    );
    expect(dupVerdict.isError).toBe(true);
    expect(resultData(dupVerdict).code).toBe("ERR_SELF_REVIEW_FORBIDDEN");

    // Cancel FIN-DUP so only valid tasks remain, then seat 2 (tech-lead) passes
    await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      { action: "cancel", runId: rig.run.runId, taskId: "FIN-DUP", reason: "duplicate" },
      CAPTAIN_REF,
    );

    const v2 = await routeMemberTool(
      rig.engine,
      "member_verdict",
      {
        runId: rig.run.runId,
        taskId: "FIN-2",
        attemptId: att2,
        verdict: "pass",
        summary: "Seat 2 passed",
        findings: [],
      },
      lease2.agentRef,
    );
    expect(v2.isError, v2.text).toBeFalsy();

    // Verify HEAD drift invalidates prior 2/2 passes on the old commit
    const origIntegrationSha = (
      await rig.git.run(rig.repoRoot, ["rev-parse", rig.run.integrationBranch])
    ).stdout.trim();
    await rig.git.run(rig.repoRoot, ["checkout", rig.run.integrationBranch]);
    await fs.writeFile(path.join(rig.repoRoot, "src", "drift.ts"), "export const d = 2;\n", "utf8");
    await rig.git.run(rig.repoRoot, ["add", "src/drift.ts"]);
    await rig.git.run(rig.repoRoot, ["commit", "-m", "drift after dual review"]);
    await rig.git.run(rig.repoRoot, ["checkout", "main"]);

    const driftedComplete = await rig.engine.completeRun(rig.run.runId);
    expect(driftedComplete.ok).toBe(false);
    expect(driftedComplete.code).toBe("ERR_REVIEW_GATE_PENDING");

    // Reset integration branch back to the reviewed HEAD -> 2/2 distinct passes succeed!
    await rig.git.run(rig.repoRoot, [
      "branch",
      "-f",
      rig.run.integrationBranch,
      origIntegrationSha,
    ]);
    const okComplete = await rig.engine.completeRun(rig.run.runId);
    expect(okComplete.ok, okComplete.message).toBe(true);
    expect(okComplete.state?.status).toBe("closed");
  });

  it("hot-updating ReviewPolicy quorum to 0 immediately releases blocked final review gate", async () => {
    const rig = await setupRig({ mode: "team" });

    // Blocked initially
    const blocked = await rig.engine.completeRun(rig.run.runId);
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe("ERR_REVIEW_GATE_PENDING");

    // Hot-update quorum to 0
    const hotUpdated = await rig.engine.setReviewPolicyFromUi(
      rig.run.runId,
      {
        l2: { finalReview: { quorum: 0, allowedRoles: ["reviewer"] } },
        l3: {
          sliceReview: { scope: "high-risk", quorum: 1, allowedRoles: ["reviewer", "tech-lead"] },
          finalReview: { quorum: 1, allowedRoles: ["reviewer", "tech-lead"] },
        },
      },
      "unblock stuck review",
    );
    expect(hotUpdated.ok).toBe(true);
    expect(hotUpdated.finalGateReleased).toBe(true);

    // Complete now succeeds immediately
    const unblocked = await rig.engine.completeRun(rig.run.runId);
    expect(unblocked.ok, unblocked.message).toBe(true);
    expect(unblocked.state?.status).toBe("closed");
  });
});
