import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ResolvedAgentProfile,
  SpawnAgentSpec,
} from "@baton/server";
import type { RoleRouteEndpoint } from "@baton/protocol";
import { capturing, clearLivePaseo, type PaseoApi } from "../server/live-paseo.js";
import {
  PaseoHostDriver,
  selectMemberModeId,
} from "../server/paseo-driver.js";

type Mode = {
  readonly id: string;
  readonly label: string;
  readonly colorTier?: string;
  readonly isUnattended?: boolean;
};

const RWORKER_MODES: Mode[] = [
  { id: "ask", label: "Ask", isUnattended: false },
  { id: "auto", label: "Auto", isUnattended: true },
  { id: "plan", label: "Plan", isUnattended: false },
];

const ANTIGRAVITY_MODES: Mode[] = [
  { id: "default", label: "Default", isUnattended: false },
  { id: "accept-edits", label: "Accept Edits", isUnattended: false },
  { id: "auto", label: "Auto", isUnattended: false },
  { id: "plan", label: "Plan", isUnattended: false },
  { id: "full-access", label: "Full Access", isUnattended: true },
];

const DSH_PI_MODES: Mode[] = [
  { id: "standard", label: "Standard" },
  { id: "chat", label: "Chat" },
  { id: "ptc", label: "PTC" },
  { id: "minimal", label: "Minimal" },
  { id: "cordis", label: "Cordis" },
];

const TEST_CWD = "/tmp/member-mode-selection-demo";

function makeEndpoint(
  overrides: Partial<RoleRouteEndpoint> = {},
): RoleRouteEndpoint {
  return {
    provider: "rworker",
    model: "deepseek-v4.1-flash-coder",
    ...overrides,
  };
}

function makeSpec(overrides: Partial<SpawnAgentSpec> = {}): SpawnAgentSpec {
  return {
    runId: "run-mode-test",
    role: "engineer-1",
    hostId: "local",
    workspaceId: "ws-1",
    cwd: TEST_CWD,
    endpoint: makeEndpoint(),
    transportMode: "direct-mcp",
    systemPrompt: "member prompt",
    initialPrompt: "implement the task",
    env: {},
    labels: {},
    effectivePermissions: { permissions: "write", allowBash: true },
    ...overrides,
  };
}

function makeProfile(
  overrides: Partial<ResolvedAgentProfile> = {},
): ResolvedAgentProfile {
  return {
    id: "profile-1",
    hostId: "local",
    provider: "rworker",
    launch: { provider: "rworker/deepseek-v4.1-flash-coder" },
    ...overrides,
  };
}

type FakeProviders = {
  snapshot?: ReturnType<typeof vi.fn>;
  listModes?: ReturnType<typeof vi.fn>;
};

function makeApi(options: {
  providers?: FakeProviders;
  createCalls?: Array<Record<string, unknown>>;
}): PaseoApi {
  const createCalls = options.createCalls ?? [];
  const handle = {
    id: "ag-member-1",
    cwd: TEST_CWD,
    workspaceId: "ws-1",
    current: () => ({
      id: "ag-member-1",
      cwd: TEST_CWD,
      workspaceId: "ws-1",
      status: "idle",
    }),
    refresh: async () => ({
      agent: {
        id: "ag-member-1",
        cwd: TEST_CWD,
        workspaceId: "ws-1",
        status: "idle",
      },
    }),
  };
  const api = {
    agents: {
      subscribe: () => () => undefined,
      ref: (id: string) => ({ id, current: () => null }),
      list: async () => [],
      create: async (opts: Record<string, unknown>) => {
        createCalls.push(opts);
        return handle;
      },
    },
    hosts: { list: async () => ({ self: { id: "local", label: "Local" }, hosts: [] }) },
    ...(options.providers !== undefined ? { providers: options.providers } : {}),
  };
  return api as unknown as PaseoApi;
}

