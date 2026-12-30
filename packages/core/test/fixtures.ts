import {
  AgentRef,
  NewTaskInput,
  RunState,
  RunStateSchema,
  TeamTopology,
  TeamTopologySchema,
  HostRouteProfile,
  HostRouteProfileSchema,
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
    tier: "dev",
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

export function makeTopology(
  overrides?: Partial<TeamTopology>,
): TeamTopology {
  return TeamTopologySchema.parse({
    version: 1,
    name: "default-dev",
    description: "Standard orchestrator dev team",
    orchestratorTier: "lead",
    maxActiveMembers: 6,
    tiers: {
      lead: { summary: "Coordinates run", forbid: ["edit-prod-code"] },
      dev: { summary: "Implements slices" },
      reviewer: { summary: "Independent verification", forbid: ["self-review"] },
      cua: {
        summary: "Windows GUI automation",
        requiredCapabilities: ["gui", "windows"],
      },
    },
    anchors: [
      {
        role: "architect",
        tier: "lead",
        singleton: true,
        isolation: "read-only",
        toolPolicy: "read-only",
        instructions: "Freeze contracts before Phase 2.",
      },
    ],
    dynamicRoles: [
      {
        pattern: "engineer-*",
        tier: "dev",
        upgradeTiers: ["lead"],
        maxInstances: 4,
        isolation: "worktree",
        toolPolicy: "scoped-writer",
        instructions: "Flush incrementally to disk.",
      },
    ],
    ...overrides,
  });
}

export function makeRouteProfile(
  overrides?: Partial<HostRouteProfile>,
): HostRouteProfile {
  return HostRouteProfileSchema.parse({
    version: 1,
    mcpAdvertiseHost: "127.0.0.1",
    mcpPort: 4310,
    toolPolicies: {
      "read-only": {
        allowWrite: false,
        enforceTaskInScope: false,
        allowShell: ["git-read"],
        allowNetwork: false,
      },
      "scoped-writer": {
        allowWrite: true,
        enforceTaskInScope: true,
        allowShell: ["build", "test"],
        allowNetwork: false,
      },
    },
    tiers: {
      lead: {
        host: "local",
        os: "linux",
        capabilities: ["code"],
        transportMode: "direct-mcp",
        toolPolicy: "read-only",
        primary: { provider: "openai", model: "gpt-5", reasoningEffort: "high" },
        fallback: [
          {
            provider: "anthropic",
            model: "claude-sonnet-4",
            reasoningEffort: "medium",
            on: ["RATE_LIMIT", "TIMEOUT"],
          },
          {
            provider: "google",
            model: "gemini-pro",
            on: ["RATE_LIMIT", "QUOTA", "SERVER"],
          },
        ],
        maxConcurrency: 2,
      },
      dev: {
        host: "local",
        os: "linux",
        capabilities: ["code", "test"],
        transportMode: "direct-mcp",
        toolPolicy: "scoped-writer",
        primary: { provider: "byr", model: "deepseek-flash", reasoningEffort: "high" },
        fallback: [],
        maxConcurrency: 3,
      },
      reviewer: {
        host: "local",
        os: "linux",
        capabilities: ["code"],
        transportMode: "direct-mcp",
        toolPolicy: "read-only",
        primary: { provider: "google", model: "gemini-helium", reasoningEffort: "high" },
        fallback: [],
        maxConcurrency: 2,
      },
      cua: {
        host: "exusiai",
        os: "windows",
        capabilities: ["gui"],
        transportMode: "direct-mcp",
        toolPolicy: "scoped-writer",
        primary: { provider: "openai", model: "gpt-5", reasoningEffort: "medium" },
        fallback: [],
        maxConcurrency: 1,
      },
    },
    ...overrides,
  });
}
