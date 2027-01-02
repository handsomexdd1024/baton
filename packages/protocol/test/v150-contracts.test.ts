import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as ProtocolExports from "../src/index.js";
import {
  backfillDefaultRolePrompt,
  buildDefaultReviewPolicy,
  buildErrorPayload,
  CAPTAIN_TOOL_NAMES,
  CAPTAIN_TOOL_SCHEMAS,
  CaptainSkillsByModeSchema,
  CaptainSkillsConfigSchema,
  computeReviewGateCapacity,
  ConfigPatchOpSchema,
  DEFAULT_ERROR_REMEDIATION,
  DEFAULT_REVIEW_ALLOWED_ROLES,
  DEFAULT_ROLE_PROMPTS,
  DEFAULT_STANDARD_TEAM,
  ERROR_HINT_MAX_CHARS,
  ERROR_NEXT_STEPS_MAX,
  ERROR_NEXT_STEP_MAX_CHARS,
  getDefaultRemediation,
  getDefaultRolePrompt,
  isOpaqueTeamId,
  isWildcardSkillList,
  MEMBER_TOOL_METADATA,
  MEMBER_TOOL_NAMES,
  MEMBER_TOOL_SCHEMAS,
  MemberSkillInputSchema,
  mergeSkillLists,
  normalizeSkillIdList,
  OPAQUE_TEAM_ID_PREFIX,
  OrchErrorCodeSchema,
  OrchRunCreateInputSchema,
  OrchRunInputSchema,
  resetTeamInListToStandard,
  resolveCaptainSkillsForMode,
  resolveMemberSkillReadId,
  resolveSkillMaskEnabled,
  RoleFieldPatchSchema,
  RoleSkillMaskSchema,
  RunStateSchema,
  sanitizeRemediation,
  SKILL_WILDCARD,
  SkillScopeSchema,
  TaskContractSchema,
  teamDisplayName,
  TeamFieldPatchSchema,
  TeamRoleSchema,
  TeamTopologySaveInputSchema,
  TeamTopologySchema,
  WorkspaceRoleSkillsSchema,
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

describe("skillMaskEnabled flattening, wildcard migration, and patch contracts", () => {
  it("resolveSkillMaskEnabled uses only the team-level master switch (default true)", () => {
    expect(resolveSkillMaskEnabled(undefined)).toBe(true);
    expect(resolveSkillMaskEnabled(true)).toBe(true);
    expect(resolveSkillMaskEnabled(false)).toBe(false);
  });

  it("losslessly migrates legacy role.skillMaskEnabled===false to enabledSkills:[\"*\"] and strips legacy field", () => {
    const fromUnset = makeRole({ skillMaskEnabled: false });
    expect(fromUnset.enabledSkills).toEqual(["*"]);
    expect("skillMaskEnabled" in fromUnset).toBe(false);

    const fromEmpty = makeRole({ skillMaskEnabled: false, enabledSkills: [] });
    expect(fromEmpty.enabledSkills).toEqual(["*"]);
    expect("skillMaskEnabled" in fromEmpty).toBe(false);

    const fromList = makeRole({
      skillMaskEnabled: false,
      enabledSkills: ["alpha", "beta"],
    });
    expect(fromList.enabledSkills).toEqual(["*"]);
    expect("skillMaskEnabled" in fromList).toBe(false);

    const alreadyWildcard = makeRole({
      skillMaskEnabled: false,
      enabledSkills: ["*"],
    });
    expect(alreadyWildcard.enabledSkills).toEqual(["*"]);
    expect("skillMaskEnabled" in alreadyWildcard).toBe(false);

    const legacyTrue = makeRole({
      skillMaskEnabled: true,
      enabledSkills: ["alpha"],
    });
    expect(legacyTrue.enabledSkills).toEqual(["alpha"]);
    expect("skillMaskEnabled" in legacyTrue).toBe(false);

    const legacyTrueUnset = makeRole({ skillMaskEnabled: true });
    expect(legacyTrueUnset.enabledSkills).toBeUndefined();
    expect("skillMaskEnabled" in legacyTrueUnset).toBe(false);

    const legacyUndefined = makeRole({ skillMaskEnabled: undefined });
    expect(legacyUndefined.enabledSkills).toBeUndefined();
    expect("skillMaskEnabled" in legacyUndefined).toBe(false);

    // Non-boolean legacy values and unrelated unknown keys are still rejected strictly.
    expect(() => makeRole({ skillMaskEnabled: "off" })).toThrow();
    expect(() => makeRole({ skillMaskEnabled: 0 })).toThrow();
    expect(() => makeRole({ skillMaskEnabled: null })).toThrow();
    expect(() =>
      makeRole({ skillMaskEnabled: false, extraUnknownField: "nope" }),
    ).toThrow();
    expect(() =>
      makeRole({ skillMaskEnabled: false, enabledSkills: [""] }),
    ).toThrow();
  });

  it("validates TeamTopology.skillMaskEnabled/captainSkills and updated ConfigPatchOp fields", () => {
    const role = makeRole({ enabledSkills: ["*"] });
    const team = TeamTopologySchema.parse({
      id: "mask-team",
      name: "Mask Team",
      skillMaskEnabled: false,
      captainSkills: {
        delegation: ["billion-context-compression"],
        team: ["*"],
        contract: ["wave-decomposition", "billion-context-compression"],
      },
      roles: [role],
    });
    expect(team.skillMaskEnabled).toBe(false);
    expect(team.captainSkills).toEqual({
      delegation: ["billion-context-compression"],
      team: ["*"],
      contract: ["wave-decomposition", "billion-context-compression"],
    });
    expect(() =>
      TeamTopologySchema.parse({
        id: "mask-team",
        name: "Mask Team",
        skillMaskEnabled: 0,
        roles: [role],
      }),
    ).toThrow();

    // Team patch supports skillMaskEnabled and captainSkills (array, by-mode, null).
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
      TeamFieldPatchSchema.parse({
        field: "captainSkills",
        value: ["wave-decomposition"],
      }),
    ).toEqual({
      field: "captainSkills",
      value: ["wave-decomposition"],
    });
    expect(
      TeamFieldPatchSchema.parse({
        field: "captainSkills",
        value: { contract: ["wave-decomposition"] },
      }),
    ).toEqual({
      field: "captainSkills",
      value: { contract: ["wave-decomposition"] },
    });
    expect(
      TeamFieldPatchSchema.parse({
        field: "captainSkills",
        value: null,
      }),
    ).toEqual({
      field: "captainSkills",
      value: null,
    });

    // Role patch supports enabledSkills (string[] | null) and rejects removed skillMaskEnabled.
    expect(
      ConfigPatchOpSchema.parse({
        op: "update_role_field",
        teamId: "mask-team",
        roleId: "engineer",
        field: "enabledSkills",
        value: ["alpha", "*"],
      }),
    ).toEqual({
      op: "update_role_field",
      teamId: "mask-team",
      roleId: "engineer",
      field: "enabledSkills",
      value: ["alpha", "*"],
    });
    expect(
      RoleFieldPatchSchema.parse({ field: "enabledSkills", value: null }),
    ).toEqual({ field: "enabledSkills", value: null });
    expect(
      RoleFieldPatchSchema.safeParse({
        field: "skillMaskEnabled",
        value: false,
      }).success,
    ).toBe(false);
  });
});

