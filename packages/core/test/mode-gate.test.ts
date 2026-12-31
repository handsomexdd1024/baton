import { describe, expect, it } from "vitest";
import {
  MODE_POLICY_TABLE,
  addTasksToRun,
  checkBudgetGuard,
  confirmBriefAndKickoff,
  hasIndependentReviewPass,
  inspectModeTransitionBlockers,
  issueLease,
  promoteTaskToContract,
  requestApproval,
  resolveApproval,
  resolveDefaultIsolation,
  resolveEffectiveReviewQuorum,
  setRunGate,
  submitRunBrief,
  summarizeTierPolicy,
  transitionRunMode,
} from "@baton/core";
import {
  ReviewVerdictSchema,
  VerificationEvidenceSchema,
  type RunMode,
  type RunState,
} from "@baton/protocol";
import { DEV_A_REF, makeRunState, makeTaskInput, NOW } from "./fixtures.js";

describe("core/machine/mode", () => {
  it("treats mode as launch-time immutable and only allows same-mode no-ops", () => {
    const modes: RunMode[] = ["none", "delegation", "team", "contract"];
    for (const from of modes) {
      for (const to of modes) {
        const current = makeRunState({ mode: from });
        const res = transitionRunMode(current, to, NOW + 1);
        if (from === to) {
          expect(res.ok).toBe(true);
          if (res.ok) {
            expect(res.value.state).toBe(current);
            expect(res.value.events).toHaveLength(0);
          }
        } else {
          expect(res.ok).toBe(false);
          if (!res.ok) {
            expect(res.error.code).toBe("ERR_INVALID_STATE");
            expect(res.error.details).toMatchObject({ from, to, reason: "mode_immutable" });
          }
          expect(current.mode).toBe(from);
        }
      }
    }

    const closed = transitionRunMode(makeRunState({ status: "closed" }), "team", NOW + 2);
    expect(closed.ok).toBe(false);
    if (!closed.ok) expect(closed.error.code).toBe("ERR_INVALID_STATE");
  });

  it("rejects in-place task promotion without mutating the original contract", () => {
    const base = makeRunState({ mode: "team" });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({
          id: "L1",
          grade: "light",
          kind: "implementation",
          title: "Quick fix",
          inScope: [],
          verifyCommands: [],
          acceptance: [],
          isolation: "shared-soft",
        }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const rejected = promoteTaskToContract(
      added.value.state,
      {
        runId: added.value.state.runId,
        taskId: "L1",
        inScope: ["packages/core/src/fix.ts"],
        verifyCommands: ["pnpm test"],
        acceptance: ["bug fixed"],
      },
      NOW + 1,
    );
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.error.code).toBe("ERR_INVALID_STATE");
      expect(rejected.error.details).toMatchObject({ reason: "task_promotion_disabled" });
    }
    expect(added.value.state.tasks.L1?.grade).toBe("light");
    expect(added.value.state.tasks.L1?.contractRevision).toBe(1);
    expect(added.value.state.tasks.L1?.inScope).toEqual([]);
  });

  it("resolves all 5 isolation strategy branches accurately", () => {
    // read-only
    expect(resolveDefaultIsolation("contract", "research")).toBe("read-only");
    expect(resolveDefaultIsolation("team", "review")).toBe("read-only");
    expect(resolveDefaultIsolation("none", "architecture", "exusiai")).toBe("read-only");

    // shared-soft: L0 (none), L1 (delegation), and single-writer L2 (team) keep soft
    expect(resolveDefaultIsolation("none", "implementation")).toBe("shared-soft");
    expect(resolveDefaultIsolation("none", "repair")).toBe("shared-soft");
    expect(resolveDefaultIsolation("none", "integration")).toBe("shared-soft");
    expect(resolveDefaultIsolation("delegation", "skeleton")).toBe("shared-soft");
    expect(resolveDefaultIsolation("delegation", "verification")).toBe("shared-soft");
    expect(resolveDefaultIsolation("delegation", "repair", "local")).toBe("shared-soft");
    expect(resolveDefaultIsolation("delegation", "implementation", "LOCAL")).toBe("shared-soft");
    expect(resolveDefaultIsolation("delegation", "integration")).toBe("shared-soft");
    expect(resolveDefaultIsolation("team", "skeleton")).toBe("shared-soft");
    expect(resolveDefaultIsolation("team", "custom")).toBe("shared-soft");
    expect(resolveDefaultIsolation("team", "implementation")).toBe("shared-soft");
    expect(resolveDefaultIsolation("team", "implementation", "local", false, 1)).toBe("shared-soft");

    // worktree: L3 (contract) defaults; L2 (team) no longer auto-escalates concurrent writers
    expect(resolveDefaultIsolation("contract", "implementation")).toBe("worktree");
    expect(resolveDefaultIsolation("contract", "skeleton")).toBe("worktree");
    expect(resolveDefaultIsolation("team", "implementation", undefined, false, 2)).toBe("shared-soft");
    expect(resolveDefaultIsolation("team", "repair", "local", false, 3)).toBe("shared-soft");
    expect(resolveDefaultIsolation("team", "integration", undefined, false, 2)).toBe("shared-soft");

    // template default clamping: worktree clamps to shared-soft when !policy.allowWorktree
    expect(
      resolveDefaultIsolation("delegation", "implementation", "local", false, undefined, "worktree"),
    ).toBe("shared-soft");
    expect(
      resolveDefaultIsolation("team", "implementation", "local", false, undefined, "worktree"),
    ).toBe("shared-soft");
    expect(
      resolveDefaultIsolation("none", "implementation", "local", false, undefined, "worktree"),
    ).toBe("shared-soft");
    expect(
      resolveDefaultIsolation("contract", "implementation", "local", false, undefined, "worktree"),
    ).toBe("worktree");
    expect(
      resolveDefaultIsolation("contract", "implementation", "local", false, undefined, "shared-soft"),
    ).toBe("worktree");
    expect(
      resolveDefaultIsolation("team", "research", "local", false, undefined, "worktree"),
    ).toBe("read-only");
    expect(
      resolveDefaultIsolation("team", "implementation", "exusiai", true, undefined, "worktree"),
    ).toBe("remote-git");
    expect(
      resolveDefaultIsolation("team", "verification", "exusiai", true, undefined, "worktree"),
    ).toBe("remote-env");

    // remote-env (GUI / verification / custom on remote host)
    expect(resolveDefaultIsolation("contract", "verification", "exusiai")).toBe("remote-env");
    expect(resolveDefaultIsolation("team", "custom", "exusiai")).toBe("remote-env");
    expect(resolveDefaultIsolation("contract", "verification", undefined, true)).toBe("remote-env");

    // remote-git (code edits on remote host)
    expect(resolveDefaultIsolation("contract", "implementation", "exusiai")).toBe("remote-git");
    expect(resolveDefaultIsolation("delegation", "repair", "win-box")).toBe("remote-git");
    expect(resolveDefaultIsolation("none", "implementation", undefined, true)).toBe("remote-git");
    expect(resolveDefaultIsolation("team", "repair", "local", true)).toBe("remote-git");
    expect(resolveDefaultIsolation("contract", "integration", true)).toBe("remote-git");
    // hostIsRemote defaults to false when omitted
    expect(resolveDefaultIsolation("team", "implementation", "local", false)).toBe("shared-soft");
  });

  it("exposes MODE_POLICY_TABLE and summarizeTierPolicy for L0-L3", () => {
    expect(MODE_POLICY_TABLE.none.tier).toBe("L0");
    expect(MODE_POLICY_TABLE.none.maxActiveTasks).toBe(0);
    expect(MODE_POLICY_TABLE.delegation).toMatchObject({
      tier: "L1",
      lockedGate: "auto",
      skipBriefAndKickoff: true,
      maxActiveTasks: 4,
      maxConcurrentWriters: 1,
      allowWorktree: false,
      allowSharedNotes: true,
      allowReviewTasks: false,
      allowMergeQueue: false,
    });
    expect(MODE_POLICY_TABLE.team).toMatchObject({
      tier: "L2",
      maxConcurrentWriters: 3,
      allowedWriteIsolations: ["shared-soft", "remote-env", "remote-git"],
      autoEscalateConcurrentWritersToWorktree: false,
      allowWorktree: false,
      allowSharedNotes: true,
      allowReviewTasks: true,
      allowMergeQueue: false,
      requireIndependentReviewForMerge: false,
    });
    expect(MODE_POLICY_TABLE.contract).toMatchObject({
      tier: "L3",
      phase2WriteGrade: "contract",
      allowWorktree: true,
      allowSharedNotes: true,
      allowReviewTasks: true,
      allowMergeQueue: true,
      requireIndependentReviewForMerge: true,
      requireTwoPhasePlanning: true,
    });
    expect(summarizeTierPolicy("delegation")).toEqual({
      tier: "L1",
      mode: "delegation",
      skipBriefAndKickoff: true,
      maxActiveTasks: 4,
      maxConcurrentWriters: 1,
      allowWorktree: false,
      allowSharedNotes: true,
      allowReviewTasks: false,
      allowMergeQueue: false,
      requireIndependentReviewForMerge: false,
      allowedWriteIsolations: ["shared-soft"],
    });
    expect(summarizeTierPolicy("team")).toEqual({
      tier: "L2",
      mode: "team",
      skipBriefAndKickoff: false,
      maxActiveTasks: null,
      maxConcurrentWriters: 3,
      allowWorktree: false,
      allowSharedNotes: true,
      allowReviewTasks: true,
      allowMergeQueue: false,
      requireIndependentReviewForMerge: false,
      allowedWriteIsolations: ["shared-soft", "remote-env", "remote-git"],
    });
  });

  it("keeps legacy blockers inspectable without enabling cross-mode transitions", () => {
    const l1 = makeRunState({ mode: "delegation" });
    const l1Added = addTasksToRun(
      l1,
      [makeTaskInput({ id: "W1", grade: "light", kind: "implementation", title: "Soft write" })],
      NOW,
    );
    expect(l1Added.ok).toBe(true);
    if (!l1Added.ok) return;
    const l1Leased = issueLease(
      l1Added.value.state,
      {
        taskId: "W1",
        role: "engineer-1",
        agentRef: DEV_A_REF,
        baseCommit: "abc",
        worktreePath: "/repo",
        branchName: null,
      },
      NOW + 1,
    );
    expect(l1Leased.ok).toBe(true);
    if (!l1Leased.ok) return;

    const blockers = inspectModeTransitionBlockers(l1Leased.value.state, "contract");
    expect(blockers.sharedSoftWriteLeases).toEqual([l1Leased.value.lease.attemptId]);

    const changed = transitionRunMode(l1Leased.value.state, "contract", NOW + 2);
    expect(changed.ok).toBe(false);
    if (!changed.ok) {
      expect(changed.error.details).toMatchObject({
        from: "delegation",
        to: "contract",
        reason: "mode_immutable",
      });
    }
    const same = transitionRunMode(l1Leased.value.state, "delegation", NOW + 3);
    expect(same.ok).toBe(true);
    if (same.ok) expect(same.value.events).toEqual([]);
  });

});

