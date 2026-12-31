import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  STALL_TRIAGE_RESULT_JSON_SCHEMA,
  type AgentRef,
  type RoleRouteEndpoint,
} from "@baton/protocol";
import type {
  AgentActivitySnapshot,
  HostDriver,
  OrchestratorEngine,
  StatelessTriageRequest,
  ToolRouter,
} from "@baton/server";
import type {
  PluginHookAgent,
  PluginHookContext,
  PluginServerContext,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { DEFAULT_LOGICAL_TEAMS } from "../shared/settings.js";
import {
  isSidecarAgent,
  registerOrchestratorHooks,
  SIDECAR_LABEL_VALUE,
  SIDECAR_METADATA_KEY,
  SIDECAR_METADATA_VALUE,
} from "../server/hooks.js";
import {
  capturing,
  clearLivePaseo,
  type PaseoApi,
} from "../server/live-paseo.js";
import {
  PaseoHostDriver,
  selectSafeSidecarModeId,
} from "../server/paseo-driver.js";
import {
  buildThinkingCatalogFromSnapshot,
  sanitizeThinkingOption,
} from "../server/thinking-options.js";

function makeRef(agentId = "agent-1", hostId = "local", workspaceId = "ws-1"): AgentRef {
  return { hostId, workspaceId, agentId };
}

function makeEndpoint(overrides: Partial<RoleRouteEndpoint> = {}): RoleRouteEndpoint {
  return {
    provider: "deepseek-harness-native",
    model: "byr/deepseek-v4.1-flash-fast",
    thinking: "medium",
    ...overrides,
  };
}

function makeTriageRequest(
  overrides: Partial<StatelessTriageRequest> = {},
): StatelessTriageRequest {
  return {
    hostId: "local",
    endpoint: makeEndpoint(),
    systemPrompt: "Return strict JSON matching schema.",
    userPayload: "<untrusted_member_trace>sample</untrusted_member_trace>",
    outputSchema: STALL_TRIAGE_RESULT_JSON_SCHEMA,
    timeoutMs: 10_000,
    ...overrides,
  };
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

afterEach(() => {
  clearLivePaseo();
  vi.restoreAllMocks();
});

describe("Wave 2B: flat standard-team role defaults", () => {
  it("declares flat standard-team roles with direct provider/model/thinking and read-only review boundaries", () => {
    for (const team of DEFAULT_LOGICAL_TEAMS) {
      expect(team.roles.length).toBeGreaterThan(0);
      for (const role of team.roles) {
        expect(role.provider).toBeTruthy();
        expect(role.model).toBeTruthy();
        expect(role.maxConcurrency).toBeGreaterThan(0);
        expect(Array.isArray(role.enabledInModes)).toBe(true);
      }
      const reviewer = team.roles.find((role) => role.id === "reviewer");
      expect(reviewer).toBeDefined();
      expect(reviewer?.permissions).toBe("read-only");
      expect(reviewer?.allowBash).not.toBe(true);
      const specialist = team.roles.find((role) => role.id === "specialist");
      expect(specialist).toBeDefined();
      expect(specialist?.permissions).toBe("read-only");
    }
  });
});

describe("Wave 2B: sanitizeThinkingOption helper", () => {
  it("validates and clears unsupported thinking options without side effects", () => {
    const catalog = buildThinkingCatalogFromSnapshot([
      {
        provider: "prov-a",
        enabled: true,
        status: "ready",
        models: [
          {
            id: "model-1",
            isSelectable: true,
            thinkingOptions: [{ id: "low" }, { id: "medium" }],
          },
          {
            id: "model-no-thinking",
            isSelectable: true,
            thinkingOptions: [],
          },
        ],
      },
      {
        provider: "prov-disabled",
        enabled: false,
        status: "ready",
        models: [{ id: "m", thinkingOptions: [{ id: "high" }] }],
      },
    ]);

    expect(catalog.has("prov-disabled")).toBe(false);
    expect(
      sanitizeThinkingOption({
        thinkingCatalog: catalog,
        provider: "prov-a",
        model: "model-1",
        desired: "medium",
      }),
    ).toEqual({ thinking: "medium", cleared: false });

    expect(
      sanitizeThinkingOption({
        thinkingCatalog: catalog,
        provider: "prov-a",
        model: "model-1",
        desired: "xhigh",
      }),
    ).toEqual({ thinking: undefined, cleared: true });

    expect(
      sanitizeThinkingOption({
        thinkingCatalog: catalog,
        provider: "prov-a",
        model: "model-no-thinking",
        desired: "low",
      }),
    ).toEqual({ thinking: undefined, cleared: true });

    expect(
      sanitizeThinkingOption({
        thinkingCatalog: catalog,
        provider: "unknown-prov",
        model: "m",
        desired: "low",
        supportsReasoningEffort: false,
      }),
    ).toEqual({ thinking: undefined, cleared: true });

    expect(
      sanitizeThinkingOption({
        thinkingCatalog: catalog,
        provider: "unknown-prov",
        model: "m",
        desired: "low",
        supportsReasoningEffort: true,
      }),
    ).toEqual({ thinking: "low", cleared: false });

    expect(
      sanitizeThinkingOption({
        thinkingCatalog: catalog,
        provider: "prov-a",
        model: "model-1",
        desired: "   ",
      }),
    ).toEqual({ thinking: undefined, cleared: false });
  });
});

describe("Wave 2B: PaseoHostDriver telemetry & readRecentActivities", () => {
  it("reads contextWindowUsedTokens first, then falls back to inputTokens, else null", async () => {
    let snapshot: Record<string, unknown> | null = {
      id: "agent-1",
      lastUsage: { contextWindowUsedTokens: 4200, inputTokens: 1800 },
    };
    const mockApi = {
      agents: {
        ref: () => ({
          current: () => snapshot,
          refresh: vi.fn(async () => (snapshot ? { agent: snapshot } : null)),
        }),
        subscribe: () => () => {},
      },
      hosts: { list: vi.fn() },
    } as unknown as PaseoApi;

    capturing(mockApi);
    const driver = new PaseoHostDriver({ pollIntervalMs: 0 });
    const hostDriver: HostDriver = driver;

    expect(await hostDriver.getAgentContextTokens!(makeRef())).toBe(4200);

    snapshot = { id: "agent-1", lastUsage: { inputTokens: 1950 } };
    expect(await driver.getAgentContextTokens(makeRef())).toBe(1950);

    snapshot = {
      id: "agent-1",
      lastUsage: { contextWindowUsedTokens: Number.NaN, inputTokens: 900 },
    };
    expect(await driver.getAgentContextTokens(makeRef())).toBe(900);

    snapshot = { id: "agent-1" };
    expect(await driver.getAgentContextTokens(makeRef())).toBeNull();

    snapshot = null;
    expect(await driver.getAgentContextTokens(makeRef())).toBeNull();
    driver.dispose();
  });

  it("returns null from getAgentContextTokens when remote host is offline", async () => {
    const mockApi = {
      hosts: {
        list: vi.fn(async () => ({
          self: { serverId: "self-id", label: "Self" },
          hosts: [
            {
              registrationId: "reg-1",
              serverId: "remote-1",
              label: "win-box",
              enabled: true,
              status: "offline",
              metadata: {},
            },
          ],
        })),
      },
      agents: { subscribe: () => () => {} },
    } as unknown as PaseoApi;

    capturing(mockApi);
    const driver = new PaseoHostDriver({ pollIntervalMs: 0 });
    expect(await driver.getAgentContextTokens(makeRef("a1", "win-box"))).toBeNull();
    driver.dispose();
  });

  it("fetches single-page tail timeline, clamps limit to 40, filters inbox messages, and normalizes items", async () => {
    const refetch = vi.fn(async () => ({
      agent: {
        id: "agent-1",
        activeTurn: { turnId: "turn-99", startedAt: "2026-12-30T02:00:00Z" },
        lastUsage: { contextWindowUsedTokens: 8123 },
      },
      hasOlder: true,
      startCursor: { epoch: "e1", seq: 10 },
      entries: [
        {
          provider: "antigravity",
          timestamp: "2026-12-30T02:00:01Z",
          seqStart: 10,
          seqEnd: 10,
          sourceSeqRanges: [],
          collapsed: [],
          item: {
            type: "user_message",
            text: "<orchestrator_inbox count=\"1\">hidden</orchestrator_inbox>",
          },
        },
        {
          provider: "antigravity",
          timestamp: "2026-12-30T02:00:02Z",
          seqStart: 11,
          seqEnd: 11,
          sourceSeqRanges: [],
          collapsed: [],
          item: {
            type: "user_message",
            text: "Please inspect the auth middleware.",
          },
        },
        {
          provider: "antigravity",
          timestamp: "2026-12-30T02:00:03Z",
          seqStart: 12,
          seqEnd: 12,
          sourceSeqRanges: [],
          collapsed: [],
          item: {
            type: "reasoning",
            text: "BEGIN_LONG_THOUGHT_" + "x".repeat(120) + "_END_TAIL",
          },
        },
        {
          provider: "antigravity",
          timestamp: "2026-12-30T02:00:04Z",
          seqStart: 13,
          seqEnd: 13,
          sourceSeqRanges: [],
          collapsed: [],
          item: {
            type: "tool_call",
            callId: "c1",
            name: "read_file",
            status: "completed",
            error: null,
            detail: {
              type: "read",
              filePath: "packages/server/src/engine.ts",
              content: "export class OrchestratorEngine {}",
            },
          },
        },
        {
          provider: "antigravity",
          timestamp: "2026-12-30T02:00:05Z",
          seqStart: 14,
          seqEnd: 14,
          sourceSeqRanges: [],
          collapsed: [],
          item: {
            type: "tool_call",
            callId: "c2",
            name: "shell",
            status: "failed",
            error: "ENOENT: missing file",
            detail: {
              type: "shell",
              command: "cat missing.ts",
              exitCode: 1,
            },
          },
        },
        {
          provider: "antigravity",
          timestamp: "2026-12-30T02:00:06Z",
          seqStart: 15,
          seqEnd: 15,
          sourceSeqRanges: [],
          collapsed: [],
          item: {
            type: "assistant_message",
            text: "Investigating engine dispatch flow.",
          },
        },
        {
          provider: "antigravity",
          timestamp: "2026-12-30T02:00:07Z",
          seqStart: 16,
          seqEnd: 16,
          sourceSeqRanges: [],
          collapsed: [],
          item: {
            type: "error",
            message: "Transient upstream failure",
          },
        },
      ],
    }));

    const mockApi = {
      agents: {
        ref: () => ({
          current: () => null,
          timeline: { refetch },
        }),
        subscribe: () => () => {},
      },
      hosts: { list: vi.fn() },
    } as unknown as PaseoApi;

    capturing(mockApi);
    const driver = new PaseoHostDriver({ pollIntervalMs: 0 });
    const snapshot: AgentActivitySnapshot | null =
      await driver.readRecentActivities(makeRef(), {
        limit: 200,
        maxCharsPerItem: 40,
      });

    expect(refetch).toHaveBeenCalledTimes(1);
    expect(refetch).toHaveBeenCalledWith({
      direction: "tail",
      limit: 40,
      projection: "projected",
    });
    expect(snapshot).not.toBeNull();
    expect(snapshot!.latestSeqEnd).toBe(16);
    expect(snapshot!.activeTurnId).toBe("turn-99");
    expect(snapshot!.contextTokens).toBe(8123);
    expect(snapshot!.hasCompletedNonErrorToolCallInTail).toBe(true);
    expect(snapshot!.truncated).toBe(true);

    // Filtered `<orchestrator_inbox` user message must be absent.
    expect(
      snapshot!.activities.some((item) =>
        item.text.includes("orchestrator_inbox"),
      ),
    ).toBe(false);

    const thinking = snapshot!.activities.find((a) => a.kind === "thinking");
    expect(thinking).toBeDefined();
    expect(thinking!.text.endsWith("_END_TAIL")).toBe(true);
    expect(thinking!.text.length).toBeLessThanOrEqual(40);

    const readCall = snapshot!.activities.find(
      (a) => a.kind === "tool_call" && a.name === "read_file",
    );
    const readResult = snapshot!.activities.find(
      (a) => a.kind === "tool_result" && a.name === "read_file",
    );
    expect(readCall?.status).toBe("completed");
    expect(readResult?.text).toContain("OrchestratorEngine");

    const shellResult = snapshot!.activities.find(
      (a) => a.kind === "tool_result" && a.name === "shell",
    );
    expect(shellResult?.status).toBe("failed");
    expect(shellResult?.text).toContain("ENOENT");

    expect(
      snapshot!.activities.some((a) => a.kind === "error" && a.text.includes("Transient")),
    ).toBe(true);
    driver.dispose();
  });

  it("sets hasCompletedNonErrorToolCallInTail=false when tail only contains failed/running tool calls", async () => {
    const mockApi = {
      agents: {
        ref: () => ({
          current: () => null,
          timeline: {
            refetch: vi.fn(async () => ({
              agent: null,
              hasOlder: false,
              entries: [
                {
                  provider: "p",
                  timestamp: "2026-12-30T02:00:01Z",
                  seqStart: 1,
                  seqEnd: 1,
                  sourceSeqRanges: [],
                  collapsed: [],
                  item: {
                    type: "tool_call",
                    callId: "c1",
                    name: "grep",
                    status: "failed",
                    error: "boom",
                    detail: { type: "search", query: "foo" },
                  },
                },
                {
                  provider: "p",
                  timestamp: "2026-12-30T02:00:02Z",
                  seqStart: 2,
                  seqEnd: 2,
                  sourceSeqRanges: [],
                  collapsed: [],
                  item: {
                    type: "tool_call",
                    callId: "c2",
                    name: "read_file",
                    status: "running",
                    error: null,
                    detail: { type: "read", filePath: "a.ts" },
                  },
                },
              ],
            })),
          },
        }),
        subscribe: () => () => {},
      },
      hosts: { list: vi.fn() },
    } as unknown as PaseoApi;

    capturing(mockApi);
    const driver = new PaseoHostDriver({ pollIntervalMs: 0 });
    const snapshot = await driver.readRecentActivities(makeRef(), {
      limit: 10,
      maxCharsPerItem: 120,
    });
    expect(snapshot?.hasCompletedNonErrorToolCallInTail).toBe(false);
    expect(snapshot?.truncated).toBe(false);
    driver.dispose();
  });
});

describe("Wave 2B: PaseoHostDriver.runStatelessTriage sandbox contracts", () => {
  it("selectSafeSidecarModeId picks lowest-privilege non-unattended mode and rejects unattended-only", () => {
    expect(
      selectSafeSidecarModeId([
        { id: "bypassPermissions", label: "Bypass", isUnattended: true },
        { id: "default", label: "Default", colorTier: "safe" },
        { id: "plan", label: "Planning", colorTier: "planning" },
      ]),
    ).toBe("plan");

    expect(
      selectSafeSidecarModeId([
        { id: "bypassPermissions", label: "Bypass", isUnattended: true },
      ]),
    ).toBeNull();

    expect(
      selectSafeSidecarModeId([
        { id: "yolo", label: "YOLO Mode" },
        { id: "danger-zone", label: "Danger", colorTier: "dangerous" },
        { id: "auto-approve", label: "Auto Approve" },
      ]),
    ).toBeNull();

    expect(
      selectSafeSidecarModeId([
        { id: "agent", label: "Agent", colorTier: "moderate" },
        { id: "custom-mode", label: "Custom" },
        { id: "default-unrestricted", label: "Default Unrestricted" },
      ]),
    ).toBeNull();

    expect(selectSafeSidecarModeId([])).toBeNull();
    expect(selectSafeSidecarModeId(undefined)).toBeNull();
  });

  it("enforces all 4 sandbox contracts, sanitizes thinking, cleans tmpDir, and archives handle", async () => {
    let capturedCreateOpts: Record<string, unknown> | null = null;
    const archive = vi.fn(async () => ({ archivedAt: "2026-12-30T02:01:00Z" }));
    const workspaceArchive = vi.fn(async () => ({ archivedAt: "2026-12-30T02:01:01Z" }));
    const reload = vi.fn(async () => null);
    const waitForFinish = vi.fn(async () => ({
      status: "idle" as const,
      final: null,
      error: null,
      lastMessage: JSON.stringify({
        classification: "productive_deep_read",
        confidence: 0.88,
        recommendedAction: "grace_wait",
        summary: "Making forward progress reading core files.",
        evidence: ["seq#1 read_file engine.ts"],
        suspectedLoopPattern: null,
      }),
    }));
    const run = vi.fn();
    const create = vi.fn(async (opts: Record<string, unknown>) => {
      capturedCreateOpts = opts;
      expect(await pathExists(String(opts.cwd))).toBe(true);
      return {
        id: "sidecar-1",
        workspaceId: "bg-ws-1",
        run,
        waitForFinish,
        reload,
        archive,
      };
    });

    const mockApi = {
      providers: {
        snapshot: vi.fn(async () => ({
          entries: [
            {
              provider: "deepseek-harness-native",
              status: "ready",
              enabled: true,
              models: [
                {
                  id: "byr/deepseek-v4.1-flash-fast",
                  isSelectable: true,
                  thinkingOptions: [{ id: "low" }], // "medium" unsupported -> must be cleared
                },
              ],
              modes: [
                { id: "bypassPermissions", label: "Bypass", isUnattended: true },
                { id: "planning", label: "Planning", colorTier: "planning" },
                { id: "default", label: "Default", colorTier: "safe" },
              ],
            },
          ],
        })),
      },
      agents: {
        create,
        subscribe: () => () => {},
      },
      workspaces: {
        archive: workspaceArchive,
      },
      hosts: { list: vi.fn() },
    } as unknown as PaseoApi;

    capturing(mockApi);
    const driver = new PaseoHostDriver({ pollIntervalMs: 0, now: () => 1000 });
    const req = makeTriageRequest();
    const result = await driver.runStatelessTriage(req);

    expect(result).not.toBeNull();
    expect(result!.endpointUsed.provider).toBe("deepseek-harness-native");
    expect(result!.endpointUsed.model).toBe("byr/deepseek-v4.1-flash-fast");
    expect(result!.endpointUsed.thinking).toBeUndefined();
    expect("modeId" in result!.endpointUsed).toBe(false);
    expect(JSON.parse(result!.rawText).classification).toBe("productive_deep_read");

    expect(capturedCreateOpts).not.toBeNull();
    const cwd = String(capturedCreateOpts!.cwd);
    expect(cwd.startsWith(os.tmpdir())).toBe(true);
    expect(await pathExists(cwd)).toBe(false);

    expect(capturedCreateOpts!.prompt).toBe(req.userPayload);
    expect(capturedCreateOpts!.background).toBe(true);
    expect(capturedCreateOpts!.autoArchive).toBe(true);
    expect(capturedCreateOpts!.outputSchema).toBe(STALL_TRIAGE_RESULT_JSON_SCHEMA);
    expect(capturedCreateOpts!.labels).toEqual({
      orchestrator: SIDECAR_LABEL_VALUE,
      "orchestrator.ephemeral": "true",
    });
    expect(capturedCreateOpts!.metadata).toEqual({
      [SIDECAR_METADATA_KEY]: SIDECAR_METADATA_VALUE,
      hostId: "local",
    });

    const config = capturedCreateOpts!.config as Record<string, unknown>;
    expect(config.modeId).toBe("planning");
    expect(config.thinkingOptionId).toBeUndefined();
    expect(config.mcpServers).toEqual({});
    expect(config.toolPolicy).toEqual({
      preapproved: [],
      unmatched: "deny",
      denyMessage: expect.any(String),
    });

    expect(run).not.toHaveBeenCalled();
    expect(waitForFinish).toHaveBeenCalledTimes(1);
    expect(archive).toHaveBeenCalledTimes(1);
    expect(workspaceArchive).toHaveBeenCalledWith("bg-ws-1", { force: true });
    expect(reload).not.toHaveBeenCalled();
    driver.dispose();
  });

  it("fails closed returning null and logs skipped_unsafe_provider for unattended-only provider", async () => {
    const create = vi.fn();
    const warnLog = vi.fn();
    const mockApi = {
      providers: {
        snapshot: vi.fn(async () => ({
          entries: [
            {
              provider: "unsafe-provider",
              status: "ready",
              enabled: true,
              models: [{ id: "fast", isSelectable: true }],
              modes: [
                { id: "bypassPermissions", label: "Bypass Permissions", isUnattended: true },
              ],
            },
          ],
        })),
      },
      agents: { create, subscribe: () => () => {} },
      hosts: { list: vi.fn() },
    } as unknown as PaseoApi;

    capturing(mockApi);
    const driver = new PaseoHostDriver({
      pollIntervalMs: 0,
      logger: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: warnLog,
        error: vi.fn(),
        child: vi.fn(),
      } as never,
    });

    const res = await driver.runStatelessTriage(
      makeTriageRequest({
        endpoint: { provider: "unsafe-provider", model: "fast" },
      }),
    );

    expect(res).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(warnLog).toHaveBeenCalledWith(
      "paseo-driver",
      "skipped_unsafe_provider",
      expect.any(String),
      expect.any(Object),
    );
    expect(
      driver.degradations.some((d) => d.includes("skipped_unsafe_provider")),
    ).toBe(true);
    driver.dispose();
  });

  it("throws typed TIMEOUT error, reloads, archives handle+workspace, and deletes tmpDir on timeout/abort", async () => {
    const createdCwds: string[] = [];
    const reload = vi.fn(async () => null);
    const archive = vi.fn(async () => ({ archivedAt: "2026-12-30T02:01:00Z" }));
    const workspaceArchive = vi.fn(async () => ({ archivedAt: "2026-12-30T02:01:01Z" }));

    const mockApi = {
      providers: {
        snapshot: vi.fn(async () => ({
          entries: [
            {
              provider: "deepseek-harness-native",
              status: "ready",
              enabled: true,
              modes: [{ id: "planning", label: "Planning", colorTier: "planning" }],
            },
          ],
        })),
      },
      agents: {
        create: vi.fn(async (opts: Record<string, unknown>) => {
          createdCwds.push(String(opts.cwd));
          return {
            id: `sc-${createdCwds.length}`,
            workspaceId: `bg-ws-${createdCwds.length}`,
            waitForFinish: vi.fn(() => new Promise(() => {})), // hangs forever
            reload,
            archive,
          };
        }),
        subscribe: () => () => {},
      },
      workspaces: {
        archive: workspaceArchive,
      },
      hosts: { list: vi.fn() },
    } as unknown as PaseoApi;

    capturing(mockApi);
    const driver = new PaseoHostDriver({ pollIntervalMs: 0 });

    const controller = new AbortController();
    const abortPromise = driver.runStatelessTriage(
      makeTriageRequest({ timeoutMs: 10_000, signal: controller.signal }),
    );
    setTimeout(() => controller.abort(), 30);
    await expect(abortPromise).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(archive).toHaveBeenCalledTimes(1);
    expect(workspaceArchive).toHaveBeenCalledWith("bg-ws-1", { force: true });
    expect(await pathExists(createdCwds[0]!)).toBe(false);

    // Timeout path (clamped to min 1_000ms).
    const timeoutStart = Date.now();
    const timeoutPromise = driver.runStatelessTriage(
      makeTriageRequest({ timeoutMs: 100 }),
    );
    await expect(timeoutPromise).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(Date.now() - timeoutStart).toBeGreaterThanOrEqual(950);

    expect(reload).toHaveBeenCalledTimes(2);
    expect(archive).toHaveBeenCalledTimes(2);
    expect(workspaceArchive).toHaveBeenCalledWith("bg-ws-2", { force: true });
    expect(await pathExists(createdCwds[1]!)).toBe(false);
    driver.dispose();
  });

  it("fails closed for remote host temp cwd and suppresses remote sidecar remove agent_closed events", async () => {
    let remoteListener: ((update: unknown) => void) | null = null;
    const remoteCreate = vi.fn();
    const warnLog = vi.fn();
    const remoteApi = {
      providers: {
        snapshot: vi.fn(async () => ({ entries: [] })),
        listModes: vi.fn(async () => ({
          provider: "deepseek-harness-native",
          modes: [{ id: "read-only", label: "Read Only" }],
          fetchedAt: "2026-12-30T02:00:00Z",
          requestId: "r1",
        })),
      },
      agents: {
        create: remoteCreate,
        subscribe: (cb: (update: unknown) => void) => {
          remoteListener = cb;
          return () => {};
        },
      },
      dispose: vi.fn(async () => {}),
    } as unknown as PaseoApi;

    const localApi = {
      hosts: {
        list: vi.fn(async () => ({
          self: { serverId: "self", label: "local" },
          hosts: [
            {
              registrationId: "reg-win",
              serverId: "srv-win",
              label: "win-box",
              enabled: true,
              status: "online",
              metadata: { os: "windows" },
            },
          ],
        })),
        client: vi.fn(async (serverId: string) => {
          expect(serverId).toBe("srv-win");
          return remoteApi;
        }),
      },
      agents: { subscribe: () => () => {} },
    } as unknown as PaseoApi;

    capturing(localApi);
    const driver = new PaseoHostDriver({
      pollIntervalMs: 0,
      logger: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: warnLog,
        error: vi.fn(),
        child: vi.fn(),
      } as never,
    });
    const receivedEvents: unknown[] = [];
    driver.subscribeEvents((ev) => receivedEvents.push(ev));

    // W2-F5: Remote host must fail closed without creating an agent with local os.tmpdir() cwd.
    const result = await driver.runStatelessTriage(
      makeTriageRequest({ hostId: "win-box" }),
    );
    expect(result).toBeNull();
    expect(remoteCreate).not.toHaveBeenCalled();
    expect(
      driver.degradations.some((d) => d.includes("skipped_remote_sidecar_tmp_cwd")),
    ).toBe(true);

    // W2-F9: Remote sidecar upsert followed by remove (without metadata) emits ZERO agent_closed events.
    remoteListener!({
      kind: "upsert",
      agent: {
        id: "remote-sc-1",
        workspaceId: "ws-x",
        status: "error",
        attentionReason: "error",
        pendingPermissions: [{ id: "p1", title: "shell" }],
        metadata: { [SIDECAR_METADATA_KEY]: SIDECAR_METADATA_VALUE },
      },
    });
    remoteListener!({
      kind: "remove",
      agentId: "remote-sc-1",
    });
    expect(receivedEvents).toEqual([]);
    driver.dispose();
  });

  it("runs sidecar inside a temporary workspace bound to the Captain project when workspaceId resolves a projectId", async () => {
    let capturedWsCreateOpts: Record<string, unknown> | null = null;
    let capturedAgentOpts: Record<string, unknown> | null = null;
    const agentArchive = vi.fn(async () => ({ archivedAt: "2026-12-30T02:01:00Z" }));
    const workspaceArchive = vi.fn(async () => ({ archivedAt: "2026-12-30T02:01:01Z" }));
    const reload = vi.fn(async () => null);
    const waitForFinish = vi.fn(async () => ({
      status: "idle" as const,
      final: null,
      error: null,
      lastMessage: JSON.stringify({
        classification: "productive_deep_read",
        confidence: 0.9,
        recommendedAction: "grace_wait",
        summary: "Reading core files.",
        evidence: ["seq#1"],
        suspectedLoopPattern: null,
      }),
    }));
    const wsAgentCreate = vi.fn(async (opts: Record<string, unknown>) => {
      capturedAgentOpts = opts;
      return {
        id: "sidecar-ws-1",
        workspaceId: "triage-ws-1",
        run: vi.fn(),
        waitForFinish,
        reload,
        archive: agentArchive,
      };
    });
    const workspaceCreate = vi.fn(async (opts: Record<string, unknown>) => {
      capturedWsCreateOpts = opts;
      const source = opts.source as { path?: unknown };
      expect(await pathExists(String(source?.path))).toBe(true);
      return {
        id: "triage-ws-1",
        agents: { create: wsAgentCreate },
      };
    });
    const workspaceRef = vi.fn(() => ({
      current: () => ({ projectId: "proj-captain-1" }),
      refresh: vi.fn(async () => null),
    }));
    const topLevelCreate = vi.fn();

    const mockApi = {
      providers: {
        snapshot: vi.fn(async () => ({
          entries: [
            {
              provider: "deepseek-harness-native",
              status: "ready",
              enabled: true,
              models: [
                {
                  id: "byr/deepseek-v4.1-flash-fast",
                  isSelectable: true,
                  thinkingOptions: [{ id: "low" }, { id: "medium" }],
                },
              ],
              modes: [{ id: "planning", label: "Planning", colorTier: "planning" }],
            },
          ],
        })),
      },
      agents: {
        create: topLevelCreate,
        subscribe: () => () => {},
      },
      workspaces: {
        ref: workspaceRef,
        create: workspaceCreate,
        archive: workspaceArchive,
      },
      hosts: { list: vi.fn() },
    } as unknown as PaseoApi;

    capturing(mockApi);
    const driver = new PaseoHostDriver({ pollIntervalMs: 0 });
    const req = makeTriageRequest({ workspaceId: "ws-captain-1" });
    const result = await driver.runStatelessTriage(req);

    expect(result).not.toBeNull();
    expect(JSON.parse(result!.rawText).classification).toBe("productive_deep_read");

    expect(workspaceRef).toHaveBeenCalledWith("ws-captain-1");
    expect(topLevelCreate).not.toHaveBeenCalled();
    expect(workspaceCreate).toHaveBeenCalledTimes(1);
    expect(capturedWsCreateOpts).not.toBeNull();
    const source = capturedWsCreateOpts!.source as Record<string, unknown>;
    const path = String(source.path);
    expect(path.startsWith(os.tmpdir())).toBe(true);
    expect(source.kind).toBe("directory");
    expect(source.projectId).toBe("proj-captain-1");
    expect(capturedWsCreateOpts!.title).toBe("baton-stall-triage");
    expect(capturedWsCreateOpts!.background).toBe(true);

    expect(wsAgentCreate).toHaveBeenCalledTimes(1);
    expect(capturedAgentOpts).not.toBeNull();
    expect("cwd" in capturedAgentOpts!).toBe(false);
    expect(capturedAgentOpts!.prompt).toBe(req.userPayload);
    expect(capturedAgentOpts!.background).toBe(true);
    expect(capturedAgentOpts!.autoArchive).toBe(true);
    expect(capturedAgentOpts!.outputSchema).toBe(STALL_TRIAGE_RESULT_JSON_SCHEMA);
    expect(capturedAgentOpts!.labels).toEqual({
      orchestrator: SIDECAR_LABEL_VALUE,
      "orchestrator.ephemeral": "true",
    });
    expect(capturedAgentOpts!.metadata).toEqual({
      [SIDECAR_METADATA_KEY]: SIDECAR_METADATA_VALUE,
      hostId: "local",
    });
    const config = capturedAgentOpts!.config as Record<string, unknown>;
    expect(config.modeId).toBe("planning");
    expect(config.mcpServers).toEqual({});
    expect(config.toolPolicy).toEqual({
      preapproved: [],
      unmatched: "deny",
      denyMessage: expect.any(String),
    });

    expect(waitForFinish).toHaveBeenCalledTimes(1);
    expect(agentArchive).toHaveBeenCalledTimes(1);
    expect(workspaceArchive).toHaveBeenCalledWith("triage-ws-1", { force: true });
    expect(await pathExists(path)).toBe(false);
    driver.dispose();
  });

  it("archives the temporary workspace and deletes tmpDir when wsHandle.agents.create throws", async () => {
    let capturedWsCreateOpts: Record<string, unknown> | null = null;
    const workspaceArchive = vi.fn(async () => ({ archivedAt: "2026-12-30T02:01:01Z" }));
    const wsAgentCreate = vi.fn(async () => {
      throw new Error("workspace agent create failed");
    });
    const workspaceCreate = vi.fn(async (opts: Record<string, unknown>) => {
      capturedWsCreateOpts = opts;
      return {
        id: "triage-ws-fail",
        agents: { create: wsAgentCreate },
      };
    });
    const mockApi = {
      providers: {
        snapshot: vi.fn(async () => ({
          entries: [
            {
              provider: "deepseek-harness-native",
              status: "ready",
              enabled: true,
              models: [
                {
                  id: "byr/deepseek-v4.1-flash-fast",
                  isSelectable: true,
                  thinkingOptions: [{ id: "medium" }],
                },
              ],
              modes: [{ id: "planning", label: "Planning", colorTier: "planning" }],
            },
          ],
        })),
      },
      agents: {
        create: vi.fn(),
        subscribe: () => () => {},
      },
      workspaces: {
        ref: vi.fn(() => ({
          current: () => ({ projectId: "proj-captain-2" }),
          refresh: vi.fn(async () => null),
        })),
        create: workspaceCreate,
        archive: workspaceArchive,
      },
      hosts: { list: vi.fn() },
    } as unknown as PaseoApi;

    capturing(mockApi);
    const driver = new PaseoHostDriver({ pollIntervalMs: 0 });
    await expect(
      driver.runStatelessTriage(makeTriageRequest({ workspaceId: "ws-captain-2" })),
    ).rejects.toThrow("workspace agent create failed");

    expect(capturedWsCreateOpts).not.toBeNull();
    const path = String((capturedWsCreateOpts!.source as Record<string, unknown>).path);
    expect(workspaceArchive).toHaveBeenCalledWith("triage-ws-fail", { force: true });
    expect(await pathExists(path)).toBe(false);
    driver.dispose();
  });
});

