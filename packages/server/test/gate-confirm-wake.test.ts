import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FsStore } from "@baton/core";
import { GitExec, KernelVerifier, MergeQueue, WorktreeManager } from "@baton/isolation";
import type { AgentRef } from "@baton/protocol";
import {
  MockHostDriver,
  OrchestratorEngine,
  routeCaptainTool,
} from "@baton/server";
import { makeTopology } from "../../core/test/fixtures.js";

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

describe("GateMode auto kickoff & brief-confirm UI wake flow", () => {
  const tempDirs: string[] = [];
  const engines: OrchestratorEngine[] = [];

  afterEach(async () => {
    while (engines.length > 0) {
      await engines.pop()!.stop().catch(() => undefined);
    }
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function setupEngine() {
    const repoRoot = await createTempRepo("baton-gate-repo-");
    const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "baton-gate-state-"));
    tempDirs.push(repoRoot, stateDir);

    const git = new GitExec();
    const store = new FsStore(stateDir);
    const driver = new MockHostDriver();
    const spawnedCaptain = await driver.spawnAgent({
      hostId: "local",
      workspaceId: "ws-gate-test",
      cwd: repoRoot,
      endpoint: { provider: "claude", model: "claude-sonnet-4" },
      initialPrompt: "",
      title: "Captain",
    });
    const captainRef: AgentRef = spawnedCaptain.agentRef;
    const topology = makeTopology();
    const worktrees = new WorktreeManager(git, repoRoot);
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier: new KernelVerifier(git),
      mergeQueue: new MergeQueue(git, worktrees, repoRoot),
    });
    engine.start();
    engines.push(engine);
    return { repoRoot, store, driver, engine, captainRef, topology };
  }

  it("auto-skips manual brief confirmation and dispatches tasks immediately under gate=auto for L2 and L3", async () => {
    const { repoRoot, driver, engine, captainRef, topology } = await setupEngine();

    for (const mode of ["team", "contract"] as const) {
      const created = await engine.createRun({
        repoRoot,
        baseBranch: "main",
        teamName: topology.name,
        teamTopology: topology,
        mode,
        gate: "auto",
        language: "en",
        captainRef,
        ...(mode === "contract" ? { testAuthorExempt: true } : {}),
      });

      // Run starts active directly under gate=auto.
      expect(created.gate).toBe("auto");
      expect(created.status).toBe("active");

      // Submitting a brief under gate=auto must auto-confirm and never pause at awaiting_brief.
      const briefRes = await routeCaptainTool(
        engine,
        "orch_run",
        {
          action: "brief",
          runId: created.runId,
          title: `Auto kickoff ${mode}`,
          goal: "Verify auto gate straight-through dispatch",
          acceptance: ["task dispatches automatically"],
        },
        captainRef,
      );
      expect(briefRes.isError).not.toBe(true);

      const afterBrief = await engine.getRun(created.runId);
      expect(afterBrief?.status).toBe("active");
      expect(afterBrief?.brief?.confirmedAt).toBeTypeOf("number");
      expect(afterBrief?.brief?.userConfirmation).toBe("auto-kickoff");

      // Adding a task dispatches straight to a worker without any manual confirmation.
      const addRes = await routeCaptainTool(
        engine,
        "orch_tasks",
        {
          action: "add",
          runId: created.runId,
          tasks: [
            {
              id: `T-${mode}`,
              grade: mode === "team" ? "light" : "contract",
              kind: "implementation",
              title: `Auto task ${mode}`,
              objective: "Execute immediately under gate=auto",
              role: "engineer-1",
              difficulty: "M",
              inScope: ["src/app.ts"],
              acceptance: ["done"],
              ...(mode === "contract" ? { verifyCommands: ["true"] } : {}),
              isolation: mode === "team" ? "shared-soft" : "worktree",
            },
          ],
        },
        captainRef,
      );
      expect(addRes.isError).not.toBe(true);

      const afterAdd = await engine.getRun(created.runId);
      expect(afterAdd?.status).toBe("active");
      expect(afterAdd?.tasks[`T-${mode}`]?.status).toBe("doing");
      expect(Object.keys(afterAdd?.leases ?? {}).length).toBeGreaterThanOrEqual(1);
      expect(
        driver.calls.some(
          (c) => c.method === "spawnAgent" && c.agentRef?.agentId !== captainRef.agentId,
        ),
      ).toBe(true);
    }
  });

  it("confirmRunBriefFromUi transitions brief-confirm run to active, clears captainWakePaused, flushes CaptainOutbox wake, and dispatches queued tasks", async () => {
    const { repoRoot, store, driver, engine, captainRef, topology } = await setupEngine();

    const created = await engine.createRun({
      repoRoot,
      baseBranch: "main",
      teamName: topology.name,
      teamTopology: topology,
      mode: "contract",
      gate: "brief-confirm",
      language: "en",
      captainRef,
      testAuthorExempt: true,
    });
    expect(created.status).toBe("draft");

    // Submit brief -> pauses at awaiting_brief.
    const briefRes = await routeCaptainTool(
      engine,
      "orch_run",
      {
        action: "brief",
        runId: created.runId,
        title: "Human confirm brief",
        goal: "Wait for explicit UI confirmation",
        acceptance: ["confirmed via UI"],
      },
      captainRef,
    );
    expect(briefRes.isError).not.toBe(true);

    // Add a queued task while awaiting confirmation -> must stay queued (not dispatched).
    const addRes = await routeCaptainTool(
      engine,
      "orch_tasks",
      {
        action: "add",
        runId: created.runId,
        tasks: [
          {
            id: "T-CONFIRM",
            grade: "contract",
            kind: "implementation",
            title: "Queued until confirm",
            objective: "Start after UI confirm",
            role: "engineer-1",
            difficulty: "M",
            inScope: ["src/app.ts"],
            acceptance: ["dispatched after confirm"],
            verifyCommands: ["true"],
            isolation: "worktree",
          },
        ],
      },
      captainRef,
    );
    expect(addRes.isError).not.toBe(true);

    // Simulate captainWakePaused latch being engaged while awaiting confirmation.
    await store.withRunLock(created.runId, async () => {
      const snap = (await store.loadSnapshot(created.runId))!;
      expect(snap.status).toBe("awaiting_brief");
      expect(snap.tasks["T-CONFIRM"]?.status).toBe("todo");
      await engine.persistAndEmit({ ...snap, captainWakePaused: true }, []);
    });

    const deliveredEvents: string[] = [];
    const unsubscribe = engine.subscribe(created.runId, (ev) => {
      deliveredEvents.push(ev.type);
    });
    const sentBefore = driver.calls.filter(
      (c) => c.method === "sendMessage" && c.agentRef.agentId === captainRef.agentId,
    ).length;

    try {
      const confirmed = await engine.confirmRunBriefFromUi(created.runId);
      expect(confirmed.ok).toBe(true);
      if (!confirmed.ok) return;

      expect(confirmed.state.status).toBe("active");
      expect(confirmed.state.brief?.confirmedAt).toBeTypeOf("number");
      expect(confirmed.state.captainWakePaused).toBe(false);
      expect(confirmed.state.tasks["T-CONFIRM"]?.status).toBe("doing");

      const captainMessages = driver.calls
        .filter(
          (c): c is Extract<(typeof driver.calls)[number], { method: "sendMessage" }> =>
            c.method === "sendMessage" && c.agentRef.agentId === captainRef.agentId,
        )
        .slice(sentBefore);
      expect(captainMessages.length).toBeGreaterThanOrEqual(1);
      expect(
        captainMessages.some((m) => m.text.includes("[brief_confirmed]")),
      ).toBe(true);
      expect(deliveredEvents).toContain("brief.confirmed");
      expect(deliveredEvents).toContain("run.state_changed");
      expect(deliveredEvents).toContain("captain.wake_resumed");
    } finally {
      unsubscribe();
    }
  });

  it("setRunGateFromUi switching to auto releases awaiting_brief gate, clears captainWakePaused, wakes Captain, and dispatches tasks", async () => {
    const { repoRoot, store, driver, engine, captainRef, topology } = await setupEngine();

    const created = await engine.createRun({
      repoRoot,
      baseBranch: "main",
      teamName: topology.name,
      teamTopology: topology,
      mode: "team",
      gate: "brief-confirm",
      language: "en",
      captainRef,
    });

    await routeCaptainTool(
      engine,
      "orch_run",
      {
        action: "brief",
        runId: created.runId,
        title: "Switch to auto",
        goal: "Switching gate to auto should release awaiting brief",
        acceptance: ["auto released"],
      },
      captainRef,
    );
    await routeCaptainTool(
      engine,
      "orch_tasks",
      {
        action: "add",
        runId: created.runId,
        tasks: [
          {
            id: "T-SWITCH",
            grade: "light",
            kind: "implementation",
            title: "Queued before switch",
            objective: "Dispatch when gate switches to auto",
            role: "engineer-1",
            difficulty: "M",
            inScope: ["src/app.ts"],
            acceptance: ["ok"],
            isolation: "shared-soft",
          },
        ],
      },
      captainRef,
    );

    await store.withRunLock(created.runId, async () => {
      const snap = (await store.loadSnapshot(created.runId))!;
      expect(snap.status).toBe("awaiting_brief");
      await engine.persistAndEmit({ ...snap, captainWakePaused: true }, []);
    });

    const sentBefore = driver.calls.filter(
      (c) => c.method === "sendMessage" && c.agentRef.agentId === captainRef.agentId,
    ).length;

    const switched = await engine.setRunGateFromUi(
      created.runId,
      "auto",
      { reason: "ui_header_switch_auto" },
    );
    expect(switched.ok).toBe(true);
    if (!switched.ok) return;

    expect(switched.state.gate).toBe("auto");
    expect(switched.state.status).toBe("active");
    expect(switched.state.brief?.confirmedAt).toBeTypeOf("number");
    expect(switched.state.captainWakePaused).toBe(false);
    expect(switched.state.tasks["T-SWITCH"]?.status).toBe("doing");

    const captainMessages = driver.calls
      .filter(
        (c): c is Extract<(typeof driver.calls)[number], { method: "sendMessage" }> =>
          c.method === "sendMessage" && c.agentRef.agentId === captainRef.agentId,
      )
      .slice(sentBefore);
    expect(
      captainMessages.some((m) => m.text.includes("[gate_changed]")),
    ).toBe(true);
  });
});
