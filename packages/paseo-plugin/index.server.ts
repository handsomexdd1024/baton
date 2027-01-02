import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext, PluginSettings } from "@getpaseo/plugin/server";
import {
  clearTeamsMigrationReport,
  FsStore,
  loadTeamsConfig,
  migrateLegacyOrchestratorDirs,
  readTeamsMigrationStatus,
  TeamsFileSchema,
  type OrchestratorLogFields,
  type OrchestratorLogLevel,
  type OrchestratorLogger,
  type TeamsMigrationStatus,
} from "@baton/core";
import {
  GitExec,
  KernelVerifier,
  MergeQueue,
  WorktreeManager,
} from "@baton/isolation";
import {
  teamKey as protocolTeamKey,
  TeamTopologySchema,
  type TeamTopology,
} from "@baton/protocol";
import {
  McpServerTransport,
  OrchestratorEngine,
  ToolRouter,
  assertSafeBindHost,
  normalizeMcpHostSettings,
  type McpHostSettings,
} from "@baton/server";
import { registerOrchestratorHooks } from "./server/hooks.js";
import {
  capturingServer,
  clearServerPaseo,
  tryLivePaseo,
  type PaseoApi,
} from "./server/live-paseo.js";
import { FileOrchestratorLogger } from "./server/logger.js";
import {
  mcpSettingsDefinition,
  readMcpHostSettings,
} from "./server/mcp-settings.js";
import { PaseoHostDriver } from "./server/paseo-driver.js";
import {
  configRevision,
  registerOrchestratorRpcHandlers,
} from "./server/rpc-handlers.js";
import {
  createWorkspaceTeamStore,
  resolveWorkspaceRoleSkillsFromPaseo,
} from "./server/workspace-teams.js";
import {
  orchApprovalResolveRpc,
  orchCaptainCreateRpc,
  orchLogsClearRpc,
  orchMergeActionRpc,
  orchNoteReadRpc,
  orchRunControlRpc,
  orchRunDetailRpc,
  orchRunsListRpc,
  orchSkillsListRpc,
  orchTaskActionRpc,
  orchTeamsAssistApplyRpc,
  orchTeamsAssistRpc,
  orchTeamsReadRpc,
  orchTeamsRenameRpc,
  orchTeamsSaveRpc,
  orchWakeRpc,
  orchWorkspaceTeamReadRpc,
  orchWorkspaceTeamSaveRpc,
  type CatalogMcpStatus,
} from "./shared/rpc.js";
import {
  DEFAULT_LOGICAL_TEAMS,
  TeamsSettingsSchema,
  teamsSettings,
  type TeamsSettings,
} from "./shared/settings.js";

const PLUGIN_TAG = "[baton]";

function resolvePluginHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME?.trim() || os.homedir();
}

/**
 * Resolves the plugin config directory before legacy migration runs.
 *
 * - explicit `BATON_CONFIG_DIR` wins;
 * - explicit `ORCH_CONFIG_DIR` is kept for backward compatibility (global
 *   config migration is skipped when it is set);
 * - otherwise use the canonical post-migration `~/.config/baton` path so the
 *   plugin never binds to `~/.config/orchestrator` while startup migration is
 *   about to relocate it.
 */
function resolvePluginConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const batonOverride = env.BATON_CONFIG_DIR?.trim();
  if (batonOverride) return path.resolve(batonOverride);
  const orchOverride = env.ORCH_CONFIG_DIR?.trim();
  if (orchOverride) return path.resolve(orchOverride);
  return path.resolve(path.join(resolvePluginHomeDir(env), ".config", "baton"));
}

function shouldScanLegacyRunsDir(env: NodeJS.ProcessEnv = process.env): boolean {
  return !(
    env.ORCH_RUNS_DIR?.trim() ||
    env.ORCH_CONFIG_DIR?.trim() ||
    env.BATON_CONFIG_DIR?.trim()
  );
}

/**
 * Synchronously query the active teams store / legacy migration report from
 * disk. Defaults to the same config-directory precedence the plugin uses
 * (`resolvePluginConfigDir`), and never mutates files.
 */
export function getTeamsMigrationStatus(
  configDir: string = resolvePluginConfigDir(),
): TeamsMigrationStatus {
  return readTeamsMigrationStatus({ configDir });
}

