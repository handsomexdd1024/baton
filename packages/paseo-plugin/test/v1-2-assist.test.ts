import { execFile as execFileCb } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FsStore, loadVerifyConfig } from "@baton/core";
import {
  GitExec,
  KernelVerifier,
  MergeQueue,
  WorktreeManager,
} from "@baton/isolation";
import {
  type HostRouteProfile,
  type RunState,
  type TeamTopology,
} from "@baton/protocol";
import {
  MockHostDriver,
  OrchestratorEngine,
  ToolRouter,
  type HostInfo,
  type ProviderCatalogEntry,
} from "@baton/server";
import { registerOrchestratorHooks } from "../server/hooks.js";
import { registerOrchestratorRpcHandlers } from "../server/rpc-handlers.js";
import {
  MergeDeliveryResultSchema,
  OrchTeamsAssistApplyInputSchema,
  OrchTeamsAssistInputSchema,
  OrchTeamsAssistOutputSchema,
  orchMergeActionRpc,
  orchRoutesReadRpc,
  orchTeamsAssistApplyRpc,
  orchTeamsAssistRpc,
  orchTeamsAssistStatusRpc,
  orchTeamsReadRpc,
  type OrchTeamsAssistOutput,
} from "../shared/rpc.js";
import {
  DEFAULT_HOST_ROUTE_PROFILE,
  DEFAULT_LOGICAL_TEAMS,
} from "../shared/settings.js";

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
  await runGit(["config", "user.email", "test@baton.local"]);
  await runGit(["config", "commit.gpgsign", "false"]);
  await fs.writeFile(path.join(dir, "README.md"), "# baton test\n", "utf8");
  await runGit(["add", "-A"]);
  await runGit(["commit", "-m", "init"]);
  return dir;
}

