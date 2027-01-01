import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FsStore, enqueueCaptainOutbox } from "@baton/core";
import { GitExec, KernelVerifier, MergeQueue, WorktreeManager } from "@baton/isolation";
import {
  CAPTAIN_OUTBOX_KEEPALIVE_ENDED_MS,
  CAPTAIN_OUTBOX_KEEPALIVE_STARTED_MS,
  type AgentRef,
  type NewTaskInput,
} from "@baton/protocol";
import {
  DEFAULT_MCP_HOST_SETTINGS,
  MockHostDriver,
  OrchestratorEngine,
  ToolRouter,
  type EngineDeps,
} from "@baton/server";
import { makeTopology } from "../../core/test/fixtures.js";
import { dispatchReadyTasks } from "../src/engine-dispatch.js";

const realSetTimeout = globalThis.setTimeout.bind(globalThis);
const realDateNow = Date.now.bind(Date);

type ParsedPayload = {
  ok?: boolean;
  code?: string;
  message?: string;
  hint?: string;
  nextSteps?: unknown[];
  details?: Record<string, unknown>;
  [key: string]: unknown;
};

function parseData(res: { text: string; data?: unknown }): ParsedPayload {
  return (
    (res.data as ParsedPayload | undefined) ??
    (JSON.parse(res.text) as ParsedPayload)
  );
}

async function realSleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    realSetTimeout(resolve, ms);
  });
}

async function waitForRealIo(
  predicate: () => boolean,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = realDateNow() + timeoutMs;
  while (!predicate() && realDateNow() < deadline) {
    await realSleep(10);
  }
}

async function createTempRepo(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const git = new GitExec();
  await git.run(dir, ["init", "-b", "main"]);
  await git.run(dir, ["config", "user.email", "test@example.com"]);
  await git.run(dir, ["config", "user.name", "Test"]);
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "src", "app.ts"), "export const v = 1;\n", "utf8");
  await git.run(dir, ["add", "."]);
  await git.run(dir, ["commit", "-m", "init"]);
  return dir;
}

function makeTaskInput(
  overrides: Partial<NewTaskInput> & Pick<NewTaskInput, "id" | "title">,
): NewTaskInput {
  return {
    grade: "contract",
    kind: "implementation",
    objective: `Objective for ${overrides.title}`,
    role: "engineer-1",
    after: [],
    difficulty: "M",
    inScope: ["src/app.ts"],
    outOfScope: [],
    acceptance: ["passes checks"],
    verifyCommands: [],
    isolation: "worktree",
    reviewQuorum: 1,
    maxRepairRounds: 2,
    planApprovalRequired: false,
    ...overrides,
  };
}

interface Rig {
  repoRoot: string;
  store: FsStore;
  git: GitExec;
  worktrees: WorktreeManager;
  verifier: KernelVerifier;
  mergeQueue: MergeQueue;
  driver: MockHostDriver;
  captainRef: AgentRef;
  engine: OrchestratorEngine;
  router: ToolRouter;
  topology: ReturnType<typeof makeTopology>;
}

