import { describe, expect, it } from "vitest";
import {
  applyConfigPatchOps,
  buildRecipePatchOps,
  type RecipeProviderCatalogEntry,
} from "@baton/core";
import type { TeamRole } from "@baton/protocol";
import { makeTeamRole, makeTopology } from "./fixtures.js";

const providers: RecipeProviderCatalogEntry[] = [
  {
    id: "openai",
    ready: true,
    supportsReasoningEffort: true,
    models: [{ id: "gpt-5" }, { id: "gpt-5-mini" }],
  },
  {
    id: "anthropic",
    ready: true,
    supportsReasoningEffort: true,
    models: [{ id: "claude-opus-4" }, { id: "claude-sonnet-4" }],
  },
];

function makeNativeRole(overrides: Partial<TeamRole>): TeamRole {
  return makeTeamRole({
    provider: undefined,
    model: undefined,
    thinking: undefined,
    profileId: "native-reviewer",
    ...overrides,
  });
}

function makeReviewTeam(specialist: TeamRole, reviewer?: TeamRole) {
  return makeTopology({
    roles: [
      makeTeamRole({
        id: "engineer",
        permissions: "write",
        allowBash: true,
        maxConcurrency: 4,
        enabledInModes: ["delegation", "team", "contract"],
        provider: "openai",
        model: "gpt-5",
        thinking: "high",
        whenToUse: "Implements work",
      }),
      makeTeamRole({
        id: "tech-lead",
        permissions: "write",
        allowBash: true,
        maxConcurrency: 1,
        enabledInModes: ["contract"],
        provider: "openai",
        model: "gpt-5",
        thinking: "high",
        whenToUse: "Freezes contracts",
      }),
      reviewer ??
        makeTeamRole({
          id: "reviewer",
          permissions: "read-only",
          allowBash: false,
          maxConcurrency: 1,
          enabledInModes: ["team", "contract"],
          provider: "openai",
          model: "gpt-5",
          thinking: "high",
          whenToUse: "Read-only review",
        }),
      specialist,
    ],
  });
}

describe("enable_hetero_review recipe — native Profile reviewers", () => {
  it("returns empty ops with retained-Profile warnings when every reviewer is a native Profile, even with providers available", () => {
    const team = makeReviewTeam(
      makeNativeRole({
        id: "specialist",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        enabledInModes: ["contract"],
        whenToUse: "Escalated review specialist",
      }),
      makeNativeRole({
        id: "reviewer",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        enabledInModes: ["team", "contract"],
        whenToUse: "Read-only review",
      }),
    );

    const res = buildRecipePatchOps("enable_hetero_review", {
      teams: [team],
      providers,
    });

    expect(res.errors).toEqual([]);
    expect(res.ops).toEqual([]);
    expect(res.warnings.length).toBeGreaterThanOrEqual(2);
    expect(res.warnings.every((w) => w.includes("retained"))).toBe(true);
    expect(res.warnings.some((w) => w.includes("native Profile"))).toBe(true);

    const applied = applyConfigPatchOps([team], res.ops);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    for (const role of applied.value.teams[0]!.roles) {
      if (role.id === "reviewer" || role.id === "specialist") {
        expect(role.profileId).toBe("native-reviewer");
        expect(role.provider).toBeUndefined();
        expect(role.model).toBeUndefined();
      }
    }
  });

  it("still succeeds with empty ops for all-native reviewers when no provider catalog is available", () => {
    const team = makeReviewTeam(
      makeNativeRole({
        id: "specialist",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        enabledInModes: ["contract"],
        whenToUse: "Escalated review specialist",
      }),
      makeNativeRole({
        id: "reviewer",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        enabledInModes: ["team", "contract"],
        whenToUse: "Read-only review",
      }),
    );

    const res = buildRecipePatchOps("enable_hetero_review", {
      teams: [team],
      providers: [],
    });

    expect(res.errors).toEqual([]);
    expect(res.ops).toEqual([]);
    expect(res.warnings.some((w) => w.includes("retained"))).toBe(true);
  });

  it("updates only direct-model reviewers and leaves native Profile reviewers untouched in a mixed team", () => {
    const team = makeReviewTeam(
      makeNativeRole({
        id: "specialist",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        enabledInModes: ["contract"],
        whenToUse: "Escalated review specialist",
      }),
    );

    const res = buildRecipePatchOps("enable_hetero_review", {
      teams: [team],
      providers,
    });

    expect(res.errors).toEqual([]);
    expect(res.warnings.some((w) => w.includes("specialist") && w.includes("retained"))).toBe(true);
    expect(res.ops.length).toBeGreaterThan(0);
    expect(
      res.ops.every(
        (op) =>
          op.op === "update_role_field" &&
          op.roleId === "reviewer" &&
          (op.field === "provider" || op.field === "model"),
      ),
    ).toBe(true);

    const applied = applyConfigPatchOps([team], res.ops);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    const out = applied.value.teams[0]!;
    const reviewer = out.roles.find((r) => r.id === "reviewer")!;
    const specialist = out.roles.find((r) => r.id === "specialist")!;
    const engineer = out.roles.find((r) => r.id === "engineer")!;
    expect(reviewer.provider).toBe("anthropic");
    expect(reviewer.provider).not.toBe(engineer.provider);
    expect(specialist.profileId).toBe("native-reviewer");
    expect(specialist.provider).toBeUndefined();
    expect(specialist.model).toBeUndefined();
  });

  it("errors for direct-model reviewers when no alternative provider or model exists", () => {
    const team = makeReviewTeam(
      makeTeamRole({
        id: "specialist",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        enabledInModes: ["contract"],
        provider: "openai",
        model: "gpt-5",
        thinking: "high",
        whenToUse: "Escalated review specialist",
      }),
    );

    const res = buildRecipePatchOps("enable_hetero_review", {
      teams: [team],
      providers: [{ id: "openai", ready: true, models: [{ id: "gpt-5" }] }],
    });

    expect(res.errors.length).toBeGreaterThan(0);
    expect(res.ops).toEqual([]);
  });

  it("still errors instead of noop success in a mixed team when direct reviewers have no alternative model", () => {
    const team = makeReviewTeam(
      makeNativeRole({
        id: "specialist",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        enabledInModes: ["contract"],
        whenToUse: "Escalated review specialist",
      }),
    );

    const res = buildRecipePatchOps("enable_hetero_review", {
      teams: [team],
      providers: [{ id: "openai", ready: true, models: [{ id: "gpt-5" }] }],
    });

    expect(res.errors.length).toBeGreaterThan(0);
    expect(res.ops).toEqual([]);
    expect(res.warnings.some((w) => w.includes("specialist") && w.includes("retained"))).toBe(true);
  });
});
