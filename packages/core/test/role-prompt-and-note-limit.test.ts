import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyConfigPatchOps,
  buildMemberSystemPrompt,
  FsStore,
  generateSemanticDiff,
  recordSharedNoteMeta,
  resolveRolePresetPrompt,
  t,
} from "@baton/core";
import {
  DEFAULT_ROLE_PROMPTS,
  SHARED_NOTE_MAX_BYTES,
  TeamRoleSchema,
  TeamTopologySchema,
  getDefaultRolePrompt,
} from "@baton/protocol";
import type { ConfigPatchOp, TeamRole, TeamTopology } from "@baton/protocol";
import { makeRunState } from "./fixtures.js";

const tempDirs: string[] = [];
const NOW_TS = 1_735_300_000_000;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(
    path.join(tmpdir(), `baton-core-role-prompt-note-${prefix}-`),
  );
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function makeDirectRole(overrides?: Partial<TeamRole>): TeamRole {
  return TeamRoleSchema.parse({
    id: "engineer",
    permissions: "write",
    allowBash: true,
    maxConcurrency: 4,
    enabledInModes: ["delegation", "team", "contract"],
    provider: "deepseek-harness-native",
    model: "byr/deepseek-flash-lb",
    thinking: "high",
    whenToUse: "Implements task slices and flushes work incrementally.",
    ...overrides,
  });
}

function makeProfileRole(overrides?: Partial<TeamRole>): TeamRole {
  return TeamRoleSchema.parse({
    id: "reviewer",
    permissions: "read-only",
    maxConcurrency: 1,
    enabledInModes: ["team", "contract"],
    whenToUse: "Independent final review.",
    profileId: "native-reviewer-profile",
    ...overrides,
  });
}

function makeTeam(
  roles: TeamRole[],
  overrides?: Partial<TeamTopology>,
): TeamTopology {
  return TeamTopologySchema.parse({
    id: "prompt-team",
    name: "prompt-team",
    roles,
    ...overrides,
  });
}

