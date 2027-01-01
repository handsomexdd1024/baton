import {
  CAPTAIN_OUTBOX_KEEPALIVE_ENDED_MS,
  CAPTAIN_OUTBOX_KEEPALIVE_STARTED_MS,
  SHARED_NOTE_MAX_BYTES,
} from "@baton/protocol";
import { z } from "zod";

export const DEFAULT_MCP_ADVERTISE_HOST = "127.0.0.1";
export const DEFAULT_MCP_PORT = 18787;
export const MIN_SHARED_NOTE_MAX_BYTES = 1_024;
export const MAX_SHARED_NOTE_MAX_BYTES = 1_048_576;
export const DEFAULT_SHARED_NOTE_MAX_BYTES = SHARED_NOTE_MAX_BYTES;
export const MIN_CAPTAIN_KEEPALIVE_INTERVAL_SEC = 0;
export const MAX_CAPTAIN_KEEPALIVE_INTERVAL_SEC = 3_600;
export const DEFAULT_CAPTAIN_KEEPALIVE_INTERVAL_SEC =
  CAPTAIN_OUTBOX_KEEPALIVE_ENDED_MS / 1_000;

/**
 * Host-scoped MCP & runtime daemon settings. These are plugin global settings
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
export type McpHostSettings = z.infer<typeof McpHostSettingsSchema>;

export const DEFAULT_MCP_HOST_SETTINGS: McpHostSettings = {
  mcpAdvertiseHost: DEFAULT_MCP_ADVERTISE_HOST,
  mcpPort: DEFAULT_MCP_PORT,
  sharedNoteMaxBytes: DEFAULT_SHARED_NOTE_MAX_BYTES,
  captainKeepaliveIntervalSec: DEFAULT_CAPTAIN_KEEPALIVE_INTERVAL_SEC,
};

export interface CaptainKeepaliveIntervalsMs {
  keepaliveStartedMs: number;
  keepaliveEndedMs: number;
}

/**
 * Converts a host-configured Captain keepalive interval (seconds) into
 * scheduler intervals (ms):
 * - `<= 0` (or non-finite): disables keepalive (`0 / 0`)
 * - default (`180`s): preserves asymmetric default (`210_000` / `180_000`)
 * - other positive values: applies symmetric `intervalSec * 1_000`
 */
export function resolveCaptainKeepaliveIntervalsMs(
  intervalSec: number,
): CaptainKeepaliveIntervalsMs {
  if (!Number.isFinite(intervalSec) || intervalSec <= 0) {
    return { keepaliveStartedMs: 0, keepaliveEndedMs: 0 };
  }
  if (intervalSec === DEFAULT_CAPTAIN_KEEPALIVE_INTERVAL_SEC) {
    return {
      keepaliveStartedMs: CAPTAIN_OUTBOX_KEEPALIVE_STARTED_MS,
      keepaliveEndedMs: CAPTAIN_OUTBOX_KEEPALIVE_ENDED_MS,
    };
  }
  const intervalMs = Math.round(intervalSec * 1_000);
  return {
    keepaliveStartedMs: intervalMs,
    keepaliveEndedMs: intervalMs,
  };
}

export function normalizeMcpHostSettings(
  input: unknown,
): McpHostSettings {
  if (input === null || input === undefined) {
    return { ...DEFAULT_MCP_HOST_SETTINGS };
  }
  const parsed = McpHostSettingsSchema.safeParse(input);
  if (parsed.success) {
    const host = parsed.data.mcpAdvertiseHost.trim();
    return {
      mcpAdvertiseHost: host.length > 0 ? host : DEFAULT_MCP_ADVERTISE_HOST,
      mcpPort: parsed.data.mcpPort,
      sharedNoteMaxBytes: parsed.data.sharedNoteMaxBytes,
      captainKeepaliveIntervalSec: parsed.data.captainKeepaliveIntervalSec,
    };
  }
  // Partial/blob settings fill only omitted or invalid values with defaults.
  if (typeof input === "object" && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    const merged = {
      mcpAdvertiseHost:
        typeof record.mcpAdvertiseHost === "string" &&
        record.mcpAdvertiseHost.trim().length > 0
          ? record.mcpAdvertiseHost.trim()
          : DEFAULT_MCP_ADVERTISE_HOST,
      mcpPort:
        typeof record.mcpPort === "number" &&
        Number.isInteger(record.mcpPort) &&
        record.mcpPort >= 1 &&
        record.mcpPort <= 65_535
          ? record.mcpPort
          : DEFAULT_MCP_PORT,
      sharedNoteMaxBytes:
        typeof record.sharedNoteMaxBytes === "number" &&
        Number.isInteger(record.sharedNoteMaxBytes) &&
        record.sharedNoteMaxBytes >= MIN_SHARED_NOTE_MAX_BYTES &&
        record.sharedNoteMaxBytes <= MAX_SHARED_NOTE_MAX_BYTES
          ? record.sharedNoteMaxBytes
          : DEFAULT_SHARED_NOTE_MAX_BYTES,
      captainKeepaliveIntervalSec:
        typeof record.captainKeepaliveIntervalSec === "number" &&
        Number.isInteger(record.captainKeepaliveIntervalSec) &&
        record.captainKeepaliveIntervalSec >= MIN_CAPTAIN_KEEPALIVE_INTERVAL_SEC &&
        record.captainKeepaliveIntervalSec <= MAX_CAPTAIN_KEEPALIVE_INTERVAL_SEC
          ? record.captainKeepaliveIntervalSec
          : DEFAULT_CAPTAIN_KEEPALIVE_INTERVAL_SEC,
    };
    return McpHostSettingsSchema.parse(merged);
  }
  return { ...DEFAULT_MCP_HOST_SETTINGS };
}