async function spawnWith(options: {
  spec?: Partial<SpawnAgentSpec>;
  providers?: FakeProviders;
}): Promise<{
  config: Record<string, unknown>;
  degraded: string[];
  driver: PaseoHostDriver;
}> {
  const createCalls: Array<Record<string, unknown>> = [];
  const api = makeApi({
    providers: options.providers,
    createCalls,
  });
  capturing(api);
  const driver = new PaseoHostDriver({ pollIntervalMs: 0 });
  const result = await driver.spawnAgent(makeSpec(options.spec));
  expect(createCalls).toHaveLength(1);
  const config = (createCalls[0]!.config ?? {}) as Record<string, unknown>;
  return { config, degraded: result.degraded, driver };
}

afterEach(() => {
  clearLivePaseo();
  vi.restoreAllMocks();
});

describe("selectMemberModeId", () => {
  it("selects rworker's unattended mode for write+bash and read-only+bash, but not read-only without bash", () => {
    expect(
      selectMemberModeId(RWORKER_MODES, {
        permissions: "write",
        allowBash: true,
      }),
    ).toBe("auto");
    expect(
      selectMemberModeId(RWORKER_MODES, {
        permissions: "read-only",
        allowBash: true,
      }),
    ).toBe("auto");
    expect(
      selectMemberModeId(RWORKER_MODES, {
        permissions: "read-only",
        allowBash: false,
      }),
    ).toBeNull();
  });

  it("prefers isUnattended full-access over antigravity's non-unattended auto", () => {
    expect(
      selectMemberModeId(ANTIGRAVITY_MODES, {
        permissions: "write",
        allowBash: true,
      }),
    ).toBe("full-access");
    expect(
      selectMemberModeId(ANTIGRAVITY_MODES, {
        permissions: "read-only",
        allowBash: true,
      }),
    ).toBe("full-access");
  });

  it("never selects a mode that explicitly declares isUnattended: false", () => {
    const modes: Mode[] = [
      { id: "auto", label: "Auto", isUnattended: false },
      { id: "full-access", label: "Full Access", isUnattended: false },
      { id: "bypassPermissions", label: "Bypass", isUnattended: false },
    ];
    expect(
      selectMemberModeId(modes, { permissions: "write", allowBash: true }),
    ).toBeNull();
    expect(
      selectMemberModeId(modes, { permissions: "write", allowBash: false }),
    ).toBeNull();
  });

  it("matches legacy providers without isUnattended metadata via the fallback id lists", () => {
    expect(
      selectMemberModeId(
        [{ id: "bypassPermissions", label: "Bypass" }],
        { permissions: "write", allowBash: true },
      ),
    ).toBe("bypassPermissions");
    expect(
      selectMemberModeId([{ id: "auto", label: "Auto" }], {
        permissions: "read-only",
        allowBash: true,
      }),
    ).toBe("auto");
    expect(
      selectMemberModeId([{ id: "accept_edits", label: "Accept Edits" }], {
        permissions: "write",
        allowBash: false,
      }),
    ).toBe("accept_edits");
  });

  it("does not use accept-edits modes when bash is allowed", () => {
    const modes: Mode[] = [
      { id: "accept-edits", label: "Accept Edits" },
      { id: "auto-edit", label: "Auto Edit" },
    ];
    expect(
      selectMemberModeId(modes, { permissions: "write", allowBash: true }),
    ).toBeNull();
    expect(
      selectMemberModeId(
        [
          { id: "ask", label: "Ask", isUnattended: false },
          { id: "accept-edits", label: "Accept Edits" },
        ],
        { permissions: "write", allowBash: false },
      ),
    ).toBe("accept-edits");
  });

  it("returns null for dsh-pi modes, missing/empty modes, and undefined effectivePermissions", () => {
    expect(
      selectMemberModeId(DSH_PI_MODES, {
        permissions: "write",
        allowBash: true,
      }),
    ).toBeNull();
    expect(
      selectMemberModeId(undefined, { permissions: "write", allowBash: true }),
    ).toBeNull();
    expect(
      selectMemberModeId([], { permissions: "write", allowBash: true }),
    ).toBeNull();
    expect(selectMemberModeId(RWORKER_MODES, undefined)).toBeNull();
  });
});

