import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CAPTAIN_OUTBOX_MAX_TEXT_CHARS,
  MEMBER_TOOL_SCHEMAS,
  agentRefEquals,
  buildErrorPayload,
  err,
  formatAgentRef,
  isWildcardSkillList,
  resolveMemberSkillReadId,
  type AgentRef,
  type ArtifactEntry,
  type AttemptLease,
  type KernelResult,
  type MemberNoteInput,
  type MemberPendingDelivery,
  type MemberPlanInput,
  type MemberRecord,
  type MemberReportInput,
  type MemberSkillInput,
  type MemberTaskInput,
  type MemberVerdictInput,
  type MergeQueueEntry,
  type OrchEvent,
  type ReviewFinding,
  type ReviewVerdict,
  type RunState,
  type TaskContract,
  type ToolCallResult,
} from "@baton/protocol";
import {
  MODE_POLICY_TABLE,
  applyReviewVerdict,
  assertActiveLease,
  assertReleasableLease,
  checkBudgetGuard,
  completeLease,
  discoverSkills,
  drainMemberPendingDeliveries,
  enqueueCaptainOutbox,
  hasIndependentReviewPass,
  hasRunnableOrInFlightMerge,
  intersectTaskSkills,
  isMergeQueueEntryReady,
  isPhase2WriteKind,
  isRoleAllowedForReview,
  isRoleSkillMaskEnabled,
  isWorkspaceWriterKind,
  issueLease,
  readAuthorizedSkillFile,
  recordCommLog,
  recordSharedNoteMeta,
  redactLogString,
  releaseLease,
  requestApproval,
  resolveAllowedReviewRoles,
  resolveEffectiveMaxConcurrentWriters,
  resolveEffectiveReviewQuorum,
  resolveFinalReviewQuorum,
  resolveRoleAllowedSkills,
  resolveRoleFamily,
  resolveTeamRole,
  ROLE_UNRESOLVED_REASON,
  toPublicSkillSummary,
  type PublicSkillSummary,
  type ReadAuthorizedSkillFileResult,
} from "@baton/core";
import {
  computeArtifactBundleDigest,
  type ProvisionedWorkspace,
} from "@baton/isolation";
import {
  collectOtherActiveSharedSoftScopes,
  evaluateSharedSoftDispatchGate,
  notifyCaptainLeaseRevokedSubmit,
  resolveTaskLineageRoot,
  verifyAndCompleteTask,
} from "./engine-dispatch.js";
import { formatRoleConcurrencyKey, type OrchestratorEngine } from "./engine.js";
import {
  applyRemediation,
  remediateMemberError,
  type RemediationCaller,
} from "./error-remediation.js";
import { computeFinalReviewTarget } from "./run-review.js";

type Caller = { role: string; member: MemberRecord };
type ErrorResult = { ok: false; error: { code: string; message: string; details?: unknown } };

const MERGEABLE_KINDS: ReadonlySet<TaskContract["kind"]> = new Set([
  "implementation",
  "repair",
  "integration",
  "skeleton",
]);

function success(data: Record<string, unknown>): ToolCallResult {
  const payload = { ok: true, ...data };
  return { isError: false, text: JSON.stringify(payload), data: payload };
}

function fail(
  code: string,
  message: string,
  details?: unknown,
  remediation?: { hint?: unknown; nextSteps?: unknown },
): ToolCallResult {
  const payload = buildErrorPayload({
    code,
    message,
    details:
      details !== undefined && typeof details === "object" && details !== null
        ? (details as Record<string, unknown>)
        : undefined,
    hint: remediation?.hint,
    nextSteps: remediation?.nextSteps,
  });
  return { isError: true, text: JSON.stringify(payload), data: payload };
}

function failKernel(res: ErrorResult): ToolCallResult {
  return fail(res.error.code, res.error.message, res.error.details);
}

function resolveCaller(state: RunState, callerRef: AgentRef): Caller | null {
  for (const [role, member] of Object.entries(state.members)) {
    if (agentRefEquals(member.agentRef, callerRef)) return { role, member };
  }
  return null;
}

function requireActiveRun(
  state: RunState,
  action: string,
): ToolCallResult | null {
  if (state.status !== "active") {
    return fail(
      "ERR_INVALID_STATE",
      `Cannot ${action} while run "${state.runId}" is "${state.status}" (expected "active")`,
      { runId: state.runId, status: state.status },
    );
  }
  return null;
}

function canMemberInspectTask(
  state: RunState,
  role: string,
  task: TaskContract,
): boolean {
  if (task.role === role || task.authorRole === role) return true;
  for (const other of Object.values(state.tasks)) {
    if (other.role !== role) continue;
    if (other.after.includes(task.id)) return true;
    if (other.kind === "review" && other.reviewedTaskId === task.id) return true;
  }
  return false;
}

async function resolveMemberMaxConcurrency(
  engine: OrchestratorEngine,
  state: RunState,
  roleId: string,
): Promise<
  | { ok: true; maxConcurrency: number; roleFamily: string }
  | { ok: false; result: ToolCallResult }
> {
  try {
    const topology = await engine.resolveRunTopology(state);
    if (!topology) {
      return {
        ok: false,
        result: fail(
          "ERR_NOT_FOUND",
          `${ROLE_UNRESOLVED_REASON}: cannot resolve role "${roleId}" because run "${state.runId}" has no frozen flat team topology; create a new run`,
          { teamName: state.teamName, role: roleId },
        ),
      };
    }
    const memberRole = resolveTeamRole(topology, roleId);
    if (!memberRole) {
      return {
        ok: false,
        result: fail(
          "ERR_NOT_FOUND",
          `${ROLE_UNRESOLVED_REASON}: role "${roleId}" is not declared in the run topology; no legacy tier/profile fallback is available`,
          { teamName: state.teamName, role: roleId },
        ),
      };
    }
    return {
      ok: true,
      maxConcurrency: memberRole.maxConcurrency,
      roleFamily: resolveRoleFamily(roleId, topology),
    };
  } catch (error) {
    return {
      ok: false,
      result: fail(
        "ERR_INVALID_STATE",
        `Failed to resolve role concurrency for "${roleId}": ${
          error instanceof Error ? error.message : String(error)
        }`,
        { roleId },
      ),
    };
  }
}

function isStaleLeaseCaller(
  state: RunState,
  callerRef: AgentRef,
  attemptId?: string,
): boolean {
  if (attemptId) {
    const lease = state.leases[attemptId];
    return (
      lease !== undefined &&
      lease.status !== "active" &&
      agentRefEquals(lease.agentRef, callerRef)
    );
  }
  return Object.values(state.leases).some(
    (lease) =>
      lease.status !== "active" && agentRefEquals(lease.agentRef, callerRef),
  );
}

function resolveCallerOrFail(
  state: RunState,
  callerRef: AgentRef,
  attemptId?: string,
): { ok: true; caller: Caller } | { ok: false; result: ToolCallResult } {
  const caller = resolveCaller(state, callerRef);
  if (!caller) {
    if (isStaleLeaseCaller(state, callerRef, attemptId)) {
      return {
        ok: false,
        result: fail(
          "ERR_LEASE_REVOKED",
          attemptId
            ? `Attempt lease "${attemptId}" is no longer active for this caller`
            : `Caller is no longer active in run "${state.runId}"`,
          attemptId ? { attemptId } : undefined,
        ),
      };
    }
    return {
      ok: false,
      result: fail(
        "ERR_PERMISSION_DENIED",
        `Caller is not a member of run "${state.runId}"`,
      ),
    };
  }
  if (caller.member.state === "retired") {
    return {
      ok: false,
      result: fail(
        "ERR_LEASE_REVOKED",
        `Caller role "${caller.role}" is retired in run "${state.runId}"`,
      ),
    };
  }
  return { ok: true, caller };
}

function requireReleasableLease(
  state: RunState,
  taskId: string,
  attemptId: string,
  caller: Caller,
): KernelResult<AttemptLease> {
  const checked = assertReleasableLease(state, taskId, attemptId);
  if (!checked.ok) return checked;
  if (checked.value.role !== caller.role) {
    return err(
      "ERR_PERMISSION_DENIED",
      `Lease "${attemptId}" belongs to role "${checked.value.role}", not "${caller.role}"`,
      { taskId, attemptId },
    );
  }
  if (!agentRefEquals(checked.value.agentRef, caller.member.agentRef)) {
    return err(
      "ERR_PERMISSION_DENIED",
      `Lease "${attemptId}" is bound to a different agent instance`,
      { taskId, attemptId, role: caller.role },
    );
  }
  return checked;
}

function isCallerParkedLease(
  state: RunState,
  taskId: string,
  attemptId: string,
  caller: Caller,
): boolean {
  const task = state.tasks[taskId];
  const lease = state.leases[attemptId];
  return Boolean(
    task &&
      lease &&
      task.activeAttemptId === attemptId &&
      lease.taskId === taskId &&
      lease.leaseEpoch === task.leaseEpoch &&
      lease.status === "waiting_dependency" &&
      lease.role === caller.role &&
      agentRefEquals(lease.agentRef, caller.member.agentRef),
  );
}

function parkedLeaseError(
  state: RunState,
  taskId: string,
  attemptId: string,
  actionLabel: string,
): ToolCallResult {
  return fail(
    "ERR_INVALID_STATE",
    `Task "${taskId}" (attempt "${attemptId}") is parked in "waiting_dependency"; cannot ${actionLabel} until the captain calls orch_tasks(unpark). Your lease is NOT revoked—keep your work and wait to be resumed, or call member_report.`,
    {
      taskId,
      attemptId,
      leaseStatus: "waiting_dependency",
      taskStatus: state.tasks[taskId]?.status ?? null,
    },
    {
      hint: `Lease "${attemptId}" is parked in waiting_dependency (not revoked). Do not discard work or re-claim; wait for orch_tasks(action="unpark", taskId="${taskId}") before calling ${actionLabel}, and use member_report for status updates.`,
      nextSteps: [
        `Wait for the captain to call orch_tasks(action="unpark", taskId="${taskId}") to resume your lease in-place`,
        `Use member_report(kind="progress"|"question"|"blocker") to communicate with the captain while parked`,
      ],
    },
  );
}

function requireLease(
  state: RunState,
  taskId: string,
  attemptId: string,
  caller: Caller,
): KernelResult<AttemptLease> {
  const checked = assertActiveLease(state, taskId, attemptId);
  if (!checked.ok) return checked;
  if (checked.value.role !== caller.role) {
    return err(
      "ERR_PERMISSION_DENIED",
      `Lease "${attemptId}" belongs to role "${checked.value.role}", not "${caller.role}"`,
      { taskId, attemptId },
    );
  }
  if (!agentRefEquals(checked.value.agentRef, caller.member.agentRef)) {
    return err(
      "ERR_PERMISSION_DENIED",
      `Lease "${attemptId}" is bound to a different agent instance`,
      { taskId, attemptId, role: caller.role },
    );
  }
  return checked;
}

function depPaths(dep: TaskContract): {
  artifactPaths: string[];
  changedPaths: string[];
} {
  if (dep.evidence?.kind === "artifact-bundle") {
    return {
      artifactPaths: dep.evidence.artifacts.map((a) => a.path),
      changedPaths: [],
    };
  }
  if (dep.evidence?.kind === "git-diff") {
    return {
      artifactPaths: [],
      changedPaths: [...dep.evidence.actualChangedPaths],
    };
  }
  return { artifactPaths: [], changedPaths: [] };
}

function dependencySummaries(
  state: RunState,
  task: TaskContract,
): Array<{
  taskId: string;
  title: string;
  summary: string;
  artifactPaths: string[];
  changedPaths: string[];
}> {
  const out: Array<{
    taskId: string;
    title: string;
    summary: string;
    artifactPaths: string[];
    changedPaths: string[];
  }> = [];
  for (const depId of task.after) {
    const dep = state.tasks[depId];
    if (!dep || dep.status !== "done") continue;
    out.push({
      taskId: dep.id,
      title: dep.title,
      summary: dep.summary,
      ...depPaths(dep),
    });
  }
  return out;
}

function leasePayload(
  state: RunState,
  taskId: string,
  lease: AttemptLease,
): Record<string, unknown> {
  const task = state.tasks[taskId]!;
  return {
    attemptId: lease.attemptId,
    leaseEpoch: lease.leaseEpoch,
    contractRevision: lease.contractRevision,
    worktreePath: lease.worktreePath,
    branchName: lease.branchName,
    baseCommit: lease.baseCommit,
    role: lease.role,
    contract: task,
    dependencySummaries: dependencySummaries(state, task),
  };
}

async function buildExpectedArtifacts(
  engine: OrchestratorEngine,
  runId: string,
  attemptId: string,
  artifactPaths: readonly string[],
):
  Promise<
    | { ok: true; artifacts: ArtifactEntry[] }
    | { ok: false; result: ToolCallResult }
  > {
  if (artifactPaths.length === 0) return { ok: true, artifacts: [] };
  const runRoot = path.join(engine.deps.store.baseDir, runId);
  const attemptRoot = path.join(runRoot, "artifacts", attemptId);
  const manifest = await engine.deps.store.readArtifactManifest(runId, attemptId);
  const manifestByPath = new Map(manifest.map((entry) => [entry.path, entry]));
  const artifacts: ArtifactEntry[] = [];
  for (const raw of artifactPaths) {
    const abs = path.resolve(runRoot, raw);
    const relToAttempt = path.relative(attemptRoot, abs);
    if (
      relToAttempt.length === 0 ||
      relToAttempt.startsWith("..") ||
      path.isAbsolute(relToAttempt) ||
      path.basename(abs) === ".manifest.json"
    ) {
      return {
        ok: false,
        result: fail(
          "ERR_CONTRACT_VIOLATION",
          `Artifact path "${raw}" must stay inside artifacts/${attemptId}/`,
          { artifactPath: raw },
        ),
      };
    }
    const entryPath = path.relative(runRoot, abs).split(path.sep).join("/");
    const recorded = manifestByPath.get(entryPath);
    if (!recorded) {
      return {
        ok: false,
        result: fail(
          "ERR_VERIFY_FAILED",
          `Artifact "${entryPath}" was not recorded in the upload manifest for attempt "${attemptId}"`,
          { artifactPath: entryPath },
        ),
      };
    }
    artifacts.push(recorded);
  }
  return { ok: true, artifacts };
}

