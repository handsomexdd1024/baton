import { mkdtemp, readFile, rm, writeFile, rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_LOGICAL_TEAMS,
  DEFAULT_STANDARD_TEAM,
  TeamRoleSchema,
  TeamTopologySchema,
} from "../src/index.js";
import {
  loadTeamsConfig,
  migrateLegacyTeamsStore,
  resetTeamsToStandard,
  resolveTeamsConfigPaths,
  saveTeamsConfig,
  teamsRevision,
} from "@baton/core";
import { migrateLegacyTeams } from "../../core/src/config/team-migration.js";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function tempConfigDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "baton-teams-migration-"));
  tempDirs.push(dir);
  return dir;
}

const LEGACY_TEAMS = [
  {
    id: "mixed-team",
    name: "mixed-team",
    description: "Human mixed squad",
    defaultMode: "contract",
    defaultGate: "auto",
    mergeStrategy: "merge",
    language: "en",
    maxActiveMembers: 9,
    orchestratorTier: "lead-escalated",
    tiers: { architect: { summary: "old" } },
    anchors: [
      {
        role: "architect",
        tier: "architect-brain",
        singleton: true,
        isolation: "read-only",
        toolPolicy: "read-only",
        instructions: "Freeze contracts before building.",
      },
      {
        role: "verifier",
        tier: "fast-verifier",
        singleton: false,
        isolation: "shared-soft",
        toolPolicy: "test-runner",
        instructions: "Verify slices.",
      },
    ],
    dynamicRoles: [
      {
        pattern: "engineer-*",
        tier: "fast-coder",
        upgradeTiers: ["architect-brain"],
        maxInstances: 4,
        isolation: "worktree",
        toolPolicy: "scoped-writer",
        instructions: "Implement task slices.",
      },
      {
        pattern: "verifier-*",
        tier: "fast-verifier",
        upgradeTiers: [],
        maxInstances: 2,
        isolation: "shared-soft",
        toolPolicy: "test-runner",
        instructions: "Run independent verification.",
      },
    ],
    rolePresets: {
      delegation: ["engineer-*", "verifier-*"],
      team: ["architect", "engineer-*", "verifier-*"],
      contract: ["architect", "engineer-*", "verifier-*"],
    },
  },
];

const LEGACY_ROUTES = {
  version: 1,
  toolPolicies: {
    "read-only": { allowWrite: false, allowShell: ["git-read", "rg", "ls"] },
    "scoped-writer": { allowWrite: true, allowShell: ["build", "test"] },
    "test-runner": { allowWrite: true, allowShell: ["build", "test", "browser"] },
  },
  tiers: {
    "architect-brain": {
      host: "local",
      os: "linux",
      transportMode: "direct-mcp",
      primary: {
        provider: "deepseek-harness-native",
        model: "byrc/kimi-k3.1-pro",
        reasoningEffort: "max",
      },
      fallback: [{ provider: "antigravity", model: "gemini-4-neon", on: ["TIMEOUT"] }],
      maxConcurrency: 2,
    },
    "fast-coder": {
      host: "local",
      primary: {
        provider: "deepseek-harness-native",
        model: "byr/deepseek-flash-lb",
        reasoningEffort: "high",
      },
      fallback: [{ provider: "openai", model: "gpt-5", on: ["QUOTA"] }],
      maxConcurrency: 4,
    },
    "fast-verifier": {
      host: "exusiai",
      os: "windows",
      primary: {
        provider: "antigravity",
        model: "gemini-helium",
        reasoningEffort: "high",
      },
      fallback: [],
      maxConcurrency: 4,
    },
  },
};

