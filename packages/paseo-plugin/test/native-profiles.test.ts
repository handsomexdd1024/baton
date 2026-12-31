import { describe, expect, it } from "vitest";
import {
  appendNativeOrchestration,
  nativeProfileLaunchConfig,
  readNativeAgentProfile,
} from "../server/native-profiles.js";
import type { PaseoApi } from "../server/live-paseo.js";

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
});