async function computeLiveTreeHash(
  engine: OrchestratorEngine,
  state: RunState,
  reviewedTask: TaskContract,
  evidenceLease: AttemptLease | undefined,
): Promise<string> {
  if (reviewedTask.evidence?.kind === "artifact-bundle") {
    return computeArtifactBundleDigest(reviewedTask.evidence);
  }
  if (!evidenceLease) return "";
  const git = engine.deps.verifier.git;
  if (evidenceLease.worktreePath) {
    const baselineDirty = engine.getLeaseBaselineDirty(evidenceLease.attemptId);
    if (evidenceLease.branchName === null) {
      // Branchless read-only/shared-soft/remote-env workspaces must compare
      // with the same baselineDirty map used at verification time (AUD-04).
      // When the in-memory baseline map is absent (e.g. after a restart),
      // return "" so assertReviewPreconditions falls back to frozen evidence
      // instead of hashing unrelated pre-existing dirty files.
      if (!baselineDirty) return "";
      try {
        const otherActiveScopes = await collectOtherActiveSharedSoftScopes(
          engine,
          state.repoRoot,
          reviewedTask.id,
          evidenceLease.attemptId,
          state,
        );
        const snapshot = await engine.deps.verifier.computeGitDiffSnapshot({
          worktreePath: evidenceLease.worktreePath,
          baseCommit: evidenceLease.baseCommit ?? "HEAD",
          baselineDirty,
          ownInScope: reviewedTask.inScope,
          ownOutOfScope: reviewedTask.outOfScope,
          ...(otherActiveScopes.length > 0 ? { otherActiveScopes } : {}),
        });
        return snapshot.resultTreeHash;
      } catch {
        return "";
      }
    }
    const tmpDir = await mkdtemp(path.join(tmpdir(), "dpo-rev-idx-"));
    const tempIndex = path.join(tmpDir, "index");
    const env: NodeJS.ProcessEnv = { GIT_INDEX_FILE: tempIndex };
    try {
      const headCheck = await git.run(
        evidenceLease.worktreePath,
        ["rev-parse", "--verify", "--quiet", "HEAD"],
        { env },
      );
      if (headCheck.exitCode === 0) {
        const readRes = await git.run(
          evidenceLease.worktreePath,
          ["read-tree", "HEAD"],
          { env },
        );
        if (readRes.exitCode === 0) {
          const addRes = await git.run(
            evidenceLease.worktreePath,
            ["add", "-A"],
            { env },
          );
          if (addRes.exitCode === 0) {
            const treeRes = await git.run(
              evidenceLease.worktreePath,
              ["write-tree"],
              { env },
            );
            if (treeRes.exitCode === 0 && treeRes.stdout.trim().length > 0) {
              return treeRes.stdout.trim();
            }
          }
        }
      }
    } catch {
      // Fall through to branch ref check when worktree was removed or unreadable.
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  if (evidenceLease.branchName) {
    try {
      const rev = await git.run(state.repoRoot, [
        "rev-parse",
        "--verify",
        `${evidenceLease.branchName}^{tree}`,
      ]);
      if (rev.exitCode === 0 && rev.stdout.trim().length > 0) {
        return rev.stdout.trim();
      }
    } catch {
      // Fall through to merged-entry verification if MergeQueue already deleted the branch.
    }
  }
  // If MergeQueue legitimately merged and removed the task worktree/branch, verify the merge commit exists.
  const mergedEntry = state.mergeQueue.find(
    (entry) =>
      entry.taskId === reviewedTask.id &&
      entry.attemptId === evidenceLease.attemptId &&
      entry.status === "merged",
  );
  if (mergedEntry) {
    try {
      const commitCheck = await git.run(state.repoRoot, [
        "rev-parse",
        "--verify",
        `${state.integrationBranch}^{commit}`,
      ]);
      if (commitCheck.exitCode === 0) {
        return mergedEntry.resultTreeHash;
      }
    } catch {
      return "";
    }
  }
  return "";
}

function latestTaskLease(
  state: RunState,
  taskId: string,
): AttemptLease | null {
  let found: AttemptLease | null = null;
  for (const lease of Object.values(state.leases)) {
    if (lease.taskId !== taskId) continue;
    if (
      !found ||
      lease.leaseEpoch > found.leaseEpoch ||
      (lease.leaseEpoch === found.leaseEpoch &&
        lease.lastActivityAt > found.lastActivityAt)
    ) {
      found = lease;
    }
  }
  return found;
}

const NON_TERMINAL_LEASE_STATUSES = new Set([
  "active",
  "waiting_dependency",
  "stalled",
  "interrupted",
  "host_offline",
]);

function hasOtherActiveWriterLease(state: RunState, taskId: string): boolean {
  return Object.values(state.leases).some((lease) => {
    if (!NON_TERMINAL_LEASE_STATUSES.has(lease.status)) return false;
    if (lease.taskId === taskId) return false;
    const leaseTask = state.tasks[lease.taskId];
    return leaseTask !== undefined && isWorkspaceWriterKind(leaseTask.kind);
  });
}

function checkClaimTierPolicy(state: RunState, task: TaskContract): ToolCallResult | null {
  const policy = MODE_POLICY_TABLE[state.mode];
  if (state.mode === "none") {
    return fail(
      "ERR_TIER_LIMIT",
      `L0 (none) does not allow claiming task "${task.id}"; run mode is launch-locked`,
      { mode: state.mode, tier: policy.tier, taskId: task.id },
    );
  }
  if (state.mode === "delegation") {
    if (task.kind === "review") {
      return fail(
        "ERR_TIER_LIMIT",
        `L1 (delegation) forbids claiming review task "${task.id}"; this run cannot switch modes`,
        { mode: state.mode, tier: policy.tier, taskId: task.id, kind: task.kind },
      );
    }
    if (task.grade !== "light") {
      return fail(
        "ERR_TIER_LIMIT",
        `L1 (delegation) only allows light tasks ("${task.id}" has grade="${task.grade}"); this run cannot switch modes`,
        { mode: state.mode, tier: policy.tier, taskId: task.id, grade: task.grade },
      );
    }
    if (task.isolation === "worktree") {
      return fail(
        "ERR_TIER_LIMIT",
        `L1 (delegation) forbids worktree isolation for task "${task.id}"; this run cannot switch modes`,
        { mode: state.mode, tier: policy.tier, taskId: task.id, isolation: task.isolation },
      );
    }
    const effectiveL1Max = resolveEffectiveMaxConcurrentWriters(state);
    if (
      effectiveL1Max !== null &&
      isWorkspaceWriterKind(task.kind) &&
      hasOtherActiveWriterLease(state, task.id)
    ) {
      return fail(
        "ERR_TIER_LIMIT",
        `L1 (delegation) allows at most ${effectiveL1Max} concurrent writer(s); wait for the current writer instead of retrying or switching modes`,
        {
          mode: state.mode,
          tier: policy.tier,
          taskId: task.id,
          limit: effectiveL1Max,
        },
      );
    }
  }
  if (state.mode === "team" && !policy.allowWorktree && task.isolation === "worktree") {
    return fail(
      "ERR_TIER_LIMIT",
      `L2 (team) forbids worktree isolation for task "${task.id}"; use shared-soft in this launch-locked run`,
      { mode: state.mode, tier: policy.tier, taskId: task.id, isolation: task.isolation },
    );
  }
  if (state.mode === "contract" && isPhase2WriteKind(task.kind)) {
    if (task.grade !== "contract") {
      return fail(
        "ERR_TIER_LIMIT",
        `L3 (contract) requires phase-2 write task "${task.id}" to have grade="contract" (got "${task.grade}")`,
        { mode: state.mode, tier: policy.tier, taskId: task.id, kind: task.kind, grade: task.grade },
      );
    }
    if (!policy.allowedWriteIsolations.includes(task.isolation)) {
      return fail(
        "ERR_TIER_LIMIT",
        `L3 (contract) forbids isolation "${task.isolation}" for write task "${task.id}"`,
        {
          mode: state.mode,
          tier: policy.tier,
          taskId: task.id,
          isolation: task.isolation,
          allowedWriteIsolations: [...policy.allowedWriteIsolations],
        },
      );
    }
  }
  return null;
}

function latestBranchLease(
  state: RunState,
  taskId: string,
): AttemptLease | null {
  let found: AttemptLease | null = null;
  for (const lease of Object.values(state.leases)) {
    if (lease.taskId !== taskId || lease.branchName === null) continue;
    if (
      !found ||
      lease.leaseEpoch > found.leaseEpoch ||
      (lease.leaseEpoch === found.leaseEpoch &&
        lease.lastActivityAt > found.lastActivityAt)
    ) {
      found = lease;
    }
  }
  return found;
}

async function handleClaim(
  engine: OrchestratorEngine,
  input: Extract<MemberTaskInput, { action: "claim" }>,
  callerRef: AgentRef,
): Promise<ToolCallResult> {
  const { runId, taskId } = input;
  let gateResult: ToolCallResult | null = null;
  let budgetPauseReason: string | null = null;
  const pending: {
    existing: { lease: AttemptLease; state: RunState } | null;
    snapshot: RunState | null;
    roleId: string | null;
  } = { existing: null, snapshot: null, roleId: null };

  await engine.deps.store.withRunLock(runId, async () => {
    const state = await engine.deps.store.loadSnapshot(runId);
    if (!state) {
      gateResult = fail("ERR_NOT_FOUND", `Run "${runId}" not found`);
      return;
    }
    const inactive = requireActiveRun(state, `claim task "${taskId}"`);
    if (inactive) {
      gateResult = inactive;
      return;
    }
    const resolved = resolveCallerOrFail(state, callerRef);
    if (!resolved.ok) {
      gateResult = resolved.result;
      return;
    }
    const { role, member } = resolved.caller;
    const task = state.tasks[taskId];
    if (!task) {
      gateResult = fail("ERR_NOT_FOUND", `Task "${taskId}" not found`, { taskId });
      return;
    }
    if (task.role !== role) {
      gateResult = fail(
        "ERR_PERMISSION_DENIED",
        `Task "${taskId}" belongs to role "${task.role}", not "${role}"`,
        { taskId },
      );
      return;
    }
    if (task.kind === "review" && task.reviewedTaskId !== undefined) {
      const reviewed = state.tasks[task.reviewedTaskId];
      if (
        reviewed &&
        (reviewed.authorRole === role ||
          (reviewed.authorAgentRef !== null &&
            agentRefEquals(reviewed.authorAgentRef, member.agentRef)))
      ) {
        gateResult = fail(
          "ERR_SELF_REVIEW_FORBIDDEN",
          `Role "${role}" cannot claim review task "${taskId}" for its own work`,
          { taskId, reviewedTaskId: task.reviewedTaskId },
        );
        return;
      }
      if (
        reviewed &&
        resolveEffectiveReviewQuorum(state.mode, reviewed, state.runOverlay, state.reviewPolicy) === 2
      ) {
        const conflictingSibling = Object.values(state.tasks).find(
          (candidate) => {
            if (candidate.id === taskId) return false;
            if (candidate.kind !== "review") return false;
            if (candidate.reviewedTaskId !== reviewed.id) return false;
            if (candidate.status === "cancelled") return false;
            if (candidate.status === "done" && candidate.verdict) {
              return (
                candidate.verdict.reviewerRole === role ||
                agentRefEquals(candidate.verdict.reviewerRef, member.agentRef)
              );
            }
            if (candidate.activeAttemptId !== null) {
              const sibLease = state.leases[candidate.activeAttemptId];
              if (
                sibLease &&
                sibLease.status !== "revoked" &&
                (sibLease.role === role ||
                  agentRefEquals(sibLease.agentRef, member.agentRef))
              ) {
                return true;
              }
            }
            return false;
          },
        );
        if (conflictingSibling) {
          gateResult = fail(
            "ERR_SELF_REVIEW_FORBIDDEN",
            `Dual review quorum for "${reviewed.id}" requires distinct independent reviewers; role "${role}" already holds or completed sibling review "${conflictingSibling.id}"`,
            {
              taskId,
              reviewedTaskId: reviewed.id,
              conflictingReviewTaskId: conflictingSibling.id,
            },
          );
          return;
        }
      }
    }
    if (member.activeAttemptId !== null) {
      const heldLease = state.leases[member.activeAttemptId];
      if (
        heldLease &&
        heldLease.taskId !== taskId &&
        heldLease.status === "waiting_dependency"
      ) {
        gateResult = fail(
          "ERR_INVALID_STATE",
          `Role "${role}" already holds parked lease "${heldLease.attemptId}" on task "${heldLease.taskId}" (status "waiting_dependency"); cannot claim task "${taskId}" until the captain unparks or cancels it.`,
          {
            taskId,
            activeTaskId: heldLease.taskId,
            activeAttemptId: heldLease.attemptId,
            leaseStatus: "waiting_dependency",
            taskStatus: state.tasks[heldLease.taskId]?.status ?? null,
          },
          {
            hint: `Your lease "${heldLease.attemptId}" on "${heldLease.taskId}" is parked in waiting_dependency (not revoked). Do not claim another task; wait for orch_tasks(action="unpark", taskId="${heldLease.taskId}") or use member_report.`,
            nextSteps: [
              `Wait for the captain to call orch_tasks(action="unpark", taskId="${heldLease.taskId}") to resume your lease in-place`,
              `Use member_report(kind="progress"|"question"|"blocker") to coordinate with the captain while parked`,
            ],
          },
        );
        return;
      }
    }
    if (task.activeAttemptId !== null) {
      const active = state.leases[task.activeAttemptId];
      if (active && active.status === "waiting_dependency") {
        if (
          active.role !== role ||
          !agentRefEquals(active.agentRef, member.agentRef)
        ) {
          gateResult = fail(
            "ERR_LEASE_CONFLICT",
            `Task "${taskId}" already has a parked lease held by another member`,
            { taskId, activeAttemptId: active.attemptId, leaseStatus: active.status },
          );
          return;
        }
        gateResult = parkedLeaseError(
          state,
          taskId,
          active.attemptId,
          "re-claim a parked task",
        );
        return;
      }
      if (active && active.status === "active") {
        if (
          active.role !== role ||
          !agentRefEquals(active.agentRef, member.agentRef)
        ) {
          gateResult = fail(
            "ERR_LEASE_CONFLICT",
            `Task "${taskId}" already has an active lease held by another member`,
            { taskId, activeAttemptId: active.attemptId },
          );
          return;
        }
        pending.existing = { lease: active, state };
        return;
      }
    }
    const budgetCheck = checkBudgetGuard(state, engine.now());
    if (!budgetCheck.ok) {
      budgetPauseReason = budgetCheck.error.message;
      gateResult = failKernel(budgetCheck);
      return;
    }
    if (task.status !== "todo") {
      gateResult = fail(
        "ERR_INVALID_STATE",
        `Task "${taskId}" is not ready to claim (status "${task.status}")`,
        { taskId, status: task.status },
      );
      return;
    }
    const depsReady = task.after.every(
      (depId) => state.tasks[depId]?.status === "done",
    );
    if (!depsReady) {
      gateResult = fail(
        "ERR_INVALID_STATE",
        `Task "${taskId}" has unfinished dependencies`,
        { taskId },
      );
      return;
    }
    const tierError = checkClaimTierPolicy(state, task);
    if (tierError) {
      gateResult = tierError;
      return;
    }
    const roleSpec = resolveTeamRole(state.teamTopology, role);
    if (
      roleSpec?.permissions === "read-only" &&
      isWorkspaceWriterKind(task.kind)
    ) {
      gateResult = fail(
        "ERR_PERMISSION_DENIED",
        `Role "${role}" is read-only and cannot claim write task "${taskId}" (${task.kind}); read-only roles never bypass file write policy.`,
        {
          runId,
          taskId,
          role,
          taskKind: task.kind,
          permissions: roleSpec.permissions,
        },
      );
      return;
    }
    const claimPolicy = MODE_POLICY_TABLE[state.mode];
    const claimMaxWriters = resolveEffectiveMaxConcurrentWriters(state);
    const scopeGate = evaluateSharedSoftDispatchGate(
      state,
      task,
      claimMaxWriters,
    );
    if (!scopeGate.allowed) {
      gateResult = fail(
        scopeGate.reason === "max_concurrent_writers"
          ? "ERR_CONCURRENCY_LIMIT"
          : "ERR_LEASE_CONFLICT",
        `Cannot claim shared-soft task "${taskId}" (${scopeGate.reason}) while conflicting writer lease(s) are active`,
        {
          runId,
          taskId,
          mode: state.mode,
          tier: claimPolicy.tier,
          reason: scopeGate.reason,
          activeWriterCount: scopeGate.activeWriterCount,
          maxConcurrentWriters: claimMaxWriters,
          candidateFullRepo: scopeGate.candidateFullRepo,
          conflictingTaskIds: scopeGate.conflictingTaskIds,
        },
      );
      return;
    }
    pending.snapshot = state;
    pending.roleId = role;
  });

  if (budgetPauseReason) {
    await engine.pauseRun(runId, budgetPauseReason).catch(() => undefined);
  }
  if (gateResult) return gateResult;
  if (pending.existing) {
    return success({
      ...leasePayload(pending.existing.state, taskId, pending.existing.lease),
      alreadyClaimed: true,
    });
  }

  if (!pending.snapshot || !pending.roleId) {
    return fail("ERR_INVALID_STATE", `Unable to claim task "${taskId}"`);
  }
  const roleId = pending.roleId;
  const maxConc = await resolveMemberMaxConcurrency(
    engine,
    pending.snapshot,
    roleId,
  );
  if (!maxConc.ok) return maxConc.result;
  const roleFamily = maxConc.roleFamily;
  const concurrencyKey = formatRoleConcurrencyKey(runId, roleFamily);
  if (!engine.concurrency.acquire(concurrencyKey, maxConc.maxConcurrency)) {
    return fail(
      "ERR_CONCURRENCY_LIMIT",
      `Concurrency limit reached for role "${roleId}" (max=${maxConc.maxConcurrency})`,
      { taskId, role: roleId, roleFamily, maxConcurrency: maxConc.maxConcurrency },
    );
  }

  const taskForProvisioning = pending.snapshot.tasks[taskId]!;
  let workspace: ProvisionedWorkspace;
  try {
    if (
      taskForProvisioning.isolation === "worktree" &&
      MODE_POLICY_TABLE[pending.snapshot.mode].allowWorktree
    ) {
      await engine
        .worktreesFor(pending.snapshot.repoRoot)
        .ensureIntegrationBranch(runId, pending.snapshot.baseBranch);
    }
    workspace = await engine.worktreesFor(pending.snapshot.repoRoot).provisionWorkspace(
      runId,
      taskForProvisioning,
    );
  } catch (error) {
    engine.concurrency.release(concurrencyKey);
    return fail(
      "ERR_INVALID_STATE",
      `Failed to provision workspace for task "${taskId}": ${
        error instanceof Error ? error.message : String(error)
      }`,
      { taskId },
    );
  }

  let leaseRegistered = false;
  let result: ToolCallResult | null = null;
  let secondLockBudgetReason: string | null = null;
  try {
    await engine.deps.store.withRunLock(runId, async () => {
      const state = await engine.deps.store.loadSnapshot(runId);
      if (!state) {
        result = fail("ERR_NOT_FOUND", `Run "${runId}" not found`);
        return;
      }
      const inactive = requireActiveRun(state, `claim task "${taskId}"`);
      if (inactive) {
        result = inactive;
        return;
      }
      const resolved = resolveCallerOrFail(state, callerRef);
      if (!resolved.ok) {
        result = resolved.result;
        return;
      }
      const { role, member } = resolved.caller;
      const task = state.tasks[taskId];
      if (!task) {
        result = fail("ERR_NOT_FOUND", `Task "${taskId}" not found`, { taskId });
        return;
      }
      if (task.role !== role) {
        result = fail(
          "ERR_PERMISSION_DENIED",
          `Task "${taskId}" belongs to role "${task.role}", not "${role}"`,
          { taskId },
        );
        return;
      }
      if (member.activeAttemptId !== null) {
        const heldLease = state.leases[member.activeAttemptId];
        if (
          heldLease &&
          heldLease.taskId !== taskId &&
          heldLease.status === "waiting_dependency"
        ) {
          result = fail(
            "ERR_INVALID_STATE",
            `Role "${role}" already holds parked lease "${heldLease.attemptId}" on task "${heldLease.taskId}" (status "waiting_dependency"); cannot claim task "${taskId}" until the captain unparks or cancels it.`,
            {
              taskId,
              activeTaskId: heldLease.taskId,
              activeAttemptId: heldLease.attemptId,
              leaseStatus: "waiting_dependency",
              taskStatus: state.tasks[heldLease.taskId]?.status ?? null,
            },
            {
              hint: `Your lease "${heldLease.attemptId}" on "${heldLease.taskId}" is parked in waiting_dependency (not revoked). Do not claim another task; wait for orch_tasks(action="unpark", taskId="${heldLease.taskId}") or use member_report.`,
              nextSteps: [
                `Wait for the captain to call orch_tasks(action="unpark", taskId="${heldLease.taskId}") to resume your lease in-place`,
                `Use member_report(kind="progress"|"question"|"blocker") to coordinate with the captain while parked`,
              ],
            },
          );
          return;
        }
      }
      if (task.status !== "todo") {
        if (task.activeAttemptId !== null) {
          const active = state.leases[task.activeAttemptId];
          if (
            active &&
            active.status === "active" &&
            active.role === role &&
            agentRefEquals(active.agentRef, member.agentRef)
          ) {
            result = success({
              ...leasePayload(state, taskId, active),
              alreadyClaimed: true,
            });
            return;
          }
        }
        result = fail(
          "ERR_INVALID_STATE",
          `Task "${taskId}" is not ready to claim (status "${task.status}")`,
          { taskId, status: task.status },
        );
        return;
      }
      const budgetCheck = checkBudgetGuard(state, engine.now());
      if (!budgetCheck.ok) {
        secondLockBudgetReason = budgetCheck.error.message;
        result = failKernel(budgetCheck);
        return;
      }
      const depsReady = task.after.every(
        (depId) => state.tasks[depId]?.status === "done",
      );
      if (!depsReady) {
        result = fail(
          "ERR_INVALID_STATE",
          `Task "${taskId}" has unfinished dependencies`,
          { taskId },
        );
        return;
      }
      const secondTierError = checkClaimTierPolicy(state, task);
      if (secondTierError) {
        result = secondTierError;
        return;
      }
      const secondPolicy = MODE_POLICY_TABLE[state.mode];
      const secondMaxWriters = resolveEffectiveMaxConcurrentWriters(state);
      const secondScopeGate = evaluateSharedSoftDispatchGate(
        state,
        task,
        secondMaxWriters,
      );
      if (!secondScopeGate.allowed) {
        result = fail(
          secondScopeGate.reason === "max_concurrent_writers"
            ? "ERR_CONCURRENCY_LIMIT"
            : "ERR_LEASE_CONFLICT",
          `Cannot claim shared-soft task "${taskId}" (${secondScopeGate.reason}) while conflicting writer lease(s) are active`,
          {
            runId,
            taskId,
            mode: state.mode,
            tier: secondPolicy.tier,
            reason: secondScopeGate.reason,
            activeWriterCount: secondScopeGate.activeWriterCount,
            maxConcurrentWriters: secondMaxWriters,
            candidateFullRepo: secondScopeGate.candidateFullRepo,
            conflictingTaskIds: secondScopeGate.conflictingTaskIds,
          },
        );
        return;
      }
      if (task.isolation !== taskForProvisioning.isolation) {
        result = fail(
          "ERR_INVALID_STATE",
          `Task "${taskId}" isolation changed concurrently from "${taskForProvisioning.isolation}" to "${task.isolation}"; retry claim`,
          { taskId, previousIsolation: taskForProvisioning.isolation, currentIsolation: task.isolation },
        );
        return;
      }
      const now = engine.now();
      const issued = issueLease(
        state,
        {
          taskId,
          role,
          agentRef: member.agentRef,
          baseCommit: workspace.baseCommit,
          worktreePath: workspace.worktreePath,
          branchName: workspace.branchName,
          degradedCapabilities: member.degradedCapabilities,
        },
        now,
      );
      if (!issued.ok) {
        result = failKernel(issued);
        return;
      }
      engine.registerLeaseRole(issued.value.lease.attemptId, concurrencyKey);
      if (workspace.baselineDirty) {
        engine.setLeaseBaselineDirty(
          issued.value.lease.attemptId,
          workspace.baselineDirty,
        );
      }
      leaseRegistered = true;
      await engine.persistAndEmit(issued.value.state, issued.value.events);
      const claimLineageRoot =
        task.kind !== "review"
          ? resolveTaskLineageRoot(issued.value.state.tasks, task)
          : null;
      const claimReviewedTask =
        task.kind === "review" && task.reviewedTaskId
          ? issued.value.state.tasks[task.reviewedTaskId]
          : undefined;
      const claimReviewedRoot =
        task.kind === "review" && task.reviewedTaskId
          ? claimReviewedTask
            ? resolveTaskLineageRoot(issued.value.state.tasks, claimReviewedTask)
            : task.reviewedTaskId.replace(/(?:-repair-r\d+)+$/, "")
          : null;
      engine.leaseRegistry.bindLease(
        member.agentRef,
        {
          attemptId: issued.value.lease.attemptId,
          taskId,
          leaseEpoch: issued.value.lease.leaseEpoch,
          status: "active",
        },
        {
          agentRef: member.agentRef,
          cwd: workspace.worktreePath,
          lastTaskId: taskId,
          ...(claimLineageRoot !== null ? { lastLineageRoot: claimLineageRoot } : {}),
          ...(claimReviewedRoot !== null
            ? { lastReviewedLineageRoot: claimReviewedRoot }
            : {}),
          idleSince: null,
        },
      );
      result = success({
        ...leasePayload(issued.value.state, taskId, issued.value.lease),
        claimed: true,
      });
    });
  } finally {
    if (!leaseRegistered) {
      engine.concurrency.release(concurrencyKey);
    }
  }
  if (secondLockBudgetReason) {
    await engine.pauseRun(runId, secondLockBudgetReason).catch(() => undefined);
  }
  return result ?? fail("ERR_INVALID_STATE", `Unable to claim task "${taskId}"`);
}

async function handleDone(
  engine: OrchestratorEngine,
  input: Extract<MemberTaskInput, { action: "done" }>,
  callerRef: AgentRef,
): Promise<ToolCallResult> {
  const { runId, taskId, attemptId } = input;
  let preError: ToolCallResult | null = null;
  let role = "";
  let taskForVerify: TaskContract | null = null;
  let completedLeaseEpoch: number | undefined;
  let preservedBaselineDirty: Record<string, string> | undefined;
  let preserveBaselineForReview = false;

  await engine.deps.store.withRunLock(runId, async () => {
    const state = await engine.deps.store.loadSnapshot(runId);
    if (!state) {
      preError = fail("ERR_NOT_FOUND", `Run "${runId}" not found`);
      return;
    }
    const inactive = requireActiveRun(state, `complete task "${taskId}"`);
    if (inactive) {
      preError = inactive;
      return;
    }
    const resolved = resolveCallerOrFail(state, callerRef, attemptId);
    if (!resolved.ok) {
      preError = resolved.result;
      return;
    }
    if (isCallerParkedLease(state, taskId, attemptId, resolved.caller)) {
      preError = parkedLeaseError(
        state,
        taskId,
        attemptId,
        "complete task with member_task(done)",
      );
      return;
    }
    const checked = requireLease(state, taskId, attemptId, resolved.caller);
    if (!checked.ok) {
      preError = failKernel(checked);
      return;
    }
    const task = state.tasks[taskId];
    if (!task) {
      preError = fail("ERR_NOT_FOUND", `Task "${taskId}" not found`, { taskId });
      return;
    }
    if (task.kind === "review") {
      preError = fail(
        "ERR_INVALID_STATE",
        `Review task "${taskId}" cannot be completed with member_task(done); use member_verdict instead`,
        { taskId, kind: task.kind },
      );
      return;
    }
    if (task.planApprovalRequired && task.plan?.status !== "approved") {
      preError = fail(
        "ERR_INVALID_STATE",
        `Task "${taskId}" requires an approved plan before completion`,
        { taskId, planStatus: task.plan?.status ?? "missing" },
      );
      return;
    }
    role = resolved.caller.role;
    taskForVerify = task;
    // Capture the epoch before verifyAndCompleteTask -> completeLease clears
    // activeAttemptId; the piggyback drain must deliver this lease's messages.
    completedLeaseEpoch = checked.value.leaseEpoch;
    // Branchless read-only/shared-soft evidence needs its original dirty-file
    // baseline for live drift checks during review, after completion releases
    // the active lease and clears its in-memory baseline.
    if (checked.value.branchName === null && checked.value.worktreePath !== null) {
      preservedBaselineDirty = engine.getLeaseBaselineDirty(attemptId);
      preserveBaselineForReview = preservedBaselineDirty !== undefined;
    }
  });
  if (preError) return preError;
  if (!taskForVerify) {
    return fail("ERR_NOT_FOUND", `Task "${taskId}" not found`, { taskId });
  }

  const artifactRoot = path.join(engine.deps.store.baseDir, runId);
  const expected = await buildExpectedArtifacts(
    engine,
    runId,
    attemptId,
    input.artifactPaths ?? [],
  );
  if (!expected.ok) return expected.result;

  const verified = await verifyAndCompleteTask(engine, {
    runId,
    taskId,
    attemptId,
    summary: input.summary,
    expectedArtifacts: expected.artifacts,
    assertions: input.assertions ?? [],
    artifactRootDir: artifactRoot,
  });
  if (!verified.ok) {
    const isParked =
      verified.code === "ERR_INVALID_STATE" &&
      verified.details?.leaseStatus === "waiting_dependency";
    return fail(
      verified.code,
      verified.message,
      {
        ...(verified.details ?? {}),
        accepted: false,
        nextHint:
          verified.code === "ERR_LEASE_REVOKED"
            ? "This attempt is no longer active; do not retry with a stale attemptId."
            : isParked
              ? `This lease is parked in "waiting_dependency" (not revoked). Wait for orch_tasks(action="unpark", taskId="${taskId}") before calling member_task(done), and use member_report for status updates.`
              : "Fix the verification failures and call member_task(done) again with the same attemptId.",
      },
      { hint: verified.hint, nextSteps: verified.nextSteps },
    );
  }
  if (
    preserveBaselineForReview &&
    preservedBaselineDirty &&
    verified.evidence?.kind === "git-diff" &&
    engine.getLeaseBaselineDirty(attemptId) === undefined
  ) {
    engine.setLeaseBaselineDirty(attemptId, preservedBaselineDirty);
  }

  let result: ToolCallResult | null = null;
  await engine.deps.store.withRunLock(runId, async () => {
    const state = await engine.deps.store.loadSnapshot(runId);
    const messages: MemberPendingDelivery[] = [...verified.piggybackMessages];
    if (state) {
      const member = state.members[role];
      if (member && member.pendingDeliveries.length > 0) {
        const now = engine.now();
        const drained = drainMemberPendingDeliveries(state, role, now, {
          epochOverride: completedLeaseEpoch,
          attemptIdOverride: attemptId,
        });
        const existingIds = new Set(messages.map((m) => m.id));
        for (const item of drained.deliveries) {
          if (!existingIds.has(item.id)) messages.push(item);
        }
        if (drained.deliveries.length > 0 || drained.expiredCount > 0) {
          const drainedMember = drained.state.members[role] ?? member;
          const nextState: RunState = {
            ...drained.state,
            members: {
              ...drained.state.members,
              [role]: { ...drainedMember, lastSeenAt: now },
            },
            updatedAt: now,
          };
          await engine.persistAndEmit(nextState, []);
        }
      }
    }
    result = success({
      accepted: true,
      evidence: verified.evidence,
      violations: [],
      piggybackMessages: messages,
      enqueuedMerge: verified.enqueuedMerge,
    });
  });
  engine.requestAdvance(runId);
  return (
    result ??
    fail("ERR_INVALID_STATE", `Unable to finalize task "${taskId}"`)
  );
}

async function handleRelease(
  engine: OrchestratorEngine,
  input: Extract<MemberTaskInput, { action: "release" }>,
  callerRef: AgentRef,
): Promise<ToolCallResult> {
  const { runId, taskId, attemptId } = input;
  let result: ToolCallResult | null = null;
  let releasedRole = "";
  let released = false;
  await engine.deps.store.withRunLock(runId, async () => {
    const state = await engine.deps.store.loadSnapshot(runId);
    if (!state) {
      result = fail("ERR_NOT_FOUND", `Run "${runId}" not found`);
      return;
    }
    const inactive = requireActiveRun(state, `release task "${taskId}"`);
    if (inactive) {
      result = inactive;
      return;
    }
    const resolved = resolveCallerOrFail(state, callerRef, attemptId);
    if (!resolved.ok) {
      result = resolved.result;
      return;
    }
    if (isCallerParkedLease(state, taskId, attemptId, resolved.caller)) {
      result = parkedLeaseError(
        state,
        taskId,
        attemptId,
        "release parked lease with member_task(release)",
      );
      return;
    }
    const checked = requireReleasableLease(state, taskId, attemptId, resolved.caller);
    if (!checked.ok) {
      result = failKernel(checked);
      return;
    }
    const now = engine.now();
    const revoked = releaseLease(state, taskId, attemptId, input.reason, now);
    if (!revoked.ok) {
      result = failKernel(revoked);
      return;
    }
    engine.releaseLeaseRole(attemptId);
    await engine.persistAndEmit(revoked.value.state, revoked.value.events);
    engine.leaseRegistry.unbindByAttempt(runId, attemptId, { now });
    const nextTask = revoked.value.state.tasks[taskId];
    releasedRole = resolved.caller.role;
    released = true;
    result = success({
      released: true,
      taskId,
      attemptId,
      reason: input.reason,
      taskStatus: nextTask?.status ?? null,
      revoked: revoked.value.revoked,
    });
  });
  if (released) {
    await engine.notifyCaptain(
      runId,
      `[task_released] Task "${taskId}" (attempt "${attemptId}") released by "${releasedRole}": ${input.reason}`,
      `task_released:${taskId}:${attemptId}`,
    );
    engine.requestAdvance(runId);
  }
  return (
    result ??
    fail("ERR_INVALID_STATE", `Unable to release task "${taskId}"`)
  );
}

async function handleShow(
  engine: OrchestratorEngine,
  input: Extract<MemberTaskInput, { action: "show" }>,
  callerRef: AgentRef,
): Promise<ToolCallResult> {
  let result: ToolCallResult | null = null;
  await engine.deps.store.withRunLock(input.runId, async () => {
    const state = await engine.deps.store.loadSnapshot(input.runId);
    if (!state) {
      result = fail("ERR_NOT_FOUND", `Run "${input.runId}" not found`);
      return;
    }
    const resolved = resolveCallerOrFail(state, callerRef);
    if (!resolved.ok) {
      result = resolved.result;
      return;
    }
    const task = state.tasks[input.taskId];
    if (!task) {
      result = fail("ERR_NOT_FOUND", `Task "${input.taskId}" not found`, {
        taskId: input.taskId,
      });
      return;
    }
    if (!canMemberInspectTask(state, resolved.caller.role, task)) {
      result = fail(
        "ERR_PERMISSION_DENIED",
        `Role "${resolved.caller.role}" can only inspect its own tasks and direct dependencies`,
        { taskId: input.taskId, role: resolved.caller.role },
      );
      return;
    }
    result = success({
      contract: task,
      task,
      dependencyArtifacts: dependencySummaries(state, task),
    });
  });
  return (
    result ??
    fail("ERR_INVALID_STATE", `Unable to show task "${input.taskId}"`)
  );
}

async function handleProposeSubtask(
  engine: OrchestratorEngine,
  input: Extract<MemberTaskInput, { action: "propose_subtask" }>,
  callerRef: AgentRef,
): Promise<ToolCallResult> {
  let result: ToolCallResult | null = null;
  let shouldScheduleFlush = false;
  await engine.deps.store.withRunLock(input.runId, async () => {
    const state = await engine.deps.store.loadSnapshot(input.runId);
    if (!state) {
      result = fail("ERR_NOT_FOUND", `Run "${input.runId}" not found`);
      return;
    }
    const inactive = requireActiveRun(
      state,
      `propose subtask for "${input.parentTaskId}"`,
    );
    if (inactive) {
      result = inactive;
      return;
    }
    const resolved = resolveCallerOrFail(state, callerRef, input.attemptId);
    if (!resolved.ok) {
      result = resolved.result;
      return;
    }
    const { role } = resolved.caller;
    if (
      isCallerParkedLease(
        state,
        input.parentTaskId,
        input.attemptId,
        resolved.caller,
      )
    ) {
      result = parkedLeaseError(
        state,
        input.parentTaskId,
        input.attemptId,
        "propose a subtask with member_task(propose_subtask)",
      );
      return;
    }
    const checked = requireLease(
      state,
      input.parentTaskId,
      input.attemptId,
      resolved.caller,
    );
    if (!checked.ok) {
      result = failKernel(checked);
      return;
    }
    const now = engine.now();
    const proposalText = [
      `[subtask_proposal] Role "${role}" proposed subtask "${input.title}" under "${input.parentTaskId}".`,
      `Objective: ${input.objective}`,
      ...(input.suggestedRole !== undefined
        ? [`Suggested role: ${input.suggestedRole}`]
        : []),
      ...(input.inScope !== undefined
        ? [`In scope: ${input.inScope.join(", ")}`]
        : []),
      `Rationale: ${input.rationale}`,
    ].join("\n");

    const logged = recordCommLog(
      state,
      {
        direction: "member_to_captain",
        fromRole: role,
        toRole: "captain",
        kind: "subtask_proposal",
        text: proposalText,
        taskId: input.parentTaskId,
        attemptId: input.attemptId,
        leaseEpoch: checked.value.leaseEpoch,
        refs: [input.parentTaskId],
        deliveryStatus: "pending",
      },
      now,
    );
    const enq = enqueueCaptainOutbox(
      logged.state,
      {
        source: "member_report",
        kind: "subtask_proposal",
        fromRole: role,
        taskId: input.parentTaskId,
        attemptId: input.attemptId,
        leaseEpoch: checked.value.leaseEpoch,
        refs: [input.parentTaskId],
        text: proposalText,
        wakeRequired: true,
      },
      now,
      engine.captainOutbox.policy,
    );
    if (!enq.enqueued) {
      result = fail("ERR_INVALID_STATE", `Unable to enqueue subtask proposal (${enq.reason})`);
      return;
    }

    await engine.deps.store.appendCommLog(input.runId, {
      ...logged.entry,
      outboxId: enq.item.id,
    });
    await engine.persistAndEmit(enq.state, logged.events);
    shouldScheduleFlush = enq.shouldScheduleFlush;
    result = success({
      proposed: true,
      commSeq: logged.entry.seq,
      outboxId: enq.item.id,
      wakeRequired: true,
      proposal: {
        parentTaskId: input.parentTaskId,
        title: input.title,
        objective: input.objective,
        suggestedRole: input.suggestedRole,
        inScope: input.inScope,
        rationale: input.rationale,
      },
    });
  });
  if (shouldScheduleFlush) {
    await engine.captainOutbox.scheduleFlush(input.runId);
  }
  return (
    result ??
    fail("ERR_INVALID_STATE", `Unable to propose subtask for "${input.parentTaskId}"`)
  );
}

async function handleTask(
  engine: OrchestratorEngine,
  input: MemberTaskInput,
  callerRef: AgentRef,
): Promise<ToolCallResult> {
  switch (input.action) {
    case "claim":
      return handleClaim(engine, input, callerRef);
    case "done":
      return handleDone(engine, input, callerRef);
    case "release":
      return handleRelease(engine, input, callerRef);
    case "show":
      return handleShow(engine, input, callerRef);
    case "propose_subtask":
      return handleProposeSubtask(engine, input, callerRef);
  }
}

async function handleReport(
  engine: OrchestratorEngine,
  input: MemberReportInput,
  callerRef: AgentRef,
): Promise<ToolCallResult> {
  let result: ToolCallResult | null = null;
  let shouldScheduleFlush = false;
  await engine.deps.store.withRunLock(input.runId, async () => {
    const state = await engine.deps.store.loadSnapshot(input.runId);
    if (!state) {
      result = fail("ERR_NOT_FOUND", `Run "${input.runId}" not found`);
      return;
    }
    const inactive = requireActiveRun(state, "report to captain");
    if (inactive) {
      result = inactive;
      return;
    }
    const resolved = resolveCallerOrFail(state, callerRef, input.attemptId);
    if (!resolved.ok) {
      result = resolved.result;
      return;
    }
    const { role, member } = resolved.caller;
    let taskId: string | null = member.activeTaskId;
    let attemptId: string | null = member.activeAttemptId;
    let leaseEpoch = 0;
    let boundLeaseStatus: AttemptLease["status"] | null = null;

    if (input.attemptId !== undefined) {
      const lease = state.leases[input.attemptId];
      if (!lease) {
        // member_report is an escape channel: a member whose lease is gone
        // (revoked/expired) can still report to the Captain, using the member's
        // own binding when it matches the supplied attemptId.
        attemptId = input.attemptId;
        if (
          member.activeAttemptId === input.attemptId &&
          member.activeTaskId !== null
        ) {
          taskId = member.activeTaskId;
        }
      } else if (
        lease.role !== role ||
        !agentRefEquals(lease.agentRef, member.agentRef)
      ) {
        result = fail(
          "ERR_PERMISSION_DENIED",
          `Lease "${input.attemptId}" belongs to a different role or agent instance`,
          { attemptId: input.attemptId, role },
        );
        return;
      } else {
        // Own lease (active, parked, stalled or revoked): reporting is always allowed.
        taskId = lease.taskId;
        attemptId = lease.attemptId;
        leaseEpoch = lease.leaseEpoch;
        boundLeaseStatus = lease.status;
      }
    } else if (member.activeAttemptId !== null) {
      const lease = state.leases[member.activeAttemptId];
      if (
        lease &&
        (lease.status === "active" || lease.status === "waiting_dependency") &&
        lease.role === role
      ) {
        taskId = lease.taskId;
        attemptId = lease.attemptId;
        leaseEpoch = lease.leaseEpoch;
        boundLeaseStatus = lease.status;
      }
    }

    const now = engine.now();
    const refs = input.refs ? [...input.refs] : [];
    const wakeRequired =
      input.kind === "blocker" ||
      input.kind === "question" ||
      input.kind === "conflict";

    const logged = recordCommLog(
      state,
      {
        direction: "member_to_captain",
        fromRole: role,
        toRole: "captain",
        kind: input.kind,
        text: input.text,
        taskId,
        attemptId,
        leaseEpoch,
        refs,
        deliveryStatus: wakeRequired ? "pending" : "logged",
      },
      now,
    );
    const enq = enqueueCaptainOutbox(
      logged.state,
      {
        source: "member_report",
        kind: input.kind,
        fromRole: role,
        taskId,
        attemptId,
        leaseEpoch,
        refs,
        text: input.text,
        wakeRequired,
      },
      now,
      engine.captainOutbox.policy,
    );
    if (!enq.enqueued) {
      result = fail("ERR_INVALID_STATE", `Unable to enqueue report (${enq.reason})`);
      return;
    }

    const drained = drainMemberPendingDeliveries(enq.state, role, now);
    const drainedMember = drained.state.members[role] ?? member;
    const nextState: RunState = {
      ...drained.state,
      members: {
        ...drained.state.members,
        [role]: { ...drainedMember, lastSeenAt: now },
      },
      updatedAt: now,
    };

    await engine.deps.store.appendCommLog(input.runId, {
      ...logged.entry,
      outboxId: enq.item.id,
    });
    await engine.persistAndEmit(nextState, logged.events);
    shouldScheduleFlush = enq.shouldScheduleFlush;
    result = success({
      reported: true,
      kind: input.kind,
      commSeq: logged.entry.seq,
      outboxId: enq.item.id,
      wakeRequired,
      bufferFull: enq.bufferFull,
      piggybackMessages: drained.deliveries,
      ...(boundLeaseStatus === "waiting_dependency"
        ? { leaseStatus: "waiting_dependency" }
        : {}),
    });
  });
  if (shouldScheduleFlush) {
    await engine.captainOutbox.scheduleFlush(input.runId);
  }
  return (
    result ??
    fail("ERR_INVALID_STATE", `Unable to submit member report for "${input.runId}"`)
  );
}

async function handleNote(
  engine: OrchestratorEngine,
  input: MemberNoteInput,
  callerRef: AgentRef,
): Promise<ToolCallResult> {
  const maxBytes = engine.getSharedNoteMaxBytes();
  if (input.action === "list" || input.action === "read") {
    let result: ToolCallResult | null = null;
    await engine.deps.store.withRunLock(input.runId, async () => {
      const state = await engine.deps.store.loadSnapshot(input.runId);
      if (!state) {
        result = fail("ERR_NOT_FOUND", `Run "${input.runId}" not found`);
        return;
      }
      const resolved = resolveCallerOrFail(state, callerRef);
      if (!resolved.ok) {
        result = resolved.result;
        return;
      }
      const policy = MODE_POLICY_TABLE[state.mode];
      if (!policy.allowSharedNotes) {
        result = fail(
          "ERR_TIER_LIMIT",
          `${policy.tier} (${state.mode}) does not enable SharedNotes; use an inline report/member briefing because run mode is launch-locked`,
          { mode: state.mode, tier: policy.tier, feature: "sharedNotes" },
        );
        return;
      }
      const { role, member } = resolved.caller;
      const now = engine.now();

      if (input.action === "read") {
        const meta = state.sharedNotes[input.key];
        if (!meta) {
          result = fail("ERR_NOT_FOUND", `Shared note "${input.key}" not found`, {
            key: input.key,
            maxBytes,
          });
          return;
        }
        const body = await engine.deps.store.readSharedNote(input.runId, input.key);
        if (body === null) {
          result = fail("ERR_NOT_FOUND", `Shared note "${input.key}" body not found`, {
            key: input.key,
            maxBytes,
          });
          return;
        }
        const drained = drainMemberPendingDeliveries(state, role, now);
        if (drained.deliveries.length > 0 || drained.expiredCount > 0) {
          const drainedMember = drained.state.members[role] ?? member;
          await engine.persistAndEmit(
            {
              ...drained.state,
              members: {
                ...drained.state.members,
                [role]: { ...drainedMember, lastSeenAt: now },
              },
              updatedAt: now,
            },
            [],
          );
        }
        result = success({
          meta,
          body,
          piggybackMessages: drained.deliveries,
        });
        return;
      }

      const drained = drainMemberPendingDeliveries(state, role, now);
      if (drained.deliveries.length > 0 || drained.expiredCount > 0) {
        const drainedMember = drained.state.members[role] ?? member;
        await engine.persistAndEmit(
          {
            ...drained.state,
            members: {
              ...drained.state.members,
              [role]: { ...drainedMember, lastSeenAt: now },
            },
            updatedAt: now,
          },
          [],
        );
      }
      const notes = Object.values(state.sharedNotes);
      result = success({
        notes,
        count: notes.length,
        piggybackMessages: drained.deliveries,
      });
    });
    return (
      result ??
      fail("ERR_INVALID_STATE", `Unable to access shared notes for "${input.runId}"`)
    );
  }

  const bytes = Buffer.byteLength(input.body, "utf8");
  if (bytes > maxBytes) {
    return fail(
      "ERR_CONTRACT_VIOLATION",
      `Shared note "${input.key}" exceeds maximum size (${bytes} > ${maxBytes} bytes)`,
      { key: input.key, bytes, maxBytes },
    );
  }

  let result: ToolCallResult | null = null;
  await engine.deps.store.withRunLock(input.runId, async () => {
    const state = await engine.deps.store.loadSnapshot(input.runId);
    if (!state) {
      result = fail("ERR_NOT_FOUND", `Run "${input.runId}" not found`);
      return;
    }
    const resolved = resolveCallerOrFail(state, callerRef);
    if (!resolved.ok) {
      result = resolved.result;
      return;
    }
    const policy = MODE_POLICY_TABLE[state.mode];
    if (!policy.allowSharedNotes) {
      result = fail(
        "ERR_TIER_LIMIT",
        `${policy.tier} (${state.mode}) does not enable SharedNotes; use an inline report/member briefing because run mode is launch-locked`,
        { mode: state.mode, tier: policy.tier, feature: "sharedNotes" },
      );
      return;
    }
    const inactive = requireActiveRun(state, "write shared note");
    if (inactive) {
      result = inactive;
      return;
    }
    const { role, member } = resolved.caller;
    const now = engine.now();
    const metaRes = recordSharedNoteMeta(
      state,
      {
        key: input.key,
        title: input.title,
        authorRole: role,
        bytes,
        maxBytes,
        ...(input.expectedRevision !== undefined
          ? { expectedRevision: input.expectedRevision }
          : {}),
      },
      now,
    );
    if (!metaRes.ok) {
      result = failKernel(metaRes);
      return;
    }
    await engine.deps.store.writeSharedNote(input.runId, input.key, input.body, maxBytes);
    const drained = drainMemberPendingDeliveries(metaRes.value.state, role, now);
    const drainedMember = drained.state.members[role] ?? member;
    const nextState: RunState = {
      ...drained.state,
      members: {
        ...drained.state.members,
        [role]: { ...drainedMember, lastSeenAt: now },
      },
      updatedAt: now,
    };
    await engine.persistAndEmit(nextState, metaRes.value.events);
    result = success({
      meta: metaRes.value.meta,
      piggybackMessages: drained.deliveries,
    });
  });
  return (
    result ??
    fail("ERR_INVALID_STATE", `Unable to write shared note "${input.key}"`)
  );
}

async function handlePlan(
  engine: OrchestratorEngine,
  input: MemberPlanInput,
  callerRef: AgentRef,
): Promise<ToolCallResult> {
  if (input.action === "status") {
    let result: ToolCallResult | null = null;
    await engine.deps.store.withRunLock(input.runId, async () => {
      const state = await engine.deps.store.loadSnapshot(input.runId);
      if (!state) {
        result = fail("ERR_NOT_FOUND", `Run "${input.runId}" not found`);
        return;
      }
      const resolved = resolveCallerOrFail(state, callerRef);
      if (!resolved.ok) {
        result = resolved.result;
        return;
      }
      const task = state.tasks[input.taskId];
      if (!task) {
        result = fail("ERR_NOT_FOUND", `Task "${input.taskId}" not found`, {
          taskId: input.taskId,
        });
        return;
      }
      if (!canMemberInspectTask(state, resolved.caller.role, task)) {
        result = fail(
          "ERR_PERMISSION_DENIED",
          `Role "${resolved.caller.role}" can only inspect plans for its own tasks and direct dependencies`,
          { taskId: input.taskId, role: resolved.caller.role },
        );
        return;
      }
      const approvals = Object.values(state.approvals).filter(
        (approval) => approval.kind === "plan" && approval.taskId === input.taskId,
      );
      result = success({
        taskId: input.taskId,
        planApprovalRequired: task.planApprovalRequired,
        plan: task.plan,
        approvals,
      });
    });
    return (
      result ?? fail("ERR_INVALID_STATE", `Unable to read plan for "${input.taskId}"`)
    );
  }

  let result: ToolCallResult | null = null;
  let emittedPlanEvents: OrchEvent[] = [];
  await engine.deps.store.withRunLock(input.runId, async () => {
    const state = await engine.deps.store.loadSnapshot(input.runId);
    if (!state) {
      result = fail("ERR_NOT_FOUND", `Run "${input.runId}" not found`);
      return;
    }
    const inactive = requireActiveRun(state, `submit plan for "${input.taskId}"`);
    if (inactive) {
      result = inactive;
      return;
    }
    const resolved = resolveCallerOrFail(state, callerRef);
    if (!resolved.ok) {
      result = resolved.result;
      return;
    }
    const { role } = resolved.caller;
    if (
      isCallerParkedLease(state, input.taskId, input.attemptId, resolved.caller)
    ) {
      result = parkedLeaseError(
        state,
        input.taskId,
        input.attemptId,
        "submit a plan with member_plan(submit)",
      );
      return;
    }
    const checked = requireLease(
      state,
      input.taskId,
      input.attemptId,
      resolved.caller,
    );
    if (!checked.ok) {
      result = failKernel(checked);
      return;
    }
    const task = state.tasks[input.taskId];
    if (!task) {
      result = fail("ERR_NOT_FOUND", `Task "${input.taskId}" not found`, {
        taskId: input.taskId,
      });
      return;
    }
    if (!task.planApprovalRequired) {
      result = fail(
        "ERR_INVALID_STATE",
        `Task "${input.taskId}" does not require plan approval`,
        { taskId: input.taskId },
      );
      return;
    }
    if (task.plan?.status === "approved") {
      result = fail(
        "ERR_INVALID_STATE",
        `Plan for task "${input.taskId}" is already approved`,
        { taskId: input.taskId },
      );
      return;
    }
    const now = engine.now();
    const plan = {
      text: input.planText.trim(),
      status: "pending" as const,
      feedback: "",
      submittedAt: now,
    };
    if (plan.text.length === 0) {
      result = fail(
        "ERR_CONTRACT_VIOLATION",
        "planText must contain non-whitespace characters",
      );
      return;
    }
    const nextTask: TaskContract = {
      ...task,
      plan,
      updatedAt: now,
    };
    const requested = requestApproval(
      { ...state, tasks: { ...state.tasks, [input.taskId]: nextTask } },
      {
        kind: "plan",
        taskId: input.taskId,
        role,
        summary: `Plan submitted for task "${task.title}"`,
      },
      now,
    );
    await engine.persistAndEmit(requested.state, requested.events);
    emittedPlanEvents = requested.events;
    result = success({
      submitted: true,
      taskId: input.taskId,
      plan,
      approval: requested.approval,
      approvalId: requested.approval.id,
    });
  });
  if (!engine.isStarted() && emittedPlanEvents.length > 0) {
    await engine.dispatchEventNotices(input.runId, emittedPlanEvents);
  }
  return (
    result ?? fail("ERR_INVALID_STATE", `Unable to submit plan for "${input.taskId}"`)
  );
}

const REVIEW_BRIEF_SUMMARY_MAX_CHARS = 240;
const REVIEW_BRIEF_PROBLEM_MAX_CHARS = 140;
const REVIEW_BRIEF_MAX_FINDINGS = 6;
const SEVERITY_RANK: Record<ReviewFinding["severity"], number> = {
  blocker: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const REVIEW_BRIEF_SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{4,}/gi, "Bearer [REDACTED]"],
  [/\bBasic\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{4,}/gi, "Basic [REDACTED]"],
  [/\bAuthorization\s*[:=]\s*[^,;\s]+(?:\s+[^,;\s]+)?/gi, "Authorization: [REDACTED]"],
  [
    /\b((?:[A-Za-z0-9]+[-_])*(?:access[_-]?token|refresh[_-]?token|api[_-]?key|id[_-]?token|private[_-]?key|session[_-]?id|set[_-]?cookie|cookie|credential|token|secret|password|passwd|ipcToken))\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    "$1=[REDACTED]",
  ],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, "[REDACTED]"],
  [/\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]"],
  [/\b[0-9a-fA-F]{32,}\b/g, "[REDACTED]"],
  [/\b[A-Za-z0-9+/]{40,}={1,2}\b/g, "[REDACTED]"],
  [
    /\b(?=[A-Za-z0-9+/]{40,}\b)(?=[A-Za-z0-9+/]*[A-Z])(?=[A-Za-z0-9+/]*[a-z])(?=[A-Za-z0-9+/]*\d)[A-Za-z0-9+/]{40,}\b/g,
    "[REDACTED]",
  ],
];

