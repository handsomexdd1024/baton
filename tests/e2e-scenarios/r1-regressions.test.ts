import { createHash } from "node:crypto";
import { execFile as execFileCb } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  FsStore,
  recordCommLog,
  recordSharedNoteMeta,
} from "@baton/core";
import {
  GitExec,
  HARD_BLOCKED_SECRET_GLOBS,
  KernelVerifier,
  MergeQueue,
  WorktreeManager,
} from "@baton/isolation";
import type {
  AgentRef,
  HostRouteProfile,
  TeamTopology,
} from "@baton/protocol";
import {
  McpAuthAuthority,
  McpServerTransport,
  MockHostDriver,
  OrchestratorEngine,
  ToolRouter,
  dispatchReadyTasks,
} from "@baton/server";
import { makeRouteProfile, makeTaskInput, makeTopology } from "../../packages/core/test/fixtures.js";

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
  await runGit(dir, ["config", "user.name", "R1 Regression"]);
  await runGit(dir, ["config", "user.email", "r1@orchestrator.local"]);
  await runGit(dir, ["config", "commit.gpgsign", "false"]);
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "README.md"), "# R1 Regressions\n", "utf8");
  await fs.writeFile(path.join(dir, "src", "app.ts"), "export const v = 1;\n", "utf8");
  await runGit(dir, ["add", "-A"]);
  await runGit(dir, ["commit", "-m", "initial"]);
  return dir;
}

const CAPTAIN_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-r1",
  agentId: "captain-r1",
};

function parseData(res: { data?: unknown; text: string }): Record<string, unknown> {
  if (res.data && typeof res.data === "object") return res.data as Record<string, unknown>;
  return JSON.parse(res.text) as Record<string, unknown>;
}

function makeR1Topology(): TeamTopology {
  const base = makeTopology();
  return {
    ...base,
    maxActiveMembers: 10,
    tiers: {
      ...base.tiers,
      "remote-git-tier": {
        summary: "Remote git worker",
        requiredCapabilities: ["code"],
      },
    },
    dynamicRoles: [
      ...base.dynamicRoles,
      {
        pattern: "reviewer-*",
        tier: "reviewer",
        upgradeTiers: [],
        maxInstances: 2,
        isolation: "read-only",
        toolPolicy: "read-only",
        instructions: "Independent review",
      },
      {
        pattern: "cua-*",
        tier: "cua",
        upgradeTiers: [],
        maxInstances: 2,
        isolation: "remote-env",
        toolPolicy: "scoped-writer",
        instructions: "Windows remote-env worker",
      },
      {
        pattern: "rgit-*",
        tier: "remote-git-tier",
        upgradeTiers: [],
        maxInstances: 2,
        isolation: "remote-git",
        toolPolicy: "scoped-writer",
        instructions: "Remote git worker",
      },
    ],
  };
}

function makeR1Routes(mcpPort = 4310): HostRouteProfile {
  const base = makeRouteProfile({ mcpAdvertiseHost: "127.0.0.1", mcpPort });
  return {
    ...base,
    tiers: {
      ...base.tiers,
      dev: {
        ...base.tiers.dev!,
        host: "local",
        transportMode: "proxy-relay",
        maxConcurrency: 4,
        fallback: [
          {
            provider: "anthropic",
            model: "claude-sonnet-4",
            reasoningEffort: "medium",
            on: ["RATE_LIMIT", "TIMEOUT"],
          },
        ],
      },
      lead: {
        ...base.tiers.lead!,
        transportMode: "proxy-relay",
        maxConcurrency: 2,
      },
      cua: {
        ...base.tiers.cua!,
        host: "exusiai",
        os: "windows",
        capabilities: ["gui"],
        transportMode: "direct-mcp",
        maxConcurrency: 2,
      },
      "remote-git-tier": {
        host: "remote-box",
        os: "linux",
        capabilities: ["code"],
        transportMode: "proxy-relay",
        toolPolicy: "scoped-writer",
        primary: { provider: "byr", model: "deepseek-flash", reasoningEffort: "high" },
        fallback: [],
        maxConcurrency: 2,
      },
    },
  };
}

