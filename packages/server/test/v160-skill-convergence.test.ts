import { execFile as execFileCb } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FsStore,
  addTasksToRun,
  buildRunTailInjection,
  discoverSkills,
  resolveRoleAllowedSkills,
} from "@baton/core";
import {
  GitExec,
  KernelVerifier,
  MergeQueue,
  WorktreeManager,
} from "@baton/isolation";
import {
  DEFAULT_STANDARD_TEAM,
  type AgentRef,
  type TeamRole,
  type TeamTopology,
  type WorkspaceRoleSkills,
} from "@baton/protocol";
import {
  MockHostDriver,
  OrchestratorEngine,
  dispatchReadyTasks,
  routeCaptainTool,
  routeMemberTool,
  type EngineDeps,
} from "@baton/server";
import {
  CAPTAIN_REF,
  makeTaskInput,
  makeTeamRole,
  makeTopology,
} from "../../core/test/fixtures.js";

const execFile = promisify(execFileCb);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
  return stdout.trim();
}

async function makeRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "baton-v160-convergence-"));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.name", "Baton v160 Convergence Test"]);
  await git(dir, ["config", "user.email", "v160-convergence@orchestrator.local"]);
  await git(dir, ["config", "commit.gpgsign", "false"]);
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "src", "app.ts"), "export const value = 1;\n", "utf8");
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-m", "initial"]);
  return dir;
}

async function writeSkill(
  repoRoot: string,
  id: string,
  spec: { name?: string; description?: string } = {},
): Promise<void> {
  const dir = path.join(repoRoot, ".baton", "skills", id);
  await fs.mkdir(dir, { recursive: true });
  const frontmatter = [
    "---",
    `name: ${spec.name ?? id}`,
    `description: ${spec.description ?? `${id} description`}`,
    "---",
    "",
    `# ${id}`,
    "",
    `Body for ${id}.`,
    "",
  ].join("\n");
  await fs.writeFile(path.join(dir, "SKILL.md"), frontmatter, "utf8");
}

function convergenceRole(id: string, overrides: Partial<TeamRole> = {}): TeamRole {
  const base: Record<string, Partial<TeamRole>> = {
    engineer: {
      permissions: "write",
      allowBash: true,
      maxConcurrency: 4,
      enabledInModes: ["delegation", "team", "contract"],
    },
    debugger: {
      permissions: "write",
      allowBash: true,
      maxConcurrency: 1,
      enabledInModes: ["team", "contract"],
      whenToUse: "Debugs failing verification attempts.",
    },
    researcher: {
      permissions: "read-only",
      allowBash: false,
      maxConcurrency: 1,
      whenToUse: "Read-only research.",
    },
    reviewer: {
      permissions: "read-only",
      allowBash: false,
      maxConcurrency: 1,
      enabledInModes: ["team", "contract"],
      whenToUse: "Independent reviewer.",
    },
    "researcher-1": {
      permissions: "read-only",
      allowBash: false,
      maxConcurrency: 1,
      enabledInModes: ["delegation", "team", "contract"],
      whenToUse: "Read-only research specialist.",
    },
  };
  return makeTeamRole({ id, ...(base[id] ?? {}), ...overrides });
}

function parsePayload(result: { data?: unknown; text: string }): Record<string, unknown> {
  if (result.data && typeof result.data === "object") {
    return result.data as Record<string, unknown>;
  }
  return JSON.parse(result.text) as Record<string, unknown>;
}