function stripLoneSurrogates(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i]! + text[i + 1]!;
        i += 1;
      } else {
        out += " ";
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += " ";
    } else {
      out += text[i]!;
    }
  }
  return out;
}

function truncateUtf16CodePointSafe(text: string, maxUtf16: number): string {
  if (maxUtf16 <= 0) return "";
  if (text.length <= maxUtf16) return text;
  if (maxUtf16 === 1) return "…";
  const limit = maxUtf16 - 1;
  let out = "";
  let used = 0;
  for (const cp of text) {
    if (used + cp.length > limit) break;
    out += cp;
    used += cp.length;
  }
  return `${out}…`;
}

function sanitizeReviewBriefText(raw: string, maxUtf16: number): string {
  let text = stripLoneSurrogates(raw);
  text = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, " ");
  text = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");
  for (const [pattern, replacement] of REVIEW_BRIEF_SECRET_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  text = redactLogString(text);
  text = text.replace(/\s+/g, " ").trim();
  return truncateUtf16CodePointSafe(text, maxUtf16);
}

export interface FormatReviewVerdictNoticeOptions {
  quorumStatus?: string;
  effectiveQuorum?: 1 | 2;
  mergedFindings?: readonly ReviewFinding[];
  cancelledSiblingReviewIds?: readonly string[];
  missingSibling?: boolean;
  trailingTimedOut?: boolean;
  verdictOverride?: ReviewVerdict["verdict"];
  escalated?: boolean;
  reviewerRoles?: readonly string[];
  mergedSummary?: string;
}

