import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FsStore, enqueueCaptainOutbox } from "@baton/core";
import { GitExec, KernelVerifier, MergeQueue, WorktreeManager } from "@baton/isolation";
import {
  CAPTAIN_OUTBOX_FAST_DEBOUNCE_MS,
  CAPTAIN_OUTBOX_FAST_MAX_WAIT_MS,
  CAPTAIN_OUTBOX_KEEPALIVE_ENDED_MS,
  CAPTAIN_OUTBOX_KEEPALIVE_STARTED_MS,
  CAPTAIN_OUTBOX_WATCHDOG_MS,
  type AgentRef,
  type NewTaskInput,
  TaskContractSchema,
} from "@baton/protocol";
import {
  DEFAULT_CAPTAIN_DEBOUNCE_MS,
  DEFAULT_CAPTAIN_KEEPALIVE_ENDED_MS,
  DEFAULT_CAPTAIN_KEEPALIVE_STARTED_MS,
  DEFAULT_CAPTAIN_MAX_WAIT_MS,
  DEFAULT_CAPTAIN_SEND_BACKOFF_BASE_MS,
  DEFAULT_CAPTAIN_SEND_BACKOFF_MAX_MS,
  DEFAULT_CAPTAIN_SEND_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_CAPTAIN_WATCHDOG_MS,
  DEFAULT_MCP_HOST_SETTINGS,
  HttpIpcServer,
  MockHostDriver,
  OrchestratorEngine,
  ToolRouter,
  processMergeQueueForRun,
  type EngineDeps,
} from "@baton/server";
import { makeTeamRole, makeTopology } from "../../core/test/fixtures.js";
import { dispatchReadyTasks } from "../src/engine-dispatch.js";
import { computeFinalReviewTarget } from "../src/run-review.js";

const realDateNow = Date.now.bind(Date);
const realSetTimeout = globalThis.setTimeout.bind(globalThis);

