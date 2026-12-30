import { execFile as execFileCb } from "node:child_process";
import { promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";

type HookState = {
  slots: unknown[];
  cursor: number;
  effects: Array<{ deps?: unknown[]; cb: () => void | (() => void); cleanup?: () => void }>;
};

const activeHookState: { current: HookState | null } = { current: null };
const mockUseWorkspace = vi.fn<
  (workspaceId: string, selector: (ws: unknown) => unknown) => unknown
>();
const mockUseSubscription = vi.fn<
  (def: { name: string; input: { parse: (v: unknown) => unknown } }, input: unknown, cb: (ev: unknown) => void) => { status: string }
>();
const mockUseQuery = vi.fn<(opts: Record<string, unknown>) => Record<string, unknown>>();
const mockUseMutation = vi.fn<(opts: Record<string, unknown>) => Record<string, unknown>>();
const mockInvalidateQueries = vi.fn(async () => undefined);
const mockUseRpc = vi.fn<(def: { name: string }) => (...args: unknown[]) => Promise<unknown>>();

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const nextSlot = <T,>(init: () => T): [HookState, number] => {
    const st = activeHookState.current;
    if (!st) throw new Error("Hook called outside test render");
    const idx = st.cursor++;
    if (idx >= st.slots.length) st.slots.push(init());
    return [st, idx];
  };
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const [st, idx] = nextSlot(() =>
        typeof initial === "function" ? (initial as () => T)() : initial,
      );
      const setter = (next: T | ((prev: T) => T)) => {
        st.slots[idx] =
          typeof next === "function" ? (next as (prev: T) => T)(st.slots[idx] as T) : next;
      };
      return [st.slots[idx] as T, setter] as const;
    },
    useRef: <T,>(initial: T) => {
      const [st, idx] = nextSlot(() => ({ current: initial }));
      return st.slots[idx] as { current: T };
    },
    useMemo: <T,>(factory: () => T, deps?: unknown[]) => {
      const [st, idx] = nextSlot(() => ({ value: factory(), deps }));
      const rec = st.slots[idx] as { value: T; deps?: unknown[] };
      const changed =
        !deps ||
        !rec.deps ||
        deps.length !== rec.deps.length ||
        deps.some((d, i) => !Object.is(d, rec.deps![i]));
      if (changed) {
        rec.value = factory();
        rec.deps = deps;
      }
      return rec.value;
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => {
      const [st, idx] = nextSlot(() => ({ fn, deps }));
      const rec = st.slots[idx] as { fn: T; deps?: unknown[] };
      const changed =
        !deps ||
        !rec.deps ||
        deps.length !== rec.deps.length ||
        deps.some((d, i) => !Object.is(d, rec.deps![i]));
      if (changed) {
        rec.fn = fn;
        rec.deps = deps;
      }
      return rec.fn;
    },
    useEffect: (cb: () => void | (() => void), deps?: unknown[]) => {
      const [st, idx] = nextSlot(() => ({ deps: undefined as unknown[] | undefined, ran: false }));
      const rec = st.slots[idx] as { deps?: unknown[]; ran: boolean };
      const changed =
        !rec.ran ||
        !deps ||
        !rec.deps ||
        deps.length !== rec.deps.length ||
        deps.some((d, i) => !Object.is(d, rec.deps![i]));
      if (changed) {
        rec.deps = deps;
        rec.ran = true;
        st.effects.push({ deps, cb });
      }
    },
  };
});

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
  SidebarRow: "SidebarRow",
  ScreenContainer: "ScreenContainer",
  PanelContainer: "PanelContainer",
  ScrollView: "HostScrollView",
  TextInput: "HostTextInput",
}));

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: (def: unknown) => ({
    ...(def as Record<string, unknown>),
    message: (key: string) => key,
  }),
  useWorkspace: (workspaceId: string, selector: (ws: unknown) => unknown) =>
    mockUseWorkspace(workspaceId, selector),
  useSubscription: (
    def: { name: string; input: { parse: (v: unknown) => unknown } },
    input: unknown,
    cb: (ev: unknown) => void,
  ) => mockUseSubscription(def, input, cb),
  useRpc: (def: { name: string }) => mockUseRpc(def),
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: (opts: Record<string, unknown>) => mockUseQuery(opts),
  useMutation: (opts: Record<string, unknown>) => mockUseMutation(opts),
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
}));

import { FsStore, formatCaptainInboxBatch } from "@baton/core";
import { GitExec, KernelVerifier, MergeQueue, WorktreeManager } from "@baton/isolation";
import { type AgentRef } from "@baton/protocol";
import { MockHostDriver, OrchestratorEngine, ToolRouter, type SpawnAgentSpec } from "@baton/server";
import { registerOrchestratorHooks } from "../server/hooks.js";
import { PaseoHostDriver } from "../server/paseo-driver.js";
import { capturing, clearLivePaseo } from "../server/live-paseo.js";
import { registerOrchestratorRpcHandlers, formatCaptainSessionTitle } from "../server/rpc-handlers.js";
import {
  ORCH_RPCS,
  OrchMergeActionInputSchema,
  OrchMergeActionOutputSchema,
  OrchTeamsAssistInputSchema,
  OrchTeamsAssistOutputSchema,
  OrchTeamsAssistStatusInputSchema,
  OrchTeamsAssistStatusOutputSchema,
  orchMergeActionRpc,
  orchNoteReadRpc,
  orchRunDetailRpc,
  orchRunEventsSubscription,
  orchRunsListRpc,
  orchTeamsAssistRpc,
  orchTeamsAssistStatusRpc,
  orchTeamsReadRpc,
  orchTeamsSaveRpc,
} from "../shared/rpc.js";
import {
  adaptDefaultRouteProfileToHosts,
  DEFAULT_HOST_ROUTE_PROFILE,
  DEFAULT_LOGICAL_TEAMS,
  mergeCatalogHostsWithProviders,
} from "../shared/settings.js";
import {
  QUERY_SCOPE,
  resolveServerId,
  runDetailKey,
  runsListKey,
  selectPreferredWorkspaceRun,
  sortRunsActiveFirst,
  RunEventsSubscriber,
} from "../client/query-keys.js";
import { messages, tKey } from "../client/i18n.js";
import {
  MAX_ENTRIES_PER_SECTION,
  MAX_ENTRY_TEXT_CHARS,
  MAX_RAW_SCAN_CHARS,
  ORCH_INBOX_KIND,
  ORCH_INBOX_VERSION,
  isOrchestratorInboxText,
  parseOrchestratorInbox,
  type InboxEntry,
  type ParsedInboxBatch,
} from "../client/inbox/parseInbox.js";
import { inboxRenderDataSchema, type InboxRenderData } from "../client/inbox/schema.js";
import { createInboxTimelineTransformer } from "../client/inbox/transformer.js";
import {
  canOpenInboxBoard,
  canOpenInboxRun,
  clearInboxNavigator,
  createInboxNavigator,
  hasInboxNavigator,
  openInboxBoard,
  openInboxRun,
  setInboxNavigator,
} from "../client/inbox/runtime.js";
import { InboxCard, formatInboxRunSuffix } from "../client/inbox/InboxCard.js";
import contributeClient, {
  HEADER_TOGGLE_BUTTON_ID,
  ORCHESTRATOR_PANEL_ID,
} from "../index.client.js";
import { RUNS_SCREEN_ID } from "../client/chrome/SidebarEntry.js";
import { RunPill, RunPillPopover, createRunPill } from "../client/chrome/RunPill.js";
import {
  ActionButton,
  ErrorBanner,
  KeyValueRow,
  MemberStateNode,
  StatusBadge,
  TabBar,
  TierChip,
  WCAG_AA_TEXT_RATIO,
  contrastRatio,
  formatMemberModel,
  memberStateLabel,
  memberStateNodeColor,
  memberStateTone,
  parseColorToRgb,
  relativeLuminance,
  resolveReadableTextOnSurface,
  resolveSolidButtonForeground,
} from "../client/ui-kit.js";
import { RunsScreen } from "../client/screens/RunsScreen.js";
import {
  AccordionCard,
  SegmentedChoice,
  TeamsScreen,
  TileChoice,
  buildRolePolicyBadges,
  formatHostRouteTitle,
} from "../client/screens/TeamsScreen.js";
import { ActivityView } from "../client/command-center/ActivityView.js";
import { CompactTeamHeader } from "../client/command-center/CompactTeamHeader.js";
import { DeliverView } from "../client/command-center/DeliverView.js";
import { LaunchWizardCard } from "../client/command-center/LaunchWizardCard.js";
import { NextActionBanner } from "../client/command-center/NextActionBanner.js";
import { OrchestratorPanel } from "../client/command-center/OrchestratorPanel.js";
import { TasksView } from "../client/command-center/TasksView.js";
import { useOrchestratorState, formatOrchEvent } from "../client/hooks/useOrchestratorState.js";
import { deriveNextAction } from "../shared/ui-contracts.js";
import {
  makeRouteProfile,
  makeRunState,
  makeTopology,
} from "../../core/test/fixtures.js";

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
  await fs.writeFile(path.join(dir, "README.md"), "# contract test\n", "utf8");
  await runGit(["add", "-A"]);
  await runGit(["commit", "-m", "init"]);
  return dir;
}

function createStrictPaseoHarness() {
  const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const hooks = new Map<string, Array<(payload: unknown, ctx: unknown) => unknown>>();
  const server = {
    registerSettings(def: { id: string; scope: string; version: number }) {
      return {
        def,
        read: async () => ({ status: "missing" as const, revision: null, values: undefined }),
        subscribe: () => () => undefined,
      };
    },
    handle(def: { name: string }, fn: (input: unknown, ctx: unknown) => unknown) {
      handlers.set(def.name, fn);
      return () => undefined;
    },
    addHook(name: string, fn: (payload: unknown, ctx: unknown) => unknown) {
      const list = hooks.get(name) ?? [];
      list.push(fn);
      hooks.set(name, list);
      return () => undefined;
    },
  };
  const paseo = {
    agents: {
      ref: (id: string) => ({ id, current: () => null }),
      subscribe: () => () => undefined,
      list: async () => [],
    },
    hosts: { list: async () => ({ self: { id: "local", label: "Local" }, hosts: [] }) },
  };
  return { server, handlers, hooks, paseo };
}

/** Walk a ReactElement tree and collect elements matching predicate. */
function collectElements(
  node: unknown,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) {
    for (const item of node) collectElements(item, predicate, out);
    return out;
  }
  if (node && typeof node === "object" && "props" in node) {
    const el = node as ReactElement<Record<string, unknown>>;
    if (predicate(el)) out.push(el);
    if (typeof el.type === "function") {
      // Mount child components using an isolated hook state so conditional hooks run strictly.
      const childState: HookState = { slots: [], cursor: 0, effects: [] };
      const prev = activeHookState.current;
      activeHookState.current = childState;
      try {
        const rendered = (el.type as (props: unknown) => unknown)(el.props);
        collectElements(rendered, predicate, out);
      } finally {
        activeHookState.current = prev;
      }
    } else if (el.props?.children !== undefined) {
      collectElements(el.props.children, predicate, out);
    }
  }
  return out;
}

function renderWithState(
  fn: () => unknown,
  state: HookState = { slots: [], cursor: 0, effects: [] },
) {
  state.cursor = 0;
  state.effects = [];
  const prev = activeHookState.current;
  activeHookState.current = state;
  let tree: unknown;
  try {
    tree = fn();
  } finally {
    activeHookState.current = prev;
  }
  for (const eff of state.effects) {
    eff.cb();
  }
  return { tree, state };
}