describe("config patch rolePrompt set/update/clear and semantic diff", () => {
  const teamId = "prompt-team";
  const roleId = "engineer";

  it("updates the built-in default rolePrompt via update_role_field without mutating the base team", () => {
    const baseTeams = [makeTeam([makeDirectRole()])];
    expect(baseTeams[0]?.roles[0]?.rolePrompt).toBe(
      DEFAULT_ROLE_PROMPTS.engineer,
    );
    expect(getDefaultRolePrompt("engineer")).toBe(
      DEFAULT_ROLE_PROMPTS.engineer,
    );

    const result = applyConfigPatchOps(baseTeams, [
      {
        op: "update_role_field",
        teamId,
        roleId,
        field: "rolePrompt",
        value: "Focus on minimal diffs and explicit evidence.",
      },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const role = result.value.teams[0]?.roles[0];
    expect(role?.rolePrompt).toBe("Focus on minimal diffs and explicit evidence.");
    expect(result.value.warnings).toEqual([]);
    expect(result.value.diff).toHaveLength(1);
    expect(result.value.diff[0]).toMatchObject({
      scope: "role",
      target: roleId,
      field: "rolePrompt",
      kind: "updated",
      before: DEFAULT_ROLE_PROMPTS.engineer,
      after: "Focus on minimal diffs and explicit evidence.",
    });

    // Inputs are never mutated.
    expect(baseTeams[0]?.roles[0]?.rolePrompt).toBe(
      DEFAULT_ROLE_PROMPTS.engineer,
    );
  });

  it("updates an existing rolePrompt and reports before/after values", () => {
    const baseTeams = [
      makeTeam([
        makeDirectRole({ rolePrompt: "Original prompt instructions." }),
      ]),
    ];

    const result = applyConfigPatchOps(baseTeams, [
      {
        op: "update_role_field",
        teamId,
        roleId,
        field: "rolePrompt",
        value: "Updated prompt instructions.",
      },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.teams[0]?.roles[0]?.rolePrompt).toBe(
      "Updated prompt instructions.",
    );
    expect(result.value.diff).toHaveLength(1);
    expect(result.value.diff[0]).toMatchObject({
      scope: "role",
      target: roleId,
      field: "rolePrompt",
      kind: "updated",
      before: "Original prompt instructions.",
      after: "Updated prompt instructions.",
    });
  });

  it("clears rolePrompt with null: removes optional field for custom roles and falls back to default for built-in roles", () => {
    const customBase = [
      makeTeam([
        makeDirectRole({ id: "custom-role", rolePrompt: "Prompt to clear." }),
      ]),
    ];
    const customResult = applyConfigPatchOps(customBase, [
      {
        op: "update_role_field",
        teamId,
        roleId: "custom-role",
        field: "rolePrompt",
        value: null,
      },
    ]);
    expect(customResult.ok).toBe(true);
    if (!customResult.ok) return;
    const customRole = customResult.value.teams[0]?.roles[0];
    expect(customRole?.rolePrompt).toBeUndefined();
    expect(
      Object.prototype.hasOwnProperty.call(customRole, "rolePrompt"),
    ).toBe(false);
    expect(customResult.value.diff).toHaveLength(1);
    expect(customResult.value.diff[0]).toMatchObject({
      scope: "role",
      target: "custom-role",
      field: "rolePrompt",
      kind: "updated",
      before: "Prompt to clear.",
      after: null,
    });
    // Resulting topology still validates without the optional field.
    expect(
      TeamTopologySchema.safeParse(customResult.value.teams[0]).success,
    ).toBe(true);

    const builtinBase = [
      makeTeam([makeDirectRole({ rolePrompt: "Built-in prompt to clear." })]),
    ];
    const builtinResult = applyConfigPatchOps(builtinBase, [
      {
        op: "update_role_field",
        teamId,
        roleId,
        field: "rolePrompt",
        value: null,
      },
    ]);
    expect(builtinResult.ok).toBe(true);
    if (!builtinResult.ok) return;
    const builtinRole = builtinResult.value.teams[0]?.roles[0];
    expect(builtinRole?.rolePrompt).toBe(DEFAULT_ROLE_PROMPTS.engineer);
    expect(builtinResult.value.diff).toHaveLength(1);
    expect(builtinResult.value.diff[0]).toMatchObject({
      scope: "role",
      target: roleId,
      field: "rolePrompt",
      kind: "updated",
      before: "Built-in prompt to clear.",
      after: null,
    });
    expect(
      TeamTopologySchema.safeParse(builtinResult.value.teams[0]).success,
    ).toBe(true);
  });

  it("preserves explicit empty and whitespace-only rolePrompt verbatim because only null clears", () => {
    const baseTeams = [
      makeTeam([
        makeDirectRole({ rolePrompt: "Prompt before empty string." }),
      ]),
    ];

    const emptyResult = applyConfigPatchOps(baseTeams, [
      {
        op: "update_role_field",
        teamId,
        roleId,
        field: "rolePrompt",
        value: "",
      },
    ]);
    expect(emptyResult.ok).toBe(true);
    if (!emptyResult.ok) return;
    const emptyRole = emptyResult.value.teams[0]?.roles[0]!;
    expect(emptyRole.rolePrompt).toBe("");
    expect(Object.prototype.hasOwnProperty.call(emptyRole, "rolePrompt")).toBe(
      true,
    );
    expect(emptyResult.value.diff).toHaveLength(1);
    expect(emptyResult.value.diff[0]).toMatchObject({
      scope: "role",
      target: roleId,
      field: "rolePrompt",
      kind: "updated",
      before: "Prompt before empty string.",
      after: "",
    });
    expect(TeamTopologySchema.safeParse(emptyResult.value.teams[0]).success).toBe(
      true,
    );

    const whitespaceResult = applyConfigPatchOps(emptyResult.value.teams, [
      {
        op: "update_role_field",
        teamId,
        roleId,
        field: "rolePrompt",
        value: "   \n\t  ",
      },
    ]);
    expect(whitespaceResult.ok).toBe(true);
    if (!whitespaceResult.ok) return;
    const whitespaceRole = whitespaceResult.value.teams[0]?.roles[0]!;
    expect(whitespaceRole.rolePrompt).toBe("   \n\t  ");
    expect(
      Object.prototype.hasOwnProperty.call(whitespaceRole, "rolePrompt"),
    ).toBe(true);
    expect(whitespaceResult.value.diff).toHaveLength(1);
    expect(whitespaceResult.value.diff[0]).toMatchObject({
      field: "rolePrompt",
      before: "",
      after: "   \n\t  ",
    });
  });

  it("emits no diff when setting rolePrompt to the same value or removing an already unset custom prompt with null", () => {
    const customBase = [makeTeam([makeDirectRole({ id: "custom-role" })])];

    const sameUnset = applyConfigPatchOps(customBase, [
      {
        op: "update_role_field",
        teamId,
        roleId: "custom-role",
        field: "rolePrompt",
        value: null,
      },
    ]);
    expect(sameUnset.ok).toBe(true);
    if (!sameUnset.ok) return;
    expect(sameUnset.value.diff).toEqual([]);
    expect(sameUnset.value.teams[0]?.roles[0]?.rolePrompt).toBeUndefined();
    expect(
      Object.prototype.hasOwnProperty.call(
        sameUnset.value.teams[0]?.roles[0],
        "rolePrompt",
      ),
    ).toBe(false);

    const customPrompt = [
      makeTeam([
        makeDirectRole({ id: "custom-role", rolePrompt: "Stable prompt." }),
      ]),
    ];
    const sameCustomValue = applyConfigPatchOps(customPrompt, [
      {
        op: "update_role_field",
        teamId,
        roleId: "custom-role",
        field: "rolePrompt",
        value: "Stable prompt.",
      },
    ]);
    expect(sameCustomValue.ok).toBe(true);
    if (!sameCustomValue.ok) return;
    expect(sameCustomValue.value.diff).toEqual([]);
    expect(sameCustomValue.value.teams[0]?.roles[0]?.rolePrompt).toBe(
      "Stable prompt.",
    );

    const builtinBase = [makeTeam([makeDirectRole()])];
    const sameBuiltinDefault = applyConfigPatchOps(builtinBase, [
      {
        op: "update_role_field",
        teamId,
        roleId,
        field: "rolePrompt",
        value: DEFAULT_ROLE_PROMPTS.engineer!,
      },
    ]);
    expect(sameBuiltinDefault.ok).toBe(true);
    if (!sameBuiltinDefault.ok) return;
    expect(sameBuiltinDefault.value.diff).toEqual([]);
    expect(sameBuiltinDefault.value.teams[0]?.roles[0]?.rolePrompt).toBe(
      DEFAULT_ROLE_PROMPTS.engineer,
    );
  });

  it("preserves non-blank whitespace-padded rolePrompt text against the built-in default", () => {
    const baseTeams = [makeTeam([makeDirectRole()])];

    const padded = applyConfigPatchOps(baseTeams, [
      {
        op: "update_role_field",
        teamId,
        roleId,
        field: "rolePrompt",
        value: "  padded prompt  ",
      },
    ]);
    expect(padded.ok).toBe(true);
    if (!padded.ok) return;
    expect(padded.value.teams[0]?.roles[0]?.rolePrompt).toBe(
      "  padded prompt  ",
    );
    expect(padded.value.diff).toHaveLength(1);
    expect(padded.value.diff[0]).toMatchObject({
      field: "rolePrompt",
      before: DEFAULT_ROLE_PROMPTS.engineer,
      after: "  padded prompt  ",
    });
  });

  it("records rolePrompt changes through upsert_role diffs, backfilling built-in defaults and removing custom prompts", () => {
    const baseTeams = [
      makeTeam([
        makeDirectRole({ rolePrompt: "Old upsert prompt." }),
        makeDirectRole({ id: "debugger", rolePrompt: "Debugger prompt." }),
      ]),
    ];

    const result = applyConfigPatchOps(baseTeams, [
      {
        op: "upsert_role",
        teamId,
        role: makeDirectRole({ rolePrompt: "New upsert prompt." }),
      },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const promptDiffs = result.value.diff.filter(
      (entry) => entry.field === "rolePrompt",
    );
    expect(promptDiffs).toHaveLength(1);
    expect(promptDiffs[0]).toMatchObject({
      scope: "role",
      target: roleId,
      field: "rolePrompt",
      kind: "updated",
      before: "Old upsert prompt.",
      after: "New upsert prompt.",
    });
    // Unchanged debugger prompt produces no diff entry.
    expect(
      result.value.diff.some((entry) => entry.target === "debugger"),
    ).toBe(false);
    expect(result.value.teams[0]?.roles[0]?.rolePrompt).toBe(
      "New upsert prompt.",
    );

    // Upserting a built-in role without rolePrompt backfills the default.
    const backfilled = applyConfigPatchOps(result.value.teams, [
      {
        op: "upsert_role",
        teamId,
        role: makeDirectRole(),
      },
    ]);
    expect(backfilled.ok).toBe(true);
    if (!backfilled.ok) return;
    const backfilledDiffs = backfilled.value.diff.filter(
      (entry) => entry.field === "rolePrompt",
    );
    expect(backfilledDiffs).toHaveLength(1);
    expect(backfilledDiffs[0]).toMatchObject({
      before: "New upsert prompt.",
      after: DEFAULT_ROLE_PROMPTS.engineer,
    });
    expect(backfilled.value.teams[0]?.roles[0]?.rolePrompt).toBe(
      DEFAULT_ROLE_PROMPTS.engineer,
    );

    // Upserting a custom role without rolePrompt removes the optional field.
    const customBase = [
      makeTeam([
        makeDirectRole({
          id: "custom-role",
          rolePrompt: "Custom old prompt.",
        }),
      ]),
    ];
    const customRemoved = applyConfigPatchOps(customBase, [
      {
        op: "upsert_role",
        teamId,
        role: makeDirectRole({ id: "custom-role" }),
      },
    ]);
    expect(customRemoved.ok).toBe(true);
    if (!customRemoved.ok) return;
    const customDiffs = customRemoved.value.diff.filter(
      (entry) => entry.field === "rolePrompt",
    );
    expect(customDiffs).toHaveLength(1);
    expect(customDiffs[0]).toMatchObject({
      scope: "role",
      target: "custom-role",
      field: "rolePrompt",
      kind: "updated",
      before: "Custom old prompt.",
      after: null,
    });
    const customRole = customRemoved.value.teams[0]?.roles[0];
    expect(customRole?.rolePrompt).toBeUndefined();
    expect(
      Object.prototype.hasOwnProperty.call(customRole, "rolePrompt"),
    ).toBe(false);
  });

  it("rejects non-string rolePrompt values through applyConfigPatchOps", () => {
    const baseTeams = [makeTeam([makeDirectRole()])];
    const invalid = applyConfigPatchOps(baseTeams, [
      {
        op: "update_role_field",
        teamId,
        roleId,
        field: "rolePrompt",
        value: 123,
      } as unknown as ConfigPatchOp,
    ]);
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error.code).toBe("ERR_CONTRACT_VIOLATION");
    }
    expect(baseTeams[0]?.roles[0]?.rolePrompt).toBe(
      DEFAULT_ROLE_PROMPTS.engineer,
    );
  });

  it("generateSemanticDiff detects rolePrompt added, updated, and removed, and stays empty when unchanged", () => {
    const before = [
      makeTeam([
        makeDirectRole({ id: "custom-added" }),
        makeDirectRole({
          id: "custom-removed",
          rolePrompt: "Removed prompt.",
        }),
        makeDirectRole({ id: "debugger", rolePrompt: "Debug prompt." }),
        makeDirectRole({ id: "researcher", rolePrompt: "Research prompt." }),
      ]),
    ];
    const after = [
      makeTeam([
        makeDirectRole({
          id: "custom-added",
          rolePrompt: "Added prompt.",
        }),
        makeDirectRole({ id: "custom-removed" }),
        makeDirectRole({ id: "debugger", rolePrompt: "Changed debug prompt." }),
        makeDirectRole({ id: "researcher" }),
      ]),
    ];

    const unchanged = generateSemanticDiff(before, before);
    expect(unchanged).toEqual([]);

    const diff = generateSemanticDiff(before, after);
    const promptDiffs = diff.filter((entry) => entry.field === "rolePrompt");
    expect(promptDiffs).toHaveLength(4);
    expect(promptDiffs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          scope: "role",
          target: "custom-added",
          field: "rolePrompt",
          kind: "updated",
          before: null,
          after: "Added prompt.",
        }),
        expect.objectContaining({
          scope: "role",
          target: "custom-removed",
          field: "rolePrompt",
          kind: "updated",
          before: "Removed prompt.",
          after: null,
        }),
        expect.objectContaining({
          scope: "role",
          target: "debugger",
          field: "rolePrompt",
          kind: "updated",
          before: "Debug prompt.",
          after: "Changed debug prompt.",
        }),
        expect.objectContaining({
          scope: "role",
          target: "researcher",
          field: "rolePrompt",
          kind: "updated",
          before: "Research prompt.",
          after: DEFAULT_ROLE_PROMPTS.researcher,
        }),
      ]),
    );
  });
});

