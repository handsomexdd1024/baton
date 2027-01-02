import { describe, expect, it } from "vitest";
import {
  buildErrorPayload,
  computeReviewGateCapacity,
  DEFAULT_ERROR_REMEDIATION,
  DEFAULT_REVIEW_ALLOWED_ROLES,
  DEFAULT_STANDARD_TEAM,
  ERROR_HINT_MAX_CHARS,
  ERROR_NEXT_STEPS_MAX,
  ERROR_NEXT_STEP_MAX_CHARS,
  getDefaultRemediation,
  MEMBER_TOOL_METADATA,
  MEMBER_TOOL_NAMES,
  MEMBER_TOOL_SCHEMAS,
  MemberSkillInputSchema,
  resetTeamInListToStandard,
  resolveMemberSkillReadId,
  resolveSkillMaskEnabled,
  RoleSkillMaskSchema,
  RunStateSchema,
  sanitizeRemediation,
  TaskContractSchema,
  TeamRoleSchema,
  TeamTopologySchema,
  ConfigPatchOpSchema,
  type TeamTopology,
} from "../src/index.js";

function makeRole(overrides: Record<string, unknown> = {}) {
  return TeamRoleSchema.parse({
    id: "engineer",
    permissions: "write",
    allowBash: true,
    maxConcurrency: 4,
    enabledInModes: ["delegation", "team", "contract"],
    provider: "byr",
    model: "deepseek-flash",
    thinking: "high",
    whenToUse: "Implements task slices.",
    ...overrides,
  });
}

function makeTeam(overrides: Record<string, unknown> = {}): TeamTopology {
  return TeamTopologySchema.parse({
    id: "hybrid-team",
    name: "Hybrid Team",
    description: "Custom team",
    defaultMode: "team",
    defaultGate: "risk-gate",
    mergeStrategy: "merge",
    language: "en",
    maxActiveMembers: 4,
    roles: [
      makeRole({ id: "engineer" }),
      makeRole({
        id: "reviewer",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        enabledInModes: ["team", "contract"],
      }),
    ],
    ...overrides,
  });
}

describe("v1.5.0 protocol contracts: role skills & masks", () => {
  it("TeamRoleSchema.enabledSkills is optional and preserves unset vs empty as 0 mounted", () => {
    const unset = makeRole();
    expect(unset.enabledSkills).toBeUndefined();

    const empty = makeRole({ enabledSkills: [] });
    expect(empty.enabledSkills).toEqual([]);

    const mounted = makeRole({ enabledSkills: ["alpha", "beta"] });
    expect(mounted.enabledSkills).toEqual(["alpha", "beta"]);

    expect(() => makeRole({ enabledSkills: [""] })).toThrow();
    expect(() => makeRole({ enabledSkills: "alpha" })).toThrow();
  });

  it("RoleSkillMaskSchema validates role -> skill id arrays", () => {
    expect(RoleSkillMaskSchema.parse({ engineer: ["alpha"], reviewer: [] })).toEqual({
      engineer: ["alpha"],
      reviewer: [],
    });
    expect(() => RoleSkillMaskSchema.parse({ engineer: [""] })).toThrow();
    expect(() => RoleSkillMaskSchema.parse({ engineer: "alpha" })).toThrow();
  });

  it("RunStateSchema.roleSkillMask is optional and validates the mask record", () => {
    const maskSchema = RunStateSchema.shape.roleSkillMask;
    expect(maskSchema.parse(undefined)).toBeUndefined();
    expect(maskSchema.parse({ "engineer-1": ["b", "a"], specialist: [] })).toEqual({
      "engineer-1": ["b", "a"],
      specialist: [],
    });
    expect(() => maskSchema.parse({ engineer: [""] })).toThrow();
    expect(() => maskSchema.parse(["alpha"])).toThrow();
  });

  it("TaskContractSchema.skills accepts optional arrays and rejects blank ids", () => {
    const skillsSchema = TaskContractSchema.shape.skills;
    expect(skillsSchema.parse(undefined)).toBeUndefined();
    expect(skillsSchema.parse([])).toEqual([]);
    expect(skillsSchema.parse(["alpha", "beta"])).toEqual(["alpha", "beta"]);
    expect(() => skillsSchema.parse([""])).toThrow();
    expect(() => skillsSchema.parse("alpha")).toThrow();
  });

  it("computeReviewGateCapacity treats explicit mask as authoritative and only falls back when omitted", () => {
    const roles = [
      { id: "reviewer", maxConcurrency: 1, enabledInModes: ["team", "contract"] },
      { id: "specialist", maxConcurrency: 1, enabledInModes: [] },
    ] as const;
    const allowed = [...DEFAULT_REVIEW_ALLOWED_ROLES];

    // Omitted mask falls back to enabledInModes.includes(mode).
    expect(computeReviewGateCapacity(allowed, roles, "team")).toBe(1);
    // Explicit [] never fails open.
    expect(computeReviewGateCapacity(allowed, roles, "team", [])).toBe(0);
    // Opted-in optional role (specialist) is counted when explicitly masked.
    expect(
      computeReviewGateCapacity(allowed, roles, "team", ["specialist"]),
    ).toBe(1);
    expect(
      computeReviewGateCapacity(allowed, roles, "team", ["reviewer", "specialist"]),
    ).toBe(2);
  });
});

