import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { FsStore } from "@baton/core";
import { GitExec, KernelVerifier, MergeQueue, WorktreeManager } from "@baton/isolation";
import {
  CAPTAIN_TOOL_NAMES,
  MEMBER_TOOL_NAMES,
  type AgentRef,
} from "@baton/protocol";
import {
  McpAuthAuthority,
  McpServerTransport,
  MockHostDriver,
  OrchestratorEngine,
  ToolRouter,
  assertSafeBindHost,
  type ActiveLeaseValidator,
} from "@baton/server";
import { makeTeamRole, makeTopology } from "../../core/test/fixtures.js";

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
  await runGit(["config", "user.name", "Test"]);
  await runGit(["config", "user.email", "test@orchestrator.local"]);
  await runGit(["config", "commit.gpgsign", "false"]);
  await fs.writeFile(path.join(dir, "README.md"), "# test\n", "utf8");
  await runGit(["add", "-A"]);
  await runGit(["commit", "-m", "init"]);
  return dir;
}

const CAPTAIN_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-mcp",
  agentId: "captain-1",
};

describe("MCP security, bind guards, artifacts & role isolation", () => {
  const tempDirs: string[] = [];
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (closers.length > 0) {
      const fn = closers.pop()!;
      await fn().catch(() => undefined);
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function setupEngine(
    maxArtifactBytes?: number,
    options?: {
      withLeaseValidator?: boolean;
      validateActiveLease?: ActiveLeaseValidator;
      loadTeams?: () => Promise<Record<string, ReturnType<typeof makeTopology>>>;
    },
  ) {
    const repoRoot = await createTempRepo("dpo-v3-mcp-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver();
    const auth = new McpAuthAuthority("test-hmac-secret-v3-key");
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      mcpAuth: auth,
      sweepIntervalMs: 0,
      loadTeams: options?.loadTeams ?? (async () => ({ "default-dev": makeTopology() })),
    });
    const router = new ToolRouter(engine);
    const transport = new McpServerTransport(
      router,
      auth,
      store,
      options?.validateActiveLease ??
        (options?.withLeaseValidator === false
          ? async () => ({ ok: true })
          : (claims) => engine.validateActiveLease(claims)),
    );
    await engine.start();
    closers.push(async () => {
      await engine.stop();
    });
    const httpHandle = await transport.startHttp({
      host: "127.0.0.1",
      port: 0,
      auth,
      store,
      ...(maxArtifactBytes !== undefined ? { maxArtifactBytes } : {}),
    });
    closers.push(httpHandle.close);
    return { repoRoot, store, driver, auth, engine, router, transport, url: httpHandle.url };
  }

  it("mints, verifies, rejects tampered/expired/malformed Per-Attempt HMAC tokens", () => {
    const auth = new McpAuthAuthority("secret-alpha");
    const other = new McpAuthAuthority("secret-beta");

    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    const token = auth.mintToken({
      runId: "run-1",
      taskId: "t1",
      attemptId: "att-1",
      leaseEpoch: 2,
      role: "engineer-1",
      ttlMs: 60_000,
    });

    // Valid token
    const verified = auth.verifyToken(`Bearer ${token}`);
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.value).toEqual({
        runId: "run-1",
        taskId: "t1",
        attemptId: "att-1",
        leaseEpoch: 2,
        role: "engineer-1",
        exp: 1_700_000_060_000,
      });
    }

    // Wrong signing secret
    expect(other.verifyToken(`Bearer ${token}`).ok).toBe(false);

    // Tampered payload
    const [payloadB64, sigB64] = token.split(".");
    const tamperedPayload = Buffer.from(
      JSON.stringify({
        runId: "run-1",
        taskId: "t1",
        attemptId: "att-1",
        leaseEpoch: 2,
        role: "captain",
        exp: 1_700_000_060_000,
      }),
      "utf8",
    ).toString("base64url");
    const tamperedRes = auth.verifyToken(`Bearer ${tamperedPayload}.${sigB64}`);
    expect(tamperedRes.ok).toBe(false);
    if (!tamperedRes.ok) {
      expect(tamperedRes.error.code).toBe("ERR_PERMISSION_DENIED");
    }

    // Tampered signature
    const flippedSig = `${sigB64!.slice(0, -1)}${sigB64!.endsWith("A") ? "B" : "A"}`;
    expect(auth.verifyToken(`Bearer ${payloadB64}.${flippedSig}`).ok).toBe(false);

    // Missing / malformed headers
    expect(auth.verifyToken(undefined).ok).toBe(false);
    expect(auth.verifyToken("").ok).toBe(false);
    expect(auth.verifyToken(`Basic ${token}`).ok).toBe(false);
    expect(auth.verifyToken("Bearer only-one-part").ok).toBe(false);
    expect(auth.verifyToken("Bearer a.b.c").ok).toBe(false);

    // Non-positive ttlMs throws
    expect(() =>
      auth.mintToken({
        runId: "run-1",
        taskId: "t1",
        attemptId: "att-1",
        leaseEpoch: 1,
        role: "engineer-1",
        ttlMs: 0,
      }),
    ).toThrow();

    // Expired token
    nowSpy.mockReturnValue(1_700_000_060_001);
    const expired = auth.verifyToken(`Bearer ${token}`);
    expect(expired.ok).toBe(false);
    if (!expired.ok) {
      expect(expired.error.code).toBe("ERR_PERMISSION_DENIED");
      expect(expired.error.message.toLowerCase()).toContain("expired");
    }
  });

  it("enforces non-public bind guard (rejects 0.0.0.0/public, allows 127.0.0.1/192.168.13.3)", async () => {
    // Rejected by default
    for (const host of [
      "0.0.0.0",
      "::",
      "0:0:0:0:0:0:0:0",
      "8.8.8.8",
      "1.1.1.1",
      "203.0.113.10",
      "2001:4860:4860::8888",
      "example.com",
      "",
    ]) {
      const res = assertSafeBindHost(host);
      expect(res.ok, `expected "${host}" to be rejected`).toBe(false);
      if (!res.ok) expect(res.error.code).toBe("ERR_PERMISSION_DENIED");
    }

    // Allowed loopback / RFC1918 / Tailscale CGNAT / ULA
    for (const host of [
      "127.0.0.1",
      "localhost",
      "::1",
      "192.168.13.3",
      "10.0.0.5",
      "172.16.4.2",
      "100.64.0.1",
      "fd7a:115c:a1e0::1",
    ]) {
      expect(assertSafeBindHost(host).ok, `expected "${host}" to be allowed`).toBe(true);
    }

    // Explicitly opting into allowPublicBind permits 0.0.0.0
    expect(assertSafeBindHost("0.0.0.0", true).ok).toBe(true);

    // McpServerTransport.startHttp refuses 0.0.0.0 without allowPublicBind
    const { transport } = await setupEngine();
    await expect(
      transport.startHttp({ host: "0.0.0.0", port: 0 }),
    ).rejects.toThrow(/ERR_PERMISSION_DENIED/);
  });

  it("authenticates /artifacts/:runId/:attemptId uploads and persists SHA-256", async () => {
    const { url, auth, store } = await setupEngine(64, { withLeaseValidator: false });
    const payload = Buffer.from('{"screenshot":"ok","frames":3}\n', "utf8");
    const expectedSha = createHash("sha256").update(payload).digest("hex");

    const token = auth.mintToken({
      runId: "run-art",
      taskId: "t-cua",
      attemptId: "att-art-1",
      leaseEpoch: 1,
      role: "cua-1",
      ttlMs: 60_000,
    });

    // /health is public
    const health = await fetch(`${url}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true });

    // Missing token -> 401
    const noAuth = await fetch(`${url}/artifacts/run-art/att-art-1`, {
      method: "PUT",
      body: payload,
    });
    expect(noAuth.status).toBe(401);
    const noAuthPayload = (await noAuth.json()) as Record<string, unknown>;
    expect(noAuthPayload.ok).toBe(false);
    expect(noAuthPayload.code).toBe("ERR_PERMISSION_DENIED");
    expect(typeof noAuthPayload.hint).toBe("string");
    expect(Array.isArray(noAuthPayload.nextSteps)).toBe(true);

    // Wrong method -> 405
    const wrongMethod = await fetch(`${url}/artifacts/run-art/att-art-1`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(wrongMethod.status).toBe(405);
    const wrongMethodPayload = (await wrongMethod.json()) as Record<string, unknown>;
    expect(wrongMethodPayload.ok).toBe(false);
    expect(wrongMethodPayload.code).toBe("ERR_INVALID_STATE");
    expect(typeof wrongMethodPayload.hint).toBe("string");
    expect(Array.isArray(wrongMethodPayload.nextSteps)).toBe(true);

    // Mismatched runId/attemptId -> 403
    const mismatch = await fetch(`${url}/artifacts/other-run/att-art-1`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}` },
      body: payload,
    });
    expect(mismatch.status).toBe(403);
    const mismatchPayload = (await mismatch.json()) as Record<string, unknown>;
    expect(mismatchPayload.ok).toBe(false);
    expect(mismatchPayload.code).toBe("ERR_PERMISSION_DENIED");
    expect(typeof mismatchPayload.hint).toBe("string");
    expect(Array.isArray(mismatchPayload.nextSteps)).toBe(true);

    const mismatchAtt = await fetch(`${url}/artifacts/run-art/other-att`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}` },
      body: payload,
    });
    expect(mismatchAtt.status).toBe(403);
    const mismatchAttPayload = (await mismatchAtt.json()) as Record<string, unknown>;
    expect(mismatchAttPayload.ok).toBe(false);
    expect(typeof mismatchAttPayload.hint).toBe("string");
    expect(Array.isArray(mismatchAttPayload.nextSteps)).toBe(true);

    // Exceeds maxArtifactBytes -> 413
    const tooLarge = await fetch(
      `${url}/artifacts/run-art/att-art-1?filename=big.bin`,
      {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}` },
        body: Buffer.alloc(128, 0x41),
      },
    );
    expect(tooLarge.status).toBe(413);
    const tooLargePayload = (await tooLarge.json()) as Record<string, unknown>;
    expect(tooLargePayload.ok).toBe(false);
    expect(tooLargePayload.code).toBe("ERR_CONTRACT_VIOLATION");
    expect(typeof tooLargePayload.hint).toBe("string");
    expect(Array.isArray(tooLargePayload.nextSteps)).toBe(true);

    // Unknown route -> 404 includes remediation fields
    const notFound = await fetch(`${url}/not-a-route`);
    expect(notFound.status).toBe(404);
    const notFoundPayload = (await notFound.json()) as Record<string, unknown>;
    expect(notFoundPayload.ok).toBe(false);
    expect(notFoundPayload.code).toBe("ERR_NOT_FOUND");
    expect(typeof notFoundPayload.hint).toBe("string");
    expect(Array.isArray(notFoundPayload.nextSteps)).toBe(true);

    // Valid PUT upload -> 201 with exact SHA-256 persisted on disk
    const uploaded = await fetch(
      `${url}/artifacts/run-art/att-art-1?filename=evidence.json`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: payload,
      },
    );
    expect(uploaded.status).toBe(201);
    const body = (await uploaded.json()) as {
      ok: boolean;
      artifact: { path: string; bytes: number; sha256: string };
    };
    expect(body.ok).toBe(true);
    expect(body.artifact.bytes).toBe(payload.byteLength);
    expect(body.artifact.sha256).toBe(expectedSha);

    const diskPath = path.join(store.baseDir, "run-art", body.artifact.path);
    const saved = await fs.readFile(diskPath);
    expect(createHash("sha256").update(saved).digest("hex")).toBe(expectedSha);

    // Valid POST upload via header filename -> 201
    const small = Buffer.from("ok", "utf8");
    const postRes = await fetch(`${url}/artifacts/run-art/att-art-1`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "x-artifact-filename": "note.txt",
      },
      body: small,
    });
    expect(postRes.status).toBe(201);
  });

  it("enforces MCP role isolation (member sees 5 tools, cannot invoke captain tools or escape scope)", async () => {
    const { repoRoot, url, auth, engine } = await setupEngine(undefined, {
      withLeaseValidator: false,
    });
    const run = await engine.createRun({
      runId: "run-iso",
      repoRoot,
      teamName: "default-dev",
      mode: "contract",
      gate: "risk-gate",
      captainRef: CAPTAIN_REF,
    });

    // Unauthenticated /mcp -> 401
    const unauthMcp = await fetch(`${url}/mcp`, { method: "POST" });
    expect(unauthMcp.status).toBe(401);
    const unauthMcpPayload = (await unauthMcp.json()) as Record<string, unknown>;
    expect(unauthMcpPayload.ok).toBe(false);
    expect(unauthMcpPayload.code).toBe("ERR_PERMISSION_DENIED");
    expect(typeof unauthMcpPayload.hint).toBe("string");
    expect(Array.isArray(unauthMcpPayload.nextSteps)).toBe(true);

    // Captain client sees the 7 flat captain tools (no runtime orch_role adapter)
    const captainToken = auth.mintToken({
      runId: run.runId,
      taskId: "root",
      attemptId: "att-cap",
      leaseEpoch: 0,
      role: "captain",
      ttlMs: 60_000,
    });
    const capTransport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${captainToken}` } },
    });
    const capClient = new Client({ name: "captain-test", version: "1.0.0" });
    await capClient.connect(capTransport);
    closers.push(async () => {
      await capClient.close();
    });

    const capTools = await capClient.listTools();
    expect(capTools.tools.map((t) => t.name).sort()).toEqual(
      [...CAPTAIN_TOOL_NAMES].sort(),
    );
    expect(capTools.tools).toHaveLength(7);
    expect(capTools.tools.some((t) => t.name === "orch_role")).toBe(false);

    // Captain cannot call member tool
    const capCallMember = await capClient.callTool({
      name: "member_task",
      arguments: { action: "show", runId: run.runId, taskId: "t1" },
    });
    expect(capCallMember.isError).toBe(true);
    expect(JSON.stringify(capCallMember.content)).toContain("ERR_PERMISSION_DENIED");
    const capDeniedText = (capCallMember.content as Array<{ type: string; text?: string }>)[0]
      ?.text;
    const capDeniedPayload = JSON.parse(capDeniedText!) as Record<string, unknown>;
    const capDeniedStructured = (capCallMember as unknown as {
      structuredContent?: Record<string, unknown>;
    }).structuredContent;
    expect(capDeniedPayload.ok).toBe(false);
    expect(capDeniedPayload.code).toBe("ERR_PERMISSION_DENIED");
    expect(typeof capDeniedPayload.hint).toBe("string");
    expect(Array.isArray(capDeniedPayload.nextSteps)).toBe(true);
    expect(capDeniedStructured).toBeDefined();
    expect(capDeniedStructured!.hint).toBe(capDeniedPayload.hint);
    expect(capDeniedStructured!.nextSteps).toEqual(capDeniedPayload.nextSteps);

    // Successful captain call keeps ok:true and adds no remediation fields.
    const statusCall = await capClient.callTool({
      name: "orch_status",
      arguments: { runId: run.runId },
    });
    expect(statusCall.isError).toBeFalsy();
    const statusText = (statusCall.content as Array<{ type: string; text?: string }>)[0]?.text;
    const statusPayload = JSON.parse(statusText!) as Record<string, unknown>;
    const statusStructured = (statusCall as unknown as {
      structuredContent?: Record<string, unknown>;
    }).structuredContent;
    expect(statusPayload.ok).toBe(true);
    expect(statusPayload).not.toHaveProperty("hint");
    expect(statusPayload).not.toHaveProperty("nextSteps");
    expect(statusStructured?.ok).toBe(true);
    expect(statusStructured).not.toHaveProperty("hint");
    expect(statusStructured).not.toHaveProperty("nextSteps");

    // Member client sees strictly 5 tools
    const memberToken = auth.mintToken({
      runId: run.runId,
      taskId: "t1",
      attemptId: "att-m1",
      leaseEpoch: 1,
      role: "engineer-1",
      ttlMs: 60_000,
    });
    const memTransport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${memberToken}` } },
    });
    const memClient = new Client({ name: "member-test", version: "1.0.0" });
    await memClient.connect(memTransport);
    closers.push(async () => {
      await memClient.close();
    });

    const memTools = await memClient.listTools();
    expect(memTools.tools.map((t) => t.name).sort()).toEqual(
      [...MEMBER_TOOL_NAMES].sort(),
    );
    expect(memTools.tools).toHaveLength(5);

    // Member cannot invoke captain tools
    for (const captainTool of ["orch_status", "orch_run", "orch_tasks", "orch_approve"]) {
      const denied = await memClient.callTool({
        name: captainTool,
        arguments: { runId: run.runId },
      });
      expect(denied.isError, `member must not call ${captainTool}`).toBe(true);
      const deniedText = (denied.content as Array<{ type: string; text?: string }>)[0]?.text;
      const deniedPayload = JSON.parse(deniedText!) as Record<string, unknown>;
      const deniedStructured = (denied as unknown as {
        structuredContent?: Record<string, unknown>;
      }).structuredContent;
      expect(deniedPayload.ok).toBe(false);
      expect(deniedPayload.code).toBe("ERR_PERMISSION_DENIED");
      expect(typeof deniedPayload.hint).toBe("string");
      expect(Array.isArray(deniedPayload.nextSteps)).toBe(true);
      expect(deniedStructured?.hint).toBe(deniedPayload.hint);
      expect(deniedStructured?.nextSteps).toEqual(deniedPayload.nextSteps);
    }

    // Schema validation error over MCP carries details.issues + expectedSignature + validActions + hint/nextSteps in both envelopes.
    const capInvalidArgs = await capClient.callTool({
      name: "orch_tasks",
      arguments: { action: "invalid_action", runId: run.runId },
    });
    expect(capInvalidArgs.isError).toBe(true);
    const capInvalidText = (capInvalidArgs.content as Array<{ type: string; text?: string }>)[0]?.text;
    const capInvalidPayload = JSON.parse(capInvalidText!) as Record<string, unknown>;
    const capInvalidStructured = (capInvalidArgs as unknown as {
      structuredContent?: Record<string, unknown>;
    }).structuredContent;
    expect(capInvalidPayload.code).toBe("ERR_CONTRACT_VIOLATION");
    expect(typeof capInvalidPayload.hint).toBe("string");
    expect(Array.isArray(capInvalidPayload.nextSteps)).toBe(true);
    expect(Array.isArray((capInvalidPayload.details as Record<string, unknown>).validActions)).toBe(true);
    expect(typeof (capInvalidPayload.details as Record<string, unknown>).expectedSignature).toBe("string");
    expect(capInvalidStructured?.hint).toBe(capInvalidPayload.hint);
    expect(capInvalidStructured?.nextSteps).toEqual(capInvalidPayload.nextSteps);

    // Legacy `team` input is rejected with a clear migration error; `teamName` is required.
    const capLegacyTeamCreate = await capClient.callTool({
      name: "orch_run",
      arguments: {
        action: "create",
        team: "default-dev",
        mode: "team",
        gate: "auto",
      },
    });
    expect(capLegacyTeamCreate.isError).toBe(true);
    const capLegacyPayload = JSON.parse(
      (capLegacyTeamCreate.content as Array<{ type: string; text?: string }>)[0]!.text!,
    ) as Record<string, unknown>;
    expect(capLegacyPayload.ok).toBe(false);
    expect(capLegacyPayload.code).toBe("ERR_CONTRACT_VIOLATION");
    expect(String(capLegacyPayload.message)).toContain("teamName");

    // Direct-mcp member receives expectedSignature + validActions from ToolRouter (after scope guard).
    const memInvalidArgs = await memClient.callTool({
      name: "member_task",
      arguments: { action: "done", runId: run.runId, taskId: "t1" },
    });
    expect(memInvalidArgs.isError).toBe(true);
    const memInvalidPayload = JSON.parse(
      (memInvalidArgs.content as Array<{ type: string; text?: string }>)[0]!.text!,
    ) as Record<string, unknown>;
    expect(memInvalidPayload.code).toBe("ERR_CONTRACT_VIOLATION");
    const memInvalidDetails = memInvalidPayload.details as Record<string, unknown>;
    expect(Array.isArray(memInvalidDetails.validActions)).toBe(true);
    expect(memInvalidDetails.validActions as string[]).toContain("done");
    expect(String(memInvalidDetails.expectedSignature)).toContain("attemptId, summary");
    expect(String(memInvalidPayload.hint)).toContain("attemptId");
    expect(String(memInvalidPayload.hint)).toContain("summary");

    // Router-level contextual error over MCP preserves details.context + hint/nextSteps.
    const capMissingTask = await capClient.callTool({
      name: "orch_tasks",
      arguments: { action: "detail", runId: run.runId, taskId: "missing-over-mcp" },
    });
    expect(capMissingTask.isError).toBe(true);
    const missingTaskText = (capMissingTask.content as Array<{ type: string; text?: string }>)[0]?.text;
    const missingTaskPayload = JSON.parse(missingTaskText!) as Record<string, unknown>;
    const missingTaskStructured = (capMissingTask as unknown as {
      structuredContent?: Record<string, unknown>;
    }).structuredContent;
    expect(missingTaskPayload.code).toBe("ERR_NOT_FOUND");
    expect(typeof missingTaskPayload.hint).toBe("string");
    expect(Array.isArray(missingTaskPayload.nextSteps)).toBe(true);
    expect((missingTaskPayload.details as { context?: { runId?: string } }).context?.runId).toBe(run.runId);
    expect(missingTaskStructured?.hint).toBe(missingTaskPayload.hint);
    expect(missingTaskStructured?.nextSteps).toEqual(missingTaskPayload.nextSteps);

    // Member cannot escape bound runId or attemptId
    const wrongRun = await memClient.callTool({
      name: "member_task",
      arguments: { action: "show", runId: "other-run", taskId: "t1" },
    });
    expect(wrongRun.isError).toBe(true);
    expect(JSON.stringify(wrongRun.content)).toContain("ERR_PERMISSION_DENIED");
    const wrongRunText = (wrongRun.content as Array<{ type: string; text?: string }>)[0]?.text;
    const wrongRunPayload = JSON.parse(wrongRunText!) as Record<string, unknown>;
    const wrongRunStructured = (wrongRun as unknown as {
      structuredContent?: Record<string, unknown>;
    }).structuredContent;
    expect(wrongRunPayload.ok).toBe(false);
    expect(typeof wrongRunPayload.hint).toBe("string");
    expect(Array.isArray(wrongRunPayload.nextSteps)).toBe(true);
    expect(wrongRunStructured).toBeDefined();
    expect(wrongRunStructured!.hint).toBe(wrongRunPayload.hint);
    expect(wrongRunStructured!.nextSteps).toEqual(wrongRunPayload.nextSteps);

    const wrongAttempt = await memClient.callTool({
      name: "member_task",
      arguments: {
        action: "release",
        runId: run.runId,
        taskId: "t1",
        attemptId: "att-other",
        reason: "hijack",
      },
    });
    expect(wrongAttempt.isError).toBe(true);
    const wrongAttemptPayload = JSON.parse(
      (wrongAttempt.content as Array<{ type: string; text?: string }>)[0]!.text!,
    ) as Record<string, unknown>;
    expect(wrongAttemptPayload.code).toBe("ERR_PERMISSION_DENIED");
    expect(typeof wrongAttemptPayload.hint).toBe("string");
    expect(Array.isArray(wrongAttemptPayload.nextSteps)).toBe(true);

    const wrongTask = await memClient.callTool({
      name: "member_task",
      arguments: { action: "show", runId: run.runId, taskId: "t-other" },
    });
    expect(wrongTask.isError).toBe(true);
    const wrongTaskPayload = JSON.parse(
      (wrongTask.content as Array<{ type: string; text?: string }>)[0]!.text!,
    ) as Record<string, unknown>;
    expect(wrongTaskPayload.code).toBe("ERR_PERMISSION_DENIED");
    expect(typeof wrongTaskPayload.hint).toBe("string");
    expect(Array.isArray(wrongTaskPayload.nextSteps)).toBe(true);

    // Revoked lease check over HTTP /mcp returns 403 ERR_LEASE_REVOKED with hint/nextSteps.
    const revokedRes = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth.mintToken({
          runId: "run-absent-for-revoked-check",
          taskId: "t1",
          attemptId: "att-stale",
          leaseEpoch: 1,
          role: "engineer-1",
          ttlMs: 60_000,
        })}`,
      },
    });
    expect(revokedRes.status).toBe(403);
    const revokedBody = (await revokedRes.json()) as Record<string, unknown>;
    expect(revokedBody.ok).toBe(false);
    expect(revokedBody.code).toBe("ERR_LEASE_REVOKED");
    expect(typeof revokedBody.hint).toBe("string");
    expect(Array.isArray(revokedBody.nextSteps)).toBe(true);
  });

  it("allows authenticated HTTP /mcp direct-mcp member and captain calls using real lease/captain AgentRefs (REV-01)", async () => {
    const baseTopology = makeTopology();
    const topology = makeTopology({
      roles: [
        ...baseTopology.roles,
        makeTeamRole({
          id: "cua-1",
          permissions: "read-only",
          allowBash: true,
          maxConcurrency: 1,
          enabledInModes: ["delegation", "team", "contract"],
          host: "exusiai",
          provider: "openai",
          model: "gpt-5",
          thinking: "medium",
          whenToUse: "Run remote GUI checks and upload artifacts via HTTP /mcp.",
        }),
      ],
    });
    const { repoRoot, url, driver, auth, engine, router } = await setupEngine(undefined, {
      withLeaseValidator: true,
      loadTeams: async () => ({ "default-dev": topology }),
    });
    driver.addHost({
      hostId: "exusiai",
      label: "Exusiai Windows Host",
      online: true,
      os: "windows",
      capabilities: ["gui", "windows"],
    });
    const run = await engine.createRun({
      runId: "run-http-positive",
      repoRoot,
      teamName: "default-dev",
      mode: "contract",
      gate: "auto",
      captainRef: CAPTAIN_REF,
    });
    const briefRes = await router.callCaptainTool(
      "orch_run",
      {
        action: "brief",
        runId: run.runId,
        title: "HTTP MCP direct-mcp test",
        goal: "Verify positive member and captain HTTP /mcp calls",
        acceptance: ["member_task show/done, member_note and member_report work over HTTP"],
      },
      CAPTAIN_REF,
    );
    expect(briefRes.isError, briefRes.text).toBeFalsy();
    const kickoffRes = await router.callCaptainTool(
      "orch_run",
      {
        action: "kickoff",
        runId: run.runId,
        userConfirmation: "approved for HTTP MCP test",
      },
      CAPTAIN_REF,
    );
    expect(kickoffRes.isError, kickoffRes.text).toBeFalsy();

    const addRes = await router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          {
            id: "t-cua",
            title: "Remote direct-mcp verification",
            objective: "Exercise HTTP /mcp end-to-end",
            role: "cua-1",
            kind: "verification",
            grade: "contract",
            difficulty: "S",
            isolation: "remote-env",
            inScope: [],
            outOfScope: [],
            acceptance: ["artifact uploaded and verified"],
            verifyCommands: [],
            after: [],
            maxRepairRounds: 1,
            planApprovalRequired: false,
          },
        ],
      },
      CAPTAIN_REF,
    );
    expect(addRes.isError, addRes.text).toBeFalsy();

    const activeState = (await engine.getRun(run.runId))!;
    const attemptId = activeState.tasks["t-cua"]?.activeAttemptId;
    expect(attemptId).toBeTruthy();
    const spawned = driver.calls.find(
      (call) => call.method === "spawnAgent" && call.spec.role === "cua-1",
    );
    expect(spawned?.method === "spawnAgent" && spawned.spec.mcpEndpoint?.bearerToken).toBeTruthy();
    expect(activeState.members["cua-1"]?.agentRef.hostId).toBe("exusiai");

    // 1. Captain HTTP /mcp positive call: orch_status resolves real state.captainRef
    const captainToken = auth.mintToken({
      runId: run.runId,
      taskId: "root",
      attemptId: "att-cap-http",
      leaseEpoch: 0,
      role: "captain",
      ttlMs: 60_000,
    });
    const capTransport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${captainToken}` } },
    });
    const capClient = new Client({ name: "captain-http-pos", version: "1.0.0" });
    await capClient.connect(capTransport);
    closers.push(async () => {
      await capClient.close();
    });
    const statusRes = await capClient.callTool({
      name: "orch_status",
      arguments: { runId: run.runId },
    });
    expect(statusRes.isError, JSON.stringify(statusRes)).toBeFalsy();
    expect(statusRes.structuredContent).toMatchObject({
      ok: true,
      runId: run.runId,
      status: "active",
    });

    // 2. Remote direct-mcp member positive calls over StreamableHTTPClientTransport
    const memToken = spawned!.method === "spawnAgent" ? spawned!.spec.mcpEndpoint!.bearerToken : "";
    const memTransport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${memToken}` } },
    });
    const memClient = new Client({ name: "member-http-pos", version: "1.0.0" });
    await memClient.connect(memTransport);
    closers.push(async () => {
      await memClient.close();
    });

    const showRes = await memClient.callTool({
      name: "member_task",
      arguments: { action: "show", runId: run.runId, taskId: "t-cua" },
    });
    expect(showRes.isError, JSON.stringify(showRes)).toBeFalsy();
    expect(showRes.structuredContent).toMatchObject({
      ok: true,
      task: { id: "t-cua", role: "cua-1" },
    });
    expect(showRes.structuredContent).not.toHaveProperty("hint");
    expect(showRes.structuredContent).not.toHaveProperty("nextSteps");

    const noteWriteRes = await memClient.callTool({
      name: "member_note",
      arguments: {
        action: "write",
        runId: run.runId,
        key: "gui-findings",
        title: "GUI findings",
        body: "remote HTTP /mcp shared note body",
      },
    });
    expect(noteWriteRes.isError, JSON.stringify(noteWriteRes)).toBeFalsy();
    expect(noteWriteRes.structuredContent).toMatchObject({ ok: true, meta: { key: "gui-findings", revision: 1 } });

    const noteReadRes = await memClient.callTool({
      name: "member_note",
      arguments: {
        action: "read",
        runId: run.runId,
        key: "gui-findings",
      },
    });
    expect(noteReadRes.isError, JSON.stringify(noteReadRes)).toBeFalsy();
    expect(JSON.stringify(noteReadRes.structuredContent)).toContain(
      "remote HTTP /mcp shared note body",
    );

    const reportRes = await memClient.callTool({
      name: "member_report",
      arguments: {
        runId: run.runId,
        kind: "progress",
        text: "remote HTTP /mcp progress update",
        refs: ["note:gui-findings"],
        attemptId: attemptId!,
      },
    });
    expect(reportRes.isError, JSON.stringify(reportRes)).toBeFalsy();
    expect(reportRes.structuredContent).toMatchObject({
      ok: true,
      reported: true,
      kind: "progress",
      wakeRequired: false,
    });

    const artifactRes = await fetch(
      `${url}/artifacts/${run.runId}/${attemptId!}?filename=gui-check.png`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${memToken}`,
          "content-type": "image/png",
        },
        body: Buffer.from("fake-png-proof", "utf8"),
      },
    );
    expect(artifactRes.status).toBe(201);
    const artifactJson = (await artifactRes.json()) as {
      ok: boolean;
      artifact: { path: string };
    };

    const doneRes = await memClient.callTool({
      name: "member_task",
      arguments: {
        action: "done",
        runId: run.runId,
        taskId: "t-cua",
        attemptId: attemptId!,
        summary: "HTTP /mcp verification completed",
        artifactPaths: [artifactJson.artifact.path],
        assertions: [{ name: "modal_open", passed: true }],
      },
    });
    expect(doneRes.isError, JSON.stringify(doneRes)).toBeFalsy();
    expect(doneRes.structuredContent).toMatchObject({
      ok: true,
      accepted: true,
    });
  });

  it("HTTP request-level exceptions return 500 ERR_INTERNAL with hint/nextSteps and no stack", async () => {
    const { transport, store } = await setupEngine();
    const throwingAuth = {
      verifyToken: () => {
        const error = new Error("auth backend exploded");
        error.stack = "Error: auth backend exploded\n    at secret (/srv/auth.ts:7:2)";
        throw error;
      },
    } as unknown as McpAuthAuthority;
    const handle = await transport.startHttp({
      host: "127.0.0.1",
      port: 0,
      auth: throwingAuth,
      store,
    });
    closers.push(handle.close);

    const res = await fetch(`${handle.url}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer whatever",
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(res.status).toBe(500);
    const payload = (await res.json()) as Record<string, unknown>;
    expect(payload.ok).toBe(false);
    expect(payload.code).toBe("ERR_INTERNAL");
    expect(payload.message).toBe("auth backend exploded");
    expect(typeof payload.hint).toBe("string");
    expect((payload.hint as string).trim().length).toBeGreaterThan(0);
    expect(Array.isArray(payload.nextSteps)).toBe(true);
    expect((payload.nextSteps as string[]).length).toBeGreaterThan(0);
    expect(payload).not.toHaveProperty("stack");
    expect(payload).not.toHaveProperty("details");
    expect(JSON.stringify(payload)).not.toContain("at secret");
    expect(JSON.stringify(payload)).not.toContain("/srv/auth.ts");

    // Non-Error thrown values also return 500 ERR_INTERNAL with generic message and remediation.
    const nonErrorAuth = {
      verifyToken: () => {
        throw "raw-non-error-value";
      },
    } as unknown as McpAuthAuthority;
    const nonErrorHandle = await transport.startHttp({
      host: "127.0.0.1",
      port: 0,
      auth: nonErrorAuth,
      store,
    });
    closers.push(nonErrorHandle.close);

    const nonErrorRes = await fetch(`${nonErrorHandle.url}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer whatever",
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(nonErrorRes.status).toBe(500);
    const nonErrorPayload = (await nonErrorRes.json()) as Record<string, unknown>;
    expect(nonErrorPayload.ok).toBe(false);
    expect(nonErrorPayload.code).toBe("ERR_INTERNAL");
    expect(nonErrorPayload.message).toBe("Internal server error");
    expect(typeof nonErrorPayload.hint).toBe("string");
    expect((nonErrorPayload.hint as string).trim().length).toBeGreaterThan(0);
    expect(Array.isArray(nonErrorPayload.nextSteps)).toBe(true);
    expect((nonErrorPayload.nextSteps as string[]).length).toBeGreaterThan(0);
    expect(nonErrorPayload).not.toHaveProperty("stack");
    expect(nonErrorPayload).not.toHaveProperty("details");
    expect(JSON.stringify(nonErrorPayload)).not.toContain("raw-non-error-value");
  });

  it("M0-3: McpServerTransport requires validateActiveLease function and enforces it at runtime", async () => {
    const { repoRoot, router, auth, store, engine, transport, url } = await setupEngine();

    for (const invalid of [undefined, null, "not-a-function", 42]) {
      expect(
        () =>
          new McpServerTransport(
            router,
            auth,
            store,
            invalid as unknown as ActiveLeaseValidator,
          ),
      ).toThrow(TypeError);
      expect(
        () =>
          new McpServerTransport(
            router,
            auth,
            store,
            invalid as unknown as ActiveLeaseValidator,
          ),
      ).toThrow(/validateActiveLease/);
    }

    for (const invalid of [null, "not-a-function", 42]) {
      await expect(
        transport.startHttp({
          host: "127.0.0.1",
          port: 0,
          validateActiveLease: invalid as unknown as ActiveLeaseValidator,
        }),
      ).rejects.toThrow(TypeError);
      await expect(
        transport.startHttp({
          host: "127.0.0.1",
          port: 0,
          validateActiveLease: invalid as unknown as ActiveLeaseValidator,
        }),
      ).rejects.toThrow(/validateActiveLease/);
    }

    // Existing active run with an unleased member token must be rejected on both /mcp and /artifacts.
    const run = await engine.createRun({
      runId: "run-m0-3-lease-required",
      repoRoot,
      teamName: "default-dev",
      mode: "contract",
      gate: "auto",
      captainRef: CAPTAIN_REF,
    });
    const briefRes = await router.callCaptainTool(
      "orch_run",
      {
        action: "brief",
        runId: run.runId,
        title: "M0-3 active lease enforcement",
        goal: "Verify unleased attempt rejection on active runs",
        acceptance: ["Both /mcp and /artifacts reject missing attempt lease"],
      },
      CAPTAIN_REF,
    );
    expect(briefRes.isError, briefRes.text).toBeFalsy();
    const kickoffRes = await router.callCaptainTool(
      "orch_run",
      {
        action: "kickoff",
        runId: run.runId,
        userConfirmation: "approved for M0-3 active lease test",
      },
      CAPTAIN_REF,
    );
    expect(kickoffRes.isError, kickoffRes.text).toBeFalsy();
    const activeRun = (await engine.getRun(run.runId))!;
    expect(activeRun.status).toBe("active");

    const activeToken = auth.mintToken({
      runId: run.runId,
      taskId: "t-unleased",
      attemptId: "att-missing",
      leaseEpoch: 1,
      role: "engineer-1",
      ttlMs: 60_000,
    });

    const mcpRes = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${activeToken}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(mcpRes.status).toBe(403);
    const mcpBody = (await mcpRes.json()) as Record<string, unknown>;
    expect(mcpBody.code).toBe("ERR_LEASE_REVOKED");
    expect(String(mcpBody.message)).toMatch(/att-missing/);
    expect(String(mcpBody.message)).toMatch(/not active/i);

    const artRes = await fetch(
      `${url}/artifacts/${run.runId}/att-missing?filename=probe.txt`,
      {
        method: "PUT",
        headers: { Authorization: `Bearer ${activeToken}` },
        body: Buffer.from("probe", "utf8"),
      },
    );
    expect(artRes.status).toBe(403);
    const artBody = (await artRes.json()) as Record<string, unknown>;
    expect(artBody.code).toBe("ERR_LEASE_REVOKED");
    expect(String(artBody.message)).toMatch(/att-missing/);
    expect(String(artBody.message)).toMatch(/not active/i);
  });
});