describe("flat standard team defaults", () => {
  it("exports exactly one standard-team with flat direct roles and no fallback/tier fields", () => {
    expect(DEFAULT_LOGICAL_TEAMS).toHaveLength(1);
    const team = DEFAULT_LOGICAL_TEAMS[0]!;
    expect(team).toEqual(DEFAULT_STANDARD_TEAM);
    expect(team.id).toBe("standard-team");
    expect(team.name).toBe("standard-team");
    expect(team.roles.map((role) => role.id)).toEqual([
      "researcher",
      "tech-lead",
      "engineer",
      "debugger",
      "reviewer",
      "specialist",
    ]);
    for (const role of team.roles) {
      expect(TeamRoleSchema.parse(role)).toEqual(role);
      expect(role.provider.length).toBeGreaterThan(0);
      expect(role.model.length).toBeGreaterThan(0);
      expect("tier" in role).toBe(false);
      expect("fallback" in role).toBe(false);
      expect("os" in role).toBe(false);
      expect("upgradeTiers" in role).toBe(false);
    }
    const researcher = team.roles.find((role) => role.id === "researcher")!;
    expect(researcher.permissions).toBe("read-only");
    expect(researcher.allowBash).not.toBe(true);
    const techLead = team.roles.find((role) => role.id === "tech-lead")!;
    expect(techLead.permissions).toBe("write");
    expect(techLead.allowBash).toBe(true);
    const engineer = team.roles.find((role) => role.id === "engineer")!;
    expect(engineer.permissions).toBe("write");
    expect(engineer.allowBash).toBe(true);
    expect(engineer.maxConcurrency).toBeGreaterThan(1);
    const debuggerRole = team.roles.find((role) => role.id === "debugger")!;
    expect(debuggerRole.permissions).toBe("write");
    expect(debuggerRole.allowBash).toBe(true);
    const reviewer = team.roles.find((role) => role.id === "reviewer")!;
    expect(reviewer.permissions).toBe("read-only");
    expect(reviewer.allowBash).not.toBe(true);
    const specialist = team.roles.find((role) => role.id === "specialist")!;
    expect(specialist.thinking).toBe("xhigh");
    expect(specialist.enabledInModes).toEqual([]);
    expect(specialist.whenToUse).toMatch(/escalat|final review|high-risk/i);
    expect("orchestratorTier" in team).toBe(false);
    expect("anchors" in team).toBe(false);
    expect("dynamicRoles" in team).toBe(false);
    expect("tiers" in team).toBe(false);
    expect("rolePresets" in team).toBe(false);
  });

  it("rejects legacy TeamTopology fields strictly", () => {
    expect(() =>
      TeamTopologySchema.parse({
        name: "legacy",
        orchestratorTier: "lead",
        tiers: {},
        anchors: [],
        dynamicRoles: [],
      }),
    ).toThrow();
  });
});

