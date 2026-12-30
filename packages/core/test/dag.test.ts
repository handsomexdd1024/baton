import { describe, expect, it } from "vitest";
import {
  REVIEW_QUORUM_TRAILING_WINDOW_MS,
  addTasksToRun,
  amendTaskInRun,
  applyReviewVerdict,
  completeLease,
  computeReadyTaskIds,
  findExpiredTrailingReviewQuorums,
  isFullRepoScope,
  issueLease,
  scopesConflictForSharedSoft,
  scopesOverlap,
  validateAcyclic,
} from "@baton/core";
import type { ReviewVerdict, VerificationEvidence } from "@baton/protocol";
import {
  DEV_A_REF,
  DEV_B_REF,
  makeMember,
  makeRunState,
  makeTaskInput,
  NOW,
  REVIEWER_REF,
} from "./fixtures.js";

function gitDiffEvidence(attemptId: string, treeHash: string): VerificationEvidence {
  return {
    kind: "git-diff",
    attemptId,
    baseCommit: "base-000",
    resultTreeHash: treeHash,
    actualChangedPaths: ["packages/core/src/a.ts"],
    outOfScopeViolations: [],
    commandsRun: [
      {
        command: "pnpm test",
        exitCode: 0,
        passed: true,
        durationMs: 42,
        stdoutTail: "ok",
        stderrTail: "",
      },
    ],
    allPassed: true,
    verifiedAt: NOW,
  };
}

