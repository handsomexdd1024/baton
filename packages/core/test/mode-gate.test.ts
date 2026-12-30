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
  it("transitions bidirectionally across all 4 run modes and rejects closed runs", () => {
    const modes: RunMode[] = ["none", "delegation", "team", "contract"];
    let state = makeRunState({ mode: "none" });

    // Walk all transitions (same-mode is no-op)
    for (const from of modes) {
      for (const to of modes) {
        const current = { ...state, mode: from, eventSeq: 0 };
        const res = transitionRunMode(current, to, NOW + 1);
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.value.state.mode).toBe(to);
        if (from === to) {
          expect(res.value.events).toHaveLength(0);
        } else {
          expect(res.value.events).toHaveLength(1);
          expect(res.value.events[0]).toMatchObject({ type: "run.mode_changed", from, to });
        }
        state = res.value.state;
      }
    }

    const closed = transitionRunMode(makeRunState({ status: "closed" }), "team", NOW + 2);
    expect(closed.ok).toBe(false);
    if (!closed.ok) expect(closed.error.code).toBe("ERR_INVALID_STATE");
  });

  it("promotes light tasks to contract in place and validates non-empty fields", () => {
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

    const missing = promoteTaskToContract(
      added.value.state,
      {
        runId: added.value.state.runId,
        taskId: "L1",
        inScope: ["   "],
        verifyCommands: [],
        acceptance: [],
      },
      NOW + 1,
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe("ERR_CONTRACT_VIOLATION");
    }

    const promoted = promoteTaskToContract(
      added.value.state,
      {
        runId: added.value.state.runId,
        taskId: "L1",
        inScope: ["packages/core/src/fix.ts"],
        verifyCommands: ["pnpm test"],
        acceptance: ["bug no longer reproduces"],
      },
      NOW + 2,
    );
    expect(promoted.ok).toBe(true);
    if (!promoted.ok) return;
    expect(promoted.value.task.grade).toBe("contract");
    expect(promoted.value.task.isolation).toBe("shared-soft");
    expect(promoted.value.task.contractRevision).toBe(2);
    expect(promoted.value.events[0]).toMatchObject({
      type: "task.amended",
      taskId: "L1",
      contractRevision: 2,
    });

    // W1-H2: explicit worktree isolation during L2 promote is rejected with ERR_TIER_LIMIT recommending contract.
    const addedForWt = addTasksToRun(
      promoted.value.state,
      [makeTaskInput({ id: "L2-WT", grade: "light", kind: "implementation", title: "Try worktree" })],
      NOW + 2,
    );
    expect(addedForWt.ok).toBe(true);
    if (!addedForWt.ok) return;
    const rejectedWt = promoteTaskToContract(
      addedForWt.value.state,
      {
        runId: addedForWt.value.state.runId,
        taskId: "L2-WT",
        inScope: ["packages/core/src/wt.ts"],
        verifyCommands: ["pnpm test"],
        acceptance: ["ok"],
        isolation: "worktree",
      },
      NOW + 3,
    );
    expect(rejectedWt.ok).toBe(false);
    if (!rejectedWt.ok) {
      expect(rejectedWt.error.code).toBe("ERR_TIER_LIMIT");
      expect(rejectedWt.error.details?.recommendedMode).toBe("contract");
    }

    // Promoting an already-contract task fails
    const again = promoteTaskToContract(
      promoted.value.state,
      {
        runId: promoted.value.state.runId,
        taskId: "L1",
        inScope: ["a.ts"],
        verifyCommands: ["pnpm test"],
        acceptance: ["ok"],
      },
      NOW + 3,
    );
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error.code).toBe("ERR_INVALID_STATE");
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

  it("honors optional hostIsRemote when promoting light tasks to contract and rejects promote in L1", () => {
    const l1 = makeRunState({ mode: "delegation" });
    const l1Added = addTasksToRun(
      l1,
      [makeTaskInput({ id: "L0", grade: "light", kind: "implementation", title: "L1 quick" })],
      NOW,
    );
    expect(l1Added.ok).toBe(true);
    if (!l1Added.ok) return;
    const l1Promote = promoteTaskToContract(
      l1Added.value.state,
      {
        runId: l1Added.value.state.runId,
        taskId: "L0",
        inScope: ["packages/core/src/fix.ts"],
        verifyCommands: ["pnpm test"],
        acceptance: ["bug fixed"],
      },
      NOW + 1,
    );
    expect(l1Promote.ok).toBe(false);
    if (!l1Promote.ok) expect(l1Promote.error.code).toBe("ERR_TIER_LIMIT");

    const base = makeRunState({ mode: "team" });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "L1", grade: "light", kind: "implementation", title: "Impl" }),
        makeTaskInput({ id: "L2", grade: "light", kind: "integration", title: "Integrate" }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const promotedLocal = promoteTaskToContract(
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
    expect(promotedLocal.ok).toBe(true);
    if (promotedLocal.ok) {
      expect(promotedLocal.value.task.isolation).toBe("shared-soft");
    }

    const promotedRemote = promoteTaskToContract(
      added.value.state,
      {
        runId: added.value.state.runId,
        taskId: "L2",
        inScope: ["packages/core/src/fix.ts"],
        verifyCommands: ["pnpm test"],
        acceptance: ["bug fixed"],
      },
      NOW + 2,
      true,
    );
    expect(promotedRemote.ok).toBe(true);
    if (promotedRemote.ok) {
      expect(promotedRemote.value.task.grade).toBe("contract");
      expect(promotedRemote.value.task.isolation).toBe("remote-git");
    }

    // L3 (contract) promote still defaults to worktree for local write tasks.
    const l3PromoteState = makeRunState({ mode: "team" });
    const l3PromoteAdded = addTasksToRun(
      l3PromoteState,
      [makeTaskInput({ id: "L3-P", grade: "light", kind: "implementation", title: "L3 Impl" })],
      NOW + 3,
    );
    expect(l3PromoteAdded.ok).toBe(true);
    if (!l3PromoteAdded.ok) return;
    const l3Promoted = promoteTaskToContract(
      { ...l3PromoteAdded.value.state, mode: "contract" },
      {
        runId: l3PromoteAdded.value.state.runId,
        taskId: "L3-P",
        inScope: ["packages/core/src/l3.ts"],
        verifyCommands: ["pnpm test"],
        acceptance: ["ok"],
      },
      NOW + 4,
    );
    expect(l3Promoted.ok).toBe(true);
    if (l3Promoted.ok) {
      expect(l3Promoted.value.task.isolation).toBe("worktree");
    }

    // L3 (contract) rejects promoting a write task explicitly down to shared-soft
    const l3 = makeRunState({ mode: "contract" });
    const l3Added = addTasksToRun(
      l3,
      [makeTaskInput({ id: "SK1", grade: "light", kind: "skeleton", title: "Skeleton" })],
      NOW,
    );
    expect(l3Added.ok).toBe(true);
    if (!l3Added.ok) return;
    const withWriteKind = {
      ...l3Added.value.state,
      tasks: {
        ...l3Added.value.state.tasks,
        SK1: { ...l3Added.value.state.tasks.SK1!, kind: "implementation" as const },
      },
    };
    const badPromoteL3 = promoteTaskToContract(
      withWriteKind,
      {
        runId: l3.runId,
        taskId: "SK1",
        inScope: ["src/a.ts"],
        verifyCommands: ["pnpm test"],
        acceptance: ["ok"],
        isolation: "shared-soft",
      },
      NOW + 3,
    );
    expect(badPromoteL3.ok).toBe(false);
    if (!badPromoteL3.ok) expect(badPromoteL3.error.code).toBe("ERR_TIER_LIMIT");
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

  it("blocks upgrade to L3 with in-flight shared-soft write leases and blocks downgrade on dirty state", () => {
    // 1. Upgrade L1/L2 -> L3 blocked by in-flight shared-soft write lease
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

    const upBlocked = transitionRunMode(l1Leased.value.state, "contract", NOW + 2);
    expect(upBlocked.ok).toBe(false);
    if (!upBlocked.ok) {
      expect(upBlocked.error.code).toBe("ERR_INVALID_STATE");
      expect(
        (upBlocked.error.details as { blockers: { sharedSoftWriteLeases: string[] } }).blockers
          .sharedSoftWriteLeases,
      ).toEqual([l1Leased.value.lease.attemptId]);
    }

    // 2. Downgrade L3 -> L2/L1/L0 blocked when worktree, contract lease, pending review, or mergeQueue remain
    const l3 = makeRunState({ mode: "contract" });
    const l3Added = addTasksToRun(
      l3,
      [
        makeTaskInput({ id: "C1", grade: "contract", kind: "implementation", title: "Contract wt" }),
        makeTaskInput({
          id: "REV1",
          grade: "contract",
          kind: "review",
          title: "Pending review",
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
    const l3Leased = issueLease(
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
    expect(l3Leased.ok).toBe(true);
    if (!l3Leased.ok) return;
    const dirtyL3 = {
      ...l3Leased.value.state,
      mergeQueue: [
        {
          id: "mq-1",
          taskId: "C1",
          attemptId: l3Leased.value.lease.attemptId,
          branchName: "orch/run-test-1/C1",
          resultTreeHash: "a".repeat(40),
          strategy: "rebase" as const,
          status: "queued" as const,
          conflictFiles: [],
          enqueuedAt: NOW + 1,
          updatedAt: NOW + 1,
        },
      ],
    };

    const blockers = inspectModeTransitionBlockers(dirtyL3, "team");
    expect(blockers.activeWorktrees).toEqual([l3Leased.value.lease.attemptId]);
    expect(blockers.activeContractLeases).toEqual([l3Leased.value.lease.attemptId]);
    expect(blockers.pendingReviews).toEqual(["REV1"]);
    expect(blockers.mergeQueue).toEqual(["mq-1"]);

    for (const target of ["team", "delegation", "none"] as const) {
      const downBlocked = transitionRunMode(dirtyL3, target, NOW + 2);
      expect(downBlocked.ok).toBe(false);
      if (!downBlocked.ok) {
        expect(downBlocked.error.code).toBe("ERR_INVALID_STATE");
        expect(downBlocked.error.details).toMatchObject({
          from: "contract",
          to: target,
          activeWorktrees: 1,
          activeContractLeases: 1,
          pendingReviews: 1,
          mergeQueueCount: 1,
          blockers: {
            activeWorktrees: [l3Leased.value.lease.attemptId],
            activeContractLeases: [l3Leased.value.lease.attemptId],
            pendingReviews: ["REV1"],
            mergeQueue: ["mq-1"],
          },
        });
      }
    }

    // Downgrade into L1 locks gate to auto
    const toL1 = transitionRunMode(makeRunState({ mode: "team", gate: "brief-confirm" }), "delegation", NOW + 3);
    expect(toL1.ok).toBe(true);
    if (toL1.ok) expect(toL1.value.state.gate).toBe("auto");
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
        makeTaskInput({ id: "C1", grade: "contract", kind: "implementation", title: "C1", inScope: ["src/c1.ts"] }),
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

    // F-01: completed unmerged worktree lease blocks downgrade to team
    const unmergedDown = transitionRunMode(completedState, "team", NOW + 3);
    expect(unmergedDown.ok).toBe(false);
    if (!unmergedDown.ok) {
      expect(unmergedDown.error.code).toBe("ERR_INVALID_STATE");
      expect((unmergedDown.error.details as { blockers: { activeWorktrees: string[] } }).blockers.activeWorktrees).toContain(attId);
    }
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
    expect(transitionRunMode(mergedState, "team", NOW + 3).ok).toBe(true);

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
    if (!downL1.ok) {
      const b = (downL1.error.details as { blockers: { activeWorktrees: string[]; incompatibleTasks: string[] } }).blockers;
      expect(b.activeWorktrees).toHaveLength(0);
      expect(b.incompatibleTasks.some((s) => s.includes("Q3:grade=contract"))).toBe(true);
      expect(b.incompatibleTasks.some((s) => s.includes("activeTasks=5>4"))).toBe(true);
      expect(b.incompatibleTasks.some((s) => s.includes("concurrentWriters:Q1,Q2"))).toBe(true);
    }

    // Downgrade team -> none blocked by any non-terminal task
    const downL0 = transitionRunMode(l2Queued.value.state, "none", NOW + 1);
    expect(downL0.ok).toBe(false);
    if (!downL0.ok) {
      expect(downL0.error.code).toBe("ERR_INVALID_STATE");
      expect((downL0.error.details as { blockers: { incompatibleTasks: string[] } }).blockers.incompatibleTasks.length).toBeGreaterThanOrEqual(4);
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
    if (!upL3.ok) {
      expect(upL3.error.code).toBe("ERR_INVALID_STATE");
      const b = (upL3.error.details as { blockers: { incompatibleTasks: string[] } }).blockers;
      expect(b.incompatibleTasks.some((s) => s.includes("LW1:grade=light,isolation=shared-soft"))).toBe(true);
    }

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
    if (!upSkel.ok) {
      expect((upSkel.error.details as { blockers: { sharedSoftWriteLeases: string[] } }).blockers.sharedSoftWriteLeases).toContain(skelLeased.value.lease.attemptId);
    }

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
    if (!upEmptyScope.ok) {
      expect(upEmptyScope.error.code).toBe("ERR_INVALID_STATE");
      const b = (upEmptyScope.error.details as { blockers: { incompatibleTasks: string[] } }).blockers;
      expect(b.incompatibleTasks.some((s) => s.includes("C_EMPTY:") && s.includes("inScope=empty"))).toBe(true);
    }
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

    // L3 contract defaults L/X phase-2 write tasks to 2; others default to 1
    expect(resolveEffectiveReviewQuorum("contract", { kind: "implementation", difficulty: "L" })).toBe(2);
    expect(resolveEffectiveReviewQuorum("contract", { kind: "repair", difficulty: "X" })).toBe(2);
    expect(resolveEffectiveReviewQuorum("contract", { kind: "integration", difficulty: "L" })).toBe(2);
    expect(resolveEffectiveReviewQuorum("contract", { kind: "skeleton", difficulty: "L" })).toBe(1);
    expect(resolveEffectiveReviewQuorum("contract", { kind: "implementation", difficulty: "M" })).toBe(1);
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
});
