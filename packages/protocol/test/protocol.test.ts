import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AgentRefSchema,
  agentRefEquals,
  AttemptLeaseSchema,
  REASONING_EFFORTS,
  ReasoningEffortSchema,
  TeamRoleSchema,
  CAPTAIN_TOOL_METADATA,
  CAPTAIN_TOOL_NAMES,
  CAPTAIN_TOOL_SCHEMAS,
  CaptainOutboxItemSchema,
  CommLogEntrySchema,
  DEFAULT_ROLE_PROMPTS,
  err,
  formatAgentRef,
  IsolationStrategySchema,
  LeaseStatusSchema,
  MEMBER_TOOL_METADATA,
  MEMBER_TOOL_NAMES,
  MEMBER_TOOL_SCHEMAS,
  MergeQueueEntrySchema,
  NewTaskInputSchema,
  ok,
  OrchErrorSchema,
  OrchEventSchema,
  RunStateSchema,
  SharedNoteKeySchema,
  SharedNoteMetaSchema,
  TaskContractSchema,
  TaskIsolationSchema,
  TeamTopologySchema,
  VerificationEvidenceSchema,
  WorkspaceTeamConfigSchema,
} from "../src/index.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(testDir, "../src");

const NOW = 1_735_300_000_000;
const LOCAL_AGENT = { hostId: "local", workspaceId: "ws-1", agentId: "ag-1" };
const REMOTE_AGENT = { hostId: "exusiai", workspaceId: "ws-win", agentId: "ag-cua" };

