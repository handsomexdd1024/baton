import {
  AgentRef,
  NewTaskInput,
  RunState,
  RunStateSchema,
  TeamRole,
  TeamRoleSchema,
  TeamTopology,
  TeamTopologySchema,
} from "@baton/protocol";

export const NOW = 1_735_300_000_000;

export const CAPTAIN_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-main",
  agentId: "ag-captain",
};

export const DEV_A_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-main",
  agentId: "ag-eng-1",
};

export const DEV_B_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-main",
  agentId: "ag-eng-2",
};

export const REVIEWER_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-main",
  agentId: "ag-rev-1",
};

export const REMOTE_WIN_REF: AgentRef = {
  hostId: "exusiai",
  workspaceId: "ws-win",
  agentId: "ag-cua-1",
};

export function makeRunState(overrides?: Partial<RunState>): RunState {
  return RunStateSchema.parse({
    runId: "run-test-1",
    bootId: "boot-1",
    repoRoot: "/repo",
    baseBranch: "main",
    integrationBranch: "orch/run-test-1/main",
    teamName: "default-dev",
    mode: "contract",
    testAuthorExempt: true,
    gate: "risk-gate",
    status: "active",
    language: "zh",
    captainRef: CAPTAIN_REF,
    tasks: {},
    leases: {},
    members: {},
    approvals: {},
    mergeQueue: [],
    commSeq: 0,
    captainWakePaused: false,
    captainOutbox: [],
    captainDedupKeys: [],
    sharedNotes: {},
    eventSeq: 0,
    integrationSmokeCommands: ["pnpm test"],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  });
}

export function makeTaskInput(
  overrides: Partial<NewTaskInput> & Pick<NewTaskInput, "title">,
): NewTaskInput {
  return {
    grade: "contract",
    kind: "implementation",
    objective: `Objective for ${overrides.title}`,
    role: "engineer-1",
    after: [],
    difficulty: "M",
    inScope: ["packages/core/src/example.ts"],
    outOfScope: [],
    acceptance: ["passes checks"],
    verifyCommands: ["pnpm test"],
    maxRepairRounds: 2,
    planApprovalRequired: false,
    ...overrides,
  };
}

export function makeMember(
  role: string,
  agentRef: AgentRef,
  overrides?: Partial<RunState["members"][string]>,
): RunState["members"][string] {
  return {
    role,
    agentRef,
    state: "idle",
    activeTaskId: null,
    activeAttemptId: null,
    transportMode: "direct-mcp",
    degradedCapabilities: [],
    pendingDeliveries: [],
    spawnedAt: NOW,
    lastSeenAt: NOW,
    ...overrides,
  };
}

export const DEFAULT_TEST_TEAM_ROLE: TeamRole = {
  id: "engineer",
  permissions: "write",
  allowBash: true,
  maxConcurrency: 4,
  enabledInModes: ["delegation", "team", "contract"],
  provider: "byr",
  model: "deepseek-flash",
  thinking: "high",
  whenToUse: "Implements task slices and flushes work incrementally.",
};

/** Flat TeamRole fixture helper for backend/core tests. */
export function makeTeamRole(overrides?: Partial<TeamRole>): TeamRole {
  return TeamRoleSchema.parse({
    ...DEFAULT_TEST_TEAM_ROLE,
    ...overrides,
  });
}

export function makeTopology(
  overrides?: Partial<TeamTopology>,
): TeamTopology {
  return TeamTopologySchema.parse({
    id: "default-dev",
    name: "default-dev",
    description: "Standard orchestrator dev team",
    defaultMode: "contract",
    defaultGate: "risk-gate",
    mergeStrategy: "rebase",
    language: "zh",
    maxActiveMembers: 6,
    roles: [
      makeTeamRole({
        id: "researcher",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        provider: "byr",
        model: "deepseek-flash-fast",
        thinking: "medium",
        whenToUse: "Scopes the codebase and gathers evidence before implementation.",
      }),
      makeTeamRole({
        id: "tech-lead",
        permissions: "write",
        allowBash: true,
        maxConcurrency: 1,
        enabledInModes: ["contract"],
        provider: "openai",
        model: "gpt-5",
        thinking: "high",
        whenToUse: "Freezes contracts and coordinates the run.",
      }),
      makeTeamRole(),
      makeTeamRole({
        id: "debugger",
        permissions: "write",
        allowBash: true,
        maxConcurrency: 1,
        enabledInModes: ["team", "contract"],
        provider: "byr",
        model: "deepseek-flash-builder",
        thinking: "high",
        whenToUse: "Reproduces and fixes failing verification attempts.",
      }),
      makeTeamRole({
        id: "reviewer",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        enabledInModes: ["team", "contract"],
        provider: "google",
        model: "gemini-helium",
        thinking: "high",
        whenToUse: "Provides independent verification and review.",
      }),
    ],
    ...overrides,
  });
}