export function formatReviewVerdictNotice(
  reviewTaskId: string,
  reviewedTaskId: string,
  verdict: ReviewVerdict,
  options?: FormatReviewVerdictNoticeOptions,
): string {
  const cleanReviewTaskId = sanitizeReviewBriefText(reviewTaskId, 128);
  const cleanReviewedTaskId = sanitizeReviewBriefText(reviewedTaskId, 128);
  const isEscalated =
    options?.escalated === true || options?.quorumStatus === "escalated";
  const effectiveVerdict = options?.verdictOverride ?? verdict.verdict;
  const effectiveFindings = options?.mergedFindings ?? verdict.findings;
  const cleanCancelledIds = (options?.cancelledSiblingReviewIds ?? [])
    .map((id) => sanitizeReviewBriefText(id, 128))
    .filter((id) => id.length > 0);
  const cancelledPart =
    cleanCancelledIds.length > 0
      ? `, cancelled: ${cleanCancelledIds.join(",")}`
      : "";

  let quorumSuffix = "";
  if (options?.effectiveQuorum === 2 && options.quorumStatus) {
    if (options.trailingTimedOut) {
      quorumSuffix = ` [quorum=2 trailing-timeout${isEscalated ? " escalated" : ""}${cancelledPart}]`;
    } else if (options.quorumStatus === "pending") {
      quorumSuffix = options.missingSibling
        ? " [quorum=1/2 missing sibling; captain action required]"
        : " [quorum=1/2 pending sibling]";
    } else if (options.quorumStatus === "awaiting_sibling") {
      quorumSuffix = " [quorum=2 awaiting sibling]";
    } else if (options.quorumStatus === "passed") {
      quorumSuffix = cancelledPart
        ? ` [quorum=2/2 passed${cancelledPart}]`
        : " [quorum=2/2 passed]";
    } else if (options.quorumStatus === "needs_revision") {
      quorumSuffix = " [quorum=2 merged]";
    } else if (options.quorumStatus === "rejected") {
      quorumSuffix = ` [quorum=2 rejected${cancelledPart}]`;
    } else if (options.quorumStatus === "escalated") {
      quorumSuffix = ` [quorum=2 escalated${cancelledPart}]`;
    }
  } else if (isEscalated) {
    quorumSuffix = " [escalated]";
  }

  const header = `[review_verdict] Review "${cleanReviewTaskId}" submitted verdict "${effectiveVerdict}" for task "${cleanReviewedTaskId}".${quorumSuffix}`;
  if (
    effectiveVerdict === "pass" &&
    !isEscalated &&
    options?.quorumStatus !== "needs_revision" &&
    options?.quorumStatus !== "rejected"
  ) {
    return truncateUtf16CodePointSafe(header, CAPTAIN_OUTBOX_MAX_TEXT_CHARS);
  }

  const counts: Record<ReviewFinding["severity"], number> = {
    blocker: 0,
    high: 0,
    medium: 0,
    low: 0,
  };
  for (const finding of effectiveFindings) {
    counts[finding.severity] += 1;
  }

  const reviewerLabel =
    options?.reviewerRoles && options.reviewerRoles.length > 0
      ? options.reviewerRoles
          .map((r) => sanitizeReviewBriefText(r, 48))
          .filter((r) => r.length > 0)
          .join(", ")
      : sanitizeReviewBriefText(verdict.reviewerRole, 48);

  const lines: string[] = [
    header,
    ...(isEscalated && effectiveVerdict !== "reject"
      ? ["Outcome: escalated (manual captain action required)"]
      : []),
    `Reviewer: ${reviewerLabel} | findings: ${effectiveFindings.length} (blocker=${counts.blocker}, high=${counts.high}, medium=${counts.medium}, low=${counts.low})`,
  ];
  const rawSummary =
    options?.mergedSummary !== undefined ? options.mergedSummary : verdict.summary;
  const summary = sanitizeReviewBriefText(rawSummary, REVIEW_BRIEF_SUMMARY_MAX_CHARS);
  if (summary.length > 0) {
    lines.push(`Summary: ${summary}`);
  }

  const ordered = [...effectiveFindings].sort(
    (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity],
  );
  const maxShown = Math.min(ordered.length, REVIEW_BRIEF_MAX_FINDINGS);
  if (maxShown > 0) {
    lines.push("Findings:");
    let omitted = ordered.length;
    for (let i = 0; i < maxShown; i++) {
      const finding = ordered[i]!;
      const id = sanitizeReviewBriefText(finding.id, 32);
      const cleanFile = finding.file ? sanitizeReviewBriefText(finding.file, 80) : "";
      const filePart = cleanFile
        ? ` ${cleanFile}${finding.line !== undefined ? `:${finding.line}` : ""}`
        : "";
      const problem = sanitizeReviewBriefText(
        finding.problem,
        REVIEW_BRIEF_PROBLEM_MAX_CHARS,
      );
      const entry =
        problem.length > 0
          ? `- [${id}][${finding.severity}]${filePart} ${problem}`
          : `- [${id}][${finding.severity}]${filePart}`;
      const remainingAfterEntry = ordered.length - (i + 1);
      const suffixLines =
        remainingAfterEntry > 0
          ? [`(+${remainingAfterEntry} more finding(s))`]
          : [];
      const candidate = [...lines, entry, ...suffixLines].join("\n");
      if (candidate.length > CAPTAIN_OUTBOX_MAX_TEXT_CHARS) {
        break;
      }
      lines.push(entry);
      omitted -= 1;
    }
    if (omitted > 0) {
      lines.push(`(+${omitted} more finding(s))`);
    }
  }

  return truncateUtf16CodePointSafe(
    lines.join("\n"),
    CAPTAIN_OUTBOX_MAX_TEXT_CHARS,
  );
}

