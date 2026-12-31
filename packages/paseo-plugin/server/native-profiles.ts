import { CatalogProfileSchema, type CatalogProfile } from "../shared/rpc.js";
import type { PaseoApi } from "./live-paseo.js";

/** Paseo 0.22.4 copies native profile launch fields; create has no profileId. */
export type NativeAgentConfig = Parameters<PaseoApi["agents"]["create"]>[0]["config"];
export type NativeProfile = CatalogProfile;

export async function readNativeAgentProfile(
  api: PaseoApi,
  profileId: string,
): Promise<NativeProfile> {
  const id = profileId.trim();
  if (!id) throw profileError("native profileId is empty");
  let rawProfiles: unknown;
  try {
    rawProfiles = (await api.config.get()).config.agentProfiles;
  } catch (error) {
    throw profileError(
      `cannot read native AgentProfile "${id}" (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  const raw = Array.isArray(rawProfiles)
    ? rawProfiles.find((entry) =>
        entry !== null && typeof entry === "object" &&
        (entry as { id?: unknown }).id === id,
      )
    : undefined;
  const parsed = CatalogProfileSchema.safeParse(raw);
  if (!parsed.success) {
    throw profileError(`native AgentProfile "${id}" is missing or invalid on this host`);
  }
  return parsed.data;
}

function profileError(message: string): Error {
  return Object.assign(new Error(`ERR_ROLE_UNRESOLVED: ${message}`), {
    code: "ERR_ROLE_UNRESOLVED",
  });
}

/** Read every valid native profile from this exact daemon's ID namespace. */
export async function listNativeAgentProfiles(api: PaseoApi): Promise<NativeProfile[]> {
  const snapshot = await api.config.get();
  return (Array.isArray(snapshot.config.agentProfiles) ? snapshot.config.agentProfiles : [])
    .flatMap((entry) => {
      const parsed = CatalogProfileSchema.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    });
}

/**
 * Copy only native launch fields. Paseo's public AgentProfile has no mcpServers
 * field, but newer/extended hosts may store one; preserve that explicitly read
 * extension and never let it claim Baton's reserved orchestration key.
 */
export function nativeProfileLaunchConfig(profile: NativeProfile): NativeAgentConfig {
  const raw = profile as unknown as Record<string, unknown>;
  const rawExternal = raw.mcpServers;
  let external: NonNullable<NativeAgentConfig["mcpServers"]> | undefined;
  if (rawExternal !== undefined) {
    if (rawExternal === null || typeof rawExternal !== "object" || Array.isArray(rawExternal)) {
      throw profileError(`native AgentProfile "${profile.id}" has invalid MCP settings`);
    }
    external = rawExternal as NonNullable<NativeAgentConfig["mcpServers"]>;
    if (Object.prototype.hasOwnProperty.call(external, "orchestrator")) {
      throw profileError(`native AgentProfile "${profile.id}" uses Baton's reserved orchestrator MCP key`);
    }
  }
  return {
    provider: profile.model ? `${profile.provider}/${profile.model}` : profile.provider,
    ...(profile.thinkingOptionId ? { thinkingOptionId: profile.thinkingOptionId } : {}),
    ...(profile.modeId ? { modeId: profile.modeId } : {}),
    ...(profile.featureValues ? { featureValues: profile.featureValues } : {}),
    ...(profile.options ? { options: profile.options } : {}),
    ...(raw.toolPolicy !== undefined && raw.toolPolicy !== null
      ? { toolPolicy: raw.toolPolicy as NativeAgentConfig["toolPolicy"] }
      : {}),
    ...(profile.systemPrompt ? { systemPrompt: profile.systemPrompt } : {}),
    ...(external ? { mcpServers: external } : {}),
  };
}

/** Append Baton to the copied Profile, never replacing its prompt or other MCP tools. */
export function appendNativeOrchestration(input: {
  config: NativeAgentConfig;
  systemPrompt?: string;
  mcpEndpoint?: { url: string; bearerToken: string };
}): NativeAgentConfig {
  const mcpServers = {
    ...(input.config.mcpServers ?? {}),
    ...(input.mcpEndpoint
      ? {
          orchestrator: {
            type: "http" as const,
            url: input.mcpEndpoint.url,
            headers: { Authorization: `Bearer ${input.mcpEndpoint.bearerToken}` },
          },
        }
      : {}),
  };
  return {
    ...input.config,
    systemPrompt: [input.config.systemPrompt, input.systemPrompt]
      .filter((part): part is string => typeof part === "string" && part.length > 0)
      .join("\n\n"),
    ...(Object.keys(mcpServers).length > 0 ? { mcpServers } : {}),
  };
}
