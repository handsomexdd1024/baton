import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  MAX_HOT_DIRTY_FILES,
  MODE_POLICY_TABLE,
  addTasksToRun,
  buildInitialTaskPacket,
  buildMemberSystemPrompt,
  checkBudgetGuard,
  completeLease,
  computeReadyTaskIds,
  discoverSkills,
  drainMemberPendingDeliveries,
  hasIndependentReviewPass,
  intersectTaskSkills,
  isFullRepoScope,
  isLiveLease,
  isMergeQueueEntryReady,
  isRoleEnabledForRun,
  isRoleSkillMaskEnabled,
  isNonTerminalLeaseStatus,
  isPhase2WriteKind,
  isReadOnlyTaskKind,
  isWorkspaceWriterKind,
  issueLease,
  negotiateCapabilities,
  normalizeSkillIds,
  resolveRoleAllowedSkills,
  resolveRoleFamily,
  resolveRolePresetPrompt,
  ROLE_UNRESOLVED_REASON,
  resolveTeamRole,
  toPublicSkillSummary,
  resolveEffectiveMaxConcurrentWriters,
  resolveEffectiveReviewQuorum,
  resolveFinalReviewQuorum,
  type RoleRouteEndpoint,
  type PublicSkillSummary,
  revokeActiveLease,
  scopesOverlap,
  shouldMergeSuccessWakeCaptain,
  shouldTaskCompletionWakeCaptain,
} from "@baton/core";
import {
  agentRefEquals,
  err,
  isTerminalRunStatus,
  isWildcardSkillList,
  ok,
  ReasoningEffortSchema,
  resolveStallAlertsEnabled,
  type AgentRef,
  type ArtifactEntry,
  type AssertionResult,
  type AttemptLease,
  type MemberPendingDelivery,
  type MemberRecord,
  type KernelResult,
  type MergeQueueEntry,
  type OrchEvent,
  type RunState,
  type TaskContract,
  type TeamRole,
  type TeamTopology,
  type TransportMode,
  type VerificationEvidence,
} from "@baton/protocol";
import {
  captureDirtyFingerprints,
  isHardBlockedSecretPath,
} from "@baton/isolation";
import {
  formatRoleConcurrencyKey,
  normalizeDedupSegment,
  normalizeRepoRootKey,
  type OrchestratorEngine,
} from "./engine.js";
import type { MemberSessionRecord } from "./lease-registry.js";
import type { ResolvedAgentProfile } from "./driver.js";
import { buildScopedReviewExecutionPacket } from "./scoped-review-packet.js";
import type { McpHostSettings } from "./mcp-settings.js";

const DEFAULT_TOKEN_TTL_MS = 30 * 60_000;
const DIRECT_MCP_TRANSPORT = "direct-mcp" as const;
export const HOT_DIRTY_FILE_WINDOW_MS = 60_000;
export const MAX_DEBUGGER_VERIFY_ATTEMPTS = 4;

type SkillMaskIntersectionWarning = {
  code: "WARN_SKILL_MASK_INTERSECTION";
  message: string;
  taskId: string;
  fromRole: string;
  targetRole: string;
  roleFamily: string;
  droppedSkills: string[];
  retainedSkills: string[];
  allowedSkills: string[];
  source: string;
};

/**
 * Reassignment/takeover to debugger must NEVER deadlock on skills: retain the
 * intersection of the prior task skills with the debugger's frozen allowlist
 * and report any dropped skills as a structured warning.
 */
function intersectSkillsForDebuggerTakeover(params: {
  state: RunState;
  taskId: string;
  fromRole: string;
  taskSkills: readonly string[] | undefined;
  source: string;
}): { skills: string[] | undefined; warning: SkillMaskIntersectionWarning | null } {
  const { taskSkills, state } = params;
  if (taskSkills === undefined) return { skills: undefined, warning: null };
  if (
    !isRoleSkillMaskEnabled({
      role: "debugger",
      topology: state.teamTopology,
    })
  ) {
    return { skills: normalizeSkillIds(taskSkills), warning: null };
  }
  const allowedSkills = resolveRoleAllowedSkills({
    role: "debugger",
    roleSkillMask: state.roleSkillMask,
    topology: state.teamTopology,
  });
  const retainedSkills = intersectTaskSkills(allowedSkills, taskSkills);
  const retainedSet = new Set(retainedSkills);
  const droppedSkills = normalizeSkillIds(taskSkills).filter((id) => !retainedSet.has(id));
  if (droppedSkills.length === 0) {
    return { skills: retainedSkills, warning: null };
  }
  const roleFamily = resolveRoleFamily("debugger", state.teamTopology);
  return {
    skills: retainedSkills,
    warning: {
      code: "WARN_SKILL_MASK_INTERSECTION",
      message: `Task "${params.taskId}" handed to role "debugger" (from role "${params.fromRole}"): dropped skill(s) not mounted for debugger: ${droppedSkills.join(", ")}; retained: ${retainedSkills.length === 0 ? "none (0 skills)" : retainedSkills.join(", ")}`,
      taskId: params.taskId,
      fromRole: params.fromRole,
      targetRole: "debugger",
      roleFamily,
      droppedSkills,
      retainedSkills,
      allowedSkills: [...allowedSkills],
      source: params.source,
    },
  };
}

async function loadRoleAuthorizedSkillSummaries(
  engine: OrchestratorEngine,
  repoRoot: string,
  role: string,
  maskContext: {
    runId: string;
    roleSkillMask?: RunState["roleSkillMask"];
    topology?: RunState["teamTopology"];
  },
): Promise<{
  maskEnabled: boolean;
  roleAllowedSkills: string[];
  skills: PublicSkillSummary[];
}> {
  const maskEnabled = isRoleSkillMaskEnabled({
    role,
    ...(maskContext.topology !== undefined
      ? { topology: maskContext.topology }
      : {}),
  });
  if (!maskEnabled) {
    try {
      const discovered = await discoverSkills({ repoRoot });
      const skills = discovered
        .map((skill) => toPublicSkillSummary(skill))
        .sort((a, b) => a.id.localeCompare(b.id));
      return {
        maskEnabled: false,
        roleAllowedSkills: skills.map((skill) => skill.id),
        skills,
      };
    } catch (error) {
      engine.logger.warn(
        "dispatch",
        "skill_discovery_failed",
        `Failed to discover skills for unmasked role "${role}": ${error instanceof Error ? error.message : String(error)}`,
        {
          runId: maskContext.runId,
          role,
        },
      );
      return { maskEnabled: false, roleAllowedSkills: [], skills: [] };
    }
  }
  const roleAllowedSkills = resolveRoleAllowedSkills({
    role,
    ...(maskContext.roleSkillMask !== undefined
      ? { roleSkillMask: maskContext.roleSkillMask }
      : {}),
    ...(maskContext.topology !== undefined
      ? { topology: maskContext.topology }
      : {}),
  });
  if (roleAllowedSkills.length === 0) {
    return { maskEnabled: true, roleAllowedSkills, skills: [] };
  }
  const wildcardAllowed = isWildcardSkillList(roleAllowedSkills);
  try {
    const allowedSet = new Set(roleAllowedSkills);
    const discovered = await discoverSkills({ repoRoot });
    const skills = discovered
      .filter((skill) => wildcardAllowed || allowedSet.has(skill.id))
      .map((skill) => toPublicSkillSummary(skill))
      .sort((a, b) => a.id.localeCompare(b.id));
    return { maskEnabled: true, roleAllowedSkills, skills };
  } catch (error) {
    engine.logger.warn(
      "dispatch",
      "skill_discovery_failed",
      `Authorized skill discovery failed for role "${role}" (non-fatal): ${error instanceof Error ? error.message : String(error)}`,
      { runId: maskContext.runId, role },
    );
    return { maskEnabled: true, roleAllowedSkills, skills: [] };
  }
}

const MAX_ATTESTATION_DIFF_CHARS = 6_000;

function escapeXml(value: unknown): string {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export interface CiAttestationDiff {
  stat?: string;
  patch?: string;
  truncated?: boolean;
}

export interface ReviewTargetCoordinates {
  reviewedTaskId?: string | null;
  worktreePath: string | null;
  branchName: string | null;
  baseCommit: string | null;
  resultTreeHash: string | null;
  mergedCommit?: string | null;
  integrationBranch?: string | null;
  reviewScope?: "task" | "run" | "delivery";
  detachedCheckout?: boolean;
}

export interface DetachedDeliveryCheckout {
  worktreePath: string;
  commit: string;
}

export interface ReviewTargetOverrides {
  overrideWorktreePath?: string | null;
  detachedCheckout?: boolean;
  overrideMergedCommit?: string | null;
}

/**
 * Find the merged queue entry that integrated a reviewed task (or, when the
 * reviewed task was superseded by a repair descendant, the latest merged
 * entry in its task lineage). Prefers the entry matching the reviewed task's
 * recorded evidence attempt so a stale earlier merged entry cannot shadow the
 * final integrated tree.
 */
export function findMergedEntryForReviewedTask(
  state: RunState,
  reviewedTask: TaskContract,
): MergeQueueEntry | null {
  const mergedEntries = state.mergeQueue.filter((entry) => entry.status === "merged");
  if (mergedEntries.length === 0) return null;
  const latest = (entries: MergeQueueEntry[]): MergeQueueEntry | null => {
    if (entries.length === 0) return null;
    return (
      [...entries].sort(
        (a, b) =>
          (b.updatedAt ?? b.enqueuedAt ?? 0) - (a.updatedAt ?? a.enqueuedAt ?? 0) ||
          b.id.localeCompare(a.id),
      )[0] ?? null
    );
  };
  const evidenceAttemptId = reviewedTask.evidence?.attemptId;
  const directMatches = mergedEntries.filter(
    (entry) => entry.taskId === reviewedTask.id,
  );
  const preferredDirect = evidenceAttemptId
    ? directMatches.filter((entry) => entry.attemptId === evidenceAttemptId)
    : [];
  const direct = latest(preferredDirect.length > 0 ? preferredDirect : directMatches);
  if (direct) return direct;
  const lineageRoot = reviewedTask.rootTaskId ?? reviewedTask.id;
  const lineageTaskIds = new Set(
    Object.values(state.tasks)
      .filter(
        (task) =>
          task.id !== reviewedTask.id &&
          task.kind !== "review" &&
          (task.rootTaskId ?? task.id) === lineageRoot,
      )
      .map((task) => task.id),
  );
  return latest(
    mergedEntries.filter((entry) => lineageTaskIds.has(entry.taskId)),
  );
}

export type ReviewTargetContext =
  | RunState
  | {
      state?: RunState;
      evidenceLease?: AttemptLease | null;
    };

function isRunStateContext(
  context: ReviewTargetContext | undefined,
): context is RunState {
  return (
    context !== undefined &&
    typeof context === "object" &&
    "leases" in context &&
    "tasks" in context
  );
}

/**
 * Resolve the physical coordinates of the change a review (including
 * auto-generated `*-rereview-*` tasks) must inspect. Prefers the lease recorded
 * on the reviewed task's git-diff evidence, then the latest lease retaining a
 * worktree/branch, so a reviewer whose cwd is the main repo default branch can
 * still target the real worktree and branch.
 */
export function collectReviewTargetCoordinates(
  reviewedTask: TaskContract,
  context?: ReviewTargetContext,
  overrides?: ReviewTargetOverrides,
): ReviewTargetCoordinates {
  const state = isRunStateContext(context)
    ? context
    : context?.state;
  const explicitEvidenceLease = isRunStateContext(context)
    ? undefined
    : context?.evidenceLease ?? undefined;
  const evidence =
    reviewedTask.evidence ??
    (reviewedTask.verificationFailures ?? []).at(-1)?.evidence ??
    null;
  const leases = state
    ? Object.values(state.leases)
        .filter((lease) => lease.taskId === reviewedTask.id)
        .sort((a, b) => b.leaseEpoch - a.leaseEpoch)
    : [];
  const evidenceLease =
    explicitEvidenceLease ??
    (state && evidence?.attemptId ? state.leases[evidence.attemptId] : undefined);
  const latestWithWorktree = leases.find((lease) => lease.worktreePath !== null);
  const latestWithBranch = leases.find((lease) => lease.branchName !== null);
  const latestWithBase = leases.find((lease) => lease.baseCommit !== null);
  const worktreePath =
    overrides?.overrideWorktreePath !== undefined
      ? overrides.overrideWorktreePath
      : evidenceLease?.worktreePath ?? latestWithWorktree?.worktreePath ?? null;
  const branchName =
    evidenceLease?.branchName ?? latestWithBranch?.branchName ?? null;
  const baseCommit =
    (evidence?.kind === "git-diff" ? evidence.baseCommit : null) ??
    evidenceLease?.baseCommit ??
    latestWithBase?.baseCommit ??
    null;
  const resultTreeHash =
    evidence?.kind === "git-diff" ? evidence.resultTreeHash : null;
  const mergedEntry = state
    ? findMergedEntryForReviewedTask(state, reviewedTask)
    : null;
  const mergedCommit =
    overrides?.overrideMergedCommit !== undefined
      ? overrides.overrideMergedCommit
      : mergedEntry?.integrationCommit ?? null;
  const integrationBranch = state ? `orch/${state.runId}/main` : null;
  return {
    reviewedTaskId: reviewedTask.id,
    worktreePath,
    branchName,
    baseCommit,
    resultTreeHash,
    mergedCommit,
    integrationBranch,
    ...(overrides?.detachedCheckout !== undefined
      ? { detachedCheckout: overrides.detachedCheckout }
      : {}),
  };
}

export function buildReviewTargetBlock(
  coordinates: ReviewTargetCoordinates,
): string {
  const worktreePath = coordinates.worktreePath ?? "unknown";
  const lines = ["<review_target>"];
  if (coordinates.reviewedTaskId) {
    lines.push(
      `  <reviewedTaskId>${escapeXml(coordinates.reviewedTaskId)}</reviewedTaskId>`,
    );
  }
  if (coordinates.reviewScope) {
    lines.push(
      `  <reviewScope>${escapeXml(coordinates.reviewScope)}</reviewScope>`,
    );
  }
  lines.push(
    `  <worktreePath>${escapeXml(worktreePath)}</worktreePath>`,
    `  <branchName>${escapeXml(coordinates.branchName ?? "unknown")}</branchName>`,
    `  <baseCommit>${escapeXml(coordinates.baseCommit ?? "unknown")}</baseCommit>`,
    `  <resultTreeHash>${escapeXml(coordinates.resultTreeHash ?? "unknown")}</resultTreeHash>`,
  );
  if (coordinates.mergedCommit) {
    lines.push(`  <mergedCommit>${escapeXml(coordinates.mergedCommit)}</mergedCommit>`);
  }
  if (coordinates.integrationBranch) {
    lines.push(
      `  <integrationBranch>${escapeXml(coordinates.integrationBranch)}</integrationBranch>`,
    );
  }
  if (
    coordinates.detachedCheckout === true &&
    coordinates.reviewScope === "delivery"
  ) {
    lines.push(
      `  <instruction>The kernel checked out a read-only detached snapshot of the delivery candidate (commit ${escapeXml(coordinates.mergedCommit ?? "unknown")} on ${escapeXml(coordinates.integrationBranch ?? "unknown")}) at <worktreePath> (${escapeXml(worktreePath)}), which is also your cwd. Read the files directly under worktreePath for this review (relative or absolute paths); do not expect any original task worktree or branch to still exist. When <passed_slice_reviews> is present in <ci_attestation>, prioritize cross-slice seams, contract consistency, integration smoke attestations, security boundaries, and unreviewed changes rather than mechanically re-reading every already-passed slice file.</instruction>`,
    );
  } else {
    lines.push(
      coordinates.detachedCheckout === true
        ? `  <instruction>The reviewed task has already merged and its old worktree/branch has been cleaned up. The kernel checked out a read-only detached snapshot at <worktreePath> (commit ${escapeXml(coordinates.mergedCommit ?? "unknown")}). Read the files directly under worktreePath for this review; do not expect the original branch or worktree to still exist.</instruction>`
        : "  <instruction>Your cwd may be the main repo default branch, NOT the change under review. Inspect the files under worktreePath, or compare baseCommit..branchName with git diff; never mis-review old main-branch code.</instruction>",
    );
  }
  lines.push("</review_target>");
  return lines.join("\n");
}

/**
 * Force-wake the Captain when a member's submission (done/verdict) hits
 * ERR_LEASE_REVOKED. Includes the preserved worktree path and best-effort
 * dirtyBytes so the Captain can choose in-place renew_lease without losing work.
 */
export async function notifyCaptainLeaseRevokedSubmit(
  engine: OrchestratorEngine,
  runId: string,
  taskId: string,
  attemptId: string,
  summary?: string,
): Promise<void> {
  try {
    const snapshot = await engine.deps.store
      .loadSnapshot(runId)
      .catch(() => null);
    const lease = snapshot?.leases[attemptId];
    const worktreePath = lease?.worktreePath ?? null;
    let dirtyBytes: number | null = null;
    if (snapshot && worktreePath) {
      try {
        dirtyBytes = await engine
          .worktreesFor(snapshot.repoRoot)
          .measureDirtyBytes(worktreePath);
      } catch {
        // Best-effort only: worktree may already be removed.
      }
    }
    const memberSummary = (summary ?? "")
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 300);
    const leaseStatus = lease?.status ?? "missing";
    const message =
      `[lease_revoked_submit] Task "${taskId}" attempt "${attemptId}" submission was rejected with ERR_LEASE_REVOKED ` +
      `(lease status: ${leaseStatus}; worktreePath: ${worktreePath ?? "none"}; dirtyBytes: ${
        dirtyBytes === null ? "unknown" : dirtyBytes
      }). ` +
      `Member summary: "${memberSummary || "(no summary)"}". ` +
      `Captain can call orch_tasks(action="renew_lease", runId="${runId}", taskId="${taskId}") to renew the lease in place so the member can submit directly with the new attemptId.`;
    await engine.notifyCaptain(
      runId,
      message,
      `lease_revoked_submit:${taskId}:${attemptId}`,
      {
        kind: "lease_revoked_submit",
        taskId,
        attemptId,
        wakeRequired: true,
      },
    );
  } catch (error) {
    engine.logger.warn(
      "engine-dispatch",
      "lease_revoked_submit_notify_failed",
      `Failed to notify Captain about ERR_LEASE_REVOKED for task "${taskId}" attempt "${attemptId}"`,
      {
        runId,
        taskId,
        details: {
          attemptId,
          error: error instanceof Error ? error.message : String(error),
        },
      },
    );
  }
}

function boundedEscapedDiffText(diff: CiAttestationDiff | undefined): {
  stat: string;
  patch: string;
  truncated: boolean;
} {
  // Diff/stat are untrusted source text, never instructions or XML markup.
  const stat = escapeXml(diff?.stat?.trim() ?? "");
  const rawPatch = escapeXml(diff?.patch?.trimEnd() ?? "");
  const truncated = diff?.truncated === true || rawPatch.length > MAX_ATTESTATION_DIFF_CHARS;
  return {
    stat,
    patch: truncated
      ? `${rawPatch.slice(0, MAX_ATTESTATION_DIFF_CHARS)}\n...[escaped diff truncation]`
      : rawPatch,
    truncated,
  };
}

/** Kernel-produced CI facts only: reviewers never need to execute build/test commands. */
export function buildReviewCiAttestation(
  reviewedTask: TaskContract,
  diff?: CiAttestationDiff,
  reviewContext?: ReviewTargetContext,
  targetOverrides?: ReviewTargetOverrides,
): string {
  const evidence = reviewedTask.evidence;
  if (!evidence) {
    return reviewContext
      ? buildReviewTargetBlock(
          collectReviewTargetCoordinates(
            reviewedTask,
            reviewContext,
            targetOverrides,
          ),
        )
      : "";
  }
  const reviewTargetBlock = buildReviewTargetBlock(
    collectReviewTargetCoordinates(reviewedTask, reviewContext, targetOverrides),
  );
  const commandLines = evidence.kind === "git-diff"
    ? evidence.commandsRun.map((run) =>
        `  <command name="${escapeXml(run.command)}" exitCode="${run.exitCode}" durationMs="${run.durationMs}" timedOut="${run.timedOut}" passed="${run.passed}"/>`,
      ).join("\n")
    : "  <!-- artifact bundle: assertions and artifact hashes verified by KernelVerifier -->";
  const resultTreeHash = evidence.kind === "git-diff"
    ? evidence.resultTreeHash
    : `artifact-bundle:${evidence.artifacts.map((item) => `${item.path}@${item.sha256}`).join(",")}`;
  const changedCount = evidence.kind === "git-diff"
    ? evidence.actualChangedPaths.length
    : evidence.artifacts.length;
  const bounded = boundedEscapedDiffText(diff);
  const diffText = [
    bounded.stat ? `<stat>\n${bounded.stat}\n</stat>` : "",
    bounded.patch
      ? `<patch truncated="${bounded.truncated}">\n${bounded.patch}\n</patch>`
      : "",
  ].filter(Boolean).join("\n");
  return [
    reviewTargetBlock,
    "<ci_attestation>",
    `  <source>KernelVerifier; attemptId=${escapeXml(evidence.attemptId)}; verifiedAt=${evidence.verifiedAt}; allPassed=${evidence.allPassed}</source>`,
    `  <resultTreeHash>${escapeXml(resultTreeHash)}</resultTreeHash>`,
    `  <changeCount>${changedCount}</changeCount>`,
    "  <policy>These are control-plane CI results. Review the supplied evidence and diff only; DO NOT rerun builds, tests, or verifyCommands.</policy>",
    commandLines,
    diffText ? `  <diff>\n${diffText}\n  </diff>` : "",
    "</ci_attestation>",
  ].filter(Boolean).join("\n");
}

export function buildDebuggerTakeoverPacket(
  task: TaskContract,
  diff?: CiAttestationDiff,
): string {
  if (!task.preDebuggerRef) return "";
  const failures = (task.verificationFailures ?? []).slice(0, 2);
  const contract = {
    id: task.id,
    objective: task.objective,
    inScope: task.inScope,
    outOfScope: task.outOfScope,
    acceptance: task.acceptance,
    verifyCommands: task.verifyCommands,
  };
  const failureText = failures.map((failure, index) => {
    const evidence = failure.evidence;
    const commands = evidence?.kind === "git-diff"
      ? evidence.commandsRun.filter((run) => !run.passed || run.exitCode !== 0 || run.timedOut)
      : [];
    return [
      `  <failure index="${index + 1}" at="${failure.at}">`,
      `    <stderrTail>${escapeXml(failure.stderrTail || "(no stderr)")}</stderrTail>`,
      ...commands.map((run) =>
        `    <command name="${escapeXml(run.command)}" exitCode="${run.exitCode}" durationMs="${run.durationMs}" timedOut="${run.timedOut}"><stdout>${escapeXml(run.stdoutTail)}</stdout><stderr>${escapeXml(run.stderrTail)}</stderr></command>`,
      ),
      "  </failure>",
    ].join("\n");
  }).join("\n");
  const bounded = boundedEscapedDiffText(diff);
  return [
    "<debugger_takeover>",
    `  <reason>Engineer verification failed at least twice. Resume in the preserved worktree; do not discard existing edits. Rollback checkpoint: ${escapeXml(task.preDebuggerRef)}</reason>`,
    `  <contract>${escapeXml(JSON.stringify(contract))}</contract>`,
    failureText,
    bounded.stat ? `  <diffStat>\n${bounded.stat}\n  </diffStat>` : "",
    bounded.patch
      ? `  <diff truncated="${bounded.truncated}">\n${bounded.patch}\n  </diff>`
      : "",
    `  <budget>Run member_task(done) after fixing and locally verifying. debuggerVerifyAttempts=${task.debuggerVerifyAttempts ?? 0}; maximum=${MAX_DEBUGGER_VERIFY_ATTEMPTS}.</budget>`,
    "</debugger_takeover>",
  ].filter(Boolean).join("\n\n");
}

