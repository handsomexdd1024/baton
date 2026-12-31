import { describe, expect, it } from "vitest";
import {
  DEFAULT_STANDARD_TEAM,
  buildDefaultReviewPolicy,
  computeReviewGateCapacity,
  resolveEffectiveReviewPolicy,
  validateReviewPolicyForTopology,
  type RunState,
  type TaskContract,
} from "@baton/protocol";
import {
  finalizeNonTerminalLeases,
  hasIndependentReviewPass,
  isRoleAllowedForReview,
  resolveAllowedReviewRoles,
  resolveEffectiveReviewQuorum,
} from "../src/index.js";

function makeMinimalRun(overrides: Partial<RunState> = {}): RunState {
  const now = 1_700_000_000_000;
  return {
    runId: "run-policy-unit",
    bootId: "boot-1",
    repoRoot: "/tmp/repo",
    baseBranch: "main",
    integrationBranch: "orch/run-policy-unit/integration",
    teamName: "standard-team",
    customDisplayName: false,
    teamTopology: DEFAULT_STANDARD_TEAM,
    mode: "contract",
    modeLocked: true,
    enabledRoles: ["researcher", "tech-lead", "engineer", "debugger", "reviewer"],
    runBaseDirty: false,
    gate: "auto",
    mergeStrategy: "rebase",
    status: "active",
    language: "en",
    captainRef: { hostId: "local", workspaceId: "ws-1", agentId: "cap-1" },
    brief: {
      title: "Policy test",
      goal: "Test review policy",
      acceptance: ["ok"],
      confirmed: true,
    },
    budget: { maxDurationMs: 3_600_000, maxTotalAttempts: 100 },
    integrationSmokeCommands: [],
    tasks: {},
    leases: {},
    members: {},
    mergeQueue: [],
    approvals: {},
    commSeq: 0,
    captainWakePaused: false,
    captainOutbox: [],
    captainDedupKeys: [],
    sharedNotes: {},
    eventSeq: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeTask(overrides: Partial<TaskContract> = {}): TaskContract {
  const now = 1_700_000_000_000;
  return {
    id: "T1",
    grade: "contract",
    kind: "implementation",
    title: "Implement feature",
    objective: "Write code",
    role: "engineer",
    difficulty: "M",
    isolation: "worktree",
    inScope: ["src/a.ts"],
    outOfScope: [],
    acceptance: ["works"],
    verifyCommands: [],
    dependsOn: [],
    status: "done",
    activeAttemptId: null,
    contractRevision: 1,
    failureStreak: 0,
    repairRound: 0,
    maxRepairRounds: 2,
    planApprovalRequired: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("ReviewPolicy protocol helpers & core machine", () => {
  it("buildDefaultReviewPolicy selects reviewer/specialist/tech-lead present in topology and excludes researcher", () => {
    const policy = buildDefaultReviewPolicy(DEFAULT_STANDARD_TEAM.roles);
    expect(policy.l2.finalReview).toEqual({
      quorum: 1,
      allowedRoles: ["reviewer", "specialist", "tech-lead"],
    });
    expect(policy.l3.sliceReview).toEqual({
      scope: "high-risk",
      quorum: 1,
      allowedRoles: ["reviewer", "specialist", "tech-lead"],
    });
    expect(policy.l3.finalReview).toEqual({
      quorum: 1,
      allowedRoles: ["reviewer", "specialist", "tech-lead"],
    });
    expect(policy.l2.finalReview.allowedRoles).not.toContain("researcher");
  });

  it("validateReviewPolicyForTopology rejects empty allowedRoles when quorum > 0 and checks quorum=2 capacity", () => {
    const emptyAllowed = {
      l2: { finalReview: { quorum: 1 as const, allowedRoles: [] } },
      l3: {
        sliceReview: { scope: "off" as const, quorum: 1 as const, allowedRoles: [] },
        finalReview: { quorum: 0 as const, allowedRoles: [] },
      },
    };
    const emptyIssues = validateReviewPolicyForTopology(
      emptyAllowed,
      DEFAULT_STANDARD_TEAM,
    );
    expect(emptyIssues.some((i) => i.code === "allowed_roles_empty" && i.gate === "l2.finalReview")).toBe(true);
    // quorum: 0 and scope: "off" are allowed to have empty allowedRoles
    expect(emptyIssues.some((i) => i.gate === "l3.sliceReview")).toBe(false);
    expect(emptyIssues.some((i) => i.gate === "l3.finalReview")).toBe(false);

    // In DEFAULT_STANDARD_TEAM, only reviewer is enabled in team(L2) mode (capacity = 1),
    // whereas reviewer + tech-lead are enabled in contract(L3) mode (capacity = 2).
    expect(
      computeReviewGateCapacity(
        ["reviewer", "specialist", "tech-lead"],
        DEFAULT_STANDARD_TEAM.roles,
        "team",
      ),
    ).toBe(1);
    expect(
      computeReviewGateCapacity(
        ["reviewer", "specialist", "tech-lead"],
        DEFAULT_STANDARD_TEAM.roles,
        "contract",
      ),
    ).toBe(2);

    const dualPolicy = {
      l2: { finalReview: { quorum: 2 as const, allowedRoles: ["reviewer", "tech-lead"] } },
      l3: {
        sliceReview: { scope: "high-risk" as const, quorum: 2 as const, allowedRoles: ["reviewer", "tech-lead"] },
        finalReview: { quorum: 2 as const, allowedRoles: ["reviewer", "tech-lead"] },
      },
    };
    const capIssues = validateReviewPolicyForTopology(dualPolicy, DEFAULT_STANDARD_TEAM);
    expect(capIssues.some((i) => i.code === "insufficient_capacity" && i.gate === "l2.finalReview")).toBe(true);
    expect(capIssues.some((i) => i.gate === "l3.finalReview")).toBe(false);
  });

  it("resolveEffectiveReviewQuorum honors L3 sliceReview.scope off / high-risk / all", () => {
    const mediumTask = makeTask({ difficulty: "M", riskGate: false });
    const highRiskTask = makeTask({ difficulty: "L", riskGate: true });

    const offPolicy = resolveEffectiveReviewPolicy(
      {
        l2: { finalReview: { quorum: 1, allowedRoles: ["reviewer"] } },
        l3: {
          sliceReview: { scope: "off", quorum: 1, allowedRoles: ["reviewer"] },
          finalReview: { quorum: 1, allowedRoles: ["reviewer"] },
        },
      },
      DEFAULT_STANDARD_TEAM.roles,
    );
    expect(resolveEffectiveReviewQuorum("contract", mediumTask, undefined, offPolicy)).toBe(0);
    expect(resolveEffectiveReviewQuorum("contract", highRiskTask, undefined, offPolicy)).toBe(0);

    const highRiskPolicy = {
      ...offPolicy,
      l3: {
        ...offPolicy.l3,
        sliceReview: { scope: "high-risk" as const, quorum: 2 as const, allowedRoles: ["reviewer", "tech-lead"] },
      },
    };
    expect(resolveEffectiveReviewQuorum("contract", mediumTask, undefined, highRiskPolicy)).toBe(0);
    expect(resolveEffectiveReviewQuorum("contract", highRiskTask, undefined, highRiskPolicy)).toBe(2);

    const allPolicy = {
      ...offPolicy,
      l3: {
        ...offPolicy.l3,
        sliceReview: { scope: "all" as const, quorum: 1 as const, allowedRoles: ["reviewer"] },
      },
    };
    expect(resolveEffectiveReviewQuorum("contract", mediumTask, undefined, allPolicy)).toBe(1);
    expect(resolveEffectiveReviewQuorum("contract", highRiskTask, undefined, allPolicy)).toBe(1);
  });

  it("hasIndependentReviewPass enforces allowedRoles from active ReviewPolicy", () => {
    const impl = makeTask({
      id: "T1",
      difficulty: "L",
      resultTreeHash: "tree-abc",
      authorRole: "engineer",
      authorAgentRef: { hostId: "local", workspaceId: "ws-1", agentId: "ag-eng" },
      activeAttemptId: null,
    });
    const revByResearcher = makeTask({
      id: "R1",
      kind: "review",
      role: "researcher",
      reviewedTaskId: "T1",
      status: "done",
      verdict: {
        verdict: "pass",
        summary: "ok",
        findings: [],
        reviewerRole: "researcher",
        reviewerRef: { hostId: "local", workspaceId: "ws-1", agentId: "ag-res" },
        submittedAt: 1_700_000_001_000,
        verdictStartTreeHash: "tree-abc",
      },
    });
    const defaultRun = makeMinimalRun({
      tasks: { T1: impl, R1: revByResearcher },
    });
    expect(isRoleAllowedForReview(defaultRun, "researcher", "task")).toBe(false);
    expect(hasIndependentReviewPass(defaultRun, impl)).toBe(false);

    const allowedRun = makeMinimalRun({
      reviewPolicy: {
        l2: { finalReview: { quorum: 1, allowedRoles: ["reviewer", "researcher"] } },
        l3: {
          sliceReview: { scope: "high-risk", quorum: 1, allowedRoles: ["reviewer", "researcher"] },
          finalReview: { quorum: 1, allowedRoles: ["reviewer", "researcher"] },
        },
      },
      tasks: { T1: impl, R1: revByResearcher },
    });
    expect(resolveAllowedReviewRoles(allowedRun, "task")).toContain("researcher");
    expect(hasIndependentReviewPass(allowedRun, impl)).toBe(true);
  });

  it("finalizeNonTerminalLeases increments leaseEpoch when target is revoked", () => {
    const now = 1_700_000_000_000;
    const state = makeMinimalRun({
      tasks: {
        T1: makeTask({ status: "doing", activeAttemptId: "att-1" }),
      },
      leases: {
        "att-1": {
          attemptId: "att-1",
          taskId: "T1",
          role: "engineer",
          agentRef: { hostId: "local", workspaceId: "ws-1", agentId: "ag-eng" },
          leaseEpoch: 3,
          status: "active",
          isolation: "worktree",
          workDir: "/tmp/wt",
          claimedAt: now,
          lastHeartbeatAt: now,
          expiresAt: now + 60_000,
        },
      },
    });

    const finalized = finalizeNonTerminalLeases(state, {
      target: "revoked",
      reason: "force_close",
      now: now + 1000,
      retireMembers: true,
    });
    expect(finalized.state.leases["att-1"]?.status).toBe("revoked");
    expect(finalized.state.leases["att-1"]?.leaseEpoch).toBe(4);
    expect(finalized.events.some((e) => e.type === "lease.revoked" && e.leaseEpoch === 4)).toBe(true);
  });
});
