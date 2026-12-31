import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  assertIsolatedHome,
  buildSeededActiveRun,
  buildSeededBriefRun,
  buildSeededClosedRun,
  buildSeededL1Run,
  buildSeededLogs,
  buildSeededWorkspaceTeamConfig,
  patchPaseoWorkspaceMetadata,
  seedLogicalTeams,
  seedLogsToFile,
  seedRunToStore,
  seedWorkspaceTeamsCache,
  type SeededWorkspaceTeamConfig,
} from "./seeder";

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOBILE_WEB_DIR = path.resolve(HERE, "..");
const REPO_ROOT = path.resolve(MOBILE_WEB_DIR, "..", "..");
const PLUGIN_DIR = path.join(REPO_ROOT, "packages", "paseo-plugin");
const MAX_BUFFER = 16 * 1024 * 1024;

type SeedRouteTarget = { provider: string; model: string };

type PluginRpcClient = {
  connect(): Promise<void>;
  invokePluginRpc(
    pluginId: string,
    method: string,
    input: Record<string, unknown>,
  ): Promise<unknown>;
  close?(): Promise<void> | void;
};

async function withPluginRpcClient<T>(
  home: string,
  fn: (client: PluginRpcClient) => Promise<T>,
): Promise<T> {
  const packages = await readdir(path.join(REPO_ROOT, "node_modules", ".pnpm"));
  const clientPackage = packages.find((name) => name.startsWith("@getpaseo+client@"));
  if (!clientPackage) throw new Error("Cannot locate @getpaseo/client for the isolated catalog probe");
  const modulePath = path.join(
    REPO_ROOT,
    "node_modules",
    ".pnpm",
    clientPackage,
    "node_modules",
    "@getpaseo",
    "client",
    "dist",
    "node",
    "index.js",
  );
  const { createHostClient } = (await import(pathToFileURL(modulePath).href)) as {
    createHostClient(
      endpoint: string,
      options: Record<string, unknown>,
    ): PluginRpcClient;
  };
  const pid = JSON.parse(await readFile(path.join(home, "paseo.pid"), "utf8")) as {
    ownerEndpoint?: string;
    listen?: string;
  };
  const endpoint = pid.ownerEndpoint ? `unix://${pid.ownerEndpoint}` : pid.listen;
  if (!endpoint) throw new Error("Isolated Paseo daemon has no RPC endpoint");
  const client = createHostClient(endpoint, {
    clientId: (await readFile(path.join(home, "cli-client-id"), "utf8")).trim(),
    clientType: "cli",
    connectTimeoutMs: 10_000,
    reconnect: { enabled: false },
  });
  try {
    await client.connect();
    return await fn(client);
  } finally {
    await client.close?.();
  }
}

async function readSeedRouteTarget(home: string): Promise<SeedRouteTarget> {
  return await withPluginRpcClient(home, async (client) => {
    const catalog = (await client.invokePluginRpc("baton", "orch.catalog", { refresh: true })) as {
      providers?: Array<{
        hostId: string;
        provider: string;
        ready: boolean;
        models?: Array<{ id: string }>;
        capabilities?: { supportsReasoningEffort?: boolean };
      }>;
    };
    const providers = catalog.providers ?? [];
    console.log("[seed isolated provider catalog]", JSON.stringify(providers));
    const ready = providers.find(
      (entry) =>
        entry.hostId === "local" &&
        entry.provider === "cost-saver-e2e" &&
        entry.ready &&
        entry.capabilities?.supportsReasoningEffort !== false &&
        (entry.models?.length ?? 0) > 0,
    );
    const model = ready?.models?.find((entry) => entry.id === "e2e-quality")?.id;
    if (!ready || !model) {
      throw new Error("The cost-saver-e2e provider is not ready with its configured quality model");
    }
    return { provider: ready.provider, model };
  });
}

export type Workspace = {
  workspaceId: string;
  serverId: string;
  title: string;
  repoPath: string;
  origin: string;
};

export type SeededMatrix = {
  activeWorkspace: Workspace;
  briefWorkspace: Workspace;
  l1Workspace: Workspace;
  wizardWorkspace: Workspace;
  activeRunId: string;
  briefRunId: string;
  l1RunId: string;
  closedRunId: string;
  wizardClosedRunId: string;
  teamConfigs: Record<string, SeededWorkspaceTeamConfig>;
};

export type Daemon = {
  home: string;
  origin: string;
  serverId: string;
  logPath: string;
  createWorkspace(title?: string): Promise<Workspace>;
  seedMatrix(): Promise<SeededMatrix>;
  restoreSeededTeams(matrix: SeededMatrix): Promise<void>;
  restart(): Promise<void>;
  stop(): Promise<void>;
};

