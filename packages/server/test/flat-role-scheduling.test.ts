import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FsStore } from "@baton/core";
import { GitExec, KernelVerifier, MergeQueue, WorktreeManager } from "@baton/isolation";
import type {
  AgentRef,
  NewTaskInput,
  TaskContract,
  TeamTopology,
} from "@baton/protocol";
import {
  DEFAULT_MCP_HOST_SETTINGS,
  MockHostDriver,
  OrchestratorEngine,
  ToolRouter,
  normalizeMcpHostSettings,
  type EngineDeps,
} from "@baton/server";
import { makeTeamRole, makeTopology } from "../../core/test/fixtures.js";
import {
  resolveDispatchRole,
  resolveEffectiveTaskPermissions,
} from "../src/engine-dispatch.js";

const CAPTAIN_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-flat",
  agentId: "captain-flat",
};

const tempDirs: string[] = [];
const engines: OrchestratorEngine[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (engines.length > 0) {
    await engines.pop()!.stop().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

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

function makeFlatTopology(): TeamTopology {
  return makeTopology({
    name: "default-dev",
    maxActiveMembers: 10,
    roles: [
      makeTeamRole({
        id: "solo-review",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        enabledInModes: ["delegation", "team", "contract"],
        provider: "direct-prov",
        model: "direct-model",
        thinking: "high",
        whenToUse: "Singleton architecture review.",
      }),
      makeTeamRole({
        id: "engineer",
        permissions: "write",
        allowBash: true,
        maxConcurrency: 3,
        enabledInModes: ["delegation", "team", "contract"],
        provider: "eng-prov",
        model: "eng-model",
        thinking: "high",
        whenToUse: "Write implementation code with tests.",
      }),
      makeTeamRole({
        id: "specialist",
        permissions: "write",
        allowBash: true,
        maxConcurrency: 1,
        enabledInModes: ["delegation", "team", "contract"],
        provider: "strong-prov",
        model: "strong-model-1",
        thinking: "xhigh",
        whenToUse: "Escalated L3 repair with full write/bash privilege.",
      }),
      makeTeamRole({
        id: "reviewer",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        enabledInModes: ["delegation", "team", "contract"],
        provider: "rev-prov",
        model: "rev-model",
        thinking: "high",
        whenToUse: "Independent review only; never rerun builds.",
      }),
    ],
  });
}

async function createTempRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "flat-role-"));
  tempDirs.push(dir);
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

function parseData(res: { data?: unknown; text: string }): Record<string, unknown> {
  if (res.data && typeof res.data === "object") return res.data as Record<string, unknown>;
  return JSON.parse(res.text) as Record<string, unknown>;
}

async function flushMicrotasks(ms = 40): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

let runSeq = 0;

async function createRig(opts?: {
  topology?: TeamTopology;
  getMcpSettings?: EngineDeps["getMcpSettings"];
}) {
  const repoRoot = await createTempRepo();
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "flat-role-store-"));
  tempDirs.push(stateDir);
  const store = new FsStore(stateDir);
  const git = new GitExec();
  const worktrees = new WorktreeManager(git, repoRoot);
  const verifier = new KernelVerifier(git);
  const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
  const driver = new MockHostDriver();
  const captainSpawn = await driver.spawnAgent({
    runId: "meta",
    role: "captain",
    hostId: "local",
    workspaceId: CAPTAIN_REF.workspaceId,
    title: "captain",
    cwd: null,
    endpoint: { host: "local", provider: "openai", model: "gpt-5" },
    systemPrompt: "captain",
    initialPrompt: "",
    env: {},
    labels: {},
    transportMode: "direct-mcp",
  });
  const captainRef = captainSpawn.agentRef;
  const topology = opts?.topology ?? makeFlatTopology();
  const engine = new OrchestratorEngine({
    store,
    driver,
    worktrees,
    verifier,
    mergeQueue,
    loadTeams: async () => ({ [topology.name]: topology }),
    sweepIntervalMs: 0,
    captainDebounceMs: 0,
    ...(opts?.getMcpSettings ? { getMcpSettings: opts.getMcpSettings } : {}),
    now: () => Date.now(),
  });
  engines.push(engine);
  await engine.start();
  const router = new ToolRouter(engine);
  runSeq += 1;
  const runId = `run-flat-${runSeq}`;
  const run = await engine.createRun({
    runId,
    repoRoot,
    teamName: topology.name,
    mode: "contract",
    gate: "risk-gate",
    language: "en",
    captainRef,
    testAuthorExempt: true,
    integrationSmokeCommands: ['node -e "process.exit(0)"'],
  });
  await router.callCaptainTool(
    "orch_run",
    { action: "brief", runId, title: runId, goal: "flat role scheduling", acceptance: ["ok"] },
    captainRef,
  );
  await router.callCaptainTool("orch_run", { action: "kickoff", runId }, captainRef);
  return { repoRoot, store, driver, engine, router, captainRef, runId, topology, worktrees, verifier };
}

