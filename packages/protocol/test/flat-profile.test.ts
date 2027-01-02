import { describe, expect, it } from "vitest";
import {
  DEFAULT_ROLE_PROMPTS,
  TeamRoleSchema,
  TeamTopologySchema,
  WorkspaceTeamConfigSchema,
} from "../src/team.js";

const baseRole = {
  id: "reviewer",
  permissions: "read-only" as const,
  maxConcurrency: 1,
  enabledInModes: ["contract" as const],
  whenToUse: "Independent final review",
};

describe("flat native Profile roles", () => {
  it("accepts profileId with or without a host, and requires direct provider/model otherwise", () => {
    for (const host of [undefined, "server-cua"]) {
      const parsed = TeamRoleSchema.parse({ ...baseRole, profileId: "review-native", host });
      expect(parsed.profileId).toBe("review-native");
      expect(parsed.provider).toBeUndefined();
      expect(parsed.model).toBeUndefined();
      expect(parsed.thinking).toBeUndefined();
    }
    const missingDirect = TeamRoleSchema.safeParse(baseRole);
    expect(missingDirect.success).toBe(false);
    expect(missingDirect.error?.issues.map((issue) => issue.path)).toEqual([["provider"], ["model"]]);
  });

  it("direct roles retain provider/model/thinking and profile roles cannot override them", () => {
    expect(TeamRoleSchema.parse({ ...baseRole, provider: "reviewer-provider", model: "review-model", thinking: "high" })).toMatchObject({ thinking: "high" });
    for (const override of [
      { provider: "wrong-provider" },
      { model: "wrong-model" },
      { thinking: "low" },
    ]) {
      expect(TeamRoleSchema.safeParse({ ...baseRole, profileId: "native", ...override }).success).toBe(false);
    }
  });

  it("allows optional rolePrompt on both direct and profile roles while preserving strictness", () => {
    const directWithPrompt = TeamRoleSchema.parse({
      ...baseRole,
      provider: "reviewer-provider",
      model: "review-model",
      rolePrompt: "Focus on contract invariants.",
    });
    expect(directWithPrompt.rolePrompt).toBe("Focus on contract invariants.");

    const profileWithPrompt = TeamRoleSchema.parse({
      ...baseRole,
      profileId: "review-native",
      rolePrompt: "Preserved across direct/profile toggle.",
    });
    expect(profileWithPrompt.profileId).toBe("review-native");
    expect(profileWithPrompt.rolePrompt).toBe("Preserved across direct/profile toggle.");

    const legacyWithoutPrompt = TeamRoleSchema.parse({
      ...baseRole,
      provider: "reviewer-provider",
      model: "review-model",
    });
    expect(legacyWithoutPrompt.rolePrompt).toBe(DEFAULT_ROLE_PROMPTS.reviewer);

    const customWithoutPrompt = TeamRoleSchema.parse({
      ...baseRole,
      id: "custom-reviewer",
      provider: "reviewer-provider",
      model: "review-model",
    });
    expect(customWithoutPrompt.rolePrompt).toBeUndefined();

    const explicitlyCleared = TeamRoleSchema.parse({
      ...baseRole,
      provider: "reviewer-provider",
      model: "review-model",
      rolePrompt: "",
    });
    expect(explicitlyCleared.rolePrompt).toBe("");

    expect(
      TeamRoleSchema.safeParse({
        ...baseRole,
        provider: "reviewer-provider",
        model: "review-model",
        unknownPromptField: "nope",
      }).success,
    ).toBe(false);
  });

  it("persists one default Captain profile, not a workspace OCC profile binding", () => {
    const team = TeamTopologySchema.parse({
      id: "standard-team",
      name: "standard-team",
      defaultCaptainProfileId: "captain-preset",
      roles: [{ ...baseRole, profileId: "review-native" }],
    });
    expect(team.defaultCaptainProfileId).toBe("captain-preset");
    const workspace = WorkspaceTeamConfigSchema.parse({
      version: 1,
      id: "ws-config",
      baseTemplate: team.id,
      topology: team,
      createdAt: 1,
      updatedAt: 2,
      profile: { provider: "legacy-bound-profile", agentProfileId: "old" },
    });
    expect(workspace).not.toHaveProperty("profile");
  });
});
