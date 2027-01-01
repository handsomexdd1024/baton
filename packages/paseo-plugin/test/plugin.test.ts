import { execFile as execFileCb } from "node:child_process";
import { promises as fs, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  ScrollView: "ScrollView",
  Pressable: "Pressable",
  TouchableOpacity: "TouchableOpacity",
  TextInput: "TextInput",
  ActivityIndicator: "ActivityIndicator",
  StyleSheet: { create: <T,>(styles: T): T => styles },
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  ComposerPill: "ComposerPill",
  SidebarItem: "SidebarItem",
  ScreenContainer: "ScreenContainer",
  PanelContainer: "PanelContainer",
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: undefined, isLoading: false, error: null, refetch: async () => undefined }),
  useMutation: () => ({ mutate: () => undefined, mutateAsync: async () => undefined, isPending: false }),
  useQueryClient: () => ({ invalidateQueries: async () => undefined }),
}));

import {
  FsStore,
  addTasksToRun,
  submitRunBrief,
} from "@baton/core";
import { GitExec, KernelVerifier, MergeQueue, WorktreeManager } from "@baton/isolation";
import {
  CAPTAIN_TOOL_METADATA as PROTOCOL_CAPTAIN_TOOL_METADATA,
  CAPTAIN_TOOL_NAMES,
  CAPTAIN_TOOL_SCHEMAS,
  MEMBER_TOOL_METADATA as PROTOCOL_MEMBER_TOOL_METADATA,
  MEMBER_TOOL_NAMES,
  MEMBER_TOOL_SCHEMAS,
  OrchEventSchema,
  type AgentRef,
  type OrchEvent,
  type WorkspaceTeamConfig,
} from "@baton/protocol";
import {
  McpServerTransport,
  MockHostDriver,
  OrchestratorEngine,
  ToolRouter,
  type ProviderCatalogEntry,
} from "@baton/server";
import contributeServer from "../index.server.js";
import contributeClient, {
  HEADER_TOGGLE_BUTTON_ID,
  ORCHESTRATOR_PANEL_ID,
} from "../index.client.js";
import {
  ORCH_INBOX_KIND,
  ORCH_INBOX_VERSION,
} from "../client/inbox/parseInbox.js";
import {
  canOpenInboxBoard,
  canOpenInboxRun,
  clearInboxNavigator,
  hasInboxNavigator,
  openInboxBoard,
  openInboxRun,
} from "../client/inbox/runtime.js";
import { inboxRenderDataSchema } from "../client/inbox/schema.js";
import { buildSessionBindingNote, registerOrchestratorHooks } from "../server/hooks.js";
import { extractQuestionAnswerText, PaseoHostDriver } from "../server/paseo-driver.js";
import {
  capturing,
  capturingServer,
  clearLivePaseo,
  clearServerPaseo,
  hasLivePaseo,
  livePaseo,
  onLivePaseo,
  tryLivePaseo,
} from "../server/live-paseo.js";
import { registerOrchestratorRpcHandlers } from "../server/rpc-handlers.js";
import {
  CAPTAIN_TOOL_METADATA,
  MEMBER_TOOL_METADATA,
  createCaptainAgentTools,
  createMemberAgentTools,
  toFlatAgentToolInputSchema,
} from "../server/tools.js";
import { createWorkspaceTeamStore } from "../server/workspace-teams.js";
import {
  ORCH_RPCS,
  ORCH_SUBSCRIPTIONS,
  OrchRunControlInputSchema,
  orchCaptainCreateRpc,
  orchCatalogRpc,
  orchNoteReadRpc,
  orchRunControlRpc,
  orchRunDetailRpc,
  orchRunEventsSubscription,
  orchRunsListRpc,
  RunSummarySchema,
  orchTeamsAssistRpc,
  orchTeamsAssistStatusRpc,
  orchTeamsReadRpc,
  orchTeamsRenameRpc,
  orchTeamsSaveRpc,
  orchWakeRpc,
  orchWorkspaceTeamReadRpc,
  orchWorkspaceTeamSaveRpc,
} from "../shared/rpc.js";
import {
  DEFAULT_LOGICAL_TEAMS,
  TeamsSettingsSchema,
  WORKSPACE_TEAM_METADATA_KEY,
} from "../shared/settings.js";
import { makeTaskInput, makeTopology } from "../../core/test/fixtures.js";

const execFile = promisify(execFileCb);

async function createTempRepo(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const runGit = async (args: string[]) => {
    await execFile("git", args, {
      cwd: dir,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    });
  };
  await runGit(["init", "-b", "main"]);
  await runGit(["config", "user.name", "Test"]);
  await runGit(["config", "user.email", "test@orchestrator.local"]);
  await runGit(["config", "commit.gpgsign", "false"]);
  await fs.writeFile(path.join(dir, "README.md"), "# test\n", "utf8");
  await runGit(["add", "-A"]);
  await runGit(["commit", "-m", "init"]);
  return dir;
}

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (entry === "node_modules" || entry === "dist" || entry === "test") continue;
      out.push(...collectSourceFiles(full));
    } else if (/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

function createFakePaseoApi() {
  return {
    agents: {
      ref: (id: string) => ({ id, current: () => null }),
      subscribe: () => () => undefined,
      list: async () => [],
    },
    hosts: { list: async () => [] },
  };
}

function createMockServerContext() {
  const settings = new Map<string, { def: { id: string; scope: string; version: number }; read: () => Promise<unknown> }>();
  const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const hooks = new Map<string, Array<(payload: unknown, ctx: unknown) => unknown>>();
  const onHandlers = new Map<string, Array<(payload: unknown, ctx: unknown) => unknown>>();
  const disposed: string[] = [];
  const paseo = createFakePaseoApi();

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
      return () => {
        disposed.push(`handler:${def.name}`);
      };
    },
    addHook(name: string, fn: (payload: unknown, ctx: unknown) => unknown) {
      const list = hooks.get(name) ?? [];
      list.push(fn);
      hooks.set(name, list);
      return () => {
        disposed.push(`hook:${name}`);
      };
    },
    on(name: string, fn: (payload: unknown, ctx: unknown) => unknown) {
      const list = onHandlers.get(name) ?? [];
      list.push(fn);
      onHandlers.set(name, list);
      return () => {
        disposed.push(`on:${name}`);
      };
    },
  };

  return { server, settings, handlers, hooks, onHandlers, disposed, paseo };
}

