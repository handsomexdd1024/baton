import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";

type HookState = { slots: unknown[]; cursor: number; pending: number[] };
type EffectSlot = {
  deps?: unknown[];
  ran: boolean;
  cb: () => void | (() => void);
  cleanup?: () => void;
};

const hookStack: { current: HookState | null } = { current: null };
let mockLocale: "en" | "zh" = "en";
let translateImpl: (key: string, options?: Record<string, unknown>) => string = (
  key,
) => key;

const mockSettingsSave = vi.fn(
  async (_values: Record<string, unknown>, _revision: string | null) =>
    undefined as unknown,
);
const mockSettingsReset = vi.fn(async () => true);
let mockSettingsState: Record<string, unknown>;

function makeSettingsState(
  values: Record<string, unknown>,
  options?: { revision?: string | null; status?: string },
): void {
  mockSettingsState = {
    status: options?.status ?? "ready",
    values,
    revision: options?.revision ?? "rev-1",
    saving: false,
    saveError: null,
    error: null,
    save: mockSettingsSave,
    reset: mockSettingsReset,
  };
}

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
  useWindowDimensions: () => ({ width: 1280, height: 800 }),
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  ScrollView: "HostScrollView",
  TextInput: "HostTextInput",
}));

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: (definition: Record<string, unknown>) => ({
    ...definition,
    message: (key: string) => key,
  }),
  useSettings: (_definition: unknown) => mockSettingsState,
  useTranslation: (_messages: unknown) => ({
    locale: mockLocale,
    t: (key: string, options?: Record<string, unknown>) =>
      translateImpl(key, options),
  }),
}));