function createMockServerContext() {
  const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const hooks = new Map<string, Array<(payload: unknown, ctx: unknown) => unknown>>();
  const server = {
    registerSettings(def: { id: string; scope: string; version: number }) {
      return {
        def,
        read: async () => ({
          status: "missing" as const,
          revision: null,
          values: undefined,
        }),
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
    on() {
      return () => undefined;
    },
  };
  return { server, handlers, hooks };
}

function makeRichHosts(): HostInfo[] {
  return [
    {
      hostId: "local",
      label: "Local Host",
      online: true,
      os: "linux",
      capabilities: ["node", "git"],
    },
  ];
}

function makeRichProviders(
  overrides: Partial<ProviderCatalogEntry["capabilities"]> & {
    secondProvider?: boolean;
  } = {},
): ProviderCatalogEntry[] {
  const providers: ProviderCatalogEntry[] = [
    {
      hostId: "local",
      provider: "openai",
      ready: true,
      models: [
        { id: "gpt-5", label: "GPT-5" },
        { id: "gpt-5-mini", label: "GPT-5 Mini" },
      ],
      capabilities: {
        supportsReasoningEffort: overrides.supportsReasoningEffort ?? true,
        supportsToolPolicies: true,
        supportsMcpServers: true,
        supportsAppendSystemPrompt: true,
        ...(overrides.supportsReadOnlySandbox !== undefined
          ? { supportsReadOnlySandbox: overrides.supportsReadOnlySandbox }
          : { supportsReadOnlySandbox: true }),
      },
    },
    {
      hostId: "local",
      provider: "anthropic",
      ready: true,
      models: [
        { id: "claude-opus-4-6", label: "Claude Opus 4.6" },
        { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" },
        { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
      ],
      capabilities: {
        supportsReasoningEffort: true,
        supportsToolPolicies: true,
        supportsMcpServers: true,
        supportsAppendSystemPrompt: true,
        supportsReadOnlySandbox: true,
      },
    },
    {
      hostId: "local",
      provider: "google",
      ready: true,
      models: [
        { id: "gemini-3-pro", label: "Gemini 3 Pro" },
        { id: "gemini-3-flash", label: "Gemini 3 Flash" },
      ],
      capabilities: {
        supportsReasoningEffort: true,
        supportsToolPolicies: true,
        supportsMcpServers: true,
        supportsAppendSystemPrompt: true,
        supportsReadOnlySandbox: true,
      },
    },
    {
      hostId: "local",
      provider: "codex",
      ready: true,
      models: [
        { id: "gpt-5.3-codex", label: "GPT-5.3 Codex" },
        { id: "gpt-5.4", label: "GPT-5.4" },
      ],
      capabilities: {
        supportsReasoningEffort: true,
        supportsToolPolicies: true,
        supportsMcpServers: true,
        supportsAppendSystemPrompt: true,
        supportsReadOnlySandbox: true,
      },
    },
    {
      hostId: "local",
      provider: "agy",
      ready: true,
      models: [
        { id: "gemini-3-pro", label: "Gemini 3 Pro" },
        { id: "gemini-3-flash", label: "Gemini 3 Flash" },
      ],
      capabilities: {
        supportsReasoningEffort: true,
        supportsToolPolicies: true,
        supportsMcpServers: true,
        supportsAppendSystemPrompt: true,
        supportsReadOnlySandbox: true,
      },
    },
  ];
  if (overrides.secondProvider === false) {
    return [providers[0]!];
  }
  return providers;
}

function makeRichProfile(): HostRouteProfile {
  const base = structuredClone(DEFAULT_HOST_ROUTE_PROFILE);
  for (const route of Object.values(base.tiers)) {
    route.host = "local";
    route.primary = {
      provider: "openai",
      model: "gpt-5",
      reasoningEffort: "medium",
    };
  }
  base.stallTriage = {
    enabled: true,
    phase2AutoGraceEnabled: false,
    allowTimelineSeqFallbackWhenNoUsageDelta: false,
    l2AttachWindowMs: 0,
    tier: "planner-fast",
    reasoningEffort: "medium",
    timeoutMs: 15_000,
    maxOutputTokens: 256,
    maxActivities: 8,
    maxInputChars: 3_000,
    snapshotPrevChars: 800,
    snapshotNowChars: 1_200,
    maxInputTokens: 2_000,
    graceWriteTtlMs: 180_000,
    graceExploreTtlMs: 240_000,
    hardZeroOutputWallMsSM: 480_000,
    hardZeroOutputWallMsLXExplore: 780_000,
    minConfidenceForGrace: 0.7,
    maxConcurrentTriage: 2,
    cooldownMsPerAttempt: 60_000,
  };
  return base;
}

function makeRichTeams(): TeamTopology[] {
  return structuredClone(DEFAULT_LOGICAL_TEAMS);
}

describe("v1.2.0 Stage 3A: verify.yaml, hooks patch guard, runOverlay, assist recipes, atomic apply & deliver gate", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    }
  });

  it("loads repository .baton/verify.yaml with 4 slots + byPath and keeps it unignored by git", async () => {
    const repoRoot = process.cwd();
    const loaded = await loadVerifyConfig(repoRoot);
    expect(loaded.source).toBe("baton-yaml");
    expect(loaded.errors).toEqual([]);
    expect(loaded.config).not.toBeNull();
    expect(loaded.config!.slots.typecheck).toContain("pnpm typecheck");
    expect(loaded.config!.slots.lint.length).toBeGreaterThanOrEqual(1);
    expect(loaded.config!.slots.unit.fast).toContain("pnpm test:quiet");
    expect(Object.keys(loaded.config!.slots.unit.byPath).length).toBeGreaterThanOrEqual(1);
    expect(Object.keys(loaded.config!.slots.e2e.byPath).length).toBeGreaterThanOrEqual(1);

    // git check-ignore returns exit 1 when NOT ignored (or exit 0 matching negated rule).
    const check = await execFile("git", ["check-ignore", "-v", ".baton/verify.yaml"], {
      cwd: repoRoot,
    }).catch((err: { stdout?: string; code?: number }) => ({
      stdout: err.stdout ?? "",
      code: err.code ?? 1,
    }));
    const stdout = "stdout" in check ? check.stdout : "";
    if (stdout.trim().length > 0) {
      expect(stdout).toContain("!.baton/verify.yaml");
    }
  });

  it("validates extended RPC schemas for assist input/output/apply and merge delivery", () => {
    expect(OrchTeamsAssistInputSchema.safeParse({}).success).toBe(false);
    expect(OrchTeamsAssistInputSchema.safeParse({ message: "   " }).success).toBe(false);
    expect(
      OrchTeamsAssistInputSchema.safeParse({ recipeId: "cost_saver" }).success,
    ).toBe(true);
    expect(
      OrchTeamsAssistInputSchema.safeParse({
        message: "tune cost",
        mode: "patch",
      }).success,
    ).toBe(true);
    expect(
      OrchTeamsAssistOutputSchema.safeParse({
        ok: true,
        jobId: "assist-1",
        status: "completed",
        mode: "patch",
        requiresApply: true,
      }).success,
    ).toBe(true);
    expect(
      OrchTeamsAssistApplyInputSchema.safeParse({
        jobId: "assist-1",
        teamsRevision: "rev-a",
        routesRevision: "rev-b",
      }).success,
    ).toBe(true);
    expect(
      MergeDeliveryResultSchema.safeParse({
        ok: false,
        targetBranch: "main",
        failedSlot: "unit",
        warnings: ["warn-1"],
        skippedFullVerify: false,
        skipReason: "none",
      }).success,
    ).toBe(true);
  });

  it("hooks: injects orch_config_propose_patch, hard-blocks orch_config_save in patch mode, and overlays runOverlay in resolveDirectMcpForMember", async () => {
    const repoRoot = await createTempRepo("baton-s3a-hooks-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".baton", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver();
    const baseProfile = makeRichProfile();
    const baseTeams = makeRichTeams();
    const team = baseTeams[0]!;
    // Base route uses proxy-relay so only runOverlay can switch it to direct-mcp.
    baseProfile.tiers["core-builder"] = {
      ...baseProfile.tiers["core-builder"]!,
      transportMode: "proxy-relay",
    };

    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      sweepIntervalMs: 0,
      loadTeams: async () => ({ [team.name]: team }),
      loadRoutes: async () => baseProfile,
    });
    const router = new ToolRouter(engine);
    await engine.start();

    const saveConfig = vi.fn(async () => ({ teamsSaved: true, routesSaved: true }));
    const proposed: unknown[] = [];
    let patchActive = true;

    const mock = createMockServerContext();
    const hooksHandle = registerOrchestratorHooks(mock.server as never, {
      engine,
      router,
      saveConfig,
      isPatchTurnActive: (agentId) => patchActive && agentId === "designer-1",
      proposePatch: (agentId, input) => {
        if (!patchActive || agentId !== "designer-1") {
          return {
            ok: false,
            error: "ERR_CONTRACT_VIOLATION: No active patch turn",
          };
        }
        proposed.push(input);
        return { ok: true };
      },
    });

    const openHook = mock.hooks.get("agent.open.before")![0]!;
    const designerOpened = (await openHook(
      {
        request: {
          agentId: "designer-1",
          workspaceId: "ws-1",
          provider: "openai",
          cwd: repoRoot,
          reason: "initial",
          purpose: "chat",
          title: "Designer",
          labels: { orchestrator: "team-designer" },
          metadata: {},
          capabilities: {
            appendSystemPrompt: true,
            tools: true,
            mcpServers: false,
            disabledTools: [],
          },
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: {} },
    )) as {
      tools: Array<{
        name: string;
        execute: (
          input: unknown,
          ctx: { agent: { id: string }; paseo: unknown },
        ) => Promise<{ text?: string; isError?: boolean }>;
      }>;
    };

    const toolNames = designerOpened.tools.map((t) => t.name);
    expect(toolNames).toContain("orch_config_read");
    expect(toolNames).toContain("orch_config_save");
    expect(toolNames).toContain("orch_config_propose_patch");

    const saveTool = designerOpened.tools.find((t) => t.name === "orch_config_save")!;
    const proposeTool = designerOpened.tools.find(
      (t) => t.name === "orch_config_propose_patch",
    )!;

    // 1. Active patch turn hard-blocks orch_config_save with ERR_CONTRACT_VIOLATION.
    const blockedSave = await saveTool.execute(
      { teams: baseTeams },
      { agent: { id: "designer-1" }, paseo: {} },
    );
    expect(blockedSave.isError).toBe(true);
    expect(blockedSave.text).toContain("ERR_CONTRACT_VIOLATION");
    expect(saveConfig).not.toHaveBeenCalled();

    // 2. orch_config_propose_patch records ops into in-memory draft slot.
    const proposeRes = await proposeTool.execute(
      {
        ops: [
          {
            op: "update_tier_field",
            tierId: "fast-mechanical",
            field: "primary.reasoningEffort",
            value: "low",
          },
        ],
        rationale: "Save tokens",
      },
      { agent: { id: "designer-1" }, paseo: {} },
    );
    expect(proposeRes.isError).toBeUndefined();
    expect(proposed).toHaveLength(1);

    // 3. When patch turn ends, orch_config_save is allowed again and propose_patch rejects.
    patchActive = false;
    const allowedSave = await saveTool.execute(
      { teams: baseTeams },
      { agent: { id: "designer-1" }, paseo: {} },
    );
    expect(allowedSave.isError).toBeUndefined();
    expect(saveConfig).toHaveBeenCalledTimes(1);

    const rejectedPropose = await proposeTool.execute(
      {
        ops: [
          {
            op: "update_tier_field",
            tierId: "fast-mechanical",
            field: "primary.reasoningEffort",
            value: "high",
          },
        ],
      },
      { agent: { id: "designer-1" }, paseo: {} },
    );
    expect(rejectedPropose.isError).toBe(true);
    expect(rejectedPropose.text).toContain("ERR_CONTRACT_VIOLATION");

    // 4. resolveDirectMcpForMember respects state.runOverlay via engine.resolveEffectiveRoutes.
    const resolveRoutesSpy = vi
      .spyOn(engine, "resolveEffectiveRoutes")
      .mockResolvedValue({
        ...baseProfile,
        tiers: {
          ...baseProfile.tiers,
          "core-builder": {
            ...baseProfile.tiers["core-builder"]!,
            transportMode: "direct-mcp",
          },
        },
      });

    const run = await engine.createRun({
      runId: "run-overlay-hook",
      repoRoot,
      teamName: team.name,
      mode: "contract",
      gate: "risk-gate",
      captainRef: { hostId: "local", workspaceId: "ws-1", agentId: "cap-1" },
      runOverlay: {
        tiers: {
          "core-builder": {
            maxConcurrency: 2,
          },
        },
      },
    });
    const fakeState: RunState = {
      ...run,
      members: {
        "engineer-1": {
          role: "engineer-1",
          tier: "core-builder",
          agentRef: { hostId: "local", workspaceId: "ws-1", agentId: "mem-1" },
          transportMode: "direct-mcp",
          state: "working",
          activeTaskId: "t1",
          activeAttemptId: "att-1",
          degradedCapabilities: [],
          pendingDeliveries: [],
          spawnedAt: engine.now(),
          lastSeenAt: engine.now(),
        },
      },
      leases: {
        "att-1": {
          attemptId: "att-1",
          taskId: "t1",
          role: "engineer-1",
          agentRef: { hostId: "local", workspaceId: "ws-1", agentId: "mem-1" },
          leaseEpoch: 3,
          contractRevision: 1,
          baseCommit: null,
          worktreePath: repoRoot,
          branchName: null,
          status: "active",
          startedAt: engine.now(),
          lastActivityAt: engine.now(),
          remindersSent: 0,
          degradedCapabilities: [],
        },
      },
    };
    await store.withRunLock(run.runId, async () => {
      await engine.persistAndEmit(fakeState, []);
    });

    await openHook(
      {
        request: {
          agentId: "mem-1",
          workspaceId: "ws-1",
          provider: "openai",
          cwd: repoRoot,
          reason: "initial",
          purpose: "task",
          title: "Member",
          labels: {
            orchestrator: "member",
            "orchestrator.run": run.runId,
            "orchestrator.role": "engineer-1",
            "orchestrator.task": "t1",
            "orchestrator.attempt": "att-1",
          },
          metadata: {},
          capabilities: {
            appendSystemPrompt: false,
            tools: false,
            mcpServers: true,
            disabledTools: [],
          },
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: {} },
    );

    expect(resolveRoutesSpy).toHaveBeenCalledTimes(1);
    expect(resolveRoutesSpy.mock.calls[0]?.[0]?.runOverlay).toEqual({
      tiers: {
        "core-builder": {
          maxConcurrency: 2,
        },
      },
    });

    hooksHandle.dispose();
    await engine.stop();
  });

  it("rpc: recipeId runs pure-function synchronously without spawning or reusing an Agent, and apply enforces atomic dual-revision lock", async () => {
    const repoRoot = await createTempRepo("baton-s3a-recipe-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".baton", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver();
    vi.spyOn(driver, "listHosts").mockResolvedValue(makeRichHosts());
    vi.spyOn(driver, "listProviders").mockResolvedValue(makeRichProviders());

    const initialTeams = makeRichTeams();
    const initialProfile = makeRichProfile();
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      sweepIntervalMs: 0,
      loadTeams: async () =>
        Object.fromEntries(initialTeams.map((t) => [t.name, t])),
      loadRoutes: async () => initialProfile,
    });
    await engine.start();

    let persistedTeams = structuredClone(initialTeams);
    let persistedProfile = structuredClone(initialProfile);
    let failNextRoutesWrite = false;
    const onTeamsChanged = vi.fn(async (next: { teams: TeamTopology[] }) => {
      persistedTeams = structuredClone(next.teams);
    });
    const onRoutesChanged = vi.fn(async (next: HostRouteProfile) => {
      if (failNextRoutesWrite) {
        failNextRoutesWrite = false;
        throw new Error("simulated routes write error");
      }
      persistedProfile = structuredClone(next);
    });

    const mock = createMockServerContext();
    const rpcHandle = registerOrchestratorRpcHandlers(mock.server as never, {
      engine,
      loadSavedTeams: async () => persistedTeams,
      loadSavedRoutes: async () => persistedProfile,
      onTeamsChanged,
      onRoutesChanged,
    });

    // No workspaces or agents API provided — recipe path MUST succeed cleanly!
    const agentsCreateSpy = vi.fn();
    const minimalPaseo = {
      agents: { create: agentsCreateSpy },
    };

    const recipeRes = (await mock.handlers.get(orchTeamsAssistRpc.name)!(
      { recipeId: "cost_saver" },
      { paseo: minimalPaseo },
    )) as OrchTeamsAssistOutput;

    expect(agentsCreateSpy).not.toHaveBeenCalled();
    expect(recipeRes.ok).toBe(true);
    expect(recipeRes.status).toBe("completed");
    expect(recipeRes.mode).toBe("patch");
    expect(recipeRes.agentId).toBeUndefined();
    expect(recipeRes.workspaceId).toBeUndefined();
    expect(recipeRes.updated).toBe(false);
    expect(recipeRes.requiresApply).toBe(true);
    expect(recipeRes.validation?.ok).toBe(true);
    expect((recipeRes.diffSummary ?? []).length).toBeGreaterThan(0);
    // Nothing written to disk yet before explicit apply.
    expect(onTeamsChanged).not.toHaveBeenCalled();
    expect(onRoutesChanged).not.toHaveBeenCalled();

    // 1. Atomic dual-revision conflict: stale teamsRevision rejects BOTH writes.
    await expect(
      Promise.resolve().then(() =>
        mock.handlers.get(orchTeamsAssistApplyRpc.name)!(
          {
            jobId: recipeRes.jobId,
            teamsRevision: "stale-teams-rev",
            routesRevision: recipeRes.routesRevision,
          },
          { paseo: minimalPaseo },
        ),
      ),
    ).rejects.toMatchObject({ code: "ERR_CONFLICT" });
    expect(onTeamsChanged).not.toHaveBeenCalled();
    expect(onRoutesChanged).not.toHaveBeenCalled();

    // 2. Atomic dual-revision conflict: stale routesRevision rejects BOTH writes.
    await expect(
      Promise.resolve().then(() =>
        mock.handlers.get(orchTeamsAssistApplyRpc.name)!(
          {
            jobId: recipeRes.jobId,
            teamsRevision: recipeRes.teamsRevision,
            routesRevision: "stale-routes-rev",
          },
          { paseo: minimalPaseo },
        ),
      ),
    ).rejects.toMatchObject({ code: "ERR_CONFLICT" });
    expect(onTeamsChanged).not.toHaveBeenCalled();
    expect(onRoutesChanged).not.toHaveBeenCalled();

    // 3. Rollback teams if onRoutesChanged throws during apply.
    failNextRoutesWrite = true;
    await expect(
      Promise.resolve().then(() =>
        mock.handlers.get(orchTeamsAssistApplyRpc.name)!(
          { jobId: recipeRes.jobId },
          { paseo: minimalPaseo },
        ),
      ),
    ).rejects.toThrow(/simulated routes write error/);
    // Rolled back to initial teams (2 calls: write + rollback).
    expect(onTeamsChanged).toHaveBeenCalledTimes(2);
    expect(persistedTeams).toEqual(initialTeams);

    // 4. Valid apply persists both atomically and updates revisions.
    const applied = (await mock.handlers.get(orchTeamsAssistApplyRpc.name)!(
      { jobId: recipeRes.jobId },
      { paseo: minimalPaseo },
    )) as {
      ok: boolean;
      saved: boolean;
      teamsRevision: string;
      routesRevision: string;
      profile: HostRouteProfile;
    };
    expect(applied.ok).toBe(true);
    expect(applied.saved).toBe(true);
    expect(applied.profile.tiers["planner-fast"]?.primary.reasoningEffort).toBe(
      "low",
    );
    expect(applied.profile.stallTriage?.reasoningEffort).toBe("low");
    const afterTeams = (await mock.handlers.get(orchTeamsReadRpc.name)!(
      {},
      { paseo: minimalPaseo },
    )) as { revision: string };
    const afterRoutes = (await mock.handlers.get(orchRoutesReadRpc.name)!(
      {},
      { paseo: minimalPaseo },
    )) as { revision: string };
    expect(afterTeams.revision).toBe(applied.teamsRevision);
    expect(afterRoutes.revision).toBe(applied.routesRevision);

    // 5. enable_hetero_review picks a different provider from core-builder.
    const heteroRes = (await mock.handlers.get(orchTeamsAssistRpc.name)!(
      { recipeId: "enable_hetero_review" },
      { paseo: minimalPaseo },
    )) as OrchTeamsAssistOutput;
    expect(heteroRes.validation?.ok).toBe(true);
    expect(
      heteroRes.candidateProfile?.tiers["hetero-reviewer"]?.primary.provider,
    ).not.toBe(
      heteroRes.candidateProfile?.tiers["core-builder"]?.primary.provider,
    );

    rpcHandle.dispose();
    await engine.stop();
  });

  it("rpc: mode='patch' blocks orch_config_save, self-heals with 1 retry, and preserves driver supportsReadOnlySandbox=false", async () => {
    const repoRoot = await createTempRepo("baton-s3a-patch-llm-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".baton", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver();
    vi.spyOn(driver, "listHosts").mockResolvedValue(makeRichHosts());
    // Authoritative driver marks openai supportsReadOnlySandbox=false!
    vi.spyOn(driver, "listProviders").mockResolvedValue(
      makeRichProviders({ supportsReadOnlySandbox: false }),
    );

    const initialTeams = makeRichTeams();
    const initialProfile = makeRichProfile();
    // Point stallTriage to anthropic (supportsReadOnlySandbox=true) initially.
    initialProfile.stallTriage = {
      ...initialProfile.stallTriage!,
      tier: "planner-fast",
    };
    initialProfile.tiers["planner-fast"] = {
      ...initialProfile.tiers["planner-fast"]!,
      primary: { provider: "anthropic", model: "claude-haiku-4-5" },
    };

    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      sweepIntervalMs: 0,
      loadTeams: async () =>
        Object.fromEntries(initialTeams.map((t) => [t.name, t])),
      loadRoutes: async () => initialProfile,
    });
    await engine.start();

    const saveTeamsSpy = vi.fn(async () => undefined);
    const sentPrompts: string[] = [];
    const deferred: Array<(s: "completed" | "failed" | "canceled" | "timeout") => void> = [];

    const mock = createMockServerContext();
    const rpcHandle = registerOrchestratorRpcHandlers(mock.server as never, {
      engine,
      loadSavedTeams: async () => initialTeams,
      loadSavedRoutes: async () => initialProfile,
      onTeamsChanged: saveTeamsSpy,
      waitForTurn: () =>
        new Promise((resolve) => {
          deferred.push(resolve);
        }),
    });

    // paseo.providers.snapshot() omits supportsReadOnlySandbox — MUST NOT overwrite driver's false!
    const fakePaseo = {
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
                  thinkingOptions: [{ id: "low" }],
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
              id: "ws-patch",
              name: "patch-ws",
              title: "Patch",
              workspaceDirectory: repoRoot,
              archivingAt: null,
            },
          ],
        }),
        ref: (wsId: string) => ({
          id: wsId,
          agents: { create: async () => ({ id: "designer-patch-1", workspaceId: wsId }) },
        }),
      },
      agents: {
        ref: (agentId: string) => ({
          id: agentId,
          current: () => ({ id: agentId, status: "idle", archivedAt: null }),
          refresh: async () => ({ agent: { id: agentId, status: "idle", archivedAt: null } }),
          timeline: { refetch: async () => ({ entries: [] }) },
          send: async (msg: string) => {
            sentPrompts.push(msg);
          },
        }),
      },
    };

    const started = (await mock.handlers.get(orchTeamsAssistRpc.name)!(
      {
        workspaceId: "ws-patch",
        agentId: "designer-patch-1",
        mode: "patch",
        async: true,
        message: "switch planner-fast to openai/gpt-5",
      },
      { paseo: fakePaseo },
    )) as OrchTeamsAssistOutput;

    expect(started.status).toBe("running");
    expect(started.mode).toBe("patch");

    for (let i = 0; i < 50 && deferred.length < 1; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(deferred).toHaveLength(1);
    expect(rpcHandle.isPatchTurnActive("designer-patch-1")).toBe(true);
    expect(sentPrompts[0]).toContain("orch_config_propose_patch");

    // Attempt 0: propose switching stallTriage tier to openai (supportsReadOnlySandbox=false) -> must fail validation and trigger retry!
    expect(
      rpcHandle.proposePatch("designer-patch-1", {
        ops: [
          {
            op: "update_tier_field",
            tierId: "planner-fast",
            field: "primary.provider",
            value: "openai",
          },
          {
            op: "update_tier_field",
            tierId: "planner-fast",
            field: "primary.model",
            value: "gpt-5",
          },
        ],
      }).ok,
    ).toBe(true);
    deferred.shift()!("completed");

    for (let i = 0; i < 50 && deferred.length < 1; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(deferred).toHaveLength(1);
    expect(sentPrompts).toHaveLength(2);
    expect(sentPrompts[1]).toContain("supportsReadOnlySandbox=false");

    // Attempt 1: self-heal by choosing anthropic/claude-sonnet-4-5 (supportsReadOnlySandbox=true).
    expect(
      rpcHandle.proposePatch("designer-patch-1", {
        ops: [
          {
            op: "update_tier_field",
            tierId: "planner-fast",
            field: "primary.model",
            value: "claude-sonnet-4-5",
          },
        ],
      }).ok,
    ).toBe(true);
    deferred.shift()!("completed");

    let status = (await mock.handlers.get(orchTeamsAssistStatusRpc.name)!(
      { jobId: started.jobId },
      { paseo: fakePaseo },
    )) as OrchTeamsAssistOutput;
    for (let i = 0; i < 50 && status.status === "running"; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
      status = (await mock.handlers.get(orchTeamsAssistStatusRpc.name)!(
        { jobId: started.jobId },
        { paseo: fakePaseo },
      )) as OrchTeamsAssistOutput;
    }

    expect(status.status).toBe("completed");
    expect(status.mode).toBe("patch");
    expect(status.requiresApply).toBe(true);
    expect(status.validation?.ok).toBe(true);
    expect(status.validation?.attempts).toBe(2);
    expect(status.updated).toBe(false);
    expect(saveTeamsSpy).not.toHaveBeenCalled();
    expect(rpcHandle.isPatchTurnActive("designer-patch-1")).toBe(false);

    rpcHandle.dispose();
    await engine.stop();
  });

  it("rpc: orch.merge.action(deliver) delegates to executeDeliverWithGate for protected branch verification and skip validation", async () => {
    const repoRoot = await createTempRepo("baton-s3a-deliver-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".baton", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver();
    const baseTeams = makeRichTeams();
    const team = baseTeams[0]!;
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      sweepIntervalMs: 0,
      loadTeams: async () => ({ [team.name]: team }),
      loadRoutes: async () => makeRichProfile(),
    });
    await engine.start();

    const run = await engine.createRun({
      runId: "run-deliver-gate",
      repoRoot,
      teamName: team.name,
      mode: "contract",
      gate: "risk-gate",
      captainRef: { hostId: "local", workspaceId: "ws-d", agentId: "cap-d" },
    });
    await store.withRunLock(run.runId, async () => {
      const latest = (await store.loadSnapshot(run.runId))!;
      await engine.persistAndEmit({ ...latest, status: "active" }, []);
    });

    // Write and commit a failing .baton/verify.yaml to verify failedSlot propagation with a clean repo.
    await fs.mkdir(path.join(repoRoot, ".baton"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, ".baton", "verify.yaml"),
      [
        "version: 1",
        "slots:",
        "  typecheck:",
        '    - "exit 1"',
        "",
      ].join("\n"),
      "utf8",
    );
    await execFile("git", ["add", ".baton/verify.yaml"], { cwd: repoRoot });
    await execFile("git", ["commit", "-m", "add verify.yaml"], { cwd: repoRoot });

    const mock = createMockServerContext();
    const rpcHandle = registerOrchestratorRpcHandlers(mock.server as never, {
      engine,
    });

    // 1. Failing verification on protected branch `main` returns ok=false + failedSlot="typecheck".
    const failedDeliver = (await mock.handlers.get(orchMergeActionRpc.name)!(
      { action: "deliver", runId: run.runId, targetBranch: "main" },
      { paseo: {} },
    )) as {
      action: "deliver";
      delivery: { ok: boolean; failedSlot?: string; error?: string };
    };
    expect(failedDeliver.action).toBe("deliver");
    expect(failedDeliver.delivery.ok).toBe(false);
    expect(failedDeliver.delivery.failedSlot).toBe("typecheck");

    // 2. skipFullVerify=true without skipReason is rejected by gate.
    const badSkip = (await mock.handlers.get(orchMergeActionRpc.name)!(
      {
        action: "deliver",
        runId: run.runId,
        targetBranch: "main",
        skipFullVerify: true,
      },
      { paseo: {} },
    )) as {
      action: "deliver";
      delivery: { ok: boolean; error?: string };
    };
    expect(badSkip.delivery.ok).toBe(false);
    expect(badSkip.delivery.error).toContain("skipReason");

    // 3. skipFullVerify=true with non-empty skipReason succeeds with audit fields.
    const skipped = (await mock.handlers.get(orchMergeActionRpc.name)!(
      {
        action: "deliver",
        runId: run.runId,
        targetBranch: "main",
        skipFullVerify: true,
        skipReason: "emergency hotfix tested manually",
      },
      { paseo: {} },
    )) as {
      action: "deliver";
      delivery: {
        ok: boolean;
        skippedFullVerify?: boolean;
        skipReason?: string;
        warnings?: string[];
      };
    };
    expect(skipped.delivery.ok).toBe(true);
    expect(skipped.delivery.skippedFullVerify).toBe(true);
    expect(skipped.delivery.skipReason).toBe("emergency hotfix tested manually");
    expect((skipped.delivery.warnings ?? []).length).toBeGreaterThanOrEqual(1);

    rpcHandle.dispose();
    await engine.stop();
  });

  it("F-01 rejects busy reused agent in patch mode and holds save guard across timeout until turn settles", async () => {
    const repoRoot = await createTempRepo("baton-v12-f01-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".baton", "runs"));
    const git = new GitExec();
    const driver = new MockHostDriver({
      hosts: makeRichHosts(),
      providers: makeRichProviders(),
    });
    const worktrees = new WorktreeManager(git, repoRoot);
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier: new KernelVerifier(git),
      mergeQueue: new MergeQueue(git, worktrees, repoRoot),
      sweepIntervalMs: 0,
      loadTeams: async () =>
        Object.fromEntries(makeRichTeams().map((t) => [t.name, t])),
      loadRoutes: async () => makeRichProfile(),
    });
    await engine.start();

    let agentStatus = "running";
    let agentActiveTurn: { id: string } | null = null;
    let cachedStatus = "running";
    let cachedActiveTurn: { id: string } | null = null;
    const cancelSpy = vi.fn(async () => undefined);
    const waitResults: Array<"completed" | "failed" | "canceled" | "timeout"> = [
      "timeout",
    ];
    const mock = createMockServerContext();
    const rpcHandle = registerOrchestratorRpcHandlers(mock.server as never, {
      engine,
      loadSavedTeams: async () => makeRichTeams(),
      loadSavedRoutes: async () => makeRichProfile(),
      waitForTurn: async () => waitResults.shift() ?? "timeout",
    });

    const fakePaseo = {
      providers: { snapshot: async () => ({ entries: [] }) },
      workspaces: {
        list: async () => ({
          entries: [
            {
              id: "ws-f01",
              name: "f01-ws",
              title: "F01",
              workspaceDirectory: repoRoot,
              archivingAt: null,
            },
          ],
        }),
        ref: (wsId: string) => ({
          id: wsId,
          agents: { create: async () => ({ id: "designer-f01", workspaceId: wsId }) },
        }),
      },
      agents: {
        ref: (agentId: string) => ({
          id: agentId,
          current: () => ({
            id: agentId,
            status: cachedStatus,
            activeTurn: cachedActiveTurn,
            archivedAt: null,
          }),
          refresh: async () => ({
            agent: {
              id: agentId,
              status: agentStatus,
              activeTurn: agentActiveTurn,
              archivedAt: null,
            },
          }),
          timeline: { refetch: async () => ({ entries: [] }) },
          send: async () => undefined,
          cancel: cancelSpy,
        }),
      },
    };

    // 1. Busy reused agent in mode="patch" is rejected with ERR_INVALID_STATE.
    await expect(
      mock.handlers.get(orchTeamsAssistRpc.name)!(
        {
          workspaceId: "ws-f01",
          agentId: "designer-f01",
          mode: "patch",
          async: true,
          message: "change something",
        },
        { paseo: fakePaseo },
      ),
    ).rejects.toThrow(/ERR_INVALID_STATE/);

    // 1b. F-R1-03: Stale cached current()="idle" but fresh refresh() reports activeTurn != null.
    cachedStatus = "idle";
    cachedActiveTurn = null;
    agentStatus = "idle";
    agentActiveTurn = { id: "turn-external-1" };
    await expect(
      mock.handlers.get(orchTeamsAssistRpc.name)!(
        {
          workspaceId: "ws-f01",
          agentId: "designer-f01",
          mode: "patch",
          async: true,
          message: "should be blocked by activeTurn",
        },
        { paseo: fakePaseo },
      ),
    ).rejects.toThrow(/ERR_INVALID_STATE/);

    // 2. Idle agent whose turn times out: cancel() called, attempts === 1 (F-06),
    // save guard stays active, late proposePatch is rejected, and settlePatchTurn releases it.
    agentStatus = "idle";
    agentActiveTurn = null;
    const started = (await mock.handlers.get(orchTeamsAssistRpc.name)!(
      {
        workspaceId: "ws-f01",
        agentId: "designer-f01",
        mode: "patch",
        async: true,
        message: "lower effort",
      },
      { paseo: fakePaseo },
    )) as { jobId: string };

    let statusRes: OrchTeamsAssistOutput | null = null;
    for (let i = 0; i < 40; i++) {
      const next = (await mock.handlers.get(orchTeamsAssistStatusRpc.name)!(
        { jobId: started.jobId },
        { paseo: fakePaseo },
      )) as OrchTeamsAssistOutput;
      if (next.status !== "running") {
        statusRes = next;
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(statusRes?.status).toBe("timeout");
    expect(statusRes?.validation?.attempts).toBe(1);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(rpcHandle.isPatchTurnActive("designer-f01")).toBe(true);

    const latePropose = rpcHandle.proposePatch("designer-f01", { ops: [] });
    expect(latePropose.ok).toBe(false);
    expect(latePropose.error).toContain("ERR_CONTRACT_VIOLATION");

    // Attempting to start another patch turn while guard is unsettled is rejected.
    await expect(
      mock.handlers.get(orchTeamsAssistRpc.name)!(
        {
          workspaceId: "ws-f01",
          agentId: "designer-f01",
          mode: "patch",
          async: true,
          message: "retry too early",
        },
        { paseo: fakePaseo },
      ),
    ).rejects.toThrow(/ERR_INVALID_STATE/);

    // Real agent.turn.after settles the expired guard.
    rpcHandle.settlePatchTurn("designer-f01", false);
    expect(rpcHandle.isPatchTurnActive("designer-f01")).toBe(false);

    rpcHandle.dispose();
    await engine.stop();
  });

  it("F-02 enforces immutable base revisions, ignores null client revisions, and blocks concurrent double apply", async () => {
    const repoRoot = await createTempRepo("baton-v12-f02-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".baton", "runs"));
    const git = new GitExec();
    let persistedTeams = makeRichTeams();
    let persistedProfile = makeRichProfile();
    const driver = new MockHostDriver({
      hosts: makeRichHosts(),
      providers: makeRichProviders(),
    });
    const worktrees = new WorktreeManager(git, repoRoot);
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier: new KernelVerifier(git),
      mergeQueue: new MergeQueue(git, worktrees, repoRoot),
      sweepIntervalMs: 0,
      loadTeams: async () =>
        Object.fromEntries(persistedTeams.map((t) => [t.name, t])),
      loadRoutes: async () => persistedProfile,
    });
    await engine.start();

    const mock = createMockServerContext();
    const rpcHandle = registerOrchestratorRpcHandlers(mock.server as never, {
      engine,
      loadSavedTeams: async () => persistedTeams,
      loadSavedRoutes: async () => persistedProfile,
      onTeamsChanged: async (next) => {
        await new Promise((r) => setTimeout(r, 15));
        persistedTeams = next.teams;
      },
      onRoutesChanged: async (next) => {
        await new Promise((r) => setTimeout(r, 15));
        persistedProfile = next;
      },
    });

    // 1. Passing explicit null client revisions is ignored (succeeds when base matches disk).
    const preview1 = (await mock.handlers.get(orchTeamsAssistRpc.name)!(
      {
        recipeId: "cost_saver",
        mode: "patch",
        teamsRevision: null,
        routesRevision: null,
      },
      { paseo: {} },
    )) as OrchTeamsAssistOutput;
    expect(preview1.validation?.ok).toBe(true);
    expect(preview1.requiresApply).toBe(true);
    // F-03: No hardcoded Chinese text from server fallback.
    expect(preview1.reply ?? "").not.toMatch(/[\u4e00-\u9fff]/);

    // 2. Concurrent double apply: strictly one succeeds, second fails with ERR_INVALID_STATE.
    const [r1, r2] = await Promise.allSettled([
      mock.handlers.get(orchTeamsAssistApplyRpc.name)!(
        { jobId: preview1.jobId, teamsRevision: null, routesRevision: null },
        { paseo: {} },
      ),
      mock.handlers.get(orchTeamsAssistApplyRpc.name)!(
        { jobId: preview1.jobId, teamsRevision: null, routesRevision: null },
        { paseo: {} },
      ),
    ]);
    const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
    const rejected = [r1, r2].filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0]!.reason)).toContain("ERR_INVALID_STATE");

    // 3. Stale base revision is rejected even when client passes the new current revision.
    const preview2 = (await mock.handlers.get(orchTeamsAssistRpc.name)!(
      { recipeId: "max_quality", mode: "patch" },
      { paseo: {} },
    )) as OrchTeamsAssistOutput;
    expect(preview2.requiresApply).toBe(true);
    const updatedProfile = structuredClone(persistedProfile);
    updatedProfile.tiers["core-builder"]!.primary.reasoningEffort = "low";
    await rpcHandle.saveRoutes(updatedProfile);
    const freshRoutes = (await mock.handlers.get(orchRoutesReadRpc.name)!(
      {},
      { paseo: {} },
    )) as { revision: string };
    await expect(
      mock.handlers.get(orchTeamsAssistApplyRpc.name)!(
        { jobId: preview2.jobId, routesRevision: freshRoutes.revision },
        { paseo: {} },
      ),
    ).rejects.toThrow(/ERR_CONFLICT/);

    rpcHandle.dispose();
    await engine.stop();
  });

  it("F-06 scopes toRecipeProviders to target host so remote-only providers do not leak into local recipes", async () => {
    const repoRoot = await createTempRepo("baton-v12-f06-host-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".baton", "runs"));
    const git = new GitExec();
    const multiHosts: HostInfo[] = [
      ...makeRichHosts(),
      {
        hostId: "remote-gpu",
        label: "Remote GPU",
        online: true,
        os: "linux",
        capabilities: ["gpu"],
      },
    ];
    const multiProviders: ProviderCatalogEntry[] = [
      ...makeRichProviders({ secondProvider: false }), // local has only openai
      {
        hostId: "remote-gpu",
        provider: "remote-only-llm",
        ready: true,
        models: [{ id: "gpu-model-1", label: "GPU Model 1" }],
        capabilities: {
          supportsReasoningEffort: true,
          supportsToolPolicies: true,
          supportsMcpServers: true,
          supportsAppendSystemPrompt: true,
          supportsReadOnlySandbox: true,
        },
      },
    ];
    const driver = new MockHostDriver({
      hosts: multiHosts,
      providers: multiProviders,
    });
    const worktrees = new WorktreeManager(git, repoRoot);
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier: new KernelVerifier(git),
      mergeQueue: new MergeQueue(git, worktrees, repoRoot),
      sweepIntervalMs: 0,
      loadTeams: async () =>
        Object.fromEntries(makeRichTeams().map((t) => [t.name, t])),
      loadRoutes: async () => makeRichProfile(),
    });
    await engine.start();

    const mock = createMockServerContext();
    const rpcHandle = registerOrchestratorRpcHandlers(mock.server as never, {
      engine,
      loadSavedTeams: async () => makeRichTeams(),
      loadSavedRoutes: async () => makeRichProfile(),
    });

    const preview = (await mock.handlers.get(orchTeamsAssistRpc.name)!(
      { recipeId: "enable_hetero_review", mode: "patch" },
      { paseo: {} },
    )) as OrchTeamsAssistOutput;
    const serialized = JSON.stringify(preview.patchOps ?? []);
    expect(serialized).not.toContain("remote-only-llm");
    expect(serialized).not.toContain("gpu-model-1");

    rpcHandle.dispose();
    await engine.stop();
  });

  it("F-R1-02 reports status/turnStatus=failed, requiresApply=false, attempts=1 when turnHandle.send() throws in patch mode", async () => {
    const repoRoot = await createTempRepo("baton-v12-fr102-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".baton", "runs"));
    const git = new GitExec();
    const driver = new MockHostDriver({
      hosts: makeRichHosts(),
      providers: makeRichProviders(),
    });
    const worktrees = new WorktreeManager(git, repoRoot);
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier: new KernelVerifier(git),
      mergeQueue: new MergeQueue(git, worktrees, repoRoot),
      sweepIntervalMs: 0,
      loadTeams: async () =>
        Object.fromEntries(makeRichTeams().map((t) => [t.name, t])),
      loadRoutes: async () => makeRichProfile(),
    });
    await engine.start();

    const mock = createMockServerContext();
    const rpcHandle = registerOrchestratorRpcHandlers(mock.server as never, {
      engine,
      loadSavedTeams: async () => makeRichTeams(),
      loadSavedRoutes: async () => makeRichProfile(),
      waitForTurn: async () => "completed",
    });

    const fakePaseo = {
      providers: { snapshot: async () => ({ entries: [] }) },
      workspaces: {
        list: async () => ({
          entries: [
            {
              id: "ws-fr102",
              name: "fr102-ws",
              title: "FR102",
              workspaceDirectory: repoRoot,
              archivingAt: null,
            },
          ],
        }),
        ref: (wsId: string) => ({
          id: wsId,
          agents: { create: async () => ({ id: "designer-fr102", workspaceId: wsId }) },
        }),
      },
      agents: {
        ref: (agentId: string) => ({
          id: agentId,
          current: () => ({ id: agentId, status: "idle", activeTurn: null, archivedAt: null }),
          refresh: async () => ({
            agent: { id: agentId, status: "idle", activeTurn: null, archivedAt: null },
          }),
          timeline: { refetch: async () => ({ entries: [] }) },
          send: async () => {
            throw new Error("transport disconnected");
          },
        }),
      },
    };

    const started = (await mock.handlers.get(orchTeamsAssistRpc.name)!(
      {
        workspaceId: "ws-fr102",
        agentId: "designer-fr102",
        mode: "patch",
        async: true,
        message: "adjust tier",
      },
      { paseo: fakePaseo },
    )) as { jobId: string };

    let statusRes: OrchTeamsAssistOutput | null = null;
    for (let i = 0; i < 40; i++) {
      const next = (await mock.handlers.get(orchTeamsAssistStatusRpc.name)!(
        { jobId: started.jobId },
        { paseo: fakePaseo },
      )) as OrchTeamsAssistOutput;
      if (next.status !== "running") {
        statusRes = next;
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(statusRes?.status).toBe("failed");
    expect(statusRes?.turnStatus).toBe("failed");
    expect(statusRes?.requiresApply).toBe(false);
    expect(statusRes?.validation?.attempts).toBe(1);
    expect(rpcHandle.isPatchTurnActive("designer-fr102")).toBe(false);

    rpcHandle.dispose();
    await engine.stop();
  });
});
