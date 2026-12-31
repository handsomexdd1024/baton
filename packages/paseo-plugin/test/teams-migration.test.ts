import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_LOGICAL_TEAMS,
  type TeamTopology,
} from "@baton/protocol";
import contributeServer, { getTeamsMigrationStatus } from "../index.server.js";
import {
  orchTeamsReadRpc,
  orchTeamsSaveRpc,
} from "../shared/rpc.js";

const tempDirs: string[] = [];
const origEnv = {
  BATON_CONFIG_DIR: process.env.BATON_CONFIG_DIR,
  ORCH_CONFIG_DIR: process.env.ORCH_CONFIG_DIR,
  ORCH_LOG_DIR: process.env.ORCH_LOG_DIR,
  ORCH_REPO_ROOT: process.env.ORCH_REPO_ROOT,
  HOME: process.env.HOME,
};

afterEach(async () => {
  for (const [key, value] of Object.entries(origEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMockServerContext() {
  const settings = new Map<
    string,
    { def: { id: string; scope: string; version: number }; read: () => Promise<unknown> }
  >();
  const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const paseo = {
    agents: {
      ref: (id: string) => ({ id, current: () => null }),
      subscribe: () => () => undefined,
      list: async () => [],
    },
    hosts: { list: async () => [] },
  };
  const server = {
    registerSettings(def: { id: string; scope: string; version: number }) {
      const handle = {
        def,
        read: async () => ({ status: "missing" as const, revision: null, values: undefined }),
      };
      settings.set(def.id, handle);
      return handle;
    },
    handle(def: { name: string }, fn: (input: unknown, ctx: unknown) => unknown) {
      handlers.set(def.name, fn);
      return () => undefined;
    },
    addHook() {
      return () => undefined;
    },
    on() {
      return () => undefined;
    },
  };
  return { server, handlers, paseo };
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

async function call(
  mock: ReturnType<typeof createMockServerContext>,
  name: string,
  input: unknown = {},
) {
  return await Promise.resolve().then(() =>
    mock.handlers.get(name)!({ ...(input as object) }, { paseo: mock.paseo }),
  );
}

async function disposePlugin(cleanup: () => void): Promise<void> {
  cleanup();
  await new Promise((r) => setTimeout(r, 20));
}

type TeamsReadResponse = {
  teams: TeamTopology[];
  revision: string | null;
  source: "settings" | "defaults";
  migrationStatus?: {
    teams: TeamTopology[] | null;
    source: "teams" | "migrated" | "migration-failed" | "defaults";
    warnings: string[];
    migration: {
      issues: Array<{ code: string; message: string }>;
    } | null;
    recoveryRequired: boolean;
  };
};

describe("plugin teams legacy migration status", () => {
  it("migrates from an ORCH_CONFIG_DIR-only legacy config dir and exposes reader status", async () => {
    const root = await tempDir("dpo-orch-legacy-");
    const configDir = path.join(root, "orch-config");
    const logsDir = path.join(root, "logs");
    await mkdir(configDir, { recursive: true });
    await writeLegacy(configDir);
    delete process.env.BATON_CONFIG_DIR;
    process.env.ORCH_CONFIG_DIR = configDir;
    process.env.ORCH_REPO_ROOT = root;
    process.env.ORCH_LOG_DIR = logsDir;

    const mock = createMockServerContext();
    const cleanup = contributeServer(mock.server as never);
    try {
      const read = (await call(mock, orchTeamsReadRpc.name)) as TeamsReadResponse;
      expect(read.source).toBe("settings");
      expect(read.teams).toHaveLength(1);
      expect(read.teams[0]?.name).toBe("legacy-flat");
      expect(read.migrationStatus).toEqual({
        teams: read.teams,
        source: "teams",
        warnings: [],
        migration: null,
        recoveryRequired: false,
      });

      const persisted = JSON.parse(
        await readFile(path.join(configDir, "teams.json"), "utf8"),
      ) as { teams: TeamTopology[] };
      expect(Object.keys(persisted)).toEqual(["teams"]);
      expect(persisted.teams[0]?.name).toBe("legacy-flat");
      await expect(
        readFile(path.join(configDir, "teams-migration-report.json"), "utf8"),
      ).rejects.toThrow();

      const queried = getTeamsMigrationStatus();
      expect(queried.source).toBe("teams");
      expect(queried.teams?.map((team) => team.name)).toEqual(["legacy-flat"]);
    } finally {
      await disposePlugin(cleanup);
    }
  });

  it("migrates from an existing ~/.config/orchestrator and never treats it as active when ~/.config/baton exists", async () => {
    const home = await tempDir("dpo-home-legacy-");
    const repo = await tempDir("dpo-home-repo-");
    const logs = path.join(repo, "logs");
    const legacyDir = path.join(home, ".config", "orchestrator");
    await mkdir(legacyDir, { recursive: true });
    await writeLegacy(legacyDir);
    delete process.env.BATON_CONFIG_DIR;
    delete process.env.ORCH_CONFIG_DIR;
    process.env.HOME = home;
    process.env.ORCH_REPO_ROOT = repo;
    process.env.ORCH_LOG_DIR = logs;

    const legacyMock = createMockServerContext();
    const legacyCleanup = contributeServer(legacyMock.server as never);
    try {
      const read = (await call(legacyMock, orchTeamsReadRpc.name)) as TeamsReadResponse;
      expect(read.source).toBe("settings");
      expect(read.teams[0]?.name).toBe("legacy-flat");
      expect(read.migrationStatus?.source).toBe("teams");
      expect(await readFile(path.join(legacyDir, "teams.json"), "utf8")).toContain(
        "legacy-flat",
      );

      // Once a new ~/.config/baton exists, the legacy orchestrator dir is no
      // longer an active teams source even if legacy files remain there.
      await writeLegacy(legacyDir);
      const batonDir = path.join(home, ".config", "baton");
      await mkdir(batonDir, { recursive: true });
      const batonMock = createMockServerContext();
      const batonCleanup = contributeServer(batonMock.server as never);
      try {
        const fresh = (await call(batonMock, orchTeamsReadRpc.name)) as TeamsReadResponse;
        expect(fresh.source).toBe("defaults");
        expect(fresh.teams).toEqual(DEFAULT_LOGICAL_TEAMS);
        expect(fresh.migrationStatus).toEqual({
          teams: null,
          source: "defaults",
          warnings: [],
          migration: null,
          recoveryRequired: false,
        });
        await expect(
          readFile(path.join(batonDir, "teams.json"), "utf8"),
        ).rejects.toThrow();
        expect(await readFile(path.join(legacyDir, "logical-teams.json"), "utf8")).toContain(
          "legacy-flat",
        );
      } finally {
        await disposePlugin(batonCleanup);
      }
    } finally {
      await disposePlugin(legacyCleanup);
    }
  });

  it("reports partial migration warnings and clears them after a successful teams.save", async () => {
    const root = await tempDir("dpo-partial-legacy-");
    const configDir = path.join(root, "orch-config");
    await mkdir(configDir, { recursive: true });
    await writeLegacy(configDir, [VALID_LEGACY_TEAM, BROKEN_LEGACY_TEAM]);
    delete process.env.BATON_CONFIG_DIR;
    process.env.ORCH_CONFIG_DIR = configDir;
    process.env.ORCH_REPO_ROOT = root;
    process.env.ORCH_LOG_DIR = path.join(root, "logs");

    const mock = createMockServerContext();
    const cleanup = contributeServer(mock.server as never);
    try {
      const read = (await call(mock, orchTeamsReadRpc.name)) as TeamsReadResponse;
      expect(read.source).toBe("settings");
      expect(read.teams.map((team) => team.name)).toEqual(["legacy-flat"]);
      expect(read.migrationStatus?.source).toBe("migrated");
      expect(read.migrationStatus?.teams).toEqual(read.teams);
      expect(read.migrationStatus?.warnings).toHaveLength(1);
      expect(read.migrationStatus?.warnings[0]).toContain("missing-tier");
      expect(read.migrationStatus?.migration?.issues).toHaveLength(1);
      expect(read.migrationStatus?.recoveryRequired).toBe(true);
      expect(getTeamsMigrationStatus().recoveryRequired).toBe(true);

      const saved = (await call(mock, orchTeamsSaveRpc.name, {
        teams: read.teams,
        revision: read.revision,
      })) as Record<string, unknown>;
      expect(saved.saved).toBe(true);
      expect("migrationStatus" in saved).toBe(false);

      const after = (await call(mock, orchTeamsReadRpc.name)) as TeamsReadResponse;
      expect(after.migrationStatus).toEqual({
        teams: after.teams,
        source: "teams",
        warnings: [],
        migration: null,
        recoveryRequired: false,
      });
      expect(getTeamsMigrationStatus().migration).toBeNull();
      await expect(
        readFile(path.join(configDir, "teams-migration-report.json"), "utf8"),
      ).rejects.toThrow();
    } finally {
      await disposePlugin(cleanup);
    }
  });

  it("reports migration-failed only when recovery is required; fresh defaults stay warning-free", async () => {
    const root = await tempDir("dpo-failed-legacy-");
    const configDir = path.join(root, "orch-config");
    await mkdir(configDir, { recursive: true });
    await writeLegacy(configDir, [BROKEN_LEGACY_TEAM]);
    delete process.env.BATON_CONFIG_DIR;
    process.env.ORCH_CONFIG_DIR = configDir;
    process.env.ORCH_REPO_ROOT = root;
    process.env.ORCH_LOG_DIR = path.join(root, "logs");

    const mock = createMockServerContext();
    const cleanup = contributeServer(mock.server as never);
    try {
      const read = (await call(mock, orchTeamsReadRpc.name)) as TeamsReadResponse;
      expect(read.source).toBe("defaults");
      expect(read.teams).toEqual(DEFAULT_LOGICAL_TEAMS);
      expect(read.migrationStatus?.source).toBe("migration-failed");
      expect(read.migrationStatus?.teams).toBeNull();
      expect(read.migrationStatus?.warnings).toHaveLength(1);
      expect(read.migrationStatus?.recoveryRequired).toBe(true);

      const saved = (await call(mock, orchTeamsSaveRpc.name, {
        teams: DEFAULT_LOGICAL_TEAMS,
      })) as { saved: boolean };
      expect(saved.saved).toBe(true);
      const after = (await call(mock, orchTeamsReadRpc.name)) as TeamsReadResponse;
      expect(after.migrationStatus).toEqual({
        teams: DEFAULT_LOGICAL_TEAMS,
        source: "teams",
        warnings: [],
        migration: null,
        recoveryRequired: false,
      });
      expect(getTeamsMigrationStatus().warnings).toEqual([]);
    } finally {
      await disposePlugin(cleanup);
    }

    const cleanRoot = await tempDir("dpo-default-clean-");
    const cleanConfig = path.join(cleanRoot, "config");
    await mkdir(cleanConfig, { recursive: true });
    process.env.ORCH_CONFIG_DIR = cleanConfig;
    process.env.ORCH_REPO_ROOT = cleanRoot;
    process.env.ORCH_LOG_DIR = path.join(cleanRoot, "logs");
    const cleanMock = createMockServerContext();
    const cleanCleanup = contributeServer(cleanMock.server as never);
    try {
      const fresh = (await call(cleanMock, orchTeamsReadRpc.name)) as TeamsReadResponse;
      expect(fresh.source).toBe("defaults");
      expect(fresh.migrationStatus).toEqual({
        teams: null,
        source: "defaults",
        warnings: [],
        migration: null,
        recoveryRequired: false,
      });
    } finally {
      await disposePlugin(cleanCleanup);
    }
  });
});
