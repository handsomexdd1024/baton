import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_LOGICAL_TEAMS,
  TeamTopologySchema,
  type TeamTopology,
} from "@baton/protocol";
import {
  clearTeamsMigrationReport,
  loadTeamsConfig,
  migrateLegacyTeamsStore,
  readTeamsMigrationStatus,
  resetTeamsToStandard,
  resolveTeamsConfigDir,
  resolveTeamsConfigPaths,
  saveTeamsConfig,
  teamsRevision,
} from "@baton/core";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const VALID_LEGACY_TEAM = {
  id: "legacy-flat",
  name: "legacy-flat",
  description: "Legacy flat squad",
  defaultMode: "team",
  defaultGate: "brief-confirm",
  mergeStrategy: "rebase",
  language: "en",
  maxActiveMembers: 4,
  anchors: [
    {
      role: "engineer",
      tier: "fast-coder",
      singleton: true,
      isolation: "worktree",
      toolPolicy: "scoped-writer",
      instructions: "Implement slices.",
    },
  ],
  dynamicRoles: [],
};

const VALID_LEGACY_ROUTES = {
  version: 1,
  toolPolicies: {
    "scoped-writer": { allowWrite: true, allowShell: ["build", "test"] },
  },
  tiers: {
    "fast-coder": {
      host: "local",
      primary: { provider: "openai", model: "gpt-5", reasoningEffort: "high" },
      fallback: [],
      maxConcurrency: 2,
    },
  },
};

const BROKEN_LEGACY_TEAM = {
  id: "broken",
  name: "broken",
  anchors: [
    {
      role: "engineer",
      tier: "missing-tier",
      singleton: true,
      toolPolicy: "scoped-writer",
    },
  ],
};

async function writeLegacy(
  dir: string,
  teams: unknown = [VALID_LEGACY_TEAM],
  routes: unknown = VALID_LEGACY_ROUTES,
): Promise<void> {
  await writeFile(
    path.join(dir, "logical-teams.json"),
    JSON.stringify(teams),
    "utf8",
  );
  await writeFile(
    path.join(dir, "host-routes.json"),
    JSON.stringify(routes),
    "utf8",
  );
}

describe("resolveTeamsConfigDir legacy precedence", () => {
  it("prefers BATON env/dir but falls back to ORCH_CONFIG_DIR and legacy home dir", async () => {
    const home = await tempDir("baton-legacy-precedence-");
    const batonDir = path.join(home, ".config", "baton");
    const legacyDir = path.join(home, ".config", "orchestrator");
    const orchEnv = path.join(home, "orch-env");
    const batonEnv = path.join(home, "baton-env");

    // Only ORCH_CONFIG_DIR is set -> use the real legacy override.
    expect(resolveTeamsConfigDir({ env: { ORCH_CONFIG_DIR: orchEnv }, homeDir: home })).toBe(
      path.resolve(orchEnv),
    );
    // Only ~/.config/orchestrator exists -> migrate from that existing dir.
    await mkdir(legacyDir, { recursive: true });
    expect(resolveTeamsConfigDir({ env: {}, homeDir: home })).toBe(path.resolve(legacyDir));

    // BATON env wins over ORCH env.
    expect(
      resolveTeamsConfigDir({
        env: { BATON_CONFIG_DIR: batonEnv, ORCH_CONFIG_DIR: orchEnv },
        homeDir: home,
      }),
    ).toBe(path.resolve(batonEnv));

    // Existing ~/.config/baton wins over existing legacy dir.
    await mkdir(batonDir, { recursive: true });
    expect(resolveTeamsConfigDir({ env: {}, homeDir: home })).toBe(path.resolve(batonDir));
  });
});

