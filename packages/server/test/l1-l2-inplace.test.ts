import { execFile as execFileCb } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FsStore,
  addTasksToRun,
  issueLease,
  type Logger,
} from "@baton/core";
import {
  GitExec,
  KernelVerifier,
  MergeQueue,
  WorktreeManager,
  matchesSecretGlob,
} from "@baton/isolation";
import type { AgentRef } from "@baton/protocol";
import {
  MockHostDriver,
  OrchestratorEngine,
  routeCaptainTool,
  routeMemberTool,
} from "@baton/server";
import { remediateCaptainError } from "../src/error-remediation.js";
import {
  HOT_DIRTY_FILE_WINDOW_MS,
  collectHotDirtyFiles,
  collectOtherActiveSharedSoftScopes,
  evaluateSharedSoftDispatchGate,
  verifyAndCompleteTask,
} from "../src/engine-dispatch.js";
import { makeTopology as makeBaseTopology } from "../../core/test/fixtures.js";

const execFile = promisify(execFileCb);

const CAPTAIN_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-w1b",
  agentId: "captain-w1b",
};

function makeTopology() {
  return makeBaseTopology();
}

async function createTempRepo(): Promise<string> {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "baton-w1b-"));
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
  await execFile("git", ["init", "-b", "main"], { cwd: repoRoot, env });
  await execFile("git", ["config", "user.email", "test@baton.local"], { cwd: repoRoot, env });
  await execFile("git", ["config", "user.name", "Baton Test"], { cwd: repoRoot, env });
  await fs.mkdir(path.join(repoRoot, "src", "api"), { recursive: true });
  await fs.mkdir(path.join(repoRoot, "src", "ui"), { recursive: true });
  await fs.writeFile(path.join(repoRoot, "src", "a.ts"), "export const a = 0;\n", "utf8");
  await fs.writeFile(path.join(repoRoot, "src", "b.ts"), "export const b = 0;\n", "utf8");
  await fs.writeFile(path.join(repoRoot, "src", "c.ts"), "export const c = 0;\n", "utf8");
  await fs.writeFile(path.join(repoRoot, "src", "d.ts"), "export const d = 0;\n", "utf8");
  await execFile("git", ["add", "-A"], { cwd: repoRoot, env });
  await execFile("git", ["commit", "-m", "init"], { cwd: repoRoot, env });
  return repoRoot;
}

async function gitBranchExists(repoRoot: string, branch: string): Promise<boolean> {
  try {
    await execFile("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
      cwd: repoRoot,
    });
    return true;
  } catch {
    return false;
  }
}

interface LogRecord {
  level: string;
  scope: string;
  event: string;
  message: string;
  meta?: Record<string, unknown>;
}

function makeRecordingLogger(): { logger: Logger; records: LogRecord[] } {
  const records: LogRecord[] = [];
  const push = (level: string) => (scope: string, event: string, message: string, meta?: Record<string, unknown>) => {
    records.push({ level, scope, event, message, meta });
  };
  const logger: Logger = {
    debug: push("debug"),
    info: push("info"),
    warn: push("warn"),
    error: push("error"),
  };
  return { logger, records };
}