describe("L2 Paseo 0.22.1 strict host contract regressions", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    clearLivePaseo();
    vi.restoreAllMocks();
    mockUseWorkspace.mockReset();
    mockUseSubscription.mockReset();
    mockUseQuery.mockReset();
    mockUseMutation.mockReset();
    mockUseRpc.mockReset();
    mockInvalidateQueries.mockReset();
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("AUD-01/strict MCP collision: Designer tools return non-empty AgentToolResult.text and agent.open.before never echoes request.mcpServers keys", async () => {
    const repoRoot = await createTempRepo("dpo-l2-hooks-");
    tempDirs.push(repoRoot);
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
      loadRoutes: async () => makeRouteProfile(),
    });
    const router = new ToolRouter(engine);
    await engine.start();

    const harness = createStrictPaseoHarness();
    const savedPayloads: unknown[] = [];
    const hooksHandle = registerOrchestratorHooks(harness.server as never, {
      engine,
      router,
      readConfig: async () => ({
        teams: DEFAULT_LOGICAL_TEAMS,
        profile: makeRouteProfile(),
        hosts: [],
        providers: [],
      }),
      saveConfig: async (input) => {
        savedPayloads.push(input);
        return { teamsSaved: Boolean(input.teams), routesSaved: Boolean(input.profile) };
      },
      resolveMcpEndpoint: async () => ({
        url: "http://127.0.0.1:4310/mcp",
        bearerToken: "tok-collision-check",
        artifactsUrl: "http://127.0.0.1:4310/artifacts/r1/a1",
      }),
    });

    const openHook = harness.hooks.get("agent.open.before")![0]!;
    // Strict Paseo 0.22.1 rule: returning any key already present in request.mcpServers throws.
    const invokeOpenStrict = async (request: {
      mcpServers: Record<string, unknown>;
      [key: string]: unknown;
    }) => {
      const response = (await openHook({ request }, { paseo: harness.paseo })) as {
        tools?: Array<{
          name: string;
          execute: (input: unknown, ctx: unknown) => Promise<{ text?: string; isError?: boolean }>;
        }>;
        mcpServers?: Record<string, unknown>;
      };
      for (const returnedKey of Object.keys(response.mcpServers ?? {})) {
        if (Object.prototype.hasOwnProperty.call(request.mcpServers, returnedKey)) {
          throw new Error(
            `Paseo 0.22.1 rejection: agent.open.before echoed existing mcpServers key "${returnedKey}"`,
          );
        }
      }
      return response;
    };

    // 1) Team Designer open with existing saved MCP config keys
    const existingMcp = {
      "orchestrator": { type: "http", url: "http://127.0.0.1:8787/mcp" },
      "saved-tool": { type: "http", url: "http://127.0.0.1:9999/mcp" },
    };
    const designerRes = await invokeOpenStrict({
      agentId: "designer-1",
      workspaceId: "ws-1",
      provider: "antigravity",
      cwd: repoRoot,
      reason: "initial",
      purpose: "chat",
      title: "Orchestrator Team Designer",
      labels: { "orchestrator": "team-designer" },
      metadata: { "orchestrator.team-designer": true },
      capabilities: { appendSystemPrompt: true, tools: true, mcpServers: true, disabledTools: [] },
      tools: [],
      env: {},
      mcpServers: existingMcp,
    });
    expect(designerRes.mcpServers).toEqual({});

    const readTool = designerRes.tools?.find((t) => t.name === "orch_config_read");
    const saveTool = designerRes.tools?.find((t) => t.name === "orch_config_save");
    expect(readTool).toBeDefined();
    expect(saveTool).toBeDefined();

    // Strict Paseo plugin-tools invariant: AgentToolResult.text must be a non-empty string.
    const readResult = await readTool!.execute({}, { paseo: harness.paseo });
    expect(typeof readResult.text).toBe("string");
    expect(readResult.text!.trim().length).toBeGreaterThan(0);
    expect(JSON.parse(readResult.text!).teams.length).toBeGreaterThan(0);

    const emptySaveResult = await saveTool!.execute({}, { paseo: harness.paseo });
    expect(typeof emptySaveResult.text).toBe("string");
    expect(emptySaveResult.text!.trim().length).toBeGreaterThan(0);
    expect(emptySaveResult.isError).toBe(true);

    const saveResult = await saveTool!.execute(
      { teams: DEFAULT_LOGICAL_TEAMS },
      { paseo: harness.paseo },
    );
    expect(typeof saveResult.text).toBe("string");
    expect(saveResult.text!.trim().length).toBeGreaterThan(0);
    expect(JSON.parse(saveResult.text!)).toMatchObject({ ok: true, teamsSaved: true });
    expect(savedPayloads).toHaveLength(1);

    // 2) Captain and Member opens with existing MCP keys also must not echo them
    const capRes = await invokeOpenStrict({
      agentId: "cap-1",
      workspaceId: "ws-1",
      provider: "antigravity",
      cwd: repoRoot,
      reason: "initial",
      purpose: "chat",
      title: "Captain",
      labels: { "orchestrator": "captain" },
      metadata: { "orchestrator.captain": true },
      capabilities: { appendSystemPrompt: true, tools: true, mcpServers: true, disabledTools: [] },
      tools: [],
      env: {},
      mcpServers: existingMcp,
    });
    expect(capRes.mcpServers).toEqual({});

    const memRes = await invokeOpenStrict({
      agentId: "mem-1",
      workspaceId: "ws-1",
      provider: "byr",
      cwd: repoRoot,
      reason: "initial",
      purpose: "task",
      title: "Member",
      labels: { "orchestrator": "member", "orchestrator.run": "r1", "orchestrator.role": "engineer-1" },
      metadata: {},
      capabilities: { appendSystemPrompt: true, tools: true, mcpServers: true, disabledTools: [] },
      tools: [],
      env: {},
      mcpServers: existingMcp,
    });
    expect(memRes.mcpServers).toEqual({});

    hooksHandle.dispose();
    await engine.stop();
  });

  it("AUD-02/14: fallback spawnAgent never passes parent or background, sets orchestrator.parent/hostId metadata, and rejects cwd mismatch", async () => {
    const repoRoot = await createTempRepo("dpo-l2-spawn-");
    tempDirs.push(repoRoot);
    const worktreeDir = path.join(repoRoot, ".orchestrator", "wt", "r1", "t-impl");
    await fs.mkdir(worktreeDir, { recursive: true });

    const createCalls: Array<Record<string, unknown>> = [];
    let returnedCwd = worktreeDir;

    const fakePaseo = {
      agents: {
        ref: (id: string) => ({ id, current: () => null }),
        subscribe: () => () => undefined,
        list: async () => [],
        create: async (opts: Record<string, unknown>) => {
          createCalls.push(opts);
          // Strict Paseo 0.22.1 invariant: passing `parent` triggers resolvePlacement override.
          if ("parent" in opts && opts.parent !== undefined) {
            throw new Error("Paseo 0.22.1 rejection: spawnAgent must not pass parent");
          }
          return {
            id: "ag-spawned-1",
            cwd: returnedCwd,
            workspaceId: "ws-wt-1",
            current: () => ({
              id: "ag-spawned-1",
              cwd: returnedCwd,
              workspaceId: "ws-wt-1",
              status: "idle",
            }),
            refresh: async () => ({
              agent: {
                id: "ag-spawned-1",
                cwd: returnedCwd,
                workspaceId: "ws-wt-1",
                status: "idle",
              },
            }),
          };
        },
      },
      hosts: { list: async () => ({ self: { id: "local", label: "Local" }, hosts: [] }) },
      workspaces: {
        ref: () => ({
          current: () => ({ id: "ws-main", workspaceDirectory: repoRoot }),
          refresh: async () => ({ id: "ws-main", workspaceDirectory: repoRoot }),
          agents: {
            create: async () => {
              throw new Error("worktree spawn must NOT use main workspace create");
            },
          },
        }),
      },
    };
    capturing(fakePaseo as never);
    const driver = new PaseoHostDriver({ pollIntervalMs: 0 });

    const baseSpec: SpawnAgentSpec = {
      runId: "r1",
      role: "engineer-1",
      hostId: "local",
      workspaceId: "ws-main",
      cwd: worktreeDir,
      parentAgentId: "captain-123",
      endpoint: { provider: "deepseek-harness-native", model: "byr/deepseek-flash-lb" },
      transportMode: "direct-mcp",
      systemPrompt: "member prompt",
      initialPrompt: "implement hello.txt",
      env: {},
      labels: { "orchestrator.task": "t-impl" },
    };

    // 1) Happy path: cwd matches worktreeDir, parent omitted, metadata/labels set
    const ok = await driver.spawnAgent(baseSpec);
    expect(ok.agentRef).toEqual({
      hostId: "local",
      workspaceId: "ws-wt-1",
      agentId: "ag-spawned-1",
    });
    expect(createCalls).toHaveLength(1);
    const call = createCalls[0]!;
    expect("parent" in call).toBe(false);
    expect(call.cwd).toBe(worktreeDir);
    expect("background" in call).toBe(false);
    expect(call.labels).toMatchObject({
      "orchestrator": "member",
      "orchestrator.run": "r1",
      "orchestrator.parent": "captain-123",
      "paseo.parent-agent-id": "captain-123",
    });
    expect(call.metadata).toMatchObject({
      hostId: "local",
      "orchestrator.parentAgentId": "captain-123",
    });

    // 2) Mismatch path: daemon returned main repoRoot instead of worktreeDir -> SPAWN_CWD_MISMATCH
    returnedCwd = repoRoot;
    await expect(driver.spawnAgent(baseSpec)).rejects.toMatchObject({
      code: "SPAWN_CWD_MISMATCH",
    });

    driver.dispose();
  });

  it("worktree spawn provisions background workspace under Captain projectId, keeps member non-background with safe parent, and archives workspace on archiveAgent", async () => {
    const repoRoot = await createTempRepo("dpo-l2-bg-ws-");
    tempDirs.push(repoRoot);
    const worktreeDir = path.join(repoRoot, ".orchestrator", "wt", "r1", "FIX-1");
    await fs.mkdir(worktreeDir, { recursive: true });

    const wsCreateCalls: Array<Record<string, unknown>> = [];
    const wsAgentCreateCalls: Array<Record<string, unknown>> = [];
    const archivedAgents: string[] = [];
    const archivedWorkspaces: Array<{ id: string; opts: unknown }> = [];

    const fakePaseo = {
      agents: {
        ref: (id: string) => ({
          id,
          current: () =>
            id === "captain-123"
              ? {
                  id: "captain-123",
                  cwd: repoRoot,
                  workspaceId: "ws-main",
                  status: "running",
                  background: false,
                }
              : null,
          archive: async () => {
            archivedAgents.push(id);
          },
        }),
        subscribe: () => () => undefined,
        list: async () => [],
        create: async () => {
          throw new Error("should use workspaces.create when available for worktree cwd");
        },
      },
      hosts: { list: async () => ({ self: { id: "local", label: "Local" }, hosts: [] }) },
      workspaces: {
        ref: () => ({
          current: () => ({
            id: "ws-main",
            projectId: "prj-main",
            workspaceDirectory: repoRoot,
          }),
          refresh: async () => ({
            id: "ws-main",
            projectId: "prj-main",
            workspaceDirectory: repoRoot,
          }),
          agents: {
            create: async () => {
              throw new Error("worktree spawn must NOT reuse main workspace");
            },
          },
        }),
        create: async (opts: Record<string, unknown>) => {
          wsCreateCalls.push(opts);
          return {
            id: "ws-ephemeral-fix1",
            agents: {
              create: async (agentOpts: Record<string, unknown>) => {
                wsAgentCreateCalls.push(agentOpts);
                return {
                  id: "ag-fix1",
                  cwd: worktreeDir,
                  workspaceId: "ws-ephemeral-fix1",
                  current: () => ({
                    id: "ag-fix1",
                    cwd: worktreeDir,
                    workspaceId: "ws-ephemeral-fix1",
                    status: "idle",
                  }),
                };
              },
            },
          };
        },
        archive: async (id: string, opts?: unknown) => {
          archivedWorkspaces.push({ id, opts });
        },
      },
    };
    capturing(fakePaseo as never);
    const driver = new PaseoHostDriver({ pollIntervalMs: 0 });

    const spawned = await driver.spawnAgent({
      runId: "r1",
      role: "engineer-1",
      hostId: "local",
      workspaceId: "ws-main",
      cwd: worktreeDir,
      parentAgentId: "captain-123",
      title: "engineer-1",
      endpoint: { provider: "deepseek-harness-native", model: "byr/deepseek-v4.1-flash-coder" },
      transportMode: "direct-mcp",
      systemPrompt: "member prompt",
      initialPrompt: "Fix FIX-1",
      env: {},
      labels: { "orchestrator.task": "FIX-1" },
    });

    expect(spawned.agentRef).toEqual({
      hostId: "local",
      workspaceId: "ws-ephemeral-fix1",
      agentId: "ag-fix1",
    });
    expect(wsCreateCalls).toHaveLength(1);
    expect(wsCreateCalls[0]).toMatchObject({
      background: true,
      title: "engineer-1",
      source: {
        kind: "directory",
        path: worktreeDir,
        projectId: "prj-main",
      },
    });
    expect(wsAgentCreateCalls).toHaveLength(1);
    expect(wsAgentCreateCalls[0]).toMatchObject({
      parent: "captain-123",
      labels: {
        "orchestrator": "member",
        "orchestrator.parent": "captain-123",
        "paseo.parent-agent-id": "captain-123",
      },
    });
    expect("background" in wsAgentCreateCalls[0]!).toBe(false);

    await driver.archiveAgent(spawned.agentRef);
    expect(archivedAgents).toEqual(["ag-fix1"]);
    expect(archivedWorkspaces).toEqual([
      { id: "ws-ephemeral-fix1", opts: { force: true } },
    ]);

    driver.dispose();
  });

  it("same-workspace spawn passes parent when captain is live and visible, omits background, and safely degrades when captain is unavailable/background/race-missing", async () => {
    const repoRoot = await createTempRepo("dpo-l2-subagent-mount-");
    tempDirs.push(repoRoot);

    let captainSnapshot: Record<string, unknown> | null = {
      id: "captain-123",
      cwd: repoRoot,
      workspaceId: "ws-main",
      status: "running",
      background: false,
    };
    let failCallerNotFoundOnce = false;
    const sameWsCalls: Array<Record<string, unknown>> = [];

    const fakePaseo = {
      agents: {
        ref: (id: string) => ({
          id,
          current: () => (id === "captain-123" ? captainSnapshot : null),
          refresh: async () =>
            id === "captain-123" && captainSnapshot ? { agent: captainSnapshot } : null,
        }),
        subscribe: () => () => undefined,
        list: async () => [],
        create: async () => {
          throw new Error("same-workspace spawn should reuse workspaces.ref(id).agents.create");
        },
      },
      hosts: {
        list: async () => ({ self: { id: "local", label: "My Local Host" }, hosts: [] }),
      },
      workspaces: {
        ref: (wsId: string) => ({
          current: () => ({ id: wsId, projectId: "prj-main", workspaceDirectory: repoRoot }),
          refresh: async () => ({ id: wsId, projectId: "prj-main", workspaceDirectory: repoRoot }),
          agents: {
            create: async (opts: Record<string, unknown>) => {
              sameWsCalls.push(opts);
              if (failCallerNotFoundOnce && "parent" in opts) {
                failCallerNotFoundOnce = false;
                throw new Error("Caller agent captain-123 not found");
              }
              return {
                id: `ag-same-${sameWsCalls.length}`,
                cwd: repoRoot,
                workspaceId: wsId,
                current: () => ({
                  id: `ag-same-${sameWsCalls.length}`,
                  cwd: repoRoot,
                  workspaceId: wsId,
                  status: "idle",
                }),
              };
            },
          },
        }),
      },
    };
    capturing(fakePaseo as never);
    const driver = new PaseoHostDriver({ pollIntervalMs: 0 });

    const baseSpec: SpawnAgentSpec = {
      runId: "r1",
      role: "engineer-1",
      hostId: " LOCAL ",
      workspaceId: "ws-main",
      cwd: repoRoot,
      parentAgentId: "captain-123",
      endpoint: { provider: "deepseek-harness-native", model: "byr/deepseek-flash-lb" },
      transportMode: "direct-mcp",
      systemPrompt: "member prompt",
      initialPrompt: "read-only review",
      env: {},
      labels: { "orchestrator.task": "t-ro" },
    };

    // 1) Live visible captain + trimmed/uppercased host alias -> passes `parent`, omits `background`
    const live = await driver.spawnAgent(baseSpec);
    expect(live.agentRef.hostId).toBe("local");
    expect(sameWsCalls[0]).toMatchObject({
      parent: "captain-123",
      labels: {
        "orchestrator": "member",
        "orchestrator.parent": "captain-123",
        "paseo.parent-agent-id": "captain-123",
      },
    });
    expect("background" in sameWsCalls[0]!).toBe(false);

    // 2) Captain marked background -> omits `parent` (avoids inheriting background:true), keeps label
    captainSnapshot = {
      id: "captain-123",
      cwd: repoRoot,
      workspaceId: "ws-main",
      status: "running",
      background: true,
    };
    const bgCaptain = await driver.spawnAgent({ ...baseSpec, hostId: "my local host" });
    expect(bgCaptain.agentRef.hostId).toBe("local");
    expect(bgCaptain.degraded).toContain("parent-background:captain-123");
    expect("parent" in sameWsCalls[1]!).toBe(false);
    expect("background" in sameWsCalls[1]!).toBe(false);
    expect((sameWsCalls[1]!.labels as Record<string, string>)["paseo.parent-agent-id"]).toBe(
      "captain-123",
    );

    // 3) Captain archived -> omits `parent`, keeps label, never throws
    captainSnapshot = {
      id: "captain-123",
      cwd: repoRoot,
      workspaceId: "ws-main",
      status: "archived",
      archivedAt: "2026-12-28T06:00:00.000Z",
    };
    const archived = await driver.spawnAgent({ ...baseSpec, hostId: "local" });
    expect(archived.degraded).toContain("parent-archived:captain-123");
    expect("parent" in sameWsCalls[2]!).toBe(false);

    // 4) Captain unavailable -> omits `parent`, keeps label, never throws
    captainSnapshot = null;
    const missing = await driver.spawnAgent({ ...baseSpec, hostId: "local" });
    expect(missing.degraded).toContain("parent-unavailable:captain-123");
    expect("parent" in sameWsCalls[3]!).toBe(false);

    // 5) Race: captain disappears between pre-check and create -> retries once without `parent`
    captainSnapshot = {
      id: "captain-123",
      cwd: repoRoot,
      workspaceId: "ws-main",
      status: "running",
      background: false,
    };
    failCallerNotFoundOnce = true;
    const retried = await driver.spawnAgent({ ...baseSpec, hostId: "local" });
    expect(retried.degraded).toContain("parent-retry-without-caller:captain-123");
    expect(sameWsCalls[4]).toMatchObject({ parent: "captain-123" });
    expect("parent" in sameWsCalls[5]!).toBe(false);
    expect((sameWsCalls[5]!.labels as Record<string, string>)["paseo.parent-agent-id"]).toBe(
      "captain-123",
    );

    driver.dispose();
  });

  it("AUD-16: orch.teams.read returns non-null SHA-256 revision and orch.teams.save rejects stale revision with ERR_CONFLICT", async () => {
    const repoRoot = await createTempRepo("dpo-l2-occ-");
    tempDirs.push(repoRoot);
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
      loadRoutes: async () => makeRouteProfile(),
    });
    await engine.start();

    const harness = createStrictPaseoHarness();
    let persistedTeams = DEFAULT_LOGICAL_TEAMS;
    registerOrchestratorRpcHandlers(harness.server as never, {
      engine,
      loadSavedTeams: async () => persistedTeams,
      onTeamsChanged: async (next) => {
        persistedTeams = next.teams;
      },
    });

    const initial = (await harness.handlers.get(orchTeamsReadRpc.name)!(
      {},
      { paseo: harness.paseo },
    )) as { revision: string | null; teams: typeof DEFAULT_LOGICAL_TEAMS };
    expect(initial.revision).toMatch(/^[a-f0-9]{16}$/);

    // Stale revision must be rejected with ERR_CONFLICT without mutating saved data
    await expect(
      Promise.resolve().then(() =>
        harness.handlers.get(orchTeamsSaveRpc.name)!(
          { teams: [], revision: "stale-rev-000000" },
          { paseo: harness.paseo },
        ),
      ),
    ).rejects.toMatchObject({ code: "ERR_CONFLICT" });
    expect(persistedTeams).toEqual(DEFAULT_LOGICAL_TEAMS);

    // Matching revision succeeds and returns a valid revision
    const updated = (await harness.handlers.get(orchTeamsSaveRpc.name)!(
      { teams: DEFAULT_LOGICAL_TEAMS, revision: initial.revision },
      { paseo: harness.paseo },
    )) as { saved: boolean; revision: string };
    expect(updated.saved).toBe(true);
    expect(updated.revision).toBe(initial.revision);

    await engine.stop();
  });

  it("AUD-07/08/09/10: RunEventsSubscriber skips empty runId subscription and query keys stay isolated", () => {
    // 1) Query-key isolation & resolveServerId
    const openKey = runsListKey(false);
    const allKey = runsListKey(true);
    expect(openKey).not.toEqual(allKey);
    expect(openKey[0]).toBe(QUERY_SCOPE);
    expect(allKey[0]).toBe(QUERY_SCOPE);
    expect(openKey[1]).toBe("runs");
    expect(allKey[1]).toBe("runs");
    expect(runDetailKey("run-1")).toEqual([QUERY_SCOPE, "run", "run-1"]);
    expect(resolveServerId("local", [{ hostId: "local", serverId: "srv_local" }])).toBeUndefined();
    expect(
      resolveServerId("exusiai", [{ hostId: "exusiai", label: "exusiai", serverId: "srv_CuDQMQ02R0Ge" }]),
    ).toBe("srv_CuDQMQ02R0Ge");
    expect(resolveServerId("unknown-label", [{ hostId: "exusiai", serverId: "srv_1" }])).toBeUndefined();

    // 2) Strict subscription guard: empty/null runId MUST NOT invoke useSubscription
    mockUseSubscription.mockImplementation((def, input) => {
      // Simulate strict Paseo 0.22.1 Zod validation on subscription inputs
      def.input.parse(input);
      return { status: "live" };
    });

    const idleTree = renderWithState(() =>
      RunEventsSubscriber({ runId: "", onStatusChange: () => undefined }),
    );
    expect(() => collectElements(idleTree.tree, () => false)).not.toThrow();
    expect(mockUseSubscription).not.toHaveBeenCalled();

    const activeTree = renderWithState(() =>
      RunEventsSubscriber({ runId: "run-valid-1" }),
    );
    collectElements(activeTree.tree, () => false);
    expect(mockUseSubscription).toHaveBeenCalledTimes(1);
    expect(mockUseSubscription.mock.calls[0]?.[0].name).toBe(orchRunEventsSubscription.name);
    expect(mockUseSubscription.mock.calls[0]?.[1]).toEqual({ runId: "run-valid-1" });
  });

  it("AUD-33: TeamsScreen reloadAll preserves auto-save baseline and uses stable item keys", () => {
    const src = readFileSync(
      path.join(process.cwd(), "packages/paseo-plugin/client/screens/TeamsScreen.tsx"),
      "utf8",
    );
    // Verify reloadAll restores/resets lastSaved*Ref and revision inside Promise.all(...).then(...)
    expect(src).toMatch(/const reloadAll = \(\) => \{[\s\S]*?Promise\.all\(\[teamsQuery\.refetch\(\), routesQuery\.refetch\(\)\]\)[\s\S]*?lastSavedTeamsJsonRef\.current = JSON\.stringify\(teamsData\.teams\);[\s\S]*?teamsRevisionRef\.current = teamsData\.revision;/);
    expect(src).toMatch(/lastSavedRoutesJsonRef\.current = JSON\.stringify\(routesData\.profile\);[\s\S]*?routesRevisionRef\.current = routesData\.revision;/);
    // Verify editable names/patterns are NOT used as React keys on editable cards
    expect(src).toContain("key={teamIds[index] ?? `team-slot-${index}`}");
    expect(src).toContain("key={anchorStableIds[index] ?? `anchor-slot-${index}`}");
    expect(src).toContain("key={dynamicStableIds[index] ?? `dynamic-slot-${index}`}");
    expect(src).not.toMatch(/key=\{item\.name\}/);
    expect(src).not.toMatch(/key=\{anchor\.role\}/);
    expect(src).not.toMatch(/key=\{role\.pattern\}/);
  });

  it("member UI helpers show the current model and color state nodes by member state", () => {
    expect(
      formatMemberModel({ provider: "byr", model: "deepseek-flash", reasoningEffort: "high" }),
    ).toBe("byr/deepseek-flash · effort high");
    expect(formatMemberModel({ provider: "openai" })).toBe("openai");
    expect(formatMemberModel({})).toBe("Unrecorded");
    expect(formatMemberModel({}, "zh")).toBe("未记录");
    expect(memberStateLabel("attention", "en")).toBe("Attention");
    expect(memberStateLabel("attention", "zh")).toBe("待关注");
    expect(
      ["working", "idle", "stalled", "attention", "offline", "retired"].map(memberStateTone),
    ).toEqual(["info", "success", "danger", "warning", "danger", "neutral"]);

    const theme = {
      colors: {
        surface2: "#202020",
        statusSuccess: "#00aa00",
        statusWarning: "#ffaa00",
        statusDanger: "#ff0000",
        accent: "#0088ff",
        foreground: "#ffffff",
        foregroundMuted: "#888888",
      },
      fontSize: { xs: 11, sm: 12, md: 14, lg: 16 },
    };
    const workingColor = memberStateNodeColor(theme as never, "working");
    const idleColor = memberStateNodeColor(theme as never, "idle");
    const stalledColor = memberStateNodeColor(theme as never, "stalled");
    expect(workingColor).not.toBe(idleColor);
    expect(stalledColor).not.toBe(idleColor);

    const rendered = renderWithState(() =>
      MemberStateNode({
        theme: theme as never,
        layout: { compact: false } as never,
        state: "attention",
        testID: "member-state-attention",
      }),
    );
    const texts = collectElements(rendered.tree, (el) => el.type === "Text").map((el) =>
      String(el.props.children ?? ""),
    );
    expect(texts).toContain("memberState.attention");
    const node = collectElements(
      rendered.tree,
      (el) => el.props.testID === "member-state-attention",
    )[0];
    expect(node).toBeDefined();
  });

  it("mobile UI regressions: RunPill omits compact maxHeight and TeamsScreen guards mobile inputs and header", () => {
    mockUseRpc.mockImplementation(() => async () => ({ runs: [] }));
    mockUseWorkspace.mockImplementation((wsId, selector) =>
      wsId === "ws-mob"
        ? selector({ projectRootPath: "/tmp/repo-mob", directory: "/tmp/repo-mob" })
        : null,
    );
    mockUseQuery.mockImplementation(() => ({
      data: undefined,
      isPending: false,
      isError: false,
      error: null,
      refetch: async () => undefined,
    }));
    mockUseMutation.mockImplementation(() => ({
      mutate: () => undefined,
      mutateAsync: async () => undefined,
      isPending: false,
    }));

    const theme = {
      colors: {
        surface0: "#101010",
        surface1: "#181818",
        surface2: "#202020",
        border: "#303030",
        foreground: "#ffffff",
        foregroundMuted: "#888888",
        accent: "#0088ff",
        accentForeground: "#ffffff",
        statusSuccess: "#00aa00",
        statusWarning: "#ffaa00",
        statusDanger: "#ff0000",
      },
      fontSize: { sm: 12, base: 14, lg: 16 },
    };

    const renderPopover = (
      Component: typeof RunPillPopover,
      compact: boolean,
      testID: string,
    ) => {
      const rendered = renderWithState(() =>
        Component({
          theme: theme as never,
          layout: { compact } as never,
          workspaceId: "ws-mob",
          close: () => undefined,
          openScreen: () => undefined,
        } as never),
      );
      const scroll = collectElements(rendered.tree, (el) => el.props.testID === testID)[0];
      expect(scroll).toBeDefined();
      return {
        tree: rendered.tree,
        style: scroll!.props.style as Record<string, unknown>,
        contentContainerStyle: scroll!.props.contentContainerStyle as Record<string, unknown>,
      };
    };

    // RunPillPopover compact vs desktop
    const runCompact = renderPopover(RunPillPopover, true, "run-pill-popover");
    expect(runCompact.style.flex).toBe(1);
    expect(runCompact.style.minHeight).toBe(0);
    expect("maxHeight" in runCompact.style).toBe(false);
    expect(runCompact.contentContainerStyle).toMatchObject({
      paddingHorizontal: 14,
      paddingTop: 6,
      paddingBottom: 20,
      gap: 10,
    });
    const runHeaderTexts = collectElements(runCompact.tree, (el) => el.type === "Text").slice(0, 2);
    for (const el of runHeaderTexts) {
      const st = el.props.style as Record<string, unknown>;
      expect(typeof st.lineHeight).toBe("number");
      expect(st.flexShrink).toBe(1);
    }

    const runDesktop = renderPopover(RunPillPopover, false, "run-pill-popover");
    expect(runDesktop.style.maxHeight).toBe(420);


    // TeamsScreen mobile header, fs() fallbacks, and multiline/field safeguards
    const teamsSrc = readFileSync(
      path.join(process.cwd(), "packages/paseo-plugin/client/screens/TeamsScreen.tsx"),
      "utf8",
    );
    expect(teamsSrc).toMatch(/function fs\([\s\S]*?\): number \{/);
    expect(teamsSrc).toContain("sm: 12");
    expect(teamsSrc).toContain("base: 14");
    expect(teamsSrc).toContain("numberOfLines={layout.compact ? 4 : 2}");
    expect(teamsSrc).toContain("scrollEnabled");
    expect(teamsSrc).toContain("minHeight: layout.compact ? 104 : 58");
    expect(teamsSrc).toContain("maxHeight: 200");
    expect(teamsSrc).toContain('lineHeight: Math.round(fs(theme, "base") * 1.45)');
    expect(teamsSrc).toContain("numberOfLines={multiline ? 3 : 1}");
    expect(teamsSrc).toContain("minHeight: multiline ? 88 : 40");
    expect(teamsSrc).toContain("numberOfLines={expanded ? undefined : 2}");
    expect(teamsSrc).toContain("paddingTop: layout.compact ? 12 : 20");
    expect(teamsSrc).toMatch(/\{!layout\.compact \? \([\s\S]*?t\("teams\.title"\)[\s\S]*?\) : null\}/);
  });

});

function flattenChildrenText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(flattenChildrenText).join(" ");
  if (node && typeof node === "object" && "props" in node) {
    const el = node as ReactElement<Record<string, unknown>>;
    return flattenChildrenText(el.props?.children);
  }
  return "";
}

function collectText(tree: unknown): string {
  const texts = collectElements(tree, (el) => el.type === "Text");
  return texts.map((el) => flattenChildrenText(el.props.children)).join("\n");
}

function flattenStyle(style: unknown): Array<Record<string, unknown>> {
  if (!style) return [];
  if (Array.isArray(style)) return style.flatMap(flattenStyle);
  if (typeof style === "object") return [style as Record<string, unknown>];
  return [];
}

