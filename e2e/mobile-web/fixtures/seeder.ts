import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const WORKSPACE_TEAM_METADATA_KEY = "orchestrator.teamConfig";

export interface SeededAgentRef {
  hostId: string;
  workspaceId: string;
  agentId: string;
}

export interface SeededTeamTopology {
  version: 1;
  name: string;
  description: string;
  defaultMode: "none" | "delegation" | "team" | "contract";
  defaultGate: "auto" | "brief-confirm" | "risk-gate";
  mergeStrategy: "rebase" | "merge";
  language: "zh" | "en";
  orchestratorTier: string;
  maxActiveMembers: number;
  tiers: Record<
    string,
    {
      summary: string;
      forbid: string[];
      requiredCapabilities: string[];
      optional: boolean;
    }
  >;
  anchors: Array<{
    role: string;
    tier: string;
    singleton: boolean;
    isolation: "read-only" | "shared-soft" | "worktree" | "remote-env" | "remote-git";
    toolPolicy: string;
    instructions: string;
  }>;
  dynamicRoles: Array<{
    pattern: string;
    tier: string;
    upgradeTiers: string[];
    isolation: "read-only" | "shared-soft" | "worktree" | "remote-env" | "remote-git";
    toolPolicy: string;
    maxInstances: number;
    instructions: string;
  }>;
}

export interface SeededWorkspaceTeamConfig {
  version: 1;
  id: string;
  baseTemplate: string;
  profile: {
    agentProfileId?: string;
    agentProfileName?: string;
    provider: string;
    model?: string;
    thinkingOptionId?: string;
    notes?: string;
  };
  topology: SeededTeamTopology;
  createdAt: number;
  updatedAt: number;
}

export interface SeededSharedNoteFile {
  key: string;
  title: string;
  authorRole: string;
  body: string;
  createdAt: number;
  updatedAt: number;
}

export interface SeededRunBundle {
  runId: string;
  snapshot: Record<string, unknown>;
  events: Array<Record<string, unknown>>;
  commLog: Array<Record<string, unknown>>;
  notes: SeededSharedNoteFile[];
}

export interface SeededLogEntry {
  ts: string;
  level: "debug" | "info" | "warn" | "error";
  scope: string;
  event: string;
  message: string;
  runId?: string;
  taskId?: string;
  role?: string;
  agentId?: string;
  details?: Record<string, unknown>;
}

const CUSTOM_PROD_ENV_KEYS = [
  "PASEO_HOME",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "BATON_CONFIG_DIR",
  "ORCH_CONFIG_DIR",
  "ORCH_RUNS_DIR",
  "ORCH_LOG_DIR",
] as const;

function normalizePath(p: string): string {
  const resolved = path.resolve(p);
  return resolved === path.sep ? resolved : resolved.replace(/\/+$/, "");
}

function expandHome(rawPath: string, homeDir: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

function getOsHomeDir(): string {
  try {
    const info = os.userInfo();
    if (info?.homedir && info.homedir.trim()) {
      return normalizePath(info.homedir.trim());
    }
  } catch {
    // Fallback when OS passwd entry is unavailable (e.g. minimal containers).
  }
  return normalizePath(os.homedir());
}

/**
 * Collects candidate real user home directories from `os.userInfo().homedir`,
 * `os.homedir()`, and `env.HOME` so overriding `process.env.HOME` cannot hide
 * the real OS account home.
 */
function collectProtectedHomes(env: NodeJS.ProcessEnv = process.env): string[] {
  const homes: string[] = [];
  const pushUnique = (dir: string | undefined): void => {
    const trimmed = dir?.trim();
    if (!trimmed) return;
    const norm = normalizePath(trimmed);
    if (!homes.includes(norm)) homes.push(norm);
  };
  pushUnique(getOsHomeDir());
  pushUnique(os.homedir());
  pushUnique(env.HOME);
  return homes;
}

/**
 * Resolves a path to its canonical realpath even when trailing segments do not
 * exist yet or when intermediate/leaf entries are dangling symlinks.
 * Aligned with `scripts/test-paseo-live.mjs`.
 */
export function realpathWithAncestor(targetPath: string): string {
  let current = normalizePath(targetPath);
  const seen = new Set<string>([current]);

  for (let depth = 0; depth < 40; depth += 1) {
    const missingSegments: string[] = [];
    let probe = current;
    let resolved: string | null = null;
    let symlinkTarget: string | null = null;

    while (true) {
      try {
        resolved = normalizePath(realpathSync(probe));
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          return normalizePath(targetPath);
        }
        try {
          const stat = lstatSync(probe);
          if (stat.isSymbolicLink()) {
            const link = readlinkSync(probe);
            let linkBase = path.dirname(probe);
            if (!path.isAbsolute(link)) {
              try {
                linkBase = realpathSync(linkBase);
              } catch {
                // Keep lexical linkBase if parent cannot be resolved.
              }
            }
            const nextBase = path.isAbsolute(link)
              ? link
              : path.resolve(linkBase, link);
            symlinkTarget = normalizePath(
              missingSegments.length > 0
                ? path.join(nextBase, ...missingSegments.reverse())
                : nextBase,
            );
            break;
          }
        } catch {
          // Entry truly does not exist or is unreadable; walk up to parent.
        }
        const parent = path.dirname(probe);
        if (parent === probe) {
          return normalizePath(
            missingSegments.length > 0
              ? path.join(probe, ...missingSegments.reverse())
              : probe,
          );
        }
        missingSegments.push(path.basename(probe));
        probe = parent;
      }
    }

    if (resolved !== null) {
      return missingSegments.length > 0
        ? normalizePath(path.join(resolved, ...missingSegments.reverse()))
        : resolved;
    }

    if (symlinkTarget !== null) {
      if (seen.has(symlinkTarget)) {
        return normalizePath(targetPath);
      }
      seen.add(symlinkTarget);
      current = symlinkTarget;
      continue;
    }
  }

  return normalizePath(targetPath);
}