async function handleVerdict(
  engine: OrchestratorEngine,
  input: MemberVerdictInput,
  callerRef: AgentRef,
): Promise<ToolCallResult> {
  let result: ToolCallResult | null = null;
  let emittedVerdictEvents: OrchEvent[] = [];
  const cancelledSiblingAgents: AgentRef[] = [];
  const cancelledSiblingAttemptIds: string[] = [];
  const terminalArchiveCandidates: AgentRef[] = [];
  let terminalReviewedTaskId: string | null = null;
  let reviewCleanupRepoRoot: string | null = null;
  let verdictNotice: {
    message: string;
    dedupKey: string;
    checkTerminal: boolean;
    reviewedTaskId: string;
    reviewerRole: string;
    wakeRequired: boolean;
  } | null = null;
  await engine.runWithAbortBarrier(input.runId, async () => {
    try {
      await engine.deps.store.withRunLock(input.runId, async () => {
    const state = await engine.deps.store.loadSnapshot(input.runId);
    if (!state) {
      result = fail("ERR_NOT_FOUND", `Run "${input.runId}" not found`);
      return;
    }
    reviewCleanupRepoRoot = state.repoRoot;
    const inactive = requireActiveRun(
      state,
      `submit verdict for "${input.taskId}"`,
    );
    if (inactive) {
      result = inactive;
      return;
    }
    const resolved = resolveCallerOrFail(state, callerRef, input.attemptId);
    if (!resolved.ok) {
      result = resolved.result;
      return;
    }
    const { role, member } = resolved.caller;
    const task = state.tasks[input.taskId];
    if (!task) {
      result = fail("ERR_NOT_FOUND", `Task "${input.taskId}" not found`, {
        taskId: input.taskId,
      });
      return;
    }
    if (
      isCallerParkedLease(state, input.taskId, input.attemptId, resolved.caller)
    ) {
      result = parkedLeaseError(
        state,
        input.taskId,
        input.attemptId,
        "submit a verdict with member_verdict",
      );
      return;
    }
    const checked = requireLease(
      state,
      input.taskId,
      input.attemptId,
      resolved.caller,
    );
    if (!checked.ok) {
      result = failKernel(checked);
      return;
    }
    const reviewScope = task.reviewScope ?? "task";
    if (reviewScope !== "task") {
      if (task.kind !== "review") {
        result = fail("ERR_INVALID_STATE", `Task "${input.taskId}" is not a scoped reviewer task`);
        return;
      }
      if (
        !isRoleAllowedForReview(state, task.role, reviewScope) ||
        !isRoleAllowedForReview(state, role, reviewScope)
      ) {
        result = fail(
          "ERR_ROLE_NOT_ALLOWED_FOR_REVIEW",
          `Role "${role}" is not allowed to submit a ${reviewScope} review verdict`,
          {
            runId: input.runId,
            taskId: task.id,
            role,
            reviewScope,
            allowedRoles: resolveAllowedReviewRoles(state, reviewScope),
          },
        );
        return;
      }
      if (
        (reviewScope === "run" && state.mode !== "team") ||
        (reviewScope === "delivery" && state.mode !== "contract") ||
        !task.reviewTargetHead
      ) {
        result = fail("ERR_CONTRACT_VIOLATION", `Scoped review "${task.id}" has an invalid mode or missing reviewTargetHead`, {
          reviewScope,
          mode: state.mode,
          reviewTargetHead: task.reviewTargetHead ?? null,
        });
        return;
      }
      const unfinished = Object.values(state.tasks).filter(
        (candidate) => candidate.kind !== "review" && candidate.kind !== "research" && candidate.kind !== "architecture" &&
          candidate.status !== "done" && candidate.status !== "cancelled",
      );
      if (unfinished.length > 0) {
        result = fail("ERR_INVALID_STATE", "Final review requires all implementation/debugging work to settle first", {
          taskIds: unfinished.map((candidate) => candidate.id),
        });
        return;
      }
      const selfReview = Object.values(state.tasks).some(
        (candidate) => candidate.kind !== "review" && candidate.authorAgentRef &&
          agentRefEquals(candidate.authorAgentRef, member.agentRef),
      );
      if (selfReview) {
        result = fail("ERR_SELF_REVIEW_FORBIDDEN", "A final reviewer must not be an author of any covered task", {
          reviewScope,
        });
        return;
      }
      let target;
      try {
        target = await computeFinalReviewTarget(engine.deps.verifier, state, reviewScope);
      } catch (error) {
        result = fail("ERR_INVALID_STATE", error instanceof Error ? error.message : String(error));
        return;
      }
      if (target.head !== task.reviewTargetHead) {
        result = fail("ERR_TREE_HASH_DRIFT", "The full review target changed after the review task was issued; create a fresh scoped review", {
          reviewScope,
          expectedTargetHead: task.reviewTargetHead,
          actualTargetHead: target.head,
        });
        return;
      }
      if (
        input.verdict === "pass" &&
        resolveFinalReviewQuorum(state, reviewScope) === 2
      ) {
        const duplicateMemberPass = Object.values(state.tasks).some(
          (candidate) =>
            candidate.id !== task.id &&
            candidate.kind === "review" &&
            candidate.reviewScope === reviewScope &&
            candidate.status === "done" &&
            candidate.verdict?.verdict === "pass" &&
            candidate.reviewTargetHead === target.head &&
            (target.treeHash === null ||
              candidate.verdict.verdictStartTreeHash === target.treeHash) &&
            agentRefEquals(candidate.verdict.reviewerRef, member.agentRef),
        );
        if (duplicateMemberPass) {
          result = fail(
            "ERR_SELF_REVIEW_FORBIDDEN",
            "Duplicate final review pass from the same member session cannot satisfy dual quorum; a distinct reviewer instance must review",
            {
              reviewScope,
              taskId: task.id,
              role,
            },
          );
          return;
        }
      }
      const now = engine.now();
      const verdict: ReviewVerdict = {
        verdict: input.verdict,
        verdictStartTreeHash: target.treeHash,
        reviewerRef: member.agentRef,
        reviewerRole: role,
        findings: input.findings ?? [],
        summary: input.summary,
        submittedAt: now,
      };
      const completed = completeLease(
        state,
        task.id,
        input.attemptId,
        null,
        input.summary,
        now,
        { viaVerdict: true },
      );
      if (!completed.ok) {
        result = failKernel(completed);
        return;
      }
      const reviewed = completed.value.state.tasks[task.id]!;
      const nextState = {
        ...completed.value.state,
        eventSeq: completed.value.state.eventSeq + 1,
        tasks: {
          ...completed.value.state.tasks,
          [task.id]: { ...reviewed, verdict, reviewTargetHead: target.head, updatedAt: now },
        },
      };
      const event: OrchEvent = {
        seq: nextState.eventSeq,
        runId: input.runId,
        at: now,
        type: "review.verdict",
        taskId: task.id,
        verdict: input.verdict,
        reviewScope,
        reviewTargetHead: target.head,
      };
      await engine.persistAndEmit(nextState, [...completed.value.events, event], {
        onSnapshotSaved: () => engine.releaseLeaseRole(input.attemptId),
      });
      engine.leaseRegistry.unbindByAttempt(input.runId, input.attemptId, {
        lastTaskId: task.id,
        idleSince: now,
      });
      emittedVerdictEvents = [];
      result = success({
        runId: input.runId,
        taskId: task.id,
        verdict: input.verdict,
        reviewScope,
        reviewTargetHead: target.head,
        verdictStartTreeHash: target.treeHash,
        mergeEnqueued: false,
      });
      return;
    }
    if (task.kind !== "review" || task.reviewedTaskId === undefined) {
      result = fail(
        "ERR_INVALID_STATE",
        `Task "${input.taskId}" is not a review task`,
        { taskId: input.taskId },
      );
      return;
    }
    if (
      !isRoleAllowedForReview(state, task.role, "task") ||
      !isRoleAllowedForReview(state, role, "task")
    ) {
      result = fail(
        "ERR_ROLE_NOT_ALLOWED_FOR_REVIEW",
        `Role "${role}" is not allowed to submit a task review verdict`,
        {
          runId: input.runId,
          taskId: task.id,
          role,
          reviewScope: "task",
          allowedRoles: resolveAllowedReviewRoles(state, "task"),
        },
      );
      return;
    }
    const reviewedTask = state.tasks[task.reviewedTaskId];
    if (!reviewedTask) {
      result = fail(
        "ERR_NOT_FOUND",
        `Reviewed task "${task.reviewedTaskId}" not found`,
        { taskId: task.reviewedTaskId },
      );
      return;
    }
    const evidenceLease = latestTaskLease(state, reviewedTask.id);
    // AUD-04: recompute live hash according to evidence kind and isolation
    // (branched git-diff, branchless baseline-filtered git-diff, or artifact-bundle).
    const liveHash = await computeLiveTreeHash(
      engine,
      state,
      reviewedTask,
      evidenceLease ?? undefined,
    );
    const pre = engine.deps.verifier.assertReviewPreconditions({
      reviewerRef: member.agentRef,
      reviewerRole: role,
      reviewedTask,
      expectedTreeHash: liveHash.length > 0 ? liveHash : null,
    });
    if (!pre.ok) {
      result = failKernel(pre);
      return;
    }
    // For branchless git-diff reviews where liveHash fell back to "" (e.g.
    // after a restart without in-memory baselineDirty), keep verdictStartTreeHash
    // aligned with the frozen evidence hash so dag.applyReviewVerdict matches.
    const verdictStartTreeHash =
      liveHash.length > 0
        ? liveHash
        : reviewedTask.evidence?.kind === "git-diff"
          ? reviewedTask.evidence.resultTreeHash
          : null;
    const now = engine.now();
    const reviewVerdict: ReviewVerdict = {
      verdict: input.verdict,
      verdictStartTreeHash,
      reviewerRef: member.agentRef,
      reviewerRole: role,
      findings: input.findings ?? [],
      summary: input.summary,
      submittedAt: now,
    };
    const applied = applyReviewVerdict(state, input.taskId, reviewVerdict, now);
    if (!applied.ok) {
      result = failKernel(applied);
      return;
    }
    let nextState = applied.value.state;
    const events: OrchEvent[] = [...applied.value.events];
    const quorumStatus = applied.value.quorumStatus ?? "single";
    const effectiveQuorum = applied.value.effectiveQuorum ?? 1;
    const cancelledSiblingReviewIds = applied.value.cancelledSiblingReviewIds ?? [];
    const isQuorumPending =
      quorumStatus === "pending" || quorumStatus === "awaiting_sibling";
    const canEnqueueMerge =
      !isQuorumPending &&
      (quorumStatus === "passed" ||
        (quorumStatus === "single" && input.verdict === "pass")) &&
      hasIndependentReviewPass(nextState, reviewedTask);
    let mergeEnqueued = false;
    if (
      MODE_POLICY_TABLE[nextState.mode].allowMergeQueue &&
      canEnqueueMerge &&
      reviewedTask.evidence?.kind === "git-diff" &&
      MERGEABLE_KINDS.has(reviewedTask.kind)
    ) {
      const alreadyQueued = nextState.mergeQueue.some(
        (entry) =>
          entry.taskId === reviewedTask.id && entry.status !== "aborted",
      );
      const branchLease = latestBranchLease(nextState, reviewedTask.id);
      if (!alreadyQueued && branchLease?.branchName) {
        const entry: MergeQueueEntry = {
          id: `mq-${reviewedTask.id}-${now}`,
          taskId: reviewedTask.id,
          attemptId: branchLease.attemptId,
          branchName: branchLease.branchName,
          resultTreeHash: reviewedTask.evidence.resultTreeHash,
          mergeAfter: reviewedTask.mergeAfter ?? [],
          status: "queued",
          conflictFiles: [],
          enqueuedAt: now,
          updatedAt: now,
        };
        const seq = nextState.eventSeq + 1;
        const event: OrchEvent = {
          seq,
          runId: nextState.runId,
          at: now,
          type: "merge.enqueued",
          entryId: entry.id,
          taskId: reviewedTask.id,
          branchName: entry.branchName,
        };
        nextState = {
          ...nextState,
          mergeQueue: [...nextState.mergeQueue, entry],
          eventSeq: seq,
          updatedAt: now,
        };
        events.push(event);
        mergeEnqueued = true;
      }
    }
    let recordedPersistenceSideEffects = false;
    const recordPersistenceSideEffects = (): void => {
      if (recordedPersistenceSideEffects) return;
      recordedPersistenceSideEffects = true;
      for (const sibId of cancelledSiblingReviewIds) {
        const prevSibTask = state.tasks[sibId];
        const prevSibAttemptId = prevSibTask?.activeAttemptId;
        if (prevSibAttemptId) {
          cancelledSiblingAttemptIds.push(prevSibAttemptId);
          const prevSibLease = state.leases[prevSibAttemptId];
          if (prevSibLease) cancelledSiblingAgents.push(prevSibLease.agentRef);
        }
      }
      engine.releaseLeaseRole(input.attemptId);
    };
    // Suppress all event notices here and dispatch verdictNotice followed by
    // remaining event notices after releasing the run lock so [review_verdict]
    // always precedes [repair_spawned] regardless of engine.isStarted().
    await engine.persistAndEmit(nextState, events, {
      suppressEventNoticeTypes: new Set(events.map((ev) => ev.type)),
      onSnapshotSaved: recordPersistenceSideEffects,
    });
    recordPersistenceSideEffects();
    const reviewedLineageRoot = resolveTaskLineageRoot(
      nextState.tasks,
      reviewedTask,
    );
    engine.leaseRegistry.unbindByAttempt(input.runId, input.attemptId, {
      lastTaskId: input.taskId,
      lastReviewedLineageRoot: reviewedLineageRoot,
      idleSince: now,
    });
    for (const sibAttemptId of cancelledSiblingAttemptIds) {
      engine.leaseRegistry.unbindByAttempt(input.runId, sibAttemptId, { now });
    }
    if (mergeEnqueued) {
      // Terminal immediate revocation & archive hook: collect writer(s) and
      // all reviewers tied to this reviewed task lineage, revoke their msess_*
      // sessions immediately, and safely archive idle agents with no other live
      // leases (never captainRef).
      terminalReviewedTaskId = reviewedTask.id;
      const busyStates = new Set(["working", "attention", "stalled", "offline"]);
      const candidateMap = new Map<string, AgentRef>();
      const addCandidate = (ref: AgentRef | null | undefined): void => {
        if (!ref) return;
        if (agentRefEquals(nextState.captainRef, ref)) return;
        const key = formatAgentRef(ref);
        if (!candidateMap.has(key)) candidateMap.set(key, ref);
      };
      // Writer(s) for reviewed task and its lineage write tasks — collect
      // strictly by participating AgentRef records (never by role name).
      addCandidate(reviewedTask.authorAgentRef);
      const lineageTaskIds = new Set<string>([reviewedTask.id]);
      for (const candidateTask of Object.values(nextState.tasks)) {
        if (candidateTask.kind === "review") continue;
        if (resolveTaskLineageRoot(nextState.tasks, candidateTask) === reviewedLineageRoot) {
          lineageTaskIds.add(candidateTask.id);
          addCandidate(candidateTask.authorAgentRef);
        }
      }
      for (const lease of Object.values(nextState.leases)) {
        if (lineageTaskIds.has(lease.taskId)) {
          addCandidate(lease.agentRef);
        }
      }
      // Reviewers for reviewed task and its lineage — strictly by AgentRef.
      addCandidate(member.agentRef);
      for (const revTask of Object.values(nextState.tasks)) {
        if (revTask.kind !== "review" || !revTask.reviewedTaskId) continue;
        const targetTask = nextState.tasks[revTask.reviewedTaskId];
        const targetRoot = targetTask
          ? resolveTaskLineageRoot(nextState.tasks, targetTask)
          : revTask.reviewedTaskId.replace(/(?:-repair-r\d+)+$/, "");
        if (
          revTask.reviewedTaskId === reviewedTask.id ||
          targetRoot === reviewedLineageRoot
        ) {
          addCandidate(revTask.verdict?.reviewerRef);
          for (const lease of Object.values(nextState.leases)) {
            if (lease.taskId === revTask.id) {
              addCandidate(lease.agentRef);
            }
          }
        }
      }

      const isSafeToRevokeAndArchive = (ref: AgentRef): boolean => {
        if (agentRefEquals(nextState.captainRef, ref)) return false;
        const hasOtherLiveLease = Object.values(nextState.leases).some(
          (lease) =>
            agentRefEquals(lease.agentRef, ref) &&
            (lease.status === "active" ||
              lease.status === "waiting_dependency" ||
              ((lease.status === "stalled" || lease.status === "host_offline") &&
                nextState.tasks[lease.taskId]?.activeAttemptId === lease.attemptId)),
        );
        if (hasOtherLiveLease) return false;
        const holdsBusyMember = Object.values(nextState.members).some(
          (m) => agentRefEquals(m.agentRef, ref) && busyStates.has(m.state),
        );
        if (holdsBusyMember) return false;
        return true;
      };

      const revokeReason = `terminal_merged:${reviewedTask.id}`;
      for (const ref of candidateMap.values()) {
        if (!isSafeToRevokeAndArchive(ref)) continue;
        engine.leaseRegistry.revokeByAgent(ref, revokeReason, now);
        const alreadyRetiredOrArchived =
          engine.isAgentIntentionallyArchived(ref) ||
          Object.values(nextState.members).some(
            (m) => agentRefEquals(m.agentRef, ref) && m.state === "retired",
          );
        if (!alreadyRetiredOrArchived) {
          engine.markAgentIntentionallyArchived(ref);
          terminalArchiveCandidates.push(ref);
        }
      }
    }
    emittedVerdictEvents = events;
    const isEscalated =
      applied.value.escalated === true || quorumStatus === "escalated";
    const effectiveVerdict: ReviewVerdict["verdict"] =
      quorumStatus === "rejected"
        ? "reject"
        : quorumStatus === "needs_revision" || quorumStatus === "escalated"
          ? "needs_revision"
          : reviewVerdict.verdict;
    let aggregatedReviewerRoles: string[] | undefined;
    let aggregatedSummary: string | undefined;
    if (
      effectiveQuorum === 2 &&
      (quorumStatus === "needs_revision" ||
        quorumStatus === "escalated" ||
        quorumStatus === "rejected")
    ) {
      const roundDoneReviews = Object.values(nextState.tasks)
        .filter(
          (t) =>
            t.kind === "review" &&
            t.reviewedTaskId === reviewedTask.id &&
            t.status === "done" &&
            t.verdict !== null,
        )
        .sort((a, b) => a.id.localeCompare(b.id));
      const nonPassReviews = roundDoneReviews.filter(
        (t) => t.verdict!.verdict !== "pass",
      );
      const attributed =
        nonPassReviews.length > 0 ? nonPassReviews : roundDoneReviews;
      aggregatedReviewerRoles = [
        ...new Set(attributed.map((t) => t.verdict!.reviewerRole)),
      ];
      const summaryParts = attributed
        .map((t) => {
          const s = t.verdict!.summary.trim();
          if (s.length === 0) return "";
          return attributed.length > 1
            ? `[${t.id}/${t.verdict!.reviewerRole}] ${s}`
            : s;
        })
        .filter((s) => s.length > 0);
      if (summaryParts.length > 0) {
        aggregatedSummary = summaryParts.join("; ");
      }
    }
    const hasInFlightSiblingReview =
      quorumStatus === "pending" &&
      Object.values(nextState.tasks).some(
        (t) =>
          t.id !== input.taskId &&
          t.kind === "review" &&
          t.reviewedTaskId === reviewedTask.id &&
          (t.status === "pending" ||
            t.status === "todo" ||
            t.status === "doing" ||
            t.status === "waiting_dependency"),
      );
    const missingSiblingQuorum =
      quorumStatus === "pending" && !hasInFlightSiblingReview;
    const checkTerminal =
      !isQuorumPending && !isEscalated && effectiveVerdict === "pass";
    const blockedQueuedMergeEntries = mergeEnqueued
      ? nextState.mergeQueue.filter(
          (candidate) =>
            candidate.status === "queued" &&
            !isMergeQueueEntryReady(nextState, candidate),
        )
      : [];
    const mergeCanProgress = hasRunnableOrInFlightMerge(nextState);
    const hasOtherActiveWork = Object.values(nextState.tasks).some(
      (candidate) =>
        candidate.id !== input.taskId &&
        (candidate.status === "todo" || candidate.status === "doing"),
    );
    const wakeRequired = isQuorumPending
      ? missingSiblingQuorum
      : isEscalated
        ? true
        : mergeEnqueued
          ? !(
              effectiveVerdict === "pass" &&
              (mergeCanProgress || hasOtherActiveWork)
            )
          : true;
    const blockedMergeDiagnostic =
      wakeRequired &&
      mergeEnqueued &&
      !mergeCanProgress &&
      blockedQueuedMergeEntries.length > 0
        ? ` Blocked queued merge entries: ${blockedQueuedMergeEntries
            .map(
              (candidate) =>
                `${candidate.id}(task=${candidate.taskId}, mergeAfter=[${(candidate.mergeAfter ?? []).join(",")}])`,
            )
            .join(", ")}.`
        : "";
    verdictNotice = {
      message:
        formatReviewVerdictNotice(
          input.taskId,
          reviewedTask.id,
          reviewVerdict,
          {
            quorumStatus,
            effectiveQuorum,
            ...(missingSiblingQuorum ? { missingSibling: true } : {}),
            ...(applied.value.mergedFindings !== undefined
              ? { mergedFindings: applied.value.mergedFindings }
              : {}),
            ...(cancelledSiblingReviewIds.length > 0
              ? { cancelledSiblingReviewIds }
              : {}),
            verdictOverride: effectiveVerdict,
            escalated: isEscalated,
            ...(aggregatedReviewerRoles !== undefined
              ? { reviewerRoles: aggregatedReviewerRoles }
              : {}),
            ...(aggregatedSummary !== undefined
              ? { mergedSummary: aggregatedSummary }
              : {}),
          },
        ) + blockedMergeDiagnostic,
      dedupKey: `review.verdict:${input.taskId}:${reviewedTask.id}:${isEscalated && effectiveVerdict !== "reject" ? "escalated" : effectiveVerdict}`,
      checkTerminal,
      reviewedTaskId: reviewedTask.id,
      reviewerRole: role,
      wakeRequired,
    };
    result = success({
      accepted: true,
      taskId: input.taskId,
      reviewedTaskId: reviewedTask.id,
      verdict: reviewVerdict.verdict,
      verdictStartTreeHash: reviewVerdict.verdictStartTreeHash,
      reviewVerdict,
      reviewTask: nextState.tasks[input.taskId],
      quorumStatus,
      effectiveQuorum,
      ...(applied.value.trailingTimeoutAt !== undefined
        ? { trailingTimeoutAt: applied.value.trailingTimeoutAt }
        : {}),
      ...(cancelledSiblingReviewIds.length > 0
        ? { cancelledSiblingReviewIds }
        : {}),
      ...(applied.value.mergedFindings !== undefined
        ? { mergedFindings: applied.value.mergedFindings }
        : {}),
      spawnedRepairId: applied.value.spawnedRepairId,
      spawnedRereviewId: applied.value.spawnedRereviewId,
      ...(applied.value.spawnedRereviewIds !== undefined
        ? { spawnedRereviewIds: applied.value.spawnedRereviewIds }
        : {}),
      escalated: applied.value.escalated,
      mergeEnqueued,
    });
    });
    } finally {
      try {
        for (const ref of cancelledSiblingAgents) {
          try {
            await engine.deps.driver.abortAgent(ref);
          } catch {
            /* best-effort abort: handles both async rejections and synchronous throws */
          }
        }
      } finally {
        for (const attemptId of cancelledSiblingAttemptIds) {
          engine.releaseLeaseRole(attemptId);
        }
        for (const ref of terminalArchiveCandidates) {
          try {
            const agentState = await engine.deps.driver
              .getAgentState(ref)
              .catch(() => null);
            if (agentState === "closed") {
              continue;
            }
            await engine.deps.driver.archiveAgent(ref);
            engine.logger.info(
              "dispatch",
              "terminal_slice_archived",
              `Archived terminal agent "${ref.agentId}" after merge enqueue for "${terminalReviewedTaskId ?? "unknown"}"`,
              {
                runId: input.runId,
                taskId: terminalReviewedTaskId ?? undefined,
                agentId: ref.agentId,
              },
            );
          } catch (archiveErr) {
            engine.logger.warn(
              "dispatch",
              "terminal_slice_archive_failed",
              `Failed to archive terminal agent "${ref.agentId}" after merge enqueue for "${terminalReviewedTaskId ?? "unknown"}"`,
              {
                runId: input.runId,
                taskId: terminalReviewedTaskId ?? undefined,
                agentId: ref.agentId,
                details: {
                  error:
                    archiveErr instanceof Error
                      ? archiveErr.message
                      : String(archiveErr),
                },
              },
            );
          }
        }
      }
    }
  });
  if (reviewCleanupRepoRoot && result && !(result as ToolCallResult).isError) {
    try {
      await engine
        .worktreesFor(reviewCleanupRepoRoot)
        .removeDetachedReviewWorktree(input.runId, input.taskId);
    } catch {
      // Best-effort detached review worktree cleanup; never fail verdict submission.
    }
  }
  if (verdictNotice) {
    const notice: {
      message: string;
      dedupKey: string;
      checkTerminal: boolean;
      reviewedTaskId: string;
      reviewerRole: string;
      wakeRequired: boolean;
    } = verdictNotice;
    const noticeOpts = {
      kind: "review_verdict",
      taskId: notice.reviewedTaskId,
      attemptId: input.attemptId,
      fromRole: notice.reviewerRole,
      wakeRequired: notice.wakeRequired,
    };
    if (notice.checkTerminal) {
      await engine.notifyCaptainWithOptionalTerminal(
        input.runId,
        notice.message,
        notice.dedupKey,
        noticeOpts,
      );
    } else {
      await engine.notifyCaptain(
        input.runId,
        notice.message,
        notice.dedupKey,
        noticeOpts,
      );
    }
  }
  if (emittedVerdictEvents.length > 0) {
    await engine.dispatchEventNotices(
      input.runId,
      emittedVerdictEvents.filter((ev) => ev.type !== "review.verdict"),
    );
  }
  const resultAfterRun = result as ToolCallResult | null;
  if (resultAfterRun && resultAfterRun.isError) {
    const errorCode = (resultAfterRun.data as { code?: string } | undefined)
      ?.code;
    if (errorCode === "ERR_LEASE_REVOKED") {
      await notifyCaptainLeaseRevokedSubmit(
        engine,
        input.runId,
        input.taskId,
        input.attemptId,
        input.summary,
      );
    }
  }
  if (result && !(result as ToolCallResult).isError) {
    engine.requestAdvance(input.runId);
  }
  return (
    result ?? fail("ERR_INVALID_STATE", `Unable to submit verdict for "${input.taskId}"`)
  );
}