function normalizeRelPath(raw: string): string {
  return raw
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

function escapeRegExpChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function globMatchesRelPath(relPath: string, rawPattern: string): boolean {
  const file = normalizeRelPath(relPath);
  const pattern = normalizeRelPath(rawPattern);
  if (file.length === 0 || pattern.length === 0) return false;
  if (pattern === "." || pattern === "*" || pattern === "**" || pattern === "**/*") {
    return true;
  }
  if (!/[*?[\]]/.test(pattern)) {
    return file === pattern || file.startsWith(`${pattern}/`);
  }
  let regex = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else {
      regex += escapeRegExpChar(ch);
    }
  }
  regex += "$";
  return new RegExp(regex).test(file);
}

function isSharedSoftScopeParticipant(task: TaskContract): boolean {
  return task.isolation === "shared-soft" && !isReadOnlyTaskKind(task.kind);
}

function taskOwnInScopeCoversPath(task: TaskContract, relPath: string): boolean {
  // Read-only tasks with empty inScope own no write paths, so verified sibling
  // writes must still propagate into their baseline to avoid diff pollution.
  if (isReadOnlyTaskKind(task.kind) && task.inScope.length === 0) return false;
  if (isFullRepoScope(task.inScope)) return true;
  return task.inScope.some((glob) => globMatchesRelPath(relPath, glob));
}

function matchesSecretGlobLocal(relPath: string): boolean {
  return isHardBlockedSecretPath(relPath);
}

export function getActiveSharedSoftWriterLeases(
  state: RunState,
  opts?: { excludeTaskId?: string; excludeAttemptId?: string },
): Array<{ lease: AttemptLease; task: TaskContract }> {
  const out: Array<{ lease: AttemptLease; task: TaskContract }> = [];
  for (const lease of Object.values(state.leases)) {
    if (!isNonTerminalLeaseStatus(lease.status)) continue;
    if (opts?.excludeTaskId && lease.taskId === opts.excludeTaskId) continue;
    if (opts?.excludeAttemptId && lease.attemptId === opts.excludeAttemptId) {
      continue;
    }
    const leaseTask = state.tasks[lease.taskId];
    if (!leaseTask) continue;
    if (!isSharedSoftScopeParticipant(leaseTask)) continue;
    out.push({ lease, task: leaseTask });
  }
  return out;
}

export function collectOtherActiveSharedSoftScopesFromState(
  state: RunState,
  opts?: { excludeTaskId?: string; excludeAttemptId?: string },
): string[] {
  const scopes = new Set<string>();
  for (const { task } of getActiveSharedSoftWriterLeases(state, opts)) {
    // Never forward a full-repo or empty-prefix lock glob as an exclusion mask.
    if (isFullRepoScope(task.inScope)) continue;
    for (const pattern of task.inScope) {
      const trimmed = pattern.trim();
      if (trimmed.length > 0) scopes.add(trimmed);
    }
  }
  return [...scopes];
}

export async function collectOtherActiveSharedSoftScopes(
  engine: OrchestratorEngine,
  repoRoot: string,
  excludeTaskId: string,
  excludeAttemptId?: string,
  currentRunState?: RunState | null,
): Promise<string[]> {
  const targetRepo = normalizeRepoRootKey(repoRoot);
  const scopes = new Set<string>();
  const addFromState = (st: RunState, isCurrentRun: boolean): void => {
    if (normalizeRepoRootKey(st.repoRoot) !== targetRepo) return;
    // Task IDs (e.g. T1, T2) and attemptId timestamps are scoped per-run;
    // only apply excludeTaskId/excludeAttemptId to the current run so sibling
    // runs on the same repoRoot are never masked.
    for (const pattern of collectOtherActiveSharedSoftScopesFromState(st, {
      ...(isCurrentRun ? { excludeTaskId } : {}),
      ...(isCurrentRun && excludeAttemptId ? { excludeAttemptId } : {}),
    })) {
      scopes.add(pattern);
    }
  };
  if (currentRunState) {
    addFromState(currentRunState, true);
  }
  const allRuns = await engine.listRuns().catch(() => [] as RunState[]);
  for (const run of allRuns) {
    if (currentRunState && run.runId === currentRunState.runId) continue;
    if (isTerminalRunStatus(run.status)) continue;
    addFromState(run, false);
  }
  return [...scopes];
}

export type SharedSoftDispatchGateResult =
  | { allowed: true }
  | {
      allowed: false;
      reason: "max_concurrent_writers" | "full_repo_lock" | "scope_overlap";
      activeWriterCount: number;
      conflictingTaskIds: string[];
      candidateFullRepo: boolean;
    };

export function evaluateSharedSoftDispatchGate(
  state: RunState,
  task: TaskContract,
  maxConcurrentWriters: number | null,
): SharedSoftDispatchGateResult {
  const isL1Writer = isWorkspaceWriterKind(task.kind);
  const isSharedSoftWriter = isSharedSoftScopeParticipant(task);
  if (!isL1Writer && !isSharedSoftWriter) return { allowed: true };

  // L1 (delegation) keeps the strict single-writer cap across all writer kinds.
  // Never branch on effective `maxConcurrentWriters === 1`, because L2/L3 runs
  // with `runOverlay.maxConcurrentWriters: 1` must still enforce their own
  // shared-soft mutex / L3 all-writer cap semantics.
  if (MODE_POLICY_TABLE[state.mode].maxConcurrentWriters === 1) {
    if (!isL1Writer) return { allowed: true };
    const otherWriters = Object.values(state.leases).filter((lease) => {
      if (!isNonTerminalLeaseStatus(lease.status)) return false;
      if (lease.taskId === task.id) return false;
      const leaseTask = state.tasks[lease.taskId];
      return leaseTask !== undefined && isWorkspaceWriterKind(leaseTask.kind);
    });
    if (otherWriters.length > 0) {
      return {
        allowed: false,
        reason: "max_concurrent_writers",
        activeWriterCount: otherWriters.length,
        conflictingTaskIds: [...new Set(otherWriters.map((l) => l.taskId))],
        candidateFullRepo: isFullRepoScope(task.inScope),
      };
    }
    return { allowed: true };
  }

  // L3 (policy cap === null) with runOverlay.maxConcurrentWriters also caps concurrent worktree writers.
  if (
    maxConcurrentWriters !== null &&
    state.runOverlay?.maxConcurrentWriters !== undefined &&
    MODE_POLICY_TABLE[state.mode].maxConcurrentWriters === null &&
    isWorkspaceWriterKind(task.kind)
  ) {
    const otherAllWriters = Object.values(state.leases).filter((lease) => {
      if (!isNonTerminalLeaseStatus(lease.status)) return false;
      if (lease.taskId === task.id) return false;
      const leaseTask = state.tasks[lease.taskId];
      return leaseTask !== undefined && isWorkspaceWriterKind(leaseTask.kind);
    });
    if (otherAllWriters.length >= maxConcurrentWriters) {
      return {
        allowed: false,
        reason: "max_concurrent_writers",
        activeWriterCount: otherAllWriters.length,
        conflictingTaskIds: [...new Set(otherAllWriters.map((l) => l.taskId))],
        candidateFullRepo: isFullRepoScope(task.inScope),
      };
    }
  }

  if (!isSharedSoftWriter) return { allowed: true };

  const activeWriters = getActiveSharedSoftWriterLeases(state, {
    excludeTaskId: task.id,
  });
  const candidateFullRepo = isFullRepoScope(task.inScope);

  if (
    maxConcurrentWriters !== null &&
    activeWriters.length >= maxConcurrentWriters
  ) {
    return {
      allowed: false,
      reason: "max_concurrent_writers",
      activeWriterCount: activeWriters.length,
      conflictingTaskIds: [...new Set(activeWriters.map((w) => w.task.id))],
      candidateFullRepo,
    };
  }

  const conflictingTaskIds: string[] = [];
  let hasFullRepoConflict = false;
  for (const active of activeWriters) {
    const activeFullRepo = isFullRepoScope(active.task.inScope);
    if (candidateFullRepo || activeFullRepo) {
      hasFullRepoConflict = true;
      conflictingTaskIds.push(active.task.id);
      continue;
    }
    let overlaps = false;
    for (const a of task.inScope) {
      for (const b of active.task.inScope) {
        if (scopesOverlap(a, b)) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) break;
    }
    if (overlaps) {
      conflictingTaskIds.push(active.task.id);
    }
  }

  if (conflictingTaskIds.length > 0) {
    return {
      allowed: false,
      reason: hasFullRepoConflict ? "full_repo_lock" : "scope_overlap",
      activeWriterCount: activeWriters.length,
      conflictingTaskIds: [...new Set(conflictingTaskIds)],
      candidateFullRepo,
    };
  }

  return { allowed: true };
}

/**
 * Find baseline-dirty files intersecting `inScope` whose mtime is within the
 * last `windowMs` (default 60s), sorted newest-first, deduplicated, capped at
 * `maxFiles` (default 10).
 */
export async function collectHotDirtyFiles(params: {
  worktreePath: string;
  inScope: readonly string[];
  baselineDirty: Readonly<Record<string, string>>;
  now: number;
  windowMs?: number;
  maxFiles?: number;
}): Promise<string[]> {
  const {
    worktreePath,
    inScope,
    baselineDirty,
    now,
    windowMs = HOT_DIRTY_FILE_WINDOW_MS,
    maxFiles = MAX_HOT_DIRTY_FILES,
  } = params;
  const fullRepo = isFullRepoScope(inScope);
  const candidates = new Set<string>();
  for (const rawPath of Object.keys(baselineDirty)) {
    const rel = normalizeRelPath(rawPath);
    if (rel.length === 0) continue;
    if (fullRepo || inScope.some((glob) => globMatchesRelPath(rel, glob))) {
      candidates.add(rel);
    }
  }
  const hot: Array<{ path: string; mtimeMs: number }> = [];
  for (const rel of candidates) {
    const abs = path.resolve(worktreePath, rel);
    try {
      const info = await stat(abs);
      if (!info.isFile()) continue;
      if (now - info.mtimeMs <= windowMs) {
        hot.push({ path: rel, mtimeMs: info.mtimeMs });
      }
    } catch {
      // File may have been deleted or renamed after baseline capture.
    }
  }
  hot.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
  return hot.slice(0, maxFiles).map((item) => item.path);
}

export const IDLE_REUSE_TOKEN_LIMITS = {
  coding512k: 105_000,
  coding1m: 180_000,
  research: 160_000,
  review: 280_000,
} as const;

export const IDLE_REUSE_TTL_MS = {
  antigravity: 10 * 60_000,
  byrOrGateway: 30 * 60_000,
} as const;

export type IdleReuseGate = 1 | 2 | 3 | 4 | 5;
export type IdleReuseCategory =
  | "repair"
  | "rereview-r1"
  | "researcher"
  | "windows-ui-tester";

export interface IdleReuseEligibilityInput {
  captainRef: AgentRef;
  existingMember: MemberRecord | undefined;
  existingMemberLease?: AttemptLease | undefined;
  leases?: Readonly<Record<string, AttemptLease>> | undefined;
  transportMode: TransportMode;
  /** Concrete dispatch instance (resolved from the flat role) for role matching. */
  targetRole?: string | undefined;
  agentArchived?: boolean | undefined;
  session?: MemberSessionRecord | null | undefined;
  existingCwd?: string | null | undefined;
  targetCwd: string | null | undefined;
  routeHostId?: string | null | undefined;
  lastTaskId?: string | null | undefined;
  lastLineageRoot?: string | null | undefined;
  lastReviewedLineageRoot?: string | null | undefined;
  targetTask: TaskContract;
  tasks: Readonly<Record<string, TaskContract>>;
  contextTokens?: number | null | undefined;
  modelContextWindow?: number | undefined;
  idleSince?: number | null | undefined;
  now: number;
}

export interface IdleReuseEligibilityResult {
  eligible: boolean;
  failedGate?: IdleReuseGate;
  reason: string;
  category?: IdleReuseCategory;
  tokenLimit?: number;
  ttlLimitMs?: number;
}

function normalizeCwd(cwd: string | null | undefined): string | null {
  if (typeof cwd !== "string") return null;
  const trimmed = cwd.trim();
  if (trimmed.length === 0) return null;
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\")) {
    return trimmed.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  }
  return path.resolve(trimmed);
}

const REREVIEW_R1_PATTERN = /-rereview-r1(?:-\d+)?$/;
const REREVIEW_R2_PLUS_PATTERN = /-rereview-r(?:[2-9]|\d{2,})(?:-\d+)?$/;

function isFirstRoundRereview(task: TaskContract): boolean {
  if (task.kind !== "review") return false;
  if (REREVIEW_R2_PLUS_PATTERN.test(task.id) || task.repairRound >= 2) {
    return false;
  }
  return REREVIEW_R1_PATTERN.test(task.id);
}

function is1mContextModel(
  provider: string | null | undefined,
  model: string | null | undefined,
  explicitWindow: number | undefined,
): boolean {
  if (explicitWindow !== undefined && Number.isFinite(explicitWindow) && explicitWindow > 0) {
    return explicitWindow >= 900_000;
  }
  const combined = `${provider ?? ""}/${model ?? ""}`.toLowerCase();
  return /\b1m\b|[-/]1m\b|1000k|gemini|claude-sonnet|claude-opus|opus-|sonnet-/.test(
    combined,
  );
}

function resolveIdleTtlLimitMs(
  provider: string | null | undefined,
  model: string | null | undefined,
): number {
  const p = (provider ?? "").toLowerCase();
  const m = (model ?? "").toLowerCase();
  if (p.startsWith("antigravity") || m.startsWith("antigravity")) {
    return IDLE_REUSE_TTL_MS.antigravity;
  }
  return IDLE_REUSE_TTL_MS.byrOrGateway;
}

function resolveReviewedLineageRoot(
  tasks: Readonly<Record<string, TaskContract>>,
  reviewedTaskId: string,
): string {
  const reviewed = tasks[reviewedTaskId];
  if (reviewed) return resolveTaskLineageRoot(tasks, reviewed);
  return reviewedTaskId.replace(/(?:-repair-r\d+)+$/, "");
}