function addWithCanonical(targetSet: Set<string>, rawPath: string): void {
  const lex = normalizePath(rawPath);
  targetSet.add(lex);
  targetSet.add(realpathWithAncestor(lex));
}

function collectForbiddenRoots(env: NodeJS.ProcessEnv = process.env): {
  exactRoots: string[];
  overlapRoots: string[];
} {
  const homes = collectProtectedHomes(env);
  const exactSet = new Set<string>();
  const overlapSet = new Set<string>();

  for (const h of homes) {
    const canonicalHome = realpathWithAncestor(h);
    for (const base of new Set([h, canonicalHome])) {
      addWithCanonical(exactSet, base);
      addWithCanonical(exactSet, path.join(base, ".config"));
      addWithCanonical(exactSet, path.join(base, ".local"));
      addWithCanonical(exactSet, path.join(base, ".local", "share"));
      addWithCanonical(overlapSet, path.join(base, ".local", "share", "paseo"));
      addWithCanonical(overlapSet, path.join(base, ".paseo"));
      addWithCanonical(overlapSet, path.join(base, ".config", "baton"));
      addWithCanonical(overlapSet, path.join(base, ".config", "orchestrator"));
    }
  }

  // Guard custom production paths supplied via caller environment variables.
  for (const key of CUSTOM_PROD_ENV_KEYS) {
    const raw = env[key]?.trim();
    if (!raw) continue;
    for (const h of homes) {
      addWithCanonical(overlapSet, expandHome(raw, h));
    }
  }

  return {
    exactRoots: [...exactSet],
    overlapRoots: [...overlapSet],
  };
}