describe("Wave 1B: L1/L2 in-place dispatch scope locks, VerifyMutex, hot dirty files, and permissions", () => {
  const tempDirs: string[] = [];
  const engines: OrchestratorEngine[] = [];

  afterEach(async () => {
    while (engines.length > 0) {
      const eng = engines.pop()!;
      await eng.stop().catch(() => undefined);
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function setup(mode: "delegation" | "team" = "team", clockValue = 1_760_000_000_000) {
    const repoRoot = await createTempRepo();
    tempDirs.push(repoRoot);
    let nowMs = clockValue;
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver();
    const rec = makeRecordingLogger();
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      sweepIntervalMs: 0,
      now: () => nowMs,
      loadTeams: async () => ({ "default-dev": makeTopology() }),
      logger: rec.logger,
    });
    engines.push(engine);

    const run = await engine.createRun({
      runId: `run-w1b-${mode}-${Math.random().toString(36).slice(2, 8)}`,
      repoRoot,
      teamName: "default-dev",
      mode,
      gate: "auto",
      captainRef: CAPTAIN_REF,
    });
    if (mode === "team") {
      await routeCaptainTool(
        engine,
        "orch_run",
        { action: "brief", runId: run.runId, title: run.runId, goal: "wave 1b", acceptance: ["ok"] },
        CAPTAIN_REF,
      );
      await routeCaptainTool(
        engine,
        "orch_run",
        { action: "kickoff", runId: run.runId },
        CAPTAIN_REF,
      );
    }
    return {
      repoRoot,
      store,
      git,
      worktrees,
      verifier,
      driver,
      engine,
      runId: run.runId,
      logs: rec.records,
      setNow: (ms: number) => {
        nowMs = ms;
      },
    };
  }

  it("defers overlapping, full-repo, and 4th concurrent shared-soft writers with dispatch_deferred_scope_lock and wakes them on release", async () => {
    const rig = await setup("team");
    expect(await gitBranchExists(rig.repoRoot, `orch/${rig.runId}/main`)).toBe(false);

    // Add 4 disjoint tasks (maxConcurrentWriters=3) + 1 overlapping task + 1 full-repo lock task.
    const addRes = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "add",
        runId: rig.runId,
        tasks: [
          {
            id: "T1",
            grade: "light",
            kind: "implementation",
            title: "Slice A",
            objective: "Edit src/a.ts",
            role: "engineer-1",
            inScope: ["src/a.ts"],
            acceptance: ["ok"],
            verifyCommands: [],
          },
          {
            id: "T2",
            grade: "light",
            kind: "implementation",
            title: "Slice B",
            objective: "Edit src/b.ts",
            role: "engineer-2",
            inScope: ["src/b.ts"],
            acceptance: ["ok"],
            verifyCommands: [],
          },
          {
            id: "T3",
            grade: "light",
            kind: "implementation",
            title: "Slice C",
            objective: "Edit src/c.ts",
            role: "engineer-3",
            inScope: ["src/c.ts"],
            acceptance: ["ok"],
            verifyCommands: [],
          },
          {
            id: "T4",
            grade: "light",
            kind: "implementation",
            title: "Slice D (4th writer)",
            objective: "Edit src/d.ts",
            role: "engineer-4",
            inScope: ["src/d.ts"],
            acceptance: ["ok"],
            verifyCommands: [],
          },
        ],
      },
      CAPTAIN_REF,
    );
    expect(addRes.isError).toBeFalsy();

    const snap1 = (await rig.store.loadSnapshot(rig.runId))!;
    // First 3 disjoint writers dispatch in shared-soft; 4th stays queued in todo.
    expect(snap1.tasks["T1"]?.isolation).toBe("shared-soft");
    expect(snap1.tasks["T2"]?.isolation).toBe("shared-soft");
    expect(snap1.tasks["T3"]?.isolation).toBe("shared-soft");
    expect(snap1.tasks["T1"]?.activeAttemptId).toBeTruthy();
    expect(snap1.tasks["T2"]?.activeAttemptId).toBeTruthy();
    expect(snap1.tasks["T3"]?.activeAttemptId).toBeTruthy();
    expect(snap1.tasks["T4"]?.status).toBe("todo");
    expect(snap1.tasks["T4"]?.isolation).toBe("shared-soft");
    expect(snap1.tasks["T4"]?.activeAttemptId).toBeNull();
    expect(await gitBranchExists(rig.repoRoot, `orch/${rig.runId}/main`)).toBe(false);

    expect(
      rig.logs.some(
        (l) =>
          l.event === "dispatch_deferred_scope_lock" &&
          l.meta?.taskId === "T4" &&
          (l.meta?.details as { reason?: string })?.reason === "max_concurrent_writers",
      ),
    ).toBe(true);

    // Complete T1 -> advanceRun automatically wakes T4 in shared-soft!
    const t1Att = snap1.tasks["T1"]!.activeAttemptId!;
    const t1Ref = snap1.members["engineer-1"]!.agentRef;
    const done = await routeMemberTool(
      rig.engine,
      "member_task",
      { action: "done", runId: rig.runId, taskId: "T1", attemptId: t1Att, summary: "T1 done" },
      t1Ref,
    );
    expect(done.isError).toBeFalsy();
    await rig.engine.advanceRun(rig.runId);

    const snap2 = (await rig.store.loadSnapshot(rig.runId))!;
    expect(snap2.tasks["T4"]?.isolation).toBe("shared-soft");
    expect(snap2.tasks["T4"]?.activeAttemptId).toBeTruthy();
  });

  it("enforces scope_overlap, full_repo_lock, and non-terminal lease statuses in evaluateSharedSoftDispatchGate", async () => {
    const rig = await setup("team");
    const snap = (await rig.store.loadSnapshot(rig.runId))!;
    const added = addTasksToRun(
      snap,
      [
        {
          id: "A",
          grade: "light",
          kind: "implementation",
          title: "API dir",
          objective: "edit api",
          role: "engineer-1",
          inScope: ["src/api/**"],
          outOfScope: [],
          acceptance: ["ok"],
          verifyCommands: [],
        },
        {
          id: "B",
          grade: "light",
          kind: "implementation",
          title: "API users",
          objective: "edit users",
          role: "engineer-2",
          inScope: ["src/api/users.ts"],
          outOfScope: [],
          acceptance: ["ok"],
          verifyCommands: [],
        },
        {
          id: "FULL",
          grade: "light",
          kind: "implementation",
          title: "Whole repo",
          objective: "edit all",
          role: "engineer-3",
          inScope: ["**"],
          outOfScope: [],
          acceptance: ["ok"],
          verifyCommands: [],
        },
      ],
      rig.engine.now(),
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const issued = issueLease(
      added.value.state,
      {
        taskId: "A",
        role: "engineer-1",
        agentRef: { hostId: "local", workspaceId: "ws-w1b", agentId: "e1" },
        baseCommit: null,
        worktreePath: rig.repoRoot,
        branchName: null,
      },
      rig.engine.now(),
    );
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;

    for (const status of [
      "active",
      "waiting_dependency",
      "stalled",
      "interrupted",
      "host_offline",
    ] as const) {
      const stateWithStatus = {
        ...issued.value.state,
        leases: {
          ...issued.value.state.leases,
          [issued.value.lease.attemptId]: {
            ...issued.value.lease,
            status,
          },
        },
      };
      const overlap = evaluateSharedSoftDispatchGate(stateWithStatus, stateWithStatus.tasks["B"]!, 3);
      expect(overlap).toMatchObject({ allowed: false, reason: "scope_overlap" });

      const fullRepo = evaluateSharedSoftDispatchGate(stateWithStatus, stateWithStatus.tasks["FULL"]!, 3);
      expect(fullRepo).toMatchObject({ allowed: false, reason: "full_repo_lock" });
    }
  });

  it("serializes same-repo withRepoVerifyMutex calls (even on errors) while allowing different repos in parallel", async () => {
    const rig = await setup("team");
    const events: string[] = [];

    const p1 = rig.engine.withRepoVerifyMutex(rig.repoRoot, async () => {
      events.push("a:start");
      await new Promise((r) => setTimeout(r, 35));
      events.push("a:throw");
      throw new Error("boom");
    }).catch(() => "caught");

    // Trailing slash normalizes to the same repoRoot key.
    const p2 = rig.engine.withRepoVerifyMutex(`${rig.repoRoot}${path.sep}`, async () => {
      events.push("b:start");
      await new Promise((r) => setTimeout(r, 10));
      events.push("b:end");
      return "ok";
    });

    const pOther = rig.engine.withRepoVerifyMutex(path.join(rig.repoRoot, "other-repo"), async () => {
      events.push("other:start");
      return "other";
    });

    const [r1, r2, rOther] = await Promise.all([p1, p2, pOther]);
    expect(r1).toBe("caught");
    expect(r2).toBe("ok");
    expect(rOther).toBe("other");
    // Same repo: b strictly starts after a finishes (even though a threw).
    expect(events.indexOf("b:start")).toBeGreaterThan(events.indexOf("a:throw"));
    // Different repo runs without waiting for a to finish.
    expect(events.indexOf("other:start")).toBeLessThan(events.indexOf("a:throw"));
  });

  it("wraps shared-soft verifyAndCompleteTask in VerifyMutex and filters concurrent sibling scopes via otherActiveScopes", async () => {
    const rig = await setup("team");
    const addRes = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "add",
        runId: rig.runId,
        tasks: [
          {
            id: "SA",
            grade: "light",
            kind: "implementation",
            title: "Task A",
            objective: "Write src/a.ts",
            role: "engineer-1",
            inScope: ["src/a.ts"],
            acceptance: ["ok"],
            verifyCommands: [],
          },
          {
            id: "SB",
            grade: "light",
            kind: "implementation",
            title: "Task B",
            objective: "Write src/b.ts",
            role: "engineer-2",
            inScope: ["src/b.ts"],
            acceptance: ["ok"],
            verifyCommands: [],
          },
        ],
      },
      CAPTAIN_REF,
    );
    expect(addRes.isError).toBeFalsy();

    const snap = (await rig.store.loadSnapshot(rig.runId))!;
    const attA = snap.tasks["SA"]!.activeAttemptId!;

    // Both SA and SB write their own files concurrently in the shared workspace.
    await fs.writeFile(path.join(rig.repoRoot, "src", "a.ts"), "export const a = 1;\n", "utf8");
    await fs.writeFile(path.join(rig.repoRoot, "src", "b.ts"), "export const b = 2;\n", "utf8");

    const mutexSpy = vi.spyOn(rig.engine, "withRepoVerifyMutex");
    const scopes = await collectOtherActiveSharedSoftScopes(rig.engine, rig.repoRoot, "SA", attA, snap);
    expect(scopes).toEqual(["src/b.ts"]);

    const completed = await verifyAndCompleteTask(rig.engine, {
      runId: rig.runId,
      taskId: "SA",
      attemptId: attA,
      summary: "SA done",
    });
    expect(mutexSpy).toHaveBeenCalledTimes(1);
    expect(completed.ok).toBe(true);
    if (!completed.ok) return;
    expect(completed.enqueuedMerge).toBe(false);
    expect(completed.evidence?.kind).toBe("git-diff");
    if (completed.evidence?.kind === "git-diff") {
      expect(completed.evidence.actualChangedPaths).toEqual(["src/a.ts"]);
      expect(completed.evidence.outOfScopeViolations).toEqual([]);
      expect(completed.evidence.otherLeaseFilteredPaths).toEqual(["src/b.ts"]);
    }
  });

  it("collects hot dirty files modified within 60s (capped at 10) and injects them into the member wake prompt", async () => {
    const baseNow = 1_760_000_000_000;
    const rig = await setup("team", baseNow);
    const baselineDirty: Record<string, string> = {};

    // 12 hot in-scope files (should cap at 10, newest first)
    for (let i = 0; i < 12; i += 1) {
      const rel = `src/api/f${String(i).padStart(2, "0")}.ts`;
      const abs = path.join(rig.repoRoot, rel);
      await fs.writeFile(abs, `export const v = ${i};\n`, "utf8");
      const mtimeSec = (baseNow - (12 - i) * 1_000) / 1_000;
      await fs.utimes(abs, mtimeSec, mtimeSec);
      baselineDirty[rel] = `fp-${i}`;
    }

    // 1 cold in-scope file (> 60s)
    const coldRel = "src/api/cold.ts";
    const coldAbs = path.join(rig.repoRoot, coldRel);
    await fs.writeFile(coldAbs, "export const cold = 1;\n", "utf8");
    const coldSec = (baseNow - HOT_DIRTY_FILE_WINDOW_MS - 5_000) / 1_000;
    await fs.utimes(coldAbs, coldSec, coldSec);
    baselineDirty[coldRel] = "fp-cold";

    // 1 hot out-of-scope file
    const outsideRel = "src/ui/other.ts";
    const outsideAbs = path.join(rig.repoRoot, outsideRel);
    await fs.writeFile(outsideAbs, "export const other = 1;\n", "utf8");
    const outsideSec = (baseNow - 2_000) / 1_000;
    await fs.utimes(outsideAbs, outsideSec, outsideSec);
    baselineDirty[outsideRel] = "fp-outside";

    const hot = await collectHotDirtyFiles({
      worktreePath: rig.repoRoot,
      inScope: ["src/api/**"],
      baselineDirty,
      now: baseNow,
    });
    expect(hot).toHaveLength(10);
    expect(hot[0]).toBe("src/api/f11.ts");
    expect(hot).not.toContain(coldRel);
    expect(hot).not.toContain(outsideRel);

    // End-to-end wake prompt injection through orch_tasks(add) -> dispatchReadyTasks.
    const spawnSpy = vi.spyOn(rig.driver, "spawnAgent");
    const addRes = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "add",
        runId: rig.runId,
        tasks: [
          {
            id: "HOT1",
            grade: "light",
            kind: "implementation",
            title: "Edit hot API",
            objective: "Update f11.ts",
            role: "engineer-1",
            inScope: ["src/api/**"],
            acceptance: ["ok"],
            verifyCommands: [],
          },
        ],
      },
      CAPTAIN_REF,
    );
    expect(addRes.isError).toBeFalsy();
    expect(spawnSpy).toHaveBeenCalled();
    const initialPrompt = spawnSpy.mock.calls[0]![0].initialPrompt;
    expect(initialPrompt).toContain("src/api/f11.ts");
    expect(initialPrompt).toContain("60s");
    expect(initialPrompt).toContain("git checkout --");
  });

  it("enables SharedNotes in L1, skips integration branch creation in L1/L2, forbids orch_merge in L2, and updates error-remediation copy", async () => {
    const l1 = await setup("delegation");
    expect(await gitBranchExists(l1.repoRoot, `orch/${l1.runId}/main`)).toBe(false);

    const writeNote = await routeCaptainTool(
      l1.engine,
      "orch_note",
      { action: "write", runId: l1.runId, key: "plan", title: "Plan", body: "L1 note works" },
      CAPTAIN_REF,
    );
    expect(writeNote.isError).toBeFalsy();
    const readNote = await routeCaptainTool(
      l1.engine,
      "orch_note",
      { action: "read", runId: l1.runId, key: "plan" },
      CAPTAIN_REF,
    );
    expect(readNote.isError).toBeFalsy();
    expect((readNote.data as { body: string }).body).toBe("L1 note works");

    const l2 = await setup("team");
    expect(await gitBranchExists(l2.repoRoot, `orch/${l2.runId}/main`)).toBe(false);
    for (const action of [
      { action: "enqueue", runId: l2.runId, taskId: "x" },
      { action: "deliver", runId: l2.runId },
      { action: "retry", runId: l2.runId, entryId: "mq-1" },
      { action: "resolve", runId: l2.runId, entryId: "mq-1", resolution: "abort" },
    ] as const) {
      const res = await routeCaptainTool(l2.engine, "orch_merge", action, CAPTAIN_REF);
      expect(res.isError).toBe(true);
      expect(res.data).toMatchObject({
        code: "ERR_TIER_LIMIT",
        details: { feature: "mergeQueue", mode: "team", tier: "L2" },
      });
      expect(res.data).not.toHaveProperty("details.recommendedMode");
      expect((res.data as { nextSteps?: string[] }).nextSteps?.some((step) => step.includes("create a new Run"))).toBe(true);
      expect((res.data as { nextSteps?: string[] }).nextSteps?.some((step) => step.includes("set_mode") || step.includes("promote"))).toBe(false);
    }

    const l1Rem = remediateCaptainError(
      await l1.engine.getRun(l1.runId),
      "orch_tasks",
      "add",
      { code: "ERR_TIER_LIMIT", message: "blocked", details: { mode: "delegation", tier: "L1" } },
    );
    expect(l1Rem.hint).toContain("launch-locked");
    expect(l1Rem.nextSteps.some((step) => step.includes("create a new Run"))).toBe(true);
    expect(l1Rem.nextSteps.some((step) => step.includes("set_mode") || step.includes("promote"))).toBe(false);

    const l2Rem = remediateCaptainError(
      await l2.engine.getRun(l2.runId),
      "orch_merge",
      "enqueue",
      { code: "ERR_TIER_LIMIT", message: "blocked", details: { mode: "team", tier: "L2" } },
    );
    expect(l2Rem.hint).toContain("launch-locked");
    expect(l2Rem.nextSteps.some((step) => step.includes("create a new Run"))).toBe(true);
    expect(l2Rem.nextSteps.some((step) => step.includes("set_mode") || step.includes("promote"))).toBe(false);
  });

  it("W1-B1: propagates post-completion dirty fingerprints so all concurrent shared-soft writers and L2 review verdict pass while tampering still fails", async () => {
    const { engine, repoRoot, runId } = await setup("team");
    await fs.writeFile(path.join(repoRoot, "src/a.ts"), "export const a = 0;\n", "utf8");
    await fs.writeFile(path.join(repoRoot, "src/b.ts"), "export const b = 0;\n", "utf8");
    await fs.writeFile(path.join(repoRoot, "src/c.ts"), "export const c = 0;\n", "utf8");

    const wtMgr = engine.worktreesFor(repoRoot);
    const baseState = (await engine.getRun(runId))!;
    const added = addTasksToRun(
      baseState,
      [
        {
          id: "SA",
          grade: "contract",
          kind: "implementation",
          title: "Write A",
          objective: "write src/a.ts",
          role: "engineer-1",
          reviewQuorum: 1,
          after: [],
          inScope: ["src/a.ts"],
          outOfScope: ["src/b.ts"],
          acceptance: ["a updated"],
          verifyCommands: ["true"],
          isolation: "shared-soft",
        },
        {
          id: "SB",
          grade: "contract",
          kind: "implementation",
          title: "Write B",
          objective: "write src/b.ts",
          role: "engineer-2",
          after: [],
          inScope: ["src/b.ts"],
          outOfScope: ["src/a.ts"],
          acceptance: ["b updated"],
          verifyCommands: ["true"],
          isolation: "shared-soft",
        },
        {
          id: "SC",
          grade: "contract",
          kind: "implementation",
          title: "Write C",
          objective: "write src/c.ts",
          role: "engineer-3",
          after: [],
          inScope: ["src/c.ts"],
          outOfScope: [],
          acceptance: ["c updated"],
          verifyCommands: ["true"],
          isolation: "shared-soft",
        },
        {
          id: "REV-A",
          grade: "contract",
          kind: "review",
          title: "Review SA",
          objective: "review SA",
          role: "reviewer",
          after: ["SA"],
          reviewedTaskId: "SA",
          inScope: [],
          outOfScope: [],
          acceptance: ["reviewed"],
          verifyCommands: [],
          isolation: "read-only",
        },
      ],
      engine.now(),
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    let state = added.value.state;
    const refs = {
      SA: { hostId: "local", workspaceId: "ws-w1b", agentId: "eng-1" },
      SB: { hostId: "local", workspaceId: "ws-w1b", agentId: "eng-2" },
      SC: { hostId: "local", workspaceId: "ws-w1b", agentId: "eng-3" },
    } as const;
    const nowTs = engine.now();
    const mkMember = (role: string, agentRef: AgentRef, activeTaskId: string | null) => ({
      role,
      tier: "dev",
      agentRef,
      hostId: "local",
      provider: "mock",
      model: "mock-model",
      transportMode: "direct-mcp" as const,
      state: "working" as const,
      activeTaskId,
      activeAttemptId: null,
      degradedCapabilities: [],
      sessionId: null,
      spawnedAt: nowTs,
      lastSeenAt: nowTs,
    });
    state = {
      ...state,
      members: {
        ...state.members,
        "engineer-1": mkMember("engineer-1", refs.SA, "SA"),
        "engineer-2": mkMember("engineer-2", refs.SB, "SB"),
        "engineer-3": mkMember("engineer-3", refs.SC, "SC"),
      },
    };
    const leases: Record<"SA" | "SB" | "SC", string> = { SA: "", SB: "", SC: "" };
    for (const id of ["SA", "SB", "SC"] as const) {
      const ws = await wtMgr.provisionWorkspace(runId, state.tasks[id]!);
      const issued = issueLease(
        state,
        {
          taskId: id,
          role: state.tasks[id]!.role,
          agentRef: refs[id],
          baseCommit: ws.baseCommit,
          worktreePath: ws.worktreePath,
          branchName: ws.branchName,
        },
        engine.now(),
      );
      expect(issued.ok).toBe(true);
      if (!issued.ok) return;
      state = issued.value.state;
      leases[id] = issued.value.lease.attemptId;
      engine.setLeaseBaselineDirty(issued.value.lease.attemptId, ws.baselineDirty ?? {});
    }
    await engine.persistAndEmit(state, []);

    // Concurrent edits on shared working tree.
    await fs.writeFile(path.join(repoRoot, "src/a.ts"), "export const a = 1;\n", "utf8");
    await fs.writeFile(path.join(repoRoot, "src/b.ts"), "export const b = 2;\n", "utf8");
    await fs.writeFile(path.join(repoRoot, "src/c.ts"), "export const c = 3;\n", "utf8");

    // 1) SA and SB call member_task(done) concurrently (the exact race W1-R1-H1 targets).
    const [doneA, doneB] = await Promise.all([
      routeMemberTool(
        engine,
        "member_task",
        { action: "done", runId, taskId: "SA", attemptId: leases.SA, summary: "done A" },
        refs.SA,
      ),
      routeMemberTool(
        engine,
        "member_task",
        { action: "done", runId, taskId: "SB", attemptId: leases.SB, summary: "done B" },
        refs.SB,
      ),
    ]);
    expect(doneA.isError).toBeFalsy();
    expect(doneB.isError).toBeFalsy();

    // Both post-completion baselines must remain defined AND contain the sibling's
    // propagated file (no stale pre-mutex overwrite and no post-mutex undefined window).
    const saBaseline = engine.getLeaseBaselineDirty(leases.SA);
    const sbBaseline = engine.getLeaseBaselineDirty(leases.SB);
    expect(saBaseline).toBeDefined();
    expect(sbBaseline).toBeDefined();
    expect(saBaseline).toHaveProperty("src/b.ts");
    expect(sbBaseline).toHaveProperty("src/a.ts");

    // 3) L2 review verdict on SA proves real live tree-hash verification runs:
    //    - advanceRun auto-dispatched REV-A after SA completed;
    //    - mutating src/a.ts post-completion MUST fail with ERR_TREE_HASH_DRIFT;
    //    - restoring src/a.ts to SA's exact completed content MUST pass.
    const snapAfterB = (await engine.getRun(runId))!;
    const revAttemptId = snapAfterB.tasks["REV-A"]!.activeAttemptId!;
    const revRef = snapAfterB.members["reviewer"]!.agentRef;
    expect(revAttemptId).toBeTruthy();

    await fs.writeFile(path.join(repoRoot, "src/a.ts"), "export const a = 777;\n", "utf8");
    const driftedVerdict = await routeMemberTool(
      engine,
      "member_verdict",
      {
        runId,
        taskId: "REV-A",
        attemptId: revAttemptId,
        verdict: "pass",
        summary: "should fail on drift",
        findings: [],
      },
      revRef,
    );
    expect(driftedVerdict.isError).toBe(true);
    expect((driftedVerdict.data as { code?: string }).code).toBe("ERR_TREE_HASH_DRIFT");

    await fs.writeFile(path.join(repoRoot, "src/a.ts"), "export const a = 1;\n", "utf8");
    const verdict = await routeMemberTool(
      engine,
      "member_verdict",
      {
        runId,
        taskId: "REV-A",
        attemptId: revAttemptId,
        verdict: "pass",
        summary: "SA verified cleanly after SB completed",
        findings: [],
      },
      revRef,
    );
    expect(verdict.isError).toBeFalsy();

    // 4) SC tampering with SA's already-completed file MUST still fail verification.
    await fs.writeFile(path.join(repoRoot, "src/a.ts"), "export const a = 999;\n", "utf8");
    const tamperC = await verifyAndCompleteTask(engine, {
      runId,
      taskId: "SC",
      attemptId: leases.SC,
      summary: "tamper A",
    });
    expect(tamperC.ok).toBe(false);
    if (!tamperC.ok) {
      expect(tamperC.code).toBe("ERR_VERIFY_FAILED");
      expect((tamperC.details as { outOfScopeViolations?: string[] })?.outOfScopeViolations).toEqual([
        "src/a.ts",
      ]);
    }

    // Restore SA's exact post-completion content and verify SC now succeeds.
    await fs.writeFile(path.join(repoRoot, "src/a.ts"), "export const a = 1;\n", "utf8");
    const doneC = await verifyAndCompleteTask(engine, {
      runId,
      taskId: "SC",
      attemptId: leases.SC,
      summary: "done C",
    });
    expect(doneC.ok).toBe(true);
  });

  it("W1-H3: direct member_task(claim) enforces L2 3-writer cap, inScope overlap lock, and full-repo lock", async () => {
    const { engine, runId } = await setup("team");
    const baseState = (await engine.getRun(runId))!;
    const added = addTasksToRun(
      baseState,
      [
        {
          id: "C1",
          grade: "contract",
          kind: "implementation",
          title: "C1",
          objective: "c1",
          role: "engineer-1",
          after: [],
          inScope: ["src/a/**"],
          outOfScope: [],
          acceptance: ["ok"],
          verifyCommands: ["true"],
          isolation: "shared-soft",
        },
        {
          id: "C2",
          grade: "contract",
          kind: "implementation",
          title: "C2",
          objective: "c2",
          role: "engineer-2",
          after: [],
          inScope: ["src/b/**"],
          outOfScope: [],
          acceptance: ["ok"],
          verifyCommands: ["true"],
          isolation: "shared-soft",
        },
        {
          id: "C3",
          grade: "contract",
          kind: "implementation",
          title: "C3",
          objective: "c3",
          role: "engineer-3",
          after: [],
          inScope: ["src/c/**"],
          outOfScope: [],
          acceptance: ["ok"],
          verifyCommands: ["true"],
          isolation: "shared-soft",
        },
        {
          id: "C4",
          grade: "contract",
          kind: "implementation",
          title: "C4 (4th writer)",
          objective: "c4",
          role: "engineer-4",
          after: [],
          inScope: ["src/d/**"],
          outOfScope: [],
          acceptance: ["ok"],
          verifyCommands: ["true"],
          isolation: "shared-soft",
        },
        {
          id: "COVL",
          grade: "contract",
          kind: "implementation",
          title: "Overlaps C1",
          objective: "overlap",
          role: "engineer-5",
          after: [],
          inScope: ["src/a/sub.ts"],
          outOfScope: [],
          acceptance: ["ok"],
          verifyCommands: ["true"],
          isolation: "shared-soft",
        },
        {
          id: "CFULL",
          grade: "contract",
          kind: "implementation",
          title: "Full repo lock",
          objective: "full",
          role: "engineer-6",
          after: [],
          inScope: ["**/*.ts"],
          outOfScope: [],
          acceptance: ["ok"],
          verifyCommands: ["true"],
          isolation: "shared-soft",
        },
      ],
      engine.now(),
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    let state = added.value.state;
    const registerMember = (id: string, role: string, agentId: string) => {
      const ref: AgentRef = { hostId: "local", workspaceId: "ws-w1b", agentId };
      const nowTs = engine.now();
      state = {
        ...state,
        members: {
          ...state.members,
          [role]: {
            role,
            tier: "dev",
            agentRef: ref,
            hostId: "local",
            provider: "mock",
            model: "mock-model",
            transportMode: "direct-mcp",
            state: "idle",
            activeTaskId: null,
            activeAttemptId: null,
            degradedCapabilities: [],
            sessionId: null,
            spawnedAt: nowTs,
            lastSeenAt: nowTs,
          },
        },
      };
      return { id, role, ref };
    };
    const m1 = registerMember("C1", "engineer-1", "a1");
    const m2 = registerMember("C2", "engineer-2", "a2");
    const m4 = registerMember("C4", "engineer-4", "a4");
    const mOvl = registerMember("COVL", "engineer-5", "a5");
    const mFull = registerMember("CFULL", "engineer-6", "a6");
    const m3 = registerMember("C3", "engineer-3", "a3");
    await engine.persistAndEmit(state, []);

    // Claim C1, then test overlap and full-repo rejection BEFORE hitting 3-writer cap.
    const c1Res = await routeMemberTool(engine, "member_task", { action: "claim", runId, taskId: m1.id }, m1.ref);
    expect(c1Res.isError).toBeFalsy();

    const ovlRes = await routeMemberTool(engine, "member_task", { action: "claim", runId, taskId: mOvl.id }, mOvl.ref);
    expect(ovlRes.isError).toBe(true);
    expect(ovlRes.data).toMatchObject({
      code: "ERR_LEASE_CONFLICT",
      details: { reason: "scope_overlap", conflictingTaskIds: ["C1"] },
    });

    const fullRes = await routeMemberTool(engine, "member_task", { action: "claim", runId, taskId: mFull.id }, mFull.ref);
    expect(fullRes.isError).toBe(true);
    expect(fullRes.data).toMatchObject({
      code: "ERR_LEASE_CONFLICT",
      details: { reason: "full_repo_lock", conflictingTaskIds: ["C1"] },
    });

    // Claim C2 & C3 -> 3 active writers; C4 must fail with ERR_CONCURRENCY_LIMIT.
    expect((await routeMemberTool(engine, "member_task", { action: "claim", runId, taskId: m2.id }, m2.ref)).isError).toBeFalsy();
    expect((await routeMemberTool(engine, "member_task", { action: "claim", runId, taskId: m3.id }, m3.ref)).isError).toBeFalsy();

    const c4Res = await routeMemberTool(engine, "member_task", { action: "claim", runId, taskId: m4.id }, m4.ref);
    expect(c4Res.isError).toBe(true);
    expect(c4Res.data).toMatchObject({
      code: "ERR_CONCURRENCY_LIMIT",
      details: { reason: "max_concurrent_writers", activeWriterCount: 3, maxConcurrentWriters: 3 },
    });
  });

  it("W1-H4: orch_tasks(add) defaults and clamps explicit worktree isolation to L2 shared-soft in place", async () => {
    const { engine, repoRoot, runId } = await setup("team");

    // No explicit isolation -> flat default isolation for L2 resolves directly to "shared-soft" (no legacy role template).
    const clamped = await routeCaptainTool(
      engine,
      "orch_tasks",
      {
        action: "add",
        runId,
        tasks: [
          {
            id: "T-CLAMP",
            grade: "light",
            kind: "implementation",
            title: "Template clamped",
            objective: "clamp test",
            role: "engineer-1",
            inScope: ["src/clamp.ts"],
            acceptance: ["ok"],
            verifyCommands: ["true"],
          },
        ],
      },
      CAPTAIN_REF,
    );
    expect(clamped.isError).toBeFalsy();
    expect((clamped.data as { warnings?: string[] }).warnings ?? []).not.toEqual(
      expect.arrayContaining([expect.stringContaining("template isolation")]),
    );
    const snap = (await engine.getRun(runId))!;
    expect(snap.tasks["T-CLAMP"]?.isolation).toBe("shared-soft");

    // Explicit isolation="worktree" is also normalized to L2's in-place shared-soft
    // semantics; recovery never suggests dynamically migrating to L3.
    const explicit = await routeCaptainTool(
      engine,
      "orch_tasks",
      {
        action: "add",
        runId,
        tasks: [
          {
            id: "T-WT-CLAMPED",
            grade: "light",
            kind: "implementation",
            title: "Explicit worktree",
            objective: "clamp explicit worktree input",
            role: "engineer-1",
            inScope: ["src/wt.ts"],
            isolation: "worktree",
          },
        ],
      },
      CAPTAIN_REF,
    );
    expect(explicit.isError, JSON.stringify(explicit.data)).toBeFalsy();
    expect((explicit.data as { warnings?: string[] }).warnings?.some((w) => w.includes('"worktree" to "shared-soft"'))).toBe(true);
    const afterExplicit = (await engine.getRun(runId))!;
    expect(afterExplicit.mode).toBe("team");
    expect(afterExplicit.tasks["T-WT-CLAMPED"]?.isolation).toBe("shared-soft");
    expect(await gitBranchExists(repoRoot, afterExplicit.integrationBranch)).toBe(false);
  });

  it("W1-M1 & W1-M2: includes shared-soft verification/custom tasks in locks, serializes read-only tasks, and preserves same-taskId sibling runs", async () => {
    const { engine, repoRoot, runId } = await setup("team");
    const runAState = (await engine.getRun(runId))!;

    // W1-M1(1): verification task running in shared-soft participates in inScope locking.
    const addedA = addTasksToRun(
      runAState,
      [
        {
          id: "T1",
          grade: "light",
          kind: "verification",
          title: "Local verifier writing test file",
          objective: "write test/a.test.ts",
          role: "engineer-1",
          after: [],
          inScope: ["test/a.test.ts"],
          outOfScope: [],
          acceptance: ["ok"],
          verifyCommands: ["true"],
          isolation: "shared-soft",
        },
        {
          id: "IMPL-OVL",
          grade: "light",
          kind: "implementation",
          title: "Overlaps verifier",
          objective: "overlap",
          role: "engineer-2",
          after: [],
          inScope: ["test/a.test.ts"],
          outOfScope: [],
          acceptance: ["ok"],
          verifyCommands: ["true"],
          isolation: "shared-soft",
        },
        {
          id: "RO-1",
          grade: "light",
          kind: "research",
          title: "Parallel read-only",
          objective: "read",
          role: "reviewer",
          after: [],
          inScope: [],
          outOfScope: [],
          acceptance: ["ok"],
          verifyCommands: ["true"],
          isolation: "read-only",
        },
      ],
      engine.now(),
    );
    expect(addedA.ok).toBe(true);
    if (!addedA.ok) return;
    let stateA = addedA.value.state;
    const t1Lease = issueLease(
      stateA,
      {
        taskId: "T1",
        role: "engineer-1",
        agentRef: { hostId: "local", workspaceId: "ws-w1b", agentId: "v1" },
        baseCommit: "HEAD",
        worktreePath: repoRoot,
        branchName: null,
      },
      engine.now(),
    );
    expect(t1Lease.ok).toBe(true);
    if (!t1Lease.ok) return;
    stateA = t1Lease.value.state;
    await engine.persistAndEmit(stateA, t1Lease.value.events);

    expect(evaluateSharedSoftDispatchGate(stateA, stateA.tasks["IMPL-OVL"]!, 3)).toMatchObject({
      allowed: false,
      reason: "scope_overlap",
      conflictingTaskIds: ["T1"],
    });

    // W1-M1(2): parallel read-only task uses withRepoVerifyMutex.
    const roWs = await engine.worktreesFor(repoRoot).provisionWorkspace(runId, stateA.tasks["RO-1"]!);
    const roLease = issueLease(
      stateA,
      {
        taskId: "RO-1",
        role: "reviewer",
        agentRef: { hostId: "local", workspaceId: "ws-w1b", agentId: "r1" },
        baseCommit: roWs.baseCommit,
        worktreePath: roWs.worktreePath,
        branchName: null,
      },
      engine.now(),
    );
    expect(roLease.ok).toBe(true);
    if (!roLease.ok) return;
    await engine.persistAndEmit(roLease.value.state, roLease.value.events);
    const mutexSpy = vi.spyOn(engine, "withRepoVerifyMutex");
    const roDone = await verifyAndCompleteTask(engine, {
      runId,
      taskId: "RO-1",
      attemptId: roLease.value.lease.attemptId,
      summary: "read-only ok",
    });
    expect(roDone.ok).toBe(true);
    expect(mutexSpy).toHaveBeenCalledTimes(1);
    mutexSpy.mockRestore();

    // W1-M2: sibling Run B also has active task ID "T1" on the same repoRoot — must NOT be excluded!
    const createdB = await engine.createRun({
      runId: "run-w1m2-sibling-b",
      repoRoot,
      teamName: "default-dev",
      mode: "team",
      gate: "auto",
      captainRef: CAPTAIN_REF,
    });
    const addedB = addTasksToRun(
      createdB,
      [
        {
          id: "T1",
          grade: "light",
          kind: "implementation",
          title: "Run B T1",
          objective: "b",
          role: "engineer-1",
          after: [],
          inScope: ["packages/other/**"],
          outOfScope: [],
          acceptance: ["ok"],
          verifyCommands: ["true"],
          isolation: "shared-soft",
        },
      ],
      engine.now(),
    );
    expect(addedB.ok).toBe(true);
    if (!addedB.ok) return;
    const leaseB = issueLease(
      addedB.value.state,
      {
        taskId: "T1",
        role: "engineer-1",
        agentRef: { hostId: "local", workspaceId: "ws-w1b", agentId: "b1" },
        baseCommit: "HEAD",
        worktreePath: repoRoot,
        branchName: null,
      },
      engine.now(),
    );
    expect(leaseB.ok).toBe(true);
    if (!leaseB.ok) return;
    await engine.persistAndEmit(leaseB.value.state, leaseB.value.events);

    const scopesForRunAT1 = await collectOtherActiveSharedSoftScopes(
      engine,
      repoRoot,
      "T1",
      t1Lease.value.lease.attemptId,
      (await engine.getRun(runId))!,
    );
    expect(scopesForRunAT1).toContain("packages/other/**");
    expect(scopesForRunAT1).not.toContain("test/a.test.ts");
  });

  it("W1-R1-L1: matchesSecretGlob blocks nested bare secret filenames like apps/web/.env", () => {
    expect(matchesSecretGlob(".env", ".env")).toBe(true);
    expect(matchesSecretGlob("apps/web/.env", ".env")).toBe(true);
    expect(matchesSecretGlob("apps/web/.env.local", ".env.*")).toBe(true);
    expect(matchesSecretGlob("src/config/env.ts", ".env")).toBe(false);
    expect(matchesSecretGlob("apps/api/id_rsa", "id_rsa")).toBe(true);
  });

  it("F-R1-01: propagates verified sibling edits to .baton/verify.yaml into active shared-soft baselineDirty", async () => {
    const { engine, repoRoot, runId } = await setup("team");
    const wtMgr = engine.worktreesFor(repoRoot);
    const runState = (await engine.getRun(runId))!;
    const added = addTasksToRun(
      runState,
      [
        {
          id: "T-CFG",
          grade: "light",
          kind: "implementation",
          title: "Update verify.yaml",
          objective: "write .baton/verify.yaml",
          role: "engineer-1",
          after: [],
          inScope: [".baton/verify.yaml"],
          outOfScope: [],
          acceptance: ["ok"],
          verifyCommands: ["true"],
          isolation: "shared-soft",
        },
        {
          id: "T-SIB",
          grade: "light",
          kind: "implementation",
          title: "Sibling task",
          objective: "write src/app.ts",
          role: "engineer-2",
          after: [],
          inScope: ["src/**"],
          outOfScope: [],
          acceptance: ["ok"],
          verifyCommands: ["true"],
          isolation: "shared-soft",
        },
      ],
      engine.now(),
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const cfgWs = await wtMgr.provisionWorkspace(runId, added.value.state.tasks["T-CFG"]!);
    const cfgLease = issueLease(
      added.value.state,
      {
        taskId: "T-CFG",
        role: "engineer-1",
        agentRef: { hostId: "local", workspaceId: "ws-w1b", agentId: "cfg-1" },
        baseCommit: cfgWs.baseCommit,
        worktreePath: cfgWs.worktreePath,
        branchName: cfgWs.branchName,
      },
      engine.now(),
    );
    expect(cfgLease.ok).toBe(true);
    if (!cfgLease.ok) return;
    const sibWs = await wtMgr.provisionWorkspace(runId, cfgLease.value.state.tasks["T-SIB"]!);
    const sibLease = issueLease(
      cfgLease.value.state,
      {
        taskId: "T-SIB",
        role: "engineer-2",
        agentRef: { hostId: "local", workspaceId: "ws-w1b", agentId: "sib-1" },
        baseCommit: sibWs.baseCommit,
        worktreePath: sibWs.worktreePath,
        branchName: sibWs.branchName,
      },
      engine.now(),
    );
    expect(sibLease.ok).toBe(true);
    if (!sibLease.ok) return;

    await engine.persistAndEmit(sibLease.value.state, [
      ...added.value.events,
      ...cfgLease.value.events,
      ...sibLease.value.events,
    ]);
    engine.setLeaseBaselineDirty(cfgLease.value.lease.attemptId, cfgWs.baselineDirty ?? {});
    engine.setLeaseBaselineDirty(sibLease.value.lease.attemptId, sibWs.baselineDirty ?? {});

    await fs.mkdir(path.join(repoRoot, ".baton"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, ".baton", "verify.yaml"),
      "version: 1\nslots:\n  build: pnpm build\n",
      "utf8",
    );

    const completed = await verifyAndCompleteTask(engine, {
      runId,
      taskId: "T-CFG",
      attemptId: cfgLease.value.lease.attemptId,
      summary: "updated verify.yaml",
    });
    expect(completed, JSON.stringify(completed)).toMatchObject({ ok: true });

    const sibBaseline = engine.getLeaseBaselineDirty(sibLease.value.lease.attemptId);
    expect(sibBaseline?.[".baton/verify.yaml"]).toBeDefined();
    expect(typeof sibBaseline?.[".baton/verify.yaml"]).toBe("string");
  });
});