describe("v1.5.0 protocol contracts: MemberSkillInputSchema", () => {
  it("supports list and read actions with canonical id or legacy alias name", () => {
    expect(MemberSkillInputSchema.parse({ action: "list", runId: "run-1" })).toEqual({
      action: "list",
      runId: "run-1",
    });

    const byId = MemberSkillInputSchema.parse({
      action: "read",
      runId: "run-1",
      id: "alpha",
    });
    expect(byId).toEqual({ action: "read", runId: "run-1", id: "alpha" });
    if (byId.action === "read") expect(resolveMemberSkillReadId(byId)).toBe("alpha");

    const byName = MemberSkillInputSchema.parse({
      action: "read",
      runId: "run-1",
      name: "alpha",
    });
    expect(byName).toEqual({ action: "read", runId: "run-1", name: "alpha" });
    if (byName.action === "read") expect(resolveMemberSkillReadId(byName)).toBe("alpha");

    // Identical id + alias name is accepted (after trimming).
    const both = MemberSkillInputSchema.parse({
      action: "read",
      runId: "run-1",
      id: "alpha",
      name: " alpha ",
      file: "guide.md",
    });
    if (both.action === "read") expect(resolveMemberSkillReadId(both)).toBe("alpha");
  });

  it("rejects blank identifiers and conflicting id/name pairs with stage-specific messages", () => {
    const missing = MemberSkillInputSchema.safeParse({
      action: "read",
      runId: "run-1",
    });
    expect(missing.success).toBe(false);
    if (!missing.success) {
      expect(missing.error.issues[0]?.path).toEqual(["id"]);
      expect(missing.error.issues[0]?.message).toContain(
        'Provide canonical skill "id" (or alias "name")',
      );
    }

    const blank = MemberSkillInputSchema.safeParse({
      action: "read",
      runId: "run-1",
      id: "   ",
      name: "  ",
    });
    expect(blank.success).toBe(false);

    const conflict = MemberSkillInputSchema.safeParse({
      action: "read",
      runId: "run-1",
      id: "alpha",
      name: "beta",
    });
    expect(conflict.success).toBe(false);
    if (!conflict.success) {
      expect(conflict.error.issues[0]?.path).toEqual(["name"]);
      expect(conflict.error.issues[0]?.message).toContain(
        'Conflicting skill identifiers: id="alpha" and alias name="beta" must match',
      );
    }

    expect(() =>
      MemberSkillInputSchema.parse({ action: "list", runId: "" }),
    ).toThrow();
  });

  it("registers member_skill as the sixth member tool consistently across names, schemas and metadata", () => {
    expect(MEMBER_TOOL_NAMES).toEqual([
      "member_task",
      "member_report",
      "member_note",
      "member_plan",
      "member_verdict",
      "member_skill",
    ]);
    expect(MEMBER_TOOL_NAMES).toHaveLength(6);
    expect(Object.keys(MEMBER_TOOL_SCHEMAS)).toEqual([...MEMBER_TOOL_NAMES]);
    expect(Object.keys(MEMBER_TOOL_METADATA)).toEqual([...MEMBER_TOOL_NAMES]);
    expect(MEMBER_TOOL_SCHEMAS.member_skill).toBe(MemberSkillInputSchema);
  });
});