function createMockClientContext(
  options: { timeline?: boolean; navigation?: boolean } = {},
) {
  const timelineEnabled = options.timeline !== false;
  const navigationEnabled = options.navigation !== false;
  const screens: string[] = [];
  const panels: string[] = [];
  const sidebar: string[] = [];
  const pills: string[] = [];
  const composerItems: string[] = [];
  const commands: string[] = [];
  const timelineTransformers: Array<{
    id: string;
    query: { itemType: string };
    transform: (input: { item: unknown; phase: "streaming" | "complete" }) => unknown;
  }> = [];
  const timelineRenderers: Array<{
    kind: string;
    version: number;
    schema: { parse: (value: unknown) => unknown };
    Component: unknown;
  }> = [];
  const openScreenCalls: Array<{
    screenId: string;
    params?: Record<string, string>;
  }> = [];
  const workspacePanelOpens: Array<{
    workspaceId: string;
    target: { panelId: string; params?: Record<string, string> };
    options?: unknown;
  }> = [];
  const rpcCalls: Array<{ contract: { name: string }; input: unknown }> = [];
  const disposed: string[] = [];
  const reg = (bucket: string[], label: string) => (def: { id: string }) => {
    bucket.push(def.id);
    return () => {
      disposed.push(`${label}:${def.id}`);
    };
  };
  const headerButtons: Array<{ id: string; workspaceId: string; icon?: string }> = [];
  let workspaceListener: ((update: unknown) => void) | null = null;
  let workspaceUnsubscribed = false;
  const client: Record<string, unknown> = {
    addScreen: reg(screens, "screen"),
    addWorkspacePanel: reg(panels, "panel"),
    addSidebarHeaderItem: reg(sidebar, "sidebar"),
    addComposerPillItem: reg(pills, "pill"),
    addComposerItem: reg(composerItems, "composer"),
    addCommandCenterItem: reg(commands, "command"),
    addHeaderButton: (def: { id: string; workspaceId: string; button?: { icon?: string } }) => {
      headerButtons.push({ id: def.id, workspaceId: def.workspaceId, icon: def.button?.icon });
      return {
        update: () => undefined,
        remove: () => {
          disposed.push(`header:${def.id}:${def.workspaceId}`);
        },
      };
    },
    paseo: {
      workspaces: {
        list: async () => ({
          requestId: "req-mock",
          entries: [{ id: "ws-init", archivingAt: null }],
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        subscribe: (handler: (update: unknown) => void) => {
          workspaceListener = handler;
          return () => {
            workspaceUnsubscribed = true;
          };
        },
      },
    },
  };
  if (timelineEnabled) {
    client.addTimelineTransformer = (
      contribution: (typeof timelineTransformers)[number],
    ) => {
      timelineTransformers.push(contribution);
      return () => {
        disposed.push(`timeline:${contribution.id}`);
      };
    };
    client.addTimelineRenderer = (contribution: {
      kind: string;
      version: number;
      schema: { parse: (value: unknown) => unknown };
      Component: unknown;
    }) => {
      timelineRenderers.push(contribution);
      return () => {
        disposed.push(`renderer:${contribution.kind}:${contribution.version}`);
      };
    };
  }
  if (navigationEnabled) {
    client.openScreen = (input: {
      screenId: string;
      params?: Record<string, string>;
    }) => {
      openScreenCalls.push(input);
    };
    client.workspaceLayout = (workspaceId: string) => ({
      open: (
        target: { panelId: string; params?: Record<string, string> },
        opts?: unknown,
      ) => {
        workspacePanelOpens.push({ workspaceId, target, options: opts });
      },
    });
    client.rpc = (contract: { name: string }, input: unknown) => {
      rpcCalls.push({ contract, input });
      if (contract?.name === orchRunDetailRpc.name) {
        return Promise.resolve({
          run: { captainRef: { workspaceId: "ws-inbox" } },
        });
      }
      return Promise.resolve({});
    };
  }
  return {
    client,
    screens,
    panels,
    sidebar,
    pills,
    composerItems,
    commands,
    headerButtons,
    emitWorkspaceUpdate: (update: unknown) => workspaceListener?.(update),
    isWorkspaceUnsubscribed: () => workspaceUnsubscribed,
    timelineTransformers,
    timelineRenderers,
    openScreenCalls,
    workspacePanelOpens,
    rpcCalls,
    disposed,
  };
}

describe("Paseo plugin bridge, hooks, RPCs, manifest & boundary audits", () => {
  const tempDirs: string[] = [];
  const origEnv = process.env.ORCH_REPO_ROOT;
  const origConfigEnv = process.env.BATON_CONFIG_DIR;
  const origLogDirEnv = process.env.ORCH_LOG_DIR;

  afterEach(async () => {
    if (origEnv === undefined) delete process.env.ORCH_REPO_ROOT;
    else process.env.ORCH_REPO_ROOT = origEnv;
    if (origConfigEnv === undefined) delete process.env.BATON_CONFIG_DIR;
    else process.env.BATON_CONFIG_DIR = origConfigEnv;
    if (origLogDirEnv === undefined) delete process.env.ORCH_LOG_DIR;
    else process.env.ORCH_LOG_DIR = origLogDirEnv;
    clearInboxNavigator();
    clearLivePaseo();
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("registers 2 settings, all 20 RPCs + 1 subscription, and 6 hooks via index.server.ts", async () => {
    const repoRoot = await createTempRepo("dpo-v3-plugin-");
    tempDirs.push(repoRoot);
    process.env.ORCH_REPO_ROOT = repoRoot;
    process.env.BATON_CONFIG_DIR = path.join(repoRoot, ".dpo-test-config");
    process.env.ORCH_LOG_DIR = path.join(repoRoot, ".dpo-test-logs");

    const mock = createMockServerContext();
    const cleanup = contributeServer(mock.server as never);

    // 2 settings documents
    expect([...mock.settings.keys()].sort()).toEqual(["mcp", "teams"]);

    // Flat registry: 21 RPCs (flat teams + workspace-team + global logs + skills discovery; no routes/profile RPCs) + 1 subscription
    const expectedHandlers = [
      ...Object.keys(ORCH_RPCS),
      ...Object.keys(ORCH_SUBSCRIPTIONS),
    ].sort();
    expect(Object.keys(ORCH_RPCS)).toHaveLength(21);
    expect(Object.keys(ORCH_SUBSCRIPTIONS)).toHaveLength(1);
    expect([...mock.handlers.keys()].sort()).toEqual(expectedHandlers);
    for (const name of [...Object.keys(ORCH_RPCS), ...Object.keys(ORCH_SUBSCRIPTIONS)]) {
      // Paseo rejects plugin RPC/subscription names with uppercase letters.
      expect(name).toMatch(/^[a-z][a-z0-9._-]*$/);
    }

    // 6 hook names across the 5 hook groups
    expect([...mock.hooks.keys()].sort()).toEqual([
      "agent.archive.after",
      "agent.close.after",
      "agent.open.before",
      "agent.permission.before",
      "agent.turn.after",
      "workspace.archive.before",
    ]);

    // Invoke orch.wake with mock Paseo context
    const wake = (await mock.handlers.get(orchWakeRpc.name)!(
      {},
      { paseo: mock.paseo },
    )) as { ok: boolean; bootId: string; activeRunIds: string[] };
    expect(wake.ok).toBe(true);
    expect(typeof wake.bootId).toBe("string");

    // Cleanup disposes registered hooks cleanly without throwing
    cleanup();
    expect(mock.disposed.some((d) => d.startsWith("hook:"))).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
  });

  it("refreshes and returns per-model thinking options through orch.catalog", async () => {
    const driver = new MockHostDriver({
      providers: [{
        hostId: "local",
        provider: "anthropic",
        ready: true,
        models: [
          { id: "claude-sonnet-4", label: "Claude Sonnet 4", thinkingOptions: [{ id: "low" }, { id: "high" }] },
          { id: "claude-haiku-4", label: "Claude Haiku 4", thinkingOptions: [] },
        ],
        capabilities: {
          supportsReasoningEffort: true,
          supportsToolPolicies: true,
          supportsMcpServers: true,
          supportsAppendSystemPrompt: true,
        },
      }],
    });
    const engine = Object.create(null) as OrchestratorEngine;
    Object.assign(engine, { deps: { driver } });
    const mock = createMockServerContext();
    const refresh = vi.fn(async () => undefined);
    const paseo = { ...mock.paseo, providers: { refresh } };
    registerOrchestratorRpcHandlers(mock.server as never, { engine });
    const read = (input: { refresh?: boolean }) =>
      mock.handlers.get(orchCatalogRpc.name)!(input, { paseo });
    const catalog = (await read({ refresh: true })) as { providers: ProviderCatalogEntry[] };
    expect(refresh).toHaveBeenCalledOnce();
    expect(catalog.providers[0]?.models.map((model) => model.thinkingOptions?.map((option) => option.id))).toEqual([
      ["low", "high"],
      [],
    ]);
    driver.addProvider({
      ...catalog.providers[0]!,
      models: [{ id: "claude-sonnet-4", label: "Claude Sonnet 4", thinkingOptions: [{ id: "xhigh" }] }],
    });
    const refreshed = (await read({ refresh: true })) as { providers: ProviderCatalogEntry[] };
    expect(refreshed.providers[0]?.models[0]?.thinkingOptions).toEqual([{ id: "xhigh" }]);
  });

  it("preserves every supported thinking option when actually launching a Captain", async () => {
    const driver = new MockHostDriver();
    const engine = Object.create(null) as OrchestratorEngine;
    Object.assign(engine, { deps: { driver } });
    const mock = createMockServerContext();
    const options: Record<string, unknown>[] = [];
    const paseo = {
      ...mock.paseo,
      providers: {
        snapshot: async () => ({
          entries: [{
            provider: "openai",
            enabled: true,
            status: "ready",
            models: [{
              id: "gpt-5",
              label: "GPT-5",
              isSelectable: true,
              thinkingOptions: ["minimal", "low", "medium", "high", "xhigh", "max"].map((id) => ({ id })),
            }],
          }],
        }),
      },
      workspaces: {
        list: async () => ({
          entries: [{ id: "ws-thinking", archivingAt: null, metadata: {} }],
        }),
        ref: () => ({
          agents: {
            create: async (input: Record<string, unknown>) => {
              options.push(input);
              return { id: `captain-${options.length}` };
            },
          },
        }),
      },
    };
    registerOrchestratorRpcHandlers(mock.server as never, { engine });
    const create = mock.handlers.get(orchCaptainCreateRpc.name)!;
    for (const [index, thinking] of ["minimal", "low", "medium", "high", "xhigh", "max"].entries()) {
      await create({ workspaceId: "ws-thinking", thinking }, { paseo });
      expect(options[index]?.config).toMatchObject({ thinkingOptionId: thinking });
    }
  });

  it("extracts exact thinking option ids from the provider snapshot for the catalog", async () => {
    const paseo = {
      providers: {
        snapshot: async () => ({
          entries: [{
            provider: "anthropic",
            enabled: true,
            status: "ready",
            models: [
              {
                id: "claude-sonnet-4",
                label: "Claude Sonnet 4",
                isSelectable: true,
                thinkingOptions: [{ id: "low", label: "低" }, { id: "high", label: "HIGH" }],
              },
              {
                id: "claude-haiku-4",
                label: "Claude Haiku 4",
                isSelectable: true,
              },
              {
                id: "hidden-model",
                label: "Hidden model",
                isSelectable: false,
                thinkingOptions: [{ id: "xhigh" }],
              },
            ],
          }],
        }),
      },
      hosts: { list: async () => ({ self: {}, hosts: [] }) },
    };
    capturing(paseo as unknown as Parameters<typeof capturing>[0]);
    const driver = new PaseoHostDriver({ pollIntervalMs: 0 });
    try {
      const providers = await driver.listProviders("local");
      expect(providers[0]?.models).toEqual([
        {
          id: "claude-sonnet-4",
          label: "Claude Sonnet 4",
          thinkingOptions: [{ id: "low" }, { id: "high" }],
        },
        {
          id: "claude-haiku-4",
          label: "Claude Haiku 4",
        },
      ]);
    } finally {
      driver.dispose();
      clearLivePaseo(paseo as unknown as Parameters<typeof clearLivePaseo>[0]);
    }
  });

  it("orch.teams.rename blocks built-in defaults, validates names, and persists stable keys", async () => {
    const repoRoot = await createTempRepo("dpo-v3-team-rename-");
    tempDirs.push(repoRoot);
    process.env.ORCH_REPO_ROOT = repoRoot;
    process.env.BATON_CONFIG_DIR = path.join(repoRoot, ".dpo-test-config");
    process.env.ORCH_LOG_DIR = path.join(repoRoot, ".dpo-test-logs");
    const mock = createMockServerContext();
    const cleanup = contributeServer(mock.server as never);
    try {
      const call = (name: string, input: unknown) =>
        Promise.resolve().then(() =>
          mock.handlers.get(name)!({ ...(input as object) }, { paseo: mock.paseo }),
        );
      const read = (await call(orchTeamsReadRpc.name, {})) as {
        teams: Array<{ name: string; id?: string }>;
        revision: string | null;
        source: string;
      };
      expect(read.source).toBe("defaults");
      const originalKey = read.teams[0]!.name;
      const otherName = "team-2";
      await expect(
        call(orchTeamsRenameRpc.name, { teamId: originalKey, name: "Renamed Team" }),
      ).rejects.toMatchObject({ code: "ERR_PERMISSION_DENIED" });

      const clonedTeam = { ...read.teams[0]!, name: otherName };
      delete clonedTeam.id;
      const saved = (await call(orchTeamsSaveRpc.name, {
        teams: [...read.teams, clonedTeam],
      })) as {
        revision: string;
      };
      for (const invalidName of ["   ", "a".repeat(65), "bad/name", "__proto__"]) {
        await expect(
          call(orchTeamsRenameRpc.name, {
            teamId: originalKey,
            name: invalidName,
            revision: saved.revision,
          }),
        ).rejects.toMatchObject({ code: "ERR_CONTRACT_VIOLATION" });
      }
      await expect(
        call(orchTeamsRenameRpc.name, {
          teamId: originalKey,
          name: otherName,
          revision: saved.revision,
        }),
      ).rejects.toMatchObject({ code: "ERR_CONFLICT" });
      await expect(
        call(orchTeamsRenameRpc.name, {
          teamId: originalKey,
          name: "Stale Revision",
          revision: "stale-revision",
        }),
      ).rejects.toMatchObject({ code: "ERR_CONFLICT" });

      const renamed = (await call(orchTeamsRenameRpc.name, {
        teamId: originalKey,
        name: "  Renamed Team  ",
        revision: saved.revision,
      })) as {
        teams: Array<{ name: string; id?: string }>;
        revision: string;
        renamed: boolean;
      };
      expect(renamed.renamed).toBe(true);
      expect(renamed.teams[0]!.name).toBe("Renamed Team");
      expect(renamed.teams[0]!.id).toBe(originalKey);

      const noop = (await call(orchTeamsRenameRpc.name, {
        teamId: originalKey,
        name: "Renamed Team",
        revision: renamed.revision,
      })) as { renamed: boolean };
      expect(noop.renamed).toBe(false);

      const reread = (await call(orchTeamsReadRpc.name, {})) as {
        teams: Array<{ name: string; id?: string }>;
      };
      expect(reread.teams[0]!.name).toBe("Renamed Team");
      expect(reread.teams[0]!.id).toBe(originalKey);
      const persisted = JSON.parse(
        await fs.readFile(
          path.join(repoRoot, ".dpo-test-config", "teams.json"),
          "utf8",
        ),
      ) as { teams: Array<{ name: string; id?: string }> };
      expect(Object.keys(persisted)).toEqual(["teams"]);
      expect(persisted.teams[0]!.name).toBe("Renamed Team");
      expect(persisted.teams[0]!.id).toBe(originalKey);
    } finally {
      cleanup();
    }
  });

  it("roundtrips saved flat teams through { teams } teams.json without falling back to defaults", async () => {
    const repoRoot = await createTempRepo("dpo-teams-roundtrip-");
    tempDirs.push(repoRoot);
    const configDir = path.join(repoRoot, ".dpo-test-config");
    process.env.BATON_CONFIG_DIR = configDir;
    const baseTeam = structuredClone(DEFAULT_LOGICAL_TEAMS[0]!);
    const engineerRole = baseTeam.roles.find((role) => role.id === "engineer")!;
    const customTeam = {
      ...baseTeam,
      id: "custom-flat-team",
      name: "Custom Flat Team",
      description: "Checkout template with a custom flat role",
      roles: [
        ...baseTeam.roles,
        {
          ...engineerRole,
          id: "checkout-validator",
          permissions: "write" as const,
          allowBash: true,
          maxConcurrency: 2,
          enabledInModes: ["contract" as const],
          provider: "openai",
          model: "gpt-5",
          thinking: "high" as const,
          whenToUse: "Validates checkout changes after the clone is saved.",
        },
      ],
    };
    const saveMock = createMockServerContext();
    const cleanupSave = contributeServer(saveMock.server as never);
    try {
      const call = (name: string, input: unknown) =>
        Promise.resolve().then(() =>
          saveMock.handlers.get(name)!({ ...(input as object) }, { paseo: saveMock.paseo }),
        );
      const initial = (await call(orchTeamsReadRpc.name, {})) as {
        source: string;
        teams: Array<{ id?: string; name: string }>;
      };
      expect(initial.source).toBe("defaults");
      const saved = (await call(orchTeamsSaveRpc.name, {
        teams: [customTeam],
      })) as { saved: boolean; teams: Array<{ id?: string }> };
      expect(saved.saved).toBe(true);
      expect(saved.teams.map((team) => team.id)).toEqual(["custom-flat-team"]);
    } finally {
      cleanupSave();
    }

    // Verify the exact `{ teams }` file shape used by TeamsFileSchema.
    const persistedRaw = JSON.parse(
      await fs.readFile(path.join(configDir, "teams.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(Array.isArray(persistedRaw)).toBe(false);
    expect(Object.keys(persistedRaw)).toEqual(["teams"]);
    expect(persistedRaw.teams).toEqual([customTeam]);

    // A fresh plugin instance (restart) must load the saved custom template, not defaults.
    const rereadMock = createMockServerContext();
    const cleanupReread = contributeServer(rereadMock.server as never);
    try {
      const reread = (await Promise.resolve().then(() =>
        rereadMock.handlers.get(orchTeamsReadRpc.name)!({}, { paseo: rereadMock.paseo }),
      )) as {
        source: string;
        teams: Array<{ id?: string; name: string; roles: Array<{ id: string; model: string }> }>;
      };
      expect(reread.source).toBe("settings");
      expect(reread.teams).toHaveLength(1);
      expect(reread.teams[0]).toMatchObject({
        id: "custom-flat-team",
        name: "Custom Flat Team",
      });
      const customRole = reread.teams[0]!.roles.find((role) => role.id === "checkout-validator");
      expect(customRole).toMatchObject({
        id: "checkout-validator",
        provider: "openai",
        model: "gpt-5",
        maxConcurrency: 2,
      });
      expect(reread.teams).not.toEqual(DEFAULT_LOGICAL_TEAMS);
    } finally {
      cleanupReread();
    }
  });

  it("host-scoped teams settings ready values use exact { teams } shape without legacy array fallback", async () => {
    const repoRoot = await createTempRepo("dpo-host-settings-shape-");
    tempDirs.push(repoRoot);
    process.env.BATON_CONFIG_DIR = path.join(repoRoot, ".dpo-test-config");
    const customTeam = {
      ...structuredClone(DEFAULT_LOGICAL_TEAMS[0]!),
      id: "host-settings-team",
      name: "Host Settings Team",
    };
    const hostValues = { teams: [customTeam] };
    expect(TeamsSettingsSchema.safeParse(hostValues).success).toBe(true);
    expect(TeamsSettingsSchema.safeParse([customTeam]).success).toBe(false);
    expect(Object.keys(hostValues)).toEqual(["teams"]);

    const mock = createMockServerContext();
    const wrappedServer = {
      ...mock.server,
      registerSettings(def: { id: string; scope: string; version: number }) {
        if (def.id === "teams") {
          const handle = {
            def,
            read: async () => ({
              status: "ready" as const,
              revision: "host-settings-rev-1",
              values: hostValues,
            }),
          };
          mock.settings.set(def.id, handle);
          return handle;
        }
        return mock.server.registerSettings(def);
      },
    };
    const cleanup = contributeServer(wrappedServer as never);
    try {
      const read = (await Promise.resolve().then(() =>
        mock.handlers.get(orchTeamsReadRpc.name)!({}, { paseo: mock.paseo }),
      )) as {
        source: string;
        revision: string;
        teams: Array<{ id?: string; name: string }>;
      };
      expect(read.source).toBe("settings");
      expect(read.teams).toEqual(hostValues.teams);
      expect(read.teams[0]).toMatchObject({
        id: "host-settings-team",
        name: "Host Settings Team",
      });
      expect(read.revision).toBeTruthy();
    } finally {
      cleanup();
    }
  });

  it("verifies hooks: Prefix Cache invariance, turn_finished/provider_error, member.attention, close, archive warnings", async () => {
    const repoRoot = await createTempRepo("dpo-v3-hooks-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver();
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      sweepIntervalMs: 0,
      livenessPolicy: { maxL1Reminders: 2, zeroByteStallMs: 1000, idleGraceMs: 100 },
      loadTeams: async () => ({ "default-dev": makeTopology() }),
    });
    const router = new ToolRouter(engine);
    await engine.start();

    const captainRef: AgentRef = { hostId: "local", workspaceId: "ws-1", agentId: "cap-1" };
    const run = await engine.createRun({
      runId: "run-hook-1",
      repoRoot,
      teamName: "default-dev",
      mode: "contract",
      gate: "risk-gate",
      captainRef,
      // This lifecycle fixture seeds one business task directly rather than exercising an L3 wave.
      testAuthorExempt: true,
    });

    // Seed active task + member + active lease + pending merge entry
    const memberRef: AgentRef = { hostId: "local", workspaceId: "ws-1", agentId: "mem-1" };
    const wt = await worktrees.provisionWorkspace(run.runId, {
      id: "t1",
      grade: "contract",
      kind: "implementation",
      title: "Hook test task",
      objective: "test",
      role: "engineer-1",
      after: [],
      inScope: ["a.ts"],
      outOfScope: [],
      acceptance: ["ok"],
      verifyCommands: [],
      isolation: "worktree",
      maxRepairRounds: 2,
      repairRound: 0,
      contractRevision: 1,
      status: "todo",
      planApprovalRequired: false,
      plan: null,
      activeAttemptId: null,
      leaseEpoch: 0,
      authorAgentRef: null,
      authorRole: null,
      evidence: null,
      verdict: null,
      summary: "",
      failureStreak: 0,
      createdAt: engine.now(),
      updatedAt: engine.now(),
    });

    await store.withRunLock(run.runId, async () => {
      const s = (await store.loadSnapshot(run.runId))!;
      const added = addTasksToRun(
        { ...s, status: "active" },
        [makeTaskInput({ id: "t1", title: "Hook test task", role: "engineer-1" })],
        engine.now(),
      );
      if (!added.ok) throw new Error(added.error.message);
      const t1 = added.value.state.tasks.t1!;
      await engine.persistAndEmit(
        {
          ...added.value.state,
          tasks: {
            ...added.value.state.tasks,
            t1: { ...t1, status: "doing", activeAttemptId: "att-h1", leaseEpoch: 1 },
          },
          leases: {
            "att-h1": {
              attemptId: "att-h1",
              taskId: "t1",
              role: "engineer-1",
              agentRef: memberRef,
              leaseEpoch: 1,
              contractRevision: 1,
              baseCommit: wt.baseCommit,
              worktreePath: wt.worktreePath,
              branchName: wt.branchName,
              status: "active",
              startedAt: engine.now(),
              lastActivityAt: engine.now(),
              remindersSent: 0,
              degradedCapabilities: [],
            },
          },
          members: {
            "engineer-1": {
              role: "engineer-1",
              tier: "dev",
              agentRef: memberRef,
              transportMode: "direct-mcp",
              state: "working",
              activeTaskId: "t1",
              activeAttemptId: "att-h1",
              degradedCapabilities: [],
              pendingDeliveries: [],
              spawnedAt: engine.now(),
              lastSeenAt: engine.now(),
            },
          },
          mergeQueue: [
            {
              id: "mq-1",
              taskId: "t1",
              attemptId: "att-h1",
              branchName: wt.branchName ?? "orch/run-hook-1/t1",
              resultTreeHash: "a".repeat(40),
              status: "queued",
              conflictFiles: [],
              enqueuedAt: engine.now(),
              updatedAt: engine.now(),
            },
          ],
        },
        [],
      );
    });

    const mock = createMockServerContext();
    const hooksHandle = registerOrchestratorHooks(mock.server as never, {
      engine,
      router,
      getCacheEnv: () => ({ PNPM_STORE_DIR: "/shared/pnpm" }),
      resolveMcpEndpoint: async () => ({
        url: "http://127.0.0.1:4310/mcp",
        bearerToken: "tok-test",
        artifactsUrl: "http://127.0.0.1:4310/artifacts/run-hook-1/att-h1",
      }),
    });

    // 1. agent.open.before — captain Prefix Cache invariance & read-only capabilities
    const openHook = mock.hooks.get("agent.open.before")![0]!;
    const caps1 = {
      appendSystemPrompt: true,
      tools: true,
      mcpServers: true,
      disabledTools: ["orch_merge"],
    };
    const reqCap1 = {
      agentId: "cap-a",
      workspaceId: "ws-1",
      provider: "openai",
      cwd: repoRoot,
      reason: "initial",
      purpose: "chat",
      title: "Session A",
      labels: { "orchestrator": "captain" },
      metadata: {},
      capabilities: caps1,
      tools: [],
      env: {},
      mcpServers: {},
    };
    const reqCap2 = {
      ...reqCap1,
      agentId: "cap-b",
      workspaceId: "ws-2",
      title: "Completely Different Session Title",
      metadata: { extra: 42 },
      capabilities: { ...caps1, disabledTools: [] },
    };

    const resCap1 = (await openHook({ request: reqCap1 }, { paseo: mock.paseo })) as {
      appendSystemPrompt: string[];
      tools: Array<{ name: string }>;
    };
    const resCap2 = (await openHook({ request: reqCap2 }, { paseo: mock.paseo })) as {
      appendSystemPrompt: string[];
      tools: Array<{ name: string }>;
    };

    // Static prefix is byte-identical regardless of session metadata/title/agentId
    expect(resCap1.appendSystemPrompt[0]).toBe(resCap2.appendSystemPrompt[0]);
    expect(resCap1.appendSystemPrompt[0]!.length).toBeGreaterThan(20);
    // disabledTools respected & capabilities object not mutated
    expect(resCap1.tools.map((t) => t.name)).not.toContain("orch_merge");
    expect(resCap1.tools).toHaveLength(CAPTAIN_TOOL_NAMES.length - 1);
    expect(resCap2.tools).toHaveLength(CAPTAIN_TOOL_NAMES.length);
    expect(reqCap1.capabilities).toEqual(caps1);

    // Member open gets all 5 member tools + cache env + direct-mcp server config
    const resMem = (await openHook(
      {
        request: {
          agentId: "mem-1",
          workspaceId: "ws-1",
          provider: "byr",
          cwd: wt.worktreePath!,
          reason: "initial",
          purpose: "task",
          title: "Member",
          labels: {
            "orchestrator": "member",
            "orchestrator.run": run.runId,
            "orchestrator.role": "engineer-1",
            "orchestrator.task": "t1",
            "orchestrator.attempt": "att-h1",
          },
          metadata: {},
          capabilities: { appendSystemPrompt: true, tools: true, mcpServers: true, disabledTools: [] },
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: mock.paseo },
    )) as {
      tools: Array<{ name: string }>;
      env: Record<string, string>;
      mcpServers: Record<string, { url: string; headers: Record<string, string> }>;
    };
    expect(resMem.tools.map((t) => t.name).sort()).toEqual([...MEMBER_TOOL_NAMES].sort());
    expect(resMem.env.PNPM_STORE_DIR).toBe("/shared/pnpm");
    expect(resMem.mcpServers["orchestrator"]).toMatchObject({
      url: "http://127.0.0.1:4310/mcp",
      headers: { Authorization: "Bearer tok-test" },
    });

    // 2. workspace.archive.before — returns active-run, unmerged-worktree & pending-merge warnings
    const archiveBefore = mock.hooks.get("workspace.archive.before")![0]!;
    const warnRes = (await archiveBefore(
      { workspace: { cwd: repoRoot } },
      { paseo: mock.paseo },
    )) as { warnings: Array<{ code: string }> };
    const codes = warnRes.warnings.map((w) => w.code);
    expect(codes).toContain("orchestrator-active-run");
    expect(codes).toContain("orchestrator-unmerged-worktree");
    expect(codes).toContain("orchestrator-pending-merge");

    // 3. agent.permission.before — emits typed member.attention event & updates member state
    const seenEvents: OrchEvent[] = [];
    engine.subscribe(run.runId, (ev) => seenEvents.push(ev));
    const permHook = mock.hooks.get("agent.permission.before")![0]!;
    await permHook(
      {
        agent: { id: "mem-1", workspaceId: "ws-1", metadata: {} },
        request: { kind: "tool", name: "bash", title: "Allow rm -rf?" },
      },
      { paseo: mock.paseo },
    );
    const attention = seenEvents.find((e) => e.type === "member.attention");
    expect(attention).toBeDefined();
    expect(() => OrchEventSchema.parse(attention)).not.toThrow();
    expect((await engine.getRun(run.runId))!.members["engineer-1"]?.state).toBe("attention");

    // 4. agent.turn.after — completed triggers L1 reminder while active lease held
    const turnHook = mock.hooks.get("agent.turn.after")![0]!;
    await turnHook(
      {
        agent: { id: "mem-1", workspaceId: "ws-1", metadata: {} },
        outcome: { kind: "completed" },
      },
      { paseo: mock.paseo },
    );
    expect((await engine.getRun(run.runId))!.leases["att-h1"]?.remindersSent).toBe(1);

    // 5. agent.close.after — removes tracked ref, retires member & revokes lease
    const closeHook = mock.hooks.get("agent.close.after")![0]!;
    await closeHook(
      { agent: { id: "mem-1", workspaceId: "ws-1", metadata: {} } },
      { paseo: mock.paseo },
    );
    const afterClose = (await engine.getRun(run.runId))!;
    expect(afterClose.members["engineer-1"]?.state).toBe("retired");
    expect(afterClose.leases["att-h1"]?.status).toBe("revoked");
    expect(hooksHandle.getTrackedAgentRefs().has("mem-1")).toBe(false);

    hooksHandle.dispose();
    await engine.stop();
  });

  it("keeps orch.run.events subscription alive synchronously and cleans up on abort/dispose", async () => {
    const repoRoot = await createTempRepo("dpo-v3-rpc-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver();
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      sweepIntervalMs: 0,
      loadTeams: async () => ({ "default-dev": makeTopology() }),
    });
    await engine.start();

    const mock = createMockServerContext();
    registerOrchestratorRpcHandlers(mock.server as never, {
      engine,
      teamsSettings: mock.server.registerSettings({
        id: "teams",
        scope: "host",
        version: 1,
      }) as never,
    });

    const run = await engine.createRun({
      runId: "run-sub-1",
      repoRoot,
      teamName: "default-dev",
      mode: "contract",
      gate: "risk-gate",
      captainRef: { hostId: "local", workspaceId: "ws", agentId: "cap" },
    });

    // Subscription handler MUST be synchronous and return cleanup fn (NOT a Promise)
    const ac = new AbortController();
    const pushed: OrchEvent[] = [];
    const cleanup = mock.handlers.get(orchRunEventsSubscription.name)!(
      { runId: run.runId },
      {
        paseo: mock.paseo,
        signal: ac.signal,
        push: (ev: OrchEvent) => pushed.push(ev),
      },
    );
    expect(typeof cleanup).toBe("function");

    // Emit event -> pushed live
    const ev1: OrchEvent = {
      seq: 2,
      runId: run.runId,
      at: engine.now(),
      type: "run.mode_changed",
      from: "contract",
      to: "team",
    };
    await engine.persistAndEmit({ ...run, mode: "team", eventSeq: 2 }, [ev1]);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({ seq: 2, type: "run.mode_changed" });

    // Abort stops further delivery
    ac.abort();
    const ev2: OrchEvent = {
      seq: 3,
      runId: run.runId,
      at: engine.now(),
      type: "run.mode_changed",
      from: "team",
      to: "contract",
    };
    await engine.persistAndEmit({ ...run, mode: "contract", eventSeq: 3 }, [ev2]);
    expect(pushed).toHaveLength(1);
    (cleanup as () => void)();

    // Check core RPCs: runs.list, run.detail (commLog + sharedNotes), note.read, resume_captain_wake, teams/routes, run.control
    const listRes = (await mock.handlers.get(orchRunsListRpc.name)!({}, { paseo: mock.paseo })) as {
      runs: Array<{ runId: string }>;
    };
    expect(listRes.runs.map((r) => r.runId)).toEqual([run.runId]);

    // Write a shared note and a comm log entry via store to verify orch.run.detail & orch.note.read
    const noteBody = "# Architecture Decision\nUse single-line captain outbox.";
    const noteBytes = Buffer.byteLength(noteBody, "utf8");
    await engine.deps.store.writeSharedNote(run.runId, "arch-decision", noteBody);
    await engine.deps.store.appendCommLog(run.runId, {
      seq: 1,
      runId: run.runId,
      at: engine.now(),
      direction: "member_to_captain",
      fromRole: "engineer-1",
      toRole: "captain",
      kind: "finding",
      text: "See note:arch-decision",
      taskId: null,
      attemptId: null,
      leaseEpoch: 0,
      refs: ["note:arch-decision"],
      outboxId: null,
      deliveryStatus: "logged",
      deliveredAt: null,
    });
    await engine.deps.store.withRunLock(run.runId, async () => {
      const latest = (await engine.deps.store.loadSnapshot(run.runId))!;
      await engine.persistAndEmit(
        {
          ...latest,
          captainWakePaused: true,
          sharedNotes: {
            "arch-decision": {
              key: "arch-decision",
              title: "Architecture Decision",
              authorRole: "engineer-1",
              updatedByRole: "engineer-1",
              revision: 1,
              bytes: noteBytes,
              createdAt: engine.now(),
              updatedAt: engine.now(),
            },
          },
        },
        [],
      );
    });

    const detailRes = (await mock.handlers.get(orchRunDetailRpc.name)!(
      { runId: run.runId },
      { paseo: mock.paseo },
    )) as {
      run: { runId: string; captainWakePaused: boolean };
      commLog: Array<{ seq: number; kind: string; refs: string[] }>;
      commTruncated: boolean;
      totalComm: number;
      sharedNotes: Array<{ key: string; title: string }>;
    };
    expect(detailRes.run.runId).toBe(run.runId);
    expect(detailRes.run.captainWakePaused).toBe(true);
    expect(detailRes.commLog).toHaveLength(1);
    expect(detailRes.commLog[0]).toMatchObject({ seq: 1, kind: "finding", refs: ["note:arch-decision"] });
    expect(detailRes.commTruncated).toBe(false);
    expect(detailRes.totalComm).toBe(1);
    expect(detailRes.sharedNotes.map((n) => n.key)).toEqual(["arch-decision"]);

    const noteRes = (await mock.handlers.get(orchNoteReadRpc.name)!(
      { runId: run.runId, key: "arch-decision" },
      { paseo: mock.paseo },
    )) as { meta: { key: string; revision: number }; body: string };
    expect(noteRes.meta.key).toBe("arch-decision");
    expect(noteRes.body).toBe(noteBody);

    const resumeWakeRes = (await mock.handlers.get(orchRunControlRpc.name)!(
      { action: "resume_captain_wake", runId: run.runId, reason: "user clicked resume" },
      { paseo: mock.paseo },
    )) as { action: string; run: { captainWakePaused: boolean } };
    expect(resumeWakeRes.action).toBe("resume_captain_wake");
    expect(resumeWakeRes.run.captainWakePaused).toBe(false);

    const teamsRead = (await mock.handlers.get(orchTeamsReadRpc.name)!({}, { paseo: mock.paseo })) as {
      teams: unknown[];
      source: string;
    };
    expect(teamsRead.source).toBe("defaults");
    expect(teamsRead.teams.length).toBe(DEFAULT_LOGICAL_TEAMS.length);

    const savedTeams = (await mock.handlers.get(orchTeamsSaveRpc.name)!(
      { teams: DEFAULT_LOGICAL_TEAMS },
      { paseo: mock.paseo },
    )) as { saved: boolean };
    expect(savedTeams.saved).toBe(true);

    // Subsequent saves succeed directly without requiring a revision token
    const resavedTeams = (await mock.handlers.get(orchTeamsSaveRpc.name)!(
      { teams: DEFAULT_LOGICAL_TEAMS },
      { paseo: mock.paseo },
    )) as { saved: boolean };
    expect(resavedTeams.saved).toBe(true);
    await expect(
      Promise.resolve().then(() =>
        mock.handlers.get(orchTeamsSaveRpc.name)!(
          { teams: DEFAULT_LOGICAL_TEAMS, revision: null },
          { paseo: mock.paseo },
        ),
      ),
    ).rejects.toMatchObject({ code: "ERR_CONFLICT" });

    const legacyModeInput = { action: "set_mode", runId: run.runId, mode: "delegation" };
    expect(OrchRunControlInputSchema.safeParse(legacyModeInput).success).toBe(false);
    await expect(
      Promise.resolve().then(() =>
        mock.handlers.get(orchRunControlRpc.name)!(legacyModeInput, { paseo: mock.paseo }),
      ),
    ).rejects.toMatchObject({ code: "ERR_CONTRACT_VIOLATION" });
    expect((await engine.getRun(run.runId))!.mode).toBe("contract");

    const strategyRes = (await mock.handlers.get(orchRunControlRpc.name)!(
      { action: "set_merge_strategy", runId: run.runId, mergeStrategy: "merge" },
      { paseo: mock.paseo },
    )) as { action: string; run: { mergeStrategy: string } };
    expect(strategyRes.action).toBe("set_merge_strategy");
    expect(strategyRes.run.mergeStrategy).toBe("merge");
    const strategyRun = (await engine.getRun(run.runId))!;
    expect(strategyRun.mergeStrategy).toBe("merge");

    // Verify orch.run.control kickoff confirms awaiting_brief run, wakes Captain, and returns structured { ok: false } on invalid state.
    const briefRun = await engine.createRun({
      repoRoot,
      baseBranch: "main",
      teamName: run.teamName,
      mode: "contract",
      gate: "brief-confirm",
      language: "en",
      captainRef: { hostId: "local", workspaceId: "ws-plugin", agentId: "cap-brief" },
    });
    const briefSubmitted = await engine.deps.store.withRunLock(briefRun.runId, async () => {
      const snap = (await engine.deps.store.loadSnapshot(briefRun.runId))!;
      const next = {
        ...snap,
        status: "awaiting_brief" as const,
        captainWakePaused: true,
        brief: {
          title: "Brief RPC confirm",
          goal: "Verify kickoff RPC",
          acceptance: ["confirmed"],
          estimatedRoles: [],
          risks: [],
          submittedAt: Date.now() - 1_000,
        },
      };
      await engine.persistAndEmit(next, []);
      return next;
    });
    expect(briefSubmitted.status).toBe("awaiting_brief");

    const kickoffRes = (await mock.handlers.get(orchRunControlRpc.name)!(
      { action: "kickoff", runId: briefRun.runId },
      { paseo: mock.paseo },
    )) as { ok: boolean; action: string; run: { status: string; captainWakePaused: boolean; brief?: { confirmedAt?: number } } };
    expect(kickoffRes.ok).toBe(true);
    expect(kickoffRes.action).toBe("kickoff");
    expect(kickoffRes.run.status).toBe("active");
    expect(kickoffRes.run.captainWakePaused).toBe(false);
    expect(kickoffRes.run.brief?.confirmedAt).toBeTypeOf("number");

    const missingKickoffRes = (await mock.handlers.get(orchRunControlRpc.name)!(
      { action: "kickoff", runId: "run-nonexistent" },
      { paseo: mock.paseo },
    )) as { ok: false; action: string; code?: string; message: string; hint?: string };
    expect(missingKickoffRes.ok).toBe(false);
    expect(missingKickoffRes.action).toBe("kickoff");
    expect(missingKickoffRes.message.length).toBeGreaterThan(0);

    // Verify set_gate switches run to auto and releases awaiting_brief gate.
    const setGateRun = await engine.createRun({
      repoRoot,
      baseBranch: "main",
      teamName: run.teamName,
      mode: "team",
      gate: "brief-confirm",
      language: "en",
      captainRef: { hostId: "local", workspaceId: "ws-plugin", agentId: "cap-gate" },
    });
    await engine.deps.store.withRunLock(setGateRun.runId, async () => {
      const snap = (await engine.deps.store.loadSnapshot(setGateRun.runId))!;
      await engine.persistAndEmit(
        {
          ...snap,
          status: "awaiting_brief",
          brief: {
            title: "Switch gate RPC",
            goal: "Switch to auto",
            acceptance: ["auto"],
            estimatedRoles: [],
            risks: [],
            submittedAt: Date.now() - 1_000,
          },
        },
        [],
      );
    });
    const setGateRes = (await mock.handlers.get(orchRunControlRpc.name)!(
      { action: "set_gate", runId: setGateRun.runId, gate: "auto", reason: "ui_test" },
      { paseo: mock.paseo },
    )) as { ok: boolean; action: string; run: { gate: string; status: string } };
    expect(setGateRes.ok).toBe(true);
    expect(setGateRes.action).toBe("set_gate");
    expect(setGateRes.run.gate).toBe("auto");
    expect(setGateRes.run.status).toBe("active");

    // Verify L2 and L3 runs without full review report finalReviewStatus="pending",
    // require force confirmation via orch.run.control(close), and close when force=true.
    for (const mode of ["team", "contract"] as const) {
      const reviewGatedRun = await engine.createRun({
        repoRoot,
        baseBranch: "main",
        teamName: run.teamName,
        mode,
        gate: "auto",
        language: "en",
        captainRef: { hostId: "local", workspaceId: "ws-plugin", agentId: `cap-close-${mode}` },
      });
      await engine.deps.store.withRunLock(reviewGatedRun.runId, async () => {
        const snap = (await engine.deps.store.loadSnapshot(reviewGatedRun.runId))!;
        await engine.persistAndEmit(
          {
            ...snap,
            status: "active",
            tasks: {
              "t-impl": {
                id: "t-impl",
                grade: "contract",
                kind: "implementation",
                title: "Pending final review impl",
                objective: "Edit file",
                role: "engineer",
                isolation: "shared-soft",
                inScope: ["README.md"],
                outOfScope: [],
                acceptance: [],
                verifyCommands: [],
                dependsOn: [],
                status: "done",
                activeAttemptId: null,
                reviewQuorum: 0,
                reviewedTaskId: undefined,
                reviewScope: "task",
                reviewTargetHead: undefined,
                verdict: undefined,
                contractRevision: 1,
                failureStreak: 0,
                repairRound: 0,
                maxRepairRounds: 2,
                planApprovalRequired: false,
                createdAt: Date.now() - 1_000,
                updatedAt: Date.now() - 1_000,
              },
            },
          },
          [],
        );
      });

      const listed = (await mock.handlers.get(orchRunsListRpc.name)!(
        { includeClosed: false },
        { paseo: mock.paseo },
      )) as { runs: Array<{ runId: string; finalReviewStatus?: string }> };
      expect(
        listed.runs.find((item) => item.runId === reviewGatedRun.runId)?.finalReviewStatus,
      ).toBe("pending");

      // Normal completion is blocked when final review has not passed
      const blockedComplete = (await mock.handlers.get(orchRunControlRpc.name)!(
        { action: "complete", runId: reviewGatedRun.runId, reason: "ui_complete_test" },
        { paseo: mock.paseo },
      )) as { ok: boolean; action: string; code?: string };
      expect(blockedComplete.ok).toBe(false);
      expect(blockedComplete.action).toBe("complete");
      expect(blockedComplete.code).toBe("ERR_REVIEW_GATE_PENDING");

      // Human force_close unconditionally bypasses final review gate and unlocks the workspace
      const forcedClose = (await mock.handlers.get(orchRunControlRpc.name)!(
        { action: "force_close", runId: reviewGatedRun.runId, reason: "ui_close_test" },
        { paseo: mock.paseo },
      )) as { ok: boolean; action: string; forced?: boolean; run: { status: string } };
      expect(forcedClose.ok).toBe(true);
      expect(forcedClose.action).toBe("force_close");
      expect(forcedClose.forced).toBe(true);
      expect(forcedClose.run.status).toBe("aborted");
    }

    await engine.stop();
  });

  it("registers client UI surfaces cleanly and validates paseo-plugin.json manifest & static boundaries", async () => {
    // Client entrypoint registration
    const clientMock = createMockClientContext();
    const clientCleanup = contributeClient(clientMock.client as never);
    await new Promise((r) => setTimeout(r, 0));
    expect(clientMock.screens).toEqual(["teams", "runs"]);
    expect(clientMock.panels).toEqual([ORCHESTRATOR_PANEL_ID]);
    expect(clientMock.sidebar).toHaveLength(1);
    expect(clientMock.pills).toEqual(["run-pill"]);
    expect(clientMock.composerItems).toEqual([
      "captain-team",
      "captain-mode",
      "captain-gate",
    ]);
    expect(clientMock.commands).toEqual([
      "open-orchestrator",
      "open-teams",
      "gc-worktrees",
    ]);
    expect(HEADER_TOGGLE_BUTTON_ID).toBe("toggle-orchestrator");
    expect(clientMock.headerButtons).toContainEqual({
      id: HEADER_TOGGLE_BUTTON_ID,
      workspaceId: "ws-init",
      icon: "Cpu",
    });
    clientMock.emitWorkspaceUpdate({
      kind: "upsert",
      workspace: { id: "ws-live", archivingAt: null },
    });
    expect(clientMock.headerButtons).toContainEqual({
      id: HEADER_TOGGLE_BUTTON_ID,
      workspaceId: "ws-live",
      icon: "Cpu",
    });
    expect(clientMock.timelineTransformers).toHaveLength(1);
    expect(clientMock.timelineTransformers[0]!.id).toBe("orch-inbox");
    expect(clientMock.timelineTransformers[0]!.query).toEqual({
      itemType: "user_message",
    });
    expect(clientMock.timelineRenderers).toHaveLength(1);
    expect(clientMock.timelineRenderers[0]!.kind).toBe(ORCH_INBOX_KIND);
    expect(clientMock.timelineRenderers[0]!.version).toBe(ORCH_INBOX_VERSION);
    expect(clientMock.timelineRenderers[0]!.schema).toBe(inboxRenderDataSchema);
    expect(typeof clientMock.timelineRenderers[0]!.Component).toBe("function");
    expect(hasInboxNavigator()).toBe(true);
    const allClientIds = [
      ...clientMock.screens,
      ...clientMock.panels,
      ...clientMock.sidebar,
      ...clientMock.pills,
      ...clientMock.composerItems,
      ...clientMock.commands,
      HEADER_TOGGLE_BUTTON_ID,
      ...clientMock.timelineTransformers.map((entry) => entry.id),
    ];
    for (const id of allClientIds) {
      expect(id).toMatch(/^[a-z0-9][a-z0-9-]*$/);
    }
    clientCleanup();
    expect(clientMock.isWorkspaceUnsubscribed()).toBe(true);
    expect(clientMock.disposed).toContain(`header:${HEADER_TOGGLE_BUTTON_ID}:ws-init`);
    expect(clientMock.disposed).toContain(`header:${HEADER_TOGGLE_BUTTON_ID}:ws-live`);
    // 2 screens + 1 panel + 1 sidebar + 1 pill + 3 composer + 3 commands + 2 timeline + 2 header buttons = 15
    expect(clientMock.disposed).toHaveLength(15);
    expect(clientMock.disposed).toContain("timeline:orch-inbox");
    expect(clientMock.disposed).toContain(
      `renderer:${ORCH_INBOX_KIND}:${ORCH_INBOX_VERSION}`,
    );
    expect(hasInboxNavigator()).toBe(false);

    // Manifest validation against Paseo 0.22.x conventions
    const rootDir = process.cwd();
    const manifestRaw = readFileSync(
      path.join(rootDir, "packages/paseo-plugin/paseo-plugin.json"),
      "utf8",
    );
    const manifest = JSON.parse(manifestRaw) as {
      id: string;
      name: string;
      description: string;
      requirements: { paseo: string };
      translations?: Record<string, { name: string; description: string }>;
    };
    expect(manifest.id).toBe("baton");
    expect(manifest.name).toBe("Baton");
    expect(manifest.description.length).toBeGreaterThan(0);
    expect(manifest.description).not.toMatch(/scoped blackboard/i);
    expect(manifest.requirements.paseo).toMatch(/^>=\s*0\.22\./);
    expect(manifest.translations?.["zh-CN"]?.name).toBe("Baton");
    expect(manifest.translations?.["zh-CN"]?.description.length).toBeGreaterThan(0);
    expect(manifest.translations?.["zh-CN"]?.description).not.toContain("作用域黑板");

    // Static audit: zero execSync / spawnSync / NOT_IMPLEMENTED across production sources
    const scanDirs = [
      path.join(rootDir, "packages/protocol/src"),
      path.join(rootDir, "packages/core/src"),
      path.join(rootDir, "packages/isolation/src"),
      path.join(rootDir, "packages/server/src"),
      path.join(rootDir, "packages/paseo-plugin/client"),
      path.join(rootDir, "packages/paseo-plugin/server"),
      path.join(rootDir, "packages/paseo-plugin/shared"),
    ];
    const forbidden = /\b(execSync|spawnSync|NOT_IMPLEMENTED)\b/;
    const hits: string[] = [];
    for (const dir of scanDirs) {
      for (const file of collectSourceFiles(dir)) {
        const lines = readFileSync(file, "utf8").split("\n");
        lines.forEach((line, idx) => {
          if (forbidden.test(line)) {
            hits.push(`${path.relative(rootDir, file)}:${idx + 1}: ${line.trim()}`);
          }
        });
      }
    }
    expect(hits).toEqual([]);
  });

  it("inbox transformer folds only orchestrator_inbox messages and navigates via host spies", () => {
    const clientMock = createMockClientContext();
    const cleanup = contributeClient(clientMock.client as never);
    const transformer = clientMock.timelineTransformers[0]!;

    const runId = "run-inbox-abcdef";
    const batch = [
      `<orchestrator_inbox batch_id="batch-1" batch_size="2" run_id="${runId}">`,
      "  <kernel_events>",
      `    <event seq="1" kind="blocker" role="captain" taskId="t-1" leaseEpoch="2" refs="note:design,note:spec">Need &lt;review&gt; &amp; fix</event>`,
      "  </kernel_events>",
      '  <progress_summary count="1">',
      `    <item seq="2" kind="plan" role="engineer-1">Working on parser</item>`,
      "  </progress_summary>",
      "  <handling_directive>secret directive body</handling_directive>",
      "</orchestrator_inbox>",
    ].join("\n");

    // Normal user messages are never swallowed.
    expect(
      transformer.transform({
        item: { type: "user_message", text: "hello team" },
        phase: "complete",
      }),
    ).toBeUndefined();
    // Tag appearing mid-text is not recognized.
    expect(
      transformer.transform({
        item: { type: "user_message", text: `prefix ${batch}` },
        phase: "complete",
      }),
    ).toBeUndefined();
    // Non-user items are ignored.
    expect(
      transformer.transform({
        item: { type: "assistant_message", text: batch },
        phase: "complete",
      }),
    ).toBeUndefined();

    // Leading whitespace still identifies the inbox.
    const complete = transformer.transform({
      item: { type: "user_message", text: `\n  ${batch}` },
      phase: "complete",
    }) as {
      items: Array<{
        type: string;
        id: string;
        kind: string;
        version: number;
        data: Record<string, unknown>;
      }>;
    };
    expect(complete.items).toHaveLength(1);
    const item = complete.items[0]!;
    expect(item.type).toBe("plugin");
    expect(item.kind).toBe(ORCH_INBOX_KIND);
    expect(item.version).toBe(ORCH_INBOX_VERSION);
    expect(item.id).toBe("orch-inbox:batch-1");
    expect(item.data.batchId).toBe("batch-1");
    expect(item.data.runId).toBe(runId);
    expect(item.data.hasDirective).toBe(true);
    expect(item.data.complete).toBe(true);
    expect(item.data.parseFailed).toBe(false);
    expect(JSON.stringify(item.data)).not.toContain("<orchestrator_inbox");
    expect(JSON.stringify(item.data)).not.toContain("secret directive body");
    const events = item.data.kernelEvents as Array<Record<string, unknown>>;
    expect(events[0]!.text).toBe("Need <review> & fix");
    expect(events[0]!.refs).toEqual(["note:design", "note:spec"]);
    expect(inboxRenderDataSchema.safeParse(item.data).success).toBe(true);

    // Deterministic output for identical inputs.
    const again = transformer.transform({
      item: { type: "user_message", text: `\n  ${batch}` },
      phase: "complete",
    });
    expect(again).toEqual(complete);

    // Streaming placeholder: structured, zero counts, no raw XML.
    const streaming = transformer.transform({
      item: { type: "user_message", text: `<orchestrator_inbox batch_id="batch-1"` },
      phase: "streaming",
    }) as typeof complete;
    expect(streaming.items).toHaveLength(1);
    expect(streaming.items[0]!.data.complete).toBe(false);
    expect(streaming.items[0]!.data.parseFailed).toBe(false);
    expect(streaming.items[0]!.data.kernelEvents).toEqual([]);
    expect(JSON.stringify(streaming.items[0]!.data)).not.toContain(
      "<orchestrator_inbox",
    );

    // Malformed / truncated input never throws and never leaks raw XML.
    const malformed = transformer.transform({
      item: {
        type: "user_message",
        text: '<orchestrator_inbox batch_id="broken" run_id="run-x"><kernel_events><event seq="1" kind="err">partial',
      },
      phase: "complete",
    }) as typeof complete;
    expect(malformed.items).toHaveLength(1);
    expect(malformed.items[0]!.data.parseFailed).toBe(false);
    expect(malformed.items[0]!.data.complete).toBe(false);
    expect(malformed.items[0]!.data.truncated).toBe(true);
    expect(JSON.stringify(malformed.items[0]!.data)).not.toContain(
      "<orchestrator_inbox",
    );
    expect(inboxRenderDataSchema.safeParse(malformed.items[0]!.data).success).toBe(
      true,
    );

    // Invoke real runtime bridge functions wired by contributeClient (not raw mocks).
    expect(clientMock.openScreenCalls).toEqual([]);
    expect(() => {
      const card = clientMock.timelineRenderers[0]!.Component;
      expect(typeof card).toBe("function");
    }).not.toThrow();
    expect(openInboxRun(runId)).toBe(true);
    expect(clientMock.openScreenCalls).toEqual([
      { screenId: "runs", params: { runId } },
    ]);
    return openInboxBoard(runId).then((opened) => {
      expect(opened).toBe(true);
      expect(clientMock.rpcCalls.at(-1)).toEqual({
        contract: orchRunDetailRpc,
        input: { runId },
      });
      expect(clientMock.workspacePanelOpens).toEqual([
        {
          workspaceId: "ws-inbox",
          target: { panelId: ORCHESTRATOR_PANEL_ID, params: { tab: "activity", runId } },
          options: { placement: { type: "explorer" } },
        },
      ]);
      cleanup();
      expect(hasInboxNavigator()).toBe(false);
    });
  });

  it("legacy host without timeline/navigation APIs still contributes other surfaces and cleans up", () => {
    const legacy = createMockClientContext({
      timeline: false,
      navigation: false,
    });
    let legacyCleanup: (() => void) | undefined;
    expect(() => {
      legacyCleanup = contributeClient(legacy.client as never);
    }).not.toThrow();
    expect(legacy.screens).toEqual(["teams", "runs"]);
    expect(legacy.panels).toEqual([ORCHESTRATOR_PANEL_ID]);
    expect(legacy.sidebar).toHaveLength(1);
    expect(legacy.pills).toEqual(["run-pill"]);
    expect(legacy.composerItems).toEqual([
      "captain-team",
      "captain-mode",
      "captain-gate",
    ]);
    expect(legacy.commands).toEqual([
      "open-orchestrator",
      "open-teams",
      "gc-worktrees",
    ]);
    expect(legacy.timelineTransformers).toHaveLength(0);
    expect(legacy.timelineRenderers).toHaveLength(0);
    expect(hasInboxNavigator()).toBe(false);
    expect(legacy.client.addTimelineTransformer).toBeUndefined();
    legacyCleanup?.();
    expect(legacy.disposed).toHaveLength(11);
    expect(hasInboxNavigator()).toBe(false);

    // Partial legacy hosts (only one of addTimelineTransformer / addTimelineRenderer) skip registration cleanly.
    const transformerOnly = createMockClientContext({ timeline: true, navigation: true });
    delete transformerOnly.client.addTimelineRenderer;
    const cleanupTransformerOnly = contributeClient(transformerOnly.client as never);
    expect(transformerOnly.timelineTransformers).toHaveLength(0);
    expect(transformerOnly.timelineRenderers).toHaveLength(0);
    expect(hasInboxNavigator()).toBe(false);
    cleanupTransformerOnly();
    expect(transformerOnly.disposed).toHaveLength(11);

    const rendererOnly = createMockClientContext({ timeline: true, navigation: true });
    delete rendererOnly.client.addTimelineTransformer;
    const cleanupRendererOnly = contributeClient(rendererOnly.client as never);
    expect(rendererOnly.timelineTransformers).toHaveLength(0);
    expect(rendererOnly.timelineRenderers).toHaveLength(0);
    expect(hasInboxNavigator()).toBe(false);
    cleanupRendererOnly();
    expect(rendererOnly.disposed).toHaveLength(11);

    // Timeline APIs present without navigation APIs register transformer/renderer but disable navigation.
    const timelineNoNav = createMockClientContext({ timeline: true, navigation: false });
    const cleanupTimelineNoNav = contributeClient(timelineNoNav.client as never);
    expect(timelineNoNav.timelineTransformers).toHaveLength(1);
    expect(timelineNoNav.timelineRenderers).toHaveLength(1);
    expect(hasInboxNavigator()).toBe(false);
    cleanupTimelineNoNav();
    expect(timelineNoNav.disposed).toHaveLength(13);
    expect(hasInboxNavigator()).toBe(false);

    // Re-contribute the previous mock cleanup path through a fresh normal host.
    const normal = createMockClientContext();
    const cleanup = contributeClient(normal.client as never);
    cleanup();
    expect(normal.disposed).toHaveLength(13);
    expect(hasInboxNavigator()).toBe(false);
  });

  it("board-only host navigation executes board opens, rejects run opens, and reports false when no destination exists", async () => {
    const runId = "run-board-only-abcdef";
    const boardOnly = createMockClientContext({ timeline: true, navigation: true });
    delete boardOnly.client.openScreen;
    const cleanupBoardOnly = contributeClient(boardOnly.client as never);
    expect(hasInboxNavigator()).toBe(true);
    expect(canOpenInboxRun()).toBe(false);
    expect(canOpenInboxBoard()).toBe(true);
    expect(openInboxRun(runId)).toBe(false);
    expect(boardOnly.openScreenCalls).toEqual([]);
    expect(await openInboxBoard(runId)).toBe(true);
    expect(boardOnly.rpcCalls.at(-1)).toEqual({
      contract: orchRunDetailRpc,
      input: { runId },
    });
    expect(boardOnly.workspacePanelOpens).toEqual([
      {
        workspaceId: "ws-inbox",
        target: { panelId: ORCHESTRATOR_PANEL_ID, params: { tab: "activity", runId } },
        options: { placement: { type: "explorer" } },
      },
    ]);
    cleanupBoardOnly();
    expect(boardOnly.disposed).toContain(`header:${HEADER_TOGGLE_BUTTON_ID}:ws-init`);
    expect(boardOnly.disposed).toHaveLength(14);
    expect(hasInboxNavigator()).toBe(false);
    expect(canOpenInboxRun()).toBe(false);
    expect(canOpenInboxBoard()).toBe(false);

    const rpcOnlyHost = createMockClientContext({ timeline: true, navigation: true });
    delete rpcOnlyHost.client.openScreen;
    delete rpcOnlyHost.client.workspaceLayout;
    const cleanupRpcOnly = contributeClient(rpcOnlyHost.client as never);
    expect(hasInboxNavigator()).toBe(false);
    expect(canOpenInboxRun()).toBe(false);
    expect(canOpenInboxBoard()).toBe(false);
    expect(openInboxRun(runId)).toBe(false);
    expect(await openInboxBoard(runId)).toBe(false);
    cleanupRpcOnly();
    expect(hasInboxNavigator()).toBe(false);
  });

  it("R1 regressions: F-B5 blocks GC on active/paused runs, F-M3 suppresses duplicate local events and prompt injection", async () => {
    const repoRoot = await createTempRepo("dpo-v4-paseo-r1-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver();
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      sweepIntervalMs: 0,
      loadTeams: async () => ({ "default-dev": makeTopology() }),
    });
    const router = new ToolRouter(engine);
    await engine.start();

    const captainRef: AgentRef = { hostId: "local", workspaceId: "ws-gc", agentId: "cap-gc" };
    const activeRun = await engine.createRun({
      runId: "run-active-gc",
      repoRoot,
      teamName: "default-dev",
      mode: "contract",
      gate: "risk-gate",
      captainRef,
    });
    const wt = await worktrees.provisionWorkspace(activeRun.runId, {
      id: "t-gc",
      grade: "contract",
      kind: "implementation",
      title: "Active worktree",
      objective: "keep safe",
      role: "engineer-1",
      after: [],
      inScope: ["src/a.ts"],
      outOfScope: [],
      acceptance: ["ok"],
      verifyCommands: [],
      isolation: "worktree",
      maxRepairRounds: 2,
      repairRound: 0,
      contractRevision: 1,
      status: "todo",
      planApprovalRequired: false,
      plan: null,
      activeAttemptId: null,
      leaseEpoch: 0,
      authorAgentRef: null,
      authorRole: null,
      evidence: null,
      verdict: null,
      summary: "",
      failureStreak: 0,
      createdAt: engine.now(),
      updatedAt: engine.now(),
    });
    await store.withRunLock(activeRun.runId, async () => {
      const s = (await store.loadSnapshot(activeRun.runId))!;
      await engine.persistAndEmit({ ...s, status: "active" }, []);
    });

    const mock = createMockServerContext();
    registerOrchestratorRpcHandlers(mock.server as never, { engine });

    // F-B5: explicit GC on active run rejected with ERR_INVALID_STATE
    await expect(
      Promise.resolve().then(() =>
        mock.handlers.get(orchRunControlRpc.name)!(
          { action: "gc", runId: activeRun.runId },
          { paseo: mock.paseo },
        ),
      ),
    ).rejects.toThrow(/ERR_INVALID_STATE/);

    // F-B5: pause run -> explicit GC on paused run also rejected
    await mock.handlers.get(orchRunControlRpc.name)!(
      { action: "pause", runId: activeRun.runId, reason: "check gc" },
      { paseo: mock.paseo },
    );
    await expect(
      Promise.resolve().then(() =>
        mock.handlers.get(orchRunControlRpc.name)!(
          { action: "gc", runId: activeRun.runId },
          { paseo: mock.paseo },
        ),
      ),
    ).rejects.toThrow(/ERR_INVALID_STATE/);

    // Global GC (no runId) must preserve non-closed worktree on disk
    await mock.handlers.get(orchRunControlRpc.name)!(
      { action: "gc" },
      { paseo: mock.paseo },
    );
    await expect(fs.stat(wt.worktreePath!)).resolves.toBeDefined();

    // F-M3 (hooks): agent.open.before skips duplicate member system prompt when label orchestrator.system-prompt=injected
    const hooksHandle = registerOrchestratorHooks(mock.server as never, { engine, router });
    const openHook = mock.hooks.get("agent.open.before")![0]!;
    const opened = (await openHook(
      {
        request: {
          agentId: "drv-mem-1",
          workspaceId: "ws-gc",
          provider: "byr",
          cwd: wt.worktreePath!,
          reason: "initial",
          purpose: "task",
          title: "Driver-spawned member",
          labels: {
            "orchestrator": "member",
            "orchestrator.run": activeRun.runId,
            "orchestrator.role": "engineer-1",
            "orchestrator.system-prompt": "injected",
          },
          metadata: {},
          capabilities: { appendSystemPrompt: true, tools: true, mcpServers: true, disabledTools: [] },
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: mock.paseo },
    )) as { appendSystemPrompt?: string[] };
    expect(opened.appendSystemPrompt ?? []).toEqual([]);

    // F-M3 (driver): local-host agent updates suppress duplicate turn_finished/permission_waiting/agent_closed
    let agentListener: ((update: unknown) => void) | null = null;
    const fakePaseo = {
      agents: {
        ref: (id: string) => ({ id, current: () => null }),
        subscribe: (cb: (update: unknown) => void) => {
          agentListener = cb;
          return () => {
            agentListener = null;
          };
        },
        list: async () => [],
      },
      hosts: {
        list: async () => ({
          self: { id: "local", label: "Local Paseo" },
          hosts: [],
        }),
      },
    };
    capturing(fakePaseo as never);
    const paseoDriver = new PaseoHostDriver({ pollIntervalMs: 0 });
    const received: unknown[] = [];
    paseoDriver.subscribeEvents((ev) => received.push(ev));
    await paseoDriver.listHosts(); // triggers subscribe
    expect(agentListener).not.toBeNull();
    agentListener!({
      kind: "upsert",
      agent: {
        id: "local-ag-1",
        workspaceId: "ws-gc",
        status: "running",
        pendingPermissions: [{ title: "allow?" }],
      },
    });
    agentListener!({
      kind: "upsert",
      agent: {
        id: "local-ag-1",
        workspaceId: "ws-gc",
        status: "idle",
        pendingPermissions: [],
      },
    });
    agentListener!({ kind: "remove", agentId: "local-ag-1" });
    expect(received).toEqual([]);

    paseoDriver.dispose();
    clearLivePaseo();
    hooksHandle.dispose();
    await engine.stop();
  });

  it("supports 1-click Captain creation via orch.captain.create RPC and metadata toggle in agent.open.before", async () => {
    const repoRoot = await createTempRepo("dpo-captain-create-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver();
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      sweepIntervalMs: 0,
      loadTeams: async () => ({ "default-dev": makeTopology() }),
    });
    const router = new ToolRouter(engine);
    await engine.start();

    const mock = createMockServerContext();
    const createdCalls: Array<{ workspaceId: string; options: Record<string, unknown> }> = [];
    const paseoWithWorkspaces = {
      ...mock.paseo,
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "antigravity",
              enabled: true,
              status: "ready",
              models: [
                {
                  id: "gemini-4-neon",
                  label: "Gemini 4 Neon",
                  isSelectable: true,
                  thinkingOptions: [{ id: "high" }],
                },
              ],
            },
          ],
        }),
      },
      workspaces: {
        list: async () => ({
          entries: [
            {
              id: "ws-main",
              name: "demo-repo",
              title: "Demo Repo",
              workspaceDirectory: repoRoot,
              branch: "main",
              archivingAt: null,
            },
          ],
        }),
        ref: (workspaceId: string) => ({
          agents: {
            create: async (options: Record<string, unknown>) => {
              createdCalls.push({ workspaceId, options });
              return { id: "ag-cap-created" };
            },
          },
        }),
      },
    };
    registerOrchestratorRpcHandlers(mock.server as never, { engine });
    const hooksHandle = registerOrchestratorHooks(mock.server as never, {
      engine,
      router,
      loadTeams: async () => ({ "default-dev": makeTopology() }),
    });

    const created = (await mock.handlers.get(orchCaptainCreateRpc.name)!(
      { workspaceId: "ws-main", teamName: "default-dev" },
      { paseo: paseoWithWorkspaces },
    )) as { ok: boolean; agentId: string; workspaceId: string };
    expect(created.ok).toBe(true);
    expect(created.agentId).toBe("ag-cap-created");
    expect(created.workspaceId).toBe("ws-main");
    expect(createdCalls).toHaveLength(1);
    expect(createdCalls[0]?.options.labels).toMatchObject({
      "orchestrator": "conductor",
      "orchestrator.team": "default-dev",
    });
    expect(createdCalls[0]?.options.metadata).toMatchObject({
      "orchestrator.captain": true,
      "orchestrator.team": "default-dev",
    });

    // Composer toggle path: metadata["orchestrator.captain"] === true without explicit label
    const openHook = mock.hooks.get("agent.open.before")![0]!;
    const opened = (await openHook(
      {
        request: {
          agentId: "ag-draft-cap",
          workspaceId: "ws-main",
          cwd: repoRoot,
          labels: {},
          metadata: { "orchestrator.captain": true },
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: {
            appendSystemPrompt: true,
            tools: true,
            mcpServers: true,
            disabledTools: [],
          },
        },
      },
      { paseo: paseoWithWorkspaces },
    )) as { tools: Array<{ name: string }>; appendSystemPrompt?: string[] };
    expect(opened.tools.map((t) => t.name).sort()).toEqual([
      "orch_approve",
      "orch_merge",
      "orch_message",
      "orch_note",
      "orch_run",
      "orch_status",
      "orch_tasks",
    ]);
    expect((opened.appendSystemPrompt ?? []).length).toBeGreaterThan(0);

    hooksHandle.dispose();
    await engine.stop();
  });

  it("extracts completed interactive question answers while rejecting failed/aborted or unrelated tool calls", () => {
    expect(
      extractQuestionAnswerText({
        type: "tool_call",
        name: "ask_user_question",
        status: "completed",
        error: null,
        detail: {
          type: "unknown",
          output: JSON.stringify({
            answers: [
              { id: "confirm_brief", selected: ["确认按此 Brief 启动验收 (Recommended)"] },
            ],
          }),
        },
      }),
    ).toBe("确认按此 Brief 启动验收 (Recommended)");

    expect(
      extractQuestionAnswerText({
        type: "tool_call",
        name: "AskUserQuestion",
        status: "completed",
        error: null,
        detail: {
          type: "unknown",
          output: { answers: { confirm: "Go ahead" } },
        },
      }),
    ).toBe("Go ahead");

    expect(
      extractQuestionAnswerText({
        type: "tool_call",
        name: "ask_user_question",
        status: "failed",
        error: { message: "Error: ask_user_question was aborted before the user answered" },
        detail: {
          type: "unknown",
          output: "Error: ask_user_question was aborted before the user answered",
        },
      }),
    ).toBeNull();

    expect(
      extractQuestionAnswerText({
        type: "tool_call",
        name: "bash",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "echo hi", output: "hi" },
      }),
    ).toBeNull();
  });

  it("PaseoHostDriver.sendMessage uses activeTurnBehavior=steer on busy agents and falls back to queue on legacy hosts", async () => {
    const sentCalls: Array<{ text: string; opts: unknown }> = [];
    let failSteer = false;
    let status: "running" | "idle" = "running";
    const fakePaseo = {
      agents: {
        ref: (id: string) => ({
          id,
          current: () => ({
            id,
            status,
            activeTurn: status === "running" ? { id: "turn-1" } : null,
            archivedAt: null,
          }),
          refresh: async () => ({
            agent: {
              id,
              status,
              activeTurn: status === "running" ? { id: "turn-1" } : null,
              archivedAt: null,
            },
          }),
          send: async (text: string, opts?: Record<string, unknown>) => {
            sentCalls.push({ text, opts });
            if (failSteer && opts?.activeTurnBehavior === "steer") {
              throw new Error(
                "Update the Paseo host to steer a running turn from an agent. Leave the behavior out to queue the message, or use interrupt.",
              );
            }
          },
        }),
        subscribe: () => () => {},
      },
      hosts: {
        list: async () => ({ hosts: [] }),
        subscribe: () => () => {},
      },
    };
    capturing(fakePaseo as unknown as Parameters<typeof capturing>[0]);
    const driver = new PaseoHostDriver({ pollIntervalMs: 0 });
    const targetRef = { hostId: "local", workspaceId: "ws-1", agentId: "worker-1" };

    // 1. Busy agent with busyBehavior="steer" sends activeTurnBehavior="steer" + sourceAgentId
    expect(
      await driver.sendMessage(targetRef, "请抓紧收口", {
        queueIfBusy: true,
        busyBehavior: "steer",
        sourceAgentId: "captain-1",
      }),
    ).toBe(true);
    expect(sentCalls[0]).toEqual({
      text: "请抓紧收口",
      opts: { activeTurnBehavior: "steer", sourceAgentId: "captain-1" },
    });

    // 2. Legacy host rejecting steer gracefully falls back to activeTurnBehavior="queue"
    failSteer = true;
    expect(
      await driver.sendMessage(targetRef, "请增量落盘", {
        queueIfBusy: true,
        busyBehavior: "steer",
        sourceAgentId: "captain-1",
      }),
    ).toBe(true);
    expect(sentCalls[1]?.opts).toEqual({
      activeTurnBehavior: "steer",
      sourceAgentId: "captain-1",
    });
    expect(sentCalls[2]?.opts).toEqual({
      activeTurnBehavior: "queue",
      sourceAgentId: "captain-1",
    });

    // 3. Idle agent starts a fresh turn without activeTurnBehavior
    failSteer = false;
    status = "idle";
    expect(
      await driver.sendMessage(targetRef, "开始下一步", {
        queueIfBusy: true,
        busyBehavior: "steer",
        sourceAgentId: "captain-1",
      }),
    ).toBe(true);
    expect(sentCalls[3]).toEqual({
      text: "开始下一步",
      opts: { sourceAgentId: "captain-1" },
    });
  });

  it("deduplicates repeated agent.permission.before notices by requestId/role/reason while notifying distinct requestIds", async () => {
    const tmp = await createTempRepo("dpo-perm-dedup-");
    try {
      const driver = new MockHostDriver();
      const cap = await driver.spawnAgent({
        runId: "meta",
        role: "captain",
        hostId: "local",
        workspaceId: "ws-1",
        title: "cap",
        cwd: null,
        endpoint: { provider: "openai", model: "gpt-5" },
        systemPrompt: "cap",
        initialPrompt: "",
        env: {},
        labels: {},
        transportMode: "proxy-relay",
      });
      const mem = await driver.spawnAgent({
        runId: "run-perm-dedup",
        role: "engineer-1",
        hostId: "local",
        workspaceId: "ws-1",
        title: "eng",
        cwd: tmp,
        endpoint: { provider: "openai", model: "gpt-5" },
        systemPrompt: "eng",
        initialPrompt: "",
        env: {},
        labels: {},
        transportMode: "proxy-relay",
      });
      const store = new FsStore(path.join(tmp, "runs"));
      const git = new GitExec();
      const wt = new WorktreeManager(git, tmp);
      const engine = new OrchestratorEngine({
        store,
        driver,
        worktrees: wt,
        verifier: new KernelVerifier(git),
        mergeQueue: new MergeQueue(git, wt, tmp),
        loadTeams: async () => ({
          "mixed-team": makeTopology({ id: "mixed-team", name: "mixed-team" }),
        }),
        sweepIntervalMs: 0,
      });
      const run = await engine.createRun({
        runId: "run-perm-dedup",
        repoRoot: tmp,
        teamName: "mixed-team",
        captainRef: cap.agentRef,
      });
      await store.withRunLock(run.runId, async () => {
        const cur = (await store.loadSnapshot(run.runId))!;
        const now = engine.now();
        await engine.persistAndEmit(
          {
            ...cur,
            status: "active",
            members: {
              "engineer-1": {
                role: "engineer-1",
                agentRef: mem.agentRef,
                transportMode: "proxy-relay",
                state: "working",
                activeTaskId: null,
                activeAttemptId: null,
                degradedCapabilities: [],
                pendingDeliveries: [],
                spawnedAt: now,
                lastSeenAt: now,
              },
            },
          },
          [],
        );
      });

      const mock = createMockServerContext();
      registerOrchestratorHooks(mock.server, {
        engine,
        router: new ToolRouter(engine),
        defaultHostId: "local",
      });

      const permHook = mock.hooks.get("agent.permission.before")![0]!;
      const before = driver.calls.length;
      await permHook(
        {
          agent: { id: mem.agentRef.agentId, workspaceId: "ws-1", metadata: {} },
          request: { id: "req-1", kind: "tool", name: "bash", title: "Run rm?" },
        },
        { paseo: mock.paseo },
      );
      // Same requestId + role + reason -> deduped
      await permHook(
        {
          agent: { id: mem.agentRef.agentId, workspaceId: "ws-1", metadata: {} },
          request: { id: "req-1", kind: "tool", name: "bash", title: "Run rm?" },
        },
        { paseo: mock.paseo },
      );
      // Distinct requestId -> delivered
      await permHook(
        {
          agent: { id: mem.agentRef.agentId, workspaceId: "ws-1", metadata: {} },
          request: { id: "req-2", kind: "tool", name: "bash", title: "Run rm?" },
        },
        { paseo: mock.paseo },
      );

      // Both distinct requestIds are enqueued in captainOutbox; duplicate req-1 is deduped.
      const beforeFlush = (await engine.getRun(run.runId))!;
      expect(
        beforeFlush.captainOutbox.filter((item) => item.text.includes("[permission_waiting]")),
      ).toHaveLength(2);
      expect(await engine.flushCaptainOutbox(run.runId)).toBe(true);

      const capNotices = driver.calls
        .slice(before)
        .filter((c) => c.method === "sendMessage" && c.agentRef.agentId === cap.agentRef.agentId && c.text.includes("[permission_waiting]"));
      expect(capNotices).toHaveLength(1);
      expect(capNotices[0]!.text).toContain("<orchestrator_inbox");
      expect((capNotices[0]!.text.match(/\[permission_waiting\]/g) ?? [])).toHaveLength(2);

      // F-06: agent.permission_resolved clears attention and permission_waiting dedup prefix
      const resolvedHandler = mock.onHandlers.get("agent.permission_resolved")?.[0];
      expect(resolvedHandler).toBeDefined();
      await resolvedHandler!(
        {
          agent: { id: mem.agentRef.agentId, workspaceId: "ws-1", metadata: {} },
          requestId: "req-2",
        },
        { paseo: mock.paseo },
      );
      expect((await engine.getRun(run.runId))!.members["engineer-1"]?.state).toBe("idle");
      expect(
        (await engine.getRun(run.runId))!.captainDedupKeys.some((k) =>
          k.startsWith(`permission_waiting:${run.runId}:engineer-1:`),
        ),
      ).toBe(false);

      const beforeAfterResolve = driver.calls.length;
      await permHook(
        {
          agent: { id: mem.agentRef.agentId, workspaceId: "ws-1", metadata: {} },
          request: { id: "req-1", kind: "tool", name: "bash", title: "Run rm?" },
        },
        { paseo: mock.paseo },
      );
      expect(await engine.flushCaptainOutbox(run.runId)).toBe(true);
      const resentNotices = driver.calls
        .slice(beforeAfterResolve)
        .filter((c) => c.method === "sendMessage" && c.agentRef.agentId === cap.agentRef.agentId && c.text.includes("[permission_waiting]"));
      expect(resentNotices).toHaveLength(1);
      expect((resentNotices[0]!.text.match(/\[permission_waiting\]/g) ?? [])).toHaveLength(1);

      // R2-02: agent.permission_resolved preserves member.state === "attention" for parked leases
      await store.withRunLock(run.runId, async () => {
        const cur = (await store.loadSnapshot(run.runId))!;
        const now = engine.now();
        const attemptId = "att-parked-perm-1";
        await engine.persistAndEmit(
          {
            ...cur,
            leases: {
              ...cur.leases,
              [attemptId]: {
                attemptId,
                taskId: "T-PARKED",
                role: "engineer-1",
                agentRef: mem.agentRef,
                leaseEpoch: 1,
                contractRevision: 1,
                baseCommit: null,
                worktreePath: null,
                branchName: null,
                status: "waiting_dependency",
                startedAt: now,
                lastActivityAt: now,
                remindersSent: 0,
                degradedCapabilities: [],
              },
            },
            members: {
              ...cur.members,
              "engineer-1": {
                ...cur.members["engineer-1"]!,
                state: "attention",
                activeTaskId: "T-PARKED",
                activeAttemptId: attemptId,
                lastSeenAt: now,
              },
            },
          },
          [],
        );
      });
      await resolvedHandler!(
        {
          agent: { id: mem.agentRef.agentId, workspaceId: "ws-1", metadata: {} },
          requestId: "req-1",
        },
        { paseo: mock.paseo },
      );
      const afterParkedResolve = (await engine.getRun(run.runId))!;
      expect(afterParkedResolve.members["engineer-1"]?.state).toBe("attention");
      expect(afterParkedResolve.members["engineer-1"]?.activeAttemptId).toBe("att-parked-perm-1");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("shares tool metadata with @baton/protocol and wraps 7 captain + 5 member tools", () => {
    const fakeRouter = {} as ToolRouter;
    const captainTools = createCaptainAgentTools(fakeRouter);
    const memberTools = createMemberAgentTools(fakeRouter);

    expect(CAPTAIN_TOOL_METADATA).toBe(PROTOCOL_CAPTAIN_TOOL_METADATA);
    expect(MEMBER_TOOL_METADATA).toBe(PROTOCOL_MEMBER_TOOL_METADATA);

    expect(captainTools).toHaveLength(7);
    expect(captainTools.map((t) => t.name)).toEqual([...CAPTAIN_TOOL_NAMES]);
    expect(captainTools.map((t) => t.name)).toContain("orch_note");
    expect(captainTools.map((t) => t.name)).not.toContain("orch_board");
    for (const tool of captainTools) {
      const meta = PROTOCOL_CAPTAIN_TOOL_METADATA[tool.name as keyof typeof PROTOCOL_CAPTAIN_TOOL_METADATA];
      expect(tool.title).toBe(meta.title);
      expect(tool.description).toBe(meta.description);
    }

    expect(memberTools).toHaveLength(6);
    expect(memberTools.map((t) => t.name)).toEqual([...MEMBER_TOOL_NAMES]);
    expect(memberTools.map((t) => t.name)).toEqual([
      "member_task",
      "member_report",
      "member_note",
      "member_plan",
      "member_verdict",
      "member_skill",
    ]);
    for (const tool of memberTools) {
      const meta = PROTOCOL_MEMBER_TOOL_METADATA[tool.name as keyof typeof PROTOCOL_MEMBER_TOOL_METADATA];
      expect(tool.title).toBe(meta.title);
      expect(tool.description).toBe(meta.description);
    }
  });

  it("passes error hint/nextSteps and ok:true payloads unchanged through agent tool wrappers", async () => {
    const errPayload = {
      ok: false,
      code: "ERR_NOT_FOUND",
      message: 'Task "t-9" not found',
      hint: "Use an exact task id.",
      nextSteps: ["List tasks first."],
      details: { taskId: "t-9" },
    };
    const okPayload = { ok: true, runCount: 1 };
    const stubRouter = {
      callCaptainTool: vi.fn(async (name: string) =>
        name === "orch_status"
          ? { isError: false, text: JSON.stringify(okPayload), data: okPayload }
          : { isError: true, text: JSON.stringify(errPayload), data: errPayload },
      ),
      callMemberTool: vi.fn(async () => ({
        isError: true,
        text: JSON.stringify(errPayload),
        data: errPayload,
      })),
    } as unknown as ToolRouter;

    const captainTools = createCaptainAgentTools(stubRouter);
    const memberTools = createMemberAgentTools(stubRouter);
    const ctx = {
      agent: { id: "ag-1", workspaceId: "ws-1", metadata: { hostId: "local" } },
    } as never;

    const statusTool = captainTools.find((t) => t.name === "orch_status")!;
    const okRes = await statusTool.execute({}, ctx);
    expect(okRes.isError).toBeUndefined();
    expect(okRes.structuredContent).toEqual(okPayload);
    expect(okRes.structuredContent).not.toHaveProperty("hint");
    expect(okRes.structuredContent).not.toHaveProperty("nextSteps");

    const tasksTool = captainTools.find((t) => t.name === "orch_tasks")!;
    const capErr = await tasksTool.execute({ action: "list", runId: "r-1" }, ctx);
    expect(capErr.isError).toBe(true);
    expect(capErr.structuredContent).toEqual(errPayload);
    expect(JSON.parse(capErr.text)).toEqual(errPayload);

    const memTaskTool = memberTools.find((t) => t.name === "member_task")!;
    const memErr = await memTaskTool.execute({ action: "show", runId: "r-1", taskId: "t-9" }, ctx);
    expect(memErr.isError).toBe(true);
    expect(memErr.structuredContent).toEqual(errPayload);
    expect(JSON.parse(memErr.text)).toEqual(errPayload);
  });

  it("agent.turn.after(canceled) forwards turn_canceled and never forwards turn_finished", async () => {
    const tmp = await createTempRepo("dpo-cancel-hook-");
    try {
      const store = new FsStore(path.join(tmp, "runs"));
      const git = new GitExec();
      const wt = new WorktreeManager(git, tmp);
      const driver = new MockHostDriver();
      const engine = new OrchestratorEngine({
        store,
        driver,
        worktrees: wt,
        verifier: new KernelVerifier(git),
        mergeQueue: new MergeQueue(git, wt, tmp),
        loadTeams: async () => ({}),
        sweepIntervalMs: 0,
      });
      const spy = vi.spyOn(engine, "handleHostEvent").mockResolvedValue(undefined);
      const mock = createMockServerContext();
      registerOrchestratorHooks(mock.server as never, {
        engine,
        router: new ToolRouter(engine),
        defaultHostId: "local",
      });

      const turnHook = mock.hooks.get("agent.turn.after")![0]!;
      await turnHook(
        {
          agent: { id: "cap-cancel", workspaceId: "ws-1", metadata: {} },
          outcome: { kind: "canceled", reason: "user_stopped" },
        },
        { paseo: mock.paseo },
      );

      expect(spy).toHaveBeenCalledTimes(1);
      const forwarded = spy.mock.calls[0]![0];
      expect(forwarded.type).toBe("turn_canceled");
      expect(forwarded.type).not.toBe("turn_finished");
      if (forwarded.type === "turn_canceled") {
        expect(forwarded.reason).toBe("user_stopped");
        expect(forwarded.agentRef.agentId).toBe("cap-cancel");
      }
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("PaseoHostDriver.readRecentUserMessages filters out <orchestrator_inbox injected messages", async () => {
    const fakePaseo = {
      agents: {
        ref: (id: string) => ({
          id,
          current: () => ({ id, status: "idle", archivedAt: null }),
          timeline: {
            refetch: async () => ({
              entries: [
                {
                  provider: "openai",
                  seqStart: 1,
                  seqEnd: 1,
                  timestamp: "2026-12-28T10:00:00.000Z",
                  item: {
                    type: "user_message",
                    text: '<orchestrator_inbox batch_id="b1" batch_size="1" run_id="r1"></orchestrator_inbox>',
                  },
                },
                {
                  provider: "openai",
                  seqStart: 2,
                  seqEnd: 2,
                  timestamp: "2026-12-28T10:00:05.000Z",
                  item: {
                    type: "user_message",
                    text: "   <orchestrator_inbox batch_id=\"b2\" batch_size=\"1\" run_id=\"r1\"></orchestrator_inbox>",
                  },
                },
                {
                  provider: "openai",
                  seqStart: 3,
                  seqEnd: 3,
                  timestamp: "2026-12-28T10:00:10.000Z",
                  item: {
                    type: "user_message",
                    text: "确认按此 Brief 启动",
                  },
                },
              ],
              startCursor: null,
              hasOlder: false,
            }),
          },
        }),
        subscribe: () => () => {},
      },
      hosts: {
        list: async () => ({ hosts: [] }),
        subscribe: () => () => {},
      },
    };
    capturing(fakePaseo as unknown as Parameters<typeof capturing>[0]);
    const driver = new PaseoHostDriver({ pollIntervalMs: 0 });
    const msgs = await driver.readRecentUserMessages(
      { hostId: "local", workspaceId: "ws-1", agentId: "cap-1" },
      Date.parse("2026-12-28T09:59:00.000Z"),
    );
    expect(msgs).toEqual([
      {
        text: "确认按此 Brief 启动",
        at: Date.parse("2026-12-28T10:00:10.000Z"),
      },
    ]);
    clearLivePaseo(fakePaseo as unknown as Parameters<typeof clearLivePaseo>[0]);
  });

  it("supports orch.workspace-team.read/save with authoritative metadata, cache sync, revision conflict, and null clear", async () => {
    const repoRoot = await createTempRepo("dpo-ws-team-store-");
    tempDirs.push(repoRoot);
    const configDir = path.join(repoRoot, ".ws-config-cache");
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const engine = new OrchestratorEngine({
      store,
      driver: new MockHostDriver(),
      worktrees,
      verifier,
      mergeQueue,
      sweepIntervalMs: 0,
      loadTeams: async () => ({ "default-dev": makeTopology() }),
    });
    await engine.start();

    const wsTeamStore = createWorkspaceTeamStore({ configDir });
    const mock = createMockServerContext();
    registerOrchestratorRpcHandlers(mock.server as never, {
      engine,
      loadWorkspaceTeam: (workspaceId, paseo) => wsTeamStore.read(workspaceId, paseo),
      saveWorkspaceTeam: (workspaceId, config, paseo, expectedRevision) =>
        wsTeamStore.save(workspaceId, config, paseo, expectedRevision),
    });

    const workspaceMetadata: Record<string, unknown> = {};
    let failSetMetadata = false;
    const paseoWithWs = {
      ...mock.paseo,
      workspaces: {
        ref: (wsId: string) =>
          wsId === "ws-team-1"
            ? {
                current: () => ({ id: wsId, metadata: { ...workspaceMetadata } }),
                refresh: async () => ({ id: wsId, metadata: { ...workspaceMetadata } }),
                setMetadata: async (patch: Record<string, unknown>) => {
                  if (failSetMetadata) throw new Error("disk full");
                  Object.assign(workspaceMetadata, patch);
                },
              }
            : null,
      },
    };

    const readHandler = mock.handlers.get(orchWorkspaceTeamReadRpc.name)!;
    const saveHandler = mock.handlers.get(orchWorkspaceTeamSaveRpc.name)!;

    // 1. Initially empty
    const emptyRead = (await readHandler(
      { workspaceId: "ws-team-1" },
      { paseo: paseoWithWs },
    )) as { workspaceId: string; config: unknown; revision: string | null };
    expect(emptyRead).toEqual({
      workspaceId: "ws-team-1",
      config: null,
      revision: null,
    });

    const wsConfig: WorkspaceTeamConfig = {
      version: 1,
      id: "wst-rpc-1",
      baseTemplate: "default-dev",
      topology: makeTopology({
        name: "ws-custom-team",
        description: "Workspace tailored topology",
        defaultMode: "contract",
        defaultGate: "auto",
        mergeStrategy: "merge",
        language: "en",
      }),
      createdAt: 1_735_300_000_000,
      updatedAt: 1_735_300_000_000,
    };

    // 2. Save writes authoritative Paseo metadata + configDir cache file
    const saved = (await saveHandler(
      { workspaceId: "ws-team-1", config: wsConfig, revision: null },
      { paseo: paseoWithWs },
    )) as { saved: boolean; config: WorkspaceTeamConfig; revision: string };
    expect(saved.saved).toBe(true);
    expect(saved.revision).toMatch(/^[a-f0-9]{16}$/);
    expect(workspaceMetadata[WORKSPACE_TEAM_METADATA_KEY]).toEqual(wsConfig);

    const cachePath = path.join(configDir, "workspace-teams.json");
    const cacheOnDisk = JSON.parse(await fs.readFile(cachePath, "utf8")) as {
      version: number;
      workspaces: Record<string, WorkspaceTeamConfig>;
    };
    expect(cacheOnDisk.version).toBe(1);
    expect(cacheOnDisk.workspaces["ws-team-1"]).toEqual(wsConfig);

    // 2b. Concurrent first-create with stale null revision conflicts instead of overwriting
    const nullRevisionAttempt: WorkspaceTeamConfig = {
      ...wsConfig,
      topology: { ...wsConfig.topology, description: "null revision overwrite" },
      updatedAt: wsConfig.updatedAt + 500,
    };
    await expect(
      Promise.resolve().then(() =>
        saveHandler(
          { workspaceId: "ws-team-1", config: nullRevisionAttempt, revision: null },
          { paseo: paseoWithWs },
        ),
      ),
    ).rejects.toMatchObject({ code: "ERR_CONFLICT" });
    expect(
      (workspaceMetadata[WORKSPACE_TEAM_METADATA_KEY] as WorkspaceTeamConfig).topology.description,
    ).toBe("Workspace tailored topology");

    // 3. Read returns metadata and falls back to cache when workspace API is unavailable
    const reread = (await readHandler(
      { workspaceId: "ws-team-1" },
      { paseo: paseoWithWs },
    )) as { config: WorkspaceTeamConfig; revision: string };
    expect(reread.config).toEqual(wsConfig);
    expect(reread.revision).toBe(saved.revision);

    const cachedFallback = (await readHandler(
      { workspaceId: "ws-team-1" },
      { paseo: mock.paseo },
    )) as { config: WorkspaceTeamConfig; revision: string };
    expect(cachedFallback.config).toEqual(wsConfig);
    expect(cachedFallback.revision).toBe(saved.revision);

    // 4. Stale revision throws ERR_CONFLICT without mutating metadata or cache
    const attemptedUpdate: WorkspaceTeamConfig = {
      ...wsConfig,
      topology: { ...wsConfig.topology, description: "stale overwrite" },
      updatedAt: wsConfig.updatedAt + 1000,
    };
    await expect(
      Promise.resolve().then(() =>
        saveHandler(
          { workspaceId: "ws-team-1", config: attemptedUpdate, revision: "stale-0000000000" },
          { paseo: paseoWithWs },
        ),
      ),
    ).rejects.toMatchObject({ code: "ERR_CONFLICT" });
    expect((workspaceMetadata[WORKSPACE_TEAM_METADATA_KEY] as WorkspaceTeamConfig).topology.description).toBe(
      "Workspace tailored topology",
    );

    // 5. Metadata write failure surfaces ERR_METADATA_WRITE_FAILED
    failSetMetadata = true;
    await expect(
      Promise.resolve().then(() =>
        saveHandler(
          { workspaceId: "ws-team-1", config: attemptedUpdate, revision: saved.revision },
          { paseo: paseoWithWs },
        ),
      ),
    ).rejects.toMatchObject({ code: "ERR_METADATA_WRITE_FAILED" });
    failSetMetadata = false;

    // 6. config=null with matching revision clears metadata and cache entry
    const cleared = (await saveHandler(
      { workspaceId: "ws-team-1", config: null, revision: saved.revision },
      { paseo: paseoWithWs },
    )) as { saved: boolean; config: null; revision: null };
    expect(cleared).toEqual({
      workspaceId: "ws-team-1",
      config: null,
      revision: null,
      saved: true,
    });
    expect(workspaceMetadata[WORKSPACE_TEAM_METADATA_KEY]).toBeNull();
    const cacheAfterClear = JSON.parse(await fs.readFile(cachePath, "utf8")) as {
      workspaces: Record<string, WorkspaceTeamConfig>;
    };
    expect(cacheAfterClear.workspaces["ws-team-1"]).toBeUndefined();

    // 7. Invalid config schema rejected on save before mutating metadata
    await expect(
      Promise.resolve().then(() =>
        saveHandler(
          { workspaceId: "ws-team-1", config: { version: 1, id: "" }, revision: null },
          { paseo: paseoWithWs },
        ),
      ),
    ).rejects.toThrow();
    expect(workspaceMetadata[WORKSPACE_TEAM_METADATA_KEY]).toBeNull();

    // 8. Direct fallback handlers (no loadWorkspaceTeam/saveWorkspaceTeam deps) enforce metadata OCC
    const directMock = createMockServerContext();
    registerOrchestratorRpcHandlers(directMock.server as never, { engine });
    const directSaved = (await directMock.handlers.get(orchWorkspaceTeamSaveRpc.name)!(
      { workspaceId: "ws-team-1", config: wsConfig, revision: null },
      { paseo: paseoWithWs },
    )) as { saved: boolean; revision: string };
    expect(directSaved.saved).toBe(true);
    await expect(
      Promise.resolve().then(() =>
        directMock.handlers.get(orchWorkspaceTeamSaveRpc.name)!(
          { workspaceId: "ws-team-1", config: attemptedUpdate, revision: null },
          { paseo: paseoWithWs },
        ),
      ),
    ).rejects.toMatchObject({ code: "ERR_CONFLICT" });
    await expect(
      Promise.resolve().then(() =>
        directMock.handlers.get(orchWorkspaceTeamSaveRpc.name)!(
          { workspaceId: "ws-team-1", config: attemptedUpdate, revision: "wrong-rev-000000" },
          { paseo: paseoWithWs },
        ),
      ),
    ).rejects.toMatchObject({ code: "ERR_CONFLICT" });
    const directRead = (await directMock.handlers.get(orchWorkspaceTeamReadRpc.name)!(
      { workspaceId: "ws-team-1" },
      { paseo: paseoWithWs },
    )) as { config: WorkspaceTeamConfig; revision: string };
    expect(directRead.config.topology.description).toBe("Workspace tailored topology");
    expect(directRead.revision).toBe(directSaved.revision);

    // 9. Direct fallback handlers fail closed when authoritative metadata is unavailable
    for (const mode of ["throw", "null"] as const) {
      const unavailableSetMetadata = vi.fn(async () => undefined);
      const unavailablePaseo = {
        ...mock.paseo,
        workspaces: {
          ref: (wsId: string) =>
            wsId === "ws-team-1"
              ? {
                  metadata: null,
                  current: () => null,
                  refresh: async () => {
                    if (mode === "throw") throw new Error("refresh failed");
                    return null;
                  },
                  setMetadata: unavailableSetMetadata,
                }
              : null,
          list: async () => ({ entries: [] }),
        },
      };
      await expect(
        Promise.resolve().then(() =>
          directMock.handlers.get(orchWorkspaceTeamSaveRpc.name)!(
            { workspaceId: "ws-team-1", config: attemptedUpdate, revision: null },
            { paseo: unavailablePaseo },
          ),
        ),
      ).rejects.toMatchObject({ code: "ERR_UNAVAILABLE" });
      expect(unavailableSetMetadata).not.toHaveBeenCalled();
      expect(
        (workspaceMetadata[WORKSPACE_TEAM_METADATA_KEY] as WorkspaceTeamConfig).topology.description,
      ).toBe("Workspace tailored topology");
    }
    await expect(
      Promise.resolve().then(() =>
        directMock.handlers.get(orchWorkspaceTeamSaveRpc.name)!(
          { workspaceId: "ws-missing", config: attemptedUpdate, revision: null },
          { paseo: paseoWithWs },
        ),
      ),
    ).rejects.toMatchObject({ code: "ERR_NOT_FOUND" });

    await engine.stop();
  });

  it("maps orch.catalog native profiles safely and resolves Captain launch from flat ready providers or native profileId", async () => {
    const repoRoot = await createTempRepo("dpo-ws-catalog-cap-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver();
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      sweepIntervalMs: 0,
      loadTeams: async () => ({ "default-dev": makeTopology() }),
    });
    await engine.start();
    const antCaps = {
      supportsReasoningEffort: true,
      supportsToolPolicies: true,
      supportsMcpServers: true,
      supportsAppendSystemPrompt: true,
    };
    driver.addProvider({
      hostId: "local",
      provider: "antigravity",
      ready: true,
      models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
      capabilities: antCaps,
    });

    const wsConfig: WorkspaceTeamConfig = {
      version: 1,
      id: "wst-cap-42",
      baseTemplate: "default-dev",
      topology: makeTopology({
        name: "ws-team-alpha",
        description: "Alpha workspace team",
        defaultMode: "contract",
        defaultGate: "auto",
        mergeStrategy: "merge",
        language: "en",
      }),
      createdAt: 1_735_300_000_000,
      updatedAt: 1_735_300_000_000,
    };
    const profileConfig: WorkspaceTeamConfig = {
      ...wsConfig,
      id: "wst-cap-profile",
      topology: {
        ...wsConfig.topology,
        defaultCaptainProfileId: "prof-cap-1",
      },
    };
    const missingProfileConfig: WorkspaceTeamConfig = {
      ...profileConfig,
      id: "wst-cap-missing-profile",
      topology: {
        ...wsConfig.topology,
        defaultCaptainProfileId: "prof-missing",
      },
    };
    const nativeCaptainProfile = {
      id: "prof-cap-1",
      name: "Workspace Captain",
      icon: "rocket",
      color: "#0088ff",
      provider: "antigravity",
      model: "gemini-4-neon",
      modeId: "agent",
      thinkingOptionId: "xhigh",
      featureValues: { streaming: true },
      options: { maxTokens: 8192 },
      systemPrompt: "Workspace captain extra prompt",
      notes: "Bound to ws-cap",
      mcpServers: { windows: { type: "http", url: "http://windows.test/mcp" } },
    };

    const mock = createMockServerContext();
    let configShouldThrow = false;
    const createdCalls: Array<{ workspaceId: string; options: Record<string, unknown> }> = [];
    const buildPaseo = (
      wsId: string,
      withConfig: boolean,
      config: WorkspaceTeamConfig = wsConfig,
    ) => ({
      ...mock.paseo,
      config: {
        get: async () => {
          if (configShouldThrow) throw new Error("config read error");
          return {
            config: {
              agentProfiles: [
                nativeCaptainProfile,
                {
                  // Invalid entry (missing provider) should be skipped
                  id: "bad-prof",
                  name: "Broken",
                },
              ],
            },
          };
        },
      },
      workspaces: {
        list: async () => ({
          entries: [
            {
              id: wsId,
              name: "repo",
              title: "Repo",
              workspaceDirectory: repoRoot,
              branch: "main",
              archivingAt: null,
              metadata: withConfig ? { [WORKSPACE_TEAM_METADATA_KEY]: config } : {},
            },
          ],
        }),
        ref: (id: string) => ({
          current: () => ({
            id,
            metadata: withConfig ? { [WORKSPACE_TEAM_METADATA_KEY]: config } : {},
          }),
          refresh: async () => ({
            id,
            metadata: withConfig ? { [WORKSPACE_TEAM_METADATA_KEY]: config } : {},
          }),
          agents: {
            create: async (options: Record<string, unknown>) => {
              createdCalls.push({ workspaceId: id, options });
              return { id: `ag-cap-${createdCalls.length}` };
            },
          },
        }),
      },
    });

    registerOrchestratorRpcHandlers(mock.server as never, { engine });

    // 1. orch.catalog maps valid native agentProfiles and safely skips invalid / failing reads
    const catalogHandler = mock.handlers.get(orchCatalogRpc.name)!;
    const cat = (await catalogHandler({}, { paseo: buildPaseo("ws-cap", true) })) as {
      profiles: Array<{
        id: string;
        provider: string;
        model?: string;
        thinkingOptionId?: string;
        systemPrompt?: string;
        mcpServers?: unknown;
      }>;
    };
    expect(cat.profiles).toHaveLength(1);
    expect(cat.profiles[0]).toMatchObject({
      id: "prof-cap-1",
      name: "Workspace Captain",
      icon: "rocket",
      color: "#0088ff",
      provider: "antigravity",
      model: "gemini-4-neon",
      modeId: "agent",
      thinkingOptionId: "xhigh",
      featureValues: { streaming: true },
      options: { maxTokens: 8192 },
      systemPrompt: "Workspace captain extra prompt",
      notes: "Bound to ws-cap",
      mcpServers: nativeCaptainProfile.mcpServers,
    });

    configShouldThrow = true;
    const catFallback = (await catalogHandler({}, { paseo: buildPaseo("ws-cap", true) })) as {
      profiles: unknown[];
    };
    expect(catFallback.profiles).toEqual([]);
    configShouldThrow = false;

    // 2. Captain without profileId selects the ready flat provider/model and sets orchestrator.teamConfigId
    const createHandler = mock.handlers.get(orchCaptainCreateRpc.name)!;
    const flatResult = (await createHandler(
      { workspaceId: "ws-cap" },
      { paseo: buildPaseo("ws-cap", true) },
    )) as { ok: boolean; provider: string; model: string };
    expect(flatResult).toMatchObject({
      ok: true,
      provider: "antigravity",
      model: "gemini-4-neon",
    });
    expect(createdCalls[0]?.options).toMatchObject({
      config: {
        provider: "antigravity/gemini-4-neon",
      },
      labels: {
        orchestrator: "conductor",
        "orchestrator.team": "ws-team-alpha",
        "orchestrator.mode": "contract",
        "orchestrator.gate": "auto",
        "orchestrator.teamConfigId": "wst-cap-42",
      },
      metadata: {
        "orchestrator.captain": true,
        "orchestrator.team": "ws-team-alpha",
        "orchestrator.mode": "contract",
        "orchestrator.gate": "auto",
        "orchestrator.teamConfigId": "wst-cap-42",
      },
    });
    const flatLabels = createdCalls[0]?.options.labels as Record<string, unknown>;
    const flatMetadata = createdCalls[0]?.options.metadata as Record<string, unknown>;
    expect(flatLabels["orchestrator.captainProfileId"]).toBeUndefined();
    expect(flatMetadata["orchestrator.captainProfileId"]).toBeUndefined();
    const cfg0 = createdCalls[0]?.options.config as Record<string, unknown>;
    expect(cfg0.modeId).toBeUndefined();
    expect(cfg0.thinkingOptionId).toBeUndefined();
    expect(cfg0.featureValues).toBeUndefined();
    expect(cfg0.options).toBeUndefined();
    expect(cfg0.systemPrompt).toBeUndefined();
    expect(cfg0.mcpServers).toBeUndefined();

    // 3. No workspace config -> falls back to global defaults without teamConfigId
    await createHandler({ workspaceId: "ws-global" }, { paseo: buildPaseo("ws-global", false) });
    const globalMeta = createdCalls[1]?.options.metadata as Record<string, unknown>;
    const globalLabels = createdCalls[1]?.options.labels as Record<string, unknown>;
    const globalCfg = createdCalls[1]?.options.config as Record<string, unknown>;
    expect(globalMeta["orchestrator.teamConfigId"]).toBeUndefined();
    expect(globalLabels["orchestrator.teamConfigId"]).toBeUndefined();
    expect(globalCfg.modeId).toBeUndefined();
    expect(globalCfg.featureValues).toBeUndefined();
    expect(globalCfg.options).toBeUndefined();
    expect(globalCfg.systemPrompt).toBeUndefined();

    // 4. Non-matching teamName falls back to global template without teamConfigId
    await createHandler(
      { workspaceId: "ws-cap", teamName: "mixed-team" },
      { paseo: buildPaseo("ws-cap", true) },
    );
    const mismatchMeta = createdCalls[2]?.options.metadata as Record<string, unknown>;
    expect(mismatchMeta["orchestrator.team"]).toBe("mixed-team");
    expect(mismatchMeta["orchestrator.teamConfigId"]).toBeUndefined();

    // 5. Without profileId, thinking is validated against the live ready provider snapshot and kept
    const paseoWithSnapshot = {
      ...buildPaseo("ws-cap", true),
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "antigravity",
              enabled: true,
              status: "ready",
              models: [
                {
                  id: "gemini-4-neon",
                  label: "Gemini 4 Neon",
                  isSelectable: true,
                  thinkingOptions: [{ id: "high" }, { id: "xhigh" }],
                },
              ],
            },
          ],
        }),
      },
    };
    await createHandler(
      { workspaceId: "ws-cap", thinking: "xhigh" },
      { paseo: paseoWithSnapshot },
    );
    expect(createdCalls[3]?.options).toMatchObject({
      config: {
        provider: "antigravity/gemini-4-neon",
        thinkingOptionId: "xhigh",
      },
      metadata: {
        "orchestrator.teamConfigId": "wst-cap-42",
      },
    });
    const snapCfg = createdCalls[3]?.options.config as Record<string, unknown>;
    expect(snapCfg.modeId).toBeUndefined();
    expect(snapCfg.thinkingOptionId).toBe("xhigh");
    expect(snapCfg.featureValues).toBeUndefined();
    expect(snapCfg.options).toBeUndefined();
    expect(snapCfg.systemPrompt).toBeUndefined();

    // 6. Workspace topology defaultCaptainProfileId copies every native AgentProfile
    // field without replacing its systemPrompt, and binds the selected profileId.
    const capabilities = {
      supportsReasoningEffort: true,
      supportsToolPolicies: true,
      supportsMcpServers: true,
      supportsAppendSystemPrompt: true,
    };
    driver.addProvider({
      hostId: "local",
      provider: "antigravity",
      ready: true,
      models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
      capabilities,
    });
    const beforeProfileCaptain = createdCalls.length;
    const profileResult = (await createHandler(
      { workspaceId: "ws-cap" },
      { paseo: buildPaseo("ws-cap", true, profileConfig) },
    )) as { ok: boolean; provider: string; model: string };
    expect(profileResult).toMatchObject({
      ok: true,
      provider: "antigravity",
      model: "gemini-4-neon",
    });
    const profileOptions = createdCalls[beforeProfileCaptain]?.options as Record<string, unknown>;
    expect(profileOptions.labels).toMatchObject({
      orchestrator: "conductor",
      "orchestrator.team": "ws-team-alpha",
      "orchestrator.teamConfigId": "wst-cap-profile",
      "orchestrator.captainProfileId": "prof-cap-1",
    });
    expect(profileOptions.metadata).toMatchObject({
      "orchestrator.captain": true,
      "orchestrator.teamConfigId": "wst-cap-profile",
      "orchestrator.captainProfileId": "prof-cap-1",
      "hostId": "local",
    });
    expect(profileOptions.config).toEqual({
      provider: "antigravity/gemini-4-neon",
      thinkingOptionId: "xhigh",
      modeId: "agent",
      featureValues: { streaming: true },
      options: { maxTokens: 8192 },
      systemPrompt: "Workspace captain extra prompt",
      mcpServers: nativeCaptainProfile.mcpServers,
    });
    expect((profileOptions.config as Record<string, unknown>).systemPrompt).toBe(
      nativeCaptainProfile.systemPrompt,
    );

    // 7. Missing native profileId (or unreadable config) rejects ERR_ROLE_UNRESOLVED
    // and never falls back to a ready provider/model or first-provider default.
    const beforeMissingProfile = createdCalls.length;
    await expect(
      Promise.resolve().then(() =>
        createHandler(
          { workspaceId: "ws-cap" },
          { paseo: buildPaseo("ws-cap", true, missingProfileConfig) },
        ),
      ),
    ).rejects.toMatchObject({ code: "ERR_ROLE_UNRESOLVED" });
    await expect(
      Promise.resolve().then(() =>
        createHandler(
          { workspaceId: "ws-cap", profileId: "prof-missing" },
          { paseo: buildPaseo("ws-cap", true) },
        ),
      ),
    ).rejects.toMatchObject({ code: "ERR_ROLE_UNRESOLVED" });
    configShouldThrow = true;
    await expect(
      Promise.resolve().then(() =>
        createHandler(
          { workspaceId: "ws-cap" },
          { paseo: buildPaseo("ws-cap", true, profileConfig) },
        ),
      ),
    ).rejects.toMatchObject({ code: "ERR_ROLE_UNRESOLVED" });
    configShouldThrow = false;
    expect(createdCalls).toHaveLength(beforeMissingProfile);

    // 8. With only openai ready, flat ready provider selection uses the first ready
    // catalog entry with no profile-derived fields or route fallback.
    driver.addProvider({
      hostId: "local",
      provider: "openai",
      ready: true,
      models: [{ id: "gpt-5", label: "GPT-5" }],
      capabilities,
    });
    driver.addProvider({
      hostId: "local",
      provider: "antigravity",
      ready: false,
      models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
      capabilities,
    });
    const beforeCrossProvider = createdCalls.length;
    await createHandler({ workspaceId: "ws-cap" }, { paseo: buildPaseo("ws-cap", true) });
    const crossProviderOptions = createdCalls[beforeCrossProvider]?.options as Record<string, unknown>;
    const crossProviderConfig = crossProviderOptions.config as Record<string, unknown>;
    expect(crossProviderConfig).toMatchObject({
      provider: "openai/gpt-5",
    });
    expect(crossProviderConfig.thinkingOptionId).toBeUndefined();
    expect(crossProviderConfig.modeId).toBeUndefined();
    expect(crossProviderConfig.featureValues).toBeUndefined();
    expect(crossProviderConfig.options).toBeUndefined();
    expect(crossProviderConfig.systemPrompt).toBeUndefined();

    await engine.stop();
  });

  it("hooks: captain open catalog includes workspace team and member open uses run.teamTopology snapshot", async () => {
    const repoRoot = await createTempRepo("dpo-ws-hooks-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    let globalTeams: Record<string, ReturnType<typeof makeTopology>> = {
      "default-dev": makeTopology({ description: "Global default description" }),
    };
    const engine = new OrchestratorEngine({
      store,
      driver: new MockHostDriver(),
      worktrees,
      verifier,
      mergeQueue,
      sweepIntervalMs: 0,
      loadTeams: async () => globalTeams,
    });
    const router = new ToolRouter(engine);
    await engine.start();

    const wsConfig: WorkspaceTeamConfig = {
      version: 1,
      id: "wst-hook-1",
      baseTemplate: "default-dev",
      topology: makeTopology({
        name: "ws-special-team",
        description: "WORKSPACE_CATALOG_DESC_TOKEN",
        defaultMode: "contract",
        defaultGate: "auto",
      }),
      createdAt: 1_735_300_000_000,
      updatedAt: 1_735_300_000_000,
    };

    const run = await engine.createRun({
      runId: "run-ws-hook",
      repoRoot,
      teamName: wsConfig.topology.name,
      teamTopology: wsConfig.topology,
      captainRef: { hostId: "local", workspaceId: "ws-hook", agentId: "cap-hook" },
    });

    // Wipe global teams to prove member open reads run.teamTopology snapshot
    globalTeams = {};

    const mock = createMockServerContext();
    const hooksHandle = registerOrchestratorHooks(mock.server as never, {
      engine,
      router,
      resolveWorkspaceTeam: async (workspaceId) =>
        workspaceId === "ws-hook" ? wsConfig : null,
    });
    const openHook = mock.hooks.get("agent.open.before")![0]!;

    // 1. Captain open includes workspace team in static catalog and binding note fallback
    const capRes = (await openHook(
      {
        request: {
          agentId: "cap-hook",
          workspaceId: "ws-hook",
          provider: "antigravity",
          cwd: repoRoot,
          reason: "initial",
          purpose: "chat",
          title: "WS Captain",
          labels: { orchestrator: "captain" },
          metadata: { "orchestrator.captain": true },
          capabilities: {
            appendSystemPrompt: true,
            tools: true,
            mcpServers: true,
            disabledTools: [],
          },
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: mock.paseo },
    )) as { appendSystemPrompt: string[] };
    const capJoined = capRes.appendSystemPrompt.join("\n");
    expect(capRes.appendSystemPrompt[0]).toContain("ws-special-team");
    expect(capRes.appendSystemPrompt[0]).toContain("WORKSPACE_CATALOG_DESC_TOKEN");
    expect(capJoined).toContain("contract");
    expect(capJoined).toContain("auto");

    // 2. Member open uses run.teamTopology snapshot even when loadTeams returns {}
    const memRes = (await openHook(
      {
        request: {
          agentId: "mem-hook",
          workspaceId: "ws-hook",
          provider: "openai",
          cwd: repoRoot,
          reason: "initial",
          purpose: "task",
          title: "architect",
          labels: {
            orchestrator: "member",
            "orchestrator.run": run.runId,
            "orchestrator.role": "engineer",
          },
          metadata: {},
          capabilities: {
            appendSystemPrompt: true,
            tools: true,
            mcpServers: true,
            disabledTools: [],
          },
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: mock.paseo },
    )) as { appendSystemPrompt: string[] };
    const memPrompt = memRes.appendSystemPrompt.join("\n");
    expect(memPrompt).toContain("engineer");
    expect(memPrompt).toContain("Implements task slices and flushes work incrementally.");

    // 3. Binding note does not mix workspace defaults when metadata names another team
    const mismatchRes = (await openHook(
      {
        request: {
          agentId: "cap-hook-mismatch",
          workspaceId: "ws-hook",
          provider: "antigravity",
          cwd: repoRoot,
          reason: "initial",
          purpose: "chat",
          title: "Mismatched Team Captain",
          labels: { orchestrator: "captain" },
          metadata: {
            "orchestrator.captain": true,
            "orchestrator.team": "mixed-team",
          },
          capabilities: {
            appendSystemPrompt: true,
            tools: true,
            mcpServers: true,
            disabledTools: [],
          },
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: mock.paseo },
    )) as { appendSystemPrompt: string[] };
    const mismatchNote = mismatchRes.appendSystemPrompt.find((entry) =>
      entry.includes('"mixed-team"'),
    );
    expect(mismatchNote).toBeDefined();
    expect(mismatchNote).not.toContain('"contract"');
    expect(mismatchNote).not.toContain('"auto"');

    hooksHandle.dispose();
    await engine.stop();
  });

  it("M1-4: orch.teams.assist returns jobId immediately, polls status to terminal states, serializes per agentId, and enforces TTL/capacity", async () => {
    const repoRoot = await createTempRepo("dpo-m1-4-assist-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver();
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      sweepIntervalMs: 0,
      loadTeams: async () => ({ "default-dev": makeTopology() }),
    });
    await engine.start();

    let currentNow = 1_700_000_000_000;
    const sendOrder: string[] = [];
    const deferredTurns: Array<{
      agentId: string;
      resolve: (status: "completed" | "failed" | "canceled" | "timeout") => void;
    }> = [];
    const timelineEntriesByAgent = new Map<
      string,
      Array<{ seqEnd: number; item: { type: string; messageId?: string; text?: string } }>
    >();
    let seqCounter = 0;
    let shouldFailNextSend = false;

    const fakePaseo = {
      workspaces: {
        list: async () => ({
          entries: [
            {
              id: "ws-assist",
              name: "assist-ws",
              title: "Assist WS",
              workspaceDirectory: repoRoot,
              archivingAt: null,
            },
          ],
        }),
        ref: (wsId: string) => ({
          id: wsId,
          agents: {
            create: async () => ({
              id: "designer-new-1",
              workspaceId: wsId,
            }),
          },
        }),
      },
      agents: {
        ref: (agentId: string) => ({
          id: agentId,
          current: () => ({
            id: agentId,
            status: "idle",
            archivedAt: null,
          }),
          refresh: async () => ({
            agent: {
              id: agentId,
              status: "idle",
              archivedAt: null,
            },
          }),
          timeline: {
            refetch: async () => ({
              entries: timelineEntriesByAgent.get(agentId) ?? [],
            }),
          },
          send: async (message: string) => {
            if (shouldFailNextSend) {
              shouldFailNextSend = false;
              throw new Error("send boom");
            }
            sendOrder.push(message);
          },
        }),
        subscribe: () => () => undefined,
        list: async () => [],
      },
      hosts: { list: async () => ({ self: { id: "local", label: "Local" }, hosts: [] }) },
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "openai",
              enabled: true,
              status: "ready",
              models: [
                {
                  id: "gpt-5",
                  label: "GPT-5",
                  isSelectable: true,
                  thinkingOptions: [{ id: "high" }],
                },
              ],
            },
          ],
        }),
      },
    };

    const mock = createMockServerContext();
    const rpcHandle = registerOrchestratorRpcHandlers(mock.server as never, {
      engine,
      assistJobTtlMs: 1_000,
      assistJobMaxEntries: 2,
      now: () => currentNow,
      waitForTurn: (agentId) =>
        new Promise<"completed" | "failed" | "canceled" | "timeout">((resolve) => {
          deferredTurns.push({ agentId, resolve });
        }),
    });

    const invokeAssist = (input: Record<string, unknown>) =>
      mock.handlers.get(orchTeamsAssistRpc.name)!(input, { paseo: fakePaseo }) as Promise<{
        ok: boolean;
        jobId: string;
        status: string;
        agentId: string;
        workspaceId: string;
        reply?: string;
        teams?: unknown[];
        updated?: boolean;
        turnStatus?: string;
        error?: string;
      }>;
    const invokeStatus = (jobId: string) =>
      Promise.resolve().then(() =>
        mock.handlers.get(orchTeamsAssistStatusRpc.name)!({ jobId }, { paseo: fakePaseo }),
      ) as Promise<{
        ok: boolean;
        jobId: string;
        status: string;
        agentId: string;
        workspaceId: string;
        reply?: string;
        teams?: unknown[];
        updated?: boolean;
        turnStatus?: string;
        error?: string;
      }>;

    // Helper to wait briefly until deferred turn queue reaches expected length
    const waitForTurns = async (count: number) => {
      for (let i = 0; i < 50 && deferredTurns.length < count; i += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(deferredTurns.length).toBeGreaterThanOrEqual(count);
    };

    // 1. Unknown jobId returns ERR_NOT_FOUND
    await expect(invokeStatus("assist-does-not-exist")).rejects.toMatchObject({
      code: "ERR_NOT_FOUND",
    });

    // 2. Default async return: returns jobId & status=running immediately without blocking on waitForTurn
    const startMs = Date.now();
    const job1Start = await invokeAssist({
      workspaceId: "ws-assist",
      message: "first design request",
    });
    expect(Date.now() - startMs).toBeLessThan(500);
    expect(job1Start).toMatchObject({
      ok: true,
      status: "running",
      agentId: "designer-new-1",
      workspaceId: "ws-assist",
    });
    expect(job1Start.jobId).toMatch(/^assist-/);
    expect((await invokeStatus(job1Start.jobId)).status).toBe("running");

    await waitForTurns(1);

    // 3. Same agentId serialization: second request returns running immediately but does NOT call send() until first finishes
    const job2Start = await invokeAssist({
      workspaceId: "ws-assist",
      agentId: "designer-new-1",
      async: true,
      message: "second design request",
    });
    expect(job2Start.status).toBe("running");
    expect(job2Start.jobId).not.toBe(job1Start.jobId);
    await new Promise((r) => setTimeout(r, 20));
    expect(sendOrder).toEqual(["first design request"]);
    expect(deferredTurns).toHaveLength(1);

    // Complete job1 while simulating a saved team mutation and a new assistant message
    const updatedTeams = [
      ...DEFAULT_LOGICAL_TEAMS,
      { ...DEFAULT_LOGICAL_TEAMS[0]!, name: "m1-4-added-team" },
    ];
    await rpcHandle.saveTeams(updatedTeams);
    seqCounter += 1;
    timelineEntriesByAgent.set("designer-new-1", [
      {
        seqEnd: seqCounter,
        item: { type: "assistant_message", messageId: "m-1", text: "Updated team catalog!" },
      },
    ]);
    deferredTurns.shift()!.resolve("completed");

    // Poll job1 until terminal completed
    let job1Done = await invokeStatus(job1Start.jobId);
    for (let i = 0; i < 50 && job1Done.status === "running"; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
      job1Done = await invokeStatus(job1Start.jobId);
    }
    expect(job1Done).toMatchObject({
      ok: true,
      jobId: job1Start.jobId,
      status: "completed",
      turnStatus: "completed",
      agentId: "designer-new-1",
      reply: "Updated team catalog!",
      updated: true,
    });
    expect(Array.isArray(job1Done.teams)).toBe(true);

    // Now job2 should have acquired the lock and sent its message
    await waitForTurns(1);
    expect(sendOrder).toEqual(["first design request", "second design request"]);

    // Resolve job2 as timeout
    deferredTurns.shift()!.resolve("timeout");
    let job2Done = await invokeStatus(job2Start.jobId);
    for (let i = 0; i < 50 && job2Done.status === "running"; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
      job2Done = await invokeStatus(job2Start.jobId);
    }
    expect(job2Done).toMatchObject({
      ok: true,
      jobId: job2Start.jobId,
      status: "timeout",
      turnStatus: "timeout",
      updated: false,
    });
    expect(job2Done.reply).toContain("timed out");
    expect(job2Done.reply).not.toMatch(/[\u4e00-\u9fff]/);

    // 4. Failed state when waitForTurn returns "failed" + bounded fast-wait (waitMs)
    const job3Fast = invokeAssist({
      workspaceId: "ws-assist",
      agentId: "designer-new-1",
      waitMs: 2_000,
      message: "fast fail request",
    });
    await waitForTurns(1);
    deferredTurns.shift()!.resolve("failed");
    const job3Done = await job3Fast;
    expect(job3Done).toMatchObject({
      ok: true,
      status: "failed",
      turnStatus: "failed",
      updated: false,
    });
    // Because maxEntries=2 and job1/job2/job3 are all terminal, oldest (job1) was evicted
    await expect(invokeStatus(job1Start.jobId)).rejects.toMatchObject({
      code: "ERR_NOT_FOUND",
    });

    // 5. Failed state when send() throws inside background job
    shouldFailNextSend = true;
    const job4Start = await invokeAssist({
      workspaceId: "ws-assist",
      agentId: "designer-new-1",
      message: "send error request",
    });
    let job4Done = await invokeStatus(job4Start.jobId);
    for (let i = 0; i < 50 && job4Done.status === "running"; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
      job4Done = await invokeStatus(job4Start.jobId);
    }
    expect(job4Done).toMatchObject({
      ok: true,
      status: "failed",
      turnStatus: "failed",
    });
    expect(job4Done.error).toContain("send boom");
    // Drain the unused waitForTurn entry created before send() threw in job4.
    deferredTurns.splice(0, deferredTurns.length);

    // 6. TTL expiry cleanup removes terminal jobs once clock advances past assistJobTtlMs
    currentNow += 2_000;
    await expect(invokeStatus(job3Done.jobId)).rejects.toMatchObject({
      code: "ERR_NOT_FOUND",
    });
    await expect(invokeStatus(job4Start.jobId)).rejects.toMatchObject({
      code: "ERR_NOT_FOUND",
    });

    // 7. Bounded fast-wait (waitMs) elapsing while turn is still pending returns running cleanly,
    //    and polling subsequently observes the "canceled" terminal state.
    const waitStartMs = Date.now();
    const job5Wait = await invokeAssist({
      workspaceId: "ws-assist",
      agentId: "designer-new-1",
      waitMs: 25,
      message: "bounded wait then cancel",
    });
    expect(Date.now() - waitStartMs).toBeLessThan(500);
    expect(job5Wait.status).toBe("running");
    await waitForTurns(1);
    deferredTurns.shift()!.resolve("canceled");
    let job5Done = await invokeStatus(job5Wait.jobId);
    for (let i = 0; i < 50 && job5Done.status === "running"; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
      job5Done = await invokeStatus(job5Wait.jobId);
    }
    expect(job5Done).toMatchObject({
      ok: true,
      jobId: job5Wait.jobId,
      status: "canceled",
      turnStatus: "canceled",
      updated: false,
    });
    expect(job5Done.reply).toContain("canceled");
    expect(job5Done.reply).not.toMatch(/[\u4e00-\u9fff]/);

    // 8. Eviction order regression (REV-M1-4-02): a long-running job started earlier that completes
    //    AFTER a younger terminal job must be retained over the older-completed job when capacity is exceeded.
    //    Start long-running jobA (createdAt=t0) and younger jobB (createdAt=t0+10), complete jobB first (t0+20),
    //    complete jobA second (t0+30), then create jobC (t0+40) so capacity=2 forces eviction of jobB (not jobA).
    currentNow += 10_000;
    const jobA = await invokeAssist({
      workspaceId: "ws-assist",
      agentId: "designer-long-a",
      message: "long job A",
    });
    currentNow += 10;
    const jobB = await invokeAssist({
      workspaceId: "ws-assist",
      agentId: "designer-short-b",
      message: "short job B",
    });
    await waitForTurns(2);
    const idxB = deferredTurns.findIndex((t) => t.agentId === "designer-short-b");
    expect(idxB).toBeGreaterThanOrEqual(0);
    currentNow += 10;
    deferredTurns.splice(idxB, 1)[0]!.resolve("completed");
    let jobBDone = await invokeStatus(jobB.jobId);
    for (let i = 0; i < 50 && jobBDone.status === "running"; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
      jobBDone = await invokeStatus(jobB.jobId);
    }
    expect(jobBDone.status).toBe("completed");

    const idxA = deferredTurns.findIndex((t) => t.agentId === "designer-long-a");
    expect(idxA).toBeGreaterThanOrEqual(0);
    currentNow += 10;
    deferredTurns.splice(idxA, 1)[0]!.resolve("completed");
    let jobADone = await invokeStatus(jobA.jobId);
    for (let i = 0; i < 50 && jobADone.status === "running"; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
      jobADone = await invokeStatus(jobA.jobId);
    }
    expect(jobADone.status).toBe("completed");

    currentNow += 10;
    const jobC = await invokeAssist({
      workspaceId: "ws-assist",
      agentId: "designer-new-c",
      message: "evicting job C",
    });
    expect(jobC.status).toBe("running");
    // jobB completed earlier than jobA so jobB must be evicted while jobA & jobC remain.
    await expect(invokeStatus(jobB.jobId)).rejects.toMatchObject({
      code: "ERR_NOT_FOUND",
    });
    expect((await invokeStatus(jobA.jobId)).status).toBe("completed");
    expect((await invokeStatus(jobC.jobId)).status).toBe("running");
    await waitForTurns(1);
    deferredTurns.shift()!.resolve("completed");

    // 9. Upfront agent API check (REV-M1-4-03): missing paseo.agents.ref fails fast with ERR_UNAVAILABLE
    //    before creating a new Designer agent.
    let createdCount = 0;
    const noAgentsPaseo = {
      workspaces: {
        list: fakePaseo.workspaces.list,
        ref: (wsId: string) => ({
          id: wsId,
          agents: {
            create: async () => {
              createdCount += 1;
              return { id: "should-not-exist", workspaceId: wsId };
            },
          },
        }),
      },
      hosts: fakePaseo.hosts,
    };
    await expect(
      mock.handlers.get(orchTeamsAssistRpc.name)!(
        { workspaceId: "ws-assist", message: "create without agents api" },
        { paseo: noAgentsPaseo },
      ),
    ).rejects.toMatchObject({ code: "ERR_UNAVAILABLE" });
    expect(createdCount).toBe(0);

    rpcHandle.dispose();
    await engine.stop();
  });

  it("v1.1 end-to-end: auto-naming on brief, customDisplayName preservation, and waitingTaskCount projection in orch_run/orch_status/orch.runs.list", async () => {
    const repoRoot = await createTempRepo("dpo-v11-wiring-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver();
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      sweepIntervalMs: 0,
      loadTeams: async () => ({ "default-dev": makeTopology() }),
    });
    const router = new ToolRouter(engine);
    await engine.start();

    const mock = createMockServerContext();
    const rpcHandle = registerOrchestratorRpcHandlers(mock.server as never, {
      engine,
    });
    const captainRef: AgentRef = { hostId: "local", workspaceId: "ws-1", agentId: "cap-v11" };

    // 1) Auto-named run: brief derives readable displayName and exposes it in orch_run / orch_status / orch.runs.list
    const autoCreate = await router.handleCaptainTool(
      "orch_run",
      {
        action: "create",
        teamName: "default-dev",
        mode: "contract",
        gate: "brief-confirm",
        language: "zh",
        repoRoot,
        // This projection fixture manually seeds one waiting business task below.
        testAuthorExempt: true,
      },
      captainRef,
    );
    expect(autoCreate.isError).toBeFalsy();
    const autoCreateData = autoCreate.data as {
      runId: string;
      displayName: string;
      customDisplayName: boolean;
    };
    expect(autoCreateData.customDisplayName).toBe(false);
    expect(autoCreateData.displayName).toBe("default-dev");

    const autoBrief = await router.handleCaptainTool(
      "orch_run",
      {
        action: "brief",
        runId: autoCreateData.runId,
        title: "修复登录并发竞态",
        goal: "修复多端同时刷新 token 导致的登出问题",
        acceptance: ["单测全绿"],
      },
      captainRef,
    );
    expect(autoBrief.isError).toBeFalsy();
    const autoBriefData = autoBrief.data as {
      displayName: string;
      customDisplayName: boolean;
    };
    expect(autoBriefData.customDisplayName).toBe(false);
    expect(autoBriefData.displayName).toContain("修复登录并发竞态");
    expect(autoBriefData.displayName).toContain("L3");

    const autoStatus = await router.handleCaptainTool(
      "orch_status",
      { runId: autoCreateData.runId },
      captainRef,
    );
    expect((autoStatus.data as { displayName: string }).displayName).toBe(
      autoBriefData.displayName,
    );

    // 2) Custom-named run: explicit displayName sets customDisplayName=true and brief without displayName does not overwrite it
    const customCreate = await router.handleCaptainTool(
      "orch_run",
      {
        action: "create",
        teamName: "default-dev",
        displayName: "发布护航专班",
        mode: "contract",
        gate: "brief-confirm",
        language: "zh",
        repoRoot,
      },
      captainRef,
    );
    const customCreateData = customCreate.data as {
      runId: string;
      displayName: string;
      customDisplayName: boolean;
    };
    expect(customCreateData.customDisplayName).toBe(true);
    expect(customCreateData.displayName).toBe("发布护航专班");

    const customBrief = await router.handleCaptainTool(
      "orch_run",
      {
        action: "brief",
        runId: customCreateData.runId,
        title: "完全不同的标题不应覆盖自定义名",
        goal: "验证自定义名称不会被覆盖",
        acceptance: ["自定义名保持不变"],
      },
      captainRef,
    );
    expect((customBrief.data as { displayName: string }).displayName).toBe("发布护航专班");
    expect((customBrief.data as { customDisplayName: boolean }).customDisplayName).toBe(true);

    // 3) waiting_dependency task/lease projects into waitingTaskCount (and not active/stalled) in orch.runs.list
    await store.withRunLock(autoCreateData.runId, async () => {
      const s = (await store.loadSnapshot(autoCreateData.runId))!;
      const added = addTasksToRun(
        { ...s, status: "active" },
        [makeTaskInput({ id: "t-wait", title: "Wait for upstream", role: "engineer-1" })],
        engine.now(),
      );
      if (!added.ok) throw new Error(added.error.message);
      const tWait = added.value.state.tasks["t-wait"]!;
      await engine.persistAndEmit(
        {
          ...added.value.state,
          tasks: {
            ...added.value.state.tasks,
            "t-wait": {
              ...tWait,
              status: "waiting_dependency",
              activeAttemptId: "att-wait-1",
              leaseEpoch: 1,
            },
          },
          leases: {
            "att-wait-1": {
              attemptId: "att-wait-1",
              taskId: "t-wait",
              role: "engineer-1",
              agentRef: { hostId: "local", workspaceId: "ws-1", agentId: "ag-w1" },
              leaseEpoch: 1,
              contractRevision: 1,
              baseCommit: "abc123",
              worktreePath: null,
              branchName: null,
              status: "waiting_dependency",
              startedAt: engine.now(),
              lastActivityAt: engine.now(),
              remindersSent: 0,
              degradedCapabilities: [],
            },
          },
        },
        [],
      );
    });

    const listRes = (await mock.handlers.get(orchRunsListRpc.name)!(
      { includeClosed: true },
      { paseo: mock.paseo },
    )) as {
      runs: Array<{
        runId: string;
        displayName?: string;
        customDisplayName: boolean;
        activeTaskCount: number;
        stalledTaskCount: number;
        waitingTaskCount: number;
      }>;
    };
    const autoRow = listRes.runs.find((r) => r.runId === autoCreateData.runId)!;
    expect(autoRow.displayName).toBe(autoBriefData.displayName);
    expect(autoRow.customDisplayName).toBe(false);
    expect(autoRow.waitingTaskCount).toBe(1);
    expect(autoRow.activeTaskCount).toBe(0);
    expect(autoRow.stalledTaskCount).toBe(0);

    const customRow = listRes.runs.find((r) => r.runId === customCreateData.runId)!;
    expect(customRow.displayName).toBe("发布护航专班");
    expect(customRow.customDisplayName).toBe(true);

    rpcHandle.dispose();
    await engine.stop();
  });

  it("v1.1 regression: legacy snapshot/RunSummary compatibility, whitespace-only displayName non-override, and brief-level custom displayName preservation", async () => {
    // 1) RunSummarySchema parses historical entries missing displayName, customDisplayName, and waitingTaskCount
    const parsedLegacy = RunSummarySchema.parse({
      runId: "run-legacy-rpc",
      teamName: "legacy-team",
      mode: "team",
      gate: "auto",
      status: "active",
      repoRoot: "/repo",
      baseBranch: "main",
      integrationBranch: "orch/run-legacy-rpc/main",
      taskCount: 2,
      activeTaskCount: 1,
      stalledTaskCount: 0,
      activeMemberCount: 1,
      pendingApprovalCount: 0,
      updatedAt: 1000,
    });
    expect(parsedLegacy.displayName).toBeUndefined();
    expect(parsedLegacy.customDisplayName).toBe(false);
    expect(parsedLegacy.waitingTaskCount).toBe(0);

    const repoRoot = await createTempRepo("dpo-v11-legacy-");
    tempDirs.push(repoRoot);
    const runsDir = path.join(repoRoot, ".orchestrator", "runs");
    const store = new FsStore(runsDir);
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver();
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      sweepIntervalMs: 0,
      loadTeams: async () => ({ "default-dev": makeTopology() }),
    });
    const router = new ToolRouter(engine);
    await engine.start();

    const mock = createMockServerContext();
    const rpcHandle = registerOrchestratorRpcHandlers(mock.server as never, {
      engine,
    });
    const captainRef: AgentRef = { hostId: "local", workspaceId: "ws-1", agentId: "cap-v11-r1" };

    // 2) On-disk legacy snapshot.json without displayName / customDisplayName loads cleanly & falls back to teamName
    const seededRes = await router.handleCaptainTool(
      "orch_run",
      {
        action: "create",
        teamName: "default-dev",
        mode: "team",
        gate: "auto",
        language: "zh",
        repoRoot,
      },
      captainRef,
    );
    expect(seededRes.isError).toBeFalsy();
    const legacyRunId = (seededRes.data as { runId: string }).runId;
    const snapshotPath = path.join(runsDir, legacyRunId, "snapshot.json");
    const rawSnapshot = JSON.parse(await fs.readFile(snapshotPath, "utf8")) as Record<string, unknown>;
    delete rawSnapshot.displayName;
    delete rawSnapshot.customDisplayName;
    await fs.writeFile(snapshotPath, JSON.stringify(rawSnapshot, null, 2), "utf8");

    const legacyLoaded = await store.loadSnapshot(legacyRunId);
    expect(legacyLoaded).not.toBeNull();
    expect(legacyLoaded!.displayName).toBeUndefined();
    expect(legacyLoaded!.customDisplayName).toBe(false);

    const legacyStatus = await router.handleCaptainTool(
      "orch_status",
      { runId: legacyRunId },
      captainRef,
    );
    expect(legacyStatus.isError).toBeFalsy();
    expect((legacyStatus.data as { displayName: string }).displayName).toBe("default-dev");
    expect((legacyStatus.data as { customDisplayName: boolean }).customDisplayName).toBe(false);

    // 3) Whitespace-only displayName on create & brief does not override auto-derivation
    const wsCreate = await router.handleCaptainTool(
      "orch_run",
      {
        action: "create",
        teamName: "default-dev",
        displayName: "   ",
        mode: "contract",
        gate: "brief-confirm",
        language: "zh",
        repoRoot,
      },
      captainRef,
    );
    const wsCreateData = wsCreate.data as {
      runId: string;
      displayName: string;
      customDisplayName: boolean;
    };
    expect(wsCreateData.customDisplayName).toBe(false);
    expect(wsCreateData.displayName).toBe("default-dev");

    const wsBrief = await router.handleCaptainTool(
      "orch_run",
      {
        action: "brief",
        runId: wsCreateData.runId,
        displayName: "   \t  ",
        title: "优化缓存失效策略",
        goal: "修复多节点缓存一致性问题",
        acceptance: ["单测通过"],
      },
      captainRef,
    );
    const wsBriefData = wsBrief.data as {
      displayName: string;
      customDisplayName: boolean;
    };
    expect(wsBriefData.customDisplayName).toBe(false);
    expect(wsBriefData.displayName).toContain("优化缓存失效策略");

    // 4) Brief-level explicit displayName sets customDisplayName=true and is preserved on a second brief
    const briefCustom1 = await router.handleCaptainTool(
      "orch_run",
      {
        action: "brief",
        runId: wsCreateData.runId,
        displayName: "缓存一致性专班",
        title: "第一版简报",
        goal: "首轮目标",
        acceptance: ["通过"],
      },
      captainRef,
    );
    expect((briefCustom1.data as { displayName: string }).displayName).toBe("缓存一致性专班");
    expect((briefCustom1.data as { customDisplayName: boolean }).customDisplayName).toBe(true);

    const briefCustom2 = await router.handleCaptainTool(
      "orch_run",
      {
        action: "brief",
        runId: wsCreateData.runId,
        title: "第二版完全不同的标题",
        goal: "不应覆盖 brief 级自定义名称",
        acceptance: ["通过"],
      },
      captainRef,
    );
    expect((briefCustom2.data as { displayName: string }).displayName).toBe("缓存一致性专班");
    expect((briefCustom2.data as { customDisplayName: boolean }).customDisplayName).toBe(true);

    // 5) Direct submitRunBrief regression (F-04): corrupted whitespace-only custom displayName falls back to derivation
    const corruptedState = {
      ...(await store.loadSnapshot(wsCreateData.runId))!,
      displayName: "   ",
      customDisplayName: true,
    };
    const res = submitRunBrief(
      corruptedState,
      {
        title: "清理空白名称回归",
        goal: "空白自定义名应回退自动派生",
        acceptance: ["单测通过"],
        estimatedRoles: [],
        risks: [],
      },
      engine.now(),
    );
    if (!res.ok) throw new Error(res.error.message);
    expect(res.value.state.customDisplayName).toBe(false);
    expect(res.value.state.displayName).toContain("清理空白名称回归");

    const listRes = (await mock.handlers.get(orchRunsListRpc.name)!(
      { includeClosed: true },
      { paseo: mock.paseo },
    )) as {
      runs: Array<{
        runId: string;
        displayName?: string;
        customDisplayName: boolean;
        waitingTaskCount: number;
      }>;
    };
    const legacyRow = listRes.runs.find((r) => r.runId === legacyRunId)!;
    expect(legacyRow.displayName).toBe("default-dev");
    expect(legacyRow.customDisplayName).toBe(false);
    expect(legacyRow.waitingTaskCount).toBe(0);

    const customBriefRow = listRes.runs.find((r) => r.runId === wsCreateData.runId)!;
    expect(customBriefRow.displayName).toBe("缓存一致性专班");
    expect(customBriefRow.customDisplayName).toBe(true);

    rpcHandle.dispose();
    await engine.stop();
  });

  it("P0-1 & P2-9: toggle-orchestrator toggles via layout.get()/close() and addChatFooterItem registers & cleans up captain-standby", async () => {
    const mock = createMockClientContext();
    let headerPress: (() => void) | null = null;
    const chatFooterItems: Array<{ id: string; Component: unknown }> = [];
    const layoutActions: string[] = [];
    let layoutState = {
      panes: [] as Array<{ id: string; kind: "main" | "explorer"; tabIds: string[]; activeTabId: string | null }>,
      tabs: [] as Array<{ id: string; paneId: string | null; panelId: string; params: Record<string, never>; locations: string[]; title: string; modified: boolean }>,
      focusedPaneId: null as string | null,
      focusedTabId: null as string | null,
      explorer: { visible: false },
    };

    mock.client.addHeaderButton = (def: {
      id: string;
      workspaceId: string;
      button?: { behavior?: { onPress?: () => void } };
    }) => {
      if (def.workspaceId === "ws-toggle") {
        headerPress = def.button?.behavior?.onPress ?? null;
      }
      return {
        update: () => undefined,
        remove: () => {
          mock.disposed.push(`header:${def.id}:${def.workspaceId}`);
        },
      };
    };
    mock.client.addChatFooterItem = (def: { id: string; Component: unknown }) => {
      chatFooterItems.push(def);
      return () => {
        mock.disposed.push(`chat-footer:${def.id}`);
      };
    };
    mock.client.workspaceLayout = () => ({
      open: () => {
        layoutActions.push("open");
      },
      close: (tabId: string) => {
        layoutActions.push(`close:${tabId}`);
      },
      get: () => layoutState,
    });

    const cleanup = contributeClient(mock.client as never);
    await new Promise((r) => setTimeout(r, 0));

    expect(chatFooterItems.map((item) => item.id)).toEqual(["captain-standby"]);

    mock.emitWorkspaceUpdate({
      kind: "upsert",
      workspace: { id: "ws-toggle", archivingAt: null },
    });
    expect(headerPress).not.toBeNull();

    // 1) Not open -> opens
    headerPress!();
    expect(layoutActions).toEqual(["open"]);

    // 2) Active in visible Explorer pane -> closes
    layoutState = {
      panes: [{ id: "exp-1", kind: "explorer", tabIds: ["tab-orch"], activeTabId: "tab-orch" }],
      tabs: [{ id: "tab-orch", paneId: "exp-1", panelId: `baton/${ORCHESTRATOR_PANEL_ID}`, params: {}, locations: ["explorer"], title: "Baton", modified: false }],
      focusedPaneId: "main-1",
      focusedTabId: "tab-chat",
      explorer: { visible: true },
    };
    headerPress!();
    expect(layoutActions).toEqual(["open", "close:tab-orch"]);

    // 3) Explorer hidden -> reopens/reveals
    layoutState = { ...layoutState, explorer: { visible: false } };
    headerPress!();
    expect(layoutActions).toEqual(["open", "close:tab-orch", "open"]);

    // 4) Focused in main pane -> closes
    layoutState = {
      panes: [{ id: "main-1", kind: "main", tabIds: ["tab-orch"], activeTabId: "tab-orch" }],
      tabs: [{ id: "tab-orch", paneId: "main-1", panelId: `baton/${ORCHESTRATOR_PANEL_ID}`, params: {}, locations: ["workspace"], title: "Baton", modified: false }],
      focusedPaneId: "main-1",
      focusedTabId: "tab-orch",
      explorer: { visible: false },
    };
    headerPress!();
    expect(layoutActions).toEqual(["open", "close:tab-orch", "open", "close:tab-orch"]);

    cleanup();
    expect(mock.disposed).toContain("chat-footer:captain-standby");
  });

  it("F-01 / F-03: flat teams settings replace legacy routes RPCs and global MCP settings use host-scoped definitions", async () => {
    expect(Object.keys(ORCH_RPCS).sort()).toEqual([
      "orch.approval.resolve",
      "orch.captain.create",
      "orch.catalog",
      "orch.logs.clear",
      "orch.logs.list",
      "orch.merge.action",
      "orch.note.read",
      "orch.run.control",
      "orch.run.detail",
      "orch.runs.list",
      "orch.skills.list",
      "orch.task.action",
      "orch.teams.assist",
      "orch.teams.assist.apply",
      "orch.teams.assist.status",
      "orch.teams.read",
      "orch.teams.rename",
      "orch.teams.save",
      "orch.wake",
      "orch.workspace-team.read",
      "orch.workspace-team.save",
    ]);
    expect(ORCH_RPCS).not.toHaveProperty("orch.routes.read");
    expect(ORCH_RPCS).not.toHaveProperty("orch.routes.save");
    expect(Object.keys(ORCH_SUBSCRIPTIONS)).toEqual(["orch.run.events"]);
    const repoRoot = await createTempRepo("dpo-flat-settings-");
    tempDirs.push(repoRoot);
    process.env.BATON_CONFIG_DIR = path.join(repoRoot, ".dpo-test-config");
    const mock = createMockServerContext();
    const cleanup = contributeServer(mock.server as never);
    expect([...mock.settings.keys()].sort()).toEqual(["mcp", "teams"]);
    expect(mock.settings.get("teams")!.def).toMatchObject({
      id: "teams",
      scope: "host",
      version: 1,
    });
    expect(mock.settings.get("mcp")!.def).toMatchObject({
      id: "mcp",
      scope: "host",
      version: 1,
    });
    expect(mock.handlers.has("orch.routes.read")).toBe(false);
    expect(mock.handlers.has("orch.routes.save")).toBe(false);
    cleanup();
  });

  it("F-02 / F-03: orch.captain.create formats title and ignores cross-workspace captains when list ignores filter", async () => {
    const repoRoot = await createTempRepo("dpo-cua-r1-cap-title-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver();
    vi.spyOn(driver, "listProviders").mockResolvedValue([
      {
        hostId: "local",
        provider: "antigravity",
        ready: true,
        models: [{ id: "gemini-4-neon" }],
      },
    ]);
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      sweepIntervalMs: 0,
      loadTeams: async () => ({ "default-dev": makeTopology() }),
    });
    await engine.start();

    const createdCalls: Array<{ workspaceId: string; options: Record<string, unknown> }> = [];
    const listedAgents: Array<Record<string, unknown>> = [
      {
        id: "cap-other-ws-1",
        workspaceId: "ws-other",
        title: "Captain L2 · default-dev",
        status: "idle",
        metadata: { "orchestrator.captain": true, "orchestrator.team": "default-dev" },
      },
    ];
    const mock = createMockServerContext();
    const paseo = {
      ...mock.paseo,
      agents: {
        ...mock.paseo.agents,
        // Intentionally ignores filter.workspaceId to simulate cross-workspace host list
        list: async () => ({ entries: listedAgents }),
      },
      workspaces: {
        list: async () => ({
          entries: [{ id: "ws-target", title: "Target", cwd: repoRoot }],
        }),
        ref: (workspaceId: string) => ({
          agents: {
            create: async (options: Record<string, unknown>) => {
              createdCalls.push({ workspaceId, options });
              return { id: `ag-cap-${createdCalls.length}` };
            },
          },
        }),
      },
    };
    registerOrchestratorRpcHandlers(mock.server as never, { engine });

    const first = (await mock.handlers.get(orchCaptainCreateRpc.name)!(
      { workspaceId: "ws-target", teamName: "default-dev", mode: "team" },
      { paseo },
    )) as { ok: boolean; title?: string };
    expect(first.ok).toBe(true);
    expect(createdCalls[0]?.options.title).toBe("Conductor L2 · default-dev");

    // Add a same-workspace Captain -> next creation increments to #2
    listedAgents.push({
      id: "cap-target-1",
      workspaceId: "ws-target",
      title: "Captain L2 · default-dev",
      status: "idle",
      metadata: { "orchestrator.captain": true, "orchestrator.team": "default-dev" },
    });
    const second = (await mock.handlers.get(orchCaptainCreateRpc.name)!(
      { workspaceId: "ws-target", teamName: "default-dev", mode: "team" },
      { paseo },
    )) as { ok: boolean };
    expect(second.ok).toBe(true);
    expect(createdCalls[1]?.options.title).toBe("Conductor L2 #2 · default-dev");

    await engine.stop();
  });

  it("Paseo 0.23.0 live-paseo: capturingServer takes precedence over caller-scoped capturing() and supports 0.22.x fallback", () => {
    clearLivePaseo();
    const serverPaseo = createFakePaseoApi();
    const callerPaseo = createFakePaseoApi();
    const otherPaseo = createFakePaseoApi();
    const seen: unknown[] = [];
    const unsubscribe = onLivePaseo((api) => {
      seen.push(api);
    });

    try {
      expect(hasLivePaseo()).toBe(false);
      expect(tryLivePaseo()).toBeNull();

      // 1. Register long-lived server.paseo
      expect(capturingServer(serverPaseo as never)).toBe(serverPaseo);
      expect(hasLivePaseo()).toBe(true);
      expect(livePaseo()).toBe(serverPaseo);
      expect(tryLivePaseo()).toBe(serverPaseo);
      expect(seen).toEqual([serverPaseo]);

      // 2. Caller-scoped capturing(context) must NOT overwrite server.paseo or re-fire listeners
      const callerCtx = { paseo: callerPaseo };
      expect(capturing(callerCtx as never)).toBe(callerCtx);
      expect(capturing(callerPaseo as never)).toBe(callerPaseo);
      expect(livePaseo()).toBe(serverPaseo);
      expect(tryLivePaseo()).toBe(serverPaseo);
      expect(seen).toEqual([serverPaseo]);

      // 3. clearServerPaseo(nonMatching) is a no-op; clearServerPaseo(serverPaseo) clears cleanly
      clearServerPaseo(otherPaseo as never);
      expect(tryLivePaseo()).toBe(serverPaseo);
      clearServerPaseo(serverPaseo as never);
      expect(hasLivePaseo()).toBe(false);
      expect(tryLivePaseo()).toBeNull();

      // 4. Without server.paseo (Paseo 0.22.x fallback), capturing(context) works as before
      expect(capturing(callerCtx as never)).toBe(callerCtx);
      expect(hasLivePaseo()).toBe(true);
      expect(livePaseo()).toBe(callerPaseo);
      expect(tryLivePaseo()).toBe(callerPaseo);
      expect(seen).toEqual([serverPaseo, callerPaseo]);

      // 5. clearLivePaseo() clears both serverActive and active; targeted clear matches individually
      capturingServer(serverPaseo as never);
      expect(tryLivePaseo()).toBe(serverPaseo);
      clearLivePaseo(serverPaseo as never);
      expect(tryLivePaseo()).toBe(callerPaseo);
      capturingServer(serverPaseo as never);
      clearLivePaseo();
      expect(hasLivePaseo()).toBe(false);
      expect(tryLivePaseo()).toBeNull();
    } finally {
      unsubscribe();
      clearLivePaseo();
    }
  });

  it("Paseo 0.23.0 contribute(server): registers server.paseo immediately, cleans up on dispose, and falls back when server.paseo is absent", async () => {
    const repoRoot = await createTempRepo("dpo-paseo-023-contrib-");
    tempDirs.push(repoRoot);
    process.env.ORCH_REPO_ROOT = repoRoot;
    process.env.BATON_CONFIG_DIR = path.join(repoRoot, ".dpo-test-config");
    process.env.ORCH_LOG_DIR = path.join(repoRoot, ".dpo-test-logs");

    // 1. Paseo 0.23.0: server.paseo is captured immediately before any hook/RPC runs
    clearLivePaseo();
    const mock23 = createMockServerContext();
    const serverPaseo = createFakePaseoApi();
    const callerPaseo = createFakePaseoApi();
    const serverWithPaseo = { ...mock23.server, paseo: serverPaseo };
    const dispose23 = contributeServer(serverWithPaseo as never);

    expect(hasLivePaseo()).toBe(true);
    expect(tryLivePaseo()).toBe(serverPaseo);

    // Invoking an RPC with caller-scoped context.paseo must NOT overwrite server.paseo
    await mock23.handlers.get(orchWakeRpc.name)!({}, { paseo: callerPaseo });
    expect(tryLivePaseo()).toBe(serverPaseo);

    // Disposing clears server.paseo immediately
    dispose23();
    expect(hasLivePaseo()).toBe(false);
    expect(tryLivePaseo()).toBeNull();
    await new Promise((r) => setTimeout(r, 20));

    // 2. Paseo 0.22.x: server.paseo absent -> falls back to capturing(context)
    clearLivePaseo();
    const mock22 = createMockServerContext();
    const dispose22 = contributeServer(mock22.server as never);
    expect(hasLivePaseo()).toBe(false);
    expect(tryLivePaseo()).toBeNull();

    await mock22.handlers.get(orchWakeRpc.name)!({}, { paseo: mock22.paseo });
    expect(hasLivePaseo()).toBe(true);
    expect(tryLivePaseo()).toBe(mock22.paseo);

    dispose22();
    await new Promise((r) => setTimeout(r, 20));
  });

  it("Paseo 0.23.0 orch.teams.assist: background execution uses long-lived server.paseo after handler returns", async () => {
    const repoRoot = await createTempRepo("dpo-paseo-023-assist-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver();
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      sweepIntervalMs: 0,
      loadTeams: async () => ({ "default-dev": makeTopology() }),
    });
    await engine.start();

    let handlerReturned = false;
    let callerAfterReturnCalls = 0;
    const serverCalls: string[] = [];
    const deferredTurns: Array<(outcome: "completed" | "failed" | "canceled" | "timeout") => void> = [];
    let timelineEntries: Array<{
      seqEnd: number;
      item: { type: "assistant_message"; messageId?: string; text: string };
    }> = [];

    const assertCallerStillValid = () => {
      if (handlerReturned) {
        callerAfterReturnCalls += 1;
        throw new Error(
          "Caller-scoped context.paseo cannot be used after its handler returned; use the current handler's context.paseo or server.paseo.",
        );
      }
    };

    const serverPaseo = {
      workspaces: {
        list: async () => ({
          entries: [
            { id: "ws-assist", name: "assist", title: "Assist", workspaceDirectory: repoRoot, archivingAt: null },
          ],
        }),
      },
      agents: {
        ref: (agentId: string) => ({
          id: agentId,
          current: () => {
            serverCalls.push(`current:${agentId}`);
            return { id: agentId, status: "idle", archivedAt: null };
          },
          refresh: async () => {
            serverCalls.push(`refresh:${agentId}`);
            return { agent: { id: agentId, status: "idle", archivedAt: null } };
          },
          timeline: {
            refetch: async () => {
              serverCalls.push(`timeline:${agentId}`);
              return { entries: timelineEntries };
            },
          },
          send: async (message: string) => {
            serverCalls.push(`send:${agentId}:${message}`);
          },
        }),
        subscribe: () => () => undefined,
        list: async () => [],
      },
      hosts: { list: async () => ({ self: { id: "local", label: "Local" }, hosts: [] }) },
    };

    const callerScopedPaseo = {
      workspaces: {
        list: async () => {
          assertCallerStillValid();
          return {
            entries: [
              { id: "ws-assist", name: "assist", title: "Assist", workspaceDirectory: repoRoot, archivingAt: null },
            ],
          };
        },
      },
      agents: {
        ref: (agentId: string) => {
          assertCallerStillValid();
          return {
            id: agentId,
            current: () => {
              assertCallerStillValid();
              return { id: agentId, status: "idle", archivedAt: null };
            },
            refresh: async () => {
              assertCallerStillValid();
              return { agent: { id: agentId, status: "idle", archivedAt: null } };
            },
            timeline: {
              refetch: async () => {
                assertCallerStillValid();
                return { entries: timelineEntries };
              },
            },
            send: async () => {
              assertCallerStillValid();
            },
          };
        },
        subscribe: () => () => undefined,
        list: async () => [],
      },
      hosts: { list: async () => ({ self: { id: "local", label: "Local" }, hosts: [] }) },
    };

    // Register long-lived server.paseo just as contribute(server) does on Paseo 0.23.0
    capturingServer(serverPaseo as never);

    const mock = createMockServerContext();
    const rpcHandle = registerOrchestratorRpcHandlers(mock.server as never, {
      engine,
      waitForTurn: () =>
        new Promise<"completed" | "failed" | "canceled" | "timeout">((resolve) => {
          deferredTurns.push(resolve);
        }),
    });

    const started = (await mock.handlers.get(orchTeamsAssistRpc.name)!(
      {
        workspaceId: "ws-assist",
        agentId: "designer-023",
        async: true,
        message: "add rust tier",
      },
      { paseo: callerScopedPaseo },
    )) as { ok: boolean; jobId: string; status: string };

    // Immediately invalidate caller-scoped context.paseo upon handler return
    handlerReturned = true;
    expect(started.ok).toBe(true);
    expect(started.status).toBe("running");

    for (let i = 0; i < 50 && deferredTurns.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(deferredTurns).toHaveLength(1);

    timelineEntries = [
      {
        seqEnd: 1,
        item: { type: "assistant_message", messageId: "m-023", text: "Updated via server.paseo!" },
      },
    ];
    deferredTurns.shift()!("completed");

    let statusRes = (await Promise.resolve().then(() =>
      mock.handlers.get(orchTeamsAssistStatusRpc.name)!({ jobId: started.jobId }, { paseo: serverPaseo }),
    )) as { status: string; reply?: string; error?: string };
    for (let i = 0; i < 50 && statusRes.status === "running"; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
      statusRes = (await Promise.resolve().then(() =>
        mock.handlers.get(orchTeamsAssistStatusRpc.name)!({ jobId: started.jobId }, { paseo: serverPaseo }),
      )) as { status: string; reply?: string; error?: string };
    }

    expect(statusRes).toMatchObject({
      status: "completed",
      reply: "Updated via server.paseo!",
    });
    expect(statusRes.error).toBeUndefined();
    expect(callerAfterReturnCalls).toBe(0);
    expect(serverCalls).toContain("send:designer-023:add rust tier");
    expect(serverCalls.filter((c) => c === "timeline:designer-023").length).toBeGreaterThanOrEqual(2);

    rpcHandle.dispose();
    clearServerPaseo(serverPaseo as never);
    await engine.stop();
  });

  it("1.0.0 flat standard team keeps direct role provider/model bindings without tiers, presets or route profiles", async () => {
    const standard = DEFAULT_LOGICAL_TEAMS[0]!;
    expect((standard as Record<string, unknown>).tiers).toBeUndefined();
    expect((standard as Record<string, unknown>).anchors).toBeUndefined();
    expect((standard as Record<string, unknown>).rolePresets).toBeUndefined();
    expect((standard as Record<string, unknown>).upgradeTiers).toBeUndefined();
    expect(standard.roles.length).toBeGreaterThan(0);
    for (const role of standard.roles) {
      expect(role.provider.length).toBeGreaterThan(0);
      expect(role.model.length).toBeGreaterThan(0);
      expect(role.maxConcurrency).toBeGreaterThan(0);
      expect(Array.isArray(role.enabledInModes)).toBe(true);
    }
    const reviewer = standard.roles.find((role) => role.id === "reviewer")!;
    expect(reviewer.permissions).toBe("read-only");
    expect(reviewer.allowBash).not.toBe(true);
    const specialist = standard.roles.find((role) => role.id === "specialist")!;
    expect(specialist.enabledInModes).toEqual([]);
  });

  it("buildSessionBindingNote uses real teamName field and exact orch_run(create) example (zh & en)", () => {
    const zhFull = buildSessionBindingNote(
      {
        "orchestrator.team": "agy-team",
        "orchestrator.mode": "team",
        "orchestrator.gate": "brief-confirm",
      },
      "zh",
    );
    expect(zhFull).toContain('- 团队模板 (teamName): "agy-team"');
    expect(zhFull).not.toContain("(team):");
    expect(zhFull).toContain(
      'orch_run(action="create", teamName="agy-team", mode="team", gate="brief-confirm")',
    );

    const enFull = buildSessionBindingNote(
      {
        "orchestrator.team": "mixed-team",
        "orchestrator.mode": "delegation",
        "orchestrator.gate": "auto",
      },
      "en",
    );
    expect(enFull).toContain('- teamName: "mixed-team"');
    expect(enFull).not.toContain("- team:");
    expect(enFull).toContain(
      'orch_run(action="create", teamName="mixed-team", mode="delegation", gate="auto")',
    );

    // Partial binding includes only bound parameters in the example call.
    const partialZh = buildSessionBindingNote({ "orchestrator.team": "agy-team" }, "zh");
    expect(partialZh).toContain('orch_run(action="create", teamName="agy-team")');
    expect(partialZh).not.toContain("mode=");
    expect(partialZh).not.toContain("gate=");

    expect(buildSessionBindingNote({}, "zh")).toBeNull();
  });

  it("toFlatAgentToolInputSchema emits object JSON schemas without top-level oneOf and lets invalid inputs reach ToolRouter", async () => {
    const tmp = await createTempRepo("dpo-flat-schema-");
    try {
      const store = new FsStore(path.join(tmp, "runs"));
      const git = new GitExec();
      const wt = new WorktreeManager(git, tmp);
      const driver = new MockHostDriver();
      const engine = new OrchestratorEngine({
        store,
        driver,
        worktrees: wt,
        verifier: new KernelVerifier(git),
        mergeQueue: new MergeQueue(git, wt, tmp),
        loadTeams: async () => ({
          "agy-team": makeTopology({ id: "agy-team", name: "agy-team" }),
        }),
        sweepIntervalMs: 0,
      });
      await engine.start();
      try {
        const router = new ToolRouter(engine);
        const captainTools = createCaptainAgentTools(router);
        const memberTools = createMemberAgentTools(router);
        const allTools = [...captainTools, ...memberTools];
        const allSchemas: Record<string, z.ZodType> = {
          ...CAPTAIN_TOOL_SCHEMAS,
          ...MEMBER_TOOL_SCHEMAS,
        };

        const hasEmptyAnyOfBranch = (node: unknown): boolean => {
          if (Array.isArray(node)) return node.some(hasEmptyAnyOfBranch);
          if (typeof node !== "object" || node === null) return false;
          const record = node as Record<string, unknown>;
          if (Array.isArray(record.anyOf)) {
            for (const branch of record.anyOf) {
              if (
                typeof branch === "object" &&
                branch !== null &&
                !Array.isArray(branch) &&
                Object.keys(branch as Record<string, unknown>).length === 0
              ) {
                return true;
              }
            }
          }
          return Object.values(record).some(hasEmptyAnyOfBranch);
        };

        for (const tool of allTools) {
          const jsonSchema = z.toJSONSchema(tool.input) as Record<string, unknown>;
          expect(jsonSchema.type).toBe("object");
          expect(jsonSchema.oneOf).toBeUndefined();
          expect(typeof jsonSchema.properties).toBe("object");
          expect(jsonSchema.properties).not.toBeNull();
          expect(jsonSchema.additionalProperties).toBeDefined();
          // (a) No tool JSON Schema may contain an empty `{}` branch inside `anyOf`.
          expect(hasEmptyAnyOfBranch(jsonSchema), `empty anyOf branch in ${tool.name}`).toBe(false);
          // Ensure every top-level property from the strict schema is preserved in flat schema.
          const strict = allSchemas[tool.name]!;
          const props = jsonSchema.properties as Record<string, Record<string, unknown>>;
          if (strict instanceof z.ZodDiscriminatedUnion) {
            expect(props.action?.type).toBe("string");
            expect(String(props.action?.description ?? "")).toContain("Action:");
            for (const opt of strict.def.options as readonly z.ZodType[]) {
              if (!(opt instanceof z.ZodObject)) continue;
              for (const key of Object.keys(opt.shape)) {
                expect(props[key]).toBeDefined();
              }
            }
          } else if (strict instanceof z.ZodObject) {
            for (const key of Object.keys(strict.shape)) {
              expect(props[key]).toBeDefined();
            }
          }
        }

        // (b) Plain-object tools emit direct property types without `anyOf` wrappers.
        for (const plainName of ["orch_status", "member_report", "member_verdict"]) {
          const tool = allTools.find((t) => t.name === plainName)!;
          const jsonSchema = z.toJSONSchema(tool.input) as {
            properties: Record<string, Record<string, unknown>>;
          };
          for (const [propName, propSchema] of Object.entries(jsonSchema.properties)) {
            expect(propSchema.anyOf, `${plainName}.${propName} should not wrap in anyOf`).toBeUndefined();
          }
        }

        // (c) `orch_tasks.tasks.items.required` uses input-mode semantics (4 required, not 12).
        const orchTasksTool = captainTools.find((t) => t.name === "orch_tasks")!;
        const orchTasksJson = z.toJSONSchema(orchTasksTool.input) as {
          properties: {
            tasks: {
              items: { required: string[] };
            };
          };
        };
        expect(orchTasksJson.properties.tasks.items.required).toEqual([
          "kind",
          "title",
          "objective",
          "role",
        ]);

        // Preserve field descriptions from nested discriminatedUnion branches.
        const orchRunTool = captainTools.find((t) => t.name === "orch_run")!;
        const orchRunJson = z.toJSONSchema(orchRunTool.input) as {
          properties: Record<string, { description?: string }>;
        };
        expect(orchRunJson.properties.confirmDisband?.description).toMatch(/disband|解散/i);

        // Mixed-type property across branches stays valid under z.toJSONSchema().
        const mixedUnion = z.discriminatedUnion("action", [
          z.object({ action: z.literal("a"), value: z.string().min(1).describe("str val") }),
          z.object({ action: z.literal("b"), value: z.number().int().describe("num val") }),
        ]);
        const flatMixed = toFlatAgentToolInputSchema(mixedUnion);
        const flatMixedJson = z.toJSONSchema(flatMixed) as Record<string, unknown>;
        expect(flatMixedJson.type).toBe("object");
        expect(flatMixedJson.oneOf).toBeUndefined();
        expect(hasEmptyAnyOfBranch(flatMixedJson)).toBe(false);
        expect(flatMixed.safeParse({ action: "a", value: true, extra: 1 }).success).toBe(true);

        // Plain object becomes non-blocking partial passthrough.
        const flatObj = toFlatAgentToolInputSchema(
          z.object({ requiredStr: z.string().min(3).describe("req"), count: z.number() }),
        );
        const flatObjJson = z.toJSONSchema(flatObj) as {
          type: string;
          properties: Record<string, { description?: string }>;
        };
        expect(flatObjJson.type).toBe("object");
        expect(flatObjJson.properties.requiredStr?.description).toBe("req");
        expect(flatObj.safeParse({ requiredStr: "", unknownField: "keep" })).toEqual({
          success: true,
          data: { requiredStr: "", unknownField: "keep" },
        });

        // Raw value passes through untouched (no verifyCommands default injection, no toolPolicy stripping).
        const rawTaskInput = {
          action: "add",
          runId: "r-1",
          tasks: [{ kind: "implementation" }],
        };
        expect(orchTasksTool.input.safeParse(rawTaskInput)).toEqual({
          success: true,
          data: rawTaskInput,
        });

        // (d) Non-string `action` values (123 / null) pass safeParse and reach ToolRouter.
        const ctx = {
          agent: { id: "ag-cap", workspaceId: "ws-flat", metadata: { hostId: "local" } },
        } as never;
        for (const nonStringAction of [123, null]) {
          const rawNonString = { action: nonStringAction, runId: "r-1" };
          expect(orchTasksTool.input.safeParse(rawNonString)).toEqual({
            success: true,
            data: rawNonString,
          });
          const res = await orchTasksTool.execute(orchTasksTool.input.parse(rawNonString), ctx);
          expect(res.isError).toBe(true);
          const payload = res.structuredContent as Record<string, unknown>;
          expect(payload.code).toBe("ERR_CONTRACT_VIOLATION");
          expect(Array.isArray((payload.details as Record<string, unknown>).validActions)).toBe(true);
        }

        const rawOverlayInput = {
          action: "create",
          teamName: "agy-team",
          mode: "team",
          runOverlay: { tiers: { "core-builder": { toolPolicy: "full" } } },
        };
        expect(orchRunTool.input.safeParse(rawOverlayInput)).toEqual({
          success: true,
          data: rawOverlayInput,
        });

        // End-to-end through Paseo tool wrapper -> ToolRouter returns field-level issues + signature.
        const parsedBadTask = orchTasksTool.input.parse(rawTaskInput);
        const badTaskRes = await orchTasksTool.execute(parsedBadTask, ctx);
        expect(badTaskRes.isError).toBe(true);
        const badTaskPayload = badTaskRes.structuredContent as Record<string, unknown>;
        expect(badTaskPayload.code).toBe("ERR_CONTRACT_VIOLATION");
        expect(String(badTaskPayload.hint)).toContain("tasks.0.title");
        expect(String(badTaskPayload.hint)).toContain("orch_tasks(add)");

        // Legacy `team` alias is rejected with a clear error; flat `teamName` creates the run.
        const parsedAlias = orchRunTool.input.parse({
          action: "create",
          team: "agy-team",
          mode: "team",
          gate: "auto",
        });
        const aliasRes = await orchRunTool.execute(parsedAlias, ctx);
        expect(aliasRes.isError).toBe(true);
        const aliasPayload = aliasRes.structuredContent as Record<string, unknown>;
        expect(aliasPayload.code).toBe("ERR_CONTRACT_VIOLATION");
        expect(String(aliasPayload.message)).toContain("Legacy field \"team\" is no longer accepted on orch_run(create)");
        const parsedCreate = orchRunTool.input.parse({
          action: "create",
          teamName: "agy-team",
          mode: "team",
          gate: "auto",
        });
        const createRes = await orchRunTool.execute(parsedCreate, ctx);
        expect(createRes.isError).toBeUndefined();
        expect((createRes.structuredContent as { teamName: string }).teamName).toBe(
          "agy-team",
        );

        // Legacy runOverlay tier fields are not silently stripped; ToolRouter rejects
        // them instead of applying a hidden model/tool-policy override.
        const parsedPolicy = orchRunTool.input.parse(rawOverlayInput);
        const policyRes = await orchRunTool.execute(parsedPolicy, ctx);
        expect(policyRes.isError).toBe(true);
        const policyPayload = policyRes.structuredContent as Record<string, unknown>;
        expect(policyPayload.code).toBe("ERR_CONTRACT_VIOLATION");
        const policyMessage = String(policyPayload.message);
        expect(policyMessage).toContain("Legacy runOverlay field(s) tiers");
        expect(policyMessage).toContain("not run overlays");
        expect(policyMessage).toContain("flat team role");
      } finally {
        await engine.stop().catch(() => undefined);
      }
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  async function waitUntil(
    predicate: () => boolean,
    timeoutMs = 3_000,
    message = "condition not met before timeout",
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(message);
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
  }

  it("S2-D: plugin reload over a shared FsStore pauses active runs and sends zero Captain sendMessage", async () => {
    const repoRoot = await createTempRepo("dpo-plugin-reload-");
    tempDirs.push(repoRoot);
    const configDir = path.join(repoRoot, ".dpo-test-config");
    process.env.ORCH_REPO_ROOT = repoRoot;
    process.env.BATON_CONFIG_DIR = configDir;
    process.env.ORCH_LOG_DIR = path.join(repoRoot, ".dpo-test-logs");

    vi.spyOn(McpServerTransport.prototype, "startHttp").mockImplementation(
      async (opts) => ({
        url: `http://${opts.host}:${opts.port}`,
        close: async () => undefined,
      }),
    );

    const runsDir = path.join(configDir, "runs");
    const store = new FsStore(runsDir);
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const seedEngine = new OrchestratorEngine({
      store,
      driver: new MockHostDriver(),
      worktrees,
      verifier: new KernelVerifier(git),
      mergeQueue: new MergeQueue(git, worktrees, repoRoot),
      loadTeams: async () => ({ "default-dev": makeTopology() }),
      sweepIntervalMs: 0,
    });
    const captainRef: AgentRef = {
      hostId: "local",
      workspaceId: "ws-reload",
      agentId: "cap-reload",
    };
    const seedRun = async (runId: string, status: "active" | "paused") => {
      await seedEngine.createRun({
        runId,
        repoRoot,
        teamName: "default-dev",
        mode: "contract",
        gate: "risk-gate",
        captainRef,
        testAuthorExempt: true,
        integrationSmokeCommands: [],
      });
      await store.withRunLock(runId, async () => {
        const latest = (await store.loadSnapshot(runId))!;
        await store.saveSnapshotAtomic({
          ...latest,
          status,
          bootId: "seed-previous-boot",
          updatedAt: Date.now(),
        });
      });
    };
    await seedRun("run-plugin-reload-active", "active");
    await seedRun("run-plugin-reload-paused", "paused");

    const sent: Array<{ agentId: string; text: string }> = [];
    const fakePaseo = {
      agents: {
        ref: (id: string) => {
          const snapshot = { id, status: "idle", activeTurn: null, archivedAt: null };
          return {
            id,
            current: () => snapshot,
            refresh: async () => ({ agent: snapshot }),
            send: async (text: string) => {
              sent.push({ agentId: id, text });
            },
          };
        },
        subscribe: () => () => undefined,
        list: async () => [],
      },
      hosts: {
        list: async () => ({ self: { label: "Local Paseo", serverId: null }, hosts: [] }),
        subscribe: () => () => undefined,
      },
      providers: {
        snapshot: async () => ({ entries: [] }),
        listAvailable: async () => ({ entries: [] }),
      },
    };

    // First contribute: cold-boots the pre-seeded active run into paused without notifying Captain.
    const mock1 = createMockServerContext();
    const cleanup1 = contributeServer({ ...mock1.server, paseo: fakePaseo } as never);
    const wake1 = (await mock1.handlers.get(orchWakeRpc.name)!(
      {},
      { paseo: fakePaseo },
    )) as { ok: boolean; reconciledRunIds: string[] };
    expect(wake1.ok).toBe(true);
    expect(wake1.reconciledRunIds).toEqual(["run-plugin-reload-active"]);
    expect(sent).toEqual([]);
    expect((await store.loadSnapshot("run-plugin-reload-active"))!.status).toBe("paused");
    expect((await store.loadSnapshot("run-plugin-reload-paused"))!.status).toBe("paused");
    cleanup1();
    await new Promise<void>((resolve) => setTimeout(resolve, 50));

    // Reload: a second contributeServer over the same FsStore must not send to Captain.
    const mock2 = createMockServerContext();
    const cleanup2 = contributeServer({ ...mock2.server, paseo: fakePaseo } as never);
    const wake2 = (await mock2.handlers.get(orchWakeRpc.name)!(
      {},
      { paseo: fakePaseo },
    )) as { ok: boolean; reconciledRunIds: string[] };
    expect(wake2.ok).toBe(true);
    expect(wake2.reconciledRunIds).toEqual([]);
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(sent.filter((entry) => entry.agentId === captainRef.agentId)).toEqual([]);
    expect(sent).toEqual([]);
    expect((await store.loadSnapshot("run-plugin-reload-active"))!.status).toBe("paused");
    expect((await store.loadSnapshot("run-plugin-reload-paused"))!.status).toBe("paused");
    cleanup2();
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  });

  it("S2-D: mcpSettingsHandle push hot-updates runtime settings without restarting the MCP HTTP listener", async () => {
    const repoRoot = await createTempRepo("dpo-plugin-runtime-settings-");
    tempDirs.push(repoRoot);
    process.env.ORCH_REPO_ROOT = repoRoot;
    process.env.BATON_CONFIG_DIR = path.join(repoRoot, ".dpo-test-config");
    process.env.ORCH_LOG_DIR = path.join(repoRoot, ".dpo-test-logs");

    const initialValues = {
      mcpAdvertiseHost: "127.0.0.1",
      mcpPort: 21_001,
      sharedNoteMaxBytes: 65_536,
      captainKeepaliveIntervalSec: 60,
    };
    let currentState: { status: "ready"; revision: string; values: unknown } = {
      status: "ready",
      revision: "rev-1",
      values: initialValues,
    };
    const mcpListeners: Array<(state: unknown) => unknown> = [];
    const mock = createMockServerContext();
    const wrappedServer = {
      ...mock.server,
      registerSettings(def: { id: string; scope: string; version: number }) {
        if (def.id === "mcp") {
          const handle = {
            def,
            read: async () => currentState,
            subscribe(listener: (state: unknown) => unknown) {
              mcpListeners.push(listener);
              return () => {
                const index = mcpListeners.indexOf(listener);
                if (index >= 0) mcpListeners.splice(index, 1);
              };
            },
          };
          mock.settings.set(def.id, handle);
          return handle;
        }
        return mock.server.registerSettings(def);
      },
    };

    const startedServers: Array<{
      url: string;
      close: ReturnType<typeof vi.fn>;
    }> = [];
    const startSpy = vi
      .spyOn(McpServerTransport.prototype, "startHttp")
      .mockImplementation(async (opts) => {
        const close = vi.fn(async () => undefined);
        const url = `http://${opts.host}:${opts.port}`;
        startedServers.push({ url, close });
        return { url, close };
      });

    const engines: OrchestratorEngine[] = [];
    const originalApply = OrchestratorEngine.prototype.applyRuntimeSettings;
    const applySpy = vi
      .spyOn(OrchestratorEngine.prototype, "applyRuntimeSettings")
      .mockImplementation(function (
        this: OrchestratorEngine,
        settings: Parameters<OrchestratorEngine["applyRuntimeSettings"]>[0],
      ) {
        if (!engines.includes(this)) engines.push(this);
        return originalApply.call(this, settings);
      });

    const fakePaseo = {
      agents: {
        ref: (id: string) => ({ id, current: () => null, subscribe: () => () => undefined }),
        subscribe: () => () => undefined,
        list: async () => [],
      },
      hosts: {
        list: async () => ({ self: { label: "Local Paseo", serverId: null }, hosts: [] }),
        subscribe: () => () => undefined,
      },
      providers: {
        snapshot: async () => ({ entries: [] }),
        listAvailable: async () => ({ entries: [] }),
      },
      workspaces: { list: async () => ({ entries: [] }) },
    };

    const dispose = contributeServer({ ...wrappedServer, paseo: fakePaseo } as never);
    expect([...mock.settings.keys()].sort()).toEqual(["mcp", "teams"]);

    const wake = (await mock.handlers.get(orchWakeRpc.name)!(
      {},
      { paseo: fakePaseo },
    )) as { ok: boolean };
    expect(wake.ok).toBe(true);
    await waitUntil(
      () => startedServers.length === 1,
      3_000,
      "MCP HTTP startup was not wired from initial mcp settings",
    );

    const engine = engines[0]!;
    expect(engine.getSharedNoteMaxBytes()).toBe(65_536);
    expect(engine.captainOutbox.keepaliveStartedMs).toBe(60_000);
    expect(engine.captainOutbox.keepaliveEndedMs).toBe(60_000);
    expect(startSpy).toHaveBeenCalledTimes(1);
    const startUrl = startedServers[0]!.url;
    const initialCatalog = (await mock.handlers.get(orchCatalogRpc.name)!(
      {},
      { paseo: fakePaseo },
    )) as { mcpStatus: { state: string; address: string | null } };
    expect(initialCatalog.mcpStatus).toEqual({ state: "running", address: startUrl });

    const emitSettings = async (state: unknown): Promise<void> => {
      currentState = state as typeof currentState;
      for (const listener of [...mcpListeners]) {
        await listener(currentState);
      }
    };

    // Push update changing only the two runtime fields: applied immediately, no listener restart.
    const applyCallsBeforePush = applySpy.mock.calls.length;
    await emitSettings({
      status: "ready",
      revision: "rev-2",
      values: {
        ...initialValues,
        sharedNoteMaxBytes: 40_000,
        captainKeepaliveIntervalSec: 0,
      },
    });
    expect(applySpy.mock.calls.length).toBe(applyCallsBeforePush + 1);
    expect(engine.getSharedNoteMaxBytes()).toBe(40_000);
    expect(engine.captainOutbox.keepaliveStartedMs).toBe(0);
    expect(engine.captainOutbox.keepaliveEndedMs).toBe(0);
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startedServers[0]!.close).not.toHaveBeenCalled();

    await emitSettings({
      status: "ready",
      revision: "rev-3",
      values: {
        ...initialValues,
        sharedNoteMaxBytes: 50_000,
        captainKeepaliveIntervalSec: 120,
      },
    });
    expect(engine.getSharedNoteMaxBytes()).toBe(50_000);
    expect(engine.captainOutbox.keepaliveStartedMs).toBe(120_000);
    expect(engine.captainOutbox.keepaliveEndedMs).toBe(120_000);
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startedServers[0]!.close).not.toHaveBeenCalled();
    const updatedCatalog = (await mock.handlers.get(orchCatalogRpc.name)!(
      {},
      { paseo: fakePaseo },
    )) as { mcpStatus: { state: string; address: string | null } };
    expect(updatedCatalog.mcpStatus).toEqual({ state: "running", address: startUrl });

    // Unavailable settings reset the endpoint defaults (127.0.0.1:18787), which
    // legitimately restarts HTTP, while runtime fields also fall back to defaults.
    await emitSettings({ status: "missing", revision: null, values: undefined });
    expect(engine.getSharedNoteMaxBytes()).toBe(32_768);
    expect(engine.captainOutbox.keepaliveStartedMs).toBe(210_000);
    expect(engine.captainOutbox.keepaliveEndedMs).toBe(180_000);
    await waitUntil(
      () => startedServers.length === 2 && startedServers[0]!.close.mock.calls.length === 1,
      3_000,
      "missing-settings fallback did not restart HTTP on default endpoint",
    );
    expect(startedServers[1]!.url).toBe("http://127.0.0.1:18787");
    const fallbackCatalog = (await mock.handlers.get(orchCatalogRpc.name)!(
      {},
      { paseo: fakePaseo },
    )) as { mcpStatus: { state: string; address: string | null } };
    expect(fallbackCatalog.mcpStatus).toEqual({
      state: "running",
      address: "http://127.0.0.1:18787",
    });

    dispose();
    expect(mcpListeners).toHaveLength(0);
    await waitUntil(
      () =>
        startedServers[1]!.close.mock.calls.length === 1 &&
        !engine.isStarted(),
      3_000,
      "plugin dispose did not close the MCP HTTP listener and stop the engine",
    );
  });
});