describe("core/machine/dag", () => {
  it("validates acyclic graphs and rejects cycles via Kahn's algorithm", () => {
    const base = makeRunState();
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "T1", title: "Root", inScope: ["src/1.ts"] }),
        makeTaskInput({ id: "T2", title: "Child A", after: ["T1"], inScope: ["src/2.ts"] }),
        makeTaskInput({ id: "T3", title: "Child B", after: ["T1"], inScope: ["src/3.ts"] }),
        makeTaskInput({ id: "T4", title: "Join", after: ["T2", "T3"], inScope: ["src/4.ts"] }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const order = validateAcyclic(added.value.state.tasks);
    expect(order.ok).toBe(true);
    if (order.ok) {
      expect(order.value.indexOf("T1")).toBeLessThan(order.value.indexOf("T2"));
      expect(order.value.indexOf("T1")).toBeLessThan(order.value.indexOf("T3"));
      expect(order.value.indexOf("T2")).toBeLessThan(order.value.indexOf("T4"));
      expect(order.value.indexOf("T3")).toBeLessThan(order.value.indexOf("T4"));
    }

    // Mutate a copy to form a 3-node cycle T2 -> T3 -> T4 -> T2
    const cyclicTasks = {
      ...added.value.state.tasks,
      T2: { ...added.value.state.tasks["T2"]!, after: ["T4"] },
      T3: { ...added.value.state.tasks["T3"]!, after: ["T2"] },
      T4: { ...added.value.state.tasks["T4"]!, after: ["T3"] },
    };
    const cyc = validateAcyclic(cyclicTasks);
    expect(cyc.ok).toBe(false);
    if (!cyc.ok) {
      expect(cyc.error.code).toBe("ERR_DAG_CYCLE");
      const details = cyc.error.details as { cycle: string[]; remaining: string[] };
      expect(details.remaining.sort()).toEqual(["T2", "T3", "T4"]);
      expect(details.cycle.length).toBeGreaterThanOrEqual(4);
    }

    // Adding cyclic batch through addTasksToRun must also be rejected
    const batchCycle = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "A", title: "A", after: ["B"] }),
        makeTaskInput({ id: "B", title: "B", after: ["A"] }),
      ],
      NOW,
    );
    expect(batchCycle.ok).toBe(false);
    if (!batchCycle.ok) {
      expect(batchCycle.error.code).toBe("ERR_DAG_CYCLE");
    }
  });

  it("computes ready task IDs accurately across multi-dependency joins", () => {
    const base = makeRunState();
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "A", title: "A", inScope: ["src/a.ts"] }),
        makeTaskInput({ id: "B", title: "B", inScope: ["src/b.ts"] }),
        makeTaskInput({ id: "C", title: "C", after: ["A", "B"], inScope: ["src/c.ts"] }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    let state = added.value.state;
    expect(computeReadyTaskIds(state)).toEqual(["A", "B"]);
    expect(state.tasks["C"]?.status).toBe("pending");

    // Complete A only -> C remains pending
    const lA = issueLease(state, { taskId: "A", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: null, worktreePath: null, branchName: null }, NOW);
    expect(lA.ok).toBe(true);
    if (!lA.ok) return;
    const cA = completeLease(lA.value.state, "A", lA.value.lease.attemptId, null, "A done", NOW + 1);
    expect(cA.ok).toBe(true);
    if (!cA.ok) return;
    state = cA.value.state;
    expect(computeReadyTaskIds(state)).toEqual(["B"]);
    expect(state.tasks["C"]?.status).toBe("pending");

    // Complete B -> C becomes todo & ready
    const lB = issueLease(state, { taskId: "B", role: "engineer-2", agentRef: DEV_B_REF, baseCommit: null, worktreePath: null, branchName: null }, NOW + 2);
    expect(lB.ok).toBe(true);
    if (!lB.ok) return;
    const cB = completeLease(lB.value.state, "B", lB.value.lease.attemptId, null, "B done", NOW + 3);
    expect(cB.ok).toBe(true);
    if (!cB.ok) return;
    expect(computeReadyTaskIds(cB.value.state)).toEqual(["C"]);
    expect(cB.value.state.tasks["C"]?.status).toBe("todo");
  });

  it("blocks X-difficulty tasks without whyNotSplittable and warns on L-difficulty and parallel inScope overlaps", () => {
    const base = makeRunState();
    const rejected = addTasksToRun(
      base,
      [makeTaskInput({ id: "X1", title: "Too hard", difficulty: "X" })],
      NOW,
    );
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.error.code).toBe("ERR_CONTRACT_VIOLATION");
    }

    const rejectedBlank = addTasksToRun(
      base,
      [makeTaskInput({ id: "X2", title: "Blank reason", difficulty: "X", whyNotSplittable: "   " })],
      NOW,
    );
    expect(rejectedBlank.ok).toBe(false);
    if (!rejectedBlank.ok) {
      expect(rejectedBlank.error.code).toBe("ERR_CONTRACT_VIOLATION");
    }

    const warned = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "L1", title: "Large slice", difficulty: "L", inScope: ["packages/core/src/**"] }),
        makeTaskInput({ id: "M1", title: "Overlapping slice", difficulty: "M", inScope: ["packages/core/src/machine/dag.ts"] }),
        makeTaskInput({ id: "R1", title: "Read only", kind: "research", isolation: "read-only", inScope: ["packages/core/src/**"] }),
        makeTaskInput({
          id: "X3",
          title: "Valid X slice",
          difficulty: "X",
          whyNotSplittable: "Atomic epoch state invariants",
          inScope: ["packages/other/**"],
        }),
      ],
      NOW,
    );
    expect(warned.ok).toBe(true);
    if (!warned.ok) return;
    expect(warned.value.warnings.some((w) => w.includes("difficulty 'L'"))).toBe(true);
    expect(warned.value.warnings.some((w) => w.includes("L1") && w.includes("M1"))).toBe(true);
    expect(warned.value.warnings.some((w) => w.includes("R1"))).toBe(false);
  });

  it("increments contractRevision on amendTaskInRun and enforces cycle/active-lease rules", () => {
    const base = makeRunState();
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "T1", title: "Task 1", inScope: ["src/1.ts"] }),
        makeTaskInput({ id: "T2", title: "Task 2", after: ["T1"], inScope: ["src/2.ts"] }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    // Self-dependency rejected
    const selfDep = amendTaskInRun(added.value.state, { taskId: "T1", after: ["T1"] }, NOW + 1);
    expect(selfDep.ok).toBe(false);
    if (!selfDep.ok) expect(selfDep.error.code).toBe("ERR_DAG_CYCLE");

    // Reverse cycle T1 -> T2 -> T1 rejected
    const revDep = amendTaskInRun(added.value.state, { taskId: "T1", after: ["T2"] }, NOW + 1);
    expect(revDep.ok).toBe(false);
    if (!revDep.ok) expect(revDep.error.code).toBe("ERR_DAG_CYCLE");

    // Amend without active lease -> requiresRevoke is false, revision increments
    const amendIdle = amendTaskInRun(
      added.value.state,
      { taskId: "T1", inScope: ["src/1.ts", "src/1b.ts"] },
      NOW + 2,
    );
    expect(amendIdle.ok).toBe(true);
    if (!amendIdle.ok) return;
    expect(amendIdle.value.task.contractRevision).toBe(2);
    expect(amendIdle.value.requiresRevoke).toBe(false);
    expect(amendIdle.value.events[0]?.type).toBe("task.amended");

    // Issue active lease on T1 -> amending requires revoke and bumps revision again
    const leased = issueLease(
      amendIdle.value.state,
      { taskId: "T1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: null, worktreePath: null, branchName: null },
      NOW + 3,
    );
    expect(leased.ok).toBe(true);
    if (!leased.ok) return;

    const amendActive = amendTaskInRun(
      leased.value.state,
      { taskId: "T1", objective: "Narrowed objective" },
      NOW + 4,
    );
    expect(amendActive.ok).toBe(true);
    if (!amendActive.ok) return;
    expect(amendActive.value.task.contractRevision).toBe(3);
    expect(amendActive.value.requiresRevoke).toBe(true);
  });

  it("handles applyReviewVerdict pass, treeHash drift rejection, self-review rejection, and downstream unlock", () => {
    const base = makeRunState({
      members: {
        "engineer-1": makeMember("engineer-1", DEV_A_REF),
        "reviewer-1": makeMember("reviewer-1", REVIEWER_REF, { tier: "reviewer" }),
      },
    });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "T1", title: "Impl", inScope: ["src/a.ts"], maxRepairRounds: 2 }),
        makeTaskInput({
          id: "R1",
          kind: "review",
          title: "Review T1",
          role: "reviewer-1",
          after: ["T1"],
          reviewedTaskId: "T1",
          inScope: [],
          isolation: "read-only",
        }),
        makeTaskInput({
          id: "D1",
          title: "Downstream deploy",
          after: ["R1"],
          inScope: ["src/d.ts"],
        }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    // Complete T1 with git-diff evidence treeHash="tree-abc"
    const lT1 = issueLease(added.value.state, { taskId: "T1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: "base-000", worktreePath: "/wt/T1", branchName: "orch/T1" }, NOW + 1);
    expect(lT1.ok).toBe(true);
    if (!lT1.ok) return;
    const cT1 = completeLease(lT1.value.state, "T1", lT1.value.lease.attemptId, gitDiffEvidence(lT1.value.lease.attemptId, "tree-abc"), "impl done", NOW + 2);
    expect(cT1.ok).toBe(true);
    if (!cT1.ok) return;

    // Lease R1 to reviewer-1
    const lR1 = issueLease(cT1.value.state, { taskId: "R1", role: "reviewer-1", agentRef: REVIEWER_REF, baseCommit: "base-000", worktreePath: null, branchName: null }, NOW + 3);
    expect(lR1.ok).toBe(true);
    if (!lR1.ok) return;

    // Self-review must fail
    const selfReview: ReviewVerdict = {
      reviewerRef: DEV_A_REF,
      reviewerRole: "engineer-1",
      verdict: "pass",
      summary: "looks good to me",
      findings: [],
      verdictStartTreeHash: "tree-abc",
      decidedAt: NOW + 4,
    };
    const selfRes = applyReviewVerdict(lR1.value.state, "R1", selfReview, NOW + 4);
    expect(selfRes.ok).toBe(false);
    if (!selfRes.ok) expect(selfRes.error.code).toBe("ERR_SELF_REVIEW_FORBIDDEN");

    // Tampered treeHash must fail
    const driftVerdict: ReviewVerdict = {
      reviewerRef: REVIEWER_REF,
      reviewerRole: "reviewer-1",
      verdict: "pass",
      summary: "approved stale tree",
      findings: [],
      verdictStartTreeHash: "tree-TAMPERED",
      decidedAt: NOW + 4,
    };
    const driftRes = applyReviewVerdict(lR1.value.state, "R1", driftVerdict, NOW + 4);
    expect(driftRes.ok).toBe(false);
    if (!driftRes.ok) expect(driftRes.error.code).toBe("ERR_TREE_HASH_DRIFT");

    // Valid pass unlocks downstream D1
    const passVerdict: ReviewVerdict = {
      reviewerRef: REVIEWER_REF,
      reviewerRole: "reviewer-1",
      verdict: "pass",
      summary: "all checks pass",
      findings: [],
      verdictStartTreeHash: "tree-abc",
      decidedAt: NOW + 5,
    };
    const passRes = applyReviewVerdict(lR1.value.state, "R1", passVerdict, NOW + 5);
    expect(passRes.ok).toBe(true);
    if (!passRes.ok) return;
    expect(passRes.value.state.tasks["R1"]?.status).toBe("done");
    expect(passRes.value.state.tasks["D1"]?.status).toBe("todo");
    expect(passRes.value.state.members["reviewer-1"]?.state).toBe("idle");
  });

  it("auto-spawns T_repair + T_rereview, rewires downstream edges, and escalates when maxRepairRounds is exhausted", () => {
    const base = makeRunState({
      members: {
        "engineer-1": makeMember("engineer-1", DEV_A_REF),
        "reviewer-1": makeMember("reviewer-1", REVIEWER_REF, { tier: "reviewer" }),
      },
    });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "T1", title: "Impl", inScope: ["src/a.ts"], maxRepairRounds: 1 }),
        makeTaskInput({
          id: "R1",
          kind: "review",
          title: "Review T1",
          role: "reviewer-1",
          after: ["T1"],
          reviewedTaskId: "T1",
          inScope: [],
          isolation: "read-only",
        }),
        makeTaskInput({
          id: "D1",
          title: "Downstream task",
          after: ["R1"],
          inScope: ["src/d.ts"],
        }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const lT1 = issueLease(added.value.state, { taskId: "T1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: "base-000", worktreePath: "/wt/T1", branchName: "orch/T1" }, NOW + 1);
    expect(lT1.ok).toBe(true);
    if (!lT1.ok) return;
    const cT1 = completeLease(lT1.value.state, "T1", lT1.value.lease.attemptId, gitDiffEvidence(lT1.value.lease.attemptId, "tree-1"), "v1", NOW + 2);
    expect(cT1.ok).toBe(true);
    if (!cT1.ok) return;

    const rev1 = applyReviewVerdict(
      cT1.value.state,
      "R1",
      {
        reviewerRef: REVIEWER_REF,
        reviewerRole: "reviewer-1",
        verdict: "needs_revision",
        summary: "Missing null check",
        findings: [
          { id: "F1", severity: "high", file: "src/a.ts", line: 12, problem: "null deref", requiredFix: "guard null" },
        ],
        verdictStartTreeHash: "tree-1",
        decidedAt: NOW + 3,
      },
      NOW + 3,
    );
    expect(rev1.ok).toBe(true);
    if (!rev1.ok) return;
    const { spawnedRepairId, spawnedRereviewId } = rev1.value;
    expect(spawnedRepairId).toBe("T1-repair-r1");
    expect(spawnedRereviewId).toBe("T1-rereview-r1");
    expect(rev1.value.events.some((e) => e.type === "repair.spawned")).toBe(true);

    const stateAfterRev1 = rev1.value.state;
    expect(rev1.value.state.tasks[spawnedRepairId!]?.status).toBe("todo");
    expect(rev1.value.state.tasks[spawnedRepairId!]?.rootTaskId).toBe("T1");
    expect(stateAfterRev1.tasks[spawnedRepairId!]?.status).toBe("todo");
    expect(stateAfterRev1.tasks[spawnedRepairId!]?.after).toEqual(["R1"]);
    expect(stateAfterRev1.tasks[spawnedRereviewId!]?.status).toBe("pending");
    expect(stateAfterRev1.tasks[spawnedRereviewId!]?.after).toEqual([spawnedRepairId!]);
    // Downstream D1 is atomically rewired from R1 -> T1-rereview-r1
    expect(stateAfterRev1.tasks["D1"]?.after).toEqual([spawnedRereviewId!]);
    expect(stateAfterRev1.tasks["D1"]?.status).toBe("pending");
    expect(stateAfterRev1.tasks["T1"]?.repairRound).toBe(1);

    // Complete repair and fail re-review -> maxRepairRounds (1) exhausted -> escalated
    const lRep = issueLease(stateAfterRev1, { taskId: spawnedRepairId!, role: "engineer-1", agentRef: DEV_A_REF, baseCommit: "base-000", worktreePath: "/wt/rep", branchName: "orch/rep" }, NOW + 4);
    expect(lRep.ok).toBe(true);
    if (!lRep.ok) return;
    const cRep = completeLease(lRep.value.state, spawnedRepairId!, lRep.value.lease.attemptId, null, "repair v2", NOW + 5);
    expect(cRep.ok).toBe(true);
    if (!cRep.ok) return;

    const rev2 = applyReviewVerdict(
      cRep.value.state,
      spawnedRereviewId!,
      {
        reviewerRef: REVIEWER_REF,
        reviewerRole: "reviewer-1",
        verdict: "needs_revision",
        summary: "Still broken",
        findings: [
          { id: "F2", severity: "blocker", problem: "still fails", requiredFix: "redesign" },
        ],
        verdictStartTreeHash: "tree-1",
        decidedAt: NOW + 6,
      },
      NOW + 6,
    );
    expect(rev2.ok).toBe(true);
    if (!rev2.ok) return;
    expect(rev2.value.escalated).toBe(true);
    // F-B2: rereviewTask.reviewedTaskId now points to T1-repair-r1, so T1-repair-r1 is escalated.
    expect(rev2.value.state.tasks[spawnedRereviewId!]?.reviewedTaskId).toBe(spawnedRepairId);
    expect(rev2.value.state.tasks[spawnedRepairId!]?.status).toBe("escalated");
    expect(rev2.value.state.tasks["T1"]?.status).toBe("done");
    expect(rev2.value.events.some((e) => e.type === "task.escalated")).toBe(true);
  });

  it("escalates immediately on reject verdict", () => {
    const base = makeRunState();
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "T1", title: "Impl", inScope: ["src/a.ts"] }),
        makeTaskInput({
          id: "R1",
          kind: "review",
          title: "Review T1",
          role: "reviewer-1",
          after: ["T1"],
          reviewedTaskId: "T1",
          inScope: [],
          isolation: "read-only",
        }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const res = applyReviewVerdict(
      added.value.state,
      "R1",
      {
        reviewerRef: REVIEWER_REF,
        reviewerRole: "reviewer-1",
        verdict: "reject",
        summary: "violates architecture",
        findings: [{ id: "B1", severity: "blocker", problem: "wrong layer", requiredFix: "rewrite" }],
        verdictStartTreeHash: "none",
        decidedAt: NOW + 1,
      },
      NOW + 1,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.escalated).toBe(true);
    expect(res.value.state.tasks["T1"]?.status).toBe("escalated");
    expect(res.value.events.some((e) => e.type === "task.escalated")).toBe(true);
  });

  it("enforces L0/L1/L2/L3 tier limits and auto-escalation in addTasksToRun", () => {
    // L0 (none): rejects any task
    const l0Res = addTasksToRun(
      makeRunState({ mode: "none" }),
      [makeTaskInput({ id: "N1", grade: "light", kind: "research", title: "No tasks" })],
      NOW,
    );
    expect(l0Res.ok).toBe(false);
    if (!l0Res.ok) expect(l0Res.error.code).toBe("ERR_TIER_LIMIT");

    // L1 (delegation): forces shared-soft for write and read-only for read
    const l1Base = makeRunState({ mode: "delegation" });
    const l1Ok = addTasksToRun(
      l1Base,
      [
        makeTaskInput({ id: "R1", grade: "light", kind: "research", title: "Read 1", isolation: "shared-soft", inScope: [] }),
        makeTaskInput({ id: "R2", grade: "light", kind: "architecture", title: "Read 2", inScope: [] }),
        makeTaskInput({ id: "W1", grade: "light", kind: "implementation", title: "Write 1", isolation: "read-only", inScope: ["src/a.ts"] }),
      ],
      NOW,
    );
    expect(l1Ok.ok).toBe(true);
    if (!l1Ok.ok) return;
    expect(l1Ok.value.state.tasks["R1"]?.isolation).toBe("read-only");
    expect(l1Ok.value.state.tasks["R2"]?.isolation).toBe("read-only");
    expect(l1Ok.value.state.tasks["W1"]?.isolation).toBe("shared-soft");

    // L1: 4th active non-terminal task succeeds; 5th rejected with ERR_TIER_LIMIT
    const l1Fourth = addTasksToRun(
      l1Ok.value.state,
      [makeTaskInput({ id: "R3", grade: "light", kind: "research", title: "Read 3", inScope: [] })],
      NOW + 1,
    );
    expect(l1Fourth.ok).toBe(true);
    if (!l1Fourth.ok) return;
    const l1Fifth = addTasksToRun(
      l1Fourth.value.state,
      [makeTaskInput({ id: "R4", grade: "light", kind: "research", title: "Read 4", inScope: [] })],
      NOW + 2,
    );
    expect(l1Fifth.ok).toBe(false);
    if (!l1Fifth.ok) {
      expect(l1Fifth.error.code).toBe("ERR_TIER_LIMIT");
      expect(l1Fifth.error.details).toMatchObject({ limit: 4 });
    }

    // L1: 2nd concurrent write task rejected with ERR_TIER_LIMIT
    const l1SecondWrite = addTasksToRun(
      l1Base,
      [
        makeTaskInput({ id: "W1", grade: "light", kind: "implementation", title: "Write 1", inScope: ["src/a.ts"] }),
        makeTaskInput({ id: "W2", grade: "light", kind: "repair", title: "Write 2", inScope: ["src/b.ts"] }),
      ],
      NOW,
    );
    expect(l1SecondWrite.ok).toBe(false);
    if (!l1SecondWrite.ok) expect(l1SecondWrite.error.code).toBe("ERR_TIER_LIMIT");

    // L1: sequential write tasks (W2 after W1) are allowed
    const l1SeqWrite = addTasksToRun(
      l1Base,
      [
        makeTaskInput({ id: "W1", grade: "light", kind: "implementation", title: "Write 1", inScope: ["src/a.ts"] }),
        makeTaskInput({ id: "W2", grade: "light", kind: "repair", title: "Write 2", after: ["W1"], inScope: ["src/b.ts"] }),
      ],
      NOW,
    );
    expect(l1SeqWrite.ok).toBe(true);

    // L1: explicit worktree rejected recommending contract; review & contract grade rejected recommending team
    const l1Wt = addTasksToRun(
      l1Base,
      [makeTaskInput({ id: "BW", grade: "light", kind: "implementation", title: "WT", isolation: "worktree" })],
      NOW,
    );
    expect(l1Wt.ok).toBe(false);
    if (!l1Wt.ok) {
      expect(l1Wt.error.code).toBe("ERR_TIER_LIMIT");
      expect(l1Wt.error.details).toMatchObject({ recommendedMode: "contract" });
    }
    for (const bad of [
      makeTaskInput({ id: "BR", grade: "light", kind: "review", title: "Review", inScope: [] }),
      makeTaskInput({ id: "BC", grade: "contract", kind: "implementation", title: "Contract" }),
    ]) {
      const res = addTasksToRun(l1Base, [bad], NOW);
      expect(res.ok, bad.id).toBe(false);
      if (!res.ok) expect(res.error.code).toBe("ERR_TIER_LIMIT");
    }

    // L2 (team): explicit isolation:"worktree" rejected with ERR_TIER_LIMIT + recommendedMode:"contract"
    const l2ExplicitWt = addTasksToRun(
      makeRunState({ mode: "team" }),
      [makeTaskInput({ id: "L2WT", grade: "contract", kind: "implementation", title: "L2 WT", isolation: "worktree", inScope: ["src/wt.ts"] })],
      NOW,
    );
    expect(l2ExplicitWt.ok).toBe(false);
    if (!l2ExplicitWt.ok) {
      expect(l2ExplicitWt.error.code).toBe("ERR_TIER_LIMIT");
      expect(l2ExplicitWt.error.details).toMatchObject({ recommendedMode: "contract" });
    }

    // Dual-channel clamp: role template worktree defaults silently clamp to shared-soft in L1/L2
    const l1TemplateClamp = addTasksToRun(
      l1Base,
      [makeTaskInput({ id: "TC1", grade: "light", kind: "implementation", title: "Template L1", inScope: ["src/t1.ts"] })],
      NOW,
      { templateDefaultIsolation: { "engineer-1": "worktree" } },
    );
    expect(l1TemplateClamp.ok).toBe(true);
    if (l1TemplateClamp.ok) {
      expect(l1TemplateClamp.value.state.tasks["TC1"]?.isolation).toBe("shared-soft");
      expect(l1TemplateClamp.value.warnings.some((w) => w.includes("Clamped") && w.includes("shared-soft"))).toBe(true);
    }
    const l2TemplateClamp = addTasksToRun(
      makeRunState({ mode: "team" }),
      [makeTaskInput({ id: "TC2", grade: "contract", kind: "implementation", title: "Template L2", inScope: ["src/t2.ts"] })],
      NOW,
      { templateDefaultIsolation: "worktree" },
    );
    expect(l2TemplateClamp.ok).toBe(true);
    if (l2TemplateClamp.ok) {
      expect(l2TemplateClamp.value.state.tasks["TC2"]?.isolation).toBe("shared-soft");
      expect(l2TemplateClamp.value.warnings.some((w) => w.includes("Clamped") && w.includes("shared-soft"))).toBe(true);
    }

    // L2 (team): concurrent writers stay shared-soft (no error, no auto-escalation to worktree)
    const l2First = addTasksToRun(
      makeRunState({ mode: "team" }),
      [makeTaskInput({ id: "T1", grade: "contract", kind: "implementation", title: "First", inScope: ["src/a.ts"] })],
      NOW,
    );
    expect(l2First.ok).toBe(true);
    if (!l2First.ok) return;
    expect(l2First.value.state.tasks["T1"]?.isolation).toBe("shared-soft");

    const l2Seq = addTasksToRun(
      l2First.value.state,
      [makeTaskInput({ id: "TSEQ", grade: "contract", kind: "implementation", title: "Sequential", after: ["T1"], inScope: ["src/s.ts"] })],
      NOW + 1,
    );
    expect(l2Seq.ok).toBe(true);
    if (l2Seq.ok) {
      expect(l2Seq.value.state.tasks["TSEQ"]?.isolation).toBe("shared-soft");
    }

    const l2Concurrent = addTasksToRun(
      l2First.value.state,
      [
        makeTaskInput({ id: "T2", grade: "contract", kind: "implementation", title: "Second", inScope: ["src/b.ts"] }),
        makeTaskInput({ id: "T3", grade: "contract", kind: "repair", title: "Third", inScope: ["src/c.ts"] }),
        makeTaskInput({ id: "T4", grade: "contract", kind: "implementation", title: "Fourth queued", inScope: ["src/d.ts"] }),
      ],
      NOW + 2,
    );
    expect(l2Concurrent.ok).toBe(true);
    if (!l2Concurrent.ok) return;
    expect(l2Concurrent.value.state.tasks["T1"]?.isolation).toBe("shared-soft");
    expect(l2Concurrent.value.state.tasks["T2"]?.isolation).toBe("shared-soft");
    expect(l2Concurrent.value.state.tasks["T3"]?.isolation).toBe("shared-soft");
    expect(l2Concurrent.value.state.tasks["T4"]?.isolation).toBe("shared-soft");
    expect(l2Concurrent.value.warnings.some((w) => w.includes("worktree"))).toBe(false);

    // L3 (contract): phase-1 research/architecture/skeleton may be light;
    // phase-2 write tasks MUST be grade='contract' and forbid shared-soft.
    const l3Base = makeRunState({ mode: "contract" });
    const l3Phase1 = addTasksToRun(
      l3Base,
      [
        makeTaskInput({ id: "P1A", grade: "light", kind: "research", title: "Research", inScope: [] }),
        makeTaskInput({ id: "P1B", grade: "light", kind: "architecture", title: "Arch", inScope: [] }),
        makeTaskInput({ id: "P1C", grade: "light", kind: "skeleton", title: "Skeleton", inScope: ["src/skel.ts"] }),
      ],
      NOW,
    );
    expect(l3Phase1.ok).toBe(true);

    const l3LightWrite = addTasksToRun(
      l3Base,
      [makeTaskInput({ id: "BW1", grade: "light", kind: "implementation", title: "Light impl", inScope: ["src/a.ts"] })],
      NOW,
    );
    expect(l3LightWrite.ok).toBe(false);
    if (!l3LightWrite.ok) expect(l3LightWrite.error.code).toBe("ERR_TIER_LIMIT");

    const l3SoftWrite = addTasksToRun(
      l3Base,
      [makeTaskInput({ id: "BW2", grade: "contract", kind: "implementation", title: "Soft impl", isolation: "shared-soft", inScope: ["src/a.ts"] })],
      NOW,
    );
    expect(l3SoftWrite.ok).toBe(false);
    if (!l3SoftWrite.ok) expect(l3SoftWrite.error.code).toBe("ERR_TIER_LIMIT");
  });

  it("F-02 & F-08: enforces tier policies in amendTaskInRun and treats skeleton as a concurrent writer in L1/L2", () => {
    // L1: concurrent skeleton + implementation rejected
    const l1SkelImpl = addTasksToRun(
      makeRunState({ mode: "delegation" }),
      [
        makeTaskInput({ id: "SK1", grade: "light", kind: "skeleton", title: "Skel", inScope: ["src/skel.ts"] }),
        makeTaskInput({ id: "IM1", grade: "light", kind: "implementation", title: "Impl", inScope: ["src/impl.ts"] }),
      ],
      NOW,
    );
    expect(l1SkelImpl.ok).toBe(false);
    if (!l1SkelImpl.ok) expect(l1SkelImpl.error.code).toBe("ERR_TIER_LIMIT");

    // L1: amending W2.after = [] to remove dependency on W1 violates maxConcurrentWriters<=1
    const l1Seq = addTasksToRun(
      makeRunState({ mode: "delegation" }),
      [
        makeTaskInput({ id: "W1", grade: "light", kind: "implementation", title: "W1", inScope: ["src/a.ts"] }),
        makeTaskInput({ id: "W2", grade: "light", kind: "implementation", title: "W2", after: ["W1"], inScope: ["src/b.ts"] }),
      ],
      NOW,
    );
    expect(l1Seq.ok).toBe(true);
    if (!l1Seq.ok) return;
    const l1BadAmend = amendTaskInRun(l1Seq.value.state, { runId: l1Seq.value.state.runId, taskId: "W2", after: [] }, NOW + 1);
    expect(l1BadAmend.ok).toBe(false);
    if (!l1BadAmend.ok) expect(l1BadAmend.error.code).toBe("ERR_TIER_LIMIT");

    // L2: amending W2.after = [] keeps both writers in shared-soft (no auto-escalation to worktree)
    const l2Seq = addTasksToRun(
      makeRunState({ mode: "team" }),
      [
        makeTaskInput({ id: "SK1", grade: "light", kind: "skeleton", title: "Skel", inScope: ["src/skel.ts"] }),
        makeTaskInput({ id: "W2", grade: "light", kind: "implementation", title: "W2", after: ["SK1"], inScope: ["src/b.ts"] }),
      ],
      NOW,
    );
    expect(l2Seq.ok).toBe(true);
    if (!l2Seq.ok) return;
    expect(l2Seq.value.state.tasks["W2"]?.isolation).toBe("shared-soft");
    const l2Amend = amendTaskInRun(l2Seq.value.state, { runId: l2Seq.value.state.runId, taskId: "W2", after: [] }, NOW + 1);
    expect(l2Amend.ok).toBe(true);
    if (l2Amend.ok) {
      expect(l2Amend.value.task.isolation).toBe("shared-soft");
      expect(l2Amend.value.state.tasks["SK1"]?.isolation).toBe("shared-soft");
    }

    // L3: amending inScope = [] on a contract write task is rejected with ERR_CONTRACT_VIOLATION
    const l3Add = addTasksToRun(
      makeRunState({ mode: "contract" }),
      [makeTaskInput({ id: "C1", grade: "contract", kind: "implementation", title: "C1", inScope: ["src/c1.ts"] })],
      NOW,
    );
    expect(l3Add.ok).toBe(true);
    if (!l3Add.ok) return;
    const l3BadAmend = amendTaskInRun(l3Add.value.state, { runId: l3Add.value.state.runId, taskId: "C1", inScope: [] }, NOW + 1);
    expect(l3BadAmend.ok).toBe(false);
    if (!l3BadAmend.ok) expect(l3BadAmend.error.code).toBe("ERR_CONTRACT_VIOLATION");

    // R2-02: amending patch.after on an intermediate non-writer task (W1 -> R1 -> W2)
    // severs transitive dependency and must trigger L1 ERR_TIER_LIMIT or L2 auto-worktree escalation.
    const l1Chain = addTasksToRun(
      makeRunState({ mode: "delegation" }),
      [
        makeTaskInput({ id: "W1", grade: "light", kind: "implementation", title: "W1", inScope: ["src/a.ts"] }),
        makeTaskInput({ id: "R1", grade: "light", kind: "research", title: "R1", after: ["W1"], inScope: [] }),
        makeTaskInput({ id: "W2", grade: "light", kind: "implementation", title: "W2", after: ["R1"], inScope: ["src/b.ts"] }),
      ],
      NOW,
    );
    expect(l1Chain.ok).toBe(true);
    if (!l1Chain.ok) return;
    const l1Sever = amendTaskInRun(l1Chain.value.state, { runId: l1Chain.value.state.runId, taskId: "R1", after: [] }, NOW + 1);
    expect(l1Sever.ok).toBe(false);
    if (!l1Sever.ok) {
      expect(l1Sever.error.code).toBe("ERR_TIER_LIMIT");
      expect((l1Sever.error.details as { conflictingTaskIds: string[] }).conflictingTaskIds).toEqual(["W1", "W2"]);
    }

    const l2Chain = addTasksToRun(
      makeRunState({ mode: "team" }),
      [
        makeTaskInput({ id: "W1", grade: "light", kind: "implementation", title: "W1", inScope: ["src/a.ts"] }),
        makeTaskInput({ id: "R1", grade: "light", kind: "research", title: "R1", after: ["W1"], inScope: [] }),
        makeTaskInput({ id: "W2", grade: "light", kind: "implementation", title: "W2", after: ["R1"], inScope: ["src/b.ts"] }),
      ],
      NOW,
    );
    expect(l2Chain.ok).toBe(true);
    if (!l2Chain.ok) return;
    expect(l2Chain.value.state.tasks["W1"]?.isolation).toBe("shared-soft");
    expect(l2Chain.value.state.tasks["W2"]?.isolation).toBe("shared-soft");
    const l2Sever = amendTaskInRun(l2Chain.value.state, { runId: l2Chain.value.state.runId, taskId: "R1", after: [] }, NOW + 1);
    expect(l2Sever.ok).toBe(true);
    if (l2Sever.ok) {
      expect(l2Sever.value.state.tasks["W1"]?.isolation).toBe("shared-soft");
      expect(l2Sever.value.state.tasks["W2"]?.isolation).toBe("shared-soft");
      expect(l2Sever.value.events).toHaveLength(1);
      expect(l2Sever.value.events[0]).toMatchObject({ type: "task.amended", taskId: "R1" });
    }
  });

  it("exports scopesOverlap, isFullRepoScope, and scopesConflictForSharedSoft for shared-soft locking", () => {
    expect(isFullRepoScope([])).toBe(true);
    expect(isFullRepoScope(["   ", "./"])).toBe(true);
    expect(isFullRepoScope(["**"])).toBe(true);
    expect(isFullRepoScope(["."])).toBe(true);
    expect(isFullRepoScope(["*"])).toBe(true);
    expect(isFullRepoScope(["**/*"])).toBe(true);
    expect(isFullRepoScope(["/**"])).toBe(true);
    expect(isFullRepoScope(["/"])).toBe(true);
    expect(isFullRepoScope(["**/*.ts"])).toBe(true);
    expect(isFullRepoScope(["*.ts"])).toBe(true);
    expect(isFullRepoScope(["src/**", "*"])).toBe(true);
    expect(isFullRepoScope(["packages/core/src/**"])).toBe(false);
    expect(isFullRepoScope(["packages/core/src/index.ts"])).toBe(false);

    expect(scopesOverlap("packages/core/src", "packages/core/src/index.ts")).toBe(true);
    expect(scopesOverlap("packages/core/**", "packages/isolation/**")).toBe(false);
    expect(scopesOverlap(".", "packages/core/src/index.ts")).toBe(true);
    expect(scopesOverlap("*", "packages/core/src/index.ts")).toBe(true);

    expect(scopesConflictForSharedSoft(["packages/core/**"], ["packages/isolation/**"])).toBe(false);
    expect(scopesConflictForSharedSoft(["packages/core/**"], ["packages/core/src/machine/dag.ts"])).toBe(true);
    expect(scopesConflictForSharedSoft([], ["packages/core/src/index.ts"])).toBe(true);
    expect(scopesConflictForSharedSoft(["packages/core/**"], ["**"])).toBe(true);
  });

  it("B3: supports reviewQuorum=2 join barrier (pass+pass, duplicate reviewer rejected, pass+reject, pass+needs_revision, needs_revision+needs_revision dedup, 180s trailing timeout, rootTaskId propagation)", () => {
    const REV_2_REF = { hostId: "local", workspaceId: "ws-main", agentId: "ag-rev-2" };
    const base = makeRunState({
      mode: "contract",
      members: {
        "engineer-1": makeMember("engineer-1", DEV_A_REF),
        "reviewer-1": makeMember("reviewer-1", REVIEWER_REF, { tier: "reviewer" }),
        "reviewer-2": makeMember("reviewer-2", REV_2_REF, { tier: "reviewer" }),
      },
    });

    const setupDual = (taskOverrides?: Record<string, unknown>) => {
      const added = addTasksToRun(
        base,
        [
          makeTaskInput({
            id: "T1",
            title: "Core impl",
            inScope: ["src/core.ts"],
            reviewQuorum: 2,
            maxRepairRounds: 2,
            ...taskOverrides,
          }),
          makeTaskInput({
            id: "R1",
            kind: "review",
            title: "Review 1",
            role: "reviewer-1",
            after: ["T1"],
            reviewedTaskId: "T1",
            inScope: [],
            isolation: "read-only",
          }),
          makeTaskInput({
            id: "R2",
            kind: "review",
            title: "Review 2",
            role: "reviewer-2",
            after: ["T1"],
            reviewedTaskId: "T1",
            inScope: [],
            isolation: "read-only",
          }),
          makeTaskInput({
            id: "D1",
            title: "Downstream",
            after: ["R1", "R2"],
            inScope: ["src/down.ts"],
          }),
        ],
        NOW,
      );
      expect(added.ok).toBe(true);
      if (!added.ok) throw new Error("setup failed");
      const lT1 = issueLease(
        added.value.state,
        { taskId: "T1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: "b0", worktreePath: "/wt/T1", branchName: "orch/T1" },
        NOW + 1,
      );
      if (!lT1.ok) throw new Error("lease T1 failed");
      const cT1 = completeLease(
        lT1.value.state,
        "T1",
        lT1.value.lease.attemptId,
        gitDiffEvidence(lT1.value.lease.attemptId, "tree-q2"),
        "done",
        NOW + 2,
      );
      if (!cT1.ok) throw new Error("complete T1 failed");
      const lR1 = issueLease(
        cT1.value.state,
        { taskId: "R1", role: "reviewer-1", agentRef: REVIEWER_REF, baseCommit: "b0", worktreePath: null, branchName: null },
        NOW + 3,
      );
      if (!lR1.ok) throw new Error("lease R1 failed");
      const lR2 = issueLease(
        lR1.value.state,
        { taskId: "R2", role: "reviewer-2", agentRef: REV_2_REF, baseCommit: "b0", worktreePath: null, branchName: null },
        NOW + 4,
      );
      if (!lR2.ok) throw new Error("lease R2 failed");
      return lR2.value.state;
    };

    // 1. pass + pass unlocks downstream; 1/2 pass stays pending; duplicate reviewer rejected
    const sPass = setupDual();
    const r1Pass = applyReviewVerdict(
      sPass,
      "R1",
      {
        reviewerRef: REVIEWER_REF,
        reviewerRole: "reviewer-1",
        verdict: "pass",
        summary: "seat 1 pass",
        findings: [],
        verdictStartTreeHash: "tree-q2",
        submittedAt: NOW + 10,
      },
      NOW + 10,
    );
    expect(r1Pass.ok).toBe(true);
    if (!r1Pass.ok) return;
    expect(r1Pass.value.quorumStatus).toBe("pending");
    expect(r1Pass.value.effectiveQuorum).toBe(2);
    expect(r1Pass.value.state.tasks["D1"]?.status).toBe("pending");

    const dupRev = applyReviewVerdict(
      r1Pass.value.state,
      "R2",
      {
        reviewerRef: REVIEWER_REF,
        reviewerRole: "reviewer-1",
        verdict: "pass",
        summary: "same reviewer",
        findings: [],
        verdictStartTreeHash: "tree-q2",
        submittedAt: NOW + 11,
      },
      NOW + 11,
    );
    expect(dupRev.ok).toBe(false);
    if (!dupRev.ok) expect(dupRev.error.code).toBe("ERR_SELF_REVIEW_FORBIDDEN");

    const r2Pass = applyReviewVerdict(
      r1Pass.value.state,
      "R2",
      {
        reviewerRef: REV_2_REF,
        reviewerRole: "reviewer-2",
        verdict: "pass",
        summary: "seat 2 pass",
        findings: [],
        verdictStartTreeHash: "tree-q2",
        submittedAt: NOW + 12,
      },
      NOW + 12,
    );
    expect(r2Pass.ok).toBe(true);
    if (!r2Pass.ok) return;
    expect(r2Pass.value.quorumStatus).toBe("passed");
    expect(r2Pass.value.state.tasks["D1"]?.status).toBe("todo");

    // 2. reject immediately escalates and cancels in-flight sibling
    const sReject = setupDual();
    const rej = applyReviewVerdict(
      sReject,
      "R1",
      {
        reviewerRef: REVIEWER_REF,
        reviewerRole: "reviewer-1",
        verdict: "reject",
        summary: "critical design flaw",
        findings: [{ id: "B1", severity: "blocker", problem: "unsafe", requiredFix: "redesign" }],
        verdictStartTreeHash: "tree-q2",
        submittedAt: NOW + 10,
      },
      NOW + 10,
    );
    expect(rej.ok).toBe(true);
    if (!rej.ok) return;
    expect(rej.value.escalated).toBe(true);
    expect(rej.value.quorumStatus).toBe("rejected");
    expect(rej.value.cancelledSiblingReviewIds).toEqual(["R2"]);
    expect(rej.value.state.tasks["T1"]?.status).toBe("escalated");
    expect(rej.value.state.tasks["R2"]?.status).toBe("cancelled");
    expect(rej.value.state.tasks["R2"]?.activeAttemptId).toBeNull();
    expect(rej.value.state.members["reviewer-2"]?.state).toBe("idle");
    expect(rej.value.events.some((e) => e.type === "lease.revoked" && e.taskId === "R2")).toBe(true);

    // 3. needs_revision + needs_revision waits for sibling, merges & deduplicates findings, spawns 1 repair + 2 rereviews, preserves rootTaskId
    const sMerge = setupDual();
    const nr1 = applyReviewVerdict(
      sMerge,
      "R1",
      {
        reviewerRef: REVIEWER_REF,
        reviewerRole: "reviewer-1",
        verdict: "needs_revision",
        summary: "seat 1 found issues",
        findings: [
          { id: "F1", severity: "medium", file: "src/core.ts", line: 10, problem: "Missing null check", requiredFix: "guard null" },
          { id: "F2", severity: "low", file: "src/core.ts", line: 22, problem: "Unused var", requiredFix: "remove" },
        ],
        verdictStartTreeHash: "tree-q2",
        submittedAt: NOW + 10,
      },
      NOW + 10,
    );
    expect(nr1.ok).toBe(true);
    if (!nr1.ok) return;
    expect(nr1.value.quorumStatus).toBe("awaiting_sibling");
    expect(nr1.value.spawnedRepairId).toBeUndefined();
    expect(nr1.value.trailingTimeoutAt).toBe(NOW + 10 + REVIEW_QUORUM_TRAILING_WINDOW_MS);
    expect(nr1.value.state.tasks["R2"]?.status).toBe("doing");
    expect(nr1.value.state.tasks["T1"]?.repairRound).toBe(0);

    const nr2 = applyReviewVerdict(
      nr1.value.state,
      "R2",
      {
        reviewerRef: REV_2_REF,
        reviewerRole: "reviewer-2",
        verdict: "needs_revision",
        summary: "seat 2 found overlapping issue",
        findings: [
          { id: "S2-1", severity: "high", file: "src/core.ts", line: 10, problem: "missing  null check", requiredFix: "guard null strictly" },
          { id: "S2-2", severity: "blocker", file: "src/auth.ts", line: 5, problem: "Auth bypass", requiredFix: "check token" },
        ],
        verdictStartTreeHash: "tree-q2",
        submittedAt: NOW + 20,
      },
      NOW + 20,
    );
    expect(nr2.ok).toBe(true);
    if (!nr2.ok) return;
    expect(nr2.value.quorumStatus).toBe("needs_revision");
    expect(nr2.value.spawnedRepairId).toBe("T1-repair-r1");
    expect(nr2.value.spawnedRereviewIds).toEqual(["T1-rereview-r1-1", "T1-rereview-r1-2"]);
    expect(nr2.value.mergedFindings).toHaveLength(3);
    // Deduplicated finding keeps higher severity ("high" > "medium") and sorts blocker first
    expect(nr2.value.mergedFindings![0]!.severity).toBe("blocker");
    expect(nr2.value.mergedFindings![1]!.severity).toBe("high");
    expect(nr2.value.mergedFindings![2]!.severity).toBe("low");
    const repTask = nr2.value.state.tasks["T1-repair-r1"]!;
    expect(repTask.rootTaskId).toBe("T1");
    expect(repTask.reviewQuorum).toBe(2);
    expect(repTask.after).toEqual(["R1", "R2"]);
    expect(nr2.value.state.tasks["T1"]?.repairRound).toBe(1);
    expect(nr2.value.state.tasks["T1-rereview-r1-1"]?.role).not.toBe(
      nr2.value.state.tasks["T1-rereview-r1-2"]?.role,
    );
    // Downstream rewired to wait on both rereviews
    expect(nr2.value.state.tasks["D1"]?.after).toEqual(["T1-rereview-r1-1", "T1-rereview-r1-2"]);
    expect(nr2.value.state.tasks["D1"]?.status).toBe("pending");

    // 4. 180s trailing timeout detection & forceFinalizeTrailing
    expect(findExpiredTrailingReviewQuorums(nr1.value.state, NOW + 10 + 179_999)).toEqual([]);
    const expired = findExpiredTrailingReviewQuorums(nr1.value.state, NOW + 10 + REVIEW_QUORUM_TRAILING_WINDOW_MS);
    expect(expired).toHaveLength(1);
    expect(expired[0]).toMatchObject({
      reviewedTaskId: "T1",
      triggerReviewTaskId: "R1",
      inFlightSiblingIds: ["R2"],
    });
    const forced = applyReviewVerdict(
      nr1.value.state,
      "R1",
      nr1.value.state.tasks["R1"]!.verdict!,
      NOW + 10 + REVIEW_QUORUM_TRAILING_WINDOW_MS,
      { forceFinalizeTrailing: true },
    );
    expect(forced.ok).toBe(true);
    if (!forced.ok) return;
    expect(forced.value.quorumStatus).toBe("needs_revision");
    expect(forced.value.cancelledSiblingReviewIds).toEqual(["R2"]);
    expect(forced.value.spawnedRepairId).toBe("T1-repair-r1");
    expect(forced.value.spawnedRereviewIds).toEqual(["T1-rereview-r1-1", "T1-rereview-r1-2"]);
    expect(forced.value.state.tasks["R2"]?.status).toBe("cancelled");
    expect(forced.value.state.members["reviewer-2"]?.state).toBe("idle");
    // No duplicate review.verdict emitted on forced trailing finalization
    expect(forced.value.events.some((e) => e.type === "review.verdict")).toBe(false);
    expect(forced.value.events.some((e) => e.type === "repair.spawned")).toBe(true);
    // Re-running detector after finalization returns empty
    expect(findExpiredTrailingReviewQuorums(forced.value.state, NOW + 300_000)).toEqual([]);
  });

  it("B3-R1: handles orphaned awaiting_sibling, manual repairRound inheritance, alreadyRepaired guard, retired author/reviewer replacement, delivery pruning, role self-review, and 3rd-seat pass cancellation", () => {
    const REV_2_REF = { hostId: "local", workspaceId: "ws-main", agentId: "ag-rev-2" };
    const REV_3_REF = { hostId: "local", workspaceId: "ws-main", agentId: "ag-rev-3" };

    // B3-L1: whitespace-only rootTaskId rejected by addTasksToRun
    const wsRootBase = makeRunState({
      mode: "contract",
      members: { "engineer-1": makeMember("engineer-1", DEV_A_REF) },
    });
    const badRoot = addTasksToRun(
      wsRootBase,
      [makeTaskInput({ id: "T-BAD", title: "Bad root", inScope: ["a.ts"], rootTaskId: "   " })],
      NOW,
    );
    expect(badRoot.ok).toBe(false);
    if (!badRoot.ok) expect(badRoot.error.code).toBe("ERR_CONTRACT_VIOLATION");

    // Setup dual-review with 3 reviewers & stale pendingDelivery on reviewer-2
    const base = makeRunState({
      mode: "contract",
      members: {
        "engineer-1": makeMember("engineer-1", DEV_A_REF, { tier: "dev" }),
        "engineer-2": makeMember("engineer-2", DEV_B_REF, { tier: "dev" }),
        "reviewer-1": makeMember("reviewer-1", REVIEWER_REF, { tier: "reviewer" }),
        "reviewer-2": makeMember("reviewer-2", REV_2_REF, { tier: "reviewer" }),
        "reviewer-3": makeMember("reviewer-3", REV_3_REF, { tier: "reviewer" }),
      },
    });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "T1", title: "Core", inScope: ["src/core.ts"], reviewQuorum: 2, maxRepairRounds: 2 }),
        makeTaskInput({ id: "R1", kind: "review", title: "R1", role: "reviewer-1", after: ["T1"], reviewedTaskId: "T1", inScope: [], isolation: "read-only" }),
        makeTaskInput({ id: "R2", kind: "review", title: "R2", role: "reviewer-2", after: ["T1"], reviewedTaskId: "T1", inScope: [], isolation: "read-only" }),
        makeTaskInput({ id: "R3", kind: "review", title: "R3", role: "reviewer-3", after: ["T1"], reviewedTaskId: "T1", inScope: [], isolation: "read-only" }),
        makeTaskInput({ id: "D1", title: "Downstream", after: ["R1", "R2"], inScope: ["src/down.ts"] }),
      ],
      NOW,
    );
    if (!added.ok) throw new Error(added.error.message);
    const lT1 = issueLease(added.value.state, { taskId: "T1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: "b0", worktreePath: "/wt/T1", branchName: "orch/T1" }, NOW + 1);
    if (!lT1.ok) throw new Error(lT1.error.message);
    const cT1 = completeLease(lT1.value.state, "T1", lT1.value.lease.attemptId, gitDiffEvidence(lT1.value.lease.attemptId, "tree-r1"), "done", NOW + 2);
    if (!cT1.ok) throw new Error(cT1.error.message);
    const lR1 = issueLease(cT1.value.state, { taskId: "R1", role: "reviewer-1", agentRef: REVIEWER_REF, baseCommit: "b0", worktreePath: null, branchName: null }, NOW + 3);
    if (!lR1.ok) throw new Error(lR1.error.message);
    const lR2 = issueLease(lR1.value.state, { taskId: "R2", role: "reviewer-2", agentRef: REV_2_REF, baseCommit: "b0", worktreePath: null, branchName: null }, NOW + 4);
    if (!lR2.ok) throw new Error(lR2.error.message);
    const lR3 = issueLease(lR2.value.state, { taskId: "R3", role: "reviewer-3", agentRef: REV_3_REF, baseCommit: "b0", worktreePath: null, branchName: null }, NOW + 5);
    if (!lR3.ok) throw new Error(lR3.error.message);
    const attR2 = lR2.value.lease.attemptId;

    // B3-M1: role-based author self-review rejected even with different agentRef
    const selfRole = applyReviewVerdict(
      lR3.value.state,
      "R1",
      {
        reviewerRef: REVIEWER_REF,
        reviewerRole: "engineer-1",
        verdict: "pass",
        summary: "self role",
        findings: [],
        verdictStartTreeHash: "tree-r1",
        submittedAt: NOW + 6,
      },
      NOW + 6,
    );
    expect(selfRole.ok).toBe(false);
    if (!selfRole.ok) expect(selfRole.error.code).toBe("ERR_SELF_REVIEW_FORBIDDEN");

    // B3-H2 + B3-M1: 3-seat pass cancels R3 & prunes stale pendingDeliveries on reviewer-3
    const withDelivery = {
      ...lR3.value.state,
      members: {
        ...lR3.value.state.members,
        "reviewer-3": {
          ...lR3.value.state.members["reviewer-3"]!,
          pendingDeliveries: [
            {
              id: "del-r3",
              taskId: "R3",
              attemptId: lR3.value.lease.attemptId,
              kind: "task_assign" as const,
              text: "old",
              dedupKey: "dk-r3",
              attempts: 1,
              createdAt: NOW + 5,
              nextRetryAt: NOW + 10,
              expiresAt: NOW + 600_000,
              lastError: null,
            },
          ],
        },
      },
    };
    const p1 = applyReviewVerdict(
      withDelivery,
      "R1",
      { reviewerRef: REVIEWER_REF, reviewerRole: "reviewer-1", verdict: "pass", summary: "ok1", findings: [], verdictStartTreeHash: "tree-r1", submittedAt: NOW + 10 },
      NOW + 10,
    );
    expect(p1.ok).toBe(true);
    if (!p1.ok) return;
    expect(p1.value.quorumStatus).toBe("pending");
    const p2 = applyReviewVerdict(
      p1.value.state,
      "R2",
      { reviewerRef: REV_2_REF, reviewerRole: "reviewer-2", verdict: "pass", summary: "ok2", findings: [], verdictStartTreeHash: "tree-r1", submittedAt: NOW + 11 },
      NOW + 11,
    );
    expect(p2.ok).toBe(true);
    if (!p2.ok) return;
    expect(p2.value.quorumStatus).toBe("passed");
    expect(p2.value.cancelledSiblingReviewIds).toEqual(["R3"]);
    expect(p2.value.state.tasks["R3"]?.status).toBe("cancelled");
    expect(p2.value.state.members["reviewer-3"]?.pendingDeliveries).toEqual([]);

    // Late R3 verdict cannot mutate already-passed task
    const lateR3 = applyReviewVerdict(
      p2.value.state,
      "R3",
      { reviewerRef: REV_3_REF, reviewerRole: "reviewer-3", verdict: "reject", summary: "late reject", findings: [], verdictStartTreeHash: "tree-r1", submittedAt: NOW + 12 },
      NOW + 12,
    );
    expect(lateR3.ok).toBe(false);

    // B3-H3: orphaned awaiting_sibling when R2 is cancelled and R3 is escalated
    const nr1 = applyReviewVerdict(
      lR3.value.state,
      "R1",
      {
        reviewerRef: REVIEWER_REF,
        reviewerRole: "reviewer-1",
        verdict: "needs_revision",
        summary: "fix bug",
        findings: [{ id: "F1", severity: "high", file: "src/core.ts", line: 1, problem: "bug", requiredFix: "fix" }],
        verdictStartTreeHash: "tree-r1",
        submittedAt: NOW + 10,
      },
      NOW + 10,
    );
    if (!nr1.ok) throw new Error(nr1.error.message);
    const orphanedState = {
      ...nr1.value.state,
      tasks: {
        ...nr1.value.state.tasks,
        R2: { ...nr1.value.state.tasks["R2"]!, status: "cancelled" as const, activeAttemptId: null },
        R3: { ...nr1.value.state.tasks["R3"]!, status: "escalated" as const, activeAttemptId: null },
      },
      leases: {
        ...nr1.value.state.leases,
        [attR2]: { ...nr1.value.state.leases[attR2]!, status: "revoked" as const },
      },
    };
    const orphaned = findExpiredTrailingReviewQuorums(orphanedState, NOW + 11);
    expect(orphaned).toHaveLength(1);
    expect(orphaned[0]).toMatchObject({
      reviewedTaskId: "T1",
      triggerReviewTaskId: "R1",
      inFlightSiblingIds: [],
      deadlineAt: NOW + 10,
    });
    const finalizedOrphan = applyReviewVerdict(
      orphanedState,
      "R1",
      orphanedState.tasks["R1"]!.verdict!,
      NOW + 11,
      { forceFinalizeTrailing: true },
    );
    expect(finalizedOrphan.ok).toBe(true);
    if (!finalizedOrphan.ok) return;
    // Dead R2 removed from downstream D1.after
    expect(finalizedOrphan.value.state.tasks["D1"]?.after).toEqual([
      "T1-rereview-r1-1",
      "T1-rereview-r1-2",
    ]);

    // B3-H5: manual review added for T1-repair-r1 inherits repairRound=1
    const manualAdd = addTasksToRun(
      finalizedOrphan.value.state,
      [
        makeTaskInput({
          id: "R-MANUAL",
          kind: "review",
          title: "Manual replacement review",
          role: "reviewer-3",
          after: ["T1-repair-r1"],
          reviewedTaskId: "T1-repair-r1",
          inScope: [],
          isolation: "read-only",
        }),
      ],
      NOW + 20,
    );
    expect(manualAdd.ok).toBe(true);
    if (!manualAdd.ok) return;
    expect(manualAdd.value.state.tasks["R-MANUAL"]?.repairRound).toBe(1);

    // B3-H5: duplicate repair blocked by alreadyRepaired guard even with mismatched repairRound=0 legacy review
    const legacyMismatch = {
      ...finalizedOrphan.value.state,
      tasks: {
        ...finalizedOrphan.value.state.tasks,
        "R-LEGACY": {
          ...finalizedOrphan.value.state.tasks["R1"]!,
          id: "R-LEGACY",
          repairRound: 0,
          status: "todo" as const,
          activeAttemptId: null,
          verdict: null,
        },
      },
    };
    const dupRepair = applyReviewVerdict(
      legacyMismatch,
      "R-LEGACY",
      {
        reviewerRef: REV_3_REF,
        reviewerRole: "reviewer-3",
        verdict: "needs_revision",
        summary: "dup",
        findings: [],
        verdictStartTreeHash: "tree-r1",
        submittedAt: NOW + 30,
      },
      NOW + 30,
    );
    expect(dupRepair.ok).toBe(false);
    if (!dupRepair.ok) expect(dupRepair.error.code).toBe("ERR_INVALID_STATE");

    // B3-H6: retired author falls back to engineer-2 and retired reviewer-1 is replaced (neither assigned to rereviews)
    const retiredState = {
      ...nr1.value.state,
      members: {
        ...nr1.value.state.members,
        "engineer-1": { ...nr1.value.state.members["engineer-1"]!, state: "retired" as const },
        "reviewer-1": { ...nr1.value.state.members["reviewer-1"]!, state: "retired" as const },
      },
      tasks: {
        ...nr1.value.state.tasks,
        R3: { ...nr1.value.state.tasks["R3"]!, status: "cancelled" as const, activeAttemptId: null },
      },
    };
    const retiredFinal = applyReviewVerdict(
      retiredState,
      "R2",
      {
        reviewerRef: REV_2_REF,
        reviewerRole: "reviewer-2",
        verdict: "pass",
        summary: "ok",
        findings: [],
        verdictStartTreeHash: "tree-r1",
        submittedAt: NOW + 40,
      },
      NOW + 40,
    );
    expect(retiredFinal.ok).toBe(true);
    if (!retiredFinal.ok) return;
    expect(retiredFinal.value.state.tasks["T1-repair-r1"]?.role).toBe("engineer-2");
    const rr1Role = retiredFinal.value.state.tasks["T1-rereview-r1-1"]?.role;
    const rr2Role = retiredFinal.value.state.tasks["T1-rereview-r1-2"]?.role;
    expect(rr1Role).not.toBe("engineer-2");
    expect(rr2Role).not.toBe("engineer-2");
    expect(rr1Role).not.toBe("reviewer-1");
    expect(rr2Role).not.toBe("reviewer-1");
    expect(rr1Role).not.toBe(rr2Role);
    expect(new Set([rr1Role, rr2Role])).toEqual(new Set(["reviewer-2", "reviewer-3"]));
  });

  it("B3-R2-M2: rewrites downstream after when 2/2 pass cancels a 3rd in-flight sibling review", () => {
    const REV_2_REF = { hostId: "local", workspaceId: "ws-main", agentId: "ag-rev-2" };
    const REV_3_REF = { hostId: "local", workspaceId: "ws-main", agentId: "ag-rev-3" };
    const base = makeRunState({
      mode: "contract",
      members: {
        "engineer-1": makeMember("engineer-1", DEV_A_REF, { tier: "dev" }),
        "reviewer-1": makeMember("reviewer-1", REVIEWER_REF, { tier: "reviewer" }),
        "reviewer-2": makeMember("reviewer-2", REV_2_REF, { tier: "reviewer" }),
        "reviewer-3": makeMember("reviewer-3", REV_3_REF, { tier: "reviewer" }),
      },
    });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "T1", title: "Core", inScope: ["src/core.ts"], reviewQuorum: 2 }),
        makeTaskInput({ id: "OTHER", title: "Unfinished", inScope: ["src/other.ts"] }),
        makeTaskInput({ id: "R1", kind: "review", title: "R1", role: "reviewer-1", after: ["T1"], reviewedTaskId: "T1", inScope: [], isolation: "read-only" }),
        makeTaskInput({ id: "R2", kind: "review", title: "R2", role: "reviewer-2", after: ["T1"], reviewedTaskId: "T1", inScope: [], isolation: "read-only" }),
        makeTaskInput({ id: "R3", kind: "review", title: "R3", role: "reviewer-3", after: ["T1"], reviewedTaskId: "T1", inScope: [], isolation: "read-only" }),
        makeTaskInput({ id: "D-ALL", title: "After all 3", after: ["R1", "R2", "R3"], inScope: ["src/d1.ts"] }),
        makeTaskInput({ id: "D-R3", title: "After R3 only", after: ["R3"], inScope: ["src/d2.ts"] }),
        makeTaskInput({ id: "D-MIX", title: "After R3 and OTHER", after: ["R3", "OTHER"], inScope: ["src/d3.ts"] }),
      ],
      NOW,
    );
    if (!added.ok) throw new Error(added.error.message);

    const lT1 = issueLease(
      added.value.state,
      { taskId: "T1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: "b0", worktreePath: null, branchName: null },
      NOW + 1,
    );
    if (!lT1.ok) throw new Error(lT1.error.message);
    const cT1 = completeLease(
      lT1.value.state,
      "T1",
      lT1.value.lease.attemptId,
      gitDiffEvidence(lT1.value.lease.attemptId, "tree-m2"),
      "done",
      NOW + 2,
    );
    if (!cT1.ok) throw new Error(cT1.error.message);
    const lR1 = issueLease(
      cT1.value.state,
      { taskId: "R1", role: "reviewer-1", agentRef: REVIEWER_REF, baseCommit: "b0", worktreePath: null, branchName: null },
      NOW + 3,
    );
    if (!lR1.ok) throw new Error(lR1.error.message);
    const lR2 = issueLease(
      lR1.value.state,
      { taskId: "R2", role: "reviewer-2", agentRef: REV_2_REF, baseCommit: "b0", worktreePath: null, branchName: null },
      NOW + 4,
    );
    if (!lR2.ok) throw new Error(lR2.error.message);
    const lR3 = issueLease(
      lR2.value.state,
      { taskId: "R3", role: "reviewer-3", agentRef: REV_3_REF, baseCommit: "b0", worktreePath: null, branchName: null },
      NOW + 5,
    );
    if (!lR3.ok) throw new Error(lR3.error.message);

    const p1 = applyReviewVerdict(
      lR3.value.state,
      "R1",
      {
        reviewerRef: REVIEWER_REF,
        reviewerRole: "reviewer-1",
        verdict: "pass",
        summary: "ok 1",
        findings: [],
        verdictStartTreeHash: "tree-m2",
        submittedAt: NOW + 10,
      },
      NOW + 10,
    );
    expect(p1.ok).toBe(true);
    if (!p1.ok) return;
    expect(p1.value.quorumStatus).toBe("pending");

    const p2 = applyReviewVerdict(
      p1.value.state,
      "R2",
      {
        reviewerRef: REV_2_REF,
        reviewerRole: "reviewer-2",
        verdict: "pass",
        summary: "ok 2",
        findings: [],
        verdictStartTreeHash: "tree-m2",
        submittedAt: NOW + 20,
      },
      NOW + 20,
    );
    expect(p2.ok).toBe(true);
    if (!p2.ok) return;
    expect(p2.value.quorumStatus).toBe("passed");
    expect(p2.value.cancelledSiblingReviewIds).toEqual(["R3"]);
    expect(p2.value.state.tasks["R3"]?.status).toBe("cancelled");
    expect(p2.value.state.tasks["D-ALL"]?.after).toEqual(["R1", "R2"]);
    expect(p2.value.state.tasks["D-ALL"]?.status).toBe("todo");
    expect(p2.value.state.tasks["D-R3"]?.after).toEqual(["R1", "R2"]);
    expect(p2.value.state.tasks["D-R3"]?.status).toBe("todo");
    expect(p2.value.state.tasks["D-MIX"]?.after).toEqual(["R1", "R2", "OTHER"]);
    expect(p2.value.state.tasks["D-MIX"]?.status).toBe("pending");
  });

  it("B3-R2-L1: rejects applyReviewVerdict on non-finalizing done, escalated, and failed review tasks", () => {
    const REV_2_REF = { hostId: "local", workspaceId: "ws-main", agentId: "ag-rev-2" };
    const base = makeRunState({
      mode: "contract",
      members: {
        "engineer-1": makeMember("engineer-1", DEV_A_REF, { tier: "dev" }),
        "reviewer-1": makeMember("reviewer-1", REVIEWER_REF, { tier: "reviewer" }),
        "reviewer-2": makeMember("reviewer-2", REV_2_REF, { tier: "reviewer" }),
      },
    });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "T1", title: "Core", inScope: ["src/core.ts"], reviewQuorum: 2 }),
        makeTaskInput({ id: "R1", kind: "review", title: "R1", role: "reviewer-1", after: ["T1"], reviewedTaskId: "T1", inScope: [], isolation: "read-only" }),
        makeTaskInput({ id: "R2", kind: "review", title: "R2", role: "reviewer-2", after: ["T1"], reviewedTaskId: "T1", inScope: [], isolation: "read-only" }),
      ],
      NOW,
    );
    if (!added.ok) throw new Error(added.error.message);
    const lT1 = issueLease(
      added.value.state,
      { taskId: "T1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: "b0", worktreePath: null, branchName: null },
      NOW + 1,
    );
    if (!lT1.ok) throw new Error(lT1.error.message);
    const cT1 = completeLease(
      lT1.value.state,
      "T1",
      lT1.value.lease.attemptId,
      gitDiffEvidence(lT1.value.lease.attemptId, "tree-l1"),
      "done",
      NOW + 2,
    );
    if (!cT1.ok) throw new Error(cT1.error.message);
    const lR1 = issueLease(
      cT1.value.state,
      { taskId: "R1", role: "reviewer-1", agentRef: REVIEWER_REF, baseCommit: "b0", worktreePath: null, branchName: null },
      NOW + 3,
    );
    if (!lR1.ok) throw new Error(lR1.error.message);

    const p1 = applyReviewVerdict(
      lR1.value.state,
      "R1",
      {
        reviewerRef: REVIEWER_REF,
        reviewerRole: "reviewer-1",
        verdict: "needs_revision",
        summary: "initial",
        findings: [],
        verdictStartTreeHash: "tree-l1",
        submittedAt: NOW + 10,
      },
      NOW + 10,
    );
    expect(p1.ok).toBe(true);
    if (!p1.ok) return;

    // Non-finalizing resubmit on already-done R1 must fail with ERR_INVALID_STATE
    const dupDone = applyReviewVerdict(
      p1.value.state,
      "R1",
      {
        reviewerRef: REVIEWER_REF,
        reviewerRole: "reviewer-1",
        verdict: "pass",
        summary: "overwrite attempt",
        findings: [],
        verdictStartTreeHash: "tree-l1",
        submittedAt: NOW + 15,
      },
      NOW + 15,
    );
    expect(dupDone.ok).toBe(false);
    if (!dupDone.ok) expect(dupDone.error.code).toBe("ERR_INVALID_STATE");

    // Failed and escalated R2 must also fail with ERR_INVALID_STATE
    for (const status of ["failed", "escalated"] as const) {
      const termState = {
        ...p1.value.state,
        tasks: {
          ...p1.value.state.tasks,
          R2: { ...p1.value.state.tasks["R2"]!, status },
        },
      };
      const res = applyReviewVerdict(
        termState,
        "R2",
        {
          reviewerRef: REV_2_REF,
          reviewerRole: "reviewer-2",
          verdict: "pass",
          summary: "late",
          findings: [],
          verdictStartTreeHash: "tree-l1",
          submittedAt: NOW + 20,
        },
        NOW + 20,
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe("ERR_INVALID_STATE");
    }
  });

  it("B3-R3-L1: rejects applyReviewVerdict when reviewed task is cancelled", () => {
    const base = makeRunState({
      mode: "contract",
      members: {
        "engineer-1": makeMember("engineer-1", DEV_A_REF, { tier: "dev" }),
        "reviewer-1": makeMember("reviewer-1", REVIEWER_REF, { tier: "reviewer" }),
      },
    });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "T1", title: "Core", inScope: ["src/core.ts"], reviewQuorum: 1 }),
        makeTaskInput({ id: "R1", kind: "review", title: "R1", role: "reviewer-1", after: ["T1"], reviewedTaskId: "T1", inScope: [], isolation: "read-only" }),
      ],
      NOW,
    );
    if (!added.ok) throw new Error(added.error.message);
    const lT1 = issueLease(
      added.value.state,
      { taskId: "T1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: "b0", worktreePath: null, branchName: null },
      NOW + 1,
    );
    if (!lT1.ok) throw new Error(lT1.error.message);
    const cT1 = completeLease(
      lT1.value.state,
      "T1",
      lT1.value.lease.attemptId,
      gitDiffEvidence(lT1.value.lease.attemptId, "tree-r3-l1"),
      "done",
      NOW + 2,
    );
    if (!cT1.ok) throw new Error(cT1.error.message);
    const lR1 = issueLease(
      cT1.value.state,
      { taskId: "R1", role: "reviewer-1", agentRef: REVIEWER_REF, baseCommit: "b0", worktreePath: null, branchName: null },
      NOW + 3,
    );
    if (!lR1.ok) throw new Error(lR1.error.message);

    const cancelledState = {
      ...lR1.value.state,
      tasks: {
        ...lR1.value.state.tasks,
        T1: {
          ...lR1.value.state.tasks["T1"]!,
          status: "cancelled" as const,
          activeAttemptId: null,
        },
      },
    };
    const res = applyReviewVerdict(
      cancelledState,
      "R1",
      {
        reviewerRef: REVIEWER_REF,
        reviewerRole: "reviewer-1",
        verdict: "pass",
        summary: "late verdict on cancelled task",
        findings: [],
        verdictStartTreeHash: "tree-r3-l1",
        submittedAt: NOW + 10,
      },
      NOW + 10,
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("ERR_INVALID_STATE");
      expect(res.error.message).toContain("already cancelled");
    }
  });
});