describe("resolveRolePresetPrompt and buildMemberSystemPrompt", () => {
  it("returns trimmed rolePrompt for direct roles and blank/unset for missing values", () => {
    expect(
      resolveRolePresetPrompt({ rolePrompt: "  Keep contracts minimal. \n" }),
    ).toBe("Keep contracts minimal.");
    expect(
      resolveRolePresetPrompt({ rolePrompt: "Direct prompt without padding." }),
    ).toBe("Direct prompt without padding.");
    expect(resolveRolePresetPrompt({ rolePrompt: "   \t\n " })).toBe("");
    expect(resolveRolePresetPrompt({ rolePrompt: "" })).toBe("");
    expect(resolveRolePresetPrompt({})).toBe("");
  });

  it("ignores rolePrompt when a native profileId is set", () => {
    expect(
      resolveRolePresetPrompt({
        profileId: "native-reviewer-profile",
        rolePrompt: "Should not override native profile system prompt.",
      }),
    ).toBe("");

    // Empty/whitespace profileId is effectively unset, so direct prompt applies.
    expect(
      resolveRolePresetPrompt({
        profileId: "   ",
        rolePrompt: "  Direct prompt after blank profileId.  ",
      }),
    ).toBe("Direct prompt after blank profileId.");
  });

  it("feeds resolveRolePresetPrompt into buildMemberSystemPrompt for direct roles", () => {
    const role = makeDirectRole({
      rolePrompt: "  Guard contract invariants with explicit evidence.  ",
    });
    const resolved = resolveRolePresetPrompt(role);
    expect(resolved).toBe("Guard contract invariants with explicit evidence.");

    const zhPrompt = buildMemberSystemPrompt(
      "engineer-1",
      role,
      resolved,
      "zh",
      "prompt-team",
    );
    expect(zhPrompt).toContain("Guard contract invariants with explicit evidence.");
    expect(zhPrompt).not.toContain("  Guard contract invariants");
    expect(zhPrompt).not.toContain(t("zh", "member.system.noInstructions"));

    const enPrompt = buildMemberSystemPrompt(
      "engineer-1",
      role,
      resolved,
      "en",
      "prompt-team",
    );
    expect(enPrompt).toContain("Guard contract invariants with explicit evidence.");
    expect(enPrompt).not.toContain(t("en", "member.system.noInstructions"));

    // buildMemberSystemPrompt itself does not implicitly read roleSpec.rolePrompt.
    const withoutHelper = buildMemberSystemPrompt(
      "engineer-1",
      role,
      "",
      "en",
      "prompt-team",
    );
    expect(withoutHelper).not.toContain("Guard contract invariants");
    expect(withoutHelper).toContain(t("en", "member.system.noInstructions"));
  });

  it("omits profile role rolePrompt and renders the no-instructions fallback", () => {
    const profileRole = makeProfileRole({
      rolePrompt: "Native profile role prompt preserved for toggling.",
    });
    const resolved = resolveRolePresetPrompt(profileRole);
    expect(resolved).toBe("");

    for (const lang of ["zh", "en"] as const) {
      const prompt = buildMemberSystemPrompt(
        "reviewer-1",
        profileRole,
        resolved,
        lang,
        "prompt-team",
      );
      expect(prompt).not.toContain("Native profile role prompt preserved");
      expect(prompt).toContain(t(lang, "member.system.noInstructions"));
    }
  });
});