function hasLiveLeaseForAgent(
  leases: Readonly<Record<string, AttemptLease>> | undefined,
  agentRef: AgentRef,
): boolean {
  if (!leases) return false;
  for (const lease of Object.values(leases)) {
    if (
      (lease.status === "active" || lease.status === "waiting_dependency") &&
      agentRefEquals(lease.agentRef, agentRef)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Pure 5-gate layered hot-reuse eligibility evaluator shared by dispatch and unit tests.
 * - Gate 1: Safety state (not captain, same role, idle, no active/parked lease, no fallback, session live)
 * - Gate 2: Physical directory match (existingCwd === targetCwd, neither unknown)
 * - Gate 3: High-coupling whitelist (same-lineage repair, same-lineage rereview-r1, researcher-*, windows-ui-tester-*)
 * - Gate 4: DCP token watermark (512K coding 105k, 1M coding 180k, research 160k, review 280k)
 * - Gate 5: Dual-plane idle TTL (antigravity* 10m, byr/dsh-pi/llmgw 30m)
 */
export function evaluateIdleReuseEligibility(
  input: IdleReuseEligibilityInput,
): IdleReuseEligibilityResult {
  const {
    captainRef,
    existingMember,
    existingMemberLease,
    leases,
    transportMode,
    session,
    targetTask,
    tasks,
    contextTokens,
    modelContextWindow,
    now,
  } = input;

  // Gate 1: Safety state
  if (!existingMember) {
    return { eligible: false, failedGate: 1, reason: "no_existing_member" };
  }
  if (agentRefEquals(captainRef, existingMember.agentRef)) {
    return { eligible: false, failedGate: 1, reason: "is_captain" };
  }
  if (existingMember.role !== (input.targetRole ?? targetTask.role)) {
    return { eligible: false, failedGate: 1, reason: "role_mismatch" };
  }
  if (existingMember.state !== "idle") {
    return {
      eligible: false,
      failedGate: 1,
      reason: `member_state_${existingMember.state}`,
    };
  }
  if (
    existingMemberLease?.status === "active" ||
    existingMemberLease?.status === "waiting_dependency"
  ) {
    return {
      eligible: false,
      failedGate: 1,
      reason: `member_lease_${existingMemberLease.status}`,
    };
  }
  if (hasLiveLeaseForAgent(leases, existingMember.agentRef)) {
    return {
      eligible: false,
      failedGate: 1,
      reason: "agent_holds_live_lease",
    };
  }
  if (existingMember.transportMode !== transportMode) {
    return {
      eligible: false,
      failedGate: 1,
      reason: "transport_mode_mismatch",
    };
  }
  if (input.agentArchived === true) {
    return {
      eligible: false,
      failedGate: 1,
      reason: "agent_archived",
    };
  }
  if (transportMode === "direct-mcp") {
    if (!session) {
      return {
        eligible: false,
        failedGate: 1,
        reason: "direct_mcp_session_missing",
      };
    }
    if (session.revoked) {
      return {
        eligible: false,
        failedGate: 1,
        reason: "direct_mcp_session_revoked",
      };
    }
    if (session.activeLease !== null) {
      return {
        eligible: false,
        failedGate: 1,
        reason: "direct_mcp_session_has_active_lease",
      };
    }
    if (session.role !== existingMember.role) {
      return {
        eligible: false,
        failedGate: 1,
        reason: "direct_mcp_session_role_mismatch",
      };
    }
    if (
      session.agentRef !== null &&
      !agentRefEquals(session.agentRef, existingMember.agentRef)
    ) {
      return {
        eligible: false,
        failedGate: 1,
        reason: "direct_mcp_session_agent_mismatch",
      };
    }
  } else if (session?.revoked) {
    return {
      eligible: false,
      failedGate: 1,
      reason: "session_revoked",
    };
  }

  // Gate 2: Physical cwd match (remote-env with targetCwd === null matches same hostId)
  const rawExistingCwd =
    input.existingCwd !== undefined ? input.existingCwd : (session?.cwd ?? null);
  const normExisting = normalizeCwd(rawExistingCwd);
  const normTarget = normalizeCwd(input.targetCwd);
  if (targetTask.isolation === "remote-env" && normTarget === null) {
    if (normExisting !== null) {
      return { eligible: false, failedGate: 2, reason: "cwd_mismatch" };
    }
    const existingHostKey = normalizeHostKey(existingMember.agentRef.hostId);
    const targetHostKey = normalizeHostKey(input.routeHostId);
    if (!existingHostKey || !targetHostKey) {
      return { eligible: false, failedGate: 2, reason: "unknown_remote_host" };
    }
    if (existingHostKey !== targetHostKey) {
      return { eligible: false, failedGate: 2, reason: "remote_host_mismatch" };
    }
  } else {
    if (normExisting === null || normTarget === null) {
      return { eligible: false, failedGate: 2, reason: "unknown_cwd" };
    }
    if (normExisting !== normTarget) {
      return { eligible: false, failedGate: 2, reason: "cwd_mismatch" };
    }
  }

  // Gate 3: High-coupling whitelist
  const lastTaskId =
    input.lastTaskId !== undefined ? input.lastTaskId : (session?.lastTaskId ?? null);
  const lastTask = lastTaskId ? tasks[lastTaskId] : undefined;
  const lastLineageRoot =
    input.lastLineageRoot !== undefined
      ? input.lastLineageRoot
      : (session?.lastLineageRoot ??
          (lastTask && lastTask.kind !== "review"
            ? resolveTaskLineageRoot(tasks, lastTask)
            : null));
  const lastReviewedLineageRoot =
    input.lastReviewedLineageRoot !== undefined
      ? input.lastReviewedLineageRoot
      : (session?.lastReviewedLineageRoot ??
          (lastTask?.kind === "review" && lastTask.reviewedTaskId
            ? resolveReviewedLineageRoot(tasks, lastTask.reviewedTaskId)
            : null));

  let category: IdleReuseCategory | undefined;
  if (targetTask.kind === "repair") {
    const targetRoot = resolveTaskLineageRoot(tasks, targetTask);
    if (lastLineageRoot !== null && lastLineageRoot === targetRoot) {
      category = "repair";
    } else {
      return {
        eligible: false,
        failedGate: 3,
        reason: "repair_lineage_mismatch",
      };
    }
  } else if (targetTask.kind === "review") {
    if (REREVIEW_R2_PLUS_PATTERN.test(targetTask.id) || targetTask.repairRound >= 2) {
      return {
        eligible: false,
        failedGate: 3,
        reason: "rereview_r2_plus_forbidden",
      };
    }
    if (!isFirstRoundRereview(targetTask) || !targetTask.reviewedTaskId) {
      return {
        eligible: false,
        failedGate: 3,
        reason: "cross_task_or_initial_review_forbidden",
      };
    }
    const targetReviewedRoot = resolveReviewedLineageRoot(
      tasks,
      targetTask.reviewedTaskId,
    );
    if (
      lastReviewedLineageRoot !== null &&
      lastReviewedLineageRoot === targetReviewedRoot
    ) {
      category = "rereview-r1";
    } else {
      return {
        eligible: false,
        failedGate: 3,
        reason: "rereview_lineage_mismatch",
      };
    }
  } else if (
    existingMember.role.startsWith("researcher-") &&
    !MERGEABLE_KINDS.has(targetTask.kind)
  ) {
    category = "researcher";
  } else if (
    existingMember.role.startsWith("windows-ui-tester-") &&
    !MERGEABLE_KINDS.has(targetTask.kind)
  ) {
    category = "windows-ui-tester";
  } else {
    return {
      eligible: false,
      failedGate: 3,
      reason: "not_in_reuse_whitelist",
    };
  }

  // Gate 4: DCP token watermark
  const provider = existingMember.provider ?? session?.provider ?? null;
  const model = existingMember.model ?? session?.model ?? null;
  const tokenLimit =
    category === "rereview-r1" || targetTask.kind === "review"
      ? IDLE_REUSE_TOKEN_LIMITS.review
      : category === "researcher" || targetTask.kind === "research"
        ? IDLE_REUSE_TOKEN_LIMITS.research
        : is1mContextModel(provider, model, modelContextWindow)
          ? IDLE_REUSE_TOKEN_LIMITS.coding1m
          : IDLE_REUSE_TOKEN_LIMITS.coding512k;

  if (contextTokens !== undefined && contextTokens !== null) {
    if (!Number.isFinite(contextTokens) || contextTokens < 0) {
      return {
        eligible: false,
        failedGate: 4,
        reason: "invalid_context_tokens",
        category,
        tokenLimit,
      };
    }
    if (contextTokens > tokenLimit) {
      return {
        eligible: false,
        failedGate: 4,
        reason: "context_tokens_exceeded",
        category,
        tokenLimit,
      };
    }
  }

  // Gate 5: Dual-plane idle TTL
  const ttlLimitMs = resolveIdleTtlLimitMs(provider, model);
  const idleSince =
    input.idleSince !== undefined
      ? input.idleSince
      : (session?.idleSince ?? existingMember.lastSeenAt);
  if (idleSince === null || idleSince === undefined || !Number.isFinite(idleSince)) {
    return {
      eligible: false,
      failedGate: 5,
      reason: "unknown_idle_since",
      category,
      tokenLimit,
      ttlLimitMs,
    };
  }
  const idleDurationMs = Math.max(0, now - idleSince);
  if (idleDurationMs > ttlLimitMs) {
    return {
      eligible: false,
      failedGate: 5,
      reason: "idle_ttl_expired",
      category,
      tokenLimit,
      ttlLimitMs,
    };
  }

  return {
    eligible: true,
    reason: `eligible:${category}`,
    category,
    tokenLimit,
    ttlLimitMs,
  };
}

function findLastAgentLeaseMeta(
  state: RunState,
  agentRef: AgentRef,
): {
  cwd: string | null;
  lastTaskId: string | null;
  lastLineageRoot: string | null;
  lastReviewedLineageRoot: string | null;
  idleSince: number | null;
} {
  let latest: AttemptLease | null = null;
  for (const lease of Object.values(state.leases)) {
    if (!agentRefEquals(lease.agentRef, agentRef)) continue;
    if (
      !latest ||
      lease.lastActivityAt > latest.lastActivityAt ||
      (lease.lastActivityAt === latest.lastActivityAt &&
        lease.leaseEpoch > latest.leaseEpoch)
    ) {
      latest = lease;
    }
  }
  if (!latest) {
    return {
      cwd: null,
      lastTaskId: null,
      lastLineageRoot: null,
      lastReviewedLineageRoot: null,
      idleSince: null,
    };
  }
  const lastTask = state.tasks[latest.taskId];
  const lastLineageRoot =
    lastTask && lastTask.kind !== "review"
      ? resolveTaskLineageRoot(state.tasks, lastTask)
      : null;
  const lastReviewedLineageRoot =
    lastTask?.kind === "review" && lastTask.reviewedTaskId
      ? resolveReviewedLineageRoot(state.tasks, lastTask.reviewedTaskId)
      : null;
  return {
    cwd: latest.worktreePath,
    lastTaskId: latest.taskId,
    lastLineageRoot,
    lastReviewedLineageRoot,
    idleSince: latest.lastActivityAt,
  };
}

const MERGEABLE_KINDS: ReadonlySet<TaskContract["kind"]> = new Set([
  "implementation",
  "repair",
  "integration",
  "skeleton",
]);

const BUSY_OR_UNAVAILABLE_MEMBER_STATES: ReadonlySet<string> = new Set([
  "working",
  "attention",
  "stalled",
  "offline",
]);

const ACTIVE_MERGE_STATUSES: ReadonlySet<MergeQueueEntry["status"]> = new Set([
  "queued",
  "merging",
]);

function usesLineageBranch(isolation: TaskContract["isolation"]): boolean {
  return isolation === "worktree" || isolation === "remote-git";
}

function isLeaseHoldingLineage(state: RunState, lease: AttemptLease): boolean {
  if (lease.status === "active" || lease.status === "waiting_dependency") {
    return true;
  }
  const leaseTask = state.tasks[lease.taskId];
  if (!leaseTask) return false;
  if (lease.status === "stalled" || lease.status === "interrupted") {
    return leaseTask.activeAttemptId === lease.attemptId;
  }
  if (lease.status === "host_offline") {
    return (
      leaseTask.status !== "done" &&
      leaseTask.status !== "cancelled" &&
      leaseTask.status !== "failed" &&
      leaseTask.leaseEpoch === lease.leaseEpoch
    );
  }
  return false;
}

function hasLineageConflict(
  state: RunState,
  runId: string,
  candidate: TaskContract,
): boolean {
  if (!usesLineageBranch(candidate.isolation)) return false;
  const lineageKey = resolveTaskLineageRoot(state.tasks, candidate);
  const targetBranch = `orch/${runId}/${lineageKey}`;

  // (a) Another task holds an active lineage-owning lease on the same branch
  // or same lineageKey (for worktree/remote-git tasks). Detached historical
  // interrupted/stalled leases and superseded/settled host_offline leases do
  // not block follow-up tasks or repairs.
  for (const lease of Object.values(state.leases)) {
    if (!isLeaseHoldingLineage(state, lease)) continue;
    if (lease.taskId === candidate.id) continue;
    if (lease.branchName === targetBranch) return true;
    const leaseTask = state.tasks[lease.taskId];
    if (
      leaseTask &&
      usesLineageBranch(leaseTask.isolation) &&
      resolveTaskLineageRoot(state.tasks, leaseTask) === lineageKey
    ) {
      return true;
    }
  }

  // (b) An in-flight (non-pending, non-terminal) review task is reviewing any
  // task in that lineageKey. Allow a never-dispatched task to start alongside
  // an independent review targeting it without an `after` edge (no worktree or
  // branch exists yet), while blocking all lineage siblings, reassignments, and
  // reviews that depend on the candidate.
  for (const other of Object.values(state.tasks)) {
    if (other.kind !== "review") continue;
    if (!other.reviewedTaskId) continue;
    const isSameFreshTaskWithoutDep =
      other.reviewedTaskId === candidate.id &&
      candidate.leaseEpoch === 0 &&
      !other.after.includes(candidate.id);
    if (isSameFreshTaskWithoutDep) continue;
    const activeLease = other.activeAttemptId
      ? state.leases[other.activeAttemptId]
      : undefined;
    const isReviewInFlight =
      other.status === "todo" ||
      other.status === "doing" ||
      other.status === "waiting_dependency" ||
      (activeLease !== undefined && isNonTerminalLeaseStatus(activeLease.status));
    if (!isReviewInFlight) continue;
    const reviewed = state.tasks[other.reviewedTaskId];
    const reviewedRoot = reviewed
      ? resolveTaskLineageRoot(state.tasks, reviewed)
      : other.reviewedTaskId.replace(/(?:-repair-r\d+)+$/, "");
    if (reviewedRoot === lineageKey) {
      return true;
    }
  }

  // (c) A queued/merging MergeQueueEntry targets orch/<runId>/<lineageKey>.
  for (const entry of state.mergeQueue) {
    if (!ACTIVE_MERGE_STATUSES.has(entry.status)) continue;
    if (entry.branchName === targetBranch) return true;
  }

  return false;
}

/**
 * Compute a lineage-monotonic attempt number for rollback anchor refs so
 * sequential repair rounds (each starting at task-local leaseEpoch = 0) never
 * clobber earlier `refs/orch/<runId>/<lineageKey>/attempt-<n>` refs, while
 * preserving identical numbering for single-task reassign/upgrade.
 */
function computeLineageAttemptNumber(
  tasks: Readonly<Record<string, TaskContract>>,
  lineageKey: string,
  task: TaskContract,
): number {
  let lineageEpochSum = 0;
  for (const t of Object.values(tasks)) {
    if (t.kind === "review") continue;
    if (resolveTaskLineageRoot(tasks, t) === lineageKey) {
      lineageEpochSum += t.leaseEpoch;
    }
  }
  return Math.max(task.leaseEpoch + 1, lineageEpochSum + 1);
}

/**
 * Resolve the task-family lineage root ID used for in-place worktree and
 * branch continuity. Prefers an explicit `rootTaskId` on the task contract,
 * then walks `repair -> after review -> reviewedTaskId` chains, and finally
 * falls back to stripping `-repair-rN` suffixes.
 */
export function resolveTaskLineageRoot(
  tasks: Readonly<Record<string, TaskContract>>,
  task: TaskContract,
): string {
  const visited = new Set<string>();
  let current: TaskContract | undefined = task;
  let lastId = task.id;

  while (current !== undefined && !visited.has(current.id)) {
    const node: TaskContract = current;
    visited.add(node.id);
    lastId = node.id;

    const explicitRoot = (node as TaskContract & { rootTaskId?: unknown }).rootTaskId;
    if (typeof explicitRoot === "string" && explicitRoot.trim().length > 0) {
      return explicitRoot.trim();
    }

    if (node.kind === "repair") {
      let parentId: string | null = null;
      for (const depId of node.after) {
        const dep: TaskContract | undefined = tasks[depId];
        if (
          dep &&
          dep.kind === "review" &&
          dep.reviewedTaskId &&
          dep.reviewedTaskId !== node.id
        ) {
          parentId = dep.reviewedTaskId;
          break;
        }
      }
      if (!parentId) {
        const stripped: string = node.id.replace(/-repair-r\d+$/, "");
        if (stripped !== node.id && stripped.length > 0) {
          parentId = stripped;
        }
      }
      if (parentId) {
        const parentTask: TaskContract | undefined = tasks[parentId];
        if (parentTask) {
          current = parentTask;
          continue;
        }
        let fallbackId: string = parentId;
        let resolvedTask: TaskContract | undefined;
        while (true) {
          const next: string = fallbackId.replace(/-repair-r\d+$/, "");
          if (next === fallbackId || next.length === 0) return fallbackId;
          const found: TaskContract | undefined = tasks[next];
          if (found) {
            resolvedTask = found;
            break;
          }
          fallbackId = next;
        }
        current = resolvedTask;
        continue;
      }
    }

    break;
  }

  return lastId;
}

function deriveMergeFixScope(
  state: RunState,
  taskId: string,
  conflictFiles: readonly string[],
): string[] {
  const scope = new Set<string>();
  for (const file of conflictFiles) {
    const trimmed = file.trim();
    if (trimmed.length > 0) scope.add(trimmed);
  }
  const origTask = state.tasks[taskId];
  if (origTask) {
    for (const pattern of origTask.inScope) {
      const trimmed = pattern.trim();
      if (trimmed.length > 0) scope.add(trimmed);
    }
    if (origTask.evidence?.kind === "git-diff") {
      for (const changed of origTask.evidence.actualChangedPaths) {
        const trimmed = changed.trim();
        if (trimmed.length > 0) scope.add(trimmed);
      }
    }
  }
  if (scope.size === 0) {
    return ["**"];
  }
  return [...scope].sort();
}

export interface ResolvedDispatchRole {
  role: TeamRole;
  family: string;
  instance: string;
  maxConcurrency: number;
  host: string;
  endpoint: RoleRouteEndpoint;
  profile?: ResolvedAgentProfile;
}

function occupiedMemberKeys(state: RunState): Set<string> {
  const occupied = new Set<string>();
  for (const lease of Object.values(state.leases)) {
    if (isLiveLease(state, lease)) {
      occupied.add(lease.role);
    }
  }
  for (const member of Object.values(state.members)) {
    if (
      member.state === "retired" ||
      BUSY_OR_UNAVAILABLE_MEMBER_STATES.has(member.state)
    ) {
      occupied.add(member.role);
    }
  }
  return occupied;
}

/**
 * Resolve a task role to its flat team role and concrete engine instance:
 * - `maxConcurrency === 1`: the exact role id only.
 * - `maxConcurrency > 1`: `role-1..N`; a bare role id picks the first free slot,
 *   explicit `role-N` keeps slot N, and `engineer-test-N` keeps its isolated
 *   test-author identity while counting against the engineer family limit.
 * Never consults tiers, route profiles, role templates or fallback models.
 */
/**
 * Effective per-task permissions: non-review tasks follow the assigned team
 * role's `permissions` and `allowBash` directly so `kind` never silently strips
 * write/bash capability from a write role. Review tasks (`kind === "review"`)
 * always remain read-only with bash disabled.
 */
export function resolveEffectiveTaskPermissions(
  role: Pick<TeamRole, "permissions" | "allowBash">,
  task: Pick<TaskContract, "kind">,
): { permissions: "read-only" | "write"; allowBash: boolean } {
  const isReviewTask = task.kind === "review";
  return {
    permissions:
      isReviewTask || role.permissions === "read-only" ? "read-only" : "write",
    allowBash: !isReviewTask && role.allowBash === true,
  };
}

function effectiveRoleForTask(role: TeamRole, task: TaskContract): TeamRole {
  const effective = resolveEffectiveTaskPermissions(role, task);
  return {
    ...role,
    permissions: effective.permissions,
    allowBash: effective.allowBash,
  };
}

export function resolveDispatchRole(
  state: RunState,
  requestedRole: string,
  topology: Pick<TeamTopology, "roles"> | undefined,
): KernelResult<ResolvedDispatchRole> {
  const requested = requestedRole.trim();
  if (requested.length === 0) {
    return err("ERR_NOT_FOUND", `${ROLE_UNRESOLVED_REASON}: task role is empty`, {
      reason: ROLE_UNRESOLVED_REASON,
      role: requestedRole,
    });
  }
  if (!topology) {
    return err(
      "ERR_NOT_FOUND",
      `${ROLE_UNRESOLVED_REASON}: cannot resolve new role "${requested}" because this run has no frozen flat team topology; create a new run with a configured team`,
      { reason: ROLE_UNRESOLVED_REASON, role: requested, topology: null },
    );
  }
  const family = resolveRoleFamily(requested, topology);
  const role = resolveTeamRole(topology, requested);
  if (!role) {
    return err(
      "ERR_NOT_FOUND",
      `${ROLE_UNRESOLVED_REASON}: role "${requested}" is not declared in the run topology; no legacy tier/profile/fallback lookup is available — fix the team role binding or create a new run`,
      {
        reason: ROLE_UNRESOLVED_REASON,
        role: requested,
        family,
        teamName: state.teamName,
      },
    );
  }
  const host = role.host ?? "local";
  const endpoint: RoleRouteEndpoint = {
    host,
    provider: role.provider ?? "",
    model: role.model ?? "",
    ...(role.thinking !== undefined ? { thinking: role.thinking } : {}),
    ...(role.profileId !== undefined ? { profileId: role.profileId } : {}),
  };
  if (role.maxConcurrency === 1) {
    if (requested !== role.id) {
      return err(
        "ERR_CONTRACT_VIOLATION",
        `Role "${role.id}" has maxConcurrency=1 and must be addressed by its exact role id "${role.id}" (got "${requested}")`,
        {
          role: requested,
          roleId: role.id,
          maxConcurrency: role.maxConcurrency,
          teamName: state.teamName,
        },
      );
    }
    return ok({
      role,
      family: role.id,
      instance: role.id,
      maxConcurrency: 1,
      host,
      endpoint,
    });
  }

  let instance: string | undefined;
  if (requested === role.id) {
    const occupied = occupiedMemberKeys(state);
    for (let index = 1; index <= role.maxConcurrency; index += 1) {
      const candidate = `${role.id}-${index}`;
      if (!occupied.has(candidate)) {
        instance = candidate;
        break;
      }
    }
    if (!instance) {
      return err(
        "ERR_CONCURRENCY_LIMIT",
        `All ${role.maxConcurrency} live instance slots for role "${role.id}" are busy`,
        {
          role: role.id,
          maxConcurrency: role.maxConcurrency,
          instances: Array.from(
            { length: role.maxConcurrency },
            (_, index) => `${role.id}-${index + 1}`,
          ),
        },
      );
    }
  } else if (requested.startsWith(`${role.id}-`)) {
    const suffix = requested.slice(role.id.length + 1);
    if (/^\d+$/.test(suffix)) {
      const index = Number(suffix);
      if (index < 1 || index > role.maxConcurrency) {
        return err(
          "ERR_CONTRACT_VIOLATION",
          `Role "${requested}" is outside the ${role.maxConcurrency} instance slot(s) for role "${role.id}"`,
          {
            role: requested,
            roleId: role.id,
            maxConcurrency: role.maxConcurrency,
          },
        );
      }
      instance = requested;
    } else if (role.id === "engineer" && /^test-\d+$/.test(suffix)) {
      instance = requested;
    } else {
      return err(
        "ERR_CONTRACT_VIOLATION",
        `Role "${requested}" is not a valid instance name for role "${role.id}" (expected exact "${role.id}" for singletons or "${role.id}-1..${role.maxConcurrency}")`,
        {
          role: requested,
          roleId: role.id,
          maxConcurrency: role.maxConcurrency,
        },
      );
    }
  } else {
    return err(
      "ERR_CONTRACT_VIOLATION",
      `Role "${requested}" is not a valid instance name for role "${role.id}"`,
      { role: requested, roleId: role.id, maxConcurrency: role.maxConcurrency },
    );
  }
  return ok({
    role,
    family: role.id,
    instance,
    maxConcurrency: role.maxConcurrency,
    host,
    endpoint,
  });
}

export function buildMcpEndpointForLease(
  engine: OrchestratorEngine,
  mcpSettings: McpHostSettings,
  claims: {
    runId: string;
    taskId: string;
    attemptId: string;
    leaseEpoch: number;
    role: string;
    sessionId?: string;
  },
): { url: string; bearerToken: string; artifactsUrl: string } | undefined {
  const host = mcpSettings.mcpAdvertiseHost;
  const port = mcpSettings.mcpPort;
  const bearerToken =
    claims.sessionId !== undefined
      ? engine.mcpAuth.signSessionToken(claims.sessionId)
      : engine.mcpAuth.mintToken({
          runId: claims.runId,
          taskId: claims.taskId,
          attemptId: claims.attemptId,
          leaseEpoch: claims.leaseEpoch,
          role: claims.role,
          ttlMs: DEFAULT_TOKEN_TTL_MS,
        });
  const baseUrl = `http://${host}:${port}`;
  return {
    url: `${baseUrl}/mcp`,
    bearerToken,
    artifactsUrl: `${baseUrl}/artifacts/${encodeURIComponent(claims.runId)}/${encodeURIComponent(claims.attemptId)}`,
  };
}

async function resolveDispatchRoleProfile(
  engine: OrchestratorEngine,
  resolvedRole: ResolvedDispatchRole,
): Promise<KernelResult<ResolvedDispatchRole>> {
  const role = resolvedRole.role;
  if (role.profileId === undefined) return ok(resolvedRole);
  const profileId = role.profileId;
  const fail = (message: string): KernelResult<ResolvedDispatchRole> =>
    err("ERR_NOT_FOUND", message, {
      reason: ROLE_UNRESOLVED_REASON,
      role: role.id,
      profileId,
      host: resolvedRole.host,
    });
  const resolveProfile = engine.deps.driver.resolveAgentProfile;
  if (typeof resolveProfile !== "function") {
    return fail(
      `${ROLE_UNRESOLVED_REASON}: role "${role.id}" binds native AgentProfile "${profileId}" on host "${resolvedRole.host}", but the host driver cannot resolve native profiles`,
    );
  }
  try {
    const profile = await resolveProfile.call(
      engine.deps.driver,
      resolvedRole.host,
      profileId,
    );
    if (!profile || profile.id !== profileId) {
      return fail(
        `${ROLE_UNRESOLVED_REASON}: role "${role.id}" native AgentProfile "${profileId}" resolution returned a mismatched profile`,
      );
    }
    const provider = profile.provider.trim();
    if (!provider) {
      return fail(
        `${ROLE_UNRESOLVED_REASON}: native AgentProfile "${profileId}" on host "${resolvedRole.host}" has no provider`,
      );
    }
    const rawEffort = profile.launch.thinkingOptionId;
    const parsedEffort = ReasoningEffortSchema.safeParse(rawEffort);
    const thinking: RoleRouteEndpoint["thinking"] = parsedEffort.success
      ? parsedEffort.data
      : undefined;
    const endpoint: RoleRouteEndpoint = {
      host: resolvedRole.host,
      provider,
      model: profile.model ?? "",
      ...(thinking !== undefined ? { thinking } : {}),
      profileId,
    };
    return ok({ ...resolvedRole, endpoint, profile });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const full = message.startsWith(ROLE_UNRESOLVED_REASON)
      ? message
      : `${ROLE_UNRESOLVED_REASON}: role "${role.id}" cannot resolve native AgentProfile "${profileId}" on host "${resolvedRole.host}": ${message}`;
    return fail(full);
  }
}

async function resolveProviderCaps(
  engine: OrchestratorEngine,
  hostId: string,
  provider: string,
): Promise<{
  supportsReasoningEffort: boolean;
  supportsToolPolicies: boolean;
  supportsMcpServers: boolean;
  supportsAppendSystemPrompt: boolean;
}> {
  try {
    const catalog = await engine.deps.driver.listProviders(hostId);
    const match = catalog.find(
      (entry) => entry.hostId === hostId && entry.provider === provider,
    );
    if (match) return match.capabilities;
  } catch {
    // Fall back to permissive defaults when catalog probing is unavailable.
  }
  return {
    supportsReasoningEffort: true,
    supportsToolPolicies: true,
    supportsMcpServers: true,
    supportsAppendSystemPrompt: true,
  };
}

type OrchEventBody = OrchEvent extends infer E
  ? E extends { seq: number; runId: string; at: number }
    ? Omit<E, "seq" | "runId" | "at">
    : never
  : never;

function appendSystemEvent(
  state: RunState,
  eventBody: OrchEventBody,
  now: number,
): { state: RunState; event: OrchEvent } {
  const nextSeq = state.eventSeq + 1;
  const event: OrchEvent = {
    ...eventBody,
    seq: nextSeq,
    runId: state.runId,
    at: now,
  };
  return {
    state: {
      ...state,
      eventSeq: nextSeq,
      updatedAt: now,
    },
    event,
  };
}

function normalizeHostKey(raw: string | null | undefined): string {
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

/**
 * Determine whether a target route host refers to the same Paseo host as the
 * captain. Compares trimmed lowercase keys first, then resolves unambiguous
 * host aliases (`hostId`, `label`, `registrationId`, optional `serverId`) via
 * `driver.listHosts()`. Fails closed (`false`) if listing fails or an alias
 * matches more than one host.
 */
export async function isSameHostAsCaptain(
  engine: OrchestratorEngine,
  routeHost: string,
  captainHostId: string,
): Promise<boolean> {
  const a = normalizeHostKey(routeHost);
  const b = normalizeHostKey(captainHostId);
  if (!a || !b) return false;
  if (a === b) return true;
  try {
    const hosts = await engine.deps.driver.listHosts();
    const aliasMatches = new Map<string, Set<string>>();
    for (const host of hosts) {
      const canonical = normalizeHostKey(host.hostId);
      if (!canonical) continue;
      const serverId = (host as { serverId?: string | null }).serverId;
      for (const alias of [host.hostId, host.label, host.registrationId, serverId]) {
        const key = normalizeHostKey(alias);
        if (!key) continue;
        let matches = aliasMatches.get(key);
        if (!matches) {
          matches = new Set();
          aliasMatches.set(key, matches);
        }
        matches.add(canonical);
      }
    }
    const matchesA = aliasMatches.get(a);
    const matchesB = aliasMatches.get(b);
    if (!matchesA || !matchesB || matchesA.size !== 1 || matchesB.size !== 1) {
      return false;
    }
    const [canonicalA] = matchesA;
    const [canonicalB] = matchesB;
    return canonicalA !== undefined && canonicalA === canonicalB;
  } catch {
    return false;
  }
}

function isBusinessEngineerTask(task: TaskContract): boolean {
  return task.testAuthor !== true &&
    (task.role === "engineer" || task.role.startsWith("engineer-"));
}

export function hasAgentServedBusinessEngineer(
  state: RunState,
  agentRef: AgentRef,
): boolean {
  return Object.values(state.leases).some((lease) => {
    if (!agentRefEquals(lease.agentRef, agentRef)) return false;
    const task = state.tasks[lease.taskId];
    return task !== undefined && isBusinessEngineerTask(task);
  });
}

function hasAgentServedTestAuthor(state: RunState, agentRef: AgentRef): boolean {
  return Object.values(state.leases).some((lease) =>
    agentRefEquals(lease.agentRef, agentRef) &&
    state.tasks[lease.taskId]?.testAuthor === true,
  );
}

async function collectAttestationDiff(
  engine: OrchestratorEngine,
  state: RunState,
  task: TaskContract,
  endRef?: string,
): Promise<CiAttestationDiff | undefined> {
  const evidence = task.evidence ??
    (task.verificationFailures ?? []).at(-1)?.evidence ??
    null;
  if (evidence?.kind !== "git-diff" || !evidence.baseCommit) return undefined;
  const paths = evidence.actualChangedPaths.filter((entry) => !isHardBlockedSecretPath(entry));
  if (paths.length === 0) return { stat: "No reviewable non-secret changed paths." };
  const evidenceLease = state.leases[evidence.attemptId];
  const branchName = evidenceLease?.branchName ?? null;
  let destination: string;
  if (endRef) {
    destination = endRef;
  } else {
    let branchStillExists = false;
    if (branchName) {
      try {
        const verify = await engine.deps.verifier.git.run(
          state.repoRoot,
          ["rev-parse", "--verify", `refs/heads/${branchName}`],
          { maxOutputBytes: 4096 },
        );
        branchStillExists = verify.exitCode === 0;
      } catch {
        branchStillExists = false;
      }
    }
    if (branchName && branchStillExists) {
      destination = branchName;
    } else {
      const mergedEntry = findMergedEntryForReviewedTask(state, task);
      const fallbackCandidates: Array<string | null | undefined> = [
        mergedEntry?.integrationCommit,
        evidence.resultTreeHash,
        `refs/heads/orch/${state.runId}/main`,
        "HEAD",
      ];
      destination =
        fallbackCandidates.find(
          (candidate): candidate is string =>
            typeof candidate === "string" && candidate.length > 0,
        ) ?? "HEAD";
    }
  }
  const commonArgs = [
    "-c", "core.quotepath=false",
    "diff",
    "--no-color",
    "--no-ext-diff",
  ];
  const pathSpec = ["--", ...paths];
  try {
    const [statResult, patchResult] = await Promise.all([
      engine.deps.verifier.git.run(state.repoRoot, [
        ...commonArgs,
        "--stat",
        evidence.baseCommit,
        destination,
        ...pathSpec,
      ], { maxOutputBytes: MAX_ATTESTATION_DIFF_CHARS * 2 }),
      engine.deps.verifier.git.run(state.repoRoot, [
        ...commonArgs,
        "--unified=3",
        evidence.baseCommit,
        destination,
        ...pathSpec,
      ], { maxOutputBytes: MAX_ATTESTATION_DIFF_CHARS * 4 }),
    ]);
    if (statResult.exitCode !== 0 || patchResult.exitCode !== 0) return undefined;
    const rawPatch = patchResult.stdout;
    const truncated = rawPatch.length > MAX_ATTESTATION_DIFF_CHARS;
    const patch = truncated
      ? `${rawPatch.slice(0, MAX_ATTESTATION_DIFF_CHARS)}\n...[diff truncated to ${MAX_ATTESTATION_DIFF_CHARS} chars]`
      : rawPatch;
    return { stat: statResult.stdout, patch, truncated };
  } catch {
    return undefined;
  }
}

async function buildTaskPacketWithExecutionEvidence(
  engine: OrchestratorEngine,
  state: RunState,
  task: TaskContract,
  lease: AttemptLease,
  completedDeps: readonly TaskContract[],
  pendingDeliveries: readonly MemberPendingDelivery[] | undefined,
  opts: { runId: string; hotDirtyFiles?: readonly string[] },
  scopedReviewExecutionPacket = "",
  detachedDeliveryCheckout?: DetachedDeliveryCheckout,
): Promise<string> {
  const initial = buildInitialTaskPacket(
    task,
    lease,
    completedDeps,
    state.language,
    pendingDeliveries,
    opts,
  );
  const sections = [initial];
  // Task-level skill narrowing is conveyed ONLY through the per-task message
  // (never the Turn 0 system prompt), so hot-reused Member sessions taking
  // tasks with different TaskContract.skills keep a byte-identical prefix and
  // runtime member_skill(list|read) enforces the narrowed allowlist.
  if (task.skills !== undefined && task.skills.length > 0) {
    const narrowedSkills = normalizeSkillIds(task.skills);
    if (narrowedSkills.length > 0 && !isWildcardSkillList(narrowedSkills)) {
      sections.push(
        state.language === "zh"
          ? `任务级技能收窄：本任务的 TaskContract.skills 为 [${narrowedSkills.join(", ")}]。运行期 member_skill(list|read) 仅放行其中已发现且通过角色授权校验的技能；该收窄仅通过本次任务消息生效，不会改写你的 Turn 0 系统提示词。`
          : `Task-level skill narrowing: this task's TaskContract.skills are [${narrowedSkills.join(", ")}]. At runtime member_skill(list|read) only authorizes discovered skill ids in that list that also pass your role mask validation; this narrowing applies through this task message only and never rewrites your Turn 0 system prompt.`,
      );
    }
  }
  const taskRoleSpec = resolveTeamRole(state.teamTopology, task.role);
  if (taskRoleSpec) {
    const effective = resolveEffectiveTaskPermissions(taskRoleSpec, task);
    sections.push(
      state.language === "zh"
        ? `执行权限：文件写入 ${effective.permissions === "write" ? "允许" : "禁止"}；命令/构建能力 ${effective.allowBash ? "允许" : "禁止"}。非审查任务遵循角色权限配置；审查任务（review）与只读角色不得越权写入或重跑构建。`
        : `Execution policy: file writes ${effective.permissions === "write" ? "allowed" : "forbidden"}; commands/builds ${effective.allowBash ? "allowed" : "forbidden"}. Non-review tasks follow the role's permissions and allowBash; review tasks and read-only roles must not write files or rerun builds.`,
    );
  }
  const isReviewTask =
    task.kind === "review" && task.reviewedTaskId !== undefined;
  const reviewedTask = isReviewTask
    ? state.tasks[task.reviewedTaskId!]
    : undefined;
  const mergedEntry =
    isReviewTask && reviewedTask
      ? findMergedEntryForReviewedTask(state, reviewedTask)
      : null;
  let reviewTargetOverrides: ReviewTargetOverrides | undefined;
  let reviewCoordinates = reviewedTask
    ? collectReviewTargetCoordinates(reviewedTask, state)
    : undefined;
  if (
    isReviewTask &&
    reviewedTask &&
    !scopedReviewExecutionPacket &&
    reviewCoordinates &&
    (!reviewCoordinates.worktreePath || !existsSync(reviewCoordinates.worktreePath)) &&
    (mergedEntry !== null || reviewedTask.isolation === "worktree")
  ) {
    const candidateRefs = [
      mergedEntry?.integrationCommit,
      `refs/heads/orch/${state.runId}/main`,
      reviewCoordinates.branchName,
    ].filter(
      (ref): ref is string => typeof ref === "string" && ref.length > 0,
    );
    for (const targetRef of candidateRefs) {
      try {
        const provisioned = await engine
          .worktreesFor(state.repoRoot)
          .provisionDetachedReviewWorktree(state.runId, task.id, targetRef);
        reviewTargetOverrides = {
          overrideWorktreePath: provisioned.worktreePath,
          detachedCheckout: true,
          overrideMergedCommit:
            reviewCoordinates.mergedCommit ?? provisioned.commit,
        };
        reviewCoordinates = collectReviewTargetCoordinates(
          reviewedTask,
          state,
          reviewTargetOverrides,
        );
        break;
      } catch (error) {
        console.warn(
          `[orchestrator] dispatchReadyTasks(${state.runId}): failed to provision detached review worktree for review task "${task.id}" from ref "${targetRef}":`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }
  if (
    task.kind === "review" &&
    task.reviewScope === "delivery" &&
    detachedDeliveryCheckout
  ) {
    reviewCoordinates = {
      reviewedTaskId: task.reviewedTaskId ?? null,
      worktreePath: detachedDeliveryCheckout.worktreePath,
      branchName: state.integrationBranch,
      baseCommit: state.runBaseHead ?? state.baseBranch,
      resultTreeHash: reviewCoordinates?.resultTreeHash ?? null,
      mergedCommit: detachedDeliveryCheckout.commit,
      integrationBranch: state.integrationBranch,
      reviewScope: "delivery",
      detachedCheckout: true,
    };
  }
  const reviewTargetBlock = reviewCoordinates
    ? buildReviewTargetBlock(reviewCoordinates)
    : "";
  if (scopedReviewExecutionPacket) {
    if (reviewTargetBlock) sections.push(reviewTargetBlock);
    sections.push(scopedReviewExecutionPacket);
  } else if (isReviewTask && reviewedTask) {
    const diff = await collectAttestationDiff(engine, state, reviewedTask);
    const attestation = buildReviewCiAttestation(
      reviewedTask,
      diff,
      state,
      reviewTargetOverrides,
    );
    if (attestation) {
      sections.push(attestation);
    } else if (reviewTargetBlock) {
      sections.push(reviewTargetBlock);
    }
  } else if (reviewTargetBlock) {
    sections.push(reviewTargetBlock);
  }
  if (task.preDebuggerRef) {
    const diff = await collectAttestationDiff(engine, state, task, task.preDebuggerRef);
    sections.push(buildDebuggerTakeoverPacket(task, diff));
  }
  return sections.filter(Boolean).join("\n\n");
}

function countActiveLeasesForRoleFamily(
  snapshot: RunState,
  topology: TeamTopology,
  roleFamily: string,
): number {
  return Object.values(snapshot.leases).filter(
    (lease) =>
      lease.status === "active" &&
      resolveRoleFamily(lease.role, topology) === roleFamily,
  ).length;
}

async function notifyConcurrencyStarvationIfNeeded(
  engine: OrchestratorEngine,
  runId: string,
  taskId: string,
  roleFamily: string,
  topology: TeamTopology,
): Promise<void> {
  try {
    const snapshot = await engine.deps.store
      .loadSnapshot(runId)
      .catch(() => null);
    if (!snapshot) return;
    const activeForFamily = countActiveLeasesForRoleFamily(
      snapshot,
      topology,
      roleFamily,
    );
    if (activeForFamily > 0) return;
    const message =
      `[concurrency_starvation] No active lease slots for role family "${roleFamily}" while dispatching task "${taskId}"; ` +
      `the concurrency limit was consumed without an active lease (possible cross-run leak or stale slot).`;
    await engine.notifyCaptain(
      runId,
      message,
      `concurrency_starvation:${runId}:${roleFamily}:${taskId}`,
      { kind: "concurrency_starvation", taskId, wakeRequired: true },
    );
  } catch (error) {
    engine.logger.warn(
      "dispatch",
      "concurrency_starvation_notify_failed",
      `Failed to notify Captain about concurrency starvation for role "${roleFamily}"`,
      {
        runId,
        taskId,
        role: roleFamily,
        details: { error: error instanceof Error ? error.message : String(error) },
      },
    );
  }
}

export async function dispatchReadyTasks(
  engine: OrchestratorEngine,
  runId: string,
): Promise<void> {
  const now = engine.now();

  let initialState: RunState | null = null;
  let budgetPauseReason: string | null = null;
  let budgetPauseDedupSeq = 0;
  let topology: TeamTopology | null = null;

  await engine.deps.store.withRunLock(runId, async () => {
    const loaded = await engine.deps.store.loadSnapshot(runId);
    if (!loaded || loaded.status !== "active") return;

    const budgetCheck = checkBudgetGuard(loaded, now);
    if (!budgetCheck.ok) {
      budgetPauseReason = budgetCheck.error.message;
      budgetPauseDedupSeq = loaded.eventSeq;
      return;
    }

    initialState = loaded;
  });

  if (budgetPauseReason !== null) {
    // AUD-22: reuse unified pauseRun outside initial lock to interrupt active
    // leases, release tier slots, abort active members, and notify Captain.
    await engine.pauseRun(runId, budgetPauseReason, {
      expectedStatus: "active",
      leaseTarget: "interrupted",
      dedupKey: `budget_paused:${budgetPauseDedupSeq}`,
    });
    return;
  }

  if (!initialState) return;
  const seedSnapshot = initialState as RunState;

  try {
    topology = await engine.resolveRunTopology(seedSnapshot);
  } catch (err) {
    if (engine.deps.logger) {
      engine.logger.error("dispatch", "load_topology_failed", `dispatchReadyTasks(${runId}): loadTeams failed`, {
        runId,
        details: { error: err instanceof Error ? err.message : String(err) },
      });
    } else {
      console.error(`[orchestrator] dispatchReadyTasks(${runId}): loadTeams failed:`, err);
    }
    return;
  }

  if (!topology) {
    const message = `${ROLE_UNRESOLVED_REASON}: run "${runId}" has no flat team topology for "${seedSnapshot.teamName}"; legacy tier/profile snapshots cannot resolve new roles — create a new run with a matching team`;
    if (engine.deps.logger) {
      engine.logger.error("dispatch", "missing_topology", message, {
        runId,
        details: { teamName: seedSnapshot.teamName, hasTopology: false },
      });
    } else {
      console.error(`[orchestrator] ${message}`);
    }
    await engine.notifyCaptain(
      runId,
      `[config_error] ${message}`,
      `missing_topology:${runId}:${seedSnapshot.eventSeq}`,
      { kind: "config_error", wakeRequired: true },
    );
    return;
  }

  const readyIds = computeReadyTaskIds(seedSnapshot);
  if (readyIds.length === 0) return;
  const logDeferredScopeLock = (
    targetTask: TaskContract,
    policyMaxWriters: number | null,
    gate: Extract<SharedSoftDispatchGateResult, { allowed: false }>,
  ): void => {
    engine.logger.info(
      "dispatch",
      "dispatch_deferred_scope_lock",
      `Deferred task "${targetTask.id}" (${gate.reason}); staying in todo until active shared-soft writer(s) release`,
      {
        runId,
        taskId: targetTask.id,
        role: targetTask.role,
        details: {
          reason: gate.reason,
          activeWriterCount: gate.activeWriterCount,
          maxConcurrentWriters: policyMaxWriters,
          candidateFullRepo: gate.candidateFullRepo,
          conflictingTaskIds: gate.conflictingTaskIds,
        },
      },
    );
  };
  const isTaskCompatibleWithMode = (state: RunState, candidate: TaskContract): boolean => {
    const policy = MODE_POLICY_TABLE[state.mode];
    if (state.mode === "none") return false;
    if (state.mode === "delegation") {
      if (candidate.kind === "review") return false;
      if (candidate.grade !== "light") return false;
    }
    if (!policy.allowWorktree && candidate.isolation === "worktree") {
      return false;
    }
    if (state.mode === "contract" && isPhase2WriteKind(candidate.kind)) {
      if (candidate.grade !== "contract") return false;
      if (!policy.allowedWriteIsolations.includes(candidate.isolation)) return false;
    }
    return true;
  };

  for (const taskId of readyIds) {
    // AUD-23: reload latest snapshot per task so multi-task dispatches never
    // overwrite a member that became working/attention/stalled/retired/offline.
    const snapshot = await engine.deps.store.loadSnapshot(runId);
    if (!snapshot || snapshot.status !== "active") break;

    const task = snapshot.tasks[taskId];
    if (!task || task.status !== "todo" || task.activeAttemptId !== null) continue;
    const effectiveTask: TaskContract = task;

    const modePolicy = MODE_POLICY_TABLE[snapshot.mode];
    if (!isTaskCompatibleWithMode(snapshot, task)) {
      continue;
    }

    const effectiveMaxWriters = resolveEffectiveMaxConcurrentWriters(snapshot);
    const scopeGate = evaluateSharedSoftDispatchGate(
      snapshot,
      task,
      effectiveMaxWriters,
    );
    if (!scopeGate.allowed) {
      logDeferredScopeLock(task, effectiveMaxWriters, scopeGate);
      continue;
    }

    if (hasLineageConflict(snapshot, runId, task)) {
      continue;
    }

    const dispatchRole = resolveDispatchRole(snapshot, task.role, topology);
    const roleResolution = dispatchRole.ok
      ? await resolveDispatchRoleProfile(engine, dispatchRole.value)
      : dispatchRole;
    if (!roleResolution.ok) {
      const resolutionError = roleResolution.error;
      if (engine.deps.logger) {
        engine.logger.error(
          "dispatch",
          "role_unresolved",
          `dispatchReadyTasks(${runId}, ${taskId}): ${resolutionError.code} ${resolutionError.message}`,
          {
            runId,
            taskId,
            role: task.role,
            details: resolutionError.details,
          },
        );
      } else {
        console.error(
          `[orchestrator] dispatchReadyTasks(${runId}, ${taskId}): ${resolutionError.code} ${resolutionError.message}`,
        );
      }
      await engine.notifyCaptain(
        runId,
        `[role_unresolved] Task "${taskId}" role "${task.role}" cannot be resolved: ${resolutionError.message}`,
        `role_unresolved:${taskId}:${task.role}:${resolutionError.code}`,
        { kind: "role_unresolved", taskId, wakeRequired: true },
      );
      continue;
    }
    const resolvedRole = roleResolution.value;
    const concreteRole = resolvedRole.instance;
    const existingMember = snapshot.members[concreteRole];
    if (existingMember) {
      if (existingMember.state === "retired") {
        if (engine.deps.logger) {
          engine.logger.warn("dispatch", "skip_retired_role", `Skipping retired role "${concreteRole}" for task "${taskId}"`, {
            runId,
            taskId,
            role: concreteRole,
          });
        } else {
          console.warn(
            `[orchestrator] dispatchReadyTasks(${runId}, ${taskId}): skipping retired role "${concreteRole}"`,
          );
        }
        await engine.notifyCaptain(
          runId,
          `[member_retired] Cannot dispatch task "${taskId}" to retired role "${concreteRole}". Reassign the task to another active flat role to continue.`,
          `member_retired:${taskId}:${concreteRole}`,
        );
        continue;
      }
      if (BUSY_OR_UNAVAILABLE_MEMBER_STATES.has(existingMember.state)) {
        continue;
      }
      const existingMemberLease = existingMember.activeAttemptId
        ? snapshot.leases[existingMember.activeAttemptId]
        : undefined;
      if (existingMemberLease?.status === "waiting_dependency") {
        continue;
      }
    }

    // Never auto-dispatch a review task to the author of its reviewed task
    if (task.kind === "review" && task.reviewedTaskId !== undefined) {
      const reviewed = snapshot.tasks[task.reviewedTaskId];
      if (
        reviewed &&
        ((reviewed.authorRole !== null && reviewed.authorRole === concreteRole) ||
          (reviewed.authorAgentRef !== null &&
            existingMember !== undefined &&
            agentRefEquals(reviewed.authorAgentRef, existingMember.agentRef)))
      ) {
        continue;
      }
      if (
        reviewed &&
        resolveEffectiveReviewQuorum(snapshot.mode, reviewed, snapshot.runOverlay, snapshot.reviewPolicy) === 2
      ) {
        const conflictingSibling = Object.values(snapshot.tasks).find(
          (candidate) => {
            if (candidate.id === taskId) return false;
            if (candidate.kind !== "review") return false;
            if (candidate.reviewedTaskId !== reviewed.id) return false;
            if (candidate.status === "cancelled") return false;
            if (candidate.status === "done" && candidate.verdict) {
              return (
                candidate.verdict.reviewerRole === concreteRole ||
                (existingMember !== undefined &&
                  agentRefEquals(
                    candidate.verdict.reviewerRef,
                    existingMember.agentRef,
                  ))
              );
            }
            if (candidate.activeAttemptId !== null) {
              const sibLease = snapshot.leases[candidate.activeAttemptId];
              if (
                sibLease &&
                sibLease.status !== "revoked" &&
                (sibLease.role === concreteRole ||
                  (existingMember !== undefined &&
                    agentRefEquals(sibLease.agentRef, existingMember.agentRef)))
              ) {
                return true;
              }
            }
            return false;
          },
        );
        if (conflictingSibling) {
          await engine.notifyCaptain(
            runId,
            `[review_quorum_conflict] Cannot dispatch review task "${taskId}" to role "${concreteRole}" because sibling review "${conflictingSibling.id}" already uses the same reviewer for "${reviewed.id}". Reassign "${taskId}" to an independent reviewer role to continue.`,
            `review_quorum_conflict:${taskId}:${concreteRole}:${conflictingSibling.id}`,
            { kind: "review_quorum_conflict", taskId, wakeRequired: true },
          );
          continue;
        }
      }
    }
    if (
      resolvedRole.role.permissions !== "write" &&
      isWorkspaceWriterKind(task.kind)
    ) {
      const message = `[permission_denied] Task "${taskId}" (${task.kind}) requires file write permission, but role "${concreteRole}" is read-only. Assign a write role or amend the task; read-only roles never bypass file write policy.`;
      engine.logger.warn("dispatch", "role_read_only_write_task", message, {
        runId,
        taskId,
        role: concreteRole,
        details: { taskKind: task.kind, permissions: resolvedRole.role.permissions },
      });
      await engine.notifyCaptain(
        runId,
        message,
        `permission_denied:${taskId}:${concreteRole}:${task.kind}`,
        { kind: "permission_denied", taskId, wakeRequired: true },
      );
      continue;
    }
    const roleFamily = resolvedRole.family;
    const concurrencyKey = formatRoleConcurrencyKey(runId, roleFamily);
    if (!existingMember) {
      const liveMemberCount = Object.values(snapshot.members).filter(
        (member) => member.state !== "retired" && isRoleEnabledForRun(snapshot, member.role),
      ).length;
      if (liveMemberCount >= topology.maxActiveMembers) {
        const message = `[concurrency_limit] Team "${topology.name}" reached maxActiveMembers (${topology.maxActiveMembers}); task "${taskId}" cannot spawn a new role "${concreteRole}". Reuse an active flat role or raise maxActiveMembers.`;
        engine.logger.warn("dispatch", "max_active_members", message, {
          runId,
          taskId,
          role: concreteRole,
          details: { teamName: topology.name, maxActiveMembers: topology.maxActiveMembers, liveMemberCount },
        });
        await engine.notifyCaptain(
          runId,
          message,
          `max_active_members:${taskId}:${concreteRole}:${topology.maxActiveMembers}`,
          { kind: "concurrency_limit", taskId, wakeRequired: true },
        );
        continue;
      }
    }
    if (!engine.concurrency.acquire(concurrencyKey, resolvedRole.maxConcurrency)) {
      await notifyConcurrencyStarvationIfNeeded(
        engine,
        runId,
        taskId,
        roleFamily,
        topology,
      );
      if (engine.deps.logger) {
        engine.logger.warn("dispatch", "concurrency_limit", `Concurrency limit reached for role "${roleFamily}"`, {
          runId,
          taskId,
          role: concreteRole,
          details: { roleFamily, maxConcurrency: resolvedRole.maxConcurrency },
        });
      } else {
        console.error(
          `[orchestrator] dispatchReadyTasks(${runId}, ${taskId}): concurrency limit reached for role "${roleFamily}" (max=${resolvedRole.maxConcurrency})`,
        );
      }
      continue;
    }

    let acquired = true;
    const releaseSlot = (): void => {
      if (!acquired) return;
      acquired = false;
      engine.concurrency.release(concurrencyKey);
    };

    let spawnedAgentRef: AgentRef | null = null;
    let issuedSessionId: string | null = null;
    let leased = false;
    let detachedDeliveryCheckout: DetachedDeliveryCheckout | undefined;
    let deliveryReviewCleanup: (() => Promise<void>) | null = null;
    try {
      const providerCaps = await resolveProviderCaps(
        engine,
        resolvedRole.host,
        resolvedRole.endpoint.provider,
      );
      const { effective: endpoint, degraded } = negotiateCapabilities(
        resolvedRole.endpoint,
        providerCaps,
      );
      let spawnProfile = resolvedRole.profile;
      if (spawnProfile !== undefined) {
        const launch = { ...spawnProfile.launch };
        if (
          launch.thinkingOptionId !== undefined &&
          !providerCaps.supportsReasoningEffort
        ) {
          delete launch.thinkingOptionId;
          if (!degraded.includes("thinking")) degraded.push("thinking");
        }
        spawnProfile = { ...spawnProfile, launch };
      }
      const appendMemberPromptViaHook =
        spawnProfile !== undefined && providerCaps.supportsAppendSystemPrompt;

      const preProvisionSnap = await engine.deps.store.loadSnapshot(runId);
      if (!preProvisionSnap || preProvisionSnap.status !== "active") {
        releaseSlot();
        break;
      }
      const preProvisionTask = preProvisionSnap.tasks[task.id];
      if (
        !preProvisionTask ||
        preProvisionTask.status !== "todo" ||
        preProvisionTask.activeAttemptId !== null ||
        preProvisionTask.isolation !== effectiveTask.isolation ||
        !isTaskCompatibleWithMode(preProvisionSnap, preProvisionTask)
      ) {
        releaseSlot();
        continue;
      }
      const preProvisionPolicy = MODE_POLICY_TABLE[preProvisionSnap.mode];
      const preProvisionMaxWriters = resolveEffectiveMaxConcurrentWriters(preProvisionSnap);
      const preProvisionGate = evaluateSharedSoftDispatchGate(
        preProvisionSnap,
        preProvisionTask,
        preProvisionMaxWriters,
      );
      if (!preProvisionGate.allowed) {
        logDeferredScopeLock(
          preProvisionTask,
          preProvisionMaxWriters,
          preProvisionGate,
        );
        releaseSlot();
        continue;
      }
      if (hasLineageConflict(preProvisionSnap, runId, preProvisionTask)) {
        releaseSlot();
        continue;
      }

      if (preProvisionTask.isolation === "worktree" && preProvisionPolicy.allowWorktree) {
        await engine.worktreesFor(preProvisionSnap.repoRoot).ensureIntegrationBranch(runId, preProvisionSnap.baseBranch);
      }

      const lineageKey = resolveTaskLineageRoot(preProvisionSnap.tasks, preProvisionTask);
      const provisioningTask = preProvisionTask.rootTaskId
        ? preProvisionTask
        : { ...preProvisionTask, rootTaskKey: undefined, rootTaskId: lineageKey };
      const lineageAttempt = computeLineageAttemptNumber(
        preProvisionSnap.tasks,
        lineageKey,
        preProvisionTask,
      );
      const ws = await engine.worktreesFor(preProvisionSnap.repoRoot).provisionWorkspace(
        runId,
        provisioningTask,
        {
          lineageKey,
          leaseEpoch: lineageAttempt,
          preserveInProgressIntegration:
            preProvisionTask.role === "debugger" &&
            preProvisionTask.kind === "repair" &&
            preProvisionTask.repairRound > 0,
        },
      );
      const hotDirtyFiles =
        preProvisionTask.isolation === "shared-soft" &&
        !isReadOnlyTaskKind(preProvisionTask.kind) &&
        ws.worktreePath !== null &&
        ws.baselineDirty !== undefined
          ? await collectHotDirtyFiles({
              worktreePath: ws.worktreePath,
              inScope: preProvisionTask.inScope,
              baselineDirty: ws.baselineDirty,
              now: engine.now(),
            })
          : [];
      const packetOpts =
        hotDirtyFiles.length > 0 ? { hotDirtyFiles } : undefined;
      const scopedReviewExecutionPacket =
        preProvisionTask.kind === "review" &&
        (preProvisionTask.reviewScope === "run" || preProvisionTask.reviewScope === "delivery")
          ? await buildScopedReviewExecutionPacket(engine, preProvisionSnap, preProvisionTask)
          : "";
      if (
        preProvisionTask.kind === "review" &&
        preProvisionTask.reviewScope === "delivery"
      ) {
        const repoRoot = preProvisionSnap.repoRoot;
        const targetRef =
          preProvisionTask.reviewTargetHead ??
          `refs/heads/${preProvisionSnap.integrationBranch}`;
        try {
          const detached = await engine
            .worktreesFor(repoRoot)
            .provisionDetachedReviewWorktree(runId, preProvisionTask.id, targetRef);
          detachedDeliveryCheckout = {
            worktreePath: detached.worktreePath,
            commit: detached.commit,
          };
          ws.worktreePath = detached.worktreePath;
          deliveryReviewCleanup = async () => {
            await engine
              .worktreesFor(repoRoot)
              .removeDetachedReviewWorktree(runId, preProvisionTask.id)
              .catch(() => undefined);
          };
        } catch (provisionErr) {
          const message =
            provisionErr instanceof Error
              ? provisionErr.message
              : String(provisionErr);
          if (engine.deps.logger) {
            engine.logger.error(
              "dispatch",
              "delivery_review_worktree_failed",
              `dispatchReadyTasks(${runId}, ${preProvisionTask.id}): failed to provision detached delivery review worktree from "${targetRef}"`,
              {
                runId,
                taskId: preProvisionTask.id,
                role: concreteRole,
                details: { targetRef, error: message },
              },
            );
          } else {
            console.error(
              `[orchestrator] dispatchReadyTasks(${runId}, ${preProvisionTask.id}): failed to provision detached delivery review worktree from "${targetRef}":`,
              provisionErr,
            );
          }
          await engine
            .worktreesFor(repoRoot)
            .removeDetachedReviewWorktree(runId, preProvisionTask.id)
            .catch(() => undefined);
          releaseSlot();
          continue;
        }
      }
      // AUD-43: cryptographic suffix prevents attemptId collisions.
      let freshLeaseEpoch = preProvisionTask.leaseEpoch + 1;
      let attemptId = `att-${preProvisionTask.id}-e${freshLeaseEpoch}-${engine.now()}-${randomUUID().slice(0, 8)}`;

      const completedDeps = task.after
        .map((depId) => snapshot.tasks[depId])
        .filter((dep): dep is TaskContract => dep !== undefined && dep.status === "done");

      const degradedCapsBase = [...degraded];

      const taskLineageRoot =
        preProvisionTask.kind !== "review"
          ? resolveTaskLineageRoot(preProvisionSnap.tasks, preProvisionTask)
          : null;
      const taskReviewedLineageRoot =
        preProvisionTask.kind === "review" && preProvisionTask.reviewedTaskId
          ? resolveReviewedLineageRoot(
              preProvisionSnap.tasks,
              preProvisionTask.reviewedTaskId,
            )
          : null;

      // 5-gate layered hot reuse (Gate 1-5) — removes direct-mcp hard exclusion.
      const existingMemberLease = existingMember?.activeAttemptId
        ? preProvisionSnap.leases[existingMember.activeAttemptId]
        : undefined;
      const existingSession = existingMember
        ? engine.leaseRegistry.getSessionByAgent(existingMember.agentRef)
        : null;
      const lastLeaseMeta = existingMember
        ? findLastAgentLeaseMeta(preProvisionSnap, existingMember.agentRef)
        : null;
      let contextTokens: number | null = null;
      if (
        existingMember &&
        existingMember.state === "idle" &&
        typeof engine.deps.driver.getAgentContextTokens === "function"
      ) {
        contextTokens = await engine.deps.driver
          .getAgentContextTokens(existingMember.agentRef)
          .catch(() => null);
      }
      const reuseCheck = evaluateIdleReuseEligibility({
        captainRef: preProvisionSnap.captainRef,
        existingMember,
        existingMemberLease,
        leases: preProvisionSnap.leases,
        transportMode: DIRECT_MCP_TRANSPORT,
        targetRole: concreteRole,
        agentArchived: existingMember
          ? engine.isAgentIntentionallyArchived(existingMember.agentRef)
          : false,
        session: existingSession,
        existingCwd: existingSession?.cwd ?? lastLeaseMeta?.cwd ?? null,
        targetCwd: ws.worktreePath,
        routeHostId: resolvedRole.host,
        lastTaskId: existingSession?.lastTaskId ?? lastLeaseMeta?.lastTaskId ?? null,
        lastLineageRoot:
          existingSession?.lastLineageRoot ?? lastLeaseMeta?.lastLineageRoot ?? null,
        lastReviewedLineageRoot:
          existingSession?.lastReviewedLineageRoot ??
          lastLeaseMeta?.lastReviewedLineageRoot ??
          null,
        targetTask: preProvisionTask,
        tasks: preProvisionSnap.tasks,
        contextTokens,
        idleSince:
          existingSession?.idleSince ??
          lastLeaseMeta?.idleSince ??
          existingMember?.lastSeenAt ??
          null,
        now: engine.now(),
      });
      const canReuseIdle =
        reuseCheck.eligible &&
        existingMember !== undefined &&
        preProvisionTask.testAuthor !== true &&
        !hasAgentServedTestAuthor(preProvisionSnap, existingMember.agentRef) &&
        !(
          preProvisionTask.kind === "review" &&
          (preProvisionTask.reviewScope === "run" ||
            preProvisionTask.reviewScope === "delivery") &&
          resolveFinalReviewQuorum(preProvisionSnap, preProvisionTask.reviewScope) === 2 &&
          Object.values(preProvisionSnap.tasks).some((candidate) => {
            if (candidate.id === taskId) return false;
            if (candidate.kind !== "review") return false;
            if (candidate.reviewScope !== preProvisionTask.reviewScope) return false;
            if (candidate.status === "cancelled") return false;
            if (
              candidate.reviewTargetHead &&
              preProvisionTask.reviewTargetHead &&
              candidate.reviewTargetHead !== preProvisionTask.reviewTargetHead
            ) {
              return false;
            }
            if (candidate.status === "done" && candidate.verdict) {
              return agentRefEquals(
                candidate.verdict.reviewerRef,
                existingMember.agentRef,
              );
            }
            if (candidate.activeAttemptId) {
              const sibLease = preProvisionSnap.leases[candidate.activeAttemptId];
              return Boolean(
                sibLease &&
                  sibLease.status !== "revoked" &&
                  agentRefEquals(sibLease.agentRef, existingMember.agentRef),
              );
            }
            return false;
          })
        );
      if (existingMember && !reuseCheck.eligible) {
        engine.logger.debug(
          "dispatch",
          "idle_reuse_rejected",
          `Idle reuse rejected for role "${concreteRole}" task "${taskId}" at Gate ${reuseCheck.failedGate}: ${reuseCheck.reason}`,
          {
            runId,
            taskId,
            role: concreteRole,
            agentId: existingMember.agentRef.agentId,
            details: {
              failedGate: reuseCheck.failedGate,
              reason: reuseCheck.reason,
              transportMode: DIRECT_MCP_TRANSPORT,
            },
          },
        );
      }

      if (canReuseIdle) {
        // Issue lease + drain epoch-safe pendingDeliveries + update leaseRegistry
        // dynamically inside the lock, THEN send the FULL initial task packet
        // outside the lock; roll back lease, slot, drained deliveries, AND
        // leaseRegistry session pointer on send failure.
        let reuseLeased = false;
        let initialPacketText = "";
        let reuseAgentRef: AgentRef = existingMember.agentRef;
        let prevPendingDeliveries = [...existingMember.pendingDeliveries];
        let drainedIds = new Set<string>();
        const prevSessionSnapshot = existingSession
          ? {
              activeLease: existingSession.activeLease
                ? { ...existingSession.activeLease }
                : null,
              idleSince: existingSession.idleSince,
              lastTaskId: existingSession.lastTaskId,
              lastLineageRoot: existingSession.lastLineageRoot,
              lastReviewedLineageRoot: existingSession.lastReviewedLineageRoot,
              cwd: existingSession.cwd,
              provider: existingSession.provider,
              model: existingSession.model,
            }
          : null;
        const reuseSessionId = existingSession?.sessionId ?? null;

        await engine.deps.store.withRunLock(runId, async () => {
          const current = await engine.deps.store.loadSnapshot(runId);
          if (!current || current.status !== "active") return;
          const curTask = current.tasks[task.id];
          const curMember = current.members[concreteRole];
          if (!curTask || curTask.status !== "todo" || curTask.activeAttemptId !== null) {
            return;
          }
          if (!curMember || curMember.state !== "idle") return;
          if (!agentRefEquals(curMember.agentRef, existingMember.agentRef)) return;
          if (curMember.transportMode !== DIRECT_MCP_TRANSPORT) return;
          if (engine.isAgentIntentionallyArchived(curMember.agentRef)) return;
          const curMemberLease = curMember.activeAttemptId
            ? current.leases[curMember.activeAttemptId]
            : undefined;
          if (
            curMemberLease?.status === "waiting_dependency" ||
            curMemberLease?.status === "active"
          ) {
            return;
          }
          if (hasLiveLeaseForAgent(current.leases, curMember.agentRef)) return;
          if (DIRECT_MCP_TRANSPORT === "direct-mcp") {
            const liveSess = reuseSessionId
              ? engine.leaseRegistry.resolveSession(reuseSessionId)
              : null;
            if (
              !liveSess ||
              liveSess.revoked ||
              liveSess.activeLease !== null ||
              liveSess.agentRef === null ||
              !agentRefEquals(liveSess.agentRef, curMember.agentRef)
            ) {
              return;
            }
          }
          if (!isTaskCompatibleWithMode(current, curTask)) return;
          if (curTask.isolation !== effectiveTask.isolation) return;
          if (hasLineageConflict(current, runId, curTask)) return;
          if (
            curTask.testAuthor === true &&
            hasAgentServedBusinessEngineer(current, curMember.agentRef)
          ) {
            engine.logger.warn(
              "dispatch",
              "test_author_business_agent_rejected",
              `Refusing to issue testAuthor lease "${attemptId}" to an agent that served a business engineer task`,
              { runId, taskId, agentId: curMember.agentRef.agentId },
            );
            return;
          }
          const curMaxWriters = resolveEffectiveMaxConcurrentWriters(current);
          const curGate = evaluateSharedSoftDispatchGate(
            current,
            curTask,
            curMaxWriters,
          );
          if (!curGate.allowed) {
            logDeferredScopeLock(curTask, curMaxWriters, curGate);
            return;
          }

          const ts = engine.now();
          const issued = issueLease(
            current,
            {
              attemptId,
              taskId: task.id,
              role: concreteRole,
              agentRef: curMember.agentRef,
              baseCommit: ws.baseCommit,
              worktreePath: ws.worktreePath,
              branchName: ws.branchName,
              degradedCapabilities: degradedCapsBase,
            },
            ts,
          );
          if (!issued.ok) {
            if (engine.deps.logger) {
              engine.logger.error("dispatch", "idle_reuse_lease_failed", `Idle reuse issueLease failed: ${issued.error.code}`, {
                runId,
                taskId,
                role: concreteRole,
                details: { attemptId, code: issued.error.code, message: issued.error.message },
              });
            } else {
              console.error(
                `[orchestrator] dispatchReadyTasks(${runId}, ${taskId}): idle reuse issueLease failed: ${issued.error.code} ${issued.error.message}`,
              );
            }
            return;
          }

          prevPendingDeliveries = [...curMember.pendingDeliveries];

          const drained = drainMemberPendingDeliveries(
            issued.value.state,
            concreteRole,
            ts,
            {
              epochOverride: issued.value.lease.leaseEpoch,
              attemptIdOverride: issued.value.lease.attemptId,
            },
          );
          drainedIds = new Set(drained.deliveries.map((d) => d.id));

          const drainedMember = drained.state.members[concreteRole]!;
          const reusedProvider = drainedMember.provider ?? endpoint.provider;
          const reusedModel =
            drainedMember.model ??
            (endpoint.model.length > 0 ? endpoint.model : undefined);
          const nextState: RunState = {
            ...drained.state,
            members: {
              ...drained.state.members,
              [concreteRole]: {
                ...drainedMember,
                provider: reusedProvider,
                ...(reusedModel !== undefined ? { model: reusedModel } : {}),
                ...(spawnProfile !== undefined
                  ? { profileId: spawnProfile.id }
                  : {}),
                ...((drainedMember.reasoningEffort ?? endpoint.thinking) !== undefined
                  ? { reasoningEffort: drainedMember.reasoningEffort ?? endpoint.thinking }
                  : {}),
                transportMode: DIRECT_MCP_TRANSPORT,
                degradedCapabilities: degradedCapsBase,
              },
            },
          };

          initialPacketText = await buildTaskPacketWithExecutionEvidence(
            engine,
            nextState,
            nextState.tasks[task.id]!,
            issued.value.lease,
            completedDeps,
            drained.deliveries,
            { runId, ...packetOpts },
            scopedReviewExecutionPacket,
            detachedDeliveryCheckout,
          );
          reuseAgentRef = curMember.agentRef;

          await engine.persistAndEmit(nextState, issued.value.events);
          if (reuseSessionId) {
            engine.leaseRegistry.bindLease(
              reuseSessionId,
              {
                attemptId: issued.value.lease.attemptId,
                taskId: task.id,
                leaseEpoch: issued.value.lease.leaseEpoch,
                status: "active",
              },
              {
                agentRef: curMember.agentRef,
                cwd: ws.worktreePath,
                provider: reusedProvider,
                ...(reusedModel !== undefined ? { model: reusedModel } : {}),
                lastTaskId: task.id,
                ...(taskLineageRoot !== null ? { lastLineageRoot: taskLineageRoot } : {}),
                ...(taskReviewedLineageRoot !== null
                  ? { lastReviewedLineageRoot: taskReviewedLineageRoot }
                  : {}),
                idleSince: null,
              },
            );
          }
          engine.registerLeaseRole(issued.value.lease.attemptId, concurrencyKey);
          acquired = false;
        if (ws.baselineDirty) {
          engine.setLeaseBaselineDirty(issued.value.lease.attemptId, ws.baselineDirty);
        }
        reuseLeased = true;
        });

        if (!reuseLeased) {
          if (deliveryReviewCleanup) {
            await deliveryReviewCleanup();
            deliveryReviewCleanup = null;
            detachedDeliveryCheckout = undefined;
          }
          releaseSlot();
          continue;
        }
        if (
          engine.deps.driver.getAgentContextTokens ||
          engine.deps.driver.readRecentActivities
        ) {
          const baselineSnap = await engine.deps.store
            .loadSnapshot(runId)
            .catch(() => null);
          if (
            baselineSnap &&
            resolveStallAlertsEnabled(
              baselineSnap.mode,
              baselineSnap.teamTopology?.stallAlertsEnabled,
            )
          ) {
            await engine.stallTriage.sampleAndPersistLeaseBaseline(
              runId,
              attemptId,
              reuseAgentRef,
            );
          }
        }

        let sent = false;
        let sendThrew = false;
        try {
          sent = await engine.deps.driver.sendMessage(
            reuseAgentRef,
            initialPacketText,
            { queueIfBusy: false },
          );
          engine.logger.info("dispatch", "idle_reuse_dispatched", `Dispatched task "${taskId}" via idle reuse to "${concreteRole}"`, {
            runId,
            taskId,
            role: concreteRole,
            agentId: reuseAgentRef.agentId,
            details: { attemptId, sent, category: reuseCheck.category },
          });
        } catch (sendErr) {
          if (engine.deps.logger) {
            engine.logger.error("dispatch", "idle_reuse_send_threw", `Idle reuse sendMessage threw for "${concreteRole}"`, {
              runId,
              taskId,
              role: concreteRole,
              agentId: reuseAgentRef.agentId,
              details: { attemptId, error: sendErr instanceof Error ? sendErr.message : String(sendErr) },
            });
          } else {
            console.error(
              `[orchestrator] dispatchReadyTasks(${runId}, ${taskId}): idle reuse sendMessage threw:`,
              sendErr,
            );
          }
          sent = false;
          sendThrew = true;
        }

        if (!sent) {
          let rolledBackOk = false;
          let revocationPersisted = false;
          let postRollbackLeaseEpoch = preProvisionTask.leaseEpoch;
          await engine.deps.store.withRunLock(runId, async () => {
            const current = await engine.deps.store.loadSnapshot(runId);
            if (!current) return;
            if (current.tasks[task.id]?.activeAttemptId !== attemptId) return;
            const revoked = revokeActiveLease(
              current,
              task.id,
              "idle_reuse_send_failed",
              engine.now(),
            );
            if (!revoked.ok) return;
            let nextState = revoked.value.state;
            const mem = nextState.members[concreteRole];
            if (mem) {
              const existingIds = new Set(mem.pendingDeliveries.map((d) => d.id));
              const restoredDeliveries = prevPendingDeliveries.filter(
                (d) => drainedIds.has(d.id) && !existingIds.has(d.id),
              );
              nextState = {
                ...nextState,
                members: {
                  ...nextState.members,
                  [concreteRole]: {
                    ...mem,
                    pendingDeliveries: [...restoredDeliveries, ...mem.pendingDeliveries],
                  },
                },
              };
            }
            await engine.persistAndEmit(nextState, revoked.value.events);
            revocationPersisted = true;
            const rolledTask = nextState.tasks[task.id];
            if (rolledTask) {
              postRollbackLeaseEpoch = rolledTask.leaseEpoch;
            }
            rolledBackOk =
              nextState.status === "active" &&
              rolledTask?.status === "todo" &&
              rolledTask.activeAttemptId === null;
          });
          if (revocationPersisted) {
            if (reuseSessionId && prevSessionSnapshot) {
              engine.leaseRegistry.restoreLeaseState(
                reuseSessionId,
                prevSessionSnapshot,
                attemptId,
              );
            }
            engine.releaseLeaseRole(attemptId);
            engine.clearLeaseBaselineDirty(attemptId);
          }

          if (sendThrew || !rolledBackOk) {
            if (deliveryReviewCleanup) {
              await deliveryReviewCleanup();
              deliveryReviewCleanup = null;
              detachedDeliveryCheckout = undefined;
            }
            continue;
          }
          // sendMessage returned false (e.g. previous turn_finished not landed
          // yet): roll back the hot-reuse lease cleanly and fall back to fresh
          // spawn instead of leaving the task stranded in todo.
          if (!engine.concurrency.acquire(concurrencyKey, resolvedRole.maxConcurrency)) {
            await notifyConcurrencyStarvationIfNeeded(
              engine,
              runId,
              taskId,
              roleFamily,
              topology,
            );
            if (deliveryReviewCleanup) {
              await deliveryReviewCleanup();
              deliveryReviewCleanup = null;
              detachedDeliveryCheckout = undefined;
            }
            continue;
          }
          acquired = true;
          const prevAttemptId = attemptId;
          freshLeaseEpoch = postRollbackLeaseEpoch + 1;
          attemptId = `att-${preProvisionTask.id}-e${freshLeaseEpoch}-${engine.now()}-${randomUUID().slice(0, 8)}`;
          engine.logger.warn(
            "dispatch",
            "idle_reuse_fallback_spawn",
            `Idle reuse sendMessage returned false for role "${concreteRole}" task "${taskId}"; rolled back "${prevAttemptId}" and falling back to fresh spawn`,
            {
              runId,
              taskId,
              role: concreteRole,
              agentId: reuseAgentRef.agentId,
              details: {
                rolledBackAttemptId: prevAttemptId,
                nextAttemptId: attemptId,
                nextLeaseEpoch: freshLeaseEpoch,
                transportMode: DIRECT_MCP_TRANSPORT,
              },
            },
          );
        } else {
          continue;
        }
      }

      const issuedSession =
        DIRECT_MCP_TRANSPORT === "direct-mcp"
          ? engine.leaseRegistry.issueSession({
              runId,
              role: concreteRole,
              cwd: ws.worktreePath,
              provider: endpoint.provider,
              model: endpoint.model.length > 0 ? endpoint.model : null,
              lastTaskId: preProvisionTask.id,
              lastLineageRoot: taskLineageRoot,
              lastReviewedLineageRoot: taskReviewedLineageRoot,
              idleSince: null,
              now: engine.now(),
            })
          : null;
      issuedSessionId = issuedSession?.sessionId ?? null;
      const mcpSettings = await engine.resolveMcpHostSettings();
      const mcpEndpoint = buildMcpEndpointForLease(engine, mcpSettings, {
        runId,
        taskId: preProvisionTask.id,
        attemptId,
        leaseEpoch: freshLeaseEpoch,
        role: concreteRole,
        ...(issuedSession ? { sessionId: issuedSession.sessionId } : {}),
      });

      const previewLease: AttemptLease = {
        attemptId,
        taskId: preProvisionTask.id,
        role: concreteRole,
        agentRef: {
          hostId: resolvedRole.host,
          workspaceId: "pending",
          agentId: "pending",
        },
        leaseEpoch: freshLeaseEpoch,
        contractRevision: preProvisionTask.contractRevision,
        baseCommit: ws.baseCommit,
        worktreePath: ws.worktreePath,
        branchName: ws.branchName,
        status: "active",
        startedAt: engine.now(),
        lastActivityAt: engine.now(),
        remindersSent: 0,
        degradedCapabilities: degradedCapsBase,
      };
      // AUD-37: pass snapshot.teamName as 5th argument.
      const effectiveRole = effectiveRoleForTask(
        resolvedRole.role,
        preProvisionTask,
      );
      const effectivePermissions = resolveEffectiveTaskPermissions(
        resolvedRole.role,
        preProvisionTask,
      );
      // Role-only allowlist (never narrowed by task.skills) keeps the Member
      // Turn 0 prompt byte-identical for same-role hot reuse (prefix cache).
      const roleSkills = await loadRoleAuthorizedSkillSummaries(
        engine,
        snapshot.repoRoot,
        concreteRole,
        {
          runId,
          ...(snapshot.roleSkillMask !== undefined
            ? { roleSkillMask: snapshot.roleSkillMask }
            : {}),
          ...(snapshot.teamTopology !== undefined
            ? { topology: snapshot.teamTopology }
            : {}),
        },
      );
      // Shared prompt contract: Pass ONLY the role allowlist summaries
      // (never task.skills) through buildMemberSystemPrompt's authorizedSkills
      // index so the Turn 0 skill list stays role-only and prefix-cache stable.
      const systemPrompt = buildMemberSystemPrompt(
        concreteRole,
        effectiveRole,
        resolveRolePresetPrompt(effectiveRole),
        snapshot.language,
        snapshot.teamName,
        roleSkills.skills,
      );
      const batonSkillMaskEnv: Record<string, string> = {
        ...(ws.env ?? {}),
      };
      if (roleSkills.maskEnabled) {
        // Wildcard role allowlist ["*"] is forwarded verbatim as BATON_SKILL_MASK="*"
        // so runtime member_skill(list|read) authorizes every discovered skill.
        batonSkillMaskEnv.BATON_SKILL_MASK = isWildcardSkillList(
          roleSkills.roleAllowedSkills,
        )
          ? "*"
          : roleSkills.roleAllowedSkills.join(",");
      } else {
        delete batonSkillMaskEnv.BATON_SKILL_MASK;
      }
      const initialPrompt = await buildTaskPacketWithExecutionEvidence(
        engine,
        snapshot,
        preProvisionTask,
        previewLease,
        completedDeps,
        undefined,
        { runId, ...packetOpts },
        scopedReviewExecutionPacket,
        detachedDeliveryCheckout,
      );
      const sameHostAsCaptain = await isSameHostAsCaptain(
        engine,
        resolvedRole.host,
        snapshot.captainRef.hostId,
      );
      let spawned: { agentRef: AgentRef; degraded: string[] };
      try {
        spawned = await engine.deps.driver.spawnAgent({
          runId,
          role: concreteRole,
          hostId: resolvedRole.host,
          ...(sameHostAsCaptain
            ? {
                workspaceId: snapshot.captainRef.workspaceId,
                parentAgentId: snapshot.captainRef.agentId,
              }
            : {}),
          title: concreteRole,
          cwd: ws.worktreePath,
          endpoint,
          systemPrompt,
          initialPrompt,
          env: batonSkillMaskEnv,
          labels: {
            runId,
            taskId: task.id,
            role: concreteRole,
            ...(sameHostAsCaptain
              ? { "orchestrator.parent": snapshot.captainRef.agentId }
              : {}),
          },
          ...(mcpEndpoint !== undefined ? { mcpEndpoint } : {}),
          transportMode: DIRECT_MCP_TRANSPORT,
          effectivePermissions,
          ...(spawnProfile !== undefined
            ? { profile: spawnProfile, appendMemberPromptViaHook }
            : {}),
        });
      } catch (spawnErr) {
        if (issuedSession) {
          engine.leaseRegistry.revokeSession(
            issuedSession.sessionId,
            "spawn_failed",
            engine.now(),
          );
        }
        throw spawnErr;
      }
      spawnedAgentRef = spawned.agentRef;
      const degradedCaps = [...new Set([...degradedCapsBase, ...spawned.degraded])];
      engine.logger.info("dispatch", "agent_spawned", `Spawned agent for task "${taskId}" role "${concreteRole}"`, {
        runId,
        taskId,
        role: concreteRole,
        agentId: spawned.agentRef.agentId,
        details: {
          attemptId,
          hostId: resolvedRole.host,
          sameHostAsCaptain,
          parentAgentId: sameHostAsCaptain ? snapshot.captainRef.agentId : undefined,
          provider: endpoint.provider,
          model: endpoint.model,
          degraded: degradedCaps,
        },
      });

      let supersededIdleRef: AgentRef | null = null;
      await engine.deps.store.withRunLock(runId, async () => {
        const current = await engine.deps.store.loadSnapshot(runId);
        if (!current || current.status !== "active") return;
        const curTask = current.tasks[task.id];
        const curMember = current.members[concreteRole];
        if (!curTask || curTask.status !== "todo" || curTask.activeAttemptId !== null) {
          return;
        }
        if (
          curMember &&
          (curMember.state === "retired" ||
            BUSY_OR_UNAVAILABLE_MEMBER_STATES.has(curMember.state))
        ) {
          return;
        }
        const curMemberLease = curMember?.activeAttemptId
          ? current.leases[curMember.activeAttemptId]
          : undefined;
        if (curMemberLease?.status === "waiting_dependency") {
          return;
        }
        if (!isTaskCompatibleWithMode(current, curTask)) return;
        if (curTask.isolation !== effectiveTask.isolation) return;
        if (hasLineageConflict(current, runId, curTask)) return;
        const curMaxWriters = resolveEffectiveMaxConcurrentWriters(current);
        const curGate = evaluateSharedSoftDispatchGate(
          current,
          curTask,
          curMaxWriters,
        );
        if (!curGate.allowed) {
          logDeferredScopeLock(curTask, curMaxWriters, curGate);
          return;
        }
        if (
          preProvisionTask.testAuthor === true &&
          hasAgentServedBusinessEngineer(current, spawned.agentRef)
        ) {
          engine.logger.warn(
            "dispatch",
            "test_author_business_agent_rejected",
            `Refusing to issue testAuthor lease "${attemptId}" to an agent that served a business engineer task`,
            { runId, taskId, agentId: spawned.agentRef.agentId },
          );
          return;
        }
        const ts = engine.now();
        const issued = issueLease(
          current,
          {
            attemptId,
            taskId: task.id,
            role: concreteRole,
            agentRef: spawned.agentRef,
            baseCommit: ws.baseCommit,
            worktreePath: ws.worktreePath,
            branchName: ws.branchName,
            degradedCapabilities: degradedCaps,
          },
          ts,
        );
        if (!issued.ok) {
          if (engine.deps.logger) {
            engine.logger.error("dispatch", "issue_lease_failed", `issueLease failed: ${issued.error.code}`, {
              runId,
              taskId,
              role: concreteRole,
              details: { attemptId, code: issued.error.code, message: issued.error.message },
            });
          } else {
            console.error(
              `[orchestrator] dispatchReadyTasks(${runId}, ${taskId}): issueLease failed: ${issued.error.code} ${issued.error.message}`,
            );
          }
          return;
        }

        const prevMember = issued.value.state.members[concreteRole];
        const nextMember = {
          role: concreteRole,
          provider: endpoint.provider,
          ...(endpoint.model.length > 0 ? { model: endpoint.model } : {}),
          ...(spawnProfile !== undefined ? { profileId: spawnProfile.id } : {}),
          ...(endpoint.thinking !== undefined
            ? { reasoningEffort: endpoint.thinking }
            : {}),
          agentRef: spawned.agentRef,
          transportMode: DIRECT_MCP_TRANSPORT,
          state: "working" as const,
          activeTaskId: task.id,
          activeAttemptId: issued.value.lease.attemptId,
          degradedCapabilities: degradedCaps,
          pendingDeliveries: prevMember?.pendingDeliveries ?? [],
          spawnedAt: prevMember?.spawnedAt ?? ts,
          lastSeenAt: ts,
        };
        const nextState: RunState = {
          ...issued.value.state,
          members: {
            ...issued.value.state.members,
            [concreteRole]: nextMember,
          },
        };
        const candidateSupersededRef =
          curMember &&
          curMember.state === "idle" &&
          curMember.agentRef.agentId !== spawned.agentRef.agentId &&
          !agentRefEquals(current.captainRef, curMember.agentRef) &&
          !Object.values(nextState.leases).some(
            (lease) =>
              agentRefEquals(lease.agentRef, curMember.agentRef) &&
              (lease.status === "active" ||
                lease.status === "waiting_dependency" ||
                ((lease.status === "stalled" || lease.status === "host_offline") &&
                  nextState.tasks[lease.taskId]?.activeAttemptId === lease.attemptId)),
          ) &&
          !Object.values(nextState.members).some(
            (m) =>
              m.role !== concreteRole &&
              agentRefEquals(m.agentRef, curMember.agentRef),
          )
            ? curMember.agentRef
            : null;
        await engine.persistAndEmit(nextState, issued.value.events);
        if (issuedSession) {
          engine.leaseRegistry.bindLease(
            issuedSession.sessionId,
            {
              attemptId: issued.value.lease.attemptId,
              taskId: task.id,
              leaseEpoch: issued.value.lease.leaseEpoch,
              status: "active",
            },
            {
              agentRef: spawned.agentRef,
              cwd: ws.worktreePath,
              provider: endpoint.provider,
              ...(endpoint.model.length > 0 ? { model: endpoint.model } : {}),
              lastTaskId: task.id,
              lastLineageRoot: taskLineageRoot,
              lastReviewedLineageRoot: taskReviewedLineageRoot,
              idleSince: null,
            },
          );
        }
        leased = true;
        supersededIdleRef = candidateSupersededRef;
        engine.registerLeaseRole(issued.value.lease.attemptId, concurrencyKey);
        acquired = false;
        if (ws.baselineDirty) {
          engine.setLeaseBaselineDirty(issued.value.lease.attemptId, ws.baselineDirty);
        }
        engine.logger.info("dispatch", "lease_issued", `Issued lease "${issued.value.lease.attemptId}" (epoch=${issued.value.lease.leaseEpoch}) for "${taskId}"`, {
          runId,
          taskId,
          role: concreteRole,
          agentId: spawned.agentRef.agentId,
          details: {
            attemptId: issued.value.lease.attemptId,
            leaseEpoch: issued.value.lease.leaseEpoch,
            roleFamily,
            maxConcurrency: resolvedRole.maxConcurrency,
          },
        });
      });

      const toArchiveSuperseded = supersededIdleRef as AgentRef | null;
      if (!leased) {
        if (issuedSession) {
          engine.leaseRegistry.revokeSession(
            issuedSession.sessionId,
            "lease_not_persisted",
            engine.now(),
          );
        }
        if (spawnedAgentRef) {
          await engine.deps.driver.archiveAgent(spawnedAgentRef).catch(() => undefined);
        }
        if (deliveryReviewCleanup) {
          await deliveryReviewCleanup();
          deliveryReviewCleanup = null;
          detachedDeliveryCheckout = undefined;
        }
        releaseSlot();
      } else {
        if (
          spawnedAgentRef &&
          (engine.deps.driver.getAgentContextTokens ||
            engine.deps.driver.readRecentActivities)
        ) {
          const baselineSnap = await engine.deps.store
            .loadSnapshot(runId)
            .catch(() => null);
          if (
            baselineSnap &&
            resolveStallAlertsEnabled(
              baselineSnap.mode,
              baselineSnap.teamTopology?.stallAlertsEnabled,
            )
          ) {
            await engine.stallTriage.sampleAndPersistLeaseBaseline(
              runId,
              attemptId,
              spawnedAgentRef,
            );
          }
        }
        if (toArchiveSuperseded) {
        engine.leaseRegistry.revokeByAgent(
          toArchiveSuperseded,
          "superseded_idle",
          engine.now(),
        );
        const alreadyArchived = engine.isAgentIntentionallyArchived(toArchiveSuperseded);
        engine.markAgentIntentionallyArchived(toArchiveSuperseded);
        const alreadyClosed =
          alreadyArchived ||
          (await engine.deps.driver
            .getAgentState(toArchiveSuperseded)
            .catch(() => null)) === "closed";
        if (!alreadyClosed) {
          let archived = false;
          let archiveError: unknown = null;
          try {
            await engine.deps.driver.archiveAgent(toArchiveSuperseded);
            archived = true;
          } catch (archiveErr) {
            archiveError = archiveErr;
          }
          if (archived) {
            engine.logger.info(
              "dispatch",
              "superseded_idle_archived",
              `Archived superseded idle agent "${toArchiveSuperseded.agentId}" for role "${concreteRole}"`,
              {
                runId,
                taskId,
                role: concreteRole,
                agentId: toArchiveSuperseded.agentId,
                details: {
                  attemptId,
                  replacedByAgentId: spawned.agentRef.agentId,
                  transportMode: DIRECT_MCP_TRANSPORT,
                  fallbackReplaced: false,
                },
              },
            );
          } else {
            engine.logger.warn(
              "dispatch",
              "superseded_idle_archive_failed",
              `Failed to archive superseded idle agent "${toArchiveSuperseded.agentId}" for role "${concreteRole}"`,
              {
                runId,
                taskId,
                role: concreteRole,
                agentId: toArchiveSuperseded.agentId,
                details: {
                  attemptId,
                  replacedByAgentId: spawned.agentRef.agentId,
                  transportMode: DIRECT_MCP_TRANSPORT,
                  fallbackReplaced: false,
                  error:
                    archiveError instanceof Error
                      ? archiveError.message
                      : String(archiveError),
                },
              },
            );
          }
        }
        }
      }
    } catch (err) {
      if (engine.deps.logger) {
        engine.logger.error("dispatch", "dispatch_failed", `dispatchReadyTasks(${runId}, ${taskId}) role="${concreteRole}" failed`, {
          runId,
          taskId,
          role: concreteRole,
          details: { error: err instanceof Error ? err.message : String(err) },
        });
      } else {
        console.error(
          `[orchestrator] dispatchReadyTasks(${runId}, ${taskId}) role="${concreteRole}" failed:`,
          err,
        );
      }
      const errorMessage =
        err instanceof Error ? err.message : String(err);
      await engine.notifyCaptain(
        runId,
        `[dispatch_failed] Failed to dispatch task "${taskId}" to role "${concreteRole}": ${errorMessage}`,
        `dispatch_failed:${taskId}:${concreteRole}`,
        { kind: "dispatch_failed", taskId, wakeRequired: true },
      );
      if (!leased && issuedSessionId) {
        engine.leaseRegistry.revokeSession(
          issuedSessionId,
          "dispatch_failed",
          engine.now(),
        );
      }
      if (!leased && spawnedAgentRef) {
        await engine.deps.driver.archiveAgent(spawnedAgentRef).catch(() => undefined);
      }
      if (!leased && deliveryReviewCleanup) {
        await deliveryReviewCleanup();
        deliveryReviewCleanup = null;
      }
      releaseSlot();
    }
  }
}

export async function verifyAndCompleteTask(
  engine: OrchestratorEngine,
  params: {
    runId: string;
    taskId: string;
    attemptId: string;
    summary: string;
    expectedArtifacts?: readonly ArtifactEntry[];
    assertions?: readonly AssertionResult[];
    artifactRootDir?: string;
  },
): Promise<
  | {
      ok: true;
      evidence: VerificationEvidence | null;
      enqueuedMerge: boolean;
      piggybackMessages: MemberPendingDelivery[];
    }
  | {
      ok: false;
      code: string;
      message: string;
      details?: Record<string, unknown>;
      hint?: string;
      nextSteps?: string[];
    }
> {
  const { runId, taskId, attemptId, summary } = params;
  const verifyHint =
    "Verification failed; read the failing output, fix it, rerun verifyCommands, and do not resubmit identical evidence.";
  const verifyNextSteps = [
    "Read the failed verification output/evidence via member_task(action=\"show\") or orch_tasks(detail).",
    "Fix the failures and rerun verifyCommands to exit 0; keep the git diff within inScope.",
    "Call member_task(done) with the same active attemptId and corrected evidence; artifact-bundle paths must be under artifacts/<attemptId>/ and in the manifest.",
  ];
  let task: TaskContract | undefined;
  let lease: AttemptLease | undefined;
  let runTeamTopology: RunState["teamTopology"] | undefined;
  let runRepoRoot = engine.deps.worktrees.repoRoot;
  let runNotActiveStatus: RunState["status"] | null = null;
  let parkedLeaseTaskStatus: string | null = null;
  const parkedCompleteFailure = (taskStatus: string | null) => ({
    ok: false as const,
    code: "ERR_INVALID_STATE",
    message: `Task "${taskId}" (attempt "${attemptId}") is parked in "waiting_dependency"; cannot complete task until the captain calls orch_tasks(unpark). Your lease is NOT revoked—keep your work and wait to be resumed, or call member_report.`,
    details: {
      runId,
      taskId,
      attemptId,
      leaseStatus: "waiting_dependency",
      taskStatus,
    },
    hint: `Lease "${attemptId}" is parked in waiting_dependency (not revoked). Do not discard work or re-claim; wait for orch_tasks(action="unpark", taskId="${taskId}") before calling member_task(done), and use member_report for status updates.`,
    nextSteps: [
      `Wait for the captain to call orch_tasks(action="unpark", taskId="${taskId}") to resume your lease in-place`,
      `Use member_report(kind="progress"|"question"|"blocker") to communicate with the captain while parked`,
    ],
  });

  await engine.deps.store.withRunLock(runId, async () => {
    const state = await engine.deps.store.loadSnapshot(runId);
    if (!state) return;
    if (state.status !== "active") {
      runNotActiveStatus = state.status;
      return;
    }
    runRepoRoot = state.repoRoot;
    runTeamTopology = state.teamTopology;
    task = state.tasks[taskId];
    const active = state.leases[attemptId];
    if (
      task &&
      active &&
      task.activeAttemptId === attemptId &&
      active.status === "waiting_dependency"
    ) {
      parkedLeaseTaskStatus = task.status;
      return;
    }
    if (
      task &&
      active &&
      task.activeAttemptId === attemptId &&
      active.status === "active"
    ) {
      lease = active;
    }
  });

  if (runNotActiveStatus !== null) {
    return {
      ok: false,
      code: "ERR_INVALID_STATE",
      message: `Cannot complete task "${taskId}" while run "${runId}" is "${runNotActiveStatus}"`,
      details: { runId, taskId, attemptId, status: runNotActiveStatus },
      hint:
        runNotActiveStatus === "paused"
          ? `Run "${runId}" is paused; stop writing and do not resubmit until it resumes.`
          : `Run "${runId}" is "${runNotActiveStatus}"; actions are blocked until it is active.`,
      nextSteps: [
        "Inspect run status with member_task(action=\"show\") or orch_status.",
        "Stop writing; wait for the run to become active before retrying.",
        "Report a blocker to the Captain if the run stays inactive.",
      ],
    };
  }

  if (parkedLeaseTaskStatus !== null) {
    return parkedCompleteFailure(parkedLeaseTaskStatus);
  }

  if (!task || !lease) {
    await notifyCaptainLeaseRevokedSubmit(
      engine,
      runId,
      taskId,
      attemptId,
      summary,
    );
    return {
      ok: false,
      code: "ERR_LEASE_REVOKED",
      message: `Active lease "${attemptId}" for task "${taskId}" not found`,
      details: { runId, taskId, attemptId },
      hint:
        "This attempt is no longer active; stop writing and never retry with a stale attemptId.",
      nextSteps: [
        "Call member_task(action=\"show\") to inspect current status and attemptId.",
        "Wait for a fresh lease; re-claim only when instructed.",
        "Report a blocker via member_report and do not reuse the old attemptId.",
      ],
    };
  }

  // Review tasks and leases without bash permission never execute build or test
  // commands; verification remains scope/diff evidence only.
  const doneRoleSpec = resolveTeamRole(runTeamTopology, lease.role);
  const doneAllowBash = doneRoleSpec
    ? resolveEffectiveTaskPermissions(doneRoleSpec, task).allowBash
    : !isReadOnlyTaskKind(task.kind);
  const verificationTask: TaskContract =
    task.kind === "review" || !doneAllowBash
      ? { ...task, verifyCommands: [] }
      : task;

  if (task.kind === "review") {
    return {
      ok: false,
      code: "ERR_INVALID_STATE",
      message: `Task "${taskId}" is a review task; submit its verdict via member_verdict instead of member_task(done)`,
      details: { runId, taskId, attemptId, kind: "review" },
      hint: "Review tasks must be concluded with member_verdict, never member_task(done).",
      nextSteps: [
        "Call member_verdict({ runId, taskId, attemptId, verdict: \"pass\" | \"needs_revision\" | \"reject\", summary, findings }).",
        "Use your active review lease attemptId; inspect it with member_task(action=\"show\").",
        "Never call member_task(done) to close a review task.",
      ],
    };
  }

  const baselineDirty = engine.getLeaseBaselineDirty(attemptId);

  let evidence: VerificationEvidence | null = null;
  if (
    task.isolation === "remote-env" ||
    (params.expectedArtifacts && params.expectedArtifacts.length > 0)
  ) {
    const artifactRoot =
      params.artifactRootDir ?? path.join(engine.deps.store.baseDir, runId);
    evidence = await engine.deps.verifier.verifyArtifactBundleTask({
      attemptId,
      expectedArtifacts: params.expectedArtifacts ?? [],
      artifactRootDir: artifactRoot,
      assertions: params.assertions ?? [],
    });
  } else if (task.isolation === "remote-git" && lease.worktreePath === null) {
    // F-M2: fetch remote-git branch into a temporary detached worktree and verify independently
    if (!lease.branchName) {
      return {
        ok: false,
        code: "ERR_VERIFY_FAILED",
        message: `remote-git task "${taskId}" has no branchName to fetch for verification`,
        details: { runId, taskId, attemptId },
        hint: verifyHint,
        nextSteps: verifyNextSteps,
      };
    }
    const repoRoot = runRepoRoot;
    const git = engine.deps.verifier.git;
    const fetched = await git.run(repoRoot, [
      "fetch",
      "origin",
      `${lease.branchName}:refs/heads/${lease.branchName}`,
    ]);
    let refToVerify = `refs/heads/${lease.branchName}`;
    if (fetched.exitCode !== 0) {
      const localCheck = await git.run(repoRoot, [
        "rev-parse",
        "--verify",
        "--quiet",
        refToVerify,
      ]);
      if (localCheck.exitCode !== 0) {
        return {
          ok: false,
          code: "ERR_VERIFY_FAILED",
          message: `Failed to fetch remote-git branch "${lease.branchName}" for independent verification: ${fetched.stderr.trim() || fetched.stdout.trim()}`,
          details: { runId, taskId, attemptId, branchName: lease.branchName },
          hint: verifyHint,
          nextSteps: verifyNextSteps,
        };
      }
    }
    const tmpWtRoot = await mkdtemp(path.join(tmpdir(), "dpo-remote-git-"));
    const tmpWt = path.join(tmpWtRoot, "wt");
    try {
      const added = await git.run(repoRoot, [
        "worktree",
        "add",
        "--detach",
        tmpWt,
        refToVerify,
      ]);
      if (added.exitCode !== 0) {
        return {
          ok: false,
          code: "ERR_VERIFY_FAILED",
          message: `Failed to checkout remote-git branch "${lease.branchName}" for verification: ${added.stderr.trim() || added.stdout.trim()}`,
          details: { runId, taskId, attemptId, branchName: lease.branchName },
          hint: verifyHint,
          nextSteps: verifyNextSteps,
        };
      }
      evidence = await engine.deps.verifier.verifyGitDiffTask({
        task: verificationTask,
        lease,
        worktreePath: tmpWt,
      });
    } finally {
      await git.run(repoRoot, ["worktree", "remove", "--force", tmpWt]).catch(() => undefined);
      await rm(tmpWtRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  const verifiedLease = lease!;
  const verifiedTask = task!;
  const completedRole = verifiedLease.role;
  const completedEpoch = verifiedLease.leaseEpoch;
  let shouldWakeCaptain = true;

  const isBranchlessSharedWorkspace =
    verifiedLease.branchName === null &&
    verifiedLease.worktreePath !== null &&
    (verifiedTask.isolation === "shared-soft" ||
      verifiedTask.isolation === "read-only" ||
      isReadOnlyTaskKind(verifiedTask.kind));

  let debuggerTransition:
    | {
        agentRef: AgentRef;
        attemptId: string;
        state: RunState;
        dispatchDebugger: boolean;
      }
    | null = null;
  const stderrTailFor = (failed: VerificationEvidence): string =>
    failed.kind === "git-diff"
      ? failed.commandsRun
          .filter((run) => !run.passed || run.exitCode !== 0 || run.timedOut)
          .map((run) => run.stderrTail)
          .filter((tail) => tail.trim().length > 0)
          .join("\n")
      : "";

  const handleFailedEvidence = async (
    failed: VerificationEvidence,
  ): Promise<{
    ok: false;
    code: string;
    message: string;
    details?: Record<string, unknown>;
    hint?: string;
    nextSteps?: string[];
  }> => {
    const stderrTail = stderrTailFor(failed);
    const verificationDetails =
      failed.kind === "git-diff"
        ? {
            outOfScopeViolations: failed.outOfScopeViolations.slice(0, 20),
            failedCommands: failed.commandsRun
              .filter((run) => !run.passed || run.exitCode !== 0 || run.timedOut)
              .map((run) => ({
                command: run.command,
                exitCode: run.exitCode,
                timedOut: run.timedOut,
                stdoutTail: run.stdoutTail,
                stderrTail: run.stderrTail,
              })),
          }
        : {
            failedAssertions: failed.assertions
              .filter((assertion) => !assertion.passed)
              .map((assertion) => assertion.name)
              .slice(0, 20),
            artifactCount: failed.artifacts.length,
          };
    const standardFailure = (extra?: Record<string, unknown>) => ({
      ok: false as const,
      code: "ERR_VERIFY_FAILED",
      message: `Independent verification failed for task "${taskId}" (attempt "${attemptId}")`,
      details: { runId, taskId, attemptId, stderrTail, ...verificationDetails, ...extra },
      hint: verifyHint,
      nextSteps: verifyNextSteps,
    });

    const isDebugger = verifiedTask.role === "debugger";
    const isEngineer = isBusinessEngineerTask(verifiedTask);
    if (!isDebugger && !isEngineer) return standardFailure();

    let leaseSuperseded = false;
    await engine.deps.store.withRunLock(runId, async () => {
      const current = await engine.deps.store.loadSnapshot(runId);
      if (!current || current.status !== "active") {
        leaseSuperseded = true;
        return;
      }
      const curTask = current.tasks[taskId];
      const curLease = current.leases[attemptId];
      if (
        !curTask ||
        !curLease ||
        curTask.activeAttemptId !== attemptId ||
        curLease.status !== "active" ||
        curLease.leaseEpoch !== verifiedLease.leaseEpoch
      ) {
        leaseSuperseded = true;
        return;
      }

      const now = engine.now();
      const verifyFailCount = (curTask.verifyFailCount ?? 0) + 1;
      const failureStreak = (curTask.failureStreak ?? 0) + 1;
      const debuggerVerifyAttempts = isDebugger
        ? (curTask.debuggerVerifyAttempts ?? 0) + 1
        : (curTask.debuggerVerifyAttempts ?? 0);
      const countedTask: TaskContract = {
        ...curTask,
        verifyFailCount,
        failureStreak,
        debuggerVerifyAttempts,
        verificationFailures: [
          ...(curTask.verificationFailures ?? []),
          { at: now, stderrTail, evidence: failed },
        ],
        updatedAt: now,
      };
      let nextState: RunState = {
        ...current,
        tasks: { ...current.tasks, [taskId]: countedTask },
        updatedAt: now,
      };
      const event = appendSystemEvent(
        nextState,
        {
          type: "task.verification_failed",
          taskId,
          attemptId,
          reason: stderrTail || "verification commands or assertions failed",
          failureStreak,
        },
        now,
      );
      nextState = event.state;
      const events: OrchEvent[] = [event.event];

      const shouldTakeOver =
        isEngineer &&
        verifyFailCount >= 2 &&
        verifiedTask.isolation === "worktree" &&
        verifiedLease.worktreePath !== null &&
        verifiedLease.branchName !== null;
      const shouldEscalate =
        isDebugger && debuggerVerifyAttempts >= MAX_DEBUGGER_VERIFY_ATTEMPTS;

      if (shouldTakeOver && verifiedLease.worktreePath) {
        try {
          const checkpoint = await engine
            .worktreesFor(current.repoRoot)
            .capturePreDebuggerCheckpoint({
              runId,
              taskId,
              worktreePath: verifiedLease.worktreePath,
            });
          const revoked = revokeActiveLease(
            nextState,
            taskId,
            `verify_failures:${verifyFailCount}:debugger_takeover`,
            now,
          );
          if (revoked.ok) {
            nextState = revoked.value.state;
            events.push(...revoked.value.events);
            const revokedTask = nextState.tasks[taskId] ?? countedTask;
            const nextRevision = revokedTask.contractRevision + 1;
            const takeoverSkills = intersectSkillsForDebuggerTakeover({
              state: nextState,
              taskId,
              fromRole: revokedTask.role,
              taskSkills: revokedTask.skills ?? countedTask.skills,
              source: "verify_failure_debugger_takeover",
            });
            if (takeoverSkills.warning) {
              // Structured, Conductor-side diagnostics only: NEVER forward the
              // debugger allowlist to the revoked engineer's ERR_VERIFY_FAILED.
              engine.logger.warn(
                "dispatch",
                "skill_mask_intersection",
                takeoverSkills.warning.message,
                {
                  runId,
                  taskId,
                  role: "debugger",
                  details: { ...takeoverSkills.warning },
                },
              );
            }
            const amended = appendSystemEvent(
              nextState,
              {
                type: "task.amended",
                taskId,
                contractRevision: nextRevision,
              },
              now,
            );
            nextState = {
              ...amended.state,
              tasks: {
                ...amended.state.tasks,
                [taskId]: {
                  ...amended.state.tasks[taskId]!,
                  role: "debugger",
                  status: "todo",
                  activeAttemptId: null,
                  contractRevision: nextRevision,
                  ...(takeoverSkills.skills !== undefined
                    ? { skills: takeoverSkills.skills }
                    : {}),
                  preDebuggerRef: checkpoint.ref,
                  updatedAt: now,
                },
              },
            };
            events.push(amended.event);
          }
        } catch (error) {
          engine.logger.warn(
            "dispatch",
            "pre_debugger_checkpoint_failed",
            `Keeping hot lease "${attemptId}" because the pre-debugger checkpoint failed: ${error instanceof Error ? error.message : String(error)}`,
            { runId, taskId, details: { attemptId } },
          );
        }
      } else if (shouldEscalate) {
        const revoked = revokeActiveLease(
          nextState,
          taskId,
          `debugger_verify_attempts_exhausted:${debuggerVerifyAttempts}`,
          now,
        );
        if (revoked.ok) {
          nextState = revoked.value.state;
          events.push(...revoked.value.events);
          const escalated = appendSystemEvent(
            nextState,
            {
              type: "task.escalated",
              taskId,
              reason: `Debugger verification exhausted ${debuggerVerifyAttempts}/${MAX_DEBUGGER_VERIFY_ATTEMPTS} attempts`,
            },
            now,
          );
          nextState = {
            ...escalated.state,
            tasks: {
              ...escalated.state.tasks,
              [taskId]: {
                ...escalated.state.tasks[taskId]!,
                status: "escalated",
                activeAttemptId: null,
                updatedAt: now,
              },
            },
          };
          events.push(escalated.event);
        }
      }

      await engine.persistAndEmit(nextState, events);
      const nextTask = nextState.tasks[taskId]!;
      if (
        nextTask.activeAttemptId === null &&
        nextState.leases[attemptId]?.status === "revoked" &&
        (nextTask.role !== verifiedTask.role || nextTask.status === "escalated")
      ) {
        debuggerTransition = {
          agentRef: verifiedLease.agentRef,
          attemptId,
          state: nextState,
          dispatchDebugger: nextTask.role === "debugger" && nextTask.status === "todo",
        };
      }
    });
    if (leaseSuperseded) {
      await notifyCaptainLeaseRevokedSubmit(
        engine,
        runId,
        taskId,
        attemptId,
        summary,
      );
      return {
        ok: false as const,
        code: "ERR_LEASE_REVOKED",
        message: "Lease superseded during verification",
        details: { runId, taskId, attemptId, stderrTail },
      };
    }

    if (debuggerTransition) {
      const transition = debuggerTransition;
      await engine.deps.driver.abortAgent(transition.agentRef).catch(() => undefined);
      engine.releaseLeaseRole(attemptId);
      engine.leaseRegistry.unbindByAttempt(runId, attemptId, {
        lastTaskId: taskId,
        idleSince: engine.now(),
      });
      engine.clearLeaseBaselineDirty(attemptId);
      if (transition.dispatchDebugger) {
        engine.requestAdvance(runId);
        return {
          ...standardFailure({
            debuggerTakeover: true,
            preDebuggerRef: transition.state.tasks[taskId]?.preDebuggerRef,
          }),
          hint: "This engineer attempt has been revoked; stop writing. A debugger is taking over the preserved worktree.",
          nextSteps: [
            "Stop writing and do not retry this revoked attemptId.",
            "Wait for the debugger's independently issued lease and <debugger_takeover> packet.",
          ],
        };
      }
      await engine.notifyCaptain(
        runId,
        `[debugger_verify_attempts_exhausted] Task "${taskId}" exhausted ${MAX_DEBUGGER_VERIFY_ATTEMPTS} debugger verification attempts and is escalated.`,
        `debugger_verify_attempts_exhausted:${taskId}:${attemptId}`,
        { kind: "task_escalated", taskId, attemptId, wakeRequired: true },
      );
      return {
        ...standardFailure({ debuggerAttemptsExhausted: true }),
        hint: "This debugger attempt is revoked and the task is escalated; do not retry with this attemptId.",
        nextSteps: ["Stop writing; wait for Captain/manual intervention."],
      };
    }
    const currentTask = await engine.deps.store.loadSnapshot(runId).then((state) => state?.tasks[taskId]);
    return standardFailure({
      verifyFailCount: currentTask?.verifyFailCount,
      debuggerVerifyAttempts: currentTask?.debuggerVerifyAttempts,
    });
  };

  const completeAfterVerify = async (
    verifiedEvidence: VerificationEvidence | null,
    postDirtyPatch: Readonly<Record<string, string | null>> | null,
    preservedBaseline?: Readonly<Record<string, string>>,
  ): Promise<
    | {
        ok: true;
        evidence: VerificationEvidence | null;
        enqueuedMerge: boolean;
        piggybackMessages: MemberPendingDelivery[];
      }
    | {
        ok: false;
        code: string;
        message: string;
        details?: Record<string, unknown>;
        hint?: string;
        nextSteps?: string[];
      }
  > => {
    const evidence = verifiedEvidence;
    if (evidence && !evidence.allPassed) {
      return await handleFailedEvidence(evidence);
  }

  if (
    evidence?.kind === "git-diff" &&
    verifiedLease.worktreePath &&
    verifiedLease.branchName &&
    MERGEABLE_KINDS.has(verifiedTask.kind)
  ) {
    // Re-check lease state under lock right before committing so a concurrent
    // park/revoke never mutates the parked branch or returns ERR_LEASE_REVOKED.
    let preCommitFailure:
      | {
          ok: false;
          code: string;
          message: string;
          details?: Record<string, unknown>;
          hint?: string;
          nextSteps?: string[];
        }
      | null = null;
    await engine.deps.store.withRunLock(runId, async () => {
      const current = await engine.deps.store.loadSnapshot(runId);
      if (!current) {
        preCommitFailure = {
          ok: false,
          code: "ERR_LEASE_REVOKED",
          message: `Active lease "${attemptId}" for task "${taskId}" not found`,
          details: { runId, taskId, attemptId },
          hint: "This attempt is no longer active; stop writing and never retry with a stale attemptId.",
          nextSteps: [
            "Call member_task(action=\"show\") to inspect current status and attemptId.",
            "Wait for a fresh lease; re-claim only when instructed.",
            "Report a blocker via member_report and do not reuse the old attemptId.",
          ],
        };
        return;
      }
      if (current.status !== "active") {
        preCommitFailure = {
          ok: false,
          code: "ERR_INVALID_STATE",
          message: `Cannot complete task "${taskId}" while run "${runId}" is "${current.status}"`,
          details: { runId, taskId, attemptId, status: current.status },
          hint:
            current.status === "paused"
              ? `Run "${runId}" is paused; stop writing and do not resubmit until it resumes.`
              : `Run "${runId}" is "${current.status}"; actions are blocked until it is active.`,
          nextSteps: [
            "Inspect run status with member_task(action=\"show\") or orch_status.",
            "Stop writing; wait for the run to become active before retrying.",
            "Report a blocker to the Captain if the run stays inactive.",
          ],
        };
        return;
      }
      const curTask = current.tasks[taskId];
      const curLease = current.leases[attemptId];
      if (
        curTask &&
        curLease &&
        curTask.activeAttemptId === attemptId &&
        curLease.status === "waiting_dependency"
      ) {
        preCommitFailure = parkedCompleteFailure(curTask.status);
        return;
      }
      if (
        !curTask ||
        !curLease ||
        curTask.activeAttemptId !== attemptId ||
        curLease.status !== "active"
      ) {
        preCommitFailure = {
          ok: false,
          code: "ERR_LEASE_REVOKED",
          message: `Active lease "${attemptId}" for task "${taskId}" not found`,
          details: { runId, taskId, attemptId },
          hint: "This attempt is no longer active; stop writing and never retry with a stale attemptId.",
          nextSteps: [
            "Call member_task(action=\"show\") to inspect current status and attemptId.",
            "Wait for a fresh lease; re-claim only when instructed.",
            "Report a blocker via member_report and do not reuse the old attemptId.",
          ],
        };
      }
    });
    const preCommitFailureCode = (
      preCommitFailure as { code?: string } | null
    )?.code;
    if (preCommitFailure) {
      if (preCommitFailureCode === "ERR_LEASE_REVOKED") {
        await notifyCaptainLeaseRevokedSubmit(
          engine,
          runId,
          taskId,
          attemptId,
          summary,
        );
      }
      return preCommitFailure;
    }

    // AUD-06: never swallow commitTaskChanges failure; return ERR_VERIFY_FAILED.
    try {
      await engine.worktreesFor(runRepoRoot).commitTaskChanges(
        verifiedLease.worktreePath,
        `orch(${runId}): ${verifiedTask.id} ${verifiedTask.title}`,
      );
    } catch (commitErr) {
      return {
        ok: false,
        code: "ERR_VERIFY_FAILED",
        message: `Failed to commit task changes for "${taskId}" (attempt "${attemptId}"): ${
          commitErr instanceof Error ? commitErr.message : String(commitErr)
        }`,
        details: { runId, taskId, attemptId },
        hint: verifyHint,
        nextSteps: verifyNextSteps,
      };
    }
  }

  let result:
    | {
        ok: true;
        evidence: VerificationEvidence | null;
        enqueuedMerge: boolean;
        piggybackMessages: MemberPendingDelivery[];
      }
    | {
        ok: false;
        code: string;
        message: string;
        details?: Record<string, unknown>;
        hint?: string;
        nextSteps?: string[];
      } = {
    ok: false,
    code: "ERR_LEASE_REVOKED",
    message: "Lease superseded during verification",
    details: { runId, taskId, attemptId },
    hint: "This attempt is no longer active; stop writing and never retry with a stale attemptId.",
    nextSteps: [
      "Call member_task(action=\"show\") to inspect current status and attemptId.",
      "Wait for a fresh lease; re-claim only when instructed.",
      "Report a blocker via member_report and do not reuse the old attemptId.",
    ],
  };

  await engine.deps.store.withRunLock(runId, async () => {
    const current = await engine.deps.store.loadSnapshot(runId);
    if (!current) return;
    const curTask = current.tasks[taskId];
    const curLease = current.leases[attemptId];
    if (
      curTask &&
      curLease &&
      curTask.activeAttemptId === attemptId &&
      curLease.status === "waiting_dependency"
    ) {
      result = parkedCompleteFailure(curTask.status);
      return;
    }
    const ts = engine.now();
    // Drain deliveries scoped to the completing lease BEFORE completeLease
    // calls pruneStaleMemberDeliveries; only persist if completeLease succeeds.
    const drained = drainMemberPendingDeliveries(current, completedRole, ts, {
      epochOverride: completedEpoch,
      attemptIdOverride: attemptId,
    });
    const completed = completeLease(
      drained.state,
      taskId,
      attemptId,
      evidence,
      summary,
      ts,
    );
    if (!completed.ok) {
      result = {
        ok: false,
        code: completed.error.code,
        message: completed.error.message,
        ...(completed.error.details ? { details: completed.error.details } : {}),
      };
      return;
    }

    let nextState = completed.value.state;
    const events: OrchEvent[] = [...completed.value.events];
    let enqueuedMerge = false;

    // F-B2 & L1/L3 merge gating:
    // - L0/L1 forbid MergeQueue entirely.
    // - L3 (contract) requires a completed heterogeneous independent review(pass).
    // - Pending (non-cancelled) review always blocks premature enqueue.
    const modePolicy = MODE_POLICY_TABLE[current.mode];
    const hasPendingReview = Object.values(current.tasks).some(
      (candidate) =>
        candidate.kind === "review" &&
        candidate.reviewedTaskId === taskId &&
        candidate.status !== "cancelled",
    );
    const doneTaskCandidate = nextState.tasks[taskId] ?? task!;
    const effectiveQuorum: number = resolveEffectiveReviewQuorum(
      current.mode,
      doneTaskCandidate,
      current.runOverlay,
      current.reviewPolicy,
    );
    const requiresIndependentReview = effectiveQuorum > 0;
    const reviewSatisfied =
      !requiresIndependentReview ||
      hasIndependentReviewPass(nextState, doneTaskCandidate);

    if (
      modePolicy.allowMergeQueue &&
      reviewSatisfied &&
      evidence?.kind === "git-diff" &&
      lease?.branchName &&
      MERGEABLE_KINDS.has(task!.kind) &&
      !hasPendingReview
    ) {
      const entry: MergeQueueEntry = {
        id: `mq-${taskId}-${ts}`,
        taskId,
        attemptId,
        branchName: lease.branchName,
        resultTreeHash: evidence.resultTreeHash,
        mergeAfter: [...(doneTaskCandidate.mergeAfter ?? [])],
        status: "queued",
        conflictFiles: [],
        enqueuedAt: ts,
        updatedAt: ts,
      };
      const mqEvt = appendSystemEvent(
        nextState,
        {
          type: "merge.enqueued",
          entryId: entry.id,
          taskId,
          branchName: entry.branchName,
        },
        ts,
      );
      nextState = {
        ...mqEvt.state,
        mergeQueue: [...mqEvt.state.mergeQueue, entry],
      };
      events.push(mqEvt.event);
      enqueuedMerge = true;
    }

    const doneTask = nextState.tasks[taskId];
    if (doneTask) {
      shouldWakeCaptain = shouldTaskCompletionWakeCaptain(nextState, doneTask);
    }

    engine.releaseLeaseRole(attemptId);
    if (
      isBranchlessSharedWorkspace &&
      verifiedEvidence?.kind === "git-diff" &&
      preservedBaseline !== undefined
    ) {
      // Restore the live baseline captured inside VerifyMutex before releasing
      // the lock so concurrent member_task(done) calls neither expose an
      // undefined window nor overwrite sibling propagations with stale copies.
      engine.setLeaseBaselineDirty(attemptId, { ...preservedBaseline });
    }
    await engine.persistAndEmit(nextState, events);
    engine.leaseRegistry.unbindByAttempt(runId, attemptId, {
      lastTaskId: taskId,
      lastLineageRoot:
        doneTaskCandidate.kind !== "review"
          ? resolveTaskLineageRoot(nextState.tasks, doneTaskCandidate)
          : null,
      idleSince: ts,
    });
    result = {
      ok: true,
      evidence,
      enqueuedMerge,
      piggybackMessages: drained.deliveries,
    };
  });

    const completedOut = result as
      | {
          ok: true;
          evidence: VerificationEvidence | null;
          enqueuedMerge: boolean;
          piggybackMessages: MemberPendingDelivery[];
        }
      | {
          ok: false;
          code: string;
          message: string;
          details?: Record<string, unknown>;
          hint?: string;
          nextSteps?: string[];
        };
    // W1-B1: Propagate post-completion hashes of verified shared-soft writes
    // into all other active and review-pending branchless leases on the same
    // repoRoot BEFORE releasing VerifyMutex.
    if (
      completedOut.ok &&
      postDirtyPatch &&
      Object.keys(postDirtyPatch).length > 0
    ) {
      const targetRepo = normalizeRepoRootKey(runRepoRoot);
      const runsToPatch: RunState[] = [];
      const curRunSnap = await engine.deps.store.loadSnapshot(runId).catch(() => null);
      if (curRunSnap) runsToPatch.push(curRunSnap);
      const otherRuns = await engine.listRuns().catch(() => [] as RunState[]);
      for (const r of otherRuns) {
        if (r.runId === runId) continue;
        if (isTerminalRunStatus(r.status)) continue;
        if (normalizeRepoRootKey(r.repoRoot) !== targetRepo) continue;
        runsToPatch.push(r);
      }
      for (const st of runsToPatch) {
        const isCurrentRun = st.runId === runId;
        for (const otherLease of Object.values(st.leases)) {
          if (isCurrentRun && otherLease.attemptId === attemptId) continue;
          if (otherLease.branchName !== null || otherLease.worktreePath === null) {
            continue;
          }
          if (engine.getLeaseBaselineDirty(otherLease.attemptId) === undefined) {
            continue;
          }
          const otherTask = st.tasks[otherLease.taskId];
          if (!otherTask) continue;
          const isActiveSibling = isNonTerminalLeaseStatus(otherLease.status);
          const isReviewPending =
            otherLease.status === "completed" &&
            otherTask.evidence?.kind === "git-diff" &&
            (otherTask.verdict === null ||
              Object.values(st.tasks).some(
                (t) =>
                  t.kind === "review" &&
                  t.reviewedTaskId === otherTask.id &&
                  t.status !== "cancelled",
              ));
          if (!isActiveSibling && !isReviewPending) continue;
          const filteredPatch: Record<string, string | null> = {};
          for (const [relPath, hash] of Object.entries(postDirtyPatch)) {
            if (matchesSecretGlobLocal(relPath)) continue;
            if (taskOwnInScopeCoversPath(otherTask, relPath)) continue;
            filteredPatch[relPath] = hash;
          }
          if (Object.keys(filteredPatch).length > 0) {
            engine.updateLeaseBaselineDirty(otherLease.attemptId, filteredPatch);
          }
        }
      }
    }
    return completedOut;
  };

  let finalResult: Awaited<ReturnType<typeof completeAfterVerify>>;
  if (isBranchlessSharedWorkspace && !evidence) {
    const wtPath = lease.worktreePath!;
    finalResult = await engine.withRepoVerifyMutex(runRepoRoot, async () => {
      const freshState = await engine.deps.store
        .loadSnapshot(runId)
        .catch(() => null);
      const otherActiveScopes = await collectOtherActiveSharedSoftScopes(
        engine,
        runRepoRoot,
        taskId,
        attemptId,
        freshState,
      );
      const freshBaseline = engine.getLeaseBaselineDirty(attemptId);
      const verifiedEvidence = await engine.deps.verifier.verifyGitDiffTask({
        task: verificationTask,
        lease: lease!,
        worktreePath: wtPath,
        ...(freshBaseline ? { baselineDirty: freshBaseline } : {}),
        ...(otherActiveScopes.length > 0 ? { otherActiveScopes } : {}),
      });
      let postDirtyPatch: Record<string, string | null> | null = null;
      if (
        verifiedEvidence.allPassed &&
        verifiedEvidence.kind === "git-diff" &&
        !isReadOnlyTaskKind(task!.kind) &&
        verifiedEvidence.actualChangedPaths.length > 0
      ) {
        const currentDirty = await captureDirtyFingerprints(
          engine.deps.verifier.git,
          wtPath,
        ).catch(() => null);
        if (currentDirty) {
          postDirtyPatch = {};
          for (const rawPath of verifiedEvidence.actualChangedPaths) {
            const rel = normalizeRelPath(rawPath);
            if (rel.length === 0 || matchesSecretGlobLocal(rel)) continue;
            postDirtyPatch[rel] = currentDirty[rel] ?? null;
          }
        }
      }
      return await completeAfterVerify(verifiedEvidence, postDirtyPatch, freshBaseline);
    });
  } else {
    if (!evidence && lease.worktreePath !== null) {
      evidence = await engine.deps.verifier.verifyGitDiffTask({
        task: verificationTask,
        lease,
        worktreePath: lease.worktreePath,
        ...(baselineDirty ? { baselineDirty } : {}),
      });
    }
    finalResult = await completeAfterVerify(evidence, null);
  }
  if (!finalResult.ok && finalResult.code === "ERR_LEASE_REVOKED") {
    await notifyCaptainLeaseRevokedSubmit(
      engine,
      runId,
      taskId,
      attemptId,
      summary,
    );
  }
  if (finalResult.ok) {
    await engine.notifyCaptainWithOptionalTerminal(
      runId,
      `[task_completed] Task "${taskId}" completed by "${completedRole}"${
        finalResult.enqueuedMerge ? " (enqueued for merge)" : ""
      }. Summary: ${summary}`,
      `task_completed:${taskId}:${attemptId}`,
      {
        kind: "task_completed",
        wakeRequired: shouldWakeCaptain,
        taskId,
        attemptId,
        fromRole: completedRole,
      },
    );
  }

  return finalResult;
}

export function isMergeQueueEntryReadyForIntegration(
  state: RunState,
  entry: MergeQueueEntry,
): boolean {
  return isMergeQueueEntryReady(state, entry);
}

function availableMergeRecoveryReviewId(
  tasks: Readonly<Record<string, TaskContract>>,
  taskId: string,
  repairRound: number,
  seat: number,
): string {
  const prefix = `${taskId}-merge-recovery-r${repairRound}-review-${seat}`;
  let candidate = prefix;
  let suffix = 2;
  while (Object.prototype.hasOwnProperty.call(tasks, candidate)) {
    candidate = `${prefix}-${suffix++}`;
  }
  return candidate;
}

function reopenMergeFailureUnderDebugger(params: {
  state: RunState;
  entry: MergeQueueEntry;
  reason: string;
  scope: readonly string[];
  verifyCommands: readonly string[];
  preparationNote?: string;
  now: number;
}): {
  state: RunState;
  events: OrchEvent[];
  warnings?: SkillMaskIntersectionWarning[];
} {
  const { state, entry, reason, now } = params;
  const original = state.tasks[entry.taskId];
  if (!original) return { state, events: [] };
  const contractRevision = original.contractRevision + 1;
  const repairRound = original.repairRound + 1;
  const takeoverSkills = intersectSkillsForDebuggerTakeover({
    state,
    taskId: original.id,
    fromRole: original.role,
    taskSkills: original.skills,
    source: "merge_failure_debugger_reopen",
  });
  // The structured skill-mask warning is returned to the caller and attached
  // to the Conductor notice / structured log once the transition commits.
  const amended = appendSystemEvent(
    state,
    { type: "task.amended", taskId: original.id, contractRevision },
    now,
  );
  const previousEvidence = original.evidence;
  const recovered: TaskContract = {
    ...original,
    ...(takeoverSkills.skills !== undefined
      ? { skills: takeoverSkills.skills }
      : {}),
    role: "debugger",
    kind: "repair",
    title: `Debug integrated ${original.id} (round ${repairRound})`,
    objective: `${original.objective}\n\nIntegration recovery: ${reason}`.concat(
      params.preparationNote ? `\n${params.preparationNote}` : "",
      "\nKeep the original taskId, branch and worktree. If a merge/rebase is paused, resolve and stage every conflict, then continue it non-interactively (for example with GIT_EDITOR=true) before member_task done; never abort or reset the recovery to hide a failure.",
    ),
    // Preserve the original dependency order and path/branch lineage. The new
    // evidence attempt, not the aborted attempt, will unblock mergeAfter.
    after: [...original.after],
    mergeAfter: [...(entry.mergeAfter ?? original.mergeAfter ?? [])],
    rootTaskId: original.rootTaskId ?? resolveTaskLineageRoot(state.tasks, original),
    inScope: [...new Set([...original.inScope, ...params.scope])],
    verifyCommands: [...new Set(
      original.verifyCommands.length > 0 ? original.verifyCommands : params.verifyCommands,
    )],
    contractRevision,
    status: "todo",
    activeAttemptId: null,
    evidence: null,
    verdict: null,
    // Keep the old positive CI evidence and review verdicts as audit history;
    // only the active completion slot moves to the recovery generation.
    verificationFailures: [
      ...(original.verificationFailures ?? []),
      ...(previousEvidence ? [{ at: now, stderrTail: reason, evidence: previousEvidence }] : []),
    ],
    repairRound,
    summary: "",
    updatedAt: now,
  };
  const nextTasks: Record<string, TaskContract> = {
    ...amended.state.tasks,
    [original.id]: recovered,
  };
  let eventSeq = amended.state.eventSeq;
  const events: OrchEvent[] = [amended.event];
  const priorReviews = Object.values(state.tasks)
    .filter((task) =>
      task.kind === "review" &&
      task.reviewedTaskId === original.id &&
      task.status !== "cancelled",
    )
    .sort((a, b) => a.id.localeCompare(b.id));
  for (const review of priorReviews) {
    // Verdicts stay intact for audit, but can no longer gate the newer tree.
    nextTasks[review.id] = {
      ...review,
      status: "cancelled",
      activeAttemptId: null,
      updatedAt: now,
    };
  }
  const effectiveQuorum = resolveEffectiveReviewQuorum(
    state.mode,
    recovered,
    state.runOverlay,
    state.reviewPolicy,
  );
  const spawnedReviewIds: string[] = [];
  for (let seat = 0; seat < effectiveQuorum; seat++) {
    const template = priorReviews[seat] ?? priorReviews[0];
    const id = availableMergeRecoveryReviewId(nextTasks, original.id, repairRound, seat + 1);
    const role = priorReviews[seat]?.role ??
      (template
        ? `${template.role}-recovery-${seat + 1}`
        : `reviewer-${seat + 1}`);
    // Recovery review tasks must NEVER inherit `skills` from the debugger's
    // recovered task or another reviewer role's template: skills stay omitted
    // (`undefined`) so the review role uses only its own role allowlist.
    const { skills: _inheritedSkills, ...reviewBase } = template ?? recovered;
    const review: TaskContract = {
      ...reviewBase,
      id,
      grade: original.grade,
      kind: "review",
      title: `Review merge recovery ${original.id} (round ${repairRound}, seat ${seat + 1}/${effectiveQuorum})`,
      objective: `Independently review the new integration recovery evidence for ${original.id}; never reuse a previous tree verdict.`,
      role,
      after: [original.id],
      inScope: [],
      outOfScope: [],
      verifyCommands: [],
      isolation: template?.isolation ?? "read-only",
      reviewScope: "task",
      reviewedTaskId: original.id,
      reviewTargetHead: null,
      testAuthor: false,
      mergeAfter: [],
      contractRevision: 1,
      status: "pending",
      activeAttemptId: null,
      leaseEpoch: 0,
      authorAgentRef: null,
      authorRole: null,
      // A debugger remains eligible for independent review after the new
      // attempt; the original engineer still cannot self-review.
      evidence: null,
      verdict: null,
      preDebuggerRef: null,
      repairRound,
      summary: "",
      verifyFailCount: 0,
      debuggerVerifyAttempts: 0,
      failureStreak: 0,
      verificationFailures: [],
      createdAt: now,
      updatedAt: now,
    };
    nextTasks[id] = review;
    spawnedReviewIds.push(id);
  }
  if (spawnedReviewIds.length > 0) {
    eventSeq += 1;
    events.push({
      seq: eventSeq,
      runId: state.runId,
      at: now,
      type: "task.added",
      taskIds: spawnedReviewIds,
    });
  }
  return {
    state: {
      ...amended.state,
      tasks: nextTasks,
      eventSeq,
      updatedAt: now,
    },
    events,
    ...(takeoverSkills.warning ? { warnings: [takeoverSkills.warning] } : {}),
  };
}

export async function processMergeQueueForRun(
  engine: OrchestratorEngine,
  runId: string,
): Promise<{ processed: boolean; hasMoreQueued: boolean }> {
  let targetEntry: MergeQueueEntry | undefined;
  let integrationBranch = "";
  let smokeCommands: readonly string[] = [];
  let mergeStrategy: RunState["mergeStrategy"] = "rebase";
  let runRepoRoot = engine.deps.mergeQueue.repoRoot;

  await engine.deps.store.withRunLock(runId, async () => {
    const state = await engine.deps.store.loadSnapshot(runId);
    if (!state || state.status !== "active") return;
    runRepoRoot = state.repoRoot;
    const idx = state.mergeQueue.findIndex((entry) =>
      isMergeQueueEntryReadyForIntegration(state, entry),
    );
    if (idx === -1) return;

    const entry = state.mergeQueue[idx]!;
    const ts = engine.now();
    const updated: MergeQueueEntry = {
      ...entry,
      status: "merging",
      updatedAt: ts,
    };
    const nextQueue = [...state.mergeQueue];
    nextQueue[idx] = updated;
    targetEntry = updated;
    integrationBranch = state.integrationBranch;
    smokeCommands = state.integrationSmokeCommands;
    mergeStrategy = state.mergeStrategy;
    await engine.persistAndEmit(
      { ...state, mergeQueue: nextQueue, updatedAt: ts },
      [],
    );
  });

  if (!targetEntry) return { processed: false, hasMoreQueued: false };
  const entry = targetEntry;

  // AUD-06: outer try/catch guarantees a merge entry never stays stuck in "merging".
  let outcome: Awaited<ReturnType<ReturnType<OrchestratorEngine["mergeQueueFor"]>["processEntry"]>>;
  try {
    outcome = await engine.mergeQueueFor(runRepoRoot).processEntry({
      runId,
      integrationBranch,
      entry,
      smokeCommands,
      strategy: mergeStrategy,
    });
  } catch (err) {
    const summary = `Merge entry "${entry.id}" threw unexpected error: ${
      err instanceof Error ? err.message : String(err)
    }`;
    outcome = { outcome: "failed", summary, error: summary };
  }

  let captainNotice: {
    message: string;
    dedupKey: string;
    kind: string;
    wakeRequired: boolean;
  } | null = null;
  let addedFixTask = false;
  let unblockedLineageTask = false;
  let checkTerminal = false;
  let hasMoreQueued = false;
  let recoveryPreparationNote: string | undefined;
  if (outcome.outcome === "conflict" || outcome.outcome === "smoke_failed") {
    const preparing = await engine.deps.store.loadSnapshot(runId);
    const original = preparing?.tasks[entry.taskId];
    const worktreePath = preparing?.leases[entry.attemptId]?.worktreePath;
    if (preparing && original?.isolation === "worktree" && worktreePath) {
      try {
        const prepared = await engine
          .worktreesFor(preparing.repoRoot)
          .prepareLineageForMergeRecovery({
            runId,
            branchName: entry.branchName,
            worktreePath,
            integrationBranch,
            strategy: mergeStrategy,
          });
        recoveryPreparationNote = prepared.integrated
          ? `Prepared the original worktree ${worktreePath} with ${mergeStrategy} against ${integrationBranch}.`
          : `Prepared the original worktree ${worktreePath} with unresolved conflicts: ${prepared.conflictFiles.join(", ")}`;
      } catch (error) {
        recoveryPreparationNote = `Could not replay integration in ${worktreePath}: ${error instanceof Error ? error.message : String(error)}. The debugger must reconcile it before submitting.`;
      }
    } else if (original?.isolation === "remote-git") {
      recoveryPreparationNote = "Remote-git recovery is not replayed locally; the debugger must reconcile and push the same task branch.";
    }
  }

  await engine.deps.store.withRunLock(runId, async () => {
    const state = await engine.deps.store.loadSnapshot(runId);
    if (!state) return;
    const idx = state.mergeQueue.findIndex((e) => e.id === entry.id);
    if (idx === -1) return;

    const ts = engine.now();
    const nextQueue = [...state.mergeQueue];
    let nextState = state;
    const events: OrchEvent[] = [];

    if (outcome.outcome === "merged") {
      const updated: MergeQueueEntry = {
        ...entry,
        status: "merged",
        conflictFiles: [],
        smokeCommandsRun: [...(outcome.smokeCommandsRun ?? [])],
        integrationCommit: outcome.integrationCommit,
        updatedAt: ts,
      };
      nextQueue[idx] = updated;
      const evt = appendSystemEvent(
        nextState,
        {
          type: "merge.succeeded",
          entryId: updated.id,
          taskId: updated.taskId,
          integrationCommit: outcome.integrationCommit,
        },
        ts,
      );
      nextState = { ...evt.state, mergeQueue: nextQueue };
      events.push(evt.event);
      const wakeRequired = shouldMergeSuccessWakeCaptain(
        nextState,
        entry.taskId,
      );
      captainNotice = {
        message: `[merge_succeeded] Task "${updated.taskId}" merged into "${integrationBranch}" at commit ${outcome.integrationCommit}.`,
        dedupKey: `merge_succeeded:${updated.id}:${outcome.integrationCommit}`,
        kind: "merge_succeeded",
        wakeRequired,
      };
      checkTerminal = true;
    } else if (outcome.outcome === "conflict") {
      const updated: MergeQueueEntry = {
        ...entry,
        status: "aborted",
        conflictFiles: outcome.conflictFiles,
        error: outcome.summary,
        updatedAt: ts,
      };
      nextQueue[idx] = updated;
      const evt = appendSystemEvent(
        nextState,
        {
          type: "merge.conflict",
          entryId: updated.id,
          taskId: updated.taskId,
          conflictFiles: outcome.conflictFiles,
        },
        ts,
      );
      nextState = { ...evt.state, mergeQueue: nextQueue };
      events.push(evt.event);

      const fixScope = deriveMergeFixScope(nextState, entry.taskId, outcome.conflictFiles);
      const recovered = reopenMergeFailureUnderDebugger({
        state: nextState,
        entry,
        reason: outcome.summary,
        scope: fixScope,
        verifyCommands: smokeCommands,
        preparationNote: recoveryPreparationNote,
        now: ts,
      });
      nextState = recovered.state;
      events.push(...recovered.events);
      const recoveredSkillWarnings = recovered.warnings ?? [];
      for (const warning of recoveredSkillWarnings) {
        engine.logger.warn("dispatch", "skill_mask_intersection", warning.message, {
          runId,
          taskId: warning.taskId,
          role: "debugger",
          details: { ...warning },
        });
      }
      addedFixTask = nextState.tasks[entry.taskId]?.role === "debugger";
      const conflictSkillNotice =
        recoveredSkillWarnings.length > 0
          ? ` Skill mask notice: ${recoveredSkillWarnings.map((w) => w.message).join(" ")}`
          : "";
      captainNotice = {
        message: `[merge_conflict] Task "${updated.taskId}" hit merge conflict on [${outcome.conflictFiles.join(", ")}]: ${outcome.summary}. Aborted ${updated.id}; debugger will continue ${updated.taskId} in its existing lineage.${conflictSkillNotice}`,
        dedupKey: `merge_conflict:${updated.id}:${updated.taskId}:${normalizeDedupSegment([...outcome.conflictFiles].sort().join(","))}`,
        kind: "merge_conflict",
        wakeRequired: true,
      };
    } else if (outcome.outcome === "smoke_failed") {
      const failedSummary = outcome.results
        .filter((r) => !r.passed)
        .map((r) => `${r.command} (exit ${r.exitCode})`)
        .join("; ");
      const updated: MergeQueueEntry = {
        ...entry,
        status: "aborted",
        conflictFiles: [],
        error: failedSummary || "Integration smoke check failed",
        updatedAt: ts,
      };
      nextQueue[idx] = updated;
      const evt = appendSystemEvent(
        nextState,
        {
          type: "task.escalated",
          taskId: updated.taskId,
          reason: `Integration smoke failed: ${updated.error}`,
        },
        ts,
      );
      nextState = { ...evt.state, mergeQueue: nextQueue };
      events.push(evt.event);

      const fixScope = deriveMergeFixScope(nextState, entry.taskId, []);
      const recovered = reopenMergeFailureUnderDebugger({
        state: nextState,
        entry,
        reason: `Integration smoke failed: ${failedSummary || "command failed"}`,
        scope: fixScope,
        verifyCommands: smokeCommands,
        preparationNote: recoveryPreparationNote,
        now: ts,
      });
      nextState = recovered.state;
      events.push(...recovered.events);
      const recoveredSkillWarnings = recovered.warnings ?? [];
      for (const warning of recoveredSkillWarnings) {
        engine.logger.warn("dispatch", "skill_mask_intersection", warning.message, {
          runId,
          taskId: warning.taskId,
          role: "debugger",
          details: { ...warning },
        });
      }
      addedFixTask = nextState.tasks[entry.taskId]?.role === "debugger";
      const smokeSkillNotice =
        recoveredSkillWarnings.length > 0
          ? ` Skill mask notice: ${recoveredSkillWarnings.map((w) => w.message).join(" ")}`
          : "";
      captainNotice = {
        message: `[merge_smoke_failed] Task "${updated.taskId}" failed integration smoke checks: ${updated.error}. Aborted ${updated.id}; debugger will continue ${updated.taskId} in its existing lineage.${smokeSkillNotice}`,
        dedupKey: `merge_smoke_failed:${updated.id}:${updated.taskId}:${normalizeDedupSegment(updated.error ?? "smoke_failed")}`,
        kind: "merge_smoke_failed",
        wakeRequired: true,
      };
    } else {
      const errorDetail = outcome.error || outcome.summary || "Merge entry failed";
      const updated: MergeQueueEntry = {
        ...entry,
        status: "failed",
        conflictFiles: [],
        error: errorDetail,
        updatedAt: ts,
      };
      nextQueue[idx] = updated;
      const evt = appendSystemEvent(
        nextState,
        {
          type: "task.escalated",
          taskId: updated.taskId,
          reason: `Merge failed for entry "${updated.id}": ${errorDetail}`,
        },
        ts,
      );
      nextState = { ...evt.state, mergeQueue: nextQueue };
      events.push(evt.event);
      captainNotice = {
        message: `[merge_failed] Merge entry "${updated.id}" for task "${updated.taskId}" failed: ${errorDetail}. Status set to "failed"; retry with orch_merge after fixing.`,
        dedupKey: `merge_failed:${updated.id}:${updated.taskId}:${normalizeDedupSegment(errorDetail)}`,
        kind: "merge_failed",
        wakeRequired: true,
      };
      checkTerminal = true;
    }

    const isTerminalMergeOutcome =
      outcome.outcome === "merged" ||
      (outcome.outcome !== "conflict" && outcome.outcome !== "smoke_failed");
    if (isTerminalMergeOutcome && nextState.status === "active") {
      unblockedLineageTask = computeReadyTaskIds(nextState).some((id) => {
        const candidate = nextState.tasks[id];
        if (!candidate || !usesLineageBranch(candidate.isolation)) return false;
        const candidateBranch = `orch/${runId}/${resolveTaskLineageRoot(nextState.tasks, candidate)}`;
        if (candidateBranch !== entry.branchName) return false;
        return !hasLineageConflict(nextState, runId, candidate);
      });
    }

    hasMoreQueued =
      nextState.status === "active" &&
      nextState.mergeQueue.some((candidate) =>
        isMergeQueueEntryReadyForIntegration(nextState, candidate),
      );
    await engine.persistAndEmit(nextState, events);
    engine.logger.info("merge", `entry_${outcome.outcome}`, `Merge entry "${entry.id}" for task "${entry.taskId}" -> ${outcome.outcome}`, {
      runId,
      taskId: entry.taskId,
      details: {
        entryId: entry.id,
        outcome: outcome.outcome,
        addedFixTask,
        integrationBranch,
      },
    });
  });

  if (captainNotice) {
    const notice = captainNotice as {
      message: string;
      dedupKey: string;
      kind: string;
      wakeRequired: boolean;
    };
    if (checkTerminal) {
      await engine.notifyCaptainWithOptionalTerminal(
        runId,
        notice.message,
        notice.dedupKey,
        {
          kind: notice.kind,
          wakeRequired: notice.wakeRequired,
          taskId: entry.taskId,
        },
      );
    } else {
      await engine.notifyCaptain(runId, notice.message, notice.dedupKey, {
        kind: notice.kind,
        wakeRequired: notice.wakeRequired,
        taskId: entry.taskId,
      });
    }
  } else if (checkTerminal) {
    await engine.notifyIfAllTasksTerminal(runId);
  }
  if (addedFixTask || unblockedLineageTask) {
    engine.requestAdvance(runId);
  }
  return { processed: true, hasMoreQueued };
}
