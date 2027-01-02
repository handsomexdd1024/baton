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
    return {
      data: undefined,
      isPending: false,
      isError: false,
      error: null,
      refetch: vi.fn(async () => undefined),
    };
  },
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
  useMutation: () => ({ mutate: vi.fn(), isPending: false }),
}));

import {
  TeamsScreen,
  THINKING_CHOICES,
  WORKBENCH_MODES,
  WORKBENCH_THINKING,
  FALLBACK_THINKING_CHOICES,
  FALLBACK_XHIGH_THINKING_CHOICES,
  resolveSupportedThinkingChoices,
  createCustomRole,
  localizedAssistDiff,
  localizedAssistReply,
  normalizeCatalog,
  normalizeWorkbenchTeams,
  validateWorkbenchTeams,
  workbenchErrorText,
  type CatalogView,
} from "../client/screens/TeamsScreen.js";
import { tKey } from "../client/i18n.js";
import { DEFAULT_LOGICAL_TEAMS } from "../shared/settings.js";

describe("flat native profile host identity and localized structured assist", () => {
  it("distinguishes identical native profile IDs on different target hosts", () => {
    const role: import("@baton/protocol").TeamRole = {
      id: "gui-specialist",
      permissions: "read-only",
      maxConcurrency: 1,
      enabledInModes: ["contract"],
      host: "windows",
      profileId: "shared-profile-id",
      whenToUse: "Validate remote GUI flows",
    };
    const teams: import("@baton/protocol").TeamTopology[] = [{
      id: "remote-team", name: "Remote team", roles: [role],
    }];
    const catalog: CatalogView = {
      hosts: [
        { id: "local", label: "Local", online: true },
        { id: "windows", label: "Windows", online: true },
      ],
      providers: [],
      profiles: [{ id: "shared-profile-id", hostId: "local", name: "Local copy", provider: "local-sdk" }],
    };
    expect(validateWorkbenchTeams(teams, catalog, true)).toContainEqual(expect.objectContaining({
      key: "teamWorkbench.validationProfileUnavailable",
      vars: expect.objectContaining({ host: "windows" }),
    }));
    expect(validateWorkbenchTeams(teams, {
      ...catalog,
      profiles: [...catalog.profiles, { ...catalog.profiles[0]!, hostId: "windows" }],
    }, true)).toEqual([]);
    expect(validateWorkbenchTeams([{
      ...teams[0]!, roles: [{ ...role, host: "offline" }],
    }], {
      ...catalog,
      hosts: [...catalog.hosts, { id: "offline", label: "Offline", online: false }],
      profiles: [{ ...catalog.profiles[0]!, hostId: "offline" }],
    }, true)).toContainEqual(expect.objectContaining({ key: "teamWorkbench.validationHostOffline" }));
  });

  it("renders deterministic recipe replies locally and preserves all semantic diff fields", () => {
    const reply = localizedAssistReply("zh", {
      jobId: "job-r1", status: "completed", ok: true, patchOpsCount: 12,
      hasCandidateTeams: false, requiresApply: true, teamsRevision: "r0", diff: [],
      reply: 'Prepared preview for recipe "cost_saver" (12 change(s)). Review and apply to save.', error: "",
    });
    expect(reply).toContain(tKey("zh", "assist.recipeCostSaver"));
    expect(reply).not.toMatch(/Prepared|Review|cost_saver/);
    const diff = localizedAssistDiff("zh", {
      summary: 'Updated role "engineer" field "thinking"',
      scope: "role", target: "engineer", kind: "updated", field: "thinking", before: "high", after: "low",
    });
    expect(diff).toContain(tKey("zh", "assist.diffKindUpdated"));
    expect(diff).toContain("engineer");
    expect(diff).toContain("thinking");
    expect(diff).toContain("high");
    expect(diff).toContain("low");
    expect(diff).not.toContain("Updated role");
  });
});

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

function createTeamsFixture() {
  return [
    {
      id: "team-alpha",
      name: "Alpha Team",
      description: "Alpha team fixture",
      defaultMode: "contract",
      defaultGate: "brief-confirm",
      mergeStrategy: "rebase",
      language: "zh",
      maxActiveMembers: 8,
      roles: [
        {
          id: "researcher",
          permissions: "read-only",
          maxConcurrency: 1,
          enabledInModes: ["delegation", "team", "contract"],
          provider: "anthropic",
          model: "claude-sonnet-4",
          thinking: "medium",
          whenToUse: "Explore the codebase",
        },
        {
          id: "engineer",
          permissions: "write",
          allowBash: true,
          maxConcurrency: 4,
          enabledInModes: ["delegation", "team", "contract"],
          provider: "openai",
          model: "gpt-5",
          whenToUse: "Implement changes",
        },
        {
          id: "specialist",
          permissions: "read-only",
          maxConcurrency: 1,
          enabledInModes: [],
          provider: "antigravity",
          model: "gemini-4-carbon",
          thinking: "xhigh",
          whenToUse: "",
        },
      ],
    },
    {
      id: "team-beta",
      name: "Beta Team",
      description: "Beta team fixture",
      defaultMode: "team",
      defaultGate: "auto",
      mergeStrategy: "merge",
      language: "en",
      maxActiveMembers: 4,
      roles: [
        {
          id: "planner",
          permissions: "read-only",
          maxConcurrency: 1,
          enabledInModes: ["delegation"],
          provider: "anthropic",
          model: "claude-opus-4",
          whenToUse: "Plan work",
        },
      ],
    },
  ];
}

function createCatalog(): CatalogView {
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

function flushEffects(state: HookState): void {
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

function disposeState(state: HookState): void {
  for (const slot of state.slots) {
    if (
      slot &&
      typeof slot === "object" &&
      "cb" in slot &&
      typeof (slot as EffectSlot).cleanup === "function"
    ) {
      try {
        (slot as EffectSlot).cleanup?.();
      } catch {
        // Ignore cleanup errors in tests.
      }
    }
  }
}

function renderWithState(fn: () => unknown, state: HookState): ReactElement {
  hookStack.current = state;
  state.cursor = 0;
  state.pending = [];
  let result: unknown;
  try {
    result = fn();
  } finally {
    hookStack.current = null;
  }
  flushEffects(state);
  return result as ReactElement;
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
  acc: ReactElement<Record<string, unknown>>[] = [],
): ReactElement<Record<string, unknown>>[] {
  if (node === null || node === undefined || typeof node === "boolean") return acc;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, acc);
    return acc;
  }
  if (typeof node !== "object") return acc;
  const el = node as ReactElement<Record<string, unknown>>;
  if (!("type" in el)) return acc;
  const props = (el.props ?? {}) as Record<string, unknown>;
  if (predicate(el)) acc.push(el);
  if (typeof el.type === "function") {
    collectElements(renderFunctionElement(el), predicate, acc);
  } else if (props.children !== undefined) {
    collectElements(props.children, predicate, acc);
  }
  return acc;
}

function findAll(tree: ReactElement, testID: string): ReactElement<Record<string, unknown>>[] {
  return collectElements(
    tree,
    (el) => (el.props as Record<string, unknown> | undefined)?.testID === testID,
  );
}

function findOne(tree: ReactElement, testID: string): ReactElement<Record<string, unknown>> {
  const matches = findAll(tree, testID);
  if (matches.length === 0) throw new Error(`Missing testID ${testID}`);
  return matches[0]!;
}

function normalizeStyle(style: unknown): Record<string, unknown> {
  if (typeof style === "function") {
    return normalizeStyle(
      (style as (state: { pressed: boolean }) => unknown)({ pressed: false }),
    );
  }
  if (Array.isArray(style)) {
    const out: Record<string, unknown> = {};
    for (const item of style) Object.assign(out, normalizeStyle(item));
    return out;
  }
  if (style && typeof style === "object") return style as Record<string, unknown>;
  return {};
}

function styleOf(tree: ReactElement, testID: string): Record<string, unknown> {
  const matches = findAll(tree, testID);
  for (const match of matches) {
    const style = (match.props as Record<string, unknown>).style;
    if (style !== undefined) return normalizeStyle(style);
  }
  return {};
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
      const props = (el.props ?? {}) as Record<string, unknown>;
      if (typeof el.type === "string" && /Text$/.test(el.type)) {
        walk(props.children);
      } else {
        walk(props.children);
      }
    }
  };
  walk(node);
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

interface App {
  readonly state: HookState;
  readonly tree: ReactElement;
  render(): ReactElement;
  dispose(): void;
}

function mount(options: { compact?: boolean } = {}): App {
  const state: HookState = { slots: [], cursor: 0, pending: [] };
  let tree: ReactElement;
  const render = () =>
    renderWithState(
      () =>
        TeamsScreen({
          theme: mockTheme as never,
          layout: { compact: options.compact ?? false } as never,
          params: {},
          navigation: undefined,
        } as never),
      state,
    );
  tree = render();
  tree = render();
  return {
    state,
    get tree() {
      return tree;
    },
    render() {
      tree = render();
      return tree;
    },
    dispose() {
      disposeState(state);
    },
  };
}

function setTeamsResponse(
  teams: unknown,
  revision: string | null = "rev-1",
): void {
  mockTeamsQueryResult = {
    data: { teams, revision, source: "settings" },
    isPending: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => undefined),
  };
}

function setCatalogResponse(data: unknown, options: { isPending?: boolean; isError?: boolean; error?: unknown } = {}): void {
  mockCatalogQueryResult = {
    data,
    isPending: options.isPending ?? false,
    isError: options.isError ?? false,
    error: options.error ?? null,
    refetch: vi.fn(async () => ({ data })),
  };
}

function setSkillsResponse(skills: ReadonlyArray<{ id: string; name: string; description: string; scope: "repo" | "global"; files: string[] }> = []): void {
  mockSkillsQueryResult = {
    data: { skills },
    isPending: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({ data: { skills } })),
  };
}

function defaultSaveHandler() {
  const save = vi.fn(async (input: unknown) => {
    const payload = input as {
      teams: unknown;
      revision?: string | null;
    };
    return {
      teams: payload.teams,
      saved: true,
      revision: "rev-2",
    };
  });
  rpcHandlers["orch.teams.save"] = save;
  return save;
}