describe("readTeamsMigrationStatus", () => {
  it("reports fresh default boot as defaults with no warnings/recovery", async () => {
    const dir = await tempDir("baton-status-default-");
    const status = readTeamsMigrationStatus(dir);
    expect(status).toEqual({
      teams: null,
      source: "defaults",
      warnings: [],
      migration: null,
      recoveryRequired: false,
    });

    const loaded = await loadTeamsConfig({ configDir: dir, autoMigrate: false });
    expect(loaded.source).toBe("defaults");
    expect(loaded.teams).toEqual(DEFAULT_LOGICAL_TEAMS);
    expect(loaded.errors).toEqual([]);
    expect(loaded.migration).toBeNull();
  });

  it("reports a clean one-shot migration as migrated teams with no pending report", async () => {
    const dir = await tempDir("baton-status-clean-");
    await writeLegacy(dir);
    const loaded = await loadTeamsConfig({ configDir: dir, now: () => 100 });
    expect(loaded.source).toBe("migrated");
    expect(loaded.teams).toHaveLength(1);
    expect(loaded.errors).toEqual([]);

    const status = readTeamsMigrationStatus(dir);
    expect(status.source).toBe("teams");
    expect(status.teams).toEqual(loaded.teams);
    expect(status.warnings).toEqual([]);
    expect(status.migration).toBeNull();
    expect(status.recoveryRequired).toBe(false);
  });

  it("surfaces partial migration warnings and recovery until reset/save clears the report", async () => {
    const dir = await tempDir("baton-status-partial-");
    await writeLegacy(dir, [VALID_LEGACY_TEAM, BROKEN_LEGACY_TEAM]);
    const loaded = await loadTeamsConfig({ configDir: dir, now: () => 200 });
    expect(loaded.source).toBe("migrated");
    expect(loaded.teams).toHaveLength(1);
    expect(loaded.migration?.issues).toHaveLength(1);

    const partial = readTeamsMigrationStatus(dir);
    expect(partial.source).toBe("migrated");
    expect(partial.teams).toEqual(loaded.teams);
    expect(partial.warnings).toHaveLength(1);
    expect(partial.warnings[0]).toContain("missing-tier");
    expect(partial.migration?.issues).toHaveLength(1);
    expect(partial.recoveryRequired).toBe(true);

    // autoMigrate:false only reads the stored report and never performs migration.
    const readOnly = await loadTeamsConfig({ configDir: dir, autoMigrate: false });
    expect(readOnly.source).toBe("teams");
    expect(readOnly.migration?.issues).toHaveLength(1);

    const reset = await resetTeamsToStandard({ configDir: dir });
    expect(reset.teams).toEqual(DEFAULT_LOGICAL_TEAMS);
    const cleared = readTeamsMigrationStatus(dir);
    expect(cleared).toEqual({
      teams: DEFAULT_LOGICAL_TEAMS,
      source: "teams",
      warnings: [],
      migration: null,
      recoveryRequired: false,
    });
    await expect(
      readFile(resolveTeamsConfigPaths({ configDir: dir }).migrationReportPath, "utf8"),
    ).rejects.toThrow();
  });

  it("surfaces migration-failed with warnings and recovers after explicit save", async () => {
    const dir = await tempDir("baton-status-failed-");
    await writeLegacy(dir, [BROKEN_LEGACY_TEAM]);
    const failed = await loadTeamsConfig({ configDir: dir, now: () => 300 });
    expect(failed.source).toBe("migration-failed");
    expect(failed.teams).toEqual([]);
    expect(failed.errors).toEqual([]);
    expect(failed.migration?.issues).toHaveLength(1);

    const status = readTeamsMigrationStatus(dir);
    expect(status.source).toBe("migration-failed");
    expect(status.teams).toBeNull();
    expect(status.warnings).toHaveLength(1);
    expect(status.warnings[0]).toContain("missing-tier");
    expect(status.migration?.issues).toHaveLength(1);
    expect(status.recoveryRequired).toBe(true);

    const readOnly = await loadTeamsConfig({ configDir: dir, autoMigrate: false });
    expect(readOnly.source).toBe("migration-failed");
    expect(readOnly.migration?.issues).toHaveLength(1);

    await saveTeamsConfig(DEFAULT_LOGICAL_TEAMS, { configDir: dir });
    const recovered = readTeamsMigrationStatus(dir);
    expect(recovered).toEqual({
      teams: DEFAULT_LOGICAL_TEAMS,
      source: "teams",
      warnings: [],
      migration: null,
      recoveryRequired: false,
    });
  });

  it("reads disk synchronously and clears only the active config dir report", async () => {
    const dir = await tempDir("baton-status-disk-");
    const otherDir = await tempDir("baton-status-other-");
    const team: TeamTopology = TeamTopologySchema.parse({
      ...DEFAULT_LOGICAL_TEAMS[0]!,
      id: "disk-team",
      name: "disk-team",
    });
    await writeFile(path.join(dir, "teams.json"), JSON.stringify({ teams: [team] }), "utf8");

    expect(readTeamsMigrationStatus(dir).teams).toEqual([team]);
    expect(readTeamsMigrationStatus(dir).source).toBe("teams");

    await migrateLegacyTeamsStore({ configDir: otherDir, now: () => 400 }).catch(
      () => undefined,
    );
    await writeLegacy(otherDir, [VALID_LEGACY_TEAM, BROKEN_LEGACY_TEAM]);
    await migrateLegacyTeamsStore({ configDir: otherDir, now: () => 401 });
    expect(readTeamsMigrationStatus(otherDir).recoveryRequired).toBe(true);

    await clearTeamsMigrationReport(otherDir);
    expect(readTeamsMigrationStatus(otherDir).migration).toBeNull();
    expect(readTeamsMigrationStatus(otherDir).recoveryRequired).toBe(false);
    expect(readTeamsMigrationStatus(dir).source).toBe("teams");
    expect(teamsRevision([team]).length).toBeGreaterThan(0);
  });
});
