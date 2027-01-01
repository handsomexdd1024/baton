import { describe, expect, it } from "vitest";
import { REASONING_EFFORTS } from "@baton/protocol";
import {
  DEFAULT_LOGICAL_TEAMS,
  DEFAULT_LOGICAL_TEAMS_SETTINGS,
  DEFAULT_STANDARD_TEAM,
} from "../shared/settings.js";

describe("native standard-team", () => {
  it("keeps one default team with five base roles and one optional specialist", () => {
    expect(DEFAULT_LOGICAL_TEAMS).toEqual([DEFAULT_STANDARD_TEAM]);
    expect(DEFAULT_LOGICAL_TEAMS_SETTINGS.teams).toEqual([DEFAULT_STANDARD_TEAM]);
    expect(DEFAULT_STANDARD_TEAM.name).toBe("standard-team");
    expect(DEFAULT_STANDARD_TEAM.roles.map((role) => role.id)).toEqual([
      "researcher",
      "tech-lead",
      "engineer",
      "debugger",
      "reviewer",
      "specialist",
    ]);
    expect(DEFAULT_STANDARD_TEAM.roles.find((role) => role.id === "specialist")?.enabledInModes).toEqual([]);
    for (const role of DEFAULT_STANDARD_TEAM.roles) {
      expect(role.provider.length).toBeGreaterThan(0);
      expect(role.model.length).toBeGreaterThan(0);
      expect(role.whenToUse.length).toBeGreaterThan(0);
      expect(typeof role.rolePrompt).toBe("string");
      expect((role.rolePrompt ?? "").trim().length).toBeGreaterThan(0);
      expect(role.maxConcurrency).toBeGreaterThan(0);
      expect(["read-only", "write"]).toContain(role.permissions);
      if (role.thinking !== undefined) {
        expect(REASONING_EFFORTS).toContain(role.thinking);
      }
    }
  });

  it("uses per-role concurrency and forbids Bash on read-only roles", () => {
    expect(DEFAULT_STANDARD_TEAM.roles.find((role) => role.id === "engineer")?.maxConcurrency).toBeGreaterThan(1);
    expect(DEFAULT_STANDARD_TEAM.roles.find((role) => role.id === "tech-lead")?.maxConcurrency).toBe(1);
    for (const role of DEFAULT_STANDARD_TEAM.roles) {
      if (role.permissions === "read-only") expect(role.allowBash).not.toBe(true);
    }
  });
});