beforeEach(() => {
  mockLocale = "en";
  translateImpl = (key, options) =>
    tKey(mockLocale, key as never, options as never);
  mockWindowDimensions.width = 1280;
  mockWindowDimensions.height = 800;
  for (const key of Object.keys(rpcHandlers)) delete rpcHandlers[key];
  mockInvalidateQueries.mockClear();
  setTeamsResponse(createTeamsFixture(), "rev-1");
  setCatalogResponse(createCatalog());
  setSkillsResponse([]);
  rpcHandlers["orch.teams.read"] = vi.fn(async () => ({
    teams: createTeamsFixture(),
    revision: "rev-9",
    source: "settings",
  }));
  defaultSaveHandler();
  rpcHandlers["orch.teams.assist"] = vi.fn(async () => ({ ok: true, jobId: "job-1", status: "failed" }));
  rpcHandlers["orch.teams.assist.status"] = vi.fn(async () => ({ ok: true, jobId: "job-1", status: "failed" }));
  rpcHandlers["orch.teams.assist.apply"] = vi.fn(async () => ({
    ok: true,
    saved: true,
    teams: createTeamsFixture(),
    teamsRevision: "rev-2",
  }));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("TeamsScreen workbench layout and role list", () => {
  it("renders one locked-height page with independent role/editor scroll views and no legacy tabs", () => {
    mockWindowDimensions.width = 1280;
    mockWindowDimensions.height = 800;
    const app = mount({ compact: false });
    try {
      const rootStyle = styleOf(app.tree, "teams-screen");
      expect(rootStyle.height).toBe(800);
      expect(rootStyle.maxHeight).toBe(800);
      expect(rootStyle.overflow).toBe("hidden");
      expect(rootStyle.flex).toBe(1);
      expect(rootStyle.minHeight).toBe(0);

      const workbenchStyle = styleOf(app.tree, "teams-workbench");
      expect(workbenchStyle.flex).toBe(1);
      expect(workbenchStyle.minHeight).toBe(0);
      expect(workbenchStyle.overflow).toBe("hidden");
      expect(workbenchStyle.flexDirection).toBe("row");
      expect(workbenchStyle.flexWrap).toBeUndefined();

      const leftScroll = findAll(app.tree, "teams-roles-scroll").find(
        (el) => el.type === "HostScrollView",
      );
      const rightScroll = findAll(app.tree, "teams-role-editor-scroll").find(
        (el) => el.type === "HostScrollView",
      );
      expect(leftScroll).toBeDefined();
      expect(rightScroll).toBeDefined();
      expect(leftScroll).not.toBe(rightScroll);
      expect(
        findAll(app.tree, "teams-roles-scroll").filter(
          (el) => el.type === "HostScrollView",
        ),
      ).toHaveLength(1);
      expect(
        findAll(app.tree, "teams-role-editor-scroll").filter(
          (el) => el.type === "HostScrollView",
        ),
      ).toHaveLength(1);
      expect(styleOf(app.tree, "teams-roles-scroll").flex).toBe(1);
      expect(styleOf(app.tree, "teams-roles-scroll").minHeight).toBe(0);
      expect(styleOf(app.tree, "teams-role-editor-scroll").flex).toBe(1);
      expect(styleOf(app.tree, "teams-role-editor-scroll").minHeight).toBe(0);
      expect(styleOf(app.tree, "teams-role-editor-scroll").maxWidth).toBe(680);
      expect(styleOf(app.tree, "teams-role-editor-scroll").minWidth).toBe(0);
      const leftWidth = styleOf(app.tree, "teams-roles-scroll").width as number;
      expect(leftWidth).toBeGreaterThanOrEqual(260);
      expect(leftWidth).toBeLessThanOrEqual(320);
      expect(findOne(app.tree, "teams-team-defaults-bar")).toBeDefined();
      expect(findOne(app.tree, "teams-team-defaults-entry").props.accessibilityState).toEqual({
        selected: false,
      });

      for (const legacy of [
        "teams-screen-tabs",
        "teams-sub-tabs",
        "teams-tab-add",
        "teams-tab-routes",
        "teams-edit-policy-toggle",
        "teams-edit-policy-panel",
        "teams-tiers",
        "teams-routes",
        "teams-anchors",
        "teams-assist-recipe-cost",
        "teams-assist-recipe-fast",
      ]) {
        expect(findAll(app.tree, legacy)).toHaveLength(0);
      }
    } finally {
      app.dispose();
    }
  });

  it("opens the team configuration page from the small team-defaults entry above the role list and keeps team settings out of the role editor", () => {
    const app = mount();
    try {
      for (const section of [
        "teams-team-name-section",
        "teams-default-captain-section",
        "teams-default-gate-section",
        "teams-review-policy-section",
      ]) {
        expect(findAll(app.tree, section)).toHaveLength(0);
      }
      expect(findAll(app.tree, "teams-role-editor")).toHaveLength(1);
      expect(textOf(findOne(app.tree, "teams-team-defaults-entry"))).toContain(
        tKey("en", "teamWorkbench.teamDefaultsEntry"),
      );

      findOne(app.tree, "teams-team-defaults-entry").props.onPress();
      app.render();
      expect(findOne(app.tree, "teams-team-config-page")).toBeDefined();
      expect(textOf(findOne(app.tree, "teams-team-config-heading"))).toContain(
        tKey("en", "teamWorkbench.teamConfigHeading"),
      );
      for (const section of [
        "teams-team-name-section",
        "teams-default-captain-section",
        "teams-default-gate-section",
        "teams-review-policy-section",
      ]) {
        expect(findOne(app.tree, section)).toBeDefined();
      }
      expect(findAll(app.tree, "teams-role-editor")).toHaveLength(0);
      expect(findOne(app.tree, "teams-team-defaults-entry").props.accessibilityState).toEqual({
        selected: true,
      });
      expect(findOne(app.tree, "teams-role-option-researcher").props.accessibilityState).toEqual({
        selected: false,
      });

      findOne(app.tree, "teams-role-option-engineer").props.onPress();
      app.render();
      expect(findAll(app.tree, "teams-team-config-page")).toHaveLength(0);
      expect(findOne(app.tree, "teams-role-editor")).toBeDefined();
      expect(
        (findOne(app.tree, "teams-role-id-input").props as Record<string, unknown>).value,
      ).toBe("engineer");
      expect(findOne(app.tree, "teams-role-option-engineer").props.accessibilityState).toEqual({
        selected: true,
      });
      expect(findOne(app.tree, "teams-team-defaults-entry").props.accessibilityState).toEqual({
        selected: false,
      });
    } finally {
      app.dispose();
    }
  });

  it("fits 390x844 with a 160-190px left column and non-crushing right editor", () => {
    mockWindowDimensions.width = 390;
    mockWindowDimensions.height = 844;
    const app = mount({ compact: true });
    try {
      const rootStyle = styleOf(app.tree, "teams-screen");
      expect(rootStyle.height).toBe(844);
      expect(rootStyle.maxHeight).toBe(844);
      expect(rootStyle.overflow).toBe("hidden");
      const leftWidth = styleOf(app.tree, "teams-roles-scroll").width as number;
      expect(leftWidth).toBeGreaterThanOrEqual(160);
      expect(leftWidth).toBeLessThanOrEqual(190);
      expect(styleOf(app.tree, "teams-roles-column").width).toBe(leftWidth);
      expect(styleOf(app.tree, "teams-team-defaults-entry").minHeight).toBe(44);
      const rightStyle = styleOf(app.tree, "teams-role-editor-scroll");
      expect(rightStyle.maxWidth).toBe(680);
      expect(rightStyle.minWidth).toBe(0);
      const workbench = styleOf(app.tree, "teams-workbench");
      expect(workbench.maxWidth).toBe(leftWidth + 8 + 680);
      expect(workbench.flexDirection).toBe("row");
      // OnLayout is used to keep the layout viewport-driven, not window/document.
      const root = findOne(app.tree, "teams-screen");
      expect(typeof root.props.onLayout).toBe("function");
    } finally {
      app.dispose();
    }
  });

  it("renders every role row with full id, permission badge, host/provider/model summary and L1/L2/L3 marks", () => {
    const app = mount();
    try {
      for (const roleId of ["researcher", "engineer", "specialist"]) {
        const row = findOne(app.tree, `teams-role-option-${roleId}`);
        const rowText = textOf(row);
        expect(rowText).toContain(roleId);
        expect(rowText).toContain(roleId);
      }
      expect(textOf(findOne(app.tree, "teams-role-option-researcher"))).toContain(
        tKey("en", "teamWorkbench.permissionReadOnly"),
      );
      const engineerRowText = textOf(
        findOne(app.tree, "teams-role-option-engineer"),
      );
      expect(engineerRowText).toContain(tKey("en", "teamWorkbench.permissionWrite"));
      expect(engineerRowText).toContain("local · openai · gpt-5");
      expect(textOf(findOne(app.tree, "teams-role-option-specialist"))).toContain(
        "local · antigravity · gemini-4-carbon (xhigh)",
      );

      expect(
        findOne(app.tree, "teams-role-mode-mark-researcher-delegation").props
          .selected,
      ).toBe(true);
      expect(
        findOne(app.tree, "teams-role-mode-mark-researcher-team").props.selected,
      ).toBe(true);
      expect(
        findOne(app.tree, "teams-role-mode-mark-researcher-contract").props
          .selected,
      ).toBe(true);
      expect(
        findOne(app.tree, "teams-role-mode-mark-specialist-delegation").props
          .selected,
      ).toBe(false);
      expect(
        findOne(app.tree, "teams-role-mode-mark-specialist-team").props.selected,
      ).toBe(false);
      expect(
        findOne(app.tree, "teams-role-mode-mark-specialist-contract").props
          .selected,
      ).toBe(false);
      expect(findAll(app.tree, "teams-add-role-btn").length).toBeGreaterThan(0);
      expect(findOne(app.tree, "teams-role-option-researcher").props.accessibilityState).toEqual({ selected: true });
    } finally {
      app.dispose();
    }
  });

  it("switches teams via topbar capsules and clones the selected team", () => {
    const app = mount();
    try {
      expect(findOne(app.tree, "teams-team-option-team-alpha").props.accessibilityState).toEqual({ selected: true });
      findOne(app.tree, "teams-team-option-team-beta").props.onPress();
      app.render();
      expect(findOne(app.tree, "teams-team-option-team-beta").props.accessibilityState).toEqual({ selected: true });
      expect(findOne(app.tree, "teams-role-option-planner")).toBeDefined();
      expect(findAll(app.tree, "teams-role-option-researcher")).toHaveLength(0);

      findOne(app.tree, "teams-clone-team-btn").props.onPress();
      app.render();
      const clonedOption = findOne(app.tree, "teams-team-option-Beta Team copy");
      expect(clonedOption).toBeDefined();
      expect(textOf(clonedOption)).toBe("Beta Team copy");
      expect(clonedOption.props.accessibilityState).toEqual({ selected: true });
      expect(findAll(app.tree, "teams-team-id-input")).toHaveLength(0);
      expect(findOne(app.tree, "teams-role-option-planner")).toBeDefined();
    } finally {
      app.dispose();
    }
  });

  it("renames the current team in place, preserves stable team id, trims on autosave, and validates invalid/duplicate names", async () => {
    vi.useFakeTimers();
    const save = defaultSaveHandler();
    const app = mount();
    try {
      findOne(app.tree, "teams-team-defaults-entry").props.onPress();
      app.render();
      expect(findOne(app.tree, "teams-team-config-page")).toBeDefined();
      expect(findAll(app.tree, "teams-role-editor")).toHaveLength(0);
      const nameInput = findOne(app.tree, "teams-team-name-input");
      expect((nameInput.props as Record<string, unknown>).value).toBe("Alpha Team");
      expect((nameInput.props as Record<string, unknown>).multiline ?? false).toBe(false);

      // Empty/whitespace name shows inline validation, keeps topbar pill non-empty, and blocks autosave.
      (nameInput.props as { onChangeText?: (value: string) => void }).onChangeText?.("   ");
      app.render();
      app.render();
      expect(textOf(findOne(app.tree, "teams-team-option-team-alpha"))).toBe("team-alpha");
      expect(textOf(findOne(app.tree, "teams-validation-teamName"))).toContain(
        tKey("en", "teamWorkbench.validationTeamNameEmpty"),
      );
      expect(findAll(app.tree, "teams-editor-validation")).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(500);
      expect(save).not.toHaveBeenCalled();

      // Invalid chars, reserved name, too long, and duplicate/id conflict are all blocked inline.
      (findOne(app.tree, "teams-team-name-input").props as { onChangeText?: (value: string) => void }).onChangeText?.("bad/name");
      app.render();
      expect(textOf(findOne(app.tree, "teams-validation-teamName"))).toContain(
        tKey("en", "teamWorkbench.validationTeamNameInvalidChars"),
      );

      (findOne(app.tree, "teams-team-name-input").props as { onChangeText?: (value: string) => void }).onChangeText?.("__proto__");
      app.render();
      expect(textOf(findOne(app.tree, "teams-validation-teamName"))).toContain(
        tKey("en", "teamWorkbench.validationTeamNameReserved"),
      );

      (findOne(app.tree, "teams-team-name-input").props as { onChangeText?: (value: string) => void }).onChangeText?.("a".repeat(65));
      app.render();
      expect(textOf(findOne(app.tree, "teams-validation-teamName"))).toContain(
        tKey("en", "teamWorkbench.validationTeamNameTooLong", { max: 64 }),
      );

      (findOne(app.tree, "teams-team-name-input").props as { onChangeText?: (value: string) => void }).onChangeText?.("Beta Team");
      app.render();
      expect(textOf(findOne(app.tree, "teams-validation-teamName"))).toContain(
        tKey("en", "teamWorkbench.validationTeamNameDuplicate", { name: "Beta Team" }),
      );

      (findOne(app.tree, "teams-team-name-input").props as { onChangeText?: (value: string) => void }).onChangeText?.("team-beta");
      app.render();
      expect(textOf(findOne(app.tree, "teams-validation-teamName"))).toContain(
        tKey("en", "teamWorkbench.validationTeamNameDuplicate", { name: "team-beta" }),
      );
      await vi.advanceTimersByTimeAsync(500);
      expect(save).not.toHaveBeenCalled();

      // Valid rename updates topbar pill immediately, preserves id, and persists trimmed name via autosave.
      (findOne(app.tree, "teams-team-name-input").props as { onChangeText?: (value: string) => void }).onChangeText?.("  Alpha Renamed  ");
      app.render();
      app.render();
      expect(findAll(app.tree, "teams-validation-teamName")).toHaveLength(0);
      expect(textOf(findOne(app.tree, "teams-team-option-team-alpha"))).toBe("Alpha Renamed");
      expect(findOne(app.tree, "teams-team-option-team-alpha").props.accessibilityState).toEqual({ selected: true });

      await vi.advanceTimersByTimeAsync(460);
      await flushPromises();
      app.render();
      expect(save).toHaveBeenCalledTimes(1);
      const savedInput = save.mock.calls[0]![0] as {
        teams: Array<{ id: string; name: string }>;
        revision: string | null;
      };
      expect(savedInput.teams[0]).toMatchObject({
        id: "team-alpha",
        name: "Alpha Renamed",
      });
      expect((findOne(app.tree, "teams-team-name-input").props as Record<string, unknown>).value).toBe("Alpha Renamed");

      // Switching teams reflects the newly selected team's name.
      findOne(app.tree, "teams-team-option-team-beta").props.onPress();
      app.render();
      expect((findOne(app.tree, "teams-team-name-input").props as Record<string, unknown>).value).toBe("Beta Team");
    } finally {
      app.dispose();
    }
  });
});

describe("TeamsScreen direct role editor", () => {
  it("edits the selected role directly via host/provider/model/thinking pills without swapping selection or opening duplicate model input", () => {
    const app = mount();
    try {
      expect(findOne(app.tree, "teams-role-option-researcher").props.accessibilityState).toEqual({ selected: true });
      expect(findAll(app.tree, "teams-custom-model-input")).toHaveLength(0);

      findOne(app.tree, "teams-model-choice-claude-opus-4").props.onPress();
      app.render();
      expect(findOne(app.tree, "teams-model-choice-claude-opus-4").props.selected).toBe(true);
      expect(findOne(app.tree, "teams-model-choice-claude-sonnet-4").props.selected).toBe(false);
      expect(findOne(app.tree, "teams-role-option-researcher").props.accessibilityState).toEqual({ selected: true });
      expect(textOf(findOne(app.tree, "teams-role-option-researcher"))).toContain("claude-opus-4");

      findOne(app.tree, "teams-thinking-choice-high").props.onPress();
      app.render();
      expect(findOne(app.tree, "teams-thinking-choice-high").props.selected).toBe(true);
      expect(findOne(app.tree, "teams-thinking-choice-medium").props.selected).toBe(false);
      expect(findAll(app.tree, "teams-thinking-xhigh-hint")).toHaveLength(0);

      for (const choice of FALLBACK_THINKING_CHOICES) {
        expect(findOne(app.tree, `teams-thinking-choice-${choice}`)).toBeDefined();
      }
      expect(findAll(app.tree, "teams-thinking-choice-minimal")).toHaveLength(0);
      expect(findAll(app.tree, "teams-thinking-choice-max")).toHaveLength(0);
      expect(findAll(app.tree, "teams-thinking-choice-xhigh")).toHaveLength(0);

      findOne(app.tree, "teams-role-option-specialist").props.onPress();
      app.render();
      // Gemini Neon fallback includes xhigh alongside default/low/medium/high (still no minimal/max)
      for (const choice of FALLBACK_XHIGH_THINKING_CHOICES) {
        expect(findOne(app.tree, `teams-thinking-choice-${choice}`)).toBeDefined();
      }
      expect(findAll(app.tree, "teams-thinking-choice-minimal")).toHaveLength(0);
      expect(findAll(app.tree, "teams-thinking-choice-max")).toHaveLength(0);
      expect(findOne(app.tree, "teams-thinking-choice-xhigh").props.selected).toBe(true);
      expect(findAll(app.tree, "teams-thinking-xhigh-hint").length).toBeGreaterThan(0);

      findOne(app.tree, "teams-role-option-engineer").props.onPress();
      app.render();
      findOne(app.tree, "teams-host-choice-gpu-box").props.onPress();
      app.render();
      expect(findOne(app.tree, "teams-host-choice-gpu-box").props.selected).toBe(true);
      expect(findOne(app.tree, "teams-provider-choice-openai").props.selected).toBe(true);
      expect(findOne(app.tree, "teams-model-choice-gpt-5").props.selected).toBe(true);

      findOne(app.tree, "teams-custom-model-toggle").props.onPress();
      app.render();
      const customInput = findOne(app.tree, "teams-custom-model-input");
      expect(customInput).toBeDefined();
      expect((customInput.props as Record<string, unknown>).value).toBe("gpt-5");
      findOne(app.tree, "teams-custom-model-toggle").props.onPress();
      app.render();
      expect(findAll(app.tree, "teams-custom-model-input")).toHaveLength(0);
    } finally {
      app.dispose();
    }
  });

  it("shows only the selected model's live thinking options and keeps their ids untranslated", () => {
    const catalog = createCatalog();
    catalog.providers[0] = {
      ...catalog.providers[0]!,
      models: [
        {
          id: "claude-sonnet-4",
          label: "Claude Sonnet 4",
          thinkingOptions: [
            { id: "minimal" },
            { id: "low" },
            { id: "high" },
            { id: "xhigh" },
            { id: "max" },
          ],
        },
        {
          id: "claude-opus-4",
          label: "Claude Opus 4",
          thinkingOptions: [{ id: "medium" }],
        },
      ],
    };
    catalog.providers[2] = {
      ...catalog.providers[2]!,
      models: [
        { id: "gemini-4-carbon", label: "Gemini 4 Carbon", thinkingOptions: [] },
        { id: "gemini-4-neon", label: "Gemini 4 Neon", thinkingOptions: [] },
        { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", thinkingOptions: [] },
      ],
    };
    setCatalogResponse(catalog);
    mockLocale = "zh";
    translateImpl = (key) => tKey("zh", key as Parameters<typeof tKey>["1"]);
    const app = mount();
    try {
      // The saved medium choice stays visible so it can be corrected explicitly.
      expect(findOne(app.tree, "teams-thinking-choice-medium").props.selected).toBe(true);
      for (const thinking of ["minimal", "max"] as const) {
        const choice = findOne(app.tree, `teams-thinking-choice-${thinking}`);
        expect(choice.props.label).toBe(thinking);
        choice.props.onPress();
        app.render();
        expect(findOne(app.tree, `teams-thinking-choice-${thinking}`).props.selected).toBe(true);
      }
      expect(findOne(app.tree, "teams-thinking-choice-low").props.label).toBe("low");
      expect(findOne(app.tree, "teams-thinking-choice-high").props.label).toBe("high");
      expect(findOne(app.tree, "teams-thinking-choice-xhigh").props.label).toBe("xhigh");
      expect(findOne(app.tree, "teams-thinking-choice-none").props.label).toBe(
        tKey("zh", "teamWorkbench.thinkingDefault"),
      );

      findOne(app.tree, "teams-model-choice-claude-opus-4").props.onPress();
      app.render();
      expect(findAll(app.tree, "teams-thinking-choice-low")).toHaveLength(0);
      expect(findAll(app.tree, "teams-thinking-choice-high")).toHaveLength(0);
      expect(findOne(app.tree, "teams-thinking-choice-medium").props.label).toBe("medium");

      findOne(app.tree, "teams-role-option-specialist").props.onPress();
      app.render();
      // Unreported/empty thinkingOptions on Gemini Neon falls back to default/low/medium/high/xhigh (no minimal/max)
      expect(findOne(app.tree, "teams-thinking-choice-none").props.selected).toBe(false);
      expect(findOne(app.tree, "teams-thinking-choice-xhigh").props.label).toBe("xhigh");
      expect(findOne(app.tree, "teams-thinking-choice-low").props.label).toBe("low");
      expect(findOne(app.tree, "teams-thinking-choice-medium").props.label).toBe("medium");
      expect(findOne(app.tree, "teams-thinking-choice-high").props.label).toBe("high");
      expect(findAll(app.tree, "teams-thinking-choice-minimal")).toHaveLength(0);
      expect(findAll(app.tree, "teams-thinking-choice-max")).toHaveLength(0);

      // Switching to non-xhigh Gemini Carbon omits xhigh/minimal/max in fallback
      findOne(app.tree, "teams-model-choice-gemini-4-carbon").props.onPress();
      app.render();
      expect(findOne(app.tree, "teams-thinking-choice-low").props.label).toBe("low");
      expect(findOne(app.tree, "teams-thinking-choice-medium").props.label).toBe("medium");
      expect(findOne(app.tree, "teams-thinking-choice-high").props.label).toBe("high");
      expect(findAll(app.tree, "teams-thinking-choice-minimal")).toHaveLength(0);
      expect(findAll(app.tree, "teams-thinking-choice-max")).toHaveLength(0);

      // Compact role editor checks: lightweight custom-model link, inline allowBash pill without duplicate "关闭", <=96px concurrency stepper
      expect(textOf(findOne(app.tree, "teams-custom-model-toggle"))).toBe(
        tKey("zh", "teamWorkbench.customModelOpenAction"),
      );
      expect(textOf(findOne(app.tree, "teams-custom-model-toggle"))).not.toContain("关闭");
      expect(textOf(findOne(app.tree, "teams-role-allow-bash"))).toContain(
        tKey("zh", "teamWorkbench.allowBashLabel"),
      );
      expect(textOf(findOne(app.tree, "teams-role-allow-bash"))).not.toContain("关闭");
      const stepper = findOne(app.tree, "teams-max-concurrency-stepper");
      expect((stepper.props.style as { width?: number }).width).toBeLessThanOrEqual(96);
      expect(resolveSupportedThinkingChoices({ modelId: "o3-mini" })).toEqual(
        FALLBACK_XHIGH_THINKING_CHOICES,
      );
      expect(resolveSupportedThinkingChoices({ modelId: "gpt-5" })).toEqual(
        FALLBACK_THINKING_CHOICES,
      );
      expect(
        resolveSupportedThinkingChoices({
          modelId: "legacy-model",
          supportsReasoningEffort: false,
        }),
      ).toEqual(["none"]);
    } finally {
      app.dispose();
    }
  });

  it("updates id, permissions, allowBash, modes, whenToUse and maxConcurrency in place with a multiline whenToUse input", () => {
    const app = mount();
    try {
      const idInput = findOne(app.tree, "teams-role-id-input");
      expect((idInput.props as Record<string, unknown>).value).toBe("researcher");
      expect((idInput.props as Record<string, unknown>).multiline ?? false).toBe(false);
      (idInput.props as { onChangeText?: (value: string) => void }).onChangeText?.("researcher-2");
      app.render();
      expect((findOne(app.tree, "teams-role-id-input").props as Record<string, unknown>).value).toBe("researcher-2");

      findOne(app.tree, "teams-role-permission-write").props.onPress();
      app.render();
      expect(findOne(app.tree, "teams-role-permission-write").props.selected).toBe(true);
      expect(textOf(findOne(app.tree, "teams-role-option-researcher-2"))).toContain(
        tKey("en", "teamWorkbench.permissionWrite"),
      );

      const allowBash = findOne(app.tree, "teams-role-allow-bash");
      expect((allowBash.props as Record<string, unknown>).accessibilityState).toEqual({ checked: false });
      allowBash.props.onPress?.();
      app.render();
      expect((findOne(app.tree, "teams-role-allow-bash").props as Record<string, unknown>).accessibilityState).toEqual({ checked: true });

      findOne(app.tree, "teams-role-modes-delegation").props.onPress();
      app.render();
      expect(findOne(app.tree, "teams-role-modes-delegation").props.selected).toBe(false);
      expect(findOne(app.tree, "teams-role-modes-team").props.selected).toBe(true);
      expect(findOne(app.tree, "teams-role-modes-contract").props.selected).toBe(true);

      const whenInput = findOne(app.tree, "teams-role-when-to-use");
      expect((whenInput.props as Record<string, unknown>).multiline ?? false).toBe(true);
      expect(whenInput.props.onContentSizeChange).toEqual(expect.any(Function));
      whenInput.props.onChangeText?.("Investigate open bugs");
      app.render();
      expect((findOne(app.tree, "teams-role-when-to-use").props as Record<string, unknown>).value).toBe("Investigate open bugs");

      const numericInput = findOne(app.tree, "teams-max-concurrency");
      expect(numericInput.type).toBe("HostTextInput");
      expect((numericInput.props as Record<string, unknown>).value).toBe("1");
      (numericInput.props as { onChangeText?: (value: string) => void }).onChangeText?.("3");
      app.render();
      expect((findOne(app.tree, "teams-max-concurrency").props as Record<string, unknown>).value).toBe("3");
      // Invalid 0 is rejected by DraftNumericInput and never replaces the valid value.
      findOne(app.tree, "teams-max-concurrency").props.onChangeText?.("0");
      app.render();
      expect((findOne(app.tree, "teams-max-concurrency").props as Record<string, unknown>).value).toBe("3");
    } finally {
      app.dispose();
    }
  });
});

describe("TeamsScreen validation, autosave and catalog states", () => {
  it("shows inline model-unavailable validation and never falls back to another model", () => {
    const teams = createTeamsFixture();
    teams[0]!.roles[0] = {
      ...teams[0]!.roles[0],
      model: "ghost-model",
    } as never;
    setTeamsResponse(teams, "rev-1");
    vi.useFakeTimers();
    const save = defaultSaveHandler();
    const app = mount();
    try {
      expect(textOf(findOne(app.tree, "teams-role-option-researcher"))).toContain(
        "ghost-model",
      );
      expect(findAll(app.tree, "teams-model-choice-ghost-model")).toHaveLength(0);
      expect(findOne(app.tree, "teams-validation-model")).toBeDefined();
      expect(textOf(findOne(app.tree, "teams-validation-model"))).toContain(
        tKey("en", "teamWorkbench.validationModelUnavailable", {
          model: "ghost-model",
          provider: "anthropic",
          host: "local",
        }),
      );

      findOne(app.tree, "teams-role-id-input").props.onChangeText?.("researcher-2");
      app.render();
      app.render();
      expect(textOf(findOne(app.tree, "teams-autosave-status"))).toContain(
        tKey("en", "teamWorkbench.autosaveInvalid_one", { count: 1 }),
      );
      vi.advanceTimersByTime(600);
      expect(save).not.toHaveBeenCalled();
      expect(textOf(findOne(app.tree, "teams-role-option-researcher-2"))).toContain(
        "ghost-model",
      );
    } finally {
      app.dispose();
    }
  });

  it("shows inline validation without crashing when catalog data is unavailable, missing host/provider or not ready", () => {
    const catalog = createCatalog();
    catalog.providers = catalog.providers.map((provider) =>
      provider.provider === "openai"
        ? { ...provider, ready: false, models: [] }
        : provider,
    );
    setCatalogResponse(catalog);
    setTeamsResponse(createTeamsFixture(), "rev-1");
    const app = mount();
    try {
      findOne(app.tree, "teams-role-option-engineer").props.onPress();
      app.render();
      expect(findOne(app.tree, "teams-validation-provider")).toBeDefined();
      expect(textOf(findOne(app.tree, "teams-validation-provider"))).toContain(
        tKey("en", "teamWorkbench.validationProviderNotReady", { provider: "openai", host: "local" }),
      );
      expect(findAll(app.tree, "teams-validation-model")).toHaveLength(0);
    } finally {
      app.dispose();
    }

    const emptyModelsCatalog = createCatalog();
    emptyModelsCatalog.providers = emptyModelsCatalog.providers.map((provider) =>
      provider.provider === "openai" && provider.hostId === "local"
        ? { ...provider, ready: true, models: [] }
        : provider,
    );
    setCatalogResponse(emptyModelsCatalog);
    const emptyModelsApp = mount();
    try {
      findOne(emptyModelsApp.tree, "teams-role-option-engineer").props.onPress();
      emptyModelsApp.render();
      expect(textOf(findOne(emptyModelsApp.tree, "teams-validation-model"))).toContain(
        tKey("en", "teamWorkbench.validationModelsEmpty", { provider: "openai", host: "local" }),
      );
    } finally {
      emptyModelsApp.dispose();
    }

    setCatalogResponse({ hosts: [], providers: [] });
    const noCatalogApp = mount();
    try {
      expect(findOne(noCatalogApp.tree, "teams-role-editor-scroll")).toBeDefined();
      expect(findOne(noCatalogApp.tree, "teams-role-option-researcher")).toBeDefined();
      expect(findOne(noCatalogApp.tree, "teams-editor-validation")).toBeDefined();
      expect(textOf(findOne(noCatalogApp.tree, "teams-editor-validation"))).toContain(
        tKey("en", "teamWorkbench.catalogUnavailable"),
      );
      expect(findAll(noCatalogApp.tree, "teams-host-os-select")).toHaveLength(0);
      expect((findOne(noCatalogApp.tree, "teams-host-choice-local").props as Record<string, unknown>).selected).toBe(true);
    } finally {
      noCatalogApp.dispose();
    }

    setCatalogResponse(undefined, { isPending: true });
    const pendingApp = mount();
    try {
      expect(findOne(pendingApp.tree, "teams-roles-scroll")).toBeDefined();
      expect(findOne(pendingApp.tree, "teams-role-editor-scroll")).toBeDefined();
      expect(findOne(pendingApp.tree, "teams-editor-validation")).toBeDefined();
    } finally {
      pendingApp.dispose();
    }
  });

  it("debounces autosave with OCC revision, marks saved only after server confirms, and surfaces conflicts with reload", async () => {
    vi.useFakeTimers();
    const save = vi.fn(async (input: unknown) => ({
      teams: (input as { teams: unknown }).teams,
      saved: true,
      revision: "rev-2",
    }));
    rpcHandlers["orch.teams.save"] = save;
    const app = mount();
    try {
      findOne(app.tree, "teams-model-choice-claude-opus-4").props.onPress();
      app.render();
      app.render();
      expect(textOf(findOne(app.tree, "teams-autosave-status"))).toContain(
        tKey("en", "teamWorkbench.autosaveSaving"),
      );
      await vi.advanceTimersByTimeAsync(449);
      expect(save).not.toHaveBeenCalled();
      findOne(app.tree, "teams-thinking-choice-high").props.onPress();
      app.render();
      await vi.advanceTimersByTimeAsync(449);
      expect(save).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2);
      await flushPromises();
      expect(save).toHaveBeenCalledTimes(1);
      const firstInput = save.mock.calls[0]![0] as {
        teams: Array<{ id: string; roles: Array<{ id: string; model: string; thinking?: string }> }>;
        revision: string | null;
      };
      expect(firstInput.revision).toBe("rev-1");
      expect(firstInput.teams).toHaveLength(2);
      expect(firstInput.teams[0]!.roles[0]!.model).toBe("claude-opus-4");
      expect(firstInput.teams[0]!.roles[0]!.thinking).toBe("high");
      app.render();
      app.render();
      expect(textOf(findOne(app.tree, "teams-autosave-status"))).toContain(
        tKey("en", "teamWorkbench.autosaveSaved"),
      );
      expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ["orchestrator", "teams"] });

      // Conflict: saved:false leaves draft visible and shows reload affordance.
      const conflict = vi.fn(async (input: unknown) => ({
        teams: (input as { teams: unknown }).teams,
        saved: false,
        revision: "rev-3",
      }));
      rpcHandlers["orch.teams.save"] = conflict;
      findOne(app.tree, "teams-model-choice-claude-sonnet-4").props.onPress();
      app.render();
      await vi.advanceTimersByTimeAsync(460);
      await flushPromises();
      app.render();
      app.render();
      expect(textOf(findOne(app.tree, "teams-autosave-status"))).toContain(
        tKey("en", "teamWorkbench.autosaveConflictBadge"),
      );
      expect(textOf(findOne(app.tree, "teams-autosave-detail"))).toContain(
        tKey("en", "teamWorkbench.autosaveConflict"),
      );
      expect(findOne(app.tree, "teams-reload-btn")).toBeDefined();
      const rebaseTeams = createTeamsFixture();
      rebaseTeams[0]!.roles[0] = {
        ...rebaseTeams[0]!.roles[0],
        model: "claude-opus-4",
      } as never;
      const readTeams = vi.fn(async () => ({
        teams: rebaseTeams,
        revision: "rev-4",
        source: "settings",
      }));
      rpcHandlers["orch.teams.read"] = readTeams;
      await findOne(app.tree, "teams-reload-btn").props.onPress?.();
      await flushPromises();
      app.render();
      expect(readTeams).toHaveBeenCalledTimes(1);
      expect(textOf(findOne(app.tree, "teams-role-option-researcher"))).toContain(
        "claude-opus-4",
      );
      expect(textOf(findOne(app.tree, "teams-autosave-status"))).toContain(
        tKey("en", "teamWorkbench.autosaveIdle"),
      );
      expect(findAll(app.tree, "teams-autosave-detail")).toHaveLength(0);

      // Error: server rejection is visible and reload is available.
      rpcHandlers["orch.teams.save"] = vi.fn(async () => {
        throw new Error("disk full");
      });
      findOne(app.tree, "teams-role-id-input").props.onChangeText?.("researcher-3");
      app.render();
      await vi.advanceTimersByTimeAsync(460);
      await flushPromises();
      app.render();
      app.render();
      expect(textOf(findOne(app.tree, "teams-autosave-status"))).toContain(
        tKey("en", "teamWorkbench.autosaveErrorBadge"),
      );
      expect(textOf(findOne(app.tree, "teams-autosave-detail"))).toContain("disk full");
      expect(findOne(app.tree, "teams-reload-btn")).toBeDefined();
    } finally {
      app.dispose();
    }
  });

  it("retains a committed OCC revision when a newer edit arrives before the first response", async () => {
    vi.useFakeTimers();
    let resolveFirst!: () => void;
    let finishFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { resolveFirst = resolve; });
    const firstFinished = new Promise<void>((resolve) => { finishFirst = resolve; });
    const calls: Array<{ revision: string | null; teams: unknown[] }> = [];
    let root = "";
    rpcHandlers["orch.teams.save"] = vi.fn(async (input: { revision: string | null; teams: unknown[] }) => {
      calls.push(input);
      if (calls.length === 1) {
        if (input.revision !== "rev-1") throw new Error("first save must use initial revision");
        await firstGate;
        root = "rev-2:a1b2c3d4e5f60708";
        finishFirst();
      } else {
        if (!root) throw new Error("server write lock violation");
        // The newer edit must carry the committed revision receipt; a stale
        // rev-1 here means the first commit's OCC update was lost.
        if (input.revision !== root) throw new Error("stale revision");
        root = "rev-3:1122334455667788";
      }
      return { saved: true, teams: input.teams, revision: root };
    });
    const app = mount();
    try {
      findOne(app.tree, "teams-model-choice-claude-opus-4").props.onPress();
      app.render();
      findOne(app.tree, "teams-thinking-choice-low").props.onPress();
      app.render();
      await vi.advanceTimersByTimeAsync(450);
      await flushPromises();
      expect(calls).toHaveLength(1);

      findOne(app.tree, "teams-role-id-input").props.onChangeText?.("researcher-second");
      app.render();
      await vi.advanceTimersByTimeAsync(450);
      await flushPromises();
      // B is coalesced behind A. No ambiguous pre-commit OCC read is sent.
      expect(calls).toHaveLength(1);
      expect(calls[0]!.revision).toBe("rev-1");

      // The first save committed after B was requested. A's UI is stale, but its
      // OID/revision still belongs to this editor and must not be discarded.
      resolveFirst();
      await vi.advanceTimersByTimeAsync(1_200);
      await firstFinished;
      await flushPromises();
      app.render();
      app.render();
      expect(calls).toHaveLength(2);
      expect(calls.map((input) => ({
        revision: input.revision,
        roles: (input.teams[0] as { roles: { id: string; thinking?: string; model?: string }[] }).roles[0]!,
        status: textOf(findAll(app.tree, "teams-autosave-detail")),
      }))).toEqual([
        { revision: "rev-1", roles: expect.objectContaining({ id: "researcher", thinking: "low" }), status: "" },
        { revision: "rev-2:a1b2c3d4e5f60708", roles: expect.objectContaining({ id: "researcher-second" }), status: "" },
      ]);
      expect((calls[1]!.teams[0] as { roles: { id: string }[] }).roles[0]!.id).toBe("researcher-second");
      expect(textOf(findOne(app.tree, "teams-autosave-status"))).toContain(
        tKey("en", "teamWorkbench.autosaveSaved"),
      );
    } finally {
      app.dispose();
    }
  });

  it("resets only the selected team to native defaults, deletes roles/teams via confirmation, and keeps native team entry", async () => {
    vi.useFakeTimers();
    const save = defaultSaveHandler();
    const app = mount();
    try {
      // Delete role flow.
      findOne(app.tree, "teams-role-option-specialist").props.onPress();
      app.render();
      findOne(app.tree, "teams-role-delete-btn").props.onPress();
      app.render();
      expect(findOne(app.tree, "orch-confirm-modal")).toBeDefined();
      findOne(app.tree, "orch-confirm-modal-cancel").props.onPress();
      app.render();
      expect(findAll(app.tree, "orch-confirm-modal")).toHaveLength(0);
      expect(findOne(app.tree, "teams-role-option-specialist")).toBeDefined();

      findOne(app.tree, "teams-role-delete-btn").props.onPress();
      app.render();
      findOne(app.tree, "orch-confirm-modal-confirm").props.onPress();
      app.render();
      expect(findAll(app.tree, "teams-role-option-specialist")).toHaveLength(0);
      expect(findAll(app.tree, "teams-role-option-researcher")).toHaveLength(1);

      // Delete team via ⋯ menu.
      findOne(app.tree, "teams-more-btn").props.onPress();
      app.render();
      expect(findOne(app.tree, "teams-more-menu")).toBeDefined();
      findOne(app.tree, "teams-remove-team-btn").props.onPress();
      app.render();
      findOne(app.tree, "orch-confirm-modal-confirm").props.onPress();
      app.render();
      expect(findAll(app.tree, "teams-team-option-team-alpha")).toHaveLength(0);
      expect(findOne(app.tree, "teams-team-option-team-beta")).toBeDefined();

      // Reset to native templates through confirmation, then debounced save.
      findOne(app.tree, "teams-more-btn").props.onPress();
      app.render();
      findOne(app.tree, "teams-reset-defaults-btn").props.onPress();
      app.render();
      expect(findOne(app.tree, "orch-confirm-modal")).toBeDefined();
      findOne(app.tree, "orch-confirm-modal-cancel").props.onPress();
      app.render();
      expect(findAll(app.tree, "orch-confirm-modal")).toHaveLength(0);
      findOne(app.tree, "teams-more-btn").props.onPress();
      app.render();
      findOne(app.tree, "teams-reset-defaults-btn").props.onPress();
      app.render();
      findOne(app.tree, "orch-confirm-modal-confirm").props.onPress();
      app.render();
      const nativeRoles = normalizeWorkbenchTeams(DEFAULT_LOGICAL_TEAMS)[0]!.roles;
      for (const role of nativeRoles) {
        expect(findOne(app.tree, `teams-role-option-${role.id}`)).toBeDefined();
      }
      // Single-team reset preserves the selected team's id/name (team-beta)
      // instead of replacing all teams with standard-team defaults.
      expect(findOne(app.tree, "teams-team-option-team-beta")).toBeDefined();
      expect(findAll(app.tree, "teams-team-option-standard-team")).toHaveLength(0);
      app.render();
      await vi.advanceTimersByTimeAsync(460);
      await flushPromises();
      expect(save).toHaveBeenCalled();
      const lastInput = save.mock.calls[save.mock.calls.length - 1]![0] as {
        teams: Array<{ id: string; name: string }>;
        revision?: string | null;
      };
      expect(lastInput.teams).toHaveLength(1);
      expect(lastInput.teams[0]!.id).toBe("team-beta");
      expect(lastInput.teams[0]!.name).toBe("Beta Team");
    } finally {
      app.dispose();
    }
  });
});

