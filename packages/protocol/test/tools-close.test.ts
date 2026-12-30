import { describe, expect, it } from "vitest";
import {
  CAPTAIN_TOOL_METADATA,
  CAPTAIN_TOOL_SCHEMAS,
  OrchRoleInputSchema,
  OrchRunInputSchema,
} from "../src/index.js";

describe("orch_run(close) confirmDisband & orch_role(retire) schemas", () => {
  it("accepts confirmDisband omitted, true, or false on orch_run(close)", () => {
    const omitted = OrchRunInputSchema.parse({
      action: "close",
      runId: "run-1",
    });
    expect(omitted.action).toBe("close");
    if (omitted.action === "close") {
      expect(omitted.confirmDisband).toBeUndefined();
    }

    const confirmed = CAPTAIN_TOOL_SCHEMAS.orch_run.parse({
      action: "close",
      runId: "run-1",
      reason: "user requested disband",
      confirmDisband: true,
    });
    expect(confirmed.action).toBe("close");
    if (confirmed.action === "close") {
      expect(confirmed.confirmDisband).toBe(true);
      expect(confirmed.reason).toBe("user requested disband");
    }

    const declined = OrchRunInputSchema.parse({
      action: "close",
      runId: "run-1",
      confirmDisband: false,
    });
    expect(declined.action).toBe("close");
    if (declined.action === "close") {
      expect(declined.confirmDisband).toBe(false);
    }
  });

  it("rejects non-boolean confirmDisband on orch_run(close)", () => {
    expect(() =>
      OrchRunInputSchema.parse({
        action: "close",
        runId: "run-1",
        confirmDisband: "true",
      }),
    ).toThrow();
    expect(() =>
      OrchRunInputSchema.parse({
        action: "close",
        runId: "run-1",
        confirmDisband: 1,
      }),
    ).toThrow();
  });

  it("exposes disband-only descriptions on close confirmDisband, retire, and tool metadata", () => {
    const closeOption = OrchRunInputSchema.options.find(
      (opt) => opt.shape.action.value === "close",
    );
    expect(closeOption).toBeDefined();
    expect(closeOption?.shape.confirmDisband.description).toMatch(/disband|解散/i);
    expect(closeOption?.description).toMatch(/confirmDisband/i);
    expect(closeOption?.description).toMatch(/disband|解散/i);

    const retireOption = OrchRoleInputSchema.options.find(
      (opt) => opt.shape.action.value === "retire",
    );
    expect(retireOption).toBeDefined();
    expect(retireOption?.description).toMatch(/disband|解散/i);

    expect(CAPTAIN_TOOL_METADATA.orch_run.description).toMatch(/confirmDisband/i);
    expect(CAPTAIN_TOOL_METADATA.orch_run.description).toMatch(/disband|解散/i);
    expect(CAPTAIN_TOOL_METADATA.orch_run.description).toMatch(/reuse|复用/i);
    expect(CAPTAIN_TOOL_METADATA.orch_role.description).toMatch(/disband|解散/i);
    expect(CAPTAIN_TOOL_METADATA.orch_role.description).toMatch(/retire/i);
    expect(CAPTAIN_TOOL_METADATA.orch_role.description).toMatch(/reuse|复用/i);
  });
});
