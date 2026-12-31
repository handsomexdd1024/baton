import { describe, expect, it } from "vitest";
import { DEFAULT_LOGICAL_TEAMS } from "../shared/settings.js";
import { resolveLaunchRolePreset } from "../client/role-presets.js";
import type { LogicalTeamSummary } from "../shared/ui-contracts.js";

const standard = DEFAULT_LOGICAL_TEAMS[0]!;

describe("flat role launch membership", () => {
  it("derives membership exclusively from enabledInModes", () => {
    expect(resolveLaunchRolePreset(standard, "delegation").roles).toEqual(["researcher", "engineer"]);
    expect(resolveLaunchRolePreset(standard, "team").roles).toEqual([
      "researcher",
      "engineer",
      "debugger",
      "reviewer",
    ]);
    expect(resolveLaunchRolePreset(standard, "contract").roles).toContain("tech-lead");
    expect(resolveLaunchRolePreset(standard, "contract").roles).not.toContain("specialist");
    expect(standard.roles.find((role) => role.id === "specialist")?.enabledInModes).toEqual([]);
  });

  it("does not enable the optional specialist implicitly", () => {
    const team: Pick<LogicalTeamSummary, "roles"> = {
      roles: [{
        id: "specialist",
        permissions: "read-only",
        maxConcurrency: 1,
        enabledInModes: [],
        provider: "demo-provider",
        model: "demo-model",
        thinking: "xhigh",
        whenToUse: "Final review",
      }],
    };
    expect(resolveLaunchRolePreset(team, "contract").roles).toEqual([]);
  });
});