describe("v1.5.0 protocol contracts: ERR_SKILL_MASKED remediation bounds", () => {
  it("provides bilingual remediation stating unset/empty enabledSkills means 0 skills", () => {
    const remediation = getDefaultRemediation("ERR_SKILL_MASKED");
    expect(remediation).toEqual(DEFAULT_ERROR_REMEDIATION.ERR_SKILL_MASKED);
    expect(remediation.hint).toContain(
      "unset/empty enabledSkills means 0 skills allowed",
    );
    expect(remediation.hint).toContain("空数组均表示 0 个 Skill");
    expect(remediation.nextSteps).toHaveLength(ERROR_NEXT_STEPS_MAX);
    expect(remediation.nextSteps[0]).toContain('member_skill(action="list", runId)');
    expect(remediation.nextSteps[1]).toContain("Do not retry reading unmounted skills");
    expect(remediation.nextSteps[2]).toContain("member_report(question|blocker)");
  });

  it("respects hint/step character and count limits even after sanitization", () => {
    const defaultHint = DEFAULT_ERROR_REMEDIATION.ERR_SKILL_MASKED.hint;
    expect(defaultHint.length).toBeLessThanOrEqual(ERROR_HINT_MAX_CHARS);
    for (const step of DEFAULT_ERROR_REMEDIATION.ERR_SKILL_MASKED.nextSteps) {
      expect(step.length).toBeLessThanOrEqual(ERROR_NEXT_STEP_MAX_CHARS);
    }

    // Default remediation survives sanitization unchanged.
    const sanitizedDefault = sanitizeRemediation(
      DEFAULT_ERROR_REMEDIATION.ERR_SKILL_MASKED,
    );
    expect(sanitizedDefault.hint).toBe(defaultHint);
    expect(sanitizedDefault.nextSteps).toEqual([
      ...DEFAULT_ERROR_REMEDIATION.ERR_SKILL_MASKED.nextSteps,
    ]);

    // Oversized / too-many steps are clamped to the protocol bounds.
    const clamped = sanitizeRemediation({
      hint: "x".repeat(ERROR_HINT_MAX_CHARS + 50),
      nextSteps: [
        "a".repeat(ERROR_NEXT_STEP_MAX_CHARS + 10),
        "step-2",
        "step-3",
        "step-4",
        "step-5",
      ],
    });
    expect(clamped.hint.length).toBeLessThanOrEqual(ERROR_HINT_MAX_CHARS);
    expect(clamped.nextSteps).toHaveLength(ERROR_NEXT_STEPS_MAX);
    for (const step of clamped.nextSteps) {
      expect(step.length).toBeLessThanOrEqual(ERROR_NEXT_STEP_MAX_CHARS);
    }
  });

  it("buildErrorPayload attaches bounded ERR_SKILL_MASKED remediation without leaking secrets", () => {
    const payload = buildErrorPayload({
      code: "ERR_SKILL_MASKED",
      message: "Requested skill is not authorized for this role/task",
      details: { authorizedCount: 0 },
    });
    expect(payload.code).toBe("ERR_SKILL_MASKED");
    expect(payload.hint).toContain("0 skills allowed");
    expect(payload.nextSteps).toHaveLength(ERROR_NEXT_STEPS_MAX);
    expect(payload.hint.length).toBeLessThanOrEqual(ERROR_HINT_MAX_CHARS);

    const custom = buildErrorPayload({
      code: "ERR_SKILL_MASKED",
      message: "masked",
      hint: `Bearer supersecret-token ${"y".repeat(ERROR_HINT_MAX_CHARS + 30)}`,
      nextSteps: ["1", "2", "3", "4"],
    });
    expect(custom.hint).not.toContain("supersecret-token");
    expect(custom.hint).toContain("Bearer [REDACTED]");
    expect(custom.hint.length).toBeLessThanOrEqual(ERROR_HINT_MAX_CHARS);
    expect(custom.nextSteps).toHaveLength(ERROR_NEXT_STEPS_MAX);
  });
});

