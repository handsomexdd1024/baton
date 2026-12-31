import { execFile as execFileCb } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FsStore,
  addTasksToRun,
  completeLease,
  issueLease,
  revokeActiveLease,
} from "@baton/core";
import {
  GitExec,
  KernelVerifier,
  MergeQueue,
  WorktreeManager,
} from "@baton/isolation";
import {
  type AgentRef,
  type TeamTopology,
} from "@baton/protocol";
import {
  McpAuthAuthority,
  MockHostDriver,
  OrchestratorEngine,
  ToolRouter,
  dispatchReadyTasks,
} from "@baton/server";
import {
  makeTaskInput,
  makeTeamRole,
  makeTopology,
} from "../../core/test/fixtures.js";

const execFile = promisify(execFileCb);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
  return stdout.trim();
}

async function createTempRepo(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  await runGit(dir, ["init", "-b", "main"]);
  await runGit(dir, ["config", "user.name", "Member Lifecycle Test"]);
  await runGit(dir, ["config", "user.email", "lifecycle@orchestrator.local"]);
  await runGit(dir, ["config", "commit.gpgsign", "false"]);
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "README.md"), "# Member Lifecycle\n", "utf8");
  await fs.writeFile(path.join(dir, "src", "app.ts"), "export const v = 1;\n", "utf8");
  await fs.writeFile(path.join(dir, "src", "other.ts"), "export const o = 1;\n", "utf8");
  await runGit(dir, ["add", "-A"]);
  await runGit(dir, ["commit", "-m", "initial commit"]);
  return dir;
}

function makeLifecycleTopology(): TeamTopology {
  const base = makeTopology();
  return makeTopology({
    ...base,
    maxActiveMembers: 10,
    roles: [
      ...base.roles,
      makeTeamRole({
        id: "reviewer-1",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        enabledInModes: ["delegation", "team", "contract"],
        provider: "google",
        model: "gemini-helium",
        thinking: "high",
        whenToUse: "Independent review via member_verdict.",
      }),
      makeTeamRole({
        id: "researcher-1",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        enabledInModes: ["delegation", "team", "contract"],
        provider: "byr",
        model: "deepseek-flash-fast",
        thinking: "medium",
        whenToUse: "Read-only research tasks.",
      }),
    ],
  });
}

function archiveCallsFor(driver: MockHostDriver, ref?: AgentRef): AgentRef[] {
  return driver.calls
    .filter(
      (c): c is Extract<typeof c, { method: "archiveAgent" }> =>
        c.method === "archiveAgent" &&
        (ref === undefined || c.agentRef.agentId === ref.agentId),
    )
    .map((c) => c.agentRef);
}

