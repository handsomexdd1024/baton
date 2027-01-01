import { describe, expect, it } from "vitest";
import {
  buildMemberSystemPrompt,
  buildStaticCaptainSystemPrompt,
  computePromptFingerprint,
  resolveRolePresetPrompt,
} from "@baton/core";
import {
  DEFAULT_STANDARD_TEAM,
  TeamRoleSchema,
  TeamTopologySchema,
  type PromptLanguage,
  type TeamRole,
  type TeamTopology,
} from "@baton/protocol";
import { registerOrchestratorHooks } from "../server/hooks.js";
import {
  appendNativeOrchestration,
  nativeProfileLaunchConfig,
  readNativeAgentProfile,
} from "../server/native-profiles.js";
import type { PaseoApi } from "../server/live-paseo.js";
import { makeTeamRole, makeTopology } from "../../core/test/fixtures.js";

type HookFn = (payload: unknown, ctx: unknown) => unknown;

const NOW_TS = 1_735_300_000_000;

function makeDirectRole(overrides?: Partial<TeamRole>): TeamRole {
  return TeamRoleSchema.parse({
    id: "engineer",
    permissions: "write",
    allowBash: true,
    maxConcurrency: 1,
    enabledInModes: ["contract"],
    provider: "deepseek-harness-native",
    model: "byr/deepseek-flash-lb",
    thinking: "high",
    whenToUse: "Implements task slices.",
    ...overrides,
  });
}

function makeProfileRole(overrides?: Partial<TeamRole>): TeamRole {
  return TeamRoleSchema.parse({
    id: "reviewer",
    permissions: "read-only",
    maxConcurrency: 1,
    enabledInModes: ["contract"],
    profileId: "cua-windows",
    whenToUse: "Independent review with native profile.",
    ...overrides,
  });
}

function makeTeam(roles: TeamRole[], language: PromptLanguage = "en"): TeamTopology {
  return TeamTopologySchema.parse({
    id: "prompt-team",
    name: "prompt-team",
    description: "Role prompt injection fixture team",
    language,
    roles,
  });
}

interface HookHarness {
  open: HookFn;
  dispose: () => void;
  setTeams: (teams: Record<string, TeamTopology>) => void;
}

function createHookHarness(options: {
  runState?: unknown;
  teams?: Record<string, TeamTopology>;
  language?: PromptLanguage;
}): HookHarness {
  const hooks = new Map<string, HookFn[]>();
  const server = {
    addHook(name: string, fn: HookFn) {
      const list = hooks.get(name) ?? [];
      list.push(fn);
      hooks.set(name, list);
      return () => undefined;
    },
  };
  let teams = options.teams ?? {};
  const engine = {
    now: () => NOW_TS,
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    getRun: async (runId: string) => {
      const state = options.runState as { runId?: string } | undefined;
      if (!state) return null;
      return state.runId === undefined || state.runId === runId ? state : null;
    },
    deps: {
      loadTeams: async () => teams,
      defaultLanguage: options.language ?? "en",
      store: {
        listRunIds: async () => [],
        loadSnapshot: async () => null,
      },
    },
  };
  const handle = registerOrchestratorHooks(server as never, {
    engine: engine as never,
    router: {} as never,
    resolveWorkspaceTeam: async () => null,
  });
  return {
    open: hooks.get("agent.open.before")![0]!,
    dispose: () => handle.dispose(),
    setTeams: (next) => {
      teams = next;
    },
  };
}

function memberOpenRequest(args: {
  role: string;
  runId: string;
  prompt?: string[];
  agentId?: string;
}) {
  return {
    request: {
      agentId: args.agentId ?? `agent-${args.role}`,
      workspaceId: "ws-role-prompt",
      provider: "deepseek-harness-native",
      cwd: "/tmp/role-prompt-repo",
      reason: "initial",
      purpose: "task",
      title: args.role,
      labels: {
        orchestrator: "member",
        "orchestrator.run": args.runId,
        "orchestrator.role": args.role,
      },
      metadata: {},
      capabilities: {
        appendSystemPrompt: true,
        tools: false,
        mcpServers: false,
        disabledTools: [],
      },
      tools: [],
      env: {},
      mcpServers: {},
      ...(args.prompt !== undefined ? { appendSystemPrompt: args.prompt } : {}),
    },
  };
}

function captainOpenRequest(args: {
  agentId: string;
  workspaceId: string;
  title: string;
  metadata?: Record<string, unknown>;
}) {
  return {
    request: {
      agentId: args.agentId,
      workspaceId: args.workspaceId,
      provider: "openai",
      cwd: "/tmp/role-prompt-repo",
      reason: "initial",
      purpose: "chat",
      title: args.title,
      labels: { orchestrator: "captain" },
      metadata: args.metadata ?? {},
      capabilities: {
        appendSystemPrompt: true,
        tools: false,
        mcpServers: false,
        disabledTools: [],
      },
      tools: [],
      env: {},
      mcpServers: {},
    },
  };
}

