import { describe, expect, it } from "vitest";
import {
  buildMemberSystemPrompt,
  resolveRolePresetPrompt,
} from "@baton/core";
import {
  appendNativeOrchestration,
  nativeProfileLaunchConfig,
  readNativeAgentProfile,
} from "../server/native-profiles.js";
import { registerOrchestratorHooks } from "../server/hooks.js";
import type { PaseoApi } from "../server/live-paseo.js";
import { makeTeamRole, makeTopology } from "../../core/test/fixtures.js";

function apiWithProfiles(agentProfiles: unknown): PaseoApi {
  return { config: { get: async () => ({ config: { agentProfiles } }) } } as unknown as PaseoApi;
}

const nativeProfile = {
  id: "cua-windows",
  name: "Windows GUI tester",
  provider: "custom-provider",
  model: "native-model",
  modeId: "unattended",
  thinkingOptionId: "xhigh",
  featureValues: { guiMode: true },
  options: { fast_mode: true },
  toolPolicy: { unmatched: "ask", rules: [] },
  systemPrompt: "PROFILE PROMPT",
  notes: "Use for Windows GUI work.",
  mcpServers: { windows: { type: "http", url: "http://windows.test/mcp" } },
};

describe("native Paseo AgentProfile launch settings", () => {
  it("reads the selected host profile by stable ID and copies every supported native field", async () => {
    const profile = await readNativeAgentProfile(apiWithProfiles([nativeProfile]), "cua-windows");
    expect(nativeProfileLaunchConfig(profile)).toEqual({
      provider: "custom-provider/native-model",
      modeId: "unattended",
      thinkingOptionId: "xhigh",
      featureValues: { guiMode: true },
      options: { fast_mode: true },
      toolPolicy: { unmatched: "ask", rules: [] },
      systemPrompt: "PROFILE PROMPT",
      mcpServers: nativeProfile.mcpServers,
    });
  });

  it("supports a provider-only native profile and does not mutate the host MCP object on append", async () => {
    const { mcpServers, ...providerOnly } = nativeProfile;
    const profile = await readNativeAgentProfile(
      apiWithProfiles([{ ...providerOnly, model: undefined }]),
      "cua-windows",
    );
    const config = nativeProfileLaunchConfig(profile);
    expect(config.provider).toBe("custom-provider");
    expect(config.mcpServers).toBeUndefined();
    const appended = appendNativeOrchestration({
      config,
      systemPrompt: "TASK CONTRACT",
      mcpEndpoint: { url: "http://192.168.13.3:18787/mcp/team/token", bearerToken: "token" },
    });
    expect(appended.systemPrompt).toBe("PROFILE PROMPT\n\nTASK CONTRACT");
    expect(appended.mcpServers?.orchestrator).toMatchObject({ type: "http", url: "http://192.168.13.3:18787/mcp/team/token" });
    expect(config.systemPrompt).toBe("PROFILE PROMPT");
    expect(config.mcpServers).toBeUndefined();
  });

  it("fails closed for an absent profile, an unreadable catalog or a reserved MCP key", async () => {
    await expect(readNativeAgentProfile(apiWithProfiles([]), "missing")).rejects.toThrow("ERR_ROLE_UNRESOLVED");
    const unreadable = { config: { get: async () => { throw new Error("offline"); } } } as unknown as PaseoApi;
    await expect(readNativeAgentProfile(unreadable, "cua-windows")).rejects.toThrow("ERR_ROLE_UNRESOLVED");
    const profile = await readNativeAgentProfile(apiWithProfiles([{
      ...nativeProfile,
      mcpServers: { orchestrator: { type: "http", url: "http://wrong.test" } },
    }]), "cua-windows");
    expect(() => nativeProfileLaunchConfig(profile)).toThrow("reserved orchestrator MCP key");
  });

  it("ignores rolePrompt for profile-bound roles and preserves native profile prompt merge order", async () => {
    const profile = await readNativeAgentProfile(
      apiWithProfiles([nativeProfile]),
      "cua-windows",
    );
    const config = nativeProfileLaunchConfig(profile);
    const profileRole = makeTeamRole({
      id: "engineer-profile",
      permissions: "write",
      allowBash: true,
      maxConcurrency: 1,
      enabledInModes: ["contract"],
      profileId: "cua-windows",
      provider: undefined,
      model: undefined,
      thinking: undefined,
      whenToUse: "Profile-bound role",
      rolePrompt: "IGNORED_BY_PROFILE_PROMPT",
    });

    expect(resolveRolePresetPrompt(profileRole)).toBe("");
    const memberPrompt = buildMemberSystemPrompt(
      "engineer-profile",
      profileRole,
      resolveRolePresetPrompt(profileRole),
      "en",
      "hook-team",
    );
    expect(memberPrompt).toContain("(no extra role instructions)");
    expect(memberPrompt).not.toContain("IGNORED_BY_PROFILE_PROMPT");

    const appended = appendNativeOrchestration({
      config,
      systemPrompt: memberPrompt,
    });
    expect(appended.systemPrompt).toBe(`PROFILE PROMPT\n\n${memberPrompt}`);
  });

  it("hooks inject trimmed direct rolePrompt, fall back to noInstructions, and keep profile prompt order with profileId isolation", async () => {
    const hooks = new Map<
      string,
      Array<(payload: unknown, ctx: unknown) => unknown>
    >();
    const server = {
      addHook(
        name: string,
        fn: (payload: unknown, ctx: unknown) => unknown,
      ) {
        const list = hooks.get(name) ?? [];
        list.push(fn);
        hooks.set(name, list);
        return () => undefined;
      },
    };
    const state = {
      runId: "run-hook-role-prompt",
      teamName: "hook-team",
      language: "en",
      teamTopology: makeTopology({
        name: "hook-team",
        language: "en",
        roles: [
          makeTeamRole({
            id: "prompt-direct",
            permissions: "write",
            allowBash: true,
            maxConcurrency: 1,
            enabledInModes: ["contract"],
            provider: "byr",
            model: "deepseek-flash",
            thinking: "high",
            whenToUse: "Direct hook prompt role",
            rolePrompt: "  Hook preset instructions.  ",
          }),
          makeTeamRole({
            id: "prompt-blank",
            permissions: "write",
            allowBash: true,
            maxConcurrency: 1,
            enabledInModes: ["contract"],
            provider: "byr",
            model: "deepseek-flash",
            thinking: "high",
            whenToUse: "Blank hook prompt role",
            rolePrompt: "   ",
          }),
          makeTeamRole({
            id: "prompt-profile",
            permissions: "write",
            allowBash: true,
            maxConcurrency: 1,
            enabledInModes: ["contract"],
            profileId: "cua-windows",
            provider: undefined,
            model: undefined,
            thinking: undefined,
            whenToUse: "Profile hook prompt role",
            rolePrompt: "IGNORED_BY_HOOK_PROFILE",
          }),
        ],
      }),
    };
    const engine = {
      now: () => 1_735_300_000_000,
      logger: {
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      },
      getRun: async () => state,
      deps: {
        loadTeams: async () => ({}),
        defaultLanguage: "en",
        store: {
          listRunIds: async () => [],
          loadSnapshot: async () => null,
        },
      },
    };
    const handle = registerOrchestratorHooks(server as never, {
      engine: engine as never,
      router: {} as never,
    });
    const openHook = hooks.get("agent.open.before")![0]!;
    const openMember = async (
      role: string,
      appendSystemPrompt?: string[],
    ): Promise<string[]> => {
      const opened = (await openHook(
        {
          request: {
            agentId: `agent-${role}`,
            workspaceId: "ws-hook",
            provider: "byr",
            cwd: "/tmp/hook",
            reason: "initial",
            purpose: "task",
            title: role,
            labels: {
              orchestrator: "member",
              "orchestrator.run": state.runId,
              "orchestrator.role": role,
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
            ...(appendSystemPrompt !== undefined
              ? { appendSystemPrompt }
              : {}),
          },
        },
        { paseo: {} },
      )) as { appendSystemPrompt?: string[] };
      return opened.appendSystemPrompt ?? [];
    };

    try {
      const directPrompts = await openMember("prompt-direct", [
        "EXISTING PROMPT",
      ]);
      expect(directPrompts).toHaveLength(2);
      expect(directPrompts[0]).toBe("EXISTING PROMPT");
      expect(directPrompts[1]).toContain(
        "Role instructions:\nHook preset instructions.",
      );
      expect(directPrompts[1]).not.toContain("  Hook preset instructions.  ");

      const blankPrompts = await openMember("prompt-blank");
      expect(blankPrompts).toHaveLength(1);
      expect(blankPrompts[0]).toContain("(no extra role instructions)");
      expect(blankPrompts[0]).not.toContain("Role instructions:");

      const profilePrompts = await openMember("prompt-profile", [
        "PROFILE PROMPT",
      ]);
      expect(profilePrompts).toHaveLength(2);
      expect(profilePrompts[0]).toBe("PROFILE PROMPT");
      expect(profilePrompts[1]).toContain("(no extra role instructions)");
      expect(profilePrompts[1]).not.toContain("IGNORED_BY_HOOK_PROFILE");
      expect(profilePrompts.join("\n\n")).toMatch(
        /^PROFILE PROMPT\n\nYou are member prompt-profile/,
      );

      const openedDesigner = (await openHook(
        {
          request: {
            agentId: "agent-designer",
            workspaceId: "ws-hook",
            provider: "byr",
            cwd: "/tmp/hook",
            reason: "initial",
            purpose: "task",
            title: "designer",
            labels: { orchestrator: "team-designer" },
            metadata: {},
            capabilities: {
              appendSystemPrompt: true,
              tools: true,
              mcpServers: false,
              disabledTools: [],
            },
            tools: [],
            env: {},
            mcpServers: {},
          },
        },
        { paseo: {} },
      )) as { appendSystemPrompt?: string[] };
      expect(openedDesigner.appendSystemPrompt?.join("\n")).toContain(
        "optional rolePrompt",
      );
    } finally {
      handle.dispose();
    }
  });
});
