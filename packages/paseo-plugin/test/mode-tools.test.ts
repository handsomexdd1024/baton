import { describe, expect, it, vi } from "vitest";
import type { ToolRouter } from "@baton/server";
import { CAPTAIN_TOOL_NAMES, OrchRunInputSchema } from "@baton/protocol";
import { createCaptainAgentTools } from "../server/tools.js";
import { OrchRunControlInputSchema } from "../shared/rpc.js";

function mockRouter(): ToolRouter {
  return {
    callCaptainTool: vi.fn(),
    callMemberTool: vi.fn(),
  } as unknown as ToolRouter;
}

describe("launch-locked captain tool masks", () => {
  it("keeps the full catalog by default but omits MergeQueue controls for L1", () => {
    const all = createCaptainAgentTools(mockRouter());
    expect(all.map((tool) => tool.name)).toEqual([...CAPTAIN_TOOL_NAMES]);
    const delegationNames = CAPTAIN_TOOL_NAMES.filter((name) => name !== "orch_merge");
    const delegation = createCaptainAgentTools(mockRouter(), { toolNames: delegationNames });
    expect(delegation.map((tool) => tool.name)).toEqual([...delegationNames]);
    expect(delegation.some((tool) => tool.name === "orch_merge")).toBe(false);
    expect(delegation.some((tool) => tool.name === "orch_tasks")).toBe(true);
    expect(delegation.some((tool) => tool.name === "orch_note")).toBe(true);
    expect(delegation.some((tool) => tool.name === "orch_role")).toBe(false);
  });

  it("has no runtime mode-switch action in the public launch/control schema", () => {
    const payload = {
      action: "set_mode",
      runId: "run-mode-lock",
      mode: "contract",
    };
    expect(OrchRunInputSchema.safeParse(payload).success).toBe(false);
    expect(OrchRunControlInputSchema.safeParse(payload).success).toBe(false);
  });
});