async function openMemberPrompt(
  harness: HookHarness,
  args: { role: string; runId: string; prompt?: string[] },
): Promise<string[]> {
  const opened = (await harness.open(memberOpenRequest(args), { paseo: {} })) as {
    appendSystemPrompt?: string[];
  };
  return opened.appendSystemPrompt ?? [];
}

describe("rolePrompt injection end-to-end through agent.open.before", () => {
  it("injects a direct role's custom rolePrompt trimmed, preserving existing append prompts", async () => {
    const topology = makeTeam([
      makeDirectRole({
        id: "prompt-direct",
        rolePrompt: "  Custom direct role instructions.  ",
      }),
    ]);
    const harness = createHookHarness({
      runState: {
        runId: "run-custom",
        teamName: "prompt-team",
        language: "en",
        teamTopology: topology,
      },
      teams: { "prompt-team": topology },
    });

    try {
      const prompts = await openMemberPrompt(harness, {
        role: "prompt-direct-1",
        runId: "run-custom",
        prompt: ["EXISTING PROMPT"],
      });
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).toBe("EXISTING PROMPT");
      expect(prompts[1]).toContain(
        "Role instructions:\nCustom direct role instructions.",
      );
      expect(prompts[1]).not.toContain("  Custom direct role instructions.  ");
      expect(prompts[1]).not.toContain("(no extra role instructions)");
      expect(prompts[1]).toContain("Role config:");
      expect(prompts[1]).toContain("deepseek-harness-native");
      expect(prompts[1]).toContain("byr/deepseek-flash-lb");
    } finally {
      harness.dispose();
    }
  });

  it("injects default standard-team rolePrompt and falls back for blank or unset rolePrompt", async () => {
    const defaultEngineer = DEFAULT_STANDARD_TEAM.roles.find(
      (role) => role.id === "engineer",
    )!;
    expect(defaultEngineer.rolePrompt).toBeTruthy();

    const harness = createHookHarness({
      runState: {
        runId: "run-default",
        teamName: DEFAULT_STANDARD_TEAM.name,
        language: "zh",
        teamTopology: DEFAULT_STANDARD_TEAM,
      },
      teams: { [DEFAULT_STANDARD_TEAM.name]: DEFAULT_STANDARD_TEAM },
      language: "zh",
    });

    try {
      const defaultPrompts = await openMemberPrompt(harness, {
        role: "engineer-1",
        runId: "run-default",
      });
      expect(defaultPrompts).toHaveLength(1);
      expect(defaultPrompts[0]).toContain(
        `角色专属指令：\n${defaultEngineer.rolePrompt}`,
      );
      expect(defaultPrompts[0]).not.toContain("（无额外角色指令）");
    } finally {
      harness.dispose();
    }

    const blankTopology = makeTeam([
      makeDirectRole({ id: "prompt-blank", rolePrompt: "   \n\t  " }),
      makeDirectRole({ id: "prompt-unset", rolePrompt: undefined }),
    ]);
    const blankHarness = createHookHarness({
      runState: {
        runId: "run-blank",
        teamName: "prompt-team",
        language: "en",
        teamTopology: blankTopology,
      },
      teams: { "prompt-team": blankTopology },
    });

    try {
      for (const role of ["prompt-blank", "prompt-unset"]) {
        const prompts = await openMemberPrompt(blankHarness, {
          role,
          runId: "run-blank",
        });
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain("(no extra role instructions)");
        expect(prompts[0]).not.toContain("Role instructions:");
      }
      // The blank rolePrompt stays blank when resolved for direct prompts.
      expect(resolveRolePresetPrompt(blankTopology.roles[0]!)).toBe("");
      expect(resolveRolePresetPrompt(blankTopology.roles[1]!)).toBe("");
    } finally {
      blankHarness.dispose();
    }
  });

  it("ignores residual rolePrompt for profile-bound roles and preserves native profile prompt order", async () => {
    const profileRole = makeProfileRole({
      id: "prompt-profile",
      rolePrompt: "  RESIDUAL_PROFILE_ROLE_PROMPT_SHOULD_NOT_INJECT  ",
    });
    const topology = makeTeam([
      makeDirectRole({ id: "prompt-direct", rolePrompt: "Direct role instructions." }),
      profileRole,
    ]);
    const harness = createHookHarness({
      runState: {
        runId: "run-profile",
        teamName: "prompt-team",
        language: "en",
        teamTopology: topology,
      },
      teams: { "prompt-team": topology },
    });

    try {
      const hooksPrompts = await openMemberPrompt(harness, {
        role: "prompt-profile",
        runId: "run-profile",
        prompt: ["PROFILE PROMPT"],
      });
      expect(hooksPrompts).toHaveLength(2);
      expect(hooksPrompts[0]).toBe("PROFILE PROMPT");
      expect(hooksPrompts[1]).toContain("(no extra role instructions)");
      expect(hooksPrompts[1]).not.toContain(
        "RESIDUAL_PROFILE_ROLE_PROMPT_SHOULD_NOT_INJECT",
      );
      expect(hooksPrompts[1]).toContain("Profile:cua-windows");
      expect(hooksPrompts.join("\n\n")).toMatch(
        /^PROFILE PROMPT\n\nYou are member prompt-profile/,
      );
    } finally {
      harness.dispose();
    }

    // Native profile path: rolePrompt is dropped from the member prompt and the
    // profile system prompt stays first with Baton appended afterwards.
    const nativeProfile = {
      id: "cua-windows",
      name: "Windows GUI tester",
      provider: "custom-provider",
      model: "native-model",
      systemPrompt: "PROFILE PROMPT",
    };
    const api = {
      config: { get: async () => ({ config: { agentProfiles: [nativeProfile] } }) },
    } as unknown as PaseoApi;
    const profile = await readNativeAgentProfile(api, "cua-windows");
    const config = nativeProfileLaunchConfig(profile);
    expect(resolveRolePresetPrompt(profileRole)).toBe("");

    const memberPrompt = buildMemberSystemPrompt(
      "prompt-profile",
      profileRole,
      resolveRolePresetPrompt(profileRole),
      "en",
      "prompt-team",
    );
    expect(memberPrompt).toContain("(no extra role instructions)");
    expect(memberPrompt).not.toContain(
      "RESIDUAL_PROFILE_ROLE_PROMPT_SHOULD_NOT_INJECT",
    );

    const appended = appendNativeOrchestration({
      config,
      systemPrompt: memberPrompt,
    });
    expect(appended.systemPrompt).toBe(`PROFILE PROMPT\n\n${memberPrompt}`);
    // appendNativeOrchestration must not mutate the base launch config.
    expect(config.systemPrompt).toBe("PROFILE PROMPT");
  });

  it("keeps the Captain static prefix cache byte-identical regardless of rolePrompt changes and session metadata", async () => {
    const baseRoles = [
      makeDirectRole({ id: "engineer", rolePrompt: "First engineer prompt." }),
      makeProfileRole({ id: "reviewer", rolePrompt: "First reviewer prompt." }),
    ];
    const topologyV1 = makeTeam(baseRoles, "en");
    const harness = createHookHarness({ teams: { "prompt-team": topologyV1 } });

    try {
      const resA = (await harness.open(
        captainOpenRequest({
          agentId: "cap-a",
          workspaceId: "ws-a",
          title: "Session A",
        }),
        { paseo: {} },
      )) as { appendSystemPrompt?: string[] };
      expect(resA.appendSystemPrompt?.length).toBeGreaterThanOrEqual(1);

      const topologyV2 = TeamTopologySchema.parse({
        ...topologyV1,
        // Same name/description, completely different rolePrompt values.
        roles: baseRoles.map((role) => ({
          ...role,
          rolePrompt: `CHANGED_${role.id.toUpperCase()}_STATIC_PREFIX_PROMPT`,
        })),
      });
      const resB = (await harness.open(
        captainOpenRequest({
          agentId: "cap-b",
          workspaceId: "ws-b",
          title: "Completely Different Session Title",
          metadata: { extra: 42 },
        }),
        { paseo: {} },
      )) as { appendSystemPrompt?: string[] };

      // Even after swapping rolePrompt on both roles, the prefix bytes and hash stay fixed.
      harness.setTeams({ "prompt-team": topologyV2 });
      const resC = (await harness.open(
        captainOpenRequest({
          agentId: "cap-c",
          workspaceId: "ws-c",
          title: "Third Session",
          metadata: { unrelated: true },
        }),
        { paseo: {} },
      )) as { appendSystemPrompt?: string[] };

      const expectedPrefix = buildStaticCaptainSystemPrompt(
        [{ name: "prompt-team", description: topologyV1.description }],
        "en",
      );
      const prefixA = resA.appendSystemPrompt![0]!;
      const prefixB = resB.appendSystemPrompt![0]!;
      const prefixC = resC.appendSystemPrompt![0]!;
      expect(prefixA).toBe(expectedPrefix);
      expect(prefixB).toBe(prefixA);
      expect(prefixC).toBe(prefixA);
      expect(computePromptFingerprint(prefixA)).toBe(
        computePromptFingerprint(expectedPrefix),
      );
      expect(computePromptFingerprint(prefixB)).toBe(
        computePromptFingerprint(prefixA),
      );
      expect(computePromptFingerprint(prefixC)).toBe(
        computePromptFingerprint(prefixA),
      );

      // None of the direct/profile rolePrompt values leak into the static prefix.
      for (const prefix of [prefixA, prefixB, prefixC]) {
        expect(prefix).not.toContain("First engineer prompt.");
        expect(prefix).not.toContain("First reviewer prompt.");
        expect(prefix).not.toContain("CHANGED_ENGINEER_STATIC_PREFIX_PROMPT");
        expect(prefix).not.toContain("CHANGED_REVIEWER_STATIC_PREFIX_PROMPT");
      }
    } finally {
      harness.dispose();
    }
  });
});
