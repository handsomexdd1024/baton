import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import {
  CAPTAIN_OUTBOX_KEEPALIVE_ENDED_MS,
  SHARED_NOTE_MAX_BYTES,
} from "./contracts.js";

export const MIN_SHARED_NOTE_MAX_BYTES = 1_024;
export const MAX_SHARED_NOTE_MAX_BYTES = 1_048_576;
export const DEFAULT_SHARED_NOTE_MAX_BYTES = SHARED_NOTE_MAX_BYTES;
export const MIN_CAPTAIN_KEEPALIVE_INTERVAL_SEC = 0;
export const MAX_CAPTAIN_KEEPALIVE_INTERVAL_SEC = 3_600;
export const DEFAULT_CAPTAIN_KEEPALIVE_INTERVAL_SEC =
  CAPTAIN_OUTBOX_KEEPALIVE_ENDED_MS / 1_000;

/** One host settings configuration per Paseo daemon, never per team or role. */
export const McpSettingsDocumentSchema = z.object({
  mcpAdvertiseHost: z.string().min(1).default("127.0.0.1"),
  mcpPort: z.number().int().min(1).max(65_535).default(18787),
  sharedNoteMaxBytes: z
    .number()
    .int()
    .min(MIN_SHARED_NOTE_MAX_BYTES)
    .max(MAX_SHARED_NOTE_MAX_BYTES)
    .default(DEFAULT_SHARED_NOTE_MAX_BYTES),
  captainKeepaliveIntervalSec: z
    .number()
    .int()
    .min(MIN_CAPTAIN_KEEPALIVE_INTERVAL_SEC)
    .max(MAX_CAPTAIN_KEEPALIVE_INTERVAL_SEC)
    .default(DEFAULT_CAPTAIN_KEEPALIVE_INTERVAL_SEC),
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
  sharedNoteMaxBytes: DEFAULT_SHARED_NOTE_MAX_BYTES,
  captainKeepaliveIntervalSec: DEFAULT_CAPTAIN_KEEPALIVE_INTERVAL_SEC,
} satisfies z.infer<typeof McpSettingsDocumentSchema>;
