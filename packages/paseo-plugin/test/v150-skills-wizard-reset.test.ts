import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";

type HookState = { slots: unknown[]; cursor: number; pending: number[] };
type EffectSlot = {
  deps?: unknown[];
  ran: boolean;
  cb: () => void | (() => void);
  cleanup?: () => void;
};
type RpcHandler = (...args: unknown[]) => unknown;

const hookStack: { current: HookState | null } = { current: null };
const mockWindowDimensions = { width: 1280, height: 800 };
const rpcHandlers: Record<string, RpcHandler> = {};
const mockInvalidateQueries = vi.fn(async (_args?: unknown) => undefined);
let mockTeamsQueryResult: Record<string, unknown> = {};
let mockCatalogQueryResult: Record<string, unknown> = {};
let mockSkillsQueryResult: Record<string, unknown> = {};
let mockLocale: "en" | "zh" = "en";
let translateImpl: (key: string, options?: Record<string, unknown>) => string = (
  key,
) => key;

function requireHookState(): HookState {
  if (!hookStack.current) throw new Error("Hook called outside render");
  return hookStack.current;
}

function depsChanged(previous: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!previous || !next) return true;
  if (previous.length !== next.length) return true;
  return previous.some((value, index) => !Object.is(value, next[index]));
}

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const state = requireHookState();
      const index = state.cursor++;
      if (!(index in state.slots)) {
        state.slots[index] = {
          value: typeof initial === "function" ? (initial as () => T)() : initial,
        };
      }
      const slot = state.slots[index] as { value: T };
      const setter = (next: T | ((previous: T) => T)) => {
        slot.value =
          typeof next === "function"
            ? (next as (previous: T) => T)(slot.value)
            : next;
      };
      return [slot.value, setter] as const;
    },
    useRef: <T,>(initial: T) => {
      const state = requireHookState();
      const index = state.cursor++;
      if (!(index in state.slots)) {
        state.slots[index] = { current: initial };
      }
      return state.slots[index] as { current: T };
    },
    useMemo: <T,>(factory: () => T, deps?: unknown[]) => {
      const state = requireHookState();
      const index = state.cursor++;
      const slot = state.slots[index] as
        | { deps?: unknown[]; value: T }
        | undefined;
      if (!slot || depsChanged(slot.deps, deps)) {
        const value = factory();
        state.slots[index] = { deps, value };
        return value;
      }
      return slot.value;
    },
    useCallback: <T extends (...args: never[]) => unknown>(
      callback: T,
      deps?: unknown[],
    ) => {
      const state = requireHookState();
      const index = state.cursor++;
      const slot = state.slots[index] as
        | { deps?: unknown[]; value: T }
        | undefined;
      if (!slot || depsChanged(slot.deps, deps)) {
        state.slots[index] = { deps, value: callback };
        return callback;
      }
      return slot.value;
    },
    useEffect: (cb: () => void | (() => void), deps?: unknown[]) => {
      const state = requireHookState();
      const index = state.cursor++;
      let slot = state.slots[index] as EffectSlot | undefined;
      if (!slot) {
        slot = { deps, ran: false, cb };
        state.slots[index] = slot;
      }
      if (!slot.ran || depsChanged(slot.deps, deps)) {
        slot.deps = deps;
        slot.cb = cb;
        slot.ran = true;
        state.pending.push(index);
      }
    },
  };
});

vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  Pressable: "Pressable",
  Text: "Text",
  TextInput: "RNTextInput",
  TouchableOpacity: "TouchableOpacity",
  View: "View",
  ScrollView: "RNScrollView",
  StyleSheet: { create: (styles: unknown) => styles },
  useWindowDimensions: () => mockWindowDimensions,
}));

vi.mock("@getpaseo/plugin/client/ui", () => {
  const Modal = Object.assign("Modal", { Content: "ModalContent" });
  return {
    Modal,
    Icon: "Icon",
    Action: "Action",
    ComposerPill: "ComposerPill",
    ScrollView: "HostScrollView",
    TextInput: "HostTextInput",
  };
});

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: (definition: Record<string, unknown>) => ({
    ...definition,
    message: (key: string) => key,
  }),
  useRpc: (definition: { name: string }) =>
    (...args: unknown[]) => {
      const handler = rpcHandlers[definition.name];
      return handler ? handler(...args) : Promise.resolve({});
    },
  useTranslation: (_messages: unknown) => ({
    locale: mockLocale,
    t: (key: string, options?: Record<string, unknown>) =>
      translateImpl(key, options),
  }),
  useSubscription: () => ({ status: "idle" }),
  useWorkspace: () => null,
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: (options: { queryKey?: readonly unknown[] }) => {
    const key = options.queryKey ?? [];
    if (key[1] === "teams") return mockTeamsQueryResult;
    if (key[1] === "catalog") return mockCatalogQueryResult;
    if (key[1] === "skills") return mockSkillsQueryResult;
    return { data: undefined, isPending: false, isError: false, error: null };
  },
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
  useMutation: () => ({ mutate: vi.fn(), mutateAsync: vi.fn() }),
}));

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  CAPTAIN_TOOL_NAMES,
  getDefaultRolePrompt,
  resetTeamInListToStandard,
  type ReviewPolicy,
  type RunMode,
  type TeamRole,
  type TeamTopology,
} from "@baton/protocol";
import { LaunchWizardCard, type LaunchWizardCardProps } from "../client/command-center/LaunchWizardCard.js";
import { TeamsScreen } from "../client/screens/TeamsScreen.js";
import { tKey } from "../client/i18n.js";
import {
  DEFAULT_STANDARD_TEAM,
  WORKSPACE_ROLE_SKILL_OVERRIDES_METADATA_KEY,
} from "../shared/settings.js";
import {
  CAPTAIN_ENABLED_ROLES_METADATA_KEY,
  orchCaptainCreateRpc,
  orchSkillsListRpc,
  orchTeamsSaveRpc,
  orchWorkspaceTeamReadRpc,
  orchWorkspaceTeamSaveRpc,
} from "../shared/rpc.js";
import {
  buildSessionBindingNote,
  registerOrchestratorHooks,
} from "../server/hooks.js";
import { createCaptainAgentTools } from "../server/tools.js";
import {
  formatCaptainSessionTitle,
  registerOrchestratorRpcHandlers,
} from "../server/rpc-handlers.js";
import contributeServer from "../index.server.js";

type App = {
  state: HookState;
  readonly tree: ReactElement;
  render: () => ReactElement;
  dispose: () => void;
};

const mockTheme = {
  colors: {
    surface0: "#0f1115",
    surface1: "#161a20",
    surface2: "#1e242c",
    border: "#333d49",
    foreground: "#e8eaed",
    foregroundMuted: "#a7b0bd",
    accent: "#6ea8fe",
    accentForeground: "#0b1220",
    statusSuccess: "#3fb950",
    statusWarning: "#d29922",
    statusDanger: "#f85149",
  },
  fontSize: { sm: 12, base: 14, lg: 16, code: 12 },
};

function createHookState(): HookState {
  return { slots: [], cursor: 0, pending: [] };
}

function runPendingEffects(state: HookState): void {
  const pending = [...state.pending];
  state.pending = [];
  for (const index of pending) {
    const slot = state.slots[index] as EffectSlot | undefined;
    if (!slot || typeof slot.cb !== "function") continue;
    if (typeof slot.cleanup === "function") {
      const cleanup = slot.cleanup;
      slot.cleanup = undefined;
      cleanup();
    }
    const result = slot.cb();
    slot.cleanup = typeof result === "function" ? result : undefined;
  }
}

function renderWithHooks(render: () => ReactElement, state: HookState): ReactElement {
  hookStack.current = state;
  state.cursor = 0;
  state.pending = [];
  let result: ReactElement;
  try {
    result = render();
  } finally {
    hookStack.current = null;
  }
  runPendingEffects(state);
  return result;
}

function renderFunctionElement(el: ReactElement): unknown {
  const state: HookState = { slots: [], cursor: 0, pending: [] };
  hookStack.current = state;
  try {
    return (el.type as (props: Record<string, unknown>) => unknown)(
      el.props as Record<string, unknown>,
    );
  } finally {
    hookStack.current = null;
  }
}

function collectElements(
  node: unknown,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: ReactElement<Record<string, unknown>>[] = [],
): ReactElement<Record<string, unknown>>[] {
  if (node === null || node === undefined || typeof node === "boolean") return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  if (typeof node !== "object") return out;
  const el = node as ReactElement<Record<string, unknown>>;
  if (!("type" in el)) return out;
  if (predicate(el)) out.push(el);
  if (typeof el.type === "function") {
    collectElements(renderFunctionElement(el), predicate, out);
  } else if (el.props?.children !== undefined) {
    collectElements(el.props.children, predicate, out);
  }
  return out;
}

function findAll(tree: ReactElement, testID: string): ReactElement<Record<string, unknown>>[] {
  return collectElements(
    tree,
    (el) => (el.props as Record<string, unknown> | undefined)?.testID === testID,
  );
}

function findOne(tree: ReactElement, testID: string): ReactElement<Record<string, unknown>> {
  const found = findAll(tree, testID);
  if (found.length === 0) {
    throw new Error(`Missing testID ${testID}`);
  }
  return found[0]!;
}

function textOf(node: unknown): string {
  const parts: string[] = [];
  const walk = (value: unknown): void => {
    if (value === null || value === undefined || typeof value === "boolean") return;
    if (typeof value === "string" || typeof value === "number") {
      parts.push(String(value));
      return;
    }
    if (Array.isArray(value)) {
      for (const child of value) walk(child);
      return;
    }
    if (typeof value !== "object") return;
    const el = value as ReactElement<Record<string, unknown>>;
    if (!("type" in el)) return;
    if (typeof el.type === "function") {
      walk(renderFunctionElement(el));
    } else {
      walk((el.props as Record<string, unknown> | undefined)?.children);
    }
  };
  walk(node);
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

function disposeState(state: HookState): void {
  for (const slot of state.slots) {
    const effect = slot as Partial<EffectSlot> | undefined;
    effect?.cleanup?.();
  }
}

function mountWith(
  state: HookState,
  renderComponent: () => ReactElement,
): App {
  let tree = renderWithHooks(renderComponent, state);
  // Second render flushes mount-time state setters from effects.
  tree = renderWithHooks(renderComponent, state);
  return {
    state,
    get tree() {
      return tree;
    },
    render() {
      tree = renderWithHooks(renderComponent, state);
      return tree;
    },
    dispose() {
      disposeState(state);
    },
  };
}

function setTeamsResponse(teams: unknown, revision = "rev-1"): void {
  mockTeamsQueryResult = {
    data: { teams, revision, saved: false },
    isPending: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ data: { teams, revision } })),
  };
}

function setCatalogResponse(catalog: unknown): void {
  mockCatalogQueryResult = {
    data: catalog,
    isPending: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ data: catalog })),
  };
}

function setSkillsResponse(skills: unknown): void {
  mockSkillsQueryResult = {
    data: { skills },
    isPending: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ data: { skills } })),
  };
}