describe("SkillScope, wildcard normalization, mergeSkillLists, captainSkills & workspaceRoleSkills", () => {
  it("extends SkillScopeSchema to repo | global | bundled", () => {
    expect(SkillScopeSchema.options).toEqual(["repo", "global", "bundled"]);
    expect(SkillScopeSchema.parse("bundled")).toBe("bundled");
    expect(() => SkillScopeSchema.parse("remote")).toThrow();
  });

  it("handles wildcard detection, normalization absorption, and mergeSkillLists union semantics", () => {
    expect(SKILL_WILDCARD).toBe("*");
    expect(isWildcardSkillList(undefined)).toBe(false);
    expect(isWildcardSkillList([])).toBe(false);
    expect(isWildcardSkillList(["alpha"])).toBe(false);
    expect(isWildcardSkillList(["*"])).toBe(true);
    expect(isWildcardSkillList(["alpha", " * "])).toBe(true);

    expect(normalizeSkillIdList(undefined)).toEqual([]);
    expect(normalizeSkillIdList([])).toEqual([]);
    expect(normalizeSkillIdList([" beta ", "alpha", "", "beta"])).toEqual([
      "alpha",
      "beta",
    ]);
    expect(normalizeSkillIdList(["alpha", "*", "beta"])).toEqual(["*"]);

    expect(mergeSkillLists(["b", "a"], ["c", "a"])).toEqual(["a", "b", "c"]);
    expect(mergeSkillLists(["*"], ["a"])).toEqual(["*"]);
    expect(mergeSkillLists(["a"], ["*"])).toEqual(["*"]);
    expect(mergeSkillLists(undefined, [" b ", "a"])).toEqual(["a", "b"]);
    expect(mergeSkillLists([], undefined)).toEqual([]);
  });

  it("validates RunMode-keyed CaptainSkillsConfig and resolves skills per mode", () => {
    expect(
      CaptainSkillsByModeSchema.parse({
        delegation: ["a"],
        team: ["b"],
        contract: ["c", "a"],
      }),
    ).toEqual({
      delegation: ["a"],
      team: ["b"],
      contract: ["c", "a"],
    });
    // Old l1/l2/l3 keys are rejected strictly.
    expect(
      CaptainSkillsByModeSchema.safeParse({ l1: ["a"], l2: ["b"], l3: ["c"] })
        .success,
    ).toBe(false);
    expect(
      CaptainSkillsConfigSchema.safeParse({ l3: ["wave-decomposition"] }).success,
    ).toBe(false);

    const byMode = {
      delegation: ["z", "a"],
      team: ["*"],
      contract: ["wave-decomposition", "billion-context-compression"],
    };
    expect(resolveCaptainSkillsForMode(byMode, "delegation")).toEqual(["a", "z"]);
    expect(resolveCaptainSkillsForMode(byMode, "team")).toEqual(["*"]);
    expect(resolveCaptainSkillsForMode(byMode, "contract")).toEqual([
      "billion-context-compression",
      "wave-decomposition",
    ]);
    expect(resolveCaptainSkillsForMode(byMode, "none")).toEqual([]);
    expect(resolveCaptainSkillsForMode(undefined, "contract")).toEqual([]);

    // Flat array form normalizes directly (including wildcard absorption).
    expect(
      resolveCaptainSkillsForMode(["b", "a", "a"], "delegation"),
    ).toEqual(["a", "b"]);
    expect(resolveCaptainSkillsForMode(["b", "a"], "none")).toEqual(["a", "b"]);
    expect(resolveCaptainSkillsForMode(["a", "*"], "contract")).toEqual(["*"]);
  });

  it("validates WorkspaceRoleSkillsSchema and blocks prototype pollution keys", () => {
    const valid = WorkspaceRoleSkillsSchema.parse({
      captain: ["wave-decomposition"],
      engineer: ["alpha", "beta"],
      reviewer: ["*"],
    });
    expect(valid).toEqual({
      captain: ["wave-decomposition"],
      engineer: ["alpha", "beta"],
      reviewer: ["*"],
    });

    const withProto = JSON.parse('{"__proto__":["evil"],"engineer":["ok"]}');
    expect(WorkspaceRoleSkillsSchema.safeParse(withProto).success).toBe(false);
    expect(
      OrchRunCreateInputSchema.safeParse({
        action: "create",
        teamName: "standard-team",
        mode: "contract",
        workspaceRoleSkills: withProto,
      }).success,
    ).toBe(false);
    const nullProtoBlocked = Object.create(null) as Record<string, string[]>;
    nullProtoBlocked.__proto__ = ["evil"];
    expect(WorkspaceRoleSkillsSchema.safeParse(nullProtoBlocked).success).toBe(
      false,
    );
    const nullProtoValid = Object.create(null) as Record<string, string[]>;
    nullProtoValid.engineer = ["alpha"];
    expect(WorkspaceRoleSkillsSchema.parse(nullProtoValid)).toEqual({
      engineer: ["alpha"],
    });
    expect(
      WorkspaceRoleSkillsSchema.safeParse({ " __proto__ ": ["evil"] }).success,
    ).toBe(false);
    expect(
      WorkspaceRoleSkillsSchema.safeParse({ constructor: ["evil"] }).success,
    ).toBe(false);
    expect(
      WorkspaceRoleSkillsSchema.safeParse({ prototype: ["evil"] }).success,
    ).toBe(false);
    expect(
      WorkspaceRoleSkillsSchema.safeParse({ "": ["evil"] }).success,
    ).toBe(false);
    expect(
      WorkspaceRoleSkillsSchema.safeParse({ "   ": ["evil"] }).success,
    ).toBe(false);
    expect(
      WorkspaceRoleSkillsSchema.safeParse({ engineer: [""] }).success,
    ).toBe(false);
    expect(
      WorkspaceRoleSkillsSchema.safeParse({ engineer: "alpha" }).success,
    ).toBe(false);
    expect(WorkspaceRoleSkillsSchema.safeParse(null).success).toBe(false);
    expect(WorkspaceRoleSkillsSchema.safeParse(["alpha"]).success).toBe(false);
    expect(WorkspaceRoleSkillsSchema.parse({})).toEqual({});
    expect(WorkspaceRoleSkillsSchema.parse({ engineer: [] })).toEqual({
      engineer: [],
    });

    const runCreate = OrchRunCreateInputSchema.parse({
      action: "create",
      teamName: "standard-team",
      mode: "contract",
      workspaceRoleSkills: {
        captain: ["wave-decomposition"],
        engineer: ["repo-skill"],
      },
    });
    expect(runCreate.workspaceRoleSkills).toEqual({
      captain: ["wave-decomposition"],
      engineer: ["repo-skill"],
    });
  });

  it("serializes WorkspaceRoleSkillsSchema, team schemas, and all MCP tool schemas with z.toJSONSchema() without error", () => {
    const expectedRecordJson = {
      type: "object",
      propertyNames: { type: "string", minLength: 1 },
      additionalProperties: {
        type: "array",
        items: { type: "string", minLength: 1 },
      },
    };
    expect(z.toJSONSchema(WorkspaceRoleSkillsSchema)).toMatchObject(
      expectedRecordJson,
    );
    expect(
      z.toJSONSchema(WorkspaceRoleSkillsSchema, { io: "input" }),
    ).toMatchObject(expectedRecordJson);

    // Every Captain and Member MCP tool schema must convert cleanly for both
    // default (MCP server output) and input (Paseo agent tool) JSON Schema modes.
    for (const name of CAPTAIN_TOOL_NAMES) {
      const schema = CAPTAIN_TOOL_SCHEMAS[name];
      expect(() => z.toJSONSchema(schema), `CAPTAIN_TOOL_SCHEMAS.${name}`).not.toThrow();
      expect(
        () => z.toJSONSchema(schema, { io: "input" }),
        `CAPTAIN_TOOL_SCHEMAS.${name} (io: input)`,
      ).not.toThrow();
    }
    for (const name of MEMBER_TOOL_NAMES) {
      const schema = MEMBER_TOOL_SCHEMAS[name];
      expect(() => z.toJSONSchema(schema), `MEMBER_TOOL_SCHEMAS.${name}`).not.toThrow();
      expect(
        () => z.toJSONSchema(schema, { io: "input" }),
        `MEMBER_TOOL_SCHEMAS.${name} (io: input)`,
      ).not.toThrow();
    }

    // Explicitly verify newly added team/run schemas as well as every exported Zod schema in @baton/protocol.
    const explicitSchemas = [
      ["CaptainSkillsByModeSchema", CaptainSkillsByModeSchema],
      ["CaptainSkillsConfigSchema", CaptainSkillsConfigSchema],
      ["WorkspaceRoleSkillsSchema", WorkspaceRoleSkillsSchema],
      ["RoleSkillMaskSchema", RoleSkillMaskSchema],
      ["TeamRoleSchema", TeamRoleSchema],
      ["TeamTopologySchema", TeamTopologySchema],
      ["TeamTopologySaveInputSchema", TeamTopologySaveInputSchema],
      ["OrchRunCreateInputSchema", OrchRunCreateInputSchema],
      ["OrchRunInputSchema", OrchRunInputSchema],
    ] as const;
    for (const [label, schema] of explicitSchemas) {
      expect(() => z.toJSONSchema(schema), label).not.toThrow();
      expect(() => z.toJSONSchema(schema, { io: "input" }), `${label} (io: input)`).not.toThrow();
    }

    for (const [exportName, value] of Object.entries(ProtocolExports)) {
      if (value instanceof z.ZodType) {
        expect(() => z.toJSONSchema(value), exportName).not.toThrow();
        expect(
          () => z.toJSONSchema(value, { io: "input" }),
          `${exportName} (io: input)`,
        ).not.toThrow();
      }
    }
  });

  it("DEFAULT_STANDARD_TEAM ships skillMaskEnabled:true, captainSkills, role skills, rolePrompts, and valid review roles", () => {
    expect(DEFAULT_STANDARD_TEAM.skillMaskEnabled).toBe(true);
    expect(DEFAULT_STANDARD_TEAM.captainSkills).toEqual({
      delegation: ["billion-context-compression"],
      team: ["billion-context-compression"],
      contract: ["wave-decomposition", "billion-context-compression"],
    });

    const byId = new Map(
      DEFAULT_STANDARD_TEAM.roles.map((role) => [role.id, role]),
    );
    expect(byId.get("researcher")?.enabledSkills).toEqual([
      "codebase-mapping",
      "billion-context-compression",
    ]);
    expect(byId.get("tech-lead")?.enabledSkills).toEqual([
      "contract-slicing",
      "billion-context-compression",
    ]);
    expect(byId.get("engineer")?.enabledSkills).toEqual([
      "billion-context-compression",
    ]);
    expect(byId.get("debugger")?.enabledSkills).toEqual([
      "debugger-triage",
      "billion-context-compression",
    ]);
    expect(byId.get("reviewer")?.enabledSkills).toEqual([
      "code-review-verdict",
      "billion-context-compression",
    ]);
    expect(byId.get("specialist")?.enabledSkills).toEqual([
      "escalation-arbitration",
      "code-review-verdict",
      "billion-context-compression",
    ]);

    for (const role of DEFAULT_STANDARD_TEAM.roles) {
      expect(role.rolePrompt).toBe(DEFAULT_ROLE_PROMPTS[role.id]);
      expect("skillMaskEnabled" in role).toBe(false);
    }

    // Review policy defaults only reference real roles in DEFAULT_STANDARD_TEAM.
    const standardRoleIds = new Set(byId.keys());
    for (const allowedRole of DEFAULT_REVIEW_ALLOWED_ROLES) {
      expect(standardRoleIds.has(allowedRole)).toBe(true);
      expect(allowedRole).not.toBe("hetero-reviewer");
    }
    const defaultPolicy = buildDefaultReviewPolicy(DEFAULT_STANDARD_TEAM.roles);
    for (const roleId of [
      ...defaultPolicy.l2.finalReview.allowedRoles,
      ...defaultPolicy.l3.sliceReview.allowedRoles,
      ...defaultPolicy.l3.finalReview.allowedRoles,
    ]) {
      expect(standardRoleIds.has(roleId)).toBe(true);
    }
  });

  it("exports 8 DEFAULT_ROLE_PROMPTS with WYSIWYG undefined-only backfill and strict empty-string preservation", () => {
    const canonicalRoles = [
      "researcher",
      "tech-lead",
      "engineer",
      "debugger",
      "reviewer",
      "specialist",
      "reviewer-deep",
      "cua-operator",
    ] as const;
    expect(Object.keys(DEFAULT_ROLE_PROMPTS).sort()).toEqual(
      [...canonicalRoles].sort(),
    );
    for (const roleId of canonicalRoles) {
      const prompt = getDefaultRolePrompt(roleId);
      expect(prompt).toBe(DEFAULT_ROLE_PROMPTS[roleId]);
      expect(prompt?.length).toBeGreaterThan(20);
    }
    expect(getDefaultRolePrompt("custom-role")).toBeUndefined();
    expect(getDefaultRolePrompt("__proto__")).toBeUndefined();
    expect(getDefaultRolePrompt("constructor")).toBeUndefined();

    expect(backfillDefaultRolePrompt("engineer", undefined)).toBe(
      DEFAULT_ROLE_PROMPTS.engineer,
    );
    expect(backfillDefaultRolePrompt("engineer", "")).toBe("");
    expect(backfillDefaultRolePrompt("engineer", "custom")).toBe("custom");
    expect(backfillDefaultRolePrompt("custom-role", undefined)).toBeUndefined();

    // TeamRoleSchema auto-backfills built-in roles when undefined, keeps "" strictly, leaves custom roles undefined.
    const backfilled = makeRole({ id: "reviewer-deep" });
    expect(backfilled.rolePrompt).toBe(DEFAULT_ROLE_PROMPTS["reviewer-deep"]);

    const explicitlyCleared = makeRole({ id: "engineer", rolePrompt: "" });
    expect(explicitlyCleared.rolePrompt).toBe("");

    const customUnset = makeRole({ id: "custom-qa" });
    expect(customUnset.rolePrompt).toBeUndefined();
  });

  it("supports Plan A team.id stealth contracts (TeamTopologySaveInputSchema, teamDisplayName, opaque ids)", () => {
    expect(OPAQUE_TEAM_ID_PREFIX).toBe("team-");
    expect(isOpaqueTeamId("team-1a2b3c4d")).toBe(true);
    expect(isOpaqueTeamId("standard-team")).toBe(false);
    expect(isOpaqueTeamId("team-1234")).toBe(false);

    expect(teamDisplayName({ id: "team-1a2b3c4d", name: "  Alpha Squad " })).toBe(
      "Alpha Squad",
    );
    expect(teamDisplayName({ id: "team-1a2b3c4d", name: "   " })).toBe(
      "team-1a2b3c4d",
    );

    const draftWithoutId = TeamTopologySaveInputSchema.parse({
      name: "Custom Squad",
      roles: [makeRole()],
    });
    expect(draftWithoutId.id).toBe("");
    expect(draftWithoutId.name).toBe("Custom Squad");

    const draftWithId = TeamTopologySaveInputSchema.parse({
      id: "team-1a2b3c4d",
      name: "Custom Squad",
      roles: [makeRole()],
    });
    expect(draftWithId.id).toBe("team-1a2b3c4d");

    // Blank team name is rejected on both persisted and save-input schemas.
    expect(
      TeamTopologySaveInputSchema.safeParse({
        name: "   ",
        roles: [makeRole()],
      }).success,
    ).toBe(false);
    expect(
      TeamTopologySchema.safeParse({
        id: "team-1a2b3c4d",
        name: "   ",
        roles: [makeRole()],
      }).success,
    ).toBe(false);
  });

  it("registers ERR_UNKNOWN_SKILL and ERR_SKILL_NOT_ALLOWED alongside ERR_SKILL_MASKED with bounded remediation", () => {
    expect(OrchErrorCodeSchema.options).toContain("ERR_SKILL_MASKED");
    expect(OrchErrorCodeSchema.options).toContain("ERR_UNKNOWN_SKILL");
    expect(OrchErrorCodeSchema.options).toContain("ERR_SKILL_NOT_ALLOWED");

    for (const code of ["ERR_UNKNOWN_SKILL", "ERR_SKILL_NOT_ALLOWED"] as const) {
      const rem = getDefaultRemediation(code);
      expect(rem).toEqual(DEFAULT_ERROR_REMEDIATION[code]);
      expect(rem.hint.length).toBeGreaterThan(0);
      expect(rem.hint.length).toBeLessThanOrEqual(ERROR_HINT_MAX_CHARS);
      expect(rem.hint).toMatch(/[\u4e00-\u9fff]/u);
      expect(rem.nextSteps.length).toBeGreaterThan(0);
      expect(rem.nextSteps.length).toBeLessThanOrEqual(ERROR_NEXT_STEPS_MAX);
      for (const step of rem.nextSteps) {
        expect(step.length).toBeLessThanOrEqual(ERROR_NEXT_STEP_MAX_CHARS);
      }

      const payload = buildErrorPayload({
        code,
        message: `Skill check failed (${code})`,
      });
      expect(payload.code).toBe(code);
      expect(payload.hint).toBe(rem.hint);
      expect(payload.nextSteps).toEqual(rem.nextSteps);
    }
  });
});
