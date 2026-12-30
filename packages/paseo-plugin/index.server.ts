import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  FsStore,
  loadHostRouteProfile,
  loadTeamTopologies,
  resolveConfigDir,
} from "@baton/core";
import {
  GitExec,
  KernelVerifier,
  MergeQueue,
  WorktreeManager,
} from "@baton/isolation";
import {
  HostRouteProfileSchema,
  teamKey,
  TeamTopologySchema,
  type HostRouteProfile,
  type TeamTopology,
} from "@baton/protocol";
import {
  McpServerTransport,
  OrchestratorEngine,
  ToolRouter,
  assertSafeBindHost,
} from "@baton/server";
import { registerOrchestratorHooks } from "./server/hooks.js";
import {
  capturingServer,
  clearServerPaseo,
  tryLivePaseo,
  type PaseoApi,
} from "./server/live-paseo.js";
import { FileOrchestratorLogger } from "./server/logger.js";
import { PaseoHostDriver } from "./server/paseo-driver.js";
import {
  configRevision,
  registerOrchestratorRpcHandlers,
} from "./server/rpc-handlers.js";
import { createWorkspaceTeamStore } from "./server/workspace-teams.js";
import type { CatalogMcpStatus } from "./shared/rpc.js";
import {
  adaptDefaultRouteProfileToHosts,
  DEFAULT_HOST_ROUTE_PROFILE,
  DEFAULT_LOGICAL_TEAMS,
  mergeCatalogHostsWithProviders,
  type HostRoutesSettings,
  type LogicalTeamsSettings,
  hostRoutesSettings,
  logicalTeamsSettings,
} from "./shared/settings.js";

const PLUGIN_TAG = "[baton]";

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

