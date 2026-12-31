import { describe, expect, it } from "vitest";
import {
  addTasksToRun,
  isRoleEnabledForRun,
  issueLease,
  resolveRoleFamily,
} from "@baton/core";
import { DEV_A_REF, makeRunState, makeTaskInput, NOW } from "./fixtures.js";

function phase2Batch() {
  return [
    makeTaskInput({
      id: "S1",
      kind: "skeleton",
      grade: "light",
      title: "Skeleton",
      inScope: ["src/skeleton.ts"],
    }),
    makeTaskInput({
      id: "B1",
      title: "Business slice",
      role: "engineer-1",
      after: ["S1"],
      inScope: ["src/business.ts"],
    }),
    makeTaskInput({
      id: "TEST1",
      title: "Independent tests",
      role: "engineer-1",
      testAuthor: true,
      after: ["S1"],
      inScope: ["test/business.test.ts"],
      verifyCommands: ["pnpm vitest run test/business.test.ts"],
    }),
  ];
}

describe("Round 1 L3 test-author contracts", () => {
  it("copies new contract fields, auto-renames a colliding test author, and links same-wave mergeAfter", () => {
    const result = addTasksToRun(
      makeRunState({ testAuthorExempt: false }),
      phase2Batch(),
      NOW,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const business = result.value.state.tasks.B1!;
    const testAuthor = result.value.state.tasks.TEST1!;
    expect(business).toMatchObject({
      reviewQuorum: 0,
      reviewScope: "task",
      reviewTargetHead: null,
      testAuthor: false,
      mergeAfter: [],
      riskGate: false,
      verifyFailCount: 0,
      debuggerVerifyAttempts: 0,
      verificationFailures: [],
      preDebuggerRef: null,
    });
    expect(testAuthor).toMatchObject({
      role: "engineer-test-1",
      reviewQuorum: 0,
      testAuthor: true,
      mergeAfter: ["B1"],
    });
    expect(result.value.warnings.some((warning) => warning.includes("Renamed"))).toBe(true);
  });

  it("requires smoke commands and an independent test author unless explicitly exempt", () => {
    const noSmoke = addTasksToRun(
      makeRunState({ testAuthorExempt: false, integrationSmokeCommands: [] }),
      [makeTaskInput({ id: "B1", title: "No test author" })],
      NOW,
    );
    expect(noSmoke.ok).toBe(false);
    if (!noSmoke.ok) expect(noSmoke.error.message).toContain("integrationSmokeCommands");

    const missingTestAuthor = addTasksToRun(
      makeRunState({ testAuthorExempt: false }),
      [makeTaskInput({ id: "B1", title: "No test author" })],
      NOW,
    );
    expect(missingTestAuthor.ok).toBe(false);
    if (!missingTestAuthor.ok) {
      expect(missingTestAuthor.error.code).toBe("ERR_CONTRACT_VIOLATION");
      expect(missingTestAuthor.error.message).toContain("independent testAuthor");
    }

    const exempt = addTasksToRun(
      makeRunState({ testAuthorExempt: true, integrationSmokeCommands: [] }),
      [makeTaskInput({ id: "B1", title: "Explicit exemption" })],
      NOW,
    );
    expect(exempt.ok).toBe(true);
    if (exempt.ok) expect(exempt.value.state.tasks.B1?.reviewQuorum).toBe(0);
  });

  it("reuses an existing global test author for later business batches", () => {
    const initial = addTasksToRun(
      makeRunState({ testAuthorExempt: false }),
      phase2Batch(),
      NOW,
    );
    expect(initial.ok).toBe(true);
    if (!initial.ok) return;

    const later = addTasksToRun(
      initial.value.state,
      [
        makeTaskInput({
          id: "B2",
          title: "Later business slice",
          role: "engineer-2",
          inScope: ["src/later.ts"],
        }),
      ],
      NOW + 1,
    );
    expect(later.ok).toBe(true);
    if (later.ok) expect(later.value.state.tasks.B2?.reviewQuorum).toBe(0);
  });

  it("does not re-gate repair chains carrying testAuthor lineage", () => {
    const initial = addTasksToRun(
      makeRunState({ testAuthorExempt: false }),
      phase2Batch(),
      NOW,
    );
    expect(initial.ok).toBe(true);
    if (!initial.ok) return;

    const repaired = addTasksToRun(
      initial.value.state,
      [
        makeTaskInput({
          id: "T1-repair-r1",
          kind: "repair",
          title: "Repair tests",
          role: "engineer-test-1",
          testAuthor: true,
          after: ["B1"],
          inScope: ["src/business.ts"],
        }),
      ],
      NOW + 1,
    );
    expect(repaired.ok).toBe(true);
  });

  it("rejects non-engineer test authors and dependencies other than skeleton tasks", () => {
    const wrongRole = addTasksToRun(
      makeRunState({ testAuthorExempt: false }),
      [
        ...phase2Batch().slice(0, 2),
        makeTaskInput({
          id: "TEST1",
          title: "Wrong reviewer author",
          role: "reviewer-1",
          testAuthor: true,
          after: ["S1"],
          inScope: ["test/business.test.ts"],
        }),
      ],
      NOW,
    );
    expect(wrongRole.ok).toBe(false);
    if (!wrongRole.ok) expect(wrongRole.error.message).toContain("must use role");

    const slice = phase2Batch();
    const wrongAfter = addTasksToRun(
      makeRunState({ testAuthorExempt: false }),
      [
        slice[0]!,
        slice[1]!,
        { ...slice[2]!, after: ["B1"] },
      ],
      NOW,
    );
    expect(wrongAfter.ok).toBe(false);
    if (!wrongAfter.ok) {
      expect(wrongAfter.error.code).toBe("ERR_CONTRACT_VIOLATION");
      expect(wrongAfter.error.message).toContain("only on skeleton");
    }
  });

  it("rejects inScope overlap and mergeAfter targets from a different phase-2 wave", () => {
    const slice = phase2Batch();
    const overlap = addTasksToRun(
      makeRunState({ testAuthorExempt: false }),
      [
        slice[0]!,
        slice[1]!,
        { ...slice[2]!, inScope: ["src/business.test.ts", "src/business.ts"] },
      ],
      NOW,
    );
    expect(overlap.ok).toBe(false);
    if (!overlap.ok) expect(overlap.error.message).toContain("inScope overlaps");

    const wrongWave = addTasksToRun(
      makeRunState({ testAuthorExempt: false }),
      [
        slice[0]!,
        slice[1]!,
        makeTaskInput({
          id: "B2",
          title: "Dependent business slice",
          role: "engineer-2",
          after: ["B1"],
          inScope: ["src/next.ts"],
        }),
        { ...slice[2]!, mergeAfter: ["B2"] },
      ],
      NOW,
    );
    expect(wrongWave.ok).toBe(false);
    if (!wrongWave.ok) expect(wrongWave.error.message).toContain("same-wave business engineer");
  });
});

describe("Round 1 scoped review mode matching", () => {
  it("allows run reviews only in L2 and delivery reviews only in L3", () => {
    const l2RunReview = addTasksToRun(
      makeRunState({ mode: "team" }),
      [
        makeTaskInput({
          id: "RUN-REVIEW",
          kind: "review",
          title: "Review the run baseline",
          role: "reviewer",
          reviewScope: "run",
          reviewTargetHead: "snapshot-1",
        }),
      ],
      NOW,
    );
    expect(l2RunReview.ok).toBe(true);
    if (l2RunReview.ok) {
      expect(l2RunReview.value.state.tasks["RUN-REVIEW"]?.reviewScope).toBe("run");
    }

    const l3DeliveryReview = addTasksToRun(
      makeRunState({ mode: "contract" }),
      [
        makeTaskInput({
          id: "DELIVERY-REVIEW",
          kind: "review",
          title: "Review the integrated delivery",
          role: "reviewer",
          reviewScope: "delivery",
          reviewTargetHead: "integration-head-1",
        }),
      ],
      NOW,
    );
    expect(l3DeliveryReview.ok).toBe(true);
    if (l3DeliveryReview.ok) {
      expect(l3DeliveryReview.value.state.tasks["DELIVERY-REVIEW"]?.reviewScope).toBe(
        "delivery",
      );
    }
  });

  it("rejects each mismatched scope/mode pair with a direct contract violation", () => {
    for (const testCase of [
      { mode: "contract", scope: "run", expectedMode: "team" },
      { mode: "team", scope: "delivery", expectedMode: "contract" },
    ] as const) {
      const result = addTasksToRun(
        makeRunState({ mode: testCase.mode }),
        [
          makeTaskInput({
            id: "SCOPED-REVIEW",
            kind: "review",
            title: "Wrong scoped review",
            role: "reviewer",
            reviewScope: testCase.scope,
          }),
        ],
        NOW,
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("ERR_CONTRACT_VIOLATION");
        expect(result.error.message).toContain(`Review scope "${testCase.scope}"`);
        expect(result.error.message).toContain(`mode="${testCase.expectedMode}"`);
        expect(result.error.details).toMatchObject({
          reviewScope: testCase.scope,
          mode: testCase.mode,
          expectedMode: testCase.expectedMode,
        });
      }
    }
  });

  it("keeps legacy task-scoped reviews unchanged", () => {
    const result = addTasksToRun(
      makeRunState({ mode: "team" }),
      [
        makeTaskInput({
          id: "TASK-REVIEW",
          kind: "review",
          title: "Legacy task review",
          role: "reviewer",
          reviewScope: "task",
        }),
      ],
      NOW,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.state.tasks["TASK-REVIEW"]?.reviewScope).toBe("task");
      expect(result.value.state.tasks["TASK-REVIEW"]?.reviewQuorum).toBe(1);
    }
  });
});