function createCatalog() {
  return {
    hosts: [
      { id: "local", label: "This machine", online: true },
      { id: "gpu-box", label: "GPU box", online: false },
    ],
    providers: [
      {
        hostId: "local",
        provider: "anthropic",
        ready: true,
        models: [
          { id: "claude-sonnet-4", label: "Claude Sonnet 4" },
          { id: "claude-opus-4", label: "Claude Opus 4" },
        ],
      },
      {
        hostId: "local",
        provider: "openai",
        ready: true,
        models: [{ id: "gpt-5", label: "GPT-5" }],
      },
      {
        hostId: "local",
        provider: "antigravity",
        ready: true,
        models: [
          { id: "gemini-4-carbon", label: "Gemini 4 Carbon" },
          { id: "gemini-4-neon", label: "Gemini 4 Neon" },
          { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
        ],
      },
      {
        hostId: "local",
        provider: "deepseek-harness-native",
        ready: true,
        models: [
          { id: "byr/deepseek-v4.1-flash-fast", label: "DeepSeek Flash Fast" },
          { id: "byr/deepseek-flash-lb", label: "DeepSeek Flash LB" },
          { id: "byr/deepseek-v4.1-flash", label: "DeepSeek Flash" },
        ],
      },
      {
        hostId: "gpu-box",
        provider: "openai",
        ready: true,
        models: [{ id: "gpt-5", label: "GPT-5" }],
      },
      {
        hostId: "gpu-box",
        provider: "local-gpu",
        ready: false,
        models: [{ id: "llama-3", label: "Llama 3" }],
      },
    ],
  };
}

function defaultSaveHandler() {
  const save = vi.fn(async (input: Record<string, unknown>) => ({
    teams: input.teams,
    saved: true,
    revision: "rev-2",
  }));
  rpcHandlers["orch.teams.save"] = save;
  return save;
}

function mountTeamsScreen(): App {
  const state = createHookState();
  return mountWith(state, () => TeamsScreen({ theme: mockTheme, layout: { compact: false } } as never));
}

function mountWizard(props: LaunchWizardCardProps) {
  const state = createHookState();
  const onLaunch = vi.fn();
  const fullProps = { ...props, onLaunch };
  return { app: mountWith(state, () => LaunchWizardCard(fullProps as never)), onLaunch };
}

function createMockServerContext() {
  const settings = new Map<string, unknown>();
  const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const hooks = new Map<string, Array<(payload: unknown, ctx: unknown) => unknown>>();
  const onHandlers = new Map<string, Array<(payload: unknown, ctx: unknown) => unknown>>();
  const disposed: string[] = [];
  const server = {
    registerSettings(def: { id: string }) {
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
  return { server, settings, handlers, hooks, onHandlers, disposed };
}

const tempDirs: string[] = [];
const envSnapshot: Record<string, string | undefined> = {
  HOME: process.env.HOME,
  BATON_CONFIG_DIR: process.env.BATON_CONFIG_DIR,
  ORCH_CONFIG_DIR: process.env.ORCH_CONFIG_DIR,
  ORCH_REPO_ROOT: process.env.ORCH_REPO_ROOT,
  ORCH_RUNS_DIR: process.env.ORCH_RUNS_DIR,
  ORCH_LOG_DIR: process.env.ORCH_LOG_DIR,
  ORCH_LOG_LEVEL: process.env.ORCH_LOG_LEVEL,
  XDG_DATA_HOME: process.env.XDG_DATA_HOME,
};

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeSkill(
  root: string,
  id: string,
  name: string,
  description: string,
  files: Record<string, string> = {},
): Promise<void> {
  const dir = path.join(root, id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\nBody for ${name}.\n`,
    "utf8",
  );
  for (const [relativePath, content] of Object.entries(files)) {
    const target = path.join(dir, relativePath);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, "utf8");
  }
}

function makeRole(
  id: string,
  enabledInModes: readonly RunMode[] = ["delegation", "team", "contract"],
  extra: Partial<TeamRole> = {},
): TeamRole {
  return {
    id,
    permissions: id === "engineer" || id === "tech-lead" ? "write" : "read-only",
    ...(id === "engineer" ? { allowBash: true } : {}),
    maxConcurrency: id === "reviewer" || id === "specialist" ? 2 : 1,
    enabledInModes: [...enabledInModes],
    provider: "antigravity",
    model: "gemini-4-neon",
    thinking: "high",
    whenToUse: `Use ${id}`,
    ...extra,
  };
}

function makeTeam(
  id: string,
  name: string,
  roles: readonly TeamRole[],
  extra: Partial<TeamTopology> = {},
): TeamTopology {
  return {
    id,
    name,
    description: `${name} team`,
    defaultMode: "team",
    defaultGate: "auto",
    mergeStrategy: "rebase",
    language: "en",
    maxActiveMembers: 4,
    roles: [...roles],
    ...extra,
  };
}

function toSummary(team: TeamTopology): LaunchWizardCardProps["teams"][number] {
  return {
    ...team,
    roleIds: team.roles.map((role) => role.id),
  } as unknown as LaunchWizardCardProps["teams"][number];
}

const highRiskReviewPolicy: ReviewPolicy = {
  l2: {
    finalReview: { quorum: 2, allowedRoles: ["reviewer", "specialist"] },
  },
  l3: {
    sliceReview: {
      scope: "high-risk",
      quorum: 1,
      allowedRoles: ["reviewer", "specialist"],
    },
    finalReview: { quorum: 2, allowedRoles: ["reviewer", "specialist"] },
  },
};

function createThreeTeamsFixture(): TeamTopology[] {
  const standard = structuredClone(DEFAULT_STANDARD_TEAM);
  const hybrid = makeTeam(
    "hybrid-team",
    "Hybrid Team",
    [
      makeRole("planner", ["delegation"]),
      makeRole("engineer", ["team", "contract"], { allowBash: true, maxConcurrency: 4 }),
    ],
    { defaultMode: "team", defaultGate: "auto", maxActiveMembers: 6 },
  );
  const exp = makeTeam(
    "exp-team",
    "Exp Team",
    [
      makeRole("researcher", ["contract"]),
      makeRole("reviewer", ["contract"], { maxConcurrency: 2 }),
    ],
    { defaultMode: "contract", defaultGate: "brief-confirm", language: "zh" },
  );
  return [standard, hybrid, exp];
}

function createSkillTeamFixture(): TeamTopology {
  return makeTeam(
    "skill-team",
    "Skill Team",
    [
      makeRole("researcher", ["delegation", "team", "contract"], {
        enabledSkills: ["skill-b", "missing-skill"],
      }),
      makeRole("engineer", ["delegation", "team", "contract"], { maxConcurrency: 2 }),
    ],
    { defaultMode: "team", defaultGate: "auto" },
  );
}

async function pollLogForText(logPath: string, needle: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    try {
      last = await fs.readFile(logPath, "utf8");
      if (last.includes(needle)) return last;
    } catch {
      // Log file is still being created/flushed.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return last;
}

function openResetModal(app: App): void {
  findOne(app.tree, "teams-more-btn").props.onPress();
  app.render();
  findOne(app.tree, "teams-reset-defaults-btn").props.onPress();
  app.render();
}

beforeEach(() => {
  mockLocale = "en";
  translateImpl = (key, options) => tKey(mockLocale, key, options as never);
  mockWindowDimensions.width = 1280;
  mockWindowDimensions.height = 800;
  for (const key of Object.keys(rpcHandlers)) delete rpcHandlers[key];
  setTeamsResponse(createThreeTeamsFixture(), "rev-1");
  setCatalogResponse(createCatalog());
  setSkillsResponse([]);
  rpcHandlers["orch.teams.read"] = vi.fn(async () => ({
    teams: createThreeTeamsFixture(),
    revision: "rev-1",
    saved: false,
  }));
  rpcHandlers["orch.teams.save"] = vi.fn(async (input: Record<string, unknown>) => ({
    teams: input.teams,
    saved: true,
    revision: "rev-2",
  }));
  rpcHandlers["orch.workspace.list"] = vi.fn(async () => ({ entries: [] }));
});

afterEach(async () => {
  vi.useRealTimers();
  for (const [key, value] of Object.entries(envSnapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
  vi.restoreAllMocks();
});

describe("v1.5.0 skills RPC", () => {
  it("returns public {id,name,description,scope,files} summaries without host paths and honors workspaceId", async () => {
    const tmp = await makeTempDir("v150-skills-rpc-");
    const repoRoot = path.join(tmp, "repo");
    const workspaceRoot = path.join(tmp, "workspace");
    const configDir = path.join(tmp, "baton-config");
    await fs.mkdir(repoRoot, { recursive: true });
    await writeSkill(path.join(repoRoot, ".baton", "skills"), "repo-skill", "Repo Skill", "Repo scoped helper", {
      "notes.md": "notes",
      "scripts/run.sh": "echo run",
      ".env": "SECRET=1",
    });
    await writeSkill(path.join(configDir, "skills"), "global-skill", "Global Skill", "Global scoped helper");
    await writeSkill(path.join(workspaceRoot, ".baton", "skills"), "ws-skill", "Workspace Skill", "Workspace scoped helper", {
      "helper.md": "helper",
    });
    process.env.BATON_CONFIG_DIR = configDir;
    delete process.env.ORCH_CONFIG_DIR;

    const mock = createMockServerContext();
    const engine = {
      now: () => 1000,
      deps: {
        worktrees: { repoRoot },
        driver: { listProviders: async () => [] },
      },
    };
    registerOrchestratorRpcHandlers(mock.server as never, { engine: engine as never });
    const handler = mock.handlers.get(orchSkillsListRpc.name);
    expect(handler).toBeDefined();

    const repoResult = (await handler!({}, { paseo: undefined })) as {
      skills: Array<Record<string, unknown>>;
    };
    const repoSkill = repoResult.skills.find((skill) => skill.id === "repo-skill");
    expect(repoSkill).toEqual({
      id: "repo-skill",
      name: "Repo Skill",
      description: "Repo scoped helper",
      scope: "repo",
      files: ["notes.md", "scripts/run.sh"],
    });
    expect(Object.keys(repoSkill!).sort()).toEqual(["description", "files", "id", "name", "scope"]);
    expect(repoSkill).not.toHaveProperty("dirPath");
    expect(repoSkill).not.toHaveProperty("skillFilePath");
    expect(repoResult.skills.find((skill) => skill.id === "global-skill")).toEqual({
      id: "global-skill",
      name: "Global Skill",
      description: "Global scoped helper",
      scope: "global",
      files: [],
    });
    expect(JSON.stringify(repoResult)).not.toContain(tmp);
    expect(JSON.stringify(repoResult)).not.toContain(".baton/skills");

    const workspace = { id: "ws-target", workspaceDirectory: workspaceRoot };
    const paseo = {
      workspaces: {
        ref: (id: string) =>
          id === "ws-target"
            ? { current: () => workspace, refresh: async () => workspace }
            : null,
        list: async () => ({ entries: [workspace] }),
      },
    };
    const wsResult = (await handler!({ workspaceId: "ws-target" }, { paseo })) as {
      skills: Array<Record<string, unknown>>;
    };
    expect(wsResult.skills.find((skill) => skill.id === "ws-skill")).toEqual({
      id: "ws-skill",
      name: "Workspace Skill",
      description: "Workspace scoped helper",
      scope: "repo",
      files: ["helper.md"],
    });
    expect(wsResult.skills.find((skill) => skill.id === "global-skill")).toBeDefined();
    expect(wsResult.skills.find((skill) => skill.id === "repo-skill")).toBeUndefined();
    expect(JSON.stringify(wsResult)).not.toContain(tmp);
  });

  it("explicit unresolvable workspaceId returns only global + bundled skills and never falls back to defaultRepoRoot", async () => {
    const tmp = await makeTempDir("v150-skills-unresolved-");
    const hostRepoRoot = path.join(tmp, "host-repo");
    const configDir = path.join(tmp, "baton-config");
    const fakeHome = path.join(tmp, "home");
    await fs.mkdir(fakeHome, { recursive: true });
    await writeSkill(
      path.join(hostRepoRoot, ".baton", "skills"),
      "host-only",
      "Host Only",
      "HOST_ONLY_DESCRIPTION",
    );
    await writeSkill(
      path.join(hostRepoRoot, ".baton", "skills"),
      "shared",
      "Host Shared",
      "HOST_SHARED_DESCRIPTION",
    );
    await writeSkill(
      path.join(configDir, "skills"),
      "global-only",
      "Global Only",
      "GLOBAL_ONLY_DESCRIPTION",
    );
    await writeSkill(
      path.join(configDir, "skills"),
      "shared",
      "Global Shared",
      "GLOBAL_SHARED_DESCRIPTION",
    );
    process.env.HOME = fakeHome;
    process.env.BATON_CONFIG_DIR = configDir;
    delete process.env.ORCH_CONFIG_DIR;

    const mock = createMockServerContext();
    const engine = {
      now: () => 1000,
      deps: {
        worktrees: { repoRoot: hostRepoRoot },
        driver: { listProviders: async () => [] },
      },
    };
    registerOrchestratorRpcHandlers(mock.server as never, {
      engine: engine as never,
      defaultRepoRoot: hostRepoRoot,
    });
    const handler = mock.handlers.get(orchSkillsListRpc.name);
    expect(handler).toBeDefined();

    const paseo = {
      workspaces: {
        ref: () => null,
        list: async () => ({ entries: [] }),
      },
    };
    const result = (await handler!({ workspaceId: "ws-missing" }, { paseo })) as {
      skills: Array<Record<string, unknown>>;
    };
    const BUNDLED_SKILL_IDS = [
      "billion-context-compression",
      "code-review-verdict",
      "codebase-mapping",
      "contract-slicing",
      "debugger-triage",
      "escalation-arbitration",
      "wave-decomposition",
    ];
    expect(result.skills.map((skill) => skill.id).sort()).toEqual(
      ["global-only", "shared", ...BUNDLED_SKILL_IDS].sort(),
    );
    expect(
      result.skills
        .filter((skill) => skill.scope === "global")
        .map((skill) => skill.id)
        .sort(),
    ).toEqual(["global-only", "shared"]);
    expect(
      result.skills
        .filter((skill) => skill.scope === "bundled")
        .map((skill) => skill.id)
        .sort(),
    ).toEqual([...BUNDLED_SKILL_IDS].sort());
    expect(
      result.skills.every(
        (skill) => skill.scope === "global" || skill.scope === "bundled",
      ),
    ).toBe(true);
    expect(result.skills.find((skill) => skill.id === "shared")).toEqual({
      id: "shared",
      name: "Global Shared",
      description: "GLOBAL_SHARED_DESCRIPTION",
      scope: "global",
      files: [],
    });
    const serialized = JSON.stringify(result);
    for (const forbidden of [
      "host-only",
      "HOST_ONLY_DESCRIPTION",
      "Host Shared",
      "HOST_SHARED_DESCRIPTION",
      hostRepoRoot,
      tmp,
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("explicit resolvable workspaceId scans only the target workspace + global + bundled skills and target repo skills override global same-id skills", async () => {
    const tmp = await makeTempDir("v150-skills-target-");
    const hostRepoRoot = path.join(tmp, "host-repo");
    const targetWorkspaceRoot = path.join(tmp, "target-workspace");
    const configDir = path.join(tmp, "baton-config");
    const fakeHome = path.join(tmp, "home");
    await fs.mkdir(fakeHome, { recursive: true });
    await writeSkill(
      path.join(hostRepoRoot, ".baton", "skills"),
      "host-only",
      "Host Only",
      "HOST_ONLY_DESCRIPTION",
    );
    await writeSkill(
      path.join(hostRepoRoot, ".baton", "skills"),
      "shared",
      "Host Shared",
      "HOST_SHARED_DESCRIPTION",
    );
    await writeSkill(
      path.join(configDir, "skills"),
      "global-only",
      "Global Only",
      "GLOBAL_ONLY_DESCRIPTION",
    );
    await writeSkill(
      path.join(configDir, "skills"),
      "shared",
      "Global Shared",
      "GLOBAL_SHARED_DESCRIPTION",
    );
    await writeSkill(
      path.join(targetWorkspaceRoot, ".baton", "skills"),
      "ws-only",
      "Workspace Only",
      "WS_ONLY_DESCRIPTION",
      { "helper.md": "helper" },
    );
    await writeSkill(
      path.join(targetWorkspaceRoot, ".baton", "skills"),
      "shared",
      "Workspace Shared",
      "WORKSPACE_SHARED_DESCRIPTION",
    );
    process.env.HOME = fakeHome;
    process.env.BATON_CONFIG_DIR = configDir;
    delete process.env.ORCH_CONFIG_DIR;

    const mock = createMockServerContext();
    const engine = {
      now: () => 1000,
      deps: {
        worktrees: { repoRoot: hostRepoRoot },
        driver: { listProviders: async () => [] },
      },
    };
    registerOrchestratorRpcHandlers(mock.server as never, {
      engine: engine as never,
      defaultRepoRoot: hostRepoRoot,
    });
    const handler = mock.handlers.get(orchSkillsListRpc.name);
    expect(handler).toBeDefined();

    const workspace = { id: "ws-target", workspaceDirectory: targetWorkspaceRoot };
    const paseo = {
      workspaces: {
        ref: (id: string) =>
          id === "ws-target"
            ? { current: () => workspace, refresh: async () => workspace }
            : null,
        list: async () => ({ entries: [workspace] }),
      },
    };
    const result = (await handler!({ workspaceId: "ws-target" }, { paseo })) as {
      skills: Array<Record<string, unknown>>;
    };
    const BUNDLED_SKILL_IDS = [
      "billion-context-compression",
      "code-review-verdict",
      "codebase-mapping",
      "contract-slicing",
      "debugger-triage",
      "escalation-arbitration",
      "wave-decomposition",
    ];
    expect(result.skills.map((skill) => skill.id).sort()).toEqual(
      ["global-only", "shared", "ws-only", ...BUNDLED_SKILL_IDS].sort(),
    );
    expect(
      result.skills
        .filter((skill) => skill.scope === "repo")
        .map((skill) => skill.id)
        .sort(),
    ).toEqual(["shared", "ws-only"]);
    expect(
      result.skills
        .filter((skill) => skill.scope === "global")
        .map((skill) => skill.id)
        .sort(),
    ).toEqual(["global-only"]);
    expect(
      result.skills
        .filter((skill) => skill.scope === "bundled")
        .map((skill) => skill.id)
        .sort(),
    ).toEqual([...BUNDLED_SKILL_IDS].sort());
    expect(result.skills.find((skill) => skill.id === "ws-only")).toEqual({
      id: "ws-only",
      name: "Workspace Only",
      description: "WS_ONLY_DESCRIPTION",
      scope: "repo",
      files: ["helper.md"],
    });
    expect(result.skills.find((skill) => skill.id === "shared")).toEqual({
      id: "shared",
      name: "Workspace Shared",
      description: "WORKSPACE_SHARED_DESCRIPTION",
      scope: "repo",
      files: [],
    });
    expect(result.skills.find((skill) => skill.id === "global-only")).toEqual({
      id: "global-only",
      name: "Global Only",
      description: "GLOBAL_ONLY_DESCRIPTION",
      scope: "global",
      files: [],
    });
    const serialized = JSON.stringify(result);
    for (const forbidden of [
      "host-only",
      "HOST_ONLY_DESCRIPTION",
      "Host Shared",
      "HOST_SHARED_DESCRIPTION",
      hostRepoRoot,
      targetWorkspaceRoot,
      tmp,
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });
});

describe("v1.5.0 LaunchWizardCard role mask", () => {
  const teamA = makeTeam(
    "team-a",
    "Team A",
    [
      makeRole("researcher"),
      makeRole("engineer", ["delegation", "team", "contract"], { maxConcurrency: 2 }),
      makeRole("reviewer", ["team", "contract"], { maxConcurrency: 2 }),
      makeRole("specialist", [], { maxConcurrency: 2 }),
    ],
    { defaultMode: "team", defaultGate: "auto", reviewPolicy: highRiskReviewPolicy },
  );
  const teamB = makeTeam(
    "team-b",
    "Team B",
    [makeRole("planner", ["team"]), makeRole("operator", ["delegation"])],
    { defaultMode: "team", defaultGate: "auto" },
  );

  it("resets role selection from enabledInModes when team or mode changes and allows opting into specialist", () => {
    const { app } = mountWizard({
      theme: mockTheme as never,
      layout: { compact: false } as never,
      workspaceId: "ws-main",
      teams: [toSummary(teamA), toSummary(teamB)],
      initialTeamId: "team-a",
      initialMode: "team",
    });
    try {
      expect(findOne(app.tree, "orch-wizard-role-preset")).toBeDefined();
      expect(findOne(app.tree, "orch-wizard-enabled-role-researcher")).toBeDefined();
      expect(findOne(app.tree, "orch-wizard-enabled-role-engineer")).toBeDefined();
      expect(findOne(app.tree, "orch-wizard-enabled-role-reviewer")).toBeDefined();
      expect(findOne(app.tree, "orch-wizard-role-chip-specialist")).toBeDefined();

      findOne(app.tree, "orch-wizard-role-chip-specialist").props.onPress();
      app.render();
      const specialistChip = findOne(app.tree, "orch-wizard-enabled-role-specialist");
      expect(specialistChip.props.accessibilityState).toEqual(
        expect.objectContaining({ selected: true, checked: true }),
      );

      // Switching modes resets the explicit mask to the new mode's enabledInModes.
      findOne(app.tree, "orch-wizard-tier-delegation").props.onPress();
      app.render();
      expect(findOne(app.tree, "orch-wizard-enabled-role-researcher")).toBeDefined();
      expect(findOne(app.tree, "orch-wizard-enabled-role-engineer")).toBeDefined();
      expect(findAll(app.tree, "orch-wizard-enabled-role-reviewer")).toHaveLength(0);
      expect(findOne(app.tree, "orch-wizard-role-chip-reviewer")).toBeDefined();
      expect(findAll(app.tree, "orch-wizard-enabled-role-specialist")).toHaveLength(0);
      expect(findOne(app.tree, "orch-wizard-role-chip-specialist")).toBeDefined();

      // Switching teams resets mode to the target team's defaultMode (team-b defaults to "team").
      findOne(app.tree, "orch-wizard-team-select").props.onPress();
      app.render();
      findOne(app.tree, "orch-wizard-team-option-team-b").props.onPress();
      app.render();
      expect(findOne(app.tree, "orch-wizard-enabled-role-planner")).toBeDefined();
      expect(findOne(app.tree, "orch-wizard-role-chip-operator")).toBeDefined();
      expect(findAll(app.tree, "orch-wizard-enabled-role-researcher")).toHaveLength(0);

      // Switching to delegation mode resets to team-b's delegation preset.
      findOne(app.tree, "orch-wizard-tier-delegation").props.onPress();
      app.render();
      expect(findOne(app.tree, "orch-wizard-enabled-role-operator")).toBeDefined();
      expect(findOne(app.tree, "orch-wizard-role-chip-planner")).toBeDefined();

      // Switching back to team mode resets to team-b's team preset.
      findOne(app.tree, "orch-wizard-tier-team").props.onPress();
      app.render();
      expect(findOne(app.tree, "orch-wizard-enabled-role-planner")).toBeDefined();
      expect(findOne(app.tree, "orch-wizard-role-chip-operator")).toBeDefined();
    } finally {
      app.dispose();
    }
  });

  it("keeps at least one role enabled and links reviewPolicy capacity to the explicit mask", () => {
    const { app, onLaunch } = mountWizard({
      theme: mockTheme as never,
      layout: { compact: false } as never,
      workspaceId: "ws-main",
      teams: [toSummary(teamA)],
      initialTeamId: "team-a",
      initialMode: "team",
    });
    try {
      // Disable reviewer and engineer, then refuse removing the final researcher.
      findOne(app.tree, "orch-wizard-enabled-role-reviewer").props.onPress();
      app.render();
      expect(findOne(app.tree, "orch-wizard-role-chip-reviewer")).toBeDefined();
      expect(findOne(app.tree, "orch-wizard-launch-btn").props.accessibilityState).toEqual(
        expect.objectContaining({ disabled: true }),
      );
      findOne(app.tree, "orch-wizard-enabled-role-engineer").props.onPress();
      app.render();
      expect(findOne(app.tree, "orch-wizard-enabled-role-researcher")).toBeDefined();
      findOne(app.tree, "orch-wizard-enabled-role-researcher").props.onPress();
      app.render();
      expect(findOne(app.tree, "orch-wizard-role-mask-warning")).toBeDefined();
      expect(textOf(findOne(app.tree, "orch-wizard-role-mask-warning"))).toContain(
        tKey("en", "wizard.atLeastOneRoleRequired"),
      );
      expect(findOne(app.tree, "orch-wizard-enabled-role-researcher")).toBeDefined();
      expect(findOne(app.tree, "orch-wizard-launch-btn").props.accessibilityState).toEqual(
        expect.objectContaining({ disabled: true }),
      );

      // Enabling specialist (enabledInModes: []) restores quorum capacity (maxConcurrency 2 >= 2).
      findOne(app.tree, "orch-wizard-role-chip-specialist").props.onPress();
      app.render();
      expect(findOne(app.tree, "orch-wizard-enabled-role-specialist")).toBeDefined();
      expect(findOne(app.tree, "orch-wizard-launch-btn").props.accessibilityState).toEqual(
        expect.objectContaining({ disabled: false }),
      );
      expect(onLaunch).not.toHaveBeenCalled();
    } finally {
      app.dispose();
    }
  });

  it("passes enabledRoles including specialist through wizard -> orch.captain.create -> binding note -> orch_run(create) backfill", async () => {
    const team = makeTeam(
      "v150-team",
      "v150-team",
      [
        makeRole("researcher"),
        makeRole("engineer", ["delegation", "team", "contract"], { maxConcurrency: 2 }),
        makeRole("reviewer", ["team", "contract"], { maxConcurrency: 2 }),
        makeRole("specialist", [], { maxConcurrency: 2 }),
      ],
      { defaultMode: "team", defaultGate: "auto", reviewPolicy: highRiskReviewPolicy },
    );
    const wizard = mountWizard({
      theme: mockTheme as never,
      layout: { compact: false } as never,
      workspaceId: "ws-main",
      teams: [toSummary(team)],
      initialTeamId: "v150-team",
      initialMode: "team",
    });
    let launchInput: {
      teamId: string;
      mode: string;
      gate?: string;
      enabledRoles?: string[];
      reviewPolicy?: ReviewPolicy;
    };
    try {
      findOne(wizard.app.tree, "orch-wizard-role-chip-specialist").props.onPress();
      wizard.app.render();
      await findOne(wizard.app.tree, "orch-wizard-launch-btn").props.onPress();
      expect(wizard.onLaunch).toHaveBeenCalledTimes(1);
      launchInput = wizard.onLaunch.mock.calls[0]![0] as typeof launchInput;
      expect(launchInput).toEqual(
        expect.objectContaining({
          teamId: "v150-team",
          mode: "team",
          gate: "auto",
          enabledRoles: ["researcher", "engineer", "reviewer", "specialist"],
          reviewPolicy: highRiskReviewPolicy,
        }),
      );
    } finally {
      wizard.app.dispose();
    }

    const repoRoot = await makeTempDir("v150-chain-repo-");
    const mock = createMockServerContext();
    const engine = {
      now: () => 1000,
      deps: {
        driver: {
          listProviders: async () => [
            {
              hostId: "local",
              provider: "antigravity",
              ready: true,
              models: [{ id: "gemini-4-neon" }],
            },
          ],
        },
        worktrees: { repoRoot },
        defaultLanguage: "en",
      },
    };
    registerOrchestratorRpcHandlers(mock.server as never, {
      engine: engine as never,
      loadSavedTeams: async () => [team],
    });
    const createPayloads: Array<Record<string, unknown>> = [];
    const workspace = {
      id: "ws-main",
      workspaceDirectory: repoRoot,
      metadata: null,
      archivingAt: null,
    };
    const workspaceRef = {
      current: () => workspace,
      refresh: async () => workspace,
      agents: {
        create: async (options: Record<string, unknown>) => {
          createPayloads.push(options);
          return { id: "ag-cap-1" };
        },
      },
    };
    const paseo = {
      workspaces: {
        list: async () => ({ entries: [workspace] }),
        ref: (id: string) => (id === "ws-main" ? workspaceRef : null),
      },
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "antigravity",
              enabled: true,
              status: "ready",
              models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
            },
          ],
        }),
      },
      agents: { list: async () => [] },
    };
    const createHandler = mock.handlers.get(orchCaptainCreateRpc.name);
    expect(createHandler).toBeDefined();
    const created = (await createHandler!(
      {
        workspaceId: "ws-main",
        teamName: launchInput.teamId,
        mode: launchInput.mode,
        gate: launchInput.gate,
        enabledRoles: launchInput.enabledRoles,
        reviewPolicy: launchInput.reviewPolicy,
      },
      { paseo },
    )) as Record<string, unknown>;
    expect(created).toEqual(
      expect.objectContaining({
        ok: true,
        agentId: "ag-cap-1",
        workspaceId: "ws-main",
        title: "Conductor L2 · v150-team",
      }),
    );
    expect(createPayloads).toHaveLength(1);
    const payload = createPayloads[0]!;
    expect((payload.labels as Record<string, unknown>).orchestrator).toBe("conductor");
    const metadata = payload.metadata as Record<string, unknown>;
    expect(metadata[CAPTAIN_ENABLED_ROLES_METADATA_KEY]).toEqual(launchInput.enabledRoles);
    expect(metadata["orchestrator.team"]).toBe("v150-team");
    expect(metadata["orchestrator.mode"]).toBe("team");

    const noteEn = buildSessionBindingNote(metadata, "en");
    expect(noteEn).toContain("[Conductor Session Preset Binding]");
    expect(noteEn).toContain(`- enabledRoles: ${JSON.stringify(launchInput.enabledRoles)}`);
    expect(noteEn).toContain(`enabledRoles=${JSON.stringify(launchInput.enabledRoles)}`);
    const noteZh = buildSessionBindingNote(metadata, "zh");
    expect(noteZh).toContain("[Conductor 指挥 · 会话预设绑定]");
    expect(noteZh).toContain(`- 启用角色 (enabledRoles): ${JSON.stringify(launchInput.enabledRoles)}`);

    const router = {
      callCaptainTool: vi.fn(async (name: string, input: unknown) => ({
        text: `called ${name}`,
        input,
      })),
      callMemberTool: vi.fn(async () => ({ text: "member" })),
    };
    const tools = createCaptainAgentTools(router as never);
    const orchRun = tools.find((tool) => tool.name === "orch_run");
    expect(orchRun).toBeDefined();
    const toolContext = {
      agent: { id: "ag-cap-1", workspaceId: "ws-main", metadata },
    } as never;
    await orchRun!.execute(
      { action: "create", teamName: "v150-team", mode: "team", gate: "auto" },
      toolContext,
    );
    expect(router.callCaptainTool).toHaveBeenCalledTimes(1);
    const [calledName, calledInput, calledRef] = router.callCaptainTool.mock.calls[0]!;
    expect(calledName).toBe("orch_run");
    expect(calledInput).toEqual(
      expect.objectContaining({
        action: "create",
        enabledRoles: launchInput.enabledRoles,
      }),
    );
    expect(calledRef).toEqual({
      hostId: "local",
      workspaceId: "ws-main",
      agentId: "ag-cap-1",
    });

    // Explicit input overrides metadata backfill.
    router.callCaptainTool.mockClear();
    await orchRun!.execute(
      {
        action: "create",
        teamName: "v150-team",
        mode: "team",
        gate: "auto",
        enabledRoles: ["reviewer"],
      },
      toolContext,
    );
    expect(router.callCaptainTool.mock.calls[0]![1]).toEqual(
      expect.objectContaining({ enabledRoles: ["reviewer"] }),
    );

    // Non-create actions are not rewritten.
    router.callCaptainTool.mockClear();
    await orchRun!.execute({ action: "list" }, toolContext);
    expect(router.callCaptainTool.mock.calls[0]![1]).toEqual({ action: "list" });
  });

  it("normalizes binding-note enabledRoles, dedups entries, and returns null when empty", () => {
    expect(buildSessionBindingNote({}, "en")).toBeNull();
    const note = buildSessionBindingNote(
      {
        "orchestrator.team": "v150-team",
        "orchestrator.mode": "team",
        [CAPTAIN_ENABLED_ROLES_METADATA_KEY]: [
          " researcher ",
          "specialist",
          "researcher",
          "",
          42,
        ],
      },
      "en",
    );
    expect(note).toContain(`- enabledRoles: ${JSON.stringify(["researcher", "specialist"])}`);
    expect(note).toContain("Conductor");
  });
});

describe("v1.5.0 TeamsScreen single-team reset and skills", () => {
  it("resets only the selected team while preserving other teams, id/name, selection, and EN/ZH confirm copy", async () => {
    vi.useFakeTimers();
    const fixture = createThreeTeamsFixture();
    setTeamsResponse(fixture, "rev-1");
    const save = defaultSaveHandler();
    const app = mountTeamsScreen();
    try {
      findOne(app.tree, "teams-team-option-hybrid-team").props.onPress();
      app.render();
      expect(
        findOne(app.tree, "teams-team-option-hybrid-team").props.accessibilityState,
      ).toEqual(expect.objectContaining({ selected: true }));

      openResetModal(app);
      const modalTitleEn = collectElements(
        app.tree,
        (el) => typeof el.type === "object" && String(el.type) === "Modal",
      );
      expect(modalTitleEn).toHaveLength(1);
      expect(modalTitleEn[0]!.props.title).toBe(tKey("en", "teamWorkbench.resetConfirmTitle"));
      expect(textOf(findOne(app.tree, "orch-confirm-modal"))).toContain(
        tKey("en", "teamWorkbench.resetConfirmMessage", { name: "Hybrid Team" }),
      );
      expect(textOf(findOne(app.tree, "orch-confirm-modal-confirm"))).toContain(
        tKey("en", "teamWorkbench.resetConfirmBtn"),
      );
      findOne(app.tree, "orch-confirm-modal-cancel").props.onPress();
      app.render();
      expect(findAll(app.tree, "orch-confirm-modal")).toHaveLength(0);
      expect(findOne(app.tree, "teams-team-option-hybrid-team")).toBeDefined();

      // Chinese confirmation copy.
      mockLocale = "zh";
      app.render();
      openResetModal(app);
      const modalTitleZh = collectElements(
        app.tree,
        (el) => typeof el.type === "object" && String(el.type) === "Modal",
      );
      expect(modalTitleZh[0]!.props.title).toBe(tKey("zh", "teamWorkbench.resetConfirmTitle"));
      expect(textOf(findOne(app.tree, "orch-confirm-modal"))).toContain(
        tKey("zh", "teamWorkbench.resetConfirmMessage", { name: "Hybrid Team" }),
      );
      expect(textOf(findOne(app.tree, "orch-confirm-modal-confirm"))).toContain(
        tKey("zh", "teamWorkbench.resetConfirmBtn"),
      );
      findOne(app.tree, "orch-confirm-modal-cancel").props.onPress();
      app.render();
      expect(findAll(app.tree, "orch-confirm-modal")).toHaveLength(0);

      // Confirm under English locale and verify only the selected index changed.
      mockLocale = "en";
      app.render();
      openResetModal(app);
      findOne(app.tree, "orch-confirm-modal-confirm").props.onPress();
      app.render();
      await vi.advanceTimersByTimeAsync(460);
      await flushPromises();
      expect(save).toHaveBeenCalled();
      const lastInput = save.mock.calls[save.mock.calls.length - 1]![0] as {
        teams: TeamTopology[];
      };
      expect(lastInput.teams).toHaveLength(3);
      const expectedHybrid = resetTeamInListToStandard([fixture[1]!], 0)[0]!;
      expect(expectedHybrid.id).toBe("hybrid-team");
      expect(expectedHybrid.name).toBe("Hybrid Team");
      expect(expectedHybrid.roles).toEqual(
        structuredClone(DEFAULT_STANDARD_TEAM).roles,
      );
      expect(lastInput.teams[0]).toEqual(fixture[0]);
      expect(lastInput.teams[1]).toEqual(expectedHybrid);
      expect(lastInput.teams[2]).toEqual(fixture[2]);
      const hybridOption = findOne(app.tree, "teams-team-option-hybrid-team");
      expect(hybridOption).toBeDefined();
      expect(hybridOption.props.accessibilityState).toEqual(
        expect.objectContaining({ selected: true }),
      );
      expect(findAll(app.tree, "teams-team-option-standard-team")).toHaveLength(1);
      expect(findAll(app.tree, "teams-team-option-hybrid-team")).toHaveLength(1);
      expect(findAll(app.tree, "teams-team-option-exp-team")).toHaveLength(1);
    } finally {
      app.dispose();
    }
  });

  it("renders discovered skills as multi-select chips, marks missing skill IDs, and removes them without blocking autosave", async () => {
    vi.useFakeTimers();
    const skillTeam = createSkillTeamFixture();
    setTeamsResponse([skillTeam], "rev-1");
    setSkillsResponse([
      {
        id: "skill-a",
        name: "Skill A",
        description: "Repo skill",
        scope: "repo",
        files: ["a.md"],
      },
      {
        id: "skill-b",
        name: "Skill B",
        description: "Global skill",
        scope: "global",
        files: [],
      },
    ]);
    const save = defaultSaveHandler();
    const app = mountTeamsScreen();
    try {
      expect(findOne(app.tree, "teams-role-skills-section")).toBeDefined();
      expect(findOne(app.tree, "teams-role-skill-skill-a")).toBeDefined();
      expect(findOne(app.tree, "teams-role-skill-skill-b")).toBeDefined();
      expect(
        findOne(app.tree, "teams-role-skill-skill-b").props.accessibilityState,
      ).toEqual(expect.objectContaining({ checked: true }));
      expect(
        findOne(app.tree, "teams-role-skill-skill-a").props.accessibilityState,
      ).toEqual(expect.objectContaining({ checked: false }));
      expect(findOne(app.tree, "teams-role-skills-missing")).toBeDefined();
      const missingButton = findOne(app.tree, "teams-role-skill-missing-missing-skill");
      expect(textOf(missingButton)).toContain("missing-skill");
      expect(textOf(missingButton)).toContain(tKey("en", "teamWorkbench.skillsMissingBadge"));
      expect(textOf(missingButton)).toContain("×");

      // Selecting a discovered skill persists through debounced autosave even while
      // the missing skill marker remains present.
      findOne(app.tree, "teams-role-skill-skill-a").props.onPress();
      app.render();
      expect(
        findOne(app.tree, "teams-role-skill-skill-a").props.accessibilityState,
      ).toEqual(expect.objectContaining({ checked: true }));
      expect(findOne(app.tree, "teams-role-skill-missing-missing-skill")).toBeDefined();
      await vi.advanceTimersByTimeAsync(460);
      await flushPromises();
      expect(save).toHaveBeenCalled();
      const firstInput = save.mock.calls[0]![0] as {
        teams: TeamTopology[];
      };
      const firstSkills = firstInput.teams[0]!.roles[0]!.enabledSkills ?? [];
      expect(firstSkills).toEqual(
        expect.arrayContaining(["skill-b", "missing-skill", "skill-a"]),
      );

      // Removing the missing skill marker does not block the next autosave.
      save.mockClear();
      findOne(app.tree, "teams-role-skill-missing-missing-skill").props.onPress();
      app.render();
      expect(findAll(app.tree, "teams-role-skill-missing-missing-skill")).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(460);
      await flushPromises();
      expect(save).toHaveBeenCalled();
      const secondInput = save.mock.calls[save.mock.calls.length - 1]![0] as {
        teams: TeamTopology[];
      };
      expect(secondInput.teams[0]!.roles[0]!.enabledSkills).toEqual([
        "skill-b",
        "skill-a",
      ]);
    } finally {
      app.dispose();
    }
  });
});

describe("v1.5.0 Conductor terminology and compatibility", () => {
  it("formats Conductor L1/L2/L3 titles with multi-instance numbering and dedups legacy Captain titles", () => {
    expect(
      formatCaptainSessionTitle({ teamName: "core-dev", mode: "delegation" }),
    ).toBe("Conductor L1 · core-dev");
    expect(
      formatCaptainSessionTitle({ teamName: "core-dev", mode: "team" }),
    ).toBe("Conductor L2 · core-dev");
    expect(
      formatCaptainSessionTitle({ teamName: "core-dev", mode: "contract" }),
    ).toBe("Conductor L3 · core-dev");
    expect(formatCaptainSessionTitle({ mode: "team" })).toBe("Conductor L2");

    const legacyOne = [
      {
        title: "Captain L2 · core-dev",
        status: "idle",
        metadata: {},
        workspaceId: "ws-main",
      },
    ];
    expect(
      formatCaptainSessionTitle({
        teamName: "core-dev",
        mode: "team",
        workspaceId: "ws-main",
        existingAgents: legacyOne,
      }),
    ).toBe("Conductor L2 #2 · core-dev");

    const legacyTwo = [
      ...legacyOne,
      {
        title: "Captain L2 #2 · core-dev",
        status: "idle",
        metadata: {},
        workspaceId: "ws-main",
      },
    ];
    expect(
      formatCaptainSessionTitle({
        teamName: "core-dev",
        mode: "team",
        workspaceId: "ws-main",
        existingAgents: legacyTwo,
      }),
    ).toBe("Conductor L2 #3 · core-dev");

    expect(
      formatCaptainSessionTitle({
        teamName: "core-dev",
        mode: "team",
        workspaceId: "ws-main",
        existingAgents: [
          {
            title: "Conductor L2 · core-dev",
            status: "idle",
            metadata: {},
            workspaceId: "ws-main",
          },
        ],
      }),
    ).toBe("Conductor L2 #2 · core-dev");

    // Closed / archived / other-workspace agents do not consume the same-team title slot.
    expect(
      formatCaptainSessionTitle({
        teamName: "core-dev",
        mode: "team",
        workspaceId: "ws-main",
        existingAgents: [
          {
            title: "Captain L2 · core-dev",
            status: "closed",
            metadata: {},
            workspaceId: "ws-main",
          },
          {
            title: "Captain L2 · core-dev",
            status: "idle",
            metadata: {},
            workspaceId: "ws-other",
          },
        ],
      }),
    ).toBe("Conductor L2 · core-dev");
  });

  it("classifies conductor, captain, and lead labels identically for captain hooks", async () => {
    const mock = createMockServerContext();
    const router = {
      callCaptainTool: vi.fn(),
      callMemberTool: vi.fn(),
    };
    const engine = {
      now: () => 0,
      logger: undefined,
      deps: { defaultLanguage: "en" },
      getRun: async () => null,
      handleHostEvent: async () => undefined,
    };
    const hooksHandle = registerOrchestratorHooks(mock.server as never, {
      engine: engine as never,
      router: router as never,
      now: () => 0,
      defaultLanguage: "en",
    });
    const openHook = mock.hooks.get("agent.open.before")![0]!;
    const makeRequest = (agentId: string, kind: string | undefined) => ({
      request: {
        agentId,
        workspaceId: "ws-main",
        provider: "openai",
        cwd: "/tmp",
        reason: "initial",
        purpose: "chat",
        title: `Session ${agentId}`,
        labels: kind ? { orchestrator: kind } : {},
        metadata: {},
        capabilities: {
          appendSystemPrompt: false,
          tools: true,
          mcpServers: false,
          disabledTools: [],
        },
        tools: [],
        env: {},
        mcpServers: {},
      },
    });
    try {
      for (const kind of ["conductor", "captain", "lead"]) {
        const response = (await openHook(makeRequest(`ag-${kind}`, kind), {
          paseo: undefined,
        })) as { tools: Array<{ name: string }> };
        expect(response.tools.map((tool) => tool.name)).toEqual([
          ...CAPTAIN_TOOL_NAMES,
        ]);
        expect(hooksHandle.getTrackedAgentRefs().has(`ag-${kind}`)).toBe(true);
      }

      const metadataOnly = (await openHook(
        {
          request: {
            ...makeRequest("ag-meta-legacy", undefined).request,
            metadata: { "orchestrator.captain": true },
          },
        },
        { paseo: undefined },
      )) as { tools: Array<{ name: string }> };
      expect(metadataOnly.tools.map((tool) => tool.name)).toEqual([
        ...CAPTAIN_TOOL_NAMES,
      ]);
      expect(hooksHandle.getTrackedAgentRefs().has("ag-meta-legacy")).toBe(true);

      const unknown = await openHook(makeRequest("ag-unknown", "observer"), {
        paseo: undefined,
      });
      expect(unknown).toBeUndefined();
      expect(hooksHandle.getTrackedAgentRefs().has("ag-unknown")).toBe(false);
    } finally {
      hooksHandle.dispose();
    }
  });
});

describe("v1.5.0 plugin boot migration fault isolation", () => {
  it("keeps plugin startup alive when legacy directory migration reports errors", async () => {
    const tmp = await makeTempDir("v150-boot-migration-");
    const repoRoot = path.join(tmp, "repo");
    await fs.mkdir(path.join(repoRoot, ".orchestrator", "teams"), {
      recursive: true,
    });
    // A regular file where the canonical `<repo>/.baton` directory belongs
    // makes the per-item relocate step fail; migration must collect the error
    // and still let the plugin register handlers and start.
    await fs.writeFile(path.join(repoRoot, ".baton"), "not a directory", "utf8");
    process.env.HOME = tmp;
    process.env.BATON_CONFIG_DIR = path.join(tmp, "baton-config");
    delete process.env.ORCH_CONFIG_DIR;
    delete process.env.ORCH_RUNS_DIR;
    delete process.env.XDG_DATA_HOME;
    process.env.ORCH_REPO_ROOT = repoRoot;
    process.env.ORCH_LOG_DIR = path.join(tmp, "logs");
    process.env.ORCH_LOG_LEVEL = "debug";

    const mock = createMockServerContext();
    let cleanup: (() => void) | undefined;
    expect(() => {
      cleanup = contributeServer(mock.server as never) as () => void;
    }).not.toThrow();
    expect(typeof cleanup).toBe("function");
    expect(mock.handlers.has(orchSkillsListRpc.name)).toBe(true);
    expect(mock.handlers.has(orchCaptainCreateRpc.name)).toBe(true);
    expect([...mock.settings.keys()].sort()).toEqual(["mcp", "teams"]);
    expect(mock.hooks.has("agent.open.before")).toBe(true);

    const logPath = path.join(tmp, "logs", "orchestrator.log.jsonl");
    const log = await pollLogForText(
      logPath,
      "Legacy directory migration reported errors",
      2000,
    );
    expect(log).toContain("Legacy directory migration reported errors");
    expect(log).toContain("legacy_dir_migration_failed");
    expect(log).toContain("\"ok\":false");

    expect(() => cleanup?.()).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
});

describe("v1.6.0 Spec v2 server regressions", () => {
  it("orch.teams.save generates unique team-<8hex> ids for omitted/empty ids, rejects blank names, preserves id across rename, keeps rolePrompt '', and migrates legacy role skillMaskEnabled", async () => {
    const researcherRole = makeRole("researcher", ["delegation", "team", "contract"], {
      rolePrompt: "",
    });
    const legacyReviewerRole = {
      ...makeRole("reviewer", ["team", "contract"], { maxConcurrency: 2 }),
      skillMaskEnabled: false,
      enabledSkills: ["alpha"],
    };
    const omittedIdTeamRaw = makeTeam(
      "placeholder-id",
      "New Opaque Team",
      [researcherRole, legacyReviewerRole as unknown as TeamRole],
      { captainSkills: { delegation: ["*"], team: ["repo-a"], contract: ["repo-a"] } },
    );
    const { id: _omittedId, ...omittedTeam } = omittedIdTeamRaw;
    const seedTeam = makeTeam(
      "stable-team",
      "Stable Team",
      [makeRole("researcher", ["team", "contract"])],
      { defaultMode: "team", defaultGate: "auto" },
    );

    const mock = createMockServerContext();
    const engine = {
      now: () => 1000,
      deps: {
        driver: { listProviders: async () => [] },
        worktrees: { repoRoot: "/tmp/ws-v2-test" },
        defaultLanguage: "en",
      },
    };
    registerOrchestratorRpcHandlers(mock.server as never, {
      engine: engine as never,
      loadSavedTeams: async () => [seedTeam],
    });
    const saveHandler = mock.handlers.get(orchTeamsSaveRpc.name);
    expect(saveHandler).toBeDefined();

    // 1) Omitted id -> generated authoritative id, rolePrompt '' retained, legacy legacy mask migrated, captainSkills kept.
    const first = (await saveHandler!(
      { teams: [omittedTeam, seedTeam] },
      { paseo: undefined },
    )) as {
      ok: boolean;
      id: string;
      team: TeamTopology;
      teams: TeamTopology[];
      saved: boolean;
      revision: string;
    };
    expect(first.ok).toBe(true);
    expect(first.saved).toBe(true);
    expect(first.id).toMatch(/^team-[0-9a-f]{8}$/);
    expect(first.team.id).toBe(first.id);
    expect(first.team.name).toBe("New Opaque Team");
    const firstNewTeam = first.teams.find((team) => team.name === "New Opaque Team");
    expect(firstNewTeam?.id).toBe(first.id);
    const savedResearcher = firstNewTeam!.roles.find((role) => role.id === "researcher")!;
    expect(savedResearcher.rolePrompt).toBe("");
    expect(savedResearcher).not.toHaveProperty("skillMaskEnabled");
    const savedReviewer = firstNewTeam!.roles.find((role) => role.id === "reviewer")!;
    expect(savedReviewer.enabledSkills).toEqual(["*"]);
    expect(savedReviewer).not.toHaveProperty("skillMaskEnabled");
    expect(firstNewTeam!.captainSkills).toEqual({
      delegation: ["*"],
      team: ["repo-a"],
      contract: ["repo-a"],
    });
    const firstSeed = first.teams.find((team) => team.id === "stable-team")!;
    expect(firstSeed.name).toBe("Stable Team");

    // 2) Empty id "" -> second distinct generated id; renaming the existing team keeps its immutable id.
    const { id: _emptyId, ...secondOmittedTeam } = makeTeam(
      "placeholder-2",
      "Second Opaque Team",
      [makeRole("planner", ["delegation"])],
    );
    const second = (await saveHandler!(
      {
        teams: [
          { ...firstSeed, name: "Stable Renamed" },
          { ...secondOmittedTeam, id: "" },
        ],
      },
      { paseo: undefined },
    )) as typeof first;
    expect(second.ok).toBe(true);
    expect(second.id).toMatch(/^team-[0-9a-f]{8}$/);
    expect(second.id).not.toBe(first.id);
    expect(second.team.name).toBe("Second Opaque Team");
    const renamedSeed = second.teams.find((team) => team.id === "stable-team");
    expect(renamedSeed?.name).toBe("Stable Renamed");
    expect(renamedSeed?.id).toBe("stable-team");
    expect(second.teams.find((team) => team.name === "Second Opaque Team")?.id).toBe(
      second.id,
    );

    // 3) Blank names are rejected without saving.
    for (const blankName of ["", "   ", "\t\n"]) {
      await expect(
        Promise.resolve().then(() =>
          saveHandler!(
            { teams: [{ ...renamedSeed!, name: blankName }] },
            { paseo: undefined },
          ),
        ),
      ).rejects.toMatchObject({ code: "ERR_CONTRACT_VIOLATION" });
    }
  });

  it("orch.workspace-team.read/save persists, merges and clears workspaceRoleSkillOverrides per workspaceId+teamId, and orch.captain.create passes/persists effective workspaceRoleSkills into Captain metadata", async () => {
    const repoRoot = await makeTempDir("v160-workspace-skills-");
    const renamedTeam = makeTeam(
      "stable-team",
      "Stable Renamed",
      [makeRole("researcher", ["team", "contract"])],
      { defaultMode: "team", defaultGate: "auto" },
    );
    const mock = createMockServerContext();
    const engine = {
      now: () => 1000,
      deps: {
        driver: {
          listProviders: async () => [
            {
              hostId: "local",
              provider: "antigravity",
              ready: true,
              models: [{ id: "gemini-4-neon" }],
            },
          ],
        },
        worktrees: { repoRoot },
        defaultLanguage: "en",
      },
    };
    registerOrchestratorRpcHandlers(mock.server as never, {
      engine: engine as never,
      loadSavedTeams: async () => [renamedTeam],
    });

    const metadata: Record<string, unknown> = {};
    const createPayloads: Array<Record<string, unknown>> = [];
    const workspace = {
      id: "ws-v2-skills",
      workspaceDirectory: repoRoot,
      metadata,
      archivingAt: null,
    };
    const workspaceRef = {
      current: () => workspace,
      refresh: async () => workspace,
      setMetadata: async (patch: Record<string, unknown>) => {
        for (const [key, value] of Object.entries(patch)) metadata[key] = value;
      },
      agents: {
        create: async (options: Record<string, unknown>) => {
          createPayloads.push(options);
          return { id: "ag-v2-captain" };
        },
      },
    };
    const paseo = {
      workspaces: {
        list: async () => ({ entries: [workspace] }),
        ref: (id: string) => (id === "ws-v2-skills" ? workspaceRef : null),
      },
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "antigravity",
              enabled: true,
              status: "ready",
              models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
            },
          ],
        }),
      },
      agents: { list: async () => [] },
    };

    const readHandler = mock.handlers.get(orchWorkspaceTeamReadRpc.name)!;
    const saveHandler = mock.handlers.get(orchWorkspaceTeamSaveRpc.name)!;
    const captainHandler = mock.handlers.get(orchCaptainCreateRpc.name)!;

    // 1) Initial read has no overrides key; save seeds overrides for two team ids.
    const initialRead = (await readHandler(
      { workspaceId: "ws-v2-skills" },
      { paseo },
    )) as Record<string, unknown>;
    expect(initialRead.workspaceId).toBe("ws-v2-skills");
    expect(initialRead).not.toHaveProperty("workspaceRoleSkillOverrides");

    const firstSave = (await saveHandler(
      {
        workspaceId: "ws-v2-skills",
        config: null,
        workspaceRoleSkillOverrides: {
          "stable-team": { researcher: ["repo-a"], captain: ["repo-b"] },
          "team-2": { engineer: ["repo-c"] },
        },
      },
      { paseo },
    )) as Record<string, unknown>;
    const expectedFirst = {
      "stable-team": { researcher: ["repo-a"], captain: ["repo-b"] },
      "team-2": { engineer: ["repo-c"] },
    };
    expect(firstSave.saved).toBe(true);
    expect(firstSave.workspaceRoleSkillOverrides).toEqual(expectedFirst);
    expect(metadata[WORKSPACE_ROLE_SKILL_OVERRIDES_METADATA_KEY]).toEqual(expectedFirst);

    const firstRead = (await readHandler(
      { workspaceId: "ws-v2-skills" },
      { paseo },
    )) as Record<string, unknown>;
    expect(firstRead.workspaceRoleSkillOverrides).toEqual(expectedFirst);

    // 2) Incremental merge adds team-3 while preserving existing team ids; "*" absorbs the list.
    const secondSave = (await saveHandler(
      {
        workspaceId: "ws-v2-skills",
        config: null,
        workspaceRoleSkillOverrides: {
          "team-3": { reviewer: ["*", "repo-d"] },
        },
      },
      { paseo },
    )) as Record<string, unknown>;
    const expectedSecond = {
      "stable-team": { researcher: ["repo-a"], captain: ["repo-b"] },
      "team-2": { engineer: ["repo-c"] },
      "team-3": { reviewer: ["*"] },
    };
    expect(secondSave.workspaceRoleSkillOverrides).toEqual(expectedSecond);
    expect(metadata[WORKSPACE_ROLE_SKILL_OVERRIDES_METADATA_KEY]).toEqual(expectedSecond);

    // 3) Empty role map clears only that teamId's entry; others remain.
    const thirdSave = (await saveHandler(
      {
        workspaceId: "ws-v2-skills",
        config: null,
        workspaceRoleSkillOverrides: { "team-2": {} },
      },
      { paseo },
    )) as Record<string, unknown>;
    const expectedThird = {
      "stable-team": { researcher: ["repo-a"], captain: ["repo-b"] },
      "team-3": { reviewer: ["*"] },
    };
    expect(thirdSave.workspaceRoleSkillOverrides).toEqual(expectedThird);
    expect(metadata[WORKSPACE_ROLE_SKILL_OVERRIDES_METADATA_KEY]).toEqual(expectedThird);

    // 4) Empty override map clears all entries and writes authoritative metadata null.
    const clearedSave = (await saveHandler(
      {
        workspaceId: "ws-v2-skills",
        config: null,
        workspaceRoleSkillOverrides: {},
      },
      { paseo },
    )) as Record<string, unknown>;
    expect(clearedSave.workspaceRoleSkillOverrides).toEqual({});
    expect(metadata[WORKSPACE_ROLE_SKILL_OVERRIDES_METADATA_KEY]).toBeNull();
    const clearedRead = (await readHandler(
      { workspaceId: "ws-v2-skills" },
      { paseo },
    )) as Record<string, unknown>;
    expect(clearedRead.workspaceRoleSkillOverrides).toEqual({});

    // 5) Captain creation reads the persisted override keyed by the renamed team's stable id.
    const persisted = (
      (await saveHandler(
        {
          workspaceId: "ws-v2-skills",
          config: null,
          workspaceRoleSkillOverrides: {
            "stable-team": { researcher: ["repo-a"], captain: ["repo-b"] },
          },
        },
        { paseo },
      )) as Record<string, unknown>
    ).workspaceRoleSkillOverrides;
    expect(persisted).toEqual({
      "stable-team": { researcher: ["repo-a"], captain: ["repo-b"] },
    });

    const createdFromWorkspaceOverride = (await captainHandler(
      {
        workspaceId: "ws-v2-skills",
        teamName: "stable-team",
        mode: "team",
        gate: "auto",
        provider: "antigravity",
        model: "gemini-4-neon",
      },
      { paseo },
    )) as Record<string, unknown>;
    expect(createdFromWorkspaceOverride).toEqual(
      expect.objectContaining({
        ok: true,
        agentId: "ag-v2-captain",
        workspaceId: "ws-v2-skills",
        title: "Conductor L2 · Stable Renamed",
      }),
    );
    expect(createPayloads).toHaveLength(1);
    const firstPayload = createPayloads[0]!;
    const firstMetadata = firstPayload.metadata as Record<string, unknown>;
    expect(firstMetadata[WORKSPACE_ROLE_SKILL_OVERRIDES_METADATA_KEY]).toEqual({
      researcher: ["repo-a"],
      captain: ["repo-b"],
    });
    expect(firstMetadata["orchestrator.team"]).toBe("Stable Renamed");
    expect(firstMetadata["orchestrator.teamId"]).toBe("stable-team");
    expect((firstPayload.labels as Record<string, unknown>)["orchestrator.team"]).toBe(
      "Stable Renamed",
    );

    // 6) Explicit launch workspaceRoleSkills wins over the workspace override for that teamId.
    const createdWithExplicit = (await captainHandler(
      {
        workspaceId: "ws-v2-skills",
        teamName: "Stable Renamed",
        mode: "contract",
        gate: "auto",
        provider: "antigravity",
        model: "gemini-4-neon",
        workspaceRoleSkills: { captain: ["repo-explicit"] },
      },
      { paseo },
    )) as Record<string, unknown>;
    expect(createdWithExplicit.ok).toBe(true);
    const secondPayload = createPayloads[1]!;
    const secondMetadata = secondPayload.metadata as Record<string, unknown>;
    expect(secondMetadata[WORKSPACE_ROLE_SKILL_OVERRIDES_METADATA_KEY]).toEqual({
      captain: ["repo-explicit"],
    });
    expect(secondMetadata["orchestrator.team"]).toBe("Stable Renamed");
    expect(secondMetadata["orchestrator.teamId"]).toBe("stable-team");
  });
});

describe("v1.6.0 Spec v2 UI regressions", () => {
  it("TeamsScreen hides team.id, shows team.name only, exposes a single team skill mask toggle, and supports wildcard plus scope markers for roles and Captain L1/L2/L3", async () => {
    vi.useFakeTimers();
    const defaultResearcherPrompt = getDefaultRolePrompt("researcher")!;
    const team = makeTeam(
      "team-7f3a91bc",
      "Visible Name",
      [
        makeRole("researcher", ["delegation", "team", "contract"], {
          rolePrompt: defaultResearcherPrompt,
          enabledSkills: ["skill-b"],
        }),
        makeRole("notes", ["team"], { rolePrompt: "Notes custom" }),
      ],
      {
        skillMaskEnabled: true,
        captainSkills: {
          delegation: ["*"],
          team: ["skill-a"],
          contract: ["skill-c"],
        },
      },
    );
    setTeamsResponse([team], "rev-1");
    setSkillsResponse([
      {
        id: "skill-a",
        name: "Skill A",
        description: "Repo skill",
        scope: "repo",
        files: ["SKILL.md"],
      },
      {
        id: "skill-b",
        name: "Skill B",
        description: "Global skill",
        scope: "global",
        files: [],
      },
      {
        id: "skill-c",
        name: "Skill C",
        description: "Bundled skill",
        scope: "bundled",
        files: [],
      },
    ]);
    const save = defaultSaveHandler();
    const app = mountTeamsScreen();
    try {
      // Team id is hidden from every rendered input and text node; only the display name surfaces.
      expect(findAll(app.tree, "teams-team-id-input")).toHaveLength(0);
      expect(findAll(app.tree, "teams-team-id-display")).toHaveLength(0);
      expect(findAll(app.tree, "teams-team-name-input")).toHaveLength(0);
      expect(textOf(app.tree)).not.toContain("team-7f3a91bc");
      expect(findOne(app.tree, "teams-team-option-team-7f3a91bc")).toBeDefined();
      expect(textOf(findOne(app.tree, "teams-team-option-team-7f3a91bc"))).toContain(
        "Visible Name",
      );

      // Role view: [*] quick toggle plus per-skill scope markers.
      expect(findOne(app.tree, "teams-role-skills-section")).toBeDefined();
      const roleWildcard = findOne(app.tree, "teams-role-skill-wildcard");
      expect(roleWildcard.props.accessibilityState).toMatchObject({ checked: false });
      expect(textOf(roleWildcard)).toContain(
        tKey("en", "teamWorkbench.skillsWildcardLabel"),
      );
      expect(
        findOne(app.tree, "teams-role-skill-skill-b").props.accessibilityState,
      ).toMatchObject({ checked: true });
      expect(textOf(findOne(app.tree, "teams-role-skill-scope-skill-a"))).toBe(
        tKey("en", "teamWorkbench.skillsScopeRepo"),
      );
      expect(textOf(findOne(app.tree, "teams-role-skill-scope-skill-b"))).toBe(
        tKey("en", "teamWorkbench.skillsScopeGlobal"),
      );
      expect(textOf(findOne(app.tree, "teams-role-skill-scope-skill-c"))).toBe(
        tKey("en", "teamWorkbench.skillsScopeBundled"),
      );
      findOne(app.tree, "teams-role-skill-wildcard").props.onPress();
      app.render();
      expect(
        findOne(app.tree, "teams-role-skill-wildcard").props.accessibilityState,
      ).toMatchObject({ checked: true });
      expect(textOf(findOne(app.tree, "teams-role-skill-wildcard"))).toContain(
        "✓",
      );
      for (const skillId of ["skill-a", "skill-b", "skill-c"]) {
        expect(
          findOne(app.tree, `teams-role-skill-${skillId}`).props
            .accessibilityState,
        ).toMatchObject({ checked: true });
      }
      findOne(app.tree, "teams-role-skill-wildcard").props.onPress();
      app.render();
      expect(
        findOne(app.tree, "teams-role-skill-wildcard").props.accessibilityState,
      ).toMatchObject({ checked: false });
      expect(
        findOne(app.tree, "teams-role-skill-skill-b").props.accessibilityState,
      ).toMatchObject({ checked: false });

      // Team defaults page: team name only (no id field), single master mask switch, no role mask switches.
      findOne(app.tree, "teams-team-defaults-entry").props.onPress();
      app.render();
      expect(findOne(app.tree, "teams-team-config-page")).toBeDefined();
      expect(findAll(app.tree, "teams-team-id-input")).toHaveLength(0);
      expect(findAll(app.tree, "teams-team-id-display")).toHaveLength(0);
      expect(textOf(app.tree)).not.toContain("team-7f3a91bc");
      expect(findOne(app.tree, "teams-team-name-input").props.value).toBe(
        "Visible Name",
      );
      findOne(app.tree, "teams-team-name-input").props.onChangeText(
        "Renamed Visible",
      );
      app.render();
      expect(textOf(findOne(app.tree, "teams-team-option-team-7f3a91bc"))).toContain(
        "Renamed Visible",
      );
      expect(textOf(app.tree)).not.toContain("team-7f3a91bc");

      expect(findAll(app.tree, "teams-skill-mask-toggle")).toHaveLength(1);
      for (const removedId of [
        "teams-role-skill-mask-toggle",
        "teams-role-mask-toggle",
        "teams-skill-mask-toggle-inherit",
        "teams-skill-mask-toggle-on",
        "teams-skill-mask-toggle-off",
      ]) {
        expect(findAll(app.tree, removedId)).toHaveLength(0);
      }
      expect(
        findOne(app.tree, "teams-skill-mask-toggle").props.accessibilityState,
      ).toMatchObject({ checked: true });
      expect(textOf(findOne(app.tree, "teams-skill-mask-toggle-state"))).toBe(
        tKey("en", "teamWorkbench.skillMaskToggleOn"),
      );
      findOne(app.tree, "teams-skill-mask-toggle").props.onPress();
      app.render();
      expect(
        findOne(app.tree, "teams-skill-mask-toggle").props.accessibilityState,
      ).toMatchObject({ checked: false });
      expect(textOf(findOne(app.tree, "teams-skill-mask-toggle-state"))).toBe(
        tKey("en", "teamWorkbench.skillMaskToggleOff"),
      );
      expect(findAll(app.tree, "teams-role-mask-toggle")).toHaveLength(0);
      findOne(app.tree, "teams-skill-mask-toggle").props.onPress();
      app.render();
      expect(
        findOne(app.tree, "teams-skill-mask-toggle").props.accessibilityState,
      ).toMatchObject({ checked: true });

      // Captain L1/L2/L3 rows: wildcard, per-skill checkboxes, and source scopes.
      expect(findOne(app.tree, "teams-captain-skills-section")).toBeDefined();
      for (const mode of ["delegation", "team", "contract"]) {
        expect(
          findOne(app.tree, `teams-captain-skills-row-${mode}`),
        ).toBeDefined();
      }
      const delegationWildcard = findOne(
        app.tree,
        "teams-captain-skill-wildcard-delegation",
      );
      expect(delegationWildcard.props.accessibilityState).toMatchObject({ checked: true });
      expect(textOf(delegationWildcard)).toContain(
        tKey("en", "teamWorkbench.skillsWildcardLabel"),
      );
      expect(
        findOne(app.tree, "teams-captain-skill-wildcard-team").props
          .accessibilityState,
      ).toMatchObject({ checked: false });
      expect(
        findOne(app.tree, "teams-captain-skill-team-skill-a").props
          .accessibilityState,
      ).toMatchObject({ checked: true });
      expect(
        textOf(findOne(app.tree, "teams-captain-skill-scope-team-skill-a")),
      ).toBe(tKey("en", "teamWorkbench.skillsScopeRepo"));
      expect(
        findOne(app.tree, "teams-captain-skill-team-skill-b").props
          .accessibilityState,
      ).toMatchObject({ checked: false });
      expect(
        textOf(findOne(app.tree, "teams-captain-skill-scope-team-skill-b")),
      ).toBe(tKey("en", "teamWorkbench.skillsScopeGlobal"));
      expect(
        findOne(app.tree, "teams-captain-skill-contract-skill-c").props
          .accessibilityState,
      ).toMatchObject({ checked: true });
      expect(
        textOf(findOne(app.tree, "teams-captain-skill-scope-contract-skill-c")),
      ).toBe(tKey("en", "teamWorkbench.skillsScopeBundled"));
      expect(
        textOf(findOne(app.tree, "teams-captain-skill-wildcard-contract")),
      ).not.toContain("✓");

      // Toggling the L2 wildcard persists the normalized trio map.
      findOne(app.tree, "teams-captain-skill-wildcard-team").props.onPress();
      app.render();
      expect(
        findOne(app.tree, "teams-captain-skill-wildcard-team").props
          .accessibilityState,
      ).toMatchObject({ checked: true });
      await vi.advanceTimersByTimeAsync(460);
      await flushPromises();
      expect(save).toHaveBeenCalled();
      const captainSave = save.mock.calls[save.mock.calls.length - 1]![0] as {
        teams: TeamTopology[];
      };
      expect(captainSave.teams[0]!.id).toBe("team-7f3a91bc");
      expect(captainSave.teams[0]!.name).toBe("Renamed Visible");
      expect(captainSave.teams[0]!.skillMaskEnabled).toBe(true);
      expect(captainSave.teams[0]!.captainSkills).toEqual({
        delegation: ["*"],
        team: ["*"],
        contract: ["skill-c"],
      });
      expect(captainSave.teams[0]!.roles[0]!.enabledSkills).toEqual([]);
      expect(captainSave.teams[0]!.roles[0]!.rolePrompt).toBe(
        defaultResearcherPrompt,
      );
    } finally {
      app.dispose();
    }
  });

  it("TeamsScreen keeps rolePrompt '' when explicitly cleared and only shows Restore default when a default prompt exists and differs", async () => {
    vi.useFakeTimers();
    const defaultResearcherPrompt = getDefaultRolePrompt("researcher")!;
    const team = makeTeam(
      "team-prompt-ok",
      "Prompt Team",
      [
        makeRole("researcher", ["delegation", "team", "contract"], {
          rolePrompt: defaultResearcherPrompt,
        }),
        makeRole("notes", ["team"], { rolePrompt: "Notes custom" }),
      ],
      { skillMaskEnabled: true },
    );
    setTeamsResponse([team], "rev-1");
    setSkillsResponse([]);
    const save = defaultSaveHandler();
    const app = mountTeamsScreen();
    try {
      // Built-in default prompt initially matches -> no reset button.
      expect(findOne(app.tree, "teams-role-prompt").props.value).toBe(
        defaultResearcherPrompt,
      );
      expect(findAll(app.tree, "teams-role-prompt-reset-btn")).toHaveLength(0);

      // Editing shows reset; pressing it restores the default and hides itself.
      findOne(app.tree, "teams-role-prompt").props.onChangeText(
        "Custom overwrite",
      );
      app.render();
      expect(findOne(app.tree, "teams-role-prompt").props.value).toBe(
        "Custom overwrite",
      );
      const resetBtn = findOne(app.tree, "teams-role-prompt-reset-btn");
      expect(textOf(resetBtn)).toContain(
        tKey("en", "teamWorkbench.rolePromptResetBtn"),
      );
      resetBtn.props.onPress();
      app.render();
      expect(findOne(app.tree, "teams-role-prompt").props.value).toBe(
        defaultResearcherPrompt,
      );
      expect(findAll(app.tree, "teams-role-prompt-reset-btn")).toHaveLength(0);

      // Explicit "" is preserved and persisted verbatim (never backfilled).
      findOne(app.tree, "teams-role-prompt").props.onChangeText("");
      app.render();
      expect(findOne(app.tree, "teams-role-prompt").props.value).toBe("");
      expect(findOne(app.tree, "teams-role-prompt-reset-btn")).toBeDefined();
      await vi.advanceTimersByTimeAsync(460);
      await flushPromises();
      expect(save).toHaveBeenCalled();
      const clearedInput = save.mock.calls[save.mock.calls.length - 1]![0] as {
        teams: TeamTopology[];
      };
      expect(clearedInput.teams[0]!.roles[0]!.rolePrompt).toBe("");

      // Reset from the explicit empty prompt restores the default again.
      findOne(app.tree, "teams-role-prompt-reset-btn").props.onPress();
      app.render();
      expect(findOne(app.tree, "teams-role-prompt").props.value).toBe(
        defaultResearcherPrompt,
      );
      expect(findAll(app.tree, "teams-role-prompt-reset-btn")).toHaveLength(0);

      // Custom role without a built-in default never shows a reset button.
      findOne(app.tree, "teams-role-option-notes").props.onPress();
      app.render();
      expect(findOne(app.tree, "teams-role-prompt").props.value).toBe(
        "Notes custom",
      );
      expect(findAll(app.tree, "teams-role-prompt-reset-btn")).toHaveLength(0);
      findOne(app.tree, "teams-role-prompt").props.onChangeText(
        "Edited notes prompt",
      );
      app.render();
      expect(findAll(app.tree, "teams-role-prompt-reset-btn")).toHaveLength(0);
    } finally {
      app.dispose();
    }
  });

  it("LaunchWizardCard renders zero repo-skill noise without repo skills, folds repo skills by role including captain, persists/resets overrides, and passes workspaceRoleSkills on launch", async () => {
    const team = makeTeam(
      "v2-team",
      "V2 Team",
      [
        makeRole("researcher", ["delegation", "team", "contract"]),
        makeRole("engineer", ["delegation", "team", "contract"]),
      ],
      { defaultMode: "delegation", defaultGate: "auto" },
    );
    const baseProps = {
      theme: mockTheme,
      layout: { compact: false },
      workspaceId: "ws-v2",
      teams: [toSummary(team)],
      initialTeamId: "v2-team",
      initialMode: "delegation",
    };

    // 1) No repo skills -> repo section is absent (zero visual noise).
    const noRepo = mountWizard(baseProps as never);
    try {
      for (const testID of [
        "orch-wizard-repo-skills",
        "orch-wizard-repo-skills-toggle",
        "orch-wizard-repo-skills-panel",
        "orch-wizard-repo-skills-reset",
      ]) {
        expect(findAll(noRepo.app.tree, testID)).toHaveLength(0);
      }
    } finally {
      noRepo.app.dispose();
    }

    // 2) Repo skills present -> folded row, per-role checks, persisted override, reset, launch pass-through.
    const repoSkills = [
      {
        id: "repo-skill-a",
        name: "Repo Skill A",
        description: "Repo skill A",
        scope: "repo",
        files: ["SKILL.md"],
      },
      {
        id: "repo-skill-b",
        name: "Repo Skill B",
        description: "Repo skill B",
        scope: "repo",
        files: ["SKILL.md"],
      },
    ];
    const onSave = vi.fn(async (_teamId: string, _skills: unknown) => undefined);
    const wizard = mountWizard({
      ...baseProps,
      workspaceRepoSkills: repoSkills,
      workspaceRoleSkillOverrides: {
        "v2-team": { engineer: ["repo-skill-b"] },
      },
      onSaveWorkspaceRoleSkillOverride: onSave,
    } as never);
    try {
      expect(findOne(wizard.app.tree, "orch-wizard-repo-skills")).toBeDefined();
      const toggle = findOne(wizard.app.tree, "orch-wizard-repo-skills-toggle");
      expect(toggle.props.accessibilityState).toEqual({ expanded: false });
      expect(textOf(toggle)).toContain(
        tKey("en", "wizard.repoSkillsToggle", { count: 2 }),
      );
      expect(tKey("en", "wizard.repoSkillsToggle", { count: 2 })).toBe(
        "Repo skills +2",
      );
      expect(
        findAll(wizard.app.tree, "orch-wizard-repo-skills-panel"),
      ).toHaveLength(0);
      const reset = findOne(wizard.app.tree, "orch-wizard-repo-skills-reset");
      expect(textOf(reset)).toContain(tKey("en", "wizard.repoSkillsReset"));
      expect(textOf(reset)).toContain("Reset to team default");

      toggle.props.onPress();
      wizard.app.render();
      expect(
        findOne(wizard.app.tree, "orch-wizard-repo-skills-toggle").props
          .accessibilityState,
      ).toEqual({ expanded: true });
      expect(
        findAll(wizard.app.tree, "orch-wizard-repo-skills-panel"),
      ).toHaveLength(1);
      for (const roleKey of ["captain", "researcher", "engineer"]) {
        expect(
          findOne(wizard.app.tree, `orch-wizard-repo-skills-role-${roleKey}`),
        ).toBeDefined();
      }
      expect(
        findOne(
          wizard.app.tree,
          "orch-wizard-repo-skill-engineer-repo-skill-b",
        ).props.accessibilityState,
      ).toMatchObject({ checked: true });
      expect(
        textOf(
          findOne(wizard.app.tree, "orch-wizard-repo-skill-captain-repo-skill-a"),
        ),
      ).toContain("repo");

      // Captain checkbox append persists under the selected team id.
      findOne(
        wizard.app.tree,
        "orch-wizard-repo-skill-captain-repo-skill-a",
      ).props.onPress();
      wizard.app.render();
      expect(
        findOne(
          wizard.app.tree,
          "orch-wizard-repo-skill-captain-repo-skill-a",
        ).props.accessibilityState,
      ).toMatchObject({ checked: true });
      expect(onSave).toHaveBeenLastCalledWith("v2-team", {
        engineer: ["repo-skill-b"],
        captain: ["repo-skill-a"],
      });

      // Researcher checkbox append merges with existing roles.
      findOne(
        wizard.app.tree,
        "orch-wizard-repo-skill-researcher-repo-skill-b",
      ).props.onPress();
      wizard.app.render();
      expect(
        findOne(
          wizard.app.tree,
          "orch-wizard-repo-skill-researcher-repo-skill-b",
        ).props.accessibilityState,
      ).toMatchObject({ checked: true });
      expect(onSave).toHaveBeenLastCalledWith("v2-team", {
        engineer: ["repo-skill-b"],
        captain: ["repo-skill-a"],
        researcher: ["repo-skill-b"],
      });

      // Reset to team default clears all checks, saves null, and hides itself.
      findOne(wizard.app.tree, "orch-wizard-repo-skills-reset").props.onPress();
      wizard.app.render();
      expect(onSave).toHaveBeenLastCalledWith("v2-team", null);
      expect(
        findAll(wizard.app.tree, "orch-wizard-repo-skills-reset"),
      ).toHaveLength(0);
      for (const roleKey of ["captain", "researcher", "engineer"]) {
        for (const skillId of ["repo-skill-a", "repo-skill-b"]) {
          expect(
            findOne(
              wizard.app.tree,
              `orch-wizard-repo-skill-${roleKey}-${skillId}`,
            ).props.accessibilityState,
          ).toMatchObject({ checked: false });
        }
      }

      // Select captain repo skill again and verify the wizard passes it to launch.
      findOne(
        wizard.app.tree,
        "orch-wizard-repo-skill-captain-repo-skill-b",
      ).props.onPress();
      wizard.app.render();
      expect(onSave).toHaveBeenLastCalledWith("v2-team", {
        captain: ["repo-skill-b"],
      });
      const launchBtn = findOne(wizard.app.tree, "orch-wizard-launch-btn");
      expect(launchBtn.props.accessibilityState).toEqual(
        expect.objectContaining({ disabled: false }),
      );
      launchBtn.props.onPress();
      expect(wizard.onLaunch).toHaveBeenCalledTimes(1);
      expect(wizard.onLaunch).toHaveBeenCalledWith(
        expect.objectContaining({
          teamId: "v2-team",
          mode: "delegation",
          workspaceRoleSkills: { captain: ["repo-skill-b"] },
        }),
      );
    } finally {
      wizard.app.dispose();
    }
  });
});