import { McpSettingsScreen } from "../client/screens/McpSettingsScreen.js";
import { tKey } from "../client/i18n.js";
import {
  DEFAULT_MCP_SETTINGS,
  MAX_CAPTAIN_KEEPALIVE_INTERVAL_SEC,
  MAX_SHARED_NOTE_MAX_BYTES,
  MIN_CAPTAIN_KEEPALIVE_INTERVAL_SEC,
  MIN_SHARED_NOTE_MAX_BYTES,
} from "../shared/mcp-settings.js";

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
      walk(props.children);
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
        McpSettingsScreen({
          theme: mockTheme,
          layout: { compact: options.compact ?? false },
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

function inputValue(tree: ReactElement, testID: string): string {
  return String(findOne(tree, testID).props.value ?? "");
}

function changeText(tree: ReactElement, testID: string, text: string): void {
  const input = findOne(tree, testID);
  const onChangeText = input.props.onChangeText as
    | ((value: string) => void)
    | undefined;
  if (!onChangeText) throw new Error(`Missing onChangeText on ${testID}`);
  onChangeText(text);
}

async function press(app: App, testID: string): Promise<void> {
  const el = findOne(app.tree, testID);
  const onPress = el.props.onPress as (() => void) | undefined;
  if (!onPress) throw new Error(`Missing onPress on ${testID}`);
  onPress();
  await flushPromises();
  app.render();
}

beforeEach(() => {
  mockLocale = "en";
  translateImpl = (key, options) =>
    tKey(mockLocale, key as never, options as never);
  mockSettingsSave.mockClear();
  mockSettingsReset.mockClear();
  makeSettingsState({ ...DEFAULT_MCP_SETTINGS }, { revision: "rev-7" });
});

describe("McpSettingsScreen host settings UI", () => {
  it("renders all four fields from ready settings with labels, hints and action buttons", () => {
    makeSettingsState(
      {
        mcpAdvertiseHost: "192.168.13.3",
        mcpPort: 4310,
        sharedNoteMaxBytes: 8192,
        captainKeepaliveIntervalSec: 90,
      },
      { revision: "rev-3" },
    );
    const app = mount();
    try {
      expect(findAll(app.tree, "baton-mcp-settings-screen")).toHaveLength(1);
      expect(inputValue(app.tree, "baton-mcp-advertise-host")).toBe("192.168.13.3");
      expect(inputValue(app.tree, "baton-mcp-port")).toBe("4310");
      expect(inputValue(app.tree, "baton-shared-note-max-bytes")).toBe("8192");
      expect(inputValue(app.tree, "baton-captain-keepalive-interval-sec")).toBe("90");
      expect(findOne(app.tree, "baton-mcp-save")).toBeTruthy();
      expect(findOne(app.tree, "baton-mcp-reset")).toBeTruthy();

      const text = textOf(app.tree);
      expect(text).toContain("Baton settings");
      expect(text).toContain("Advertise host");
      expect(text).toContain("Listen port");
      expect(text).toContain("Shared note max bytes");
      expect(text).toContain("1024–1048576");
      expect(text).toContain("Conductor keepalive interval (seconds)");
      expect(text).toContain("0–3600");
      expect(text).toContain("Set 0 to disable keepalive.");
      expect(text).toContain("Save");
      expect(text).toContain("Reset");
    } finally {
      app.dispose();
    }
  });

  it("edits and saves all four fields, trimming the host and preserving the settings revision", async () => {
    const app = mount();
    try {
      changeText(app.tree, "baton-mcp-advertise-host", "  192.168.13.3  ");
      changeText(app.tree, "baton-mcp-port", "4310");
      changeText(app.tree, "baton-shared-note-max-bytes", "65536");
      changeText(app.tree, "baton-captain-keepalive-interval-sec", "60");
      app.render();

      expect(inputValue(app.tree, "baton-mcp-advertise-host")).toBe("  192.168.13.3  ");
      expect(inputValue(app.tree, "baton-mcp-port")).toBe("4310");
      expect(inputValue(app.tree, "baton-shared-note-max-bytes")).toBe("65536");
      expect(inputValue(app.tree, "baton-captain-keepalive-interval-sec")).toBe("60");

      await press(app, "baton-mcp-save");
      expect(mockSettingsSave).toHaveBeenCalledTimes(1);
      expect(mockSettingsSave).toHaveBeenCalledWith(
        {
          mcpAdvertiseHost: "192.168.13.3",
          mcpPort: 4310,
          sharedNoteMaxBytes: 65536,
          captainKeepaliveIntervalSec: 60,
        },
        "rev-7",
      );
      app.render();
      expect(inputValue(app.tree, "baton-mcp-advertise-host")).toBe("192.168.13.3");
    } finally {
      app.dispose();
    }
  });

  it("blocks saving a blank host, shows the localized validation error, and recovers after a non-empty host", async () => {
    const app = mount();
    try {
      changeText(app.tree, "baton-mcp-advertise-host", "   ");
      app.render();
      await press(app, "baton-mcp-save");
      expect(mockSettingsSave).not.toHaveBeenCalled();
      expect(textOf(app.tree)).toContain("Enter a non-empty host.");

      // Port and numeric draft changes still keep valid state while host is invalid.
      changeText(app.tree, "baton-mcp-port", "4310");
      changeText(app.tree, "baton-mcp-advertise-host", " 10.0.0.5 ");
      app.render();
      await press(app, "baton-mcp-save");
      expect(mockSettingsSave).toHaveBeenCalledTimes(1);
      expect(mockSettingsSave.mock.calls[0]![0]).toMatchObject({
        mcpAdvertiseHost: "10.0.0.5",
        mcpPort: 4310,
      });
      expect(textOf(app.tree)).not.toContain("Enter a non-empty host.");
    } finally {
      app.dispose();
    }
  });

  it("enforces sharedNoteMaxBytes boundaries: rejects below 1024 and above 1048576, accepts inclusive limits", async () => {
    const app = mount();
    try {
      // Rejected low boundary: parent keeps the previous valid default.
      changeText(app.tree, "baton-shared-note-max-bytes", String(MIN_SHARED_NOTE_MAX_BYTES - 1));
      app.render();
      expect(inputValue(app.tree, "baton-shared-note-max-bytes")).toBe(
        String(DEFAULT_MCP_SETTINGS.sharedNoteMaxBytes),
      );
      await press(app, "baton-mcp-save");
      expect(mockSettingsSave.mock.calls.at(-1)![0]).toMatchObject({
        sharedNoteMaxBytes: DEFAULT_MCP_SETTINGS.sharedNoteMaxBytes,
      });

      changeText(app.tree, "baton-shared-note-max-bytes", String(MAX_SHARED_NOTE_MAX_BYTES + 1));
      app.render();
      expect(inputValue(app.tree, "baton-shared-note-max-bytes")).toBe(
        String(DEFAULT_MCP_SETTINGS.sharedNoteMaxBytes),
      );
      await press(app, "baton-mcp-save");
      expect(mockSettingsSave.mock.calls.at(-1)![0]).toMatchObject({
        sharedNoteMaxBytes: DEFAULT_MCP_SETTINGS.sharedNoteMaxBytes,
      });

      // Inclusive lower limit accepted and submitted.
      changeText(app.tree, "baton-shared-note-max-bytes", String(MIN_SHARED_NOTE_MAX_BYTES));
      app.render();
      expect(inputValue(app.tree, "baton-shared-note-max-bytes")).toBe("1024");
      await press(app, "baton-mcp-save");
      expect(mockSettingsSave.mock.calls.at(-1)![0]).toMatchObject({
        sharedNoteMaxBytes: 1024,
      });

      // Inclusive upper limit accepted and submitted.
      changeText(app.tree, "baton-shared-note-max-bytes", String(MAX_SHARED_NOTE_MAX_BYTES));
      app.render();
      expect(inputValue(app.tree, "baton-shared-note-max-bytes")).toBe("1048576");
      await press(app, "baton-mcp-save");
      expect(mockSettingsSave.mock.calls.at(-1)![0]).toMatchObject({
        sharedNoteMaxBytes: 1048576,
      });

      // Non-integer values are rejected as drafts too.
      changeText(app.tree, "baton-shared-note-max-bytes", "4096.5");
      app.render();
      expect(inputValue(app.tree, "baton-shared-note-max-bytes")).toBe("1048576");
    } finally {
      app.dispose();
    }
  });

  it("enforces captainKeepaliveIntervalSec boundaries and allows 0 to disable keepalive", async () => {
    makeSettingsState(
      {
        ...DEFAULT_MCP_SETTINGS,
        captainKeepaliveIntervalSec: 120,
      },
      { revision: "rev-7" },
    );
    const app = mount();
    try {
      expect(inputValue(app.tree, "baton-captain-keepalive-interval-sec")).toBe("120");

      // Rejected below 0 and above 3600; existing valid value remains.
      changeText(app.tree, "baton-captain-keepalive-interval-sec", String(MIN_CAPTAIN_KEEPALIVE_INTERVAL_SEC - 1));
      app.render();
      expect(inputValue(app.tree, "baton-captain-keepalive-interval-sec")).toBe("120");

      changeText(app.tree, "baton-captain-keepalive-interval-sec", String(MAX_CAPTAIN_KEEPALIVE_INTERVAL_SEC + 1));
      app.render();
      expect(inputValue(app.tree, "baton-captain-keepalive-interval-sec")).toBe("120");
      await press(app, "baton-mcp-save");
      expect(mockSettingsSave.mock.calls.at(-1)![0]).toMatchObject({
        captainKeepaliveIntervalSec: 120,
      });

      // 0 is accepted explicitly and saved as 0, never replaced by the default.
      changeText(app.tree, "baton-captain-keepalive-interval-sec", "0");
      app.render();
      expect(inputValue(app.tree, "baton-captain-keepalive-interval-sec")).toBe("0");
      await press(app, "baton-mcp-save");
      expect(mockSettingsSave.mock.calls.at(-1)![0]).toMatchObject({
        captainKeepaliveIntervalSec: 0,
      });

      // Inclusive upper boundary accepted.
      changeText(app.tree, "baton-captain-keepalive-interval-sec", "3600");
      app.render();
      expect(inputValue(app.tree, "baton-captain-keepalive-interval-sec")).toBe("3600");
      await press(app, "baton-mcp-save");
      expect(mockSettingsSave.mock.calls.at(-1)![0]).toMatchObject({
        captainKeepaliveIntervalSec: 3600,
      });
    } finally {
      app.dispose();
    }
  });

  it("resets edited fields to DEFAULT_MCP_SETTINGS and saves the defaults", async () => {
    const app = mount();
    try {
      changeText(app.tree, "baton-mcp-advertise-host", "192.168.13.3");
      changeText(app.tree, "baton-mcp-port", "4310");
      changeText(app.tree, "baton-shared-note-max-bytes", "65536");
      changeText(app.tree, "baton-captain-keepalive-interval-sec", "30");
      app.render();
      await press(app, "baton-mcp-save");
      expect(mockSettingsSave).toHaveBeenCalledTimes(1);

      await press(app, "baton-mcp-reset");
      expect(mockSettingsReset).toHaveBeenCalledTimes(1);
      app.render();
      expect(inputValue(app.tree, "baton-mcp-advertise-host")).toBe(
        DEFAULT_MCP_SETTINGS.mcpAdvertiseHost,
      );
      expect(inputValue(app.tree, "baton-mcp-port")).toBe(
        String(DEFAULT_MCP_SETTINGS.mcpPort),
      );
      expect(inputValue(app.tree, "baton-shared-note-max-bytes")).toBe(
        String(DEFAULT_MCP_SETTINGS.sharedNoteMaxBytes),
      );
      expect(inputValue(app.tree, "baton-captain-keepalive-interval-sec")).toBe(
        String(DEFAULT_MCP_SETTINGS.captainKeepaliveIntervalSec),
      );

      await press(app, "baton-mcp-save");
      expect(mockSettingsSave).toHaveBeenCalledTimes(2);
      expect(mockSettingsSave.mock.calls.at(-1)).toEqual([
        DEFAULT_MCP_SETTINGS,
        "rev-7",
      ]);
    } finally {
      app.dispose();
    }
  });
});