async function waitForRealIo(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = realDateNow() + timeoutMs;
  while (!predicate() && realDateNow() < deadline) {
    await new Promise<void>((resolve) => {
      realSetTimeout(resolve, 10);
    });
  }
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

function parseData(res: { text: string; data?: Record<string, unknown> }): Record<string, unknown> {
  return res.data ?? (JSON.parse(res.text) as Record<string, unknown>);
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

describe("CaptainOutbox hybrid scheduler & Prefix Cache keepalive", () => {
  const tempDirs: string[] = [];
  const engines: OrchestratorEngine[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (engines.length > 0) {
      await engines.pop()!.stop().catch(() => undefined);
    }
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  async function createRig(opts?: {
    useFakeTimers?: boolean;
    sweepIntervalMs?: number;
    captainDebounceMs?: number;
    captainMaxWaitMs?: number;
    captainWatchdogIntervalMs?: number;
    captainKeepaliveStartedMs?: number;
    captainKeepaliveEndedMs?: number;
    autoStart?: boolean;
    getMcpSettings?: EngineDeps["getMcpSettings"];
  }) {
    if (opts?.useFakeTimers) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
      vi.setSystemTime(1_735_300_000_000);
    }

    const repoRoot = await createTempRepo("dpo-keepalive-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver();

    const captainSpawn = await driver.spawnAgent({
      runId: "meta",
      role: "captain",
      hostId: "local",
      workspaceId: "ws-ka",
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

    const baseTopology = makeTopology();
    const topology = makeTopology({
      name: "default-dev",
      roles: [
        ...baseTopology.roles.filter((role) => role.id !== "reviewer"),
        makeTeamRole({
          id: "reviewer",
          permissions: "read-only",
          allowBash: false,
          maxConcurrency: 2,
          enabledInModes: ["delegation", "team", "contract"],
          provider: "google",
          model: "gemini-helium",
          thinking: "high",
          whenToUse: "Independent review via member_verdict.",
        }),
      ],
    });

    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      loadTeams: async () => ({ "default-dev": topology }),
      sweepIntervalMs: opts?.sweepIntervalMs ?? 0,
      ...(opts?.captainDebounceMs !== undefined ? { captainDebounceMs: opts.captainDebounceMs } : {}),
      ...(opts?.captainMaxWaitMs !== undefined ? { captainMaxWaitMs: opts.captainMaxWaitMs } : {}),
      ...(opts?.captainWatchdogIntervalMs !== undefined
        ? { captainWatchdogIntervalMs: opts.captainWatchdogIntervalMs }
        : {}),
      ...(opts?.captainKeepaliveStartedMs !== undefined
        ? { captainKeepaliveStartedMs: opts.captainKeepaliveStartedMs }
        : {}),
      ...(opts?.captainKeepaliveEndedMs !== undefined
        ? { captainKeepaliveEndedMs: opts.captainKeepaliveEndedMs }
        : {}),
      ...(opts?.getMcpSettings !== undefined
        ? { getMcpSettings: opts.getMcpSettings }
        : {}),
      now: () => Date.now(),
    });
    engines.push(engine);

    const router = new ToolRouter(engine);
    if (opts?.autoStart !== false) {
      await engine.start();
    }

    const run = await engine.createRun({
      runId: "run-ka-1",
      repoRoot,
      teamName: "default-dev",
      mode: "contract",
      gate: "risk-gate",
      captainRef,
      testAuthorExempt: true,
      integrationSmokeCommands: [],
    });
    await router.callCaptainTool(
      "orch_run",
      {
        action: "brief",
        runId: run.runId,
        title: "Keepalive",
        goal: "Test keepalive",
        acceptance: ["green"],
      },
      captainRef,
    );
    await router.callCaptainTool(
      "orch_run",
      { action: "kickoff", runId: run.runId },
      captainRef,
    );

    return { repoRoot, store, worktrees, driver, engine, router, captainRef, runId: run.runId, verifier };
  }

  async function addActiveTask(rig: Awaited<ReturnType<typeof createRig>>, taskId = "T1") {
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: rig.runId,
        tasks: [makeTaskInput({ id: taskId, title: `Task ${taskId}` })],
      },
      rig.captainRef,
    );
    const state = (await rig.engine.getRun(rig.runId))!;
    const memberRef = state.members["engineer-1"]!.agentRef;
    const attemptId = state.tasks[taskId]!.activeAttemptId!;
    const lease = state.leases[attemptId]!;
    return { state, memberRef, attemptId, lease };
  }

  function captainMessages(rig: Awaited<ReturnType<typeof createRig>>, fromIndex = 0) {
    return rig.driver.calls
      .slice(fromIndex)
      .filter((c) => c.method === "sendMessage" && c.agentRef.agentId === rig.captainRef.agentId);
  }

  async function seedCurrentDeliveryPass(rig: Awaited<ReturnType<typeof createRig>>): Promise<void> {
    const current = (await rig.store.loadSnapshot(rig.runId))!;
    const target = await computeFinalReviewTarget(rig.verifier, current, "delivery");
    const reviewCount = Object.values(current.tasks).filter((task) => task.reviewScope === "delivery").length;
    const now = Date.now();
    const review = TaskContractSchema.parse({
      id: `T-delivery-review-${reviewCount + 1}`,
      grade: "contract",
      kind: "review",
      title: "Approve current delivery target",
      objective: "Review the committed integration target before delivery",
      role: "reviewer",
      isolation: "read-only",
      reviewScope: "delivery",
      reviewTargetHead: target.head,
      status: "done",
      verdict: {
        verdict: "pass",
        verdictStartTreeHash: target.treeHash,
        reviewerRef: {
          hostId: "local",
          workspaceId: "ws-ka",
          agentId: "outbox-final-reviewer",
        },
        reviewerRole: "reviewer",
        summary: "Current delivery target approved",
        findings: [],
        submittedAt: now,
      },
      createdAt: now + reviewCount,
      updatedAt: now + reviewCount,
    });
    await rig.store.withRunLock(rig.runId, async () => {
      const state = (await rig.store.loadSnapshot(rig.runId))!;
      await rig.store.saveSnapshotAtomic({
        ...state,
        tasks: { ...state.tasks, [review.id]: review },
      });
    });
  }

  it("exports canonical hybrid outbox timing constants and wires them as scheduler defaults", async () => {
    expect(CAPTAIN_OUTBOX_FAST_DEBOUNCE_MS).toBe(2_000);
    expect(CAPTAIN_OUTBOX_FAST_MAX_WAIT_MS).toBe(8_000);
    expect(CAPTAIN_OUTBOX_WATCHDOG_MS).toBe(5_000);
    expect(CAPTAIN_OUTBOX_KEEPALIVE_STARTED_MS).toBe(210_000);
    expect(CAPTAIN_OUTBOX_KEEPALIVE_ENDED_MS).toBe(180_000);

    expect(DEFAULT_CAPTAIN_DEBOUNCE_MS).toBe(2_000);
    expect(DEFAULT_CAPTAIN_MAX_WAIT_MS).toBe(8_000);
    expect(DEFAULT_CAPTAIN_WATCHDOG_MS).toBe(5_000);
    expect(DEFAULT_CAPTAIN_KEEPALIVE_STARTED_MS).toBe(210_000);
    expect(DEFAULT_CAPTAIN_KEEPALIVE_ENDED_MS).toBe(180_000);

    const rig = await createRig();
    expect(rig.engine.captainOutbox.debounceMs).toBe(2_000);
    expect(rig.engine.captainOutbox.maxWaitMs).toBe(8_000);
    expect(rig.engine.captainOutbox.watchdogIntervalMs).toBe(5_000);
    expect(rig.engine.captainOutbox.keepaliveStartedMs).toBe(210_000);
    expect(rig.engine.captainOutbox.keepaliveEndedMs).toBe(180_000);
  });

  it("pauses active timers during Captain turn_in_progress, piggybacks drain on tool return, and resets slow keepalive clock", async () => {
    const rig = await createRig({ useFakeTimers: true });
    const { memberRef } = await addActiveTask(rig);

    const t0 = Date.now();
    // Simulate Captain entering a turn
    rig.engine.captainOutbox.onCaptainTurnStarted(rig.runId, t0);
    const snapBusy = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(snapBusy.turnInProgress).toBe(true);
    expect(snapBusy.fastTimerActive).toBe(false);
    expect(snapBusy.keepaliveTimerActive).toBe(false);

    const logStart = rig.driver.calls.length;
    await rig.router.callMemberTool(
      "member_report",
      { runId: rig.runId, kind: "blocker", text: "blocker-during-turn" },
      memberRef,
    );
    await rig.router.callMemberTool(
      "member_report",
      { runId: rig.runId, kind: "finding", text: "finding-during-turn" },
      memberRef,
    );

    // Even after advancing past fast debounce & maxWait, NO active push occurs while busy
    await vi.advanceTimersByTimeAsync(15_000);
    expect(captainMessages(rig, logStart)).toHaveLength(0);

    // Any orch_* tool return drains all accumulated items inline (0ms, zero extra turns)
    const toolRes = parseData(
      await rig.router.callCaptainTool("orch_status", { runId: rig.runId }, rig.captainRef),
    );
    expect(toolRes.ok).toBe(true);
    expect(toolRes.piggybackCount).toBe(2);
    expect(String(toolRes.piggybackInbox)).toContain("<orchestrator_inbox");
    expect(String(toolRes.piggybackInbox)).toContain("blocker-during-turn");
    expect(String(toolRes.piggybackInbox)).toContain("finding-during-turn");
    expect(captainMessages(rig, logStart)).toHaveLength(0);
    expect((await rig.engine.getRun(rig.runId))!.captainOutbox).toHaveLength(0);

    // Resetting clock via tool return at t0 + 15s shifts slow keepalive anchor to t0 + 15s
    const afterTool = Date.now();
    const snapAfterTool = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(snapAfterTool.lastAnchorAt).toBe(afterTool);

    // Captain finishes turn -> anchor uses reset tool-return time (lastTurnStartedAt basis = 210s)
    await rig.engine.handleHostEvent({
      type: "turn_finished",
      agentRef: rig.captainRef,
      at: Date.now(),
    });
    const snapIdle = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(snapIdle.turnInProgress).toBe(false);
    expect(snapIdle.keepaliveTimerActive).toBe(true);
    expect(snapIdle.keepaliveDueAt).toBe(afterTool + 210_000);
  });

  it("fast tier coalesces high-priority events with 2s debounce and 8s maxWait", async () => {
    const rig = await createRig({ useFakeTimers: true, captainKeepaliveEndedMs: 0 });
    const { memberRef } = await addActiveTask(rig);

    // 1. Debounce: 1 report at t=0, 2nd at t=1.5s -> flushes at t=3.5s (not t=2s)
    const log1 = rig.driver.calls.length;
    await rig.router.callMemberTool(
      "member_report",
      { runId: rig.runId, kind: "blocker", text: "ev-1" },
      memberRef,
    );
    await vi.advanceTimersByTimeAsync(1_500);
    expect(captainMessages(rig, log1)).toHaveLength(0);

    await rig.router.callMemberTool(
      "member_report",
      { runId: rig.runId, kind: "question", text: "ev-2" },
      memberRef,
    );
    await vi.advanceTimersByTimeAsync(1_999);
    expect(captainMessages(rig, log1)).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    await waitForRealIo(() => captainMessages(rig, log1).length >= 1);
    const msgs1 = captainMessages(rig, log1);
    expect(msgs1).toHaveLength(1);
    if (msgs1[0]!.method === "sendMessage") {
      expect(msgs1[0]!.text).toContain("ev-1");
      expect(msgs1[0]!.text).toContain("ev-2");
    }

    // Captain finishes handling msgs1 (MockHostDriver marks state="working" on sendMessage)
    rig.driver.emitEvent({ type: "turn_finished", agentRef: rig.captainRef, at: Date.now() });
    await new Promise<void>((resolve) => realSetTimeout(resolve, 40));
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.turnInProgress).toBe(false);

    // 2. MaxWait cap: continuous stream every 1.5s MUST still flush by t=8s
    const log2 = rig.driver.calls.length;
    for (let i = 0; i < 6; i += 1) {
      await rig.router.callMemberTool(
        "member_report",
        { runId: rig.runId, kind: "blocker", text: `burst-${i}` },
        memberRef,
      );
      if (i < 5) {
        await vi.advanceTimersByTimeAsync(1_500);
      }
    }
    // At t = 7.5s, still debouncing
    expect(captainMessages(rig, log2)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(500);
    await waitForRealIo(() => captainMessages(rig, log2).length >= 1);
    // At t = 8.0s, maxWait forces flush
    const msgs2 = captainMessages(rig, log2);
    expect(msgs2).toHaveLength(1);
    if (msgs2[0]!.method === "sendMessage") {
      expect(msgs2[0]!.text).toContain("burst-0");
      expect(msgs2[0]!.text).toContain("burst-5");
    }
  });

  it("pure in-memory 5s watchdog performs zero I/O when inbox empty or Captain busy, and recovers missed wake races", async () => {
    const rig = await createRig({ useFakeTimers: true, captainKeepaliveEndedMs: 0 });
    await addActiveTask(rig);

    const loadSpy = vi.spyOn(rig.store, "loadSnapshot");
    const stateSpy = vi.spyOn(rig.driver, "getAgentState");
    const sendSpy = vi.spyOn(rig.driver, "sendMessage");

    // Empty inbox -> 5s watchdog tick performs ZERO store reads, ZERO state checks, ZERO LLM sends
    expect(rig.engine.captainOutbox.runWatchdogTick(Date.now())).toBe(0);
    expect(loadSpy).not.toHaveBeenCalled();
    expect(stateSpy).not.toHaveBeenCalled();
    expect(sendSpy).not.toHaveBeenCalled();

    // Inject a wake item directly into state + syncRunState, then simulate Captain busy
    await rig.store.withRunLock(rig.runId, async () => {
      const cur = (await rig.store.loadSnapshot(rig.runId))!;
      const enq = enqueueCaptainOutbox(
        cur,
        {
          source: "member_report",
          kind: "blocker",
          fromRole: "engineer-1",
          text: "missed-race-blocker",
          wakeRequired: true,
        },
        Date.now(),
      );
      if (enq.enqueued) {
        await rig.engine.persistAndEmit(enq.state, []);
      }
    });
    loadSpy.mockClear();
    stateSpy.mockClear();
    sendSpy.mockClear();

    // Busy -> watchdog skips with ZERO I/O / ZERO LLM
    rig.engine.captainOutbox.onCaptainTurnStarted(rig.runId, Date.now());
    expect(rig.engine.captainOutbox.runWatchdogTick(Date.now())).toBe(0);
    expect(loadSpy).not.toHaveBeenCalled();
    expect(stateSpy).not.toHaveBeenCalled();
    expect(sendSpy).not.toHaveBeenCalled();

    // Idle with missed timer (no fast timer armed) -> watchdog recovers & flushes after debounce window!
    rig.engine.captainOutbox.onCaptainTurnCanceled(rig.runId, Date.now());
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!.fastTimerActive).toBe(false);
    expect(rig.engine.captainOutbox.runWatchdogTick(Date.now() + CAPTAIN_OUTBOX_FAST_DEBOUNCE_MS)).toBe(1);
    await waitForRealIo(() => sendSpy.mock.calls.length >= 1);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0]?.[1]).toContain("missed-race-blocker");
  });

  it("slow tier fires at 210s from lastTurnStartedAt (with dirtyBytes heartbeat) and falls back to 180s from lastTurnEndedAt", async () => {
    const rig = await createRig({ useFakeTimers: true });
    const { lease } = await addActiveTask(rig);

    // Dirty the worktree so keepalive reports non-zero bytes changed
    expect(lease.worktreePath).toBeTruthy();
    await fs.writeFile(
      path.join(lease.worktreePath!, "src", "app.ts"),
      "export const v = 2;\nexport const extra = 'keepalive-bytes';\n",
      "utf8",
    );

    // Case 1: lastTurnStartedAt known -> 210s from start (even when turn finished 20s later)
    const startAt = Date.now();
    rig.engine.captainOutbox.onCaptainTurnStarted(rig.runId, startAt);
    await vi.advanceTimersByTimeAsync(20_000);
    const logStart1 = rig.driver.calls.length;
    await rig.engine.handleHostEvent({
      type: "turn_finished",
      agentRef: rig.captainRef,
      at: Date.now(),
    });
    const snap1 = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(snap1.lastCompletedBasis).toBe("turn_started");
    expect(snap1.keepaliveDueAt).toBe(startAt + 210_000);

    // 189s after turn start -> NOT yet fired
    await vi.advanceTimersByTimeAsync(189_999);
    expect(captainMessages(rig, logStart1)).toHaveLength(0);

    // Exactly 210s after turn start -> fires keepalive heartbeat with elapsed & dirtyBytes
    await vi.advanceTimersByTimeAsync(1);
    await waitForRealIo(() => captainMessages(rig, logStart1).length >= 1);
    const kaMsgs = captainMessages(rig, logStart1);
    expect(kaMsgs).toHaveLength(1);
    if (kaMsgs[0]!.method === "sendMessage") {
      expect(kaMsgs[0]!.text).toContain('kind="keepalive"');
      expect(kaMsgs[0]!.text).toContain('action_required="false"');
      expect(kaMsgs[0]!.text).toContain(`run_id="${rig.runId}"`);
      expect(kaMsgs[0]!.text).toContain('basis="turn_started"');
      expect(kaMsgs[0]!.text).toContain("dirtyBytes=");
      expect(kaMsgs[0]!.text).toContain("bytes changed");
      expect(kaMsgs[0]!.text).toContain("reply only ACK");
    }

    // Case 2: only lastTurnEndedAt known -> 180s fallback
    // Advance past Case 1's timestamp so the new keepaliveDueAt is strictly distinct.
    await waitForRealIo(() => rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.keepaliveTimerActive === true);
    await vi.advanceTimersByTimeAsync(5_000);
    const endOnlyAt = Date.now();
    const logStart2 = rig.driver.calls.length;
    rig.driver.emitEvent({
      type: "turn_finished",
      agentRef: rig.captainRef,
      at: endOnlyAt,
    });
    await waitForRealIo(() => rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.keepaliveDueAt === endOnlyAt + 180_000);
    const snap2 = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(snap2.lastCompletedBasis).toBe("turn_ended");
    expect(snap2.keepaliveDueAt).toBe(endOnlyAt + 180_000);

    await vi.advanceTimersByTimeAsync(179_999);
    expect(captainMessages(rig, logStart2)).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    await waitForRealIo(() => captainMessages(rig, logStart2).length >= 1);
    const kaMsgs2 = captainMessages(rig, logStart2);
    expect(kaMsgs2).toHaveLength(1);
    if (kaMsgs2[0]!.method === "sendMessage") {
      expect(kaMsgs2[0]!.text).toContain('basis="turn_ended"');
    }
  });

  it("slow tier drains pending low-priority piggyback messages instead of sending an empty keepalive", async () => {
    const rig = await createRig({ useFakeTimers: true });
    const { memberRef } = await addActiveTask(rig);

    const endAt = Date.now();
    await rig.engine.handleHostEvent({
      type: "turn_finished",
      agentRef: rig.captainRef,
      at: endAt,
    });

    const logStart = rig.driver.calls.length;
    await rig.router.callMemberTool(
      "member_report",
      { runId: rig.runId, kind: "finding", text: "low-prio-finding-1" },
      memberRef,
    );
    await rig.router.callMemberTool(
      "member_report",
      { runId: rig.runId, kind: "progress", text: "low-prio-progress-2" },
      memberRef,
    );
    // Below max buffer limit (10) -> buffered silently
    expect(captainMessages(rig, logStart)).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(180_000);
    await waitForRealIo(() => captainMessages(rig, logStart).length >= 1);
    const flushed = captainMessages(rig, logStart);
    expect(flushed).toHaveLength(1);
    if (flushed[0]!.method === "sendMessage") {
      expect(flushed[0]!.text).toContain("low-prio-finding-1");
      expect(flushed[0]!.text).toContain("low-prio-progress-2");
      expect(flushed[0]!.text).not.toContain('kind="keepalive"');
    }
    expect((await rig.engine.getRun(rig.runId))!.captainOutbox).toHaveLength(0);
  });

  it("Guardrail 1 stops slow keepalive immediately on paused, closed, waiting_human, and zero active leases", async () => {
    const rig = await createRig({ useFakeTimers: true });
    // Before any active lease -> ineligible, no keepalive timer
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.keepaliveTimerActive).toBe(false);

    await addActiveTask(rig);
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.keepaliveTimerActive).toBe(true);

    // 1. waiting_human via pending approval -> stops immediately
    await rig.router.callCaptainTool(
      "orch_approve",
      {
        action: "request_user_confirm",
        runId: rig.runId,
        summary: "Confirm risky deploy",
      },
      rig.captainRef,
    );
    const approvalState = (await rig.engine.getRun(rig.runId))!;
    const approvalId = Object.keys(approvalState.approvals)[0]!;
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.keepaliveTimerActive).toBe(false);

    // Captain's own orch_approve(request_user_confirm) suppresses [approval_requested] self-echo,
    // and zero keepalive heartbeats fire over 300s while waiting for human approval.
    const logWaiting = rig.driver.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.hasPendingAny).toBe(false);
    expect((await rig.engine.getRun(rig.runId))!.captainOutbox).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(captainMessages(rig, logWaiting)).toHaveLength(0);

    // Resolve approval -> timer resumes automatically
    await rig.router.callCaptainTool(
      "orch_approve",
      {
        action: "approve_risk",
        runId: rig.runId,
        approvalId,
        feedback: "ok",
      },
      rig.captainRef,
    );
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.keepaliveTimerActive).toBe(true);

    // 2. waiting_human via unconfirmed brief -> stops immediately
    await rig.store.withRunLock(rig.runId, async () => {
      const cur = (await rig.store.loadSnapshot(rig.runId))!;
      await rig.engine.persistAndEmit(
        {
          ...cur,
          brief: {
            title: "Re-brief",
            goal: "Confirm",
            acceptance: ["ok"],
            estimatedRoles: [],
            risks: [],
            submittedAt: Date.now(),
          },
        },
        [],
      );
    });
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.keepaliveTimerActive).toBe(false);

    // Restore confirmed brief -> resumes
    await rig.store.withRunLock(rig.runId, async () => {
      const cur = (await rig.store.loadSnapshot(rig.runId))!;
      await rig.engine.persistAndEmit(
        {
          ...cur,
          brief: cur.brief ? { ...cur.brief, confirmedAt: Date.now() } : null,
        },
        [],
      );
    });
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.keepaliveTimerActive).toBe(true);

    // 3. paused -> stops immediately
    await rig.engine.pauseRun(rig.runId, "test_pause");
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.keepaliveTimerActive).toBe(false);
    const logPaused = rig.driver.calls.length;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(captainMessages(rig, logPaused)).toHaveLength(0);

    // 4. closed -> stays stopped and evicted from timings (F3)
    await rig.router.callCaptainTool(
      "orch_run",
      {
        action: "close",
        runId: rig.runId,
        reason: "done",
        confirmDisband: true,
      },
      rig.captainRef,
    );
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)).toBeNull();
    const logClosed = rig.driver.calls.length;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(captainMessages(rig, logClosed)).toHaveLength(0);
  });

  it("F1: backs off keepalive on sendMessage false/throw or failed slow-tier flush and skips closed/offline/attention states", async () => {
    const rig = await createRig({ useFakeTimers: true });
    await addActiveTask(rig);

    // 1. sendMessage returns false -> backs off full slow interval (zero 0ms spin loop)
    const sendSpy = vi.spyOn(rig.driver, "sendMessage").mockResolvedValue(false);
    const t0 = Date.now();
    await rig.engine.handleHostEvent({
      type: "turn_finished",
      agentRef: rig.captainRef,
      at: t0,
    });
    const sent1 = await rig.engine.captainOutbox.runKeepaliveTick(rig.runId);
    expect(sent1).toBe(false);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    const snapFalse = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(snapFalse.keepaliveTimerActive).toBe(true);
    expect(snapFalse.keepaliveDueAt).toBe(t0 + CAPTAIN_OUTBOX_KEEPALIVE_ENDED_MS);

    // Advancing 1s (or 30s) triggers ZERO additional retries or watchdog ticks
    await vi.advanceTimersByTimeAsync(30_000);
    expect(rig.engine.captainOutbox.runWatchdogTick(Date.now())).toBe(0);
    expect(sendSpy).toHaveBeenCalledTimes(1);

    // 2. sendMessage throws -> still backs off full slow interval (zero 0ms spin loop)
    sendSpy.mockClear();
    sendSpy.mockRejectedValue(new Error("transport down"));
    const t1 = Date.now();
    const sent2 = await rig.engine.captainOutbox.runKeepaliveTick(rig.runId);
    expect(sent2).toBe(false);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    const snapThrow = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(snapThrow.keepaliveTimerActive).toBe(true);
    expect(snapThrow.keepaliveDueAt).toBe(t1 + CAPTAIN_OUTBOX_KEEPALIVE_ENDED_MS);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(rig.engine.captainOutbox.runWatchdogTick(Date.now())).toBe(0);
    expect(sendSpy).toHaveBeenCalledTimes(1);

    // 3. Failed slow-tier flush leaving pending items backs off instead of 0ms spin
    await rig.store.withRunLock(rig.runId, async () => {
      const cur = (await rig.store.loadSnapshot(rig.runId))!;
      const enq = enqueueCaptainOutbox(
        cur,
        {
          source: "member_report",
          kind: "progress",
          fromRole: "engineer-1",
          text: "stuck-pending",
          wakeRequired: false,
        },
        Date.now(),
      );
      if (enq.enqueued) {
        await rig.engine.persistAndEmit(enq.state, []);
      }
    });
    sendSpy.mockClear();
    sendSpy.mockResolvedValue(false);
    const t2 = Date.now();
    const sent3 = await rig.engine.captainOutbox.runKeepaliveTick(rig.runId);
    expect(sent3).toBe(false);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    const snapFlushFail = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(snapFlushFail.keepaliveDueAt).toBe(t2 + CAPTAIN_OUTBOX_KEEPALIVE_ENDED_MS);

    // 4. agentState closed / offline / attention -> skip keepalive send & back off (past sendBackoffUntil)
    if (snapFlushFail.sendBackoffUntil !== null && Date.now() < snapFlushFail.sendBackoffUntil) {
      vi.setSystemTime(snapFlushFail.sendBackoffUntil);
    }
    sendSpy.mockClear();
    sendSpy.mockResolvedValue(true);
    const stateSpy = vi.spyOn(rig.driver, "getAgentState");
    for (const nonSendState of ["closed", "offline", "attention"] as const) {
      stateSpy.mockResolvedValue(nonSendState);
      const tState = Date.now();
      const res = await rig.engine.captainOutbox.runKeepaliveTick(rig.runId);
      expect(res).toBe(false);
      expect(sendSpy).not.toHaveBeenCalled();
      expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.keepaliveDueAt).toBe(
        tState + CAPTAIN_OUTBOX_KEEPALIVE_ENDED_MS,
      );
      await vi.advanceTimersByTimeAsync(1_000);
    }
  });

  it("F2: aborts keepalive after measureDirtyBytes TOCTOU when task completes, run pauses, or scheduler disposes", async () => {
    const rig = await createRig({ useFakeTimers: true });
    const { lease, memberRef, attemptId } = await addActiveTask(rig);

    await rig.engine.handleHostEvent({
      type: "turn_finished",
      agentRef: rig.captainRef,
      at: Date.now(),
    });

    const wt = rig.engine.worktreesFor(rig.repoRoot);
    let releaseDirty!: (value: number) => void;
    const dirtySpy = vi.spyOn(wt, "measureDirtyBytes").mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          releaseDirty = resolve;
        }),
    );
    const sendSpy = vi.spyOn(rig.driver, "sendMessage");

    // Case 1: Run pauses while measureDirtyBytes is in flight -> abort keepalive send
    // (Note: pauseRun itself emits a [run_paused] kernel notice, never a keepalive heartbeat.)
    const tickPause = rig.engine.captainOutbox.runKeepaliveTick(rig.runId);
    await waitForRealIo(() => dirtySpy.mock.calls.length === 1);
    await rig.engine.pauseRun(rig.runId, "toctou_pause");
    releaseDirty(128);
    expect(await tickPause).toBe(false);
    expect(
      sendSpy.mock.calls.filter((call) => call[1].includes('kind="keepalive"')),
    ).toHaveLength(0);
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.keepaliveTimerActive).toBe(false);

    // Resume and drain any pause notice so Case 2 enters measureDirtyBytes cleanly
    await rig.router.callCaptainTool(
      "orch_run",
      { action: "resume", runId: rig.runId },
      rig.captainRef,
    );
    await rig.engine.advanceRun(rig.runId);
    await rig.engine.captainOutbox.flushCaptainOutbox(rig.runId, { forceDrainPiggyback: true });
    rig.driver.emitEvent({
      type: "turn_finished",
      agentRef: rig.captainRef,
      at: Date.now(),
    });
    await waitForRealIo(
      () => rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.turnInProgress === false,
    );
    const resumedState = (await rig.engine.getRun(rig.runId))!;
    const resumedAttemptId = resumedState.tasks["T1"]!.activeAttemptId!;
    const resumedMemberRef = resumedState.members["engineer-1"]!.agentRef;
    sendSpy.mockClear();
    dirtySpy.mockClear();
    dirtySpy.mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          releaseDirty = resolve;
        }),
    );
    const tickComplete = rig.engine.captainOutbox.runKeepaliveTick(rig.runId);
    await waitForRealIo(() => dirtySpy.mock.calls.length === 1);
    await rig.router.callMemberTool(
      "member_task",
      {
        action: "done",
        runId: rig.runId,
        taskId: "T1",
        attemptId: resumedAttemptId,
        summary: "finished mid-flight",
      },
      resumedMemberRef,
    );
    releaseDirty(256);
    expect(await tickComplete).toBe(false);
    expect(
      sendSpy.mock.calls.filter((call) => call[1].includes('kind="keepalive"')),
    ).toHaveLength(0);
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.keepaliveEligible).toBe(false);
    expect(lease.attemptId).toBe(attemptId);
    expect(memberRef.agentId).toBeTruthy();

    // Case 3: Scheduler disposes while measureDirtyBytes is in flight -> abort keepalive send
    await addActiveTask(rig, "T2");
    await rig.engine.captainOutbox.flushCaptainOutbox(rig.runId, { forceDrainPiggyback: true });
    rig.driver.emitEvent({
      type: "turn_finished",
      agentRef: rig.captainRef,
      at: Date.now(),
    });
    await waitForRealIo(
      () => rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.turnInProgress === false,
    );
    sendSpy.mockClear();
    dirtySpy.mockClear();
    dirtySpy.mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          releaseDirty = resolve;
        }),
    );
    const tickDispose = rig.engine.captainOutbox.runKeepaliveTick(rig.runId);
    await waitForRealIo(() => dirtySpy.mock.calls.length === 1);
    const disposePromise = rig.engine.captainOutbox.dispose();
    releaseDirty(512);
    expect(await tickDispose).toBe(false);
    await disposePromise;
    expect(
      sendSpy.mock.calls.filter((call) => call[1].includes('kind="keepalive"')),
    ).toHaveLength(0);
  });

  it("F3: watchdog performs zero I/O under captainWakePaused/closed, evicts closed runs, and recovers bufferFull piggyback batches", async () => {
    const rig = await createRig({ useFakeTimers: true, captainKeepaliveEndedMs: 0 });
    const { memberRef } = await addActiveTask(rig);

    // Inject a wake item while captainWakePaused = true
    await rig.store.withRunLock(rig.runId, async () => {
      const cur = (await rig.store.loadSnapshot(rig.runId))!;
      const enq = enqueueCaptainOutbox(
        { ...cur, captainWakePaused: true },
        {
          source: "member_report",
          kind: "blocker",
          fromRole: "engineer-1",
          text: "paused-wake-item",
          wakeRequired: true,
        },
        Date.now(),
      );
      if (enq.enqueued) {
        await rig.engine.persistAndEmit(enq.state, []);
      }
    });

    const loadSpy = vi.spyOn(rig.store, "loadSnapshot");
    const stateSpy = vi.spyOn(rig.driver, "getAgentState");
    const sendSpy = vi.spyOn(rig.driver, "sendMessage");

    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.hasPendingWake).toBe(false);
    expect(rig.engine.captainOutbox.runWatchdogTick(Date.now() + 10_000)).toBe(0);
    expect(loadSpy).not.toHaveBeenCalled();
    expect(stateSpy).not.toHaveBeenCalled();
    expect(sendSpy).not.toHaveBeenCalled();

    // Unpause wake and inject a bufferFull piggyback-only batch (10 items, all wakeRequired=false)
    await rig.store.withRunLock(rig.runId, async () => {
      let cur = { ...(await rig.store.loadSnapshot(rig.runId))!, captainWakePaused: false, captainOutbox: [] };
      for (let i = 1; i <= 10; i += 1) {
        const enq = enqueueCaptainOutbox(
          cur,
          {
            source: "member_report",
            kind: "progress",
            fromRole: "engineer-1",
            text: `buf-${i}`,
            wakeRequired: false,
          },
          Date.now() + i,
        );
        if (enq.enqueued) cur = enq.state;
      }
      await rig.engine.persistAndEmit(cur, []);
    });
    loadSpy.mockClear();
    stateSpy.mockClear();
    sendSpy.mockClear();
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.hasPendingWake).toBe(true);
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.fastTimerActive).toBe(false);
    expect(rig.engine.captainOutbox.runWatchdogTick(Date.now() + CAPTAIN_OUTBOX_FAST_DEBOUNCE_MS + 100)).toBe(1);
    await waitForRealIo(() => sendSpy.mock.calls.length >= 1);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    // N = 1 active member -> maxBatchSize = 6; first batch carries buf-1..buf-6 + overflow remaining=4
    expect(sendSpy.mock.calls[0]?.[1]).toContain("buf-1");
    expect(sendSpy.mock.calls[0]?.[1]).toContain("buf-6");
    expect(sendSpy.mock.calls[0]?.[1]).not.toContain("buf-10");
    expect(sendSpy.mock.calls[0]?.[1]).toContain('<inbox_overflow remaining="4"');
    expect(memberRef.agentId).toBeTruthy();

    // Remaining 4 items (buf-7..buf-10) stay pending and piggyback on the next orch_* tool call
    const piggy = parseData(
      await rig.router.callCaptainTool("orch_status", { runId: rig.runId }, rig.captainRef),
    );
    expect(piggy.piggybackCount).toBe(4);
    expect(String(piggy.piggybackInbox)).toContain("buf-7");
    expect(String(piggy.piggybackInbox)).toContain("buf-10");
    expect(String(piggy.piggybackInbox)).not.toContain("<inbox_overflow");

    // Closed run with pending wake item -> evicted from timings & zero watchdog I/O
    const closedState = {
      ...(await rig.engine.getRun(rig.runId))!,
      status: "closed" as const,
      captainOutbox: [
        {
          id: "closed-obx-1",
          seq: 99,
          createdAt: Date.now(),
          source: "member_report" as const,
          kind: "blocker",
          fromRole: "engineer-1",
          taskId: null,
          attemptId: null,
          leaseEpoch: 0,
          refs: [],
          text: "closed-wake",
          wakeRequired: true,
          status: "pending" as const,
          batchId: null,
          dropReason: null,
          retryCount: 0,
          deliveredAt: null,
        },
      ],
    };
    loadSpy.mockClear();
    stateSpy.mockClear();
    sendSpy.mockClear();
    rig.engine.captainOutbox.syncRunState(closedState, Date.now());
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)).toBeNull();
    expect(rig.engine.captainOutbox.runWatchdogTick(Date.now() + 60_000)).toBe(0);
    expect(loadSpy).not.toHaveBeenCalled();
    expect(stateSpy).not.toHaveBeenCalled();
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("F4: clears turnInProgress on provider_error, agent_closed, paused turn_finished, reconcileSweep, and prevents post-dispose timer leaks", async () => {
    const rig = await createRig({ useFakeTimers: true, captainKeepaliveEndedMs: 0 });
    await addActiveTask(rig);

    // 1. provider_error clears turnInProgress while active
    rig.engine.captainOutbox.onCaptainTurnStarted(rig.runId, Date.now());
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.turnInProgress).toBe(true);
    await rig.engine.handleHostEvent({
      type: "provider_error",
      agentRef: rig.captainRef,
      trigger: "rate_limit",
      message: "429",
      at: Date.now(),
    });
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.turnInProgress).toBe(false);

    // 2. agent_closed clears turnInProgress while active
    rig.engine.captainOutbox.onCaptainTurnStarted(rig.runId, Date.now());
    await rig.engine.handleHostEvent({
      type: "agent_closed",
      agentRef: rig.captainRef,
      at: Date.now(),
    });
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.turnInProgress).toBe(false);

    // 3. turn_finished while run is paused clears turnInProgress without resuming or flushing
    rig.engine.captainOutbox.onCaptainTurnStarted(rig.runId, Date.now());
    await rig.engine.pauseRun(rig.runId, "pause_mid_turn");
    await rig.engine.handleHostEvent({
      type: "turn_finished",
      agentRef: rig.captainRef,
      at: Date.now(),
    });
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.turnInProgress).toBe(false);

    // 4. reconcileSweep clears stale turnInProgress when driver reports idle
    await rig.router.callCaptainTool(
      "orch_run",
      { action: "resume", runId: rig.runId },
      rig.captainRef,
    );
    rig.engine.captainOutbox.onCaptainTurnStarted(rig.runId, Date.now());
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.turnInProgress).toBe(true);
    vi.spyOn(rig.driver, "getAgentState").mockResolvedValue("idle");
    await rig.engine.reconcileSweep();
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.turnInProgress).toBe(false);

    // 5. scheduleFlush does not leak a timer if dispose() runs during async getAgentState
    let releaseState!: (s: "idle" | "working" | "attention" | "closed" | "offline") => void;
    vi.spyOn(rig.driver, "getAgentState").mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseState = resolve;
        }),
    );
    await rig.store.withRunLock(rig.runId, async () => {
      const cur = (await rig.store.loadSnapshot(rig.runId))!;
      const enq = enqueueCaptainOutbox(
        cur,
        {
          source: "member_report",
          kind: "blocker",
          fromRole: "engineer-1",
          text: "leak-check",
          wakeRequired: true,
        },
        Date.now(),
      );
      if (enq.enqueued) await rig.engine.persistAndEmit(enq.state, []);
    });
    const schedulePromise = rig.engine.captainOutbox.scheduleFlush(rig.runId);
    await waitForRealIo(() => typeof releaseState === "function");
    const disposePromise = rig.engine.captainOutbox.dispose();
    releaseState("idle");
    await schedulePromise;
    await disposePromise;
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.fastTimerActive).toBe(false);
  });

  it("F5: engine.handleCaptainTool defaults allowPiggyback=false so UI RPC calls never swallow outbox items or shift keepalive anchor", async () => {
    const rig = await createRig({ useFakeTimers: true });
    const { memberRef } = await addActiveTask(rig);

    const t0 = Date.now();
    rig.engine.captainOutbox.onCaptainTurnStarted(rig.runId, t0);
    await rig.router.callMemberTool(
      "member_report",
      { runId: rig.runId, kind: "blocker", text: "must-not-be-dropped" },
      memberRef,
    );
    await vi.advanceTimersByTimeAsync(10_000);

    // Direct engine.handleCaptainTool (as used by UI RPC) must NOT drain outbox or shift lastAnchorAt
    const uiRes = parseData(
      await rig.engine.handleCaptainTool("orch_status", { runId: rig.runId }, rig.captainRef),
    );
    expect(uiRes.ok).toBe(true);
    expect(uiRes.piggybackCount).toBeUndefined();
    expect((await rig.engine.getRun(rig.runId))!.captainOutbox).toHaveLength(1);
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.lastAnchorAt).toBe(t0);

    // Real LLM tool call via ToolRouter passes allowPiggyback: true -> drains and resets anchor
    const llmRes = parseData(
      await rig.router.callCaptainTool("orch_status", { runId: rig.runId }, rig.captainRef),
    );
    expect(llmRes.ok).toBe(true);
    expect(llmRes.piggybackCount).toBe(1);
    expect(String(llmRes.piggybackInbox)).toContain("must-not-be-dropped");
    expect((await rig.engine.getRun(rig.runId))!.captainOutbox).toHaveLength(0);
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.lastAnchorAt).toBe(t0 + 10_000);
  });

  it("F6: stops keepalive when all impl & review tasks reach terminal (0 active leases) while run.status remains active, and re-arms on follow-up task", async () => {
    const rig = await createRig({ useFakeTimers: true });

    // Create implementation task + dependent review task on the same active team
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: rig.runId,
        tasks: [
          makeTaskInput({ id: "t-impl", title: "Implement", isolation: "worktree" }),
          makeTaskInput({
            id: "t-rev",
            kind: "review",
            role: "reviewer-1",
            title: "Review",
            reviewedTaskId: "t-impl",
            after: ["t-impl"],
            isolation: "read-only",
            inScope: [],
          }),
        ],
      },
      rig.captainRef,
    );

    const s1 = (await rig.engine.getRun(rig.runId))!;
    const implAtt = s1.tasks["t-impl"]!.activeAttemptId!;
    const implRef = s1.members["engineer-1"]!.agentRef;
    const implWt = s1.leases[implAtt]!.worktreePath!;
    await fs.writeFile(path.join(implWt, "src", "app.ts"), "export const v = 2;\n", "utf8");

    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.keepaliveEligible).toBe(true);
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.keepaliveTimerActive).toBe(true);

    // Complete implementation task -> advanceRun spawns review task (still 1 active lease)
    const doneRes = await rig.router.callMemberTool(
      "member_task",
      {
        action: "done",
        runId: rig.runId,
        taskId: "t-impl",
        attemptId: implAtt,
        summary: "impl complete",
      },
      implRef,
    );
    expect(doneRes.isError).toBe(false);
    await rig.engine.advanceRun(rig.runId);

    const s2 = (await rig.engine.getRun(rig.runId))!;
    const revAtt = s2.tasks["t-rev"]!.activeAttemptId!;
    const revRef = s2.members["reviewer-1"]!.agentRef;
    expect(s2.leases[revAtt]?.status).toBe("active");
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.keepaliveEligible).toBe(true);

    // Reviewer passes -> ALL tasks terminal & 0 active leases while run.status === "active"
    const verdictRes = await rig.router.callMemberTool(
      "member_verdict",
      {
        runId: rig.runId,
        taskId: "t-rev",
        attemptId: revAtt,
        verdict: "pass",
        summary: "looks good",
        findings: [],
      },
      revRef,
    );
    expect(verdictRes.isError).toBe(false);

    const s3 = (await rig.engine.getRun(rig.runId))!;
    expect(s3.status).toBe("active");
    expect(Object.values(s3.leases).filter((l) => l.status === "active")).toHaveLength(0);
    const snapTerminal = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(snapTerminal.keepaliveEligible).toBe(false);
    expect(snapTerminal.keepaliveTimerActive).toBe(false);
    expect(snapTerminal.keepaliveDueAt).toBeNull();

    // Captain finishes turn -> drain any completion notices, finish that turn,
    // then verify 0 keepalive heartbeats over 600s+
    rig.driver.emitEvent({
      type: "turn_finished",
      agentRef: rig.captainRef,
      at: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(15_000);
    await waitForRealIo(() => (rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.hasPendingAny ?? false) === false);
    rig.driver.emitEvent({
      type: "turn_finished",
      agentRef: rig.captainRef,
      at: Date.now(),
    });
    await waitForRealIo(
      () => rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.turnInProgress === false,
    );

    const logIdleStart = rig.driver.calls.length;
    await vi.advanceTimersByTimeAsync(600_000);
    const idleKeepalives = captainMessages(rig, logIdleStart).filter(
      (m) => m.method === "sendMessage" && m.text.includes('kind="keepalive"'),
    );
    expect(idleKeepalives).toHaveLength(0);
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.keepaliveTimerActive).toBe(false);

    // Adding a follow-up task to the reused active team re-arms keepalive cleanly
    await addActiveTask(rig, "t-followup");
    const snapRearmed = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(snapRearmed.keepaliveEligible).toBe(true);
    expect(snapRearmed.keepaliveTimerActive).toBe(true);
    expect(snapRearmed.keepaliveDueAt).not.toBeNull();
  });

  it("paginates overflowing outbox batches across orch_* piggyback calls without extra turns", async () => {
    const rig = await createRig({ useFakeTimers: true, captainKeepaliveEndedMs: 0 });
    await addActiveTask(rig);

    const t0 = Date.now();
    rig.engine.captainOutbox.onCaptainTurnStarted(rig.runId, t0);
    await rig.store.withRunLock(rig.runId, async () => {
      let cur = (await rig.store.loadSnapshot(rig.runId))!;
      for (let i = 1; i <= 10; i += 1) {
        const enq = enqueueCaptainOutbox(
          cur,
          {
            source: "member_report",
            kind: i <= 2 ? "blocker" : "progress",
            fromRole: "engineer-1",
            text: `pg-${i}`,
            wakeRequired: i <= 2,
          },
          t0 + i,
        );
        if (enq.enqueued) cur = enq.state;
      }
      await rig.engine.persistAndEmit(cur, []);
    });

    const sendSpy = vi.spyOn(rig.driver, "sendMessage");

    // 1st orch_status piggybacks first 6 items (2 blockers + 4 progress) with overflow remaining="4"
    const res1 = parseData(
      await rig.router.callCaptainTool("orch_status", { runId: rig.runId }, rig.captainRef),
    );
    expect(res1.piggybackCount).toBe(6);
    const xml1 = String(res1.piggybackInbox);
    expect(xml1).toContain("pg-1");
    expect(xml1).toContain("pg-2");
    expect(xml1).toContain("pg-6");
    expect(xml1).not.toContain("pg-7");
    expect(xml1).toContain(
      '<inbox_overflow remaining="4" hint="Remaining items queued; they will piggyback on your next orch_* tool call." />',
    );

    // 2nd orch_status drains remaining 4 items with zero overflow tag and zero extra sends
    const res2 = parseData(
      await rig.router.callCaptainTool("orch_status", { runId: rig.runId }, rig.captainRef),
    );
    expect(res2.piggybackCount).toBe(4);
    const xml2 = String(res2.piggybackInbox);
    expect(xml2).toContain("pg-7");
    expect(xml2).toContain("pg-10");
    expect(xml2).not.toContain("<inbox_overflow");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("F-01: refreshes pendingWakeSince after paginated Page 1 flush so watchdog waits full debounceMs grace window", async () => {
    const rig = await createRig({ useFakeTimers: true, captainKeepaliveEndedMs: 0 });
    await addActiveTask(rig);

    const t0 = Date.now();
    await rig.store.withRunLock(rig.runId, async () => {
      let cur = (await rig.store.loadSnapshot(rig.runId))!;
      for (let i = 1; i <= 10; i += 1) {
        const enq = enqueueCaptainOutbox(
          cur,
          {
            source: "member_report",
            kind: i <= 2 ? "blocker" : "progress",
            fromRole: "engineer-1",
            text: `wd-pg-${i}`,
            wakeRequired: i <= 2,
          },
          t0 + i,
        );
        if (enq.enqueued) cur = enq.state;
      }
      await rig.engine.persistAndEmit(cur, []);
    });

    const sendSpy = vi.spyOn(rig.driver, "sendMessage");
    // Advance past debounceMs so pendingWakeSince is already older than debounceMs before Page 1 flushes.
    await vi.advanceTimersByTimeAsync(CAPTAIN_OUTBOX_FAST_DEBOUNCE_MS + 100);
    const sentAt = Date.now();
    const delivered = await rig.engine.captainOutbox.flushCaptainOutbox(rig.runId);
    expect(delivered).toBe(true);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0]?.[1]).toContain('<inbox_overflow remaining="4"');

    // Remaining 4 progress items still satisfy hasPendingWake (earlyFlushWatermark = 4),
    // and Captain has NOT emitted turn_started yet (turnInProgress === false).
    const snap = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(snap.turnInProgress).toBe(false);
    expect(snap.hasPendingWake).toBe(true);
    expect(snap.pendingWakeSince).toBe(sentAt);

    // Watchdog immediately after Page 1 flush (sentAt + 100) must NOT double-send Page 2.
    expect(rig.engine.captainOutbox.runWatchdogTick(sentAt + 100)).toBe(0);
    expect(
      rig.engine.captainOutbox.runWatchdogTick(sentAt + CAPTAIN_OUTBOX_FAST_DEBOUNCE_MS - 1),
    ).toBe(0);
    expect(sendSpy).toHaveBeenCalledTimes(1);

    // If Captain genuinely stays idle for a full debounceMs grace window, watchdog acts as backstop.
    expect(
      rig.engine.captainOutbox.runWatchdogTick(sentAt + CAPTAIN_OUTBOX_FAST_DEBOUNCE_MS),
    ).toBe(1);
    await waitForRealIo(() => sendSpy.mock.calls.length >= 2);
    expect(sendSpy).toHaveBeenCalledTimes(2);
    expect(sendSpy.mock.calls[1]?.[1]).toContain("wd-pg-7");
    expect(sendSpy.mock.calls[1]?.[1]).toContain("wd-pg-10");
    expect(sendSpy.mock.calls[1]?.[1]).not.toContain("<inbox_overflow");
  });

  it("P0-2a: suppresses watchdog, scheduleFlush, and non-transition flushes while paused, does not retry failed [run_paused], and resumes delivery on active", async () => {
    const rig = await createRig({ useFakeTimers: true, captainKeepaliveEndedMs: 0 });
    await addActiveTask(rig);

    const errorSpy = vi.spyOn(rig.engine.logger, "error");
    const warnSpy = vi.spyOn(rig.engine.logger, "warn");
    const sendSpy = vi.spyOn(rig.driver, "sendMessage").mockRejectedValue(new Error("session dead"));

    // Pause run while sendMessage fails: [run_paused] transition notice attempts at most once.
    const paused = await rig.engine.pauseRun(rig.runId, "ux_p0_pause");
    expect(paused.ok).toBe(true);
    const sendsAfterPause = sendSpy.mock.calls.length;
    expect(sendsAfterPause).toBeLessThanOrEqual(1);

    const snapPaused = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(snapPaused.runPaused).toBe(true);
    expect(snapPaused.hasPendingWake).toBe(false);
    expect(snapPaused.keepaliveEligible).toBe(false);
    expect(snapPaused.fastTimerActive).toBe(false);
    expect(snapPaused.keepaliveTimerActive).toBe(false);

    // Enqueue another wake item while paused.
    await rig.store.withRunLock(rig.runId, async () => {
      const cur = (await rig.store.loadSnapshot(rig.runId))!;
      const enq = enqueueCaptainOutbox(
        cur,
        {
          source: "member_report",
          kind: "blocker",
          fromRole: "engineer-1",
          text: "paused-run-blocker",
          wakeRequired: true,
        },
        Date.now(),
      );
      if (enq.enqueued) {
        await rig.engine.persistAndEmit(enq.state, []);
      }
    });

    const loadSpy = vi.spyOn(rig.store, "loadSnapshot");
    const stateSpy = vi.spyOn(rig.driver, "getAgentState");
    sendSpy.mockClear();
    errorSpy.mockClear();
    warnSpy.mockClear();

    // Repeated watchdog ticks, scheduleFlush, and direct flushCaptainOutbox perform ZERO sends and ZERO error/revert logs.
    for (let i = 1; i <= 6; i += 1) {
      await vi.advanceTimersByTimeAsync(CAPTAIN_OUTBOX_WATCHDOG_MS);
      expect(rig.engine.captainOutbox.runWatchdogTick(Date.now())).toBe(0);
    }
    expect(loadSpy).not.toHaveBeenCalled();
    expect(stateSpy).not.toHaveBeenCalled();
    expect(await rig.engine.captainOutbox.scheduleFlush(rig.runId)).toBe(false);
    expect(await rig.engine.captainOutbox.scheduleFlush(rig.runId, { immediate: true })).toBe(false);
    expect(await rig.engine.captainOutbox.flushCaptainOutbox(rig.runId)).toBe(false);
    expect(sendSpy).not.toHaveBeenCalled();
    expect(
      errorSpy.mock.calls.filter((call) => call[1] === "batch_send_failed"),
    ).toHaveLength(0);
    expect(
      warnSpy.mock.calls.filter((call) => call[1] === "batch_reverted"),
    ).toHaveLength(0);

    // Resume run with healthy driver -> runPaused clears, pending wake re-arms, and watchdog delivers pending items.
    sendSpy.mockRestore();
    const realSendSpy = vi.spyOn(rig.driver, "sendMessage");
    const resumeRes = parseData(
      await rig.router.callCaptainTool("orch_run", { action: "resume", runId: rig.runId }, rig.captainRef),
    );
    expect(resumeRes.ok).toBe(true);
    expect(resumeRes.status).toBe("active");

    const snapResumed = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(snapResumed.runPaused).toBe(false);
    expect(snapResumed.hasPendingWake).toBe(true);

    // Advance past debounce & circuit-clear/backoff window (1st failure on [run_paused] had 5s backoff) -> delivers cleanly.
    const deliverAt = Math.max(
      Date.now() + CAPTAIN_OUTBOX_FAST_DEBOUNCE_MS,
      snapResumed.sendBackoffUntil ?? 0,
    );
    vi.setSystemTime(deliverAt);
    expect(rig.engine.captainOutbox.runWatchdogTick(deliverAt)).toBe(1);
    await waitForRealIo(() => realSendSpy.mock.calls.length >= 1);
    expect(realSendSpy.mock.calls[0]?.[1]).toContain("paused-run-blocker");
    expect((await rig.engine.getRun(rig.runId))!.captainOutbox).toHaveLength(0);
    const snapDelivered = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(snapDelivered.consecutiveSendFailures).toBe(0);
    expect(snapDelivered.sendBackoffUntil).toBeNull();
    expect(snapDelivered.sendCircuitOpen).toBe(false);
  });

  it("P0-2b: applies exponential backoff (5s->10s->20s->40s->60s) on consecutive sendMessage failures, trips circuit breaker at 5, and resets on resume_wake or Captain activity", async () => {
    expect(DEFAULT_CAPTAIN_SEND_BACKOFF_BASE_MS).toBe(5_000);
    expect(DEFAULT_CAPTAIN_SEND_BACKOFF_MAX_MS).toBe(60_000);
    expect(DEFAULT_CAPTAIN_SEND_MAX_CONSECUTIVE_FAILURES).toBe(5);

    const rig = await createRig({ useFakeTimers: true, captainKeepaliveEndedMs: 0 });
    await addActiveTask(rig);

    const errorSpy = vi.spyOn(rig.engine.logger, "error");
    const warnSpy = vi.spyOn(rig.engine.logger, "warn");
    const sendSpy = vi.spyOn(rig.driver, "sendMessage").mockRejectedValue(new Error("invalid session"));

    const t0 = Date.now();
    await rig.store.withRunLock(rig.runId, async () => {
      const cur = (await rig.store.loadSnapshot(rig.runId))!;
      const enq = enqueueCaptainOutbox(
        cur,
        {
          source: "member_report",
          kind: "blocker",
          fromRole: "engineer-1",
          text: "stale-session-blocker",
          wakeRequired: true,
        },
        t0,
      );
      if (enq.enqueued) await rig.engine.persistAndEmit(enq.state, []);
    });

    // Advance past initial fast debounce so watchdog triggers attempt #1.
    vi.setSystemTime(t0 + CAPTAIN_OUTBOX_FAST_DEBOUNCE_MS);
    const expectedBackoffs = [5_000, 10_000, 20_000, 40_000, 60_000];

    for (let attempt = 1; attempt <= expectedBackoffs.length; attempt += 1) {
      const attemptAt = Date.now();
      if (attempt === 3) {
        // Verify return false behaves identically to thrown error.
        sendSpy.mockResolvedValueOnce(false);
      }
      expect(rig.engine.captainOutbox.runWatchdogTick(attemptAt)).toBe(1);
      await waitForRealIo(() => sendSpy.mock.calls.length === attempt);
      await waitForRealIo(
        () => rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.consecutiveSendFailures === attempt,
      );

      const snap = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
      expect(snap.consecutiveSendFailures).toBe(attempt);
      expect(snap.sendBackoffUntil).toBe(attemptAt + expectedBackoffs[attempt - 1]!);
      expect(snap.fastTimerActive).toBe(false);

      if (attempt < 5) {
        expect(snap.sendCircuitOpen).toBe(false);
        // Must NOT retry before backoff deadline (including at 5s intervals).
        const nextDue = attemptAt + expectedBackoffs[attempt - 1]!;
        expect(rig.engine.captainOutbox.runWatchdogTick(nextDue - 1)).toBe(0);
        expect(sendSpy).toHaveBeenCalledTimes(attempt);
        vi.setSystemTime(nextDue);
      } else {
        expect(snap.sendCircuitOpen).toBe(true);
      }
    }

    expect(
      warnSpy.mock.calls.filter((call) => call[1] === "send_circuit_opened"),
    ).toHaveLength(1);

    // Once circuit breaker is open, advancing far past 60s produces ZERO retries and ZERO error logs.
    sendSpy.mockClear();
    errorSpy.mockClear();
    warnSpy.mockClear();
    for (const delta of [5_000, 60_000, 300_000, 3_600_000]) {
      vi.setSystemTime(Date.now() + delta);
      expect(rig.engine.captainOutbox.runWatchdogTick(Date.now())).toBe(0);
    }
    expect(await rig.engine.captainOutbox.scheduleFlush(rig.runId)).toBe(false);
    expect(await rig.engine.captainOutbox.scheduleFlush(rig.runId, { immediate: true })).toBe(false);
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.fastTimerActive).toBe(false);
    expect(sendSpy).not.toHaveBeenCalled();
    expect(
      errorSpy.mock.calls.filter((call) => call[1] === "batch_send_failed"),
    ).toHaveLength(0);
    expect(
      warnSpy.mock.calls.filter((call) => call[1] === "batch_reverted"),
    ).toHaveLength(0);

    // Recovery 1: explicit orch_run(resume_wake) when Captain session recovers delivers & resets breaker.
    sendSpy.mockResolvedValue(true);
    const resumeWakeRes = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        { action: "resume_wake", runId: rig.runId, reason: "session_restored" },
        rig.captainRef,
      ),
    );
    expect(resumeWakeRes.ok).toBe(true);
    expect(resumeWakeRes.flushed).toBe(true);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0]?.[1]).toContain("stale-session-blocker");
    const snapAfterWake = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(snapAfterWake.consecutiveSendFailures).toBe(0);
    expect(snapAfterWake.sendBackoffUntil).toBeNull();
    expect(snapAfterWake.sendCircuitOpen).toBe(false);

    // Recovery 2: trip breaker again via direct failures, then verify Captain tool call & turn start clear it.
    sendSpy.mockClear();
    sendSpy.mockRejectedValue(new Error("still broken"));
    await rig.store.withRunLock(rig.runId, async () => {
      const cur = (await rig.store.loadSnapshot(rig.runId))!;
      const enq = enqueueCaptainOutbox(
        cur,
        {
          source: "member_report",
          kind: "blocker",
          fromRole: "engineer-1",
          text: "second-storm-blocker",
          wakeRequired: true,
        },
        Date.now(),
      );
      if (enq.enqueued) await rig.engine.persistAndEmit(enq.state, []);
    });
    for (let i = 0; i < 5; i += 1) {
      await rig.engine.captainOutbox.flushCaptainOutbox(rig.runId);
    }
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.sendCircuitOpen).toBe(true);

    // Captain tool return proves Captain is alive -> resets breaker & failure counter.
    await rig.engine.captainOutbox.onCaptainToolReturn(rig.runId, Date.now());
    const snapAfterTool = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(snapAfterTool.consecutiveSendFailures).toBe(0);
    expect(snapAfterTool.sendBackoffUntil).toBeNull();
    expect(snapAfterTool.sendCircuitOpen).toBe(false);

    // Also verify onCaptainTurnStarted resets failure counter & breaker.
    for (let i = 0; i < 5; i += 1) {
      await rig.engine.captainOutbox.flushCaptainOutbox(rig.runId);
    }
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.sendCircuitOpen).toBe(true);
    rig.engine.captainOutbox.onCaptainTurnStarted(rig.runId, Date.now());
    const snapAfterTurn = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(snapAfterTurn.consecutiveSendFailures).toBe(0);
    expect(snapAfterTurn.sendBackoffUntil).toBeNull();
    expect(snapAfterTurn.sendCircuitOpen).toBe(false);
  });

  it("REV-UX-OUTBOX-01: circuit breaker blocks direct flush, immediate notice, and reconcileSweep; engine.resumeCaptainWake resets non-empty and empty keepalive circuits", async () => {
    const rig = await createRig({
      useFakeTimers: true,
      sweepIntervalMs: 0,
      captainKeepaliveStartedMs: 60_000,
      captainKeepaliveEndedMs: 10_000,
    });
    await addActiveTask(rig);

    const errorSpy = vi.spyOn(rig.engine.logger, "error");
    const warnSpy = vi.spyOn(rig.engine.logger, "warn");
    const stateSpy = vi.spyOn(rig.driver, "getAgentState").mockRejectedValue(new Error("session closed"));
    const sendSpy = vi.spyOn(rig.driver, "sendMessage").mockRejectedValue(new Error("session closed"));

    const t0 = Date.now();
    await rig.store.withRunLock(rig.runId, async () => {
      const cur = (await rig.store.loadSnapshot(rig.runId))!;
      const enq = enqueueCaptainOutbox(
        cur,
        {
          source: "member_report",
          kind: "blocker",
          fromRole: "engineer-1",
          text: "circuit-sweep-blocker",
          wakeRequired: true,
        },
        t0,
      );
      if (enq.enqueued) await rig.engine.persistAndEmit(enq.state, []);
    });

    // Attempt 1 enters 5s backoff (circuit not yet open): reconcileSweep respects backoff.
    await rig.engine.captainOutbox.flushCaptainOutbox(rig.runId);
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.consecutiveSendFailures).toBe(1);
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.sendCircuitOpen).toBe(false);
    sendSpy.mockClear();
    errorSpy.mockClear();
    warnSpy.mockClear();
    await rig.engine.reconcileSweep();
    expect(sendSpy).not.toHaveBeenCalled();

    // Trip circuit breaker (attempts 2..5).
    for (let i = 0; i < 4; i += 1) {
      await rig.engine.captainOutbox.flushCaptainOutbox(rig.runId);
    }
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.sendCircuitOpen).toBe(true);

    // Once circuit is open: direct flush, immediate notice, and reconcileSweep do ZERO sends/probes/error logs.
    sendSpy.mockClear();
    stateSpy.mockClear();
    errorSpy.mockClear();
    warnSpy.mockClear();

    expect(await rig.engine.captainOutbox.flushCaptainOutbox(rig.runId)).toBe(false);
    expect(await rig.engine.flushCaptainOutbox(rig.runId)).toBe(false);
    expect(
      await rig.engine.notifyCaptain(rig.runId, "immediate-after-circuit", "imm-cb", {
        immediate: true,
        wakeRequired: true,
      }),
    ).toBe(false);
    await rig.engine.reconcileSweep();

    expect(stateSpy).not.toHaveBeenCalled();
    expect(sendSpy).not.toHaveBeenCalled();
    expect(errorSpy.mock.calls.filter((call) => call[1] === "batch_send_failed")).toHaveLength(0);
    expect(warnSpy.mock.calls.filter((call) => call[1] === "batch_reverted")).toHaveLength(0);

    // UI RPC path (direct engine.resumeCaptainWake, no onCaptainToolReturn, captainWakePaused already false)
    // resets circuit and flushes non-empty outbox.
    stateSpy.mockResolvedValue("idle");
    sendSpy.mockResolvedValue(true);
    const resumedNonEmpty = await rig.engine.resumeCaptainWake(rig.runId, "ui_resume_non_empty");
    expect(resumedNonEmpty.ok).toBe(true);
    expect(resumedNonEmpty.flushed).toBe(true);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0]?.[1]).toContain("circuit-sweep-blocker");
    const snapAfterNonEmpty = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(snapAfterNonEmpty.sendCircuitOpen).toBe(false);
    expect(snapAfterNonEmpty.consecutiveSendFailures).toBe(0);
    expect((await rig.engine.getRun(rig.runId))!.captainOutbox).toHaveLength(0);

    // Empty outbox + keepalive consecutive failures -> circuit opens and stops keepaliveTimer.
    sendSpy.mockClear();
    sendSpy.mockRejectedValue(new Error("keepalive dead"));
    for (let i = 1; i <= 5; i += 1) {
      expect(await rig.engine.captainOutbox.runKeepaliveTick(rig.runId)).toBe(false);
      const snap = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
      expect(snap.consecutiveSendFailures).toBe(i);
      if (i < 5) {
        expect(snap.sendCircuitOpen).toBe(false);
        vi.setSystemTime(Math.max(Date.now() + 10_000, snap.sendBackoffUntil ?? 0));
      } else {
        expect(snap.sendCircuitOpen).toBe(true);
        expect(snap.keepaliveTimerActive).toBe(false);
      }
    }

    // UI RPC engine.resumeCaptainWake with EMPTY outbox resets keepalive circuit and rearms keepalive timer.
    sendSpy.mockClear();
    sendSpy.mockResolvedValue(true);
    const resumedEmpty = await rig.engine.resumeCaptainWake(rig.runId, "ui_resume_empty");
    expect(resumedEmpty.ok).toBe(true);
    expect(resumedEmpty.flushed).toBe(false);
    const snapAfterEmpty = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(snapAfterEmpty.sendCircuitOpen).toBe(false);
    expect(snapAfterEmpty.consecutiveSendFailures).toBe(0);
    expect(snapAfterEmpty.sendBackoffUntil).toBeNull();
    expect(snapAfterEmpty.keepaliveTimerActive).toBe(true);

    // Advancing to keepaliveDueAt delivers heartbeat cleanly.
    const nextDue = snapAfterEmpty.keepaliveDueAt ?? Date.now();
    await vi.advanceTimersByTimeAsync(Math.max(0, nextDue - Date.now()));
    await waitForRealIo(() => sendSpy.mock.calls.length >= 1);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0]?.[1]).toContain('kind="keepalive"');
  });

  it("REV-UX-OUTBOX-02: resuming a paused run via UI/HTTP path (allowPiggyback=false) resets sendCircuitOpen and sendBackoffUntil and delivers pending outbox items", async () => {
    const rig = await createRig({ useFakeTimers: true, captainKeepaliveEndedMs: 0 });
    await addActiveTask(rig);

    const sendSpy = vi.spyOn(rig.driver, "sendMessage").mockRejectedValue(new Error("dead session"));
    await rig.store.withRunLock(rig.runId, async () => {
      const cur = (await rig.store.loadSnapshot(rig.runId))!;
      const enq = enqueueCaptainOutbox(
        cur,
        {
          source: "member_report",
          kind: "blocker",
          fromRole: "engineer-1",
          text: "paused-circuit-recovery-blocker",
          wakeRequired: true,
        },
        Date.now(),
      );
      if (enq.enqueued) await rig.engine.persistAndEmit(enq.state, []);
    });

    // Trip circuit breaker while active.
    for (let i = 0; i < 5; i += 1) {
      await rig.engine.captainOutbox.flushCaptainOutbox(rig.runId);
    }
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.sendCircuitOpen).toBe(true);

    // Pause run while circuit is open.
    const paused = await rig.engine.pauseRun(rig.runId, "pause_with_open_circuit");
    expect(paused.ok).toBe(true);
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.runPaused).toBe(true);
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.sendCircuitOpen).toBe(true);

    // Resume via engine.handleCaptainTool with default allowPiggyback=false (UI/HTTP path, no onCaptainToolReturn).
    sendSpy.mockClear();
    sendSpy.mockResolvedValue(true);
    const resumeRes = parseData(
      await rig.engine.handleCaptainTool("orch_run", { action: "resume", runId: rig.runId }, rig.captainRef),
    );
    expect(resumeRes.ok).toBe(true);
    expect(resumeRes.status).toBe("active");

    const snapResumed = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(snapResumed.runPaused).toBe(false);
    expect(snapResumed.sendCircuitOpen).toBe(false);
    expect(snapResumed.consecutiveSendFailures).toBe(0);
    expect(snapResumed.sendBackoffUntil).toBeNull();
    expect(snapResumed.hasPendingWake).toBe(true);

    // Watchdog delivers pending items immediately after debounce window.
    const deliverAt = Date.now() + CAPTAIN_OUTBOX_FAST_DEBOUNCE_MS;
    vi.setSystemTime(deliverAt);
    expect(rig.engine.captainOutbox.runWatchdogTick(deliverAt)).toBe(1);
    await waitForRealIo(() => sendSpy.mock.calls.length >= 1);
    expect(sendSpy.mock.calls[0]?.[1]).toContain("paused-circuit-recovery-blocker");
  });

  it("REV-UX-OUTBOX-03: runKeepaliveTick and scheduleFlush (debounceMs<=0) respect sendBackoffUntil during attempts 1..4", async () => {
    const rig = await createRig({
      useFakeTimers: true,
      captainDebounceMs: 0,
      captainKeepaliveStartedMs: 1_000,
      captainKeepaliveEndedMs: 1_000,
    });
    await addActiveTask(rig);

    const sendSpy = vi.spyOn(rig.driver, "sendMessage").mockRejectedValue(new Error("transient outage"));
    const t0 = Date.now();
    await rig.store.withRunLock(rig.runId, async () => {
      const cur = (await rig.store.loadSnapshot(rig.runId))!;
      const enq = enqueueCaptainOutbox(
        cur,
        {
          source: "member_report",
          kind: "blocker",
          fromRole: "engineer-1",
          text: "backoff-window-item",
          wakeRequired: true,
        },
        t0,
      );
      if (enq.enqueued) await rig.engine.persistAndEmit(enq.state, []);
    });

    // Attempt 1 fails -> 5s backoff window (sendCircuitOpen is still false).
    expect(await rig.engine.captainOutbox.flushCaptainOutbox(rig.runId)).toBe(false);
    const snapFail1 = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(snapFail1.consecutiveSendFailures).toBe(1);
    expect(snapFail1.sendCircuitOpen).toBe(false);
    expect(snapFail1.sendBackoffUntil).toBe(t0 + 5_000);
    // Existing keepalive timer (1s interval) must be pushed out to >= sendBackoffUntil.
    expect(snapFail1.keepaliveDueAt).not.toBeNull();
    expect(snapFail1.keepaliveDueAt!).toBeGreaterThanOrEqual(snapFail1.sendBackoffUntil!);

    sendSpy.mockClear();
    // 2s into 5s backoff: neither runKeepaliveTick nor scheduleFlush (debounceMs=0) may send.
    vi.setSystemTime(t0 + 2_000);
    expect(await rig.engine.captainOutbox.runKeepaliveTick(rig.runId)).toBe(false);
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.keepaliveDueAt).toBeGreaterThanOrEqual(
      snapFail1.sendBackoffUntil!,
    );
    expect(await rig.engine.captainOutbox.scheduleFlush(rig.runId)).toBe(false);
    expect(rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)?.fastTimerActive).toBe(true);
    expect(sendSpy).not.toHaveBeenCalled();

    // Advance just before backoff deadline -> still zero sends.
    await vi.advanceTimersByTimeAsync(2_999);
    expect(sendSpy).not.toHaveBeenCalled();

    // Once backoff deadline hits -> scheduled timer delivers cleanly.
    sendSpy.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(1);
    await waitForRealIo(() => sendSpy.mock.calls.length >= 1);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0]?.[1]).toContain("backoff-window-item");
  });

  it("REV-UX-OUTBOX-04: explicit retrigger during a failing active flush is not downgraded by respectBackoff or dropped when concurrent pauseRun enqueues [run_paused]", async () => {
    const rig = await createRig({ useFakeTimers: true, captainKeepaliveEndedMs: 0 });
    await addActiveTask(rig);

    let rejectFirstSend!: (err: Error) => void;
    let firstSendStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      firstSendStarted = resolve;
    });
    const sentPayloads: string[] = [];
    const sendSpy = vi.spyOn(rig.driver, "sendMessage").mockImplementation(async (_ref, text) => {
      if (sentPayloads.length === 0) {
        sentPayloads.push(text);
        firstSendStarted();
        return await new Promise<boolean>((_resolve, reject) => {
          rejectFirstSend = reject;
        });
      }
      sentPayloads.push(text);
      return true;
    });

    await rig.store.withRunLock(rig.runId, async () => {
      const cur = (await rig.store.loadSnapshot(rig.runId))!;
      const enq = enqueueCaptainOutbox(
        cur,
        {
          source: "member_report",
          kind: "blocker",
          fromRole: "engineer-1",
          text: "inflight-active-item",
          wakeRequired: true,
        },
        Date.now(),
      );
      if (enq.enqueued) await rig.engine.persistAndEmit(enq.state, []);
    });

    // Start active flush (hangs inside sendMessage).
    const activeFlushPromise = rig.engine.captainOutbox.flushCaptainOutbox(rig.runId);
    await firstStarted;

    // 1. Concurrent automatic tick (respectBackoff: true) arrives first.
    expect(await rig.engine.captainOutbox.flushCaptainOutbox(rig.runId, { respectBackoff: true })).toBe(false);

    // 2. Concurrent pauseRun sets runPaused=true, enqueues fresh [run_paused], and calls explicit flush (respectBackoff: false).
    const paused = await rig.engine.pauseRun(rig.runId, "concurrent_pause_during_flush");
    expect(paused.ok).toBe(true);

    // Now fail the in-flight active flush.
    rejectFirstSend(new Error("active flush failed"));
    await activeFlushPromise;

    // Explicit retrigger must have run despite earlier respectBackoff tick and runPaused=true,
    // delivering the fresh [run_paused] transition notice (and NOT the held active blocker).
    expect(sendSpy).toHaveBeenCalledTimes(2);
    expect(sentPayloads[0]).toContain("inflight-active-item");
    expect(sentPayloads[1]).toContain("[run_paused]");
    expect(sentPayloads[1]).not.toContain("inflight-active-item");
  });

  it("Stage 2.1: suppresses Captain self-echo for orch_merge(deliver), orch_approve(request_user_confirm), and orch_run(pause) while keeping external HTTP/member triggers", async () => {
    const rig = await createRig({ captainDebounceMs: 0, captainKeepaliveEndedMs: 0 });
    const ipc = new HttpIpcServer(rig.engine);
    const handle = await ipc.start({ host: "127.0.0.1", port: 0 });
    try {
      await addActiveTask(rig, "T-self-1");
      const s0 = (await rig.engine.getRun(rig.runId))!;
      const att1 = s0.tasks["T-self-1"]!.activeAttemptId!;
      const wt1 = s0.leases[att1]!.worktreePath!;
      await fs.writeFile(path.join(wt1, "src", "app.ts"), "export const v = 2;\n", "utf8");

      // 1a. Captain orch_approve(request_user_confirm) suppresses [approval_requested] self-echo.
      const logBeforeCapApprove = rig.driver.calls.length;
      const reqRes = parseData(
        await rig.router.callCaptainTool(
          "orch_approve",
          { action: "request_user_confirm", runId: rig.runId, summary: "captain self confirm" },
          rig.captainRef,
        ),
      );
      expect(reqRes.ok).toBe(true);
      await waitForRealIo(() => false, 30);
      expect(
        captainMessages(rig, logBeforeCapApprove).filter(
          (m) => m.method === "sendMessage" && m.text.includes("[approval_requested]"),
        ),
      ).toHaveLength(0);
      const approvalId = (reqRes.approval as { id: string }).id;
      await rig.router.callCaptainTool(
        "orch_approve",
        { action: "approve_risk", runId: rig.runId, approvalId, feedback: "ok" },
        rig.captainRef,
      );

      // 1b. Member-triggered member_plan(submit) STILL wakes Captain with [approval_requested].
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId: rig.runId,
          tasks: [
            makeTaskInput({
              id: "T-mem-plan",
              title: "Member plan task",
              role: "engineer-2",
              planApprovalRequired: true,
              inScope: ["src/plan.ts"],
            }),
          ],
        },
        rig.captainRef,
      );
      const sPlan = (await rig.engine.getRun(rig.runId))!;
      const memPlanRef = sPlan.members["engineer-2"]!.agentRef;
      const memPlanAtt = sPlan.tasks["T-mem-plan"]!.activeAttemptId!;
      const logBeforeMemPlan = rig.driver.calls.length;
      const planRes = parseData(
        await rig.router.callMemberTool(
          "member_plan",
          { action: "submit", runId: rig.runId, taskId: "T-mem-plan", attemptId: memPlanAtt, planText: "do plan" },
          memPlanRef,
        ),
      );
      expect(planRes.ok).toBe(true);
      await waitForRealIo(() =>
        captainMessages(rig, logBeforeMemPlan).some(
          (m) => m.method === "sendMessage" && m.text.includes("[approval_requested]"),
        ),
      );
      expect(
        captainMessages(rig, logBeforeMemPlan).some(
          (m) => m.method === "sendMessage" && m.text.includes("[approval_requested]"),
        ),
      ).toBe(true);
      await rig.router.callCaptainTool(
        "orch_tasks",
        { action: "cancel", runId: rig.runId, taskId: "T-mem-plan", reason: "cleanup" },
        rig.captainRef,
      );

      // 2a. Captain orch_run(pause) suppresses [run_paused] self-echo.
      const logBeforeCapPause = rig.driver.calls.length;
      const capPause = parseData(
        await rig.router.callCaptainTool(
          "orch_run",
          { action: "pause", runId: rig.runId, reason: "captain_self_pause" },
          rig.captainRef,
        ),
      );
      expect(capPause.ok).toBe(true);
      await waitForRealIo(() => false, 30);
      expect(
        captainMessages(rig, logBeforeCapPause).filter(
          (m) => m.method === "sendMessage" && m.text.includes("[run_paused]"),
        ),
      ).toHaveLength(0);

      // Resume via Captain tool.
      expect(
        parseData(
          await rig.router.callCaptainTool("orch_run", { action: "resume", runId: rig.runId }, rig.captainRef),
        ).ok,
      ).toBe(true);

      // 2a-ui. Direct engine.handleCaptainTool (Paseo UI RPC path, allowPiggyback=false)
      // MUST STILL notify Captain with [run_paused].
      const logBeforeUiPause = rig.driver.calls.length;
      const uiPause = parseData(
        await rig.engine.handleCaptainTool(
          "orch_run",
          { action: "pause", runId: rig.runId, reason: "paseo_ui_pause" },
          rig.captainRef,
        ),
      );
      expect(uiPause.ok).toBe(true);
      await waitForRealIo(() =>
        captainMessages(rig, logBeforeUiPause).some(
          (m) => m.method === "sendMessage" && m.text.includes("[run_paused]"),
        ),
      );
      expect(
        captainMessages(rig, logBeforeUiPause).some(
          (m) => m.method === "sendMessage" && m.text.includes("[run_paused]"),
        ),
      ).toBe(true);

      // Resume via direct engine.handleCaptainTool (Paseo UI RPC path).
      expect(
        parseData(
          await rig.engine.handleCaptainTool("orch_run", { action: "resume", runId: rig.runId }, rig.captainRef),
        ).ok,
      ).toBe(true);

      // 2a-ui-approve. Direct engine.handleCaptainTool("orch_approve", request_user_confirm)
      // MUST STILL notify Captain with [approval_requested].
      const logBeforeUiApprove = rig.driver.calls.length;
      const uiReqRes = parseData(
        await rig.engine.handleCaptainTool(
          "orch_approve",
          { action: "request_user_confirm", runId: rig.runId, summary: "ui confirm" },
          rig.captainRef,
        ),
      );
      expect(uiReqRes.ok).toBe(true);
      await waitForRealIo(() =>
        captainMessages(rig, logBeforeUiApprove).some(
          (m) => m.method === "sendMessage" && m.text.includes("[approval_requested]"),
        ),
      );
      expect(
        captainMessages(rig, logBeforeUiApprove).some(
          (m) => m.method === "sendMessage" && m.text.includes("[approval_requested]"),
        ),
      ).toBe(true);
      await rig.engine.handleCaptainTool(
        "orch_approve",
        {
          action: "approve_risk",
          runId: rig.runId,
          approvalId: (uiReqRes.approval as { id: string }).id,
          feedback: "ok",
        },
        rig.captainRef,
      );

      // 2b. External HTTP IPC pause STILL notifies Captain with [run_paused].
      const logBeforeHttpPause = rig.driver.calls.length;
      const httpPauseResp = await fetch(`${handle.url}/runs/${rig.runId}/pause`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "ui_pause" }),
      });
      expect(httpPauseResp.status).toBe(200);
      await waitForRealIo(() =>
        captainMessages(rig, logBeforeHttpPause).some(
          (m) => m.method === "sendMessage" && m.text.includes("[run_paused]"),
        ),
      );
      expect(
        captainMessages(rig, logBeforeHttpPause).some(
          (m) => m.method === "sendMessage" && m.text.includes("[run_paused]"),
        ),
      ).toBe(true);

      // Resume via HTTP IPC.
      const httpResumeResp = await fetch(`${handle.url}/runs/${rig.runId}/resume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(httpResumeResp.status).toBe(200);

      // 3a. Settle the first L3 implementation and its independent review before delivery.
      const addSelfReview = parseData(await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId: rig.runId,
          tasks: [makeTaskInput({
            id: "T-self-1-rev",
            kind: "review",
            title: "Review self echo implementation",
            role: "reviewer-1",
            reviewedTaskId: "T-self-1",
            after: ["T-self-1"],
            isolation: "read-only",
            inScope: [],
          })],
        },
        rig.captainRef,
      ));
      expect(addSelfReview.ok, JSON.stringify(addSelfReview)).toBe(true);
      const sTeam = (await rig.engine.getRun(rig.runId))!;
      const engRefTeam = sTeam.members["engineer-1"]!.agentRef;
      const attTeam = sTeam.tasks["T-self-1"]!.activeAttemptId!;
      const wtTeam = sTeam.leases[attTeam]!.worktreePath!;
      await fs.writeFile(path.join(wtTeam, "src", "app.ts"), "export const v = 3;\n", "utf8");
      const doneRes = parseData(
        await rig.router.callMemberTool(
          "member_task",
          { action: "done", runId: rig.runId, taskId: "T-self-1", attemptId: attTeam, summary: "ready" },
          engRefTeam,
        ),
      );
      expect(doneRes.ok, JSON.stringify(doneRes)).toBe(true);
      await rig.engine.advanceRun(rig.runId);
      const sSelfReview = (await rig.engine.getRun(rig.runId))!;
      const selfReviewPass = parseData(await rig.router.callMemberTool(
        "member_verdict",
        {
          runId: rig.runId,
          taskId: "T-self-1-rev",
          attemptId: sSelfReview.tasks["T-self-1-rev"]!.activeAttemptId!,
          verdict: "pass",
          summary: "self echo implementation approved",
        },
        sSelfReview.members["reviewer-1"]!.agentRef,
      ));
      expect(selfReviewPass.ok, JSON.stringify(selfReviewPass)).toBe(true);
      await processMergeQueueForRun(rig.engine, rig.runId);
      await seedCurrentDeliveryPass(rig);

      // Captain orch_merge(deliver) suppresses [merge_delivered] self-echo.
      const logBeforeCapDeliver = rig.driver.calls.length;
      const capDeliver = parseData(
        await rig.router.callCaptainTool(
          "orch_merge",
          { action: "deliver", runId: rig.runId, targetBranch: "main", requireClean: true },
          rig.captainRef,
        ),
      );
      expect(capDeliver.ok, JSON.stringify(capDeliver)).toBe(true);
      await waitForRealIo(() => false, 30);
      expect(
        captainMessages(rig, logBeforeCapDeliver).filter(
          (m) => m.method === "sendMessage" && m.text.includes("[merge_delivered]"),
        ),
      ).toHaveLength(0);

      // 3b. Settle a second L3 task and current delivery review, then verify external HTTP still echoes.
      const addHttpTask = parseData(await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId: rig.runId,
          tasks: [
            makeTaskInput({
              id: "T-http-delivery",
              title: "External delivery implementation",
              role: "engineer-1",
              isolation: "worktree",
              inScope: ["src/http-delivery.ts"],
            }),
            makeTaskInput({
              id: "T-http-delivery-rev",
              kind: "review",
              title: "Review external delivery implementation",
              role: "reviewer-1",
              reviewedTaskId: "T-http-delivery",
              after: ["T-http-delivery"],
              isolation: "read-only",
              inScope: [],
            }),
          ],
        },
        rig.captainRef,
      ));
      expect(addHttpTask.ok, JSON.stringify(addHttpTask)).toBe(true);
      const beforeHttpDone = (await rig.engine.getRun(rig.runId))!;
      const httpTaskAtt = beforeHttpDone.tasks["T-http-delivery"]!.activeAttemptId!;
      await fs.writeFile(
        path.join(beforeHttpDone.leases[httpTaskAtt]!.worktreePath!, "src", "http-delivery.ts"),
        "export const httpDelivery = true;\n",
        "utf8",
      );
      const httpDone = parseData(await rig.router.callMemberTool(
        "member_task",
        {
          action: "done",
          runId: rig.runId,
          taskId: "T-http-delivery",
          attemptId: httpTaskAtt,
          summary: "HTTP delivery implementation complete",
        },
        beforeHttpDone.members["engineer-1"]!.agentRef,
      ));
      expect(httpDone.ok, JSON.stringify(httpDone)).toBe(true);
      await rig.engine.advanceRun(rig.runId);
      const sHttpReview = (await rig.engine.getRun(rig.runId))!;
      const httpReviewPass = parseData(await rig.router.callMemberTool(
        "member_verdict",
        {
          runId: rig.runId,
          taskId: "T-http-delivery-rev",
          attemptId: sHttpReview.tasks["T-http-delivery-rev"]!.activeAttemptId!,
          verdict: "pass",
          summary: "HTTP delivery implementation approved",
        },
        sHttpReview.members["reviewer-1"]!.agentRef,
      ));
      expect(httpReviewPass.ok, JSON.stringify(httpReviewPass)).toBe(true);
      await processMergeQueueForRun(rig.engine, rig.runId);
      await seedCurrentDeliveryPass(rig);

      const logBeforeHttpDeliver = rig.driver.calls.length;
      const httpDeliverResp = await fetch(`${handle.url}/runs/${rig.runId}/merge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "deliver", targetBranch: "main", requireClean: true }),
      });
      expect(httpDeliverResp.status).toBe(200);
      await waitForRealIo(() =>
        captainMessages(rig, logBeforeHttpDeliver).some(
          (m) => m.method === "sendMessage" && m.text.includes("[merge_delivered]"),
        ),
      );
      expect(
        captainMessages(rig, logBeforeHttpDeliver).some(
          (m) => m.method === "sendMessage" && m.text.includes("[merge_delivered]"),
        ),
      ).toBe(true);
    } finally {
      await handle.close();
    }
  });

  it("Stage 2.2: review_verdict(pass) with mergeEnqueued=true coalesces with merge_succeeded into one inbox batch; pass without merge and needs_revision/reject still wake immediately", async () => {
    const rig = await createRig({ captainDebounceMs: 0, captainKeepaliveEndedMs: 0 });
    const addRes = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId: rig.runId,
          tasks: [
            makeTaskInput({ id: "t-wt", title: "Worktree impl", role: "engineer-1", isolation: "worktree", inScope: ["src/app.ts"] }),
            makeTaskInput({ id: "t-wt-rev", title: "Review wt", role: "reviewer-1", kind: "review", reviewedTaskId: "t-wt", isolation: "read-only", after: ["t-wt"], inScope: [] }),
            makeTaskInput({ id: "t-ro", title: "Readonly task", role: "engineer-2", kind: "research", isolation: "read-only", inScope: [] }),
            makeTaskInput({ id: "t-ro-rev", title: "Review ro", role: "reviewer-1", kind: "review", reviewedTaskId: "t-ro", isolation: "read-only", after: ["t-ro"], inScope: [] }),
          ],
        },
        rig.captainRef,
      ),
    );
    expect(addRes.ok, JSON.stringify(addRes)).toBe(true);

    const s0 = (await rig.engine.getRun(rig.runId))!;
    const wtAtt = s0.tasks["t-wt"]!.activeAttemptId!;
    const wtPath = s0.leases[wtAtt]!.worktreePath!;
    await fs.writeFile(path.join(wtPath, "src", "app.ts"), "export const v = 10;\n", "utf8");
    expect(
      parseData(
        await rig.router.callMemberTool(
          "member_task",
          { action: "done", runId: rig.runId, taskId: "t-wt", attemptId: wtAtt, summary: "wt done" },
          s0.members["engineer-1"]!.agentRef,
        ),
      ).ok,
    ).toBe(true);

    const roAtt = s0.tasks["t-ro"]!.activeAttemptId!;
    expect(
      parseData(
        await rig.router.callMemberTool(
          "member_task",
          { action: "done", runId: rig.runId, taskId: "t-ro", attemptId: roAtt, summary: "ro done" },
          s0.members["engineer-2"]!.agentRef,
        ),
      ).ok,
    ).toBe(true);

    await rig.engine.advanceRun(rig.runId);
    const s1 = (await rig.engine.getRun(rig.runId))!;
    const rev1Ref = s1.members["reviewer-1"]!.agentRef;
    const wtRevAtt = s1.tasks["t-wt-rev"]!.activeAttemptId!;

    // 1. pass with mergeEnqueued=true -> buffered with wakeRequired=false, zero immediate send.
    //    Pause background requestAdvance to assert pre-merge buffered outbox deterministically.
    const logBeforePassMerged = rig.driver.calls.length;
    const advSpyWt = vi.spyOn(rig.engine, "requestAdvance").mockImplementation(() => {});
    try {
      const passMerged = parseData(
        await rig.router.callMemberTool(
          "member_verdict",
          { runId: rig.runId, taskId: "t-wt-rev", attemptId: wtRevAtt, verdict: "pass", summary: "lgtm" },
          rev1Ref,
        ),
      );
      expect(passMerged.ok, JSON.stringify(passMerged)).toBe(true);
      expect(passMerged.mergeEnqueued).toBe(true);
      await waitForRealIo(() => false, 30);
      expect(captainMessages(rig, logBeforePassMerged)).toHaveLength(0);
      const pendingPass = (await rig.engine.getRun(rig.runId))!.captainOutbox.find(
        (i) => i.status === "pending" && i.kind === "review_verdict",
      );
      expect(pendingPass?.wakeRequired).toBe(false);
    } finally {
      advSpyWt.mockRestore();
    }

    // 2. pass with mergeEnqueued=false (review of read-only research) -> wakes immediately!
    await rig.engine.advanceRun(rig.runId);
    const s2 = (await rig.engine.getRun(rig.runId))!;
    const roRevAtt = s2.tasks["t-ro-rev"]!.activeAttemptId!;
    const logBeforePassNoMerge = rig.driver.calls.length;
    const passNoMerge = parseData(
      await rig.router.callMemberTool(
        "member_verdict",
        { runId: rig.runId, taskId: "t-ro-rev", attemptId: roRevAtt, verdict: "pass", summary: "ro ok" },
        s2.members["reviewer-1"]!.agentRef,
      ),
    );
    expect(passNoMerge.ok).toBe(true);
    expect(passNoMerge.mergeEnqueued).toBe(false);
    await waitForRealIo(() => captainMessages(rig, logBeforePassNoMerge).length >= 1);
    const immediateNoMerge = captainMessages(rig, logBeforePassNoMerge);
    expect(immediateNoMerge).toHaveLength(1);
    if (immediateNoMerge[0]!.method === "sendMessage") {
      expect(immediateNoMerge[0]!.text).toContain('Review "t-ro-rev"');
      // Buffered t-wt-rev piggybacks onto this wake batch as well.
      expect(immediateNoMerge[0]!.text).toContain('Review "t-wt-rev"');
    }

    // 3. needs_revision wakes Captain immediately.
    const addNr = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId: rig.runId,
          tasks: [
            makeTaskInput({ id: "t-nr", title: "Needs rev impl", role: "engineer-3", isolation: "worktree", inScope: ["src/nr.ts"] }),
            makeTaskInput({ id: "t-nr-rev", title: "Review nr", role: "reviewer-2", kind: "review", reviewedTaskId: "t-nr", isolation: "read-only", after: ["t-nr"], inScope: [] }),
          ],
        },
        rig.captainRef,
      ),
    );
    expect(addNr.ok, JSON.stringify(addNr)).toBe(true);
    await rig.engine.advanceRun(rig.runId);
    const sNrImpl = (await rig.engine.getRun(rig.runId))!;
    const nrAtt = sNrImpl.tasks["t-nr"]!.activeAttemptId!;
    const nrWt = sNrImpl.leases[nrAtt]!.worktreePath!;
    await fs.writeFile(path.join(nrWt, "src", "nr.ts"), "export const nr = 1;\n", "utf8");
    expect(
      parseData(
        await rig.router.callMemberTool(
          "member_task",
          { action: "done", runId: rig.runId, taskId: "t-nr", attemptId: nrAtt, summary: "nr done" },
          sNrImpl.members["engineer-3"]!.agentRef,
        ),
      ).ok,
    ).toBe(true);
    await rig.engine.advanceRun(rig.runId);
    const sNr = (await rig.engine.getRun(rig.runId))!;
    const nrRevAtt = sNr.tasks["t-nr-rev"]!.activeAttemptId!;
    const logBeforeNr = rig.driver.calls.length;
    const nrRes = parseData(
      await rig.router.callMemberTool(
        "member_verdict",
        {
          runId: rig.runId,
          taskId: "t-nr-rev",
          attemptId: nrRevAtt,
          verdict: "needs_revision",
          summary: "missing edge check",
          findings: [
            {
              id: "F1",
              severity: "medium",
              file: "src/nr.ts",
              line: 1,
              problem: "missing guard",
              requiredFix: "add guard",
            },
          ],
        },
        sNr.members["reviewer-2"]!.agentRef,
      ),
    );
    expect(nrRes.ok, JSON.stringify(nrRes)).toBe(true);
    expect(nrRes.mergeEnqueued).toBe(false);
    await waitForRealIo(() => captainMessages(rig, logBeforeNr).length >= 1);
    const nrMsgs = captainMessages(rig, logBeforeNr);
    expect(nrMsgs.some((m) => m.method === "sendMessage" && m.text.includes('Review "t-nr-rev"') && m.text.includes("needs_revision"))).toBe(true);

    // 4. reject wakes Captain immediately.
    const addRj = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId: rig.runId,
          tasks: [
            makeTaskInput({ id: "t-rj", title: "Reject impl", role: "engineer-4", isolation: "worktree", inScope: ["src/rj.ts"] }),
            makeTaskInput({ id: "t-rj-rev", title: "Review rj", role: "reviewer-2", kind: "review", reviewedTaskId: "t-rj", isolation: "read-only", after: ["t-rj"], inScope: [] }),
          ],
        },
        rig.captainRef,
      ),
    );
    expect(addRj.ok, JSON.stringify(addRj)).toBe(true);
    await rig.engine.advanceRun(rig.runId);
    const sRjImpl = (await rig.engine.getRun(rig.runId))!;
    const rjAtt = sRjImpl.tasks["t-rj"]!.activeAttemptId!;
    const rjWt = sRjImpl.leases[rjAtt]!.worktreePath!;
    await fs.writeFile(path.join(rjWt, "src", "rj.ts"), "export const rj = 1;\n", "utf8");
    expect(
      parseData(
        await rig.router.callMemberTool(
          "member_task",
          { action: "done", runId: rig.runId, taskId: "t-rj", attemptId: rjAtt, summary: "rj done" },
          sRjImpl.members["engineer-4"]!.agentRef,
        ),
      ).ok,
    ).toBe(true);
    await rig.engine.advanceRun(rig.runId);
    const sRj = (await rig.engine.getRun(rig.runId))!;
    const rjRevAtt = sRj.tasks["t-rj-rev"]!.activeAttemptId!;
    const logBeforeRj = rig.driver.calls.length;
    const rjRes = parseData(
      await rig.router.callMemberTool(
        "member_verdict",
        {
          runId: rig.runId,
          taskId: "t-rj-rev",
          attemptId: rjRevAtt,
          verdict: "reject",
          summary: "wrong design",
          findings: [
            {
              id: "R1",
              severity: "blocker",
              file: "src/rj.ts",
              line: 1,
              problem: "bypasses contract",
              requiredFix: "redesign",
            },
          ],
        },
        sRj.members["reviewer-2"]!.agentRef,
      ),
    );
    expect(rjRes.ok, JSON.stringify(rjRes)).toBe(true);
    expect(rjRes.mergeEnqueued).toBe(false);
    await waitForRealIo(() => captainMessages(rig, logBeforeRj).length >= 1);
    const rjMsgs = captainMessages(rig, logBeforeRj);
    expect(rjMsgs.some((m) => m.method === "sendMessage" && m.text.includes('Review "t-rj-rev"') && m.text.includes("reject"))).toBe(true);

    // Cancel non-pass tasks (and any auto-created repair tasks) so t-coal becomes the final task.
    const sCleanup = (await rig.engine.getRun(rig.runId))!;
    for (const task of Object.values(sCleanup.tasks)) {
      if (task.id !== "t-coal" && task.id !== "t-coal-rev" && task.status !== "done" && task.status !== "cancelled") {
        await rig.router.callCaptainTool(
          "orch_tasks",
          { action: "cancel", runId: rig.runId, taskId: task.id, reason: "cleanup" },
          rig.captainRef,
        );
      }
    }

    // 5. Dedicated coalescing check: pass with mergeEnqueued=true + processMergeQueueForRun delivers
    //    both [review_verdict] and [merge_succeeded] in a single batch once pipeline completes.
    //    Flush any queued merge from t-wt first so only t-coal remains queued.
    await rig.engine.advanceRun(rig.runId);
    const addCoal = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId: rig.runId,
          tasks: [
            makeTaskInput({ id: "t-coal", title: "Coalesce impl", role: "engineer-3", isolation: "worktree", inScope: ["src/coal.ts"] }),
            makeTaskInput({ id: "t-coal-rev", title: "Review coal", role: "reviewer-1", kind: "review", reviewedTaskId: "t-coal", isolation: "read-only", after: ["t-coal"], inScope: [] }),
          ],
        },
        rig.captainRef,
      ),
    );
    expect(addCoal.ok, JSON.stringify(addCoal)).toBe(true);
    await rig.engine.advanceRun(rig.runId);
    const s3 = (await rig.engine.getRun(rig.runId))!;
    const coalAtt = s3.tasks["t-coal"]!.activeAttemptId!;
    const coalWt = s3.leases[coalAtt]!.worktreePath!;
    await fs.writeFile(path.join(coalWt, "src", "coal.ts"), "export const coal = 1;\n", "utf8");
    expect(
      parseData(
        await rig.router.callMemberTool(
          "member_task",
          { action: "done", runId: rig.runId, taskId: "t-coal", attemptId: coalAtt, summary: "coal done" },
          s3.members["engineer-3"]!.agentRef,
        ),
      ).ok,
    ).toBe(true);
    await rig.engine.advanceRun(rig.runId);
    const s4 = (await rig.engine.getRun(rig.runId))!;
    const coalRevAtt = s4.tasks["t-coal-rev"]!.activeAttemptId!;
    const logBeforeCoalPass = rig.driver.calls.length;
    const advSpyCoal = vi.spyOn(rig.engine, "requestAdvance").mockImplementation(() => {});
    try {
      const coalPass = parseData(
        await rig.router.callMemberTool(
          "member_verdict",
          { runId: rig.runId, taskId: "t-coal-rev", attemptId: coalRevAtt, verdict: "pass", summary: "ship" },
          s4.members["reviewer-1"]!.agentRef,
        ),
      );
      expect(coalPass.ok).toBe(true);
      expect(coalPass.mergeEnqueued).toBe(true);
      await waitForRealIo(() => false, 30);
      expect(captainMessages(rig, logBeforeCoalPass)).toHaveLength(0);
    } finally {
      advSpyCoal.mockRestore();
    }

    await processMergeQueueForRun(rig.engine, rig.runId);
    await waitForRealIo(() => captainMessages(rig, logBeforeCoalPass).length >= 1);
    const coalesced = captainMessages(rig, logBeforeCoalPass);
    expect(coalesced).toHaveLength(1);
    if (coalesced[0]!.method === "sendMessage") {
      expect(coalesced[0]!.text).toContain('Review "t-coal-rev"');
      expect(coalesced[0]!.text).toContain("[merge_succeeded]");
      expect(coalesced[0]!.text).toContain("[all_tasks_terminal]");
    }
  });

  it("Stage 2.3: merge_succeeded buffers mid-pipeline in parallel runs and wakes on final task merge (conflicts still wake)", async () => {
    const rig = await createRig({ captainDebounceMs: 0, captainKeepaliveEndedMs: 0 });
    // Stay in L3 contract mode with independent review tasks so MergeQueue runs under v1.1 policy.
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: rig.runId,
        tasks: [
          makeTaskInput({ id: "t-p1", title: "Parallel 1", role: "engineer-1", isolation: "worktree", inScope: ["src/p1.ts"] }),
          makeTaskInput({ id: "t-p1-rev", kind: "review", title: "Review P1", role: "reviewer-1", reviewedTaskId: "t-p1", isolation: "read-only", after: ["t-p1"], inScope: [], verifyCommands: [] }),
          makeTaskInput({ id: "t-p2", title: "Parallel 2", role: "engineer-2", isolation: "worktree", inScope: ["src/p2.ts"] }),
          makeTaskInput({ id: "t-p2-rev", kind: "review", title: "Review P2", role: "reviewer-1", reviewedTaskId: "t-p2", isolation: "read-only", after: ["t-p2"], inScope: [], verifyCommands: [] }),
        ],
      },
      rig.captainRef,
    );

    const s0 = (await rig.engine.getRun(rig.runId))!;
    const att1 = s0.tasks["t-p1"]!.activeAttemptId!;
    const wt1 = s0.leases[att1]!.worktreePath!;
    await fs.writeFile(path.join(wt1, "src", "p1.ts"), "export const p1 = 1;\n", "utf8");
    const advSpy1 = vi.spyOn(rig.engine, "requestAdvance").mockImplementation(() => {});
    try {
      expect(
        parseData(
          await rig.router.callMemberTool(
            "member_task",
            { action: "done", runId: rig.runId, taskId: "t-p1", attemptId: att1, summary: "p1 done" },
            s0.members["engineer-1"]!.agentRef,
          ),
        ).ok,
      ).toBe(true);
    } finally {
      advSpy1.mockRestore();
    }
    await rig.engine.advanceRun(rig.runId);
    const s0Rev = (await rig.engine.getRun(rig.runId))!;
    const advSpy1Rev = vi.spyOn(rig.engine, "requestAdvance").mockImplementation(() => {});
    try {
      expect(
        parseData(
          await rig.router.callMemberTool(
            "member_verdict",
            {
              runId: rig.runId,
              taskId: "t-p1-rev",
              attemptId: s0Rev.tasks["t-p1-rev"]!.activeAttemptId!,
              verdict: "pass",
              summary: "p1 ok",
            },
            s0Rev.members["reviewer-1"]!.agentRef,
          ),
        ).mergeEnqueued,
      ).toBe(true);
    } finally {
      advSpy1Rev.mockRestore();
    }

    // Drain pre-merge task_completed/review_verdict notices so t-p1 + t-p2 merges
    // coalesce without hitting the piggyback buffer limit on item 4.
    await rig.engine.captainOutbox.flushCaptainOutbox(rig.runId, { forceDrainPiggyback: true });
    // t-p2 is still doing -> t-p1 merge_succeeded MUST be buffered with wakeRequired=false!
    const logBeforeMerge1 = rig.driver.calls.length;
    await processMergeQueueForRun(rig.engine, rig.runId);
    await waitForRealIo(() => false, 30);
    expect(captainMessages(rig, logBeforeMerge1)).toHaveLength(0);
    const bufferedMerge1 = (await rig.engine.getRun(rig.runId))!.captainOutbox.find(
      (i) => i.status === "pending" && i.kind === "merge_succeeded" && i.taskId === "t-p1",
    );
    expect(bufferedMerge1).toBeDefined();
    expect(bufferedMerge1?.wakeRequired).toBe(false);

    // Complete t-p2, pass review, and merge -> final task triggers immediate wake containing both merges + [all_tasks_terminal].
    const s1 = (await rig.engine.getRun(rig.runId))!;
    const att2 = s1.tasks["t-p2"]!.activeAttemptId!;
    const wt2 = s1.leases[att2]!.worktreePath!;
    await fs.writeFile(path.join(wt2, "src", "p2.ts"), "export const p2 = 2;\n", "utf8");
    const advSpy2 = vi.spyOn(rig.engine, "requestAdvance").mockImplementation(() => {});
    try {
      expect(
        parseData(
          await rig.router.callMemberTool(
            "member_task",
            { action: "done", runId: rig.runId, taskId: "t-p2", attemptId: att2, summary: "p2 done" },
            s1.members["engineer-2"]!.agentRef,
          ),
        ).ok,
      ).toBe(true);
    } finally {
      advSpy2.mockRestore();
    }
    await rig.engine.advanceRun(rig.runId);
    const s1Rev = (await rig.engine.getRun(rig.runId))!;
    // Pause auto-wake briefly across t-p2-rev verdict so the buffered t-p1 merge
    // is verified to coalesce with t-p2 merge on the final merge wake.
    await rig.store.withRunLock(rig.runId, async () => {
      const snap = (await rig.store.loadSnapshot(rig.runId))!;
      await rig.engine.persistAndEmit({ ...snap, captainWakePaused: true }, []);
    });
    expect(
      parseData(
        await rig.router.callMemberTool(
          "member_verdict",
          {
            runId: rig.runId,
            taskId: "t-p2-rev",
            attemptId: s1Rev.tasks["t-p2-rev"]!.activeAttemptId!,
            verdict: "pass",
            summary: "p2 ok",
          },
          s1Rev.members["reviewer-1"]!.agentRef,
        ),
      ).mergeEnqueued,
    ).toBe(true);
    await rig.store.withRunLock(rig.runId, async () => {
      const snap = (await rig.store.loadSnapshot(rig.runId))!;
      await rig.engine.persistAndEmit({ ...snap, captainWakePaused: false }, []);
    });

    const logBeforeMerge2 = rig.driver.calls.length;
    await processMergeQueueForRun(rig.engine, rig.runId);
    await waitForRealIo(() => captainMessages(rig, logBeforeMerge2).length >= 1);
    const finalMsgs = captainMessages(rig, logBeforeMerge2);
    expect(finalMsgs).toHaveLength(1);
    if (finalMsgs[0]!.method === "sendMessage") {
      expect(finalMsgs[0]!.text).toContain('Task "t-p1" merged');
      expect(finalMsgs[0]!.text).toContain('Task "t-p2" merged');
      expect(finalMsgs[0]!.text).toContain("[all_tasks_terminal]");
    }

    // Real merge conflict while another task is still active MUST wake Captain immediately.
    const rigConf = await createRig({ captainDebounceMs: 0, captainKeepaliveEndedMs: 0 });
    await rigConf.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: rigConf.runId,
        tasks: [
          makeTaskInput({ id: "t-conf", title: "Conflict task", role: "engineer-1", isolation: "worktree", inScope: ["src/conf.ts"] }),
          makeTaskInput({ id: "t-conf-rev", kind: "review", title: "Review conf", role: "reviewer-1", reviewedTaskId: "t-conf", isolation: "read-only", after: ["t-conf"], inScope: [], verifyCommands: [] }),
          makeTaskInput({ id: "t-keep-active", title: "Keep active", role: "engineer-2", isolation: "worktree", inScope: ["src/keep.ts"] }),
        ],
      },
      rigConf.captainRef,
    );
    const sConf = (await rigConf.engine.getRun(rigConf.runId))!;
    const confAtt = sConf.tasks["t-conf"]!.activeAttemptId!;
    const confWt = sConf.leases[confAtt]!.worktreePath!;
    await fs.writeFile(path.join(confWt, "src", "conf.ts"), "export const c = 'task';\n", "utf8");

    // Advance integration branch with a conflicting edit on src/conf.ts.
    const git = new GitExec();
    const intTmp = await fs.mkdtemp(path.join(os.tmpdir(), "dpo-ka-conf-"));
    tempDirs.push(intTmp);
    await git.run(rigConf.repoRoot, ["worktree", "add", intTmp, sConf.integrationBranch]);
    await fs.mkdir(path.join(intTmp, "src"), { recursive: true });
    await fs.writeFile(path.join(intTmp, "src", "conf.ts"), "export const c = 'integration';\n", "utf8");
    await git.run(intTmp, ["add", "-A"]);
    await git.run(intTmp, ["commit", "-m", "conflicting integration edit"]);
    await git.run(rigConf.repoRoot, ["worktree", "remove", "--force", intTmp]);

    const logBeforeConf = rigConf.driver.calls.length;
    const advSpyConf = vi.spyOn(rigConf.engine, "requestAdvance").mockImplementation(() => {});
    try {
      expect(
        parseData(
          await rigConf.router.callMemberTool(
            "member_task",
            { action: "done", runId: rigConf.runId, taskId: "t-conf", attemptId: confAtt, summary: "conf done" },
            sConf.members["engineer-1"]!.agentRef,
          ),
        ).ok,
      ).toBe(true);
    } finally {
      advSpyConf.mockRestore();
    }
    await rigConf.engine.advanceRun(rigConf.runId);
    const sConfRev = (await rigConf.engine.getRun(rigConf.runId))!;
    expect(
      parseData(
        await rigConf.router.callMemberTool(
          "member_verdict",
          {
            runId: rigConf.runId,
            taskId: "t-conf-rev",
            attemptId: sConfRev.tasks["t-conf-rev"]!.activeAttemptId!,
            verdict: "pass",
            summary: "conf reviewed",
          },
          sConfRev.members["reviewer-1"]!.agentRef,
        ),
      ).mergeEnqueued,
    ).toBe(true);
    await processMergeQueueForRun(rigConf.engine, rigConf.runId);
    await waitForRealIo(() => captainMessages(rigConf, logBeforeConf).length >= 1);
    const confMsgs = captainMessages(rigConf, logBeforeConf);
    expect(confMsgs.some((m) => m.method === "sendMessage" && m.text.includes("[merge_conflict]"))).toBe(true);
  });

  it("Stage 2.3b: advanceRun drains >=3 queued merge entries and wakes Captain on final merge with [all_tasks_terminal]", async () => {
    const rig = await createRig({ captainDebounceMs: 0, captainKeepaliveEndedMs: 0 });
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: rig.runId,
        tasks: [
          makeTaskInput({ id: "t-q1", title: "Queue 1", role: "engineer-1", isolation: "worktree", inScope: ["src/q1.ts"] }),
          makeTaskInput({ id: "t-q1-rev", kind: "review", title: "Review Q1", role: "reviewer-1", reviewedTaskId: "t-q1", isolation: "read-only", after: ["t-q1"], inScope: [], verifyCommands: [] }),
          makeTaskInput({ id: "t-q2", title: "Queue 2", role: "engineer-2", isolation: "worktree", inScope: ["src/q2.ts"] }),
          makeTaskInput({ id: "t-q2-rev", kind: "review", title: "Review Q2", role: "reviewer-1", reviewedTaskId: "t-q2", isolation: "read-only", after: ["t-q2"], inScope: [], verifyCommands: [] }),
          makeTaskInput({ id: "t-q3", title: "Queue 3", role: "engineer-3", isolation: "worktree", inScope: ["src/q3.ts"] }),
          makeTaskInput({ id: "t-q3-rev", kind: "review", title: "Review Q3", role: "reviewer-1", reviewedTaskId: "t-q3", isolation: "read-only", after: ["t-q3"], inScope: [], verifyCommands: [] }),
        ],
      },
      rig.captainRef,
    );

    const s0 = (await rig.engine.getRun(rig.runId))!;
    const advSpy = vi.spyOn(rig.engine, "requestAdvance").mockImplementation(() => {});
    try {
      for (const [taskId, role, file] of [
        ["t-q1", "engineer-1", "src/q1.ts"],
        ["t-q2", "engineer-2", "src/q2.ts"],
        ["t-q3", "engineer-3", "src/q3.ts"],
      ] as const) {
        const att = s0.tasks[taskId]!.activeAttemptId!;
        const wt = s0.leases[att]!.worktreePath!;
        await fs.writeFile(path.join(wt, file), `export const v = "${taskId}";\n`, "utf8");
        expect(
          parseData(
            await rig.router.callMemberTool(
              "member_task",
              { action: "done", runId: rig.runId, taskId, attemptId: att, summary: `${taskId} done` },
              s0.members[role]!.agentRef,
            ),
          ).ok,
        ).toBe(true);
      }
      for (const revId of ["t-q1-rev", "t-q2-rev", "t-q3-rev"] as const) {
        await dispatchReadyTasks(rig.engine, rig.runId);
        const sRev = (await rig.engine.getRun(rig.runId))!;
        const revAtt = sRev.tasks[revId]!.activeAttemptId!;
        expect(
          parseData(
            await rig.router.callMemberTool(
              "member_verdict",
              {
                runId: rig.runId,
                taskId: revId,
                attemptId: revAtt,
                verdict: "pass",
                summary: `${revId} ok`,
              },
              sRev.members["reviewer-1"]!.agentRef,
            ),
          ).mergeEnqueued,
        ).toBe(true);
      }
    } finally {
      advSpy.mockRestore();
    }

    const preDrain = (await rig.engine.getRun(rig.runId))!;
    expect(preDrain.mergeQueue).toHaveLength(3);
    expect(preDrain.mergeQueue.every((e) => e.status === "queued")).toBe(true);

    // Drain the 3 pre-merge task_completed notices so the 3 queued merges alone test
    // buffer-then-final-wake coalescing without hitting the piggyback buffer limit on item 4.
    await rig.engine.captainOutbox.flushCaptainOutbox(rig.runId, { forceDrainPiggyback: true });

    const logBeforeDrain = rig.driver.calls.length;
    await rig.engine.advanceRun(rig.runId);
    const postDrain = (await rig.engine.getRun(rig.runId))!;
    expect(postDrain.mergeQueue.every((e) => e.status === "merged")).toBe(true);

    await waitForRealIo(() => captainMessages(rig, logBeforeDrain).length >= 1);
    const drainMsgs = captainMessages(rig, logBeforeDrain);
    expect(drainMsgs, JSON.stringify(drainMsgs)).toHaveLength(1);
    if (drainMsgs[0]!.method === "sendMessage") {
      expect(drainMsgs[0]!.text).toContain('Task "t-q1" merged');
      expect(drainMsgs[0]!.text).toContain('Task "t-q2" merged');
      expect(drainMsgs[0]!.text).toContain('Task "t-q3" merged');
      expect(drainMsgs[0]!.text).toContain("[all_tasks_terminal]");
    }
  });

  it("Stage 2.4: idle member agent_closed downgrades to wakeRequired=false while active member agent_closed still wakes Captain", async () => {
    const rig = await createRig({ captainDebounceMs: 0, captainKeepaliveEndedMs: 0 });
    await addActiveTask(rig, "T-active-close");
    // Spawn engineer-2 through task dispatch, then cancel the task to leave it idle.
    const addIdle = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId: rig.runId,
          tasks: [
            makeTaskInput({
              id: "t-idle-spawn",
              kind: "research",
              title: "Idle member warmup",
              role: "engineer-2",
              isolation: "read-only",
              inScope: [],
              verifyCommands: [],
            }),
          ],
        },
        rig.captainRef,
      ),
    );
    expect(addIdle.ok).toBe(true);
    const cancelIdle = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        { action: "cancel", runId: rig.runId, taskId: "t-idle-spawn", reason: "leave member idle" },
        rig.captainRef,
      ),
    );
    expect(cancelIdle.ok).toBe(true);

    const s0 = (await rig.engine.getRun(rig.runId))!;
    const activeRef = s0.members["engineer-1"]!.agentRef;
    const idleRef = s0.members["engineer-2"]!.agentRef;
    expect(s0.members["engineer-2"]!.activeAttemptId).toBeNull();

    // 1. Idle member closes -> logged & buffered (wakeRequired=false), NO Captain wake.
    const logBeforeIdleClose = rig.driver.calls.length;
    await rig.engine.handleHostEvent({ type: "agent_closed", agentRef: idleRef, at: Date.now() });
    await waitForRealIo(() => false, 30);
    expect(captainMessages(rig, logBeforeIdleClose)).toHaveLength(0);
    const idleOutbox = (await rig.engine.getRun(rig.runId))!.captainOutbox.find(
      (i) => i.status === "pending" && i.kind === "agent_closed" && i.text.includes("engineer-2"),
    );
    expect(idleOutbox).toBeDefined();
    expect(idleOutbox?.wakeRequired).toBe(false);
    const commLog = await rig.store.readCommLog(rig.runId);
    expect(commLog.some((e) => e.text.includes('Role "engineer-2" closed unexpectedly'))).toBe(true);

    // 2. Active member closes -> wakes Captain immediately (wakeRequired=true).
    const logBeforeActiveClose = rig.driver.calls.length;
    await rig.engine.handleHostEvent({ type: "agent_closed", agentRef: activeRef, at: Date.now() + 1 });
    await waitForRealIo(() => captainMessages(rig, logBeforeActiveClose).length >= 1);
    const activeMsgs = captainMessages(rig, logBeforeActiveClose);
    expect(activeMsgs).toHaveLength(1);
    if (activeMsgs[0]!.method === "sendMessage") {
      expect(activeMsgs[0]!.text).toContain('Role "engineer-1" closed unexpectedly');
    }
  });

  it("Stage 2.5: resume via orch_run and HTTP IPC synchronously drops stale pending cold_boot_paused / run_paused notices", async () => {
    const rig = await createRig({ useFakeTimers: true, captainKeepaliveEndedMs: 0 });
    const ipc = new HttpIpcServer(rig.engine);
    const handle = await ipc.start({ host: "127.0.0.1", port: 0 });
    try {
      await addActiveTask(rig, "T-resume-prune");

      // Case A: Captain orch_run(resume) drops ONLY pending cold_boot_paused & run_paused notices,
      // preserving unrelated pending wake notices (e.g. blocker).
      const pausedA = await rig.engine.pauseRun(rig.runId, "pause_for_prune_a", { notifyCaptain: false });
      expect(pausedA.ok).toBe(true);
      await rig.store.withRunLock(rig.runId, async () => {
        const cur = (await rig.store.loadSnapshot(rig.runId))!;
        const e1 = enqueueCaptainOutbox(cur, { source: "kernel_event", kind: "cold_boot_paused", fromRole: "kernel", text: "[cold_boot_paused] stale A", wakeRequired: true }, Date.now());
        const e2 = enqueueCaptainOutbox(e1.state, { source: "kernel_event", kind: "run_paused", fromRole: "kernel", text: "[run_paused] stale A", wakeRequired: true }, Date.now() + 1);
        const e3 = enqueueCaptainOutbox(e2.state, { source: "member_report", kind: "blocker", fromRole: "engineer-1", text: "[blocker] keep A", wakeRequired: true }, Date.now() + 2);
        await rig.engine.persistAndEmit(e3.state, []);
      });

      const sendSpy = vi.spyOn(rig.driver, "sendMessage");
      const resumeA = parseData(
        await rig.router.callCaptainTool("orch_run", { action: "resume", runId: rig.runId }, rig.captainRef),
      );
      expect(resumeA.ok).toBe(true);
      const afterA = (await rig.engine.getRun(rig.runId))!;
      const staleA = afterA.captainOutbox.filter((i) => i.kind === "cold_boot_paused" || i.kind === "run_paused");
      expect(staleA).toHaveLength(2);
      expect(staleA.every((i) => i.status === "dropped" && i.dropReason === "superseded_by_run_active")).toBe(true);
      const keepA = afterA.captainOutbox.find((i) => i.kind === "blocker" && i.text.includes("keep A"));
      expect(keepA?.status).toBe("pending");
      expect(keepA?.wakeRequired).toBe(true);
      const snapA = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
      expect(snapA.hasPendingAny).toBe(true);
      expect(snapA.hasPendingWake).toBe(true);
      await rig.engine.captainOutbox.flushCaptainOutbox(rig.runId);
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy.mock.calls[0]![1]).toContain("[blocker] keep A");
      expect(sendSpy.mock.calls[0]![1]).not.toContain("stale A");
      sendSpy.mockClear();

      // Case B: HTTP IPC POST /runs/:runId/resume also drops ONLY pending cold_boot_paused & run_paused notices,
      // preserving unrelated pending wake notices (e.g. blocker).
      const pausedB = await rig.engine.pauseRun(rig.runId, "pause_for_prune_b", { notifyCaptain: false });
      expect(pausedB.ok).toBe(true);
      await rig.store.withRunLock(rig.runId, async () => {
        const cur = (await rig.store.loadSnapshot(rig.runId))!;
        const e1 = enqueueCaptainOutbox(cur, { source: "kernel_event", kind: "cold_boot_paused", fromRole: "kernel", text: "[cold_boot_paused] stale B", wakeRequired: true }, Date.now());
        const e2 = enqueueCaptainOutbox(e1.state, { source: "kernel_event", kind: "run_paused", fromRole: "kernel", text: "[run_paused] stale B", wakeRequired: true }, Date.now() + 1);
        const e3 = enqueueCaptainOutbox(e2.state, { source: "member_report", kind: "blocker", fromRole: "engineer-1", text: "[blocker] keep B", wakeRequired: true }, Date.now() + 2);
        await rig.engine.persistAndEmit(e3.state, []);
      });

      const httpResp = await fetch(`${handle.url}/runs/${rig.runId}/resume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(httpResp.status).toBe(200);
      const afterB = (await rig.engine.getRun(rig.runId))!;
      const staleB = afterB.captainOutbox.filter((i) => i.text.includes("stale B"));
      expect(staleB).toHaveLength(2);
      expect(staleB.every((i) => i.status === "dropped" && i.dropReason === "superseded_by_run_active")).toBe(true);
      const keepB = afterB.captainOutbox.find((i) => i.kind === "blocker" && i.text.includes("keep B"));
      expect(keepB?.status).toBe("pending");
      expect(keepB?.wakeRequired).toBe(true);
      const snapB = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
      expect(snapB.hasPendingAny).toBe(true);
      expect(snapB.hasPendingWake).toBe(true);
      await rig.engine.captainOutbox.flushCaptainOutbox(rig.runId);
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy.mock.calls[0]![1]).toContain("[blocker] keep B");
      expect(sendSpy.mock.calls[0]![1]).not.toContain("stale B");
    } finally {
      await handle.close();
    }
  });

  it("S2-A: updateKeepaliveIntervals hot-updates existing timers, disables keepalive at <=0, and re-arms when re-enabled", async () => {
    const rig = await createRig({ useFakeTimers: true });
    await addActiveTask(rig);
    const anchorAt = Date.now();
    rig.engine.captainOutbox.onCaptainTurnStarted(rig.runId, anchorAt);
    await rig.engine.handleHostEvent({
      type: "turn_finished",
      agentRef: rig.captainRef,
      at: anchorAt,
    });
    const before = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(before.keepaliveTimerActive).toBe(true);
    expect(before.keepaliveDueAt).toBe(anchorAt + 210_000);

    rig.engine.captainOutbox.updateKeepaliveIntervals({
      keepaliveStartedMs: 60_000,
      keepaliveEndedMs: 45_000,
    });
    expect(rig.engine.captainOutbox.keepaliveStartedMs).toBe(60_000);
    expect(rig.engine.captainOutbox.keepaliveEndedMs).toBe(45_000);
    const afterUpdate = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(afterUpdate.keepaliveTimerActive).toBe(true);
    expect(afterUpdate.keepaliveDueAt).toBe(anchorAt + 60_000);

    const logStart = rig.driver.calls.length;
    await vi.advanceTimersByTimeAsync(59_999);
    expect(captainMessages(rig, logStart)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await waitForRealIo(() => captainMessages(rig, logStart).length >= 1);
    const updatedMsgs = captainMessages(rig, logStart);
    expect(updatedMsgs).toHaveLength(1);
    if (updatedMsgs[0]!.method === "sendMessage") {
      expect(updatedMsgs[0]!.text).toContain('kind="keepalive"');
    }

    // Disabling (<=0) cancels the existing keepalive timer immediately.
    rig.engine.captainOutbox.updateKeepaliveIntervals({
      keepaliveStartedMs: 0,
      keepaliveEndedMs: 0,
    });
    expect(rig.engine.captainOutbox.keepaliveStartedMs).toBe(0);
    expect(rig.engine.captainOutbox.keepaliveEndedMs).toBe(0);
    const disabled = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(disabled.keepaliveTimerActive).toBe(false);
    expect(disabled.keepaliveDueAt).toBeNull();
    const logDisabled = rig.driver.calls.length;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(captainMessages(rig, logDisabled)).toHaveLength(0);

    // Re-enabling hot-updates the same run's timer without recreating the engine.
    rig.engine.captainOutbox.updateKeepaliveIntervals({
      keepaliveStartedMs: 30_000,
      keepaliveEndedMs: 30_000,
    });
    const reenabled = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(reenabled.keepaliveTimerActive).toBe(true);
    expect(reenabled.keepaliveDueAt).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await waitForRealIo(() => captainMessages(rig, logDisabled).length >= 1);
  });

  it("S2-A: start applies resolveMcpHostSettings before outbox start and applyRuntimeSettings hot-updates maxBytes and keepalive intervals", async () => {
    const rig = await createRig({
      useFakeTimers: true,
      getMcpSettings: () => ({
        mcpAdvertiseHost: "127.0.0.1",
        mcpPort: 18787,
        sharedNoteMaxBytes: 65_536,
        captainKeepaliveIntervalSec: 60,
      }),
    });
    expect(rig.engine.getSharedNoteMaxBytes()).toBe(65_536);
    expect(rig.engine.captainOutbox.keepaliveStartedMs).toBe(60_000);
    expect(rig.engine.captainOutbox.keepaliveEndedMs).toBe(60_000);

    await addActiveTask(rig);
    const anchorAt = Date.now();
    rig.engine.captainOutbox.onCaptainTurnStarted(rig.runId, anchorAt);
    await rig.engine.handleHostEvent({
      type: "turn_finished",
      agentRef: rig.captainRef,
      at: anchorAt,
    });
    const before = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(before.keepaliveTimerActive).toBe(true);
    expect(before.keepaliveDueAt).toBe(anchorAt + 60_000);

    rig.engine.applyRuntimeSettings({
      ...DEFAULT_MCP_HOST_SETTINGS,
      sharedNoteMaxBytes: 40_000,
      captainKeepaliveIntervalSec: 0,
    });
    expect(rig.engine.getSharedNoteMaxBytes()).toBe(40_000);
    expect(rig.engine.captainOutbox.keepaliveStartedMs).toBe(0);
    expect(rig.engine.captainOutbox.keepaliveEndedMs).toBe(0);
    const disabled = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(disabled.keepaliveTimerActive).toBe(false);
    expect(disabled.keepaliveDueAt).toBeNull();

    rig.engine.applyRuntimeSettings({
      ...DEFAULT_MCP_HOST_SETTINGS,
      sharedNoteMaxBytes: 50_000,
      captainKeepaliveIntervalSec: 120,
    });
    expect(rig.engine.getSharedNoteMaxBytes()).toBe(50_000);
    expect(rig.engine.captainOutbox.keepaliveStartedMs).toBe(120_000);
    expect(rig.engine.captainOutbox.keepaliveEndedMs).toBe(120_000);
    const rearmed = rig.engine.captainOutbox.getRunTimingSnapshot(rig.runId)!;
    expect(rearmed.keepaliveTimerActive).toBe(true);
    expect(rearmed.keepaliveDueAt).toBe(anchorAt + 120_000);
  });

  it("S2-A: cold_boot_paused is not a paused-transition wake notice; resumeCaptainWake on paused returns flushed:false while run_paused still flushes", async () => {
    const rig = await createRig({ useFakeTimers: true, captainKeepaliveEndedMs: 0 });
    await addActiveTask(rig, "T-paused-transition");
    const paused = await rig.engine.pauseRun(rig.runId, "pause_for_s2a", {
      notifyCaptain: false,
    });
    expect(paused.ok).toBe(true);

    await rig.store.withRunLock(rig.runId, async () => {
      const cur = (await rig.store.loadSnapshot(rig.runId))!;
      const cold = enqueueCaptainOutbox(
        cur,
        {
          source: "kernel_event",
          kind: "cold_boot_paused",
          fromRole: "kernel",
          text: "[cold_boot_paused] must not wake",
          wakeRequired: true,
        },
        Date.now(),
      );
      if (cold.enqueued) await rig.engine.persistAndEmit(cold.state, []);
    });

    const sendSpy = vi.spyOn(rig.driver, "sendMessage");
    expect(await rig.engine.captainOutbox.flushCaptainOutbox(rig.runId)).toBe(false);
    expect(sendSpy).not.toHaveBeenCalled();

    const resumed = await rig.engine.resumeCaptainWake(rig.runId, "still_paused");
    expect(resumed.ok).toBe(true);
    expect(resumed.flushed).toBe(false);
    expect(resumed.state?.status).toBe("paused");
    expect(resumed.state?.captainWakePaused).toBe(false);
    expect(sendSpy).not.toHaveBeenCalled();

    await rig.store.withRunLock(rig.runId, async () => {
      const cur = (await rig.store.loadSnapshot(rig.runId))!;
      const runPaused = enqueueCaptainOutbox(
        cur,
        {
          source: "kernel_event",
          kind: "run_paused",
          fromRole: "kernel",
          text: "[run_paused] budget pause wake",
          wakeRequired: true,
        },
        Date.now() + 1,
      );
      if (runPaused.enqueued) {
        await rig.engine.persistAndEmit(runPaused.state, []);
      }
    });

    expect(await rig.engine.captainOutbox.flushCaptainOutbox(rig.runId)).toBe(true);
    await waitForRealIo(() => sendSpy.mock.calls.length >= 1);
    const sentTexts = sendSpy.mock.calls.map((call) => String(call[1]));
    expect(sentTexts.some((text) => text.includes("[run_paused]"))).toBe(true);
    expect(sentTexts.some((text) => text.includes("[cold_boot_paused]"))).toBe(false);
  });
});