describe("TeamsScreen compact Assist drawer", () => {
  it("keeps Assist behind the ⋯ menu as a flat-role valid->apply->reload flow without displacing the workbench", async () => {
    const app = mount();
    try {
      expect(findAll(app.tree, "teams-assist-card")).toHaveLength(0);
      findOne(app.tree, "teams-more-btn").props.onPress();
      app.render();
      expect(findOne(app.tree, "teams-assist-toggle-btn")).toBeDefined();
      findOne(app.tree, "teams-assist-toggle-btn").props.onPress();
      app.render();
      expect(findOne(app.tree, "teams-assist-card")).toBeDefined();
      // Main workbench remains rendered with both independent scroll views.
      expect(findOne(app.tree, "teams-workbench")).toBeDefined();
      expect(
        findAll(app.tree, "teams-roles-scroll").filter((el) => el.type === "HostScrollView"),
      ).toHaveLength(1);
      expect(
        findAll(app.tree, "teams-role-editor-scroll").filter((el) => el.type === "HostScrollView"),
      ).toHaveLength(1);

      const candidateTeams = createTeamsFixture();
      candidateTeams[0]!.roles[0] = {
        ...candidateTeams[0]!.roles[0],
        model: "claude-opus-4",
        thinking: "high",
      } as never;
      const assist = vi.fn(async () => ({
        ok: true,
        jobId: "job-7",
        status: "completed",
        mode: "patch",
        patchOps: [{ op: "update_role_field", teamId: "team-alpha", roleId: "researcher", field: "model", value: "claude-opus-4" }],
        diffSummary: [{ summary: "researcher claude-sonnet-4 -> claude-opus-4" }],
        validation: { ok: true, errors: [], warnings: ["review whenToUse"] },
        requiresApply: true,
        candidateTeams,
        teamsRevision: "rev-1",
        reply: "Updated researcher model",
      }));
      const apply = vi.fn(async () => ({
        ok: true,
        saved: true,
        teams: candidateTeams,
        teamsRevision: "rev-2",
      }));
      rpcHandlers["orch.teams.assist"] = assist;
      rpcHandlers["orch.teams.assist.apply"] = apply;

      (findOne(app.tree, "teams-assist-prompt-input").props as { onChangeText?: (value: string) => void }).onChangeText?.("Give researcher the stronger model");
      app.render();
      await findOne(app.tree, "teams-assist-send").props.onPress?.();
      await flushPromises();
      app.render();
      expect(assist).toHaveBeenCalledTimes(1);
      const assistInput = assist.mock.calls[0]![0] as Record<string, unknown>;
      expect(assistInput.message).toBe("Give researcher the stronger model");
      expect(assistInput.teamsRevision).toBe("rev-1");
      expect(assistInput.mode).toBe("patch");
      expect(findOne(app.tree, "teams-assist-validation-banner")).toBeDefined();
      expect(textOf(findOne(app.tree, "teams-assist-validation-banner"))).toContain(
        tKey("en", "teamWorkbench.assistValidationOk"),
      );
      expect(findOne(app.tree, "teams-assist-diff-list")).toBeDefined();
      expect(textOf(findOne(app.tree, "teams-assist-diff-list"))).toContain(
        "researcher claude-sonnet-4 -> claude-opus-4",
      );
      expect(findAll(app.tree, "teams-assist-recipe-cost")).toHaveLength(0);
      expect(findAll(app.tree, "teams-assist-card").length).toBeGreaterThan(0);
      // Before apply, draft still has old model.
      expect(textOf(findOne(app.tree, "teams-role-option-researcher"))).toContain(
        "claude-sonnet-4",
      );
      const applyButton = findOne(app.tree, "teams-assist-apply-btn");
      expect(applyButton.props.disabled).toBeFalsy();
      await applyButton.props.onPress?.();
      await flushPromises();
      app.render();
      expect(apply).toHaveBeenCalledTimes(1);
      expect(apply.mock.calls[0]![0]).toEqual({ jobId: "job-7", teamsRevision: "rev-1" });
      expect(textOf(findOne(app.tree, "teams-role-option-researcher"))).toContain(
        "claude-opus-4",
      );
      expect(findOne(app.tree, "teams-assist-applied")).toBeDefined();
      expect(textOf(findOne(app.tree, "teams-autosave-status"))).toContain(
        tKey("en", "teamWorkbench.autosaveSaved"),
      );
      expect(findAll(app.tree, "teams-assist-apply-btn")).toHaveLength(0);
      expect(findAll(app.tree, "teams-assist-diff-list")).toHaveLength(0);
      expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ["orchestrator", "teams"] });
      expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ["orchestrator", "catalog"] });

      findOne(app.tree, "teams-assist-close-btn").props.onPress?.();
      app.render();
      expect(findAll(app.tree, "teams-assist-card")).toHaveLength(0);
    } finally {
      app.dispose();
    }
  });

  it("disables apply for invalid Assist replies and displays validation errors", async () => {
    const app = mount();
    try {
      findOne(app.tree, "teams-more-btn").props.onPress();
      app.render();
      findOne(app.tree, "teams-assist-toggle-btn").props.onPress();
      app.render();
      const apply = vi.fn(async () => ({
        ok: true,
        saved: true,
        teams: createTeamsFixture(),
        teamsRevision: "rev-2",
      }));
      rpcHandlers["orch.teams.assist"] = vi.fn(async () => ({
        ok: true,
        jobId: "job-8",
        status: "completed",
        mode: "patch",
        patchOps: [{ op: "update_role_field", teamId: "team-alpha", roleId: "researcher", field: "model", value: "missing-model" }],
        diffSummary: [],
        validation: { ok: false, errors: ["model not installed on host"], warnings: [] },
        requiresApply: true,
        candidateTeams: createTeamsFixture(),
        teamsRevision: "rev-1",
        reply: "Tried to switch model",
      }));
      rpcHandlers["orch.teams.assist.apply"] = apply;
      (findOne(app.tree, "teams-assist-prompt-input").props as { onChangeText?: (value: string) => void }).onChangeText?.("Switch model");
      app.render();
      await findOne(app.tree, "teams-assist-send").props.onPress?.();
      await flushPromises();
      app.render();
      expect(textOf(findOne(app.tree, "teams-assist-validation-banner"))).toContain(
        tKey("en", "teamWorkbench.assistValidationFailed", {
          errors: "model not installed on host",
        }),
      );
      expect(textOf(findOne(app.tree, "teams-assist-validation-banner"))).toContain(
        "model not installed on host",
      );
      const applyButton = findOne(app.tree, "teams-assist-apply-btn");
      expect(applyButton.props.disabled).toBe(true);
      await applyButton.props.onPress?.();
      await flushPromises();
      expect(apply).not.toHaveBeenCalled();
      expect(textOf(findOne(app.tree, "teams-role-option-researcher"))).toContain(
        "claude-sonnet-4",
      );
    } finally {
      app.dispose();
    }
  });
});