function warn(message: string, error?: unknown): void {
  if (error === undefined) {
    console.warn(`${PLUGIN_TAG} ${message}`);
    return;
  }
  console.warn(
    `${PLUGIN_TAG} ${message}:`,
    error instanceof Error ? error.message : error,
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveRepoRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.ORCH_REPO_ROOT?.trim();
  return path.resolve(override || process.cwd());
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, filePath);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readFileStamp(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return null;
  }
}

/**
 * Collects active worktree paths for every active/paused run so legacy
 * `.orchestrator` migration never relocates a directory backing a live lease.
 * Each run store is scanned fault-tolerantly: a missing or unreadable runs
 * directory simply contributes no paths.
 */
async function collectActiveWorktreePathsForMigration(
  stores: readonly FsStore[],
): Promise<string[]> {
  const paths = new Set<string>();
  for (const store of stores) {
    let runIds: string[];
    try {
      runIds = await store.listRunIds();
    } catch {
      continue;
    }
    for (const runId of runIds) {
      let state;
      try {
        state = await store.loadSnapshot(runId);
      } catch {
        continue;
      }
      if (!state) continue;
      if (state.status !== "active" && state.status !== "paused") continue;
      for (const lease of Object.values(state.leases ?? {})) {
        if (
          typeof lease.worktreePath === "string" &&
          lease.worktreePath.trim().length > 0
        ) {
          paths.add(lease.worktreePath);
        }
      }
    }
  }
  return [...paths];
}

function indexTeams(teams: readonly TeamTopology[]): Record<string, TeamTopology> {
  const indexed: Record<string, TeamTopology> = {};
  for (const team of teams) {
    indexed[protocolTeamKey(team)] = team;
    if (!(team.name in indexed)) indexed[team.name] = team;
  }
  return indexed;
}

/**
 * Wraps a PluginServerContext so selected RPC handlers wait for the boot
 * legacy-directory migration before touching configDir-backed disk state.
 * Subscription registrations and other handlers pass through unchanged.
 */