const MEMBER_ACTION_SIGNATURES: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = {
  member_task: {
    claim: '{ action:"claim", runId, taskId }',
    done: '{ action:"done", runId, taskId, attemptId, summary, assertions?, artifactPaths? }',
    release: '{ action:"release", runId, taskId, attemptId, reason }',
    show: '{ action:"show", runId, taskId }',
    propose_subtask: '{ action:"propose_subtask", runId, parentTaskId, attemptId, title, objective, rationale, suggestedRole?, inScope? }',
  },
  member_report: {
    default: '{ runId, kind:"blocker"|"question"|"conflict"|"progress"|"finding", text, refs?, attemptId? }',
  },
  member_note: {
    write: '{ action:"write", runId, key, title, body, expectedRevision? }',
    read: '{ action:"read", runId, key }',
    list: '{ action:"list", runId }',
  },
  member_plan: {
    submit: '{ action:"submit", runId, taskId, attemptId, planText }',
    status: '{ action:"status", runId, taskId }',
  },
  member_verdict: {
    default: '{ runId, taskId, attemptId, verdict:"pass"|"needs_revision"|"reject", summary, findings? }',
  },
  member_skill: {
    list: '{ action:"list", runId }',
    read: '{ action:"read", runId, id (or alias name), file? }',
  },
};