describe("core/machine/gate", () => {
  it("blocks confirmBriefAndKickoff without a substantive post-brief user reply under brief-confirm", () => {
    const draft = makeRunState({ status: "draft", gate: "brief-confirm" });

    // No brief submitted yet
    const noBrief = confirmBriefAndKickoff(draft, { recentUserMessages: [] }, NOW);
    expect(noBrief.ok).toBe(false);
    if (!noBrief.ok) expect(noBrief.error.code).toBe("ERR_BRIEF_UNCONFIRMED");

    const submitted = submitRunBrief(
      draft,
      {
        title: "Build Orchestrator",
        goal: "Ship V1 monorepo",
        acceptance: ["All unit tests pass"],
        risks: [],
      },
      NOW + 100,
    );
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    expect(submitted.value.state.status).toBe("awaiting_brief");

    // Only pre-brief messages exist
    const staleMsg = confirmBriefAndKickoff(
      submitted.value.state,
      { recentUserMessages: [{ text: "proceed", at: NOW + 50 }] },
      NOW + 200,
    );
    expect(staleMsg.ok).toBe(false);
    if (!staleMsg.ok) expect(staleMsg.error.code).toBe("ERR_BRIEF_UNCONFIRMED");

    // Quote-only restatement must be blocked
    const quoteOnly = confirmBriefAndKickoff(
      submitted.value.state,
      {
        userConfirmation: "> Build Orchestrator\n> Ship V1 monorepo",
        recentUserMessages: [{ text: "> Build Orchestrator\n> Ship V1 monorepo", at: NOW + 150 }],
      },
      NOW + 200,
    );
    expect(quoteOnly.ok).toBe(false);
    if (!quoteOnly.ok) expect(quoteOnly.error.code).toBe("ERR_BRIEF_UNCONFIRMED");

    // Fabricated userConfirmation not matching real reply must be blocked
    const mismatch = confirmBriefAndKickoff(
      submitted.value.state,
      {
        userConfirmation: "yes start everything",
        recentUserMessages: [{ text: "Wait, change scope first", at: NOW + 150 }],
      },
      NOW + 200,
    );
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.error.code).toBe("ERR_BRIEF_UNCONFIRMED");

    // Real matching reply succeeds and transitions to active
    const okKickoff = confirmBriefAndKickoff(
      submitted.value.state,
      {
        userConfirmation: "确认启动",
        recentUserMessages: [{ text: "好的，确认启动！", at: NOW + 150 }],
      },
      NOW + 200,
    );
    expect(okKickoff.ok).toBe(true);
    if (!okKickoff.ok) return;
    expect(okKickoff.value.state.status).toBe("active");
    expect(okKickoff.value.state.brief?.confirmedAt).toBe(NOW + 200);
    expect(okKickoff.value.events.map((e) => e.type)).toEqual([
      "brief.confirmed",
      "run.state_changed",
    ]);
  });

  it("allows kickoff without user reply under auto and risk-gate modes", () => {
    for (const gate of ["auto", "risk-gate"] as const) {
      const draft = makeRunState({ status: "draft", gate });
      const submitted = submitRunBrief(
        draft,
        { title: "Auto run", goal: "Run automatically", acceptance: ["green"], risks: [] },
        NOW,
      );
      expect(submitted.ok).toBe(true);
      if (!submitted.ok) return;
      const kicked = confirmBriefAndKickoff(
        submitted.value.state,
        { recentUserMessages: [] },
        NOW + 1,
      );
      expect(kicked.ok).toBe(true);
      if (!kicked.ok) return;
      expect(kicked.value.state.status).toBe("active");
      expect(kicked.value.state.brief?.userConfirmation).toBe("auto-kickoff");
    }
  });

  it("skips RunBrief and kickoff checks automatically in L1 (delegation)", () => {
    const draft = makeRunState({ mode: "delegation", status: "draft", gate: "brief-confirm" });
    const kicked = confirmBriefAndKickoff(draft, { recentUserMessages: [] }, NOW);
    expect(kicked.ok).toBe(true);
    if (!kicked.ok) return;
    expect(kicked.value.state.status).toBe("active");

    // Calling submitRunBrief on an active L1 run never reverts it to awaiting_brief
    const brief = submitRunBrief(
      kicked.value.state,
      { title: "Skip brief", goal: "Direct run", acceptance: ["done"], risks: [] },
      NOW + 1,
    );
    expect(brief.ok).toBe(true);
    if (!brief.ok) return;
    expect(brief.value.state.status).toBe("active");
    expect(brief.value.state.brief?.confirmedAt).toBe(NOW + 1);

    // Calling kickoff again is an idempotent no-op
    const rekick = confirmBriefAndKickoff(brief.value.state, { recentUserMessages: [] }, NOW + 2);
    expect(rekick.ok).toBe(true);
    if (rekick.ok) {
      expect(rekick.value.state.status).toBe("active");
      expect(rekick.value.events).toHaveLength(0);
    }

    // F-06: submitRunBrief on a paused L1 run must fail with ERR_INVALID_STATE and stay paused
    const pausedL1 = { ...brief.value.state, status: "paused" as const };
    const pausedSubmit = submitRunBrief(
      pausedL1,
      { title: "Should fail", goal: "Paused run", acceptance: ["no"], risks: [] },
      NOW + 3,
    );
    expect(pausedSubmit.ok).toBe(false);
    if (!pausedSubmit.ok) {
      expect(pausedSubmit.error.code).toBe("ERR_INVALID_STATE");
    }
    expect(pausedL1.status).toBe("paused");
  });

  it("F-01 & F-08: guards unmerged completed/revoked worktrees, queued incompatible tasks, skeleton writers, and review tree-hash match", () => {
    // (a) Unmerged completed/revoked branched worktree leases block downgrade until cancelled, merged, or superseded by merged repair
    const l3 = makeRunState({ mode: "contract" });
    const l3Added = addTasksToRun(
      l3,
      [
        makeTaskInput({ id: "C1", grade: "contract", kind: "implementation", title: "C1", inScope: ["src/c1.ts"], reviewQuorum: 1 }),
        makeTaskInput({
          id: "R1",
          grade: "contract",
          kind: "review",
          title: "Review C1",
          role: "reviewer-1",
          reviewedTaskId: "C1",
          isolation: "read-only",
          inScope: [],
          verifyCommands: [],
        }),
      ],
      NOW,
    );
    expect(l3Added.ok).toBe(true);
    if (!l3Added.ok) return;
    const leased = issueLease(
      l3Added.value.state,
      {
        taskId: "C1",
        role: "engineer-1",
        agentRef: DEV_A_REF,
        baseCommit: "abc",
        worktreePath: "/wt/C1",
        branchName: "orch/run-test-1/C1",
      },
      NOW + 1,
    );
    expect(leased.ok).toBe(true);
    if (!leased.ok) return;
    const attId = leased.value.lease.attemptId;
    const completedState: RunState = {
      ...leased.value.state,
      tasks: {
        ...leased.value.state.tasks,
        C1: {
          ...leased.value.state.tasks.C1!,
          status: "done",
          activeAttemptId: null,
          evidence: VerificationEvidenceSchema.parse({
            kind: "git-diff",
            attemptId: attId,
            baseCommit: "abc",
            resultTreeHash: "a".repeat(40),
            actualChangedPaths: ["src/c1.ts"],
            outOfScopeViolations: [],
            commandsRun: [],
            allPassed: true,
            verifiedAt: NOW + 1,
          }),
        },
        R1: {
          ...leased.value.state.tasks.R1!,
          status: "done",
          activeAttemptId: null,
          verdict: ReviewVerdictSchema.parse({
            reviewerRef: { hostId: "local", workspaceId: "ws-1", agentId: "rev-1" },
            reviewerRole: "reviewer-1",
            verdict: "pass",
            summary: "stale hash",
            findings: [],
            verdictStartTreeHash: "b".repeat(40),
            submittedAt: NOW + 2,
          }),
        },
      },
      leases: {
        ...leased.value.state.leases,
        [attId]: { ...leased.value.lease, status: "completed" },
      },
    };
    // F-08: mismatched verdictStartTreeHash must NOT satisfy hasIndependentReviewPass
    expect(hasIndependentReviewPass(completedState, completedState.tasks.C1!)).toBe(false);
    // F-08: reviewerRole === task.role must NOT satisfy even when authorRole is null
    const sameRoleReviewState: RunState = {
      ...completedState,
      tasks: {
        ...completedState.tasks,
        C1: { ...completedState.tasks.C1!, authorRole: null, authorAgentRef: null },
        R1: {
          ...completedState.tasks.R1!,
          role: "reviewer-1",
          verdict: {
            ...completedState.tasks.R1!.verdict!,
            reviewerRole: "engineer-1",
            verdictStartTreeHash: "a".repeat(40),
          },
        },
      },
    };
    expect(hasIndependentReviewPass(sameRoleReviewState, sameRoleReviewState.tasks.C1!)).toBe(false);
    // Matching treeHash and distinct role satisfies
    const validReviewState: RunState = {
      ...completedState,
      tasks: {
        ...completedState.tasks,
        R1: {
          ...completedState.tasks.R1!,
          verdict: {
            ...completedState.tasks.R1!.verdict!,
            verdictStartTreeHash: "a".repeat(40),
          },
        },
      },
    };
    expect(hasIndependentReviewPass(validReviewState, validReviewState.tasks.C1!)).toBe(true);

    // F-01: completed unmerged worktree remains visible to legacy diagnostics,
    // while all real cross-mode transitions are forbidden.
    const unmergedDown = transitionRunMode(completedState, "team", NOW + 3);
    expect(unmergedDown.ok).toBe(false);
    if (!unmergedDown.ok) {
      expect(unmergedDown.error.code).toBe("ERR_INVALID_STATE");
      expect(unmergedDown.error.details).toMatchObject({ reason: "mode_immutable" });
    }
    expect(inspectModeTransitionBlockers(completedState, "team").activeWorktrees).toContain(attId);
    // Revoked unmerged lease also blocks downgrade
    const revokedState: RunState = {
      ...completedState,
      leases: {
        ...completedState.leases,
        [attId]: { ...completedState.leases[attId]!, status: "revoked" },
      },
    };
    expect(inspectModeTransitionBlockers(revokedState, "team").activeWorktrees).toContain(attId);
    // Merged entry clears the blocker
    const mergedState: RunState = {
      ...completedState,
      mergeQueue: [
        {
          id: "mq-c1",
          taskId: "C1",
          attemptId: attId,
          branchName: "orch/run-test-1/C1",
          resultTreeHash: "a".repeat(40),
          strategy: "rebase",
          status: "merged",
          conflictFiles: [],
          enqueuedAt: NOW + 2,
          updatedAt: NOW + 2,
        },
      ],
    };
    expect(inspectModeTransitionBlockers(mergedState, "team").activeWorktrees).toHaveLength(0);
    expect(transitionRunMode(mergedState, "team", NOW + 3).ok).toBe(false);

    // (b) Merged successor repair task when repairRound > 0 clears parent's unmerged worktree
    const withMergedRepair: RunState = {
      ...completedState,
      tasks: {
        ...completedState.tasks,
        C1: { ...completedState.tasks.C1!, repairRound: 1 },
        "C1-repair-r1": {
          ...completedState.tasks.C1!,
          id: "C1-repair-r1",
          kind: "repair",
          after: ["R1"],
          repairRound: 1,
          status: "done",
        },
      },
      mergeQueue: [
        {
          id: "mq-rep",
          taskId: "C1-repair-r1",
          attemptId: "att-rep",
          branchName: "orch/run-test-1/C1-repair-r1",
          resultTreeHash: "c".repeat(40),
          strategy: "rebase",
          status: "merged",
          conflictFiles: [],
          enqueuedAt: NOW + 3,
          updatedAt: NOW + 3,
        },
      ],
    };
    expect(inspectModeTransitionBlockers(withMergedRepair, "team").activeWorktrees).toHaveLength(0);

    // (c) Downgrade team -> delegation blocked by queued >4 tasks / concurrent writers / contract grade
    const l2Queued = addTasksToRun(
      makeRunState({ mode: "team" }),
      [
        makeTaskInput({ id: "Q1", grade: "light", kind: "implementation", title: "Q1", inScope: ["a.ts"] }),
        makeTaskInput({ id: "Q2", grade: "light", kind: "implementation", title: "Q2", inScope: ["b.ts"] }),
        makeTaskInput({ id: "Q3", grade: "contract", kind: "research", title: "Q3", inScope: [] }),
        makeTaskInput({ id: "Q4", grade: "light", kind: "research", title: "Q4", inScope: [] }),
        makeTaskInput({ id: "Q5", grade: "light", kind: "research", title: "Q5", inScope: [] }),
      ],
      NOW,
    );
    expect(l2Queued.ok).toBe(true);
    if (!l2Queued.ok) return;
    expect(l2Queued.value.state.tasks["Q2"]?.isolation).toBe("shared-soft");
    const downL1 = transitionRunMode(l2Queued.value.state, "delegation", NOW + 1);
    expect(downL1.ok).toBe(false);
    const queuedBlockers = inspectModeTransitionBlockers(l2Queued.value.state, "delegation");
    expect(queuedBlockers.activeWorktrees).toHaveLength(0);
    expect(queuedBlockers.incompatibleTasks.some((s) => s.includes("Q3:grade=contract"))).toBe(true);
    expect(queuedBlockers.incompatibleTasks.some((s) => s.includes("activeTasks=5>4"))).toBe(true);
    expect(queuedBlockers.incompatibleTasks.some((s) => s.includes("concurrentWriters:Q1,Q2"))).toBe(true);

    // Downgrade team -> none blocked by any non-terminal task
    const downL0 = transitionRunMode(l2Queued.value.state, "none", NOW + 1);
    expect(downL0.ok).toBe(false);
    if (!downL0.ok) {
      expect(downL0.error.code).toBe("ERR_INVALID_STATE");
      expect(inspectModeTransitionBlockers(l2Queued.value.state, "none").incompatibleTasks.length).toBeGreaterThanOrEqual(4);
    }

    // (d) Upgrade delegation -> contract blocked by queued light/shared-soft phase-2 write task
    const l1Queued = addTasksToRun(
      makeRunState({ mode: "delegation" }),
      [makeTaskInput({ id: "LW1", grade: "light", kind: "implementation", title: "Queued soft", inScope: ["a.ts"] })],
      NOW,
    );
    expect(l1Queued.ok).toBe(true);
    if (!l1Queued.ok) return;
    const upL3 = transitionRunMode(l1Queued.value.state, "contract", NOW + 1);
    expect(upL3.ok).toBe(false);
    expect(inspectModeTransitionBlockers(l1Queued.value.state, "contract").incompatibleTasks.some(
      (s) => s.includes("LW1:grade=light,isolation=shared-soft"),
    )).toBe(true);

    // (e) F-08: active shared-soft skeleton lease blocks upgrade to L3
    const l1Skel = addTasksToRun(
      makeRunState({ mode: "delegation" }),
      [makeTaskInput({ id: "SK1", grade: "light", kind: "skeleton", title: "Skeleton", inScope: ["src/s.ts"] })],
      NOW,
    );
    expect(l1Skel.ok).toBe(true);
    if (!l1Skel.ok) return;
    const skelLeased = issueLease(
      l1Skel.value.state,
      { taskId: "SK1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: "abc", worktreePath: "/repo", branchName: null },
      NOW + 1,
    );
    expect(skelLeased.ok).toBe(true);
    if (!skelLeased.ok) return;
    const upSkel = transitionRunMode(skelLeased.value.state, "contract", NOW + 2);
    expect(upSkel.ok).toBe(false);
    expect(inspectModeTransitionBlockers(skelLeased.value.state, "contract").sharedSoftWriteLeases).toContain(
      skelLeased.value.lease.attemptId,
    );

    // (f) R2-02: L2 contract write task with empty inScope cannot escalate to L3
    const l2EmptyScope = addTasksToRun(
      makeRunState({ mode: "team" }),
      [
        makeTaskInput({
          id: "C_EMPTY",
          grade: "contract",
          kind: "implementation",
          title: "Empty scope contract task",
          inScope: ["   "],
          verifyCommands: ["pnpm test"],
          acceptance: ["passes"],
        }),
      ],
      NOW,
    );
    expect(l2EmptyScope.ok).toBe(true);
    if (!l2EmptyScope.ok) return;
    const upEmptyScope = transitionRunMode(l2EmptyScope.value.state, "contract", NOW + 1);
    expect(upEmptyScope.ok).toBe(false);
    expect(inspectModeTransitionBlockers(l2EmptyScope.value.state, "contract").incompatibleTasks.some(
      (s) => s.includes("C_EMPTY:") && s.includes("inScope=empty"),
    )).toBe(true);
  });

  it("handles approval lifecycle and prevents double resolution", () => {
    const base = makeRunState();
    const r1 = requestApproval(base, { kind: "risky-action", taskId: "T1", summary: "delete temp" }, NOW);
    expect(r1.approval.id).toBe("apr-1");
    expect(r1.approval.status).toBe("pending");

    const r2 = requestApproval(r1.state, { kind: "plan", role: "architect", summary: "freeze" }, NOW + 1);
    expect(r2.approval.id).toBe("apr-2");

    const missing = resolveApproval(r2.state, "apr-99", "approved", "ok", NOW + 2);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe("ERR_NOT_FOUND");

    const resolved = resolveApproval(r2.state, "apr-1", "approved", "looks safe", NOW + 2);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.value.state.approvals["apr-1"]?.status).toBe("approved");

    const repeat = resolveApproval(resolved.value.state, "apr-1", "rejected", "changed mind", NOW + 3);
    expect(repeat.ok).toBe(false);
    if (!repeat.ok) expect(repeat.error.code).toBe("ERR_INVALID_STATE");
  });

  it("enforces checkBudgetGuard on every gate with configured wall time, attempts, and global repairs", () => {
    const overWallRiskGate = makeRunState({
      gate: "risk-gate",
      budget: { maxWallTimeMs: 1_000, maxTotalAttempts: 1, maxRepairRoundsGlobal: 1 },
      createdAt: NOW,
    });
    expect(checkBudgetGuard(overWallRiskGate, NOW + 500).ok).toBe(true);
    const riskWallExceeded = checkBudgetGuard(overWallRiskGate, NOW + 99_999);
    expect(riskWallExceeded.ok).toBe(false);
    if (!riskWallExceeded.ok) {
      expect(riskWallExceeded.error.code).toBe("ERR_BUDGET_EXCEEDED");
    }

    const overWallBriefGate = makeRunState({
      gate: "brief-confirm",
      budget: { maxWallTimeMs: 1_000, maxTotalAttempts: 10, maxRepairRoundsGlobal: 10 },
      createdAt: NOW,
    });
    expect(checkBudgetGuard(overWallBriefGate, NOW + 1_001).ok).toBe(false);

    const autoWall = makeRunState({
      gate: "auto",
      budget: { maxWallTimeMs: 1_000, maxTotalAttempts: 10, maxRepairRoundsGlobal: 10 },
      createdAt: NOW,
    });
    expect(checkBudgetGuard(autoWall, NOW + 500).ok).toBe(true);
    const wallExceeded = checkBudgetGuard(autoWall, NOW + 1_001);
    expect(wallExceeded.ok).toBe(false);
    if (!wallExceeded.ok) expect(wallExceeded.error.code).toBe("ERR_BUDGET_EXCEEDED");

    const added = addTasksToRun(
      makeRunState({
        gate: "auto",
        budget: { maxWallTimeMs: 60_000, maxTotalAttempts: 1, maxRepairRoundsGlobal: 1 },
      }),
      [
        makeTaskInput({ id: "T1", title: "A", inScope: ["a.ts"] }),
        makeTaskInput({ id: "T2", title: "B", inScope: ["b.ts"] }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const l1 = issueLease(added.value.state, { taskId: "T1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: null, worktreePath: null, branchName: null }, NOW + 1);
    expect(l1.ok).toBe(true);
    if (!l1.ok) return;
    expect(checkBudgetGuard(l1.value.state, NOW + 2).ok).toBe(true);

    const l2 = issueLease(l1.value.state, { taskId: "T2", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: null, worktreePath: null, branchName: null }, NOW + 2);
    expect(l2.ok).toBe(true);
    if (!l2.ok) return;
    const attemptsExceeded = checkBudgetGuard(l2.value.state, NOW + 3);
    expect(attemptsExceeded.ok).toBe(false);
    if (!attemptsExceeded.ok) expect(attemptsExceeded.error.code).toBe("ERR_BUDGET_EXCEEDED");

    // Global repair rounds cap
    const repairState = {
      ...added.value.state,
      tasks: {
        ...added.value.state.tasks,
        T1: { ...added.value.state.tasks["T1"]!, repairRound: 1 },
        T2: { ...added.value.state.tasks["T2"]!, repairRound: 1 },
      },
    };
    const repairExceeded = checkBudgetGuard(repairState, NOW + 3);
    expect(repairExceeded.ok).toBe(false);
    if (!repairExceeded.ok) expect(repairExceeded.error.code).toBe("ERR_BUDGET_EXCEEDED");
  });

  it("B3: resolves effective reviewQuorum and enforces multi-seat independent pass", () => {
    // Explicit reviewQuorum overrides defaults in any mode
    expect(resolveEffectiveReviewQuorum("team", { kind: "implementation", difficulty: "S", reviewQuorum: 2 })).toBe(2);
    expect(resolveEffectiveReviewQuorum("contract", { kind: "implementation", difficulty: "X", reviewQuorum: 1 })).toBe(1);

    // L3 defaults ordinary S/M writes and test authors to zero; L/X/risk stay single-seat.
    expect(resolveEffectiveReviewQuorum("contract", { kind: "implementation", difficulty: "L" })).toBe(1);
    expect(resolveEffectiveReviewQuorum("contract", { kind: "repair", difficulty: "X" })).toBe(1);
    expect(resolveEffectiveReviewQuorum("contract", { kind: "integration", difficulty: "L" })).toBe(1);
    expect(resolveEffectiveReviewQuorum("contract", { kind: "skeleton", difficulty: "L" })).toBe(1);
    expect(resolveEffectiveReviewQuorum("contract", { kind: "implementation", difficulty: "S" })).toBe(0);
    expect(resolveEffectiveReviewQuorum("contract", { kind: "implementation", difficulty: "M" })).toBe(0);
    expect(resolveEffectiveReviewQuorum("contract", { kind: "implementation", difficulty: "S", riskGate: true })).toBe(1);
    expect(resolveEffectiveReviewQuorum("contract", { kind: "verification", testAuthor: true })).toBe(0);
    expect(resolveEffectiveReviewQuorum("team", { kind: "implementation", difficulty: "X" })).toBe(1);

    // hasIndependentReviewPass enforces 2 distinct reviewerRole & reviewerRef seats when quorum=2
    const l3 = makeRunState({ mode: "contract" });
    const added = addTasksToRun(
      l3,
      [
        makeTaskInput({
          id: "CX",
          grade: "contract",
          kind: "implementation",
          title: "Critical X",
          difficulty: "X",
          whyNotSplittable: "Atomic barrier",
          reviewQuorum: 2,
          inScope: ["src/cx.ts"],
        }),
        makeTaskInput({
          id: "R1",
          grade: "contract",
          kind: "review",
          title: "Review 1",
          role: "reviewer-1",
          reviewedTaskId: "CX",
          isolation: "read-only",
          inScope: [],
          verifyCommands: [],
        }),
        makeTaskInput({
          id: "R2",
          grade: "contract",
          kind: "review",
          title: "Review 2",
          role: "reviewer-2",
          reviewedTaskId: "CX",
          isolation: "read-only",
          inScope: [],
          verifyCommands: [],
        }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const hash = "a".repeat(40);
    const rev1Ref = { hostId: "local", workspaceId: "ws-1", agentId: "ag-rev-1" };
    const rev2Ref = { hostId: "local", workspaceId: "ws-1", agentId: "ag-rev-2" };

    const baseDone: RunState = {
      ...added.value.state,
      tasks: {
        ...added.value.state.tasks,
        CX: {
          ...added.value.state.tasks.CX!,
          status: "done",
          authorRole: "engineer-1",
          authorAgentRef: DEV_A_REF,
          evidence: VerificationEvidenceSchema.parse({
            kind: "git-diff",
            attemptId: "att-cx",
            baseCommit: "abc",
            resultTreeHash: hash,
            actualChangedPaths: ["src/cx.ts"],
            outOfScopeViolations: [],
            commandsRun: [],
            allPassed: true,
            verifiedAt: NOW,
          }),
        },
        R1: {
          ...added.value.state.tasks.R1!,
          status: "done",
          verdict: ReviewVerdictSchema.parse({
            reviewerRef: rev1Ref,
            reviewerRole: "reviewer-1",
            verdict: "pass",
            summary: "ok 1",
            findings: [],
            verdictStartTreeHash: hash,
            submittedAt: NOW + 1,
          }),
        },
      },
    };
    // 1/2 pass is insufficient for L3 X task
    expect(hasIndependentReviewPass(baseDone, baseDone.tasks.CX!)).toBe(false);

    // Same reviewerRef on R2 is still insufficient
    const sameRefState: RunState = {
      ...baseDone,
      tasks: {
        ...baseDone.tasks,
        R2: {
          ...baseDone.tasks.R2!,
          status: "done",
          verdict: ReviewVerdictSchema.parse({
            reviewerRef: rev1Ref,
            reviewerRole: "reviewer-2",
            verdict: "pass",
            summary: "same agent",
            findings: [],
            verdictStartTreeHash: hash,
            submittedAt: NOW + 2,
          }),
        },
      },
    };
    expect(hasIndependentReviewPass(sameRefState, sameRefState.tasks.CX!)).toBe(false);

    // Same reviewerRole on R2 is still insufficient
    const sameRoleState: RunState = {
      ...baseDone,
      tasks: {
        ...baseDone.tasks,
        R2: {
          ...baseDone.tasks.R2!,
          status: "done",
          verdict: ReviewVerdictSchema.parse({
            reviewerRef: rev2Ref,
            reviewerRole: "reviewer-1",
            verdict: "pass",
            summary: "same role",
            findings: [],
            verdictStartTreeHash: hash,
            submittedAt: NOW + 2,
          }),
        },
      },
    };
    expect(hasIndependentReviewPass(sameRoleState, sameRoleState.tasks.CX!)).toBe(false);

    // Distinct role + ref matching treeHash satisfies quorum=2
    const passedBoth: RunState = {
      ...baseDone,
      tasks: {
        ...baseDone.tasks,
        R2: {
          ...baseDone.tasks.R2!,
          status: "done",
          verdict: ReviewVerdictSchema.parse({
            reviewerRef: rev2Ref,
            reviewerRole: "reviewer-2",
            verdict: "pass",
            summary: "ok 2",
            findings: [],
            verdictStartTreeHash: hash,
            submittedAt: NOW + 2,
          }),
        },
      },
    };
    expect(hasIndependentReviewPass(passedBoth, passedBoth.tasks.CX!)).toBe(true);

    // B3-M1: escalated task never passes independent review check
    expect(
      hasIndependentReviewPass(passedBoth, {
        ...passedBoth.tasks.CX!,
        status: "escalated",
      }),
    ).toBe(false);

    // B3-M1: 2 passes + 1 reject or needs_revision on matching treeHash must fail
    const withThirdReject: RunState = {
      ...passedBoth,
      tasks: {
        ...passedBoth.tasks,
        R3: {
          ...passedBoth.tasks.R2!,
          id: "R3",
          role: "reviewer-3",
          status: "done",
          verdict: ReviewVerdictSchema.parse({
            reviewerRef: { hostId: "local", workspaceId: "ws-main", agentId: "rev-3" },
            reviewerRole: "reviewer-3",
            verdict: "reject",
            summary: "blocking flaw",
            findings: [],
            verdictStartTreeHash: hash,
            submittedAt: NOW + 3,
          }),
        },
      },
    };
    expect(hasIndependentReviewPass(withThirdReject, withThirdReject.tasks.CX!)).toBe(false);

    const withThirdNeedsRev: RunState = {
      ...withThirdReject,
      tasks: {
        ...withThirdReject.tasks,
        R3: {
          ...withThirdReject.tasks.R3!,
          verdict: ReviewVerdictSchema.parse({
            reviewerRef: { hostId: "local", workspaceId: "ws-main", agentId: "rev-3" },
            reviewerRole: "reviewer-3",
            verdict: "needs_revision",
            summary: "needs changes",
            findings: [],
            verdictStartTreeHash: hash,
            submittedAt: NOW + 3,
          }),
        },
      },
    };
    expect(hasIndependentReviewPass(withThirdNeedsRev, withThirdNeedsRev.tasks.CX!)).toBe(false);
  });

  it("auto-confirms brief and activates L2/L3 runs immediately under gate=auto", () => {
    for (const mode of ["team", "contract"] as const) {
      const draft = makeRunState({ mode, gate: "auto", status: "draft" });
      const submitted = submitRunBrief(
        draft,
        {
          title: `Auto ${mode}`,
          goal: "Run without waiting for manual brief confirmation",
          acceptance: ["done"],
        },
        NOW,
      );
      expect(submitted.ok).toBe(true);
      if (!submitted.ok) continue;
      expect(submitted.value.state.status).toBe("active");
      expect(submitted.value.state.brief?.confirmedAt).toBe(NOW);
      expect(submitted.value.state.brief?.userConfirmation).toBe("auto-kickoff");
      expect(submitted.value.events.map((e) => e.type)).toEqual([
        "brief.submitted",
        "brief.confirmed",
        "run.state_changed",
      ]);

      // Subsequent kickoff call is idempotent on already-active gate=auto runs.
      const kickoff = confirmBriefAndKickoff(
        submitted.value.state,
        { recentUserMessages: [] },
        NOW + 1,
      );
      expect(kickoff.ok).toBe(true);
      if (!kickoff.ok) continue;
      expect(kickoff.value.state.status).toBe("active");
      expect(kickoff.value.events).toHaveLength(0);
    }
  });

  it("allows trusted UI brief confirmation without chat reply while preserving Captain MCP anti-self-talk guard", () => {
    const draft = makeRunState({ mode: "contract", gate: "brief-confirm", status: "draft" });
    const submitted = submitRunBrief(
      draft,
      { title: "Brief UI confirm", goal: "Confirm via UI button", acceptance: ["ok"] },
      NOW,
    );
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    expect(submitted.value.state.status).toBe("awaiting_brief");

    // Captain MCP call without recent user message is still rejected.
    const blocked = confirmBriefAndKickoff(
      submitted.value.state,
      { recentUserMessages: [] },
      NOW + 1,
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error.code).toBe("ERR_BRIEF_UNCONFIRMED");

    // Trusted UI confirmation succeeds immediately.
    const confirmed = confirmBriefAndKickoff(
      submitted.value.state,
      { recentUserMessages: [], confirmedByUi: true },
      NOW + 2,
    );
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    expect(confirmed.value.state.status).toBe("active");
    expect(confirmed.value.state.brief?.confirmedAt).toBe(NOW + 2);
    expect(confirmed.value.state.brief?.userConfirmation).toBe("confirmed-via-ui");
    expect(confirmed.value.events.map((e) => e.type)).toEqual([
      "brief.confirmed",
      "run.state_changed",
    ]);
  });

  it("setRunGate switches to auto, releases awaiting brief/approvals, and enforces L1 auto lock", () => {
    const draft = makeRunState({ mode: "contract", gate: "brief-confirm", status: "draft" });
    const submitted = submitRunBrief(
      draft,
      { title: "Switch gate", goal: "Release gate", acceptance: ["ok"] },
      NOW,
    );
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    const withApproval = requestApproval(
      submitted.value.state,
      {
        id: "apr-1",
        kind: "risk",
        title: "Risk check",
        summary: "Pending approval",
      },
      NOW + 1,
    );

    const switched = setRunGate(withApproval.state, "auto", NOW + 2, {
      reason: "ui_switch",
    });
    expect(switched.ok).toBe(true);
    if (!switched.ok) return;
    expect(switched.value.releasedGate).toBe(true);
    expect(switched.value.state.gate).toBe("auto");
    expect(switched.value.state.status).toBe("active");
    expect(switched.value.state.brief?.confirmedAt).toBe(NOW + 2);
    expect(switched.value.state.approvals["apr-1"]?.status).toBe("approved");
    expect(switched.value.events.map((e) => e.type)).toEqual([
      "run.gate_changed",
      "brief.confirmed",
      "run.state_changed",
      "approval.resolved",
    ]);

    // L1 delegation locks gate to auto.
    const l1 = makeRunState({ mode: "delegation", gate: "auto", status: "active" });
    const locked = setRunGate(l1, "brief-confirm", NOW + 3);
    expect(locked.ok).toBe(false);
    if (!locked.ok) expect(locked.error.code).toBe("ERR_CONTRACT_VIOLATION");
  });
});
