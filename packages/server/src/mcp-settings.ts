import { z } from "zod";

export const DEFAULT_MCP_ADVERTISE_HOST = "127.0.0.1";
export const DEFAULT_MCP_PORT = 18787;

/**
 * Host-scoped MCP advertisement settings. These are plugin global settings
 * (one per daemon host), never bound to team roles or host-route profiles.
 */
export const McpHostSettingsSchema = z.object({
  mcpAdvertiseHost: z.string().min(1).default(DEFAULT_MCP_ADVERTISE_HOST),
  mcpPort: z
    .number()
    .int()
    .min(1)
    .max(65_535)
    .default(DEFAULT_MCP_PORT),
});
export type McpHostSettings = z.infer<typeof McpHostSettingsSchema>;

export const DEFAULT_MCP_HOST_SETTINGS: McpHostSettings = {
  mcpAdvertiseHost: DEFAULT_MCP_ADVERTISE_HOST,
  mcpPort: DEFAULT_MCP_PORT,
};

export function normalizeMcpHostSettings(
  input: unknown,
): McpHostSettings {
  if (input === null || input === undefined) {
    return { ...DEFAULT_MCP_HOST_SETTINGS };
  }
  const parsed = McpHostSettingsSchema.safeParse(input);
  if (parsed.success) {
    const host = parsed.data.mcpAdvertiseHost.trim();
    if (host.length > 0) {
      return { mcpAdvertiseHost: host, mcpPort: parsed.data.mcpPort };
    }
    return { ...DEFAULT_MCP_HOST_SETTINGS };
  }
  // Partial/blob settings fill only omitted values with defaults.
  if (typeof input === "object" && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    const merged = {
      ...(typeof record.mcpAdvertiseHost === "string" &&
      record.mcpAdvertiseHost.trim().length > 0
        ? { mcpAdvertiseHost: record.mcpAdvertiseHost.trim() }
        : { mcpAdvertiseHost: DEFAULT_MCP_ADVERTISE_HOST }),
      ...(typeof record.mcpPort === "number" &&
      Number.isInteger(record.mcpPort) &&
      record.mcpPort >= 1 &&
      record.mcpPort <= 65_535
        ? { mcpPort: record.mcpPort }
        : { mcpPort: DEFAULT_MCP_PORT }),
    };
    return McpHostSettingsSchema.parse(merged);
  }
  return { ...DEFAULT_MCP_HOST_SETTINGS };
}