describe("Round 1 enabled role-family mask", () => {
  it("maps engineer instances to engineer and enforces add and lease boundaries", () => {
    expect(resolveRoleFamily("engineer-test-2")).toBe("engineer");
    expect(resolveRoleFamily("reviewer-3")).toBe("reviewer");

    const enabled = makeRunState({
      enabledRoles: ["engineer", "reviewer"],
      testAuthorExempt: true,
    });
    expect(isRoleEnabledForRun(enabled, "engineer-test-9")).toBe(true);
    expect(isRoleEnabledForRun(enabled, "debugger-1")).toBe(false);

    const added = addTasksToRun(
      enabled,
      [makeTaskInput({ id: "B1", title: "Enabled", role: "engineer-test-7" })],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const deniedAdd = addTasksToRun(
      enabled,
      [makeTaskInput({ id: "D1", title: "Disabled", role: "debugger-1" })],
      NOW,
    );
    expect(deniedAdd.ok).toBe(false);
    if (!deniedAdd.ok) expect(deniedAdd.error.code).toBe("ERR_PERMISSION_DENIED");

    const deniedLease = issueLease(
      { ...added.value.state, enabledRoles: ["reviewer"] },
      {
        taskId: "B1",
        role: "engineer-test-7",
        agentRef: DEV_A_REF,
        baseCommit: null,
        worktreePath: null,
        branchName: null,
      },
      NOW + 1,
    );
    expect(deniedLease.ok).toBe(false);
    if (!deniedLease.ok) expect(deniedLease.error.code).toBe("ERR_PERMISSION_DENIED");
  });

  it("keeps empty enabledRoles backward-compatible", () => {
    const legacy = makeRunState({ enabledRoles: [] });
    expect(isRoleEnabledForRun(legacy, "any-custom-role")).toBe(true);
  });
});