async function setupRig(options: {
  topology?: TeamTopology;
  resolveWorkspaceRoleSkills?: EngineDeps["resolveWorkspaceRoleSkills"];
} = {}) {
  const repoRoot = await makeRepo();
  const topology = options.topology ?? makeTopology();
  const store = new FsStore(path.join(repoRoot, ".baton", "runs"));
  const gitExec = new GitExec();
  const worktrees = new WorktreeManager(gitExec, repoRoot);
  const verifier = new KernelVerifier(gitExec);
  const mergeQueue = new MergeQueue(gitExec, worktrees, repoRoot);
  const driver = new MockHostDriver();
  const engine = new OrchestratorEngine({
    store,
    driver,
    worktrees,
    verifier,
    mergeQueue,
    sweepIntervalMs: 0,
    loadTeams: async () => ({ [topology.name]: topology }),
    resolveWorkspaceRoleSkills: options.resolveWorkspaceRoleSkills,
  });
  await engine.start();
  cleanups.push(async () => {
    await engine.stop();
    await fs.rm(repoRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });
  return { repoRoot, topology, store, gitExec, worktrees, verifier, mergeQueue, driver, engine };
}

type Rig = Awaited<ReturnType<typeof setupRig>>;

async function createRunInRig(
  rig: Rig,
  overrides: Partial<Parameters<OrchestratorEngine["createRun"]>[0]> = {},
) {
  const run = await rig.engine.createRun({
    repoRoot: rig.repoRoot,
    baseBranch: "main",
    teamName: rig.topology.name,
    teamTopology: rig.topology,
    mode: "contract",
    gate: "auto",
    language: "en",
    captainRef: CAPTAIN_REF,
    testAuthorExempt: true,
    integrationSmokeCommands: ['node -e "process.exit(0)"'],
    ...overrides,
  });
  const snapshot = await rig.store.loadSnapshot(run.runId);
  if (snapshot && snapshot.status !== "active") {
    await rig.store.saveSnapshotAtomic({ ...snapshot, status: "active" });
  }
  return run;
}

async function seedTasks(
  rig: Rig,
  runId: string,
  inputs: Parameters<typeof addTasksToRun>[1],
) {
  await rig.store.withRunLock(runId, async () => {
    const state = (await rig.store.loadSnapshot(runId))!;
    const added = addTasksToRun(state, inputs, Date.now());
    expect(added.ok, added.ok ? undefined : added.error.message).toBe(true);
    if (added.ok) {
      await rig.engine.persistAndEmit(added.value.state, added.value.events);
    }
  });
}

function researchTask(
  id: string,
  role: string,
  options: { title?: string; skills?: string[] } = {},
) {
  return makeTaskInput({
    id,
    title: options.title ?? `Research task ${id}`,
    role,
    kind: "research",
    isolation: "read-only",
    inScope: [],
    verifyCommands: [],
    reviewQuorum: 0,
    ...(options.skills !== undefined ? { skills: options.skills } : {}),
  });
}

async function writeFixtures(rig: Rig): Promise<void> {
  await writeSkill(rig.repoRoot, "alpha", {
    name: "Alpha Display",
    description: "ALPHA_DESCRIPTION deterministic skill",
  });
  await writeSkill(rig.repoRoot, "beta", {
    description: "BETA_DESCRIPTION deterministic skill",
  });
  await writeSkill(rig.repoRoot, "gamma", {
    name: "Gamma Secret Display",
    description: "GAMMA_DESCRIPTION deterministic skill",
  });
  await git(rig.repoRoot, ["add", "-A"]);
  await git(rig.repoRoot, ["commit", "-m", "add v160 skill fixtures"]);
}

const cleanups: Array<() => Promise<void>> = [];
const tempCleanups: Array<() => Promise<void>> = [];

describe("Spec v2 skill convergence: Captain flatten, workspace union, roster, hard validation, hot-reuse prompt invariance", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => undefined);
    }
    while (tempCleanups.length > 0) {
      await tempCleanups.pop()!().catch(() => undefined);
    }
  });

  it("flattens Captain skills by locked run mode into RunState.roleSkillMask.captain (delegation L1 vs contract L3)", async () => {
    const topology = DEFAULT_STANDARD_TEAM;
    expect(topology.id).toBe("standard-team");
    expect(topology.skillMaskEnabled).toBe(true);
    expect(topology.captainSkills).toMatchObject({
      delegation: ["billion-context-compression"],
      team: ["billion-context-compression"],
      contract: ["wave-decomposition", "billion-context-compression"],
    });
    const rig = await setupRig({ topology });

    const delegationRun = await createRunInRig(rig, {
      runId: "run-captain-delegation",
      mode: "delegation",
      gate: "auto",
    });
    expect(delegationRun.mode).toBe("delegation");
    const delegationCaptain = delegationRun.roleSkillMask?.["captain"] ?? [];
    expect(delegationCaptain).toEqual(["billion-context-compression"]);
    expect(delegationCaptain).toContain("billion-context-compression");
    expect(delegationCaptain).not.toContain("wave-decomposition");
    expect(
      resolveRoleAllowedSkills({
        role: "captain",
        roleSkillMask: delegationRun.roleSkillMask,
        topology,
      }),
    ).toEqual(["billion-context-compression"]);

    const teamRun = await createRunInRig(rig, {
      runId: "run-captain-team",
      mode: "team",
      gate: "auto",
    });
    expect(teamRun.mode).toBe("team");
    expect(teamRun.roleSkillMask?.["captain"]).toEqual(["billion-context-compression"]);

    const contractRun = await createRunInRig(rig, {
      runId: "run-captain-contract",
      mode: "contract",
      gate: "auto",
    });
    expect(contractRun.mode).toBe("contract");
    const contractCaptain = contractRun.roleSkillMask?.["captain"] ?? [];
    expect(contractCaptain).toEqual([
      "billion-context-compression",
      "wave-decomposition",
    ]);
    expect(contractCaptain).toContain("wave-decomposition");
    expect(contractCaptain).toContain("billion-context-compression");
    expect(
      resolveRoleAllowedSkills({
        role: "captain",
        roleSkillMask: contractRun.roleSkillMask,
        topology,
      }),
    ).toEqual(["billion-context-compression", "wave-decomposition"]);
    const contractSnap = (await rig.store.loadSnapshot(contractRun.runId))!;
    expect(contractSnap.roleSkillMask?.["captain"]).toEqual([
      "billion-context-compression",
      "wave-decomposition",
    ]);

    const noneRun = await createRunInRig(rig, {
      runId: "run-captain-none",
      mode: "none",
      gate: "none",
    });
    expect(noneRun.mode).toBe("none");
    expect(noneRun.roleSkillMask?.["captain"]).toEqual([]);
  });

  it("unions explicit workspaceRoleSkills and auto-resolved workspaceRoleSkills with the team template (dedup + wildcard absorption) and freezes them in RunState.roleSkillMask", async () => {
    const topology = makeTopology({
      id: "workspace-union-team",
      name: "workspace-union-team",
      description: "v1.6 workspace skill union team",
      language: "en",
      defaultGate: "auto",
      skillMaskEnabled: true,
      captainSkills: {
        delegation: ["billion-context-compression"],
        team: ["billion-context-compression"],
        contract: ["wave-decomposition", "billion-context-compression"],
      },
      roles: [
        convergenceRole("engineer", { enabledSkills: ["alpha", "beta"] }),
        convergenceRole("debugger", { enabledSkills: ["alpha"] }),
        convergenceRole("reviewer", { enabledSkills: [] }),
        convergenceRole("researcher", { enabledSkills: ["*"] }),
      ],
    });
    const explicitWorkspaceRoleSkills: WorkspaceRoleSkills = {
      engineer: ["beta", "gamma"],
      debugger: ["*"],
      reviewer: ["delta", "delta"],
      researcher: ["alpha"],
      captain: ["billion-context-compression"],
    };
    const autoWorkspaceRoleSkills: WorkspaceRoleSkills = {
      engineer: ["gamma", "beta"],
      debugger: ["*"],
      reviewer: ["delta"],
      researcher: ["alpha"],
      captain: ["extra-captain", "wave-decomposition"],
    };
    const resolverParamsLog: Array<{
      workspaceId?: string;
      repoRoot: string;
      teamId: string;
    }> = [];
    const resolver = vi.fn(
      async (params: { workspaceId?: string; repoRoot: string; teamId: string }) => {
        resolverParamsLog.push(params);
        return autoWorkspaceRoleSkills;
      },
    );
    const rig = await setupRig({
      topology,
      resolveWorkspaceRoleSkills: resolver,
    });
    await writeFixtures(rig);

    // 1) Explicit workspaceRoleSkills wins and bypasses the resolver.
    const explicitRun = await createRunInRig(rig, {
      runId: "run-ws-union-explicit",
      workspaceRoleSkills: explicitWorkspaceRoleSkills,
    });
    expect(resolver).not.toHaveBeenCalled();
    const expectedExplicitMask = {
      captain: ["billion-context-compression", "wave-decomposition"],
      debugger: ["*"],
      engineer: ["alpha", "beta", "gamma"],
      researcher: ["*"],
      reviewer: ["delta"],
    };
    expect(explicitRun.roleSkillMask).toEqual(expectedExplicitMask);
    expect(explicitRun.roleSkillMask?.["captain"]).toEqual(expectedExplicitMask.captain);
    const explicitSnap = (await rig.store.loadSnapshot(explicitRun.runId))!;
    expect(explicitSnap.roleSkillMask).toEqual(expectedExplicitMask);
    expect(explicitSnap.roleSkillMask?.engineer).toEqual(["alpha", "beta", "gamma"]);
    expect(explicitSnap.roleSkillMask?.debugger).toEqual(["*"]);
    expect(explicitSnap.roleSkillMask?.researcher).toEqual(["*"]);
    expect(explicitSnap.roleSkillMask?.reviewer).toEqual(["delta"]);

    // 2) Auto-resolved workspaceRoleSkills unions with the team template whitelist.
    const autoRun = await createRunInRig(rig, { runId: "run-ws-union-auto" });
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(resolverParamsLog).toEqual([
      {
        workspaceId: "ws-main",
        repoRoot: rig.repoRoot,
        teamId: topology.name,
      },
    ]);
    const expectedAutoMask = {
      captain: [
        "billion-context-compression",
        "extra-captain",
        "wave-decomposition",
      ],
      debugger: ["*"],
      engineer: ["alpha", "beta", "gamma"],
      researcher: ["*"],
      reviewer: ["delta"],
    };
    expect(autoRun.roleSkillMask).toEqual(expectedAutoMask);
    expect(autoRun.roleSkillMask?.["captain"]).toEqual(expectedAutoMask.captain);
    const autoSnap = (await rig.store.loadSnapshot(autoRun.runId))!;
    expect(autoSnap.roleSkillMask).toEqual(expectedAutoMask);
    expect(autoSnap.roleSkillMask?.engineer).toEqual(["alpha", "beta", "gamma"]);
    expect(autoSnap.roleSkillMask?.debugger).toEqual(["*"]);
    expect(autoSnap.roleSkillMask?.researcher).toEqual(["*"]);
    expect(autoSnap.roleSkillMask?.reviewer).toEqual(["delta"]);
  });

  it("exposes each visible role's allowed skill summary in the Captain runtime roster (skills: [...], skills: [*], skills: [])", async () => {
    const topology = makeTopology({
      id: "roster-team",
      name: "roster-team",
      description: "v1.6 Captain roster skill summary team",
      language: "en",
      defaultGate: "auto",
      defaultMode: "contract",
      skillMaskEnabled: true,
      captainSkills: {
        delegation: ["billion-context-compression"],
        team: ["billion-context-compression"],
        contract: ["wave-decomposition", "billion-context-compression"],
      },
      roles: [
        convergenceRole("engineer", { enabledSkills: ["alpha", "beta"] }),
        convergenceRole("researcher", { enabledSkills: ["*"] }),
        convergenceRole("reviewer", { enabledSkills: [] }),
        convergenceRole("specialist", {
          enabledSkills: ["alpha"],
          enabledInModes: [],
        }),
      ],
    });
    const rig = await setupRig({ topology });
    const createRes = await routeCaptainTool(
      rig.engine,
      "orch_run",
      {
        action: "create",
        runId: "run-roster-contract",
        teamName: topology.name,
        mode: "contract",
        gate: "auto",
        language: "en",
        repoRoot: rig.repoRoot,
        baseBranch: "main",
        testAuthorExempt: true,
        integrationSmokeCommands: ['node -e "process.exit(0)"'],
      },
      CAPTAIN_REF,
    );
    expect(createRes.isError, createRes.text).toBeFalsy();
    const payload = parsePayload(createRes);
    const createdRunId = payload.runId as string;
    expect(typeof createdRunId).toBe("string");
    const roster = payload.runTailProtocol;
    expect(typeof roster).toBe("string");
    const rosterText = roster as string;

    // Matches buildRunTailInjection for the same run state + topology.
    const state = (await rig.engine.getRun(createdRunId))!;
    expect(state).not.toBeNull();
    expect(rosterText).toBe(buildRunTailInjection(state, topology));

    const lines = rosterText.split("\n");
    const engineerLine = lines.find((line) => line.startsWith("- Role engineer:"));
    expect(engineerLine).toBeDefined();
    expect(engineerLine).toContain("; skills: [alpha, beta]");
    expect(engineerLine!.endsWith("; skills: [alpha, beta]")).toBe(true);

    const researcherLine = lines.find((line) => line.startsWith("- Role researcher:"));
    expect(researcherLine).toBeDefined();
    expect(researcherLine!.endsWith("; skills: [*]")).toBe(true);

    const reviewerLine = lines.find((line) => line.startsWith("- Role reviewer:"));
    expect(reviewerLine).toBeDefined();
    expect(reviewerLine!.endsWith("; skills: []")).toBe(true);

    expect(rosterText).toContain(
      "Conductor (captain) authorized skills for this run: skills: [billion-context-compression, wave-decomposition]",
    );
    // Opt-in specialist is not visible in contract mode and must not leak into the roster.
    expect(rosterText).not.toContain("- Role specialist:");
  });

  it("hard-validates orch_tasks(create|amend|reassign) skills with ERR_UNKNOWN_SKILL / ERR_SKILL_NOT_ALLOWED, [] clear, undefined inherit, and wildcard/team-off permissiveness", async () => {
    const topology = makeTopology({
      id: "convergence-validation-team",
      name: "convergence-validation-team",
      description: "v1.6 hard validation team",
      language: "en",
      defaultGate: "auto",
      defaultMode: "contract",
      skillMaskEnabled: true,
      captainSkills: {
        delegation: ["billion-context-compression"],
        team: ["billion-context-compression"],
        contract: ["wave-decomposition", "billion-context-compression"],
      },
      roles: [
        convergenceRole("engineer", { enabledSkills: ["alpha", "beta"] }),
        convergenceRole("debugger", { enabledSkills: ["alpha"] }),
        convergenceRole("reviewer", { enabledSkills: ["*"] }),
        convergenceRole("researcher", { enabledSkills: [] }),
      ],
    });
    const rig = await setupRig({ topology });
    await writeFixtures(rig);

    const runA = await createRunInRig(rig, { runId: "run-create-validation" });
    expect(runA.roleSkillMask).toMatchObject({
      engineer: ["alpha", "beta"],
      debugger: ["alpha"],
      reviewer: ["*"],
      researcher: [],
    });

    // ---- 1) orch_tasks(create) hard validation ----
    const unknownEngineer = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "create",
        runId: runA.runId,
        tasks: [researchTask("t-create-unknown", "engineer-1", { skills: ["ghost"] })],
      },
      CAPTAIN_REF,
    );
    expect(unknownEngineer.isError).toBe(true);
    const unknownEngineerPayload = parsePayload(unknownEngineer);
    expect(unknownEngineerPayload.code).toBe("ERR_UNKNOWN_SKILL");
    expect(unknownEngineerPayload.details).toMatchObject({
      runId: runA.runId,
      role: "engineer-1",
      roleFamily: "engineer",
      taskId: "t-create-unknown",
      unknownSkills: ["ghost"],
      allowedSkills: ["alpha", "beta"],
    });
    expect(String(unknownEngineerPayload.hint)).toContain("Discovered ids:");
    expect(String(unknownEngineerPayload.hint)).toContain("ghost");
    expect(String(unknownEngineerPayload.hint)).toContain("\"*\" is not a valid task skill id");
    const unknownNextSteps = (unknownEngineerPayload.nextSteps as string[]).join("\n");
    expect(unknownNextSteps).toContain("omit skills to inherit the role \"engineer-1\" allowlist");
    expect(unknownNextSteps).toContain("pass [] to explicitly clear to 0 skills");
    expect((await rig.engine.getRun(runA.runId))!.tasks["t-create-unknown"]).toBeUndefined();

    // Wildcard role: unknown skill still fails existence check first.
    const unknownWildcard = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "create",
        runId: runA.runId,
        tasks: [researchTask("t-create-unknown-wildcard", "reviewer", { skills: ["ghost"] })],
      },
      CAPTAIN_REF,
    );
    expect(unknownWildcard.isError).toBe(true);
    const unknownWildcardPayload = parsePayload(unknownWildcard);
    expect(unknownWildcardPayload.code).toBe("ERR_UNKNOWN_SKILL");
    expect(unknownWildcardPayload.details).toMatchObject({
      runId: runA.runId,
      taskId: "t-create-unknown-wildcard",
      role: "reviewer",
      roleFamily: "reviewer",
      unknownSkills: ["ghost"],
      allowedSkills: ["*"],
    });
    expect(
      (await rig.engine.getRun(runA.runId))!.tasks["t-create-unknown-wildcard"],
    ).toBeUndefined();

    // Existence check precedes authorization: ["gamma" is known but disallowed, "ghost" unknown].
    const unknownBeforeDisallowed = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "create",
        runId: runA.runId,
        tasks: [researchTask("t-create-unknown-mix", "engineer-1", { skills: ["gamma", "ghost"] })],
      },
      CAPTAIN_REF,
    );
    expect(unknownBeforeDisallowed.isError).toBe(true);
    const mixPayload = parsePayload(unknownBeforeDisallowed);
    expect(mixPayload.code).toBe("ERR_UNKNOWN_SKILL");
    expect(mixPayload.details).toMatchObject({
      runId: runA.runId,
      taskId: "t-create-unknown-mix",
      role: "engineer-1",
      roleFamily: "engineer",
      unknownSkills: ["ghost"],
      allowedSkills: ["alpha", "beta"],
    });
    expect((await rig.engine.getRun(runA.runId))!.tasks["t-create-unknown-mix"]).toBeUndefined();

    // Known but out-of-mask skill -> hard ERR_SKILL_NOT_ALLOWED.
    const disallowedEngineer = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "create",
        runId: runA.runId,
        tasks: [researchTask("t-create-disallowed", "engineer-1", { skills: ["gamma"] })],
      },
      CAPTAIN_REF,
    );
    expect(disallowedEngineer.isError).toBe(true);
    const disallowedPayload = parsePayload(disallowedEngineer);
    expect(disallowedPayload.code).toBe("ERR_SKILL_NOT_ALLOWED");
    expect(disallowedPayload.details).toMatchObject({
      runId: runA.runId,
      taskId: "t-create-disallowed",
      role: "engineer-1",
      roleFamily: "engineer",
      disallowedSkills: ["gamma"],
      unauthorizedSkills: ["gamma"],
      allowedSkills: ["alpha", "beta"],
    });
    expect(String(disallowedPayload.hint)).toContain("Allowed skills for role \"engineer-1\"");
    expect(String(disallowedPayload.hint)).toContain("alpha, beta");
    const disallowedNextSteps = (disallowedPayload.nextSteps as string[]).join("\n");
    expect(disallowedNextSteps).toContain("Call orch_status");
    expect((await rig.engine.getRun(runA.runId))!.tasks["t-create-disallowed"]).toBeUndefined();

    // Zero-mount role hard rejects any skill with explicit 0-skills hint.
    const zeroResearcher = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "create",
        runId: runA.runId,
        tasks: [researchTask("t-create-zero-researcher", "researcher", { skills: ["alpha"] })],
      },
      CAPTAIN_REF,
    );
    expect(zeroResearcher.isError).toBe(true);
    const zeroPayload = parsePayload(zeroResearcher);
    expect(zeroPayload.code).toBe("ERR_SKILL_NOT_ALLOWED");
    expect(zeroPayload.details).toMatchObject({
      runId: runA.runId,
      taskId: "t-create-zero-researcher",
      role: "researcher",
      roleFamily: "researcher",
      disallowedSkills: ["alpha"],
      unauthorizedSkills: ["alpha"],
      allowedSkills: [],
    });
    expect(String(zeroPayload.hint)).toContain("0 skills mounted");
    expect((await rig.engine.getRun(runA.runId))!.tasks["t-create-zero-researcher"]).toBeUndefined();

    // Legal create: allowed list, omitted undefined (inherit), explicit [] (clear).
    const legalCreate = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "create",
        runId: runA.runId,
        tasks: [
          researchTask("t-create-authorized", "engineer-1", { skills: ["alpha", "beta"] }),
          researchTask("t-create-inherit", "engineer-1"),
          researchTask("t-create-clear", "engineer-1", { skills: [] }),
        ],
      },
      CAPTAIN_REF,
    );
    expect(legalCreate.isError, legalCreate.text).toBeFalsy();
    const stateA = (await rig.engine.getRun(runA.runId))!;
    expect(stateA.tasks["t-create-authorized"]!.skills).toEqual(["alpha", "beta"]);
    expect(stateA.tasks["t-create-inherit"]!.skills).toBeUndefined();
    expect(stateA.tasks["t-create-clear"]!.skills).toEqual([]);

    // ---- 2) orch_tasks(amend) hard validation ----
    const runB = await createRunInRig(rig, { runId: "run-amend-validation" });
    await seedTasks(rig, runB.runId, [
      researchTask("t-amend", "engineer-1", { skills: ["alpha"] }),
      researchTask("t-amend-clear", "engineer-1", { skills: ["alpha"] }),
      researchTask("t-amend-inherit", "engineer-1"),
      researchTask("t-amend-role", "engineer-1", { skills: ["beta"] }),
      researchTask("t-amend-role-ok", "engineer-1", { skills: ["alpha"] }),
    ]);

    const amendDisallowed = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "amend",
        runId: runB.runId,
        taskId: "t-amend",
        skills: ["gamma"],
      },
      CAPTAIN_REF,
    );
    expect(amendDisallowed.isError).toBe(true);
    const amendDisallowedPayload = parsePayload(amendDisallowed);
    expect(amendDisallowedPayload.code).toBe("ERR_SKILL_NOT_ALLOWED");
    expect(amendDisallowedPayload.details).toMatchObject({
      runId: runB.runId,
      taskId: "t-amend",
      role: "engineer-1",
      roleFamily: "engineer",
      disallowedSkills: ["gamma"],
      unauthorizedSkills: ["gamma"],
      allowedSkills: ["alpha", "beta"],
    });
    expect(String(amendDisallowedPayload.hint)).toContain("Allowed skills for role \"engineer-1\"");
    let stateB = (await rig.engine.getRun(runB.runId))!;
    expect(stateB.tasks["t-amend"]!.role).toBe("engineer-1");
    expect(stateB.tasks["t-amend"]!.skills).toEqual(["alpha"]);

    const amendUnknown = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "amend",
        runId: runB.runId,
        taskId: "t-amend",
        skills: ["ghost"],
      },
      CAPTAIN_REF,
    );
    expect(amendUnknown.isError).toBe(true);
    const amendUnknownPayload = parsePayload(amendUnknown);
    expect(amendUnknownPayload.code).toBe("ERR_UNKNOWN_SKILL");
    expect(amendUnknownPayload.details).toMatchObject({
      runId: runB.runId,
      taskId: "t-amend",
      role: "engineer-1",
      roleFamily: "engineer",
      unknownSkills: ["ghost"],
      allowedSkills: ["alpha", "beta"],
    });
    stateB = (await rig.engine.getRun(runB.runId))!;
    expect(stateB.tasks["t-amend"]!.skills).toEqual(["alpha"]);

    // Role patch with non-empty effective skills validates against the new role.
    const amendRoleDenied = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "amend",
        runId: runB.runId,
        taskId: "t-amend-role",
        role: "debugger",
      },
      CAPTAIN_REF,
    );
    expect(amendRoleDenied.isError).toBe(true);
    const amendRolePayload = parsePayload(amendRoleDenied);
    expect(amendRolePayload.code).toBe("ERR_SKILL_NOT_ALLOWED");
    expect(amendRolePayload.details).toMatchObject({
      runId: runB.runId,
      taskId: "t-amend-role",
      role: "debugger",
      roleFamily: "debugger",
      disallowedSkills: ["beta"],
      unauthorizedSkills: ["beta"],
      allowedSkills: ["alpha"],
    });
    stateB = (await rig.engine.getRun(runB.runId))!;
    expect(stateB.tasks["t-amend-role"]!.role).toBe("engineer-1");
    expect(stateB.tasks["t-amend-role"]!.skills).toEqual(["beta"]);

    const amendAllowed = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "amend",
        runId: runB.runId,
        taskId: "t-amend",
        skills: ["alpha", "beta"],
      },
      CAPTAIN_REF,
    );
    expect(amendAllowed.isError, amendAllowed.text).toBeFalsy();
    stateB = (await rig.engine.getRun(runB.runId))!;
    expect(stateB.tasks["t-amend"]!.skills).toEqual(["alpha", "beta"]);

    // Explicit [] clears task.skills to 0.
    const amendClear = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "amend",
        runId: runB.runId,
        taskId: "t-amend-clear",
        skills: [],
      },
      CAPTAIN_REF,
    );
    expect(amendClear.isError, amendClear.text).toBeFalsy();
    stateB = (await rig.engine.getRun(runB.runId))!;
    expect(stateB.tasks["t-amend-clear"]!.skills).toEqual([]);

    // Omitted skills (undefined) preserves inherited undefined semantics.
    const amendInherit = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "amend",
        runId: runB.runId,
        taskId: "t-amend-inherit",
        acceptance: ["Updated acceptance"],
      },
      CAPTAIN_REF,
    );
    expect(amendInherit.isError, amendInherit.text).toBeFalsy();
    stateB = (await rig.engine.getRun(runB.runId))!;
    expect(stateB.tasks["t-amend-inherit"]!.skills).toBeUndefined();
    expect(stateB.tasks["t-amend-inherit"]!.acceptance).toEqual(["Updated acceptance"]);

    // Role patch with allowed non-empty skills preserves skills verbatim.
    const amendRoleAllowed = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "amend",
        runId: runB.runId,
        taskId: "t-amend-role-ok",
        role: "debugger",
      },
      CAPTAIN_REF,
    );
    expect(amendRoleAllowed.isError, amendRoleAllowed.text).toBeFalsy();
    stateB = (await rig.engine.getRun(runB.runId))!;
    expect(stateB.tasks["t-amend-role-ok"]!.role).toBe("debugger");
    expect(stateB.tasks["t-amend-role-ok"]!.skills).toEqual(["alpha"]);

    // ---- 3) orch_tasks(reassign) hard validation ----
    const runC = await createRunInRig(rig, { runId: "run-reassign-validation" });
    await seedTasks(rig, runC.runId, [
      researchTask("t-reassign-debugger", "engineer-1", { skills: ["alpha", "beta"] }),
      researchTask("t-reassign-researcher", "engineer-1", { skills: ["alpha"] }),
      researchTask("t-reassign-ok", "engineer-1", { skills: ["alpha"] }),
      researchTask("t-reassign-clear", "engineer-1", { skills: [] }),
      researchTask("t-reassign-inherit", "engineer-1"),
      researchTask("t-reassign-wildcard", "engineer-1", { skills: ["gamma"] }),
      researchTask("t-reassign-unknown", "engineer-1", { skills: ["ghost"] }),
      researchTask("t-reassign-wildcard-unknown", "engineer-1", { skills: ["ghost"] }),
    ]);
    const warnSpy = vi.spyOn(rig.engine.logger, "warn");

    const reassignDebugger = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "reassign",
        runId: runC.runId,
        taskId: "t-reassign-debugger",
        targetRole: "debugger",
        reason: "CI failure triage",
      },
      CAPTAIN_REF,
    );
    expect(reassignDebugger.isError).toBe(true);
    const reassignDebuggerPayload = parsePayload(reassignDebugger);
    expect(reassignDebuggerPayload.code).toBe("ERR_SKILL_NOT_ALLOWED");
    expect(reassignDebuggerPayload.details).toMatchObject({
      runId: runC.runId,
      taskId: "t-reassign-debugger",
      role: "debugger",
      roleFamily: "debugger",
      disallowedSkills: ["beta"],
      unauthorizedSkills: ["beta"],
      allowedSkills: ["alpha"],
    });
    let stateC = (await rig.engine.getRun(runC.runId))!;
    expect(stateC.tasks["t-reassign-debugger"]!.role).toBe("engineer-1");
    expect(stateC.tasks["t-reassign-debugger"]!.skills).toEqual(["alpha", "beta"]);

    const reassignResearcher = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "reassign",
        runId: runC.runId,
        taskId: "t-reassign-researcher",
        targetRole: "researcher",
        reason: "Research follow-up",
      },
      CAPTAIN_REF,
    );
    expect(reassignResearcher.isError).toBe(true);
    const reassignResearcherPayload = parsePayload(reassignResearcher);
    expect(reassignResearcherPayload.code).toBe("ERR_SKILL_NOT_ALLOWED");
    expect(reassignResearcherPayload.details).toMatchObject({
      runId: runC.runId,
      taskId: "t-reassign-researcher",
      role: "researcher",
      roleFamily: "researcher",
      disallowedSkills: ["alpha"],
      unauthorizedSkills: ["alpha"],
      allowedSkills: [],
    });
    expect(String(reassignResearcherPayload.hint)).toContain("0 skills mounted");
    stateC = (await rig.engine.getRun(runC.runId))!;
    expect(stateC.tasks["t-reassign-researcher"]!.role).toBe("engineer-1");
    expect(stateC.tasks["t-reassign-researcher"]!.skills).toEqual(["alpha"]);

    // Unknown-skill task fixtures seeded over the DAG bypassing add validation are
    // still hard-rejected on reassign (to a concrete role and to a wildcard role).
    const reassignUnknown = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "reassign",
        runId: runC.runId,
        taskId: "t-reassign-unknown",
        targetRole: "debugger",
        reason: "CI triage",
      },
      CAPTAIN_REF,
    );
    expect(reassignUnknown.isError).toBe(true);
    const reassignUnknownPayload = parsePayload(reassignUnknown);
    expect(reassignUnknownPayload.code).toBe("ERR_UNKNOWN_SKILL");
    expect(reassignUnknownPayload.details).toMatchObject({
      runId: runC.runId,
      taskId: "t-reassign-unknown",
      role: "debugger",
      roleFamily: "debugger",
      unknownSkills: ["ghost"],
      allowedSkills: ["alpha"],
    });
    stateC = (await rig.engine.getRun(runC.runId))!;
    expect(stateC.tasks["t-reassign-unknown"]!.role).toBe("engineer-1");
    expect(stateC.tasks["t-reassign-unknown"]!.skills).toEqual(["ghost"]);

    const reassignWildcardUnknown = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "reassign",
        runId: runC.runId,
        taskId: "t-reassign-wildcard-unknown",
        targetRole: "reviewer",
        reason: "Wildcard review",
      },
      CAPTAIN_REF,
    );
    expect(reassignWildcardUnknown.isError).toBe(true);
    const reassignWildcardUnknownPayload = parsePayload(reassignWildcardUnknown);
    expect(reassignWildcardUnknownPayload.code).toBe("ERR_UNKNOWN_SKILL");
    expect(reassignWildcardUnknownPayload.details).toMatchObject({
      runId: runC.runId,
      taskId: "t-reassign-wildcard-unknown",
      role: "reviewer",
      roleFamily: "reviewer",
      unknownSkills: ["ghost"],
      allowedSkills: ["*"],
    });
    stateC = (await rig.engine.getRun(runC.runId))!;
    expect(stateC.tasks["t-reassign-wildcard-unknown"]!.role).toBe("engineer-1");

    // Allowed reassignments preserve task.skills verbatim, including [] and undefined.
    const reassignOk = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "reassign",
        runId: runC.runId,
        taskId: "t-reassign-ok",
        targetRole: "debugger",
        reason: "CI failure triage",
      },
      CAPTAIN_REF,
    );
    expect(reassignOk.isError, reassignOk.text).toBeFalsy();
    expect(parsePayload(reassignOk).warnings).toBeUndefined();
    stateC = (await rig.engine.getRun(runC.runId))!;
    expect(stateC.tasks["t-reassign-ok"]!.role).toBe("debugger");
    expect(stateC.tasks["t-reassign-ok"]!.skills).toEqual(["alpha"]);

    const reassignClear = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "reassign",
        runId: runC.runId,
        taskId: "t-reassign-clear",
        targetRole: "researcher",
        reason: "Explicit zero-skill research",
      },
      CAPTAIN_REF,
    );
    expect(reassignClear.isError, reassignClear.text).toBeFalsy();
    stateC = (await rig.engine.getRun(runC.runId))!;
    expect(stateC.tasks["t-reassign-clear"]!.role).toBe("researcher");
    expect(stateC.tasks["t-reassign-clear"]!.skills).toEqual([]);

    const reassignInherit = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "reassign",
        runId: runC.runId,
        taskId: "t-reassign-inherit",
        targetRole: "debugger",
        reason: "CI triage inheriting role skills",
      },
      CAPTAIN_REF,
    );
    expect(reassignInherit.isError, reassignInherit.text).toBeFalsy();
    stateC = (await rig.engine.getRun(runC.runId))!;
    expect(stateC.tasks["t-reassign-inherit"]!.role).toBe("debugger");
    expect(stateC.tasks["t-reassign-inherit"]!.skills).toBeUndefined();

    const reassignWildcard = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "reassign",
        runId: runC.runId,
        taskId: "t-reassign-wildcard",
        targetRole: "reviewer",
        reason: "Wildcard role accepts discovered skill",
      },
      CAPTAIN_REF,
    );
    expect(reassignWildcard.isError, reassignWildcard.text).toBeFalsy();
    stateC = (await rig.engine.getRun(runC.runId))!;
    expect(stateC.tasks["t-reassign-wildcard"]!.role).toBe("reviewer");
    expect(stateC.tasks["t-reassign-wildcard"]!.skills).toEqual(["gamma"]);

    const intersectionWarns = warnSpy.mock.calls.filter(
      (call) => call[0] === "captain-tool" && call[1] === "skill_mask_intersection",
    );
    expect(intersectionWarns).toHaveLength(0);

    // ---- 4) TeamTopology.skillMaskEnabled = false permits all discovered skills ----
    const offTopology = makeTopology({
      id: "convergence-off-team",
      name: "convergence-off-team",
      description: "v1.6 unmasked team",
      language: "en",
      defaultGate: "auto",
      defaultMode: "contract",
      skillMaskEnabled: false,
      captainSkills: {
        delegation: ["billion-context-compression"],
        team: ["billion-context-compression"],
        contract: ["wave-decomposition", "billion-context-compression"],
      },
      roles: [
        convergenceRole("engineer", { enabledSkills: ["alpha"] }),
        convergenceRole("researcher", { enabledSkills: [] }),
      ],
    });
    const rigOff = await setupRig({ topology: offTopology });
    await writeFixtures(rigOff);
    const runOff = await createRunInRig(rigOff, { runId: "run-convergence-off" });
    expect(runOff.roleSkillMask).toEqual({});

    const offUnknown = await routeCaptainTool(
      rigOff.engine,
      "orch_tasks",
      {
        action: "create",
        runId: runOff.runId,
        tasks: [researchTask("t-off-unknown", "engineer-1", { skills: ["ghost"] })],
      },
      CAPTAIN_REF,
    );
    expect(offUnknown.isError).toBe(true);
    const offUnknownPayload = parsePayload(offUnknown);
    expect(offUnknownPayload.code).toBe("ERR_UNKNOWN_SKILL");
    expect(offUnknownPayload.details).toMatchObject({
      runId: runOff.runId,
      taskId: "t-off-unknown",
      role: "engineer-1",
      roleFamily: "engineer",
      unknownSkills: ["ghost"],
      allowedSkills: ["alpha"],
    });
    expect((await rigOff.engine.getRun(runOff.runId))!.tasks["t-off-unknown"]).toBeUndefined();

    const offCreate = await routeCaptainTool(
      rigOff.engine,
      "orch_tasks",
      {
        action: "create",
        runId: runOff.runId,
        tasks: [researchTask("t-off-created", "engineer-1", { skills: ["gamma"] })],
      },
      CAPTAIN_REF,
    );
    expect(offCreate.isError, offCreate.text).toBeFalsy();
    expect(
      (await rigOff.engine.getRun(runOff.runId))!.tasks["t-off-created"]!.skills,
    ).toEqual(["gamma"]);

    await seedTasks(rigOff, runOff.runId, [
      researchTask("t-off-reassign", "engineer-1", { skills: ["gamma"] }),
    ]);
    const offReassign = await routeCaptainTool(
      rigOff.engine,
      "orch_tasks",
      {
        action: "reassign",
        runId: runOff.runId,
        taskId: "t-off-reassign",
        targetRole: "researcher",
        reason: "Unmasked team allows any discovered skill",
      },
      CAPTAIN_REF,
    );
    expect(offReassign.isError, offReassign.text).toBeFalsy();
    const offState = (await rigOff.engine.getRun(runOff.runId))!;
    expect(offState.tasks["t-off-reassign"]!.role).toBe("researcher");
    expect(offState.tasks["t-off-reassign"]!.skills).toEqual(["gamma"]);
  });

  it("hot-reuses a subagent across undefined -> [codebase-mapping] -> [] TaskContract.skills while keeping Turn 0 system prompt bytes identical and enforcing narrowing at runtime", async () => {
    const topology = makeTopology({
      id: "hot-reuse-team",
      name: "hot-reuse-team",
      description: "v1.6 hot reuse convergence team",
      language: "en",
      defaultGate: "auto",
      defaultMode: "contract",
      skillMaskEnabled: true,
      captainSkills: {
        delegation: ["billion-context-compression"],
        team: ["billion-context-compression"],
        contract: ["wave-decomposition", "billion-context-compression"],
      },
      roles: [
        convergenceRole("researcher-1", {
          enabledSkills: ["alpha", "codebase-mapping"],
        }),
        convergenceRole("engineer", {
          enabledSkills: ["alpha", "codebase-mapping"],
        }),
        convergenceRole("reviewer", { enabledSkills: [] }),
      ],
    });
    const rig = await setupRig({ topology });
    await writeSkill(rig.repoRoot, "alpha", {
      description: "ALPHA_DESCRIPTION deterministic skill",
    });
    await writeSkill(rig.repoRoot, "codebase-mapping", {
      description: "CODEBASE_MAPPING_DESCRIPTION deterministic skill",
    });
    await git(rig.repoRoot, ["add", "-A"]);
    await git(rig.repoRoot, ["commit", "-m", "add hot reuse skill fixtures"]);

    const run = await createRunInRig(rig, {
      runId: "run-hot-reuse",
      language: "en",
    });
    expect(run.roleSkillMask?.["researcher-1"]).toEqual(["alpha", "codebase-mapping"]);

    type SpawnCall = Extract<
      MockHostDriver["calls"][number],
      { method: "spawnAgent" }
    >;
    type SendCall = Extract<
      MockHostDriver["calls"][number],
      { method: "sendMessage" }
    >;
    const researcherSpawns = (): SpawnCall[] =>
      rig.driver.calls.filter(
        (call): call is SpawnCall =>
          call.method === "spawnAgent" && call.spec.role === "researcher-1",
      );

    // ---- Task A: skills undefined (inherit role allowlist) ----
    await seedTasks(rig, run.runId, [
      researchTask("t-hot-a", "researcher-1", { title: "Hot reuse task A" }),
    ]);
    await dispatchReadyTasks(rig.engine, run.runId);
    let state = (await rig.engine.getRun(run.runId))!;
    const ref = state.members["researcher-1"]!.agentRef;
    const attA = state.tasks["t-hot-a"]!.activeAttemptId!;
    expect(state.tasks["t-hot-a"]!.status).toBe("doing");
    expect(state.members["researcher-1"]!.transportMode).toBe("direct-mcp");

    expect(researcherSpawns()).toHaveLength(1);
    const spawnCall = researcherSpawns()[0]!;
    const baselineSystemPrompt = spawnCall.spec.systemPrompt;
    const baselineSha256 = createHash("sha256")
      .update(Buffer.from(baselineSystemPrompt, "utf8"))
      .digest("hex");
    const baselineHeaderBytes = Buffer.from(baselineSystemPrompt, "utf8");
    expect(baselineSystemPrompt).toContain(
      "### Authorized skill index (read-only summaries; call member_skill(action=\"read\", id=...) for full instructions)",
    );
    expect(baselineSystemPrompt).toContain("- alpha: ALPHA_DESCRIPTION deterministic skill");
    expect(baselineSystemPrompt).toContain(
      "- codebase-mapping: CODEBASE_MAPPING_DESCRIPTION deterministic skill",
    );
    expect(baselineSystemPrompt).not.toContain("Task-level skill narrowing");

    const listA = await routeMemberTool(
      rig.engine,
      "member_skill",
      { runId: run.runId, action: "list" },
      ref,
    );
    expect(listA.isError, listA.text).toBeFalsy();
    const idsA = ((parsePayload(listA).skills as Array<{ id: string }>) ?? [])
      .map((skill) => skill.id)
      .sort();
    expect(idsA).toEqual(["alpha", "codebase-mapping"]);
    const readAlphaA = await routeMemberTool(
      rig.engine,
      "member_skill",
      { runId: run.runId, action: "read", id: "alpha" },
      ref,
    );
    expect(readAlphaA.isError, readAlphaA.text).toBeFalsy();
    expect(parsePayload(readAlphaA).id).toBe("alpha");
    const readBaseA = await routeMemberTool(
      rig.engine,
      "member_skill",
      { runId: run.runId, action: "read", id: "codebase-mapping" },
      ref,
    );
    expect(readBaseA.isError, readBaseA.text).toBeFalsy();

    // Complete task A and return the mock agent to idle so the next dispatch can reuse it.
    const doneA = await routeMemberTool(
      rig.engine,
      "member_task",
      {
        action: "done",
        runId: run.runId,
        taskId: "t-hot-a",
        attemptId: attA,
        summary: "Hot reuse task A complete",
      },
      ref,
    );
    expect(doneA.isError, doneA.text).toBe(false);
    rig.driver.emitTurnFinished(ref);
    // Let the event-driven idle state settle before dispatching task B.
    await new Promise((resolve) => setTimeout(resolve, 0));
    state = (await rig.engine.getRun(run.runId))!;
    expect(state.members["researcher-1"]!.state).toBe("idle");

    // ---- Task B: skills ["codebase-mapping"] ----
    await seedTasks(rig, run.runId, [
      researchTask("t-hot-b", "researcher-1", {
        title: "Hot reuse task B",
        skills: ["codebase-mapping"],
      }),
    ]);
    await dispatchReadyTasks(rig.engine, run.runId);
    state = (await rig.engine.getRun(run.runId))!;
    const attB = state.tasks["t-hot-b"]!.activeAttemptId!;
    expect(state.members["researcher-1"]!.agentRef.agentId).toBe(ref.agentId);
    expect(state.members["researcher-1"]!.state).toBe("working");
    expect(state.tasks["t-hot-b"]!.status).toBe("doing");
    expect(researcherSpawns()).toHaveLength(1);
    expect(
      rig.driver.calls.filter(
        (call) => call.method === "archiveAgent" && call.agentRef.agentId === ref.agentId,
      ),
    ).toHaveLength(0);

    const sendsForB = rig.driver.calls.filter(
      (call): call is SendCall =>
        call.method === "sendMessage" && call.agentRef.agentId === ref.agentId,
    );
    expect(sendsForB).toHaveLength(1);
    const messageB = sendsForB[0]!.text;
    expect(messageB).toContain("Task-level skill narrowing");
    expect(messageB).toContain("[codebase-mapping]");
    expect(messageB).toContain("never rewrites your Turn 0 system prompt");
    expect(messageB).toContain("This task assigns skills: codebase-mapping.");
    expect(messageB).not.toContain("Authorized skill index");

    // Turn 0 system prompt bytes are unchanged: no respawn and same string/hash.
    expect(researcherSpawns()).toHaveLength(1);
    expect(researcherSpawns()[0]!.spec.systemPrompt).toBe(baselineSystemPrompt);
    expect(
      createHash("sha256")
        .update(Buffer.from(researcherSpawns()[0]!.spec.systemPrompt, "utf8"))
        .digest("hex"),
    ).toBe(baselineSha256);
    expect(
      Buffer.compare(
        baselineHeaderBytes,
        Buffer.from(researcherSpawns()[0]!.spec.systemPrompt, "utf8"),
      ),
    ).toBe(0);

    // Runtime task narrowing for B.
    const listB = await routeMemberTool(
      rig.engine,
      "member_skill",
      { runId: run.runId, action: "list" },
      ref,
    );
    expect(listB.isError, listB.text).toBeFalsy();
    const idsB = ((parsePayload(listB).skills as Array<{ id: string }>) ?? []).map(
      (skill) => skill.id,
    );
    expect(idsB).toEqual(["codebase-mapping"]);
    const readBaseB = await routeMemberTool(
      rig.engine,
      "member_skill",
      { runId: run.runId, action: "read", id: "codebase-mapping" },
      ref,
    );
    expect(readBaseB.isError, readBaseB.text).toBeFalsy();
    const deniedAlphaB = await routeMemberTool(
      rig.engine,
      "member_skill",
      { runId: run.runId, action: "read", id: "alpha" },
      ref,
    );
    expect(deniedAlphaB.isError).toBe(true);
    const deniedAlphaPayloadB = parsePayload(deniedAlphaB);
    expect(deniedAlphaPayloadB.code).toBe("ERR_PERMISSION_DENIED");
    expect(deniedAlphaPayloadB.message).toBe(
      "Skill access denied: requested skill or file path is not authorized.",
    );
    const deniedAlphaSerializedB = JSON.stringify(deniedAlphaPayloadB);
    expect(deniedAlphaSerializedB).not.toContain("alpha");
    expect(deniedAlphaSerializedB).not.toContain(rig.repoRoot);
    expect(deniedAlphaSerializedB).not.toContain("allowedSkills");
    expect(deniedAlphaSerializedB).not.toContain("activeAttemptId");

    const doneB = await routeMemberTool(
      rig.engine,
      "member_task",
      {
        action: "done",
        runId: run.runId,
        taskId: "t-hot-b",
        attemptId: attB,
        summary: "Hot reuse task B complete",
      },
      ref,
    );
    expect(doneB.isError, doneB.text).toBe(false);
    rig.driver.emitTurnFinished(ref);
    await new Promise((resolve) => setTimeout(resolve, 0));
    state = (await rig.engine.getRun(run.runId))!;
    expect(state.members["researcher-1"]!.state).toBe("idle");

    // ---- Task C: skills [] (explicit 0 skills) ----
    const sendCountBeforeC = rig.driver.calls.filter(
      (call) => call.method === "sendMessage" && call.agentRef.agentId === ref.agentId,
    ).length;
    await seedTasks(rig, run.runId, [
      researchTask("t-hot-c", "researcher-1", {
        title: "Hot reuse task C",
        skills: [],
      }),
    ]);
    await dispatchReadyTasks(rig.engine, run.runId);
    state = (await rig.engine.getRun(run.runId))!;
    expect(state.members["researcher-1"]!.agentRef.agentId).toBe(ref.agentId);
    expect(state.tasks["t-hot-c"]!.status).toBe("doing");
    expect(researcherSpawns()).toHaveLength(1);
    expect(
      rig.driver.calls.filter(
        (call) => call.method === "archiveAgent" && call.agentRef.agentId === ref.agentId,
      ),
    ).toHaveLength(0);

    const sendsAfterC = rig.driver.calls.filter(
      (call): call is SendCall =>
        call.method === "sendMessage" && call.agentRef.agentId === ref.agentId,
    );
    expect(sendsAfterC).toHaveLength(sendCountBeforeC + 1);
    const messageC = sendsAfterC[sendsAfterC.length - 1]!.text;
    expect(messageC).not.toContain("Task-level skill narrowing");
    expect(messageC).not.toContain("Assigned skills");
    expect(messageC).not.toContain("Authorized skill index");

    // Turn 0 system prompt still byte-identical; no respawn/rebuild.
    expect(researcherSpawns()).toHaveLength(1);
    expect(researcherSpawns()[0]!.spec.systemPrompt).toBe(baselineSystemPrompt);
    expect(
      createHash("sha256")
        .update(Buffer.from(researcherSpawns()[0]!.spec.systemPrompt, "utf8"))
        .digest("hex"),
    ).toBe(baselineSha256);
    expect(
      Buffer.compare(
        baselineHeaderBytes,
        Buffer.from(researcherSpawns()[0]!.spec.systemPrompt, "utf8"),
      ),
    ).toBe(0);

    // Runtime explicit-zero gate for C: list empty, every read denied without leaking ids.
    const listC = await routeMemberTool(
      rig.engine,
      "member_skill",
      { runId: run.runId, action: "list" },
      ref,
    );
    expect(listC.isError, listC.text).toBeFalsy();
    expect(parsePayload(listC).skills).toEqual([]);
    const deniedBaseC = await routeMemberTool(
      rig.engine,
      "member_skill",
      { runId: run.runId, action: "read", id: "codebase-mapping" },
      ref,
    );
    expect(deniedBaseC.isError).toBe(true);
    const deniedBasePayloadC = parsePayload(deniedBaseC);
    expect(deniedBasePayloadC.code).toBe("ERR_PERMISSION_DENIED");
    expect(deniedBasePayloadC.message).toBe(
      "Skill access denied: requested skill or file path is not authorized.",
    );
    const deniedBaseSerializedC = JSON.stringify(deniedBasePayloadC);
    expect(deniedBaseSerializedC).not.toContain("codebase-mapping");
    expect(deniedBaseSerializedC).not.toContain(rig.repoRoot);
    expect(deniedBaseC.text).not.toContain("codebase-mapping");
    const deniedAlphaC = await routeMemberTool(
      rig.engine,
      "member_skill",
      { runId: run.runId, action: "read", id: "alpha" },
      ref,
    );
    expect(deniedAlphaC.isError).toBe(true);
    expect(parsePayload(deniedAlphaC).code).toBe("ERR_PERMISSION_DENIED");
    expect(deniedAlphaC.text).not.toContain("alpha");
    expect(JSON.stringify(parsePayload(deniedAlphaC))).not.toContain(rig.repoRoot);
  });
});