describe("Wave 2B: hooks.ts sidecar early-exit isolation", () => {
  function setupHooksHarness() {
    const hooks = new Map<string, (payload: unknown, ctx: PluginHookContext) => Promise<unknown>>();
    const legacyEvents = new Map<string, (payload: unknown, ctx: PluginHookContext) => Promise<unknown>>();
    const server = {
      addHook: vi.fn((name: string, handler: (payload: unknown, ctx: PluginHookContext) => Promise<unknown>) => {
        hooks.set(name, handler);
        return () => {};
      }),
      on: vi.fn((name: string, handler: (payload: unknown, ctx: PluginHookContext) => Promise<unknown>) => {
        legacyEvents.set(name, handler);
        return () => {};
      }),
    } as unknown as PluginServerContext;

    const handleHostEvent = vi.fn(async () => {});
    const notifyCaptain = vi.fn(async () => {});
    const listRunIds = vi.fn(async () => ["run-1"]);
    const loadSnapshot = vi.fn(async () => null);
    const withRunLock = vi.fn(async (_runId: string, fn: () => Promise<unknown>) => fn());

    const engine = {
      now: () => 1_000,
      logger: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        child: vi.fn(),
      },
      deps: {
        store: { listRunIds, loadSnapshot, withRunLock },
        loadTeams: vi.fn(async () => ({})),
        defaultLanguage: "zh" as const,
      },
      handleHostEvent,
      notifyCaptain,
      getRun: vi.fn(async () => null),
      listRuns: vi.fn(async () => []),
      persistAndEmit: vi.fn(async () => {}),
    } as unknown as OrchestratorEngine;

    const router = {} as unknown as ToolRouter;
    const handle = registerOrchestratorHooks(server, { engine, router });

    const respondToPermission = vi.fn(async () => {});
    const ctx = {
      paseo: {
        agents: {
          ref: () => ({ respondToPermission }),
        },
      },
      signal: new AbortController().signal,
    } as unknown as PluginHookContext;

    return {
      hooks,
      legacyEvents,
      handle,
      ctx,
      handleHostEvent,
      notifyCaptain,
      listRunIds,
      loadSnapshot,
      withRunLock,
      respondToPermission,
    };
  }

  const sidecarAgent: PluginHookAgent = {
    id: "sidecar-agent-1",
    workspaceId: null,
    parentAgentId: null,
    provider: "deepseek-harness-native",
    cwd: path.join(os.tmpdir(), "baton-stall-triage-test"),
    title: null,
    background: true,
    metadata: { [SIDECAR_METADATA_KEY]: SIDECAR_METADATA_VALUE },
  };

  it("isSidecarAgent strictly matches metadata['orchestrator.sidecar'] === 'stall-triage'", () => {
    expect(isSidecarAgent(sidecarAgent)).toBe(true);
    expect(isSidecarAgent({ metadata: { [SIDECAR_METADATA_KEY]: "other" } })).toBe(false);
    expect(isSidecarAgent({ metadata: {} })).toBe(false);
    expect(isSidecarAgent(null)).toBe(false);
  });

  it("exits early in agent.open.before for sidecar labels or metadata", async () => {
    const h = setupHooksHarness();
    const openHook = h.hooks.get("agent.open.before")!;

    const baseRequest: PluginSessionOpenRequest = {
      agentId: "sidecar-agent-1",
      workspaceId: null,
      provider: "deepseek-harness-native",
      cwd: path.join(os.tmpdir(), "empty"),
      reason: "create",
      purpose: "interactive",
      title: null,
      background: true,
      labels: { orchestrator: SIDECAR_LABEL_VALUE },
      metadata: {},
      capabilities: {
        tools: true,
        disabledTools: [],
        appendSystemPrompt: true,
        mcpServers: true,
      },
      tools: [],
      env: {},
      mcpServers: {},
    };

    expect(await openHook({ request: baseRequest }, h.ctx)).toBeUndefined();
    expect(
      await openHook(
        {
          request: {
            ...baseRequest,
            labels: { orchestrator: "member" },
            metadata: { [SIDECAR_METADATA_KEY]: SIDECAR_METADATA_VALUE },
          },
        },
        h.ctx,
      ),
    ).toBeUndefined();
    expect(h.handle.getTrackedAgentRefs().size).toBe(0);
    h.handle.dispose();
  });

  it("exits early across turn.after, permission.before, permission_resolved, close.after, and archive.after with zero handleHostEvent calls", async () => {
    const h = setupHooksHarness();
    const turnAfter = h.hooks.get("agent.turn.after")!;
    const permBefore = h.hooks.get("agent.permission.before")!;
    const permResolved = h.legacyEvents.get("agent.permission_resolved")!;
    const closeAfter = h.hooks.get("agent.close.after")!;
    const archiveAfter = h.hooks.get("agent.archive.after")!;

    // Ensure waitForTurn is not settled by a sidecar turn.after event.
    let waiterResolved = false;
    const waitPromise = h.handle.waitForTurn(sidecarAgent.id, 1_000).then((res) => {
      waiterResolved = true;
      return res;
    });

    await turnAfter(
      { agent: sidecarAgent, turnId: "t1", outcome: { kind: "completed" } },
      h.ctx,
    );
    await turnAfter(
      {
        agent: sidecarAgent,
        turnId: "t2",
        outcome: { kind: "failed", error: { message: "boom" } },
      },
      h.ctx,
    );
    await turnAfter(
      {
        agent: sidecarAgent,
        turnId: "t3",
        outcome: { kind: "canceled", reason: "timeout" },
      },
      h.ctx,
    );

    await permBefore(
      {
        agent: sidecarAgent,
        request: { id: "perm-1", kind: "tool", name: "bash", title: "Run shell" },
      },
      h.ctx,
    );
    await permResolved({ agent: sidecarAgent, requestId: "perm-1" }, h.ctx);
    await closeAfter({ agent: sidecarAgent }, h.ctx);
    await archiveAfter({ agent: sidecarAgent, archivedAt: "2026-12-30T02:02:00Z" }, h.ctx);

    expect(waiterResolved).toBe(false);
    expect(h.handleHostEvent).not.toHaveBeenCalled();
    expect(h.notifyCaptain).not.toHaveBeenCalled();
    expect(h.listRunIds).not.toHaveBeenCalled();
    expect(h.loadSnapshot).not.toHaveBeenCalled();
    expect(h.withRunLock).not.toHaveBeenCalled();
    expect(h.respondToPermission).toHaveBeenCalledTimes(1);
    expect(h.respondToPermission).toHaveBeenCalledWith({
      requestId: "perm-1",
      response: {
        behavior: "deny",
        message: expect.any(String),
      },
    });

    // Cleanup timer cleanly.
    h.handle.dispose();
    void waitPromise;
  });
});
