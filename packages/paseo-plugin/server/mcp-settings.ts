import {
  DEFAULT_MCP_HOST_SETTINGS,
  normalizeMcpHostSettings,
  type McpHostSettings,
} from "@baton/server";
export { mcpSettingsDefinition } from "../shared/mcp-settings.js";

/**
 * Plugin-level host-scoped global MCP settings (`id: "mcp"`, one per Paseo
 * daemon host). Never bound to teams, roles, or host-route profiles.
 */
export const MCP_SETTINGS_ID = "mcp";

export async function readMcpHostSettings(
  settings: { read(): Promise<{ status: "ready"; values: unknown } | { status: "invalid"; error: string }> } | undefined,
  warn?: (message: string, error?: unknown) => void,
): Promise<McpHostSettings> {
  if (!settings) return { ...DEFAULT_MCP_HOST_SETTINGS };
  try {
    const state = await settings.read();
    if (state.status === "ready") {
      return normalizeMcpHostSettings(state.values);
    }
    warn?.(`MCP host settings are invalid: ${state.error}`);
  } catch (error) {
    warn?.("MCP host settings read failed; using defaults", error);
  }
  return { ...DEFAULT_MCP_HOST_SETTINGS };
}