describe("Member lifecycle: archive superseded idle agents on fresh spawn replacement", () => {
  const tempDirs: string[] = [];
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (closers.length > 0) {
      await closers.pop()!().catch(() => undefined);
    }
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    }
  });

  async function spawnCaptain(driver: MockHostDriver): Promise<AgentRef> {
    const res = await driver.spawnAgent({
      runId: "meta",
      role: "captain",
      hostId: "local",
      workspaceId: "ws-lifecycle",
      title: "captain",
      cwd: null,
      endpoint: { host: "local", provider: "openai", model: "gpt-5" },
      systemPrompt: "captain",
      initialPrompt: "",
      env: {},
      labels: {},
      transportMode: "proxy-relay",
    });
    return res.agentRef;
  }

  async function createRig(opts?: { driver?: MockHostDriver }) {
    const repoRoot = await createTempRepo("dpo-member-lifecycle-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver =
      opts?.driver ??
      new MockHostDriver({
        hosts: [
          {
            hostId: "local",
            label: "Local",
            online: true,
            os: "linux",
            capabilities: ["code", "test"],
          },
        ],
      });
    const captainRef = await spawnCaptain(driver);
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      mcpAuth: new McpAuthAuthority("member-lifecycle-secret"),
      sweepIntervalMs: 0,
      captainDebounceMs: 0,
      loadTeams: async () => ({ "default-dev": makeLifecycleTopology() }),
    });
    await engine.start();
    closers.push(async () => {
      await engine.stop();
    });
    const router = new ToolRouter(engine);
    return { repoRoot, store, driver, captainRef, engine, router };
  }

  async function createActiveRun(
    rig: Awaited<ReturnType<typeof createRig>>,
    runId: string,
  ) {
    const run = await rig.engine.createRun({
      runId,
      repoRoot: rig.repoRoot,
      teamName: "default-dev",
      mode: "contract",
      gate: "risk-gate",
      captainRef: rig.captainRef,
      testAuthorExempt: true,
      integrationSmokeCommands: ['node -e "process.exit(0)"'],
    });
    await rig.router.callCaptainTool(
      "orch_run",
      {
        action: "brief",
        runId,
        title: runId,
        goal: "member lifecycle test",
        acceptance: ["ok"],
      },
      rig.captainRef,
    );
    await rig.router.callCaptainTool(
      "orch_run",
      { action: "kickoff", runId },
      rig.captainRef,
    );
    return run;
  }

  async function countNonClosedForRole(
    driver: MockHostDriver,
    role: string,
  ): Promise<AgentRef[]> {
    const spawned = driver.calls
      .filter(
        (c): c is Extract<typeof c, { method: "spawnAgent"; agentRef: AgentRef }> =>
          c.method === "spawnAgent" &&
          c.spec.role === role &&
          "agentRef" in c &&
          c.agentRef !== undefined,
      )
      .map((c) => c.agentRef);
    const alive: AgentRef[] = [];
    for (const ref of spawned) {
      const state = await driver.getAgentState(ref);
      if (state !== "closed") alive.push(ref);
    }
    return alive;
  }

  it("archives superseded idle agents sequentially for engineer and reviewer under direct-mcp (at most 1 non-closed per role, archived only after new lease persisted)", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-direct-mcp-seq");

    const archiveSnapshots: Array<{
      archivedId: string;
      persistedAgentId: string | undefined;
      persistedState: string | undefined;
      activeAttemptId: string | null | undefined;
    }> = [];
    const origArchive = rig.driver.archiveAgent.bind(rig.driver);
    vi.spyOn(rig.driver, "archiveAgent").mockImplementation(async (ref) => {
      const snap = await rig.store.loadSnapshot(run.runId);
      const member = snap
        ? Object.values(snap.members).find((m) =>
            m.role === "engineer-1" || m.role === "reviewer-1"
              ? m.agentRef.agentId !== ref.agentId && m.state === "working"
              : false,
          )
        : undefined;
      archiveSnapshots.push({
        archivedId: ref.agentId,
        persistedAgentId: member?.agentRef.agentId,
        persistedState: member?.state,
        activeAttemptId: member?.activeAttemptId,
      });
      await origArchive(ref);
    });

    // Engineer task 1
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-eng-1",
            title: "Engineer task 1",
            role: "engineer-1",
            inScope: ["src/app.ts"],
            verifyCommands: ['node -e "process.exit(0)"'],
          }),
          makeTaskInput({
            id: "t-rev-1",
            kind: "review",
            reviewQuorum: 1,
            title: "Review task 1",
            role: "reviewer-1",
            reviewedTaskId: "t-eng-1",
            isolation: "read-only",
            after: ["t-eng-1"],
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );

    const s1 = (await rig.engine.getRun(run.runId))!;
    const engRef1 = s1.members["engineer-1"]!.agentRef;
    const attEng1 = s1.tasks["t-eng-1"]!.activeAttemptId!;
    const wtEng1 = s1.leases[attEng1]!.worktreePath!;
    expect(archiveCallsFor(rig.driver)).toHaveLength(0);
    expect(await countNonClosedForRole(rig.driver, "engineer-1")).toHaveLength(1);

    await fs.writeFile(path.join(wtEng1, "src", "app.ts"), "export const v = 2;\n", "utf8");
    const done1 = await rig.router.callMemberTool(
      "member_task",
      { action: "done", runId: run.runId, taskId: "t-eng-1", attemptId: attEng1, summary: "eng 1" },
      engRef1,
    );
    expect(done1.isError, done1.text).toBe(false);

    // Advance dispatches reviewer-1 for t-rev-1 (must NOT archive idle engineer-1)
    await rig.engine.advanceRun(run.runId);
    const s2 = (await rig.engine.getRun(run.runId))!;
    const revRef1 = s2.members["reviewer-1"]!.agentRef;
    const attRev1 = s2.tasks["t-rev-1"]!.activeAttemptId!;
    expect(s2.members["engineer-1"]!.state).toBe("idle");
    expect(await rig.driver.getAgentState(engRef1)).not.toBe("closed");
    expect(archiveCallsFor(rig.driver, engRef1)).toHaveLength(0);
    expect(archiveCallsFor(rig.driver, revRef1)).toHaveLength(0);

    // Complete review 1 (pushes t-eng-1 into MergeQueue -> immediate terminal revoke & archive)
    const pass1 = await rig.router.callMemberTool(
      "member_verdict",
      { runId: run.runId, taskId: "t-rev-1", attemptId: attRev1, verdict: "pass", summary: "ok 1" },
      revRef1,
    );
    expect(pass1.isError, pass1.text).toBe(false);
    expect(await rig.driver.getAgentState(engRef1)).toBe("closed");
    expect(await rig.driver.getAgentState(revRef1)).toBe("closed");
    expect(archiveCallsFor(rig.driver, engRef1)).toHaveLength(1);
    expect(archiveCallsFor(rig.driver, revRef1)).toHaveLength(1);
    expect(rig.engine.leaseRegistry.isSessionRevoked(engRef1)).toBe(true);
    expect(rig.engine.leaseRegistry.isSessionRevoked(revRef1)).toBe(true);

    // Engineer task 2 + review task 2
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-eng-2",
            title: "Engineer task 2",
            role: "engineer-1",
            inScope: ["src/other.ts"],
            verifyCommands: ['node -e "process.exit(0)"'],
          }),
          makeTaskInput({
            id: "t-rev-2",
            kind: "review",
            reviewQuorum: 1,
            title: "Review task 2",
            role: "reviewer-1",
            reviewedTaskId: "t-eng-2",
            isolation: "read-only",
            after: ["t-eng-2"],
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );

    const s3 = (await rig.engine.getRun(run.runId))!;
    const engRef2 = s3.members["engineer-1"]!.agentRef;
    const attEng2 = s3.tasks["t-eng-2"]!.activeAttemptId!;
    const wtEng2 = s3.leases[attEng2]!.worktreePath!;
    expect(engRef2.agentId).not.toBe(engRef1.agentId);
    expect(await rig.driver.getAgentState(engRef1)).toBe("closed");
    expect(await rig.driver.getAgentState(engRef2)).toBe("working");
    expect(await countNonClosedForRole(rig.driver, "engineer-1")).toHaveLength(1);
    // Not double-archived on subsequent task dispatch
    expect(archiveCallsFor(rig.driver, engRef1)).toHaveLength(1);
    expect(archiveCallsFor(rig.driver, revRef1)).toHaveLength(1);

    // Terminal archive happened after final review pass persisted
    expect(archiveSnapshots.length).toBeGreaterThanOrEqual(2);
    expect(archiveSnapshots.map((s) => s.archivedId)).toEqual(
      expect.arrayContaining([engRef1.agentId, revRef1.agentId]),
    );

    await fs.writeFile(path.join(wtEng2, "src", "other.ts"), "export const o = 2;\n", "utf8");
    const done2 = await rig.router.callMemberTool(
      "member_task",
      { action: "done", runId: run.runId, taskId: "t-eng-2", attemptId: attEng2, summary: "eng 2" },
      engRef2,
    );
    expect(done2.isError, done2.text).toBe(false);

    // Advance dispatches reviewer-1 for t-rev-2 -> fresh spawn (revRef1 already archived on pass1)
    await rig.engine.advanceRun(run.runId);
    const s4 = (await rig.engine.getRun(run.runId))!;
    const revRef2 = s4.members["reviewer-1"]!.agentRef;
    expect(revRef2.agentId).not.toBe(revRef1.agentId);
    expect(await rig.driver.getAgentState(revRef1)).toBe("closed");
    expect(await rig.driver.getAgentState(revRef2)).toBe("working");
    expect(await countNonClosedForRole(rig.driver, "reviewer-1")).toHaveLength(1);
    expect(archiveCallsFor(rig.driver, revRef1)).toHaveLength(1);

    // Captain must never be archived
    expect(archiveCallsFor(rig.driver, rig.captainRef)).toHaveLength(0);

    // Engineer task 3 -> archives engRef2, leaving only engRef3 non-closed
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-eng-3",
            title: "Engineer task 3",
            role: "engineer-1",
            inScope: ["src/app.ts"],
            verifyCommands: ['node -e "process.exit(0)"'],
          }),
        ],
      },
      rig.captainRef,
    );
    const s5 = (await rig.engine.getRun(run.runId))!;
    const engRef3 = s5.members["engineer-1"]!.agentRef;
    expect(engRef3.agentId).not.toBe(engRef2.agentId);
    expect(await rig.driver.getAgentState(engRef2)).toBe("closed");
    expect(await countNonClosedForRole(rig.driver, "engineer-1")).toEqual([engRef3]);
    expect(archiveCallsFor(rig.driver, engRef2)).toHaveLength(1);
  });

  it("ignores agent_closed emitted when archiving the superseded idle agent (new active member stays working)", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-direct-mcp-closed-event");

    const origHandleHostEvent = rig.engine.handleHostEvent.bind(rig.engine);
    const handledAgentClosed: AgentRef[] = [];
    const pendingHostEvents: Promise<void>[] = [];
    vi.spyOn(rig.engine, "handleHostEvent").mockImplementation((ev) => {
      if (ev.type === "agent_closed") {
        handledAgentClosed.push(ev.agentRef);
      }
      const p = origHandleHostEvent(ev);
      pendingHostEvents.push(p);
      return p;
    });

    rig.driver.addRule({
      on: "archiveAgent",
      event: (ctx) => ({
        type: "agent_closed",
        agentRef: ctx.agentRef,
        at: Date.now(),
      }),
    });

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-1",
            kind: "research",
            title: "Research 1",
            role: "engineer-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );
    const s1 = (await rig.engine.getRun(run.runId))!;
    const ref1 = s1.members["engineer-1"]!.agentRef;
    const att1 = s1.tasks["t-1"]!.activeAttemptId!;

    const done1 = await rig.router.callMemberTool(
      "member_task",
      { action: "done", runId: run.runId, taskId: "t-1", attemptId: att1, summary: "done 1" },
      ref1,
    );
    expect(done1.isError, done1.text).toBe(false);

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-2",
            kind: "research",
            title: "Research 2",
            role: "engineer-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );

    await rig.driver.flush();
    await Promise.all(pendingHostEvents);

    const s2 = (await rig.engine.getRun(run.runId))!;
    const ref2 = s2.members["engineer-1"]!.agentRef;
    expect(handledAgentClosed.map((r) => r.agentId)).toContain(ref1.agentId);
    expect(ref2.agentId).not.toBe(ref1.agentId);
    expect(s2.members["engineer-1"]!.state).toBe("working");
    expect(s2.tasks["t-2"]!.status).toBe("doing");
    expect(archiveCallsFor(rig.driver, ref1)).toHaveLength(1);
    expect(await rig.driver.getAgentState(ref1)).toBe("closed");
    expect(
      s2.captainOutbox.filter(
        (item) => item.kind === "agent_closed" || item.text.includes("[agent_closed]"),
      ),
    ).toHaveLength(0);
  });

  it("archives superseded idle agent after pauseRun -> orch_run(resume) when old lease remains interrupted (and ignores detached stalled/host_offline)", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-pause-resume-direct-mcp");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-pr-1",
            kind: "research",
            title: "Task before pause",
            role: "engineer-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );
    const s1 = (await rig.engine.getRun(run.runId))!;
    const ref1 = s1.members["engineer-1"]!.agentRef;
    const att1 = s1.tasks["t-pr-1"]!.activeAttemptId!;
    expect(s1.members["engineer-1"]!.state).toBe("working");

    const paused = await rig.engine.pauseRun(run.runId, "maintenance pause");
    expect(paused.ok).toBe(true);
    const sPaused = (await rig.engine.getRun(run.runId))!;
    expect(sPaused.status).toBe("paused");
    expect(sPaused.leases[att1]!.status).toBe("interrupted");

    const resumed = await rig.router.callCaptainTool(
      "orch_run",
      { action: "resume", runId: run.runId },
      rig.captainRef,
    );
    expect(resumed.isError, resumed.text).not.toBe(true);

    // Trigger dispatch if resume didn't already replace ref1
    await dispatchReadyTasks(rig.engine, run.runId);
    const s2 = (await rig.engine.getRun(run.runId))!;
    const ref2 = s2.members["engineer-1"]!.agentRef;
    expect(s2.leases[att1]!.status).toBe("interrupted");
    expect(ref2.agentId).not.toBe(ref1.agentId);
    expect(s2.members["engineer-1"]!.state).toBe("working");
    expect(s2.tasks["t-pr-1"]!.status).toBe("doing");
    expect(archiveCallsFor(rig.driver, ref1)).toHaveLength(1);
    expect(await rig.driver.getAgentState(ref1)).toBe("closed");

    // Also verify detached stalled / host_offline leases do NOT block archiving superseded idle agents
    for (const detachedStatus of ["stalled", "host_offline"] as const) {
      await rig.store.withRunLock(run.runId, async () => {
        const cur = (await rig.store.loadSnapshot(run.runId))!;
        const prevRef = cur.members["engineer-1"]!.agentRef;
        const prevAtt = cur.members["engineer-1"]!.activeAttemptId!;
        await rig.engine.persistAndEmit(
          {
            ...cur,
            leases: {
              ...cur.leases,
              [prevAtt]: { ...cur.leases[prevAtt]!, status: detachedStatus },
            },
            tasks: {
              ...cur.tasks,
              "t-pr-1": { ...cur.tasks["t-pr-1"]!, status: "todo", activeAttemptId: null },
            },
            members: {
              ...cur.members,
              "engineer-1": {
                ...cur.members["engineer-1"]!,
                state: "idle",
                activeTaskId: null,
                activeAttemptId: null,
              },
            },
          },
          [],
        );
        expect(prevRef.agentId).toBeTruthy();
      });
      const before = (await rig.engine.getRun(run.runId))!;
      const oldRef = before.members["engineer-1"]!.agentRef;
      await dispatchReadyTasks(rig.engine, run.runId);
      const after = (await rig.engine.getRun(run.runId))!;
      expect(after.members["engineer-1"]!.agentRef.agentId).not.toBe(oldRef.agentId);
      expect(archiveCallsFor(rig.driver, oldRef)).toHaveLength(1);
      expect(await rig.driver.getAgentState(oldRef)).toBe("closed");
    }
  });

  it("reuses the idle agent without archiving for flat researcher-1 direct-mcp dispatch (no fallback)", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-direct-reuse");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-reuse-1",
            kind: "research",
            title: "Reuse 1",
            role: "researcher-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );
    const s1 = (await rig.engine.getRun(run.runId))!;
    const ref1 = s1.members["researcher-1"]!.agentRef;
    const att1 = s1.tasks["t-reuse-1"]!.activeAttemptId!;
    expect(s1.members["researcher-1"]!.transportMode).toBe("direct-mcp");

    const done1 = await rig.router.callMemberTool(
      "member_task",
      { action: "done", runId: run.runId, taskId: "t-reuse-1", attemptId: att1, summary: "done 1" },
      ref1,
    );
    expect(done1.isError, done1.text).toBe(false);
    rig.driver.emitTurnFinished(ref1);

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-reuse-2",
            kind: "research",
            title: "Reuse 2",
            role: "researcher-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );
    const s2 = (await rig.engine.getRun(run.runId))!;
    expect(s2.members["researcher-1"]!.agentRef.agentId).toBe(ref1.agentId);
    expect(s2.members["researcher-1"]!.state).toBe("working");
    expect(s2.tasks["t-reuse-2"]!.status).toBe("doing");
    expect(archiveCallsFor(rig.driver)).toHaveLength(0);
    expect(await rig.driver.getAgentState(ref1)).toBe("working");
  });

  it("does NOT archive newly leased active agent when a post-commit logger sink throws", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-post-commit-logger-throw");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-pc-1",
            kind: "research",
            title: "Task 1",
            role: "engineer-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );
    const s1 = (await rig.engine.getRun(run.runId))!;
    const ref1 = s1.members["engineer-1"]!.agentRef;
    const att1 = s1.tasks["t-pc-1"]!.activeAttemptId!;
    await rig.router.callMemberTool(
      "member_task",
      { action: "done", runId: run.runId, taskId: "t-pc-1", attemptId: att1, summary: "done" },
      ref1,
    );

    await rig.store.withRunLock(run.runId, async () => {
      const cur = (await rig.store.loadSnapshot(run.runId))!;
      const added = addTasksToRun(
        cur,
        [
          makeTaskInput({
            id: "t-pc-2",
            kind: "research",
            title: "Task 2",
            role: "engineer-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
        Date.now(),
      );
      if (!added.ok) throw new Error(added.error.message);
      await rig.engine.persistAndEmit(added.value.state, added.value.events);
    });

    const origInfo = rig.engine.logger.info.bind(rig.engine.logger);
    vi.spyOn(rig.engine.logger, "info").mockImplementation((scope, event, message, meta) => {
      if (scope === "dispatch" && event === "lease_issued") {
        throw new Error("custom logger sink failure");
      }
      origInfo(scope, event, message, meta);
    });

    await dispatchReadyTasks(rig.engine, run.runId);
    const s2 = (await rig.engine.getRun(run.runId))!;
    const ref2 = s2.members["engineer-1"]!.agentRef;
    const att2 = s2.tasks["t-pc-2"]!.activeAttemptId!;
    expect(ref2.agentId).not.toBe(ref1.agentId);
    expect(s2.leases[att2]!.status).toBe("active");
    expect(s2.members["engineer-1"]!.state).toBe("working");
    expect(archiveCallsFor(rig.driver, ref2)).toHaveLength(0);
    expect(await rig.driver.getAgentState(ref2)).toBe("working");
  });

  it("does NOT archive old idle member when spawnAgent throws, issueLease/lock rejects, persistAndEmit throws, or idle reuse sendMessage fails", async () => {
    // Part A: direct-mcp spawnAgent / lock / persist failures
    const directRig = await createRig();
    const directRun = await createActiveRun(directRig, "run-rollback-direct");

    await directRig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: directRun.runId,
        tasks: [
          makeTaskInput({
            id: "t-seed",
            kind: "research",
            title: "Seed",
            role: "engineer-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      directRig.captainRef,
    );
    const seedState = (await directRig.engine.getRun(directRun.runId))!;
    const oldRef = seedState.members["engineer-1"]!.agentRef;
    const doneSeed = await directRig.router.callMemberTool(
      "member_task",
      {
        action: "done",
        runId: directRun.runId,
        taskId: "t-seed",
        attemptId: seedState.tasks["t-seed"]!.activeAttemptId!,
        summary: "seed done",
      },
      oldRef,
    );
    expect(doneSeed.isError, doneSeed.text).toBe(false);

    // Add t-fail as todo directly in store
    await directRig.store.withRunLock(directRun.runId, async () => {
      const cur = (await directRig.store.loadSnapshot(directRun.runId))!;
      const added = addTasksToRun(
        cur,
        [
          makeTaskInput({
            id: "t-fail",
            kind: "research",
            title: "Fail task",
            role: "engineer-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
        Date.now(),
      );
      if (!added.ok) throw new Error(added.error.message);
      await directRig.engine.persistAndEmit(added.value.state, added.value.events);
    });

    // 1. spawnAgent throws -> old idle member NOT archived
    const origSpawn = directRig.driver.spawnAgent.bind(directRig.driver);
    const spawnSpy = vi
      .spyOn(directRig.driver, "spawnAgent")
      .mockRejectedValueOnce(new Error("boom spawn"));
    await dispatchReadyTasks(directRig.engine, directRun.runId);
    expect(archiveCallsFor(directRig.driver, oldRef)).toHaveLength(0);
    expect(await directRig.driver.getAgentState(oldRef)).not.toBe("closed");

    // 2. Concurrent cancellation right after spawnAgent (causes lease abort inside lock) -> new spawned archived, old NOT archived
    spawnSpy.mockImplementationOnce(async (spec) => {
      const res = await origSpawn(spec);
      await directRig.store.withRunLock(directRun.runId, async () => {
        const cur = (await directRig.store.loadSnapshot(directRun.runId))!;
        await directRig.engine.persistAndEmit(
          {
            ...cur,
            tasks: {
              ...cur.tasks,
              "t-fail": { ...cur.tasks["t-fail"]!, status: "cancelled" },
            },
          },
          [],
        );
      });
      return res;
    });
    await dispatchReadyTasks(directRig.engine, directRun.runId);
    const spawnedCancelled = directRig.driver.calls
      .filter((c): c is Extract<typeof c, { method: "spawnAgent"; agentRef: AgentRef }> => c.method === "spawnAgent" && "agentRef" in c && c.agentRef !== undefined)
      .at(-1)!.agentRef;
    expect(archiveCallsFor(directRig.driver, spawnedCancelled)).toHaveLength(1);
    expect(archiveCallsFor(directRig.driver, oldRef)).toHaveLength(0);

    // Restore t-fail back to todo for persistAndEmit failure test
    await directRig.store.withRunLock(directRun.runId, async () => {
      const cur = (await directRig.store.loadSnapshot(directRun.runId))!;
      await directRig.engine.persistAndEmit(
        {
          ...cur,
          tasks: {
            ...cur.tasks,
            "t-fail": { ...cur.tasks["t-fail"]!, status: "todo", activeAttemptId: null },
          },
        },
        [],
      );
    });

    // 3. persistAndEmit throws inside lock -> new spawned archived, old NOT archived
    const origPersist = directRig.engine.persistAndEmit.bind(directRig.engine);
    vi.spyOn(directRig.engine, "persistAndEmit").mockRejectedValueOnce(new Error("boom persist"));
    await dispatchReadyTasks(directRig.engine, directRun.runId);
    const spawnedPersistFail = directRig.driver.calls
      .filter((c): c is Extract<typeof c, { method: "spawnAgent"; agentRef: AgentRef }> => c.method === "spawnAgent" && "agentRef" in c && c.agentRef !== undefined)
      .at(-1)!.agentRef;
    expect(archiveCallsFor(directRig.driver, spawnedPersistFail)).toHaveLength(1);
    expect(archiveCallsFor(directRig.driver, oldRef)).toHaveLength(0);
    vi.spyOn(directRig.engine, "persistAndEmit").mockImplementation(origPersist);

    // Part B: idle reuse sendMessage failure triggers rollback and never archives old member
    const relayRig = await createRig();
    const relayRun = await createActiveRun(relayRig, "run-rollback-reuse");
    await relayRig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: relayRun.runId,
        tasks: [
          makeTaskInput({
            id: "t-r-1",
            kind: "research",
            title: "Relay seed",
            role: "researcher-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      relayRig.captainRef,
    );
    const r1 = (await relayRig.engine.getRun(relayRun.runId))!;
    const relayOldRef = r1.members["researcher-1"]!.agentRef;
    await relayRig.router.callMemberTool(
      "member_task",
      {
        action: "done",
        runId: relayRun.runId,
        taskId: "t-r-1",
        attemptId: r1.tasks["t-r-1"]!.activeAttemptId!,
        summary: "done",
      },
      relayOldRef,
    );

    await relayRig.store.withRunLock(relayRun.runId, async () => {
      const cur = (await relayRig.store.loadSnapshot(relayRun.runId))!;
      const added = addTasksToRun(
        cur,
        [
          makeTaskInput({
            id: "t-r-2",
            kind: "research",
            title: "Relay send fail",
            role: "researcher-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
        Date.now(),
      );
      if (!added.ok) throw new Error(added.error.message);
      await relayRig.engine.persistAndEmit(added.value.state, added.value.events);
    });

    vi.spyOn(relayRig.driver, "sendMessage").mockRejectedValueOnce(new Error("send boom"));
    await dispatchReadyTasks(relayRig.engine, relayRun.runId);
    const afterRollback = (await relayRig.engine.getRun(relayRun.runId))!;
    expect(afterRollback.tasks["t-r-2"]!.status).toBe("todo");
    expect(afterRollback.tasks["t-r-2"]!.activeAttemptId).toBeNull();
    expect(afterRollback.members["researcher-1"]!.agentRef.agentId).toBe(relayOldRef.agentId);
    expect(archiveCallsFor(relayRig.driver, relayOldRef)).toHaveLength(0);
    expect(await relayRig.driver.getAgentState(relayOldRef)).not.toBe("closed");
  });

  it("never archives an old member that still holds an active or waiting_dependency lease, shares the same agentId, or belongs to another role", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-safety-guards");

    // Dispatch engineer-1 and engineer-2 concurrently on separate tasks
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-e1-a",
            kind: "research",
            title: "E1 task A",
            role: "engineer-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "t-e2-a",
            kind: "research",
            title: "E2 task A",
            role: "engineer-2",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );

    const s1 = (await rig.engine.getRun(run.runId))!;
    const e1Ref1 = s1.members["engineer-1"]!.agentRef;
    const e2Ref1 = s1.members["engineer-2"]!.agentRef;
    const e1Att1 = s1.tasks["t-e1-a"]!.activeAttemptId!;

    // Complete t-e1-a so engineer-1 becomes idle while engineer-2 stays working
    await rig.router.callMemberTool(
      "member_task",
      { action: "done", runId: run.runId, taskId: "t-e1-a", attemptId: e1Att1, summary: "done" },
      e1Ref1,
    );

    // Guard 1: inject a stale non-terminal (waiting_dependency) lease pointing at e1Ref1 on another task
    await rig.store.withRunLock(run.runId, async () => {
      const cur = (await rig.store.loadSnapshot(run.runId))!;
      const added = addTasksToRun(
        cur,
        [
          makeTaskInput({
            id: "t-parked-ref",
            kind: "research",
            title: "Parked lease holder",
            role: "engineer-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "t-e1-b",
            kind: "research",
            title: "E1 task B",
            role: "engineer-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
        Date.now(),
      );
      if (!added.ok) throw new Error(added.error.message);
      const parked = issueLease(
        added.value.state,
        {
          attemptId: "att-parked-e1",
          taskId: "t-parked-ref",
          role: "engineer-1",
          agentRef: e1Ref1,
          baseCommit: null,
          worktreePath: null,
          branchName: null,
        },
        Date.now(),
      );
      if (!parked.ok) throw new Error(parked.error.message);
      // Force engineer-1 member record back to idle while leaving att-parked-e1 in waiting_dependency
      const nextState = {
        ...parked.value.state,
        leases: {
          ...parked.value.state.leases,
          "att-parked-e1": {
            ...parked.value.state.leases["att-parked-e1"]!,
            status: "waiting_dependency" as const,
          },
        },
        members: {
          ...parked.value.state.members,
          "engineer-1": {
            ...parked.value.state.members["engineer-1"]!,
            state: "idle" as const,
            activeTaskId: null,
            activeAttemptId: null,
          },
        },
      };
      await rig.engine.persistAndEmit(nextState, parked.value.events);
    });

    await dispatchReadyTasks(rig.engine, run.runId);
    const s2 = (await rig.engine.getRun(run.runId))!;
    expect(s2.members["engineer-1"]!.agentRef.agentId).not.toBe(e1Ref1.agentId);
    // e1Ref1 still has a waiting_dependency lease -> must NOT be archived!
    expect(archiveCallsFor(rig.driver, e1Ref1)).toHaveLength(0);
    // engineer-2 is another role -> must NOT be archived!
    expect(archiveCallsFor(rig.driver, e2Ref1)).toHaveLength(0);
    expect(await rig.driver.getAgentState(e2Ref1)).toBe("working");

    // Guard 2: same agentId returned by spawnAgent must NOT be archived
    const e1Ref2 = s2.members["engineer-1"]!.agentRef;
    const e1Att2 = s2.tasks["t-e1-b"]!.activeAttemptId!;
    await rig.store.withRunLock(run.runId, async () => {
      const cur = (await rig.store.loadSnapshot(run.runId))!;
      const completed = completeLease(cur, "t-e1-b", e1Att2, null, "done b", Date.now());
      if (!completed.ok) throw new Error(completed.error.message);
      const added = addTasksToRun(
        completed.value.state,
        [
          makeTaskInput({
            id: "t-e1-c",
            kind: "research",
            title: "E1 task C",
            role: "engineer-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
        Date.now(),
      );
      if (!added.ok) throw new Error(added.error.message);
      await rig.engine.persistAndEmit(added.value.state, [
        ...completed.value.events,
        ...added.value.events,
      ]);
    });
    rig.engine.releaseLeaseRole(e1Att2);

    vi.spyOn(rig.driver, "spawnAgent").mockResolvedValueOnce({
      agentRef: e1Ref2,
      degraded: [],
    });
    await dispatchReadyTasks(rig.engine, run.runId);
    expect(archiveCallsFor(rig.driver, e1Ref2)).toHaveLength(0);
    expect(await rig.driver.getAgentState(e1Ref2)).not.toBe("closed");

    // Guard 3: archiving superseded idle agent that throws does not break dispatch and logs warning (not info)
    let revokedAttId: string | null = null;
    await rig.store.withRunLock(run.runId, async () => {
      const cur = (await rig.store.loadSnapshot(run.runId))!;
      revokedAttId = cur.tasks["t-e1-c"]!.activeAttemptId;
      const rev = revokeActiveLease(cur, "t-e1-c", "prep", Date.now());
      if (!rev.ok) throw new Error(rev.error.message);
      await rig.engine.persistAndEmit(rev.value.state, rev.value.events);
    });
    if (revokedAttId) rig.engine.releaseLeaseRole(revokedAttId);
    const infoSpy = vi.spyOn(rig.engine.logger, "info");
    const warnSpy = vi.spyOn(rig.engine.logger, "warn");
    const archiveFailSpy = vi
      .spyOn(rig.driver, "archiveAgent")
      .mockRejectedValueOnce(new Error("archive rpc timeout"));
    await dispatchReadyTasks(rig.engine, run.runId);
    const s3 = (await rig.engine.getRun(run.runId))!;
    expect(archiveFailSpy).toHaveBeenCalledWith(e1Ref2);
    expect(s3.members["engineer-1"]!.agentRef.agentId).not.toBe(e1Ref2.agentId);
    expect(s3.members["engineer-1"]!.state).toBe("working");
    expect(s3.tasks["t-e1-c"]!.status).toBe("doing");
    expect(
      warnSpy.mock.calls.some(
        ([scope, event]) => scope === "dispatch" && event === "superseded_idle_archive_failed",
      ),
    ).toBe(true);
    expect(
      infoSpy.mock.calls.some(
        ([scope, event]) => scope === "dispatch" && event === "superseded_idle_archived",
      ),
    ).toBe(false);

    // Guard 4: active lease pointing at curMember.agentRef blocks archiving
    const e1Ref3 = s3.members["engineer-1"]!.agentRef;
    const e1Att3 = s3.tasks["t-e1-c"]!.activeAttemptId!;
    await rig.store.withRunLock(run.runId, async () => {
      const cur = (await rig.store.loadSnapshot(run.runId))!;
      const completed = completeLease(cur, "t-e1-c", e1Att3, null, "done c", Date.now());
      if (!completed.ok) throw new Error(completed.error.message);
      const added = addTasksToRun(
        completed.value.state,
        [
          makeTaskInput({
            id: "t-active-ref",
            kind: "research",
            title: "Active lease holder",
            role: "engineer-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "t-e1-d",
            kind: "research",
            title: "E1 task D",
            role: "engineer-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
        Date.now(),
      );
      if (!added.ok) throw new Error(added.error.message);
      const activeLease = issueLease(
        added.value.state,
        {
          attemptId: "att-active-e1",
          taskId: "t-active-ref",
          role: "engineer-1",
          agentRef: e1Ref3,
          baseCommit: null,
          worktreePath: null,
          branchName: null,
        },
        Date.now(),
      );
      if (!activeLease.ok) throw new Error(activeLease.error.message);
      await rig.engine.persistAndEmit(
        {
          ...activeLease.value.state,
          members: {
            ...activeLease.value.state.members,
            "engineer-1": {
              ...activeLease.value.state.members["engineer-1"]!,
              state: "idle",
              activeTaskId: null,
              activeAttemptId: null,
            },
          },
        },
        activeLease.value.events,
      );
    });
    rig.engine.releaseLeaseRole(e1Att3);
    await dispatchReadyTasks(rig.engine, run.runId);
    const s4 = (await rig.engine.getRun(run.runId))!;
    expect(s4.members["engineer-1"]!.agentRef.agentId).not.toBe(e1Ref3.agentId);
    expect(archiveCallsFor(rig.driver, e1Ref3)).toHaveLength(0);

    // Guard 5: cross-role shared agentRef blocks archiving
    const e1Ref4 = s4.members["engineer-1"]!.agentRef;
    const e1Att4 = s4.tasks["t-e1-d"]!.activeAttemptId!;
    await rig.store.withRunLock(run.runId, async () => {
      const cur = (await rig.store.loadSnapshot(run.runId))!;
      const completed = completeLease(cur, "t-e1-d", e1Att4, null, "done d", Date.now());
      if (!completed.ok) throw new Error(completed.error.message);
      const added = addTasksToRun(
        completed.value.state,
        [
          makeTaskInput({
            id: "t-e1-e",
            kind: "research",
            title: "E1 task E",
            role: "engineer-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
        Date.now(),
      );
      if (!added.ok) throw new Error(added.error.message);
      await rig.engine.persistAndEmit(
        {
          ...added.value.state,
          members: {
            ...added.value.state.members,
            "engineer-2": {
              ...added.value.state.members["engineer-2"]!,
              agentRef: e1Ref4,
            },
          },
        },
        [...completed.value.events, ...added.value.events],
      );
    });
    rig.engine.releaseLeaseRole(e1Att4);
    await dispatchReadyTasks(rig.engine, run.runId);
    const s5 = (await rig.engine.getRun(run.runId))!;
    expect(s5.members["engineer-1"]!.agentRef.agentId).not.toBe(e1Ref4.agentId);
    expect(archiveCallsFor(rig.driver, e1Ref4)).toHaveLength(0);
  });
});