function isSameOrInside(target: string, root: string): boolean {
  const normTarget = normalizePath(target);
  const normRoot = normalizePath(root);
  if (normRoot === path.sep) return normTarget.startsWith(path.sep);
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}${path.sep}`);
}

/**
 * Hard safety guard preventing fixture seeding or cleanup from touching real
 * `$HOME`, OS user home, symlink-aliased production directories, or custom
 * `PASEO_HOME` / `XDG_*` / `BATON_*` / `ORCH_*` paths from the caller environment.
 */
export function assertIsolatedHome(
  home: string,
  options: { env?: NodeJS.ProcessEnv } = {},
): void {
  const env = options.env ?? process.env;
  const trimmed = home?.trim() ?? "";
  if (trimmed.length === 0) {
    throw new Error("Refusing to seed empty daemon HOME path");
  }

  const protectedHomes = collectProtectedHomes(env);
  const candidates = new Set<string>();
  addWithCanonical(candidates, trimmed);
  for (const h of protectedHomes) {
    addWithCanonical(candidates, expandHome(trimmed, h));
  }

  const { exactRoots, overlapRoots } = collectForbiddenRoots(env);

  for (const candidate of candidates) {
    if (candidate === path.parse(candidate).root) {
      throw new Error(
        `Refusing to use filesystem root as daemon HOME: "${candidate}"`,
      );
    }
    if (exactRoots.includes(candidate)) {
      throw new Error(
        `Refusing to use protected directory as daemon HOME: "${candidate}"`,
      );
    }
    for (const prodRoot of overlapRoots) {
      if (isSameOrInside(candidate, prodRoot) || isSameOrInside(prodRoot, candidate)) {
        throw new Error(
          `Refusing to seed path "${candidate}" overlapping production directory "${prodRoot}"`,
        );
      }
    }
  }
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, filePath);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function writeTextAtomic(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, content, { encoding: "utf8", mode: 0o600 });
    await rename(tmp, filePath);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function buildSeededTopology(options: {
  name?: string;
  defaultMode?: "none" | "delegation" | "team" | "contract";
  defaultGate?: "auto" | "brief-confirm" | "risk-gate";
} = {}): SeededTeamTopology {
  const defaultMode = options.defaultMode ?? "contract";
  const defaultGate = options.defaultGate ?? "brief-confirm";
  return {
    version: 1,
    name: options.name ?? "agy-team",
    description: "Seeded L1 mobile-web verification team",
    defaultMode,
    defaultGate,
    mergeStrategy: "rebase",
    language: "en",
    orchestratorTier: "follow-session",
    maxActiveMembers: 8,
    tiers: {
      "architect-brain": {
        summary: "Architecture and independent review",
        forbid: ["routine-coding"],
        requiredCapabilities: [],
        optional: false,
      },
      "core-builder": {
        summary: "Core implementation and verification",
        forbid: ["self-review"],
        requiredCapabilities: [],
        optional: false,
      },
      "fast-coder": {
        summary: "Focused S/M slice implementation and integration",
        forbid: ["self-review"],
        requiredCapabilities: [],
        optional: false,
      },
    },
    anchors: [
      {
        role: "architect",
        tier: "architect-brain",
        singleton: true,
        isolation: "shared-soft",
        toolPolicy: "doc-writer",
        instructions: "Freeze interfaces and slice boundaries.",
      },
      {
        role: "reviewer",
        tier: "architect-brain",
        singleton: false,
        isolation: "read-only",
        toolPolicy: "read-only",
        instructions: "Independent code and UI review.",
      },
      {
        role: "integrator",
        tier: "fast-coder",
        singleton: true,
        isolation: "worktree",
        toolPolicy: "merge-integrator",
        instructions: "Serialize verified merges into integration branch.",
      },
    ],
    dynamicRoles: [
      {
        pattern: "engineer-*",
        tier: "fast-coder",
        upgradeTiers: ["core-builder"],
        isolation: "worktree",
        toolPolicy: "scoped-writer",
        maxInstances: 4,
        instructions: "Execute scoped implementation slices.",
      },
    ],
  };
}

export function buildSeededWorkspaceTeamConfig(options: {
  id?: string;
  baseTemplate?: string;
  defaultMode?: "delegation" | "team" | "contract";
  defaultGate?: "auto" | "brief-confirm" | "risk-gate";
  profileId?: string;
  profileName?: string;
  provider?: string;
  model?: string;
  now?: number;
} = {}): SeededWorkspaceTeamConfig {
  const now = options.now ?? Date.now();
  const baseTemplate = options.baseTemplate ?? "agy-team";
  return {
    version: 1,
    id: options.id ?? `${baseTemplate}-seeded`,
    baseTemplate,
    profile: {
      agentProfileId: options.profileId ?? "prof-captain-primary",
      agentProfileName: options.profileName ?? "Captain Primary",
      provider: options.provider ?? "antigravity",
      model: options.model ?? "gemini-4-neon",
      thinkingOptionId: "high",
      notes: "Seeded workspace team profile for mobile-web E2E",
    },
    topology: buildSeededTopology({
      name: baseTemplate,
      defaultMode: options.defaultMode ?? "contract",
      defaultGate: options.defaultGate ?? "brief-confirm",
    }),
    createdAt: now - 60_000,
    updatedAt: now,
  };
}

function makeAgentRef(workspaceId: string, agentId: string): SeededAgentRef {
  return { hostId: "local", workspaceId, agentId };
}

/**
 * Seeds a rich active L3 `contract` Run exercising every major M2 panel area:
 * - Submitted unconfirmed `brief` + pending `approval` (inline card in TasksView);
 *   after daemon restart updates `bootId`, cold-boot reconciliation pauses the run
 *   so `NextActionBanner` prioritizes `run_paused` ("Resume Run").
 * - Attention tasks: `task-failed` (verification failure) & `task-plan-pending`
 * - Active task: `task-active`
 * - Queued task: `task-queued`
 * - Completed task (default-collapsed): `task-done`
 * - MergeQueue: `mq-conflict-1` (conflict w/ retry+resolve) & `mq-merged-1`
 * - Shared note (`arch-plan`), comm log blocker entry, and structured events
 */
export function buildSeededActiveRun(options: {
  runId?: string;
  workspaceId: string;
  repoRoot: string;
  baseBranch?: string;
  teamName?: string;
  now?: number;
}): SeededRunBundle {
  const now = options.now ?? Date.now();
  const runId = options.runId ?? "run-seeded-active";
  const baseBranch = options.baseBranch ?? "main";
  const teamName = options.teamName ?? "agy-team";
  const integrationBranch = `orch/${runId}/${baseBranch}`;
  const topology = buildSeededTopology({
    name: teamName,
    defaultMode: "contract",
    defaultGate: "brief-confirm",
  });
  const captainRef = makeAgentRef(options.workspaceId, "agt-captain-seeded");
  const noteBody = [
    "# Architecture Plan",
    "",
    "- Keep mobile drawer single-column at 390x844.",
    "- Align automated assertions strictly with stable orch-* testIDs.",
  ].join("\n");
  const noteBytes = Buffer.byteLength(noteBody, "utf8");

  const snapshot = {
    runId,
    bootId: "boot-seeded-e2e",
    repoRoot: options.repoRoot,
    baseBranch,
    integrationBranch,
    teamName,
    teamTopology: topology,
    mode: "contract",
    gate: "brief-confirm",
    mergeStrategy: "rebase",
    status: "active",
    language: "en",
    captainRef,
    brief: {
      title: "M2 Command Center Mobile E2E Brief",
      goal: "Verify unified command center layout, tabs, merge queue, and activity timeline.",
      acceptance: [
        "Unified OrchestratorPanel opens cleanly at 390x844 with zero horizontal overflow",
        "Attention tasks, merge conflicts, notes, and error logs render with accessible roles",
      ],
      estimatedRoles: ["architect", "engineer-1", "engineer-2", "reviewer", "integrator"],
      risks: ["Compact mobile viewport clipping on drawers and action rows"],
      submittedAt: now - 300_000,
    },
    budget: {},
    integrationSmokeCommands: ["pnpm typecheck"],
    tasks: {
      "task-failed": {
        id: "task-failed",
        grade: "contract",
        kind: "implementation",
        title: "Repair router edge case",
        objective: "Fix state transition mismatch causing verifier failure.",
        role: "engineer-1",
        after: [],
        difficulty: "M",
        inScope: ["src/router.ts"],
        outOfScope: ["docs/**"],
        acceptance: ["Unit tests pass with exit code 0"],
        verifyCommands: ["pnpm typecheck", "pnpm test"],
        isolation: "worktree",
        maxRepairRounds: 2,
        repairRound: 1,
        contractRevision: 1,
        status: "failed",
        planApprovalRequired: false,
        plan: null,
        activeAttemptId: "att-failed-1",
        leaseEpoch: 1,
        authorAgentRef: makeAgentRef(options.workspaceId, "agt-eng-1"),
        authorRole: "engineer-1",
        evidence: {
          kind: "git-diff",
          attemptId: "att-failed-1",
          baseCommit: "0000000000000000000000000000000000000001",
          resultTreeHash: "0000000000000000000000000000000000000002",
          actualChangedPaths: ["src/router.ts"],
          outOfScopeViolations: [],
          commandsRun: [
            {
              command: "pnpm test",
              exitCode: 1,
              passed: false,
              durationMs: 1240,
              stdoutTail: "FAIL src/router.test.ts",
              stderrTail: "Expected status active, received pending",
              timedOut: false,
            },
          ],
          allPassed: false,
          verifiedAt: now - 90_000,
        },
        verdict: null,
        summary: "Verification failed on router transition assertion.",
        failureStreak: 2,
        createdAt: now - 240_000,
        updatedAt: now - 90_000,
      },
      "task-plan-pending": {
        id: "task-plan-pending",
        grade: "contract",
        kind: "implementation",
        title: "Refactor parser helper",
        objective: "Extract deterministic helper before adding strict assertions.",
        role: "engineer-1",
        after: [],
        difficulty: "S",
        inScope: ["src/parser.ts"],
        outOfScope: [],
        acceptance: ["Parser helper passes contract tests"],
        verifyCommands: ["pnpm test"],
        isolation: "worktree",
        maxRepairRounds: 2,
        repairRound: 0,
        contractRevision: 1,
        status: "todo",
        planApprovalRequired: true,
        plan: {
          text: "Split parser into pure tokenizer and schema validator, then add unit tests.",
          status: "pending",
          feedback: "",
          submittedAt: now - 120_000,
        },
        activeAttemptId: null,
        leaseEpoch: 0,
        authorAgentRef: null,
        authorRole: null,
        evidence: null,
        verdict: null,
        summary: "Awaiting inline plan approval.",
        failureStreak: 0,
        createdAt: now - 230_000,
        updatedAt: now - 120_000,
      },
      "task-active": {
        id: "task-active",
        grade: "contract",
        kind: "implementation",
        title: "Add compact badge layout",
        objective: "Ensure tab badges wrap cleanly at 390px width.",
        role: "engineer-2",
        after: [],
        difficulty: "S",
        inScope: ["src/badges.ts"],
        outOfScope: [],
        acceptance: ["Zero horizontal overflow at 390x844"],
        verifyCommands: ["pnpm build"],
        isolation: "worktree",
        maxRepairRounds: 2,
        repairRound: 0,
        contractRevision: 1,
        status: "doing",
        planApprovalRequired: false,
        plan: null,
        activeAttemptId: "att-active-1",
        leaseEpoch: 1,
        authorAgentRef: makeAgentRef(options.workspaceId, "agt-eng-2"),
        authorRole: "engineer-2",
        evidence: null,
        verdict: null,
        summary: "Adjusting badge spacing for narrow mobile header.",
        failureStreak: 0,
        createdAt: now - 220_000,
        updatedAt: now - 45_000,
      },
      "task-queued": {
        id: "task-queued",
        grade: "light",
        kind: "review",
        title: "Review badge layout diff",
        objective: "Verify accessibility labels and theme tokens.",
        role: "reviewer",
        after: ["task-active"],
        difficulty: "S",
        inScope: ["src/badges.ts"],
        outOfScope: [],
        acceptance: ["Independent review verdict submitted"],
        verifyCommands: [],
        isolation: "read-only",
        reviewedTaskId: "task-active",
        maxRepairRounds: 1,
        repairRound: 0,
        contractRevision: 1,
        status: "todo",
        planApprovalRequired: false,
        plan: null,
        activeAttemptId: null,
        leaseEpoch: 0,
        authorAgentRef: null,
        authorRole: null,
        evidence: null,
        verdict: null,
        summary: "Queued behind task-active.",
        failureStreak: 0,
        createdAt: now - 210_000,
        updatedAt: now - 210_000,
      },
      "task-done": {
        id: "task-done",
        grade: "contract",
        kind: "architecture",
        title: "Freeze UI testID contract",
        objective: "Document stable orch-* selectors for L1 verification.",
        role: "architect",
        after: [],
        difficulty: "S",
        inScope: ["docs/contracts.md"],
        outOfScope: [],
        acceptance: ["All testIDs frozen and acknowledged"],
        verifyCommands: [],
        isolation: "shared-soft",
        maxRepairRounds: 1,
        repairRound: 0,
        contractRevision: 1,
        status: "done",
        planApprovalRequired: false,
        plan: null,
        activeAttemptId: null,
        leaseEpoch: 1,
        authorAgentRef: makeAgentRef(options.workspaceId, "agt-arch-1"),
        authorRole: "architect",
        evidence: {
          kind: "git-diff",
          attemptId: "att-done-1",
          baseCommit: "0000000000000000000000000000000000000001",
          resultTreeHash: "0000000000000000000000000000000000000003",
          actualChangedPaths: ["docs/contracts.md"],
          outOfScopeViolations: [],
          commandsRun: [],
          allPassed: true,
          verifiedAt: now - 160_000,
        },
        verdict: null,
        summary: "Contract finalized.",
        failureStreak: 0,
        createdAt: now - 290_000,
        updatedAt: now - 160_000,
      },
    },
    leases: {
      "att-failed-1": {
        attemptId: "att-failed-1",
        taskId: "task-failed",
        role: "engineer-1",
        agentRef: makeAgentRef(options.workspaceId, "agt-eng-1"),
        leaseEpoch: 1,
        contractRevision: 1,
        baseCommit: "0000000000000000000000000000000000000001",
        worktreePath: null,
        branchName: `orch/${runId}/task-failed`,
        status: "failed",
        startedAt: now - 180_000,
        lastActivityAt: now - 90_000,
        remindersSent: 0,
        degradedCapabilities: [],
      },
      "att-active-1": {
        attemptId: "att-active-1",
        taskId: "task-active",
        role: "engineer-2",
        agentRef: makeAgentRef(options.workspaceId, "agt-eng-2"),
        leaseEpoch: 1,
        contractRevision: 1,
        baseCommit: "0000000000000000000000000000000000000001",
        worktreePath: null,
        branchName: `orch/${runId}/task-active`,
        status: "active",
        startedAt: now - 150_000,
        lastActivityAt: now - 45_000,
        remindersSent: 0,
        degradedCapabilities: [],
      },
    },
    members: {
      architect: {
        role: "architect",
        tier: "architect-brain",
        provider: "antigravity",
        model: "gemini-4-neon",
        reasoningEffort: "high",
        agentRef: makeAgentRef(options.workspaceId, "agt-arch-1"),
        transportMode: "direct-mcp",
        state: "idle",
        activeTaskId: null,
        activeAttemptId: null,
        degradedCapabilities: [],
        pendingDeliveries: [],
        spawnedAt: now - 295_000,
        lastSeenAt: now - 160_000,
      },
      "engineer-1": {
        role: "engineer-1",
        tier: "fast-coder",
        provider: "antigravity",
        model: "gemini-helium",
        reasoningEffort: "medium",
        agentRef: makeAgentRef(options.workspaceId, "agt-eng-1"),
        transportMode: "direct-mcp",
        state: "attention",
        activeTaskId: "task-failed",
        activeAttemptId: "att-failed-1",
        degradedCapabilities: [],
        pendingDeliveries: [],
        spawnedAt: now - 250_000,
        lastSeenAt: now - 90_000,
      },
      "engineer-2": {
        role: "engineer-2",
        tier: "fast-coder",
        provider: "antigravity",
        model: "gemini-helium",
        reasoningEffort: "medium",
        agentRef: makeAgentRef(options.workspaceId, "agt-eng-2"),
        transportMode: "direct-mcp",
        state: "working",
        activeTaskId: "task-active",
        activeAttemptId: "att-active-1",
        degradedCapabilities: [],
        pendingDeliveries: [],
        spawnedAt: now - 220_000,
        lastSeenAt: now - 45_000,
      },
      reviewer: {
        role: "reviewer",
        tier: "architect-brain",
        provider: "antigravity",
        model: "gemini-4-neon",
        reasoningEffort: "high",
        agentRef: makeAgentRef(options.workspaceId, "agt-rev-1"),
        transportMode: "direct-mcp",
        state: "idle",
        activeTaskId: null,
        activeAttemptId: null,
        degradedCapabilities: [],
        pendingDeliveries: [],
        spawnedAt: now - 210_000,
        lastSeenAt: now - 180_000,
      },
      integrator: {
        role: "integrator",
        tier: "fast-coder",
        provider: "antigravity",
        model: "gemini-helium",
        reasoningEffort: "medium",
        agentRef: makeAgentRef(options.workspaceId, "agt-int-1"),
        transportMode: "direct-mcp",
        state: "attention",
        activeTaskId: null,
        activeAttemptId: null,
        degradedCapabilities: [],
        pendingDeliveries: [],
        spawnedAt: now - 200_000,
        lastSeenAt: now - 60_000,
      },
      "old-helper": {
        role: "old-helper",
        tier: "fast-coder",
        provider: "antigravity",
        model: "gemini-helium",
        reasoningEffort: "low",
        agentRef: makeAgentRef(options.workspaceId, "agt-old-1"),
        transportMode: "direct-mcp",
        state: "retired",
        activeTaskId: null,
        activeAttemptId: null,
        degradedCapabilities: [],
        pendingDeliveries: [],
        spawnedAt: now - 280_000,
        lastSeenAt: now - 210_000,
      },
    },
    mergeQueue: [
      {
        id: "mq-conflict-1",
        taskId: "task-failed",
        attemptId: "att-failed-1",
        branchName: `orch/${runId}/task-failed`,
        resultTreeHash: "0000000000000000000000000000000000000002",
        strategy: "rebase",
        status: "conflict",
        conflictFiles: ["src/router.ts", "src/state.ts"],
        error: "Automatic rebase encountered 2 conflicting files.",
        enqueuedAt: now - 75_000,
        updatedAt: now - 60_000,
      },
      {
        id: "mq-merged-1",
        taskId: "task-done",
        attemptId: "att-done-1",
        branchName: `orch/${runId}/task-done`,
        resultTreeHash: "0000000000000000000000000000000000000003",
        strategy: "rebase",
        status: "merged",
        conflictFiles: [],
        enqueuedAt: now - 150_000,
        updatedAt: now - 140_000,
      },
    ],
    approvals: {
      "appr-plan-1": {
        id: "appr-plan-1",
        kind: "plan",
        taskId: "task-plan-pending",
        role: "engineer-1",
        summary: "Approve parser refactor plan before creating worktree",
        status: "pending",
        feedback: "",
        createdAt: now - 115_000,
      },
    },
    commSeq: 1,
    captainWakePaused: false,
    captainOutbox: [],
    captainDedupKeys: [],
    sharedNotes: {
      "arch-plan": {
        key: "arch-plan",
        title: "Architecture Plan",
        authorRole: "architect",
        updatedByRole: "architect",
        revision: 1,
        bytes: noteBytes,
        createdAt: now - 165_000,
        updatedAt: now - 165_000,
      },
    },
    eventSeq: 9,
    createdAt: now - 300_000,
    updatedAt: now - 45_000,
  };

  const events: Array<Record<string, unknown>> = [
    {
      seq: 1,
      runId,
      at: now - 300_000,
      type: "run.created",
      mode: "contract",
      gate: "brief-confirm",
      teamName,
    },
    {
      seq: 2,
      runId,
      at: now - 295_000,
      type: "brief.submitted",
      title: "M2 Command Center Mobile E2E Brief",
    },
    {
      seq: 3,
      runId,
      at: now - 240_000,
      type: "task.added",
      taskIds: ["task-failed", "task-plan-pending", "task-active", "task-queued", "task-done"],
    },
    {
      seq: 4,
      runId,
      at: now - 165_000,
      type: "note.updated",
      key: "arch-plan",
      title: "Architecture Plan",
      authorRole: "architect",
      revision: 1,
      bytes: noteBytes,
    },
    {
      seq: 5,
      runId,
      at: now - 160_000,
      type: "task.completed",
      taskId: "task-done",
      attemptId: "att-done-1",
      evidenceKind: "git-diff",
    },
    {
      seq: 6,
      runId,
      at: now - 140_000,
      type: "merge.succeeded",
      entryId: "mq-merged-1",
      taskId: "task-done",
      integrationCommit: "0000000000000000000000000000000000000003",
    },
    {
      seq: 7,
      runId,
      at: now - 115_000,
      type: "approval.requested",
      approvalId: "appr-plan-1",
      kind: "plan",
      summary: "Approve parser refactor plan before creating worktree",
    },
    {
      seq: 8,
      runId,
      at: now - 90_000,
      type: "task.verification_failed",
      taskId: "task-failed",
      attemptId: "att-failed-1",
      reason: "Expected status active, received pending",
      failureStreak: 2,
    },
    {
      seq: 9,
      runId,
      at: now - 60_000,
      type: "merge.conflict",
      entryId: "mq-conflict-1",
      taskId: "task-failed",
      conflictFiles: ["src/router.ts", "src/state.ts"],
    },
  ];

  const commLog: Array<Record<string, unknown>> = [
    {
      seq: 1,
      runId,
      at: now - 85_000,
      direction: "member_to_captain",
      fromRole: "engineer-1",
      toRole: "captain",
      kind: "blocker",
      text: "Verification failed on task-failed; rebase also hit conflicts in src/router.ts and src/state.ts.",
      taskId: "task-failed",
      attemptId: "att-failed-1",
      leaseEpoch: 1,
      refs: ["note:arch-plan"],
      outboxId: null,
      deliveryStatus: "delivered",
      deliveredAt: now - 80_000,
    },
  ];

  return {
    runId,
    snapshot,
    events,
    commLog,
    notes: [
      {
        key: "arch-plan",
        title: "Architecture Plan",
        authorRole: "architect",
        body: noteBody,
        createdAt: now - 165_000,
        updatedAt: now - 165_000,
      },
    ],
  };
}

/**
 * Seeds a Run awaiting brief confirmation (`status: "awaiting_brief"`, zero
 * pending approvals) so `NextActionBanner` renders `confirm_brief`.
 */
export function buildSeededBriefRun(options: {
  runId?: string;
  workspaceId: string;
  repoRoot: string;
  baseBranch?: string;
  teamName?: string;
  now?: number;
}): SeededRunBundle {
  const now = options.now ?? Date.now();
  const runId = options.runId ?? "run-seeded-brief";
  const baseBranch = options.baseBranch ?? "main";
  const teamName = options.teamName ?? "agy-team";
  return {
    runId,
    snapshot: {
      runId,
      bootId: "boot-seeded-e2e",
      repoRoot: options.repoRoot,
      baseBranch,
      integrationBranch: `orch/${runId}/${baseBranch}`,
      teamName,
      teamTopology: buildSeededTopology({
        name: teamName,
        defaultMode: "contract",
        defaultGate: "brief-confirm",
      }),
      mode: "contract",
      gate: "brief-confirm",
      mergeStrategy: "rebase",
      status: "awaiting_brief",
      language: "en",
      captainRef: makeAgentRef(options.workspaceId, "agt-captain-brief"),
      brief: {
        title: "Awaiting Brief Confirmation",
        goal: "Confirm kickoff brief before spawning parallel workers.",
        acceptance: ["User confirms kickoff brief"],
        estimatedRoles: ["architect", "engineer-1"],
        risks: [],
        submittedAt: now - 10_000,
      },
      budget: {},
      integrationSmokeCommands: [],
      tasks: {},
      leases: {},
      members: {},
      mergeQueue: [],
      approvals: {},
      commSeq: 0,
      captainWakePaused: false,
      captainOutbox: [],
      captainDedupKeys: [],
      sharedNotes: {},
      eventSeq: 2,
      createdAt: now - 20_000,
      updatedAt: now - 10_000,
    },
    events: [
      {
        seq: 1,
        runId,
        at: now - 20_000,
        type: "run.created",
        mode: "contract",
        gate: "brief-confirm",
        teamName,
      },
      {
        seq: 2,
        runId,
        at: now - 10_000,
        type: "brief.submitted",
        title: "Awaiting Brief Confirmation",
      },
    ],
    commLog: [],
    notes: [],
  };
}

/**
 * Seeds an active L1 `delegation` Run verifying that `orch-tab-deliver` is
 * disabled (`hiddenInL1 === true`).
 */
export function buildSeededL1Run(options: {
  runId?: string;
  workspaceId: string;
  repoRoot: string;
  baseBranch?: string;
  teamName?: string;
  now?: number;
}): SeededRunBundle {
  const now = options.now ?? Date.now();
  const runId = options.runId ?? "run-seeded-l1";
  const baseBranch = options.baseBranch ?? "main";
  const teamName = options.teamName ?? "agy-team";
  return {
    runId,
    snapshot: {
      runId,
      bootId: "boot-seeded-e2e",
      repoRoot: options.repoRoot,
      baseBranch,
      // Align with OrchestratorEngine (packages/server/src/engine.ts:1386-1388),
      // which sets the schema-required placeholder `orch/${runId}/main` for L1/L2 in-place runs.
      integrationBranch: `orch/${runId}/main`,
      teamName,
      teamTopology: buildSeededTopology({
        name: teamName,
        defaultMode: "delegation",
        defaultGate: "auto",
      }),
      mode: "delegation",
      gate: "auto",
      mergeStrategy: "rebase",
      status: "active",
      language: "en",
      captainRef: makeAgentRef(options.workspaceId, "agt-captain-l1"),
      brief: null,
      budget: {},
      integrationSmokeCommands: [],
      tasks: {
        "task-l1-helper": {
          id: "task-l1-helper",
          grade: "light",
          kind: "research",
          title: "Survey mobile selectors",
          objective: "Locate stable testIDs across command center components.",
          role: "researcher-1",
          after: [],
          inScope: ["docs/**"],
          outOfScope: [],
          acceptance: ["Summary returned"],
          verifyCommands: [],
          isolation: "read-only",
          maxRepairRounds: 1,
          repairRound: 0,
          contractRevision: 1,
          status: "doing",
          planApprovalRequired: false,
          plan: null,
          activeAttemptId: null,
          leaseEpoch: 1,
          authorAgentRef: null,
          authorRole: null,
          evidence: null,
          verdict: null,
          summary: "Inspecting stable testIDs.",
          failureStreak: 0,
          createdAt: now - 30_000,
          updatedAt: now - 15_000,
        },
      },
      leases: {},
      members: {},
      mergeQueue: [],
      approvals: {},
      commSeq: 0,
      captainWakePaused: false,
      captainOutbox: [],
      captainDedupKeys: [],
      sharedNotes: {},
      eventSeq: 1,
      createdAt: now - 30_000,
      updatedAt: now - 15_000,
    },
    events: [
      {
        seq: 1,
        runId,
        at: now - 30_000,
        type: "run.created",
        mode: "delegation",
        gate: "auto",
        teamName,
      },
    ],
    commLog: [],
    notes: [],
  };
}

/**
 * Seeds an archived `closed` Run associated with the same `repoRoot` so both
 * `RunsScreen` (Closed tab) and `TasksView` (`orch-tasks-recent-runs-toggle`)
 * display historical runs.
 */
export function buildSeededClosedRun(options: {
  runId?: string;
  workspaceId: string;
  repoRoot: string;
  baseBranch?: string;
  teamName?: string;
  now?: number;
}): SeededRunBundle {
  const now = options.now ?? Date.now();
  const runId = options.runId ?? "run-seeded-closed";
  const baseBranch = options.baseBranch ?? "main";
  const teamName = options.teamName ?? "agy-team";
  return {
    runId,
    snapshot: {
      runId,
      bootId: "boot-seeded-e2e",
      repoRoot: options.repoRoot,
      baseBranch,
      integrationBranch: `orch/${runId}/${baseBranch}`,
      teamName,
      teamTopology: buildSeededTopology({
        name: teamName,
        defaultMode: "contract",
        defaultGate: "risk-gate",
      }),
      mode: "contract",
      gate: "risk-gate",
      mergeStrategy: "rebase",
      status: "closed",
      language: "en",
      captainRef: makeAgentRef(options.workspaceId, "agt-captain-closed"),
      brief: {
        title: "Archived M1 Hardening Run",
        goal: "Completed prior milestone verification.",
        acceptance: ["All checks green"],
        estimatedRoles: ["lead-engineer", "verifier"],
        risks: [],
        submittedAt: now - 86_400_000,
        confirmedAt: now - 86_300_000,
        userConfirmation: "approved",
      },
      budget: {},
      integrationSmokeCommands: [],
      tasks: {
        "task-closed-1": {
          id: "task-closed-1",
          grade: "contract",
          kind: "implementation",
          title: "Previous milestone task 1",
          objective: "Archived completed slice.",
          role: "engineer-1",
          after: [],
          inScope: ["src/**"],
          outOfScope: [],
          acceptance: ["Passed"],
          verifyCommands: [],
          isolation: "worktree",
          maxRepairRounds: 2,
          repairRound: 0,
          contractRevision: 1,
          status: "done",
          planApprovalRequired: false,
          plan: null,
          activeAttemptId: null,
          leaseEpoch: 1,
          authorAgentRef: makeAgentRef(options.workspaceId, "agt-eng-old"),
          authorRole: "engineer-1",
          evidence: null,
          verdict: null,
          summary: "Merged cleanly.",
          failureStreak: 0,
          createdAt: now - 86_200_000,
          updatedAt: now - 86_000_000,
        },
        "task-closed-2": {
          id: "task-closed-2",
          grade: "light",
          kind: "verification",
          title: "Previous milestone task 2",
          objective: "Archived verification slice.",
          role: "verifier",
          after: ["task-closed-1"],
          inScope: ["test/**"],
          outOfScope: [],
          acceptance: ["Passed"],
          verifyCommands: [],
          isolation: "worktree",
          maxRepairRounds: 1,
          repairRound: 0,
          contractRevision: 1,
          status: "done",
          planApprovalRequired: false,
          plan: null,
          activeAttemptId: null,
          leaseEpoch: 1,
          authorAgentRef: makeAgentRef(options.workspaceId, "agt-ver-old"),
          authorRole: "verifier",
          evidence: null,
          verdict: null,
          summary: "Verified cleanly.",
          failureStreak: 0,
          createdAt: now - 85_900_000,
          updatedAt: now - 85_800_000,
        },
      },
      leases: {},
      members: {},
      mergeQueue: [],
      approvals: {},
      commSeq: 0,
      captainWakePaused: false,
      captainOutbox: [],
      captainDedupKeys: [],
      sharedNotes: {},
      eventSeq: 2,
      createdAt: now - 86_400_000,
      updatedAt: now - 85_800_000,
    },
    events: [
      {
        seq: 1,
        runId,
        at: now - 86_400_000,
        type: "run.created",
        mode: "contract",
        gate: "risk-gate",
        teamName,
      },
      {
        seq: 2,
        runId,
        at: now - 85_800_000,
        type: "run.state_changed",
        from: "active",
        to: "closed",
        reason: "Delivered cleanly",
      },
    ],
    commLog: [],
    notes: [],
  };
}

export function buildSeededLogs(options: {
  runId: string;
  taskId?: string;
  now?: number;
}): SeededLogEntry[] {
  const now = options.now ?? Date.now();
  const taskId = options.taskId ?? "task-failed";
  return [
    {
      ts: new Date(now - 50_000).toISOString(),
      level: "info",
      scope: "engine",
      event: "run_seeded",
      message: "Seeded active run loaded for L1 mobile-web E2E",
      runId: options.runId,
    },
    {
      ts: new Date(now - 40_000).toISOString(),
      level: "warn",
      scope: "merge",
      event: "merge_conflict_detected",
      message: "Rebase conflict detected on src/router.ts and src/state.ts",
      runId: options.runId,
      taskId,
      role: "integrator",
      details: { conflictFiles: ["src/router.ts", "src/state.ts"] },
    },
    {
      ts: new Date(now - 30_000).toISOString(),
      level: "error",
      scope: "verifier",
      event: "verification_failed",
      message: "pnpm test exited with code 1 on task-failed",
      runId: options.runId,
      taskId,
      role: "engineer-1",
      details: { exitCode: 1, command: "pnpm test" },
    },
  ];
}

/**
 * Generates valid `<orchestrator_inbox>` XML batches matching
 * `packages/paseo-plugin/client/inbox/parseInbox.ts`.
 */
export function buildSeededInboxXml(options: {
  batchId: string;
  runId: string;
  mode: "single-source" | "mixed";
}): string {
  if (options.mode === "single-source") {
    return [
      `<orchestrator_inbox batch_id="${options.batchId}" batch_size="1" run_id="${options.runId}">`,
      `  <member_reports>`,
      `    <report seq="1" kind="progress" role="architect" taskId="task-done" leaseEpoch="1" refs="note:arch-plan">Contract testIDs frozen for M2 mobile web verification</report>`,
      `  </member_reports>`,
      `</orchestrator_inbox>`,
    ].join("\n");
  }
  return [
    `<orchestrator_inbox batch_id="${options.batchId}" batch_size="2" run_id="${options.runId}">`,
    `  <kernel_events>`,
    `    <event seq="8" kind="task.verification_failed" taskId="task-failed">Verification failed with exit code 1</event>`,
    `  </kernel_events>`,
    `  <member_reports>`,
    `    <report seq="1" kind="blocker" role="engineer-1" taskId="task-failed" leaseEpoch="1" refs="note:arch-plan">Rebase conflict on src/router.ts</report>`,
    `  </member_reports>`,
    `  <progress_summary count="1">`,
    `    <item seq="2" kind="done" role="architect" taskId="task-done">Frozen testID spec</item>`,
    `  </progress_summary>`,
    `</orchestrator_inbox>`,
  ].join("\n");
}

/**
 * Patches authoritative Paseo workspace metadata (`orchestrator.teamConfig`).
 * Supports Paseo 0.23.0+ SQLite storage (`<home>/paseo.db`, `workspaces.record_json`)
 * and falls back to legacy `<home>/projects/workspaces.v2.json`. Must be called
 * while the isolated daemon is stopped so Paseo reloads the patched metadata on
 * next start.
 */
export async function patchPaseoWorkspaceMetadata(
  home: string,
  patches: Record<string, SeededWorkspaceTeamConfig>,
): Promise<void> {
  assertIsolatedHome(home);
  const patchEntries = Object.entries(patches);
  if (patchEntries.length === 0) return;

  const dbPath = path.join(home, "paseo.db");
  if (existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath);
    let inTransaction = false;
    try {
      const selectStmt = db.prepare(
        "SELECT record_json FROM workspaces WHERE workspace_id = ?",
      );
      const updateStmt = db.prepare(
        "UPDATE workspaces SET record_json = ? WHERE workspace_id = ?",
      );
      db.exec("BEGIN IMMEDIATE");
      inTransaction = true;
      for (const [workspaceId, teamConfig] of patchEntries) {
        const row = selectStmt.get(workspaceId) as
          | { record_json?: unknown }
          | undefined;
        if (!row || typeof row.record_json !== "string") {
          throw new Error(`Workspace "${workspaceId}" not found in ${dbPath}`);
        }
        const record = JSON.parse(row.record_json) as Record<string, unknown>;
        if (!record || typeof record !== "object" || Array.isArray(record)) {
          throw new Error(
            `Unexpected workspaces.record_json format for "${workspaceId}" in ${dbPath}`,
          );
        }
        const existingMetadata =
          record.metadata &&
          typeof record.metadata === "object" &&
          !Array.isArray(record.metadata)
            ? (record.metadata as Record<string, unknown>)
            : {};
        record.metadata = {
          ...existingMetadata,
          [WORKSPACE_TEAM_METADATA_KEY]: teamConfig,
        };
        updateStmt.run(JSON.stringify(record), workspaceId);
      }
      db.exec("COMMIT");
      inTransaction = false;
      return;
    } catch (error) {
      if (inTransaction) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Preserve the original patch error.
        }
      }
      throw error;
    } finally {
      db.close();
    }
  }

  const wsPath = path.join(home, "projects", "workspaces.v2.json");
  const raw = await readFile(wsPath, "utf8");
  const entries = JSON.parse(raw) as Array<{
    workspaceId?: string;
    metadata?: Record<string, unknown>;
  }>;
  if (!Array.isArray(entries)) {
    throw new Error(`Unexpected workspaces.v2.json format at ${wsPath}`);
  }
  const found = new Set<string>();
  for (const entry of entries) {
    if (typeof entry.workspaceId === "string" && entry.workspaceId in patches) {
      entry.metadata = {
        ...(entry.metadata ?? {}),
        [WORKSPACE_TEAM_METADATA_KEY]: patches[entry.workspaceId],
      };
      found.add(entry.workspaceId);
    }
  }
  for (const workspaceId of Object.keys(patches)) {
    if (!found.has(workspaceId)) {
      throw new Error(`Workspace "${workspaceId}" not found in ${wsPath}`);
    }
  }
  await writeJsonAtomic(wsPath, entries);
}

/**
 * Writes `<home>/.config/baton/workspace-teams.json` cache mirroring the
 * authoritative Paseo workspace metadata.
 */
export async function seedWorkspaceTeamsCache(
  home: string,
  workspaces: Record<string, SeededWorkspaceTeamConfig>,
): Promise<void> {
  assertIsolatedHome(home);
  const cachePath = path.join(home, ".config", "baton", "workspace-teams.json");
  await writeJsonAtomic(cachePath, {
    version: 1,
    workspaces,
  });
}

/**
 * Persists a seeded Run bundle matching `FsStore` layout under
 * `<home>/.config/baton/runs/<runId>/`.
 */
export async function seedRunToStore(
  home: string,
  bundle: SeededRunBundle,
): Promise<void> {
  assertIsolatedHome(home);
  const runDir = path.join(home, ".config", "baton", "runs", bundle.runId);
  await mkdir(runDir, { recursive: true, mode: 0o700 });
  await writeJsonAtomic(path.join(runDir, "snapshot.json"), bundle.snapshot);
  if (bundle.events.length > 0) {
    const content = `${bundle.events.map((e) => JSON.stringify(e)).join("\n")}\n`;
    await writeTextAtomic(path.join(runDir, "events.jsonl"), content);
  }
  if (bundle.commLog.length > 0) {
    const content = `${bundle.commLog.map((e) => JSON.stringify(e)).join("\n")}\n`;
    await writeTextAtomic(path.join(runDir, "comm-log.jsonl"), content);
  }
  for (const note of bundle.notes) {
    await writeTextAtomic(path.join(runDir, "notes", `${note.key}.md`), note.body);
  }
}

/**
 * Writes structured JSONL logs matching `FileOrchestratorLogger` layout under
 * `<home>/.config/baton/logs/orchestrator.log.jsonl`.
 */
export async function seedLogsToFile(
  home: string,
  entries: readonly SeededLogEntry[],
): Promise<void> {
  assertIsolatedHome(home);
  const logPath = path.join(
    home,
    ".config",
    "baton",
    "logs",
    "orchestrator.log.jsonl",
  );
  const content = `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
  await writeTextAtomic(logPath, content);
}
