import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FsStore,
  buildRecipePatchOps,
  issueLease,
  resolveEffectiveMaxConcurrentWriters,
} from "@baton/core";
import {
  GitExec,
  KernelVerifier,
  MergeQueue,
  WorktreeManager,
} from "@baton/isolation";
import type {
  AgentRef,
  CommandRunResult,
  ConfigPatchOp,
  HostRouteProfile,
  OrchEvent,
  TeamTopology,
  VerifyConfig,
} from "@baton/protocol";
import {
  ConfigAssistAbortError,
  HttpIpcServer,
  MockHostDriver,
  OrchestratorEngine,
  evaluateSharedSoftDispatchGate,
  executeDeliverWithGate,
  isIntegrationCommitCoveredBySmoke,
  isProtectedBranch,
  remediateCaptainError,
  routeCaptainTool,
  runConfigAssistDryRun,
} from "@baton/server";
import type { HostInfo, ProviderCatalogEntry } from "../src/driver.js";
import {
  makeMember,
  makeRouteProfile,
  makeTopology,
} from "../../core/test/fixtures.js";

const execFile = promisify(execFileCb);

const CAPTAIN_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-v12",
  agentId: "captain-v12",
};

const tempDirs: string[] = [];
const engines: OrchestratorEngine[] = [];