describe("R1 regressions (F-B1..F-B5 & F-M1..F-M5)", () => {
  const tempDirs: string[] = [];
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!().catch(() => undefined);
    }
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  async function createRig(opts?: {
    routes?: (port: number) => HostRouteProfile;
    withMcpHttp?: boolean;
  }) {
    const repoRoot = await createTempRepo("dpo-r1-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const auth = new McpAuthAuthority("r1-regression-secret");
    const driver = new MockHostDriver({
      hosts: [
        { hostId: "local", label: "Local", online: true, os: "linux", capabilities: ["code", "test"] },
        { hostId: "exusiai", label: "Windows VM", online: true, os: "windows", capabilities: ["gui", "windows"] },
        { hostId: "remote-box", label: "Remote Linux", online: true, os: "linux", capabilities: ["code"] },
      ],
    });
    let mcpPort = 4310;
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      mcpAuth: auth,
      sweepIntervalMs: 0,
      // Real clock (Date.now) intentionally used to catch F-B1 attemptId drift!
      loadTeams: async () => ({ "default-dev": makeR1Topology() }),
      loadRoutes: async () => (opts?.routes ? opts.routes(mcpPort) : makeR1Routes(mcpPort)),
    });
    await engine.start();
    closers.push(async () => {
      await engine.stop();
    });
    const router = new ToolRouter(engine);
    let mcpUrl = "";
    if (opts?.withMcpHttp) {
      const transport = new McpServerTransport(
        router,
        auth,
        store,
        (claims) => engine.validateActiveLease(claims),
      );
      const handle = await transport.startHttp({
        host: "127.0.0.1",
        port: 0,
        auth,
        store,
        validateActiveLease: (claims) => engine.validateActiveLease(claims),
      });
      closers.push(handle.close);
      mcpUrl = handle.url;
      mcpPort = Number(new URL(handle.url).port);
    }
    return { repoRoot, store, git, worktrees, verifier, mergeQueue, auth, driver, engine, router, mcpUrl };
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
      captainRef: CAPTAIN_REF,
      integrationSmokeCommands: ['node -e "process.exit(0)"'],
    });
    await rig.router.callCaptainTool(
      "orch_run",
      { action: "brief", runId, title: runId, goal: "regression", acceptance: ["ok"] },
      CAPTAIN_REF,
    );
    await rig.router.callCaptainTool("orch_run", { action: "kickoff", runId }, CAPTAIN_REF);
    return run;
  }

  it("F-B1 & F-B4: real-clock direct-mcp attemptId matches token/prompt/lease; upload + done works; revoked/retired token rejected on /mcp & /artifacts; manifest enforced", async () => {
    const rig = await createRig({ withMcpHttp: true });
    const run = await createActiveRun(rig, "run-fb1-fb4");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "cua-fb1",
            kind: "verification",
            title: "Direct MCP artifact upload",
            role: "cua-1",
            isolation: "remote-env",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      CAPTAIN_REF,
    );

    const state = (await rig.engine.getRun(run.runId))!;
    const leaseAttemptId = state.tasks["cua-fb1"]!.activeAttemptId!;
    const spawnCall = rig.driver.calls.find(
      (c) => c.method === "spawnAgent" && c.spec.role === "cua-1",
    );
    expect(spawnCall?.method).toBe("spawnAgent");
    if (spawnCall?.method !== "spawnAgent") return;

    const bearer = spawnCall.spec.mcpEndpoint!.bearerToken;
    const verified = rig.auth.verifyToken(`Bearer ${bearer}`);
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;

    // F-B1: unified attemptId across token, prompt, artifactsUrl, and persisted lease
    expect(verified.value.attemptId).toBe(leaseAttemptId);
    expect(spawnCall.spec.initialPrompt).toContain(leaseAttemptId);
    expect(spawnCall.spec.mcpEndpoint!.artifactsUrl).toContain(`/${encodeURIComponent(leaseAttemptId)}`);

    // Upload real artifact with Bearer token
    const bodyBytes = Buffer.from("verified-remote-screenshot", "utf8");
    const expectedSha = createHash("sha256").update(bodyBytes).digest("hex");
    const up = await fetch(`${spawnCall.spec.mcpEndpoint!.artifactsUrl}?filename=ok.png`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${bearer}` },
      body: bodyBytes,
    });
    expect(up.status).toBe(201);
    const upJson = (await up.json()) as { artifact: { path: string; sha256: string } };
    expect(upJson.artifact.sha256).toBe(expectedSha);

    // F-B4: snapshot.json / .manifest.json / unrecorded path rejected on member_task(done)
    const cuaRef = state.members["cua-1"]!.agentRef;
    const badSnap = await rig.router.callMemberTool(
      "member_task",
      {
        action: "done",
        runId: run.runId,
        taskId: "cua-fb1",
        attemptId: leaseAttemptId,
        summary: "try snapshot leak",
        artifactPaths: ["snapshot.json"],
      },
      cuaRef,
    );
    expect(badSnap.isError).toBe(true);
    expect(badSnap.text).toContain("ERR_CONTRACT_VIOLATION");

    const badManifest = await rig.router.callMemberTool(
      "member_task",
      {
        action: "done",
        runId: run.runId,
        taskId: "cua-fb1",
        attemptId: leaseAttemptId,
        summary: "try manifest leak",
        artifactPaths: [`artifacts/${leaseAttemptId}/.manifest.json`],
      },
      cuaRef,
    );
    expect(badManifest.isError).toBe(true);
    expect(badManifest.text).toContain("ERR_CONTRACT_VIOLATION");

    // Place an unuploaded file directly on disk (not in .manifest.json)
    const unrecordedRel = `artifacts/${leaseAttemptId}/rogue.bin`;
    await fs.writeFile(path.join(rig.store.baseDir, run.runId, unrecordedRel), "tampered", "utf8");
    const badUnrecorded = await rig.router.callMemberTool(
      "member_task",
      {
        action: "done",
        runId: run.runId,
        taskId: "cua-fb1",
        attemptId: leaseAttemptId,
        summary: "try unrecorded artifact",
        artifactPaths: [unrecordedRel],
      },
      cuaRef,
    );
    expect(badUnrecorded.isError).toBe(true);
    expect(badUnrecorded.text).toContain("ERR_VERIFY_FAILED");

    // Valid recorded artifact + passing assertion completes cleanly
    const doneOk = parseData(
      await rig.router.callMemberTool(
        "member_task",
        {
          action: "done",
          runId: run.runId,
          taskId: "cua-fb1",
          attemptId: leaseAttemptId,
          summary: "uploaded and verified",
          artifactPaths: [upJson.artifact.path],
          assertions: [{ name: "artifact-present", passed: true, detail: "ok.png verified" }],
        },
        cuaRef,
      ),
    );
    expect(doneOk, JSON.stringify(doneOk)).toMatchObject({ ok: true });

    // F-B4: now lease is completed/inactive -> token immediately rejected on /mcp AND PUT /artifacts
    const mcpAfterDone = await fetch(`${rig.mcpUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcpAfterDone.status).toBe(403);
    expect(await mcpAfterDone.text()).toContain("ERR_LEASE_REVOKED");

    const artAfterDone = await fetch(`${spawnCall.spec.mcpEndpoint!.artifactsUrl}?filename=late.png`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${bearer}` },
      body: Buffer.from("late"),
    });
    expect(artAfterDone.status).toBe(403);
    expect(await artAfterDone.text()).toContain("ERR_LEASE_REVOKED");

    // Also verify retired member cannot use member_report / member_task(claim) directly
    await rig.router.callCaptainTool(
      "orch_role",
      { action: "retire", runId: run.runId, role: "cua-1", reason: "done" },
      CAPTAIN_REF,
    );
    const retiredReport = await rig.router.callMemberTool(
      "member_report",
      { runId: run.runId, kind: "progress", text: "late report after retire" },
      cuaRef,
    );
    expect(retiredReport.isError).toBe(true);
    expect(retiredReport.text).toContain("ERR_LEASE_REVOKED");
  });

  it("F-B2: pending review blocks premature merge enqueue; verdict catches resultTreeHash drift; rereview targets repairTaskId", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-fb2");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "impl-1",
            title: "Impl under review",
            role: "engineer-1",
            inScope: ["src/app.ts"],
            verifyCommands: ['node -e "process.exit(0)"'],
            maxRepairRounds: 2,
          }),
          makeTaskInput({
            id: "rev-1",
            kind: "review",
            title: "Review impl-1",
            role: "reviewer-1",
            reviewedTaskId: "impl-1",
            isolation: "read-only",
            after: ["impl-1"],
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      CAPTAIN_REF,
    );

    const s1 = (await rig.engine.getRun(run.runId))!;
    const implAtt = s1.tasks["impl-1"]!.activeAttemptId!;
    const implWt = s1.leases[implAtt]!.worktreePath!;
    const implRef = s1.members["engineer-1"]!.agentRef;
    await fs.writeFile(path.join(implWt, "src", "app.ts"), "export const v = 2;\n", "utf8");

    const doneRes = parseData(
      await rig.router.callMemberTool(
        "member_task",
        { action: "done", runId: run.runId, taskId: "impl-1", attemptId: implAtt, summary: "ready for review" },
        implRef,
      ),
    );
    expect(doneRes.ok).toBe(true);
    // Must NOT enqueue prematurely because rev-1 is pending!
    expect(doneRes.enqueuedMerge).toBe(false);
    expect((await rig.engine.getRun(run.runId))!.mergeQueue).toHaveLength(0);

    // Advance to dispatch reviewer-1
    await rig.engine.advanceRun(run.runId);
    const s2 = (await rig.engine.getRun(run.runId))!;
    const revAtt = s2.tasks["rev-1"]!.activeAttemptId!;
    const revRef = s2.members["reviewer-1"]!.agentRef;

    // Tamper with branch commit after verification -> tree hash drift!
    await fs.writeFile(path.join(implWt, "src", "app.ts"), "export const v = 999; // tampered\n", "utf8");
    await runGit(implWt, ["add", "-A"]);
    await runGit(implWt, ["commit", "-m", "tamper"]);

    const drifted = await rig.router.callMemberTool(
      "member_verdict",
      {
        runId: run.runId,
        taskId: "rev-1",
        attemptId: revAtt,
        verdict: "pass",
        summary: "should be blocked by tree hash drift",
      },
      revRef,
    );
    expect(drifted.isError).toBe(true);
    expect(drifted.text).toContain("ERR_");

    // Reset back to verified commit and submit needs_revision -> rereview.reviewedTaskId === repairTaskId
    await runGit(implWt, ["reset", "--hard", "HEAD~1"]);
    const revNeeds = parseData(
      await rig.router.callMemberTool(
        "member_verdict",
        {
          runId: run.runId,
          taskId: "rev-1",
          attemptId: revAtt,
          verdict: "needs_revision",
          summary: "needs adjustment",
          findings: [{ id: "F1", severity: "high", problem: "change to 3", requiredFix: "set v=3" }],
        },
        revRef,
      ),
    );
    expect(revNeeds.ok).toBe(true);
    const repairId = String(revNeeds.spawnedRepairId);
    const rereviewId = String(revNeeds.spawnedRereviewId);
    const s3 = (await rig.engine.getRun(run.runId))!;
    expect(s3.tasks[rereviewId]?.reviewedTaskId).toBe(repairId);
  });

  it("F-B3: KernelVerifier blocks 'my key.pem' and '中文/.env' via HARD_BLOCKED_SECRET_GLOBS", async () => {
    expect(HARD_BLOCKED_SECRET_GLOBS).toContain("**/*.pem");
    expect(HARD_BLOCKED_SECRET_GLOBS).toContain(".env");
    const repoRoot = await createTempRepo("dpo-fb3-");
    tempDirs.push(repoRoot);
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    await worktrees.ensureIntegrationBranch("run-fb3", "main");
    const task = makeTaskInput({
      id: "t-sec",
      title: "Secret check",
      inScope: ["**"],
      verifyCommands: [],
    });
    const fullTask = {
      ...task,
      id: "t-sec",
      isolation: "worktree" as const,
      repairRound: 0,
      contractRevision: 1,
      status: "doing" as const,
      activeAttemptId: "att-sec",
      leaseEpoch: 1,
      authorAgentRef: null,
      authorRole: null,
      evidence: null,
      verdict: null,
      summary: "",
      failureStreak: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const ws = await worktrees.provisionWorkspace("run-fb3", fullTask);
    await fs.writeFile(path.join(ws.worktreePath!, "my key.pem"), "SECRET", "utf8");
    await fs.mkdir(path.join(ws.worktreePath!, "中文"), { recursive: true });
    await fs.writeFile(path.join(ws.worktreePath!, "中文", ".env"), "API_KEY=123", "utf8");

    const ev = await verifier.verifyGitDiffTask({
      task: fullTask,
      lease: {
        attemptId: "att-sec",
        taskId: "t-sec",
        role: "engineer-1",
        agentRef: CAPTAIN_REF,
        leaseEpoch: 1,
        contractRevision: 1,
        baseCommit: ws.baseCommit,
        worktreePath: ws.worktreePath,
        branchName: ws.branchName,
        status: "active",
        startedAt: Date.now(),
        lastActivityAt: Date.now(),
        remindersSent: 0,
        degradedCapabilities: [],
      },
      worktreePath: ws.worktreePath!,
    });
    expect(ev.allPassed).toBe(false);
    expect(ev.outOfScopeViolations).toEqual(
      expect.arrayContaining(["my key.pem", "中文/.env"]),
    );
  });

  it("F-M1..F-M5: fallback spawn, upgrade tier preserved, direct-mcp no idle reuse, remote-git not null evidence, abortAgent on amend/reassign/pause, planApprovalRequired gate, pull-only notes & commLog isolation on idle reuse", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-fm");

    // 1. Add implementation task (with planApprovalRequired) + remote-git task + direct-mcp task
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-plan",
            title: "Plan-gated task",
            role: "engineer-1",
            inScope: ["src/plan.ts"],
            verifyCommands: ['node -e "process.exit(0)"'],
            planApprovalRequired: true,
          }),
          makeTaskInput({
            id: "t-rgit",
            title: "Remote git task",
            role: "rgit-1",
            isolation: "remote-git",
            inScope: ["src/r.ts"],
            verifyCommands: ['node -e "process.exit(0)"'],
          }),
          makeTaskInput({
            id: "t-cua",
            kind: "verification",
            title: "Direct MCP task",
            role: "cua-1",
            isolation: "remote-env",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      CAPTAIN_REF,
    );

    const s0 = (await rig.engine.getRun(run.runId))!;
    const planAtt = s0.tasks["t-plan"]!.activeAttemptId!;
    const planRef = s0.members["engineer-1"]!.agentRef;
    const planWt = s0.leases[planAtt]!.worktreePath!;
    await fs.writeFile(path.join(planWt, "src", "plan.ts"), "export const p = 1;\n", "utf8");

    // planApprovalRequired blocks unapproved done
    const blockedDone = await rig.router.callMemberTool(
      "member_task",
      { action: "done", runId: run.runId, taskId: "t-plan", attemptId: planAtt, summary: "no plan yet" },
      planRef,
    );
    expect(blockedDone.isError).toBe(true);
    expect(blockedDone.text).toContain("ERR_");

    // Submit & approve plan -> done succeeds
    const submitted = parseData(
      await rig.router.callMemberTool(
        "member_plan",
        { action: "submit", runId: run.runId, taskId: "t-plan", attemptId: planAtt, planText: "write plan.ts" },
        planRef,
      ),
    );
    expect(submitted.ok).toBe(true);
    await rig.router.callCaptainTool(
      "orch_approve",
      { action: "approve_plan", runId: run.runId, taskId: "t-plan", feedback: "approved" },
      CAPTAIN_REF,
    );
    const planDone = parseData(
      await rig.router.callMemberTool(
        "member_task",
        { action: "done", runId: run.runId, taskId: "t-plan", attemptId: planAtt, summary: "plan approved" },
        planRef,
      ),
    );
    expect(planDone.ok).toBe(true);

    // remote-git must NOT silently pass with evidence=null
    const rgitAtt = s0.tasks["t-rgit"]!.activeAttemptId!;
    const rgitRef = s0.members["rgit-1"]!.agentRef;
    const rgitDone = await rig.router.callMemberTool(
      "member_task",
      { action: "done", runId: run.runId, taskId: "t-rgit", attemptId: rgitAtt, summary: "try skip verify" },
      rgitRef,
    );
    expect(rgitDone.isError).toBe(true);
    expect(rgitDone.text).toContain("ERR_");

    // F-M2: direct-mcp MUST NOT reuse idle agent on second task
    const cuaAtt1 = s0.tasks["t-cua"]!.activeAttemptId!;
    const cuaRef1 = s0.members["cua-1"]!.agentRef;
    // AUD-30 requires at least one of artifacts/assertions for remote-env completion.
    const cuaDone = await rig.router.callMemberTool(
      "member_task",
      {
        action: "done",
        runId: run.runId,
        taskId: "t-cua",
        attemptId: cuaAtt1,
        summary: "done 1",
        assertions: [
          { name: "remote-env artifact assertion", passed: true, detail: "cua-1 done" },
        ],
      },
      cuaRef1,
    );
    expect(cuaDone.isError).toBe(false);
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-cua-2",
            kind: "verification",
            title: "Direct MCP task 2",
            role: "cua-1",
            isolation: "remote-env",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      CAPTAIN_REF,
    );
    const cuaRef2 = (await rig.engine.getRun(run.runId))!.members["cua-1"]!.agentRef;
    expect(cuaRef2.agentId).not.toBe(cuaRef1.agentId);

    // F-M5: idle reuse does NOT auto-push pull-only SharedNotes or unrelated commLog entries
    await rig.store.withRunLock(run.runId, async () => {
      const cur = (await rig.store.loadSnapshot(run.runId))!;
      const ts = rig.engine.now();
      const noteBody = "TOP_SECRET_NOTE_BODY";
      const noteRes = recordSharedNoteMeta(
        cur,
        {
          key: "secret-note",
          title: "Confidential design note",
          authorRole: "captain",
          bytes: Buffer.byteLength(noteBody, "utf8"),
        },
        ts,
      );
      if (!noteRes.ok) throw new Error(noteRes.error.message);
      await rig.store.writeSharedNote(run.runId, "secret-note", noteBody);

      const logged = recordCommLog(
        noteRes.value.state,
        {
          direction: "captain_to_member",
          fromRole: "captain",
          toRole: "engineer-2",
          kind: "direct",
          text: "TOP_SECRET_CHANNEL_MSG",
          deliveryStatus: "delivered",
        },
        ts,
      );
      await rig.store.appendCommLog(run.runId, logged.entry);
      await rig.engine.persistAndEmit(logged.state, [
        ...noteRes.value.events,
        ...logged.events,
      ]);
    });
    // Mark planRef turn finished in MockHostDriver so idle reuse sendMessage(queueIfBusy=false) succeeds
    await rig.driver.abortAgent(planRef);
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-plan-repair-r1",
            kind: "repair",
            repairRound: 1,
            title: "Idle reuse scoping check",
            role: "engineer-1",
            inScope: ["src/plan.ts"],
            verifyCommands: ['node -e "process.exit(0)"'],
          }),
        ],
      },
      CAPTAIN_REF,
    );
    const reuseMsg = rig.driver.calls.find(
      (c) => c.method === "sendMessage" && c.agentRef.agentId === planRef.agentId && c.text.includes("t-plan-repair-r1"),
    );
    expect(reuseMsg).toBeDefined();
    expect(reuseMsg?.method === "sendMessage" && reuseMsg.result).toBe(true);
    expect(reuseMsg?.method === "sendMessage" && reuseMsg.text).not.toContain("TOP_SECRET_CHANNEL_MSG");
    expect(reuseMsg?.method === "sendMessage" && reuseMsg.text).not.toContain("TOP_SECRET_NOTE_BODY");

    // F-M1: RATE_LIMIT spawns fresh agent with FALLBACK model anthropic/claude-sonnet-4
    const preErr = (await rig.engine.getRun(run.runId))!;
    await rig.engine.handleHostEvent({
      type: "provider_error",
      agentRef: planRef,
      trigger: "RATE_LIMIT",
      message: "429 Too Many Requests",
      at: rig.engine.now(),
    });
    const postErr = (await rig.engine.getRun(run.runId))!;
    const fallbackSpawn = rig.driver.calls.find(
      (c) =>
        c.method === "spawnAgent" &&
        c.spec.role === "engineer-1" &&
        c.spec.endpoint.provider === "anthropic" &&
        c.spec.endpoint.model === "claude-sonnet-4",
    );
    expect(
      fallbackSpawn,
      JSON.stringify({
        preTask: preErr.tasks["t-plan-repair-r1"]?.status,
        preMember: preErr.members["engineer-1"]?.state,
        preMemberTask: preErr.members["engineer-1"]?.activeTaskId,
        postTask: postErr.tasks["t-plan-repair-r1"]?.status,
        postMember: postErr.members["engineer-1"]?.state,
        fallback: rig.engine.getFallbackEndpoint(run.runId, "t-plan-repair-r1"),
        spawns: rig.driver.calls
          .filter((c) => c.method === "spawnAgent")
          .map((c) => (c.method === "spawnAgent" ? { role: c.spec.role, endpoint: c.spec.endpoint } : null)),
        msgs: rig.driver.calls
          .filter((c) => c.method === "sendMessage" && c.agentRef.agentId === CAPTAIN_REF.agentId)
          .map((c) => (c.method === "sendMessage" ? c.text : "")),
      }),
    ).toBeDefined();

    // orch_role(upgrade) tier is NOT overwritten by redispatch
    await rig.router.callCaptainTool(
      "orch_role",
      { action: "upgrade", runId: run.runId, role: "engineer-1", targetTier: "lead", reason: "escalation" },
      CAPTAIN_REF,
    );
    const upgradedRef = (await rig.engine.getRun(run.runId))!.members["engineer-1"]!.agentRef;
    await rig.driver.abortAgent(upgradedRef);
    await dispatchReadyTasks(rig.engine, run.runId);
    const afterUpgrade = (await rig.engine.getRun(run.runId))!;
    expect(afterUpgrade.members["engineer-1"]?.tier).toBe("lead");
    expect(afterUpgrade.tasks["t-plan-repair-r1"]?.activeAttemptId).toBeTruthy();

    // F-M4: abortAgent called on orch_tasks(amend), orch_tasks(reassign), and orch_run(pause)
    const abortsBeforeAmend = rig.driver.calls.filter((c) => c.method === "abortAgent").length;
    await rig.router.callCaptainTool(
      "orch_tasks",
      { action: "amend", runId: run.runId, taskId: "t-plan-repair-r1", inScope: ["src/plan-v2.ts"] },
      CAPTAIN_REF,
    );
    expect(rig.driver.calls.filter((c) => c.method === "abortAgent").length).toBeGreaterThan(abortsBeforeAmend);

    // Ensure t-plan-repair-r1 is actively leased again before testing reassign
    await dispatchReadyTasks(rig.engine, run.runId);
    expect((await rig.engine.getRun(run.runId))!.tasks["t-plan-repair-r1"]?.activeAttemptId).toBeTruthy();
    const abortsBeforeReassign = rig.driver.calls.filter((c) => c.method === "abortAgent").length;
    await rig.router.callCaptainTool(
      "orch_tasks",
      { action: "reassign", runId: run.runId, taskId: "t-plan-repair-r1", targetRole: "engineer-2", reason: "handoff" },
      CAPTAIN_REF,
    );
    expect(rig.driver.calls.filter((c) => c.method === "abortAgent").length).toBeGreaterThan(abortsBeforeReassign);

    // Ensure t-plan-repair-r1 is actively leased on engineer-2 before testing pause
    await dispatchReadyTasks(rig.engine, run.runId);
    expect((await rig.engine.getRun(run.runId))!.tasks["t-plan-repair-r1"]?.activeAttemptId).toBeTruthy();
    const abortsBeforePause = rig.driver.calls.filter((c) => c.method === "abortAgent").length;
    await rig.router.callCaptainTool(
      "orch_run",
      { action: "pause", runId: run.runId, reason: "maintenance" },
      CAPTAIN_REF,
    );
    expect(rig.driver.calls.filter((c) => c.method === "abortAgent").length).toBeGreaterThan(abortsBeforePause);
  });
});