describe("@baton/protocol purity", () => {
  it("contains zero node:* imports, require(), or process.env references in src/", () => {
    const files = readdirSync(srcDir).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThanOrEqual(7);
    const forbidden = /from\s+["']node:|require\(|process\.env|\b(fs|crypto)\./;
    for (const file of files) {
      const content = readFileSync(path.join(srcDir, file), "utf8");
      expect(content, `purity violation in ${file}`).not.toMatch(forbidden);
    }
  });
});

describe("errors & KernelResult helpers", () => {
  it("constructs ok/err results and validates OrchError", () => {
    expect(ok(42)).toEqual({ ok: true, value: 42 });
    const failure = err("ERR_LEASE_REVOKED", "stale attempt", { attemptId: "a1" });
    expect(failure.ok).toBe(false);
    if (!failure.ok) {
      expect(OrchErrorSchema.parse(failure.error)).toEqual(failure.error);
    }
    expect(err("ERR_TIER_LIMIT", "tier limit exceeded", { mode: "delegation" }).ok).toBe(false);
    expect(() =>
      OrchErrorSchema.parse({ code: "ERR_UNKNOWN", message: "bad" }),
    ).toThrow();
  });
});

describe("AgentRef, flat TeamTopology, and 5-level isolation", () => {
  it("formats and compares cross-host AgentRefs", () => {
    expect(AgentRefSchema.parse(LOCAL_AGENT)).toEqual(LOCAL_AGENT);
    expect(AgentRefSchema.parse(REMOTE_AGENT)).toEqual(REMOTE_AGENT);
    expect(formatAgentRef(REMOTE_AGENT)).toBe("exusiai:ws-win:ag-cua");
    expect(agentRefEquals(LOCAL_AGENT, { ...LOCAL_AGENT })).toBe(true);
    expect(agentRefEquals(LOCAL_AGENT, REMOTE_AGENT)).toBe(false);
    expect(() =>
      AgentRefSchema.parse({ hostId: "", workspaceId: "ws", agentId: "ag" }),
    ).toThrow();
  });

  it("supports all 5 isolation strategies and aliases", () => {
    const expected = [
      "read-only",
      "shared-soft",
      "worktree",
      "remote-env",
      "remote-git",
    ];
    expect(TaskIsolationSchema.options).toEqual(expected);
    expect(IsolationStrategySchema.options).toEqual(expected);
    expect(() => TaskIsolationSchema.parse("docker")).toThrow();
  });

  it("parses flat TeamTopology roles and rejects legacy tier/route fields", () => {
    expect(REASONING_EFFORTS).toEqual(["minimal", "low", "medium", "high", "xhigh", "max"]);
    expect(ReasoningEffortSchema.options).toEqual(REASONING_EFFORTS);
    const role = {
      id: "engineer",
      permissions: "write" as const,
      allowBash: true,
      maxConcurrency: 4,
      enabledInModes: ["delegation", "team", "contract"],
      provider: "deepseek-harness-native",
      model: "byr/deepseek-flash-lb",
      thinking: "high" as const,
      whenToUse: "Implements slices",
    };
    const team = TeamTopologySchema.parse({
      id: "default-dev",
      name: "default-dev",
      description: "Flat squad",
      maxActiveMembers: 6,
      roles: [role, { ...role, id: "reviewer", permissions: "read-only", allowBash: false, maxConcurrency: 1 }],
    });
    expect(team.defaultMode).toBe("contract");
    expect(team.defaultGate).toBe("risk-gate");
    expect(team.mergeStrategy).toBe("rebase");
    expect(team.language).toBe("zh");
    expect(team.roles).toHaveLength(2);
    expect(team.roles[0]).toEqual({
      ...role,
      rolePrompt: DEFAULT_ROLE_PROMPTS.engineer,
    });
    expect(
      TeamTopologySchema.parse({
        id: "merge-dev",
        name: "merge-dev",
        mergeStrategy: "merge",
        roles: [role],
      }).mergeStrategy,
    ).toBe("merge");
    expect(
      TeamTopologySchema.parse({
        id: "remote",
        name: "remote",
        roles: [{ ...role, host: "exusiai" }],
      }).roles[0]?.host,
    ).toBe("exusiai");

    // Legacy CapabilityTier / anchors / dynamicRoles / OS fields are rejected.
    expect(() =>
      TeamTopologySchema.parse({
        name: "old",
        orchestratorTier: "lead",
        tiers: { lead: { summary: "old" } },
        anchors: [],
        dynamicRoles: [],
      }),
    ).toThrow();
    expect(() => TeamTopologySchema.parse({ id: "x", name: "x", roles: [] })).toThrow();
    expect(() =>
      TeamTopologySchema.parse({
        id: "dup",
        name: "dup",
        roles: [role, role],
      }),
    ).toThrow(/Duplicate role id/);
    expect(TeamRoleSchema.parse({ ...role, thinking: "minimal" }).thinking).toBe("minimal");
    expect(TeamRoleSchema.parse({ ...role, thinking: "max" }).thinking).toBe("max");
    expect(() =>
      TeamTopologySchema.parse({
        id: "bad-thinking",
        name: "bad-thinking",
        roles: [{ ...role, thinking: "turbo" }],
      }),
    ).toThrow();
    expect(() =>
      TeamTopologySchema.parse({
        id: "os",
        name: "os",
        roles: [{ ...role, os: "windows" }],
      }),
    ).toThrow();
  });
});

describe("TaskContract, VerificationEvidence, AttemptLease, and RunState", () => {
  it("parses both git-diff and artifact-bundle VerificationEvidence", () => {
    const gitDiff = VerificationEvidenceSchema.parse({
      kind: "git-diff",
      attemptId: "att-1",
      baseCommit: "abc123",
      resultTreeHash: "def456",
      actualChangedPaths: ["src/a.ts"],
      outOfScopeViolations: [],
      commandsRun: [
        {
          command: "pnpm test",
          exitCode: 0,
          passed: true,
          durationMs: 120,
          stdoutTail: "ok",
          stderrTail: "",
        },
      ],
      allPassed: true,
      verifiedAt: NOW,
    });
    expect(gitDiff.kind).toBe("git-diff");

    const sha = "a".repeat(64);
    const bundle = VerificationEvidenceSchema.parse({
      kind: "artifact-bundle",
      attemptId: "att-2",
      artifacts: [
        {
          path: "artifacts/win.png",
          mimeType: "image/png",
          bytes: 1024,
          sha256: sha,
          uploadedAt: NOW,
        },
      ],
      assertions: [{ name: "window visible", passed: true }],
      allPassed: true,
      verifiedAt: NOW,
    });
    expect(bundle.kind).toBe("artifact-bundle");

    // Reject bad sha256
    expect(() =>
      VerificationEvidenceSchema.parse({
        kind: "artifact-bundle",
        attemptId: "att-2",
        artifacts: [
          {
            path: "a.png",
            mimeType: "image/png",
            bytes: 1,
            sha256: "not-hex",
            uploadedAt: NOW,
          },
        ],
        assertions: [],
        allPassed: false,
        verifiedAt: NOW,
      }),
    ).toThrow();
  });

  it("supports host_offline lease status and full RunState", () => {
    expect(LeaseStatusSchema.options).toContain("host_offline");
    const lease = AttemptLeaseSchema.parse({
      attemptId: "att-1",
      taskId: "t1",
      role: "cua-1",
      agentRef: REMOTE_AGENT,
      leaseEpoch: 1,
      contractRevision: 1,
      baseCommit: null,
      worktreePath: null,
      branchName: null,
      status: "host_offline",
      startedAt: NOW,
      lastActivityAt: NOW,
    });
    expect(lease.status).toBe("host_offline");

    const task = TaskContractSchema.parse({
      id: "t1",
      grade: "contract",
      kind: "implementation",
      title: "Implement core",
      objective: "Build pure state machine",
      role: "lead-engineer",
      difficulty: "X",
      whyNotSplittable: "Atomic epoch invariants",
      inScope: ["packages/core/src/machine/dag.ts"],
      createdAt: NOW,
      updatedAt: NOW,
    });

    const state = RunStateSchema.parse({
      runId: "run-1",
      bootId: "boot-1",
      repoRoot: "/repo",
      baseBranch: "main",
      integrationBranch: "orch/run-1/main",
      teamName: "default-dev",
      mode: "contract",
      gate: "risk-gate",
      status: "active",
      language: "zh",
      captainRef: LOCAL_AGENT,
      tasks: { t1: task },
      leases: { "att-1": lease },
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(state.tasks["t1"]?.difficulty).toBe("X");
    expect(state.tasks["t1"]?.reviewQuorum).toBeUndefined();
    expect(state.tasks["t1"]?.rootTaskId).toBeUndefined();
    expect(state.mergeStrategy).toBe("rebase");
    expect(state.teamTopology).toBeUndefined();
    expect(state.runBaseHead).toBeNull();
    expect(state.runBaseSnapshotCommit).toBeNull();
    expect(state.testAuthorExempt).toBe(false);

    const baselineState = RunStateSchema.parse({
      ...state,
      runId: "run-baseline",
      runBaseHead: "head-1",
      runBaseSnapshotCommit: "snapshot-1",
      runBaseDirty: { "README.md": "hash-1" },
    });
    expect(baselineState.runBaseSnapshotCommit).toBe("snapshot-1");
    expect(baselineState.runBaseDirty).toEqual({ "README.md": "hash-1" });

    // B3: reviewQuorum (1 | 2) and rootTaskId optional fields on TaskContractSchema & NewTaskInputSchema
    const quorumTask = TaskContractSchema.parse({
      id: "t-quorum",
      grade: "contract",
      kind: "implementation",
      title: "Quorum task",
      objective: "Dual review required",
      role: "lead-engineer",
      reviewQuorum: 2,
      rootTaskId: "t-root",
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(quorumTask.reviewQuorum).toBe(2);
    expect(quorumTask.rootTaskId).toBe("t-root");

    expect(
      NewTaskInputSchema.parse({
        kind: "implementation",
        title: "Single quorum",
        objective: "One review",
        role: "lead-engineer",
        reviewQuorum: 1,
        rootTaskId: "t-root",
      }).reviewQuorum,
    ).toBe(1);
    const testAuthorInput = NewTaskInputSchema.parse({
      kind: "implementation",
      title: "Independent test author",
      objective: "Write isolated tests",
      role: "engineer-1",
      reviewQuorum: 0,
      reviewScope: "run",
      reviewTargetHead: "head-2",
      testAuthor: true,
      mergeAfter: ["B1"],
      riskGate: true,
    });
    expect(testAuthorInput).toMatchObject({
      reviewQuorum: 0,
      reviewScope: "run",
      reviewTargetHead: "head-2",
      testAuthor: true,
      mergeAfter: ["B1"],
      riskGate: true,
    });

    const queueWithoutMergeAfter = MergeQueueEntrySchema.parse({
      id: "mq-1",
      taskId: "B1",
      attemptId: "att-1",
      branchName: "orch/B1",
      resultTreeHash: "tree-1",
      status: "queued",
      enqueuedAt: NOW,
      updatedAt: NOW,
    });
    expect(queueWithoutMergeAfter.mergeAfter).toEqual([]);
    expect(queueWithoutMergeAfter.smokeCommandsRun).toEqual([]);
    expect(
      MergeQueueEntrySchema.parse({
        ...queueWithoutMergeAfter,
        mergeAfter: ["B0", "B1"],
        smokeCommandsRun: [
          {
            command: "pnpm",
            exitCode: 0,
            passed: true,
            durationMs: 17,
            stdoutTail: "smoke passed",
            stderrTail: "",
          },
        ],
      }),
    ).toMatchObject({
      mergeAfter: ["B0", "B1"],
      smokeCommandsRun: [
        {
          command: "pnpm",
          exitCode: 0,
          passed: true,
          durationMs: 17,
          stdoutTail: "smoke passed",
          stderrTail: "",
        },
      ],
    });

    expect(() =>
      TaskContractSchema.parse({
        id: "t-bad-q",
        grade: "contract",
        kind: "implementation",
        title: "Bad quorum",
        objective: "Invalid",
        role: "lead-engineer",
        reviewQuorum: 3,
        createdAt: NOW,
        updatedAt: NOW,
      }),
    ).toThrow();

    expect(() =>
      NewTaskInputSchema.parse({
        kind: "implementation",
        title: "Empty rootTaskId",
        objective: "Invalid",
        role: "lead-engineer",
        rootTaskId: "",
      }),
    ).toThrow();

    expect(() =>
      NewTaskInputSchema.parse({
        kind: "implementation",
        title: "Whitespace rootTaskId",
        objective: "Invalid",
        role: "lead-engineer",
        rootTaskId: "   ",
      }),
    ).toThrow();

    expect(() =>
      TaskContractSchema.parse({
        id: "t-ws-root",
        grade: "contract",
        kind: "implementation",
        title: "Whitespace rootTaskId",
        objective: "Invalid",
        role: "lead-engineer",
        rootTaskId: "  \t ",
        createdAt: NOW,
        updatedAt: NOW,
      }),
    ).toThrow();

    expect(
      NewTaskInputSchema.parse({
        kind: "implementation",
        title: "Trimmed rootTaskId",
        objective: "Valid",
        role: "lead-engineer",
        rootTaskId: "  t-root-trimmed  ",
      }).rootTaskId,
    ).toBe("t-root-trimmed");
  });

  it("parses WorkspaceTeamConfigSchema, rejects missing fields, and supports optional RunState.teamTopology", () => {
    const topology = {
      id: "ws-custom-team",
      name: "ws-custom-team",
      description: "Coordinates workspace run",
      defaultCaptainProfileId: "prof-cap",
      roles: [
        {
          id: "tech-lead",
          permissions: "read-only" as const,
          maxConcurrency: 1,
          enabledInModes: ["contract" as const],
          provider: "openai",
          model: "gpt-5",
          thinking: "high" as const,
          whenToUse: "Coordinates workspace run",
        },
        {
          id: "engineer",
          permissions: "write" as const,
          allowBash: true,
          maxConcurrency: 4,
          enabledInModes: ["delegation" as const, "team" as const, "contract" as const],
          provider: "byr",
          model: "deepseek-flash",
          whenToUse: "Implements changes",
        },
      ],
    };

    const full = WorkspaceTeamConfigSchema.parse({
      version: 1,
      id: "wst-1",
      baseTemplate: "default-dev",
      topology,
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(full.id).toBe("wst-1");
    expect(full.profile).toBeUndefined();
    expect(full.topology.defaultCaptainProfileId).toBe("prof-cap");
    expect(full.topology.defaultMode).toBe("contract");
    expect(full.topology.defaultGate).toBe("risk-gate");
    expect(full.topology.mergeStrategy).toBe("rebase");
    expect(full.topology.language).toBe("zh");

    // No workspace OCC provider/model/profile binding is required.
    const minimal = WorkspaceTeamConfigSchema.parse({
      version: 1,
      id: "wst-min",
      baseTemplate: "mixed-team",
      topology: { ...topology, defaultCaptainProfileId: undefined },
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(minimal.profile).toBeUndefined();
    expect(minimal.topology.defaultCaptainProfileId).toBeUndefined();

    // Missing required fields / wrong version rejected
    const baseValid = {
      version: 1,
      id: "wst-1",
      baseTemplate: "default-dev",
      profile: { provider: "openai" },
      topology,
      createdAt: NOW,
      updatedAt: NOW,
    };
    expect(() => WorkspaceTeamConfigSchema.parse({ ...baseValid, version: 2 })).toThrow();
    expect(() => WorkspaceTeamConfigSchema.parse({ ...baseValid, id: "" })).toThrow();
    expect(() => WorkspaceTeamConfigSchema.parse({ ...baseValid, baseTemplate: undefined })).toThrow();
    // Legacy workspace profile data is ignored, never used as a model fallback.
    expect(WorkspaceTeamConfigSchema.parse(baseValid).profile).toBeUndefined();
    expect(WorkspaceTeamConfigSchema.parse({ ...baseValid, profile: undefined }).profile).toBeUndefined();
    expect(WorkspaceTeamConfigSchema.parse({ ...baseValid, profile: {} }).profile).toBeUndefined();
    expect(() => WorkspaceTeamConfigSchema.parse({ ...baseValid, topology: undefined })).toThrow();
    expect(() => WorkspaceTeamConfigSchema.parse({ ...baseValid, createdAt: undefined })).toThrow();
    expect(() => WorkspaceTeamConfigSchema.parse({ ...baseValid, updatedAt: undefined })).toThrow();

    // RunState optional teamTopology compatibility
    const runWithSnapshot = RunStateSchema.parse({
      runId: "run-snap",
      bootId: "boot-1",
      repoRoot: "/repo",
      baseBranch: "main",
      integrationBranch: "orch/run-snap/main",
      teamName: "ws-custom-team",
      teamTopology: topology,
      mode: "contract",
      gate: "risk-gate",
      status: "active",
      language: "en",
      captainRef: LOCAL_AGENT,
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(runWithSnapshot.teamTopology?.name).toBe("ws-custom-team");
    expect(runWithSnapshot.teamTopology?.roles.map((role) => role.id)).toEqual([
      "tech-lead",
      "engineer",
    ]);
  });
});

describe("CommLog, CaptainOutbox, SharedNotes & legacy snapshot compatibility", () => {
  it("validates shared note keys, CommLogEntry, and CaptainOutboxItem", () => {
    expect(SharedNoteKeySchema.parse("auth-spike_v1.2")).toBe("auth-spike_v1.2");
    expect(() => SharedNoteKeySchema.parse("../escape")).toThrow();
    expect(() => SharedNoteKeySchema.parse("bad/key")).toThrow();
    expect(() => SharedNoteKeySchema.parse("")).toThrow();

    const meta = SharedNoteMetaSchema.parse({
      key: "auth-spike",
      title: "Auth boundary notes",
      authorRole: "researcher-1",
      updatedByRole: "researcher-1",
      revision: 1,
      bytes: 128,
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(meta.revision).toBe(1);

    const entry = CommLogEntrySchema.parse({
      seq: 1,
      runId: "run-1",
      at: NOW,
      direction: "member_to_captain",
      fromRole: "engineer-1",
      toRole: "captain",
      kind: "blocker",
      text: "missing db env",
      refs: ["note:auth-spike"],
    });
    expect(entry.deliveryStatus).toBe("logged");
    expect(entry.taskId).toBeNull();

    const item = CaptainOutboxItemSchema.parse({
      id: "out-1",
      seq: 1,
      createdAt: NOW,
      source: "member_report",
      kind: "question",
      fromRole: "engineer-1",
      text: "cursor vs page_token?",
      wakeRequired: true,
    });
    expect(item.status).toBe("pending");
    expect(item.retryCount).toBe(0);
  });

  it("strips obsolete board/mailbox fields when loading legacy RunState snapshots", () => {
    const parsed = RunStateSchema.parse({
      runId: "run-legacy",
      bootId: "boot-1",
      repoRoot: "/repo",
      baseBranch: "main",
      integrationBranch: "orch/run-legacy/main",
      teamName: "default-dev",
      mode: "contract",
      gate: "risk-gate",
      status: "active",
      language: "zh",
      captainRef: LOCAL_AGENT,
      boardSeq: 12,
      members: {
        "engineer-1": {
          role: "engineer-1",
          tier: "fast-coder",
          agentRef: LOCAL_AGENT,
          transportMode: "direct-mcp",
          state: "idle",
          subscribedChannels: ["#announcements", "#channel/api"],
          unreadBoardSeq: 7,
          pendingMailbox: [],
          spawnedAt: NOW,
          lastSeenAt: NOW,
        },
      },
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(parsed.commSeq).toBe(0);
    expect(parsed.captainWakePaused).toBe(false);
    expect(parsed.captainOutbox).toEqual([]);
    expect(parsed.sharedNotes).toEqual({});
    expect(parsed.members["engineer-1"]?.pendingDeliveries).toEqual([]);
  });
});

describe("7 captain tools + 5 member tools + unified metadata + OrchEvent", () => {
  it("exposes exact 7 captain and 5 member tool names (orch_role removed) and validates schemas", () => {
    expect(CAPTAIN_TOOL_NAMES).toEqual([
      "orch_status",
      "orch_run",
      "orch_tasks",
      "orch_message",
      "orch_note",
      "orch_merge",
      "orch_approve",
    ]);
    expect(CAPTAIN_TOOL_NAMES).not.toContain("orch_role");
    expect(Object.keys(CAPTAIN_TOOL_SCHEMAS)).toEqual([...CAPTAIN_TOOL_NAMES]);
    expect(Object.keys(CAPTAIN_TOOL_METADATA)).toEqual([...CAPTAIN_TOOL_NAMES]);
    expect(MEMBER_TOOL_NAMES).toHaveLength(6);
    expect(Object.keys(MEMBER_TOOL_SCHEMAS)).toEqual([...MEMBER_TOOL_NAMES]);
    expect(Object.keys(MEMBER_TOOL_METADATA)).toEqual([...MEMBER_TOOL_NAMES]);

    // Enforce whyNotSplittable for X difficulty
    expect(() =>
      NewTaskInputSchema.parse({
        kind: "implementation",
        title: "Hard core",
        objective: "Do it",
        role: "lead-engineer",
        difficulty: "X",
      }),
    ).toThrow(/whyNotSplittable/);

    expect(
      NewTaskInputSchema.parse({
        kind: "implementation",
        title: "Hard core",
        objective: "Do it",
        role: "lead-engineer",
        difficulty: "X",
        whyNotSplittable: "Shared mutex invariants",
      }).difficulty,
    ).toBe("X");

    expect(
      CAPTAIN_TOOL_SCHEMAS.orch_run.parse({
        action: "create",
        teamName: "default-dev",
        mode: "contract",
        mergeStrategy: "merge",
      }).action,
    ).toBe("create");
    const strategyChange = CAPTAIN_TOOL_SCHEMAS.orch_run.parse({
      action: "set_merge_strategy",
      runId: "run-1",
      mergeStrategy: "merge",
    });
    expect(strategyChange.action).toBe("set_merge_strategy");
    expect(() =>
      CAPTAIN_TOOL_SCHEMAS.orch_run.parse({
        action: "set_merge_strategy",
        runId: "run-1",
        mergeStrategy: "octopus",
      }),
    ).toThrow();

    expect(
      CAPTAIN_TOOL_SCHEMAS.orch_tasks.parse({
        action: "promote",
        runId: "run-1",
        taskId: "t1",
        inScope: ["src/a.ts"],
        acceptance: ["passes"],
      }).action,
    ).toBe("promote");

    expect(
      MEMBER_TOOL_SCHEMAS.member_task.parse({
        action: "done",
        runId: "run-1",
        taskId: "t1",
        attemptId: "att-1",
        summary: "completed",
        assertions: [{ name: "dialog closed", passed: true }],
      }).action,
    ).toBe("done");

    expect(
      MEMBER_TOOL_SCHEMAS.member_verdict.parse({
        runId: "run-1",
        taskId: "r1",
        attemptId: "att-r1",
        verdict: "needs_revision",
        summary: "missing test",
        findings: [
          {
            id: "F1",
            severity: "high",
            problem: "unchecked null",
            requiredFix: "add guard",
          },
        ],
      }).verdict,
    ).toBe("needs_revision");

    expect(() =>
      MEMBER_TOOL_SCHEMAS.member_verdict.parse({
        runId: "run-1",
        taskId: "r1",
        attemptId: "att-r1",
        verdict: "invalid",
        summary: "bad",
      }),
    ).toThrow();
  });

  it("validates OrchEvent variants including lease.host_offline", () => {
    const finalReview = OrchEventSchema.parse({
      seq: 6,
      runId: "run-1",
      at: NOW,
      type: "review.verdict",
      taskId: "review-run",
      reviewScope: "run",
      reviewTargetHead: "tree-2",
      verdict: "pass",
    });
    expect(finalReview).toMatchObject({
      type: "review.verdict",
      reviewScope: "run",
      reviewTargetHead: "tree-2",
    });
    expect(finalReview.reviewedTaskId).toBeUndefined();

    const ev = OrchEventSchema.parse({
      seq: 7,
      runId: "run-1",
      at: NOW,
      type: "lease.host_offline",
      taskId: "t9",
      attemptId: "att-9",
      hostId: "exusiai",
    });
    expect(ev.type).toBe("lease.host_offline");
    expect(
      OrchEventSchema.parse({
        seq: 8,
        runId: "run-1",
        at: NOW,
        type: "run.merge_strategy_changed",
        from: "rebase",
        to: "merge",
      }).type,
    ).toBe("run.merge_strategy_changed");
    expect(
      OrchEventSchema.parse({
        seq: 9,
        runId: "run-1",
        at: NOW,
        type: "captain.wake_paused",
        reason: "user_canceled",
      }).type,
    ).toBe("captain.wake_paused");
    expect(
      OrchEventSchema.parse({
        seq: 10,
        runId: "run-1",
        at: NOW,
        type: "captain.batch_delivered",
        batchId: "batch-1",
        count: 3,
        droppedCount: 1,
      }).type,
    ).toBe("captain.batch_delivered");
    expect(
      OrchEventSchema.parse({
        seq: 11,
        runId: "run-1",
        at: NOW,
        type: "note.updated",
        key: "auth-spike",
        title: "Auth",
        authorRole: "engineer-1",
        revision: 1,
        bytes: 42,
      }).type,
    ).toBe("note.updated");
    expect(() =>
      OrchEventSchema.parse({
        seq: 1,
        runId: "run-1",
        at: NOW,
        type: "not.a.real.event",
      }),
    ).toThrow();
  });
});
