import { describe, expect, it, vi } from "vitest";
import {
  CAPTAIN_OUTBOX_KEEPALIVE_ENDED_MS,
  CAPTAIN_OUTBOX_KEEPALIVE_STARTED_MS,
  SHARED_NOTE_MAX_BYTES,
} from "@baton/protocol";
import {
  DEFAULT_CAPTAIN_KEEPALIVE_INTERVAL_SEC,
  DEFAULT_MCP_HOST_SETTINGS,
  DEFAULT_SHARED_NOTE_MAX_BYTES,
  MAX_CAPTAIN_KEEPALIVE_INTERVAL_SEC,
  MAX_SHARED_NOTE_MAX_BYTES,
  MIN_CAPTAIN_KEEPALIVE_INTERVAL_SEC,
  MIN_SHARED_NOTE_MAX_BYTES,
  normalizeMcpHostSettings,
  resolveCaptainKeepaliveIntervalsMs,
} from "@baton/server";
import {
  DEFAULT_MCP_SETTINGS,
  mcpSettingsDefinition,
} from "../shared/mcp-settings.js";
import { readMcpHostSettings } from "../server/mcp-settings.js";

describe("host-scoped MCP settings", () => {
  it("uses the registered host settings schema, not a team or route profile", () => {
    expect(mcpSettingsDefinition.id).toBe("mcp");
    expect(mcpSettingsDefinition.scope).toBe("host");
    expect(DEFAULT_SHARED_NOTE_MAX_BYTES).toBe(SHARED_NOTE_MAX_BYTES);
    expect(DEFAULT_CAPTAIN_KEEPALIVE_INTERVAL_SEC).toBe(180);
    expect(DEFAULT_MCP_SETTINGS).toEqual(DEFAULT_MCP_HOST_SETTINGS);
    expect(mcpSettingsDefinition.schema.parse({})).toEqual(DEFAULT_MCP_HOST_SETTINGS);
    expect(
      mcpSettingsDefinition.schema.parse({
        mcpAdvertiseHost: "192.168.13.3",
        mcpPort: 4310,
      }),
    ).toEqual({
      mcpAdvertiseHost: "192.168.13.3",
      mcpPort: 4310,
      sharedNoteMaxBytes: DEFAULT_SHARED_NOTE_MAX_BYTES,
      captainKeepaliveIntervalSec: DEFAULT_CAPTAIN_KEEPALIVE_INTERVAL_SEC,
    });
    expect(
      mcpSettingsDefinition.schema.parse({
        sharedNoteMaxBytes: MIN_SHARED_NOTE_MAX_BYTES,
        captainKeepaliveIntervalSec: MIN_CAPTAIN_KEEPALIVE_INTERVAL_SEC,
      }),
    ).toMatchObject({
      sharedNoteMaxBytes: 1_024,
      captainKeepaliveIntervalSec: 0,
    });
    expect(
      mcpSettingsDefinition.schema.parse({
        sharedNoteMaxBytes: MAX_SHARED_NOTE_MAX_BYTES,
        captainKeepaliveIntervalSec: MAX_CAPTAIN_KEEPALIVE_INTERVAL_SEC,
      }),
    ).toMatchObject({
      sharedNoteMaxBytes: 1_048_576,
      captainKeepaliveIntervalSec: 3_600,
    });

    expect(mcpSettingsDefinition.schema.safeParse({ mcpPort: 0 }).success).toBe(false);
    expect(mcpSettingsDefinition.schema.safeParse({ sharedNoteMaxBytes: 1_023 }).success).toBe(false);
    expect(mcpSettingsDefinition.schema.safeParse({ sharedNoteMaxBytes: 1_048_577 }).success).toBe(false);
    expect(mcpSettingsDefinition.schema.safeParse({ sharedNoteMaxBytes: 1_024.5 }).success).toBe(false);
    expect(mcpSettingsDefinition.schema.safeParse({ captainKeepaliveIntervalSec: -1 }).success).toBe(false);
    expect(mcpSettingsDefinition.schema.safeParse({ captainKeepaliveIntervalSec: 3_601 }).success).toBe(false);
    expect(mcpSettingsDefinition.schema.safeParse({ captainKeepaliveIntervalSec: 12.5 }).success).toBe(false);
  });

  it("defaults or sanitizes only settings fields without substituting a role's model/host", async () => {
    await expect(readMcpHostSettings(undefined)).resolves.toEqual(DEFAULT_MCP_HOST_SETTINGS);
    await expect(
      readMcpHostSettings({
        read: async () => ({ status: "ready", values: { mcpPort: 18999 } }),
      }),
    ).resolves.toEqual({
      ...DEFAULT_MCP_HOST_SETTINGS,
      mcpPort: 18999,
    });
    await expect(
      readMcpHostSettings({
        read: async () => ({
          status: "ready",
          values: {
            mcpAdvertiseHost: "  ",
            mcpPort: -1,
            sharedNoteMaxBytes: 512,
            captainKeepaliveIntervalSec: 9_999,
          },
        }),
      }),
    ).resolves.toEqual(DEFAULT_MCP_HOST_SETTINGS);
    // Preserves valid fields while falling back invalid fields independently.
    expect(
      normalizeMcpHostSettings({
        mcpAdvertiseHost: "  ",
        mcpPort: 19001,
        sharedNoteMaxBytes: 65_536,
        captainKeepaliveIntervalSec: 0,
      }),
    ).toEqual({
      mcpAdvertiseHost: "127.0.0.1",
      mcpPort: 19001,
      sharedNoteMaxBytes: 65_536,
      captainKeepaliveIntervalSec: 0,
    });
    const warn = vi.fn();
    await expect(
      readMcpHostSettings(
        {
          read: async () => ({
            status: "invalid",
            error: "invalid persisted MCP settings",
          }),
        },
        warn,
      ),
    ).resolves.toEqual(DEFAULT_MCP_HOST_SETTINGS);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("invalid persisted MCP settings"),
    );
    expect(
      normalizeMcpHostSettings({
        mcpAdvertiseHost: "192.168.13.3",
        mcpPort: 18787,
        sharedNoteMaxBytes: 131_072,
        captainKeepaliveIntervalSec: 60,
      }),
    ).toEqual({
      mcpAdvertiseHost: "192.168.13.3",
      mcpPort: 18787,
      sharedNoteMaxBytes: 131_072,
      captainKeepaliveIntervalSec: 60,
    });
  });

  it("resolves captain keepalive intervals from seconds to ms", () => {
    expect(resolveCaptainKeepaliveIntervalsMs(0)).toEqual({
      keepaliveStartedMs: 0,
      keepaliveEndedMs: 0,
    });
    expect(resolveCaptainKeepaliveIntervalsMs(-30)).toEqual({
      keepaliveStartedMs: 0,
      keepaliveEndedMs: 0,
    });
    expect(resolveCaptainKeepaliveIntervalsMs(Number.NaN)).toEqual({
      keepaliveStartedMs: 0,
      keepaliveEndedMs: 0,
    });
    expect(resolveCaptainKeepaliveIntervalsMs(180)).toEqual({
      keepaliveStartedMs: CAPTAIN_OUTBOX_KEEPALIVE_STARTED_MS,
      keepaliveEndedMs: CAPTAIN_OUTBOX_KEEPALIVE_ENDED_MS,
    });
    expect(resolveCaptainKeepaliveIntervalsMs(60)).toEqual({
      keepaliveStartedMs: 60_000,
      keepaliveEndedMs: 60_000,
    });
    expect(resolveCaptainKeepaliveIntervalsMs(3_600)).toEqual({
      keepaliveStartedMs: 3_600_000,
      keepaliveEndedMs: 3_600_000,
    });
  });
});
