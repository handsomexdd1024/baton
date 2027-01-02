import { describe, expect, it } from "vitest";
import {
  ConfigPatchOpSchema,
  RoleFieldPatchSchema,
} from "../src/config-patch.js";
import {
  DEFAULT_ROLE_PROMPTS,
  DEFAULT_STANDARD_TEAM,
  TeamRoleSchema,
  TeamTopologySchema,
} from "../src/team.js";

const directRole = {
  id: "reviewer",
  permissions: "read-only" as const,
  maxConcurrency: 1,
  enabledInModes: ["contract" as const],
  provider: "reviewer-provider",
  model: "review-model",
  whenToUse: "Independent final review",
};

const directRoleWithPrompt = {
  ...directRole,
  rolePrompt: "Anchor every finding to a file, symbol and line.",
};

describe("TeamRoleSchema.rolePrompt contract", () => {
  it("auto-backfills built-in roles when rolePrompt is omitted, keeps custom roles undefined, and preserves explicit empty string", () => {
    const builtInLegacy = TeamRoleSchema.safeParse(directRole);
    expect(builtInLegacy.success).toBe(true);
    if (builtInLegacy.success) {
      expect(builtInLegacy.data.rolePrompt).toBe(DEFAULT_ROLE_PROMPTS.reviewer);
      expect(builtInLegacy.data.provider).toBe("reviewer-provider");
      expect(builtInLegacy.data.model).toBe("review-model");
    }

    const customLegacy = TeamRoleSchema.safeParse({
      ...directRole,
      id: "custom-auditor",
    });
    expect(customLegacy.success).toBe(true);
    if (customLegacy.success) {
      expect(customLegacy.data.rolePrompt).toBeUndefined();
    }

    const clearedBuiltIn = TeamRoleSchema.safeParse({
      ...directRole,
      rolePrompt: "",
    });
    expect(clearedBuiltIn.success).toBe(true);
    if (clearedBuiltIn.success) {
      expect(clearedBuiltIn.data.rolePrompt).toBe("");
    }
  });

  it("accepts string rolePrompt values and preserves the raw string", () => {
    const parsed = TeamRoleSchema.parse(directRoleWithPrompt);
    expect(parsed.rolePrompt).toBe(
      "Anchor every finding to a file, symbol and line.",
    );

    // Schema only validates the string shape; blank normalization belongs to core.
    const blank = TeamRoleSchema.parse({ ...directRole, rolePrompt: "   \t\n " });
    expect(blank.rolePrompt).toBe("   \t\n ");
    const empty = TeamRoleSchema.parse({ ...directRole, rolePrompt: "" });
    expect(empty.rolePrompt).toBe("");

    // Direct roles still require provider/model when rolePrompt is present.
    const missingDirect = TeamRoleSchema.safeParse({
      ...directRoleWithPrompt,
      provider: undefined,
      model: undefined,
    });
    expect(missingDirect.success).toBe(false);
    if (!missingDirect.success) {
      expect(missingDirect.error.issues.map((issue) => issue.path)).toEqual([
        ["provider"],
        ["model"],
      ]);
    }
  });

  it("rejects non-string rolePrompt values", () => {
    for (const invalid of [null, 123, true, ["prompt"], { text: "prompt" }]) {
      const result = TeamRoleSchema.safeParse({
        ...directRole,
        rolePrompt: invalid,
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.some((issue) => issue.path[0] === "rolePrompt")).toBe(
          true,
        );
      }
    }
  });

  it("keeps strict rejection of unknown fields whether or not rolePrompt is set", () => {
    const withoutPrompt = TeamRoleSchema.safeParse({
      ...directRole,
      extraField: "nope",
    });
    expect(withoutPrompt.success).toBe(false);

    const withPrompt = TeamRoleSchema.safeParse({
      ...directRoleWithPrompt,
      unknownPromptField: "nope",
    });
    expect(withPrompt.success).toBe(false);
    if (!withPrompt.success) {
      expect(
        withPrompt.error.issues.some(
          (issue) =>
            issue.code === "unrecognized_keys" &&
            (issue.keys ?? []).includes("unknownPromptField"),
        ),
      ).toBe(true);
    }
  });

  it("allows rolePrompt to coexist with profileId on native profile roles", () => {
    const profileRole = {
      id: "reviewer",
      permissions: "read-only" as const,
      maxConcurrency: 1,
      enabledInModes: ["contract" as const],
      whenToUse: "Independent final review",
      profileId: "native-reviewer",
      rolePrompt: "Preserved across direct/profile toggle.",
    };

    const parsed = TeamRoleSchema.parse(profileRole);
    expect(parsed.profileId).toBe("native-reviewer");
    expect(parsed.rolePrompt).toBe("Preserved across direct/profile toggle.");
    expect(parsed.provider).toBeUndefined();
    expect(parsed.model).toBeUndefined();
    expect(parsed.thinking).toBeUndefined();

    // Legacy profile role without rolePrompt auto-backfills for built-in ids and stays undefined for custom ids.
    const legacyProfile = TeamRoleSchema.safeParse({
      id: "reviewer",
      permissions: "read-only",
      maxConcurrency: 1,
      enabledInModes: ["contract"],
      whenToUse: "Independent final review",
      profileId: "native-reviewer",
    });
    expect(legacyProfile.success).toBe(true);
    if (legacyProfile.success) {
      expect(legacyProfile.data.rolePrompt).toBe(DEFAULT_ROLE_PROMPTS.reviewer);
    }

    const customProfile = TeamRoleSchema.safeParse({
      id: "custom-reviewer",
      permissions: "read-only",
      maxConcurrency: 1,
      enabledInModes: ["contract"],
      whenToUse: "Independent final review",
      profileId: "native-reviewer",
    });
    expect(customProfile.success).toBe(true);
    if (customProfile.success) {
      expect(customProfile.data.rolePrompt).toBeUndefined();
    }

    // Profile roles still cannot override provider/model/thinking.
    for (const override of [
      { provider: "wrong-provider" },
      { model: "wrong-model" },
      { thinking: "low" as const },
    ]) {
      expect(
        TeamRoleSchema.safeParse({ ...profileRole, ...override }).success,
      ).toBe(false);
    }

    // Strictness also applies when profileId and rolePrompt coexist.
    expect(
      TeamRoleSchema.safeParse({ ...profileRole, extra: "nope" }).success,
    ).toBe(false);
  });
});