describe("recordSharedNoteMeta dynamic maxBytes limits", () => {
  it("falls back to SHARED_NOTE_MAX_BYTES by default and reports details.maxBytes on overflow", () => {
    const state = makeRunState();
    const atLimit = recordSharedNoteMeta(
      state,
      {
        key: "default-limit-ok",
        title: "Default limit ok",
        authorRole: "captain",
        bytes: SHARED_NOTE_MAX_BYTES,
      },
      NOW_TS,
    );
    expect(atLimit.ok).toBe(true);
    if (atLimit.ok) {
      expect(atLimit.value.meta.bytes).toBe(SHARED_NOTE_MAX_BYTES);
    }

    const overLimit = recordSharedNoteMeta(
      state,
      {
        key: "default-limit-over",
        title: "Default limit over",
        authorRole: "captain",
        bytes: SHARED_NOTE_MAX_BYTES + 1,
      },
      NOW_TS,
    );
    expect(overLimit.ok).toBe(false);
    if (!overLimit.ok) {
      expect(overLimit.error.code).toBe("ERR_CONTRACT_VIOLATION");
      expect(overLimit.error.details?.maxBytes).toBe(SHARED_NOTE_MAX_BYTES);
    }

    const negativeBytes = recordSharedNoteMeta(
      state,
      {
        key: "negative-bytes",
        title: "Negative bytes",
        authorRole: "captain",
        bytes: -1,
      },
      NOW_TS,
    );
    expect(negativeBytes.ok).toBe(false);
    if (!negativeBytes.ok) {
      expect(negativeBytes.error.code).toBe("ERR_CONTRACT_VIOLATION");
      expect(negativeBytes.error.details?.maxBytes).toBe(SHARED_NOTE_MAX_BYTES);
    }
  });

  it("accepts larger custom maxBytes (expand beyond the default)", () => {
    const state = makeRunState();
    const expandedLimit = SHARED_NOTE_MAX_BYTES * 2;

    const allowed = recordSharedNoteMeta(
      state,
      {
        key: "expanded-note",
        title: "Expanded note",
        authorRole: "engineer-1",
        bytes: SHARED_NOTE_MAX_BYTES + 512,
        maxBytes: expandedLimit,
      },
      NOW_TS,
    );
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.value.meta.bytes).toBe(SHARED_NOTE_MAX_BYTES + 512);
      expect(allowed.value.state.sharedNotes["expanded-note"]).toMatchObject({
        key: "expanded-note",
        revision: 1,
        bytes: SHARED_NOTE_MAX_BYTES + 512,
      });
    }

    const atExpandedLimit = recordSharedNoteMeta(
      state,
      {
        key: "expanded-limit-ok",
        title: "Expanded limit ok",
        authorRole: "engineer-1",
        bytes: expandedLimit,
        maxBytes: expandedLimit,
      },
      NOW_TS,
    );
    expect(atExpandedLimit.ok).toBe(true);

    const overExpandedLimit = recordSharedNoteMeta(
      state,
      {
        key: "expanded-limit-over",
        title: "Expanded limit over",
        authorRole: "engineer-1",
        bytes: expandedLimit + 1,
        maxBytes: expandedLimit,
      },
      NOW_TS,
    );
    expect(overExpandedLimit.ok).toBe(false);
    if (!overExpandedLimit.ok) {
      expect(overExpandedLimit.error.code).toBe("ERR_CONTRACT_VIOLATION");
      expect(overExpandedLimit.error.details?.maxBytes).toBe(expandedLimit);
    }
  });

  it("enforces smaller custom maxBytes (shrink below the default)", () => {
    const state = makeRunState();
    const shrunkLimit = 1_024;

    const atShrunkLimit = recordSharedNoteMeta(
      state,
      {
        key: "shrunk-limit-ok",
        title: "Shrunk limit ok",
        authorRole: "engineer-1",
        bytes: shrunkLimit,
        maxBytes: shrunkLimit,
      },
      NOW_TS,
    );
    expect(atShrunkLimit.ok).toBe(true);

    const overShrunkLimit = recordSharedNoteMeta(
      state,
      {
        key: "shrunk-limit-over",
        title: "Shrunk limit over",
        authorRole: "engineer-1",
        bytes: shrunkLimit + 1,
        maxBytes: shrunkLimit,
      },
      NOW_TS,
    );
    expect(overShrunkLimit.ok).toBe(false);
    if (!overShrunkLimit.ok) {
      expect(overShrunkLimit.error.code).toBe("ERR_CONTRACT_VIOLATION");
      expect(overShrunkLimit.error.details?.maxBytes).toBe(shrunkLimit);
    }

    // A body that fits the default but not the shrunk limit is rejected.
    const defaultSized = recordSharedNoteMeta(
      state,
      {
        key: "default-sized-over-shrunk",
        title: "Default sized over shrunk",
        authorRole: "engineer-1",
        bytes: SHARED_NOTE_MAX_BYTES,
        maxBytes: shrunkLimit,
      },
      NOW_TS,
    );
    expect(defaultSized.ok).toBe(false);
    if (!defaultSized.ok) {
      expect(defaultSized.error.details?.maxBytes).toBe(shrunkLimit);
    }
  });

  it("rejects invalid custom maxBytes values", () => {
    const state = makeRunState();
    for (const invalidMaxBytes of [0, -1, -1024, 1.5, Number.NaN, Infinity]) {
      const result = recordSharedNoteMeta(
        state,
        {
          key: "invalid-cap",
          title: "Invalid cap",
          authorRole: "captain",
          bytes: 10,
          maxBytes: invalidMaxBytes,
        },
        NOW_TS,
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("ERR_CONTRACT_VIOLATION");
      }
    }
  });
});