afterEach(async () => {
  while (engines.length > 0) {
    await engines.pop()!.stop().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const res = await execFile("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
  return res.stdout.trim();
}

async function createTempRepo(opts?: {
  verifyYaml?: string;
  integrationBranch?: string;
  extraCommitOnIntegration?: boolean;
}): Promise<{
  repoRoot: string;
  baseCommit: string;
  integrationCommit: string;
}> {
  const repoRoot = await makeTempDir("baton-v12-repo-");
  await runGit(repoRoot, ["init", "-b", "main"]);
  await runGit(repoRoot, ["config", "user.name", "Test"]);
  await runGit(repoRoot, ["config", "user.email", "test@baton.local"]);
  await runGit(repoRoot, ["config", "commit.gpgsign", "false"]);
  await fs.writeFile(path.join(repoRoot, "README.md"), "# v1.2 test\n", "utf8");
  if (opts?.verifyYaml !== undefined) {
    const cfgDir = path.join(repoRoot, ".baton");
    await fs.mkdir(cfgDir, { recursive: true });
    await fs.writeFile(path.join(cfgDir, "verify.yaml"), opts.verifyYaml, "utf8");
  }
  await runGit(repoRoot, ["add", "-A"]);
  await runGit(repoRoot, ["commit", "-m", "init"]);
  const baseCommit = await runGit(repoRoot, ["rev-parse", "HEAD"]);

  let integrationCommit = baseCommit;
  if (opts?.integrationBranch) {
    await runGit(repoRoot, ["checkout", "-b", opts.integrationBranch]);
    if (opts.extraCommitOnIntegration) {
      await fs.writeFile(path.join(repoRoot, "feature.txt"), "hello\n", "utf8");
      await runGit(repoRoot, ["add", "feature.txt"]);
      await runGit(repoRoot, ["commit", "-m", "feat: add feature"]);
      integrationCommit = await runGit(repoRoot, ["rev-parse", "HEAD"]);
    }
    await runGit(repoRoot, ["checkout", "main"]);
  }

  return { repoRoot, baseCommit, integrationCommit };
}

function makeEngine(
  repoRoot: string,
  opts?: {
    profile?: HostRouteProfile;
    topology?: TeamTopology;
    stateDir?: string;
    driver?: MockHostDriver;
  },
): {
  engine: OrchestratorEngine;
  store: FsStore;
  driver: MockHostDriver;
  profile: HostRouteProfile;
  topology: TeamTopology;
} {
  const topology = opts?.topology ?? makeTopology();
  const profile = opts?.profile ?? makeRouteProfile();
  const driver = opts?.driver ?? new MockHostDriver();
  const git = new GitExec();
  const worktrees = new WorktreeManager(git, repoRoot);
  const verifier = new KernelVerifier(git);
  const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
  const stateDir = opts?.stateDir ?? path.join(os.tmpdir(), `baton-v12-store-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  tempDirs.push(stateDir);
  const store = new FsStore(stateDir);
  const engine = new OrchestratorEngine({
    store,
    driver,
    worktrees,
    mergeQueue,
    verifier,
    loadTeams: async () => ({ [topology.name]: topology }),
    loadRoutes: async () => profile,
    now: () => 1_735_300_000_000,
    bootId: "boot-v12",
  });
  engines.push(engine);
  return { engine, store, driver, profile, topology };
}

function okCmd(command = "echo ok"): CommandRunResult {
  return {
    command,
    exitCode: 0,
    timedOut: false,
    durationMs: 10,
    stdoutTail: "ok\n",
    stderrTail: "",
  };
}

function failCmd(command: string, stderr = "boom"): CommandRunResult {
  return {
    command,
    exitCode: 1,
    timedOut: false,
    durationMs: 10,
    stdoutTail: "",
    stderrTail: stderr,
  };
}

function parseToolPayload(res: {
  ok?: boolean;
  isError?: boolean;
  data?: unknown;
  error?: unknown;
}): Record<string, unknown> {
  if (res.data && typeof res.data === "object") {
    return res.data as Record<string, unknown>;
  }
  return { error: res.error };
}

const VALID_VERIFY_YAML = [
  "version: 1",
  "slots:",
  "  typecheck:",
  "    - pnpm typecheck",
  "  lint:",
  "    - pnpm lint",
  "  unit:",
  "    fast:",
  "      - pnpm test:fast",
  "    full:",
  "      - pnpm test:full",
  "  e2e:",
  "    full: []",
  "protectedBranches:",
  "  - main",
  "  - release/*",
].join("\n");

describe("Baton v1.2 Stage 2B — @baton/server", () => {
  describe("tool-router-captain verifyCommandsProvided probe & L3 gate", () => {
    it("auto-fills verifyCommands in L3 when omitted and .baton/verify.yaml exists", async () => {
      const { repoRoot } = await createTempRepo({ verifyYaml: VALID_VERIFY_YAML });
      const { engine, store, topology } = makeEngine(repoRoot);
      const run = await engine.createRun({
        repoRoot,
        baseBranch: "main",
        teamName: topology.name,
        mode: "contract",
        gate: "risk-gate",
        mergeStrategy: "merge",
        language: "zh",
        captainRef: CAPTAIN_REF,
      });

      const res = await routeCaptainTool(
        engine,
        "orch_tasks",
        {
          action: "add",
          runId: run.runId,
          tasks: [
            {
              id: "t-auto",
              grade: "contract",
              kind: "implementation",
              title: "Auto verify task",
              objective: "Implement feature",
              role: "engineer-1",
              inScope: ["src/a.ts"],
              acceptance: ["passes"],
              // verifyCommands intentionally omitted!
            },
          ],
        },
        CAPTAIN_REF,
      );

      expect(res.isError).toBeFalsy();
      const snap = await store.loadSnapshot(run.runId);
      expect(snap?.tasks["t-auto"]?.verifyCommands).toEqual([
        "pnpm typecheck",
        "pnpm lint",
        "pnpm test:fast",
      ]);
    });

    it("rejects explicit empty verifyCommands: [] in L3 when verify config exists (safeParse pre-probe)", async () => {
      const { repoRoot } = await createTempRepo({ verifyYaml: VALID_VERIFY_YAML });
      const { engine, topology } = makeEngine(repoRoot);
      const run = await engine.createRun({
        repoRoot,
        baseBranch: "main",
        teamName: topology.name,
        mode: "contract",
        gate: "risk-gate",
        mergeStrategy: "merge",
        language: "zh",
        captainRef: CAPTAIN_REF,
      });

      const res = await routeCaptainTool(
        engine,
        "orch_tasks",
        {
          action: "add",
          runId: run.runId,
          tasks: [
            {
              id: "t-empty",
              grade: "contract",
              kind: "implementation",
              title: "Explicit empty verify",
              objective: "Try bypassing gate",
              role: "engineer-1",
              inScope: ["src/a.ts"],
              acceptance: ["passes"],
              verifyCommands: [],
            },
          ],
        },
        CAPTAIN_REF,
      );

      expect(res.isError).toBe(true);
      const payload = parseToolPayload(res);
      expect(payload.code).toBe("ERR_CONTRACT_VIOLATION");
      expect(String(payload.hint ?? "")).toMatch(/verifyCommands/i);
    });

    it("allows explicit verifyCommands: [] in bare temp repo without verify config or probeable manifests", async () => {
      const { repoRoot } = await createTempRepo();
      const { engine, store, topology } = makeEngine(repoRoot);
      const run = await engine.createRun({
        repoRoot,
        baseBranch: "main",
        teamName: topology.name,
        mode: "contract",
        gate: "risk-gate",
        mergeStrategy: "merge",
        language: "zh",
        captainRef: CAPTAIN_REF,
      });

      const res = await routeCaptainTool(
        engine,
        "orch_tasks",
        {
          action: "add",
          runId: run.runId,
          tasks: [
            {
              id: "t-bare",
              grade: "contract",
              kind: "implementation",
              title: "Bare repo task",
              objective: "Legacy compat",
              role: "engineer-1",
              inScope: ["src/a.ts"],
              acceptance: ["passes"],
              verifyCommands: [],
            },
          ],
        },
        CAPTAIN_REF,
      );

      expect(res.isError).toBeFalsy();
      const snap = await store.loadSnapshot(run.runId);
      expect(snap?.tasks["t-bare"]?.verifyCommands).toEqual([]);
    });

    it("blocks bypassing verifyCommands via orch_tasks(amend) in L3 when verify config exists", async () => {
      const { repoRoot } = await createTempRepo({ verifyYaml: VALID_VERIFY_YAML });
      const { engine, topology } = makeEngine(repoRoot);
      const run = await engine.createRun({
        repoRoot,
        baseBranch: "main",
        teamName: topology.name,
        mode: "contract",
        gate: "risk-gate",
        mergeStrategy: "merge",
        language: "zh",
        captainRef: CAPTAIN_REF,
      });

      const addRes = await routeCaptainTool(
        engine,
        "orch_tasks",
        {
          action: "add",
          runId: run.runId,
          tasks: [
            {
              id: "t-amend",
              grade: "contract",
              kind: "implementation",
              title: "Amend guard task",
              objective: "Has verify commands",
              role: "engineer-1",
              inScope: ["src/a.ts"],
              acceptance: ["passes"],
            },
          ],
        },
        CAPTAIN_REF,
      );
      expect(addRes.isError).toBeFalsy();

      const amendRes = await routeCaptainTool(
        engine,
        "orch_tasks",
        {
          action: "amend",
          runId: run.runId,
          taskId: "t-amend",
          verifyCommands: [],
        },
        CAPTAIN_REF,
      );
      expect(amendRes.isError).toBe(true);
      const payload = parseToolPayload(amendRes);
      expect(payload.code).toBe("ERR_CONTRACT_VIOLATION");
    });

    it("allows docs-only task with omitted verifyCommands and emits warning on invalid verify.yaml", async () => {
      const { repoRoot } = await createTempRepo({ verifyYaml: "version: 999\nbroken: [unclosed" });
      const { engine, topology } = makeEngine(repoRoot);
      const run = await engine.createRun({
        repoRoot,
        baseBranch: "main",
        teamName: topology.name,
        mode: "contract",
        gate: "risk-gate",
        mergeStrategy: "merge",
        language: "zh",
        captainRef: CAPTAIN_REF,
      });

      const res = await routeCaptainTool(
        engine,
        "orch_tasks",
        {
          action: "add",
          runId: run.runId,
          tasks: [
            {
              id: "t-docs",
              grade: "contract",
              kind: "implementation",
              title: "Docs update",
              objective: "Update README",
              role: "engineer-1",
              inScope: ["docs/guide.md"],
              acceptance: ["clear docs"],
            },
          ],
        },
        CAPTAIN_REF,
      );
      expect(res.isError).toBeFalsy();
      const payload = parseToolPayload(res);
      const warnings = payload.warnings as string[];
      expect(warnings.some((w) => /invalid/i.test(w))).toBe(true);
    });
  });

  describe("merge-deliver.ts — executeDeliverWithGate", () => {
    it("matches protected branch globs accurately", () => {
      expect(isProtectedBranch("main")).toBe(true);
      expect(isProtectedBranch("master")).toBe(true);
      expect(isProtectedBranch("release/1.2")).toBe(true);
      expect(isProtectedBranch("hotfix/urgent")).toBe(true);
      expect(isProtectedBranch("feature/foo")).toBe(false);
    });

    it("skips full verify on unprotected branch and records audit fields", async () => {
      const { repoRoot, baseCommit } = await createTempRepo({
        verifyYaml: VALID_VERIFY_YAML,
        integrationBranch: "orch/run-unprot/main",
        extraCommitOnIntegration: true,
      });
      await runGit(repoRoot, ["branch", "feature/sandbox", baseCommit]);
      const { engine, store, topology } = makeEngine(repoRoot);
      const run = await engine.createRun({
        repoRoot,
        baseBranch: "main",
        teamName: topology.name,
        mode: "contract",
        gate: "risk-gate",
        mergeStrategy: "merge",
        language: "zh",
        captainRef: CAPTAIN_REF,
      });
      const snap = await store.loadSnapshot(run.runId);
      await store.saveSnapshotAtomic({
        ...snap!,
        status: "active",
        integrationBranch: "orch/run-unprot/main",
      });

      const runCmd = vi.fn(async (_cwd: string, cmd: string) => okCmd(cmd));
      const delivered = await executeDeliverWithGate({
        engine,
        runId: run.runId,
        targetBranch: "feature/sandbox",
        runCommand: runCmd,
      });

      expect(delivered.ok).toBe(true);
      if (!delivered.ok) return;
      expect(delivered.skippedFullVerify).toBe(true);
      expect(delivered.skipReason).toBe("unprotected_branch");
      expect(runCmd).not.toHaveBeenCalled();

      const events = await store.readWalEvents(run.runId);
      const evt = events.find((e) => e.type === "merge.delivered");
      expect(evt).toMatchObject({
        type: "merge.delivered",
        targetBranch: "feature/sandbox",
        skippedFullVerify: true,
        skipReason: "unprotected_branch",
      });
    });

    it("rejects skipFullVerify=true without skipReason on protected branch", async () => {
      const { repoRoot } = await createTempRepo({
        verifyYaml: VALID_VERIFY_YAML,
        integrationBranch: "orch/run-skip/main",
        extraCommitOnIntegration: true,
      });
      const { engine, store, topology } = makeEngine(repoRoot);
      const run = await engine.createRun({
        repoRoot,
        baseBranch: "main",
        teamName: topology.name,
        mode: "contract",
        gate: "risk-gate",
        mergeStrategy: "merge",
        language: "zh",
        captainRef: CAPTAIN_REF,
      });
      const snap = await store.loadSnapshot(run.runId);
      await store.saveSnapshotAtomic({
        ...snap!,
        status: "active",
        integrationBranch: "orch/run-skip/main",
      });

      const delivered = await executeDeliverWithGate({
        engine,
        runId: run.runId,
        targetBranch: "main",
        skipFullVerify: true,
        skipReason: "   ",
      });
      expect(delivered.ok).toBe(false);
      if (delivered.ok) return;
      expect(delivered.code).toBe("ERR_CONTRACT_VIOLATION");
    });

    it("runs full verify in temp detached worktree, cleans it up, and delivers on success", async () => {
      const { repoRoot, integrationCommit } = await createTempRepo({
        verifyYaml: VALID_VERIFY_YAML,
        integrationBranch: "orch/run-pass/main",
        extraCommitOnIntegration: true,
      });
      const { engine, store, topology } = makeEngine(repoRoot);
      const run = await engine.createRun({
        repoRoot,
        baseBranch: "main",
        teamName: topology.name,
        mode: "contract",
        gate: "risk-gate",
        mergeStrategy: "merge",
        language: "zh",
        captainRef: CAPTAIN_REF,
      });
      const snap = await store.loadSnapshot(run.runId);
      await store.saveSnapshotAtomic({
        ...snap!,
        status: "active",
        integrationBranch: "orch/run-pass/main",
      });

      const seenCwds: string[] = [];
      const seenCmds: string[] = [];
      const delivered = await executeDeliverWithGate({
        engine,
        runId: run.runId,
        targetBranch: "main",
        runCommand: async (cwd, cmd) => {
          seenCwds.push(cwd);
          seenCmds.push(cmd);
          return okCmd(cmd);
        },
      });

      expect(delivered.ok).toBe(true);
      if (!delivered.ok) return;
      expect(delivered.skippedFullVerify).toBe(false);
      expect(delivered.verificationSummary).toContain(integrationCommit.slice(0, 12));
      expect(seenCmds).toEqual(["pnpm typecheck", "pnpm lint", "pnpm test:full"]);
      expect(seenCwds.every((cwd) => cwd !== repoRoot)).toBe(true);

      // Detached temp worktree must be cleaned up.
      const wtList = await runGit(repoRoot, ["worktree", "list"]);
      expect(wtList).not.toContain("baton-deliver-verify-");
    });

    it("blocks delivery with ERR_VERIFY_FAILED + failedSlot and still cleans up temp worktree", async () => {
      const { repoRoot, baseCommit } = await createTempRepo({
        verifyYaml: VALID_VERIFY_YAML,
        integrationBranch: "orch/run-fail/main",
        extraCommitOnIntegration: true,
      });
      const { engine, store, topology } = makeEngine(repoRoot);
      const run = await engine.createRun({
        repoRoot,
        baseBranch: "main",
        teamName: topology.name,
        mode: "contract",
        gate: "risk-gate",
        mergeStrategy: "merge",
        language: "zh",
        captainRef: CAPTAIN_REF,
      });
      const snap = await store.loadSnapshot(run.runId);
      await store.saveSnapshotAtomic({
        ...snap!,
        status: "active",
        integrationBranch: "orch/run-fail/main",
      });

      const delivered = await executeDeliverWithGate({
        engine,
        runId: run.runId,
        targetBranch: "main",
        runCommand: async (_cwd, cmd) =>
          cmd === "pnpm lint" ? failCmd(cmd, "lint error!") : okCmd(cmd),
      });

      expect(delivered.ok).toBe(false);
      if (delivered.ok) return;
      expect(delivered.code).toBe("ERR_VERIFY_FAILED");
      expect(delivered.failedSlot).toBe("lint");
      expect(delivered.summary).toContain("lint");

      // Target branch must remain untouched.
      const mainHead = await runGit(repoRoot, ["rev-parse", "refs/heads/main"]);
      expect(mainHead).toBe(baseCommit);

      // Temp worktree must still be cleaned up.
      const wtList = await runGit(repoRoot, ["worktree", "list"]);
      expect(wtList).not.toContain("baton-deliver-verify-");
    });

    it("enforces exact smoke coverage skip rule (commit match + normalized command coverage)", () => {
      const events: OrchEvent[] = [
        {
          seq: 5,
          runId: "r1",
          at: 100,
          type: "merge.succeeded",
          entryId: "mq-1",
          taskId: "t1",
          integrationCommit: "abc123",
        },
      ];
      const baseState = {
        mergeQueue: [
          {
            id: "mq-1",
            taskId: "t1",
            attemptId: "att-1",
            branchName: "b1",
            resultTreeHash: "tree1",
            status: "merged" as const,
            conflictFiles: [],
            enqueuedAt: 10,
            updatedAt: 100,
          },
        ],
        integrationSmokeCommands: ["pnpm  typecheck", "pnpm test:full"],
      };

      expect(
        isIntegrationCommitCoveredBySmoke(baseState, events, "abc123", [
          "pnpm typecheck",
          "pnpm test:full",
        ]),
      ).toBe(true);
      expect(
        isIntegrationCommitCoveredBySmoke(baseState, events, "different-commit", [
          "pnpm typecheck",
        ]),
      ).toBe(false);
      expect(
        isIntegrationCommitCoveredBySmoke(baseState, events, "abc123", [
          "pnpm typecheck",
          "pnpm lint",
        ]),
      ).toBe(false);
    });

    it("rejects delivery with ERR_INTEGRATION_COMMIT_DRIFT when integration branch advances during verify", async () => {
      const { repoRoot, baseCommit } = await createTempRepo({
        verifyYaml: VALID_VERIFY_YAML,
        integrationBranch: "orch/run-cas/main",
        extraCommitOnIntegration: true,
      });
      const { engine, store, topology } = makeEngine(repoRoot);
      const run = await engine.createRun({
        repoRoot,
        baseBranch: "main",
        teamName: topology.name,
        mode: "contract",
        gate: "risk-gate",
        mergeStrategy: "merge",
        language: "zh",
        captainRef: CAPTAIN_REF,
      });
      const snap = await store.loadSnapshot(run.runId);
      await store.saveSnapshotAtomic({
        ...snap!,
        status: "active",
        integrationBranch: "orch/run-cas/main",
      });

      let drifted = false;
      const delivered = await executeDeliverWithGate({
        engine,
        runId: run.runId,
        targetBranch: "main",
        runCommand: async (_cwd, cmd) => {
          if (!drifted) {
            drifted = true;
            // Simulate concurrent integration branch advancement outside the lock.
            const driftWt = await makeTempDir("baton-drift-");
            await runGit(repoRoot, ["worktree", "add", driftWt, "orch/run-cas/main"]);
            await fs.writeFile(path.join(driftWt, "drift.txt"), "race\n", "utf8");
            await runGit(driftWt, ["add", "drift.txt"]);
            await runGit(driftWt, ["commit", "-m", "concurrent advance"]);
            await runGit(repoRoot, ["worktree", "remove", "--force", driftWt]);
          }
          return okCmd(cmd);
        },
      });

      expect(delivered.ok).toBe(false);
      if (delivered.ok) return;
      expect(delivered.code).toBe("ERR_INVALID_STATE");
      expect(delivered.details?.reason).toBe("ERR_INTEGRATION_COMMIT_DRIFT");

      const mainHead = await runGit(repoRoot, ["rev-parse", "refs/heads/main"]);
      expect(mainHead).toBe(baseCommit);
    });

    it("routes POST /runs/<runId>/merge { action: 'deliver' } through executeDeliverWithGate", async () => {
      const { repoRoot } = await createTempRepo({
        verifyYaml: VALID_VERIFY_YAML,
        integrationBranch: "orch/run-http/main",
        extraCommitOnIntegration: true,
      });
      const { engine, store, topology } = makeEngine(repoRoot);
      const run = await engine.createRun({
        repoRoot,
        baseBranch: "main",
        teamName: topology.name,
        mode: "contract",
        gate: "risk-gate",
        mergeStrategy: "merge",
        language: "zh",
        captainRef: CAPTAIN_REF,
      });
      const snap = await store.loadSnapshot(run.runId);
      await store.saveSnapshotAtomic({
        ...snap!,
        status: "active",
        integrationBranch: "orch/run-http/main",
      });

      const server = new HttpIpcServer(engine);
      const addr = await server.start({ host: "127.0.0.1", port: 0, ipcToken: "secret-v12" });
      try {
        const res = await fetch(
          `${addr.url}/runs/${encodeURIComponent(run.runId)}/merge`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: "Bearer secret-v12",
            },
            body: JSON.stringify({
              action: "deliver",
              skipFullVerify: true,
            }),
          },
        );
        expect(res.status).toBe(400);
        const body = (await res.json()) as { ok: boolean; code: string };
        expect(body.ok).toBe(false);
        expect(body.code).toBe("ERR_CONTRACT_VIOLATION");
      } finally {
        await addr.close();
      }
    });

    it("routes orch_merge(deliver) through executeDeliverWithGate", async () => {
      const { repoRoot } = await createTempRepo({
        verifyYaml: VALID_VERIFY_YAML,
        integrationBranch: "orch/run-cap-del/main",
        extraCommitOnIntegration: true,
      });
      const { engine, store, topology } = makeEngine(repoRoot);
      const run = await engine.createRun({
        repoRoot,
        baseBranch: "main",
        teamName: topology.name,
        mode: "contract",
        gate: "risk-gate",
        mergeStrategy: "merge",
        language: "zh",
        captainRef: CAPTAIN_REF,
      });
      const snap = await store.loadSnapshot(run.runId);
      await store.saveSnapshotAtomic({
        ...snap!,
        status: "active",
        integrationBranch: "orch/run-cap-del/main",
      });

      const res = await routeCaptainTool(
        engine,
        "orch_merge",
        {
          action: "deliver",
          runId: run.runId,
          targetBranch: "main",
          skipFullVerify: true,
        },
        CAPTAIN_REF,
      );
      expect(res.isError).toBe(true);
      expect(parseToolPayload(res).code).toBe("ERR_CONTRACT_VIOLATION");
    });
  });

  describe("RunOverlay consumer points (zero disk mutation)", () => {
    it("rejects unknown tier / toolPolicy override / host guardrail violations in orch_run(create)", async () => {
      const { repoRoot } = await createTempRepo();
      const baseProfile = makeRouteProfile({
        hosts: {
          exusiai: { role: "worker-only", allowedTiers: ["cua"] },
        },
      });
      const { engine, topology } = makeEngine(repoRoot, { profile: baseProfile });
      const originalSnapshot = structuredClone(baseProfile);

      const unknownTierRes = await routeCaptainTool(
        engine,
        "orch_run",
        {
          action: "create",
          repoRoot,
          teamName: topology.name,
          mode: "contract",
          runOverlay: {
            tiers: { "nonexistent-tier": { host: "local" } },
          },
        },
        CAPTAIN_REF,
      );
      expect(unknownTierRes.isError).toBe(true);
      expect(
        (parseToolPayload(unknownTierRes).details as { reason?: string } | undefined)?.reason,
      ).toBe("ERR_UNKNOWN_TIER");

      const toolPolicyRes = await routeCaptainTool(
        engine,
        "orch_run",
        {
          action: "create",
          repoRoot,
          teamName: topology.name,
          mode: "contract",
          runOverlay: {
            tiers: { dev: { toolPolicy: "read-only" } },
          },
        },
        CAPTAIN_REF,
      );
      expect(toolPolicyRes.isError).toBe(true);
      expect(
        (parseToolPayload(toolPolicyRes).details as { reason?: string } | undefined)?.reason,
      ).toBe("ERR_TOOL_POLICY_OVERRIDE_FORBIDDEN");

      const hostGuardRes = await routeCaptainTool(
        engine,
        "orch_run",
        {
          action: "create",
          repoRoot,
          teamName: topology.name,
          mode: "contract",
          runOverlay: {
            tiers: { dev: { host: "exusiai" } },
          },
        },
        CAPTAIN_REF,
      );
      expect(hostGuardRes.isError).toBe(true);
      expect(
        (parseToolPayload(hostGuardRes).details as { reason?: string } | undefined)?.reason,
      ).toBe("ERR_HOST_TIER_DISALLOWED");

      // Base profile must never be mutated.
      expect(baseProfile).toEqual(originalSnapshot);
    });

    it("stores valid runOverlay on RunState and resolves effective routes without mutating base", async () => {
      const { repoRoot } = await createTempRepo();
      const baseProfile = makeRouteProfile();
      const { engine, store, topology } = makeEngine(repoRoot, { profile: baseProfile });
      const res = await routeCaptainTool(
        engine,
        "orch_run",
        {
          action: "create",
          repoRoot,
          teamName: topology.name,
          mode: "contract",
          runOverlay: {
            tiers: { dev: { maxConcurrency: 1 } },
            maxConcurrentWriters: 1,
            reviewQuorum: 2,
            stallTriage: { tier: "reviewer", enabled: false },
          },
        },
        CAPTAIN_REF,
      );
      expect(res.isError).toBeFalsy();
      const payload = parseToolPayload(res);
      const runId = String(payload.runId);
      const snap = await store.loadSnapshot(runId);
      expect(snap?.runOverlay?.maxConcurrentWriters).toBe(1);
      expect(snap?.runOverlay?.reviewQuorum).toBe(2);
      expect(resolveEffectiveMaxConcurrentWriters(snap!)).toBe(1);

      const effective = await engine.resolveEffectiveRoutes(snap);
      expect(effective.tiers.dev?.maxConcurrency).toBe(1);
      expect(effective.stallTriage?.enabled).toBe(false);
      // Base profile untouched.
      expect(baseProfile.tiers.dev?.maxConcurrency).toBe(3);
      expect(baseProfile.stallTriage).toBeUndefined();
    });

    it("honors runOverlay.stallTriage in StallTriageRunner.triggerPhase1Annotation", async () => {
      const { repoRoot } = await createTempRepo();
      const baseProfile = makeRouteProfile({
        stallTriage: {
          enabled: true,
          tier: "reviewer",
          maxReasoningEffort: "low",
          timeoutMs: 5000,
          phase2AutoGraceEnabled: false,
          l2AttachWindowMs: 0,
        },
      });
      const { engine, store, topology } = makeEngine(repoRoot, { profile: baseProfile });
      const run = await engine.createRun({
        repoRoot,
        baseBranch: "main",
        teamName: topology.name,
        mode: "contract",
        gate: "risk-gate",
        mergeStrategy: "merge",
        language: "zh",
        captainRef: CAPTAIN_REF,
        runOverlay: { stallTriage: { enabled: false } },
      });
      await routeCaptainTool(
        engine,
        "orch_tasks",
        {
          action: "add",
          runId: run.runId,
          tasks: [
            {
              id: "t-st",
              grade: "contract",
              kind: "implementation",
              title: "Stall task",
              objective: "Test overlay",
              role: "engineer-1",
              inScope: ["src/a.ts"],
              acceptance: ["ok"],
            },
          ],
        },
        CAPTAIN_REF,
      );
      let state = (await store.loadSnapshot(run.runId))!;
      state = {
        ...state,
        status: "active",
        members: {
          "engineer-1": makeMember("engineer-1", {
            hostId: "local",
            workspaceId: "ws-v12",
            agentId: "eng-st",
          }),
        },
      };
      const leased = issueLease(
        state,
        {
          taskId: "t-st",
          role: "engineer-1",
          agentRef: { hostId: "local", workspaceId: "ws-v12", agentId: "eng-st" },
          baseCommit: null,
          worktreePath: repoRoot,
          branchName: "orch/t-st",
        },
        1_735_300_000_000,
      );
      expect(leased.ok).toBe(true);
      if (!leased.ok) return;
      await store.saveSnapshotAtomic(leased.value.state);

      const card = await engine.stallTriage.triggerPhase1Annotation({
        runId: run.runId,
        task: leased.value.state.tasks["t-st"]!,
        lease: leased.value.lease,
        dirtyBytes: 0,
        now: 1_735_300_000_000,
      });
      expect(card).toBeNull();
      expect(baseProfile.stallTriage?.enabled).toBe(true);
    });

    it("caps concurrent worktree writers in L3 when runOverlay.maxConcurrentWriters=1", async () => {
      const { repoRoot } = await createTempRepo();
      const { engine, store, topology } = makeEngine(repoRoot);
      const run = await engine.createRun({
        repoRoot,
        baseBranch: "main",
        teamName: topology.name,
        mode: "contract",
        gate: "risk-gate",
        mergeStrategy: "merge",
        language: "zh",
        captainRef: CAPTAIN_REF,
        runOverlay: { maxConcurrentWriters: 1 },
      });
      await routeCaptainTool(
        engine,
        "orch_tasks",
        {
          action: "add",
          runId: run.runId,
          tasks: [
            {
              id: "wt-1",
              grade: "contract",
              kind: "implementation",
              title: "WT 1",
              objective: "Write file a",
              role: "engineer-1",
              isolation: "worktree",
              inScope: ["src/a.ts"],
              acceptance: ["ok"],
            },
            {
              id: "wt-2",
              grade: "contract",
              kind: "implementation",
              title: "WT 2",
              objective: "Write file b",
              role: "engineer-2",
              isolation: "worktree",
              inScope: ["src/b.ts"],
              acceptance: ["ok"],
            },
          ],
        },
        CAPTAIN_REF,
      );

      let state = (await store.loadSnapshot(run.runId))!;
      state = {
        ...state,
        status: "active",
        members: {
          "engineer-1": makeMember("engineer-1", {
            hostId: "local",
            workspaceId: "ws-v12",
            agentId: "eng-1",
          }),
        },
      };
      const leased = issueLease(
        state,
        {
          taskId: "wt-1",
          role: "engineer-1",
          agentRef: { hostId: "local", workspaceId: "ws-v12", agentId: "eng-1" },
          baseCommit: null,
          worktreePath: "/tmp/wt-1",
          branchName: "orch/wt-1",
        },
        1_735_300_000_000,
      );
      expect(leased.ok).toBe(true);
      if (!leased.ok) return;
      state = leased.value.state;

      const gate = evaluateSharedSoftDispatchGate(
        state,
        state.tasks["wt-2"]!,
        resolveEffectiveMaxConcurrentWriters(state),
      );
      expect(gate.allowed).toBe(false);
      if (!gate.allowed) {
        expect(gate.reason).toBe("max_concurrent_writers");
      }
    });

    it("provides targeted remediation hints for new v1.2 errors", () => {
      expect(
        remediateCaptainError(null, "orch_run", "create", {
          code: "ERR_CONTRACT_VIOLATION",
          message: "unknown tier",
          details: { reason: "ERR_UNKNOWN_TIER", tier: "ghost" },
        }).hint,
      ).toContain("ghost");
      expect(
        remediateCaptainError(null, "orch_run", "create", {
          code: "ERR_CONTRACT_VIOLATION",
          message: "toolPolicy forbidden",
          details: { reason: "ERR_TOOL_POLICY_OVERRIDE_FORBIDDEN" },
        }).hint,
      ).toContain("toolPolicy");
      expect(
        remediateCaptainError(null, "orch_merge", "deliver", {
          code: "ERR_INVALID_STATE",
          message: "drifted",
          details: { reason: "ERR_INTEGRATION_COMMIT_DRIFT" },
        }).hint,
      ).toMatch(/retry/i);
      expect(
        remediateCaptainError(null, "orch_merge", "deliver", {
          code: "ERR_VERIFY_FAILED",
          message: "failed",
          details: { failedSlot: "unit" },
        }).hint,
      ).toContain("unit");
    });
  });

  describe("config-assist-validator.ts — runConfigAssistDryRun (pure DI)", () => {
    const onlineHosts: HostInfo[] = [
      { hostId: "local", label: "Local", online: true, os: "linux" },
      { hostId: "offline-box", label: "Offline", online: false, os: "linux" },
    ];

    const providerCatalog: ProviderCatalogEntry[] = [
      {
        hostId: "local",
        provider: "openai",
        ready: true,
        models: [{ id: "gpt-5", label: "GPT-5" }],
        capabilities: {
          supportsReasoningEffort: true,
          supportsToolPolicies: true,
          supportsMcpServers: true,
          supportsAppendSystemPrompt: true,
          supportsReadOnlySandbox: true,
        },
      },
      {
        hostId: "local",
        provider: "no-sandbox",
        ready: true,
        models: [{ id: "m1", label: "M1" }],
        capabilities: {
          supportsReasoningEffort: false,
          supportsToolPolicies: true,
          supportsMcpServers: true,
          supportsAppendSystemPrompt: true,
          supportsReadOnlySandbox: false,
        },
      },
      {
        hostId: "local",
        provider: "unknown-sandbox",
        ready: true,
        models: [{ id: "m2", label: "M2" }],
        capabilities: {
          supportsReasoningEffort: false,
          supportsToolPolicies: true,
          supportsMcpServers: true,
          supportsAppendSystemPrompt: true,
        },
      },
    ];

    it("validates valid patch ops in memory without mutating baseTeams or baseProfile", async () => {
      const baseTeams = [makeTopology()];
      const baseProfile = makeRouteProfile();
      const teamsBefore = structuredClone(baseTeams);
      const profileBefore = structuredClone(baseProfile);

      const res = await runConfigAssistDryRun({
        baseTeams,
        baseProfile,
        providers: providerCatalog,
        hosts: onlineHosts,
        allowRetry: false,
        generatePatchOps: async () => [
          {
            op: "update_tier_field",
            tierId: "dev",
            field: "primary.provider",
            value: "openai",
          },
          {
            op: "update_tier_field",
            tierId: "dev",
            field: "primary.model",
            value: "gpt-5",
          },
        ],
      });

      expect(res.validation.ok).toBe(true);
      expect(res.validation.attempts).toBe(1);
      expect(res.diffSummary.length).toBeGreaterThan(0);
      expect(res.candidateProfile?.tiers.dev?.primary.model).toBe("gpt-5");
      expect(baseTeams).toEqual(teamsBefore);
      expect(baseProfile).toEqual(profileBefore);
    });

    it("preserves authoritative supportsReadOnlySandbox=false rejection for stallTriage", async () => {
      const res = await runConfigAssistDryRun({
        baseTeams: [makeTopology()],
        baseProfile: makeRouteProfile(),
        providers: providerCatalog,
        hosts: onlineHosts,
        allowRetry: false,
        generatePatchOps: async () => [
          {
            op: "update_tier_field",
            tierId: "reviewer",
            field: "primary.provider",
            value: "no-sandbox",
          },
          {
            op: "update_tier_field",
            tierId: "reviewer",
            field: "primary.model",
            value: "m1",
          },
          {
            op: "set_stall_triage",
            patch: { enabled: true, tier: "reviewer" },
          },
        ],
      });

      expect(res.validation.ok).toBe(false);
      expect(res.validation.errors.some((e) => e.includes("supportsReadOnlySandbox=false"))).toBe(true);
    });

    it("does not falsely reject supportsReadOnlySandbox=undefined", async () => {
      const res = await runConfigAssistDryRun({
        baseTeams: [makeTopology()],
        baseProfile: makeRouteProfile(),
        providers: providerCatalog,
        hosts: onlineHosts,
        allowRetry: false,
        generatePatchOps: async () => [
          {
            op: "update_tier_field",
            tierId: "reviewer",
            field: "primary.provider",
            value: "unknown-sandbox",
          },
          {
            op: "update_tier_field",
            tierId: "reviewer",
            field: "primary.model",
            value: "m2",
          },
          {
            op: "set_stall_triage",
            patch: { enabled: true, tier: "reviewer" },
          },
        ],
      });

      expect(res.validation.ok).toBe(true);
    });

    it("rejects HIGH_COST_TIER_BLOCKLIST tiers for stallTriage", async () => {
      const res = await runConfigAssistDryRun({
        baseTeams: [makeTopology()],
        baseProfile: makeRouteProfile(),
        providers: providerCatalog,
        hosts: onlineHosts,
        allowRetry: false,
        generatePatchOps: async () => [
          {
            op: "set_stall_triage",
            patch: { enabled: true, tier: "architect-brain" },
          },
        ],
      });

      expect(res.validation.ok).toBe(false);
      expect(res.validation.errors.some((e) => e.includes("HIGH_COST_TIER_BLOCKLIST"))).toBe(true);
    });

    it("performs exactly 1 self-healing retry with previousErrors when allowRetry=true", async () => {
      const seenPreviousErrors: Array<readonly string[] | undefined> = [];
      const res = await runConfigAssistDryRun({
        baseTeams: [makeTopology()],
        baseProfile: makeRouteProfile(),
        providers: providerCatalog,
        hosts: onlineHosts,
        allowRetry: true,
        generatePatchOps: async ({ attempt, previousErrors }): Promise<ConfigPatchOp[]> => {
          seenPreviousErrors.push(previousErrors);
          if (attempt === 0) {
            return [
              {
                op: "update_tier_field",
                tierId: "dev",
                field: "primary.provider",
                value: "openai",
              },
              {
                op: "update_tier_field",
                tierId: "dev",
                field: "primary.model",
                value: "missing-model",
              },
            ];
          }
          return [
            {
              op: "update_tier_field",
              tierId: "dev",
              field: "primary.provider",
              value: "openai",
            },
            {
              op: "update_tier_field",
              tierId: "dev",
              field: "primary.model",
              value: "gpt-5",
            },
          ];
        },
      });

      expect(res.validation.ok).toBe(true);
      expect(res.validation.attempts).toBe(2);
      expect(seenPreviousErrors[0]).toBeUndefined();
      expect(seenPreviousErrors[1]?.some((e) => e.includes("missing-model"))).toBe(true);
    });

    it("stops after 1 attempt when allowRetry=false", async () => {
      const fn = vi.fn(async (): Promise<ConfigPatchOp[]> => [
        {
          op: "update_tier_field",
          tierId: "dev",
          field: "host",
          value: "offline-box",
        },
      ]);
      const res = await runConfigAssistDryRun({
        baseTeams: [makeTopology()],
        baseProfile: makeRouteProfile(),
        providers: providerCatalog,
        hosts: onlineHosts,
        allowRetry: false,
        generatePatchOps: fn,
      });

      expect(res.validation.ok).toBe(false);
      expect(res.validation.attempts).toBe(1);
      expect(fn).toHaveBeenCalledTimes(1);
      expect(res.validation.errors.some((e) => e.includes("offline"))).toBe(true);
    });

    it("F-03: allows cost_saver / fast_iteration recipes without stall-inspector via SIDECAR_FALLBACK_TIERS", async () => {
      const baseTeam = makeTopology();
      const baseProfile = makeRouteProfile({
        tiers: {
          ...makeRouteProfile().tiers,
          "fast-researcher": {
            host: "local",
            os: "linux",
            capabilities: ["code"],
            transportMode: "direct-mcp",
            toolPolicy: "read-only",
            primary: { provider: "openai", model: "gpt-5", reasoningEffort: "medium" },
            fallback: [],
            maxConcurrency: 2,
          },
        },
      });
      for (const recipeId of ["cost_saver", "fast_iteration"] as const) {
        const recipe = buildRecipePatchOps(recipeId, {
          teams: [baseTeam],
          profile: baseProfile,
          providers: providerCatalog.map((p) => ({
            hostId: p.hostId,
            provider: p.provider,
            ready: p.ready,
            models: p.models,
          })),
        });
        expect(recipe.errors).toEqual([]);
        const res = await runConfigAssistDryRun({
          baseTeams: [baseTeam],
          baseProfile,
          providers: providerCatalog,
          hosts: onlineHosts,
          allowRetry: false,
          generatePatchOps: async () => recipe.ops,
        });
        expect(res.validation.ok).toBe(true);
        expect(
          res.validation.warnings.some((w) => w.includes("fast-researcher")),
        ).toBe(true);
      }
    });

    it("F-03: rejects fallback stallTriage tier when supportsReadOnlySandbox=false and rejects explicit unbound tier", async () => {
      const baseTeam = makeTopology();
      const baseProfile = makeRouteProfile({
        tiers: {
          ...makeRouteProfile().tiers,
          "fast-researcher": {
            host: "local",
            os: "linux",
            capabilities: ["code"],
            transportMode: "direct-mcp",
            toolPolicy: "read-only",
            primary: { provider: "no-sandbox", model: "m1" },
            fallback: [],
            maxConcurrency: 2,
          },
        },
      });
      const fbRes = await runConfigAssistDryRun({
        baseTeams: [baseTeam],
        baseProfile,
        providers: providerCatalog,
        hosts: onlineHosts,
        allowRetry: false,
        generatePatchOps: async () => [
          { op: "set_stall_triage", patch: { enabled: true } },
        ],
      });
      expect(fbRes.validation.ok).toBe(false);
      expect(
        fbRes.validation.errors.some(
          (e) => e.includes("fast-researcher") && e.includes("supportsReadOnlySandbox=false"),
        ),
      ).toBe(true);

      const explicitRes = await runConfigAssistDryRun({
        baseTeams: [baseTeam],
        baseProfile,
        providers: providerCatalog,
        hosts: onlineHosts,
        allowRetry: false,
        generatePatchOps: async () => [
          { op: "set_stall_triage", patch: { enabled: true, tier: "explicit-missing" } },
        ],
      });
      expect(explicitRes.validation.ok).toBe(false);
      expect(
        explicitRes.validation.errors.some((e) => e.includes("explicit-missing")),
      ).toBe(true);
    });

    it("F-05: rejects undeclared team.tiers references and undefined toolPolicy values", async () => {
      const baseTeam = makeTopology();
      const baseProfile = makeRouteProfile();

      const undeclaredRes = await runConfigAssistDryRun({
        baseTeams: [baseTeam],
        baseProfile,
        providers: providerCatalog,
        hosts: onlineHosts,
        allowRetry: false,
        generatePatchOps: async () => [
          {
            op: "set_tier_route",
            tierId: "brand-new-tier",
            route: {
              host: "local",
              os: "linux",
              capabilities: ["code"],
              transportMode: "direct-mcp",
              toolPolicy: "read-only",
              primary: { provider: "openai", model: "gpt-5" },
              fallback: [],
              maxConcurrency: 1,
            },
          },
          {
            op: "upsert_anchor",
            teamName: baseTeam.name,
            anchor: {
              role: "specialist",
              tier: "brand-new-tier",
              singleton: true,
              isolation: "read-only",
              toolPolicy: "read-only",
              instructions: "Help out",
            },
          },
        ],
      });
      expect(undeclaredRes.validation.ok).toBe(false);
      expect(
        undeclaredRes.validation.errors.some(
          (e) => e.includes("brand-new-tier") && e.includes("team.tiers"),
        ),
      ).toBe(true);

      const badPolicyRes = await runConfigAssistDryRun({
        baseTeams: [baseTeam],
        baseProfile,
        providers: providerCatalog,
        hosts: onlineHosts,
        allowRetry: false,
        generatePatchOps: async () => [
          {
            op: "update_tier_field",
            tierId: "dev",
            field: "toolPolicy",
            value: "nonexistent-policy",
          },
        ],
      });
      expect(badPolicyRes.validation.ok).toBe(false);
      expect(
        badPolicyRes.validation.errors.some(
          (e) => e.includes("nonexistent-policy") && e.includes("toolPolicies"),
        ),
      ).toBe(true);
    });
  });

  describe("Stage 2 Repair R1 regressions (F-01, F-02, F-04)", () => {
    it("F-01: enforces L2 shared-soft mutex with runOverlay.maxConcurrentWriters=1 for implementation vs custom/verification", async () => {
      const { repoRoot } = await createTempRepo();
      const { engine, store, topology } = makeEngine(repoRoot);
      const run = await engine.createRun({
        repoRoot,
        baseBranch: "main",
        teamName: topology.name,
        mode: "team",
        gate: "auto",
        mergeStrategy: "merge",
        language: "zh",
        captainRef: CAPTAIN_REF,
        runOverlay: { maxConcurrentWriters: 1 },
      });
      await routeCaptainTool(
        engine,
        "orch_tasks",
        {
          action: "add",
          runId: run.runId,
          tasks: [
            {
              id: "l2-impl",
              grade: "light",
              kind: "implementation",
              title: "L2 Impl",
              objective: "Edit shared file",
              role: "engineer-1",
              isolation: "shared-soft",
              inScope: ["src/shared.ts"],
              acceptance: ["ok"],
            },
            {
              id: "l2-custom",
              grade: "light",
              kind: "custom",
              title: "L2 Custom",
              objective: "Touch shared file",
              role: "engineer-2",
              isolation: "shared-soft",
              inScope: ["src/shared.ts"],
              acceptance: ["ok"],
            },
            {
              id: "l2-verify",
              grade: "light",
              kind: "verification",
              title: "L2 Verify",
              objective: "Verify shared file",
              role: "engineer-2",
              isolation: "shared-soft",
              inScope: ["src/shared.ts"],
              acceptance: ["ok"],
            },
          ],
        },
        CAPTAIN_REF,
      );

      let state = (await store.loadSnapshot(run.runId))!;
      state = {
        ...state,
        status: "active",
        members: {
          "engineer-1": makeMember("engineer-1", {
            hostId: "local",
            workspaceId: "ws-v12",
            agentId: "eng-l2-1",
          }),
          "engineer-2": makeMember("engineer-2", {
            hostId: "local",
            workspaceId: "ws-v12",
            agentId: "eng-l2-2",
          }),
        },
      };

      const leasedImpl = issueLease(
        state,
        {
          taskId: "l2-impl",
          role: "engineer-1",
          agentRef: { hostId: "local", workspaceId: "ws-v12", agentId: "eng-l2-1" },
          baseCommit: null,
          worktreePath: repoRoot,
          branchName: null,
        },
        1_735_300_000_000,
      );
      expect(leasedImpl.ok).toBe(true);
      if (!leasedImpl.ok) return;

      const cap = resolveEffectiveMaxConcurrentWriters(leasedImpl.value.state);
      expect(cap).toBe(1);
      const customGate = evaluateSharedSoftDispatchGate(
        leasedImpl.value.state,
        leasedImpl.value.state.tasks["l2-custom"]!,
        cap,
      );
      expect(customGate.allowed).toBe(false);
      const verifyGate = evaluateSharedSoftDispatchGate(
        leasedImpl.value.state,
        leasedImpl.value.state.tasks["l2-verify"]!,
        cap,
      );
      expect(verifyGate.allowed).toBe(false);

      // Reverse direction: active custom shared-soft blocks overlapping implementation.
      const leasedCustom = issueLease(
        state,
        {
          taskId: "l2-custom",
          role: "engineer-2",
          agentRef: { hostId: "local", workspaceId: "ws-v12", agentId: "eng-l2-2" },
          baseCommit: null,
          worktreePath: repoRoot,
          branchName: null,
        },
        1_735_300_000_000,
      );
      expect(leasedCustom.ok).toBe(true);
      if (!leasedCustom.ok) return;
      const implGate = evaluateSharedSoftDispatchGate(
        leasedCustom.value.state,
        leasedCustom.value.state.tasks["l2-impl"]!,
        cap,
      );
      expect(implGate.allowed).toBe(false);
    });

    it("F-01: enforces L3 all-writer cap when runOverlay.maxConcurrentWriters=2", async () => {
      const { repoRoot } = await createTempRepo();
      const { engine, store, topology } = makeEngine(repoRoot);
      const run = await engine.createRun({
        repoRoot,
        baseBranch: "main",
        teamName: topology.name,
        mode: "contract",
        gate: "risk-gate",
        mergeStrategy: "merge",
        language: "zh",
        captainRef: CAPTAIN_REF,
        runOverlay: { maxConcurrentWriters: 2 },
      });
      await routeCaptainTool(
        engine,
        "orch_tasks",
        {
          action: "add",
          runId: run.runId,
          tasks: [1, 2, 3].map((n) => ({
            id: `l3-wt-${n}`,
            grade: "contract",
            kind: "implementation",
            title: `L3 WT ${n}`,
            objective: `Write ${n}`,
            role: `engineer-${n}`,
            isolation: "worktree",
            inScope: [`src/f${n}.ts`],
            acceptance: ["ok"],
          })),
        },
        CAPTAIN_REF,
      );
      let state = (await store.loadSnapshot(run.runId))!;
      state = {
        ...state,
        status: "active",
        members: {
          "engineer-1": makeMember("engineer-1", { hostId: "local", workspaceId: "ws-v12", agentId: "e1" }),
          "engineer-2": makeMember("engineer-2", { hostId: "local", workspaceId: "ws-v12", agentId: "e2" }),
        },
      };
      const l1 = issueLease(
        state,
        { taskId: "l3-wt-1", role: "engineer-1", agentRef: { hostId: "local", workspaceId: "ws-v12", agentId: "e1" }, baseCommit: null, worktreePath: "/tmp/wt1", branchName: "b1" },
        1_735_300_000_000,
      );
      expect(l1.ok).toBe(true);
      if (!l1.ok) return;
      const cap = resolveEffectiveMaxConcurrentWriters(l1.value.state);
      expect(cap).toBe(2);
      expect(evaluateSharedSoftDispatchGate(l1.value.state, l1.value.state.tasks["l3-wt-2"]!, cap).allowed).toBe(true);

      const l2 = issueLease(
        l1.value.state,
        { taskId: "l3-wt-2", role: "engineer-2", agentRef: { hostId: "local", workspaceId: "ws-v12", agentId: "e2" }, baseCommit: null, worktreePath: "/tmp/wt2", branchName: "b2" },
        1_735_300_000_001,
      );
      expect(l2.ok).toBe(true);
      if (!l2.ok) return;
      const thirdGate = evaluateSharedSoftDispatchGate(l2.value.state, l2.value.state.tasks["l3-wt-3"]!, cap);
      expect(thirdGate.allowed).toBe(false);
      if (!thirdGate.allowed) {
        expect(thirdGate.reason).toBe("max_concurrent_writers");
      }
    });

    it("F-02: refuses smoke skip when targetBranch has diverged under mergeStrategy=merge", async () => {
      const { repoRoot, integrationCommit } = await createTempRepo({
        verifyYaml: VALID_VERIFY_YAML,
        integrationBranch: "orch/run-diverged/main",
        extraCommitOnIntegration: true,
      });
      // Advance main independently so integrationBranch and main diverge.
      await fs.writeFile(path.join(repoRoot, "main-only.txt"), "diverged\n", "utf8");
      await runGit(repoRoot, ["add", "main-only.txt"]);
      await runGit(repoRoot, ["commit", "-m", "main diverged"]);

      const { engine, store, topology } = makeEngine(repoRoot);
      const run = await engine.createRun({
        repoRoot,
        baseBranch: "main",
        teamName: topology.name,
        mode: "contract",
        gate: "risk-gate",
        mergeStrategy: "merge",
        language: "zh",
        captainRef: CAPTAIN_REF,
        integrationSmokeCommands: ["pnpm typecheck", "pnpm lint", "pnpm test:full"],
      });
      const snap = (await store.loadSnapshot(run.runId))!;
      await store.saveSnapshotAtomic({
        ...snap,
        status: "active",
        integrationBranch: "orch/run-diverged/main",
        mergeQueue: [
          {
            id: "mq-div-1",
            taskId: "t1",
            attemptId: "a1",
            branchName: "b1",
            resultTreeHash: "tree1",
            status: "merged",
            conflictFiles: [],
            enqueuedAt: 10,
            updatedAt: 20,
          },
        ],
      });
      await store.appendWalEvents(run.runId, [
        {
          seq: 10,
          runId: run.runId,
          at: 20,
          type: "merge.succeeded",
          entryId: "mq-div-1",
          taskId: "t1",
          integrationCommit,
        },
      ]);

      const runCmd = vi.fn(async (_cwd: string, cmd: string) => okCmd(cmd));
      const delivered = await executeDeliverWithGate({
        engine,
        runId: run.runId,
        targetBranch: "main",
        runCommand: runCmd,
      });
      expect(delivered.ok).toBe(true);
      // Must NOT skip full verification on a diverged 3-way merge.
      expect(runCmd).toHaveBeenCalledTimes(3);
    });

    it("F-02: aborts with ERR_TARGET_BRANCH_DRIFT when targetBranch advances during verification", async () => {
      const { repoRoot } = await createTempRepo({
        verifyYaml: VALID_VERIFY_YAML,
        integrationBranch: "orch/run-tdrift/main",
        extraCommitOnIntegration: true,
      });
      const { engine, store, topology } = makeEngine(repoRoot);
      const run = await engine.createRun({
        repoRoot,
        baseBranch: "main",
        teamName: topology.name,
        mode: "contract",
        gate: "risk-gate",
        mergeStrategy: "merge",
        language: "zh",
        captainRef: CAPTAIN_REF,
      });
      const snap = (await store.loadSnapshot(run.runId))!;
      await store.saveSnapshotAtomic({
        ...snap,
        status: "active",
        integrationBranch: "orch/run-tdrift/main",
      });

      let movedTargetHead = "";
      const delivered = await executeDeliverWithGate({
        engine,
        runId: run.runId,
        targetBranch: "main",
        runCommand: async (_cwd, cmd) => {
          if (!movedTargetHead) {
            const targetWt = await makeTempDir("baton-target-drift-");
            await runGit(repoRoot, ["worktree", "add", "--detach", targetWt, "refs/heads/main"]);
            await fs.writeFile(path.join(targetWt, "target-race.txt"), "race\n", "utf8");
            await runGit(targetWt, ["add", "target-race.txt"]);
            await runGit(targetWt, ["commit", "-m", "concurrent push to main"]);
            movedTargetHead = await runGit(targetWt, ["rev-parse", "HEAD"]);
            await runGit(repoRoot, ["update-ref", "refs/heads/main", movedTargetHead]);
            await runGit(repoRoot, ["worktree", "remove", "--force", targetWt]);
          }
          return okCmd(cmd);
        },
      });

      expect(delivered.ok).toBe(false);
      if (delivered.ok) return;
      expect(delivered.code).toBe("ERR_INVALID_STATE");
      expect(delivered.details?.reason).toBe("ERR_TARGET_BRANCH_DRIFT");
      expect(delivered.details?.currentTargetCommit).toBe(movedTargetHead);

      // Target branch must remain at movedTargetHead (deliverToBranch never ran).
      expect(await runGit(repoRoot, ["rev-parse", "refs/heads/main"])).toBe(movedTargetHead);
      expect(
        remediateCaptainError(null, "orch_merge", "deliver", {
          code: "ERR_INVALID_STATE",
          message: "target drifted",
          details: { reason: "ERR_TARGET_BRANCH_DRIFT" },
        }).hint,
      ).toMatch(/target branch/i);
    });

    it("F-04: rejects orch_tasks(amend) widening a docs-only L3 task inScope to code without verifyCommands", async () => {
      const { repoRoot } = await createTempRepo({ verifyYaml: VALID_VERIFY_YAML });
      const { engine, topology } = makeEngine(repoRoot);
      const run = await engine.createRun({
        repoRoot,
        baseBranch: "main",
        teamName: topology.name,
        mode: "contract",
        gate: "risk-gate",
        mergeStrategy: "merge",
        language: "zh",
        captainRef: CAPTAIN_REF,
      });

      const added = await routeCaptainTool(
        engine,
        "orch_tasks",
        {
          action: "add",
          runId: run.runId,
          tasks: [
            {
              id: "t-docs-bypass",
              grade: "contract",
              kind: "implementation",
              title: "Docs task",
              objective: "Initially docs only",
              role: "engineer-1",
              inScope: ["docs/README.md"],
              acceptance: ["clear"],
            },
          ],
        },
        CAPTAIN_REF,
      );
      expect(added.isError).toBeFalsy();

      const amended = await routeCaptainTool(
        engine,
        "orch_tasks",
        {
          action: "amend",
          runId: run.runId,
          taskId: "t-docs-bypass",
          inScope: ["packages/server/src/engine.ts"],
        },
        CAPTAIN_REF,
      );
      expect(amended.isError).toBe(true);
      expect(parseToolPayload(amended).code).toBe("ERR_CONTRACT_VIOLATION");
    });

    it("F-06 runConfigAssistDryRun stops immediately without retrying on ConfigAssistAbortError", async () => {
      const generatePatchOps = vi.fn(async () => {
        throw new ConfigAssistAbortError('Designer turn ended with status "timeout"', "timeout");
      });
      const res = await runConfigAssistDryRun({
        teams: [makeTopology()],
        profile: makeRouteProfile(),
        generatePatchOps,
      });
      expect(generatePatchOps).toHaveBeenCalledTimes(1);
      expect(res.validation.ok).toBe(false);
      expect(res.validation.attempts).toBe(1);
      expect(res.validation.errors.join(" ")).toContain('Designer turn ended with status "timeout"');
    });
  });
});

// Keep unused type reference check quiet if VerifyConfig is used later.
export type _CheckVerifyConfig = VerifyConfig;
