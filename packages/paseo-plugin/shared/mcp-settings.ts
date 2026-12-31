import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/** One MCP listener configuration per Paseo daemon, never per team or role. */
export const McpSettingsDocumentSchema = z.object({
  mcpAdvertiseHost: z.string().min(1).default("127.0.0.1"),
  mcpPort: z.number().int().min(1).max(65_535).default(18787),
});

export const mcpSettingsDefinition = defineSettings({
  id: "mcp",
  scope: "host",
  version: 1,
  schema: McpSettingsDocumentSchema,
});

export const DEFAULT_MCP_SETTINGS = {
  mcpAdvertiseHost: "127.0.0.1",
  mcpPort: 18787,
} satisfies z.infer<typeof McpSettingsDocumentSchema>;