describe("r3 inbox fold: parser, schema, renderer, navigator, i18n", () => {
  const runId = "run-abc123456";
  const batchId = "batch-fixture";

  afterEach(() => {
    clearInboxNavigator();
    vi.restoreAllMocks();
  });

  const fixtureItems = [
    {
      id: "obx-1",
      seq: 1,
      createdAt: 1,
      source: "kernel_event",
      kind: "blocker",
      fromRole: "captain",
      taskId: "t-1",
      attemptId: null,
      leaseEpoch: 2,
      refs: ["note:design", "spec"],
      text: "NEEDLE_ENTRY_TEXT review <thing> & ok",
      wakeRequired: true,
      status: "pending",
      batchId: null,
      dropReason: null,
      retryCount: 0,
      deliveredAt: null,
    },
    {
      id: "obx-2",
      seq: 2,
      createdAt: 2,
      source: "member_report",
      kind: "question",
      fromRole: "engineer-1",
      taskId: null,
      attemptId: null,
      leaseEpoch: 0,
      refs: ["note:report"],
      text: "NEEDLE_REPORT_TEXT question for captain",
      wakeRequired: true,
      status: "pending",
      batchId: null,
      dropReason: null,
      retryCount: 0,
      deliveredAt: null,
    },
    {
      id: "obx-3",
      seq: 3,
      createdAt: 3,
      source: "member_report",
      kind: "plan",
      fromRole: "engineer-1",
      taskId: null,
      attemptId: null,
      leaseEpoch: 0,
      refs: ["note:progress"],
      text: "NEEDLE_PROGRESS_TEXT working on parser",
      wakeRequired: false,
      status: "pending",
      batchId: null,
      dropReason: null,
      retryCount: 0,
      deliveredAt: null,
    },
  ];

  function makeFixtureXml(): string {
    return formatCaptainInboxBatch(runId, batchId, fixtureItems as never);
  }

  function renderDataFromXml(xml: string): InboxRenderData {
    const transformer = createInboxTimelineTransformer();
    const result = transformer.transform({
      item: { type: "user_message", text: xml },
      phase: "complete",
    }) as { items: Array<{ data: InboxRenderData }> };
    return result.items[0]!.data;
  }

  function makeCardProps(
    data: InboxRenderData,
    options: { compact?: boolean; theme?: Record<string, unknown> } = {},
  ) {
    const theme = options.theme ?? {
      colors: {
        surface0: "#000000",
        surface1: "#111111",
        surface2: "#222222",
        border: "#333333",
        foreground: "#ffffff",
        foregroundMuted: "#888888",
        accent: "#00aaff",
        accentForeground: "#000000",
        statusSuccess: "#00ff00",
        statusWarning: "#ffaa00",
        statusDanger: "#ff0000",
      },
      fontSize: { sm: 10, base: 12, lg: 14 },
    };
    return {
      theme,
      host: { id: "host-1", label: "Host" },
      layout: { compact: options.compact ?? false, platform: "web" },
      agentId: "agent-1",
      item: {
        type: "plugin",
        kind: ORCH_INBOX_KIND,
        version: ORCH_INBOX_VERSION,
        data,
      },
      timestamp: new Date(2026, 0, 1, 12, 34, 56),
    } as never;
  }

  function toggleCard(tree: unknown): void {
    const toggle = collectElements(
      tree,
      (el) => el.props.testID === "inbox-card-toggle",
    )[0]!;
    (toggle.props.onPress as () => void)();
  }

  it("parses formatCaptainInboxBatch fixture with exact attributes, entities, refs, progress and directive", () => {
    const xml = makeFixtureXml();
    const prefixed = `  \n${xml}`;
    expect(isOrchestratorInboxText(prefixed)).toBe(true);
    const parsed = parseOrchestratorInbox(prefixed)!;
    expect(parsed.batchId).toBe(batchId);
    expect(parsed.batchSize).toBe(3);
    expect(parsed.runId).toBe(runId);
    expect(parsed.complete).toBe(true);
    expect(parsed.truncated).toBe(false);
    expect(parsed.rawChars).toBe(prefixed.length);
    expect(parsed.hasDirective).toBe(true);

    const event = parsed.kernelEvents[0]!;
    expect(event.seq).toBe(1);
    expect(event.kind).toBe("blocker");
    expect(event.role).toBe("captain");
    expect(event.taskId).toBe("t-1");
    expect(event.leaseEpoch).toBe(2);
    expect(event.refs).toEqual(["note:design", "spec"]);
    expect(event.text).toBe("NEEDLE_ENTRY_TEXT review <thing> & ok");

    const report = parsed.memberReports[0]!;
    expect(report.seq).toBe(2);
    expect(report.kind).toBe("question");
    expect(report.role).toBe("engineer-1");
    expect(report.taskId).toBeNull();
    expect(report.leaseEpoch).toBeNull();
    expect(report.refs).toEqual(["note:report"]);
    expect(report.text).toBe("NEEDLE_REPORT_TEXT question for captain");

    const progress = parsed.progressItems[0]!;
    expect(progress.seq).toBe(3);
    expect(progress.refs).toEqual(["note:progress"]);
    expect(parsed.progressCount).toBe(1);

    const serialized = JSON.stringify(parsed);
    expect(serialized).not.toContain("<orchestrator_inbox");
    expect(serialized).not.toContain("After handling this inbox batch");
    expect(serialized).not.toContain("<kernel_events>");
    expect(serialized).not.toContain("handling_directive");
  });

  it("handles no-match, malformed, entities, progress/directive, truncation, oversize and adversarial input safely", () => {
    expect(isOrchestratorInboxText("")).toBe(false);
    expect(isOrchestratorInboxText("normal user message")).toBe(false);
    expect(isOrchestratorInboxText(`prefix ${makeFixtureXml()}`)).toBe(false);
    expect(parseOrchestratorInbox("normal user message")).toBeNull();
    expect(parseOrchestratorInbox(`prefix ${makeFixtureXml()}`)).toBeNull();
    expect(parseOrchestratorInbox("<orchestrator_inbox_v2 batch_id=\"x\">")).toBeNull();
    expect(parseOrchestratorInbox(42 as never)).toBeNull();

    const entityXml = [
      '<orchestrator_inbox batch_id="b&amp;1" batch_size="1" run_id="run-1">',
      "<kernel_events>",
      `<event seq="1" kind="report" role="member" refs="note:a, note:b ,note:a">A &#65; &#x42; &apos;ok&apos; &quot;q&quot; &lt;x&gt; &amp;lt;</event>`,
      "</kernel_events>",
      "</orchestrator_inbox>",
    ].join("\n");
    const entityParsed = parseOrchestratorInbox(entityXml)!;
    expect(entityParsed.batchId).toBe("b&1");
    expect(entityParsed.kernelEvents[0]!.refs).toEqual(["note:a", "note:b", "note:a"]);
    expect(entityParsed.kernelEvents[0]!.text).toBe("A A B 'ok' \"q\" <x> &lt;");
    expect(entityParsed.complete).toBe(true);
    expect(entityParsed.hasDirective).toBe(false);

    const progressXml = [
      '<orchestrator_inbox batch_id="p-1" batch_size="2" run_id="run-p">',
      "<member_reports>",
      '<report seq="1" kind="done" role="engineer-2">reported</report>',
      "</member_reports>",
      '<progress_summary count="5">',
      '<item seq="2" kind="note" role="engineer-2" refs="note:x">item</item>',
      "</progress_summary>",
      "<handling_directive>handle now</handling_directive>",
      "</orchestrator_inbox>",
    ].join("\n");
    const progressParsed = parseOrchestratorInbox(progressXml)!;
    expect(progressParsed.memberReports).toHaveLength(1);
    expect(progressParsed.progressItems).toHaveLength(1);
    expect(progressParsed.progressCount).toBe(5);
    expect(progressParsed.hasDirective).toBe(true);
    expect(JSON.stringify(progressParsed)).not.toContain("handle now");

    const malformed = parseOrchestratorInbox(
      '<orchestrator_inbox batch_id="m-1"><kernel_events><event seq="1" kind="err">partial',
    )!;
    expect(malformed.complete).toBe(false);
    expect(malformed.truncated).toBe(true);
    expect(malformed.kernelEvents).toHaveLength(0);

    const missingClose = parseOrchestratorInbox(
      '<orchestrator_inbox batch_id="m-2"><kernel_events><event seq="1" kind="k">hello</event></kernel_events>',
    )!;
    expect(missingClose.complete).toBe(false);
    expect(missingClose.truncated).toBe(true);
    expect(missingClose.kernelEvents).toHaveLength(1);
    expect(missingClose.kernelEvents[0]!.text).toBe("hello");

    const longText = "L".repeat(MAX_ENTRY_TEXT_CHARS + 50);
    const longParsed = parseOrchestratorInbox(
      `<orchestrator_inbox batch_id="long"><kernel_events><event seq="1" kind="k">${longText}</event></kernel_events></orchestrator_inbox>`,
    )!;
    expect(longParsed.kernelEvents[0]!.text.length).toBe(MAX_ENTRY_TEXT_CHARS);
    expect(longParsed.kernelEvents[0]!.text.endsWith("…")).toBe(true);
    expect(longParsed.truncated).toBe(true);
    expect(longParsed.complete).toBe(true);
    expect(longParsed.kernelEvents[0]!.text).not.toContain("L".repeat(MAX_ENTRY_TEXT_CHARS));

    const manyEntries = Array.from(
      { length: MAX_ENTRIES_PER_SECTION + 3 },
      (_, index) => `<event seq="${index + 1}" kind="k">t${index}</event>`,
    ).join("");
    const capped = parseOrchestratorInbox(
      `<orchestrator_inbox batch_id="cap" batch_size="15"><kernel_events>${manyEntries}</kernel_events></orchestrator_inbox>`,
    )!;
    expect(capped.kernelEvents).toHaveLength(MAX_ENTRIES_PER_SECTION);
    expect(capped.truncated).toBe(true);
    expect(capped.kernelEvents.at(-1)!.text).toBe(`t${MAX_ENTRIES_PER_SECTION - 1}`);

    const oversize = parseOrchestratorInbox(
      `<orchestrator_inbox batch_id="big">${"x".repeat(MAX_RAW_SCAN_CHARS + 1000)}</orchestrator_inbox>`,
    )!;
    expect(oversize.rawChars).toBe(MAX_RAW_SCAN_CHARS);
    expect(oversize.complete).toBe(false);
    expect(oversize.truncated).toBe(true);

    const started = Date.now();
    const adversarial = parseOrchestratorInbox(
      `<orchestrator_inbox batch_id="x"><kernel_events>${"<event ".repeat(20000)}`,
    )!;
    expect(Date.now() - started).toBeLessThan(2000);
    expect(adversarial.complete).toBe(false);
    expect(adversarial.truncated).toBe(true);
    expect(adversarial.kernelEvents).toHaveLength(0);
    expect(JSON.stringify(adversarial)).not.toContain("<event ");
  });

  it("schema validates JSON-only render data and transformer falls back without raw XML", () => {
    const data = renderDataFromXml(makeFixtureXml());
    expect(inboxRenderDataSchema.safeParse(data).success).toBe(true);
    expect(JSON.parse(JSON.stringify(data))).toEqual(data);
    expect(inboxRenderDataSchema.safeParse({ ...data, v: 2 }).success).toBe(false);
    const fakeEntry: InboxEntry = {
      seq: 1,
      kind: "k",
      role: null,
      taskId: null,
      leaseEpoch: null,
      refs: [],
      text: "t",
    };
    expect(
      inboxRenderDataSchema.safeParse({
        ...data,
        kernelEvents: Array.from({ length: MAX_ENTRIES_PER_SECTION + 1 }, () => fakeEntry),
      }).success,
    ).toBe(false);

    const transformer = createInboxTimelineTransformer();
    expect(
      transformer.transform({
        item: { type: "user_message", text: "plain hello" },
        phase: "complete",
      }),
    ).toBeUndefined();
    expect(
      transformer.transform({
        item: { type: "user_message", text: `mid ${makeFixtureXml()}` },
        phase: "complete",
      }),
    ).toBeUndefined();
    expect(
      transformer.transform({
        item: { type: "assistant_message", text: makeFixtureXml() },
        phase: "complete",
      }),
    ).toBeUndefined();

    const nearMiss = transformer.transform({
      item: { type: "user_message", text: "<orchestrator_inbox_v2 raw-secret" },
      phase: "complete",
    }) as { items: Array<{ kind: string; version: number; data: InboxRenderData }> };
    expect(nearMiss.items).toHaveLength(1);
    expect(nearMiss.items[0]!.kind).toBe(ORCH_INBOX_KIND);
    expect(nearMiss.items[0]!.version).toBe(ORCH_INBOX_VERSION);
    expect(nearMiss.items[0]!.data.parseFailed).toBe(true);
    expect(JSON.stringify(nearMiss.items[0]!.data)).not.toContain("raw-secret");
    expect(inboxRenderDataSchema.safeParse(nearMiss.items[0]!.data).success).toBe(true);
  });

  it("renders a compact collapsed card, expands structured summaries only, and never leaks raw XML", () => {
    const data = renderDataFromXml(makeFixtureXml());
    setInboxNavigator(createInboxNavigator({ openScreen: () => undefined }));
    const state: HookState = { slots: [], cursor: 0, effects: [] };
    const collapsed = renderWithState(
      () => InboxCard(makeCardProps(data)),
      state,
    );
    const collapsedText = collectText(collapsed.tree);
    expect(collapsedText).toContain("inbox.summary");
    expect(collapsedText).toContain("inbox.expand");
    expect(collapsedText).toContain("inbox.runLabel");
    expect(collapsedText).toContain("12:34:56");
    expect(collapsedText).toContain("inbox.attention · blocker");
    expect(collapsedText).toContain("inbox.attention · question");
    expect(collapsedText).not.toContain("NEEDLE_ENTRY_TEXT");
    expect(collapsedText).not.toContain("NEEDLE_REPORT_TEXT");
    expect(collapsedText).not.toContain("NEEDLE_PROGRESS_TEXT");
    expect(collapsedText).not.toContain("note:design");
    expect(collapsedText).not.toContain("<orchestrator_inbox");
    expect(collapsedText).not.toContain("After handling this inbox batch");

    toggleCard(collapsed.tree);
    const expanded = renderWithState(
      () => InboxCard(makeCardProps(data)),
      state,
    );
    const expandedText = collectText(expanded.tree);
    expect(expandedText).toContain("inbox.collapse");
    expect(expandedText).toContain("inbox.events (1)");
    expect(expandedText).toContain("inbox.reports (1)");
    expect(expandedText).toContain("inbox.progress (1)");
    expect(expandedText).toContain("NEEDLE_ENTRY_TEXT review <thing> & ok");
    expect(expandedText).toContain("NEEDLE_REPORT_TEXT question for captain");
    expect(expandedText).toContain("NEEDLE_PROGRESS_TEXT working on parser");
    expect(expandedText).toContain("note:design");
    expect(expandedText).toContain("note:spec");
    expect(expandedText).toContain("note:report");
    expect(expandedText).toContain("note:progress");
    expect(expandedText).toContain("inbox.directiveNote");
    expect(expandedText).toContain("inbox.open");
    expect(expandedText).toContain("panel.board");
    expect(expandedText).not.toContain("<orchestrator_inbox");
    expect(expandedText).not.toContain("handling_directive");
    expect(expandedText).not.toContain("After handling this inbox batch");
    // Entry text is clamped to 4 lines.
    const entryTexts = collectElements(
      expanded.tree,
      (el) =>
        el.type === "Text" &&
        typeof el.props.children === "string" &&
        el.props.children.includes("NEEDLE_ENTRY_TEXT"),
    );
    expect(entryTexts).toHaveLength(1);
    expect(entryTexts[0]!.props.numberOfLines).toBe(4);
  });

  it("caps attention badges at 3 and shows compact receiving/parseFailed fallbacks", () => {
    const manyKinds = [
      ["offline", "a"],
      ["error", "b"],
      ["conflict", "c"],
      ["question", "d"],
      ["blocker", "e"],
    ]
      .map(([kind, text], index) => `<event seq="${index + 1}" kind="${kind}">${text}</event>`)
      .join("");
    const many = parseOrchestratorInbox(
      `<orchestrator_inbox batch_id="many"><kernel_events>${manyKinds}</kernel_events></orchestrator_inbox>`,
    )!;
    const renderData: InboxRenderData = {
      ...many,
      v: ORCH_INBOX_VERSION,
      parseFailed: false,
    };
    const tree = renderWithState(() => InboxCard(makeCardProps(renderData))).tree;
    const text = collectText(tree);
    expect(text).toContain("inbox.attention · blocker");
    expect(text).toContain("inbox.attention · question");
    expect(text).toContain("inbox.attention · conflict");
    expect(text).not.toContain("inbox.attention · offline");
    expect(text).not.toContain("inbox.attention · error");

    const streamingData: InboxRenderData = {
      v: ORCH_INBOX_VERSION,
      parseFailed: false,
      batchId: null,
      batchSize: null,
      runId: null,
      kernelEvents: [],
      memberReports: [],
      progressItems: [],
      progressCount: null,
      hasDirective: false,
      complete: false,
      truncated: false,
      rawChars: 40,
    };
    const streamingTree = renderWithState(() =>
      InboxCard(makeCardProps(streamingData)),
    ).tree;
    const streamingText = collectText(streamingTree);
    expect(streamingText).toContain("inbox.receiving");
    expect(streamingText).not.toContain("<orchestrator_inbox");

    const failedData: InboxRenderData = {
      ...streamingData,
      parseFailed: true,
      truncated: true,
    };
    const failedState: HookState = { slots: [], cursor: 0, effects: [] };
    const failed = renderWithState(
      () => InboxCard(makeCardProps(failedData)),
      failedState,
    );
    expect(collectText(failed.tree)).toContain("inbox.parseFallback");
    toggleCard(failed.tree);
    const failedExpanded = renderWithState(
      () => InboxCard(makeCardProps(failedData)),
      failedState,
    );
    expect(collectText(failedExpanded.tree)).toContain("inbox.parseFallback");
    expect(collectText(failedExpanded.tree)).not.toContain("<orchestrator_inbox");
  });

  it("navigates to runs via openScreen and optional board via rpc + workspaceLayout with fallback", async () => {
    const data = renderDataFromXml(makeFixtureXml());
    expect(formatInboxRunSuffix(runId)).toBe("123456");
    expect(formatInboxRunSuffix(null)).toBe("—");

    const openScreens: Array<{ screenId: string; params?: Record<string, string> }> = [];
    const boardOpens: Array<Record<string, unknown>> = [];
    const rpcInputs: unknown[] = [];
    setInboxNavigator(
      createInboxNavigator({
        openScreen: (input) => openScreens.push(input),
        workspaceLayout: (workspaceId) => ({
          open: (target, options) =>
            boardOpens.push({ workspaceId, target, options }),
        }),
        rpc: async (input) => {
          rpcInputs.push(input);
          return { run: { captainRef: { workspaceId: "ws-inbox" } } };
        },
      }),
    );
    expect(hasInboxNavigator()).toBe(true);

    const state: HookState = { slots: [], cursor: 0, effects: [] };
    const collapsed = renderWithState(() => InboxCard(makeCardProps(data)), state);
    toggleCard(collapsed.tree);
    const expanded = renderWithState(() => InboxCard(makeCardProps(data)), state);

    const entry = collectElements(
      expanded.tree,
      (el) => el.props.testID === "inbox-entry-events-0",
    )[0]!;
    expect(entry.props.disabled).toBe(false);
    (entry.props.onPress as () => void)();
    expect(openScreens).toEqual([{ screenId: "runs", params: { runId } }]);

    const openRunButton = collectElements(
      expanded.tree,
      (el) => el.props.testID === "inbox-open-run",
    )[0]!;
    (openRunButton.props.onPress as () => void)();
    expect(openScreens).toHaveLength(2);

    const boardButton = collectElements(
      expanded.tree,
      (el) => el.props.testID === "inbox-open-board",
    )[0]!;
    (boardButton.props.onPress as () => void)();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rpcInputs).toEqual([{ runId }]);
    expect(boardOpens).toEqual([
      {
        workspaceId: "ws-inbox",
        target: { panelId: "orchestrator", params: { tab: "activity", runId } },
        options: { placement: { type: "explorer" } },
      },
    ]);
  });

  it("falls back to openScreen when board fails and hides navigation when none exists", async () => {
    const fallbackOpen: Array<{ screenId: string; params?: Record<string, string> }> = [];
    setInboxNavigator(
      createInboxNavigator({
        openScreen: (input) => fallbackOpen.push(input),
        workspaceLayout: () => ({
          open: () => {
            throw new Error("board unavailable");
          },
        }),
        rpc: async () => ({ run: { captainRef: { workspaceId: "ws-inbox" } } }),
      }),
    );
    expect(await openInboxBoard(runId)).toBe(true);
    expect(fallbackOpen).toEqual([{ screenId: "runs", params: { runId: runId } }]);
    expect(openInboxRun(runId)).toBe(true);
    expect(fallbackOpen).toHaveLength(2);

    clearInboxNavigator();
    const data = renderDataFromXml(makeFixtureXml());
    const state: HookState = { slots: [], cursor: 0, effects: [] };
    const collapsed = renderWithState(() => InboxCard(makeCardProps(data)), state);
    toggleCard(collapsed.tree);
    const expanded = renderWithState(() => InboxCard(makeCardProps(data)), state);
    const text = collectText(expanded.tree);
    expect(text).toContain("inbox.noNav");
    expect(
      collectElements(
        expanded.tree,
        (el) => el.props.testID === "inbox-open-run" || el.props.testID === "inbox-open-board",
      ),
    ).toHaveLength(0);
    const entry = collectElements(
      expanded.tree,
      (el) => el.props.testID === "inbox-entry-events-0",
    )[0]!;
    expect(entry.props.disabled).toBe(true);
    await expect(openInboxBoard(runId)).resolves.toBe(false);
  });

  it("applies theme colors and smaller compact spacing", () => {
    const data = renderDataFromXml(makeFixtureXml());
    const compactTree = renderWithState(() =>
      InboxCard(makeCardProps(data, { compact: true })),
    ).tree;
    const comfortableTree = renderWithState(() =>
      InboxCard(makeCardProps(data, { compact: false })),
    ).tree;

    const compactRoot = collectElements(
      compactTree,
      (el) => el.props.testID === "inbox-card",
    )[0]!;
    expect(flattenStyle(compactRoot.props.style)).toContainEqual(
      expect.objectContaining({ backgroundColor: "#111111", borderColor: "#333333" }),
    );
    const compactHeader = collectElements(
      compactTree,
      (el) => el.props.testID === "inbox-card-toggle",
    )[0]!;
    const comfortableHeader = collectElements(
      comfortableTree,
      (el) => el.props.testID === "inbox-card-toggle",
    )[0]!;
    const compactStyles = flattenStyle(compactHeader.props.style);
    const comfortableStyles = flattenStyle(comfortableHeader.props.style);
    expect(compactStyles).toContainEqual(
      expect.objectContaining({ paddingHorizontal: 8, paddingVertical: 6 }),
    );
    expect(comfortableStyles).toContainEqual(
      expect.objectContaining({ paddingHorizontal: 12, paddingVertical: 9 }),
    );
  });

  it("provides complete inbox i18n keys in en, zh and zh-CN", () => {
    const resources = (
      messages as unknown as {
        resources: Record<string, { inbox: Record<string, string> }>;
      }
    ).resources;
    const keys = [
      "title",
      "summary",
      "open",
      "expand",
      "collapse",
      "receiving",
      "parseFallback",
      "empty",
      "attention",
      "events",
      "reports",
      "progress",
      "directiveNote",
      "noNav",
      "refs",
      "runLabel",
    ];
    for (const lang of ["en", "zh", "zh-CN"]) {
      const inbox = resources[lang]?.inbox;
      expect(inbox).toBeDefined();
      for (const key of keys) {
        expect(typeof inbox?.[key]).toBe("string");
        expect(inbox?.[key]?.length ?? 0).toBeGreaterThan(0);
      }
    }
    expect(resources.en!.inbox.summary).toBe(
      "Team inbox · {{events}} events / {{reports}} reports",
    );
    expect(resources.zh!.inbox.summary).toBe(
      "团队沟通流 · {{events}} 事件 / {{reports}} 上报",
    );
    expect(resources["zh-CN"]!.inbox).toEqual(resources.zh!.inbox);
  });

  it("handles escaped closing tags, header-only truncation, empty sections, invalid attrs/entities, and id/ref caps", () => {
    // Real formatCaptainInboxBatch fixture with embedded closing tags, quotes, and CJK/emoji.
    const trickyXml = formatCaptainInboxBatch("run-tricky-1", "batch-tricky", [
      {
        id: "obx-t1",
        seq: 5,
        createdAt: 1,
        source: "member_report",
        kind: "finding",
        fromRole: "engineer-2",
        taskId: "t-quote\"&<>",
        attemptId: null,
        leaseEpoch: 1,
        refs: ["note:a,b", "note:c"],
        text: "Literal </event> and </report> and </orchestrator_inbox> 中文 🚀",
        wakeRequired: true,
        status: "pending",
        batchId: null,
        dropReason: null,
        retryCount: 0,
        deliveredAt: null,
      },
      {
        id: "obx-t2",
        seq: 2,
        createdAt: 2,
        source: "member_report",
        kind: "progress",
        fromRole: "engineer-1",
        taskId: null,
        attemptId: null,
        leaseEpoch: 0,
        refs: [],
        text: "Earlier seq sorted first",
        wakeRequired: false,
        status: "pending",
        batchId: null,
        dropReason: null,
        retryCount: 0,
        deliveredAt: null,
      },
    ] as never);
    const tricky = parseOrchestratorInbox(trickyXml)!;
    expect(tricky.complete).toBe(true);
    expect(tricky.truncated).toBe(false);
    expect(tricky.kernelEvents).toEqual([]);
    expect(tricky.memberReports).toHaveLength(1);
    expect(tricky.memberReports[0]!.taskId).toBe('t-quote"&<>');
    expect(tricky.memberReports[0]!.text).toBe(
      "Literal </event> and </report> and </orchestrator_inbox> 中文 🚀",
    );
    expect(tricky.progressItems).toHaveLength(1);
    expect(tricky.progressCount).toBe(1);
    expect(inboxRenderDataSchema.safeParse({ ...tricky, v: ORCH_INBOX_VERSION, parseFailed: false }).success).toBe(true);

    // Header truncated before closing '>'.
    const headerOnly = parseOrchestratorInbox(
      '<orchestrator_inbox batch_id="hdr-1" run_id="run-hdr"',
    )!;
    expect(headerOnly.batchId).toBe("hdr-1");
    expect(headerOnly.runId).toBe("run-hdr");
    expect(headerOnly.complete).toBe(false);
    expect(headerOnly.truncated).toBe(true);
    expect(headerOnly.kernelEvents).toEqual([]);

    // Unclosed event inside a closed root still yields complete:false, truncated:true.
    const unclosedEvent = parseOrchestratorInbox(
      '<orchestrator_inbox batch_id="ue-1"><kernel_events><event seq="1" kind="k">cut</kernel_events></orchestrator_inbox>',
    )!;
    expect(unclosedEvent.complete).toBe(false);
    expect(unclosedEvent.truncated).toBe(true);
    expect(unclosedEvent.kernelEvents).toEqual([]);

    // Empty valid batch with 0 items.
    const emptyBatch = parseOrchestratorInbox(
      '<orchestrator_inbox batch_id="empty" batch_size="0" run_id="run-e"></orchestrator_inbox>',
    )!;
    expect(emptyBatch.complete).toBe(true);
    expect(emptyBatch.truncated).toBe(false);
    expect(emptyBatch.hasDirective).toBe(false);
    expect(emptyBatch.kernelEvents).toEqual([]);

    // Self-closing entry skipped; invalid numeric attrs & invalid entities stay safe.
    const oddXml = [
      `<orchestrator_inbox batch_id="${"b".repeat(300)}" batch_size="-5" run_id="${"r".repeat(300)}">`,
      "<kernel_events>",
      '<event seq="1" kind="skip"/>',
      `<event seq="abc" leaseEpoch="0" kind="${"k".repeat(80)}" role="${"o".repeat(80)}" taskId="${"t".repeat(150)}" refs="${Array.from({ length: 30 }, (_, i) => `r${i}-${"x".repeat(140)}`).join(",")}">&#99999999; &#xD800; &#0; &#xZZ; &unknown; &amp</event>`,
      "</kernel_events>",
      "</orchestrator_inbox>",
    ].join("\n");
    const oddParsed = parseOrchestratorInbox(oddXml)!;
    expect(oddParsed.batchId?.length).toBe(256);
    expect(oddParsed.runId?.length).toBe(256);
    expect(oddParsed.batchSize).toBeNull();
    expect(oddParsed.kernelEvents).toHaveLength(1);
    const oddEntry = oddParsed.kernelEvents[0]!;
    expect(oddEntry.seq).toBeNull();
    expect(oddEntry.leaseEpoch).toBeNull();
    expect(oddEntry.kind.length).toBe(64);
    expect(oddEntry.role?.length).toBe(64);
    expect(oddEntry.taskId?.length).toBe(128);
    expect(oddEntry.refs).toHaveLength(24);
    expect(oddEntry.refs[0]!.length).toBe(128);
    expect(oddEntry.text).toBe("&#99999999; &#xD800; &#0; &#xZZ; &unknown; &amp");
    expect(
      inboxRenderDataSchema.safeParse({
        ...oddParsed,
        v: ORCH_INBOX_VERSION,
        parseFailed: false,
      }).success,
    ).toBe(true);
  });

  it("handles transformer edge cases (unexpected phase, null/non-string items, fnv1a ids, streaming leak check, thrown error fallback)", () => {
    const transformer = createInboxTimelineTransformer();
    expect(transformer.transform({ item: null as never, phase: "complete" })).toBeUndefined();
    expect(
      transformer.transform({ item: { type: "user_message", text: 123 as never }, phase: "complete" }),
    ).toBeUndefined();

    // Unexpected phase returns structured parseFailed fallback with no raw XML.
    const unexpectedPhase = transformer.transform({
      item: { type: "user_message", text: "<orchestrator_inbox>SECRET_PHASE_XML" },
      phase: "mystery" as never,
    }) as { items: Array<{ id: string; data: InboxRenderData }> };
    expect(unexpectedPhase.items).toHaveLength(1);
    expect(unexpectedPhase.items[0]!.data.parseFailed).toBe(true);
    expect(unexpectedPhase.items[0]!.id).toMatch(/^orch-inbox:fallback:[0-9a-f]{8}$/);
    expect(JSON.stringify(unexpectedPhase.items[0]!.data)).not.toContain("SECRET_PHASE_XML");
    expect(inboxRenderDataSchema.safeParse(unexpectedPhase.items[0]!.data).success).toBe(true);

    // Without batchId/runId, deterministic FNV-1a id distinguishes different payloads; runId fallback works.
    const noIdA = transformer.transform({
      item: { type: "user_message", text: "<orchestrator_inbox><kernel_events><event seq=\"1\" kind=\"a\">A</event></kernel_events></orchestrator_inbox>" },
      phase: "complete",
    }) as { items: Array<{ id: string; data: InboxRenderData }> };
    const noIdA2 = transformer.transform({
      item: { type: "user_message", text: "<orchestrator_inbox><kernel_events><event seq=\"1\" kind=\"a\">A</event></kernel_events></orchestrator_inbox>" },
      phase: "complete",
    }) as { items: Array<{ id: string; data: InboxRenderData }> };
    const noIdB = transformer.transform({
      item: { type: "user_message", text: "<orchestrator_inbox><kernel_events><event seq=\"1\" kind=\"b\">B</event></kernel_events></orchestrator_inbox>" },
      phase: "complete",
    }) as { items: Array<{ id: string; data: InboxRenderData }> };
    expect(noIdA.items[0]!.id).toMatch(/^orch-inbox:[0-9a-f]{8}$/);
    expect(noIdA.items[0]!.id).toBe(noIdA2.items[0]!.id);
    expect(noIdA.items[0]!.id).not.toBe(noIdB.items[0]!.id);

    const runOnly = transformer.transform({
      item: { type: "user_message", text: '<orchestrator_inbox run_id="run-only-id"></orchestrator_inbox>' },
      phase: "complete",
    }) as { items: Array<{ id: string }> };
    expect(runOnly.items[0]!.id).toBe("orch-inbox:run-only-id");

    // Streaming with full XML still hides entry text.
    const streamingFull = transformer.transform({
      item: { type: "user_message", text: makeFixtureXml() },
      phase: "streaming",
    }) as { items: Array<{ id: string; data: InboxRenderData }> };
    expect(streamingFull.items[0]!.id).toBe(`orch-inbox:${batchId}`);
    expect(streamingFull.items[0]!.data.complete).toBe(false);
    expect(JSON.stringify(streamingFull.items[0]!.data)).not.toContain("NEEDLE_ENTRY_TEXT");
    expect(JSON.stringify(streamingFull.items[0]!.data)).not.toContain("<orchestrator_inbox");

    // Getter throwing inside transform triggers structured catch fallback without throwing.
    const throwingInput = {
      item: { type: "user_message", text: "<orchestrator_inbox>SECRET_THROW_XML" },
      get phase(): "complete" {
        throw new Error("boom inside phase getter");
      },
    };
    const caught = transformer.transform(throwingInput as never) as {
      items: Array<{ id: string; data: InboxRenderData }>;
    };
    expect(caught.items).toHaveLength(1);
    expect(caught.items[0]!.id).toMatch(/^orch-inbox:fallback:[0-9a-f]{8}$/);
    expect(caught.items[0]!.data.parseFailed).toBe(true);
    expect(JSON.stringify(caught.items[0]!.data)).not.toContain("SECRET_THROW_XML");
    expect(inboxRenderDataSchema.safeParse(caught.items[0]!.data).success).toBe(true);
  });

  it("covers renderer empty/null-runId/legacy-theme/invalid-timestamp/bracket-attention and navigator fallbacks", async () => {
    // Empty complete batch shows inbox.empty and omits runLabel and actions when runId is null.
    const emptyData: InboxRenderData = {
      v: ORCH_INBOX_VERSION,
      parseFailed: false,
      batchId: "b-empty",
      batchSize: 0,
      runId: null,
      kernelEvents: [],
      memberReports: [],
      progressItems: [],
      progressCount: 0,
      hasDirective: false,
      complete: true,
      truncated: false,
      rawChars: 42,
    };
    setInboxNavigator(createInboxNavigator({ openScreen: () => undefined }));
    const emptyState: HookState = { slots: [], cursor: 0, effects: [] };
    const noFontSizeTheme = {
      colors: {
        surface0: "#000",
        surface1: "#111",
        surface2: "#222",
        border: "#333",
        foreground: "#fff",
        foregroundMuted: "#888",
        accent: "#0af",
        accentForeground: "#000",
        statusSuccess: "#0f0",
        statusWarning: "#fa0",
        statusDanger: "#f00",
      },
    };
    const props = makeCardProps(emptyData, { theme: noFontSizeTheme }) as unknown as Record<string, unknown>;
    props.timestamp = new Date(NaN);
    const collapsed = renderWithState(() => InboxCard(props as never), emptyState);
    const toggle = collectElements(collapsed.tree, (el) => el.props.testID === "inbox-card-toggle")[0]!;
    expect(toggle.props.accessibilityState).toEqual({ expanded: false });
    expect(collectText(collapsed.tree)).toContain("--:--:--");
    expect(collectText(collapsed.tree)).not.toContain("inbox.runLabel");
    (toggle.props.onPress as () => void)();
    const expanded = renderWithState(() => InboxCard(props as never), emptyState);
    const toggleExpanded = collectElements(expanded.tree, (el) => el.props.testID === "inbox-card-toggle")[0]!;
    expect(toggleExpanded.props.accessibilityState).toEqual({ expanded: true });
    const emptyExpandedText = collectText(expanded.tree);
    expect(emptyExpandedText).toContain("inbox.empty");
    expect(emptyExpandedText).not.toContain("inbox.events (0)");
    expect(emptyExpandedText).not.toContain("inbox.reports (0)");
    expect(emptyExpandedText).not.toContain("inbox.progress (0)");
    expect(
      collectElements(expanded.tree, (el) => el.props.testID === "inbox-open-run" || el.props.testID === "inbox-open-board"),
    ).toHaveLength(0);
    // Toggle back to collapsed.
    (toggleExpanded.props.onPress as () => void)();
    const recollapsed = renderWithState(() => InboxCard(props as never), emptyState);
    expect(
      collectElements(recollapsed.tree, (el) => el.props.testID === "inbox-card-toggle")[0]!.props.accessibilityState,
    ).toEqual({ expanded: false });

    // Bracket-token attention detection from text.
    const bracketData = renderDataFromXml(
      '<orchestrator_inbox batch_id="br"><kernel_events><event seq="1" kind="notice">[permission_waiting] approve?</event><event seq="2" kind="notice">[host_offline] host down</event></kernel_events></orchestrator_inbox>',
    );
    const bracketText = collectText(renderWithState(() => InboxCard(makeCardProps(bracketData))).tree);
    expect(bracketText).toContain("inbox.attention · question");
    expect(bracketText).toContain("inbox.attention · offline");

    // Empty complete batch with a real runId and directive shows empty + directive + actions, never (0) sections.
    const emptyWithRunState: HookState = { slots: [], cursor: 0, effects: [] };
    const emptyWithRunData: InboxRenderData = {
      ...emptyData,
      runId,
      hasDirective: true,
    };
    const emptyWithRunCollapsed = renderWithState(
      () => InboxCard(makeCardProps(emptyWithRunData)),
      emptyWithRunState,
    );
    toggleCard(emptyWithRunCollapsed.tree);
    const emptyWithRunExpanded = renderWithState(
      () => InboxCard(makeCardProps(emptyWithRunData)),
      emptyWithRunState,
    );
    const emptyWithRunText = collectText(emptyWithRunExpanded.tree);
    expect(emptyWithRunText).toContain("inbox.empty");
    expect(emptyWithRunText).toContain("inbox.directiveNote");
    expect(emptyWithRunText).not.toContain("inbox.events (0)");
    expect(emptyWithRunText).not.toContain("inbox.reports (0)");
    expect(emptyWithRunText).not.toContain("inbox.progress (0)");
    expect(
      collectElements(emptyWithRunExpanded.tree, (el) => el.props.testID === "inbox-open-run"),
    ).toHaveLength(1);
    expect(
      collectElements(emptyWithRunExpanded.tree, (el) => el.props.testID === "inbox-open-board"),
    ).toHaveLength(1);

    // Empty incomplete batch shows receiving state without inbox.empty or (0) sections.
    const emptyIncompleteState: HookState = { slots: [], cursor: 0, effects: [] };
    const emptyIncompleteData: InboxRenderData = {
      ...emptyData,
      complete: false,
    };
    const emptyIncompleteCollapsed = renderWithState(
      () => InboxCard(makeCardProps(emptyIncompleteData)),
      emptyIncompleteState,
    );
    toggleCard(emptyIncompleteCollapsed.tree);
    const emptyIncompleteExpanded = renderWithState(
      () => InboxCard(makeCardProps(emptyIncompleteData)),
      emptyIncompleteState,
    );
    const emptyIncompleteText = collectText(emptyIncompleteExpanded.tree);
    expect(emptyIncompleteText).toContain("inbox.receiving");
    expect(emptyIncompleteText).not.toContain("inbox.empty");
    expect(emptyIncompleteText).not.toContain("inbox.events (0)");
    expect(emptyIncompleteText).not.toContain("inbox.reports (0)");
    expect(emptyIncompleteText).not.toContain("inbox.progress (0)");

    // createInboxNavigator edge cases: no capabilities -> null; openScreen-only -> board falls back to openScreen.
    expect(createInboxNavigator({})).toBeNull();
    expect(createInboxNavigator({ rpc: async () => ({}) })).toBeNull();
    expect(createInboxNavigator({ workspaceLayout: () => ({ open: () => undefined }) })).toBeNull();
    clearInboxNavigator();
    expect(canOpenInboxRun()).toBe(false);
    expect(canOpenInboxBoard()).toBe(false);
    const screenOnlyCalls: Array<{ screenId: string; params?: Record<string, string> }> = [];
    const screenOnly = createInboxNavigator({ openScreen: (input) => screenOnlyCalls.push(input) });
    expect(screenOnly?.canOpen).toBe(true);
    expect(screenOnly?.canOpenRun).toBe(true);
    expect(screenOnly?.canOpenBoard).toBe(true);
    expect(screenOnly?.openBoard).toBeUndefined();
    setInboxNavigator(screenOnly);
    expect(canOpenInboxRun()).toBe(true);
    expect(canOpenInboxBoard()).toBe(true);
    expect(openInboxRun("")).toBe(false);
    expect(await openInboxBoard("")).toBe(false);
    expect(await openInboxBoard(runId)).toBe(true);
    expect(screenOnlyCalls).toEqual([{ screenId: "runs", params: { runId } }]);

    // rpc returning missing workspaceId falls back to openScreen.
    const missingWsCalls: Array<{ screenId: string; params?: Record<string, string> }> = [];
    setInboxNavigator(
      createInboxNavigator({
        openScreen: (input) => missingWsCalls.push(input),
        workspaceLayout: () => ({ open: () => { throw new Error("should not be called"); } }),
        rpc: async () => ({ run: { captainRef: {} } }),
      }),
    );
    expect(await openInboxBoard(runId)).toBe(true);
    expect(missingWsCalls).toEqual([{ screenId: "runs", params: { runId } }]);

    // Throwing openScreen returns false safely.
    setInboxNavigator(
      createInboxNavigator({
        openScreen: () => { throw new Error("nav crashed"); },
      }),
    );
    expect(openInboxRun(runId)).toBe(false);
    expect(await openInboxBoard(runId)).toBe(false);

    // Board-only host (workspaceLayout + rpc, no openScreen): run cannot open silently,
    // board opens for real, and the card hides the run button while keeping the board button.
    const boardOnlyOpens: Array<Record<string, unknown>> = [];
    const boardOnly = createInboxNavigator({
      workspaceLayout: (workspaceId) => ({
        open: (target, options) =>
          boardOnlyOpens.push({ workspaceId, target, options }),
      }),
      rpc: async () => ({ run: { captainRef: { workspaceId: "ws-board-only" } } }),
    });
    expect(boardOnly?.canOpen).toBe(true);
    expect(boardOnly?.canOpenRun).toBe(false);
    expect(boardOnly?.canOpenBoard).toBe(true);
    setInboxNavigator(boardOnly);
    expect(canOpenInboxRun()).toBe(false);
    expect(canOpenInboxBoard()).toBe(true);
    expect(openInboxRun(runId)).toBe(false);
    expect(await openInboxBoard(runId)).toBe(true);
    expect(boardOnlyOpens).toEqual([
      {
        workspaceId: "ws-board-only",
        target: { panelId: "orchestrator", params: { tab: "activity", runId } },
        options: { placement: { type: "explorer" } },
      },
    ]);
    const boardOnlyData = renderDataFromXml(makeFixtureXml());
    const boardOnlyState: HookState = { slots: [], cursor: 0, effects: [] };
    const boardOnlyCollapsed = renderWithState(
      () => InboxCard(makeCardProps(boardOnlyData)),
      boardOnlyState,
    );
    toggleCard(boardOnlyCollapsed.tree);
    const boardOnlyExpanded = renderWithState(
      () => InboxCard(makeCardProps(boardOnlyData)),
      boardOnlyState,
    );
    expect(
      collectElements(
        boardOnlyExpanded.tree,
        (el) => el.props.testID === "inbox-open-run",
      ),
    ).toHaveLength(0);
    expect(
      collectElements(
        boardOnlyExpanded.tree,
        (el) => el.props.testID === "inbox-open-board",
      ),
    ).toHaveLength(1);
    const boardOnlyEntry = collectElements(
      boardOnlyExpanded.tree,
      (el) => el.props.testID === "inbox-entry-events-0",
    )[0]!;
    expect(boardOnlyEntry.props.disabled).toBe(true);
    expect(boardOnlyEntry.props.accessibilityState).toEqual({ disabled: true });
    (boardOnlyEntry.props.onPress as () => void)();

    // Board-only host whose rpc cannot resolve a workspace falls back to the missing
    // run action and reports failure instead of pretending success.
    const boardNoFallbackOpens: unknown[] = [];
    const boardNoFallback = createInboxNavigator({
      workspaceLayout: () => ({
        open: () => boardNoFallbackOpens.push("opened"),
      }),
      rpc: async () => ({ run: { captainRef: {} } }),
    });
    setInboxNavigator(boardNoFallback);
    expect(openInboxRun(runId)).toBe(false);
    expect(await openInboxBoard(runId)).toBe(false);
    expect(boardNoFallbackOpens).toHaveLength(0);

    // Board-only host where rpc rejects or workspaceLayout.open throws also returns false.
    const boardRejectOpens: unknown[] = [];
    setInboxNavigator(
      createInboxNavigator({
        workspaceLayout: () => ({
          open: () => boardRejectOpens.push("opened"),
        }),
        rpc: async () => { throw new Error("rpc boom"); },
      }),
    );
    expect(await openInboxBoard(runId)).toBe(false);
    expect(boardRejectOpens).toHaveLength(0);

    setInboxNavigator(
      createInboxNavigator({
        workspaceLayout: () => ({
          open: () => { throw new Error("panel boom"); },
        }),
        rpc: async () => ({ run: { captainRef: { workspaceId: "ws-throw" } } }),
      }),
    );
    expect(await openInboxBoard(runId)).toBe(false);
  });
});

