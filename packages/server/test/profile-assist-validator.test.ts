import { describe, expect, it } from "vitest";
import type { ConfigPatchOp, TeamRole } from "@baton/protocol";
import { runConfigAssistDryRun } from "@baton/server";
import type { HostInfo, ProviderCatalogEntry } from "../src/driver.js";
import { makeTeamRole, makeTopology } from "../../core/test/fixtures.js";

const hosts: HostInfo[] = [
  { hostId: "local", label: "Local", online: true, os: "linux" },
  { hostId: "offline-box", label: "Offline", online: false, os: "linux" },
];

const providers: ProviderCatalogEntry[] = [
  {
    hostId: "local",
    provider: "openai",
    ready: true,
    models: [{ id: "gpt-5", label: "GPT-5" }],
    capabilities: {
      supportsReasoningEffort: true,
      supportsToolPolicies: true,
      supportsMcpServers: true,
      supportsAppendSystemPrompt: true,
      supportsReadOnlySandbox: true,
    },
  },
];

function makeNativeRole(overrides: Partial<TeamRole>): TeamRole {
  return makeTeamRole({
    provider: undefined,
    model: undefined,
    thinking: undefined,
    profileId: "cua-windows",
    ...overrides,
  });
}

function makeTeamWithReviewer(role: TeamRole) {
  return makeTopology({
    roles: [
      ...makeTopology().roles.filter((r) => r.id !== "reviewer"),
      role,
    ],
  });
}

describe("config assist validator — native Profile role bindings", () => {
  it("passes host validation for a touched native Profile role and emits host-native warnings without provider/model errors", async () => {
    const baseTeam = makeTeamWithReviewer(
      makeNativeRole({
        id: "reviewer",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        host: "local",
        whenToUse: "Independent review",
      }),
    );

    const res = await runConfigAssistDryRun({
      baseTeams: [baseTeam],
      providers,
      hosts,
      allowRetry: false,
      generatePatchOps: async (): Promise<ConfigPatchOp[]> => [
        {
          op: "update_role_field",
          teamId: baseTeam.id,
          roleId: "reviewer",
          field: "whenToUse",
          value: "Independent native review",
        },
      ],
    });

    expect(res.validation.ok).toBe(true);
    expect(res.validation.errors).toEqual([]);
    const warning = res.validation.warnings.find((w) =>
      w.includes("cua-windows"),
    );
    expect(warning).toBeDefined();
    expect(warning).toContain("resolved at dispatch");
    expect(warning).toContain("no provider/model catalog or fallback model check");
    expect(warning).toContain("Profile existence itself is not verified");
    expect(
      res.validation.errors.some((e) => e.includes("undefined")),
    ).toBe(false);
  });

  it("still rejects an offline host for a native Profile role while skipping provider/model checks", async () => {
    const baseTeam = makeTeamWithReviewer(
      makeNativeRole({
        id: "reviewer",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        host: "local",
        whenToUse: "Independent review",
      }),
    );

    const res = await runConfigAssistDryRun({
      baseTeams: [baseTeam],
      providers,
      hosts,
      allowRetry: false,
      generatePatchOps: async (): Promise<ConfigPatchOp[]> => [
        {
          op: "update_role_field",
          teamId: baseTeam.id,
          roleId: "reviewer",
          field: "host",
          value: "offline-box",
        },
      ],
    });

    expect(res.validation.ok).toBe(false);
    expect(res.validation.errors.some((e) => e.includes("offline"))).toBe(true);
    expect(
      res.validation.errors.some((e) => e.includes("Provider") || e.includes("Model")),
    ).toBe(false);
    expect(
      res.validation.warnings.some((w) => w.includes("cua-windows")),
    ).toBe(true);
  });

  it("keeps strict provider/model errors for a direct-model role whose provider is missing", async () => {
    const baseTeam = makeTopology();
    const res = await runConfigAssistDryRun({
      baseTeams: [baseTeam],
      providers,
      hosts,
      allowRetry: false,
      generatePatchOps: async (): Promise<ConfigPatchOp[]> => [
        {
          op: "update_role_field",
          teamId: baseTeam.id,
          roleId: "engineer",
          field: "whenToUse",
          value: "Implements direct-model work",
        },
      ],
    });

    expect(res.validation.ok).toBe(false);
    expect(
      res.validation.errors.some((e) =>
        e.includes('Provider "byr" for Team "default-dev" role "engineer"'),
      ),
    ).toBe(true);
  });

  it("preserves the existing provider catalog empty fallback warning for direct-model roles", async () => {
    const baseTeam = makeTopology();
    const res = await runConfigAssistDryRun({
      baseTeams: [baseTeam],
      providers: [],
      hosts,
      allowRetry: false,
      generatePatchOps: async (): Promise<ConfigPatchOp[]> => [
        {
          op: "update_role_field",
          teamId: baseTeam.id,
          roleId: "engineer",
          field: "host",
          value: "local",
        },
      ],
    });

    expect(res.validation.ok).toBe(true);
    expect(
      res.validation.warnings.some((w) => w.includes("skipped provider/model check")),
    ).toBe(true);
  });
});