function resolveRepoRoot(): string {
  const override = process.env.ORCH_REPO_ROOT?.trim();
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

function indexTeams(teams: readonly TeamTopology[]): Record<string, TeamTopology> {
  const indexed: Record<string, TeamTopology> = {};
  for (const team of teams) {
    indexed[teamKey(team)] = team;
    // Keep display-name lookup as a compatibility alias for older callers.
    if (!(team.name in indexed)) indexed[team.name] = team;
  }
  return indexed;
}

/**
 * Paseo server contribution for Orchestrator.
 *
 * Wires the two host settings documents, durable local config persistence, the
 * Paseo host driver, the engine, the captain/member tool router, lifecycle hooks
 * and all RPC/subscription handlers.
 */
export default function contribute(server: PluginServerContext) {
  // Paseo 0.23.0 exposes a long-lived `server.paseo` client while making
  // handler/hook `context.paseo` caller-scoped. Capture `server.paseo` before
  // initializing the driver, hooks, RPC handlers, or engine.
  const serverPaseo = (server as { paseo?: PaseoApi }).paseo;
  if (serverPaseo) {
    capturingServer(serverPaseo);
  }

  const repoRoot = resolveRepoRoot();
  const configDir = resolveConfigDir();
  const logger = new FileOrchestratorLogger({ configDir });
  const warn = (message: string, error?: unknown): void => {
    if (error === undefined) {
      logger.warn("plugin", "warning", message);
      return;
    }
    logger.warn("plugin", "warning", `${message}: ${errorMessage(error)}`, {
      details: { error: error instanceof Error ? error.stack ?? error.message : error },
    });
  };
  const savedTeamsPath = path.join(configDir, "logical-teams.json");
  const savedRoutesPath = path.join(configDir, "host-routes.json");
  void logger.hydrateFromDisk();
  logger.info("plugin", "init", "Initializing Baton plugin", {
    details: {
      repoRoot,
      configDir,
      logFilePath: logger.getLogFilePath(),
      logLevel: logger.getLevel(),
    },
  });

  const teamsSettings = server.registerSettings(logicalTeamsSettings);
  const routesSettings = server.registerSettings(hostRoutesSettings);

  let sessionTeams: TeamTopology[] | null = null;
  let sessionTeamsStamp: string | null = null;
  let sessionTeamsSource: "file" | "settings" | null = null;
  let sessionRoutes: HostRouteProfile | null = null;
  let sessionRoutesStamp: string | null = null;
  let sessionRoutesSource: "file" | "settings" | null = null;

  const loadSavedTeams = async (): Promise<TeamTopology[] | null> => {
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
      sessionTeams = null;
      sessionTeamsStamp = null;
      sessionTeamsSource = null;
      return null;
    }
    try {
      const raw = await readFile(savedTeamsPath, "utf8");
      const parsed = TeamTopologySchema.array().safeParse(JSON.parse(raw));
      if (parsed.success && parsed.data.length > 0) {
        sessionTeams = parsed.data;
        sessionTeamsStamp = stamp;
        sessionTeamsSource = "file";
        return parsed.data;
      }
    } catch {
      // Missing or unreadable local persistence file falls back cleanly.
    }
    sessionTeams = null;
    sessionTeamsStamp = null;
    sessionTeamsSource = null;
    return null;
  };

  const loadSavedRoutes = async (): Promise<HostRouteProfile | null> => {
    const stamp = await readFileStamp(savedRoutesPath);
    if (
      sessionRoutes !== null &&
      sessionRoutesStamp === stamp &&
      (stamp !== null || sessionRoutesSource === "settings")
    ) {
      return sessionRoutes;
    }
    if (stamp === null) {
      if (sessionRoutesSource === "settings" && sessionRoutes !== null) {
        return sessionRoutes;
      }
      sessionRoutes = null;
      sessionRoutesStamp = null;
      sessionRoutesSource = null;
      return null;
    }
    try {
      const raw = await readFile(savedRoutesPath, "utf8");
      const parsed = HostRouteProfileSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        sessionRoutes = parsed.data;
        sessionRoutesStamp = stamp;
        sessionRoutesSource = "file";
        return parsed.data;
      }
    } catch {
      // Missing or unreadable local persistence file falls back cleanly.
    }
    sessionRoutes = null;
    sessionRoutesStamp = null;
    sessionRoutesSource = null;
    return null;
  };

  const loadTeams = async (
    targetRepoRoot: string,
  ): Promise<Record<string, TeamTopology>> => {
    const persisted = await loadSavedTeams();
    if (persisted && persisted.length > 0) {
      return indexTeams(persisted);
    }
    try {
      const state = await teamsSettings.read();
      if (state.status === "ready" && state.values.teams.length > 0) {
        return indexTeams(state.values.teams);
      }
    } catch (error) {
      warn("logical-teams settings read failed; using repository teams", error);
    }
    const loaded = await loadTeamTopologies(targetRepoRoot);
    for (const message of loaded.errors) {
      warn(`team topology rejected: ${message}`);
    }
    if (Object.keys(loaded.teams).length > 0) return loaded.teams;
    return indexTeams(DEFAULT_LOGICAL_TEAMS);
  };

  const loadRoutes = async (): Promise<HostRouteProfile> => {
    const persisted = await loadSavedRoutes();
    if (persisted) return persisted;
    try {
      const state = await routesSettings.read();
      if (state.status === "ready") return state.values;
    } catch (error) {
      warn("host-routes settings read failed; using local routes.yaml", error);
    }
    const routesYamlPath = path.join(configDir, "routes.yaml");
    const loaded = await loadHostRouteProfile(routesYamlPath);
    for (const message of loaded.errors) {
      warn(`host route rejected: ${message}`);
    }
    const hasCustomRoutesYaml = (await readFileStamp(routesYamlPath)) !== null;
    if (hasCustomRoutesYaml || loaded.errors.length > 0) {
      return loaded.profile;
    }
    try {
      const [hosts, providers] = await Promise.all([
        driver.listHosts(),
        driver.listProviders(),
      ]);
      return adaptDefaultRouteProfileToHosts(
        DEFAULT_HOST_ROUTE_PROFILE,
        mergeCatalogHostsWithProviders(hosts, providers),
      );
    } catch {
      return DEFAULT_HOST_ROUTE_PROFILE;
    }
  };

  const runsDir =
    process.env.ORCH_RUNS_DIR?.trim() || path.join(configDir, "runs");
  const store = new FsStore(runsDir);
  const git = new GitExec();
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
    loadRoutes,
    resolveWorkspaceTeam: (workspaceId) =>
      workspaceTeams.loadCached(workspaceId),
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
  let disposed = false;
  let mcpStatus: CatalogMcpStatus = { state: "disabled", address: null };

  const syncMcpServer = (profile: HostRouteProfile): void => {
    const hasDirectMcp = Object.values(profile.tiers).some(
      (tier) => tier.transportMode === "direct-mcp",
    );
    if (!hasDirectMcp) {
      mcpStatus = { state: "disabled", address: null };
      if (activeMcpServer) {
        const toClose = activeMcpServer;
        activeMcpServer = null;
        activeMcpKey = null;
        mcpLifecycle = mcpLifecycle.then(() =>
          toClose.close().catch((error: unknown) => {
            warn("MCP HTTP server close failed", error);
          }),
        );
      }
      return;
    }

    const host = profile.mcpAdvertiseHost?.trim() || "127.0.0.1";
    const port = profile.mcpPort ?? 18787;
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
    teamsSettings,
    async (values) => {
      const next = values as LogicalTeamsSettings;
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
    routesSettings,
    async (values) => {
      const next = values as HostRoutesSettings;
      sessionRoutes = next;
      sessionRoutesStamp = await readFileStamp(savedRoutesPath);
      sessionRoutesSource = "settings";
      if (!disposed) syncMcpServer(next);
    },
    () => {
      if (sessionRoutesSource === "settings") {
        sessionRoutes = null;
        sessionRoutesStamp = null;
        sessionRoutesSource = null;
      }
    },
  );

  let rpcHandle: ReturnType<typeof registerOrchestratorRpcHandlers> | null = null;

  const hooks = registerOrchestratorHooks(server, {
    engine,
    router,
    logger,
    readConfig: async () => {
      const [teamsRead, routesRead, hosts, providers] = await Promise.all([
        rpcHandle
          ? rpcHandle.readTeams()
          : Promise.resolve({
              teams: DEFAULT_LOGICAL_TEAMS,
              revision: configRevision(DEFAULT_LOGICAL_TEAMS),
              source: "defaults" as const,
            }),
        rpcHandle
          ? rpcHandle.readRoutes()
          : loadRoutes().then((profile) => ({
              profile,
              revision: configRevision(profile),
              source: "defaults" as const,
            })),
        driver.listHosts().catch(() => []),
        driver.listProviders().catch(() => []),
      ]);
      return {
        teams: teamsRead.teams,
        profile: routesRead.profile,
        hosts,
        providers,
      };
    },
    saveConfig: async (input, paseo) => {
      let teamsSaved = false;
      let routesSaved = false;
      if (input.teams && rpcHandle) {
        await rpcHandle.saveTeams(input.teams);
        teamsSaved = true;
      }
      if (input.profile && rpcHandle) {
        await rpcHandle.saveRoutes(
          input.profile,
          serverPaseo ?? paseo ?? tryLivePaseo() ?? undefined,
        );
        routesSaved = true;
      }
      return { teamsSaved, routesSaved };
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
    resolveWorkspaceTeam: async (workspaceId, paseo) =>
      (
        await workspaceTeams.read(
          workspaceId,
          serverPaseo ?? paseo ?? tryLivePaseo() ?? undefined,
        )
      ).config,
  });

  rpcHandle = registerOrchestratorRpcHandlers(server, {
    engine,
    logger,
    logStore: logger,
    teamsSettings,
    routesSettings,
    loadSavedTeams,
    loadSavedRoutes,
    waitForTurn: hooks.waitForTurn,
    getMcpStatus: () => mcpStatus,
    loadWorkspaceTeam: (workspaceId, paseo) =>
      workspaceTeams.read(
        workspaceId,
        serverPaseo ?? paseo ?? tryLivePaseo() ?? undefined,
      ),
    saveWorkspaceTeam: (workspaceId, config, paseo, expectedRevision) =>
      workspaceTeams.save(
        workspaceId,
        config,
        serverPaseo ?? paseo ?? tryLivePaseo() ?? undefined,
        expectedRevision,
      ),
    onTeamsChanged: async (settings) => {
      await writeJsonAtomic(savedTeamsPath, settings.teams);
      sessionTeams = settings.teams;
      sessionTeamsStamp = await readFileStamp(savedTeamsPath);
      sessionTeamsSource = "file";
    },
    onRoutesChanged: async (profile) => {
      await writeJsonAtomic(savedRoutesPath, profile);
      sessionRoutes = profile;
      sessionRoutesStamp = await readFileStamp(savedRoutesPath);
      sessionRoutesSource = "file";
      if (!disposed) syncMcpServer(profile);
    },
  });

  const started = engine
    .start()
    .then(async () => {
      if (disposed) return;
      const profile = await loadRoutes();
      if (!disposed) syncMcpServer(profile);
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
    // engine.start() performs async cold-boot reconciliation; wait for it before
    // stopping so the sweep timer, MCP HTTP server and driver subscription cannot outlive the plugin.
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
          logger.info("mcp", "closed", "MCP HTTP server closed");
        }
        mcpStatus = { state: "disabled", address: null };
      })
      .then(() => engine.stop())
      .catch((error: unknown) => {
        warn("engine stop failed", error);
      })
      .finally(() => {
        driver.dispose();
        void logger.close();
      });
  };
}