describe("v1.5.0 protocol contracts: resetTeamInListToStandard pure helper", () => {
  function threeTeams(): TeamTopology[] {
    return [
      makeTeam({ id: "standard-team", name: "standard-team", roles: [makeRole()] }),
      makeTeam({
        id: "hybrid-team",
        name: "Hybrid Team",
        description: "Custom hybrid",
        roles: [
          makeRole({ id: "engineer" }),
          makeRole({ id: "designer", permissions: "read-only", allowBash: false }),
        ],
      }),
      makeTeam({
        id: "exp-team",
        name: "Exp Team",
        description: "Experimental",
        defaultMode: "contract",
        defaultGate: "brief-confirm",
        mergeStrategy: "rebase",
        maxActiveMembers: 6,
        roles: [makeRole({ id: "researcher", permissions: "read-only", allowBash: false })],
      }),
    ];
  }

  it("resets only the selected second team among three and leaves siblings untouched", () => {
    const original = threeTeams();
    const snapshot = JSON.stringify(original);

    const next = resetTeamInListToStandard(original, 1);

    expect(next).toHaveLength(3);
    // Pure: input list is never mutated.
    expect(JSON.stringify(original)).toBe(snapshot);

    // Team 1 and 3 are zero-modification clones.
    expect(next[0]).toEqual(original[0]);
    expect(next[2]).toEqual(original[2]);

    // Team 2 keeps original id/name but resets topology + roles to built-in standard.
    expect(next[1]?.id).toBe("hybrid-team");
    expect(next[1]?.name).toBe("Hybrid Team");
    expect(next[1]?.roles).toEqual(DEFAULT_STANDARD_TEAM.roles);
    expect(next[1]?.description).toBe(DEFAULT_STANDARD_TEAM.description);
    expect(next[1]?.defaultMode).toBe(DEFAULT_STANDARD_TEAM.defaultMode);
    expect(next[1]?.defaultGate).toBe(DEFAULT_STANDARD_TEAM.defaultGate);
    expect(next[1]?.mergeStrategy).toBe(DEFAULT_STANDARD_TEAM.mergeStrategy);
    expect(next[1]?.language).toBe(DEFAULT_STANDARD_TEAM.language);
    expect(next[1]?.maxActiveMembers).toBe(DEFAULT_STANDARD_TEAM.maxActiveMembers);
  });

  it("matches by teamKey first then name, and standard-team resets as the standard clone", () => {
    const original = threeTeams();

    const byId = resetTeamInListToStandard(original, "exp-team");
    expect(byId[2]?.id).toBe("exp-team");
    expect(byId[2]?.name).toBe("Exp Team");
    expect(byId[2]?.roles).toEqual(DEFAULT_STANDARD_TEAM.roles);
    expect(byId[0]).toEqual(original[0]);
    expect(byId[1]).toEqual(original[1]);

    const byName = resetTeamInListToStandard(original, "Hybrid Team");
    expect(byName[1]?.id).toBe("hybrid-team");
    expect(byName[1]?.roles).toEqual(DEFAULT_STANDARD_TEAM.roles);
    expect(byName[0]).toEqual(original[0]);
    expect(byName[2]).toEqual(original[2]);

    const standard = resetTeamInListToStandard(original, "standard-team");
    expect(standard[0]).toEqual(
      TeamTopologySchema.parse({
        ...DEFAULT_STANDARD_TEAM,
        roles: DEFAULT_STANDARD_TEAM.roles,
      }),
    );
    expect(standard[1]).toEqual(original[1]);
    expect(standard[2]).toEqual(original[2]);
  });

  it("throws ERR_NOT_FOUND for invalid indices or unknown/blank team identifiers", () => {
    const original = threeTeams();

    expect(() => resetTeamInListToStandard(original, -1)).toThrow(
      /ERR_NOT_FOUND: Team index -1 is out of range \(teams length: 3\)/,
    );
    expect(() => resetTeamInListToStandard(original, 3)).toThrow(
      /ERR_NOT_FOUND: Team index 3 is out of range \(teams length: 3\)/,
    );
    expect(() => resetTeamInListToStandard(original, 1.5)).toThrow(
      /ERR_NOT_FOUND: Team index 1\.5 is out of range/,
    );
    expect(() => resetTeamInListToStandard(original, "missing-team")).toThrow(
      /ERR_NOT_FOUND: Team "missing-team" not found/,
    );
    expect(() => resetTeamInListToStandard(original, "  ")).toThrow(
      /ERR_NOT_FOUND: Target team id must not be empty/,
    );
  });
});

