import { describe, expect, it } from "vitest";
import {
  CAPTAIN_TOOL_METADATA,
  OrchRunInputSchema,
  OrchTasksInputSchema,
} from "../src/index.js";

describe("v1.3.2 Slice A captain schemas and metadata", () => {
  it("OrchTasksInputSchema accepts renew_lease with optional reason", () => {
    const minimal = OrchTasksInputSchema.safeParse({
      action: "renew_lease",
      runId: "run-1",
      taskId: "T1",
    });
    expect(minimal.success).toBe(true);

    const withReason = OrchTasksInputSchema.safeParse({
      action: "renew_lease",
      runId: "run-1",
      taskId: "T1",
      reason: "stalled lease renewal",
    });
    expect(withReason.success).toBe(true);

    expect(
      OrchTasksInputSchema.safeParse({
        action: "renew_lease",
        runId: "run-1",
      }).success,
    ).toBe(false);
    expect(
      OrchTasksInputSchema.safeParse({
        action: "renew_lease",
        runId: "",
        taskId: "T1",
      }).success,
    ).toBe(false);
  });

  it("OrchRunInputSchema accepts set_integration_smoke_commands with a non-empty string list", () => {
    const valid = OrchRunInputSchema.safeParse({
      action: "set_integration_smoke_commands",
      runId: "run-1",
      integrationSmokeCommands: ["pnpm test", "pnpm build"],
    });
    expect(valid.success).toBe(true);

    expect(
      OrchRunInputSchema.safeParse({
        action: "set_integration_smoke_commands",
        runId: "run-1",
        integrationSmokeCommands: [],
      }).success,
    ).toBe(false);

    expect(
      OrchRunInputSchema.safeParse({
        action: "set_integration_smoke_commands",
        runId: "run-1",
        integrationSmokeCommands: [""],
      }).success,
    ).toBe(false);

    expect(
      OrchRunInputSchema.safeParse({
        action: "set_integration_smoke_commands",
        runId: "run-1",
      }).success,
    ).toBe(false);
  });

  it("keeps bilingual tool metadata in sync for both new actions", () => {
    const runDescription = CAPTAIN_TOOL_METADATA.orch_run.description;
    expect(runDescription).toContain(
      'set_integration_smoke_commands{runId,integrationSmokeCommands[]}',
    );
    expect(runDescription).toContain("设置集成冒烟命令");

    const tasksDescription = CAPTAIN_TOOL_METADATA.orch_tasks.description;
    expect(tasksDescription).toContain("renew_lease{runId,taskId,reason?}");
    expect(tasksDescription).toContain("原位续约停滞租约");
  });
});
