import { describe, expect, it } from "vitest";
import {
  CAPTAIN_TOOL_METADATA,
  CAPTAIN_TOOL_SCHEMAS,
  MEMBER_TOOL_METADATA,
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

  it("includes compact parameter summaries in all captain and member tool descriptions", () => {
    expect(CAPTAIN_TOOL_METADATA.orch_status.description).toContain("runId?");
    expect(CAPTAIN_TOOL_METADATA.orch_run.description).toContain("create{teamName,mode");
    expect(CAPTAIN_TOOL_METADATA.orch_role.description).toContain("spawn{runId,role");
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
});