describe("Cold boot reload notifications and runtime host settings", () => {
  const tempDirs: string[] = [];
  const engines: OrchestratorEngine[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (engines.length > 0) {
      await engines.pop()!.stop().catch(() => undefined);
    }
    while (tempDirs.length > 0) {
      await fs
        .rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
        .catch(() => undefined);
    }
  });

  async function stopEngine(engine: OrchestratorEngine): Promise<void> {
    const index = engines.indexOf(engine);
    if (index >= 0) engines.splice(index, 1);
    await engine.stop().catch(() => undefined);
  }

  function newEngine(
    rig: Omit<Rig, "engine" | "router">,
    opts?: { getMcpSettings?: EngineDeps["getMcpSettings"]; now?: () => number },
  ): OrchestratorEngine {
    const engine = new OrchestratorEngine({
      store: rig.store,
      driver: rig.driver,
      worktrees: rig.worktrees,
      verifier: rig.verifier,
      mergeQueue: rig.mergeQueue,
      loadTeams: async () => ({ "default-dev": rig.topology }),
      sweepIntervalMs: 0,
      ...(opts?.now !== undefined ? { now: opts.now } : {}),
      ...(opts?.getMcpSettings !== undefined
        ? { getMcpSettings: opts.getMcpSettings }
        : {}),
    });
    engines.push(engine);
    return engine;
  }

  async function createRig(opts?: {
    useFakeTimers?: boolean;
    autoStart?: boolean;
    now?: () => number;
    getMcpSettings?: EngineDeps["getMcpSettings"];
  }): Promise<Rig> {
    if (opts?.useFakeTimers) {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
      });
      vi.setSystemTime(1_735_300_000_000);
    }

    const repoRoot = await createTempRepo("dpo-coldboot-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver(
      opts?.now !== undefined ? { now: opts.now } : undefined,
    );

    const captainSpawn = await driver.spawnAgent({
      runId: "meta",
      role: "captain",
      hostId: "local",
      workspaceId: "ws-coldboot",
      title: "captain",
      cwd: null,
      endpoint: { host: "local", provider: "openai", model: "gpt-5" },
      systemPrompt: "captain",
      initialPrompt: "",
      env: {},
      labels: {},
      transportMode: "proxy-relay",
    });
    const captainRef: AgentRef = captainSpawn.agentRef;
    const topology = makeTopology();
    const base = {
      repoRoot,
      store,
      git,
      worktrees,
      verifier,
      mergeQueue,
      driver,
      captainRef,
      topology,
    };
    const engine = newEngine(base, {
      ...(opts?.now !== undefined ? { now: opts.now } : {}),
      ...(opts?.getMcpSettings !== undefined
        ? { getMcpSettings: opts.getMcpSettings }
        : {}),
    });
    if (opts?.autoStart !== false) {
      await engine.start();
    }
    return { ...base, engine, router: new ToolRouter(engine) };
  }

  async function createActiveRun(
    rig: Rig,
    runId: string,
    opts?: { budget?: { maxWallTimeMs?: number; maxTotalAttempts?: number } },
  ) {
    const run = await rig.engine.createRun({
      runId,
      repoRoot: rig.repoRoot,
      teamName: "default-dev",
      mode: "contract",
      gate: "risk-gate",
      captainRef: rig.captainRef,
      testAuthorExempt: true,
      ...(opts?.budget !== undefined ? { budget: opts.budget } : {}),
      integrationSmokeCommands: [],
    });
    const brief = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        { action: "brief", runId, title: runId, goal: "coldboot runtime test", acceptance: ["ok"] },
        rig.captainRef,
      ),
    );
    expect(brief.ok).toBe(true);
    const kickoff = parseData(
      await rig.router.callCaptainTool("orch_run", { action: "kickoff", runId }, rig.captainRef),
    );
    expect(kickoff.ok).toBe(true);
    return run;
  }

  async function addTask(
    rig: Rig,
    runId: string,
    taskId: string,
    overrides?: Partial<NewTaskInput>,
  ) {
    const res = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId,
          tasks: [makeTaskInput({ id: taskId, title: `Task ${taskId}`, ...overrides })],
        },
        rig.captainRef,
      ),
    );
    expect(res.ok).toBe(true);
  }

  function captainMessages(rig: Rig, fromIndex = 0) {
    return rig.driver.calls
      .slice(fromIndex)
      .filter(
        (call) =>
          call.method === "sendMessage" &&
          call.agentRef.agentId === rig.captainRef.agentId &&
          call.agentRef.hostId === rig.captainRef.hostId,
      );
  }

  it("reloading an already paused run sends zero Captain messages and resumeCaptainWake returns flushed:false while paused", async () => {
    const rig = await createRig();
    const runId = "run-paused-reload";
    await createActiveRun(rig, runId);
    await addTask(rig, runId, "t-paused-reload");

    const paused = await rig.engine.pauseRun(runId, "manual_pause_before_reload", {
      notifyCaptain: false,
    });
    expect(paused.ok).toBe(true);

    // A leftover [cold_boot_paused] wake item must not fire on reload of a paused run.
    await rig.store.withRunLock(runId, async () => {
      const cur = (await rig.store.loadSnapshot(runId))!;
      const enqueued = enqueueCaptainOutbox(
        cur,
        {
          source: "kernel_event",
          kind: "cold_boot_paused",
          fromRole: "kernel",
          text: "[cold_boot_paused] stale pending notice",
          wakeRequired: true,
        },
        Date.now(),
      );
      if (enqueued.enqueued) await rig.store.saveSnapshotAtomic(enqueued.state);
    });

    await stopEngine(rig.engine);
    const reloaded = newEngine(rig);
    const beforeStart = rig.driver.calls.length;
    await reloaded.start();
    await realSleep(60);
    expect(captainMessages(rig, beforeStart)).toHaveLength(0);

    const resumed = await reloaded.resumeCaptainWake(runId, "still paused after reload");
    expect(resumed.ok).toBe(true);
    expect(resumed.flushed).toBe(false);
    expect(resumed.state?.status).toBe("paused");
    expect(captainMessages(rig, beforeStart)).toHaveLength(0);
    await stopEngine(reloaded);
  });

  it("reloading an active run converts to cold_boot_paused with zero Captain messages and resumeCaptainWake returns flushed:false with zero sends", async () => {
    const rig = await createRig();
    const runId = "run-active-cold-reload";
    await createActiveRun(rig, runId);
    await addTask(rig, runId, "t-active-cold");
    const beforeReload = (await rig.engine.getRun(runId))!;
    expect(beforeReload.status).toBe("active");
    expect(Object.keys(beforeReload.leases).length).toBeGreaterThan(0);

    await stopEngine(rig.engine);
    const reloaded = newEngine(rig);
    const beforeStart = rig.driver.calls.length;
    await reloaded.start();
    await realSleep(60);

    const afterReload = (await reloaded.getRun(runId))!;
    expect(afterReload.status).toBe("paused");
    expect(
      Object.values(afterReload.leases).every((lease) => lease.status !== "active"),
    ).toBe(true);
    const coldMessages = captainMessages(rig, beforeStart);
    expect(coldMessages).toHaveLength(0);
    expect(coldMessages.some((m) => m.method === "sendMessage" && m.text.includes("[cold_boot_paused]"))).toBe(false);

    const resumed = await reloaded.resumeCaptainWake(runId, "still paused after cold boot");
    expect(resumed.ok).toBe(true);
    expect(resumed.flushed).toBe(false);
    expect(resumed.state?.status).toBe("paused");
    expect(captainMessages(rig, beforeStart)).toHaveLength(0);
    await stopEngine(reloaded);
  });

  it("serializes concurrent engine.start() calls and performs cold-boot recovery only once", async () => {
    const rig = await createRig({ autoStart: false });
    const run = await rig.engine.createRun({
      runId: "run-concurrent-start",
      repoRoot: rig.repoRoot,
      teamName: "default-dev",
      mode: "contract",
      gate: "risk-gate",
      captainRef: rig.captainRef,
      testAuthorExempt: true,
      integrationSmokeCommands: [],
    });
    await rig.store.withRunLock(run.runId, async () => {
      const cur = (await rig.store.loadSnapshot(run.runId))!;
      await rig.store.saveSnapshotAtomic({
        ...cur,
        status: "active",
        bootId: "stale-boot-id",
        eventSeq: 7,
        updatedAt: Date.now(),
      });
    });

    const listSpy = vi.spyOn(rig.store, "listRunIds");
    const subscribeSpy = vi.spyOn(rig.driver, "subscribeEvents");
    const before = rig.driver.calls.length;

    const p1 = rig.engine.start();
    const p2 = rig.engine.start();
    const p3 = rig.engine.start();
    expect(p2).toBe(p1);
    expect(p3).toBe(p1);
    await Promise.all([p1, p2, p3]);

    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(subscribeSpy).toHaveBeenCalledTimes(1);
    expect(rig.engine.isStarted()).toBe(true);
    const after = (await rig.engine.getRun(run.runId))!;
    expect(after.status).toBe("paused");
    expect(after.eventSeq).toBe(8);
    expect(captainMessages(rig, before)).toHaveLength(0);

    await rig.engine.start();
    expect(listSpy).toHaveBeenCalledTimes(1);
  });

  it("budget-driven pause still notifies Captain with [run_paused]", async () => {
    let clock = 1_735_300_000_000;
    const rig = await createRig({ now: () => clock });
    const run = await createActiveRun(rig, "run-budget-pause", {
      budget: { maxWallTimeMs: 100 },
    });
    const before = rig.driver.calls.length;
    clock += 500;
    await dispatchReadyTasks(rig.engine, run.runId);
    await waitForRealIo(() => captainMessages(rig, before).length >= 1);

    const after = (await rig.engine.getRun(run.runId))!;
    expect(after.status).toBe("paused");
    const messages = captainMessages(rig, before).map((m) =>
      m.method === "sendMessage" ? m.text : "",
    );
    expect(messages.length).toBeGreaterThanOrEqual(1);
    expect(messages.some((text) => text.includes("[run_paused]"))).toBe(true);
    expect(messages.some((text) => text.includes("Budget exceeded"))).toBe(true);
    expect(messages.some((text) => text.includes("[cold_boot_paused]"))).toBe(false);
  });

  it("applyRuntimeSettings hot-updates sharedNoteMaxBytes for member and captain writes with accurate shrink rejection details and remediation", async () => {
    const rig = await createRig();
    const runId = "run-dynamic-notes";
    await createActiveRun(rig, runId);
    await addTask(rig, runId, "t-notes-warmup", {
      kind: "research",
      role: "engineer-1",
      isolation: "read-only",
      inScope: [],
      verifyCommands: [],
    });
    const cancel = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        { action: "cancel", runId, taskId: "t-notes-warmup", reason: "keep idle member for notes" },
        rig.captainRef,
      ),
    );
    expect(cancel.ok).toBe(true);
    const state0 = (await rig.engine.getRun(runId))!;
    const memberRef = state0.members["engineer-1"]!.agentRef;

    expect(rig.engine.getSharedNoteMaxBytes()).toBe(
      DEFAULT_MCP_HOST_SETTINGS.sharedNoteMaxBytes,
    );
    rig.engine.applyRuntimeSettings({
      ...DEFAULT_MCP_HOST_SETTINGS,
      sharedNoteMaxBytes: 65_536,
    });
    expect(rig.engine.getSharedNoteMaxBytes()).toBe(65_536);

    // Expanded 64KB cap: 40KB writes succeed for both member and Captain.
    const memberBigBody = "M".repeat(40_000);
    const memberBig = await rig.router.callMemberTool(
      "member_note",
      { action: "write", runId, key: "member-expanded", title: "Member expanded", body: memberBigBody },
      memberRef,
    );
    expect(memberBig.isError).not.toBe(true);
    expect(parseData(memberBig).ok).toBe(true);
    await expect(rig.store.readSharedNote(runId, "member-expanded")).resolves.toBe(memberBigBody);

    const captainBigBody = "C".repeat(40_000);
    const captainBig = await rig.router.callCaptainTool(
      "orch_note",
      { action: "write", runId, key: "captain-expanded", title: "Captain expanded", body: captainBigBody },
      rig.captainRef,
    );
    expect(captainBig.isError).not.toBe(true);
    expect(parseData(captainBig).ok).toBe(true);
    await expect(rig.store.readSharedNote(runId, "captain-expanded")).resolves.toBe(captainBigBody);

    // Shrunk 2KB cap: oversized writes are rejected with accurate details.maxBytes and remediation hints.
    rig.engine.applyRuntimeSettings({
      ...DEFAULT_MCP_HOST_SETTINGS,
      sharedNoteMaxBytes: 2_048,
    });
    expect(rig.engine.getSharedNoteMaxBytes()).toBe(2_048);

    const memberShrink = await rig.router.callMemberTool(
      "member_note",
      {
        action: "write",
        runId,
        key: "member-shrunk",
        title: "Member shrunk",
        body: "m".repeat(3_000),
      },
      memberRef,
    );
    expect(memberShrink.isError).toBe(true);
    const memberPayload = parseData(memberShrink);
    expect(memberPayload.code).toBe("ERR_CONTRACT_VIOLATION");
    expect(memberPayload.details).toMatchObject({
      key: "member-shrunk",
      bytes: 3_000,
      maxBytes: 2_048,
    });
    expect(memberPayload.message).toContain("> 2048 bytes");
    expect(memberPayload.hint).toContain("<= 2048 bytes");
    expect((memberPayload.nextSteps ?? []).map(String).join(" ")).toContain("<= 2048 bytes");
    expect((await rig.engine.getRun(runId))!.sharedNotes["member-shrunk"]).toBeUndefined();
    await expect(rig.store.readSharedNote(runId, "member-shrunk")).resolves.toBeNull();

    const captainShrink = await rig.router.callCaptainTool(
      "orch_note",
      {
        action: "write",
        runId,
        key: "captain-shrunk",
        title: "Captain shrunk",
        body: "c".repeat(3_000),
      },
      rig.captainRef,
    );
    expect(captainShrink.isError).toBe(true);
    const captainPayload = parseData(captainShrink);
    expect(captainPayload.code).toBe("ERR_CONTRACT_VIOLATION");
    expect(captainPayload.details).toEqual(
      expect.objectContaining({
        key: "captain-shrunk",
        bytes: 3_000,
        maxBytes: 2_048,
      }),
    );
    expect(captainPayload.message).toContain("> 2048 bytes");
    expect(captainPayload.hint).toContain("<= 2048 bytes");
    expect((captainPayload.nextSteps ?? []).map(String).join(" ")).toContain("<= 2048 bytes");
    expect((await rig.engine.getRun(runId))!.sharedNotes["captain-shrunk"]).toBeUndefined();
    await expect(rig.store.readSharedNote(runId, "captain-shrunk")).resolves.toBeNull();
  });

  it("start applies persisted host runtime settings before outbox startup", async () => {
    const rig = await createRig({
      getMcpSettings: () => ({
        ...DEFAULT_MCP_HOST_SETTINGS,
        sharedNoteMaxBytes: 65_536,
        captainKeepaliveIntervalSec: 60,
      }),
    });
    expect(rig.engine.getSharedNoteMaxBytes()).toBe(65_536);
    expect(rig.engine.captainOutbox.keepaliveStartedMs).toBe(60_000);
    expect(rig.engine.captainOutbox.keepaliveEndedMs).toBe(60_000);
  });

  it("applyRuntimeSettings hot-updates captain keepalive interval, disables keepalive at 0, and re-enables on positive values", async () => {
    const rig = await createRig({ useFakeTimers: true });
    const runId = "run-keepalive-dynamic";
    await createActiveRun(rig, runId);
    await addTask(rig, runId, "t-keepalive-dynamic");

    const anchorAt = Date.now();
    rig.engine.captainOutbox.onCaptainTurnStarted(runId, anchorAt);
    await rig.engine.handleHostEvent({
      type: "turn_finished",
      agentRef: rig.captainRef,
      at: anchorAt,
    });
    const initial = rig.engine.captainOutbox.getRunTimingSnapshot(runId)!;
    expect(initial.keepaliveTimerActive).toBe(true);
    expect(rig.engine.captainOutbox.keepaliveStartedMs).toBe(
      CAPTAIN_OUTBOX_KEEPALIVE_STARTED_MS,
    );
    expect(rig.engine.captainOutbox.keepaliveEndedMs).toBe(
      CAPTAIN_OUTBOX_KEEPALIVE_ENDED_MS,
    );
    expect(initial.keepaliveDueAt).toBe(anchorAt + CAPTAIN_OUTBOX_KEEPALIVE_STARTED_MS);

    rig.engine.applyRuntimeSettings({
      ...DEFAULT_MCP_HOST_SETTINGS,
      captainKeepaliveIntervalSec: 60,
    });
    expect(rig.engine.captainOutbox.keepaliveStartedMs).toBe(60_000);
    expect(rig.engine.captainOutbox.keepaliveEndedMs).toBe(60_000);
    const updated = rig.engine.captainOutbox.getRunTimingSnapshot(runId)!;
    expect(updated.keepaliveTimerActive).toBe(true);
    expect(updated.keepaliveDueAt).toBe(anchorAt + 60_000);

    const logStart = rig.driver.calls.length;
    await vi.advanceTimersByTimeAsync(59_999);
    expect(captainMessages(rig, logStart)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await waitForRealIo(() => captainMessages(rig, logStart).length >= 1);
    const updatedMsgs = captainMessages(rig, logStart);
    expect(updatedMsgs).toHaveLength(1);
    expect(updatedMsgs[0]!.method).toBe("sendMessage");
    if (updatedMsgs[0]!.method === "sendMessage") {
      expect(updatedMsgs[0]!.text).toContain('kind="keepalive"');
    }

    // A real Captain session turns busy after receiving the keepalive and then
    // finishes its turn; keepalive must be eligible again on the next tick.
    rig.driver.emitTurnFinished(rig.captainRef);
    await realSleep(30);

    const logDisabled = rig.driver.calls.length;
    rig.engine.applyRuntimeSettings({
      ...DEFAULT_MCP_HOST_SETTINGS,
      captainKeepaliveIntervalSec: 0,
    });
    expect(rig.engine.captainOutbox.keepaliveStartedMs).toBe(0);
    expect(rig.engine.captainOutbox.keepaliveEndedMs).toBe(0);
    const disabled = rig.engine.captainOutbox.getRunTimingSnapshot(runId)!;
    expect(disabled.keepaliveTimerActive).toBe(false);
    expect(disabled.keepaliveDueAt).toBeNull();
    await vi.advanceTimersByTimeAsync(600_000);
    await realSleep(30);
    expect(captainMessages(rig, logDisabled)).toHaveLength(0);

    rig.engine.applyRuntimeSettings({
      ...DEFAULT_MCP_HOST_SETTINGS,
      captainKeepaliveIntervalSec: 30,
    });
    expect(rig.engine.captainOutbox.keepaliveStartedMs).toBe(30_000);
    expect(rig.engine.captainOutbox.keepaliveEndedMs).toBe(30_000);
    const rearmed = rig.engine.captainOutbox.getRunTimingSnapshot(runId)!;
    expect(rearmed.keepaliveTimerActive).toBe(true);
    expect(rearmed.keepaliveDueAt).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await waitForRealIo(() => captainMessages(rig, logDisabled).length >= 1);
    expect(captainMessages(rig, logDisabled).length).toBeGreaterThanOrEqual(1);
  });
});