function createMigrationGatedServer(
  server: PluginServerContext,
  gatedRpcNames: ReadonlySet<string>,
  legacyMigrationReady: Promise<void>,
): PluginServerContext {
  return new Proxy(server, {
    get(target, prop) {
      if (prop === "handle") {
        const register = (
          target.handle as unknown as (...args: unknown[]) => unknown
        ).bind(target);
        return (
          contract: { name?: string },
          handler: (...args: unknown[]) => unknown,
        ): unknown => {
          if (
            contract &&
            typeof contract.name === "string" &&
            gatedRpcNames.has(contract.name)
          ) {
            return register(contract, async (...args: unknown[]) => {
              await legacyMigrationReady;
              return await handler(...args);
            });
          }
          return register(contract, handler);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as PluginServerContext;
}

type LogEmitter = Pick<OrchestratorLogger, "debug" | "info" | "warn" | "error">;

interface BufferedMigrationLogEntry {
  level: OrchestratorLogLevel;
  scope: string;
  event: string;
  message: string;
  fields?: OrchestratorLogFields;
}

/**
 * In-memory logger adapter used while legacy directory migration runs. It
 * records migration telemetry without touching disk so the real file logger
 * cannot create `~/.config/baton/logs` concurrently with `mergeChildren` /
 * `relocatePath` (which would race `fs.rename` and strand legacy log files).
 */
function createBufferingMigrationLogger(): {
  logger: LogEmitter;
  drain: (target: LogEmitter) => void;
} {
  const entries: BufferedMigrationLogEntry[] = [];
  const enqueue =
    (level: OrchestratorLogLevel) =>
    (
      scope: string,
      event: string,
      message: string,
      fields?: OrchestratorLogFields,
    ): void => {
      entries.push({
        level,
        scope,
        event,
        message,
        ...(fields ? { fields } : {}),
      });
    };
  const replay = (target: LogEmitter, entry: BufferedMigrationLogEntry): void => {
    if (entry.fields) {
      target[entry.level](entry.scope, entry.event, entry.message, entry.fields);
    } else {
      target[entry.level](entry.scope, entry.event, entry.message);
    }
  };
  return {
    logger: {
      debug: enqueue("debug"),
      info: enqueue("info"),
      warn: enqueue("warn"),
      error: enqueue("error"),
    },
    drain(target: LogEmitter): void {
      for (const entry of entries.splice(0)) {
        replay(target, entry);
      }
    },
  };
}

/**
 * Paseo server contribution for Orchestrator.
 *
 * Registers the flat logical-teams host setting and the global host-scoped MCP
 * settings document, wires durable teams persistence + legacy one-time
 * migration, the Paseo host driver, engine, tool router, lifecycle hooks and
 * RPC/subscription handlers. Legacy host-routes / routes.yaml / tier fallback
 * paths are gone.
 */
export default function contribute(server: PluginServerContext) {
  const serverPaseo = (server as { paseo?: PaseoApi }).paseo;
  if (serverPaseo) {
    capturingServer(serverPaseo);
  }

  // Snapshot boot-time environment synchronously so migration after awaits
  // cannot observe later env mutations (e.g. test teardown restoring HOME).
  const bootEnv: NodeJS.ProcessEnv = { ...process.env };
  const homeDir = resolvePluginHomeDir(bootEnv);
  const repoRoot = resolveRepoRoot(bootEnv);
  // Resolve the config directory to the canonical post-migration location
  // unless an explicit override is set, so configDir/savedTeamsPath/runsDir/
  // logger never bind to `~/.config/orchestrator` while migration relocates it.
  const configDir = resolvePluginConfigDir(bootEnv);
  const logger = new FileOrchestratorLogger({ configDir });
  let disposed = false;
  const warn = (message: string, error?: unknown): void => {
    if (error === undefined) {
      logger.warn("plugin", "warning", message);
      return;
    }
    logger.warn("plugin", "warning", `${message}: ${errorMessage(error)}`, {
      details: { error: error instanceof Error ? error.stack ?? error.message : error },
    });
  };
  const savedTeamsPath = path.join(configDir, "teams.json");
  const runsDir =
    bootEnv.ORCH_RUNS_DIR?.trim() || path.join(configDir, "runs");
  const store = new FsStore(runsDir);
  const git = new GitExec();

  // Legacy `.orchestrator` -> `.baton` migration starts as early as possible
  // at plugin boot. Every failure is caught and only logged; the returned
  // promise never rejects and startup is never blocked. Logging + disk-backed
  // log hydration happen only after migration finishes so the logger cannot
  // create `~/.config/baton/logs` concurrently with migration renames.
  const runLegacyDirMigration = async (): Promise<void> => {
    const migrationLog = createBufferingMigrationLogger();
    let result: Awaited<ReturnType<typeof migrateLegacyOrchestratorDirs>> | null =
      null;
    let migrationFailure: unknown;
    try {
      const runStores: FsStore[] = [store];
      if (shouldScanLegacyRunsDir(bootEnv)) {
        // Before migration the legacy runs dir may still hold live leases;
        // scan it alongside the canonical runs dir so those worktrees are
        // never relocated underneath a running Run.
        runStores.push(
          new FsStore(path.join(homeDir, ".config", "orchestrator", "runs")),
        );
      }
      const activeWorktreePaths =
        await collectActiveWorktreePathsForMigration(runStores);
      result = await migrateLegacyOrchestratorDirs({
        repoRoot,
        homeDir,
        env: bootEnv,
        activeWorktreePaths,
        gitExec: git,
        logger: migrationLog.logger,
      });
    } catch (error) {
      migrationFailure = error;
    }

    // Migration filesystem work is complete (or failed before starting any
    // rename); replay buffered migration logs and emit summary/warnings/errors
    // through the real disk-backed logger only now.
    try {
      migrationLog.drain(logger);
      if (result) {
        logger.info(
          "plugin",
          "legacy_dir_migration",
          "Legacy directory migration completed",
          {
            details: {
              ok: result.ok,
              migrated: result.migrated,
              itemCount: result.items.length,
              skippedCount: result.skippedPaths.length,
              warningCount: result.warnings.length,
              errorCount: result.errors.length,
            },
          },
        );
        for (const message of result.warnings) {
          logger.warn("plugin", "legacy_dir_migration_warning", message);
        }
        for (const message of result.errors) {
          logger.error("plugin", "legacy_dir_migration_error", message);
        }
        if (!result.ok) {
          logger.warn(
            "plugin",
            "legacy_dir_migration_failed",
            "Legacy directory migration reported errors",
            { details: { errors: result.errors } },
          );
        }
      }
      if (migrationFailure !== undefined) {
        warn(
          "legacy directory migration failed; continuing startup",
          migrationFailure,
        );
      }
    } catch (error) {
      warn("legacy directory migration logging failed; continuing startup", error);
    }

    if (disposed) return;
    // The init entry and hydrated log history are written/read only after the
    // migration has settled, so historical logs moved into `~/.config/baton`
    // are hydrated without conflict.
    try {
      logger.info("plugin", "init", "Initializing Baton plugin", {
        details: {
          repoRoot,
          configDir,
          logFilePath: logger.getLogFilePath(),
          logLevel: logger.getLevel(),
        },
      });
      await logger.hydrateFromDisk();
    } catch (error) {
      warn("plugin log initialization failed; continuing startup", error);
    }
  };
  const legacyMigrationReady = runLegacyDirMigration();

  const teamsSettingsHandle = server.registerSettings(teamsSettings);
  const mcpSettingsHandle = server.registerSettings(mcpSettingsDefinition);

  let sessionTeams: TeamTopology[] | null = null;
  let sessionTeamsStamp: string | null = null;
  let sessionTeamsSource: "file" | "settings" | null = null;
  let migrationWarningSignature: string | null = null;

  const warnMigrationStatus = (status: TeamsMigrationStatus): void => {
    // Built-in standard-team defaults on a fresh start are healthy; only a
    // partial or failed legacy migration needs operator review.
    if (status.source !== "migrated" && status.source !== "migration-failed") {
      return;
    }
    if (status.warnings.length === 0) return;
    const signature = `${status.source}:${status.warnings.join("\n")}`;
    if (signature === migrationWarningSignature) return;
    migrationWarningSignature = signature;
    for (const warning of status.warnings) {
      warn(`teams migration requires review: ${warning}`);
    }
  };

  const loadSavedTeams = async (): Promise<TeamTopology[] | null> => {
    await legacyMigrationReady;
    const stamp = await readFileStamp(savedTeamsPath);
    if (
      sessionTeams !== null &&
      sessionTeamsStamp === stamp &&
      (stamp !== null || sessionTeamsSource === "settings")
    ) {
      return sessionTeams;
    }
    if (stamp === null) {
      if (sessionTeamsSource === "settings" && sessionTeams !== null) {
        return sessionTeams;
      }
      // One-shot migration input only. Once BATON_CONFIG_DIR is selected,
      // legacy paths never become an alternate active teams source.
      const loaded = await loadTeamsConfig({ configDir, autoMigrate: true }).catch(
        (error) => {
          warn("teams config migration/read failed; continuing with defaults", error);
          return null;
        },
      );
      warnMigrationStatus(readTeamsMigrationStatus({ configDir }));
      if (
        loaded &&
        loaded.source === "migrated" &&
        loaded.teams.length > 0
      ) {
        for (const issue of loaded.errors) {
          warn(`teams config: ${issue}`);
        }
        sessionTeams = loaded.teams;
        sessionTeamsStamp = await readFileStamp(savedTeamsPath);
        sessionTeamsSource = "file";
        return loaded.teams;
      }
      sessionTeams = null;
      sessionTeamsStamp = null;
      sessionTeamsSource = null;
      return null;
    }
    try {
      const raw = await readFile(savedTeamsPath, "utf8");
      const parsed = TeamsFileSchema.safeParse(JSON.parse(raw));
      if (parsed.success && parsed.data.teams.length > 0) {
        sessionTeams = parsed.data.teams;
        sessionTeamsStamp = stamp;
        sessionTeamsSource = "file";
        return parsed.data.teams;
      }
    } catch {
      // Missing or unreadable local persistence file falls through to callers.
    }
    sessionTeams = null;
    sessionTeamsStamp = null;
    sessionTeamsSource = null;
    return null;
  };

  const loadTeams = async (
    targetRepoRoot: string,
  ): Promise<Record<string, TeamTopology>> => {
    await legacyMigrationReady;
    const persisted = await loadSavedTeams();
    if (persisted && persisted.length > 0) {
      return indexTeams(persisted);
    }
    try {
      const state = await teamsSettingsHandle.read();
      if (state.status === "ready" && state.values.teams.length > 0) {
        return indexTeams(state.values.teams);
      }
      if (state.status === "invalid") {
        warn(`teams settings are invalid: ${state.error}`);
      }
    } catch (error) {
      warn("teams settings read failed; using persisted/repository teams", error);
    }
    const loaded = await loadTeamsConfig({
      configDir,
      autoMigrate: true,
    }).catch(() => null);
    if (loaded) {
      for (const message of loaded.errors) {
        warn(`teams config rejected: ${message}`);
      }
      if (loaded.teams.length > 0) return indexTeams(loaded.teams);
    }
    return indexTeams(DEFAULT_LOGICAL_TEAMS);
  };

  const worktrees = new WorktreeManager(git, repoRoot);
  const verifier = new KernelVerifier(git);
  const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
  const driver = new PaseoHostDriver({ logger });
  const workspaceTeams = createWorkspaceTeamStore({ configDir, logger });
  const engine = new OrchestratorEngine({
    store,
    driver,
    worktrees,
    verifier,
    mergeQueue,
    loadTeams,
    getMcpSettings: async (): Promise<McpHostSettings> =>
      await readMcpHostSettings(
        mcpSettingsHandle as unknown as {
          read(): Promise<
            { status: "ready"; values: unknown } | { status: "invalid"; error: string }
          >;
        },
        warn,
      ),
    resolveWorkspaceTeam: async (workspaceId) => {
      await legacyMigrationReady;
      return workspaceTeams.loadCached(workspaceId);
    },
    resolveWorkspaceRoleSkills: async ({ workspaceId, repoRoot, teamId }) => {
      await legacyMigrationReady;
      try {
        return await resolveWorkspaceRoleSkillsFromPaseo(
          serverPaseo ?? tryLivePaseo() ?? undefined,
          {
            ...(workspaceId !== undefined ? { workspaceId } : {}),
            repoRoot,
            teamId,
          },
        );
      } catch {
        return undefined;
      }
    },
    logger,
  });
  const router = new ToolRouter(engine);
  const mcpTransport = new McpServerTransport(
    router,
    engine.mcpAuth,
    store,
    (claims) => engine.validateActiveLease(claims),
    engine.leaseRegistry,
  );
  let activeMcpServer: { url: string; close: () => Promise<void> } | null = null;
  let activeMcpKey: string | null = null;
  let mcpLifecycle: Promise<void> = Promise.resolve();
  let mcpStatus: CatalogMcpStatus = { state: "disabled", address: null };

  // Global direct-MCP lifecycle: one HTTP endpoint per host from plugin-level
  // host settings. It is never tied to team roles, tiers, or route profiles.
  const syncMcpServer = (settings: McpHostSettings): void => {
    const normalized = normalizeMcpHostSettings(settings);
    // Apply runtime host settings (shared-note cap + Captain keepalive
    // intervals) on every sync, before the endpoint no-op early return, so
    // startup and mcpSettingsHandle pushes hot-update without restarting HTTP.
    engine.applyRuntimeSettings(normalized);
    const host = normalized.mcpAdvertiseHost;
    const port = normalized.mcpPort;
    const key = `${host}:${port}`;
    if (activeMcpServer && activeMcpKey === key) {
      mcpStatus = { state: "running", address: activeMcpServer.url };
      return;
    }

    const bindCheck = assertSafeBindHost(host, false);
    if (!bindCheck.ok) {
      mcpStatus = {
        state: "error",
        address: `http://${key}`,
        lastError: bindCheck.error.message,
      };
      warn(
        `refusing to start MCP HTTP server on unsafe host "${host}": ${bindCheck.error.message}`,
      );
      return;
    }

    mcpStatus = { state: "disabled", address: null };
    mcpLifecycle = mcpLifecycle.then(async () => {
      if (disposed) {
        mcpStatus = { state: "disabled", address: null };
        return;
      }
      if (activeMcpServer) {
        await activeMcpServer.close().catch((error: unknown) => {
          warn("MCP HTTP server close failed before restart", error);
        });
        activeMcpServer = null;
        activeMcpKey = null;
      }
      try {
        const startedMcp = await mcpTransport.startHttp({
          host,
          port,
          validateActiveLease: (claims) => engine.validateActiveLease(claims),
          leaseRegistry: engine.leaseRegistry,
        });
        activeMcpServer = startedMcp;
        activeMcpKey = key;
        mcpStatus = { state: "running", address: startedMcp.url };
        logger.info("mcp", "started", `MCP HTTP server started at ${startedMcp.url}`, {
          details: { host, port, address: startedMcp.url },
        });
      } catch (error) {
        warn(`MCP HTTP server start failed on ${key}`, error);
        mcpStatus = {
          state: "error",
          address: `http://${key}`,
          lastError: errorMessage(error),
        };
      }
    });
  };

  const settingsCleanups: Array<() => void> = [];

  const subscribeSettings = (
    handle: object,
    onReady: (values: unknown) => void | Promise<void>,
    onUnavailable: () => void,
  ): void => {
    const maybe = handle as unknown as {
      subscribe?: (
        listener: (state: unknown) => void | Promise<void>,
      ) => (() => void) | void;
    };
    if (typeof maybe.subscribe !== "function") return;
    try {
      const cleanup = maybe.subscribe(async (rawState) => {
        try {
          const state = rawState as { status?: string; values?: unknown };
          if (state.status === "ready" && state.values !== undefined) {
            await onReady(state.values);
          } else {
            onUnavailable();
          }
        } catch (error) {
          warn("refreshing configuration cache from Host Settings failed", error);
        }
      });
      if (typeof cleanup === "function") settingsCleanups.push(cleanup);
    } catch (error) {
      warn("subscribing to Host Settings failed", error);
    }
  };

  subscribeSettings(
    teamsSettingsHandle,
    async (values) => {
      const next = values as TeamsSettings;
      await legacyMigrationReady;
      sessionTeams = next.teams;
      sessionTeamsStamp = await readFileStamp(savedTeamsPath);
      sessionTeamsSource = "settings";
    },
    () => {
      if (sessionTeamsSource === "settings") {
        sessionTeams = null;
        sessionTeamsStamp = null;
        sessionTeamsSource = null;
      }
    },
  );
  subscribeSettings(
    mcpSettingsHandle,
    async (values) => {
      if (!disposed) syncMcpServer(normalizeMcpHostSettings(values));
    },
    () => {
      if (!disposed) syncMcpServer({ ...normalizeMcpHostSettings({}) });
    },
  );

  let rpcHandle: ReturnType<typeof registerOrchestratorRpcHandlers> | null = null;

  const hooks = registerOrchestratorHooks(server, {
    engine,
    router,
    logger,
    readConfig: async () => {
      const teamsRead = rpcHandle
        ? await rpcHandle.readTeams()
        : {
            teams: DEFAULT_LOGICAL_TEAMS,
            revision: configRevision(DEFAULT_LOGICAL_TEAMS),
            source: "defaults" as const,
          };
      const [hosts, providers] = await Promise.all([
        driver.listHosts().catch(() => []),
        driver.listProviders().catch(() => []),
      ]);
      return {
        teams: teamsRead.teams,
        hosts,
        providers,
      };
    },
    saveConfig: async (input) => {
      let teamsSaved = false;
      if (input.teams && rpcHandle) {
        await rpcHandle.saveTeams(input.teams);
        teamsSaved = true;
      }
      return { teamsSaved };
    },
    isPatchTurnActive: (agentId) => rpcHandle?.isPatchTurnActive(agentId) ?? false,
    proposePatch: (agentId, input) =>
      rpcHandle
        ? rpcHandle.proposePatch(agentId, input)
        : {
            ok: false,
            error:
              "ERR_CONTRACT_VIOLATION: RPC handlers are not initialized yet.",
          },
    onAgentTurnAfter: (agentId) => {
      rpcHandle?.settlePatchTurn(agentId, false);
    },
    onAgentClosed: (agentId) => {
      rpcHandle?.settlePatchTurn(agentId, true);
    },
    resolveWorkspaceTeam: async (workspaceId, paseo) => {
      await legacyMigrationReady;
      return (
        await workspaceTeams.read(
          workspaceId,
          serverPaseo ?? paseo ?? tryLivePaseo() ?? undefined,
        )
      ).config;
    },
  });

  const migrationGatedRpcNames = new Set<string>([
    orchWakeRpc.name,
    orchRunsListRpc.name,
    orchRunDetailRpc.name,
    orchRunControlRpc.name,
    orchTaskActionRpc.name,
    orchMergeActionRpc.name,
    orchApprovalResolveRpc.name,
    orchTeamsReadRpc.name,
    orchTeamsSaveRpc.name,
    orchTeamsRenameRpc.name,
    orchTeamsAssistRpc.name,
    orchTeamsAssistApplyRpc.name,
    orchNoteReadRpc.name,
    orchCaptainCreateRpc.name,
    orchWorkspaceTeamReadRpc.name,
    orchWorkspaceTeamSaveRpc.name,
    orchLogsClearRpc.name,
    orchSkillsListRpc.name,
  ]);
  const rpcServer = createMigrationGatedServer(
    server,
    migrationGatedRpcNames,
    legacyMigrationReady,
  );

  rpcHandle = registerOrchestratorRpcHandlers(rpcServer, {
    engine,
    logger,
    defaultRepoRoot: repoRoot,
    logStore: logger,
    teamsSettings: teamsSettingsHandle as unknown as PluginSettings<typeof TeamsSettingsSchema>,
    loadSavedTeams,
    listNativeProfiles: (hostId) => driver.listNativeAgentProfiles(hostId),
    waitForTurn: hooks.waitForTurn,
    getMcpStatus: () => mcpStatus,
    loadWorkspaceTeam: async (workspaceId, paseo) => {
      await legacyMigrationReady;
      return workspaceTeams.read(
        workspaceId,
        serverPaseo ?? paseo ?? tryLivePaseo() ?? undefined,
      );
    },
    saveWorkspaceTeam: async (workspaceId, config, paseo, expectedRevision) => {
      await legacyMigrationReady;
      return workspaceTeams.save(
        workspaceId,
        config,
        serverPaseo ?? paseo ?? tryLivePaseo() ?? undefined,
        expectedRevision,
      );
    },
    onTeamsChanged: async (settings) => {
      await legacyMigrationReady;
      const teams = settings.teams;
      await writeJsonAtomic(savedTeamsPath, { teams });
      // Clear the pending report only after the atomic teams.json save succeeds.
      await clearTeamsMigrationReport({ configDir });
      migrationWarningSignature = null;
      sessionTeams = teams;
      sessionTeamsStamp = await readFileStamp(savedTeamsPath);
      sessionTeamsSource = "file";
    },
    getTeamsMigrationStatus: () => getTeamsMigrationStatus(configDir),
  });

  const started = legacyMigrationReady
    .then(async () => {
      if (disposed) return;
      await engine.start();
    })
    .then(async () => {
      if (disposed) return;
      const settings = await readMcpHostSettings(
        mcpSettingsHandle as unknown as {
          read(): Promise<
            { status: "ready"; values: unknown } | { status: "invalid"; error: string }
          >;
        },
        warn,
      );
      if (!disposed) syncMcpServer(settings);
    })
    .catch((error: unknown) => {
      warn("engine start failed", error);
    });

  return () => {
    if (disposed) return;
    disposed = true;
    if (serverPaseo) {
      clearServerPaseo(serverPaseo);
    }
    logger.info("plugin", "dispose", "Disposing Baton plugin");
    try {
      hooks.dispose();
    } catch (error) {
      warn("hook cleanup failed", error);
    }
    try {
      rpcHandle?.dispose();
    } catch (error) {
      warn("RPC cleanup failed", error);
    }
    for (const cleanup of settingsCleanups.splice(0)) {
      try {
        cleanup();
      } catch (error) {
        warn("Host Settings subscription cleanup failed", error);
      }
    }
    mcpStatus = { state: "disabled", address: null };
    void started
      .then(() => mcpLifecycle)
      .then(async () => {
        if (activeMcpServer) {
          const toClose = activeMcpServer;
          activeMcpServer = null;
          activeMcpKey = null;
          await toClose.close().catch((error: unknown) => {
            warn("MCP HTTP server close failed", error);
          });
        }
      })
      .finally(async () => {
        await engine.stop().catch((error: unknown) => {
          warn("engine stop failed", error);
        });
        // Stop the host driver polling timer and detach live/remote
        // subscriptions so a plugin reload leaves no lingering handles.
        try {
          driver.dispose();
        } catch (error) {
          warn("Paseo host driver dispose failed", error);
        }
      });
  };
}