describe("DEFAULT_STANDARD_TEAM default rolePrompt contract", () => {
  it("validates as a TeamTopology with 6 roles that each have a non-empty Chinese rolePrompt", () => {
    const parsed = TeamTopologySchema.parse(DEFAULT_STANDARD_TEAM);
    expect(parsed.roles).toHaveLength(6);

    const roleIds = parsed.roles.map((role) => role.id);
    expect(new Set(roleIds).size).toBe(6);

    const prompts = new Set<string>();
    for (const role of parsed.roles) {
      expect(typeof role.rolePrompt).toBe("string");
      const prompt = role.rolePrompt ?? "";
      expect(prompt.trim().length).toBeGreaterThan(0);
      // Default rolePrompt copy is Chinese.
      expect(prompt).toMatch(/[\u4e00-\u9fff]/u);
      prompts.add(prompt.trim());
    }
    expect(prompts.size).toBe(6);
  });
});

describe("RoleFieldPatchSchema rolePrompt contract", () => {
  it("accepts rolePrompt with string and null values", () => {
    const stringPatch = RoleFieldPatchSchema.parse({
      field: "rolePrompt",
      value: "Set a role preset prompt.",
    });
    expect(stringPatch).toEqual({
      field: "rolePrompt",
      value: "Set a role preset prompt.",
    });

    const nullPatch = RoleFieldPatchSchema.parse({
      field: "rolePrompt",
      value: null,
    });
    expect(nullPatch).toEqual({ field: "rolePrompt", value: null });
  });

  it("rejects invalid rolePrompt patch values and shapes", () => {
    for (const invalidPatch of [
      { field: "rolePrompt" },
      { field: "rolePrompt", value: 123 },
      { field: "rolePrompt", value: true },
      { field: "rolePrompt", value: ["prompt"] },
      { field: "rolePrompt", value: { text: "prompt" } },
    ]) {
      expect(RoleFieldPatchSchema.safeParse(invalidPatch).success).toBe(false);
    }
  });

  it("composes rolePrompt fields into ConfigPatchOpSchema update_role_field and upsert_role", () => {
    const updateString = ConfigPatchOpSchema.safeParse({
      op: "update_role_field",
      teamId: "standard-team",
      roleId: "engineer",
      field: "rolePrompt",
      value: "Deliver focused, verified changes.",
    });
    expect(updateString.success).toBe(true);
    if (updateString.success) {
      expect(updateString.data).toMatchObject({
        op: "update_role_field",
        teamId: "standard-team",
        roleId: "engineer",
        field: "rolePrompt",
        value: "Deliver focused, verified changes.",
      });
    }

    const updateNull = ConfigPatchOpSchema.safeParse({
      op: "update_role_field",
      teamId: "standard-team",
      roleId: "engineer",
      field: "rolePrompt",
      value: null,
    });
    expect(updateNull.success).toBe(true);
    if (updateNull.success) {
      expect(updateNull.data).toMatchObject({
        field: "rolePrompt",
        value: null,
      });
    }

    const updateInvalid = ConfigPatchOpSchema.safeParse({
      op: "update_role_field",
      teamId: "standard-team",
      roleId: "engineer",
      field: "rolePrompt",
      value: 42,
    });
    expect(updateInvalid.success).toBe(false);

    const upsert = ConfigPatchOpSchema.safeParse({
      op: "upsert_role",
      teamId: "standard-team",
      role: directRoleWithPrompt,
    });
    expect(upsert.success).toBe(true);
    if (upsert.success) {
      expect(upsert.data).toMatchObject({
        op: "upsert_role",
        role: { id: "reviewer", rolePrompt: directRoleWithPrompt.rolePrompt },
      });
    }
  });
});