describe("TeamsScreen helpers and i18n", () => {
  it("normalizes flat roles and validates missing catalog/model/host/provider without switching models", () => {
    const catalog = normalizeCatalog(createCatalog());
    expect(catalog.hosts.map((host) => host.id)).toEqual(["local", "gpu-box"]);
    const liveCatalog = normalizeCatalog({
      providers: [{
        hostId: "local",
        provider: "anthropic",
        ready: true,
        models: [
          { id: "known", label: "Known", thinkingOptions: [{ id: "high" }] },
          { id: "unsupported", label: "Unsupported", thinkingOptions: [] },
        ],
      }],
    });
    expect(liveCatalog.providers[0]?.models[0]?.thinkingOptions).toEqual(["high"]);
    expect(liveCatalog.providers[0]?.models[1]?.thinkingOptions).toEqual([]);
    expect(createCatalog().providers[0]?.models[0]).not.toHaveProperty("thinkingOptions");
    const teams = normalizeWorkbenchTeams(createTeamsFixture()) as never as Array<{
      roles: Array<{
        model: string;
        host?: string;
        provider: string;
        thinking?: string;
        rolePrompt?: string;
      }>;
    }>;
    expect(teams).toHaveLength(2);
    expect(teams[0]!.roles).toHaveLength(3);
    expect(teams[0]!.roles[0]!.thinking).toBe("medium");
    expect(teams[0]!.roles[0]!.host).toBeUndefined();
    expect(validateWorkbenchTeams(teams as never, catalog, true)).toEqual([]);
    expect(validateWorkbenchTeams([], catalog, true)).toEqual([]);

    const bad = normalizeWorkbenchTeams(createTeamsFixture()) as never as Array<{
      roles: Array<Record<string, unknown>>;
    }>;
    bad[0]!.roles[0]!.model = "ghost-model";
    bad[0]!.roles[0]!.provider = "anthropic";
    bad[0]!.roles[0]!.host = "local";
    const issues = validateWorkbenchTeams(bad as never, catalog, true);
    expect(issues.some((issue) => issue.key === "teamWorkbench.validationModelUnavailable")).toBe(true);
    expect(bad[0]!.roles[0]!.model).toBe("ghost-model");

    const duplicate = normalizeWorkbenchTeams(createTeamsFixture()) as never as Array<{
      roles: Array<Record<string, unknown>>;
    }>;
    duplicate[0]!.roles[1]!.id = "researcher";
    const duplicateIssues = validateWorkbenchTeams(duplicate as never, catalog, true);
    expect(duplicateIssues.some((issue) => issue.key === "teamWorkbench.validationRoleIdDuplicate")).toBe(true);

    expect(validateWorkbenchTeams(bad as never, catalog, false).some((issue) => issue.key === "teamWorkbench.catalogUnavailable")).toBe(true);
    expect(workbenchErrorText(new Error("boom"))).toBe("boom");
    expect(workbenchErrorText({ message: "bad" })).toBe("bad");
    expect(workbenchErrorText("plain")).toBe("plain");
    expect(createCustomRole(teams[0] as never, catalog)).toMatchObject({
      id: "custom-role",
      permissions: "read-only",
      rolePrompt: "",
    });
    // normalizeWorkbenchTeams keeps rolePrompt for direct and profile roles.
    const withPrompts = normalizeWorkbenchTeams([
      {
        ...createTeamsFixture()[0]!,
        roles: [
          {
            ...createTeamsFixture()[0]!.roles[0]!,
            rolePrompt: "  Direct prompt  ",
          },
          {
            ...createTeamsFixture()[0]!.roles[1]!,
            profileId: "local-profile",
            rolePrompt: "Profile-kept prompt",
          },
        ],
      },
    ]) as never as Array<{
      roles: Array<{ rolePrompt?: string; profileId?: string }>;
    }>;
    expect(withPrompts[0]!.roles[0]!.rolePrompt).toBe("  Direct prompt  ");
    expect(withPrompts[0]!.roles[1]!.profileId).toBe("local-profile");
    expect(withPrompts[0]!.roles[1]!.rolePrompt).toBe("Profile-kept prompt");
    expect(WORKBENCH_MODES).toEqual(["delegation", "team", "contract"]);
    expect(WORKBENCH_THINKING).toEqual(["minimal", "low", "medium", "high", "xhigh", "max"]);
  });

  it("uses en/zh teamWorkbench keys for all visible labels", () => {
    for (const key of [
      "teamWorkbench.title",
      "teamWorkbench.teamNameLabel",
      "teamWorkbench.validationTeamNameEmpty",
      "teamWorkbench.validationTeamNameDuplicate",
      "teamWorkbench.roleEditorHeading",
      "teamWorkbench.teamDefaultsEntry",
      "teamWorkbench.teamConfigHeading",
      "teamWorkbench.permissionReadOnly",
      "teamWorkbench.thinkingXHighHint",
      "teamWorkbench.assistApplyFailed",
      "teamWorkbench.validationModelUnavailable",
      "teamWorkbench.autosaveConflict",
      "teamWorkbench.stallAlertsLabel",
      "teamWorkbench.stallAlertsEnabled",
      "teamWorkbench.stallAlertsDisabled",
      "teamWorkbench.stallAlertsHint",
      "teamWorkbench.stallAlertsInactiveNotice",
      "teamWorkbench.skillMaskTeamLabel",
      "teamWorkbench.skillMaskTeamInherit",
      "teamWorkbench.skillMaskTeamOn",
      "teamWorkbench.skillMaskTeamOff",
      "teamWorkbench.skillMaskRoleLabel",
      "teamWorkbench.bulkSkillsModeEnable",
      "teamWorkbench.bulkSkillsModeDisable",
      "teamWorkbench.bulkSkillsApply",
      "teamWorkbench.rolePromptLabel",
      "teamWorkbench.rolePromptPlaceholder",
      "teamWorkbench.rolePromptHint",
      "teamWorkbench.rolePromptProfileNote",
    ] as const) {
      expect(tKey("en", key)).not.toBe(key);
      expect(tKey("zh", key)).not.toBe(key);
      expect(tKey("en", key)).not.toBe(tKey("zh", key));
    }
    mockLocale = "zh";
    const app = mount();
    try {
      expect(textOf(findOne(app.tree, "teams-autosave-status"))).toContain(
        tKey("zh", "teamWorkbench.autosaveIdle"),
      );
      expect(textOf(findOne(app.tree, "teams-role-option-researcher"))).toContain(
        tKey("zh", "teamWorkbench.permissionReadOnly"),
      );
      // No literal CJK copy is embedded in the component source.
      const rowText = textOf(findOne(app.tree, "teams-role-option-engineer"));
      expect(rowText).toContain(tKey("zh", "teamWorkbench.permissionWrite"));
    } finally {
      app.dispose();
    }
  });

  it("restores 3-tier defaultGate selector without variable name suffix and persists changes via autosave", async () => {
    vi.useFakeTimers();
    const save = vi.fn(async (input: unknown) => ({
      teams: (input as { teams: unknown }).teams,
      saved: true,
      revision: "rev-2",
    }));
      rpcHandlers["orch.teams.save"] = save;
    const app = mount();
    try {
      findOne(app.tree, "teams-team-defaults-entry").props.onPress();
      app.render();
      const gateSection = findOne(app.tree, "teams-default-gate-section");
      const sectionText = textOf(gateSection);
      expect(sectionText).toContain(tKey("en", "teamWorkbench.defaultGateLabel"));
      expect(sectionText).not.toContain("(defaultGate)");
      expect(findOne(app.tree, "teams-default-gate-auto")).toBeDefined();
      expect(findOne(app.tree, "teams-default-gate-brief-confirm")).toBeDefined();
      expect(findOne(app.tree, "teams-default-gate-risk-gate")).toBeDefined();

      findOne(app.tree, "teams-default-gate-auto").props.onPress();
      app.render();
      await vi.advanceTimersByTimeAsync(500);
      await flushPromises();

      expect(save).toHaveBeenCalledTimes(1);
      const savedTeams = (save.mock.calls[0]![0] as {
        teams: Array<{ id: string; defaultGate: string }>;
      }).teams;
      expect(savedTeams[0]!.defaultGate).toBe("auto");

      // Also verify Chinese label never appends (defaultGate).
      expect(tKey("zh", "teamWorkbench.defaultGateLabel")).not.toContain("defaultGate");
    } finally {
      app.dispose();
      vi.useRealTimers();
    }
  });

  it("normalizes boolean stallAlertsEnabled and drops non-boolean values", () => {
    const fixture = createTeamsFixture();
    const normalized = normalizeWorkbenchTeams([
      { ...fixture[0], stallAlertsEnabled: false },
      { ...fixture[1], stallAlertsEnabled: "yes" },
    ]);
    expect(normalized[0]!.stallAlertsEnabled).toBe(false);
    expect(normalized[1]).not.toHaveProperty("stallAlertsEnabled");
  });

  it("renders stall alerts switch, hides inactive mode note in L3, and saves stallAlertsEnabled via autosave", async () => {
    vi.useFakeTimers();
    const save = vi.fn(async (input: unknown) => ({
      teams: (input as { teams: unknown }).teams,
      saved: true,
      revision: "rev-2",
    }));
    rpcHandlers["orch.teams.save"] = save;
    const app = mount();
    try {
      findOne(app.tree, "teams-team-defaults-entry").props.onPress();
      app.render();
      const section = findOne(app.tree, "teams-stall-alerts-section");
      const sectionText = textOf(section);
      expect(sectionText).toContain(tKey("en", "teamWorkbench.stallAlertsLabel"));
      expect(sectionText).toContain(tKey("en", "teamWorkbench.stallAlertsHint"));
      expect(sectionText).not.toContain("(stallAlertsEnabled)");
      expect(findOne(app.tree, "teams-stall-alerts-on")).toBeDefined();
      expect(findOne(app.tree, "teams-stall-alerts-off")).toBeDefined();
      expect(findOne(app.tree, "teams-stall-alerts-on").props.selected).toBe(true);
      expect(findOne(app.tree, "teams-stall-alerts-off").props.selected).toBe(false);
      // team-alpha defaults to contract (L3), so no L0/L1 notice.
      expect(findAll(app.tree, "teams-stall-alerts-mode-note")).toHaveLength(0);

      findOne(app.tree, "teams-stall-alerts-off").props.onPress();
      app.render();
      expect(findOne(app.tree, "teams-stall-alerts-off").props.selected).toBe(true);
      expect(findOne(app.tree, "teams-stall-alerts-on").props.selected).toBe(false);
      await vi.advanceTimersByTimeAsync(500);
      await flushPromises();

      expect(save).toHaveBeenCalledTimes(1);
      const savedTeams = (save.mock.calls[0]![0] as {
        teams: Array<{ id: string; stallAlertsEnabled?: boolean }>;
      }).teams;
      expect(savedTeams[0]!.stallAlertsEnabled).toBe(false);

      findOne(app.tree, "teams-stall-alerts-on").props.onPress();
      app.render();
      await vi.advanceTimersByTimeAsync(500);
      await flushPromises();
      expect(save).toHaveBeenCalledTimes(2);
      const savedAfterOn = (save.mock.calls[1]![0] as {
        teams: Array<{ id: string; stallAlertsEnabled?: boolean }>;
      }).teams;
      expect(savedAfterOn[0]!.stallAlertsEnabled).toBe(true);
    } finally {
      app.dispose();
      vi.useRealTimers();
    }
  });

  it("shows the stall alerts L0/L1 notice only when defaultMode is none or delegation", () => {
    for (const mode of ["none", "delegation"] as const) {
      setTeamsResponse(
        createTeamsFixture().map((team, index) =>
          index === 0 ? { ...team, defaultMode: mode } : team,
        ),
        "rev-1",
      );
      const app = mount();
      try {
        findOne(app.tree, "teams-team-defaults-entry").props.onPress();
        app.render();
        expect(findAll(app.tree, "teams-stall-alerts-mode-note")).toHaveLength(1);
        expect(textOf(findOne(app.tree, "teams-stall-alerts-mode-note"))).toContain(
          tKey("en", "teamWorkbench.stallAlertsInactiveNotice"),
        );
      } finally {
        app.dispose();
      }
    }
    for (const mode of ["team", "contract"] as const) {
      setTeamsResponse(
        createTeamsFixture().map((team, index) =>
          index === 0 ? { ...team, defaultMode: mode } : team,
        ),
        "rev-1",
      );
      const app = mount();
      try {
        findOne(app.tree, "teams-team-defaults-entry").props.onPress();
        app.render();
        expect(findAll(app.tree, "teams-stall-alerts-mode-note")).toHaveLength(0);
      } finally {
        app.dispose();
      }
    }
  });

  it("normalizes team skillMaskEnabled booleans and migrates legacy role skillMaskEnabled fields out of roles", () => {
    const fixture = createTeamsFixture();
    const normalized = normalizeWorkbenchTeams([
      {
        ...fixture[0],
        skillMaskEnabled: false,
        roles: fixture[0]!.roles.map((role, idx) =>
          idx === 0
            ? { ...role, skillMaskEnabled: true }
            : idx === 1
              ? { ...role, skillMaskEnabled: "bad" }
              : { ...role, skillMaskEnabled: false, enabledSkills: ["alpha"] },
        ),
      },
      { ...fixture[1], skillMaskEnabled: "invalid" },
    ]);
    expect(normalized[0]!.skillMaskEnabled).toBe(false);
    expect(normalized[0]!.roles[0]).not.toHaveProperty("skillMaskEnabled");
    expect(normalized[0]!.roles[1]).not.toHaveProperty("skillMaskEnabled");
    expect(normalized[0]!.roles[2]).not.toHaveProperty("skillMaskEnabled");
    expect(normalized[0]!.roles[2]!.enabledSkills).toEqual(["*"]);
    expect(normalized[1]).not.toHaveProperty("skillMaskEnabled");
  });

  it("renders one team-level skill mask master toggle, no role-level mask switches, and autosaves the toggle with unmasked notices", async () => {
    vi.useFakeTimers();
    const save = defaultSaveHandler();
    const app = mount();
    try {
      findOne(app.tree, "teams-team-defaults-entry").props.onPress();
      app.render();
      expect(findAll(app.tree, "teams-skill-mask-toggle")).toHaveLength(1);
      expect(findAll(app.tree, "teams-skill-mask-toggle")[0]!.props.accessibilityState).toEqual({
        checked: true,
      });
      expect(textOf(findOne(app.tree, "teams-skill-mask-toggle-state"))).toBe(
        tKey("en", "teamWorkbench.skillMaskToggleOn"),
      );
      for (const removedID of [
        "teams-skill-mask-inherit",
        "teams-skill-mask-on",
        "teams-skill-mask-off",
        "teams-role-skill-mask-on",
        "teams-role-skill-mask-off",
        "teams-role-skill-mask-inherit",
        "teams-role-skill-mask-override-note",
      ]) {
        expect(findAll(app.tree, removedID)).toHaveLength(0);
      }

      // Turn team masking OFF: single toggle flips, state text updates, autosave persists false.
      findOne(app.tree, "teams-skill-mask-toggle").props.onPress();
      app.render();
      expect(findOne(app.tree, "teams-skill-mask-toggle").props.accessibilityState).toEqual({
        checked: false,
      });
      expect(textOf(findOne(app.tree, "teams-skill-mask-toggle-state"))).toBe(
        tKey("en", "teamWorkbench.skillMaskToggleOff"),
      );
      expect(findAll(app.tree, "teams-skill-mask-hint")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(500);
      await flushPromises();
      expect(save).toHaveBeenCalledTimes(1);
      expect(
        (save.mock.calls[0]![0] as { teams: Array<{ skillMaskEnabled?: boolean }> }).teams[0]!
          .skillMaskEnabled,
      ).toBe(false);

      // Role editor shows the unmasked notice and still has no per-role mask switches.
      findOne(app.tree, "teams-role-option-researcher").props.onPress();
      app.render();
      expect(findOne(app.tree, "teams-role-skills-unmasked-note")).toBeDefined();
      for (const removedID of [
        "teams-role-skill-mask-on",
        "teams-role-skill-mask-off",
        "teams-role-skill-mask-inherit",
        "teams-role-skill-mask-override-note",
      ]) {
        expect(findAll(app.tree, removedID)).toHaveLength(0);
      }

      // Turn team masking back ON via the master toggle: explicit true persists.
      findOne(app.tree, "teams-team-defaults-entry").props.onPress();
      app.render();
      findOne(app.tree, "teams-skill-mask-toggle").props.onPress();
      app.render();
      expect(textOf(findOne(app.tree, "teams-skill-mask-toggle-state"))).toBe(
        tKey("en", "teamWorkbench.skillMaskToggleOn"),
      );
      await vi.advanceTimersByTimeAsync(500);
      await flushPromises();
      expect(
        (save.mock.calls[1]![0] as { teams: Array<{ skillMaskEnabled?: boolean }> }).teams[0]!
          .skillMaskEnabled,
      ).toBe(true);
      findOne(app.tree, "teams-role-option-researcher").props.onPress();
      app.render();
      expect(findAll(app.tree, "teams-role-skills-unmasked-note")).toHaveLength(0);
    } finally {
      app.dispose();
      vi.useRealTimers();
    }
  });

  it("bulk enables and disables selected skills for all roles in the team template", async () => {
    vi.useFakeTimers();
    setSkillsResponse([
      { id: "alpha", name: "Alpha", description: "Alpha skill", scope: "repo", files: [] },
      { id: "beta", name: "Beta", description: "Beta skill", scope: "global", files: [] },
      { id: "gamma", name: "Gamma", description: "Gamma skill", scope: "repo", files: [] },
    ]);
    const fixture = createTeamsFixture();
    fixture[0]!.roles = fixture[0]!.roles.map((role, index) => ({
      ...role,
      enabledSkills: index === 0 ? ["gamma"] : ["alpha", "gamma"],
    }));
    setTeamsResponse(fixture, "rev-1");
    const save = defaultSaveHandler();
    const app = mount();
    try {
      findOne(app.tree, "teams-team-defaults-entry").props.onPress();
      app.render();
      expect(findOne(app.tree, "teams-bulk-skills-mode-enable").props.selected).toBe(true);
      expect(findOne(app.tree, "teams-bulk-skills-apply").props.disabled).toBe(true);

      // Select alpha & beta and enable for all roles.
      findOne(app.tree, "teams-bulk-skill-alpha").props.onPress();
      findOne(app.tree, "teams-bulk-skill-beta").props.onPress();
      app.render();
      expect(findOne(app.tree, "teams-bulk-skills-apply").props.disabled).toBe(false);
      findOne(app.tree, "teams-bulk-skills-apply").props.onPress();
      app.render();
      expect(findOne(app.tree, "teams-bulk-skills-feedback")).toBeDefined();
      await vi.advanceTimersByTimeAsync(500);
      await flushPromises();
      const afterEnable = (
        save.mock.calls[0]![0] as {
          teams: Array<{ roles: Array<{ enabledSkills?: string[] }> }>;
        }
      ).teams[0]!.roles;
      for (const role of afterEnable) {
        expect(role.enabledSkills).toEqual(["alpha", "beta", "gamma"]);
      }

      // Switch to disable mode, select gamma, and apply to all roles.
      findOne(app.tree, "teams-bulk-skills-mode-disable").props.onPress();
      findOne(app.tree, "teams-bulk-skill-gamma").props.onPress();
      app.render();
      findOne(app.tree, "teams-bulk-skills-apply").props.onPress();
      app.render();
      await vi.advanceTimersByTimeAsync(500);
      await flushPromises();
      const afterDisable = (
        save.mock.calls[1]![0] as {
          teams: Array<{ roles: Array<{ enabledSkills?: string[] }> }>;
        }
      ).teams[0]!.roles;
      for (const role of afterDisable) {
        expect(role.enabledSkills).toEqual(["alpha", "beta"]);
      }
    } finally {
      app.dispose();
      vi.useRealTimers();
    }
  });
});

describe("TeamsScreen role prompt and dynamic multiline heights", () => {
  const profileCatalog = () => ({
    ...createCatalog(),
    profiles: [
      {
        id: "local-profile",
        name: "Local Profile",
        hostId: "local",
        provider: "deepseek-harness-native",
        model: "byr/deepseek-v4.1-flash",
      },
    ],
  });

  const dispatchContentHeight = (
    app: App,
    testID: string,
    height: number,
  ): void => {
    const input = findOne(app.tree, testID);
    const onChange = (input.props as {
      onContentSizeChange?: (event: unknown) => void;
    }).onContentSizeChange;
    onChange?.({ nativeEvent: { contentSize: { height, width: 100 } } });
    app.render();
  };

  it("renders a taller multiline rolePrompt input for direct roles with dynamic clamp", () => {
    const app = mount();
    try {
      const whenInput = findOne(app.tree, "teams-role-when-to-use");
      expect((whenInput.props as Record<string, unknown>).multiline).toBe(true);
      expect(typeof whenInput.props.onContentSizeChange).toBe("function");
      expect(styleOf(app.tree, "teams-role-when-to-use")).toMatchObject({
        minHeight: 58,
        maxHeight: 200,
        height: 58,
        textAlignVertical: "top",
      });

      const promptInput = findOne(app.tree, "teams-role-prompt");
      expect((promptInput.props as Record<string, unknown>).multiline).toBe(true);
      expect((promptInput.props as Record<string, unknown>).value).toBe("");
      expect(typeof promptInput.props.onContentSizeChange).toBe("function");
      expect(styleOf(app.tree, "teams-role-prompt")).toMatchObject({
        minHeight: 120,
        maxHeight: 340,
        height: 120,
        textAlignVertical: "top",
      });
      expect(textOf(findOne(app.tree, "teams-role-prompt-hint"))).toContain(
        tKey("en", "teamWorkbench.rolePromptHint"),
      );
      expect(findAll(app.tree, "teams-role-prompt-profile-note")).toHaveLength(0);

      (promptInput.props as { onChangeText?: (value: string) => void }).onChangeText?.(
        "Prefer small surgical fixes",
      );
      app.render();
      expect(
        (findOne(app.tree, "teams-role-prompt").props as Record<string, unknown>).value,
      ).toBe("Prefer small surgical fixes");

      dispatchContentHeight(app, "teams-role-prompt", 180.2);
      expect(styleOf(app.tree, "teams-role-prompt").height).toBe(181);
      dispatchContentHeight(app, "teams-role-prompt", 999);
      expect(styleOf(app.tree, "teams-role-prompt").height).toBe(340);
      dispatchContentHeight(app, "teams-role-prompt", 10);
      expect(styleOf(app.tree, "teams-role-prompt").height).toBe(120);
      dispatchContentHeight(app, "teams-role-prompt", 172);
      expect(styleOf(app.tree, "teams-role-prompt").height).toBe(172);

      // Invalid / malformed events never overwrite the last valid measurement.
      findOne(app.tree, "teams-role-prompt").props.onContentSizeChange?.({
        nativeEvent: { contentSize: { height: -5 } },
      });
      app.render();
      findOne(app.tree, "teams-role-prompt").props.onContentSizeChange?.(undefined);
      app.render();
      expect(styleOf(app.tree, "teams-role-prompt").height).toBe(172);

      dispatchContentHeight(app, "teams-role-when-to-use", 123);
      expect(styleOf(app.tree, "teams-role-when-to-use").height).toBe(123);
      dispatchContentHeight(app, "teams-role-when-to-use", 500);
      expect(styleOf(app.tree, "teams-role-when-to-use").height).toBe(200);
      dispatchContentHeight(app, "teams-role-when-to-use", 20);
      expect(styleOf(app.tree, "teams-role-when-to-use").height).toBe(58);

      // Switching role resets both measured heights back to their minimums.
      dispatchContentHeight(app, "teams-role-when-to-use", 123);
      dispatchContentHeight(app, "teams-role-prompt", 180);
      findOne(app.tree, "teams-role-option-engineer").props.onPress?.();
      app.render();
      expect(styleOf(app.tree, "teams-role-when-to-use").height).toBe(58);
      expect(styleOf(app.tree, "teams-role-prompt").height).toBe(120);
      expect(
        (findOne(app.tree, "teams-role-prompt").props as Record<string, unknown>).value,
      ).toBe("");

      // Switching team also resets measured heights.
      dispatchContentHeight(app, "teams-role-when-to-use", 123);
      dispatchContentHeight(app, "teams-role-prompt", 180);
      findOne(app.tree, "teams-team-option-team-beta").props.onPress?.();
      app.render();
      expect(styleOf(app.tree, "teams-role-when-to-use").height).toBe(58);
      expect(styleOf(app.tree, "teams-role-prompt").height).toBe(120);
      expect(
        (findOne(app.tree, "teams-role-id-input").props as Record<string, unknown>).value,
      ).toBe("planner");
    } finally {
      app.dispose();
    }
  });

  it("uses compact min/max bounds for both multiline inputs", () => {
    mockWindowDimensions.width = 390;
    mockWindowDimensions.height = 844;
    const app = mount({ compact: true });
    try {
      expect(styleOf(app.tree, "teams-role-when-to-use")).toMatchObject({
        minHeight: 64,
        maxHeight: 160,
        height: 64,
      });
      expect(styleOf(app.tree, "teams-role-prompt")).toMatchObject({
        minHeight: 132,
        maxHeight: 280,
        height: 132,
      });
      dispatchContentHeight(app, "teams-role-when-to-use", 500);
      dispatchContentHeight(app, "teams-role-prompt", 500);
      expect(styleOf(app.tree, "teams-role-when-to-use").height).toBe(160);
      expect(styleOf(app.tree, "teams-role-prompt").height).toBe(280);
    } finally {
      app.dispose();
      mockWindowDimensions.width = 1280;
      mockWindowDimensions.height = 800;
    }
  });

  it("shows the profile note on profile binding and preserves rolePrompt when switching back to direct", () => {
    setCatalogResponse(profileCatalog());
    const app = mount();
    try {
      (findOne(app.tree, "teams-role-prompt").props as {
        onChangeText?: (value: string) => void;
      }).onChangeText?.("Keep this prompt");
      app.render();
      dispatchContentHeight(app, "teams-role-prompt", 150);
      expect(styleOf(app.tree, "teams-role-prompt").height).toBe(150);

      findOne(app.tree, "teams-role-binding-profile").props.onPress?.();
      app.render();
      expect(findAll(app.tree, "teams-role-prompt")).toHaveLength(0);
      expect(findAll(app.tree, "teams-role-prompt-hint")).toHaveLength(0);
      const note = findOne(app.tree, "teams-role-prompt-profile-note");
      expect(textOf(note)).toContain(
        tKey("en", "teamWorkbench.rolePromptProfileNote"),
      );
      expect(findOne(app.tree, "teams-role-binding-profile").props.selected).toBe(true);
      expect(findOne(app.tree, "teams-role-binding-direct").props.selected).toBe(false);

      findOne(app.tree, "teams-role-binding-direct").props.onPress?.();
      app.render();
      expect(findAll(app.tree, "teams-role-prompt-profile-note")).toHaveLength(0);
      const restored = findOne(app.tree, "teams-role-prompt");
      expect((restored.props as Record<string, unknown>).value).toBe("Keep this prompt");
      expect(styleOf(app.tree, "teams-role-prompt").height).toBe(120);
    } finally {
      app.dispose();
    }
  });

  it("autosaves rolePrompt across profile and direct switches without losing it", async () => {
    setCatalogResponse(profileCatalog());
    vi.useFakeTimers();
    const save = defaultSaveHandler();
    const app = mount();
    try {
      (findOne(app.tree, "teams-role-prompt").props as {
        onChangeText?: (value: string) => void;
      }).onChangeText?.("Persisted role prompt");
      app.render();
      findOne(app.tree, "teams-role-binding-profile").props.onPress?.();
      app.render();
      expect(findAll(app.tree, "teams-role-prompt")).toHaveLength(0);
      findOne(app.tree, "teams-role-binding-direct").props.onPress?.();
      app.render();
      expect(
        (findOne(app.tree, "teams-role-prompt").props as Record<string, unknown>).value,
      ).toBe("Persisted role prompt");

      await vi.advanceTimersByTimeAsync(500);
      await flushPromises();
      expect(save).toHaveBeenCalledTimes(1);
      const savedTeams = (save.mock.calls[0]![0] as {
        teams: Array<{ roles: Array<Record<string, unknown>> }>;
      }).teams;
      expect(savedTeams[0]!.roles[0]!.rolePrompt).toBe("Persisted role prompt");
    } finally {
      app.dispose();
      vi.useRealTimers();
    }
  });
});