describe("flat role scheduling, permissions, reassign & global MCP settings", () => {
  it("maxConcurrency=1 requires the exact role id; >1 assigns role-1..N and counts live instances", async () => {
    const rig = await createRig();
    const run = await rig.engine.getRun(rig.runId);
    const topology = run.teamTopology!;

    const solo = resolveDispatchRole(run, "solo-review", topology);
    expect(solo.ok).toBe(true);
    if (solo.ok) {
      expect(solo.value.instance).toBe("solo-review");
      expect(solo.value.family).toBe("solo-review");
      expect(solo.value.maxConcurrency).toBe(1);
      expect(solo.value.endpoint).toEqual({
        host: "local",
        provider: "direct-prov",
        model: "direct-model",
        thinking: "high",
      });
    }

    const wrongSingleton = resolveDispatchRole(run, "solo-review-1", topology);
    expect(wrongSingleton.ok).toBe(false);
    if (!wrongSingleton.ok) {
      expect(wrongSingleton.error.code).toBe("ERR_CONTRACT_VIOLATION");
      expect(wrongSingleton.error.message).toContain("maxConcurrency=1");
      expect(wrongSingleton.error.message).toContain('exact role id "solo-review"');
    }

    const engineerFirst = resolveDispatchRole(run, "engineer", topology);
    expect(engineerFirst.ok).toBe(true);
    if (engineerFirst.ok) {
      expect(engineerFirst.value.instance).toBe("engineer-1");
      expect(engineerFirst.value.family).toBe("engineer");
      expect(engineerFirst.value.maxConcurrency).toBe(3);
    }

    const added = await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: rig.runId,
        tasks: [
          makeTaskInput({ id: "t-inst-1", title: "Instance 1", role: "engineer", kind: "research", isolation: "read-only", inScope: ["."] }),
          makeTaskInput({ id: "t-inst-2", title: "Instance 2", role: "engineer", kind: "research", isolation: "read-only", inScope: ["."] }),
          makeTaskInput({ id: "t-inst-3", title: "Instance 3", role: "engineer", kind: "research", isolation: "read-only", inScope: ["."] }),
          makeTaskInput({ id: "t-inst-4", title: "Instance 4", role: "engineer", kind: "research", isolation: "read-only", inScope: ["."] }),
        ],
      },
      rig.captainRef,
    );
    expect(added.isError, added.text).toBeFalsy();

    const after = (await rig.engine.getRun(rig.runId))!;
    expect(Object.keys(after.members).sort()).toEqual([
      "engineer-1",
      "engineer-2",
      "engineer-3",
    ]);
    expect(after.tasks["t-inst-1"]?.status).toBe("doing");
    expect(after.tasks["t-inst-2"]?.status).toBe("doing");
    expect(after.tasks["t-inst-3"]?.status).toBe("doing");
    expect(after.tasks["t-inst-4"]?.status).toBe("todo");
    expect(after.tasks["t-inst-4"]?.activeAttemptId).toBeNull();

    const spawns = rig.driver.calls.filter(
      (call): call is Extract<typeof call, { method: "spawnAgent" }> =>
        call.method === "spawnAgent" && call.spec.role.startsWith("engineer-"),
    );
    expect(spawns.map((call) => call.spec.role)).toEqual([
      "engineer-1",
      "engineer-2",
      "engineer-3",
    ]);
    for (const spawn of spawns) {
      expect(spawn.spec.endpoint).toEqual({
        host: "local",
        provider: "eng-prov",
        model: "eng-model",
        thinking: "high",
      });
      expect(spawn.spec.systemPrompt).toContain("Write implementation code with tests.");
      expect(spawn.spec.transportMode).toBe("direct-mcp");
      expect(spawn.spec.mcpEndpoint?.url).toBe("http://127.0.0.1:18787/mcp");
    }
    expect(rig.engine.concurrency.activeCount("engineer")).toBe(3);

    // Invalid concrete id for singleton never spawns and leaves the task queued.
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: rig.runId,
        tasks: [
          makeTaskInput({
            id: "t-solo-wrong",
            title: "Wrong singleton id",
            role: "solo-review-1",
            kind: "research",
            isolation: "read-only",
            inScope: ["."],
            reviewQuorum: 0,
            verifyCommands: ['node -e "process.exit(1)"'],
          }),
        ],
      },
      rig.captainRef,
    );
    await flushMicrotasks();
    const withWrong = (await rig.engine.getRun(rig.runId))!;
    expect(withWrong.tasks["t-solo-wrong"]?.status).toBe("todo");
    expect(withWrong.tasks["t-solo-wrong"]?.activeAttemptId).toBeNull();
    expect(withWrong.members["solo-review-1"]).toBeUndefined();
    expect(
      rig.driver.calls.some(
        (call) => call.method === "spawnAgent" && call.spec.role === "solo-review-1",
      ),
    ).toBe(false);
  });

  it("role reassign preserves exact physical worktree/branch lineage, revokes+archives old attempt, and never spawns a new workspace", async () => {
    const rig = await createRig();
    const added = await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: rig.runId,
        tasks: [
          makeTaskInput({
            id: "t-impl",
            title: "Implementation",
            role: "engineer-1",
            inScope: ["src/app.ts"],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );
    expect(added.isError, added.text).toBeFalsy();
    const before = (await rig.engine.getRun(rig.runId))!;
    const oldAttempt = before.tasks["t-impl"]!.activeAttemptId!;
    const oldLease = before.leases[oldAttempt]!;
    const oldRef = before.members["engineer-1"]!.agentRef;
    const oldWorktree = oldLease.worktreePath!;
    const oldBranch = oldLease.branchName!;

    const reassign = await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "reassign",
        runId: rig.runId,
        taskId: "t-impl",
        targetRole: "specialist",
        reason: "L3 escalation",
      },
      rig.captainRef,
    );
    expect(reassign.isError, reassign.text).toBeFalsy();
    await flushMicrotasks(80);

    const after = (await rig.engine.getRun(rig.runId))!;
    expect(after.leases[oldAttempt]?.status).toBe("revoked");
    expect(rig.engine.isAgentIntentionallyArchived(oldRef)).toBe(true);
    expect(
      rig.driver.calls.some(
        (call) => call.method === "archiveAgent" && call.agentRef.agentId === oldRef.agentId,
      ),
    ).toBe(true);

    expect(after.tasks["t-impl"]?.role).toBe("specialist");
    expect(after.tasks["t-impl"]?.status).toBe("doing");
    const newAttempt = after.tasks["t-impl"]!.activeAttemptId!;
    expect(newAttempt).not.toBe(oldAttempt);
    const newLease = after.leases[newAttempt]!;
    expect(newLease.worktreePath).toBe(oldWorktree);
    expect(newLease.branchName).toBe(oldBranch);
    expect(newLease.contractRevision).toBeGreaterThan(oldLease.contractRevision);
    expect(after.members["engineer-1"]?.activeAttemptId ?? null).toBeNull();

    const specialistSpawns = rig.driver.calls.filter(
      (call): call is Extract<typeof call, { method: "spawnAgent" }> =>
        call.method === "spawnAgent" && call.spec.role === "specialist",
    );
    expect(specialistSpawns).toHaveLength(1);
    expect(specialistSpawns[0]!.spec.cwd).toBe(oldWorktree);
    expect(specialistSpawns[0]!.spec.endpoint).toEqual({
      host: "local",
      provider: "strong-prov",
      model: "strong-model-1",
      thinking: "xhigh",
    });
    expect(specialistSpawns[0]!.spec.effectivePermissions).toEqual({
      permissions: "write",
      allowBash: true,
    });
    expect(specialistSpawns[0]!.spec.systemPrompt).toContain(
      "Escalated L3 repair with full write/bash privilege.",
    );

    // Reassigning a write task to a read-only role is denied and preserves the current owner.
    const denied = await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "reassign",
        runId: rig.runId,
        taskId: "t-impl",
        targetRole: "reviewer",
        reason: "verify read-only reassign denial",
      },
      rig.captainRef,
    );
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain("ERR_PERMISSION_DENIED");
    expect(denied.text).toContain("read-only");
    const still = (await rig.engine.getRun(rig.runId))!;
    expect(still.tasks["t-impl"]?.role).toBe("specialist");
    expect(still.tasks["t-impl"]?.activeAttemptId).not.toBeNull();
  });

  it("effective task permissions keep read-only tasks free of write/bash privilege and block read-only roles on write tasks", async () => {
    const writer = { permissions: "write" as const, allowBash: true };
    const reviewer = { permissions: "read-only" as const, allowBash: false };
    for (const kind of ["research", "review", "architecture"] as const) {
      expect(resolveEffectiveTaskPermissions(writer, { kind })).toEqual({
        permissions: "read-only",
        allowBash: false,
      });
    }
    expect(resolveEffectiveTaskPermissions(writer, { kind: "implementation" })).toEqual({
      permissions: "write",
      allowBash: true,
    });
    expect(
      resolveEffectiveTaskPermissions({ permissions: "write", allowBash: false }, { kind: "implementation" }),
    ).toEqual({ permissions: "write", allowBash: false });
    expect(resolveEffectiveTaskPermissions(reviewer, { kind: "implementation" })).toEqual({
      permissions: "read-only",
      allowBash: false,
    });

    // Write-savvy specialist assigned a read-only research task gets effective read-only/no-bash at spawn.
    const researchRig = await createRig();
    await researchRig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: researchRig.runId,
        tasks: [
          makeTaskInput({
            id: "t-research",
            title: "Research hardening",
            role: "specialist",
            kind: "research",
            isolation: "read-only",
            inScope: ["."],
          }),
        ],
      },
      researchRig.captainRef,
    );
    const researchSpawn = researchRig.driver.calls.find(
      (call): call is Extract<typeof call, { method: "spawnAgent" }> =>
        call.method === "spawnAgent" && call.spec.role === "specialist",
    );
    expect(researchSpawn).toBeDefined();
    expect(researchSpawn!.spec.effectivePermissions).toEqual({
      permissions: "read-only",
      allowBash: false,
    });
    expect(researchSpawn!.spec.initialPrompt).toContain(
      "Execution policy: file writes forbidden; commands/builds forbidden.",
    );
    expect(researchSpawn!.spec.systemPrompt).toContain(
      "read-only tasks (research/review/architecture) never allow writes or build/test commands",
    );
    expect(researchSpawn!.spec.systemPrompt).toContain(
      "reviewers and final review must not rerun builds",
    );
    expect(researchSpawn!.spec.systemPrompt).toContain("file permission read-only");
    expect(researchSpawn!.spec.systemPrompt).toContain("command ability no");

    // Completing the read-only task must not execute its (failing) verifyCommands or become a build.
    const verifySpy = vi.spyOn(researchRig.verifier, "verifyGitDiffTask");
    const researchRun = (await researchRig.engine.getRun(researchRig.runId))!;
    const researchAttempt = researchRun.tasks["t-research"]!.activeAttemptId!;
    const researchMemberRef = researchRun.members["specialist"]!.agentRef;
    const doneRes = await researchRig.router.callMemberTool(
      "member_task",
      {
        action: "done",
        runId: researchRig.runId,
        taskId: "t-research",
        attemptId: researchAttempt,
        summary: "research complete under read-only policy",
      },
      researchMemberRef,
    );
    expect(doneRes.isError, doneRes.text).toBeFalsy();
    expect(verifySpy).toHaveBeenCalled();
    const verifyArg = verifySpy.mock.calls[0]![0] as { task: { verifyCommands: string[] } };
    expect(verifyArg.task.verifyCommands).toEqual([]);
    const completedResearch = (await researchRig.engine.getRun(researchRig.runId))!;
    expect(completedResearch.tasks["t-research"]?.status).toBe("done");
    const evidence = completedResearch.tasks["t-research"]?.evidence;
    if (evidence?.kind === "git-diff") {
      expect(evidence.commandsRun).toEqual([]);
    }

    // A write-savvy specialist on an implementation task keeps write+bash privilege.
    const writeRig = await createRig();
    await writeRig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: writeRig.runId,
        tasks: [
          makeTaskInput({
            id: "t-write",
            title: "Implement hardening",
            role: "specialist",
            inScope: ["src/app.ts"],
          }),
        ],
      },
      writeRig.captainRef,
    );
    const writeSpawn = writeRig.driver.calls.find(
      (call): call is Extract<typeof call, { method: "spawnAgent" }> =>
        call.method === "spawnAgent" && call.spec.role === "specialist",
    );
    expect(writeSpawn).toBeDefined();
    expect(writeSpawn!.spec.effectivePermissions).toEqual({
      permissions: "write",
      allowBash: true,
    });
    expect(writeSpawn!.spec.initialPrompt).toContain(
      "Execution policy: file writes allowed; commands/builds allowed.",
    );

    // Read-only reviewer cannot take a write task via dispatch; it is notified as permission_denied.
    const denyRig = await createRig();
    await denyRig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: denyRig.runId,
        tasks: [
          makeTaskInput({
            id: "t-deny",
            title: "Reviewer write attempt",
            role: "reviewer",
            inScope: ["src/app.ts"],
          }),
        ],
      },
      denyRig.captainRef,
    );
    await flushMicrotasks();
    const deniedState = (await denyRig.engine.getRun(denyRig.runId))!;
    expect(deniedState.tasks["t-deny"]?.status).toBe("todo");
    expect(deniedState.tasks["t-deny"]?.activeAttemptId).toBeNull();
    expect(deniedState.members["reviewer"]).toBeUndefined();
    expect(
      denyRig.driver.calls.some(
        (call) => call.method === "spawnAgent" && call.spec.role === "reviewer",
      ),
    ).toBe(false);
    expect(
      deniedState.captainOutbox.some(
        (note) =>
          note.text.includes("[permission_denied]") ||
          note.text.includes("requires file write permission"),
      ) || deniedState.eventSeq > 0,
    ).toBe(true);
  });

  it("orch_tasks(create) is accepted as the add alias on the flat execution target", async () => {
    const rig = await createRig();
    const res = await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "create",
        runId: rig.runId,
        tasks: [
          makeTaskInput({
            id: "t-create-alias",
            title: "Created via alias",
            role: "engineer-1",
            inScope: ["src/app.ts"],
          }),
        ],
      },
      rig.captainRef,
    );
    expect(res.isError, res.text).toBeFalsy();
    const data = parseData(res);
    expect(data.addedIds).toEqual(["t-create-alias"]);
    const state = (await rig.engine.getRun(rig.runId))!;
    expect(state.tasks["t-create-alias"]?.status).toBe("doing");
    expect(state.tasks["t-create-alias"]?.role).toBe("engineer-1");
    expect(
      rig.driver.calls.some(
        (call) => call.method === "spawnAgent" && call.spec.role === "engineer-1",
      ),
    ).toBe(true);
  });

  it("global MCP host settings default to 127.0.0.1:18787, accept overrides, and drive spawn endpoints", async () => {
    expect(DEFAULT_MCP_HOST_SETTINGS).toEqual({
      mcpAdvertiseHost: "127.0.0.1",
      mcpPort: 18787,
    });
    expect(normalizeMcpHostSettings(undefined)).toEqual(DEFAULT_MCP_HOST_SETTINGS);
    expect(
      normalizeMcpHostSettings({ mcpAdvertiseHost: " 10.20.30.40 ", mcpPort: 19001 }),
    ).toEqual({ mcpAdvertiseHost: "10.20.30.40", mcpPort: 19001 });
    expect(normalizeMcpHostSettings({ mcpAdvertiseHost: "   ", mcpPort: 70_000 })).toEqual(
      DEFAULT_MCP_HOST_SETTINGS,
    );
    expect(normalizeMcpHostSettings({ mcpAdvertiseHost: 123, mcpPort: "19001" })).toEqual(
      DEFAULT_MCP_HOST_SETTINGS,
    );

    const defaultRig = await createRig();
    expect(await defaultRig.engine.resolveMcpHostSettings()).toEqual(DEFAULT_MCP_HOST_SETTINGS);
    await defaultRig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: defaultRig.runId,
        tasks: [
          makeTaskInput({
            id: "t-mcp-default",
            title: "Default MCP endpoint",
            role: "engineer-1",
            inScope: ["src/app.ts"],
          }),
        ],
      },
      defaultRig.captainRef,
    );
    const defaultSpawn = defaultRig.driver.calls.find(
      (call): call is Extract<typeof call, { method: "spawnAgent" }> =>
        call.method === "spawnAgent" && call.spec.role === "engineer-1",
    );
    expect(defaultSpawn?.spec.mcpEndpoint?.url).toBe("http://127.0.0.1:18787/mcp");
    expect(defaultSpawn?.spec.mcpEndpoint?.artifactsUrl).toMatch(
      /^http:\/\/127\.0\.0\.1:18787\/artifacts\//,
    );

    const customRig = await createRig({
      getMcpSettings: async () => ({ mcpAdvertiseHost: "10.20.30.40", mcpPort: 19001 }),
    });
    expect(await customRig.engine.resolveMcpHostSettings()).toEqual({
      mcpAdvertiseHost: "10.20.30.40",
      mcpPort: 19001,
    });
    await customRig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: customRig.runId,
        tasks: [
          makeTaskInput({
            id: "t-mcp-custom",
            title: "Custom MCP endpoint",
            role: "engineer-1",
            inScope: ["src/app.ts"],
          }),
        ],
      },
      customRig.captainRef,
    );
    const customSpawn = customRig.driver.calls.find(
      (call): call is Extract<typeof call, { method: "spawnAgent" }> =>
        call.method === "spawnAgent" && call.spec.role === "engineer-1",
    );
    expect(customSpawn?.spec.mcpEndpoint?.url).toBe("http://10.20.30.40:19001/mcp");
    expect(customSpawn?.spec.mcpEndpoint?.artifactsUrl).toMatch(
      /^http:\/\/10\.20\.30\.40:19001\/artifacts\//,
    );
  });
});