describe("skillMaskEnabled switches and precedence (team > role)", () => {
  it("resolves team > role > default(true)", () => {
    expect(resolveSkillMaskEnabled(undefined, undefined)).toBe(true);
    expect(resolveSkillMaskEnabled(undefined, true)).toBe(true);
    expect(resolveSkillMaskEnabled(undefined, false)).toBe(false);
    expect(resolveSkillMaskEnabled(true, undefined)).toBe(true);
    expect(resolveSkillMaskEnabled(true, true)).toBe(true);
    expect(resolveSkillMaskEnabled(true, false)).toBe(true);
    expect(resolveSkillMaskEnabled(false, undefined)).toBe(false);
    expect(resolveSkillMaskEnabled(false, true)).toBe(false);
    expect(resolveSkillMaskEnabled(false, false)).toBe(false);
  });

  it("validates optional boolean skillMaskEnabled on TeamTopology, TeamRole, and ConfigPatchOp", () => {
    const role = makeRole({ skillMaskEnabled: false });
    expect(role.skillMaskEnabled).toBe(false);
    expect(() => makeRole({ skillMaskEnabled: "off" })).toThrow();

    const team = TeamTopologySchema.parse({
      id: "mask-team",
      name: "Mask Team",
      skillMaskEnabled: false,
      roles: [role],
    });
    expect(team.skillMaskEnabled).toBe(false);
    expect(() =>
      TeamTopologySchema.parse({
        id: "mask-team",
        name: "Mask Team",
        skillMaskEnabled: 0,
        roles: [role],
      }),
    ).toThrow();

    expect(
      ConfigPatchOpSchema.parse({
        op: "set_team_field",
        teamId: "mask-team",
        field: "skillMaskEnabled",
        value: null,
      }),
    ).toEqual({
      op: "set_team_field",
      teamId: "mask-team",
      field: "skillMaskEnabled",
      value: null,
    });
    expect(
      ConfigPatchOpSchema.parse({
        op: "update_role_field",
        teamId: "mask-team",
        roleId: "engineer",
        field: "skillMaskEnabled",
        value: false,
      }),
    ).toEqual({
      op: "update_role_field",
      teamId: "mask-team",
      roleId: "engineer",
      field: "skillMaskEnabled",
      value: false,
    });
  });
});
