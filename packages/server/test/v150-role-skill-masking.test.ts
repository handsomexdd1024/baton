import { execFile as execFileCb } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FsStore,
  addTasksToRun,
  buildMemberSystemPrompt,
  buildStaticCaptainSystemPrompt,
  discoverSkills,
  isRoleEnabledForRun,
  issueLease,
  readAuthorizedSkillFile,
  resolveRoleAllowedSkills,
  resumePausedRun,
} from "@baton/core";
import {
  GitExec,
  KernelVerifier,
  MergeQueue,
  WorktreeManager,
} from "@baton/isolation";
import type {
  AgentRef,
  TeamTopology,
  TeamRole,
} from "@baton/protocol";
import {
  MockHostDriver,
  OrchestratorEngine,
  applyRemediation,
  dispatchReadyTasks,
  remediateMemberError,
  routeCaptainTool,
  routeMemberTool,
  verifyAndCompleteTask,
} from "@baton/server";
import {
  CAPTAIN_REF,
  makeMember,
  makeRunState,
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "baton-v150-skill-mask-"));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.name", "Baton v150 Skills Test"]);
  await git(dir, ["config", "user.email", "v150-skills@orchestrator.local"]);
  await git(dir, ["config", "commit.gpgsign", "false"]);
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "src", "app.ts"), "export const value = 1;\n", "utf8");
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-m", "initial"]);
  return dir;
}

interface SkillSpec {
  name?: string;
  description?: string;
  files?: Record<string, string>;
}

async function writeSkill(repoRoot: string, id: string, spec: SkillSpec = {}): Promise<string> {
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
  for (const [rel, content] of Object.entries(spec.files ?? {})) {
    const target = path.join(dir, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, "utf8");
  }
  return dir;
}

function skillRole(
  id: string,
  overrides: Partial<TeamRole> = {},
): TeamRole {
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
    specialist: {
      permissions: "write",
      allowBash: true,
      maxConcurrency: 1,
      enabledInModes: [],
      whenToUse: "Opt-in specialist preserved by explicit enabledRoles.",
    },
  };
  return makeTeamRole({ id, ...(base[id] ?? {}), ...overrides });
}

function skillTopology(options: {
  engineerSkills?: string[];
  debuggerSkills?: string[];
  researcherSkills?: string[];
  specialistSkills?: string[];
} = {}): TeamTopology {
  const roles: TeamRole[] = [
    skillRole("engineer", options.engineerSkills !== undefined
      ? { enabledSkills: options.engineerSkills }
      : {}),
    skillRole("debugger", options.debuggerSkills !== undefined
      ? { enabledSkills: options.debuggerSkills }
      : {}),
    skillRole("researcher", options.researcherSkills !== undefined
      ? { enabledSkills: options.researcherSkills }
      : {}),
    skillRole("reviewer"),
    skillRole("specialist", options.specialistSkills !== undefined
      ? { enabledSkills: options.specialistSkills }
      : {}),
  ];
  return makeTopology({
    id: "skill-team",
    name: "skill-team",
    description: "v1.5 skill mask test topology",
    language: "en",
    defaultGate: "auto",
    roles,
  });
}

function parsePayload(result: { data?: unknown; text: string }): Record<string, unknown> {
  if (result.data && typeof result.data === "object") {
    return result.data as Record<string, unknown>;
  }
  return JSON.parse(result.text) as Record<string, unknown>;
}

async function setupRig(options: { topology?: TeamTopology } = {}) {
  const repoRoot = await makeRepo();
  const topology = options.topology ?? skillTopology();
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
    if (!added.ok) return;
    await rig.engine.persistAndEmit(added.value.state, added.value.events);
  });
}

const cleanups: Array<() => Promise<void>> = [];