describe("migrateLegacyTeams", () => {
  it("binds each legacy tier primary directly onto flat roles and drops fallbacks", () => {
    const result = migrateLegacyTeams({
      logicalTeams: LEGACY_TEAMS,
      hostRoutes: LEGACY_ROUTES,
    });
    expect(result.issues).toEqual([]);
    expect(result.teams).toHaveLength(1);
    const team = result.teams[0]!;
    expect(team.id).toBe("mixed-team");
    expect(team.name).toBe("mixed-team");
    expect(team.description).toBe("Human mixed squad");
    expect(team.defaultMode).toBe("contract");
    expect(team.defaultGate).toBe("auto");
    expect(team.mergeStrategy).toBe("merge");
    expect(team.language).toBe("en");
    expect(team.maxActiveMembers).toBe(9);
    expect(team).toEqual(
      TeamTopologySchema.parse({
        id: "mixed-team",
        name: "mixed-team",
        description: "Human mixed squad",
        defaultMode: "contract",
        defaultGate: "auto",
        mergeStrategy: "merge",
        language: "en",
        maxActiveMembers: 9,
        roles: [
          {
            id: "architect",
            permissions: "read-only",
            maxConcurrency: 1,
            enabledInModes: ["team", "contract"],
            provider: "deepseek-harness-native",
            model: "byrc/kimi-k3.1-pro",
            thinking: "xhigh",
            whenToUse: "Freeze contracts before building.",
          },
          {
            id: "verifier",
            permissions: "write",
            allowBash: true,
            maxConcurrency: 4,
            enabledInModes: ["delegation", "team", "contract"],
            host: "exusiai",
            provider: "antigravity",
            model: "gemini-helium",
            thinking: "high",
            whenToUse: "Verify slices.\nRun independent verification.",
          },
          {
            id: "engineer",
            permissions: "write",
            allowBash: true,
            maxConcurrency: 4,
            enabledInModes: ["delegation", "team", "contract"],
            provider: "deepseek-harness-native",
            model: "byr/deepseek-flash-lb",
            thinking: "high",
            whenToUse: "Implement task slices.",
          },
        ],
      }),
    );
    for (const role of team.roles) {
      expect(JSON.stringify(role)).not.toMatch(/"fallback|"upgradeTiers|"tier"|"os"/i);
    }
  });

  it("falls back only to legacy routes.yaml primary when host-routes lacks the tier", () => {
    const result = migrateLegacyTeams({
      logicalTeams: LEGACY_TEAMS,
      routesYaml: {
        toolPolicies: LEGACY_ROUTES.toolPolicies,
        tiers: {
          "architect-brain": LEGACY_ROUTES.tiers["architect-brain"],
          "fast-coder": LEGACY_ROUTES.tiers["fast-coder"],
          "fast-verifier": LEGACY_ROUTES.tiers["fast-verifier"],
        },
      },
    });
    expect(result.issues).toEqual([]);
    expect(result.teams[0]?.roles.find((role) => role.id === "engineer")?.model).toBe(
      "byr/deepseek-flash-lb",
    );
  });

  it("reports unresolved tier/policy/thinking issues and never guesses or uses fallback models", () => {
    const logical = [
      {
        name: "missing-route-team",
        anchors: [
          {
            role: "engineer",
            tier: "missing-tier",
            singleton: true,
            toolPolicy: "scoped-writer",
          },
        ],
      },
      {
        name: "missing-policy-team",
        anchors: [
          { role: "architect", tier: "architect-brain", singleton: true, toolPolicy: "nope" },
        ],
      },
      {
        name: "bad-thinking-team",
        anchors: [
          { role: "architect", tier: "weird-thinking", singleton: true, toolPolicy: "read-only" },
        ],
      },
    ];
    const result = migrateLegacyTeams({
      logicalTeams: logical,
      hostRoutes: {
        toolPolicies: {
          "read-only": { allowWrite: false, allowShell: [] },
          "scoped-writer": { allowWrite: true, allowShell: ["test"] },
        },
        tiers: {
          "architect-brain": {
            host: "local",
            primary: { provider: "p", model: "m", reasoningEffort: "high" },
            fallback: [{ provider: "alt", model: "alt-model" }],
            maxConcurrency: 1,
          },
          "weird-thinking": {
            host: "local",
            primary: { provider: "p", model: "m", reasoningEffort: "turbo" },
            maxConcurrency: 1,
          },
        },
      },
    });
    expect(result.teams).toEqual([]);
    expect(result.issues.map((issue) => issue.code)).toEqual([
      "UNRESOLVED_TIER_ROUTE",
      "UNRESOLVED_ROLE_POLICY",
      "UNSUPPORTED_THINKING",
    ]);
    expect(result.issues[0]).toMatchObject({
      teamName: "missing-route-team",
      roleId: "engineer",
      tier: "missing-tier",
    });
    expect(result.issues[1]).toMatchObject({
      teamName: "missing-policy-team",
      roleId: "architect",
    });
    expect(result.issues[2]).toMatchObject({
      teamName: "bad-thinking-team",
      tier: "weird-thinking",
    });
  });

  it("reports duplicate role conflicts and omits the affected team", () => {
    const result = migrateLegacyTeams({
      logicalTeams: [
        {
          id: "conflict",
          name: "conflict",
          anchors: [
            { role: "verifier", tier: "fast-verifier", singleton: true, toolPolicy: "test-runner" },
          ],
          dynamicRoles: [
            {
              pattern: "verifier-*",
              tier: "fast-coder",
              toolPolicy: "test-runner",
              maxInstances: 2,
            },
          ],
        },
      ],
      hostRoutes: LEGACY_ROUTES,
    });
    expect(result.teams).toEqual([]);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]?.code).toBe("DUPLICATE_ROLE_CONFLICT");
  });
});