describe("closed run visibility and rebuild entry regressions (Slices A, B & C)", () => {
  const closedTheme = {
    colors: {
      surface0: "#101010",
      surface1: "#181818",
      surface2: "#202020",
      border: "#303030",
      foreground: "#ffffff",
      foregroundMuted: "#888888",
      accent: "#0088ff",
      accentForeground: "#ffffff",
      statusSuccess: "#00aa00",
      statusWarning: "#ffaa00",
      statusDanger: "#ff0000",
    },
    fontSize: { xs: 11, sm: 12, code: 12, base: 14, md: 14, lg: 16 },
  };
  const desktopLayout = { compact: false, isCompact: false };
  const makeSummary = (overrides: Record<string, unknown> = {}) => ({
    runId: "run-closed-100001",
    teamName: "mixed-team",
    mode: "contract" as const,
    gate: "risk-gate" as const,
    mergeStrategy: "rebase" as const,
    status: "closed" as const,
    repoRoot: "/tmp/repo-closed",
    baseBranch: "main",
    integrationBranch: "orch/run-closed-100001/main",
    taskCount: 1,
    activeTaskCount: 0,
    stalledTaskCount: 0,
    activeMemberCount: 0,
    pendingApprovalCount: 1,
    updatedAt: 2_000,
    ...overrides,
  });

  afterEach(() => {
    clearInboxNavigator();
    vi.restoreAllMocks();
    mockUseWorkspace.mockReset();
    mockUseSubscription.mockReset();
    mockUseQuery.mockReset();
    mockUseMutation.mockReset();
    mockUseRpc.mockReset();
    mockInvalidateQueries.mockReset();
  });

  const findByTestId = (tree: unknown, id: string) =>
    collectElements(tree, (el) => typeof el.type === "string" && el.props.testID === id);

  const wireDefaultMocks = (
    runs: readonly ReturnType<typeof makeSummary>[],
    detailsByRunId: Record<string, Record<string, unknown>>,
    workspaceRoot = "/tmp/repo-closed",
  ) => {
    const rpcCalls: Array<{ name: string; input: unknown }> = [];
    const queryOpts: Array<Record<string, unknown>> = [];
    mockUseWorkspace.mockImplementation((wsId, selector) =>
      wsId === "ws-closed"
        ? selector({ projectRootPath: workspaceRoot, directory: workspaceRoot })
        : null,
    );
    mockUseRpc.mockImplementation((def) => async (input: unknown) => {
      rpcCalls.push({ name: def.name, input });
      if (def.name === orchRunsListRpc.name) return { runs };
      if (def.name === orchRunDetailRpc.name) {
        const req = input as { runId: string };
        return detailsByRunId[req.runId] ?? { run: null, commLog: [], sharedNotes: [], events: [] };
      }
      if (def.name === orchTeamsReadRpc.name) {
        return { teams: [makeTopology()], revision: "rev-1", source: "defaults" };
      }
      return {};
    });
    mockUseSubscription.mockImplementation((_def, _input) => ({ status: "live" }));
    mockUseMutation.mockImplementation(() => ({
      mutate: () => undefined,
      mutateAsync: async () => undefined,
      isPending: false,
    }));
    mockUseQuery.mockImplementation((opts) => {
      queryOpts.push(opts);
      const key = Array.isArray(opts.queryKey) ? opts.queryKey : [];
      if (key[0] === QUERY_SCOPE && key[1] === "runs") {
        return {
          data: { runs },
          isPending: false,
          isFetching: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        };
      }
      if (key[0] === QUERY_SCOPE && key[1] === "run") {
        const rid = String(key[2] ?? "");
        const detail = detailsByRunId[rid];
        return {
          data: detail,
          isPending: false,
          isFetching: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        };
      }
      if (key[0] === QUERY_SCOPE && key[1] === "teams") {
        return {
          data: { teams: [makeTopology()], revision: "rev-1", source: "defaults" },
          isPending: false,
          isFetching: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        };
      }
      return {
        data: undefined,
        isPending: false,
        isFetching: false,
        isError: false,
        error: null,
        refetch: async () => undefined,
      };
    });
    return { rpcCalls, queryOpts };
  };

  it("sortRunsActiveFirst and selectPreferredWorkspaceRun enforce active-first ordering, root normalization, and closed fallback", () => {
    const input = [
      makeSummary({ runId: "c-old", status: "closed", updatedAt: 100 }),
      makeSummary({ runId: "a-old", status: "active", updatedAt: 200 }),
      makeSummary({ runId: "c-new", status: "closed", updatedAt: 900 }),
      makeSummary({ runId: "p-new", status: "paused", updatedAt: 500 }),
      makeSummary({ runId: "a-new", status: "active", updatedAt: 400 }),
    ];
    const snapshot = [...input];
    const sorted = sortRunsActiveFirst(input);
    expect(sorted.map((r) => r.runId)).toEqual(["p-new", "a-new", "a-old", "c-new", "c-old"]);
    expect(input).toEqual(snapshot);

    // Roots not ready or empty never fall back to unrelated workspaces.
    expect(selectPreferredWorkspaceRun(input, { ready: false, roots: ["/tmp/repo-closed"] })).toBeUndefined();
    expect(selectPreferredWorkspaceRun(input, { ready: true, roots: [] })).toBeUndefined();

    // Mixed active + closed: prefers active (updatedAt desc).
    const winRuns = [
      makeSummary({ runId: "win-closed", status: "closed", repoRoot: "C:\\Repo\\App\\", updatedAt: 9_000 }),
      makeSummary({ runId: "win-active", status: "active", repoRoot: "c:/repo/app", updatedAt: 1_000 }),
      makeSummary({ runId: "other-active", status: "active", repoRoot: "/other/repo", updatedAt: 99_000 }),
    ];
    expect(
      selectPreferredWorkspaceRun(winRuns, { ready: true, roots: ["C:/Repo/App"] })?.runId,
    ).toBe("win-active");

    // Closed-only workspace: falls back to most recently updated closed run.
    const closedOnly = [
      makeSummary({ runId: "win-closed-old", status: "closed", repoRoot: "/tmp/repo-closed/", updatedAt: 1_000 }),
      makeSummary({ runId: "win-closed-new", status: "closed", repoRoot: "/tmp/repo-closed", updatedAt: 5_000 }),
    ];
    expect(
      selectPreferredWorkspaceRun(closedOnly, { ready: true, roots: ["/tmp/repo-closed"] })?.runId,
    ).toBe("win-closed-new");
  });

  it("RunPill and RunPillPopover keep closed runs visible, expose Team Panel/Runs CTAs, and hide mutating controls", async () => {
    const closedSummary = makeSummary({
      runId: "run-closed-pill",
      status: "closed",
      pendingApprovalCount: 1,
      stalledTaskCount: 0,
      activeMemberCount: 0,
      updatedAt: 5_000,
    });
    const closedDetail = {
      run: makeRunState({
        runId: "run-closed-pill",
        repoRoot: "/tmp/repo-closed",
        status: "closed",
        captainWakePaused: true,
        approvals: {
          "apr-1": {
            id: "apr-1",
            kind: "plan",
            summary: "Historical plan approval",
            status: "pending",
            feedback: "",
            createdAt: 1_000,
          },
        },
      }),
      commLog: [],
      sharedNotes: [],
      events: [],
    };
    const { rpcCalls, queryOpts } = wireDefaultMocks([closedSummary], {
      "run-closed-pill": closedDetail,
    });

    // 1) RunPill renders non-null pill with localized closed status (no hardcoded Chinese),
    //    exposes a11y wrapper, and queries includeClosed:true
    const openOrchestratorPanel = vi.fn();
    const DirectRunPill = createRunPill({ openOrchestratorPanel });
    const directOpenPopover = vi.fn();
    const directTree = renderWithState(() =>
      DirectRunPill({
        workspaceId: "ws-closed",
        openPopover: directOpenPopover,
      } as never),
    );
    const directWrapper = findByTestId(directTree.tree, "orch-run-status-pill")[0];
    expect(directWrapper).toBeDefined();
    expect(directWrapper!.props.accessibilityRole).toBe("button");
    expect(directWrapper!.props.accessibilityLabel).toBeTruthy();
    const directPillEl = collectElements(directTree.tree, (el) => el.type === "ComposerPill")[0];
    expect(directPillEl).toBeDefined();
    expect(String(directPillEl!.props.label)).toContain("runs.statusClosed");
    expect(String(directPillEl!.props.title)).toContain("pills.runLabel");
    (directPillEl!.props.onPress as () => void)();
    expect(openOrchestratorPanel).toHaveBeenCalledWith("ws-closed", {
      tab: "tasks",
    });
    expect(directOpenPopover).not.toHaveBeenCalled();

    // Fallback popover path when openOrchestratorPanel is not provided
    const openTeamPanel = vi.fn();
    let capturedPopover: ((props: Record<string, unknown>) => unknown) | null = null;
    const BoundRunPill = createRunPill({ openTeamPanel });
    const pillTree = renderWithState(() =>
      BoundRunPill({
        workspaceId: "ws-closed",
        openPopover: (cmp: unknown) => {
          capturedPopover = cmp as (props: Record<string, unknown>) => unknown;
        },
      } as never),
    );
    const pillEl = collectElements(pillTree.tree, (el) => el.type === "ComposerPill")[0];
    expect(pillEl).toBeDefined();
    expect(String(pillEl!.props.label)).toContain("runs.statusClosed");
    expect(String(pillEl!.props.title)).toContain("pills.runLabel");

    const runsListQuery = queryOpts.find(
      (q) => Array.isArray(q.queryKey) && q.queryKey[0] === QUERY_SCOPE && q.queryKey[1] === "runs",
    );
    expect(runsListQuery).toBeDefined();
    expect(runsListQuery!.queryKey).toEqual(runsListKey(true));
    expect(runsListQuery!.refetchInterval).toBe(5000);
    await (runsListQuery!.queryFn as () => Promise<unknown>)();
    expect(rpcCalls).toContainEqual({
      name: orchRunsListRpc.name,
      input: { includeClosed: true },
    });

    // 2) RunPillPopover closed state: renders notice + CTAs, retains read-only approval, hides all mutations
    (pillEl!.props.onPress as () => void)();
    expect(capturedPopover).not.toBeNull();
    const close = vi.fn();
    const openScreen = vi.fn();
    const popTree = renderWithState(() =>
      capturedPopover!({
        theme: closedTheme,
        layout: desktopLayout,
        workspaceId: "ws-closed",
        close,
        openScreen,
      }),
    );
    expect(findByTestId(popTree.tree, "run-pill-closed-notice")).toHaveLength(1);
    expect(findByTestId(popTree.tree, "run-pill-open-team-panel")).toHaveLength(1);
    expect(findByTestId(popTree.tree, "run-pill-open-runs")).toHaveLength(1);
    expect(collectText(popTree.tree)).toContain("Historical plan approval");

    for (const forbidden of [
      "run-pill-pause",
      "run-pill-resume",
      "run-pill-resume-wake",
      "run-pill-mode-none",
      "run-pill-mode-delegation",
      "run-pill-mode-team",
      "run-pill-mode-contract",
      "run-pill-merge-rebase",
      "run-pill-merge-merge",
      "run-pill-approve-apr-1",
      "run-pill-reject-apr-1",
    ]) {
      expect(findByTestId(popTree.tree, forbidden)).toHaveLength(0);
    }

    (findByTestId(popTree.tree, "run-pill-open-team-panel")[0]!.props.onPress as () => void)();
    expect(openTeamPanel).toHaveBeenCalledWith("ws-closed");
    expect(close).toHaveBeenCalledTimes(1);

    (findByTestId(popTree.tree, "run-pill-open-runs")[0]!.props.onPress as () => void)();
    expect(openScreen).toHaveBeenCalledWith({
      screenId: RUNS_SCREEN_ID,
      params: { runId: "run-closed-pill" },
    });
    expect(close).toHaveBeenCalledTimes(2);

    // 3) Plain RunPillPopover without openTeamPanel falls back to openScreen(RUNS_SCREEN_ID)
    const fallbackClose = vi.fn();
    const fallbackOpenScreen = vi.fn();
    const fallbackPop = renderWithState(() =>
      RunPillPopover({
        theme: closedTheme,
        layout: desktopLayout,
        workspaceId: "ws-closed",
        close: fallbackClose,
        openScreen: fallbackOpenScreen,
      } as never),
    );
    (findByTestId(fallbackPop.tree, "run-pill-open-team-panel")[0]!.props.onPress as () => void)();
    expect(fallbackOpenScreen).toHaveBeenCalledWith({
      screenId: RUNS_SCREEN_ID,
      params: { runId: "run-closed-pill" },
    });
    expect(fallbackClose).toHaveBeenCalledTimes(1);

    // 4) Workspace with no runs at all returns null
    wireDefaultMocks([], {});
    const emptyPill = renderWithState(() =>
      RunPill({ workspaceId: "ws-closed", openPopover: () => undefined } as never),
    );
    expect(emptyPill.tree).toBeNull();
  });

  it("contributeClient wires run-pill and addHeaderButton to ORCHESTRATOR_PANEL_ID with RUNS_SCREEN_ID fallback and omits subagents-pill", async () => {
    const registeredPills = new Map<string, (props: Record<string, unknown>) => unknown>();
    const headerButtons: Array<{
      id: string;
      workspaceId: string;
      button: { icon?: string; behavior: { kind: string; onPress?: () => void } };
    }> = [];
    const removedHeaderButtons: string[] = [];
    const layoutOpens: Array<Record<string, unknown>> = [];
    const screenOpens: Array<Record<string, unknown>> = [];
    let shouldThrowLayout = false;
    let workspaceListener: ((update: unknown) => void) | null = null;
    let unsubscribedWorkspaces = 0;

    const makeClient = (
      withLayout: boolean,
      options?: {
        listRejects?: boolean;
        catalogWorkspaces?: Array<{ id: string }>;
        entries?: Array<{ id: string; archivingAt?: string | null }>;
      },
    ) => ({
      rpc: async (contract: { name?: string }) => {
        if (contract?.name === "orch.catalog" && options?.catalogWorkspaces) {
          return { workspaces: options.catalogWorkspaces };
        }
        return {};
      },
      paseo: {
        workspaces: {
          list: async () => {
            if (options?.listRejects) throw new Error("list unavailable");
            return {
              requestId: "req-1",
              entries: options?.entries ?? [
                { id: "ws-closed", archivingAt: null },
                { id: "ws-archiving", archivingAt: "2026-12-29T00:00:00.000Z" },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            };
          },
          subscribe: (handler: (update: unknown) => void) => {
            workspaceListener = handler;
            return () => {
              unsubscribedWorkspaces += 1;
            };
          },
        },
      },
      addScreen: () => () => undefined,
      addWorkspacePanel: () => () => undefined,
      addSidebarHeaderItem: () => () => undefined,
      addHeaderButton: (contribution: (typeof headerButtons)[number]) => {
        headerButtons.push(contribution);
        return {
          update: () => undefined,
          remove: () => {
            removedHeaderButtons.push(`${contribution.id}:${contribution.workspaceId}`);
          },
        };
      },
      addComposerPillItem: (def: { id: string; Component: (props: Record<string, unknown>) => unknown }) => {
        registeredPills.set(def.id, def.Component);
        return () => undefined;
      },
      addComposerItem: () => () => undefined,
      addCommandCenterItem: () => () => undefined,
      openScreen: (input: Record<string, unknown>) => screenOpens.push(input),
      ...(withLayout
        ? {
            workspaceLayout: (wsId: string) => ({
              open: (target: unknown, opts: unknown) => {
                if (shouldThrowLayout) throw new Error("layout unavailable");
                layoutOpens.push({ wsId, target, opts });
              },
            }),
          }
        : {}),
    });

    const closedSummary = makeSummary({ runId: "run-wire-1", status: "closed" });
    wireDefaultMocks([closedSummary], {
      "run-wire-1": {
        run: makeRunState({ runId: "run-wire-1", repoRoot: "/tmp/repo-closed", status: "closed" }),
        commLog: [],
        sharedNotes: [],
        events: [],
      },
    });

    // 1) Normal host: reads `{ entries }` (filtering archivingAt), subscribes to upsert/remove,
    //    run-pill opens ORCHESTRATOR_PANEL_ID; layout throw falls back to RUNS_SCREEN_ID
    const cleanup = contributeClient(makeClient(true) as never);
    await new Promise((r) => setTimeout(r, 0));
    expect(registeredPills.has("run-pill")).toBe(true);
    expect(registeredPills.has("subagents-pill")).toBe(false);
    expect(
      headerButtons.some(
        (b) =>
          b.id === HEADER_TOGGLE_BUTTON_ID &&
          b.workspaceId === "ws-closed" &&
          b.button.icon === "Cpu",
      ),
    ).toBe(true);
    expect(headerButtons.some((b) => b.workspaceId === "ws-archiving")).toBe(false);

    // Dynamic lifecycle updates via workspaces.subscribe
    workspaceListener!({ kind: "upsert", workspace: { id: "ws-new", archivingAt: null } });
    expect(headerButtons.some((b) => b.workspaceId === "ws-new")).toBe(true);
    workspaceListener!({
      kind: "upsert",
      workspace: { id: "ws-new", archivingAt: "2026-12-29T01:00:00.000Z" },
    });
    expect(removedHeaderButtons).toContain(`${HEADER_TOGGLE_BUTTON_ID}:ws-new`);
    workspaceListener!({ kind: "remove", id: "ws-closed" });
    expect(removedHeaderButtons).toContain(`${HEADER_TOGGLE_BUTTON_ID}:ws-closed`);

    const runOpenPopover = vi.fn();
    const runPillTree = renderWithState(() =>
      registeredPills.get("run-pill")!({
        workspaceId: "ws-closed",
        openPopover: runOpenPopover,
      }),
    );
    const runComposerPill = collectElements(runPillTree.tree, (el) => el.type === "ComposerPill")[0]!;
    (runComposerPill.props.onPress as () => void)();
    expect(runOpenPopover).not.toHaveBeenCalled();
    expect(layoutOpens).toEqual([
      {
        wsId: "ws-closed",
        target: {
          panelId: ORCHESTRATOR_PANEL_ID,
          params: { tab: "tasks" },
        },
        opts: { placement: { type: "explorer" } },
      },
    ]);

    shouldThrowLayout = true;
    (runComposerPill.props.onPress as () => void)();
    expect(screenOpens).toEqual([{ screenId: RUNS_SCREEN_ID }]);
    cleanup();
    expect(unsubscribedWorkspaces).toBe(1);

    // 2) Fallback to orchCatalogRpc when workspaces.list rejects
    headerButtons.length = 0;
    removedHeaderButtons.length = 0;
    const cleanupFallback = contributeClient(
      makeClient(true, {
        listRejects: true,
        catalogWorkspaces: [{ id: "ws-catalog-1" }],
      }) as never,
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(
      headerButtons.some(
        (b) => b.id === HEADER_TOGGLE_BUTTON_ID && b.workspaceId === "ws-catalog-1",
      ),
    ).toBe(true);
    cleanupFallback();
    expect(removedHeaderButtons).toContain(`${HEADER_TOGGLE_BUTTON_ID}:ws-catalog-1`);

    // 3) Host without workspaceLayout: run-pill falls back cleanly to RUNS_SCREEN_ID
    screenOpens.length = 0;
    const cleanupNoLayout = contributeClient(makeClient(false) as never);
    const runOpenPopoverFallback = vi.fn();
    const runPillFallback = renderWithState(() =>
      registeredPills.get("run-pill")!({
        workspaceId: "ws-closed",
        openPopover: runOpenPopoverFallback,
      }),
    );
    const runComposerPillFallback = collectElements(runPillFallback.tree, (el) => el.type === "ComposerPill")[0]!;
    (runComposerPillFallback.props.onPress as () => void)();
    expect(runOpenPopoverFallback).not.toHaveBeenCalled();
    expect(screenOpens).toEqual([{ screenId: RUNS_SCREEN_ID }]);
    cleanupNoLayout();
  });

  it("M1-4: validates async orch.teams.assist & orch.teams.assist.status contracts and TeamsScreen polling safeguards", () => {
    expect(ORCH_RPCS["orch.teams.assist"]).toBe(orchTeamsAssistRpc);
    expect(ORCH_RPCS["orch.teams.assist.status"]).toBe(orchTeamsAssistStatusRpc);

    // Input schemas accept async flag and bounded waitMs <= 15_000, reject > 15_000
    expect(
      OrchTeamsAssistInputSchema.safeParse({
        message: "add reviewer role",
        async: true,
        waitMs: 5_000,
      }).success,
    ).toBe(true);
    expect(
      OrchTeamsAssistInputSchema.safeParse({
        message: "add reviewer role",
        waitMs: 15_001,
      }).success,
    ).toBe(false);
    expect(
      OrchTeamsAssistStatusInputSchema.safeParse({ jobId: "assist-123" }).success,
    ).toBe(true);
    expect(OrchTeamsAssistStatusInputSchema.safeParse({ jobId: "" }).success).toBe(
      false,
    );

    // Output schema accepts running payload without reply/teams/profile
    expect(
      OrchTeamsAssistOutputSchema.safeParse({
        ok: true,
        jobId: "assist-123",
        status: "running",
        agentId: "designer-1",
        workspaceId: "ws-1",
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      }).success,
    ).toBe(true);
    // And terminal payload with reply/turnStatus/updated/teams/profile
    expect(
      OrchTeamsAssistStatusOutputSchema.safeParse({
        ok: true,
        jobId: "assist-123",
        status: "completed",
        turnStatus: "completed",
        agentId: "designer-1",
        workspaceId: "ws-1",
        reply: "done",
        teams: DEFAULT_LOGICAL_TEAMS,
        profile: makeRouteProfile(),
        updated: true,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_001_000,
        completedAt: 1_700_000_001_000,
      }).success,
    ).toBe(true);
    expect(
      OrchTeamsAssistOutputSchema.safeParse({
        ok: true,
        jobId: "assist-123",
        status: "queued",
        agentId: "designer-1",
        workspaceId: "ws-1",
      }).success,
    ).toBe(false);

    // TeamsScreen uses orchTeamsAssistStatusRpc polling and cleans up timers safely
    const teamsSrc = readFileSync(
      path.join(process.cwd(), "packages/paseo-plugin/client/screens/TeamsScreen.tsx"),
      "utf8",
    );
    expect(teamsSrc).toContain("orchTeamsAssistStatusRpc");
    expect(teamsSrc).toContain("assistPollTimerRef");
    expect(teamsSrc).toContain("stopAssistPolling()");
    expect(teamsSrc).toContain("clearTimeout(assistPollTimerRef.current)");
    expect(teamsSrc).toContain('result.status === "running"');
    expect(teamsSrc).toContain("async: true");

    // REV-M1-4-01 regression checks: mutation callbacks guard against stale requestSeq,
    // strip requestSeq before RPC call, track local assistSubmitting cleared by stopAssistPolling(),
    // and never call stopAssistPolling() inside onSuccess.
    expect(teamsSrc).toContain("const [assistSubmitting, setAssistSubmitting] = useState(false);");
    expect(teamsSrc).toContain("const assistBusy = assistSubmitting || assistJobRunning;");
    expect(teamsSrc).toContain("const requestSeq = assistPollSeqRef.current;");
    expect(teamsSrc).toContain("requestSeq: _requestSeq,");
    expect(teamsSrc).toContain("setAssistSubmitting(false);");
    const guardLine =
      "if (!assistMountedRef.current || assistPollSeqRef.current !== variables.requestSeq) return;";
    const assistMutationStart = teamsSrc.indexOf("const assistTeams = useMutation({");
    const assistMutationEnd = teamsSrc.indexOf("});", assistMutationStart);
    expect(assistMutationStart).toBeGreaterThan(-1);
    expect(assistMutationEnd).toBeGreaterThan(assistMutationStart);
    const assistMutationBlock = teamsSrc.slice(assistMutationStart, assistMutationEnd);
    const onSuccessBlock = assistMutationBlock.slice(
      assistMutationBlock.indexOf("onSuccess:"),
      assistMutationBlock.indexOf("onError:"),
    );
    const onErrorBlock = assistMutationBlock.slice(assistMutationBlock.indexOf("onError:"));
    expect(onSuccessBlock).toContain(guardLine);
    expect(onSuccessBlock).toContain("pollAssistJob(result.jobId, variables.requestSeq, 0);");
    expect(onSuccessBlock).not.toContain("stopAssistPolling()");
    expect(onErrorBlock).toContain(guardLine);
    expect(onErrorBlock).not.toContain("stopAssistPolling()");
  });

  it("M2D-04: ErrorBanner uses localized retry/dismiss defaults and respects explicit overrides", () => {
    const theme = {
      colors: {
        surface2: "#202020",
        statusDanger: "#ff4444",
        foreground: "#ffffff",
        foregroundMuted: "#999999",
        border: "#333333",
        accent: "#0088ff",
        accentForeground: "#ffffff",
      },
      fontSize: { sm: 12, base: 14, lg: 16 },
    };
    const onRetry = vi.fn();
    const onDismiss = vi.fn();

    const defaultBanner = renderWithState(() =>
      ErrorBanner({
        theme: theme as never,
        layout: { compact: false } as never,
        message: "boom",
        onRetry,
        onDismiss,
      }),
    );
    const defaultLabels = collectElements(defaultBanner.tree, (el) => el.type === "Pressable").map(
      (el) => el.props.accessibilityLabel,
    );
    expect(defaultLabels).toEqual(["common.retry", "common.dismiss"]);

    const customBanner = renderWithState(() =>
      ErrorBanner({
        theme: theme as never,
        layout: { compact: false } as never,
        message: "boom",
        onRetry,
        retryLabel: "Custom Retry",
        onDismiss,
        dismissLabel: "Custom Close",
      }),
    );
    const customLabels = collectElements(customBanner.tree, (el) => el.type === "Pressable").map(
      (el) => el.props.accessibilityLabel,
    );
    expect(customLabels).toEqual(["Custom Retry", "Custom Close"]);

    // Sanity-check en/zh resources match cleaned M2D-03 wording and drop Deliver claim.
    expect(tKey("en", "assist.statusCompleted")).toBe("Completed");
    expect(tKey("en", "assist.statusFailed")).toBe("Failed");
    expect(tKey("en", "assist.statusCanceled")).toBe("Canceled");
    expect(tKey("en", "assist.statusTimeout")).toBe("Timed out");
    expect(tKey("en", "teams.roleBadgeWorker")).toBe("Worker-only");
    expect(tKey("en", "teams.mergeStrategyDefaultHint")).toContain("RunPill");
    expect(tKey("en", "teams.mergeStrategyDefaultHint")).not.toContain("Deliver");
    expect(tKey("zh", "teams.mergeStrategyDefaultHint")).toContain("RunPill");
    expect(tKey("zh", "teams.mergeStrategyDefaultHint")).not.toContain("Deliver");
  });

  it("M2D-04: orchMergeActionRpc contract and useOrchestratorState deliver requireClean/ok:false path", async () => {
    expect(ORCH_RPCS["orch.merge.action"]).toBe(orchMergeActionRpc);
    expect(orchMergeActionRpc.name).toBe("orch.merge.action");
    expect(
      OrchMergeActionInputSchema.safeParse({
        action: "deliver",
        runId: "run-merge-1",
        targetBranch: "main",
        requireClean: true,
      }).success,
    ).toBe(true);
    expect(
      OrchMergeActionOutputSchema.safeParse({
        action: "deliver",
        delivery: {
          ok: false,
          targetBranch: "main",
          error: "dirty working tree: untracked-baseline.txt",
        },
      }).success,
    ).toBe(true);

    const mergeRpcSpy = vi.fn(async () => ({
      action: "deliver" as const,
      delivery: {
        ok: false,
        targetBranch: "main",
        error: "dirty working tree: untracked-baseline.txt",
      },
    }));
    const run = makeRunState({ runId: "run-merge-1", status: "active", repoRoot: "/tmp/repo-e2e" });
    mockUseWorkspace.mockImplementation((wsId, selector) =>
      wsId === "ws-e2e"
        ? selector({
            projectRootPath: "/tmp/repo-e2e",
            directory: "/tmp/repo-e2e",
            diffStat: { additions: 0, deletions: 0 },
          })
        : null,
    );
    mockUseSubscription.mockReturnValue({ status: "live" });
    mockUseRpc.mockImplementation((def) => {
      if (def.name === orchMergeActionRpc.name) return mergeRpcSpy;
      return async () => ({});
    });
    mockUseMutation.mockImplementation((opts) => ({
      mutate: () => undefined,
      mutateAsync: async (v: unknown) =>
        (opts.mutationFn as ((x: unknown) => Promise<unknown>) | undefined)?.(v),
      isPending: false,
    }));
    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[1] === "runs") {
        return {
          data: {
            runs: [
              {
                runId: run.runId,
                teamName: run.teamName,
                mode: run.mode,
                gate: run.gate,
                status: run.status,
                repoRoot: run.repoRoot,
                baseBranch: run.baseBranch,
                integrationBranch: run.integrationBranch,
                workspaceId: "ws-e2e",
                taskCount: 0,
                activeTaskCount: 0,
                stalledTaskCount: 0,
                activeMemberCount: 0,
                pendingApprovalCount: 0,
                updatedAt: run.updatedAt,
              },
            ],
          },
          isPending: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        };
      }
      if (key[1] === "run") {
        return {
          data: {
            run,
            events: [],
            eventsTruncated: false,
            totalEvents: 0,
            commLog: [],
            commTruncated: false,
            totalComm: 0,
            sharedNotes: [],
          },
          isPending: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        };
      }
      return {
        data: undefined,
        isPending: false,
        isError: false,
        error: null,
        refetch: async () => undefined,
      };
    });

    const hookState: HookState = { slots: [], cursor: 0, effects: [] };
    let latest!: ReturnType<typeof useOrchestratorState>;
    renderWithState(() => {
      latest = useOrchestratorState({ workspaceId: "ws-e2e", compact: false });
      return null;
    }, hookState);

    await latest.deliverToTargetBranch("main");
    expect(mergeRpcSpy).toHaveBeenCalledWith({
      action: "deliver",
      runId: "run-merge-1",
      targetBranch: "main",
      requireClean: true,
    });

    renderWithState(() => {
      latest = useOrchestratorState({ workspaceId: "ws-e2e", compact: false });
      return null;
    }, hookState);
    expect(latest.vm.deliverState.lastDeliverError).toEqual({
      code: "ERR_DELIVER_FAILED",
      message: "dirty working tree: untracked-baseline.txt",
    });
  });

  it("M2D-04: RunsScreen isolates feed/logs ActivityView state, gates logsQuery polling, renders logs pending/error, and localizes controls", async () => {
    const theme = {
      colors: {
        surface0: "#101010",
        surface1: "#181818",
        surface2: "#222222",
        border: "#333333",
        foreground: "#ffffff",
        foregroundMuted: "#999999",
        accent: "#0088ff",
        accentForeground: "#ffffff",
        statusSuccess: "#00aa00",
        statusWarning: "#ffaa00",
        statusDanger: "#ff4444",
      },
      fontSize: { sm: 12, base: 14, lg: 16, "2xl": 20, code: 12 },
    };
    const activeRun = makeRunState({ runId: "run-ui-1", status: "active", repoRoot: "/tmp/repo-ui" });
    const pausedRun = makeRunState({ runId: "run-ui-2", status: "paused", repoRoot: "/tmp/repo-ui" });
    const toSummary = (r: typeof activeRun) => ({
      runId: r.runId,
      teamName: r.teamName,
      mode: r.mode,
      gate: r.gate,
      status: r.status,
      repoRoot: r.repoRoot,
      baseBranch: r.baseBranch,
      integrationBranch: r.integrationBranch,
      workspaceId: "ws-ui",
      taskCount: 1,
      activeTaskCount: r.status === "active" ? 1 : 0,
      stalledTaskCount: 0,
      activeMemberCount: 1,
      pendingApprovalCount: 0,
      updatedAt: r.updatedAt,
    });

    const readNoteSpy = vi.fn(async () => ({
      key: "plan",
      title: "Architecture Plan",
      body: "Plan body text",
      revision: 1,
      updatedAt: 1_700_000_000_000,
    }));
    const logsRefetchSpy = vi.fn(async () => undefined);
    let runsList: Array<ReturnType<typeof toSummary>> = [];
    let logsQueryMode: "pending" | "error" | "ok" = "ok";
    const capturedLogsOpts: Array<Record<string, unknown>> = [];

    mockUseSubscription.mockReturnValue({ status: "live" });
    mockUseRpc.mockImplementation((def) => {
      if (def.name === orchNoteReadRpc.name) return readNoteSpy;
      return async () => ({});
    });
    mockUseMutation.mockImplementation(() => ({
      mutate: () => undefined,
      mutateAsync: async () => undefined,
      isPending: false,
    }));
    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[1] === "runs") {
        return { data: { runs: runsList }, isPending: false, isError: false, error: null, refetch: async () => undefined };
      }
      if (key[1] === "catalog") {
        return { data: { workspaces: [], hosts: [] }, isPending: false, isError: false, error: null, refetch: async () => undefined };
      }
      if (key[1] === "teams") {
        return { data: { teams: DEFAULT_LOGICAL_TEAMS }, isPending: false, isError: false, error: null, refetch: async () => undefined };
      }
      if (key[1] === "run") {
        return {
          data: {
            run: activeRun,
            events: [
              { seq: 1, runId: activeRun.runId, at: 1_700_000_000_001, type: "run.created", teamName: activeRun.teamName, mode: activeRun.mode, gate: activeRun.gate },
            ],
            eventsTruncated: false,
            totalEvents: 1,
            commLog: [
              { seq: 2, at: 1_700_000_000_002, fromRole: "captain", toRole: "engineer-1", kind: "direct", text: "Start task", deliveryStatus: "delivered" },
            ],
            commTruncated: false,
            totalComm: 1,
            sharedNotes: [
              { key: "plan", title: "Architecture Plan", updatedAt: 1_700_000_000_003, updatedByRole: "captain", revision: 1 },
            ],
          },
          isPending: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        };
      }
      if (key[1] === "logs") {
        capturedLogsOpts.push(opts);
        if (logsQueryMode === "pending") {
          return { data: undefined, isPending: true, isError: false, error: null, refetch: logsRefetchSpy };
        }
        if (logsQueryMode === "error") {
          return { data: undefined, isPending: false, isError: true, error: new Error("logs rpc down"), refetch: logsRefetchSpy };
        }
        return {
          data: {
            entries: [
              { ts: "2026-12-29T00:00:00.000Z", level: "warn", scope: "engine", event: "slow_tick", message: "tick took 500ms" },
            ],
          },
          isPending: false,
          isError: false,
          error: null,
          refetch: logsRefetchSpy,
        };
      }
      return { data: undefined, isPending: false, isError: false, error: null, refetch: async () => undefined };
    });

    const screenProps = {
      theme,
      layout: { compact: false },
      params: { runId: activeRun.runId },
      navigation: undefined,
    };

    // 1) Empty state with filter === "all" shows runs.emptyAllDesc (not runs.emptyFilterDesc)
    const emptyStateRender = renderWithState(() =>
      RunsScreen(screenProps as never),
    );
    const emptyTexts = collectElements(emptyStateRender.tree, (el) => el.type === "Text").map(
      (el) => String(el.props.children ?? ""),
    );
    expect(emptyTexts).toContain("runs.emptyAllDesc");
    expect(emptyTexts).not.toContain("runs.emptyFilterDesc");

    // 2) With active + paused runs, verify localized controls and 'feed' tab state
    runsList = [toSummary(activeRun), toSummary(pausedRun)];
    const state: HookState = { slots: [], cursor: 0, effects: [] };
    const feedRender = renderWithState(() => RunsScreen(screenProps as never), state);
    expect(capturedLogsOpts.at(-1)?.enabled).toBe(false);

    const buttonLabels = collectElements(feedRender.tree, (el) => el.type === "Pressable").map(
      (el) => el.props.accessibilityLabel,
    );
    expect(buttonLabels).toContain("workspaceTeam.pause");
    expect(buttonLabels).toContain("workspaceTeam.resume");
    expect(buttonLabels).toContain("common.close");
    expect(buttonLabels).not.toContain("Pause");
    expect(buttonLabels).not.toContain("Resume");
    expect(buttonLabels).not.toContain("Close");

    const feedActivity = collectElements(feedRender.tree, (el) => el.type === ActivityView)[0]!;
    expect(feedActivity.key).toBe("feed");
    expect(feedActivity.props.filter).toBe("all");
    const feedItems = feedActivity.props.items as Array<{ category: string; noteKey?: string }>;
    expect(feedItems.map((i) => i.category).sort()).toEqual(["comm", "event", "note"]);
    const onReadNote = feedActivity.props.onReadNote as (k: string) => Promise<string | null>;
    expect(typeof onReadNote).toBe("function");
    await expect(onReadNote("plan")).resolves.toBe("Plan body text");
    expect(readNoteSpy).toHaveBeenCalledWith({ runId: activeRun.runId, key: "plan" });

    // Filter feed to "notes" before switching tabs
    (feedActivity.props.onChangeFilter as (f: "all" | "notes" | "errors") => void)("notes");

    // Switch to "logs" tab
    const detailTabs = collectElements(feedRender.tree, (el) => el.props.testID === "run-detail-tabs")[0]!;
    (detailTabs.props.onChange as (tab: "feed" | "overview" | "logs") => void)("logs");

    // 3) logs tab pending -> shows logs.loading and enables logsQuery
    logsQueryMode = "pending";
    const logsPendingRender = renderWithState(() => RunsScreen(screenProps as never), state);
    expect(capturedLogsOpts.at(-1)?.enabled).toBe(true);
    expect(collectElements(logsPendingRender.tree, (el) => el.type === ActivityView)).toHaveLength(0);
    const pendingTexts = collectElements(logsPendingRender.tree, (el) => el.type === "Text").map(
      (el) => String(el.props.children ?? ""),
    );
    expect(pendingTexts).toContain("logs.loading");

    // 4) logs tab error -> renders ErrorBanner with retry calling logsQuery.refetch
    logsQueryMode = "error";
    const logsErrorRender = renderWithState(() => RunsScreen(screenProps as never), state);
    const logsBanner = collectElements(logsErrorRender.tree, (el) => el.type === ErrorBanner)[0]!;
    expect(logsBanner.props.message).toBe("logs.loadFailed");
    (logsBanner.props.onRetry as () => void)();
    expect(logsRefetchSpy).toHaveBeenCalledTimes(1);

    // 5) logs tab ok -> isolated ActivityView (key="logs", filter="all" unaffected by feed="notes")
    logsQueryMode = "ok";
    const logsOkRender = renderWithState(() => RunsScreen(screenProps as never), state);
    const logsActivity = collectElements(logsOkRender.tree, (el) => el.type === ActivityView)[0]!;
    expect(logsActivity.key).toBe("logs");
    expect(logsActivity.props.filter).toBe("all");
    expect((logsActivity.props.items as Array<{ category: string }>).map((i) => i.category)).toEqual(["log"]);

    // 6) overview tab renders overview metrics and open workspace control
    const logsTabBar = collectElements(logsOkRender.tree, (el) => el.props.testID === "run-detail-tabs")[0]!;
    (logsTabBar.props.onChange as (tab: "feed" | "overview" | "logs") => void)("overview");
    const overviewRender = renderWithState(() => RunsScreen(screenProps as never), state);
    const overviewTexts = collectElements(overviewRender.tree, (el) => el.type === "Text").map(
      (el) => String(el.props.children ?? ""),
    );
    expect(overviewTexts).toContain("runs.labelLeases");
    expect(overviewTexts).toContain("runs.labelPendingApprovals");
    expect(overviewTexts).toContain("runs.openWorkspace");

    // 7) selectRun resets detailTab to "feed" and resets feedFilter back to "all"
    const pausedCardBtn = collectElements(
      overviewRender.tree,
      (el) => el.type === "Pressable" && el.props.accessibilityLabel === "runs.viewDetail",
    )[1]!;
    (pausedCardBtn.props.onPress as () => void)();
    const afterSelectRender = renderWithState(() => RunsScreen(screenProps as never), state);
    const resetActivity = collectElements(afterSelectRender.tree, (el) => el.type === ActivityView)[0]!;
    expect(resetActivity.key).toBe("feed");
    expect(resetActivity.props.filter).toBe("all");
  });

  it("M3-Fix: WCAG AA contrast helpers and all Paseo 0.22.4 dark-mode defect sites maintain >= 4.5 contrast", () => {
    // Exact Paseo 0.22.4 dark theme tokens captured by M3-1 Playwright audit
    const paseoDark = {
      colors: {
        surface0: "rgb(20, 23, 22)",
        surface1: "rgb(30, 33, 32)",
        surface2: "rgb(39, 42, 41)",
        border: "rgb(56, 62, 60)",
        foreground: "rgb(236, 239, 238)",
        foregroundMuted: "rgb(160, 168, 165)",
        accent: "rgb(32, 116, 74)",
        accentForeground: "rgb(255, 255, 255)",
        statusSuccess: "rgb(58, 158, 108)",
        statusWarning: "rgb(192, 150, 100)",
        statusDanger: "rgb(216, 132, 123)",
      },
      fontSize: { sm: 12, base: 14, lg: 16, "2xl": 20, code: 12 },
    };
    const paseoLight = {
      colors: {
        surface0: "#ffffff",
        surface1: "#f4f6f5",
        surface2: "#e8ecea",
        border: "#cdd4d1",
        foreground: "#171c1a",
        foregroundMuted: "#55605c",
        accent: "#20744a",
        accentForeground: "#ffffff",
        statusSuccess: "#1f7a4c",
        statusWarning: "#c09664",
        statusDanger: "#d8847b",
      },
      fontSize: { sm: 12, base: 14, lg: 16, "2xl": 20, code: 12 },
    };

    // Parsing & baseline sanity
    expect(parseColorToRgb("rgb(32, 116, 74)")).toEqual([32, 116, 74]);
    expect(parseColorToRgb("rgba(216,132,123,0.9)")).toEqual([216, 132, 123]);
    expect(parseColorToRgb("#20744a")).toEqual([32, 116, 74]);
    expect(parseColorToRgb("#fff")).toEqual([255, 255, 255]);
    expect(parseColorToRgb("not-a-color")).toBeNull();
    expect(relativeLuminance("#000000")).toBe(0);
    expect(relativeLuminance("#ffffff")).toBe(1);
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrastRatio("not-a-color", "#ffffff")).toBe(1);

    // Reproduce the 4 measured Paseo 0.22.4 dark-mode failures on raw tokens
    expect(contrastRatio(paseoDark.colors.accent, paseoDark.colors.surface1)).toBeCloseTo(2.83, 1);
    expect(contrastRatio(paseoDark.colors.accent, paseoDark.colors.surface2)).toBeCloseTo(2.52, 1);
    expect(contrastRatio(paseoDark.colors.accentForeground, paseoDark.colors.statusWarning)).toBeCloseTo(2.7, 1);
    expect(contrastRatio(paseoDark.colors.accentForeground, paseoDark.colors.statusDanger)).toBeCloseTo(2.8, 1);

    // Verify helper outputs meet WCAG AA (>= 4.5) on all 4 dark defect combinations
    const accentOnS1 = resolveReadableTextOnSurface(paseoDark.colors.accent, paseoDark.colors.surface1);
    const accentOnS2 = resolveReadableTextOnSurface(paseoDark.colors.accent, paseoDark.colors.surface2);
    const warningBtnFg = resolveSolidButtonForeground(paseoDark.colors.statusWarning, paseoDark.colors.accentForeground);
    const dangerBtnFg = resolveSolidButtonForeground(paseoDark.colors.statusDanger, paseoDark.colors.accentForeground);

    expect(contrastRatio(accentOnS1, paseoDark.colors.surface1)).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);
    expect(contrastRatio(accentOnS2, paseoDark.colors.surface2)).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);
    expect(contrastRatio(warningBtnFg, paseoDark.colors.statusWarning)).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);
    expect(contrastRatio(dangerBtnFg, paseoDark.colors.statusDanger)).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);

    // Already-accessible combinations are preserved untouched
    expect(
      resolveSolidButtonForeground(paseoDark.colors.accent, paseoDark.colors.accentForeground),
    ).toBe(paseoDark.colors.accentForeground);
    expect(
      resolveReadableTextOnSurface(paseoLight.colors.accent, paseoLight.colors.surface1),
    ).toBe(paseoLight.colors.accent);
    // Low-contrast light-mode status tokens also auto-darken to >= 4.5
    expect(
      contrastRatio(
        resolveReadableTextOnSurface(paseoLight.colors.statusWarning, paseoLight.colors.surface1),
        paseoLight.colors.surface1,
      ),
    ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);
    expect(
      contrastRatio(
        resolveReadableTextOnSurface(paseoLight.colors.statusDanger, paseoLight.colors.surface2),
        paseoLight.colors.surface2,
      ),
    ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);
    // Unparseable inputs return safely without throwing
    expect(resolveReadableTextOnSurface("transparent", paseoDark.colors.surface1)).toBe("transparent");
    expect(resolveSolidButtonForeground("transparent", paseoDark.colors.accentForeground)).toBe(
      paseoDark.colors.accentForeground,
    );

    const styleColor = (el: ReactElement<Record<string, unknown>>): string => {
      const style = el.props.style;
      const flat = Array.isArray(style)
        ? Object.assign({}, ...style.filter(Boolean))
        : (style as Record<string, unknown> | undefined);
      return String(flat?.color ?? "");
    };

    // Component 1: LaunchWizardCard selected tier text on surface2
    const wizardRender = renderWithState(() =>
      LaunchWizardCard({
        theme: paseoDark as never,
        layout: { compact: false } as never,
        teams: [{ id: "team-1", name: "Default", defaultMode: "contract", defaultGate: "brief-confirm" }],
        initialTeamId: "team-1",
        initialMode: "contract",
        onLaunch: () => undefined,
      }),
    );
    const tierCard = collectElements(wizardRender.tree, (el) => el.props.testID === "orch-wizard-tier-contract")[0]!;
    const tierTitle = collectElements(tierCard, (el) => el.type === "Text")[0]!;
    expect(contrastRatio(styleColor(tierTitle), paseoDark.colors.surface2)).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);

    // Component 2: NextActionBanner accent title + warning/danger solid CTAs
    const bannerAccent = renderWithState(() =>
      NextActionBanner({
        theme: paseoDark as never,
        layout: { compact: false } as never,
        locale: "en",
        descriptor: {
          kind: "awaiting_brief",
          tone: "accent",
          titleKey: "next.awaitingBriefTitle",
          primaryCta: { labelKey: "next.resumeRunBtn", action: "resume", testID: "orch-next-action-primary-cta" },
        } as never,
        onPrimaryAction: () => undefined,
      }),
    );
    const accentBannerTitle = collectElements(bannerAccent.tree, (el) => el.type === "Text")[0]!;
    expect(contrastRatio(styleColor(accentBannerTitle), paseoDark.colors.surface2)).toBeGreaterThanOrEqual(
      WCAG_AA_TEXT_RATIO,
    );

    const bannerWarn = renderWithState(() =>
      NextActionBanner({
        theme: paseoDark as never,
        layout: { compact: false } as never,
        locale: "en",
        descriptor: {
          kind: "run_paused",
          tone: "warning",
          titleKey: "next.runPausedTitle",
          primaryCta: { labelKey: "next.resumeRunBtn", action: "resume", testID: "orch-next-action-primary-cta" },
        } as never,
        onPrimaryAction: () => undefined,
      }),
    );
    const warnCta = collectElements(bannerWarn.tree, (el) => el.props.testID === "orch-next-action-primary-cta")[0]!;
    const warnCtaText = collectElements(warnCta, (el) => el.type === "Text")[0]!;
    expect(contrastRatio(styleColor(warnCtaText), paseoDark.colors.statusWarning)).toBeGreaterThanOrEqual(
      WCAG_AA_TEXT_RATIO,
    );

    // Component 3: OrchestratorPanel active tab label & badge "3"
    mockUseWorkspace.mockImplementation((wsId, selector) =>
      wsId === "ws-contrast"
        ? selector({
            projectRootPath: "/tmp/repo-contrast",
            directory: "/tmp/repo-contrast",
            diffStat: { additions: 0, deletions: 0 },
          })
        : null,
    );
    mockUseSubscription.mockReturnValue({ status: "live" });
    mockUseRpc.mockImplementation(() => async () => ({}));
    mockUseMutation.mockImplementation(() => ({ mutate: () => undefined, mutateAsync: async () => undefined, isPending: false }));
    const makeContrastTask = (id: string, title: string) => ({
      id,
      title,
      grade: "contract" as const,
      kind: "implementation" as const,
      status: "failed" as const,
      role: "engineer-1",
      objective: title,
      isolation: "worktree" as const,
      after: [],
      inScope: [],
      outOfScope: [],
      acceptanceCriteria: [],
      verifyCommands: [],
      failureStreak: 1,
      repairRound: 0,
      maxRepairRounds: 2,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    });
    const activeRun = makeRunState({
      runId: "run-contrast-1",
      status: "active",
      repoRoot: "/tmp/repo-contrast",
      tasks: {
        "t-1": makeContrastTask("t-1", "Task 1") as never,
        "t-2": makeContrastTask("t-2", "Task 2") as never,
        "t-3": makeContrastTask("t-3", "Task 3") as never,
      },
    });
    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[1] === "runs") {
        return {
          data: {
            runs: [
              {
                runId: activeRun.runId,
                teamName: activeRun.teamName,
                mode: activeRun.mode,
                gate: activeRun.gate,
                status: activeRun.status,
                repoRoot: activeRun.repoRoot,
                baseBranch: activeRun.baseBranch,
                integrationBranch: activeRun.integrationBranch,
                workspaceId: "ws-contrast",
                taskCount: 3,
                activeTaskCount: 3,
                stalledTaskCount: 0,
                activeMemberCount: 1,
                pendingApprovalCount: 0,
                updatedAt: activeRun.updatedAt,
              },
            ],
          },
          isPending: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        };
      }
      if (key[1] === "run") {
        return {
          data: {
            run: activeRun,
            events: [],
            eventsTruncated: false,
            totalEvents: 0,
            commLog: [],
            commTruncated: false,
            totalComm: 0,
            sharedNotes: [],
          },
          isPending: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        };
      }
      if (key[1] === "teams") {
        return { data: { teams: DEFAULT_LOGICAL_TEAMS }, isPending: false, isError: false, error: null, refetch: async () => undefined };
      }
      return { data: undefined, isPending: false, isError: false, error: null, refetch: async () => undefined };
    });
    const panelRender = renderWithState(() =>
      OrchestratorPanel({
        theme: paseoDark as never,
        layout: { compact: false } as never,
        workspaceId: "ws-contrast",
        params: {},
        revision: 1,
        openScreen: () => undefined,
        navigation: undefined,
      } as never),
    );
    const tasksTab = collectElements(panelRender.tree, (el) => el.props.testID === "orch-tab-tasks")[0]!;
    const tasksTabTexts = collectElements(tasksTab, (el) => el.type === "Text");
    expect(contrastRatio(styleColor(tasksTabTexts[0]!), paseoDark.colors.surface0)).toBeGreaterThanOrEqual(
      WCAG_AA_TEXT_RATIO,
    );
    expect(tasksTabTexts[1]).toBeDefined();
    expect(contrastRatio(styleColor(tasksTabTexts[1]!), paseoDark.colors.surface2)).toBeGreaterThanOrEqual(
      WCAG_AA_TEXT_RATIO,
    );

    // Component 4: TasksView "doing" pill & "View activity" button on surface2
    const tasksRender = renderWithState(() =>
      TasksView({
        theme: paseoDark as never,
        compact: false,
        locale: "en",
        runId: "run-contrast-1",
        mode: "contract",
        groups: {
          attention: [],
          active: [
            {
              id: "t-doing",
              title: "Doing task",
              role: "engineer-1",
              kind: "impl",
              isolation: "worktree",
              status: "doing",
              group: "active",
              after: [],
              verifyCommands: [],
              failureStreak: 0,
              repairRound: 0,
              maxRepairRounds: 2,
              stalled: false,
            },
          ],
          queued: [],
          completed: [],
        },
        recentClosedRuns: [],
        onApproveTaskPlan: async () => undefined,
        onRetryOrUpgradeTask: async () => undefined,
        onCancelTask: async () => undefined,
        onInspectActivityForTask: () => undefined,
      }),
    );
    const doingPillText = collectElements(
      tasksRender.tree,
      (el) => el.type === "Text" && el.props.children === "doing",
    )[0]!;
    expect(contrastRatio(styleColor(doingPillText), paseoDark.colors.surface2)).toBeGreaterThanOrEqual(
      WCAG_AA_TEXT_RATIO,
    );
    const activityBtn = collectElements(
      tasksRender.tree,
      (el) => el.props.testID === "orch-task-activity-t-doing",
    )[0]!;
    const activityBtnText = collectElements(activityBtn, (el) => el.type === "Text")[0]!;
    expect(contrastRatio(styleColor(activityBtnText), paseoDark.colors.surface2)).toBeGreaterThanOrEqual(
      WCAG_AA_TEXT_RATIO,
    );

    // Component 5: DeliverView "Resolve with integrator" solid danger button
    const deliverRender = renderWithState(() =>
      DeliverView({
        theme: paseoDark as never,
        compact: false,
        locale: "en",
        runId: "run-contrast-1",
        workspaceDirty: true,
        state: {
          hiddenInL1: false,
          targetBranch: "main",
          integrationBranch: "orch/int",
          aheadCommits: 1,
          queueItems: [
            {
              id: "m-1",
              taskId: "t-1",
              taskTitle: "Conflict Task",
              branchName: "orch/t-1",
              status: "conflict",
              conflictFiles: ["src/a.ts"],
              error: "merge conflict",
            },
          ],
        },
        onRetryMergeItem: async () => undefined,
        onResolveConflictWithIntegrator: async () => undefined,
        onDeliverToTargetBranch: async () => undefined,
      }),
    );
    const resolveBtn = collectElements(deliverRender.tree, (el) => el.props.testID === "orch-merge-resolve-m-1")[0]!;
    const resolveBtnText = collectElements(resolveBtn, (el) => el.type === "Text")[0]!;
    expect(contrastRatio(styleColor(resolveBtnText), paseoDark.colors.statusDanger)).toBeGreaterThanOrEqual(
      WCAG_AA_TEXT_RATIO,
    );

    // Component 6: ActivityView "Details" hint & "task-failed" tag on surface1
    const activityRender = renderWithState(() =>
      ActivityView({
        theme: paseoDark as never,
        compact: false,
        locale: "en",
        runId: "run-contrast-1",
        focusedTaskId: null,
        filter: "all",
        items: [
          {
            id: "ev-1",
            category: "event",
            severity: "error",
            timestamp: 1_700_000_000_000,
            title: "Task failed",
            body: "boom",
            taskId: "task-failed",
            details: { code: "ERR_FAIL" },
          },
        ],
        onChangeFilter: () => undefined,
        onClearTaskFocus: () => undefined,
      }),
    );
    const taskFailedText = collectElements(
      activityRender.tree,
      (el) => el.type === "Text" && el.props.children === "task-failed",
    )[0]!;
    expect(contrastRatio(styleColor(taskFailedText), paseoDark.colors.surface1)).toBeGreaterThanOrEqual(
      WCAG_AA_TEXT_RATIO,
    );
    const detailsText = collectElements(
      activityRender.tree,
      (el) => el.type === "Text" && el.props.children === tKey("en", "logs.showDetails"),
    )[0]!;
    expect(contrastRatio(styleColor(detailsText), paseoDark.colors.surface1)).toBeGreaterThanOrEqual(
      WCAG_AA_TEXT_RATIO,
    );

    // Component 7: CompactTeamHeader & TeamsScreen ("+" & "Collapse") & ui-kit primitives
    const headerRender = renderWithState(() =>
      CompactTeamHeader({
        theme: paseoDark as never,
        layout: { compact: false } as never,
        activeRun: {
          runId: "run-contrast-1",
          teamName: "default-dev",
          mode: "contract",
          gate: "brief-confirm",
          status: "active",
          captainAgentId: "cap-1",
          memberCount: 2,
          activeMemberCount: 1,
          taskCount: 3,
          completedTaskCount: 0,
        },
        workspaceTeam: null,
        availableTeams: [],
        availableProfiles: [],
        occConflictDetected: true,
        onRebindRoleProfile: () => undefined,
        onReloadWorkspaceTeam: () => undefined,
      }),
    );
    const occReloadBtn = collectElements(headerRender.tree, (el) => el.props.testID === "orch-occ-reload-btn")[0]!;
    const occReloadText = collectElements(occReloadBtn, (el) => el.type === "Text")[0]!;
    expect(contrastRatio(styleColor(occReloadText), paseoDark.colors.surface1)).toBeGreaterThanOrEqual(
      WCAG_AA_TEXT_RATIO,
    );

    const accordionRender = renderWithState(() =>
      AccordionCard({
        theme: paseoDark as never,
        layout: { compact: false } as never,
        title: "Team Assistant",
        expanded: true,
        onToggle: () => undefined,
        expandLabel: "Expand",
        collapseLabel: "Collapse",
        children: null,
      }),
    );
    const collapseText = collectElements(
      accordionRender.tree,
      (el) => el.type === "Text" && el.props.children === "Collapse",
    )[0]!;
    expect(contrastRatio(styleColor(collapseText), paseoDark.colors.surface1)).toBeGreaterThanOrEqual(
      WCAG_AA_TEXT_RATIO,
    );

    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[1] === "teams") {
        return { data: { teams: DEFAULT_LOGICAL_TEAMS, revision: "rev-1" }, isPending: false, isError: false, error: null, refetch: async () => ({ data: { teams: DEFAULT_LOGICAL_TEAMS, revision: "rev-1" } }) };
      }
      if (key[1] === "routes") {
        return { data: { profile: makeRouteProfile(), revision: "rev-1" }, isPending: false, isError: false, error: null, refetch: async () => ({ data: { profile: makeRouteProfile(), revision: "rev-1" } }) };
      }
      if (key[1] === "catalog") {
        return { data: { hosts: [], providers: [], workspaces: [] }, isPending: false, isError: false, error: null, refetch: async () => undefined };
      }
      return { data: undefined, isPending: false, isError: false, error: null, refetch: async () => undefined };
    });
    const teamsRender = renderWithState(() =>
      TeamsScreen({ theme: paseoDark as never, layout: { compact: false } as never, params: {}, navigation: undefined } as never),
    );
    const addTabBtn = collectElements(teamsRender.tree, (el) => el.props.testID === "teams-tab-add")[0]!;
    const plusText = collectElements(addTabBtn, (el) => el.type === "Text")[0]!;
    expect(contrastRatio(styleColor(plusText), paseoDark.colors.surface1)).toBeGreaterThanOrEqual(
      WCAG_AA_TEXT_RATIO,
    );

    // ui-kit primitives used across RunsScreen / TeamsScreen
    const badgeRender = renderWithState(() =>
      StatusBadge({ theme: paseoDark as never, layout: { compact: false } as never, label: "info", tone: "info" }),
    );
    const badgeText = collectElements(badgeRender.tree, (el) => el.type === "Text")[0]!;
    expect(contrastRatio(styleColor(badgeText), paseoDark.colors.surface2)).toBeGreaterThanOrEqual(
      WCAG_AA_TEXT_RATIO,
    );

    const chipRender = renderWithState(() =>
      TierChip({ theme: paseoDark as never, layout: { compact: false } as never, label: "accent", tone: "accent" }),
    );
    const chipText = collectElements(chipRender.tree, (el) => el.type === "Text")[0]!;
    expect(contrastRatio(styleColor(chipText), paseoDark.colors.surface2)).toBeGreaterThanOrEqual(
      WCAG_AA_TEXT_RATIO,
    );

    const btnRender = renderWithState(() =>
      ActionButton({
        theme: paseoDark as never,
        layout: { compact: false } as never,
        label: "Primary",
        variant: "primary",
        onPress: () => undefined,
      }),
    );
    const btnText = collectElements(btnRender.tree, (el) => el.type === "Text")[0]!;
    expect(contrastRatio(styleColor(btnText), paseoDark.colors.accent)).toBeGreaterThanOrEqual(
      WCAG_AA_TEXT_RATIO,
    );

    const tabBarRender = renderWithState(() =>
      TabBar({
        theme: paseoDark as never,
        layout: { compact: false } as never,
        tabs: [{ id: "active", label: "Active", badge: 3 }],
        activeId: "active",
        onChange: () => undefined,
        testID: "runs-tabs",
      }),
    );
    const tabTexts = collectElements(tabBarRender.tree, (el) => el.type === "Text");
    expect(contrastRatio(styleColor(tabTexts[0]!), paseoDark.colors.surface0)).toBeGreaterThanOrEqual(
      WCAG_AA_TEXT_RATIO,
    );
    expect(contrastRatio(styleColor(tabTexts[1]!), paseoDark.colors.surface2)).toBeGreaterThanOrEqual(
      WCAG_AA_TEXT_RATIO,
    );
  });

  it("v1.1: renders displayName (with custom/auto naming labels) and waiting_dependency badges across CompactTeamHeader & RunsScreen with fallback to teamName and WCAG AA contrast under real Paseo 0.22.4 dark & light themes", () => {
    const styleColor = (el: ReactElement<Record<string, unknown>>): string => {
      const style = el.props.style;
      const flat = Array.isArray(style)
        ? Object.assign({}, ...style.filter(Boolean))
        : (style as Record<string, unknown> | undefined);
      return String(flat?.color ?? "");
    };
    const paseoDark = {
      colors: {
        surface0: "rgb(20, 23, 22)",
        surface1: "rgb(30, 33, 32)",
        surface2: "rgb(39, 42, 41)",
        border: "rgb(56, 62, 60)",
        foreground: "rgb(236, 239, 238)",
        foregroundMuted: "rgb(160, 168, 165)",
        accent: "rgb(32, 116, 74)",
        accentForeground: "rgb(255, 255, 255)",
        statusSuccess: "rgb(58, 158, 108)",
        statusWarning: "rgb(192, 150, 100)",
        statusDanger: "rgb(216, 132, 123)",
      },
      fontSize: { sm: 12, base: 14, lg: 16, "2xl": 20, code: 12 },
    };
    const paseoLight = {
      colors: {
        surface0: "#ffffff",
        surface1: "#f4f6f5",
        surface2: "#e8ecea",
        border: "#cdd4d1",
        foreground: "#171c1a",
        foregroundMuted: "#55605c",
        accent: "#20744a",
        accentForeground: "#ffffff",
        statusSuccess: "#1f7a4c",
        statusWarning: "#c09664",
        statusDanger: "#d8847b",
      },
      fontSize: { sm: 12, base: 14, lg: 16, "2xl": 20, code: 12 },
    };

    for (const theme of [paseoDark, paseoLight]) {
      // 1) CompactTeamHeader prefers displayName over teamName and surfaces naming + waiting counts
      const customHeader = renderWithState(() =>
        CompactTeamHeader({
          theme: theme as never,
          layout: { compact: false } as never,
          activeRun: {
            runId: "run-v11-1",
            teamName: "default-dev",
            displayName: "My Custom Release",
            customDisplayName: true,
            mode: "contract",
            gate: "brief-confirm",
            status: "active",
            repoRoot: "/repo",
            baseBranch: "main",
            integrationBranch: "orch/run-v11-1/main",
            captainAgentId: "cap-1",
            captainWakePaused: false,
            memberCount: 2,
            activeMemberCount: 1,
            taskCount: 3,
            completedTaskCount: 0,
            stalledTaskCount: 0,
            waitingTaskCount: 2,
            pendingApprovals: [],
            briefConfirmed: true,
            updatedAt: 1000,
          },
          workspaceTeam: null,
          availableTeams: [],
          availableProfiles: [],
          occConflictDetected: false,
          onRebindRoleProfile: () => undefined,
          onReloadWorkspaceTeam: () => undefined,
        }),
      );
      const headerTitle = collectElements(
        customHeader.tree,
        (el) => el.props.testID === "orch-header-display-name",
      )[0]!;
      expect(String(headerTitle.props.children)).toContain("My Custom Release");
      expect(String(headerTitle.props.children)).not.toContain("default-dev");
      expect(contrastRatio(styleColor(headerTitle), theme.colors.surface1)).toBeGreaterThanOrEqual(
        WCAG_AA_TEXT_RATIO,
      );
      const headerTextNodes = collectElements(customHeader.tree, (el) => el.type === "Text");
      const headerSummaryNode = headerTextNodes.find((el) =>
        String(el.props.children ?? "").includes("naming.customLabel"),
      )!;
      expect(String(headerSummaryNode.props.children)).toContain("tasks.groupWaiting");
      expect(
        contrastRatio(styleColor(headerSummaryNode), theme.colors.surface1),
      ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);

      // 2) Historical CompactTeamHeader snapshot without displayName falls back cleanly to teamName
      const legacyHeader = renderWithState(() =>
        CompactTeamHeader({
          theme: theme as never,
          layout: { compact: false } as never,
          activeRun: {
            runId: "run-legacy-1",
            teamName: "legacy-team",
            mode: "team",
            gate: "auto",
            status: "active",
            repoRoot: "/repo",
            baseBranch: "main",
            integrationBranch: "orch/run-legacy-1/main",
            captainAgentId: "cap-legacy",
            captainWakePaused: false,
            memberCount: 1,
            activeMemberCount: 1,
            taskCount: 1,
            completedTaskCount: 0,
            stalledTaskCount: 0,
            pendingApprovals: [],
            briefConfirmed: true,
            updatedAt: 1000,
          },
          workspaceTeam: null,
          availableTeams: [],
          availableProfiles: [],
          occConflictDetected: false,
          onRebindRoleProfile: () => undefined,
          onReloadWorkspaceTeam: () => undefined,
        }),
      );
      const legacyTitle = collectElements(
        legacyHeader.tree,
        (el) => el.props.testID === "orch-header-display-name",
      )[0]!;
      expect(String(legacyTitle.props.children)).toContain("legacy-team");

      // 3) RunsScreen prefers displayName, falls back to teamName for legacy runs, and renders AA-contrast waiting & naming badges
      mockUseQuery.mockImplementation((opts) => {
        const key = opts.queryKey as readonly unknown[];
        if (key[1] === "runs") {
          return {
            data: {
              runs: [
                {
                  runId: "run-auto",
                  teamName: "default-dev",
                  displayName: "Fix login race · L3",
                  customDisplayName: false,
                  mode: "contract",
                  gate: "risk-gate",
                  mergeStrategy: "rebase",
                  status: "active",
                  repoRoot: "/repo",
                  baseBranch: "main",
                  integrationBranch: "orch/run-auto/main",
                  taskCount: 4,
                  activeTaskCount: 1,
                  stalledTaskCount: 0,
                  waitingTaskCount: 1,
                  activeMemberCount: 1,
                  pendingApprovalCount: 0,
                  updatedAt: 2000,
                },
                {
                  runId: "run-legacy",
                  teamName: "fallback-team",
                  mode: "team",
                  gate: "auto",
                  mergeStrategy: "rebase",
                  status: "active",
                  repoRoot: "/repo",
                  baseBranch: "main",
                  integrationBranch: "orch/run-legacy/main",
                  taskCount: 2,
                  activeTaskCount: 1,
                  stalledTaskCount: 0,
                  activeMemberCount: 1,
                  pendingApprovalCount: 0,
                  updatedAt: 1000,
                },
              ],
            },
            isPending: false,
            isError: false,
            error: null,
            refetch: async () => undefined,
          };
        }
        if (key[1] === "teams") {
          return {
            data: { teams: DEFAULT_LOGICAL_TEAMS, revision: "rev-1" },
            isPending: false,
            isError: false,
            error: null,
            refetch: async () => undefined,
          };
        }
        if (key[1] === "catalog") {
          return {
            data: { hosts: [], providers: [], workspaces: [] },
            isPending: false,
            isError: false,
            error: null,
            refetch: async () => undefined,
          };
        }
        return {
          data: undefined,
          isPending: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        };
      });
      mockUseMutation.mockReturnValue({
        mutate: () => undefined,
        mutateAsync: async () => undefined,
        isPending: false,
      });
      mockUseSubscription.mockReturnValue({ status: "idle" });
      const runsRender = renderWithState(() =>
        RunsScreen({
          theme: theme as never,
          layout: { compact: false } as never,
          params: {},
          navigation: undefined,
        } as never),
      );
      const autoTitle = collectElements(
        runsRender.tree,
        (el) => el.props.testID === "run-title-run-auto",
      )[0]!;
      expect(String(autoTitle.props.children)).toBe("Fix login race · L3");
      expect(contrastRatio(styleColor(autoTitle), theme.colors.surface1)).toBeGreaterThanOrEqual(
        WCAG_AA_TEXT_RATIO,
      );
      const legacyRunTitle = collectElements(
        runsRender.tree,
        (el) => el.props.testID === "run-title-run-legacy",
      )[0]!;
      expect(String(legacyRunTitle.props.children)).toBe("fallback-team");
      const autoCard = collectElements(
        runsRender.tree,
        (el) => el.props.testID === "run-card-run-auto",
      )[0]!;
      const autoBadgeTexts = collectElements(autoCard, (el) => el.type === "Text");
      const autoNamingText = autoBadgeTexts.find((el) =>
        String(el.props.children ?? "").includes("naming.autoLabel"),
      )!;
      const autoWaitingText = autoBadgeTexts.find((el) =>
        String(el.props.children ?? "").includes("tasks.groupWaiting"),
      )!;
      expect(
        contrastRatio(styleColor(autoNamingText), theme.colors.surface2),
      ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);
      expect(
        contrastRatio(styleColor(autoWaitingText), theme.colors.surface2),
      ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);
    }
  });

  it("v1.1: formatOrchEvent formats lease.parked and lease.resumed with severity='info' and full details", () => {
    const parkedWithDeps = formatOrchEvent({
      seq: 10,
      runId: "run-v11",
      at: 1000,
      type: "lease.parked",
      taskId: "t-2",
      attemptId: "att-2",
      leaseEpoch: 1,
      role: "engineer-2",
      reason: "Waiting for schema fix",
      waitingForTaskIds: ["t-1", "t-fix"],
    });
    expect(parkedWithDeps.severity).toBe("info");
    expect(parkedWithDeps.role).toBe("engineer-2");
    expect(parkedWithDeps.taskId).toBe("t-2");
    expect(parkedWithDeps.body).toContain("engineer-2");
    expect(parkedWithDeps.body).toContain("t-2");
    expect(parkedWithDeps.body).toContain("Waiting for schema fix");
    expect(parkedWithDeps.body).toContain("t-1, t-fix");

    const parkedNoDeps = formatOrchEvent({
      seq: 11,
      runId: "run-v11",
      at: 1100,
      type: "lease.parked",
      taskId: "t-3",
      attemptId: "att-3",
      leaseEpoch: 1,
      role: "engineer-3",
      reason: "External API window",
      waitingForTaskIds: [],
    });
    expect(parkedNoDeps.severity).toBe("info");
    expect(parkedNoDeps.body).toBe("engineer-3 parked on t-3: External API window");

    const resumedWithReason = formatOrchEvent({
      seq: 12,
      runId: "run-v11",
      at: 1200,
      type: "lease.resumed",
      taskId: "t-2",
      attemptId: "att-2",
      leaseEpoch: 1,
      role: "engineer-2",
      reason: "Upstream fix merged",
    });
    expect(resumedWithReason.severity).toBe("info");
    expect(resumedWithReason.role).toBe("engineer-2");
    expect(resumedWithReason.taskId).toBe("t-2");
    expect(resumedWithReason.body).toBe("engineer-2 resumed on t-2: Upstream fix merged");

    const resumedNoReason = formatOrchEvent({
      seq: 13,
      runId: "run-v11",
      at: 1300,
      type: "lease.resumed",
      taskId: "t-3",
      attemptId: "att-3",
      leaseEpoch: 1,
      role: "engineer-3",
    });
    expect(resumedNoReason.severity).toBe("info");
    expect(resumedNoReason.body).toBe("engineer-3 resumed on t-3");
  });

  it("v1.1: useOrchestratorState and deriveNextAction isolate waiting_dependency tasks and fall back cleanly for legacy runs", () => {
    const baseRun = makeRunState({
      runId: "run-wait-hook",
      status: "active",
      repoRoot: "/tmp/repo-wait",
    });
    const waitingRun = {
      ...baseRun,
      displayName: undefined,
      customDisplayName: false,
      tasks: {
        "t-wait-1": {
          id: "t-wait-1",
          title: "Wait for upstream schema",
          role: "engineer-1",
          kind: "implementation" as const,
          isolation: "worktree" as const,
          status: "waiting_dependency" as const,
          summary: "Parked while upstream task runs",
          inScope: ["packages/core/src/**"],
          outOfScope: [],
          acceptance: ["passes tests"],
          after: ["t-upstream"],
          verifyCommands: ["pnpm test"],
          activeAttemptId: "att-wait-1",
          leaseEpoch: 1,
          contractRevision: 1,
          failureStreak: 0,
          repairRound: 0,
          maxRepairRounds: 2,
          evidence: null,
          verdict: null,
          plan: null,
          createdAt: 1000,
          updatedAt: 1200,
        },
      },
      leases: {
        "att-wait-1": {
          attemptId: "att-wait-1",
          taskId: "t-wait-1",
          role: "engineer-1",
          agentRef: { hostId: "local", workspaceId: "ws-wait", agentId: "ag-w1" },
          leaseEpoch: 1,
          contractRevision: 1,
          baseCommit: "abc123",
          worktreePath: "/tmp/wt-wait",
          branchName: "orch/run-wait-hook/t-wait-1",
          status: "waiting_dependency" as const,
          startedAt: 1000,
          lastActivityAt: 1200,
          remindersSent: 0,
          degradedCapabilities: [],
        },
      },
    };
    const closedLegacyRun = {
      runId: "run-closed-legacy",
      teamName: "legacy-closed-team",
      mode: "contract" as const,
      gate: "risk-gate" as const,
      status: "closed" as const,
      repoRoot: "/tmp/repo-wait",
      baseBranch: "main",
      integrationBranch: "orch/run-closed-legacy/main",
      taskCount: 3,
      activeTaskCount: 0,
      stalledTaskCount: 0,
      activeMemberCount: 0,
      pendingApprovalCount: 0,
      updatedAt: 500,
    };

    mockUseWorkspace.mockImplementation((wsId, selector) =>
      wsId === "ws-wait"
        ? selector({
            projectRootPath: "/tmp/repo-wait",
            directory: "/tmp/repo-wait",
            diffStat: { additions: 0, deletions: 0 },
          })
        : null,
    );
    mockUseSubscription.mockReturnValue({ status: "live" });
    mockUseRpc.mockImplementation(() => async () => ({}));
    mockUseMutation.mockReturnValue({
      mutate: () => undefined,
      mutateAsync: async () => undefined,
      isPending: false,
    });
    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[1] === "runs") {
        return {
          data: {
            runs: [
              {
                runId: waitingRun.runId,
                teamName: waitingRun.teamName,
                mode: waitingRun.mode,
                gate: waitingRun.gate,
                status: waitingRun.status,
                repoRoot: waitingRun.repoRoot,
                baseBranch: waitingRun.baseBranch,
                integrationBranch: waitingRun.integrationBranch,
                workspaceId: "ws-wait",
                taskCount: 1,
                activeTaskCount: 0,
                stalledTaskCount: 0,
                activeMemberCount: 1,
                pendingApprovalCount: 0,
                updatedAt: waitingRun.updatedAt,
              },
              closedLegacyRun,
            ],
          },
          isPending: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        };
      }
      if (key[1] === "run") {
        return {
          data: {
            run: waitingRun,
            events: [],
            eventsTruncated: false,
            totalEvents: 0,
            commLog: [],
            commTruncated: false,
            totalComm: 0,
            sharedNotes: [],
          },
          isPending: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        };
      }
      return {
        data: undefined,
        isPending: false,
        isError: false,
        error: null,
        refetch: async () => undefined,
      };
    });

    const hookState: HookState = { slots: [], cursor: 0, effects: [] };
    let latest!: ReturnType<typeof useOrchestratorState>;
    renderWithState(() => {
      latest = useOrchestratorState({ workspaceId: "ws-wait", compact: false });
      return null;
    }, hookState);

    expect(latest.vm.activeRun?.displayName).toBe(waitingRun.teamName);
    expect(latest.vm.activeRun?.customDisplayName).toBe(false);
    expect(latest.vm.activeRun?.waitingTaskCount).toBe(1);
    expect(latest.vm.activeRun?.stalledTaskCount).toBe(0);
    expect(latest.vm.badges.tasksAttentionCount).toBe(0);
    expect(latest.vm.taskGroups.waiting).toHaveLength(1);
    expect(latest.vm.taskGroups.waiting?.[0]).toMatchObject({
      id: "t-wait-1",
      status: "waiting_dependency",
      group: "waiting",
      stalled: false,
    });
    expect(latest.vm.taskGroups.attention).toHaveLength(0);
    expect(latest.vm.recentClosedRuns[0]?.displayName).toBe("legacy-closed-team");

    const nextAction = deriveNextAction({
      activeRun: latest.vm.activeRun,
      workspaceTeam: latest.vm.workspaceTeam,
      availableTeams: latest.vm.availableTeams,
      taskGroups: latest.vm.taskGroups,
      deliverState: {
        ...latest.vm.deliverState,
        aheadCommits: 2,
      },
    });
    expect(nextAction.kind).not.toBe("resolve_stalled_or_fail");
    expect(nextAction.kind).not.toBe("ready_to_deliver");
    expect(nextAction.kind).toBe("none");
  });

  it("UX Stage 2 (P1-6, P1-7): RunsScreen collapses New Captain drawer, separates Mode/Gate rows, uses 2-col metric grid, and exposes tab selected a11y state with WCAG AA contrast", () => {
    const flatStyle = (el: ReactElement<Record<string, unknown>>): Record<string, unknown> => {
      const style = el.props.style;
      const resolved = typeof style === "function" ? style({ pressed: false }) : style;
      return Array.isArray(resolved)
        ? Object.assign({}, ...resolved.filter(Boolean))
        : ((resolved as Record<string, unknown> | undefined) ?? {});
    };
    const paseoDark = {
      colors: {
        surface0: "rgb(20, 23, 22)",
        surface1: "rgb(30, 33, 32)",
        surface2: "rgb(39, 42, 41)",
        border: "rgb(56, 62, 60)",
        foreground: "rgb(236, 239, 238)",
        foregroundMuted: "rgb(160, 168, 165)",
        accent: "rgb(32, 116, 74)",
        accentForeground: "rgb(255, 255, 255)",
        statusSuccess: "rgb(58, 158, 108)",
        statusWarning: "rgb(192, 150, 100)",
        statusDanger: "rgb(216, 132, 123)",
      },
      fontSize: { sm: 12, base: 14, lg: 16, "2xl": 20, code: 12 },
    };
    const paseoLight = {
      colors: {
        surface0: "#ffffff",
        surface1: "#f4f6f5",
        surface2: "#e8ecea",
        border: "#cdd4d1",
        foreground: "#171c1a",
        foregroundMuted: "#55605c",
        accent: "#20744a",
        accentForeground: "#ffffff",
        statusSuccess: "#1f7a4c",
        statusWarning: "#c09664",
        statusDanger: "#d8847b",
      },
      fontSize: { sm: 12, base: 14, lg: 16, "2xl": 20, code: 12 },
    };

    const activeRun = makeRunState({
      runId: "run-ux-1",
      status: "active",
      repoRoot: "/repo/ux",
    });
    const runSummary = {
      runId: activeRun.runId,
      teamName: activeRun.teamName,
      displayName: "Polish Screens",
      customDisplayName: false,
      mode: activeRun.mode,
      gate: activeRun.gate,
      mergeStrategy: activeRun.mergeStrategy,
      status: activeRun.status,
      repoRoot: activeRun.repoRoot,
      baseBranch: activeRun.baseBranch,
      integrationBranch: activeRun.integrationBranch,
      taskCount: 4,
      activeTaskCount: 2,
      stalledTaskCount: 0,
      waitingTaskCount: 0,
      activeMemberCount: 2,
      pendingApprovalCount: 1,
      updatedAt: 1_700_000_000_000,
    };

    const createMutateSpy = vi.fn();
    mockUseRpc.mockImplementation(() => async () => ({}));
    mockUseMutation.mockReturnValue({
      mutate: createMutateSpy,
      mutateAsync: async () => undefined,
      isPending: false,
    });
    mockUseSubscription.mockReturnValue({ status: "live" });
    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[1] === "runs") {
        return { data: { runs: [runSummary] }, isPending: false, isError: false, error: null, refetch: async () => undefined };
      }
      if (key[1] === "run") {
        return {
          data: { run: activeRun, events: [], eventsTruncated: false, totalEvents: 0, commLog: [], commTruncated: false, totalComm: 0, sharedNotes: [] },
          isPending: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        };
      }
      if (key[1] === "teams") {
        return { data: { teams: DEFAULT_LOGICAL_TEAMS, revision: "rev-1" }, isPending: false, isError: false, error: null, refetch: async () => undefined };
      }
      if (key[1] === "catalog") {
        return {
          data: {
            hosts: [],
            providers: [],
            workspaces: [
              { id: "ws-1", title: "Alpha", name: "alpha", directory: "/repo/a" },
              { id: "ws-2", title: "Beta", name: "beta", directory: "/repo/b" },
            ],
          },
          isPending: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        };
      }
      return { data: undefined, isPending: false, isError: false, error: null, refetch: async () => undefined };
    });

    for (const theme of [paseoDark, paseoLight]) {
      const state: HookState = { slots: [], cursor: 0, effects: [] };
      const props = {
        theme,
        layout: { compact: true },
        params: { runId: activeRun.runId },
        navigation: undefined,
      };

      // 1) Drawer collapsed by default, toggle minHeight >= 44, AA contrast
      const collapsed = renderWithState(() => RunsScreen(props as never), state);
      const toggleBtn = collectElements(
        collapsed.tree,
        (el) => el.props.testID === "runs-new-captain-toggle",
      )[0]!;
      expect(toggleBtn.props.accessibilityRole).toBe("button");
      expect(toggleBtn.props.accessibilityState).toEqual({ expanded: false });
      expect(Number(flatStyle(toggleBtn).minHeight ?? 0)).toBeGreaterThanOrEqual(44);
      const toggleText = collectElements(toggleBtn, (el) => el.type === "Text")[0]!;
      expect(contrastRatio(String(flatStyle(toggleText).color ?? ""), theme.colors.accent)).toBeGreaterThanOrEqual(
        WCAG_AA_TEXT_RATIO,
      );
      expect(
        collectElements(collapsed.tree, (el) => el.props.testID === "runs-new-captain-drawer"),
      ).toHaveLength(0);

      // 2) Run card uses compact 2-column grid (2 rows x 2 cells) instead of 4 KeyValueRows
      const metricsGrid = collectElements(
        collapsed.tree,
        (el) => el.props.testID === `run-metrics-${activeRun.runId}`,
      )[0]!;
      expect(collectElements(metricsGrid, (el) => el.type === KeyValueRow)).toHaveLength(0);
      const metricRows = (metricsGrid.props.children as Array<ReactElement<Record<string, unknown>>>);
      expect(metricRows).toHaveLength(2);
      for (const row of metricRows) {
        const cols = row.props.children as Array<ReactElement<Record<string, unknown>>>;
        expect(cols).toHaveLength(2);
      }
      for (const txt of collectElements(metricsGrid, (el) => el.type === "Text")) {
        expect(
          contrastRatio(String(flatStyle(txt).color ?? ""), theme.colors.surface1),
        ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);
      }

      // 3) P1-7: Both filter TabBar and detail sub-TabBar expose accessibilityRole="tab" + accessibilityState.selected
      const filterBar = collectElements(
        collapsed.tree,
        (el) => el.props.testID === "runs-screen-tabs",
      )[0]!;
      const filterTabs = collectElements(filterBar, (el) => el.props.accessibilityRole === "tab");
      expect(filterTabs.length).toBe(5);
      expect(
        filterTabs.filter((el) => (el.props.accessibilityState as { selected?: boolean })?.selected === true)
          .map((el) => el.props.testID),
      ).toEqual(["runs-screen-tabs-all"]);
      const pausedTab = filterTabs.find((el) => el.props.testID === "runs-screen-tabs-paused")!;
      (pausedTab.props.onPress as () => void)();

      const detailBar = collectElements(
        collapsed.tree,
        (el) => el.props.testID === "run-detail-tabs",
      )[0]!;
      const detailTabs = collectElements(detailBar, (el) => el.props.accessibilityRole === "tab");
      expect(detailTabs.length).toBe(3);
      expect(
        detailTabs.filter((el) => (el.props.accessibilityState as { selected?: boolean })?.selected === true)
          .map((el) => el.props.testID),
      ).toEqual(["run-detail-tabs-feed"]);

      // 4) Expand drawer -> Mode and Gate live in separate rows, workspace chips have selected a11y state
      (toggleBtn.props.onPress as () => void)();
      const expanded = renderWithState(() => RunsScreen(props as never), state);
      const expandedToggle = collectElements(
        expanded.tree,
        (el) => el.props.testID === "runs-new-captain-toggle",
      )[0]!;
      expect(expandedToggle.props.accessibilityState).toEqual({ expanded: true });
      const expandedToggleText = collectElements(expandedToggle, (el) => el.type === "Text")[0]!;
      expect(
        contrastRatio(String(flatStyle(expandedToggleText).color ?? ""), theme.colors.surface2),
      ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);

      const wsRow = collectElements(expanded.tree, (el) => el.props.testID === "runs-captain-workspace-row")[0]!;
      const wsChips = collectElements(wsRow, (el) => el.props.accessibilityRole === "button");
      expect(wsChips.some((el) => (el.props.accessibilityState as { selected?: boolean })?.selected === true)).toBe(true);

      const modeRow = collectElements(expanded.tree, (el) => el.props.testID === "runs-captain-mode-row")[0]!;
      const gateRow = collectElements(expanded.tree, (el) => el.props.testID === "runs-captain-gate-row")[0]!;
      expect(collectElements(modeRow, (el) => el.type === "Pressable" && String(el.props.testID ?? "").startsWith("captain-mode-"))).toHaveLength(4);
      expect(collectElements(modeRow, (el) => el.type === "Pressable" && String(el.props.testID ?? "").startsWith("captain-gate-"))).toHaveLength(0);
      expect(collectElements(gateRow, (el) => el.type === "Pressable" && String(el.props.testID ?? "").startsWith("captain-gate-"))).toHaveLength(3);
      expect(collectElements(gateRow, (el) => el.type === "Pressable" && String(el.props.testID ?? "").startsWith("captain-mode-"))).toHaveLength(0);

      // Verify filter tab selected state updated to "paused"
      const updatedFilterBar = collectElements(
        expanded.tree,
        (el) => el.props.testID === "runs-screen-tabs",
      )[0]!;
      const updatedSelected = collectElements(
        updatedFilterBar,
        (el) => el.props.accessibilityRole === "tab" && (el.props.accessibilityState as { selected?: boolean })?.selected === true,
      );
      expect(updatedSelected.map((el) => el.props.testID)).toEqual(["runs-screen-tabs-paused"]);

      // Clicking submit inside drawer triggers createCaptain mutation
      createMutateSpy.mockClear();
      const submitBtn = collectElements(expanded.tree, (el) => el.props.testID === "runs-new-captain-submit")[0]!;
      (submitBtn.props.onPress as () => void)();
      expect(createMutateSpy).toHaveBeenCalledTimes(1);
    }

    // New i18n keys exist in both en and zh
    expect(tKey("en", "runs.createCaptainAction")).toBe("Start Captain");
    expect(tKey("zh", "runs.createCaptainAction")).toBe("启动 Captain");
  });

  it("UX Stage 2 (P2-8, P2-9): TeamsScreen verifies scopeHint, deduplicates read-only badges, collapses AI drawer on compact, reserves workspace slot height, renders muted auto-save caption, and removes (local) host ambiguity", () => {
    const flatStyle = (el: ReactElement<Record<string, unknown>>): Record<string, unknown> => {
      const style = el.props.style;
      const resolved = typeof style === "function" ? style({ pressed: false }) : style;
      return Array.isArray(resolved)
        ? Object.assign({}, ...resolved.filter(Boolean))
        : ((resolved as Record<string, unknown> | undefined) ?? {});
    };
    const paseoDark = {
      colors: {
        surface0: "rgb(20, 23, 22)",
        surface1: "rgb(30, 33, 32)",
        surface2: "rgb(39, 42, 41)",
        border: "rgb(56, 62, 60)",
        foreground: "rgb(236, 239, 238)",
        foregroundMuted: "rgb(160, 168, 165)",
        accent: "rgb(32, 116, 74)",
        accentForeground: "rgb(255, 255, 255)",
        statusSuccess: "rgb(58, 158, 108)",
        statusWarning: "rgb(192, 150, 100)",
        statusDanger: "rgb(216, 132, 123)",
      },
      fontSize: { sm: 12, base: 14, lg: 16, "2xl": 20, code: 12 },
    };
    const paseoLight = {
      colors: {
        surface0: "#ffffff",
        surface1: "#f4f6f5",
        surface2: "#e8ecea",
        border: "#cdd4d1",
        foreground: "#171c1a",
        foregroundMuted: "#55605c",
        accent: "#20744a",
        accentForeground: "#ffffff",
        statusSuccess: "#1f7a4c",
        statusWarning: "#c09664",
        statusDanger: "#d8847b",
      },
      fontSize: { sm: 12, base: 14, lg: 16, "2xl": 20, code: 12 },
    };

    // 1) Pure helpers & i18n verification
    expect(tKey("zh", "teams.scopeHint")).not.toContain("拓扑深度编辑");
    expect(tKey("en", "teams.scopeHint")).toContain("Captain Profile binding");
    expect(buildRolePolicyBadges("read-only", "read-only")).toEqual([
      { label: "read-only", tone: "neutral" },
    ]);
    expect(buildRolePolicyBadges("worktree", "scoped-writer")).toEqual([
      { label: "worktree", tone: "neutral" },
      { label: "scoped-writer", tone: "neutral" },
    ]);
    expect(formatHostRouteTitle("local", "venti-test", tKey("en", "teams.hostCurrentDaemonTag"))).toBe(
      "venti-test · current daemon",
    );
    expect(formatHostRouteTitle("local", "venti-test", tKey("zh", "teams.hostCurrentDaemonTag"))).toBe(
      "venti-test · 当前守护进程",
    );
    expect(formatHostRouteTitle("local", "venti-test", tKey("en", "teams.hostCurrentDaemonTag"))).not.toContain(
      "(local)",
    );
    expect(formatHostRouteTitle("local", "local", tKey("en", "teams.hostCurrentDaemonTag"))).toBe(
      "current daemon",
    );
    expect(formatHostRouteTitle("win-gpu", "Windows GPU", tKey("en", "teams.hostCurrentDaemonTag"))).toBe(
      "Windows GPU (win-gpu)",
    );

    mockUseRpc.mockImplementation(() => async () => ({}));
    mockUseMutation.mockReturnValue({
      mutate: () => undefined,
      mutateAsync: async () => undefined,
      isPending: false,
    });
    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[1] === "teams") {
        return {
          data: { teams: DEFAULT_LOGICAL_TEAMS, revision: "rev-1" },
          isPending: false,
          isError: false,
          error: null,
          refetch: async () => ({ data: { teams: DEFAULT_LOGICAL_TEAMS, revision: "rev-1" } }),
        };
      }
      if (key[1] === "routes") {
        return {
          data: { profile: makeRouteProfile(), revision: "rev-1" },
          isPending: false,
          isError: false,
          error: null,
          refetch: async () => ({ data: { profile: makeRouteProfile(), revision: "rev-1" } }),
        };
      }
      if (key[1] === "catalog") {
        return {
          data: {
            hosts: [
              { hostId: "local", label: "venti-test", online: true, os: "linux", capabilities: ["linux"] },
              { hostId: "win-1", label: "WinBox", online: true, os: "windows", capabilities: ["windows", "gui"] },
            ],
            providers: [],
            workspaces: [],
          },
          isPending: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        };
      }
      return { data: undefined, isPending: false, isError: false, error: null, refetch: async () => undefined };
    });

    for (const theme of [paseoDark, paseoLight]) {
      // 2) Compact layout: AI assist drawer defaults to collapsed, auto-save hint is muted caption (not StatusBadge)
      const compactState: HookState = { slots: [], cursor: 0, effects: [] };
      const compactRender = renderWithState(
        () =>
          TeamsScreen({
            theme: theme as never,
            layout: { compact: true } as never,
            params: {},
            navigation: undefined,
          } as never),
        compactState,
      );
      const compactAssist = collectElements(
        compactRender.tree,
        (el) => el.props.testID === "teams-assist-card",
      )[0]!;
      expect(compactAssist.props.expanded).toBe(false);

      const autoSaveHint = collectElements(
        compactRender.tree,
        (el) => el.props.testID === "teams-autosave-hint",
      )[0]!;
      expect(autoSaveHint.type).toBe("Text");
      expect(autoSaveHint.props.children).toBe("teams.autoSaveValid");
      expect(
        contrastRatio(String(flatStyle(autoSaveHint).color ?? ""), theme.colors.surface0),
      ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);
      const neutralSaveBadge = collectElements(
        compactRender.tree,
        (el) => el.type === StatusBadge && el.props.label === "teams.autoSaveValid",
      );
      expect(neutralSaveBadge).toHaveLength(0);

      // 3) Desktop layout: AI assist drawer defaults to expanded and reserves workspace height while loading
      const desktopState: HookState = { slots: [], cursor: 0, effects: [] };
      const desktopRender = renderWithState(
        () =>
          TeamsScreen({
            theme: theme as never,
            layout: { compact: false } as never,
            params: {},
            navigation: undefined,
          } as never),
        desktopState,
      );
      const desktopAssist = collectElements(
        desktopRender.tree,
        (el) => el.props.testID === "teams-assist-card",
      )[0]!;
      expect(desktopAssist.props.expanded).toBe(true);
      const wsSlot = collectElements(
        desktopRender.tree,
        (el) => el.props.testID === "teams-assist-workspace-slot",
      )[0]!;
      expect(Number(flatStyle(wsSlot).minHeight ?? 0)).toBeGreaterThanOrEqual(62);
      const wsPlaceholder = collectElements(
        desktopRender.tree,
        (el) => el.props.testID === "teams-assist-workspace-placeholder",
      )[0]!;
      expect(Number(flatStyle(wsPlaceholder).minHeight ?? 0)).toBeGreaterThanOrEqual(36);

      // 4) Re-render after initial useEffect hydrates teamsDraft/routesDraft, then switch to Anchors sub-tab
      const hydratedDesktopRender = renderWithState(
        () =>
          TeamsScreen({
            theme: theme as never,
            layout: { compact: false } as never,
            params: {},
            navigation: undefined,
          } as never),
        desktopState,
      );
      const subTabs = collectElements(
        hydratedDesktopRender.tree,
        (el) => el.props.testID === "teams-sub-tabs",
      )[0]!;
      (subTabs.props.onChange as (id: string) => void)("anchors");
      const anchorsRender = renderWithState(
        () =>
          TeamsScreen({
            theme: theme as never,
            layout: { compact: false } as never,
            params: {},
            navigation: undefined,
          } as never),
        desktopState,
      );
      const reviewerCard = collectElements(
        anchorsRender.tree,
        (el) => el.props.testID === "anchor-card-reviewer",
      )[0]!;
      const reviewerBadges = (reviewerCard.props.badges as Array<{ label: string }>).filter(
        (b) => b.label === "read-only",
      );
      expect(reviewerBadges).toHaveLength(1);

      // 5) Switch to Dynamic sub-tab: researcher-* and principal each have only ONE "read-only" badge
      const subTabs2 = collectElements(
        anchorsRender.tree,
        (el) => el.props.testID === "teams-sub-tabs",
      )[0]!;
      (subTabs2.props.onChange as (id: string) => void)("dynamic");
      const dynamicRender = renderWithState(
        () =>
          TeamsScreen({
            theme: theme as never,
            layout: { compact: false } as never,
            params: {},
            navigation: undefined,
          } as never),
        desktopState,
      );
      const researcherCard = collectElements(
        dynamicRender.tree,
        (el) => el.props.testID === "dynamic-card-researcher-*",
      )[0]!;
      expect(
        (researcherCard.props.badges as Array<{ label: string }>).filter((b) => b.label === "read-only"),
      ).toHaveLength(1);
      const principalCard = collectElements(
        dynamicRender.tree,
        (el) => el.props.testID === "dynamic-card-principal",
      )[0]!;
      expect(
        (principalCard.props.badges as Array<{ label: string }>).filter((b) => b.label === "read-only"),
      ).toHaveLength(1);

      // 6) Switch to Host Routes tab: local daemon host does NOT display "(local)"
      const routesTab = collectElements(
        dynamicRender.tree,
        (el) => el.props.testID === "teams-tab-routes",
      )[0]!;
      (routesTab.props.onPress as () => void)();
      const routesRender = renderWithState(
        () =>
          TeamsScreen({
            theme: theme as never,
            layout: { compact: false } as never,
            params: {},
            navigation: undefined,
          } as never),
        desktopState,
      );
      const localHostCard = collectElements(
        routesRender.tree,
        (el) => el.props.testID === "host-card-local",
      )[0]!;
      expect(String(localHostCard.props.title)).toBe("venti-test · teams.hostCurrentDaemonTag");
      expect(String(localHostCard.props.title)).not.toContain("(local)");
      const winHostCard = collectElements(
        routesRender.tree,
        (el) => el.props.testID === "host-card-win-1",
      )[0]!;
      expect(String(winHostCard.props.title)).toBe("WinBox (win-1)");
    }
  });

  it("CUA-R1 P1/P2/P3: adaptDefaultRouteProfileToHosts, formatCaptainSessionTitle, ARIA selection semantics, and TeamsScreen polish", () => {
    // 1) P1-1: adaptDefaultRouteProfileToHosts adapts built-in default for single-provider antigravity host
    const ventiHosts = mergeCatalogHostsWithProviders(
      [{ hostId: "local", online: true, os: "windows", capabilities: ["windows"] }],
      [
        {
          hostId: "local",
          provider: "antigravity",
          ready: true,
          models: [
            { id: "gemini-4-neon" },
            { id: "gemini-helium" },
            { id: "gemini-4-carbon" },
          ],
        },
      ],
    );
    const adapted = adaptDefaultRouteProfileToHosts(DEFAULT_HOST_ROUTE_PROFILE, ventiHosts);
    expect(adapted.tiers["planner-fast"]!.primary).toEqual({
      provider: "antigravity",
      model: "gemini-4-neon",
      reasoningEffort: "high",
    });
    expect(adapted.tiers["planner-fast"]!.fallback).toEqual([]);
    expect(adapted.tiers["fast-coder"]!.primary).toEqual({
      provider: "antigravity",
      model: "gemini-helium",
      reasoningEffort: "medium",
    });
    expect(adapted.tiers["fast-coder"]!.fallback).toEqual([]);
    expect(adapted.tiers["core-builder"]!.primary.provider).toBe("antigravity");
    expect(adapted.tiers["core-builder"]!.fallback).toEqual([]);
    expect(adapted.tiers["planner-fast"]!.os).toBe("windows");
    expect(adapted.hosts?.local?.capabilities).toEqual(["windows"]);

    // Syncs local host capabilities when catalog reports non-linux os even with empty capabilities array
    const winOsOnlyAdapted = adaptDefaultRouteProfileToHosts(
      DEFAULT_HOST_ROUTE_PROFILE,
      mergeCatalogHostsWithProviders(
        [{ hostId: "local", online: true, os: "windows", capabilities: [] }],
        [{ hostId: "local", provider: "antigravity", ready: true, models: [{ id: "gemini-4-neon" }] }],
      ),
    );
    expect(winOsOnlyAdapted.hosts?.local?.capabilities).toEqual(["windows"]);

    // Fallback to first ready model when default model IDs are missing
    const customModelAdapted = adaptDefaultRouteProfileToHosts(
      DEFAULT_HOST_ROUTE_PROFILE,
      mergeCatalogHostsWithProviders(
        [{ hostId: "local", online: true, os: "linux" }],
        [{ hostId: "local", provider: "solo", ready: true, models: [{ id: "solo-v1" }] }],
      ),
    );
    for (const route of Object.values(customModelAdapted.tiers)) {
      expect(route.primary.provider).toBe("solo");
      expect(route.primary.model).toBe("solo-v1");
      expect(route.fallback).toEqual([]);
    }

    // 2) P2-5: formatCaptainSessionTitle places tier and #n before team name for 16-char tab truncation visibility
    const singleL2Title = formatCaptainSessionTitle({ teamName: "mixed-team", mode: "team" });
    expect(singleL2Title).toBe("Captain L2 · mixed-team");
    expect(singleL2Title.slice(0, 16)).toBe("Captain L2 · mix");

    const singleL1Title = formatCaptainSessionTitle({ teamName: "mixed-team", mode: "delegation" });
    expect(singleL1Title).toBe("Captain L1 · mixed-team");
    expect(singleL1Title.slice(0, 16)).toContain("L1");

    const secondL2Title = formatCaptainSessionTitle({
      teamName: "mixed-team",
      mode: "team",
      existingAgents: [
        {
          title: "Captain L2 · mixed-team",
          status: "idle",
          metadata: { "orchestrator.captain": true, "orchestrator.team": "mixed-team" },
        },
      ],
    });
    expect(secondL2Title).toBe("Captain L2 #2 · mixed-team");
    expect(secondL2Title.slice(0, 16)).toBe("Captain L2 #2 · ");
    expect(secondL2Title.slice(0, 16)).toContain("L2");
    expect(secondL2Title.slice(0, 16)).toContain("#2");

    expect(
      formatCaptainSessionTitle({
        teamName: "mixed-team",
        mode: "team",
        existingAgents: [
          {
            title: "Captain L2 · mixed-team",
            status: "idle",
            metadata: { "orchestrator.captain": true, "orchestrator.team": "mixed-team" },
          },
          {
            title: "Captain L2 #2 · mixed-team",
            status: "idle",
            metadata: { "orchestrator.captain": true, "orchestrator.team": "mixed-team" },
          },
        ],
      }),
    ).toBe("Captain L2 #3 · mixed-team");
    // Cross-workspace filtering ignores active captains belonging to another workspace
    expect(
      formatCaptainSessionTitle({
        teamName: "mixed-team",
        mode: "team",
        workspaceId: "ws-new",
        existingAgents: [
          {
            workspaceId: "ws-other",
            title: "Captain L2 · mixed-team",
            status: "idle",
            metadata: { "orchestrator.captain": true, "orchestrator.team": "mixed-team" },
          },
          {
            agent: {
              workspaceId: "ws-other-2",
              title: "Captain L2 #2 · mixed-team",
              status: "idle",
              metadata: { "orchestrator.captain": true, "orchestrator.team": "mixed-team" },
            },
          } as never,
        ],
      }),
    ).toBe("Captain L2 · mixed-team");
    expect(
      formatCaptainSessionTitle({
        teamName: "mixed-team",
        mode: "team",
        workspaceId: "ws-new",
        existingAgents: [
          {
            workspaceId: "ws-other",
            title: "Captain L2 · mixed-team",
            status: "idle",
            metadata: { "orchestrator.captain": true, "orchestrator.team": "mixed-team" },
          },
          {
            workspaceId: "ws-new",
            title: "Captain L2 · mixed-team",
            status: "idle",
            metadata: { "orchestrator.captain": true, "orchestrator.team": "mixed-team" },
          },
        ],
      }),
    ).toBe("Captain L2 #2 · mixed-team");
    expect(
      formatCaptainSessionTitle({
        teamName: "mixed-team",
        mode: "contract",
        existingAgents: [
          {
            title: "Captain L2 · mixed-team",
            status: "closed",
            metadata: { "orchestrator.captain": true, "orchestrator.team": "mixed-team" },
          },
        ],
      }),
    ).toBe("Captain L3 · mixed-team");
    // Different tier for same team in same workspace still bumps sequence and shows tier + #n in first 16 chars
    const mixedTierSecond = formatCaptainSessionTitle({
      teamName: "mixed-team",
      mode: "contract",
      existingAgents: [
        {
          title: "Captain L2 · mixed-team",
          status: "idle",
          metadata: { "orchestrator.captain": true, "orchestrator.team": "mixed-team" },
        },
      ],
    });
    expect(mixedTierSecond).toBe("Captain L3 #2 · mixed-team");
    expect(mixedTierSecond.slice(0, 16)).toContain("L3 #2");
    // Unnamed team still puts tier and sequence up front
    expect(formatCaptainSessionTitle({ mode: "team" })).toBe("Captain L2");
    expect(
      formatCaptainSessionTitle({
        mode: "team",
        existingAgents: [
          {
            title: "Captain L2",
            status: "idle",
            metadata: { "orchestrator.captain": true },
          },
        ],
      }),
    ).toBe("Captain L2 #2");

    // 3) P1-2 / P1-3 / P2-6: TabBar, TierChip, OrchestratorPanel, ActivityView ARIA props
    const theme = {
      colors: {
        surface0: "#111",
        surface1: "#222",
        surface2: "#333",
        border: "#444",
        foreground: "#fff",
        foregroundMuted: "#aaa",
        accent: "#09f",
        accentForeground: "#111",
        statusSuccess: "#0c6",
        statusWarning: "#fa0",
        statusDanger: "#f33",
      },
      fontSize: { sm: 12, base: 14, lg: 16, xl: 18, "2xl": 20, code: 12 },
    };
    const tabBarEl = renderWithState(() =>
      TabBar({
        theme: theme as never,
        layout: { compact: false } as never,
        tabs: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
        activeId: "a",
        onChange: () => undefined,
        testID: "sample-tabs",
      }),
    ).tree as ReactElement<Record<string, unknown>>;
    expect(tabBarEl.props.role).toBe("tablist");
    expect(tabBarEl.props.accessibilityRole).toBe("tablist");
    const tabA = collectElements(tabBarEl, (el) => el.props.testID === "sample-tabs-a")[0]!;
    const tabB = collectElements(tabBarEl, (el) => el.props.testID === "sample-tabs-b")[0]!;
    expect(tabA.props["aria-selected"]).toBe(true);
    expect(tabB.props["aria-selected"]).toBe(false);

    const chipOn = renderWithState(() =>
      TierChip({
        theme: theme as never,
        layout: { compact: false } as never,
        label: "L2",
        selected: true,
        onPress: () => undefined,
      }),
    ).tree as ReactElement<Record<string, unknown>>;
    expect(chipOn.props["aria-pressed"]).toBe(true);

    const chipOff = renderWithState(() =>
      TierChip({
        theme: theme as never,
        layout: { compact: false } as never,
        label: "L1",
        selected: false,
        onPress: () => undefined,
      }),
    ).tree as ReactElement<Record<string, unknown>>;
    expect(chipOff.props["aria-pressed"]).toBe(false);

    const segTree = renderWithState(() =>
      SegmentedChoice({
        theme: theme as never,
        layout: { compact: false } as never,
        label: "Mode",
        options: ["team", "contract"] as const,
        value: "team",
        onChange: () => undefined,
      }),
    ).tree;
    const segBtns = collectElements(segTree, (el) => el.props.accessibilityRole === "button");
    expect(segBtns).toHaveLength(2);
    expect(segBtns[0]!.props["aria-pressed"]).toBe(true);
    expect(segBtns[1]!.props["aria-pressed"]).toBe(false);

    const tileTree = renderWithState(() =>
      TileChoice({
        theme: theme as never,
        layout: { compact: false } as never,
        label: "Gate",
        options: [
          { value: "auto", label: "Auto" },
          { value: "risk-gate", label: "Risk Gate" },
        ] as const,
        value: "risk-gate",
        onChange: () => undefined,
      }),
    ).tree;
    const tileBtns = collectElements(tileTree, (el) => el.props.accessibilityRole === "button");
    expect(tileBtns).toHaveLength(2);
    expect(tileBtns[0]!.props["aria-pressed"]).toBe(false);
    expect(tileBtns[1]!.props["aria-pressed"]).toBe(true);

    const activityTree = renderWithState(() =>
      ActivityView({
        theme: theme as never,
        compact: false,
        locale: "zh",
        runId: "r-1",
        focusedTaskId: null,
        filter: "errors",
        items: [],
        onChangeFilter: () => undefined,
        onClearTaskFocus: () => undefined,
      }),
    ).tree;
    const activityTablist = collectElements(
      activityTree,
      (el) => el.props.role === "tablist" && el.props.accessibilityRole === "tablist",
    );
    expect(activityTablist).toHaveLength(1);
    const errFilter = collectElements(activityTree, (el) => el.props.testID === "orch-activity-filter-errors")[0]!;
    const allFilter = collectElements(activityTree, (el) => el.props.testID === "orch-activity-filter-all")[0]!;
    expect(errFilter.props["aria-selected"]).toBe(true);
    expect(allFilter.props["aria-selected"]).toBe(false);

    // 4) P3: TeamsScreen disabled send button uses surface2 + border + mutedForeground;
    //    windows-ui-tester badge shows referencedByTeam when unbound; dynamic & host ID hints rendered
    const routeProfileWithoutWin = {
      ...DEFAULT_HOST_ROUTE_PROFILE,
      tiers: { ...DEFAULT_HOST_ROUTE_PROFILE.tiers },
    };
    mockUseRpc.mockImplementation((def) => async () => {
      if (def.name === orchTeamsReadRpc.name) return { teams: DEFAULT_LOGICAL_TEAMS, revision: "t1", source: "defaults" };
      return {};
    });
    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[0] === "orchestrator" && key[1] === "teams") {
        return { data: { teams: DEFAULT_LOGICAL_TEAMS, revision: "t1", source: "defaults" }, isPending: false, isError: false, refetch: async () => undefined };
      }
      if (key[0] === "orchestrator" && key[1] === "routes") {
        return { data: { profile: routeProfileWithoutWin, revision: "r1", source: "defaults" }, isPending: false, isError: false, refetch: async () => undefined };
      }
      if (key[0] === "orchestrator" && key[1] === "catalog") {
        return {
          data: {
            hosts: [{ hostId: "local", label: "venti-test", online: true, os: "windows", capabilities: [] }],
            providers: [{ hostId: "local", provider: "antigravity", ready: true, models: [{ id: "gemini-4-neon" }] }],
            workspaces: [{ id: "ws-1", title: "Demo", directory: "/repo" }],
          },
          isPending: false,
          isError: false,
          refetch: async () => undefined,
        };
      }
      return { data: undefined, isPending: false, isError: false, refetch: async () => undefined };
    });
    mockUseMutation.mockImplementation(() => ({ isPending: false, mutate: () => undefined, mutateAsync: async () => undefined }));

    const tsState: HookState = { slots: [], cursor: 0, effects: [] };
    renderWithState(
      () => TeamsScreen({ theme: theme as never, layout: { compact: false } as never, params: {}, navigation: undefined } as never),
      tsState,
    );
    const hydrated = renderWithState(
      () => TeamsScreen({ theme: theme as never, layout: { compact: false } as never, params: {}, navigation: undefined } as never),
      tsState,
    );

    const topTabs = collectElements(hydrated.tree, (el) => el.props.testID === "teams-screen-tabs")[0]!;
    expect(topTabs.props.role).toBe("tablist");
    expect(topTabs.props.accessibilityRole).toBe("tablist");
    const topTabButtons = collectElements(topTabs, (el) => el.props.accessibilityRole === "tab");
    const topRoutesTab = collectElements(topTabs, (el) => el.props.testID === "teams-tab-routes")[0]!;
    expect(topTabButtons[0]!.props["aria-selected"]).toBe(true);
    expect(topTabButtons[1]!.props["aria-selected"]).toBe(false);
    expect(topRoutesTab.props["aria-selected"]).toBe(false);

    const sendBtn = collectElements(hydrated.tree, (el) => el.props.testID === "teams-assist-send")[0]!;
    const sendStyle =
      typeof sendBtn.props.style === "function"
        ? (sendBtn.props.style as (s: { pressed: boolean }) => Record<string, unknown>)({ pressed: false })
        : (sendBtn.props.style as Record<string, unknown>);
    expect(sendStyle.backgroundColor).toBe(theme.colors.surface2);
    expect(sendStyle.borderColor).toBe(theme.colors.border);
    const sendText = collectElements(sendBtn, (el) => el.type === "Text")[0]!;
    expect((sendText.props.style as { color?: string }).color).toBe(theme.colors.foregroundMuted);

    // Switch to tiers tab -> windows-ui-tester shows referencedByTeam instead of inUse
    const subTabs = collectElements(hydrated.tree, (el) => el.props.testID === "teams-sub-tabs")[0]!;
    (subTabs.props.onChange as (id: string) => void)("tiers");
    const tiersRender = renderWithState(
      () => TeamsScreen({ theme: theme as never, layout: { compact: false } as never, params: {}, navigation: undefined } as never),
      tsState,
    );
    const winTierCard = collectElements(
      tiersRender.tree,
      (el) => el.type === AccordionCard && el.props.title === "windows-ui-tester",
    )[0]!;
    const winBadgeLabels = (winTierCard.props.badges as Array<{ label: string }>).map((b) => b.label);
    expect(winBadgeLabels).toContain("teams.referencedByTeam");
    expect(winBadgeLabels).not.toContain("teams.inUse");

    // Switch to dynamic tab -> * hint rendered
    (collectElements(tiersRender.tree, (el) => el.props.testID === "teams-sub-tabs")[0]!.props.onChange as (id: string) => void)("dynamic");
    const dynRender = renderWithState(
      () => TeamsScreen({ theme: theme as never, layout: { compact: false } as never, params: {}, navigation: undefined } as never),
      tsState,
    );
    expect(collectElements(dynRender.tree, (el) => el.props.testID === "teams-dynamic-pattern-hint")).toHaveLength(1);

    // Switch to routes tab & expand planner-fast -> host ID local hint rendered + aria-selected synced
    (collectElements(dynRender.tree, (el) => el.props.testID === "teams-tab-routes")[0]!.props.onPress as () => void)();
    const routesRender = renderWithState(
      () => TeamsScreen({ theme: theme as never, layout: { compact: false } as never, params: {}, navigation: undefined } as never),
      tsState,
    );
    const routesTabSelected = collectElements(routesRender.tree, (el) => el.props.testID === "teams-tab-routes")[0]!;
    expect(routesTabSelected.props["aria-selected"]).toBe(true);
    const plannerRouteCard = collectElements(
      routesRender.tree,
      (el) => el.type === AccordionCard && el.props.title === "planner-fast",
    )[0]!;
    (plannerRouteCard.props.onToggle as () => void)();
    const expandedRouteRender = renderWithState(
      () => TeamsScreen({ theme: theme as never, layout: { compact: false } as never, params: {}, navigation: undefined } as never),
      tsState,
    );
    expect(collectElements(expandedRouteRender.tree, (el) => el.props.testID === "route-host-id-hint-planner-fast")).toHaveLength(1);

    // F-04: resetDefaults adapts DEFAULT_HOST_ROUTE_PROFILE to catalog providers (antigravity, NOT deepseek-harness-native)
    const resetBtn = collectElements(
      expandedRouteRender.tree,
      (el) => el.type === ActionButton && el.props.label === "teams.resetDefaults",
    )[0]!;
    (resetBtn.props.onPress as () => void)();
    const afterResetRender = renderWithState(
      () => TeamsScreen({ theme: theme as never, layout: { compact: false } as never, params: {}, navigation: undefined } as never),
      tsState,
    );
    const resetPlannerCard = collectElements(
      afterResetRender.tree,
      (el) => el.type === AccordionCard && el.props.title === "planner-fast",
    )[0]!;
    expect(String(resetPlannerCard.props.subtitle)).toContain("antigravity");
    expect(String(resetPlannerCard.props.subtitle)).not.toContain("deepseek-harness-native");

    // RunPillPopover mode & merge strategy buttons expose aria-pressed
    mockUseWorkspace.mockImplementation((wsId, selector) =>
      wsId === "ws-aria"
        ? selector({ projectRootPath: "/repo", directory: "/repo" })
        : null,
    );
    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[0] === "orchestrator" && key[1] === "runs") {
        return {
          data: {
            runs: [
              {
                runId: "run-aria-1",
                teamName: "mixed-team",
                mode: "team",
                gate: "risk-gate",
                status: "active",
                repoRoot: "/repo",
                baseBranch: "main",
                integrationBranch: "orch/run-aria-1/main",
                mergeStrategy: "rebase",
                memberCount: 1,
                activeMemberCount: 1,
                taskCount: 1,
                activeTaskCount: 1,
                completedTaskCount: 0,
                stalledTaskCount: 0,
                pendingApprovalCount: 0,
                captainWakePaused: false,
                updatedAt: 1000,
              },
            ],
          },
          isPending: false,
          isError: false,
          refetch: async () => undefined,
        };
      }
      if (key[0] === "orchestrator" && key[1] === "run") {
        return {
          data: {
            run: makeRunState({
              runId: "run-aria-1",
              mode: "team",
              status: "active",
              mergeStrategy: "rebase",
              approvals: {},
              captainOutbox: [],
              sharedNotes: {},
            }),
            sharedNotes: [],
          },
          isPending: false,
          isError: false,
          refetch: async () => undefined,
        };
      }
      return { data: undefined, isPending: false, isError: false, refetch: async () => undefined };
    });
    const pillPop = renderWithState(() =>
      RunPillPopover({
        theme: theme as never,
        layout: { compact: false } as never,
        workspaceId: "ws-aria",
        close: () => undefined,
        openScreen: () => undefined,
      } as never),
    ).tree;
    expect(collectElements(pillPop, (el) => el.props.testID === "run-pill-mode-team")[0]!.props["aria-pressed"]).toBe(true);
    expect(collectElements(pillPop, (el) => el.props.testID === "run-pill-mode-contract")[0]!.props["aria-pressed"]).toBe(false);
    expect(collectElements(pillPop, (el) => el.props.testID === "run-pill-merge-rebase")[0]!.props["aria-pressed"]).toBe(true);
    expect(collectElements(pillPop, (el) => el.props.testID === "run-pill-merge-merge")[0]!.props["aria-pressed"]).toBe(false);
  });
});
