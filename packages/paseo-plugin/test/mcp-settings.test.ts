import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MCP_HOST_SETTINGS,
  normalizeMcpHostSettings,
} from "@baton/server";
import { mcpSettingsDefinition } from "../server/mcp-settings.js";
import { readMcpHostSettings } from "../server/mcp-settings.js";

describe("host-scoped MCP settings", () => {
  it("uses the registered host settings schema, not a team or route profile", () => {
    expect(mcpSettingsDefinition.id).toBe("mcp");
    expect(mcpSettingsDefinition.scope).toBe("host");
    expect(mcpSettingsDefinition.schema.parse({})).toEqual(DEFAULT_MCP_HOST_SETTINGS);
    expect(mcpSettingsDefinition.schema.parse({ mcpAdvertiseHost: "192.168.13.3", mcpPort: 4310 })).toEqual({
      mcpAdvertiseHost: "192.168.13.3",
      mcpPort: 4310,
    });
    expect(mcpSettingsDefinition.schema.safeParse({ mcpPort: 0 }).success).toBe(false);
  });

  it("defaults or sanitizes only settings fields without substituting a role's model/host", async () => {
    await expect(readMcpHostSettings(undefined)).resolves.toEqual(DEFAULT_MCP_HOST_SETTINGS);
    await expect(readMcpHostSettings({
      read: async () => ({ status: "ready", values: { mcpPort: 18999 } }),
    })).resolves.toEqual({ mcpAdvertiseHost: "127.0.0.1", mcpPort: 18999 });
    await expect(readMcpHostSettings({
      read: async () => ({ status: "ready", values: { mcpAdvertiseHost: "  ", mcpPort: -1 } }),
    })).resolves.toEqual(DEFAULT_MCP_HOST_SETTINGS);
    const warn = vi.fn();
    await expect(readMcpHostSettings({
      read: async () => ({ status: "invalid", error: "invalid persisted MCP settings" }),
    }, warn)).resolves.toEqual(DEFAULT_MCP_HOST_SETTINGS);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("invalid persisted MCP settings"));
    expect(normalizeMcpHostSettings({ mcpAdvertiseHost: "192.168.13.3", mcpPort: 18787 })).toEqual({
      mcpAdvertiseHost: "192.168.13.3",
      mcpPort: 18787,
    });
  });
});