function resolvePaseoBin(): string {
  const explicit = process.env.PASEO_BIN?.trim();
  if (explicit) return explicit;

  const candidates = [
    "/opt/Paseo/resources/bin/paseo",
    path.join(process.env.HOME ?? "", ".local", "bin", "paseo"),
    "/Applications/Paseo.app/Contents/Resources/bin/paseo",
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return "paseo";
}

function createIsolatedEnv(home: string): NodeJS.ProcessEnv {
  assertIsolatedHome(home);
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith("PASEO_") &&
        !key.startsWith("XDG_") &&
        !key.startsWith("BATON_") &&
        !key.startsWith("ORCH_"),
    ),
  );
  const configDir = path.join(home, ".config", "baton");
  return {
    ...inherited,
    HOME: home,
    USERPROFILE: home,
    PASEO_HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    CI: "true",
    NODE_ENV: "development",
    PASEO_NODE_ENV: "development",
    GIT_AUTHOR_NAME: "Baton L1 Test",
    GIT_AUTHOR_EMAIL: "baton-l1@example.invalid",
    GIT_COMMITTER_NAME: "Baton L1 Test",
    GIT_COMMITTER_EMAIL: "baton-l1@example.invalid",
    BATON_CONFIG_DIR: configDir,
    ORCH_CONFIG_DIR: configDir,
    ORCH_RUNS_DIR: path.join(configDir, "runs"),
    ORCH_LOG_DIR: path.join(configDir, "logs"),
    ORCH_REPO_ROOT: path.join(home, "workspace"),
  };
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Could not allocate a loopback port"));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

async function runPaseo(
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 30_000,
): Promise<{ stdout: string; stderr: string }> {
  const bin = resolvePaseoBin();
  try {
    return await execFileAsync(bin, args, {
      env,
      timeout: timeoutMs,
      maxBuffer: MAX_BUFFER,
    });
  } catch (error) {
    const failure = error as {
      stdout?: string;
      stderr?: string;
      message?: string;
      code?: string | number;
    };
    throw new Error(
      [
        `Paseo CLI failed: ${bin} ${args.join(" ")}`,
        `code: ${String(failure.code ?? "unknown")}`,
        `stdout:\n${failure.stdout ?? ""}`,
        `stderr:\n${failure.stderr ?? ""}`,
        `message: ${failure.message ?? ""}`,
      ].join("\n"),
    );
  }
}

async function readStatus(origin: string): Promise<{ serverId: string }> {
  const deadline = Date.now() + 20_000;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${origin}/api/status`);
      if (response.ok) {
        const body = (await response.json()) as { serverId?: unknown };
        if (typeof body.serverId === "string" && body.serverId.length > 0) {
          return { serverId: body.serverId };
        }
        lastError = `status response had no serverId: ${JSON.stringify(body)}`;
      } else {
        lastError = `HTTP ${response.status}`;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Paseo daemon did not become ready at ${origin}: ${lastError}`);
}

/**
 * Bounded readiness poll confirming the stopped daemon's HTTP endpoint no longer
 * accepts connections before patching files on disk or restarting.
 */
async function waitForDaemonStopped(
  origin: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${origin}/api/status`, {
        signal: AbortSignal.timeout(1_000),
      });
      await response.body?.cancel().catch(() => undefined);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Paseo daemon at ${origin} did not stop within ${timeoutMs}ms`);
}

/**
 * Starts a disposable Paseo daemon using an isolated HOME and loopback port.
 * The default user daemon (port 6767) and real `$HOME` state are never touched.
 */