describe("PaseoHostDriver.spawnAgent member mode selection", () => {
  it("injects rworker's auto mode for flat write roles via providers.snapshot()", async () => {
    const snapshot = vi.fn(async () => ({
      entries: [{ provider: "rworker", modes: RWORKER_MODES }],
    }));
    const { config, driver } = await spawnWith({
      providers: { snapshot },
    });

    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(config.modeId).toBe("auto");
    driver.dispose();
  });

  it("falls back to providers.listModes() when snapshot has no modes for the provider", async () => {
    const snapshot = vi.fn(async () => ({
      entries: [{ provider: "other-provider", modes: RWORKER_MODES }],
    }));
    const listModes = vi.fn(async () => ({ modes: RWORKER_MODES }));
    const { config, driver } = await spawnWith({
      providers: { snapshot, listModes },
    });

    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(listModes).toHaveBeenCalledWith("rworker");
    expect(config.modeId).toBe("auto");
    driver.dispose();
  });

  it("injects full-access for flat antigravity-deep write roles", async () => {
    const snapshot = vi.fn(async () => ({
      entries: [
        { provider: "rworker", modes: RWORKER_MODES },
        { provider: "antigravity-deep", modes: ANTIGRAVITY_MODES },
      ],
    }));
    const { config, driver } = await spawnWith({
      spec: {
        endpoint: makeEndpoint({ provider: "antigravity-deep", model: "deep" }),
      },
      providers: { snapshot },
    });

    expect(config.modeId).toBe("full-access");
    driver.dispose();
  });

  it("does not inject modeId for read-only roles without bash and does not probe providers", async () => {
    const snapshot = vi.fn(async () => ({
      entries: [{ provider: "rworker", modes: RWORKER_MODES }],
    }));
    const { config, driver } = await spawnWith({
      spec: {
        effectivePermissions: { permissions: "read-only", allowBash: false },
      },
      providers: { snapshot },
    });

    expect(snapshot).not.toHaveBeenCalled();
    expect(config.modeId).toBeUndefined();
    driver.dispose();
  });

  it("preserves an explicit spec.profile modeId without overwriting it", async () => {
    const snapshot = vi.fn(async () => ({
      entries: [{ provider: "rworker", modes: RWORKER_MODES }],
    }));
    const { config, driver } = await spawnWith({
      spec: {
        profile: makeProfile({
          launch: { provider: "rworker/deepseek-v4.1-flash-coder", modeId: "agent" },
        }),
      },
      providers: { snapshot },
    });

    expect(snapshot).not.toHaveBeenCalled();
    expect(config.modeId).toBe("agent");
    driver.dispose();
  });

  it("injects an unattended mode for a write-permission spec.profile without an explicit modeId, probing profile.provider", async () => {
    const snapshot = vi.fn(async () => ({
      entries: [
        { provider: "endpoint-provider", modes: DSH_PI_MODES },
        { provider: "rworker", modes: RWORKER_MODES },
      ],
    }));
    const { config, driver } = await spawnWith({
      spec: {
        endpoint: makeEndpoint({ provider: "endpoint-provider", model: "m" }),
        profile: makeProfile(),
      },
      providers: { snapshot },
    });

    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(config.modeId).toBe("auto");
    driver.dispose();
  });

  it("degrades gracefully when the providers API is missing", async () => {
    const { config, driver } = await spawnWith({});

    expect(config.modeId).toBeUndefined();
    driver.dispose();
  });

  it("degrades gracefully when provider probing throws", async () => {
    const snapshot = vi.fn(async () => {
      throw new Error("providers snapshot unavailable");
    });
    const { config, degraded, driver } = await spawnWith({
      providers: { snapshot },
    });

    expect(config.modeId).toBeUndefined();
    expect(
      degraded.some((note) => note.startsWith("member-mode-probe:")),
    ).toBe(true);
    expect(
      driver.degradations.some((note) => note.includes("member-mode-probe")),
    ).toBe(true);
    driver.dispose();
  });
});
