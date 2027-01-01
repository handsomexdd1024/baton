import { execFile as execFileCb } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FsStore, addTasksToRun } from "@baton/core";
import { GitExec, KernelVerifier, MergeQueue, WorktreeManager } from "@baton/isolation";
import {
  ERROR_HINT_MAX_CHARS,
  ERROR_NEXT_STEPS_MAX,
  ERROR_NEXT_STEP_MAX_CHARS,
  getDefaultRemediation,
  type AgentRef,
  type RunState,
  type TeamTopology,
} from "@baton/protocol";
import {
  DEFAULT_MCP_HOST_SETTINGS,
  HttpIpcServer,
  MockHostDriver,
  OrchestratorEngine,
  ToolRouter,
  applyRemediation,
  remediateCaptainError,
  remediateMemberError,
} from "@baton/server";
import { makeMember, makeTaskInput, makeTopology } from "../../core/test/fixtures.js";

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
  await runGit(["config", "user.name", "Error Hints Test"]);
  await runGit(["config", "user.email", "error-hints@orchestrator.local"]);
  await runGit(["config", "commit.gpgsign", "false"]);
  await fs.writeFile(path.join(dir, "README.md"), "# error hints\n", "utf8");
  await runGit(["add", "-A"]);
  await runGit(["commit", "-m", "init"]);
  return dir;
}

const CAPTAIN_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-error-hints",
  agentId: "ag-captain-hints",
};
const SEED_ENG_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-error-hints",
  agentId: "ag-seeded-engineer-1",
};
const OTHER_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-error-hints",
  agentId: "ag-other-hints",
};

function parse(res: { text: string; data?: unknown }): Record<string, unknown> {
  if (res.data && typeof res.data === "object") return res.data as Record<string, unknown>;
  return JSON.parse(res.text) as Record<string, unknown>;
}

function expectRemediationShape(payload: Record<string, unknown>): void {
  expect(typeof payload.hint).toBe("string");
  expect((payload.hint as string).length).toBeGreaterThan(0);
  expect((payload.hint as string).length).toBeLessThanOrEqual(ERROR_HINT_MAX_CHARS);
  expect(Array.isArray(payload.nextSteps)).toBe(true);
  const steps = payload.nextSteps as string[];
  expect(steps.length).toBeGreaterThan(0);
  expect(steps.length).toBeLessThanOrEqual(ERROR_NEXT_STEPS_MAX);
  for (const step of steps) {
    expect(step.length).toBeGreaterThan(0);
    expect(step.length).toBeLessThanOrEqual(ERROR_NEXT_STEP_MAX_CHARS);
  }
}

