import { describe, expect, it } from "vitest";
import {
  CAPTAIN_TOOL_METADATA,
  CAPTAIN_TOOL_SCHEMAS,
  MEMBER_TOOL_METADATA,
  OrchRunInputSchema,
  OrchTasksInputSchema,
} from "../src/index.js";

describe("orch_run(close) confirmDisband & removed orch_role tool", () => {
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

  it("exposes disband-only descriptions on close confirmDisband and removes orch_role", () => {
    const closeOption = OrchRunInputSchema.options.find(
      (opt) => opt.shape.action.value === "close",
    );
    expect(closeOption).toBeDefined();
    expect(closeOption?.shape.confirmDisband.description).toMatch(/disband|解散/i);
    expect(closeOption?.description).toMatch(/confirmDisband/i);
    expect(closeOption?.description).toMatch(/disband|解散/i);

    expect(CAPTAIN_TOOL_METADATA.orch_run.description).toMatch(/confirmDisband/i);
    expect(CAPTAIN_TOOL_METADATA.orch_run.description).toMatch(/disband|解散/i);
    expect(CAPTAIN_TOOL_METADATA.orch_run.description).toMatch(/reuse|复用/i);
    expect("orch_role" in CAPTAIN_TOOL_METADATA).toBe(false);
    expect("orch_role" in CAPTAIN_TOOL_SCHEMAS).toBe(false);
    expect(JSON.stringify(CAPTAIN_TOOL_METADATA)).not.toContain("orch_role");
  });

  it("includes compact parameter summaries in all captain and member tool descriptions", () => {
    expect(CAPTAIN_TOOL_METADATA.orch_status.description).toContain("runId?");
    expect(CAPTAIN_TOOL_METADATA.orch_run.description).toContain("create{teamName,mode");
    expect(CAPTAIN_TOOL_METADATA.orch_tasks.description).toContain("add{runId,tasks:");
    expect(CAPTAIN_TOOL_METADATA.orch_message.description).toContain("direct{runId,targetRole,text");
    expect(CAPTAIN_TOOL_METADATA.orch_note.description).toContain("write{runId,key,title,body");
    expect(CAPTAIN_TOOL_METADATA.orch_merge.description).toContain("deliver{runId");
    expect(CAPTAIN_TOOL_METADATA.orch_approve.description).toContain("approve_risk|reject_risk");

    expect(MEMBER_TOOL_METADATA.member_task.description).toContain("done{runId,taskId,attemptId,summary");
    expect(MEMBER_TOOL_METADATA.member_report.description).toContain("runId, kind, text");
    expect(MEMBER_TOOL_METADATA.member_note.description).toContain("write{runId,key,title,body");
    expect(MEMBER_TOOL_METADATA.member_plan.description).toContain("submit{runId,taskId,attemptId,planText}");
    expect(MEMBER_TOOL_METADATA.member_verdict.description).toContain("verdict:");
  });

  it("keeps create alias for add tasks and Round1 launch budget/overlay", () => {
    const addInput = {
      action: "add" as const,
      runId: "run-1",
      tasks: [
        {
          kind: "implementation" as const,
          title: "Slice",
          objective: "Implement",
          role: "engineer-1",
        },
      ],
    };
    const createInput = {
      ...addInput,
      action: "create" as const,
    };
    const add = OrchTasksInputSchema.parse(addInput);
    const create = OrchTasksInputSchema.parse(createInput);
    expect(add.action).toBe("add");
    expect(create.action).toBe("create");
    expect(create.runId).toBe(add.runId);
    expect(create.tasks).toEqual(add.tasks);
    expect(() =>
      OrchTasksInputSchema.parse({ action: "create", runId: "run-1", tasks: [] }),
    ).toThrow();

    const launch = OrchRunInputSchema.parse({
      action: "create",
      teamName: "standard-team",
      mode: "delegation",
      budget: { maxTotalAttempts: 12 },
      runOverlay: { maxConcurrentWriters: 2, reviewQuorum: 2 },
      enabledRoles: ["engineer-1"],
      testAuthorExempt: true,
    });
    expect(launch.action).toBe("create");
    if (launch.action === "create") {
      expect(launch.budget?.maxTotalAttempts).toBe(12);
      expect(launch.runOverlay?.maxConcurrentWriters).toBe(2);
      expect(launch.enabledRoles).toEqual(["engineer-1"]);
      expect(launch.testAuthorExempt).toBe(true);
    }
    expect(
      OrchRunInputSchema.options.some((opt) => opt.shape.action.value === "set_mode"),
    ).toBe(false);
  });
});