describe("FsStore.writeSharedNote dynamic maxBytes limits", () => {
  it("falls back to SHARED_NOTE_MAX_BYTES when maxBytes is omitted", async () => {
    const dir = await makeTempDir("default");
    const store = new FsStore(dir);
    const atLimitBody = "x".repeat(SHARED_NOTE_MAX_BYTES);

    const written = await store.writeSharedNote(
      "run-1",
      "default-limit-ok",
      atLimitBody,
    );
    expect(written.bytes).toBe(SHARED_NOTE_MAX_BYTES);
    expect(await store.readSharedNote("run-1", "default-limit-ok")).toBe(
      atLimitBody,
    );

    await expect(
      store.writeSharedNote(
        "run-1",
        "default-limit-over",
        "x".repeat(SHARED_NOTE_MAX_BYTES + 1),
      ),
    ).rejects.toThrow(
      new RegExp(`${SHARED_NOTE_MAX_BYTES + 1} > ${SHARED_NOTE_MAX_BYTES} bytes`),
    );
    expect(await store.readSharedNote("run-1", "default-limit-over")).toBeNull();
  });

  it("allows larger custom maxBytes and rejects just above it", async () => {
    const dir = await makeTempDir("expand");
    const store = new FsStore(dir);
    const expandedLimit = 65_536;
    const largeBody = "x".repeat(SHARED_NOTE_MAX_BYTES + 512);

    const written = await store.writeSharedNote(
      "run-1",
      "expanded",
      largeBody,
      expandedLimit,
    );
    expect(written.bytes).toBe(SHARED_NOTE_MAX_BYTES + 512);
    expect(await store.readSharedNote("run-1", "expanded")).toBe(largeBody);

    const atLimit = await store.writeSharedNote(
      "run-1",
      "expanded-limit-ok",
      "x".repeat(expandedLimit),
      expandedLimit,
    );
    expect(atLimit.bytes).toBe(expandedLimit);

    await expect(
      store.writeSharedNote(
        "run-1",
        "expanded-limit-over",
        "x".repeat(expandedLimit + 1),
        expandedLimit,
      ),
    ).rejects.toThrow(new RegExp(`${expandedLimit + 1} > ${expandedLimit} bytes`));
    expect(await store.readSharedNote("run-1", "expanded-limit-over")).toBeNull();
  });

  it("enforces smaller custom maxBytes and counts UTF-8 bytes, not characters", async () => {
    const dir = await makeTempDir("shrink");
    const store = new FsStore(dir);
    const shrunkLimit = 1_024;

    const atLimit = await store.writeSharedNote(
      "run-1",
      "shrunk-limit-ok",
      "x".repeat(shrunkLimit),
      shrunkLimit,
    );
    expect(atLimit.bytes).toBe(shrunkLimit);
    expect(await store.readSharedNote("run-1", "shrunk-limit-ok")).toBe(
      "x".repeat(shrunkLimit),
    );

    await expect(
      store.writeSharedNote("run-1", "shrunk-limit-over", "x".repeat(shrunkLimit + 1), shrunkLimit),
    ).rejects.toThrow(new RegExp(`${shrunkLimit + 1} > ${shrunkLimit} bytes`));
    expect(await store.readSharedNote("run-1", "shrunk-limit-over")).toBeNull();

    // "中文" is 6 UTF-8 bytes and fits a 6-byte cap; adding "a" makes 7 bytes.
    const cjk = await store.writeSharedNote("run-1", "cjk-limit-ok", "中文", 6);
    expect(cjk.bytes).toBe(6);
    expect(await store.readSharedNote("run-1", "cjk-limit-ok")).toBe("中文");
    await expect(
      store.writeSharedNote("run-1", "cjk-limit-over", "中文a", 6),
    ).rejects.toThrow(/7 > 6 bytes/);
    expect(await store.readSharedNote("run-1", "cjk-limit-over")).toBeNull();
  });

  it("rejects invalid maxBytes values in FsStore.writeSharedNote", async () => {
    const dir = await makeTempDir("invalid");
    const store = new FsStore(dir);
    for (const invalidMaxBytes of [0, -1, -1024, 1.5, Number.NaN, Infinity]) {
      await expect(
        store.writeSharedNote("run-1", "invalid-cap", "ok", invalidMaxBytes),
      ).rejects.toThrow(/positive integer/);
    }
    expect(await store.readSharedNote("run-1", "invalid-cap")).toBeNull();
  });
});