describe("actionable tool error hints", () => {
  const tempDirs: string[] = [];
  const engines: OrchestratorEngine[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (engines.length > 0) {
      await engines.pop()!.stop().catch(() => undefined);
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

  async function setupEngine(loadTeams?: () => Promise<Record<string, TeamTopology>>) {
    const repoRoot = await createTempRepo("dpo-error-hints-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver();
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      sweepIntervalMs: 0,
      captainDebounceMs: 0,
      loadTeams: loadTeams ?? (async () => ({ "default-dev": makeTopology() })),
    });
    engines.push(engine);
    await engine.start();
    const router = new ToolRouter(engine);
    return { repoRoot, store, driver, engine, router };
  }

  async function seedRun(options?: { loadTeams?: () => Promise<Record<string, TeamTopology>> }) {
    const ctx = await setupEngine(options?.loadTeams);
    const run = await ctx.engine.createRun({
      runId: "run-hints",
      repoRoot: ctx.repoRoot,
      teamName: "default-dev",
      mode: "contract",
      captainRef: CAPTAIN_REF,
      teamTopology: makeTopology(),
      testAuthorExempt: true,
    });
    await ctx.store.withRunLock(run.runId, async () => {
      const latest = (await ctx.store.loadSnapshot(run.runId))!;
      const tasks = Array.from({ length: 10 }, (_, index) =>
        makeTaskInput({
          id: `t-${index + 1}`,
          title: `Task ${index + 1}`,
          kind: "research",
          role: "engineer-1",
          isolation: "read-only",
          inScope: [],
          verifyCommands: [],
          ...(index === 9 ? { after: ["t-2"] } : {}),
        }),
      );
      const added = addTasksToRun(latest, tasks, ctx.engine.now());
      if (!added.ok) throw new Error(added.error.message);
      const seededMember = makeMember("engineer-1", SEED_ENG_REF);
      await ctx.engine.persistAndEmit(
        { ...added.value.state, members: { ...added.value.state.members, "engineer-1": seededMember } },
        added.value.events,
      );
    });
    const state = (await ctx.engine.getRun(run.runId))!;
    const engRef = state.members["engineer-1"]!.agentRef;
    return { ...ctx, run, state, engRef };
  }

  it("injects run state context into captain task-not-found hints and caps available ids", async () => {
    const { engine, router, run } = await seedRun();
    const missing = await router.callCaptainTool(
      "orch_tasks",
      { action: "detail", runId: run.runId, taskId: "t-missing" },
      CAPTAIN_REF,
    );
    expect(missing.isError).toBe(true);
    const payload = parse(missing);
    expect(payload.ok).toBe(false);
    expect(payload.code).toBe("ERR_NOT_FOUND");
    expect(payload.message).toContain('Task "t-missing" not found');
    expect(payload.message).toContain("Available:");
    expectRemediationShape(payload);
    expect(payload.hint).toContain("existing task id");
    const details = payload.details as Record<string, unknown>;
    const context = details.context as Record<string, unknown>;
    expect(context.runId).toBe(run.runId);
    expect(context.runStatus).toBe(run.status);
    const taskIds = context.taskIds as string[];
    expect(taskIds).toHaveLength(8);
    expect((payload.message as string).split("Available: ")[1]!.split(", ")).toHaveLength(8);
    expect(context.roles).toContain("engineer-1");

    // Missing run produces run-specific actionable guidance without state context.
    const missingRun = await router.callCaptainTool(
      "orch_tasks",
      { action: "detail", runId: "run-absent", taskId: "t-1" },
      CAPTAIN_REF,
    );
    expect(missingRun.isError).toBe(true);
    const runPayload = parse(missingRun);
    expect(runPayload.message).toBe(
      'Run "run-absent" not found for this caller; verify runId.',
    );
    expectRemediationShape(runPayload);
    expect(runPayload.hint).toContain("list existing runs");

    // Non-captain callers get permission-specific remediation.
    const notCaptain = await router.callCaptainTool(
      "orch_tasks",
      { action: "list", runId: run.runId },
      OTHER_REF,
    );
    expect(notCaptain.isError).toBe(true);
    const deniedPayload = parse(notCaptain);
    expect(deniedPayload.code).toBe("ERR_PERMISSION_DENIED");
    expect(deniedPayload.message).toBe(
      `Only Conductor owning run "${run.runId}" may control it.`,
    );
    expectRemediationShape(deniedPayload);
    expect((deniedPayload.hint as string).toLowerCase()).toContain("not the conductor");

    // ok:true results are untouched by remediation.
    const okList = await router.callCaptainTool(
      "orch_tasks",
      { action: "list", runId: run.runId },
      CAPTAIN_REF,
    );
    expect(okList.isError).toBeFalsy();
    const okPayload = parse(okList);
    expect(okPayload.ok).toBe(true);
    expect(okPayload).not.toHaveProperty("hint");
    expect(okPayload).not.toHaveProperty("nextSteps");
    expect(engine.isStarted()).toBe(true);
  });

  it("injects member state context and wrong-tool guidance through the member router", async () => {
    const { router, run, engRef } = await seedRun();
    const missingTask = await router.callMemberTool(
      "member_task",
      { action: "show", runId: run.runId, taskId: "t-missing" },
      engRef,
    );
    expect(missingTask.isError).toBe(true);
    const payload = parse(missingTask);
    expect(payload.code).toBe("ERR_NOT_FOUND");
    expect(payload.message).toContain('Task "t-missing" not found');
    expect(payload.message).toContain("Available:");
    expectRemediationShape(payload);
    expect(payload.hint).toContain("task id you own");
    const details = payload.details as Record<string, unknown>;
    const context = details.context as Record<string, unknown>;
    expect(context.runStatus).toBe(run.status);
    expect(context.taskIds).toHaveLength(8);
    expect(context.roles).toContain("engineer-1");

    const wrongTool = await router.callMemberTool("orch_status", { runId: run.runId }, engRef);
    expect(wrongTool.isError).toBe(true);
    const wrongPayload = parse(wrongTool);
    expect(wrongPayload.code).toBe("ERR_PERMISSION_DENIED");
    expect(wrongPayload.message).toContain('Tool "orch_status"');
    expectRemediationShape(wrongPayload);
    expect(wrongPayload.hint).toContain("other role");
    expect(wrongPayload.hint).toContain("member_task");

    const okShow = await router.callMemberTool(
      "member_task",
      { action: "show", runId: run.runId, taskId: "t-1" },
      engRef,
    );
    expect(okShow.isError).toBeFalsy();
    const okPayload = parse(okShow);
    expect(okPayload.ok).toBe(true);
    expect(okPayload).not.toHaveProperty("hint");
    expect(okPayload).not.toHaveProperty("nextSteps");
  });

  it("covers high-value remediation sites without leaking stacks", async () => {
    const { state, run, engRef } = await seedRun();
    const memberCaller = { role: "engineer-1", attemptId: "att-1", taskId: "t-1", runId: run.runId };

    const reviewDone = remediateMemberError(
      state,
      "member_task",
      "done",
      engRef,
      {
        code: "ERR_INVALID_STATE",
        message:
          'Review task "t-1" cannot be completed with member_task(done); use member_verdict instead',
        details: { taskId: "t-1", kind: "review" },
      },
    );
    expect(reviewDone.message).toBe(
      'Task "t-1" is a review task; member_task(done) cannot close it.',
    );
    expect(reviewDone.hint).toContain("member_verdict");
    expect(reviewDone.nextSteps[0]).toContain("member_verdict");

    const nonReviewVerdict = remediateMemberError(
      state,
      "member_verdict",
      "submit",
      engRef,
      { code: "ERR_INVALID_STATE", message: 'Task "t-1" is not a review task', details: { taskId: "t-1" } },
    );
    expect(nonReviewVerdict.message).toContain("is not a review task");
    expect(nonReviewVerdict.hint).toContain("member_verdict only closes review tasks");
    expect(nonReviewVerdict.nextSteps[0]).toContain("member_task");

    const revoked = remediateMemberError(
      state,
      "member_task",
      "claim",
      engRef,
      {
        code: "ERR_LEASE_REVOKED",
        message: 'Attempt lease "att-old" is no longer active for this caller',
        details: { attemptId: "att-old", nextHint: "Do not reuse the stale attemptId." },
      },
    );
    expect(revoked.hint).toBe("Do not reuse the stale attemptId.");
    expect(revoked.message).toContain('Lease "att-old" is revoked or inactive');
    expect(revoked.nextSteps.some((step) => step.includes("member_task(action=\"show\")"))).toBe(true);

    const conflict = remediateMemberError(
      state,
      "member_task",
      "claim",
      engRef,
      {
        code: "ERR_LEASE_CONFLICT",
        message: 'Task "t-1" already has an active lease held by another member',
        details: { taskId: "t-1", activeAttemptId: "att-other" },
      },
    );
    expect(conflict.message).toBe('Task "t-1" already leased by "att-other".');
    expect(conflict.hint).toContain("Another active lease");
    expect(conflict.nextSteps.some((step) => step.includes("released or revoked"))).toBe(true);

    const selfReview = remediateMemberError(
      state,
      "member_task",
      "claim",
      engRef,
      {
        code: "ERR_SELF_REVIEW_FORBIDDEN",
        message: 'Role "engineer-1" cannot claim review task "t-review" for its own work',
        details: { taskId: "t-review", reviewedTaskId: "t-1" },
      },
    );
    expect(selfReview.message).toContain("self-review forbidden");
    expect(selfReview.hint).toContain("cannot review your own work");
    expect(selfReview.details?.context).toBeDefined();

    const planRequired = remediateMemberError(
      state,
      "member_task",
      "done",
      engRef,
      {
        code: "ERR_INVALID_STATE",
        message: 'Task "t-1" requires an approved plan before completion',
        details: { taskId: "t-1", planStatus: "submitted" },
      },
    );
    expect(planRequired.message).toContain('planStatus="submitted"');
    expect(planRequired.hint).toContain("member_plan");
    expect(planRequired.details?.planStatus).toBe("submitted");

    const claimNotReady = remediateMemberError(
      state,
      "member_task",
      "claim",
      engRef,
      {
        code: "ERR_INVALID_STATE",
        message: 'Task "t-10" has unfinished dependencies',
        details: { taskId: "t-10" },
      },
    );
    expect(claimNotReady.message).toContain("unfinished dependencies");
    expect(claimNotReady.details?.status).toBe("pending");
    expect(claimNotReady.details?.unfinishedDependencies).toContain("t-2");
    expect(claimNotReady.hint).toContain("dependencies are not done");

    const noteOversize = remediateCaptainError(state, "orch_note", "write", {
      code: "ERR_CONTRACT_VIOLATION",
      message: 'Shared note "big" exceeds maximum size (40000 > 32768 bytes)',
      details: { key: "big", bytes: 40000, maxBytes: 32768 },
    });
    expect(noteOversize.message).toBe('Note "big" is 40000 bytes > 32768 bytes; nothing was written.');
    expect(noteOversize.hint).toContain("<= 32768 bytes");
    expect(noteOversize.details?.key).toBe("big");
    expect(noteOversize.details?.bytes).toBe(40000);

    const noteOversizeDynamic = remediateCaptainError(state, "orch_note", "write", {
      code: "ERR_CONTRACT_VIOLATION",
      message: 'Shared note "big-dyn" exceeds maximum size (70000 > 65536 bytes)',
      details: { key: "big-dyn", bytes: 70000, maxBytes: 65536 },
    });
    expect(noteOversizeDynamic.message).toBe(
      'Note "big-dyn" is 70000 bytes > 65536 bytes; nothing was written.',
    );
    expect(noteOversizeDynamic.hint).toContain("<= 65536 bytes");
    expect(noteOversizeDynamic.nextSteps.join(" ")).toContain("<= 65536 bytes");
    expect(noteOversizeDynamic.details?.maxBytes).toBe(65536);

    const noteMissing = remediateCaptainError(state, "orch_note", "read", {
      code: "ERR_NOT_FOUND",
      message: 'Shared note "missing" not found',
      details: { key: "missing" },
    });
    expect(noteMissing.message).toBe('Shared note "missing" not found. Existing: none.');
    expect(noteMissing.nextSteps[0]).toContain('orch_note(action="list")');
    expect(noteMissing.hint).toContain("<= 32768 bytes");

    const noteMissingDynamic = remediateCaptainError(state, "orch_note", "read", {
      code: "ERR_NOT_FOUND",
      message: 'Shared note "missing-dyn" not found',
      details: { key: "missing-dyn", maxBytes: 65536 },
    });
    expect(noteMissingDynamic.hint).toContain("<= 65536 bytes");
    expect(noteMissingDynamic.nextSteps.join(" ")).toContain("<= 65536 bytes");
    expect(noteMissingDynamic.nextSteps.join(" ")).not.toContain("32768");
    expect(noteMissingDynamic.details?.maxBytes).toBe(65536);

    const noteMissingDynamicMember = remediateMemberError(
      state,
      "member_note",
      "read",
      { role: "engineer-1" },
      {
        code: "ERR_NOT_FOUND",
        message: 'Shared note "missing-dyn-member" not found',
        details: { key: "missing-dyn-member", maxBytes: 65536 },
      },
    );
    expect(noteMissingDynamicMember.hint).toContain("<= 65536 bytes");
    expect(noteMissingDynamicMember.nextSteps.join(" ")).toContain("<= 65536 bytes");

    const roleMissing = remediateCaptainError(state, "orch_tasks", "add", {
      code: "ERR_NOT_FOUND",
      message: 'Role "architect-x" not found in run "run-hints"',
    });
    expect(roleMissing.message).toBe('Role "architect-x" not found; valid roles: engineer-1.');
    expect(roleMissing.hint).toContain("declared flat team role");
    expect(roleMissing.hint).not.toContain("orch_role");

    const artifactPath = remediateMemberError(
      state,
      "member_task",
      "done",
      memberCaller,
      {
        code: "ERR_CONTRACT_VIOLATION",
        message: 'Artifact path "src/x.ts" must stay inside artifacts/att-1/',
        details: { artifactPath: "src/x.ts" },
      },
    );
    expect(artifactPath.message).toBe(
      'Artifact path "src/x.ts" must stay inside artifacts/att-1/.',
    );
    expect(artifactPath.hint).toContain("must stay under artifacts/<attemptId>/");
    expect(artifactPath.details?.artifactPath).toBe("src/x.ts");

    const artifactManifest = remediateMemberError(
      state,
      "member_task",
      "done",
      memberCaller,
      {
        code: "ERR_VERIFY_FAILED",
        message: 'Artifact "artifacts/att-1/result.json" is not in the upload manifest',
        details: { artifactPath: "artifacts/att-1/result.json" },
      },
    );
    expect(artifactManifest.hint).toContain("upload manifest");
    expect(artifactManifest.nextSteps[0]).toContain("artifacts/att-1/");

    const verifyFailed = remediateCaptainError(state, "orch_tasks", "detail", {
      code: "ERR_VERIFY_FAILED",
      message: 'Independent verification failed for task "t-1" (attempt "att-1")',
      details: { taskId: "t-1", attemptId: "att-1" },
    });
    expect(verifyFailed.message).toBe(
      'Verification failed for task "t-1" (attempt "att-1"); do not resubmit unchanged evidence.',
    );
    expect(verifyFailed.hint).toContain("read the failing output");
    expect(verifyFailed.nextSteps.some((step) => step.includes("verifyCommands"))).toBe(true);
    expect(verifyFailed.nextSteps.some((step) => step.includes("artifacts/<attemptId>/"))).toBe(true);

    const invalidInput = remediateCaptainError(state, "orch_tasks", "detail", {
      code: "ERR_CONTRACT_VIOLATION",
      message: 'Invalid input for "orch_tasks"',
      details: { tool: "orch_tasks", issues: [{ path: "action", message: "Invalid input" }] },
    });
    expect(invalidInput.message).toContain('Invalid input for "orch_tasks"');
    expect(invalidInput.nextSteps[0]).toContain("details.issues");

    const pausedState: RunState = { ...state, status: "paused" };
    const pausedCaptain = remediateCaptainError(pausedState, "orch_tasks", "add", {
      code: "ERR_INVALID_STATE",
      message: `Cannot add tasks while run "${run.runId}" is "paused" (expected "active")`,
      details: { runId: run.runId, status: "paused" },
    });
    expect(pausedCaptain.message).toBe(`Run "${run.runId}" is paused; action blocked.`);
    expect(pausedCaptain.hint).toContain("paused");
    expect(pausedCaptain.nextSteps[0]).toContain("resume");

    const pausedMember = remediateMemberError(pausedState, "member_task", "claim", engRef, {
      code: "ERR_INVALID_STATE",
      message: `Cannot claim while run "${run.runId}" is "paused" (expected "active")`,
      details: { runId: run.runId, status: "paused" },
    });
    expect(pausedMember.nextSteps.some((step) => step.includes("member_report"))).toBe(true);

    const closedState: RunState = { ...state, status: "closed" };
    const closedCaptain = remediateCaptainError(closedState, "orch_tasks", "add", {
      code: "ERR_INVALID_STATE",
      message: `Cannot add tasks while run "${run.runId}" is "closed" (expected "active")`,
      details: { runId: run.runId, status: "closed" },
    });
    expect(closedCaptain.message).toBe(`Run "${run.runId}" is closed; cannot accept action.`);
    expect(closedCaptain.hint).toContain("cannot be reopened");

    const withStack = remediateCaptainError(state, "orch_tasks", "add", {
      code: "ERR_INTERNAL",
      message: "boom",
      details: { tool: "orch_tasks", stack: "Error: boom\n    at route (/srv/router.ts:1:2)" },
      hint: "Retry after fixing Authorization: Bearer top-secret\n    at leak (/srv/leak.ts:9:9)",
    });
    expect(withStack.hint).not.toContain("top-secret");
    expect(withStack.hint).not.toContain("at leak");
    expect(JSON.stringify(withStack)).not.toContain("at route");
  });

  it("applyRemediation leaves ok:true untouched and sanitizes rebuilt error payloads", () => {
    const success = { isError: false, text: '{"ok":true,"count":2}', data: { ok: true, count: 2 } };
    expect(applyRemediation(success, { hint: "ignored", nextSteps: ["ignored"] })).toBe(success);

    const rawError = {
      isError: true,
      text: JSON.stringify({ ok: false, code: "ERR_NOT_FOUND", message: "missing" }),
      data: { ok: false, code: "ERR_NOT_FOUND", message: "missing" },
    };
    const updated = applyRemediation(rawError, {
      hint: "Do not retry token=abc123secret",
      nextSteps: ["one\nline", "two"],
      message: "Task not found; use an exact id.",
      details: { runId: "r1" },
    });
    const payload = JSON.parse(updated.text!) as Record<string, unknown>;
    expect(payload.ok).toBe(false);
    expect(payload.code).toBe("ERR_NOT_FOUND");
    expect(payload.message).toBe("Task not found; use an exact id.");
    expect(payload.hint).toBe("Do not retry token=[REDACTED]");
    expect(payload.nextSteps).toEqual(["one line", "two"]);
    expect(payload.details).toEqual({ runId: "r1" });
    expectRemediationShape(payload);
  });

  it("applyRemediation strips stack, sanitizes merged details.nextHint, and falls back to the default hint when both hints are empty", () => {
    const rawDetails = {
      stack: "Error: raw\n    at raw (/srv/raw.ts:1:2)",
      nextHint: "Retry with token=leak222\n    at helper (/srv/helper.ts:2:3)",
      nested: {
        ok: false,
        stack: "Error: nested\n    at nested (/srv/nested.ts:3:4)",
        nextHint: "Use Bearer super-secret-token",
      },
    };
    const rebuilt = applyRemediation(
      {
        isError: true,
        text: JSON.stringify({
          ok: false,
          code: "ERR_NOT_FOUND",
          message: "missing",
          details: rawDetails,
        }),
        data: {
          ok: false,
          code: "ERR_NOT_FOUND",
          message: "missing",
          details: rawDetails,
        },
      },
      {
        hint: "   ",
        nextSteps: [],
        details: {
          stack: "Error: remediation\n    at remediation (/srv/rem.ts:5:6)",
          merged: true,
        },
      },
    );
    expect(rebuilt.isError).toBe(true);
    const payload = JSON.parse(rebuilt.text!) as Record<string, unknown>;
    expect(payload.code).toBe("ERR_NOT_FOUND");
    expect(payload.hint).toBe(getDefaultRemediation("ERR_NOT_FOUND").hint);
    expect(rebuilt.text).not.toContain("leak222");
    expect(rebuilt.text).not.toContain("super-secret-token");
    expect(rebuilt.text).not.toContain("at helper");
    expect(rebuilt.text).not.toContain("at raw");
    expect(rebuilt.text).not.toContain("at nested");
    expect(rebuilt.text).not.toContain("at remediation");
    expect(JSON.stringify(payload)).not.toContain("stack");
    const details = payload.details as Record<string, unknown>;
    expect(details.merged).toBe(true);
    expect(details.nextHint).toBe("Retry with token=[REDACTED]");
    expect(details.nested).toEqual({
      ok: false,
      nextHint: "Use Bearer [REDACTED]",
    });
    expectRemediationShape(payload);

    // Array-nested stack/nextHint and remediation.details nextHint sanitization + empty removal.
    const sanitizedMerge = applyRemediation(
      {
        isError: true,
        text: JSON.stringify({
          ok: false,
          code: "ERR_VERIFY_FAILED",
          message: "verify failed",
          hint: "   ",
          nextSteps: [],
          details: {
            nextHint: "old secret=old-leak",
            items: [
              { ok: false, stack: "Error: s\n    at arr (/srv/arr.ts:1:1)", nextHint: "No passwd=arr-leak" },
              { nextHint: "   \n    at blank (/srv/blank.ts:2:2)" },
            ],
          },
        }),
        data: {
          ok: false,
          code: "ERR_VERIFY_FAILED",
          message: "verify failed",
          hint: "   ",
          nextSteps: [],
          details: {
            nextHint: "old secret=old-leak",
            items: [
              { ok: false, stack: "Error: s\n    at arr (/srv/arr.ts:1:1)", nextHint: "No passwd=arr-leak" },
              { nextHint: "   \n    at blank (/srv/blank.ts:2:2)" },
            ],
          },
        },
      },
      {
        hint: "",
        nextSteps: [],
        details: {
          nextHint: "   \n    at remBlank (/srv/rem-blank.ts:3:4)",
        },
      },
    );
    const mergedPayload = JSON.parse(sanitizedMerge.text!) as Record<string, unknown>;
    expect(mergedPayload.hint).toBe(getDefaultRemediation("ERR_VERIFY_FAILED").hint);
    expect(mergedPayload.nextSteps).toEqual(getDefaultRemediation("ERR_VERIFY_FAILED").nextSteps);
    expect(mergedPayload.details).toEqual({
      items: [{ ok: false, nextHint: "No passwd=[REDACTED]" }, {}],
    });
    expect(sanitizedMerge.text).not.toContain("old-leak");
    expect(sanitizedMerge.text).not.toContain("arr-leak");
    expect(sanitizedMerge.text).not.toContain("at arr");
    expect(sanitizedMerge.text).not.toContain("at blank");
    expect(sanitizedMerge.text).not.toContain("remBlank");
    expect(sanitizedMerge.text).not.toContain("stack");
    expectRemediationShape(mergedPayload);

    // When stripping stack and empty nextHint leaves no details, details key is omitted.
    const emptyMerged = applyRemediation(
      {
        isError: true,
        text: JSON.stringify({
          ok: false,
          code: "ERR_INTERNAL",
          message: "boom",
          hint: "",
          details: { stack: "Error: only", nextHint: "  \u0000  " },
        }),
        data: {
          ok: false,
          code: "ERR_INTERNAL",
          message: "boom",
          hint: "",
          details: { stack: "Error: only", nextHint: "  \u0000  " },
        },
      },
      {
        hint: "",
        nextSteps: [],
        details: { stack: "Error: rem-only" },
      },
    );
    const emptyMergedPayload = JSON.parse(emptyMerged.text!) as Record<string, unknown>;
    expect(emptyMergedPayload).not.toHaveProperty("details");
    expect(emptyMergedPayload.hint).toBe(getDefaultRemediation("ERR_INTERNAL").hint);
    expect(emptyMergedPayload.nextSteps).toEqual(getDefaultRemediation("ERR_INTERNAL").nextSteps);
  });

  it("covers live router remediation paths including notes, schema issues, identity, paused/closed runs, and verification failures", async () => {
    const { engine, router, run, engRef, store } = await seedRun();

    // Shared note missing lists existing note keys written earlier.
    const written = await router.callCaptainTool(
      "orch_note",
      {
        action: "write",
        runId: run.runId,
        key: "spec-1",
        title: "Spec",
        body: "hello",
      },
      CAPTAIN_REF,
    );
    expect(written.isError, written.text).toBeFalsy();
    const missingNote = await router.callCaptainTool(
      "orch_note",
      { action: "read", runId: run.runId, key: "missing-note" },
      CAPTAIN_REF,
    );
    expect(missingNote.isError).toBe(true);
    const missingNotePayload = parse(missingNote);
    expect(missingNotePayload.code).toBe("ERR_NOT_FOUND");
    expect(missingNotePayload.message).toContain("spec-1");
    expectRemediationShape(missingNotePayload);
    expect((missingNotePayload.details as { context: { noteKeys: string[] } }).context.noteKeys).toContain("spec-1");

    // Oversize shared note rejected with byte details and remediation.
    const oversizeNote = await router.callMemberTool(
      "member_note",
      {
        action: "write",
        runId: run.runId,
        key: "too-big",
        title: "Huge",
        body: "x".repeat(40_000),
      },
      engRef,
    );
    expect(oversizeNote.isError).toBe(true);
    const oversizePayload = parse(oversizeNote);
    expect(oversizePayload.code).toBe("ERR_CONTRACT_VIOLATION");
    expectRemediationShape(oversizePayload);
    expect(oversizePayload.message).toContain("too-big");

    // Schema validation failures on both role routers include details.issues + remediation.
    const capInvalid = await router.callCaptainTool(
      "orch_tasks",
      { action: "bogus", runId: run.runId },
      CAPTAIN_REF,
    );
    expect(capInvalid.isError).toBe(true);
    const capInvalidPayload = parse(capInvalid);
    expect(capInvalidPayload.code).toBe("ERR_CONTRACT_VIOLATION");
    expect(Array.isArray((capInvalidPayload.details as Record<string, unknown>).issues)).toBe(true);
    expectRemediationShape(capInvalidPayload);

    const memInvalid = await router.callMemberTool(
      "member_task",
      { action: "bogus", runId: run.runId },
      engRef,
    );
    expect(memInvalid.isError).toBe(true);
    const memInvalidPayload = parse(memInvalid);
    expect(memInvalidPayload.code).toBe("ERR_CONTRACT_VIOLATION");
    expect(Array.isArray((memInvalidPayload.details as Record<string, unknown>).issues)).toBe(true);
    expectRemediationShape(memInvalidPayload);

    // Wrong tool for captain and invalid caller identity at ToolRouter boundary.
    const capWrongTool = await router.callCaptainTool(
      "member_task",
      { action: "show", runId: run.runId, taskId: "t-1" },
      CAPTAIN_REF,
    );
    expect(capWrongTool.isError).toBe(true);
    const capWrongPayload = parse(capWrongTool);
    expect(capWrongPayload.code).toBe("ERR_PERMISSION_DENIED");
    expectRemediationShape(capWrongPayload);
    expect(capWrongPayload.hint).toContain("orch_status");

    const badIdentity = await router.callMemberTool(
      "member_task",
      { action: "show", runId: run.runId, taskId: "t-1" },
      { hostId: "local", workspaceId: "ws-error-hints", agentId: "   " },
    );
    expect(badIdentity.isError).toBe(true);
    const badIdPayload = parse(badIdentity);
    expect(badIdPayload.code).toBe("ERR_PERMISSION_DENIED");
    expectRemediationShape(badIdPayload);

    // Ensure run is active, then exercise real verify failure on member_task(done).
    await store.withRunLock(run.runId, async () => {
      const latest = (await store.loadSnapshot(run.runId))!;
      await engine.persistAndEmit({ ...latest, status: "active" }, []);
    });
    const addFailTask = await router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-verify-fail",
            title: "Failing verify",
            kind: "implementation",
            role: "engineer-1",
            isolation: "worktree",
            inScope: ["README.md"],
            verifyCommands: [`"${process.execPath}" -e "process.exit(1)"`],
          }),
        ],
      },
      CAPTAIN_REF,
    );
    expect(addFailTask.isError, addFailTask.text).toBeFalsy();
    const afterAdd = (await engine.getRun(run.runId))!;
    // direct-mcp transport spawns a fresh member agent on dispatch rather than reusing idle members.
    const activeEngRef = afterAdd.members["engineer-1"]!.agentRef;
    let attemptId = afterAdd.tasks["t-verify-fail"]?.activeAttemptId ?? null;
    if (!attemptId) {
      const claimed = await router.callMemberTool(
        "member_task",
        { action: "claim", runId: run.runId, taskId: "t-verify-fail" },
        activeEngRef,
      );
      expect(claimed.isError, claimed.text).toBeFalsy();
      attemptId = parse(claimed).attemptId as string;
    }
    const verifyFail = await router.callMemberTool(
      "member_task",
      {
        action: "done",
        runId: run.runId,
        taskId: "t-verify-fail",
        attemptId,
        summary: "attempted",
      },
      activeEngRef,
    );
    expect(verifyFail.isError).toBe(true);
    const verifyPayload = parse(verifyFail);
    expect(verifyPayload.code).toBe("ERR_VERIFY_FAILED");
    expectRemediationShape(verifyPayload);
    expect((verifyPayload.details as { failedCommands?: unknown[] }).failedCommands).toHaveLength(1);

    // Pause and close transitions return status-specific remediation through live routers.
    await store.withRunLock(run.runId, async () => {
      const latest = (await store.loadSnapshot(run.runId))!;
      await engine.persistAndEmit({ ...latest, status: "paused" }, []);
    });
    const pausedClaim = await router.callMemberTool(
      "member_task",
      { action: "claim", runId: run.runId, taskId: "t-2" },
      activeEngRef,
    );
    expect(pausedClaim.isError).toBe(true);
    const pausedClaimPayload = parse(pausedClaim);
    expect(pausedClaimPayload.code).toBe("ERR_INVALID_STATE");
    expect(pausedClaimPayload.message).toContain("paused");
    expectRemediationShape(pausedClaimPayload);

    await store.withRunLock(run.runId, async () => {
      const latest = (await store.loadSnapshot(run.runId))!;
      await engine.persistAndEmit({ ...latest, status: "closed" }, []);
    });
    const closedSpawn = await router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-closed-add",
            title: "Closed add",
            kind: "research",
            role: "engineer-2",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      CAPTAIN_REF,
    );
    expect(closedSpawn.isError).toBe(true);
    const closedPayload = parse(closedSpawn);
    expect(closedPayload.code).toBe("ERR_INVALID_STATE");
    expect(closedPayload.message).toContain("closed");
    expectRemediationShape(closedPayload);
  });

  it("covers remaining remediation branches (draft, role/merge/topology missing, plan states, concurrency, brief)", async () => {
    const { state, run, engRef } = await seedRun();

    const draftState: RunState = { ...state, status: "draft" };
    const draftCap = remediateCaptainError(draftState, "orch_tasks", "add", {
      code: "ERR_INVALID_STATE",
      message: `Cannot add tasks while run "${run.runId}" is "draft" (expected "active")`,
    });
    expect(draftCap.nextSteps.some((s) => s.includes("kickoff"))).toBe(true);

    const roleMissing = remediateCaptainError(state, "orch_tasks", "add", {
      code: "ERR_NOT_FOUND",
      message: 'ERR_ROLE_UNRESOLVED: role "nonexistent-role" is not declared in the run topology',
      details: { reason: "ERR_ROLE_UNRESOLVED", role: "nonexistent-role" },
    });
    expect(roleMissing.message).toContain('Role "nonexistent-role"');
    expect(roleMissing.hint).toContain("flat team role");
    expect(roleMissing.nextSteps.some((s) => s.includes("create a new run"))).toBe(true);

    const mergeMissing = remediateCaptainError(state, "orch_merge", "resolve", {
      code: "ERR_NOT_FOUND",
      message: 'Merge queue entry "mq-999" not found',
    });
    expect(mergeMissing.message).toContain('Merge queue entry "mq-999" not found');

    const topoMissing = remediateCaptainError(state, "orch_tasks", "add", {
      code: "ERR_NOT_FOUND",
      message: 'Team topology "default-dev" not found',
    });
    expect(topoMissing.hint).toContain("topology");

    const noPlanNeeded = remediateMemberError(state, "member_plan", "submit", engRef, {
      code: "ERR_INVALID_STATE",
      message: 'Task "t-1" does not require plan approval',
      details: { taskId: "t-1" },
    });
    expect(noPlanNeeded.hint).toContain("does not need a plan");

    const alreadyApproved = remediateMemberError(state, "member_plan", "submit", engRef, {
      code: "ERR_INVALID_STATE",
      message: 'Plan for task "t-1" is already approved',
      details: { taskId: "t-1" },
    });
    expect(alreadyApproved.hint).toContain("already approved");

    const blankPlan = remediateMemberError(state, "member_plan", "submit", engRef, {
      code: "ERR_CONTRACT_VIOLATION",
      message: "planText must contain non-whitespace text",
    });
    expect(blankPlan.hint).toContain("blank plan");

    const roleLimit = remediateMemberError(state, "member_task", "claim", engRef, {
      code: "ERR_CONCURRENCY_LIMIT",
      message: 'Concurrency limit reached for role "engineer-1" (max=2)',
      details: { role: "engineer-1", roleFamily: "engineer", maxConcurrency: 2 },
    });
    expect(roleLimit.message).toBe('Role "engineer-1" concurrency limit reached (max=2); task not claimed.');

    const instanceLimit = remediateCaptainError(state, "orch_tasks", "add", {
      code: "ERR_CONCURRENCY_LIMIT",
      message: 'All 2 live instance slots for role "engineer" are busy',
      details: { role: "engineer", maxConcurrency: 2 },
    });
    expect(instanceLimit.message).toContain('All live instance slots for role "engineer" are busy (max=2)');

    const rosterLimit = remediateCaptainError(state, "orch_tasks", "add", {
      code: "ERR_CONCURRENCY_LIMIT",
      message: "Roster cap reached: maxActiveMembers (4)",
    });
    expect(rosterLimit.message).toContain("max=4");

    const briefUnconfirmed = remediateCaptainError(state, "orch_run", "kickoff", {
      code: "ERR_BRIEF_UNCONFIRMED",
      message: "brief not confirmed",
      details: { runId: run.runId },
    });
    expect(briefUnconfirmed.message).toContain(run.runId);
    expect(briefUnconfirmed.hint.length).toBeGreaterThan(0);
  });

  it("never leaks stack traces when tools throw or return malformed results", async () => {
    const { engine, router, run } = await seedRun();
    const boom = new Error("database exploded secret=abc123");
    const uniqueFrame = "uniqueThrownFrameMarker";
    boom.stack = `Error: database exploded\n    at ${uniqueFrame} (/internal/secret/path.ts:99:13)`;

    const errorSpy = vi.fn();
    const loggerRouter = new ToolRouter({
      deps: { logger: { error: errorSpy } },
      logger: { error: errorSpy },
      handleCaptainTool: async () => {
        throw boom;
      },
    } as unknown as OrchestratorEngine);
    const thrownCap = await loggerRouter.callCaptainTool(
      "orch_status",
      { runId: run.runId },
      CAPTAIN_REF,
    );
    expect(thrownCap.isError).toBe(true);
    const thrownPayload = parse(thrownCap);
    expect(thrownPayload.ok).toBe(false);
    expect(thrownPayload.code).toBe("ERR_INTERNAL");
    expectRemediationShape(thrownPayload);
    expect(thrownCap.text).not.toContain(uniqueFrame);
    expect(thrownCap.text).not.toContain("/internal/secret/path.ts");
    expect(JSON.stringify(thrownPayload.details ?? {})).not.toContain("stack");
    expect(errorSpy).toHaveBeenCalledWith(
      "tool-router",
      "tool_thrown",
      expect.any(String),
      expect.objectContaining({
        details: expect.objectContaining({
          stack: expect.stringContaining(uniqueFrame),
        }),
      }),
    );

    // Malformed ToolCallResult from engine is converted into ERR_INTERNAL with remediation.
    vi.spyOn(engine, "handleMemberTool").mockResolvedValueOnce(
      null as unknown as Awaited<ReturnType<typeof engine.handleMemberTool>>,
    );
    const malformed = await router.callMemberTool(
      "member_task",
      { action: "show", runId: run.runId, taskId: "t-1" },
      OTHER_REF,
    );
    expect(malformed.isError).toBe(true);
    const malformedPayload = parse(malformed);
    expect(malformedPayload.code).toBe("ERR_INTERNAL");
    expectRemediationShape(malformedPayload);

    // Fallback console.error path (no logger on engine.deps) also keeps stack out of payload.
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fakeEngine = {
      deps: {},
      handleCaptainTool: async () => {
        throw boom;
      },
    } as unknown as OrchestratorEngine;
    const standaloneRouter = new ToolRouter(fakeEngine);
    const noLoggerThrown = await standaloneRouter.callCaptainTool(
      "orch_status",
      { runId: run.runId },
      CAPTAIN_REF,
    );
    expect(noLoggerThrown.isError).toBe(true);
    expect(noLoggerThrown.text).not.toContain(uniqueFrame);
    expect(noLoggerThrown.text).not.toContain("/internal/secret/path.ts");
    expectRemediationShape(parse(noLoggerThrown));
    expect(consoleSpy).toHaveBeenCalledTimes(1);
    expect(String(consoleSpy.mock.calls[0]?.[0])).toContain(uniqueFrame);
  });

  it("carries hint/nextSteps on HttpIpcServer error envelopes while leaving ok:true untouched", async () => {
    const { engine, run, store } = await seedRun();
    await store.withRunLock(run.runId, async () => {
      const latest = (await store.loadSnapshot(run.runId))!;
      await engine.persistAndEmit({ ...latest, status: "active" }, []);
    });
    const ipc = new HttpIpcServer(engine);
    const handle = await ipc.start({ host: "127.0.0.1", port: 0, heartbeatMs: 60_000 });
    try {
      const expectIpcError = async (
        url: string,
        init: RequestInit | undefined,
        expectedStatus: number,
        expectedCode: string,
      ) => {
        const res = await fetch(url, init);
        expect(res.status, `${init?.method ?? "GET"} ${url}`).toBe(expectedStatus);
        const body = (await res.json()) as Record<string, unknown>;
        expect(body.ok).toBe(false);
        expect(body.code).toBe(expectedCode);
        expectRemediationShape(body);
        expect(JSON.stringify(body)).not.toContain('"stack"');
      };

      // ok:true responses stay clean without hint/nextSteps.
      const health = await fetch(`${handle.endpoint}/health`);
      expect(health.status).toBe(200);
      const healthBody = (await health.json()) as Record<string, unknown>;
      expect(healthBody.ok).toBe(true);
      expect(healthBody).not.toHaveProperty("hint");
      expect(healthBody).not.toHaveProperty("nextSteps");

      const runsOk = await fetch(`${handle.endpoint}/runs`);
      expect(runsOk.status).toBe(200);
      const runsBody = (await runsOk.json()) as Record<string, unknown>;
      expect(runsBody.ok).toBe(true);
      expect(runsBody).not.toHaveProperty("hint");
      expect(runsBody).not.toHaveProperty("nextSteps");

      const runOk = await fetch(`${handle.endpoint}/runs/${run.runId}`);
      expect(runOk.status).toBe(200);
      const runBody = (await runOk.json()) as Record<string, unknown>;
      expect(runBody.ok).toBe(true);
      expect(runBody).not.toHaveProperty("hint");
      expect(runBody).not.toHaveProperty("nextSteps");

      // Error envelopes carry hint + nextSteps.
      await expectIpcError(`${handle.endpoint}/health`, { method: "POST" }, 405, "ERR_METHOD_NOT_ALLOWED");
      await expectIpcError(`${handle.endpoint}/runs/%E0%A4%A`, undefined, 400, "ERR_INVALID_ARGUMENT");
      await expectIpcError(`${handle.endpoint}/unknown`, undefined, 404, "ERR_NOT_FOUND");
      await expectIpcError(`${handle.endpoint}/runs/no-such-run`, undefined, 404, "ERR_NOT_FOUND");
      await expectIpcError(`${handle.endpoint}/runs/no-such-run/dag`, undefined, 404, "ERR_NOT_FOUND");
      await expectIpcError(`${handle.endpoint}/runs/no-such-run/events`, undefined, 404, "ERR_NOT_FOUND");
      await expectIpcError(
        `${handle.endpoint}/runs/${run.runId}/merge`,
        { method: "POST", headers: { "content-type": "application/json" }, body: "{bad-json" },
        400,
        "ERR_INVALID_ARGUMENT",
      );
      await expectIpcError(
        `${handle.endpoint}/runs/${run.runId}/merge`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "bogus" }),
        },
        400,
        "ERR_INVALID_ARGUMENT",
      );
      await expectIpcError(
        `${handle.endpoint}/runs/${run.runId}/pause`,
        { method: "POST", headers: { "content-type": "application/json" }, body: "[]" },
        400,
        "ERR_INVALID_ARGUMENT",
      );
      await expectIpcError(
        `${handle.endpoint}/runs/${run.runId}/resume`,
        { method: "POST" },
        409,
        "ERR_INVALID_STATE",
      );

      // Pause then attempt merge deliver -> 409 with remediation.
      const paused = await fetch(`${handle.endpoint}/runs/${run.runId}/pause`, { method: "POST" });
      expect(paused.status).toBe(200);
      await expectIpcError(
        `${handle.endpoint}/runs/${run.runId}/merge`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "deliver" }),
        },
        409,
        "ERR_INVALID_STATE",
      );
    } finally {
      await handle.close();
    }
  });

  it("F-01: authorization boundary errors never attach details.context or leak activeAttemptId", async () => {
    const { engine, router, run, engRef, store } = await seedRun();
    await store.withRunLock(run.runId, async () => {
      const latest = (await store.loadSnapshot(run.runId))!;
      await engine.persistAndEmit({ ...latest, status: "active" }, []);
    });
    const claimed = await router.callMemberTool(
      "member_task",
      { action: "claim", runId: run.runId, taskId: "t-1" },
      engRef,
    );
    expect(claimed.isError, claimed.text).toBeFalsy();
    const victimAttemptId = parse(claimed).attemptId as string;
    const afterClaim = (await engine.getRun(run.runId))!;
    expect(afterClaim.tasks["t-1"]?.activeAttemptId).toBe(victimAttemptId);
    expect(afterClaim.members["engineer-1"]?.activeAttemptId).toBe(victimAttemptId);

    const addedOtherTask = await router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-other-role",
            title: "Other role task",
            kind: "research",
            role: "engineer-2",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      CAPTAIN_REF,
    );
    expect(addedOtherTask.isError, addedOtherTask.text).toBeFalsy();
    const afterOtherTask = (await engine.getRun(run.runId))!;
    const otherAttemptId = afterOtherTask.tasks["t-other-role"]?.activeAttemptId as string;
    expect(typeof otherAttemptId).toBe("string");
    expect(afterOtherTask.members["engineer-2"]?.activeAttemptId).toBe(otherAttemptId);
    expect(otherAttemptId).not.toBe(victimAttemptId);

    const expectNoAuthContextLeak = (payload: Record<string, unknown>) => {
      const details = (payload.details ?? {}) as Record<string, unknown>;
      expect(details.context).toBeUndefined();
      expect(details.activeAttemptId).toBeUndefined();
      expect(payload).not.toHaveProperty("activeAttemptId");
      const serialized = JSON.stringify(payload);
      expect(serialized).not.toContain("activeAttemptId");
      expect(serialized).not.toContain(victimAttemptId);
      expect(serialized).not.toContain(otherAttemptId);
      expectRemediationShape(payload);
    };

    const notCaptain = await router.callCaptainTool(
      "orch_tasks",
      { action: "list", runId: run.runId },
      OTHER_REF,
    );
    expect(notCaptain.isError).toBe(true);
    const notCaptainPayload = parse(notCaptain);
    expect(notCaptainPayload.code).toBe("ERR_PERMISSION_DENIED");
    expect(notCaptainPayload.message).toContain("Only Conductor owning run");
    expectNoAuthContextLeak(notCaptainPayload);

    const notMember = await router.callMemberTool(
      "member_task",
      { action: "show", runId: run.runId, taskId: "t-1" },
      OTHER_REF,
    );
    expect(notMember.isError).toBe(true);
    const notMemberPayload = parse(notMember);
    expect(notMemberPayload.code).toBe("ERR_PERMISSION_DENIED");
    expect(notMemberPayload.message).toContain("Caller is not a member");
    expectNoAuthContextLeak(notMemberPayload);

    const crossRole = await router.callMemberTool(
      "member_task",
      { action: "show", runId: run.runId, taskId: "t-other-role" },
      engRef,
    );
    expect(crossRole.isError).toBe(true);
    const crossRolePayload = parse(crossRole);
    expect(crossRolePayload.code).toBe("ERR_PERMISSION_DENIED");
    expect(crossRolePayload.message).toContain("may only inspect");
    expectNoAuthContextLeak(crossRolePayload);

    const staleRevoked = await router.callMemberTool(
      "member_task",
      {
        action: "done",
        runId: run.runId,
        taskId: "t-1",
        attemptId: "att-stale-ghost",
        summary: "stale lease probe",
      },
      engRef,
    );
    expect(staleRevoked.isError).toBe(true);
    const stalePayload = parse(staleRevoked);
    expect(stalePayload.code).toBe("ERR_LEASE_REVOKED");
    expect(stalePayload.message).toContain('Lease "att-stale-ghost" is revoked or inactive');
    expectNoAuthContextLeak(stalePayload);

    const retired = await router.callCaptainTool(
      "orch_run",
      { action: "close", runId: run.runId, confirmDisband: true, reason: "f01 probe" },
      CAPTAIN_REF,
    );
    expect(retired.isError, retired.text).toBeFalsy();
    const retiredRevoked = await router.callMemberTool(
      "member_task",
      { action: "show", runId: run.runId, taskId: "t-1" },
      engRef,
    );
    expect(retiredRevoked.isError).toBe(true);
    const retiredPayload = parse(retiredRevoked);
    expect(retiredPayload.code).toBe("ERR_LEASE_REVOKED");
    expect(String(retiredPayload.message)).toContain("revoked or inactive");
    expectNoAuthContextLeak(retiredPayload);
    const closedState = (await engine.getRun(run.runId))!;
    expect(closedState.status).toBe("closed");
    expect(Object.values(closedState.members).every((member) => member.state === "retired")).toBe(true);

    const maliciousDetails = {
      context: { activeAttemptId: victimAttemptId, runStatus: "active" },
      activeAttemptId: victimAttemptId,
      taskStatus: "doing",
    };
    const maliciousResult = applyRemediation(
      {
        isError: true,
        text: JSON.stringify({
          ok: false,
          code: "ERR_PERMISSION_DENIED",
          message: "denied",
          details: maliciousDetails,
        }),
        data: {
          ok: false,
          code: "ERR_PERMISSION_DENIED",
          message: "denied",
          details: maliciousDetails,
        },
      },
      {
        hint: "Stop and report.",
        nextSteps: ["Use your own binding."],
        details: {
          context: { activeAttemptId: victimAttemptId },
          activeAttemptId: victimAttemptId,
          status: "doing",
        },
      },
    );
    const maliciousPayload = parse(maliciousResult);
    expect(maliciousPayload.code).toBe("ERR_PERMISSION_DENIED");
    expectNoAuthContextLeak(maliciousPayload);
  });

  it("F-02: flat role remediation reports unresolved roles with topology role ids, never tiers", async () => {
    const { router, run, state } = await seedRun();
    expect(state.teamTopology?.roles.map((role) => role.id)).toEqual(
      expect.arrayContaining(["researcher", "engineer", "reviewer"]),
    );
    expect((state.teamTopology as unknown as Record<string, unknown>).tiers).toBeUndefined();

    const outOfBounds = await router.callCaptainTool(
      "orch_tasks",
      { action: "reassign", runId: run.runId, taskId: "t-1", targetRole: "engineer-99", reason: "f02 out of bounds" },
      CAPTAIN_REF,
    );
    expect(outOfBounds.isError).toBe(true);
    const payload = parse(outOfBounds);
    expect(payload.code).toBe("ERR_CONTRACT_VIOLATION");
    expect(String(payload.message)).toContain("engineer-99");
    expect(String(payload.message)).toContain("4 instance slot");
    expect(String(payload.message)).not.toContain("tier");
    expectRemediationShape(payload);

    const disabledRole = await router.callCaptainTool(
      "orch_tasks",
      { action: "reassign", runId: run.runId, taskId: "t-1", targetRole: "ghost-role", reason: "f02 disabled role" },
      CAPTAIN_REF,
    );
    expect(disabledRole.isError).toBe(true);
    const disabledPayload = parse(disabledRole);
    expect(disabledPayload.code).toBe("ERR_PERMISSION_DENIED");
    expect(String(disabledPayload.message)).toContain("ghost-role");
    expect(String(disabledPayload.message)).toContain("not enabled");
    expectRemediationShape(disabledPayload);

    const remediated = remediateCaptainError(state, "orch_tasks", "reassign", {
      code: "ERR_NOT_FOUND",
      message:
        'ERR_ROLE_UNRESOLVED: role "ghost-role" is not declared in team topology "default-dev"',
      details: { reason: "ERR_ROLE_UNRESOLVED", role: "ghost-role" },
    });
    expectRemediationShape({
      ok: false,
      code: remediated.code ?? "ERR_NOT_FOUND",
      message: remediated.message ?? "missing",
      hint: remediated.hint,
      nextSteps: remediated.nextSteps,
    });
  });

  it("F-03: applyRemediation falls back to payload.hint for a whitespace remediation hint and truncates by code points", () => {
    const rawPayload = (hint?: string) => {
      const data = {
        ok: false,
        code: "ERR_NOT_FOUND",
        message: "missing",
        ...(hint !== undefined ? { hint } : {}),
      };
      return { isError: true, text: JSON.stringify(data), data };
    };
    const fallback = applyRemediation(rawPayload("Use payload hint token=payload-secret"), {
      hint: "   \n\t ",
      nextSteps: [],
    });
    const fallbackPayload = parse(fallback);
    expect(fallbackPayload.hint).toBe("Use payload hint token=[REDACTED]");
    expectRemediationShape(fallbackPayload);
    expect(fallback.text).not.toContain("payload-secret");

    const emoji250 = "😀".repeat(250);
    const emojiOut = applyRemediation(rawPayload(), {
      hint: emoji250,
      nextSteps: ["retry"],
    });
    const emojiPayload = parse(emojiOut);
    expect(emojiPayload.hint).toBe(emoji250);
    expect(Array.from(emojiPayload.hint as string).length).toBe(250);
    expect((emojiPayload.hint as string).endsWith("…")).toBe(false);

    const overlong = "😀".repeat(ERROR_HINT_MAX_CHARS + 10);
    const overlongOut = applyRemediation(rawPayload(), {
      hint: overlong,
      nextSteps: ["retry"],
    });
    const overlongPayload = parse(overlongOut);
    const overlongHint = overlongPayload.hint as string;
    expect(Array.from(overlongHint).length).toBe(ERROR_HINT_MAX_CHARS);
    expect(overlongHint.endsWith("…")).toBe(true);
    expect(overlongHint).toBe(`${"😀".repeat(ERROR_HINT_MAX_CHARS - 1)}…`);
    expect(overlongHint.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "")).not.toMatch(
      /[\uD800-\uDFFF]/,
    );
  });

  it("remediates ERR_TIER_LIMIT and legacy transition blockers with launch-locked recovery", () => {
    const expectLockedRecovery = (remediation: { hint: string; nextSteps: string[] }) => {
      const guidance = `${remediation.hint} ${remediation.nextSteps.join(" ")}`;
      expect(remediation.hint).toContain("launch-locked");
      expect(
        remediation.nextSteps.some(
          (step) => step.includes("current mode") || step.includes("locked mode"),
        ),
      ).toBe(true);
      expect(
        remediation.nextSteps.some(
          (step) =>
            step.includes("create a new Run") && step.includes("flat role bindings"),
        ),
      ).toBe(true);
      expect(guidance).not.toContain("set_mode");
      expect(guidance).not.toMatch(/action="promote"|request (?:tier )?escalat|to escalate/i);
    };

    const l1Rem = remediateCaptainError(null, "orch_note", "write", {
      code: "ERR_TIER_LIMIT",
      message: "L1 (delegation) does not enable SharedNotes",
      details: { runId: "run-l1", mode: "delegation", tier: "L1", recommendedMode: "team" },
    });
    expect(l1Rem.hint).toContain("Run mode (delegation)");
    expect(l1Rem.hint).toContain("frozen enabledRoles are launch-locked");
    expect(
      l1Rem.nextSteps.some(
        (s) => s.includes("Reduce this task") && s.includes("available role/tool policy"),
      ),
    ).toBe(true);
    expectLockedRecovery(l1Rem);
    expect(`${l1Rem.hint} ${l1Rem.nextSteps.join(" ")}`).not.toContain('mode="team"');

    const l0Rem = remediateCaptainError(null, "orch_tasks", "add", {
      code: "ERR_TIER_LIMIT",
      message: "L0 (none) forbids orchestration tasks",
      details: { runId: "run-l0", mode: "none", tier: "L0", recommendedMode: "delegation" },
    });
    expect(l0Rem.hint).toContain("Run mode (none)");
    expect(l0Rem.nextSteps.some((s) => s.includes("Reduce this task"))).toBe(true);
    expectLockedRecovery(l0Rem);
    expect(`${l0Rem.hint} ${l0Rem.nextSteps.join(" ")}`).not.toContain('mode="delegation"');

    const l3ReviewRem = remediateCaptainError(null, "orch_merge", "enqueue", {
      code: "ERR_TIER_LIMIT",
      message: "L3 (contract) requires review(pass)",
      details: {
        runId: "run-l3",
        taskId: "t-1",
        mode: "contract",
        tier: "L3",
        reason: "independent_review_required",
      },
    });
    expect(l3ReviewRem.hint).toContain("independent review(pass)");
    expect(l3ReviewRem.nextSteps.some((s) => s.includes("member_verdict"))).toBe(true);
    expect(JSON.stringify(l3ReviewRem)).not.toContain("set_mode");

    const l3IsoRem = remediateCaptainError(null, "orch_tasks", "add", {
      code: "ERR_TIER_LIMIT",
      message: "L3 (contract) forbids shared-soft",
      details: { runId: "run-l3", mode: "contract", tier: "L3" },
    });
    expect(l3IsoRem.message).toContain("shared-soft");
    expect(l3IsoRem.hint).toContain("Run mode (contract)");
    expectLockedRecovery(l3IsoRem);

    const upBlockerRem = remediateCaptainError(null, "orch_run", "set_mode", {
      code: "ERR_INVALID_STATE",
      message: "Cannot escalate to contract",
      details: {
        runId: "run-l2",
        from: "team",
        to: "contract",
        blockers: { sharedSoftWriteLeases: ["att-1"] },
      },
    });
    expect(upBlockerRem.hint).toContain("sharedSoftWriteLeases=1");
    expect(upBlockerRem.nextSteps.join(" ")).not.toMatch(/promote/i);
    expectLockedRecovery(upBlockerRem);
    expect(upBlockerRem.nextSteps.join(" ")).not.toContain('mode="contract"');

    // Legacy incompatibleTasks remain diagnostic details, not instructions to migrate this Run.
    const upIncompatOnly = remediateCaptainError(null, "orch_run", "set_mode", {
      code: "ERR_INVALID_STATE",
      message: "Cannot escalate to contract",
      details: {
        runId: "run-l1",
        from: "delegation",
        to: "contract",
        blockers: {
          sharedSoftWriteLeases: [],
          incompatibleTasks: ["LW1:grade=light,isolation=shared-soft"],
        },
      },
    });
    expect(upIncompatOnly.hint).not.toContain("downgrade");
    expect(upIncompatOnly.hint).toContain("incompatibleTasks=1");
    expect(upIncompatOnly.nextSteps.join(" ")).not.toContain("MergeQueue");
    expect(upIncompatOnly.nextSteps.join(" ")).not.toMatch(/promote|mode="contract"/i);
    expectLockedRecovery(upIncompatOnly);
    expectRemediationShape({
      ok: false,
      code: "ERR_INVALID_STATE",
      message: upIncompatOnly.message,
      hint: upIncompatOnly.hint,
      nextSteps: upIncompatOnly.nextSteps,
    });

    // Both blocker classes stay visible while recovery remains inside the locked Run or a new Run.
    const upBoth = remediateCaptainError(null, "orch_run", "set_mode", {
      code: "ERR_INVALID_STATE",
      message: "Cannot escalate to contract",
      details: {
        runId: "run-l2",
        from: "team",
        to: "contract",
        blockers: {
          sharedSoftWriteLeases: ["att-1"],
          incompatibleTasks: ["LW1:inScope=empty"],
        },
      },
    });
    expect(upBoth.hint).toContain("sharedSoftWriteLeases=1");
    expect(upBoth.hint).toContain("incompatibleTasks=1");
    expect(upBoth.nextSteps.join(" ")).not.toMatch(/promote|mode="contract"/i);
    expectLockedRecovery(upBoth);
    expectRemediationShape({
      ok: false,
      code: "ERR_INVALID_STATE",
      message: upBoth.message,
      hint: upBoth.hint,
      nextSteps: upBoth.nextSteps,
    });

    const downBlockerRem = remediateCaptainError(null, "orch_run", "set_mode", {
      code: "ERR_INVALID_STATE",
      message: "Cannot downgrade to team",
      details: {
        runId: "run-l3",
        from: "contract",
        to: "team",
        blockers: { activeWorktrees: ["att-1"], pendingReviews: ["r-1"], mergeQueue: ["mq-1"] },
      },
    });
    expect(downBlockerRem.hint).toContain("activeWorktrees=1");
    expect(downBlockerRem.nextSteps.some((s) => s.includes("do not clear worktrees"))).toBe(true);
    expect(downBlockerRem.nextSteps.join(" ")).not.toMatch(/promote/i);
    expect(downBlockerRem.nextSteps.join(" ")).not.toContain('mode="team"');
    expectLockedRecovery(downBlockerRem);

    // F-07: member ERR_TIER_LIMIT remediation must NOT recommend Captain-only tools.
    for (const sample of [
      { mode: "delegation", tier: "L1", recommendedMode: "team" },
      { mode: "none", tier: "L0", recommendedMode: "delegation" },
      { mode: "contract", tier: "L3" },
      { mode: "contract", tier: "L3", reason: "independent_review_required" },
    ]) {
      const memRem = remediateMemberError(null, "member_note", "write", undefined, {
        code: "ERR_TIER_LIMIT",
        message: "tier restricted",
        details: { runId: "run-mem", ...sample },
      });
      const joined = memRem.nextSteps.join(" ");
      expect(joined).toContain("member_report");
      expect(`${memRem.hint} ${joined}`).not.toMatch(/\borch_[a-z_]+\b/);
      expect(`${memRem.hint} ${joined}`).not.toContain("set_mode");
      expect(`${memRem.hint} ${joined}`).not.toMatch(/request (?:tier )?escalat|recommendedMode/i);
      if (sample.reason === "independent_review_required") {
        expect(memRem.hint).toContain("independent review(pass)");
      } else {
        expect(memRem.hint).toContain("launch-locked");
        expect(joined).toContain("current role's isolation and task contract");
      }
    }
  });

  it("rejects legacy set_mode input without changing the creation-locked mode or enabledRoles", async () => {
    const { engine, router } = await setupEngine();
    const created = parse(
      await router.callCaptainTool(
        "orch_run",
        {
          action: "create",
          teamName: "default-dev",
          mode: "team",
          enabledRoles: ["engineer"],
        },
        CAPTAIN_REF,
      ),
    );
    expect(created.ok, JSON.stringify(created)).toBe(true);
    const runId = String(created.runId);
    const before = (await engine.getRun(runId))!;
    expect(before.mode).toBe("team");
    expect(before.enabledRoles).toEqual(["engineer"]);

    const rejected = await router.callCaptainTool(
      "orch_run",
      { action: "set_mode", runId, mode: "contract" },
      CAPTAIN_REF,
    );
    expect(rejected.isError).toBe(true);
    const payload = parse(rejected);
    expect(payload.code).toBe("ERR_CONTRACT_VIOLATION");
    expectRemediationShape(payload);
    expect(`${payload.hint} ${(payload.nextSteps as string[]).join(" ")}`).not.toContain(
      "set_mode",
    );
    const after = (await engine.getRun(runId))!;
    expect(after.mode).toBe("team");
    expect(after.enabledRoles).toEqual(["engineer"]);
  });

  it("M1-5b: remediates ERR_RISK_GATE_REQUIRED for orch_run(close) missing confirmDisband", async () => {
    const { router } = await setupEngine();
    const created = parse(
      await router.callCaptainTool(
        "orch_run",
        { action: "create", teamName: "default-dev", mode: "delegation" },
        CAPTAIN_REF,
      ),
    );
    expect(created.ok).toBe(true);
    const runId = created.runId as string;

    // Live router call without confirmDisband returns tailored bilingual remediation.
    const live = parse(
      await router.callCaptainTool("orch_run", { action: "close", runId }, CAPTAIN_REF),
    );
    expect(live.ok).toBe(false);
    expect(live.code).toBe("ERR_RISK_GATE_REQUIRED");
    expect(live.details).toMatchObject({
      action: "close",
      requiresUserDisbandConfirmation: true,
    });
    expectRemediationShape(live);
    expect(String(live.hint)).toMatch(/confirmDisband/i);
    expect(String(live.hint)).toMatch(/默认保持 Run 活跃/);
    expect(String(live.hint)).toMatch(/keep.*active|reuse/i);
    expect((live.nextSteps as string[]).join(" ")).toMatch(/confirmDisband/i);
    expect((live.nextSteps as string[]).join(" ")).toMatch(/复用|reuse/i);

    // Direct remediateCaptainError without details still detects orch_run(close).
    const direct = remediateCaptainError(null, "orch_run", "close", {
      code: "ERR_RISK_GATE_REQUIRED",
      message: "close blocked",
    });
    expectRemediationShape({
      ok: false,
      code: "ERR_RISK_GATE_REQUIRED",
      message: direct.message ?? "close blocked",
      hint: direct.hint,
      nextSteps: direct.nextSteps,
    });
    expect(direct.hint).toContain("confirmDisband");
    expect(direct.hint).toContain("解散或重建");

    // Non-close ERR_RISK_GATE_REQUIRED for captain must NOT emit close-guard confirmDisband wording.
    const nonCloseCaptain = remediateCaptainError(null, "orch_merge", "deliver", {
      code: "ERR_RISK_GATE_REQUIRED",
      message: "risk approval required for merge",
      details: { action: "deliver" },
    });
    expect(nonCloseCaptain.hint).not.toContain("confirmDisband");
    expect(nonCloseCaptain.nextSteps.join(" ")).not.toContain("confirmDisband");
    expect(nonCloseCaptain.hint).toMatch(/approval|risky action/i);

    // Member-role ERR_RISK_GATE_REQUIRED must NEVER emit close-guard or Captain-only tools,
    // even when details.requiresUserDisbandConfirmation === true or tool/action look like close.
    const memberCloseFlag = remediateMemberError(null, "member_task", "done", undefined, {
      code: "ERR_RISK_GATE_REQUIRED",
      message: "approval required",
      details: { action: "close", requiresUserDisbandConfirmation: true },
    });
    const memberCloseFlagJoined = `${memberCloseFlag.hint} ${memberCloseFlag.nextSteps.join(" ")}`;
    expect(memberCloseFlagJoined).not.toContain("confirmDisband");
    expect(memberCloseFlagJoined).not.toMatch(/\borch_(?:run|role|tasks|status|merge)\b/);

    const memberCloseTool = remediateMemberError(null, "orch_run", "close", undefined, {
      code: "ERR_RISK_GATE_REQUIRED",
      message: "approval required",
      details: { action: "close", requiresUserDisbandConfirmation: true },
    });
    const memberCloseToolJoined = `${memberCloseTool.hint} ${memberCloseTool.nextSteps.join(" ")}`;
    expect(memberCloseToolJoined).not.toContain("confirmDisband");
    expect(memberCloseToolJoined).not.toMatch(/\borch_(?:run|role|tasks|status|merge)\b/);
  });

  it("rejects legacy team on orch_run(create), requires teamName, and emits exact signatures on schema violations", async () => {
    const { router } = await setupEngine(async () => ({
      "agy-team": makeTopology({ name: "agy-team" }),
      "explicit-team": makeTopology({ name: "explicit-team" }),
    }));

    // 1. Legacy `team` field is rejected explicitly; `teamName` is required.
    const aliased = await router.callCaptainTool(
      "orch_run",
      { action: "create", team: "agy-team", mode: "team", gate: "auto" },
      CAPTAIN_REF,
    );
    expect(aliased.isError).toBe(true);
    const aliasedPayload = parse(aliased);
    expect(aliasedPayload.code).toBe("ERR_CONTRACT_VIOLATION");
    expect(String(aliasedPayload.message)).toContain("teamName");
    expect((aliasedPayload.details as Record<string, unknown>).replacement).toBe("teamName");

    // 2. Explicit teamName creation succeeds; passing legacy team alongside is still rejected.
    const valid = await router.callCaptainTool(
      "orch_run",
      { action: "create", teamName: "agy-team", mode: "team", gate: "auto" },
      CAPTAIN_REF,
    );
    expect(valid.isError).toBeUndefined();
    const validPayload = parse(valid);
    expect(validPayload.ok).toBe(true);
    expect(validPayload.teamName).toBe("agy-team");

    const mixed = await router.callCaptainTool(
      "orch_run",
      {
        action: "create",
        teamName: "explicit-team",
        team: "agy-team",
        mode: "team",
        gate: "auto",
      },
      CAPTAIN_REF,
    );
    expect(mixed.isError).toBe(true);
    expect(parse(mixed).code).toBe("ERR_CONTRACT_VIOLATION");

    // 3. Captain orch_tasks(add) missing nested task fields emits field paths + intact signature (no truncation).
    const runId = String(validPayload.runId);
    const badTasks = await router.callCaptainTool(
      "orch_tasks",
      { action: "add", runId, tasks: [{ kind: "implementation" }, { kind: "review" }] },
      CAPTAIN_REF,
    );
    expect(badTasks.isError).toBe(true);
    const badTasksPayload = parse(badTasks);
    expect(badTasksPayload.code).toBe("ERR_CONTRACT_VIOLATION");
    expectRemediationShape(badTasksPayload);
    const badTasksDetails = badTasksPayload.details as Record<string, unknown>;
    const badTasksSig = String(badTasksDetails.expectedSignature);
    expect(badTasksDetails.tool).toBe("orch_tasks");
    expect(badTasksDetails.action).toBe("add");
    expect(badTasksSig).toContain('{ action:"add", runId, tasks:[{ kind, title, objective, role');
    expect(badTasksSig.length).toBeLessThanOrEqual(ERROR_NEXT_STEP_MAX_CHARS);
    expect(String(badTasksPayload.hint)).toContain(badTasksSig);
    expect((badTasksPayload.nextSteps as string[])[1]).toBe(badTasksSig);
    expect((badTasksPayload.nextSteps as string[])[1]).not.toContain("…");
    expect(Array.isArray(badTasksDetails.validActions)).toBe(true);
    expect(badTasksDetails.validActions as string[]).toContain("add");
    expect(String(badTasksPayload.hint)).toContain("tasks.0.title");
    expect(String(badTasksPayload.hint)).toContain("tasks.0.objective");
    expect(String(badTasksPayload.hint)).toContain("tasks.0.role");
    expect(String(badTasksPayload.hint)).toContain("orch_tasks(add)");

    // 4. Captain orch_run(create) missing teamName gives intact create signature in hint & nextSteps[1].
    const badCreate = await router.callCaptainTool(
      "orch_run",
      { action: "create", mode: "team" },
      CAPTAIN_REF,
    );
    expect(badCreate.isError).toBe(true);
    const badCreatePayload = parse(badCreate);
    expect(badCreatePayload.code).toBe("ERR_CONTRACT_VIOLATION");
    expectRemediationShape(badCreatePayload);
    const badCreateSig = String((badCreatePayload.details as Record<string, unknown>).expectedSignature);
    expect(badCreateSig).toContain("teamName");
    expect(badCreateSig).toContain("integrationSmokeCommands?");
    expect(badCreateSig.length).toBeLessThanOrEqual(ERROR_NEXT_STEP_MAX_CHARS);
    expect(String(badCreatePayload.hint)).toContain(badCreateSig);
    expect((badCreatePayload.nextSteps as string[])[1]).toBe(badCreateSig);
    expect((badCreatePayload.nextSteps as string[])[1]).not.toContain("…");

    // 5. Captain invalid action lists validActions.
    const badAction = await router.callCaptainTool(
      "orch_note",
      { action: "bogus", runId },
      CAPTAIN_REF,
    );
    expect(badAction.isError).toBe(true);
    const badActionPayload = parse(badAction);
    expect(badActionPayload.code).toBe("ERR_CONTRACT_VIOLATION");
    expectRemediationShape(badActionPayload);
    expect((badActionPayload.details as Record<string, unknown>).validActions).toEqual(["write", "read", "list"]);
    expect(String(badActionPayload.hint)).toContain("write | read | list");

    // 6. Member router returns field paths + intact expectedSignature + validActions (including multi-field propose_subtask).
    const memRef: AgentRef = { hostId: "local", workspaceId: "ws-error-hints", agentId: "ag-mem-1" };
    const badPropose = await router.callMemberTool(
      "member_task",
      { action: "propose_subtask", runId },
      memRef,
    );
    expect(badPropose.isError).toBe(true);
    const badProposePayload = parse(badPropose);
    expect(badProposePayload.code).toBe("ERR_CONTRACT_VIOLATION");
    expectRemediationShape(badProposePayload);
    const badProposeSig = String((badProposePayload.details as Record<string, unknown>).expectedSignature);
    expect(String(badProposePayload.hint)).toContain(badProposeSig);
    expect((badProposePayload.nextSteps as string[])[1]).toBe(badProposeSig);
    expect((badProposePayload.nextSteps as string[])[1]).not.toContain("…");

    const badDone = await router.callMemberTool(
      "member_task",
      { action: "done", runId, taskId: "t-1" },
      memRef,
    );
    expect(badDone.isError).toBe(true);
    const badDonePayload = parse(badDone);
    expect(badDonePayload.code).toBe("ERR_CONTRACT_VIOLATION");
    expectRemediationShape(badDonePayload);
    const badDoneDetails = badDonePayload.details as Record<string, unknown>;
    expect(badDoneDetails.tool).toBe("member_task");
    expect(badDoneDetails.action).toBe("done");
    expect(String(badDoneDetails.expectedSignature)).toContain("attemptId, summary");
    expect(String(badDonePayload.hint)).toContain("attemptId");
    expect(String(badDonePayload.hint)).toContain("summary");

    const badVerdict = await router.callMemberTool(
      "member_verdict",
      { runId, taskId: "t-1", attemptId: "a-1", verdict: "maybe", summary: "ok" },
      memRef,
    );
    expect(badVerdict.isError).toBe(true);
    const badVerdictPayload = parse(badVerdict);
    expect(badVerdictPayload.code).toBe("ERR_CONTRACT_VIOLATION");
    expectRemediationShape(badVerdictPayload);
    expect(String((badVerdictPayload.details as Record<string, unknown>).expectedSignature)).toContain('verdict:"pass"|"needs_revision"|"reject"');
    expect(String(badVerdictPayload.hint)).toContain("verdict");

    // 7. All 6 package.json files and mcp-server.ts are bumped to 1.3.1.
    const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
    for (const relPkg of [
      "package.json",
      "packages/protocol/package.json",
      "packages/core/package.json",
      "packages/isolation/package.json",
      "packages/server/package.json",
      "packages/paseo-plugin/package.json",
    ]) {
      const parsed = JSON.parse(await fs.readFile(path.join(repoRoot, relPkg), "utf8")) as { version: string };
      expect(parsed.version).toBe("1.5.0");
    }
    const mcpSource = await fs.readFile(
      path.join(repoRoot, "packages/server/src/transport/mcp-server.ts"),
      "utf8",
    );
    expect(mcpSource).toContain('{ name: "baton", version: "1.5.0" }');
  });

  it("S2-A: applyRuntimeSettings dynamically propagates sharedNoteMaxBytes through member/captain note routers", async () => {
    const { engine, router, run, store, engRef } = await seedRun();
    await store.withRunLock(run.runId, async () => {
      const latest = (await store.loadSnapshot(run.runId))!;
      await engine.persistAndEmit({ ...latest, status: "active" }, []);
    });
    expect(engine.getSharedNoteMaxBytes()).toBe(32_768);
    engine.applyRuntimeSettings({
      ...DEFAULT_MCP_HOST_SETTINGS,
      sharedNoteMaxBytes: 65_536,
    });
    expect(engine.getSharedNoteMaxBytes()).toBe(65_536);

    // A member note above the old default (40_000) now succeeds under 65_536.
    const okMember = await router.callMemberTool(
      "member_note",
      {
        action: "write",
        runId: run.runId,
        key: "dynamic-member",
        title: "Dynamic member note",
        body: "m".repeat(40_000),
      },
      engRef,
    );
    expect(okMember.isError, okMember.text).toBeFalsy();

    // Over the dynamic cap is rejected with details.maxBytes and dynamic hint.
    const overMember = await router.callMemberTool(
      "member_note",
      {
        action: "write",
        runId: run.runId,
        key: "dynamic-too-big",
        title: "Huge member note",
        body: "m".repeat(70_000),
      },
      engRef,
    );
    expect(overMember.isError).toBe(true);
    const overMemberPayload = parse(overMember);
    expect(overMemberPayload.code).toBe("ERR_CONTRACT_VIOLATION");
    expect(overMemberPayload.message).toContain("> 65536 bytes");
    expect((overMemberPayload.details as Record<string, unknown>).maxBytes).toBe(65_536);
    expect(String(overMemberPayload.hint)).toContain("<= 65536 bytes");
    expect(JSON.stringify(overMemberPayload.nextSteps)).toContain("<= 65536 bytes");

    // Missing-note read error echoes the dynamic cap in details and remediation.
    const missingMember = await router.callMemberTool(
      "member_note",
      { action: "read", runId: run.runId, key: "no-such-dyn" },
      engRef,
    );
    expect(missingMember.isError).toBe(true);
    const missingMemberPayload = parse(missingMember);
    expect(missingMemberPayload.code).toBe("ERR_NOT_FOUND");
    expect((missingMemberPayload.details as Record<string, unknown>).maxBytes).toBe(65_536);
    expect(String(missingMemberPayload.hint)).toContain("<= 65536 bytes");
    expect(JSON.stringify(missingMemberPayload.nextSteps)).toContain("<= 65536 bytes");

    // Captain note route shares the same dynamic cap and error details.
    const okCaptain = await router.callCaptainTool(
      "orch_note",
      {
        action: "write",
        runId: run.runId,
        key: "dynamic-captain",
        title: "Dynamic captain note",
        body: "c".repeat(40_000),
      },
      CAPTAIN_REF,
    );
    expect(okCaptain.isError, okCaptain.text).toBeFalsy();

    const overCaptain = await router.callCaptainTool(
      "orch_note",
      {
        action: "write",
        runId: run.runId,
        key: "dynamic-cap-big",
        title: "Huge captain note",
        body: "c".repeat(70_000),
      },
      CAPTAIN_REF,
    );
    expect(overCaptain.isError).toBe(true);
    const overCaptainPayload = parse(overCaptain);
    expect(overCaptainPayload.code).toBe("ERR_CONTRACT_VIOLATION");
    expect((overCaptainPayload.details as Record<string, unknown>).maxBytes).toBe(65_536);
    expect(String(overCaptainPayload.hint)).toContain("<= 65536 bytes");

    const missingCaptain = await router.callCaptainTool(
      "orch_note",
      { action: "read", runId: run.runId, key: "no-such-cap-dyn" },
      CAPTAIN_REF,
    );
    expect(missingCaptain.isError).toBe(true);
    const missingCaptainPayload = parse(missingCaptain);
    expect(missingCaptainPayload.code).toBe("ERR_NOT_FOUND");
    expect((missingCaptainPayload.details as Record<string, unknown>).maxBytes).toBe(65_536);
    expect(String(missingCaptainPayload.hint)).toContain("<= 65536 bytes");
  });
});