describe("v1.5.0 role-Skill masking and Conductor recovery", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it("createRun freezes roleSkillMask with unset/empty enabledSkills as zero skills and applies launch overrides", async () => {
    const topology = skillTopology({
      researcherSkills: ["beta", "alpha", "alpha"],
      specialistSkills: ["alpha"],
    });
    const rig = await setupRig({ topology });

    const overridden = await createRunInRig(rig, {
      runId: "run-mask-override",
      enabledRoles: ["engineer", "debugger", "researcher", "reviewer", "specialist"],
      roleSkillMask: { engineer: ["gamma", "alpha"], debugger: [] },
    });
    expect(overridden.roleSkillMask).toEqual({
      captain: [],
      debugger: [],
      engineer: ["alpha", "gamma"],
      researcher: ["alpha", "beta"],
      reviewer: [],
      specialist: ["alpha"],
    });
    expect(overridden.roleSkillMask?.engineer).toEqual(["alpha", "gamma"]);

    const seeded = await createRunInRig(rig, { runId: "run-mask-unset" });
    expect(seeded.roleSkillMask).toEqual({
      captain: [],
      debugger: [],
      engineer: [],
      researcher: ["alpha", "beta"],
      reviewer: [],
      specialist: ["alpha"],
    });
    expect(resolveRoleAllowedSkills({
      role: "engineer-1",
      roleSkillMask: seeded.roleSkillMask,
      topology,
    })).toEqual([]);
    expect(resolveRoleAllowedSkills({
      role: "debugger",
      roleSkillMask: seeded.roleSkillMask,
      topology,
    })).toEqual([]);
    expect(resolveRoleAllowedSkills({
      role: "researcher-2",
      roleSkillMask: seeded.roleSkillMask,
      topology,
    })).toEqual(["alpha", "beta"]);
  });

  it("createRun freezes bounded enabledRoles: explicit specialist preserved, empty non-L0 rejected, L0 fail-closed", async () => {
    const topology = skillTopology({ specialistSkills: ["alpha"] });
    const rig = await setupRig({ topology });

    const specialistOnly = await createRunInRig(rig, {
      runId: "run-enabled-specialist",
      enabledRoles: ["specialist"],
    });
    expect(specialistOnly.enabledRoles).toEqual(["specialist"]);
    expect(specialistOnly.enabledRolesBounded).toBe(true);
    expect(isRoleEnabledForRun(specialistOnly, "specialist")).toBe(true);
    expect(isRoleEnabledForRun(specialistOnly, "engineer")).toBe(false);
    expect(isRoleEnabledForRun(specialistOnly, "reviewer-1")).toBe(false);
    expect(specialistOnly.roleSkillMask?.specialist).toEqual(["alpha"]);

    await expect(createRunInRig(rig, {
      runId: "run-enabled-empty",
      mode: "contract",
      enabledRoles: [],
    })).rejects.toThrow(/ERR_CONTRACT_VIOLATION/);

    const l0 = await createRunInRig(rig, {
      runId: "run-enabled-l0",
      mode: "none",
      gate: "auto",
    });
    expect(l0.enabledRoles).toEqual([]);
    expect(l0.enabledRolesBounded).toBe(true);
    expect(isRoleEnabledForRun(l0, "engineer")).toBe(false);
    expect(isRoleEnabledForRun(l0, "reviewer")).toBe(false);

    const l0Explicit = await createRunInRig(rig, {
      runId: "run-enabled-l0-explicit",
      mode: "none",
      gate: "auto",
      enabledRoles: [],
    });
    expect(l0Explicit.enabledRoles).toEqual([]);
    expect(l0Explicit.enabledRolesBounded).toBe(true);
    expect(isRoleEnabledForRun(l0Explicit, "engineer")).toBe(false);

    const defaults = await createRunInRig(rig, { runId: "run-enabled-defaults" });
    expect(defaults.enabledRolesBounded).toBe(true);
    expect(defaults.enabledRoles).toEqual(
      expect.arrayContaining(["engineer", "debugger", "researcher", "reviewer"]),
    );
    expect(defaults.enabledRoles).not.toContain("specialist");
  });

  it("orch_run(create) forwards roleSkillMask override and freezes topology defaults", async () => {
    const topology = skillTopology({
      engineerSkills: ["alpha"],
      debuggerSkills: ["alpha"],
    });
    const rig = await setupRig({ topology });

    const created = await routeCaptainTool(rig.engine, "orch_run", {
      action: "create",
      teamName: topology.name,
      mode: "contract",
      gate: "auto",
      repoRoot: rig.repoRoot,
      baseBranch: "main",
      language: "en",
      enabledRoles: ["engineer", "debugger"],
      roleSkillMask: { engineer: ["beta"] },
      testAuthorExempt: true,
      integrationSmokeCommands: ['node -e "process.exit(0)"'],
    }, CAPTAIN_REF);
    expect(created.isError, created.text).toBeFalsy();
    const createdPayload = parsePayload(created);
    const runId = createdPayload.runId as string;
    const state = (await rig.engine.getRun(runId))!;
    expect(state.roleSkillMask).toEqual({
      captain: [],
      debugger: ["alpha"],
      engineer: ["beta"],
      researcher: [],
      reviewer: [],
      specialist: [],
    });
    expect(state.enabledRoles).toEqual(["engineer", "debugger"]);
    expect(state.enabledRolesBounded).toBe(true);

    const status = await routeCaptainTool(rig.engine, "orch_status", { runId }, CAPTAIN_REF);
    expect(status.isError, status.text).toBeFalsy();
    const statusPayload = parsePayload(status);
    expect(statusPayload.roleSkillMask).toEqual(state.roleSkillMask);
  });

  it("orch_tasks(add) hard-rejects known unauthorized skills with ERR_SKILL_NOT_ALLOWED and allowed list, including zero mounts", async () => {
    const topology = skillTopology({ engineerSkills: ["alpha"], debuggerSkills: ["alpha"] });
    const rig = await setupRig({ topology });
    await writeSkill(rig.repoRoot, "alpha", {
      name: "Alpha Display",
      description: "ALPHA_DESCRIPTION deterministic skill",
    });
    await writeSkill(rig.repoRoot, "gamma", {
      name: "Gamma Secret Display",
      description: "GAMMA_SECRET_DESCRIPTION unauthorised secret skill",
    });
    const run = await createRunInRig(rig, { runId: "run-add-skill" });

    const denied = await routeCaptainTool(rig.engine, "orch_tasks", {
      action: "add",
      runId: run.runId,
      tasks: [makeTaskInput({
        id: "t-add-denied",
        title: "Unauthorized skill add",
        role: "engineer-1",
        kind: "research",
        isolation: "read-only",
        inScope: [],
        verifyCommands: [],
        reviewQuorum: 0,
        skills: ["gamma"],
      })],
    }, CAPTAIN_REF);
    expect(denied.isError).toBe(true);
    const deniedPayload = parsePayload(denied);
    expect(deniedPayload.code).toBe("ERR_SKILL_NOT_ALLOWED");
    expect(deniedPayload.details).toMatchObject({
      runId: run.runId,
      role: "engineer-1",
      roleFamily: "engineer",
      taskId: "t-add-denied",
      disallowedSkills: ["gamma"],
      unauthorizedSkills: ["gamma"],
      allowedSkills: ["alpha"],
    });
    const deniedHint = String(deniedPayload.hint);
    expect(deniedHint).toContain("Allowed skills");
    expect(deniedHint).toContain('role "engineer-1"');
    expect(deniedHint).toContain("alpha");
    expect((deniedPayload.nextSteps as string[]).join(" ")).toContain("alpha");
    expect(JSON.stringify(deniedPayload)).not.toContain(rig.repoRoot);
    expect((await rig.engine.getRun(run.runId))!.tasks["t-add-denied"]).toBeUndefined();

    const allowed = await routeCaptainTool(rig.engine, "orch_tasks", {
      action: "add",
      runId: run.runId,
      tasks: [makeTaskInput({
        id: "t-add-allowed",
        title: "Authorized skill add",
        role: "engineer-1",
        kind: "research",
        isolation: "read-only",
        inScope: [],
        verifyCommands: [],
        reviewQuorum: 0,
        skills: ["alpha"],
      })],
    }, CAPTAIN_REF);
    expect(allowed.isError, allowed.text).toBeFalsy();
    expect((await rig.engine.getRun(run.runId))!.tasks["t-add-allowed"]!.skills).toEqual(["alpha"]);

    const zeroMount = await routeCaptainTool(rig.engine, "orch_tasks", {
      action: "add",
      runId: run.runId,
      tasks: [makeTaskInput({
        id: "t-add-researcher",
        title: "Zero mount add",
        role: "researcher",
        kind: "research",
        isolation: "read-only",
        inScope: [],
        verifyCommands: [],
        reviewQuorum: 0,
        skills: ["alpha"],
      })],
    }, CAPTAIN_REF);
    expect(zeroMount.isError).toBe(true);
    const zeroPayload = parsePayload(zeroMount);
    expect(zeroPayload.code).toBe("ERR_SKILL_NOT_ALLOWED");
    expect(zeroPayload.details).toMatchObject({
      role: "researcher",
      roleFamily: "researcher",
      taskId: "t-add-researcher",
      disallowedSkills: ["alpha"],
      unauthorizedSkills: ["alpha"],
      allowedSkills: [],
    });
    expect(String(zeroPayload.hint)).toContain("0 skills mounted");
  });

  it("orch_tasks(amend) hard-rejects unauthorized/unknown skills, allows authorized narrowing and explicit clear", async () => {
    const topology = skillTopology({ engineerSkills: ["alpha"] });
    const rig = await setupRig({ topology });
    await writeSkill(rig.repoRoot, "alpha", {
      description: "ALPHA_DESCRIPTION deterministic skill",
    });
    await writeSkill(rig.repoRoot, "gamma", {
      description: "GAMMA_DESCRIPTION deterministic skill",
    });
    const run = await createRunInRig(rig, { runId: "run-amend-skill" });
    await seedTasks(rig, run.runId, [makeTaskInput({
      id: "t-amend",
      title: "Amendable task",
      role: "engineer-1",
      kind: "research",
      isolation: "read-only",
      inScope: [],
      verifyCommands: [],
      reviewQuorum: 0,
    })]);

    const denied = await routeCaptainTool(rig.engine, "orch_tasks", {
      action: "amend",
      runId: run.runId,
      taskId: "t-amend",
      skills: ["gamma"],
    }, CAPTAIN_REF);
    expect(denied.isError).toBe(true);
    const deniedPayload = parsePayload(denied);
    expect(deniedPayload.code).toBe("ERR_SKILL_NOT_ALLOWED");
    expect(deniedPayload.details).toMatchObject({
      runId: run.runId,
      taskId: "t-amend",
      role: "engineer-1",
      roleFamily: "engineer",
      disallowedSkills: ["gamma"],
      unauthorizedSkills: ["gamma"],
      allowedSkills: ["alpha"],
    });
    expect(String(deniedPayload.hint)).toContain("alpha");
    expect((await rig.engine.getRun(run.runId))!.tasks["t-amend"]!.skills).toBeUndefined();

    const unknown = await routeCaptainTool(rig.engine, "orch_tasks", {
      action: "amend",
      runId: run.runId,
      taskId: "t-amend",
      skills: ["theta"],
    }, CAPTAIN_REF);
    expect(unknown.isError).toBe(true);
    const unknownPayload = parsePayload(unknown);
    expect(unknownPayload.code).toBe("ERR_UNKNOWN_SKILL");
    expect(unknownPayload.details).toMatchObject({
      runId: run.runId,
      taskId: "t-amend",
      role: "engineer-1",
      roleFamily: "engineer",
      unknownSkills: ["theta"],
      allowedSkills: ["alpha"],
    });
    expect((await rig.engine.getRun(run.runId))!.tasks["t-amend"]!.skills).toBeUndefined();

    const allowed = await routeCaptainTool(rig.engine, "orch_tasks", {
      action: "amend",
      runId: run.runId,
      taskId: "t-amend",
      skills: ["alpha"],
    }, CAPTAIN_REF);
    expect(allowed.isError, allowed.text).toBeFalsy();
    expect((await rig.engine.getRun(run.runId))!.tasks["t-amend"]!.skills).toEqual(["alpha"]);

    const cleared = await routeCaptainTool(rig.engine, "orch_tasks", {
      action: "amend",
      runId: run.runId,
      taskId: "t-amend",
      skills: [],
    }, CAPTAIN_REF);
    expect(cleared.isError, cleared.text).toBeFalsy();
    expect((await rig.engine.getRun(run.runId))!.tasks["t-amend"]!.skills).toEqual([]);
  });

  it("orch_tasks(reassign) hard-rejects skills not allowed for the target role and preserves valid task.skills verbatim", async () => {
    const topology = skillTopology({
      engineerSkills: ["alpha", "gamma"],
      debuggerSkills: ["alpha"],
      researcherSkills: [],
    });
    const rig = await setupRig({ topology });
    await writeSkill(rig.repoRoot, "alpha", {
      description: "ALPHA_DESCRIPTION deterministic skill",
    });
    await writeSkill(rig.repoRoot, "gamma", {
      description: "GAMMA_DESCRIPTION deterministic skill",
    });
    const run = await createRunInRig(rig, {
      runId: "run-reassign-skill",
      roleSkillMask: {
        engineer: ["alpha", "gamma"],
        debugger: ["alpha"],
        researcher: [],
      },
    });
    await seedTasks(rig, run.runId, [
      makeTaskInput({
        id: "t-reassign-debugger",
        title: "Reassign to debugger",
        role: "engineer-1",
        kind: "research",
        isolation: "read-only",
        inScope: [],
        verifyCommands: [],
        reviewQuorum: 0,
        skills: ["alpha", "gamma"],
      }),
      makeTaskInput({
        id: "t-reassign-allowed",
        title: "Reassign allowed subset",
        role: "engineer-1",
        kind: "research",
        isolation: "read-only",
        inScope: [],
        verifyCommands: [],
        reviewQuorum: 0,
        skills: ["alpha"],
      }),
      makeTaskInput({
        id: "t-reassign-researcher",
        title: "Reassign zero-mount task",
        role: "engineer-1",
        kind: "research",
        isolation: "read-only",
        inScope: [],
        verifyCommands: [],
        reviewQuorum: 0,
        skills: [],
      }),
    ]);
    const warnSpy = vi.spyOn(rig.engine.logger, "warn");

    // 1. Target role debugger only allows ["alpha"]; task carries ["alpha","gamma"]
    //    -> hard ERR_SKILL_NOT_ALLOWED, never silently intersect to ["alpha"].
    const reassigned = await routeCaptainTool(rig.engine, "orch_tasks", {
      action: "reassign",
      runId: run.runId,
      taskId: "t-reassign-debugger",
      targetRole: "debugger",
      reason: "CI keeps failing",
    }, CAPTAIN_REF);
    expect(reassigned.isError).toBe(true);
    const reassignedPayload = parsePayload(reassigned);
    expect(reassignedPayload.code).toBe("ERR_SKILL_NOT_ALLOWED");
    expect(reassignedPayload.details).toMatchObject({
      runId: run.runId,
      taskId: "t-reassign-debugger",
      role: "debugger",
      roleFamily: "debugger",
      disallowedSkills: ["gamma"],
      unauthorizedSkills: ["gamma"],
      allowedSkills: ["alpha"],
    });
    const stateAfterRejected = (await rig.engine.getRun(run.runId))!;
    expect(stateAfterRejected.tasks["t-reassign-debugger"]!.role).toBe("engineer-1");
    expect(stateAfterRejected.tasks["t-reassign-debugger"]!.skills).toEqual(["alpha", "gamma"]);
    expect(warnSpy).not.toHaveBeenCalledWith(
      "captain-tool",
      "skill_mask_intersection",
      expect.anything(),
      expect.anything(),
    );

    // 2. Target role researcher has 0 skills mounted -> hard ERR_SKILL_NOT_ALLOWED.
    const zeroTarget = await routeCaptainTool(rig.engine, "orch_tasks", {
      action: "reassign",
      runId: run.runId,
      taskId: "t-reassign-debugger",
      targetRole: "researcher",
      reason: "Research follow-up",
    }, CAPTAIN_REF);
    expect(zeroTarget.isError).toBe(true);
    const zeroTargetPayload = parsePayload(zeroTarget);
    expect(zeroTargetPayload.code).toBe("ERR_SKILL_NOT_ALLOWED");
    expect(zeroTargetPayload.details).toMatchObject({
      runId: run.runId,
      taskId: "t-reassign-debugger",
      role: "researcher",
      roleFamily: "researcher",
      disallowedSkills: ["alpha", "gamma"],
      unauthorizedSkills: ["alpha", "gamma"],
      allowedSkills: [],
    });
    const stateAfterZeroReject = (await rig.engine.getRun(run.runId))!;
    expect(stateAfterZeroReject.tasks["t-reassign-debugger"]!.role).toBe("engineer-1");
    expect(stateAfterZeroReject.tasks["t-reassign-debugger"]!.skills).toEqual(["alpha", "gamma"]);

    // 3. Allowed reassignment preserves task.skills verbatim (no silent narrowing).
    const allowedReassign = await routeCaptainTool(rig.engine, "orch_tasks", {
      action: "reassign",
      runId: run.runId,
      taskId: "t-reassign-allowed",
      targetRole: "debugger",
      reason: "CI triage",
    }, CAPTAIN_REF);
    expect(allowedReassign.isError, allowedReassign.text).toBeFalsy();
    const stateAfterDebugger = (await rig.engine.getRun(run.runId))!;
    expect(stateAfterDebugger.tasks["t-reassign-allowed"]!.role).toBe("debugger");
    expect(stateAfterDebugger.tasks["t-reassign-allowed"]!.skills).toEqual(["alpha"]);

    // 4. Explicit [] (0 skills) remains legal when reassigned to a 0-skill role.
    const clearedReassign = await routeCaptainTool(rig.engine, "orch_tasks", {
      action: "reassign",
      runId: run.runId,
      taskId: "t-reassign-researcher",
      targetRole: "researcher",
      reason: "Explicit zero-skill research",
    }, CAPTAIN_REF);
    expect(clearedReassign.isError, clearedReassign.text).toBeFalsy();
    const stateAfterResearch = (await rig.engine.getRun(run.runId))!;
    expect(stateAfterResearch.tasks["t-reassign-researcher"]!.role).toBe("researcher");
    expect(stateAfterResearch.tasks["t-reassign-researcher"]!.skills).toEqual([]);
    expect(warnSpy).not.toHaveBeenCalledWith(
      "captain-tool",
      "skill_mask_intersection",
      expect.anything(),
      expect.anything(),
    );
  });

  it("CI verification failure takeover to debugger intersects skills, logs warning, and injects only debugger skills", async () => {
    const topology = skillTopology({
      engineerSkills: ["alpha", "gamma"],
      debuggerSkills: ["alpha"],
    });
    const rig = await setupRig({ topology });
    await writeSkill(rig.repoRoot, "alpha", {
      description: "ALPHA_DESCRIPTION deterministic skill",
    });
    await writeSkill(rig.repoRoot, "gamma", {
      name: "Gamma Secret Display",
      description: "GAMMA_SECRET_DESCRIPTION hidden from debugger",
    });
    const run = await createRunInRig(rig, {
      runId: "run-ci-debugger",
      roleSkillMask: {
        engineer: ["alpha", "gamma"],
        debugger: ["alpha"],
        researcher: [],
      },
    });
    await seedTasks(rig, run.runId, [makeTaskInput({
      id: "t-ci",
      title: "Fix CI failures",
      role: "engineer-1",
      kind: "implementation",
      isolation: "worktree",
      inScope: ["src/**"],
      verifyCommands: ['node -e "process.stderr.write(\'ci exploded\'); process.exit(7)"'],
      reviewQuorum: 0,
      skills: ["alpha", "gamma"],
    })]);
    await dispatchReadyTasks(rig.engine, run.runId);
    const initial = (await rig.store.loadSnapshot(run.runId))!;
    const firstAttempt = initial.tasks["t-ci"]!.activeAttemptId!;
    const wt = initial.leases[firstAttempt]!.worktreePath!;
    await fs.writeFile(path.join(wt, "src", "app.ts"), "export const value = 90;\n", "utf8");
    const warnSpy = vi.spyOn(rig.engine.logger, "warn");

    const first = await verifyAndCompleteTask(rig.engine, {
      runId: run.runId,
      taskId: "t-ci",
      attemptId: firstAttempt,
      summary: "first CI failure",
    });
    expect(first.ok).toBe(false);
    const afterFirst = (await rig.store.loadSnapshot(run.runId))!;
    expect(afterFirst.tasks["t-ci"]!.role).toBe("engineer-1");
    expect(afterFirst.tasks["t-ci"]!.verifyFailCount).toBe(1);
    expect(afterFirst.tasks["t-ci"]!.skills).toEqual(["alpha", "gamma"]);

    const second = await verifyAndCompleteTask(rig.engine, {
      runId: run.runId,
      taskId: "t-ci",
      attemptId: firstAttempt,
      summary: "second CI failure",
    });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    const secondDetails = second.details as Record<string, unknown> | undefined;
    expect(secondDetails?.debuggerTakeover).toBe(true);
    expect(JSON.stringify(second)).not.toContain("allowedSkills");

    const takeoverSnapshot = (await rig.store.loadSnapshot(run.runId))!;
    expect(takeoverSnapshot.tasks["t-ci"]!.role).toBe("debugger");
    expect(takeoverSnapshot.tasks["t-ci"]!.skills).toEqual(["alpha"]);
    expect(takeoverSnapshot.tasks["t-ci"]!.verifyFailCount).toBe(2);
    const takeoverWarn = warnSpy.mock.calls.find(
      (call) => call[0] === "dispatch" && call[1] === "skill_mask_intersection",
    );
    expect(takeoverWarn).toBeDefined();
    expect(String(takeoverWarn![2])).toContain("gamma");
    expect(String(takeoverWarn![2])).toContain("alpha");
    const takeoverFields = takeoverWarn![3] as {
      runId?: string;
      taskId?: string;
      role?: string;
      details?: Record<string, unknown>;
    };
    expect(takeoverFields).toMatchObject({
      runId: run.runId,
      taskId: "t-ci",
      role: "debugger",
    });
    expect(takeoverFields.details).toMatchObject({
      code: "WARN_SKILL_MASK_INTERSECTION",
      fromRole: "engineer-1",
      targetRole: "debugger",
      droppedSkills: ["gamma"],
      retainedSkills: ["alpha"],
      allowedSkills: ["alpha"],
    });

    await rig.engine.advanceRun(run.runId);
    const dispatched = (await rig.store.loadSnapshot(run.runId))!;
    expect(dispatched.tasks["t-ci"]!.status).toBe("doing");
    expect(dispatched.tasks["t-ci"]!.role).toBe("debugger");
    const debuggerAttempt = dispatched.tasks["t-ci"]!.activeAttemptId!;
    const debuggerSpawn = rig.driver.calls.find(
      (call) => call.method === "spawnAgent"
        && call.spec.runId === run.runId
        && call.spec.role === "debugger",
    );
    expect(debuggerSpawn).toBeDefined();
    if (debuggerSpawn?.method !== "spawnAgent") return;
    expect(debuggerAttempt).not.toBe(firstAttempt);
    expect(debuggerSpawn.spec.env.BATON_SKILL_MASK).toBe("alpha");
    expect(debuggerSpawn.spec.systemPrompt).toContain("Authorized skill index");
    expect(debuggerSpawn.spec.systemPrompt).toContain("ALPHA_DESCRIPTION deterministic skill");
    expect(debuggerSpawn.spec.systemPrompt).not.toContain("GAMMA_SECRET_DESCRIPTION");
    expect(debuggerSpawn.spec.systemPrompt).not.toContain("Gamma Secret Display");
    expect(debuggerSpawn.spec.systemPrompt).not.toContain(rig.repoRoot);
    expect(debuggerSpawn.spec.systemPrompt).not.toContain("dirPath");
  });

  it("member_skill(list) returns only authorized skills, redacted, sorted, with safe companion files", async () => {
    const topology = skillTopology({
      engineerSkills: ["beta", "alpha"],
      debuggerSkills: ["gamma"],
    });
    const rig = await setupRig({ topology });
    await installSkillFixtures(rig);
    const member = await setupMemberSkillMember(rig, {
      runId: "run-skill-list",
      roleSkillMask: {
        engineer: ["beta", "alpha"],
        debugger: ["gamma"],
        researcher: [],
      },
      taskRole: "engineer-1",
      taskSkills: ["alpha", "beta"],
    });

    const result = await routeMemberTool(
      rig.engine,
      "member_skill",
      { action: "list", runId: member.run.runId },
      member.agentRef,
    );
    expect(result.isError, result.text).toBeFalsy();
    const payload = parsePayload(result);
    expect(payload.ok).toBe(true);
    expect(payload.runId).toBe(member.run.runId);
    expect(payload.role).toBe("engineer-1");
    const skills = payload.skills as Array<Record<string, unknown>>;
    expect(skills.map((skill) => skill.id)).toEqual(["alpha", "beta"]);
    for (const skill of skills) {
      expect(Object.keys(skill).sort()).toEqual([
        "description",
        "files",
        "id",
        "name",
        "scope",
      ]);
    }
    expect(skills[0]).toMatchObject({
      id: "alpha",
      name: "Alpha Display",
      description: "ALPHA_DESCRIPTION deterministic skill",
      scope: "repo",
      files: ["notes.md", "sub/guide.md", "zeta.txt"],
    });
    expect(skills[1]).toMatchObject({
      id: "beta",
      description: "BETA_DESCRIPTION deterministic skill",
      scope: "repo",
    });
    const serialized = JSON.stringify(payload);
    for (const forbidden of [
      "gamma",
      "GAMMA_SECRET_DESCRIPTION",
      "Gamma Secret Display",
      rig.repoRoot,
      "dirPath",
      "skillFilePath",
      ".env",
      "secret.pem",
      "credentials.json",
      "link.md",
      "linkdir",
      "OUTSIDE_SECRET_CONTENT",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("member_skill(list) respects task skill narrowing and zero-mount roles", async () => {
    const topology = skillTopology({
      engineerSkills: ["alpha", "beta"],
      debuggerSkills: ["gamma"],
    });
    const rig = await setupRig({ topology });
    await installSkillFixtures(rig);
    const narrowed = await setupMemberSkillMember(rig, {
      runId: "run-skill-narrow",
      roleSkillMask: {
        engineer: ["alpha", "beta"],
        debugger: ["gamma"],
        researcher: [],
      },
      taskRole: "engineer-1",
      taskSkills: ["alpha"],
    });
    const narrowedList = await routeMemberTool(
      rig.engine,
      "member_skill",
      { action: "list", runId: narrowed.run.runId },
      narrowed.agentRef,
    );
    expect(narrowedList.isError, narrowedList.text).toBeFalsy();
    const narrowedPayload = parsePayload(narrowedList);
    expect(
      (narrowedPayload.skills as Array<{ id: string }>).map((skill) => skill.id),
    ).toEqual(["alpha"]);

    const zero = await setupMemberSkillMember(rig, {
      runId: "run-skill-zero",
      roleSkillMask: { researcher: [] },
      taskRole: "researcher",
    });
    const zeroList = await routeMemberTool(
      rig.engine,
      "member_skill",
      { action: "list", runId: zero.run.runId },
      zero.agentRef,
    );
    expect(zeroList.isError, zeroList.text).toBeFalsy();
    expect((parsePayload(zeroList).skills as unknown[])).toEqual([]);
    const zeroRead = await routeMemberTool(
      rig.engine,
      "member_skill",
      { action: "read", runId: zero.run.runId, id: "alpha" },
      zero.agentRef,
    );
    expect(zeroRead.isError).toBe(true);
    const zeroReadPayload = parsePayload(zeroRead);
    expect(zeroReadPayload.code).toBe("ERR_PERMISSION_DENIED");
    expect(JSON.stringify(zeroReadPayload)).not.toContain("alpha");
    expect(JSON.stringify(zeroReadPayload)).not.toContain(rig.repoRoot);
  });

  it("member_skill(read) supports id/name aliases, reads authorized files, and blocks cross-role, traversal, absolute and symlink escapes", async () => {
    const topology = skillTopology({
      engineerSkills: ["alpha"],
      debuggerSkills: ["gamma"],
    });
    const rig = await setupRig({ topology });
    const { alphaDir, outsideDir } = await installSkillFixtures(rig);
    const member = await setupMemberSkillMember(rig, {
      runId: "run-skill-read",
      roleSkillMask: {
        engineer: ["alpha"],
        debugger: ["gamma"],
        researcher: [],
      },
      taskRole: "engineer-1",
      taskSkills: ["alpha"],
    });

    const byId = await routeMemberTool(
      rig.engine,
      "member_skill",
      { action: "read", runId: member.run.runId, id: "alpha" },
      member.agentRef,
    );
    expect(byId.isError, byId.text).toBeFalsy();
    const byIdPayload = parsePayload(byId);
    expect(byIdPayload).toMatchObject({
      ok: true,
      runId: member.run.runId,
      role: "engineer-1",
      id: "alpha",
      name: "Alpha Display",
      scope: "repo",
      file: "SKILL.md",
      truncated: false,
    });
    expect(String(byIdPayload.content)).toContain("# alpha");
    expect((byIdPayload.content as string)).toContain("Body for alpha.");
    expect(Number(byIdPayload.bytes)).toBeGreaterThan(0);
    expect(JSON.stringify(byIdPayload)).not.toContain(rig.repoRoot);
    expect(JSON.stringify(byIdPayload)).not.toContain("dirPath");
    expect(JSON.stringify(byIdPayload)).not.toContain("skillFilePath");

    const byNameAlias = await routeMemberTool(
      rig.engine,
      "member_skill",
      { action: "read", runId: member.run.runId, name: "alpha" },
      member.agentRef,
    );
    expect(byNameAlias.isError, byNameAlias.text).toBeFalsy();
    expect(parsePayload(byNameAlias).content).toBe(byIdPayload.content);

    const conflictingIds = await routeMemberTool(
      rig.engine,
      "member_skill",
      { action: "read", runId: member.run.runId, id: "alpha", name: "beta" },
      member.agentRef,
    );
    expect(conflictingIds.isError).toBe(true);
    expect(conflictingIds.text).toContain("Conflicting skill identifiers");

    const companion = await routeMemberTool(
      rig.engine,
      "member_skill",
      { action: "read", runId: member.run.runId, id: "alpha", file: "notes.md" },
      member.agentRef,
    );
    expect(companion.isError, companion.text).toBeFalsy();
    const companionPayload = parsePayload(companion);
    expect(companionPayload).toMatchObject({
      id: "alpha",
      file: "notes.md",
    });
    expect(companionPayload.content).toBe("alpha notes");

    const crossRole = await routeMemberTool(
      rig.engine,
      "member_skill",
      { action: "read", runId: member.run.runId, id: "gamma" },
      member.agentRef,
    );
    expect(crossRole.isError).toBe(true);
    const crossRolePayload = parsePayload(crossRole);
    expect(crossRolePayload.code).toBe("ERR_PERMISSION_DENIED");
    expect(crossRolePayload.message).toContain("not authorized");
    const crossRoleSerialized = JSON.stringify(crossRolePayload);
    for (const forbidden of [
      "gamma",
      "GAMMA_SECRET_DESCRIPTION",
      "Gamma Secret Display",
      rig.repoRoot,
      ".baton/skills",
      "dirPath",
      "skillFilePath",
      "allowedSkills",
      "activeAttemptId",
      "taskIds",
    ]) {
      expect(crossRoleSerialized).not.toContain(forbidden);
    }
    expect(JSON.stringify(crossRolePayload.details)).not.toContain(member.taskId);

    const escapeAttempts: Array<{ file: string; forbidden: string[] }> = [
      { file: "../gamma/SKILL.md", forbidden: ["gamma", "GAMMA_SECRET_DESCRIPTION", rig.repoRoot] },
      { file: "sub/../../gamma/SKILL.md", forbidden: ["gamma", "GAMMA_SECRET_DESCRIPTION", rig.repoRoot] },
      { file: path.join(alphaDir, "SKILL.md"), forbidden: [alphaDir, rig.repoRoot] },
      { file: "/etc/passwd", forbidden: ["/etc/passwd", rig.repoRoot] },
      { file: ".env", forbidden: [".env", "SECRET_ENV_VALUE", rig.repoRoot] },
      { file: "secret.pem", forbidden: ["secret.pem", "SECRET_PEM_VALUE", rig.repoRoot] },
      { file: "credentials.json", forbidden: ["credentials.json", "SECRET_CREDS_VALUE", rig.repoRoot] },
      { file: "link.md", forbidden: ["OUTSIDE_SECRET_CONTENT", outsideDir, rig.repoRoot] },
      { file: "linkdir/secret.md", forbidden: ["OUTSIDE_SECRET_CONTENT", outsideDir, rig.repoRoot] },
    ];
    for (const attempt of escapeAttempts) {
      const denied = await routeMemberTool(
        rig.engine,
        "member_skill",
        { action: "read", runId: member.run.runId, id: "alpha", file: attempt.file },
        member.agentRef,
      );
      expect(denied.isError, attempt.file).toBe(true);
      const deniedPayload = parsePayload(denied);
      expect(deniedPayload.code, attempt.file).toBe("ERR_PERMISSION_DENIED");
      const deniedSerialized = JSON.stringify(deniedPayload);
      for (const forbidden of attempt.forbidden) {
        expect(deniedSerialized, `${attempt.file} leaked ${forbidden}`).not.toContain(forbidden);
      }
    }
  });

  it("member ERR_SKILL_MASKED remediation never leaks unauthorized skill names, host paths, or run context", async () => {
    const rig = await setupRig({ topology: skillTopology({ engineerSkills: ["alpha"] }) });
    await installSkillFixtures(rig);
    const direct = await readAuthorizedSkillFile({
      id: "gamma",
      allowedSkills: ["alpha"],
      discoverOptions: { repoRoot: rig.repoRoot },
    });
    expect(direct.ok).toBe(false);
    if (direct.ok) return;
    expect(direct.error.code).toBe("ERR_SKILL_MASKED");
    expect(direct.error.details).toEqual({ authorizedCount: 1 });
    const directSerialized = JSON.stringify(direct);
    for (const forbidden of [
      "gamma",
      "GAMMA_SECRET_DESCRIPTION",
      "Gamma Secret Display",
      rig.repoRoot,
      "dirPath",
      "skillFilePath",
      ".baton/skills",
    ]) {
      expect(directSerialized).not.toContain(forbidden);
    }

    const gammaDir = path.join(rig.repoRoot, ".baton", "skills", "gamma");
    const rawDetails = {
      skill: "gamma",
      allowedSkills: ["gamma"],
      dirPath: gammaDir,
      skillFilePath: path.join(gammaDir, "SKILL.md"),
      path: rig.repoRoot,
      context: { runId: "run-secret", taskIds: ["t-secret"] },
      activeAttemptId: "att-secret",
      taskStatus: "doing",
      planStatus: "approved",
      status: "active",
    };
    const fakePayload = {
      ok: false,
      code: "ERR_SKILL_MASKED",
      message: "Requested skill is not authorized for this role/task",
      details: rawDetails,
    };
    const syntheticResult = {
      isError: true,
      text: JSON.stringify(fakePayload),
      data: fakePayload,
    };
    const remediation = remediateMemberError(
      null,
      "member_skill",
      "read",
      { role: "engineer-1" },
      {
        code: "ERR_SKILL_MASKED",
        message: fakePayload.message,
        details: rawDetails,
      },
    );
    const remediated = applyRemediation(syntheticResult, remediation);
    const serialized = JSON.stringify({ remediation, remediated });
    for (const forbidden of [
      "gamma",
      "GAMMA_SECRET_DESCRIPTION",
      "Gamma Secret Display",
      rig.repoRoot,
      "dirPath",
      "skillFilePath",
      "allowedSkills",
      "t-secret",
      "att-secret",
      "taskIds",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    const remediatedPayload = remediated.data as Record<string, unknown>;
    expect(remediatedPayload.code).toBe("ERR_SKILL_MASKED");
    expect(remediation.hint).not.toContain("gamma");
    expect(remediation.nextSteps.join(" ")).not.toContain("gamma");
  });

  it("spawnAgent injects sorted BATON_SKILL_MASK and empty string for zero mounts", async () => {
    const topology = skillTopology({ engineerSkills: ["beta", "alpha"] });
    const rig = await setupRig({ topology });
    await writeSkill(rig.repoRoot, "alpha", {
      name: "Alpha Display",
      description: "ALPHA_DESCRIPTION deterministic skill",
      files: {
        "notes.md": "alpha notes",
        "zeta.txt": "alpha zeta",
        "sub/guide.md": "alpha guide",
      },
    });
    await writeSkill(rig.repoRoot, "beta", {
      description: "BETA_DESCRIPTION deterministic skill",
    });
    await writeSkill(rig.repoRoot, "gamma", {
      name: "Gamma Secret Display",
      description: "GAMMA_SECRET_DESCRIPTION unauthorised secret skill",
    });
    await git(rig.repoRoot, ["add", "-A"]);
    await git(rig.repoRoot, ["commit", "-m", "add skill fixtures"]);

    const withSkills = await createRunInRig(rig, { runId: "run-env-skills" });
    await seedTasks(rig, withSkills.runId, [makeTaskInput({
      id: "t-env-skills",
      title: "Read-only task with mounted skills",
      role: "engineer-1",
      kind: "research",
      isolation: "read-only",
      inScope: [],
      verifyCommands: [],
      reviewQuorum: 0,
    })]);
    await rig.engine.advanceRun(withSkills.runId);
    const spawnWithSkills = rig.driver.calls.find(
      (call) => call.method === "spawnAgent"
        && call.spec.runId === withSkills.runId
        && call.spec.role === "engineer-1",
    );
    expect(spawnWithSkills).toBeDefined();
    if (spawnWithSkills?.method !== "spawnAgent") return;
    expect(spawnWithSkills.spec.env.BATON_SKILL_MASK).toBe("alpha,beta");
    const promptWithSkills = spawnWithSkills.spec.systemPrompt;
    expect(promptWithSkills).toContain("Authorized skill index");
    const alphaLine = promptWithSkills.indexOf("- alpha:");
    const betaLine = promptWithSkills.indexOf("- beta:");
    expect(alphaLine).toBeGreaterThanOrEqual(0);
    expect(betaLine).toBeGreaterThan(alphaLine);
    expect(promptWithSkills).toContain("ALPHA_DESCRIPTION deterministic skill");
    expect(promptWithSkills).toContain("BETA_DESCRIPTION deterministic skill");
    expect(promptWithSkills).toContain("files: notes.md, sub/guide.md, zeta.txt");
    expect(promptWithSkills).not.toContain("GAMMA_SECRET_DESCRIPTION");
    expect(promptWithSkills).not.toContain("Gamma Secret Display");
    expect(promptWithSkills).not.toContain(rig.repoRoot);
    expect(promptWithSkills).not.toContain("dirPath");

    const zeroMount = await createRunInRig(rig, {
      runId: "run-env-zero",
      roleSkillMask: { engineer: [] },
    });
    await seedTasks(rig, zeroMount.runId, [makeTaskInput({
      id: "t-env-zero",
      title: "Read-only task with zero mounted skills",
      role: "engineer-1",
      kind: "research",
      isolation: "read-only",
      inScope: [],
      verifyCommands: [],
      reviewQuorum: 0,
    })]);
    await rig.engine.advanceRun(zeroMount.runId);
    const spawnZero = rig.driver.calls.find(
      (call) => call.method === "spawnAgent"
        && call.spec.runId === zeroMount.runId
        && call.spec.role === "engineer-1",
    );
    expect(spawnZero).toBeDefined();
    if (spawnZero?.method !== "spawnAgent") return;
    expect(spawnZero.spec.env.BATON_SKILL_MASK).toBe("");
    expect(spawnZero.spec.systemPrompt).not.toContain("Authorized skill index");
    expect(spawnZero.spec.systemPrompt).not.toContain("ALPHA_DESCRIPTION deterministic skill");
    expect(spawnZero.spec.systemPrompt).not.toContain("- alpha:");
    expect(spawnZero.spec.systemPrompt).not.toContain(rig.repoRoot);
  });

  it("Member Turn 0 skill index is lexicographically deterministic and Conductor static prompt stays catalogue-free", async () => {
    const topology = skillTopology();
    const engineerRole = topology.roles.find((role) => role.id === "engineer")!;
    const skills = [
      {
        id: "zeta",
        name: "Zeta",
        description: "ZETA_DESCRIPTION",
        scope: "repo" as const,
        files: ["z.txt"],
      },
      {
        id: "alpha",
        name: "Alpha",
        description: "ALPHA_DESCRIPTION",
        scope: "repo" as const,
        files: ["notes.md", "sub/guide.md"],
      },
      {
        id: "beta",
        name: "Beta",
        description: "BETA_DESCRIPTION",
        scope: "repo" as const,
        files: [],
      },
    ];
    const promptA = buildMemberSystemPrompt(
      "engineer",
      engineerRole,
      "Engineer role instructions",
      "en",
      "skill-team",
      skills,
    );
    const promptB = buildMemberSystemPrompt(
      "engineer",
      engineerRole,
      "Engineer role instructions",
      "en",
      "skill-team",
      [...skills].reverse(),
    );
    expect(promptA).toBe(promptB);
    expect(promptA).toContain("Authorized skill index");
    const alphaIndex = promptA.indexOf("- alpha:");
    const betaIndex = promptA.indexOf("- beta:");
    const zetaIndex = promptA.indexOf("- zeta:");
    expect(alphaIndex).toBeGreaterThanOrEqual(0);
    expect(betaIndex).toBeGreaterThan(alphaIndex);
    expect(zetaIndex).toBeGreaterThan(betaIndex);
    expect(promptA).toContain("ZETA_DESCRIPTION");
    expect(promptA).not.toContain("- gamma:");
    expect(promptA).not.toContain("GAMMA_SECRET_DESCRIPTION");

    const promptWithoutSkills = buildMemberSystemPrompt(
      "engineer",
      engineerRole,
      "Engineer role instructions",
      "en",
      "skill-team",
      [],
    );
    expect(promptWithoutSkills).not.toContain("Authorized skill index");
    expect(promptWithoutSkills).not.toContain("ZETA_DESCRIPTION");

    const catalogue = [
      { name: "zeta-team", description: "Zeta logical team" },
      { name: "alpha-team", description: "Alpha logical team" },
    ];
    const promptEnA = buildStaticCaptainSystemPrompt(catalogue, "en");
    const promptEnB = buildStaticCaptainSystemPrompt([...catalogue].reverse(), "en");
    expect(promptEnA).toBe(promptEnB);
    expect(promptEnA).toContain("Conductor");
    expect(promptEnA.indexOf("alpha-team")).toBeLessThan(promptEnA.indexOf("zeta-team"));
    const promptZhA = buildStaticCaptainSystemPrompt(catalogue, "zh");
    const promptZhB = buildStaticCaptainSystemPrompt([...catalogue].reverse(), "zh");
    expect(promptZhA).toBe(promptZhB);
    expect(promptZhA).toContain("指挥（Conductor）");
    for (const prompt of [promptEnA, promptZhA]) {
      for (const forbidden of [
        "- alpha:",
        "- beta:",
        "- zeta:",
        "ALPHA_DESCRIPTION",
        "BETA_DESCRIPTION",
        "GAMMA_SECRET_DESCRIPTION",
        "GAMMA_SECRET_DESCRIPTION hidden from debugger",
        "Authorized skill index",
        "已授权技能索引",
        "member_skill(action=\"read\", id=...)",
      ]) {
        expect(prompt).not.toContain(forbidden);
      }
    }
  });

  it("engine.start migrates legacy .orchestrator/runs into .baton/runs before reconcileColdBoot while protecting active worktrees", async () => {
    const repoRoot = await makeRepo();
    cleanups.push(async () => {
      await fs.rm(repoRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
    });
    const runId = "run-legacy-active";
    const legacyBootId = "legacy-boot-id";
    const activeWorktreePath = path.join(repoRoot, ".orchestrator", "wt", "active-legacy-wt");
    await fs.mkdir(activeWorktreePath, { recursive: true });
    await fs.writeFile(
      path.join(activeWorktreePath, "work.txt"),
      "active legacy worktree content\n",
      "utf8",
    );
    const topology = skillTopology();
    const memberAgentRef: AgentRef = {
      hostId: "local",
      workspaceId: "ws-v150-legacy",
      agentId: "ag-legacy-engineer-1",
    };
    const now = Date.now();
    const seeded = addTasksToRun(
      {
        ...makeRunState({
          runId,
          bootId: legacyBootId,
          repoRoot,
          teamName: topology.name,
          teamTopology: topology,
          mode: "contract",
          gate: "auto",
          status: "active",
          enabledRoles: ["engineer", "debugger", "researcher", "reviewer"],
          enabledRolesBounded: true,
        }),
        members: {
          "engineer-1": makeMember("engineer-1", memberAgentRef, {
            state: "working",
            activeTaskId: "t-legacy-live",
            activeAttemptId: null,
          }),
        },
      },
      [
        makeTaskInput({
          id: "t-legacy-live",
          title: "Legacy active worktree task",
          role: "engineer-1",
          kind: "research",
          isolation: "read-only",
          inScope: [],
          verifyCommands: [],
          reviewQuorum: 0,
        }),
      ],
      now,
    );
    expect(seeded.ok, seeded.ok ? undefined : seeded.error.message).toBe(true);
    if (!seeded.ok) return;
    const leased = issueLease(
      seeded.value.state,
      {
        taskId: "t-legacy-live",
        role: "engineer-1",
        agentRef: memberAgentRef,
        baseCommit: null,
        worktreePath: activeWorktreePath,
        branchName: "orch/run-legacy-active/t-legacy-live",
      },
      now + 1,
    );
    expect(leased.ok, leased.ok ? undefined : leased.error.message).toBe(true);
    if (!leased.ok) return;
    const legacyRun = { ...leased.value.state, status: "active", bootId: legacyBootId };

    // Only the legacy .orchestrator/runs directory exists before engine.start();
    // the canonical .baton/runs directory does not exist yet.
    const legacyStore = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    await legacyStore.saveSnapshotAtomic(legacyRun);
    expect(await legacyStore.loadSnapshot(runId)).not.toBeNull();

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
    });
    cleanups.push(async () => {
      await engine.stop();
    });
    expect(await store.loadSnapshot(runId)).toBeNull();
    await engine.start();

    // 1) .orchestrator/runs migrated into .baton/runs.
    const migrated = await store.loadSnapshot(runId);
    expect(migrated).not.toBeNull();
    const migratedSnapshotPath = path.join(repoRoot, ".baton", "runs", runId, "snapshot.json");
    expect((await fs.stat(migratedSnapshotPath)).isFile()).toBe(true);
    expect(
      await fs.stat(path.join(repoRoot, ".orchestrator", "runs")).then(
        (info) => info.isDirectory(),
        () => false,
      ),
    ).toBe(false);

    // 2) The first cold-boot reconcile covered the migrated run: run paused,
    // active lease interrupted, and the pre-cold-boot bootId kept until resume.
    const reloaded = (await engine.getRun(runId))!;
    expect(reloaded.status).toBe("paused");
    expect(reloaded.bootId).toBe(legacyBootId);
    const interruptedLeaseId = leased.value.lease.attemptId;
    expect(reloaded.leases[interruptedLeaseId]?.status).toBe("interrupted");
    expect(reloaded.leases[interruptedLeaseId]?.worktreePath).toBe(activeWorktreePath);

    // bootId adoption is an explicit-resume concern per core liveness contract.
    const resumed = resumePausedRun(reloaded, engine.bootId, engine.now());
    expect(resumed.ok, resumed.ok ? undefined : resumed.error.message).toBe(true);
    if (resumed.ok) {
      expect(resumed.value.state.bootId).toBe(engine.bootId);
      expect(resumed.value.state.status).toBe("active");
    }

    // 3) The active worktree path was protected from the legacy wt migration.
    expect(await fs.readFile(path.join(activeWorktreePath, "work.txt"), "utf8")).toBe(
      "active legacy worktree content\n",
    );
    expect(
      await fs.stat(path.join(repoRoot, ".baton", "wt", "active-legacy-wt")).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  });

  it("enforces team-level skillMaskEnabled gate and role enabledSkills wildcard full access across dispatch, member_skill, and task validation", async () => {
    // 1. Team mask OFF: all discovered skills accessible, BATON_SKILL_MASK omitted.
    const teamOffTopology: TeamTopology = {
      ...skillTopology({ engineerSkills: [], researcherSkills: [] }),
      skillMaskEnabled: false,
    };
    const rigOff = await setupRig({ topology: teamOffTopology });
    await writeSkill(rigOff.repoRoot, "alpha", {
      name: "Alpha Display",
      description: "ALPHA_DESCRIPTION deterministic skill",
    });
    await writeSkill(rigOff.repoRoot, "beta", {
      description: "BETA_DESCRIPTION deterministic skill",
    });
    await writeSkill(rigOff.repoRoot, "gamma", {
      name: "Gamma Secret Display",
      description: "GAMMA_SECRET_DESCRIPTION unauthorised secret skill",
    });
    await git(rigOff.repoRoot, ["add", "-A"]);
    await git(rigOff.repoRoot, ["commit", "-m", "add skill fixtures"]);
    const runOff = await createRunInRig(rigOff, { runId: "run-team-mask-off" });
    expect(runOff.roleSkillMask).toEqual({});

    // orch_tasks(add) accepts any discovered skill when team mask is off.
    const addOff = await routeCaptainTool(
      rigOff.engine,
      "orch_tasks",
      {
        action: "add",
        runId: runOff.runId,
        tasks: [
          makeTaskInput({
            id: "t-unmasked",
            title: "Unmasked task",
            role: "engineer-1",
            kind: "research",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
            reviewQuorum: 0,
            skills: ["gamma"],
          }),
        ],
      },
      CAPTAIN_REF,
    );
    expect(addOff.isError, addOff.text).toBeFalsy();

    await rigOff.engine.advanceRun(runOff.runId);
    const spawnOff = rigOff.driver.calls.find(
      (call) =>
        call.method === "spawnAgent" &&
        call.spec.runId === runOff.runId &&
        call.spec.role === "engineer-1",
    );
    expect(spawnOff).toBeDefined();
    if (spawnOff?.method === "spawnAgent") {
      expect(Object.prototype.hasOwnProperty.call(spawnOff.spec.env, "BATON_SKILL_MASK")).toBe(false);
      expect(spawnOff.spec.systemPrompt).toContain("ALPHA_DESCRIPTION deterministic skill");
      expect(spawnOff.spec.systemPrompt).toContain("GAMMA_SECRET_DESCRIPTION");
    }

    // member_skill(list/read) on a team-unmasked run exposes every discovered skill.
    const unmaskedMember = await setupMemberSkillMember(rigOff, {
      runId: "run-team-mask-off-list",
      taskRole: "researcher",
    });
    const listAll = await routeMemberTool(
      rigOff.engine,
      "member_skill",
      { runId: unmaskedMember.run.runId, action: "list" },
      unmaskedMember.agentRef,
    );
    expect(listAll.isError, listAll.text).toBeFalsy();
    const listedIds = ((parsePayload(listAll).skills as Array<{ id: string }>) ?? []).map(
      (s) => s.id,
    );
    const expectedIds = (await discoverSkills({ repoRoot: rigOff.repoRoot }))
      .map((skill) => skill.id)
      .sort();
    expect(expectedIds.length).toBeGreaterThan(3);
    expect([...listedIds].sort()).toEqual(expectedIds);
    expect(listedIds).toContain("alpha");
    expect(listedIds).toContain("gamma");
    const readGamma = await routeMemberTool(
      rigOff.engine,
      "member_skill",
      { runId: unmaskedMember.run.runId, action: "read", id: "gamma" },
      unmaskedMember.agentRef,
    );
    expect(readGamma.isError, readGamma.text).toBeFalsy();
    expect(parsePayload(readGamma).id).toBe("gamma");

    // 2. Team mask ON (explicit true) with role enabledSkills ["*"]: every discovered
    //    skill is allowed for that role while a zero-skill role stays masked.
    const wildcardTopology: TeamTopology = {
      ...skillTopology({ engineerSkills: ["*"], researcherSkills: [] }),
      skillMaskEnabled: true,
    };
    const rigWildcard = await setupRig({ topology: wildcardTopology });
    await writeSkill(rigWildcard.repoRoot, "alpha", {
      name: "Alpha Display",
      description: "ALPHA_DESCRIPTION deterministic skill",
    });
    await writeSkill(rigWildcard.repoRoot, "beta", {
      description: "BETA_DESCRIPTION deterministic skill",
    });
    await writeSkill(rigWildcard.repoRoot, "gamma", {
      name: "Gamma Secret Display",
      description: "GAMMA_SECRET_DESCRIPTION unauthorised secret skill",
    });
    await git(rigWildcard.repoRoot, ["add", "-A"]);
    await git(rigWildcard.repoRoot, ["commit", "-m", "add wildcard fixtures"]);
    const runWildcard = await createRunInRig(rigWildcard, { runId: "run-role-wildcard" });
    expect(runWildcard.roleSkillMask?.engineer).toEqual(["*"]);
    expect(runWildcard.roleSkillMask?.researcher).toEqual([]);
    expect(runWildcard.roleSkillMask?.["captain"]).toEqual([]);

    const addWildcard = await routeCaptainTool(
      rigWildcard.engine,
      "orch_tasks",
      {
        action: "add",
        runId: runWildcard.runId,
        tasks: [
          makeTaskInput({
            id: "t-wildcard-allowed",
            title: "Wildcard task",
            role: "engineer-1",
            kind: "research",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
            reviewQuorum: 0,
            skills: ["gamma"],
          }),
        ],
      },
      CAPTAIN_REF,
    );
    expect(addWildcard.isError, addWildcard.text).toBeFalsy();

    await rigWildcard.engine.advanceRun(runWildcard.runId);
    const spawnWildcard = rigWildcard.driver.calls.find(
      (call) =>
        call.method === "spawnAgent" &&
        call.spec.runId === runWildcard.runId &&
        call.spec.role === "engineer-1",
    );
    expect(spawnWildcard).toBeDefined();
    if (spawnWildcard?.method === "spawnAgent") {
      expect(spawnWildcard.spec.env.BATON_SKILL_MASK).toBe("*");
      expect(spawnWildcard.spec.systemPrompt).toContain("ALPHA_DESCRIPTION deterministic skill");
      expect(spawnWildcard.spec.systemPrompt).toContain("GAMMA_SECRET_DESCRIPTION");
    }

    // 3. Team mask ON with zero-skill roles: authorization hard-fails with ERR_SKILL_NOT_ALLOWED.
    const zeroTopology: TeamTopology = {
      ...skillTopology({ engineerSkills: [], researcherSkills: [] }),
      skillMaskEnabled: true,
    };
    const rigZero = await setupRig({ topology: zeroTopology });
    await installSkillFixtures(rigZero);
    const runZero = await createRunInRig(rigZero, { runId: "run-team-mask-on" });
    expect(runZero.roleSkillMask?.engineer).toEqual([]);
    expect(runZero.roleSkillMask?.researcher).toEqual([]);

    const addZeroEng = await routeCaptainTool(
      rigZero.engine,
      "orch_tasks",
      {
        action: "add",
        runId: runZero.runId,
        tasks: [
          makeTaskInput({
            id: "t-blocked-eng",
            title: "Blocked task",
            role: "engineer-1",
            kind: "research",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
            reviewQuorum: 0,
            skills: ["alpha"],
          }),
        ],
      },
      CAPTAIN_REF,
    );
    expect(addZeroEng.isError).toBe(true);
    const zeroEngPayload = parsePayload(addZeroEng);
    expect(zeroEngPayload.code).toBe("ERR_SKILL_NOT_ALLOWED");
    expect(zeroEngPayload.details).toMatchObject({
      runId: runZero.runId,
      taskId: "t-blocked-eng",
      role: "engineer-1",
      roleFamily: "engineer",
      disallowedSkills: ["alpha"],
      unauthorizedSkills: ["alpha"],
      allowedSkills: [],
    });

    const addZeroRes = await routeCaptainTool(
      rigZero.engine,
      "orch_tasks",
      {
        action: "add",
        runId: runZero.runId,
        tasks: [
          makeTaskInput({
            id: "t-blocked-res",
            title: "Blocked researcher task",
            role: "researcher",
            kind: "research",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
            reviewQuorum: 0,
            skills: ["alpha"],
          }),
        ],
      },
      CAPTAIN_REF,
    );
    expect(addZeroRes.isError).toBe(true);
    const zeroResPayload = parsePayload(addZeroRes);
    expect(zeroResPayload.code).toBe("ERR_SKILL_NOT_ALLOWED");
    expect(zeroResPayload.details).toMatchObject({
      runId: runZero.runId,
      taskId: "t-blocked-res",
      role: "researcher",
      roleFamily: "researcher",
      disallowedSkills: ["alpha"],
      unauthorizedSkills: ["alpha"],
      allowedSkills: [],
    });

    // 4. Team skillMaskEnabled undefined defaults to enabled: wildcard role accepts
    //    every discovered skill while zero-skill role still hard-rejects.
    const defaultMaskTopology: TeamTopology = skillTopology({
      engineerSkills: ["*"],
      researcherSkills: [],
    });
    expect(defaultMaskTopology.skillMaskEnabled).toBeUndefined();
    const rigDefault = await setupRig({ topology: defaultMaskTopology });
    await writeSkill(rigDefault.repoRoot, "alpha", {
      name: "Alpha Display",
      description: "ALPHA_DESCRIPTION deterministic skill",
    });
    await writeSkill(rigDefault.repoRoot, "beta", {
      description: "BETA_DESCRIPTION deterministic skill",
    });
    await writeSkill(rigDefault.repoRoot, "gamma", {
      name: "Gamma Secret Display",
      description: "GAMMA_SECRET_DESCRIPTION unauthorised secret skill",
    });
    await git(rigDefault.repoRoot, ["add", "-A"]);
    await git(rigDefault.repoRoot, ["commit", "-m", "add default-mask fixtures"]);
    const runDefault = await createRunInRig(rigDefault, { runId: "run-default-team-mask" });
    expect(runDefault.roleSkillMask?.engineer).toEqual(["*"]);
    expect(runDefault.roleSkillMask?.researcher).toEqual([]);

    const addDefaultEng = await routeCaptainTool(
      rigDefault.engine,
      "orch_tasks",
      {
        action: "add",
        runId: runDefault.runId,
        tasks: [
          makeTaskInput({
            id: "t-default-eng",
            title: "Wildcard engineer task",
            role: "engineer-1",
            kind: "research",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
            reviewQuorum: 0,
            skills: ["gamma"],
          }),
        ],
      },
      CAPTAIN_REF,
    );
    expect(addDefaultEng.isError, addDefaultEng.text).toBeFalsy();
    await rigDefault.engine.advanceRun(runDefault.runId);
    const spawnDefault = rigDefault.driver.calls.find(
      (call) =>
        call.method === "spawnAgent" &&
        call.spec.runId === runDefault.runId &&
        call.spec.role === "engineer-1",
    );
    expect(spawnDefault).toBeDefined();
    if (spawnDefault?.method === "spawnAgent") {
      expect(spawnDefault.spec.env.BATON_SKILL_MASK).toBe("*");
      expect(spawnDefault.spec.systemPrompt).toContain("ALPHA_DESCRIPTION deterministic skill");
      expect(spawnDefault.spec.systemPrompt).toContain("GAMMA_SECRET_DESCRIPTION");
      expect(spawnDefault.spec.systemPrompt).toContain("BETA_DESCRIPTION deterministic skill");
    }

    const addDefaultRes = await routeCaptainTool(
      rigDefault.engine,
      "orch_tasks",
      {
        action: "add",
        runId: runDefault.runId,
        tasks: [
          makeTaskInput({
            id: "t-default-res",
            title: "Zero-skill researcher task",
            role: "researcher",
            kind: "research",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
            reviewQuorum: 0,
            skills: ["alpha"],
          }),
        ],
      },
      CAPTAIN_REF,
    );
    expect(addDefaultRes.isError).toBe(true);
    const defaultResPayload = parsePayload(addDefaultRes);
    expect(defaultResPayload.code).toBe("ERR_SKILL_NOT_ALLOWED");
    expect(defaultResPayload.details).toMatchObject({
      runId: runDefault.runId,
      taskId: "t-default-res",
      role: "researcher",
      roleFamily: "researcher",
      disallowedSkills: ["alpha"],
      allowedSkills: [],
    });
  });
});

async function installSkillFixtures(rig: Rig): Promise<{ alphaDir: string; outsideDir: string }> {
  await writeSkill(rig.repoRoot, "beta", {
    description: "BETA_DESCRIPTION deterministic skill",
  });
  await writeSkill(rig.repoRoot, "gamma", {
    name: "Gamma Secret Display",
    description: "GAMMA_SECRET_DESCRIPTION unauthorised secret skill",
  });
  const alphaDir = await writeSkill(rig.repoRoot, "alpha", {
    name: "Alpha Display",
    description: "ALPHA_DESCRIPTION deterministic skill",
    files: {
      "notes.md": "alpha notes",
      "zeta.txt": "alpha zeta",
      "sub/guide.md": "alpha guide",
      ".env": "SECRET_ENV_VALUE",
      "secret.pem": "SECRET_PEM_VALUE",
      "credentials.json": "SECRET_CREDS_VALUE",
    },
  });
  const outsideDir = path.join(rig.repoRoot, "outside");
  await fs.mkdir(outsideDir, { recursive: true });
  const outsideFile = path.join(outsideDir, "secret.md");
  await fs.writeFile(outsideFile, "OUTSIDE_SECRET_CONTENT", "utf8");
  await fs.symlink(outsideFile, path.join(alphaDir, "link.md"));
  await fs.symlink(outsideDir, path.join(alphaDir, "linkdir"));
  return { alphaDir, outsideDir };
}

async function setupMemberSkillMember(
  rig: Rig,
  options: {
    runId: string;
    roleSkillMask?: Record<string, string[]>;
    taskRole: string;
    taskSkills?: string[];
  },
) {
  const run = await createRunInRig(rig, {
    runId: options.runId,
    ...(options.roleSkillMask !== undefined
      ? { roleSkillMask: options.roleSkillMask }
      : {}),
  });
  const taskId = `t-${options.runId}`;
  await seedTasks(rig, run.runId, [makeTaskInput({
    id: taskId,
    title: "Skill access task",
    role: options.taskRole,
    kind: "research",
    isolation: "read-only",
    inScope: [],
    verifyCommands: [],
    reviewQuorum: 0,
    ...(options.taskSkills !== undefined ? { skills: options.taskSkills } : {}),
  })]);
  const agentRef: AgentRef = {
    hostId: "local",
    workspaceId: "ws-v150-skill",
    agentId: `ag-${options.runId}`,
  };
  let attemptId = "";
  await rig.store.withRunLock(run.runId, async () => {
    const state = (await rig.store.loadSnapshot(run.runId))!;
    const member = state.members[options.taskRole] ?? makeMember(options.taskRole, agentRef, {
      state: "working",
      activeTaskId: taskId,
      activeAttemptId: null,
    });
    const leased = issueLease(
      {
        ...state,
        members: {
          ...state.members,
          [options.taskRole]: {
            ...member,
            state: "working",
            activeTaskId: taskId,
            activeAttemptId: null,
          },
        },
      },
      {
        taskId,
        role: options.taskRole,
        agentRef,
        baseCommit: null,
        worktreePath: null,
        branchName: null,
      },
      Date.now(),
    );
    expect(leased.ok, leased.ok ? undefined : leased.error.message).toBe(true);
    if (!leased.ok) return;
    attemptId = leased.value.lease.attemptId;
    await rig.engine.persistAndEmit(leased.value.state, leased.value.events);
  });
  return { run, taskId, attemptId, agentRef, role: options.taskRole };
}