describe("one-shot teams.json store migration", () => {
  async function writeLegacy(
    configDir: string,
    teams: unknown = LEGACY_TEAMS,
    routes: unknown = LEGACY_ROUTES,
  ): Promise<void> {
    await writeFile(
      path.join(configDir, "logical-teams.json"),
      JSON.stringify(teams),
      "utf8",
    );
    if (routes !== undefined) {
      await writeFile(
        path.join(configDir, "host-routes.json"),
        JSON.stringify(routes),
        "utf8",
      );
    }
  }

  it("writes teams.json atomically, backs up legacy inputs, and never re-reads host-routes", async () => {
    const dir = await tempConfigDir();
    await writeLegacy(dir);
    const first = await loadTeamsConfig({ configDir: dir, now: () => 123 });
    expect(first.source).toBe("migrated");
    expect(first.teams).toHaveLength(1);
    expect(first.migration).toBeNull();
    expect(first.errors).toEqual([]);
    const paths = resolveTeamsConfigPaths({ configDir: dir });
    const stored = JSON.parse(await readFile(paths.teamsPath, "utf8"));
    expect(stored).toEqual({ teams: first.teams });
    expect(await readFile(`${paths.legacyLogicalTeamsPath}.migrated.bak`, "utf8")).toContain(
      "mixed-team",
    );
    expect(await readFile(`${paths.legacyHostRoutesPath}.migrated.bak`, "utf8")).toContain(
      "architect-brain",
    );
    const files = await import("node:fs/promises").then((fs) =>
      fs.readdir(dir).then((names) => names.sort()),
    );
    expect(files.some((name) => name.includes(".tmp-"))).toBe(false);

    // Editing the backed-up legacy host routes cannot influence future loads.
    await writeFile(
      `${paths.legacyHostRoutesPath}.migrated.bak`,
      JSON.stringify({ ...LEGACY_ROUTES, tiers: {} }),
      "utf8",
    );
    // A new stray logical-teams.json is ignored because teams.json is active.
    await writeFile(paths.legacyLogicalTeamsPath, JSON.stringify(LEGACY_TEAMS), "utf8");
    const second = await loadTeamsConfig({ configDir: dir });
    expect(second.source).toBe("teams");
    expect(second.teams).toEqual(first.teams);
    expect(second.revision).toBe(teamsRevision(first.teams));
  });

  it("keeps valid teams and a structured report for partial migration; reset clears issues", async () => {
    const dir = await tempConfigDir();
    const partialTeams = [
      LEGACY_TEAMS[0],
      {
        id: "broken",
        name: "broken",
        anchors: [{ role: "x", tier: "unknown-tier", toolPolicy: "read-only" }],
      },
    ];
    await writeLegacy(dir, partialTeams, LEGACY_ROUTES);
    const outcome = await migrateLegacyTeamsStore({ configDir: dir, now: () => 456 });
    expect(outcome.status).toBe("partial");
    expect(outcome.teams).toHaveLength(1);
    expect(outcome.issues[0]?.code).toBe("UNRESOLVED_TIER_ROUTE");
    expect(outcome.report?.migratedAt).toBe(456);
    const paths = resolveTeamsConfigPaths({ configDir: dir });
    const report = JSON.parse(await readFile(paths.migrationReportPath, "utf8"));
    expect(report.issues).toHaveLength(1);
    expect(outcome.backupPaths).toEqual([
      `${paths.legacyLogicalTeamsPath}.migrated.bak`,
      `${paths.legacyHostRoutesPath}.migrated.bak`,
    ]);

    const loaded = await loadTeamsConfig({ configDir: dir });
    expect(loaded.source).toBe("teams");
    expect(loaded.teams).toHaveLength(1);
    expect(loaded.migration?.issues).toHaveLength(1);

    const reset = await resetTeamsToStandard({ configDir: dir });
    expect(reset.teams).toEqual(DEFAULT_LOGICAL_TEAMS);
    expect(await readFile(paths.teamsPath, "utf8")).toContain("standard-team");
    await expect(readFile(paths.migrationReportPath, "utf8")).rejects.toThrow();
    const afterReset = await loadTeamsConfig({ configDir: dir });
    expect(afterReset.source).toBe("teams");
    expect(afterReset.teams).toEqual(DEFAULT_LOGICAL_TEAMS);
    expect(afterReset.migration).toBeNull();
  });

  it("returns migration-failed with no teams when nothing can be derived, until UI reset", async () => {
    const dir = await tempConfigDir();
    await writeLegacy(
      dir,
      [{ id: "bad", name: "bad", anchors: [{ role: "a", tier: "nope", toolPolicy: "read-only" }] }],
      LEGACY_ROUTES,
    );
    const loaded = await loadTeamsConfig({ configDir: dir, now: () => 789 });
    expect(loaded.source).toBe("migration-failed");
    expect(loaded.teams).toEqual([]);
    expect(loaded.migration?.issues[0]?.code).toBe("UNRESOLVED_TIER_ROUTE");
    const paths = resolveTeamsConfigPaths({ configDir: dir });
    await expect(readFile(paths.teamsPath, "utf8")).rejects.toThrow();
    expect(await readFile(`${paths.legacyLogicalTeamsPath}.migrated.bak`, "utf8")).toBeTruthy();

    await resetTeamsToStandard({ configDir: dir });
    const reset = await loadTeamsConfig({ configDir: dir });
    expect(reset.source).toBe("teams");
    expect(reset.teams).toEqual(DEFAULT_LOGICAL_TEAMS);
  });

  it("supports YAML legacy routes primary, fallback defaults, and OCC saves", async () => {
    const dir = await tempConfigDir();
    await writeFile(
      path.join(dir, "logical-teams.json"),
      JSON.stringify(LEGACY_TEAMS),
      "utf8",
    );
    await writeFile(
      path.join(dir, "routes.yaml"),
      [
        "toolPolicies:",
        '  "read-only": { allowWrite: false, allowShell: ["git-read"] }',
        '  "scoped-writer": { allowWrite: true, allowShell: ["test"] }',
        '  "test-runner": { allowWrite: true, allowShell: ["test", "browser"] }',
        "tiers:",
        "  architect-brain:",
        "    host: local",
        '    primary: { provider: "p-a", model: "m-a", reasoningEffort: "high" }',
        "    maxConcurrency: 2",
        "  fast-coder:",
        "    host: local",
        '    primary: { provider: "p-c", model: "m-c", reasoningEffort: "high" }',
        "    maxConcurrency: 4",
        "  fast-verifier:",
        "    host: exusiai",
        '    primary: { provider: "p-v", model: "m-v", reasoningEffort: "high" }',
        "    maxConcurrency: 4",
      ].join("\n"),
      "utf8",
    );
    const loaded = await loadTeamsConfig({ configDir: dir });
    expect(loaded.source).toBe("migrated");
    expect(loaded.teams[0]?.roles.find((role) => role.id === "engineer")).toMatchObject({
      provider: "p-c",
      model: "m-c",
    });
    const paths = resolveTeamsConfigPaths({ configDir: dir });
    expect(await readFile(`${paths.legacyRoutesYamlPath}.migrated.bak`, "utf8")).toContain(
      "architect-brain",
    );

    const saved = await saveTeamsConfig(loaded.teams, {
      configDir: dir,
      expectedRevision: loaded.revision,
    });
    expect(saved.revision).toBe(loaded.revision);
    await expect(
      saveTeamsConfig(loaded.teams, { configDir: dir, expectedRevision: "deadbeef" }),
    ).rejects.toThrow(/ERR_REVISION_CONFLICT/);
    expect(
      await loadTeamsConfig({
        configDir: await tempConfigDir(),
      }),
    ).toMatchObject({ source: "defaults", teams: DEFAULT_LOGICAL_TEAMS });
  });
});