export async function startDaemon(): Promise<Daemon> {
  const home = await mkdtemp(path.join(os.tmpdir(), "baton-l1-"));
  assertIsolatedHome(home);
  const port = await getFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const logPath = path.join(home, "daemon.log");
  const env = createIsolatedEnv(home);
  let daemonStarted = false;

  try {
    await mkdir(path.join(home, ".config", "baton", "runs"), { recursive: true });
    await mkdir(path.join(home, ".config", "baton", "logs"), { recursive: true });
    await mkdir(path.join(home, ".local", "share"), { recursive: true });
    await mkdir(path.join(home, "workspace"), { recursive: true });
    await writeFile(
      path.join(home, "config.json"),
      `${JSON.stringify(
        {
          version: 1,
          daemon: {
            listen: `127.0.0.1:${port}`,
            relay: { enabled: false },
          },
          agents: {
            providers: {
              "cost-saver-e2e": {
                extends: "claude",
                label: "Cost Saver E2E",
                enabled: true,
                // Paseo E2E pattern: replacement models skip discovery, while
                // process.execPath only satisfies availability probing.
                command: [process.execPath],
                models: ["e2e-quality", "e2e-fast"].map((id, index) => ({
                  id,
                  label: index === 0 ? "E2E Quality" : "E2E Fast",
                  isDefault: index === 0,
                  thinkingOptions: [
                    { id: "high", label: "High", isDefault: true },
                    { id: "minimal", label: "Minimal" },
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    { id: "xhigh", label: "XHigh" },
                    { id: "max", label: "Max" },
                  ],
                })),
              },
            },
          },
          features: {
            webUi: { enabled: true },
            dictation: { enabled: false },
            voiceMode: { enabled: false },
          },
          pluginsEnabled: true,
          plugins: {},
        },
        null,
        2,
      )}\n`,
    );

    await runPaseo(
      ["daemon", "start", "--home", home, "--timeout", "30", "--json"],
      env,
      45_000,
    );
    daemonStarted = true;

    const status = await readStatus(origin);
    await runPaseo(
      ["plugin", "install", "--home", home, "--json", PLUGIN_DIR],
      env,
      45_000,
    );

    const serverId = status.serverId;
    let workspaceCounter = 0;
    let stopped = false;

    const createWorkspace = async (title?: string): Promise<Workspace> => {
      workspaceCounter += 1;
      const workspaceTitle = title ?? `L1 Workspace ${workspaceCounter}`;
      const slug = `ws-${workspaceCounter}-${Date.now().toString(36)}`;
      const repoPath = path.join(home, "workspace", slug);
      await mkdir(repoPath, { recursive: true });
      await writeFile(path.join(repoPath, "README.md"), `# ${workspaceTitle}\n`);
      await execFileAsync("git", ["init", "-q", "-b", "main", repoPath], { env });
      await execFileAsync("git", ["-C", repoPath, "add", "."], { env });
      await execFileAsync(
        "git",
        ["-C", repoPath, "commit", "-q", "-m", "init"],
        { env },
      );

      const result = await runPaseo(
        [
          "workspace",
          "create",
          "--home",
          home,
          "--isolation",
          "local",
          "--path",
          repoPath,
          "--title",
          workspaceTitle,
          "--json",
        ],
        env,
        30_000,
      );
      const parsed = JSON.parse(result.stdout.trim()) as {
        workspaceId?: string;
        id?: string;
      };
      const workspaceId = parsed.workspaceId ?? parsed.id;
      if (!workspaceId) {
        throw new Error(
          `paseo workspace create returned no workspaceId: ${result.stdout}`,
        );
      }
      return {
        workspaceId,
        serverId,
        title: workspaceTitle,
        repoPath,
        origin,
      };
    };

    const restart = async (): Promise<void> => {
      await runPaseo(["daemon", "stop", "--home", home], env, 15_000).catch(
        () => undefined,
      );
      await waitForDaemonStopped(origin);
      await runPaseo(
        ["daemon", "start", "--home", home, "--timeout", "30", "--json"],
        env,
        45_000,
      );
      await readStatus(origin);
    };

    const seedMatrix = async (): Promise<SeededMatrix> => {
      assertIsolatedHome(home);
      const routeTarget = await readSeedRouteTarget(home);
      const activeWorkspace = await createWorkspace("Seeded Active L3");
      const briefWorkspace = await createWorkspace("Seeded Brief L3");
      const l1Workspace = await createWorkspace("Seeded Active L1");
      const wizardWorkspace = await createWorkspace("Seeded Wizard Team");

      const now = Date.now();
      const activeConfig = buildSeededWorkspaceTeamConfig({
        id: "standard-team-active-seeded",
        defaultMode: "contract",
        defaultGate: "brief-confirm",
        provider: routeTarget.provider,
        model: routeTarget.model,
        now,
      });
      const briefConfig = buildSeededWorkspaceTeamConfig({
        id: "standard-team-brief-seeded",
        defaultMode: "contract",
        defaultGate: "brief-confirm",
        provider: routeTarget.provider,
        model: routeTarget.model,
        now,
      });
      const l1Config = buildSeededWorkspaceTeamConfig({
        id: "standard-team-l1-seeded",
        defaultMode: "delegation",
        defaultGate: "auto",
        provider: routeTarget.provider,
        model: routeTarget.model,
        now,
      });
      // A named clone, not another built-in default, plus a non-default mode
      // proves Paseo loaded orchestrator.teamConfig end-to-end.
      const wizardConfig = buildSeededWorkspaceTeamConfig({
        id: "standard-team-wizard-seeded",
        baseTemplate: "standard-team-wizard-seeded",
        defaultMode: "team",
        defaultGate: "brief-confirm",
        provider: routeTarget.provider,
        model: routeTarget.model,
        now,
      });
      const teamConfigs: Record<string, SeededWorkspaceTeamConfig> = {
        [activeWorkspace.workspaceId]: activeConfig,
        [briefWorkspace.workspaceId]: briefConfig,
        [l1Workspace.workspaceId]: l1Config,
        [wizardWorkspace.workspaceId]: wizardConfig,
      };

      const activeRun = buildSeededActiveRun({
        runId: "run-seeded-active",
        workspaceId: activeWorkspace.workspaceId,
        repoRoot: activeWorkspace.repoPath,
        now,
      });
      const closedRun = buildSeededClosedRun({
        runId: "run-seeded-closed",
        workspaceId: activeWorkspace.workspaceId,
        repoRoot: activeWorkspace.repoPath,
        now,
      });
      const wizardClosedRun = buildSeededClosedRun({
        runId: "run-seeded-wizard-closed",
        workspaceId: wizardWorkspace.workspaceId,
        repoRoot: wizardWorkspace.repoPath,
        teamName: "standard-team-wizard-seeded",
        now,
      });
      const briefRun = buildSeededBriefRun({
        runId: "run-seeded-brief",
        workspaceId: briefWorkspace.workspaceId,
        repoRoot: briefWorkspace.repoPath,
        now,
      });
      const l1Run = buildSeededL1Run({
        runId: "run-seeded-l1",
        workspaceId: l1Workspace.workspaceId,
        repoRoot: l1Workspace.repoPath,
        now,
      });
      const logs = buildSeededLogs({
        runId: activeRun.runId,
        taskId: "task-failed",
        now,
      });

      // Stop daemon and confirm its HTTP endpoint is down before patching
      // authoritative workspace metadata so Paseo reloads `orchestrator.teamConfig`.
      await runPaseo(["daemon", "stop", "--home", home], env, 15_000);
      await waitForDaemonStopped(origin);
      await patchPaseoWorkspaceMetadata(home, teamConfigs);
      await seedWorkspaceTeamsCache(home, teamConfigs);
      await seedLogicalTeams(home, [activeConfig.topology, wizardConfig.topology]);
      await seedRunToStore(home, activeRun);
      await seedRunToStore(home, closedRun);
      await seedRunToStore(home, wizardClosedRun);
      await seedRunToStore(home, briefRun);
      await seedRunToStore(home, l1Run);
      await seedLogsToFile(home, logs);

      await runPaseo(
        ["daemon", "start", "--home", home, "--timeout", "30", "--json"],
        env,
        45_000,
      );
      await readStatus(origin);

      return {
        activeWorkspace,
        briefWorkspace,
        l1Workspace,
        wizardWorkspace,
        activeRunId: activeRun.runId,
        briefRunId: briefRun.runId,
        l1RunId: l1Run.runId,
        closedRunId: closedRun.runId,
        wizardClosedRunId: wizardClosedRun.runId,
        teamConfigs,
      };
    };

    const restoreSeededTeams = async (matrix: SeededMatrix): Promise<void> => {
      const activeConfig = matrix.teamConfigs[matrix.activeWorkspace.workspaceId];
      const wizardConfig = matrix.teamConfigs[matrix.wizardWorkspace.workspaceId];
      if (!activeConfig || !wizardConfig) {
        throw new Error("SeededMatrix is missing active/wizard team configs");
      }
      await withPluginRpcClient(home, async (client) => {
        const current = (await client.invokePluginRpc("baton", "orch.teams.read", {})) as {
          revision?: string;
        };
        await client.invokePluginRpc("baton", "orch.teams.save", {
          teams: [activeConfig.topology, wizardConfig.topology],
          ...(current.revision ? { revision: current.revision } : {}),
        });
      });
    };

    const daemon: Daemon = {
      home,
      origin,
      serverId,
      logPath,
      createWorkspace,
      seedMatrix,
      restoreSeededTeams,
      restart,
      async stop(): Promise<void> {
        if (stopped) return;
        stopped = true;
        assertIsolatedHome(home);
        await runPaseo(
          ["daemon", "stop", "--home", home],
          env,
          15_000,
        ).catch((error) => {
          console.warn(
            `[mobile-web e2e] daemon stop failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
        await rm(home, { recursive: true, force: true }).catch(() => undefined);
      },
    };
    return daemon;
  } catch (error) {
    if (daemonStarted) {
      await runPaseo(["daemon", "stop", "--home", home], env, 15_000).catch(
        () => undefined,
      );
    }
    assertIsolatedHome(home);
    await rm(home, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