/**
 * Frozen path-redacted output contract for `member_skill(action="list")`.
 * Contains ONLY authorized skill summaries (`{ id, name, description, scope, files }`);
 * NEVER includes server-side `dirPath` or `skillFilePath`.
 */
export type MemberSkillListResult = {
  readonly runId: string;
  readonly role: string;
  readonly skills: PublicSkillSummary[];
};

/**
 * Frozen path-redacted output contract for `member_skill(action="read")`.
 * Contains ONLY `{ runId, role, id, name, scope, file, content, bytes, truncated }`;
 * NEVER includes server-side `dirPath` or `skillFilePath`.
 */
export type MemberSkillReadResult = ReadAuthorizedSkillFileResult & {
  readonly runId: string;
  readonly role: string;
};

/**
 * Zero-trust `member_skill` (list | read). Authorization is fail-closed:
 * - run must be active;
 * - caller must be a registered, non-retired member;
 * - caller must hold its own acceptable active lease whose task/attempt/epoch,
 *   role and agentRef binding all agree with the member and task records;
 * - allowed skills are the role allowlist narrowed by the active task's skills;
 *   when the active task cannot be resolved there is NO role-only fallback.
 * Every list entry is projected through `toPublicSkillSummary` and read
 * failures never disclose unauthorized skill names or host paths.
 */
async function handleSkill(
  engine: OrchestratorEngine,
  input: MemberSkillInput,
  callerRef: AgentRef,
): Promise<ToolCallResult> {
  const state = await engine.getRun(input.runId);
  if (!state) {
    return fail("ERR_NOT_FOUND", `Run "${input.runId}" not found`, {
      runId: input.runId,
    });
  }
  const inactive = requireActiveRun(state, `access skills for run "${input.runId}"`);
  if (inactive) return inactive;
  const resolved = resolveCallerOrFail(state, callerRef);
  if (!resolved.ok) return resolved.result;
  const { role, member } = resolved.caller;

  // member_skill accepts no caller-supplied attemptId: authorization derives
  // solely from the member's own active task/attempt binding and the matching
  // active lease record. Any gap fails closed.
  const activeTaskId = member.activeTaskId;
  const activeAttemptId = member.activeAttemptId;
  const memberStateAcceptable =
    member.state === "working" || member.state === "attention";
  if (
    activeTaskId === null ||
    activeAttemptId === null ||
    !memberStateAcceptable
  ) {
    return fail(
      "ERR_LEASE_REVOKED",
      `Caller role "${role}" does not hold an acceptable active lease in run "${state.runId}"`,
      { runId: state.runId, role },
    );
  }
  const activeTask = state.tasks[activeTaskId];
  if (!activeTask || activeTask.status !== "doing") {
    return fail(
      "ERR_LEASE_REVOKED",
      `Caller role "${role}" does not hold an active lease bound to a doing task in run "${state.runId}"`,
      { runId: state.runId, role },
    );
  }
  const leaseCheck = requireLease(state, activeTaskId, activeAttemptId, resolved.caller);
  if (!leaseCheck.ok) return failKernel(leaseCheck);
  const lease = leaseCheck.value;
  if (
    lease.attemptId !== activeAttemptId ||
    lease.taskId !== activeTaskId ||
    lease.role !== role ||
    !agentRefEquals(lease.agentRef, callerRef)
  ) {
    return fail(
      "ERR_PERMISSION_DENIED",
      `Active lease binding for caller role "${role}" is inconsistent in run "${state.runId}"`,
      { runId: state.runId, role },
    );
  }

  const maskEnabled = isRoleSkillMaskEnabled({
    role,
    topology: state.teamTopology,
  });
  const discovered =
    !maskEnabled || input.action === "list"
      ? await discoverSkills({ repoRoot: state.repoRoot }).catch(() => null)
      : null;
  if ((!maskEnabled || input.action === "list") && !discovered) {
    return fail(
      "ERR_PERMISSION_DENIED",
      "Skill access denied: unable to enumerate authorized skills.",
      { runId: input.runId, role },
    );
  }
  const roleAllowed = maskEnabled
    ? resolveRoleAllowedSkills({
        role,
        roleSkillMask: state.roleSkillMask,
        topology: state.teamTopology,
      })
    : discovered!.map((skill) => skill.id);
  const allowedSkills = intersectTaskSkills(roleAllowed, activeTask.skills);

  if (input.action === "list") {
    // Zero-trust listing: only skills explicitly authorized for this member's
    // role (and narrowed by the active task's skills subset) are returned, and
    // every entry is projected through `toPublicSkillSummary` (no dirPath /
    // skillFilePath / host filesystem paths).
    // Wildcard role/task allowlist (["*"]) lists every discovered skill;
    // an empty allowlist lists none; a concrete list narrows strictly to its ids.
    const wildcardAllowed = isWildcardSkillList(allowedSkills);
    const allowedSet = new Set(allowedSkills);
    const skills: PublicSkillSummary[] = discovered!
      .filter((skill) => wildcardAllowed || allowedSet.has(skill.id))
      .map((skill) => toPublicSkillSummary(skill))
      .sort((a, b) => a.id.localeCompare(b.id));
    const payload: MemberSkillListResult = {
      runId: input.runId,
      role,
      skills,
    };
    return success(payload);
  }

  const readRes = await readAuthorizedSkillFile({
    id: resolveMemberSkillReadId(input),
    file: input.file,
    allowedSkills,
    discoverOptions: { repoRoot: state.repoRoot },
    ...(discovered ? { discoveredSkills: discovered } : {}),
  });
  if (!readRes.ok) {
    if (readRes.error.code === "ERR_SKILL_MASKED") {
      // Never leak the unauthorized skill name/id or any host path at the
      // member tool boundary: cross-role reads are indistinguishable from
      // other authorization denials.
      return fail(
        "ERR_PERMISSION_DENIED",
        "Skill access denied: requested skill is not authorized for your role or active task.",
        { runId: input.runId, role },
      );
    }
    if (readRes.error.code === "ERR_PERMISSION_DENIED") {
      return fail(
        "ERR_PERMISSION_DENIED",
        "Skill access denied: requested file path is outside the authorized skill directory.",
        { runId: input.runId, role },
      );
    }
    return fail(readRes.error.code, readRes.error.message, readRes.error.details);
  }

  const payload: MemberSkillReadResult = {
    runId: input.runId,
    role,
    ...readRes.value,
  };
  return success({ ...payload });
}

function buildMemberSchemaViolation(
  name: string,
  rawInput: unknown,
  error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] },
): ToolCallResult {
  const issues = error.issues.map((issue) => ({
    path: issue.path.map(String).join("."),
    message: issue.message,
  }));
  const issueText = issues
    .map((issue) => (issue.path.length > 0 ? `${issue.path}: ${issue.message}` : issue.message))
    .join("; ");
  const issuePaths = [...new Set(issues.map((issue) => issue.path || "input"))];
  const table = MEMBER_ACTION_SIGNATURES[name] ?? {};
  const hasDefault = Object.prototype.hasOwnProperty.call(table, "default");
  const validActions = hasDefault ? [] : Object.keys(table);
  const rawAction =
    typeof rawInput === "object" && rawInput !== null && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>).action
      : undefined;
  const attemptedAction =
    typeof rawAction === "string" && rawAction.trim().length > 0
      ? rawAction.trim()
      : undefined;
  const matchedSignature =
    attemptedAction && Object.prototype.hasOwnProperty.call(table, attemptedAction)
      ? table[attemptedAction]!
      : hasDefault
        ? table.default!
        : undefined;
  const expectedSignature =
    matchedSignature ?? `action: ${validActions.map((a) => `"${a}"`).join(" | ")}`;
  const callLabel =
    attemptedAction && matchedSignature && !hasDefault
      ? `${name}(${attemptedAction})`
      : name;
  const hintPrefix = matchedSignature
    ? `Invalid input for ${callLabel}. Expected ${expectedSignature}. Issues: `
    : `Invalid input for ${name}: valid actions are ${validActions.join(" | ")}. Issues: `;
  const hintBudget = Math.max(0, 480 - hintPrefix.length);
  const boundedIssueText =
    issueText.length <= hintBudget
      ? issueText
      : hintBudget > 3
        ? `${issueText.slice(0, hintBudget - 3)}...`
        : "";
  const hint = boundedIssueText
    ? `${hintPrefix}${boundedIssueText}`
    : hintPrefix.replace(/\. Issues: $/, ".");
  const nextSteps = [
    `Fix field(s): ${issuePaths.join(", ") || "input"} (${issueText})`,
    matchedSignature
      ? expectedSignature
      : `Valid actions: ${validActions.join(" | ")}`,
    "Retry once with corrected arguments; do not resend the same payload unchanged.",
  ];
  return fail(
    "ERR_CONTRACT_VIOLATION",
    `Invalid input for "${callLabel}": ${issueText}. Expected: ${expectedSignature}`,
    {
      tool: name,
      ...(attemptedAction ? { action: attemptedAction } : {}),
      issues,
      ...(validActions.length > 0 ? { validActions } : {}),
      expectedSignature,
    },
    { hint, nextSteps },
  );
}

export async function routeMemberTool(
  engine: OrchestratorEngine,
  name: string,
  rawInput: unknown,
  callerRef: AgentRef,
): Promise<ToolCallResult> {
  const schema = MEMBER_TOOL_SCHEMAS[
    name as keyof typeof MEMBER_TOOL_SCHEMAS
  ];
  if (!schema) {
    return fail("ERR_PERMISSION_DENIED", `Tool "${name}" is not a member tool`);
  }
  const parsed = schema.safeParse(rawInput);
  if (!parsed.success) {
    return buildMemberSchemaViolation(name, rawInput, parsed.error);
  }
  let result: ToolCallResult;
  switch (name) {
    case "member_task":
      result = await handleTask(engine, parsed.data as MemberTaskInput, callerRef);
      break;
    case "member_report":
      result = await handleReport(engine, parsed.data as MemberReportInput, callerRef);
      break;
    case "member_note":
      result = await handleNote(engine, parsed.data as MemberNoteInput, callerRef);
      break;
    case "member_plan":
      result = await handlePlan(engine, parsed.data as MemberPlanInput, callerRef);
      break;
    case "member_verdict":
      result = await handleVerdict(engine, parsed.data as MemberVerdictInput, callerRef);
      break;
    case "member_skill":
      result = await handleSkill(engine, parsed.data as MemberSkillInput, callerRef);
      break;
    default:
      return fail("ERR_PERMISSION_DENIED", `Tool "${name}" is not a member tool`);
  }
  const inp = parsed.data as { runId?: string; action?: string; taskId?: string; attemptId?: string; kind?: string; key?: string; id?: string; name?: string; file?: string };
  if (result.isError) {
    const errorPayload = result.data as {
      code: string;
      message: string;
      details?: Record<string, unknown>;
      hint?: string;
      nextSteps?: string[];
    };
    const isParkedLeaseError =
      errorPayload.code === "ERR_INVALID_STATE" &&
      errorPayload.details?.leaseStatus === "waiting_dependency";
    if (!isParkedLeaseError) {
      let state: RunState | null = null;
      if (inp.runId) {
        state = (await engine.getRun(inp.runId).catch(() => null)) ?? null;
      }
      let role: string | undefined;
      if (state) {
        for (const [memberRole, member] of Object.entries(state.members)) {
          if (agentRefEquals(member.agentRef, callerRef)) {
            role = memberRole;
            break;
          }
        }
      }
      const remediationState =
        state !== null &&
        role !== undefined &&
        state.members[role]?.state !== "retired" &&
        errorPayload.code !== "ERR_LEASE_REVOKED"
          ? state
          : null;
      const callerInfo: RemediationCaller = {
        callerRef,
        role,
        attemptId: inp.attemptId,
        taskId: inp.taskId,
        runId: inp.runId,
      };
      const remediation = remediateMemberError(
        remediationState,
        name,
        inp.action ?? "",
        callerInfo,
        {
          code: errorPayload.code,
          message: errorPayload.message,
          details: errorPayload.details,
          hint: errorPayload.hint,
          nextSteps: errorPayload.nextSteps,
        },
      );
      result = applyRemediation(result, remediation) as ToolCallResult;
    }
  }
  engine.logger[result.isError ? "warn" : "debug"]("member-tool", name, `Member tool ${name}${inp.action ? `(${inp.action})` : ""} -> ${result.isError ? "error" : "ok"}`, {
    runId: inp.runId,
    taskId: inp.taskId,
    agentId: callerRef.agentId,
    details: { action: inp.action, kind: inp.kind, key: inp.key, isError: Boolean(result.isError) },
  });
  return result;
}
