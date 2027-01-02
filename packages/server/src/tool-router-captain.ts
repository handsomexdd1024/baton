import {
  MODE_POLICY_TABLE,
  addTasksToRun,
  amendTaskInRun,
  buildMemberSystemPrompt,
  buildRunTailInjection,
  computePiggybackBufferLimit,
  computeReadyTaskIds,
  confirmBriefAndKickoff,
  discoverSkills,
  enqueueMemberPendingDelivery,
  finalizeNonTerminalLeases,
  hasAnyVerifyCommands,
  hasIndependentReviewPass,
  isLiveLease,
  isRoleAllowedForReview,
  isRoleEnabledForRun,
  isRoleSkillMaskEnabled,
  isMergeableTaskKind,
  isWorkspaceWriterKind,
  loadVerifyConfig,
  negotiateCapabilities,
  normalizeSkillIds,
  parkActiveLease,
  promoteTaskToContract,
  recordCommLog,
  recordSharedNoteMeta,
  renewStalledLease,
  requestApproval,
  resolveAllowedReviewRoles,
  resolveApproval,
  resolveDefaultIsolation,
  resolveEffectiveReviewQuorum,
  resolveFinalReviewQuorum,
  resolveRoleAllowedSkills,
  resolveTaskVerifyCommands,
  resolveRoleFamily,
  resolveTeamRole,
  ROLE_UNRESOLVED_REASON,
  resumePausedRun,
  revokeActiveLease,
  submitRunBrief,
  summarizeTierPolicy,
  unparkLease,
  validateL3Phase2SmokeCommandsForRole,
} from "@baton/core";
import {
  CAPTAIN_TOOL_NAMES,
  CAPTAIN_TOOL_SCHEMAS,
  NOTE_INLINE_MAX_CHARS,
  SharedNoteKeySchema,
  TeamTopologySchema,
  agentRefEquals,
  buildErrorPayload,
  formatAgentRef,
  isTerminalRunStatus,
  isWildcardSkillList,
  type AgentRef,
  type AttemptLease,
  type BusyDeliveryBehavior,
  type MemberRecord,
  type MergeQueueEntry,
  type NewTaskInput,
  type OrchApproveInput,
  type OrchEvent,
  type OrchMergeInput,
  type OrchMessageInput,
  type OrchNoteInput,
  type OrchRunInput,
  type OrchStatusInput,
  type OrchTasksInput,
  type ReviewScope,
  type RunState,
  type TaskContract,
  type TaskIsolation,
  type TeamTopology,
  type TeamRole,
  type ToolCallResult,
  type WorkspaceTeamConfig,
} from "@baton/protocol";
import type { ZodType } from "zod";
import {
  formatRoleConcurrencyKey,
  pruneStalePauseOutboxNotices,
  type OrchestratorEngine,
} from "./engine.js";
import { executeDeliverWithGate } from "./merge-deliver.js";
import {
  computeFinalReviewTarget,
  inspectFinalReviewGate,
} from "./run-review.js";
import {
  buildMcpEndpointForLease,
  isSameHostAsCaptain,
  resolveDispatchRole,
} from "./engine-dispatch.js";
import type { RoleRouteEndpoint } from "@baton/core";
import {
  applyRemediation,
  remediateCaptainError,
} from "./error-remediation.js";

async function prepareFinalReviewTaskInputs(
  engine: OrchestratorEngine,
  state: RunState,
  tasks: readonly NewTaskInput[],
): Promise<
  | { ok: true; tasks: NewTaskInput[] }
  | { ok: false; error: ToolError }
> {
  const prepared: NewTaskInput[] = [];
  const batchScopeCounts = new Map<"run" | "delivery", number>();
  for (const task of tasks) {
    if (task.kind === "review") {
      const reviewScope: ReviewScope = task.reviewScope ?? "task";
      if (!isRoleAllowedForReview(state, task.role, reviewScope)) {
        const allowedRoles = resolveAllowedReviewRoles(state, reviewScope);
        return {
          ok: false,
          error: {
            code: "ERR_ROLE_NOT_ALLOWED_FOR_REVIEW",
            message: `Role "${task.role}" is not allowed to perform ${reviewScope} review for task "${task.title}"`,
            hint: "该角色不在当前门禁允许的审查角色列表中",
            details: {
              runId: state.runId,
              role: task.role,
              reviewScope,
              allowedRoles,
            },
          },
        };
      }
    }
    const scope = task.reviewScope;
    if (scope !== "run" && scope !== "delivery") {
      prepared.push(task);
      continue;
    }
    if (task.kind !== "review") {
      return {
        ok: false,
        error: {
          code: "ERR_CONTRACT_VIOLATION",
          message: `Final review task "${task.title}" must have kind="review"`,
          details: { reviewScope: scope },
        },
      };
    }
    if ((scope === "run" && state.mode !== "team") || (scope === "delivery" && state.mode !== "contract")) {
      return {
        ok: false,
        error: {
          code: "ERR_CONTRACT_VIOLATION",
          message: `${scope} review is only available in ${scope === "run" ? "team" : "contract"} mode and cannot be used in this run`,
          details: { runId: state.runId, mode: state.mode, reviewScope: scope },
        },
      };
    }
    const unfinished = Object.values(state.tasks).filter(
      (existing) =>
        existing.kind !== "review" && existing.kind !== "research" && existing.kind !== "architecture" &&
        existing.status !== "done" && existing.status !== "cancelled",
    );
    const pendingMerge = scope === "delivery" && state.mergeQueue.some(
      (entry) => ["queued", "merging", "conflict", "smoke_failed", "failed"].includes(entry.status),
    );
    if (unfinished.length > 0 || pendingMerge) {
      return {
        ok: false,
        error: {
          code: "ERR_INVALID_STATE",
          message: `Cannot create ${scope} final review before all implementation, verification and merge work settles`,
          details: {
            unfinishedTaskIds: unfinished.map((existing) => existing.id),
            pendingMerge,
          },
        },
      };
    }
    const quorum = resolveFinalReviewQuorum(state, scope);
    const maxConcurrentFinalReviews = Math.max(1, quorum);
    const activeFinalReviews = Object.values(state.tasks).filter(
      (existing) => existing.reviewScope === scope && existing.status !== "done" && existing.status !== "cancelled",
    ).length;
    const nextBatchCount = (batchScopeCounts.get(scope) ?? 0) + 1;
    if (activeFinalReviews + nextBatchCount > maxConcurrentFinalReviews) {
      return {
        ok: false,
        error: {
          code: "ERR_INVALID_STATE",
          message:
            maxConcurrentFinalReviews > 1
              ? `${activeFinalReviews} ${scope} final review(s) are already active (quorum=${quorum}); wait for verdicts instead of creating more than ${maxConcurrentFinalReviews}`
              : `A ${scope} final review is already active; wait for its verdict instead of duplicating it`,
          details: {
            reviewScope: scope,
            quorum,
            activeFinalReviews,
          },
        },
      };
    }
    batchScopeCounts.set(scope, nextBatchCount);
    try {
      const target = await computeFinalReviewTarget(engine.deps.verifier, state, scope);
      if (!target.head) {
        throw new Error(`No commit target is available for ${scope} final review`);
      }
      prepared.push({ ...task, reviewTargetHead: target.head });
    } catch (error) {
      return {
        ok: false,
        error: {
          code: "ERR_INVALID_STATE",
          message: errorMessage(error),
          details: { reviewScope: scope },
        },
      };
    }
  }
  return { ok: true, tasks: prepared };
}

type ToolError = {
  code: string;
  message: string;
  details?: Record<string, unknown>;
  hint?: unknown;
  nextSteps?: unknown;
};
type MutationOutcome = {
  error?: ToolError;
  state?: RunState;
  events?: OrchEvent[];
  data?: Record<string, unknown>;
  advance?: boolean;
  suppressEventNoticeTypes?: ReadonlySet<OrchEvent["type"]>;
};
const CAPTAIN_NAMES = new Set<string>(CAPTAIN_TOOL_NAMES);
const SCHEMAS = CAPTAIN_TOOL_SCHEMAS as unknown as Record<string, ZodType>;
const TERMINAL_TASK = new Set(["done", "cancelled"]);

function failResult(error: ToolError): ToolCallResult {
  const payload = buildErrorPayload({
    code: error.code,
    message: error.message,
    details: error.details,
    hint: error.hint,
    nextSteps: error.nextSteps,
  });
  return { isError: true, text: JSON.stringify(payload), data: payload };
}

function successResult(data: Record<string, unknown>): ToolCallResult {
  const payload = { ok: true as const, ...data };
  return { text: JSON.stringify(payload), data: payload };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Zero-trust hard validation for task-level `skills` shared by
 * orch_tasks(add|create|amend|reassign):
 * - `skills === undefined`: legal, inherits role allowlist;
 * - `skills.length === 0` (explicit `[]`): legal, explicit zero-skill clear;
 * - `skills.length > 0`: every requested id MUST be discovered from the
 *   standard 3-domain / 5-tier skill roots (`ERR_UNKNOWN_SKILL` otherwise),
 *   then (when team skill masking is enabled and the target role allowlist is
 *   not wildcard `["*"]`) every requested id MUST be within the target role's
 *   frozen allowlist (`ERR_SKILL_NOT_ALLOWED` otherwise).
 * Never silently intersects or drops requested skills.
 */
async function validateTaskSkillsForRole(
  state: RunState,
  role: string,
  skills: readonly string[] | undefined,
  extraDetails?: Record<string, unknown>,
): Promise<ToolError | null> {
  if (skills === undefined || skills.length === 0) return null;
  const requested = normalizeSkillIds(skills);
  if (requested.length === 0) return null;
  const roleFamily = resolveRoleFamily(role, state.teamTopology);
  const allowedSkills = resolveRoleAllowedSkills({
    role,
    roleSkillMask: state.roleSkillMask,
    topology: state.teamTopology,
  });
  const detailsBase: Record<string, unknown> = {
    runId: state.runId,
    role,
    roleFamily,
    taskId: null,
    ...(extraDetails ?? {}),
  };
  let knownSkillIds: string[];
  try {
    const discovered = await discoverSkills({ repoRoot: state.repoRoot });
    knownSkillIds = discovered.map((skill) => skill.id).sort();
  } catch (error) {
    return {
      code: "ERR_INVALID_STATE",
      message: `Failed to discover available skills while validating task skills for role "${role}": ${errorMessage(error)}`,
      details: { ...detailsBase },
      hint: "Skill discovery failed; task skills cannot be verified without the discovered skill index.",
      nextSteps: [
        "Check that the repository skill roots are readable and retry.",
        "Do not retry the same task skills unchanged without resolving the discovery failure.",
      ],
    };
  }
  const knownSet = new Set(knownSkillIds);
  const unknownSkills = requested.filter((id) => !knownSet.has(id));
  if (unknownSkills.length > 0) {
    return {
      code: "ERR_UNKNOWN_SKILL",
      message: `Task skills reference unknown skill id(s): ${unknownSkills.join(", ")} (role "${role}")`,
      details: {
        ...detailsBase,
        taskId: (extraDetails?.taskId as string | undefined) ?? null,
        unknownSkills,
        allowedSkills,
      },
      hint:
        `Skill id(s) [${unknownSkills.join(", ")}] were not discovered under repo (.baton/skills, .agents/skills), global (<configDir>/skills), or bundled skills; ` +
        `ids are canonical skill directory names (case-sensitive), and "*" is not a valid task skill id. Discovered ids: ${knownSkillIds.length === 0 ? "(none)" : knownSkillIds.join(", ")}.`,
      nextSteps: [
        `Replace the unknown id(s) [${unknownSkills.join(", ")}] with discovered ids (${knownSkillIds.length === 0 ? "none discovered; create a skill directory with SKILL.md first" : knownSkillIds.join(", ")}).`,
        "Omit task skills (undefined) to inherit the role allowlist, or pass [] to explicitly clear to 0 skills.",
        "Do not retry the same unknown skill ids unchanged.",
      ],
    };
  }
  if (
    isRoleSkillMaskEnabled({
      role,
      topology: state.teamTopology,
    }) &&
    !isWildcardSkillList(allowedSkills)
  ) {
    const allowedSet = new Set(allowedSkills);
    const disallowedSkills = requested.filter((id) => !allowedSet.has(id));
    if (disallowedSkills.length > 0) {
      const allowedHint =
        allowedSkills.length === 0
          ? `Role "${role}" (roleFamily "${roleFamily}") has 0 skills mounted; no skills are allowed.`
          : `Allowed skills for role "${role}" (roleFamily "${roleFamily}"): ${allowedSkills.join(", ")}.`;
      return {
        code: "ERR_SKILL_NOT_ALLOWED",
        message: `Role "${role}" is not authorized to use skill(s): ${disallowedSkills.join(", ")}`,
        details: {
          ...detailsBase,
          taskId: (extraDetails?.taskId as string | undefined) ?? null,
          role,
          disallowedSkills,
          // Compatibility alias: some callers/tests read `unauthorizedSkills`.
          unauthorizedSkills: disallowedSkills,
          allowedSkills,
        },
        hint: allowedHint,
        nextSteps: [
          "Call orch_status(runId) to inspect the run's frozen roleSkillMask.",
          allowedSkills.length === 0
            ? "Omit skills on this task or create a run that mounts skills for this role (this role has 0 skills mounted)."
            : `Retry with skills drawn only from the role's allowed list: ${allowedSkills.join(", ")}.`,
          "Do not retry the same unauthorized skill list unchanged.",
        ],
      };
    }
  }
  return null;
}

function schemaIssues(error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.map((part) => String(part)).join(".");
    return path.length > 0 ? `${path}: ${issue.message}` : issue.message;
  });
}

type OrchEventBody = OrchEvent extends infer E
  ? E extends { seq: number; runId: string; at: number }
    ? Omit<E, "seq" | "runId" | "at">
    : never
  : never;

function appendEvent(
  state: RunState,
  now: number,
  body: OrchEventBody,
): { state: RunState; event: OrchEvent } {
  const seq = state.eventSeq + 1;
  const event: OrchEvent = { seq, runId: state.runId, at: now, ...body };
  return { state: { ...state, eventSeq: seq, updatedAt: now }, event };
}

async function getAuthorized(
  engine: OrchestratorEngine,
  runId: string,
  callerRef: AgentRef,
): Promise<{ state?: RunState; failure?: ToolCallResult }> {
  const state = await engine.getRun(runId);
  if (!state) {
    return { failure: failResult({ code: "ERR_NOT_FOUND", message: `Run "${runId}" not found`, details: { runId } }) };
  }
  if (!agentRefEquals(state.captainRef, callerRef)) {
    return { failure: failResult({ code: "ERR_PERMISSION_DENIED", message: `Caller is not captain of run "${runId}"`, details: { runId } }) };
  }
  return { state };
}

async function mutate(
  engine: OrchestratorEngine,
  runId: string,
  callerRef: AgentRef,
  fn: (state: RunState, now: number) => MutationOutcome | Promise<MutationOutcome>,
): Promise<ToolCallResult> {
  let result: ToolCallResult = failResult({ code: "ERR_NOT_FOUND", message: `Run "${runId}" not found` });
  let advance = false;
  await engine.deps.store.withRunLock(runId, async () => {
    const state = await engine.deps.store.loadSnapshot(runId);
    if (!state) return;
    if (!agentRefEquals(state.captainRef, callerRef)) {
      result = failResult({ code: "ERR_PERMISSION_DENIED", message: `Caller is not captain of run "${runId}"` });
      return;
    }
    const outcome = await fn(state, engine.now());
    if (outcome.error) {
      result = failResult(outcome.error);
      return;
    }
    if (outcome.state) {
      await engine.persistAndEmit(
        outcome.state,
        outcome.events ?? [],
        outcome.suppressEventNoticeTypes
          ? { suppressEventNoticeTypes: outcome.suppressEventNoticeTypes }
          : undefined,
      );
    }
    advance = outcome.advance === true;
    result = successResult(outcome.data ?? {});
  });
  if (!result.isError && advance) await engine.advanceRun(runId);
  return result;
}

function summarizeRun(state: RunState): Record<string, unknown> {
  const tasks = Object.values(state.tasks).filter((task) => isRoleEnabledForRun(state, task.role));
  const done = tasks.filter((t) => t.status === "done").length;
  const allowedTaskIds = new Set(tasks.map((task) => task.id));
  const leases = Object.values(state.leases).filter((lease) => allowedTaskIds.has(lease.taskId));
  const stalledTaskIds = [
    ...new Set(
      leases
        .filter((l) => l.status === "stalled" && isLiveLease(state, l))
        .map((l) => l.taskId),
    ),
  ];
  const parkedTaskIds = [
    ...new Set(
      leases
        .filter((l) => l.status === "waiting_dependency" && isLiveLease(state, l))
        .map((l) => l.taskId),
    ),
  ];
  const offlineTaskIds = [
    ...new Set(
      leases
        .filter((l) => l.status === "host_offline" && isLiveLease(state, l))
        .map((l) => l.taskId),
    ),
  ];
  const escalatedTaskIds = tasks.filter((t) => t.status === "escalated").map((t) => t.id);
  const activeMembers = Object.values(state.members).filter(
    (m) => isRoleEnabledForRun(state, m.role) && (m.state === "working" || m.state === "attention"),
  ).length;
  const byStatus: Record<string, number> = {};
  for (const entry of state.mergeQueue) byStatus[entry.status] = (byStatus[entry.status] ?? 0) + 1;
  return {
    runId: state.runId,
    teamName: state.teamName,
    displayName: state.displayName ?? state.teamName,
    customDisplayName: state.customDisplayName ?? false,
    status: state.status,
    mode: state.mode,
    modeLocked: state.modeLocked,
    enabledRoles: [...state.enabledRoles],
    ...(state.roleSkillMask !== undefined
      ? { roleSkillMask: { ...state.roleSkillMask } }
      : {}),
    gate: state.gate,
    mergeStrategy: state.mergeStrategy,
    tierPolicy: summarizeTierPolicy(state.mode),
    summary: `${done}/${tasks.length} tasks done; ${activeMembers} active member(s); ${parkedTaskIds.length} parked; ${stalledTaskIds.length} stalled; ${escalatedTaskIds.length} escalated`,
    readyTaskIds: computeReadyTaskIds(state),
    parkedTaskIds,
    stalledTaskIds,
    offlineTaskIds,
    escalatedTaskIds,
    activeMembers,
    mergeQueueSummary: { total: state.mergeQueue.length, byStatus },
  };
}

async function handleStatus(engine: OrchestratorEngine, input: OrchStatusInput, callerRef: AgentRef): Promise<ToolCallResult> {
  if (!input.runId) {
    const runs = (await engine.listRuns()).filter((run) => agentRefEquals(run.captainRef, callerRef));
    return successResult({ runCount: runs.length, runs: runs.map((run) => summarizeRun(run)) });
  }
  const loaded = await getAuthorized(engine, input.runId, callerRef);
  if (loaded.failure || !loaded.state) return loaded.failure ?? failResult({ code: "ERR_NOT_FOUND", message: "Run not found" });
  const state = loaded.state;
  const data = summarizeRun(state);
  if (input.includeTasks) {
    data.tasks = Object.values(state.tasks).map((t) => ({
      id: t.id, title: t.title, status: t.status, role: t.role, grade: t.grade,
      kind: t.kind, difficulty: t.difficulty, leaseEpoch: t.leaseEpoch,
      activeAttemptId: t.activeAttemptId, contractRevision: t.contractRevision,
    }));
  }
  if (input.includeMembers) {
    data.members = Object.values(state.members).map((m) => ({
      role: m.role, state: m.state, agentRef: m.agentRef,
      provider: m.provider, model: m.model, reasoningEffort: m.reasoningEffort,
      activeTaskId: m.activeTaskId, activeAttemptId: m.activeAttemptId,
    }));
  }
  if (input.includeMergeQueue) data.mergeQueue = state.mergeQueue;
  const pendingItems = state.captainOutbox.filter((item) => item.status === "pending");
  const wakeRequiredCount = pendingItems.filter((item) => item.wakeRequired).length;
  const piggybackCount = pendingItems.length - wakeRequiredCount;
  data.captainWakePaused = state.captainWakePaused;
  data.commSeq = state.commSeq;
  data.pendingOutboxCount = {
    total: pendingItems.length,
    wakeRequiredCount,
    piggybackCount,
    piggybackBufferLimit: computePiggybackBufferLimit(state, engine.captainOutbox.policy),
  };
  data.sharedNotes = Object.values(state.sharedNotes);
  return successResult(data);
}

async function handleRun(engine: OrchestratorEngine, input: OrchRunInput, callerRef: AgentRef, suppressSelfEcho = false): Promise<ToolCallResult> {
  switch (input.action) {
    case "create": {
      let wsConfig: WorkspaceTeamConfig | null = null;
      if (engine.deps.resolveWorkspaceTeam) {
        try {
          wsConfig = (await engine.deps.resolveWorkspaceTeam(callerRef.workspaceId)) ?? null;
        } catch {
          wsConfig = null;
        }
      }
      const matchedWsTopology =
        wsConfig && (!input.teamName || input.teamName === wsConfig.topology.name)
          ? wsConfig.topology
          : undefined;
      const current = await engine.createRun({
        repoRoot: input.repoRoot ?? process.cwd(),
        baseBranch: input.baseBranch,
        teamName: matchedWsTopology ? matchedWsTopology.name : input.teamName,
        ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
        ...(matchedWsTopology ? { teamTopology: matchedWsTopology } : {}),
        mode: input.mode,
        gate: input.gate,
        mergeStrategy: input.mergeStrategy,
        language: input.language,
        captainRef: callerRef,
        ...(input.budget !== undefined ? { budget: input.budget } : {}),
        ...(input.runOverlay !== undefined ? { runOverlay: input.runOverlay } : {}),
        ...(input.reviewPolicy !== undefined ? { reviewPolicy: input.reviewPolicy } : {}),
        integrationSmokeCommands: input.integrationSmokeCommands,
        enabledRoles: input.enabledRoles,
        ...(input.roleSkillMask !== undefined
          ? { roleSkillMask: input.roleSkillMask }
          : {}),
        ...(input.workspaceRoleSkills !== undefined
          ? { workspaceRoleSkills: input.workspaceRoleSkills }
          : {}),
        testAuthorExempt: input.testAuthorExempt,
      });
      let runTailProtocol: string | undefined;
      try {
        const rawTopology = await engine.resolveRunTopology(current);
        if (rawTopology) {
          const parsedTopology = TeamTopologySchema.safeParse(rawTopology);
          const topology = parsedTopology.success ? parsedTopology.data : rawTopology;
          runTailProtocol = buildRunTailInjection(current, topology);
        }
      } catch {
        // Topology may be loaded lazily later; keep create resilient.
      }
      return successResult({
        runId: current.runId, status: current.status, mode: current.mode, gate: current.gate,
        mergeStrategy: current.mergeStrategy, teamName: current.teamName,
        displayName: current.displayName ?? current.teamName,
        customDisplayName: current.customDisplayName ?? false,
        integrationBranch: current.integrationBranch, budget: current.budget,
        tierPolicy: summarizeTierPolicy(current.mode),
        ...(current.runOverlay !== undefined ? { runOverlay: current.runOverlay } : {}),
        ...(runTailProtocol !== undefined ? { runTailProtocol } : {}),
      });
    }
    case "brief":
      return await mutate(engine, input.runId, callerRef, (state, now) => {
        const res = submitRunBrief(
          state,
          {
            title: input.title, goal: input.goal, acceptance: input.acceptance,
            estimatedRoles: input.estimatedRoles ?? [], risks: input.risks ?? [],
          },
          now,
          input.displayName !== undefined ? { displayName: input.displayName } : undefined,
        );
        if (!res.ok) return { error: res.error };
        return {
          state: res.value.state,
          events: res.value.events,
          advance: res.value.state.status === "active",
          data: {
            runId: state.runId,
            status: res.value.state.status,
            displayName: res.value.state.displayName ?? res.value.state.teamName,
            customDisplayName: res.value.state.customDisplayName ?? false,
            brief: res.value.state.brief,
          },
        };
      });
    case "kickoff": {
      const loaded = await getAuthorized(engine, input.runId, callerRef);
      if (loaded.failure || !loaded.state) return loaded.failure ?? failResult({ code: "ERR_NOT_FOUND", message: "Run not found" });
      const since = loaded.state.brief?.submittedAt ?? 0;
      let messages: { text: string; at: number }[] = [];
      try {
        messages = await engine.deps.driver.readRecentUserMessages(loaded.state.captainRef, since);
      } catch {
        messages = [];
      }
      return await mutate(engine, input.runId, callerRef, (state, now) => {
        const res = confirmBriefAndKickoff(state, {
          ...(input.userConfirmation !== undefined ? { userConfirmation: input.userConfirmation } : {}),
          recentUserMessages: messages,
        }, now);
        if (!res.ok) return { error: res.error };
        return { state: res.value.state, events: res.value.events, advance: true, data: { runId: state.runId, status: res.value.state.status, brief: res.value.state.brief } };
      });
    }
    case "pause": {
      const loaded = await getAuthorized(engine, input.runId, callerRef);
      if (loaded.failure || !loaded.state) return loaded.failure ?? failResult({ code: "ERR_NOT_FOUND", message: "Run not found" });
      const reason = input.reason ?? "captain_pause";
      const paused = await engine.pauseRun(input.runId, reason, {
        notifyCaptain: !suppressSelfEcho,
      });
      if (!paused.ok) {
        return failResult({
          code: paused.code ?? "ERR_INVALID_STATE",
          message: paused.message ?? `Cannot pause run "${input.runId}"`,
          ...(paused.state ? { details: { status: paused.state.status } } : {}),
        });
      }
      return successResult({
        runId: input.runId,
        status: "paused",
        reason,
        interruptedLeases: paused.interruptedLeaseIds.length,
        resetTaskIds: paused.resetTaskIds,
        abortedRoles: paused.abortedRoles,
      });
    }
    case "set_integration_smoke_commands":
      return await mutate(engine, input.runId, callerRef, (state, now) => {
        if (state.status !== "active" && state.status !== "paused") {
          return {
            error: {
              code: "ERR_INVALID_STATE",
              message: `Cannot set integrationSmokeCommands while run "${state.runId}" is "${state.status}"; only active or paused runs accept this action`,
              details: { runId: state.runId, status: state.status },
            },
          };
        }
        const seen = new Set<string>();
        const commands: string[] = [];
        for (const raw of input.integrationSmokeCommands) {
          const trimmed = raw.trim();
          if (trimmed.length === 0 || seen.has(trimmed)) continue;
          seen.add(trimmed);
          commands.push(trimmed);
        }
        if (commands.length === 0) {
          return {
            error: {
              code: "ERR_CONTRACT_VIOLATION",
              message:
                "integrationSmokeCommands must contain at least one non-empty command",
              details: { runId: state.runId },
            },
          };
        }
        return {
          state: {
            ...state,
            integrationSmokeCommands: commands,
            updatedAt: now,
          },
          events: [],
          data: {
            runId: state.runId,
            integrationSmokeCommands: commands,
            previousIntegrationSmokeCommands: state.integrationSmokeCommands,
          },
        };
      });
    case "resume":
      return await mutate(engine, input.runId, callerRef, (state, now) => {
        const res = resumePausedRun(state, engine.bootId, now);
        if (!res.ok) return { error: res.error };
        const pruned = pruneStalePauseOutboxNotices(res.value.state, now);
        return {
          state: pruned.state,
          events: res.value.events,
          advance: true,
          data: { runId: state.runId, status: pruned.state.status },
        };
      });
    case "resume_wake": {
      const loaded = await getAuthorized(engine, input.runId, callerRef);
      if (loaded.failure || !loaded.state) return loaded.failure ?? failResult({ code: "ERR_NOT_FOUND", message: "Run not found" });
      const resumed = await engine.resumeCaptainWake(input.runId, input.reason);
      if (!resumed.ok) {
        return failResult({ code: "ERR_NOT_FOUND", message: `Run "${input.runId}" not found` });
      }
      return successResult({
        runId: input.runId,
        captainWakePaused: resumed.state?.captainWakePaused ?? false,
        flushed: resumed.flushed,
      });
    }
    case "complete": {
      const loaded = await getAuthorized(engine, input.runId, callerRef);
      if (loaded.failure || !loaded.state) {
        return loaded.failure ?? failResult({ code: "ERR_NOT_FOUND", message: "Run not found" });
      }
      const completed = await engine.completeRun(input.runId, {
        reason: input.reason ?? "captain_complete",
      });
      if (!completed.ok) {
        return failResult({
          code: completed.code ?? "ERR_REVIEW_GATE_PENDING",
          message: completed.message ?? `Cannot complete run "${input.runId}"`,
          ...(completed.hint !== undefined ? { hint: completed.hint } : {}),
          ...(completed.nextSteps !== undefined ? { nextSteps: completed.nextSteps } : {}),
          ...(completed.details !== undefined ? { details: completed.details } : {}),
        });
      }
      return successResult({
        runId: input.runId,
        status: completed.state?.status ?? "closed",
        reason: input.reason ?? "captain_complete",
        revokedLeases: completed.revokedLeases ?? 0,
        pendingOutboxCount: completed.pendingOutboxCount ?? 0,
      });
    }
    case "close": {
      const loaded = await getAuthorized(engine, input.runId, callerRef);
      if (loaded.failure || !loaded.state) {
        return loaded.failure ?? failResult({ code: "ERR_NOT_FOUND", message: "Run not found" });
      }
      if (isTerminalRunStatus(loaded.state.status)) {
        return failResult({
          code: "ERR_INVALID_STATE",
          message: `Run "${loaded.state.runId}" is already closed`,
        });
      }
      if (input.confirmDisband !== true) {
        return failResult({
          code: "ERR_RISK_GATE_REQUIRED",
          message: `Refusing to close run "${loaded.state.runId}" without confirmDisband: true. Keep the run active and reuse team members by default; only disband when the user explicitly requests disbanding or rebuilding the team.`,
          details: {
            action: "close",
            requiresUserDisbandConfirmation: true,
          },
        });
      }
      if (loaded.state.mode === "team") {
        const blocker = await (async () => {
          try {
            const target = await computeFinalReviewTarget(engine.deps.verifier, loaded.state!, "run");
            return inspectFinalReviewGate({
              state: loaded.state!,
              scope: "run",
              targetHead: target.head,
              targetTreeHash: target.treeHash,
            });
          } catch (error) {
            return {
              code: "ERR_REVIEW_GATE_PENDING" as const,
              message: errorMessage(error),
              details: { runId: loaded.state!.runId, reason: "run_review_target_unavailable" },
            };
          }
        })();
        if (blocker) {
          return failResult(blocker);
        }
      }
      const toArchive = new Map<string, AgentRef>();
      let revokedLeaseIds: string[] = [];
      let pendingOutboxCount = 0;
      const res = await mutate(engine, input.runId, callerRef, async (state, now) => {
        toArchive.clear();
        revokedLeaseIds = [];
        if (isTerminalRunStatus(state.status)) return { error: { code: "ERR_INVALID_STATE", message: `Run "${state.runId}" is already closed` } };
        const reason = input.reason ?? "captain_close";
        const finalized = finalizeNonTerminalLeases(
          state,
          { reason: `run_closed:${reason}`, target: "revoked", retireMembers: true },
          now,
        );
        for (const leaseId of finalized.leaseIds) {
          revokedLeaseIds.push(leaseId);
          const lease = state.leases[leaseId];
          if (lease) toArchive.set(formatAgentRef(lease.agentRef), lease.agentRef);
        }
        for (const member of Object.values(state.members)) {
          if (member.state !== "retired") {
            toArchive.set(formatAgentRef(member.agentRef), member.agentRef);
          }
        }
        pendingOutboxCount = state.captainOutbox.filter((item) => item.status === "pending").length;
        const evt = appendEvent(finalized.state, now, { type: "run.state_changed", from: state.status, to: "closed", reason });
        const events = [...finalized.events, evt.event];
        return {
          state: { ...evt.state, status: "closed", closeReason: reason },
          events,
          data: {
            runId: state.runId,
            status: "closed",
            reason,
            revokedLeases: finalized.leaseIds.length,
            pendingOutboxCount,
          },
        };
      });
      if (!res.isError) {
        for (const leaseId of revokedLeaseIds) {
          engine.releaseLeaseRole(leaseId);
        }
        engine.leaseRegistry.revokeRun(
          input.runId,
          `run_closed:${input.reason ?? "captain_close"}`,
          engine.now(),
        );
        engine.captainOutbox.cancelTimer(input.runId);
        for (const ref of toArchive.values()) {
          engine.leaseRegistry.revokeByAgent(
            ref,
            `run_closed:${input.reason ?? "captain_close"}`,
            engine.now(),
          );
          await engine.deps.driver.abortAgent(ref).catch(() => undefined);
          await engine.deps.driver.archiveAgent(ref).catch(() => undefined);
        }
      }
      return res;
    }
    case "set_merge_strategy":
      return await mutate(engine, input.runId, callerRef, (state, now) => {
        if (isTerminalRunStatus(state.status)) {
          return { error: { code: "ERR_INVALID_STATE", message: `Cannot change merge strategy of closed run "${state.runId}"` } };
        }
        if (state.mergeStrategy === input.mergeStrategy) {
          return { state, data: { runId: state.runId, from: state.mergeStrategy, to: state.mergeStrategy } };
        }
        const evt = appendEvent(state, now, {
          type: "run.merge_strategy_changed",
          from: state.mergeStrategy,
          to: input.mergeStrategy,
        });
        const pending = new Set(["queued", "conflict", "smoke_failed", "failed"]);
        const mergeQueue = evt.state.mergeQueue.map((entry) =>
          pending.has(entry.status)
            ? { ...entry, strategy: input.mergeStrategy, updatedAt: now }
            : entry,
        );
        return {
          state: { ...evt.state, mergeStrategy: input.mergeStrategy, mergeQueue },
          events: [evt.event],
          data: { runId: state.runId, from: state.mergeStrategy, to: input.mergeStrategy },
        };
      });
  }
}

async function handleTasks(
  engine: OrchestratorEngine,
  input: OrchTasksInput,
  callerRef: AgentRef,
  opts?: { verifyCommandsProvided?: boolean[] },
): Promise<ToolCallResult> {
  if (input.action === "list") {
    const loaded = await getAuthorized(engine, input.runId, callerRef);
    if (loaded.failure || !loaded.state) return loaded.failure ?? failResult({ code: "ERR_NOT_FOUND", message: "Run not found" });
    const tasks = Object.values(loaded.state.tasks).filter((t) =>
      isRoleEnabledForRun(loaded.state!, t.role) &&
      (input.status === undefined || t.status === input.status) &&
      (input.role === undefined || t.role === input.role));
    return successResult({ runId: input.runId, tasks, count: tasks.length });
  }
  if (input.action === "detail") {
    const loaded = await getAuthorized(engine, input.runId, callerRef);
    if (loaded.failure || !loaded.state) return loaded.failure ?? failResult({ code: "ERR_NOT_FOUND", message: "Run not found" });
    const state = loaded.state;
    const task = state.tasks[input.taskId];
    if (!task || !isRoleEnabledForRun(state, task.role)) {
      return failResult({ code: "ERR_NOT_FOUND", message: `Task "${input.taskId}" not found in this launch role mask` });
    }
    const attempts = Object.values(state.leases)
      .filter((l) => l.taskId === input.taskId)
      .sort((a, b) => a.leaseEpoch - b.leaseEpoch);
    const activeLease = task.activeAttemptId ? state.leases[task.activeAttemptId] ?? null : null;
    const commLog = (await engine.deps.store.readCommLog(input.runId)).filter(
      (entry) => entry.taskId === input.taskId,
    );
    return successResult({
      runId: input.runId,
      taskId: input.taskId,
      task,
      activeLease,
      commLog,
      count: commLog.length,
      attempts: input.includeDiffLogs
        ? attempts
        : attempts.map((l) => ({
            attemptId: l.attemptId,
            leaseEpoch: l.leaseEpoch,
            status: l.status,
            branchName: l.branchName,
            worktreePath: l.worktreePath,
          })),
      evidence: task.evidence,
      mergeEntries: state.mergeQueue.filter((e) => e.taskId === input.taskId),
    });
  }
  if (input.action === "add" || input.action === "create") {
    const loaded = await getAuthorized(engine, input.runId, callerRef);
    if (loaded.failure || !loaded.state) {
      return (
        loaded.failure ??
        failResult({
          code: "ERR_NOT_FOUND",
          message: `Run "${input.runId}" not found`,
          details: { runId: input.runId },
        })
      );
    }
    const pre = loaded.state;
    if (isTerminalRunStatus(pre.status)) {
      return failResult({
        code: "ERR_INVALID_STATE",
        message: `Run "${pre.runId}" is closed; cannot accept add action`,
        details: { runId: pre.runId, status: pre.status },
      });
    }
    for (const candidate of input.tasks as NewTaskInput[]) {
      const violation = await validateTaskSkillsForRole(pre, candidate.role, candidate.skills, {
        taskTitle: candidate.title,
        ...(candidate.id !== undefined ? { taskId: candidate.id } : {}),
      });
      if (violation) return failResult(violation);
    }
    const addCtx = undefined;
    const loadedVerify = await loadVerifyConfig(pre.repoRoot);
    const hasAvailableVerify = hasAnyVerifyCommands(loadedVerify.config);
    const invalidVerifyWarning =
      loadedVerify.source === "invalid"
        ? `Verify config is invalid and was ignored during task verification resolution: ${loadedVerify.errors.join("; ")}`
        : null;
    const resolveVerifyForTasks = (
      mode: RunState["mode"],
      rawTasks: NewTaskInput[],
    ):
      | { ok: true; tasks: NewTaskInput[]; warnings: string[] }
      | { ok: false; error: ToolError } => {
      const resolvedTasks: NewTaskInput[] = [];
      const verifyWarnings: string[] = [];
      if (invalidVerifyWarning) verifyWarnings.push(invalidVerifyWarning);
      for (let i = 0; i < rawTasks.length; i += 1) {
        const t = rawTasks[i]!;
        const effectiveIso =
          t.isolation ??
          resolveDefaultIsolation(mode, t.kind, undefined, false, undefined, undefined);
        const vRes = resolveTaskVerifyCommands({
          mode,
          task: {
            kind: t.kind,
            inScope: t.inScope,
            isolation: effectiveIso,
            verifyCommands: t.verifyCommands,
            title: t.title,
          },
          verifyCommandsProvided: opts?.verifyCommandsProvided?.[i],
          verifyConfig: loadedVerify.config,
          hasAvailableVerifyCommands: hasAvailableVerify,
        });
        if (!vRes.ok) {
          return {
            ok: false,
            error: {
              code: vRes.errorCode ?? "ERR_CONTRACT_VIOLATION",
              message: vRes.errorMessage ?? `Task "${t.title}" requires non-empty verifyCommands`,
              details: {
                mode,
                kind: t.kind,
                taskTitle: t.title,
                ...(t.id ? { taskId: t.id } : {}),
              },
            },
          };
        }
        verifyWarnings.push(...vRes.warnings);
        resolvedTasks.push({ ...t, verifyCommands: vRes.verifyCommands });
      }
      return { ok: true, tasks: resolvedTasks, warnings: verifyWarnings };
    };
    let ensuredBranch = false;
    if (MODE_POLICY_TABLE[pre.mode].allowWorktree) {
      const preVerify = resolveVerifyForTasks(pre.mode, input.tasks as NewTaskInput[]);
      if (preVerify.ok) {
        const preRes = addTasksToRun(pre, preVerify.tasks, engine.now(), addCtx);
        if (preRes.ok) {
          const preNeedsBranch = preRes.value.addedIds.some(
            (id) => preRes.value.state.tasks[id]?.isolation === "worktree",
          );
          if (preNeedsBranch) {
            try {
              await engine
                .worktreesFor(pre.repoRoot)
                .ensureIntegrationBranch(pre.runId, pre.baseBranch);
              ensuredBranch = true;
            } catch (error) {
              return failResult({
                code: "ERR_INVALID_STATE",
                message: `Failed to initialize integration branch "${pre.integrationBranch}" for worktree task(s): ${errorMessage(error)}`,
                details: {
                  runId: pre.runId,
                  baseBranch: pre.baseBranch,
                  integrationBranch: pre.integrationBranch,
                },
              });
            }
          }
        }
      }
    }
    let branchTarget: { repoRoot: string; runId: string; baseBranch: string; integrationBranch: string; addedIds: string[] } | null = null;
    const addRes = await mutate(engine, input.runId, callerRef, async (state, now) => {
      for (const candidate of input.tasks as NewTaskInput[]) {
        const violation = await validateTaskSkillsForRole(state, candidate.role, candidate.skills, {
          taskTitle: candidate.title,
          ...(candidate.id !== undefined ? { taskId: candidate.id } : {}),
        });
        if (violation) return { error: violation };
      }
      const prepared = await prepareFinalReviewTaskInputs(engine, state, input.tasks as NewTaskInput[]);
      if (!prepared.ok) return { error: prepared.error };
      const verified = resolveVerifyForTasks(state.mode, prepared.tasks);
      if (!verified.ok) return { error: verified.error };
      const res = addTasksToRun(state, verified.tasks, now, addCtx);
      if (!res.ok) return { error: res.error };
      const needsIntegrationBranch =
        MODE_POLICY_TABLE[res.value.state.mode].allowWorktree &&
        res.value.addedIds.some((id) => res.value.state.tasks[id]?.isolation === "worktree");
      if (needsIntegrationBranch && !ensuredBranch) {
        branchTarget = {
          repoRoot: res.value.state.repoRoot,
          runId: res.value.state.runId,
          baseBranch: res.value.state.baseBranch,
          integrationBranch: res.value.state.integrationBranch,
          addedIds: res.value.addedIds,
        };
      }
      return {
        state: res.value.state,
        events: res.value.events,
        advance: false,
        data: {
          runId: state.runId,
          addedIds: res.value.addedIds,
          warnings: [...verified.warnings, ...res.value.warnings],
        },
      };
    });
    if (!addRes.isError) {
      if (branchTarget) {
        const target = branchTarget as { repoRoot: string; runId: string; baseBranch: string; integrationBranch: string; addedIds: string[] };
        try {
          await engine
            .worktreesFor(target.repoRoot)
            .ensureIntegrationBranch(target.runId, target.baseBranch);
        } catch (error) {
          return failResult({
            code: "ERR_INVALID_STATE",
            message: `Tasks [${target.addedIds.join(", ")}] added, but failed to initialize integration branch "${target.integrationBranch}": ${errorMessage(error)}`,
            details: {
              runId: target.runId,
              addedIds: target.addedIds,
              baseBranch: target.baseBranch,
              integrationBranch: target.integrationBranch,
            },
          });
        }
      }
      await engine.advanceRun(input.runId);
    }
    return addRes;
  }
  if (input.action === "amend") {
    const preLoaded = await getAuthorized(engine, input.runId, callerRef);
    const loadedVerify = preLoaded.state
      ? await loadVerifyConfig(preLoaded.state.repoRoot)
      : null;
    const amendCtx = loadedVerify
      ? {
          verifyConfig: loadedVerify.config,
          hasAvailableVerifyCommands: hasAnyVerifyCommands(loadedVerify.config),
        }
      : undefined;
    let revokedAgentRef: AgentRef | null = null;
    let revokedAttemptId: string | undefined;
    let amendedTaskId: string | undefined;
    let shouldAdvance = false;
    const res = await engine.runWithAbortBarrier(input.runId, async () => {
      const mutRes = await mutate(engine, input.runId, callerRef, async (state, now) => {
        revokedAgentRef = null;
        revokedAttemptId = undefined;
        amendedTaskId = undefined;
        shouldAdvance = false;
        const { action: _ignored, ...patch } = input;
        const existingTask = state.tasks[input.taskId];
        const effectiveAmendRole = patch.role ?? existingTask?.role;
        const effectiveAmendSkills =
          patch.skills !== undefined ? patch.skills : existingTask?.skills;
        if (
          effectiveAmendRole !== undefined &&
          (patch.skills !== undefined || patch.role !== undefined) &&
          effectiveAmendSkills !== undefined &&
          effectiveAmendSkills.length > 0
        ) {
          const violation = await validateTaskSkillsForRole(
            state,
            effectiveAmendRole,
            effectiveAmendSkills,
            { taskId: input.taskId },
          );
          if (violation) return { error: violation };
        }
        const amended = amendTaskInRun(state, patch, now, amendCtx);
        if (!amended.ok) return { error: amended.error };
        let next = amended.value.state;
        const events = [...amended.value.events];
        if (amended.value.requiresRevoke) {
          const attemptId = amended.value.task.activeAttemptId;
          const prevLease = attemptId ? next.leases[attemptId] : undefined;
          const revoked = revokeActiveLease(next, amended.value.task.id, "contract_amended", now);
          if (revoked.ok) {
            next = revoked.value.state;
            events.push(...revoked.value.events);
            if (attemptId) {
              revokedAttemptId = attemptId;
              if (prevLease) revokedAgentRef = prevLease.agentRef;
            }
          }
        }
        amendedTaskId = amended.value.task.id;
        shouldAdvance = true;
        return {
          state: next,
          events,
          advance: false,
          data: {
            runId: state.runId,
            task: next.tasks[amended.value.task.id] ?? amended.value.task,
            requiresRevoke: amended.value.requiresRevoke,
            revokedAttemptId: revokedAttemptId ?? null,
          },
        };
      });
      if (!mutRes.isError) {
        if (amendedTaskId) {
        }
        const agentRefToAbort = revokedAgentRef;
        const attemptIdToRelease = revokedAttemptId;
        if (agentRefToAbort || attemptIdToRelease) {
          try {
            if (agentRefToAbort) {
              await engine.deps.driver.abortAgent(agentRefToAbort);
            }
          } catch {
            /* best-effort abort: handles both async rejections and synchronous throws */
          } finally {
            if (attemptIdToRelease) {
              engine.releaseLeaseRole(attemptIdToRelease);
              engine.leaseRegistry.unbindByAttempt(
                input.runId,
                attemptIdToRelease,
                { now: engine.now() },
              );
            }
          }
        }
      }
      return mutRes;
    });
    if (!res.isError && shouldAdvance) {
      await engine.advanceRun(input.runId);
    }
    return res;
  }
  if (input.action === "promote") {
    const loaded = await getAuthorized(engine, input.runId, callerRef);
    if (loaded.failure || !loaded.state) {
      return (
        loaded.failure ??
        failResult({
          code: "ERR_NOT_FOUND",
          message: `Run "${input.runId}" not found`,
          details: { runId: input.runId },
        })
      );
    }
    const pre = loaded.state;
    let ensuredBranch = false;
    if (MODE_POLICY_TABLE[pre.mode].allowWorktree) {
      const preRes = promoteTaskToContract(pre, {
        runId: pre.runId, taskId: input.taskId, inScope: input.inScope, acceptance: input.acceptance,
        verifyCommands: input.verifyCommands,
        ...(input.outOfScope !== undefined ? { outOfScope: input.outOfScope } : {}),
        ...(input.isolation !== undefined ? { isolation: input.isolation } : {}),
      }, engine.now());
      if (preRes.ok && preRes.value.task.isolation === "worktree") {
        try {
          await engine
            .worktreesFor(pre.repoRoot)
            .ensureIntegrationBranch(pre.runId, pre.baseBranch);
          ensuredBranch = true;
        } catch (error) {
          return failResult({
            code: "ERR_INVALID_STATE",
            message: `Failed to initialize integration branch "${pre.integrationBranch}" before promoting task "${input.taskId}" to worktree: ${errorMessage(error)}`,
            details: {
              runId: pre.runId,
              taskId: input.taskId,
              baseBranch: pre.baseBranch,
              integrationBranch: pre.integrationBranch,
            },
          });
        }
      }
    }
    let branchTarget: { repoRoot: string; runId: string; baseBranch: string; integrationBranch: string; taskId: string } | null = null;
    const promRes = await mutate(engine, input.runId, callerRef, (state, now) => {
      const res = promoteTaskToContract(state, {
        runId: state.runId, taskId: input.taskId, inScope: input.inScope, acceptance: input.acceptance,
        verifyCommands: input.verifyCommands,
        ...(input.outOfScope !== undefined ? { outOfScope: input.outOfScope } : {}),
        ...(input.isolation !== undefined ? { isolation: input.isolation } : {}),
      }, now);
      if (!res.ok) return { error: res.error };
      if (
        !ensuredBranch &&
        res.value.task.isolation === "worktree" &&
        MODE_POLICY_TABLE[res.value.state.mode].allowWorktree
      ) {
        branchTarget = {
          repoRoot: res.value.state.repoRoot,
          runId: res.value.state.runId,
          baseBranch: res.value.state.baseBranch,
          integrationBranch: res.value.state.integrationBranch,
          taskId: res.value.task.id,
        };
      }
      return { state: res.value.state, events: res.value.events, advance: false, data: { runId: state.runId, task: res.value.task } };
    });
    if (!promRes.isError) {
      if (branchTarget) {
        const target = branchTarget as { repoRoot: string; runId: string; baseBranch: string; integrationBranch: string; taskId: string };
        try {
          await engine
            .worktreesFor(target.repoRoot)
            .ensureIntegrationBranch(target.runId, target.baseBranch);
        } catch (error) {
          return failResult({
            code: "ERR_INVALID_STATE",
            message: `Task "${target.taskId}" promoted, but failed to initialize integration branch "${target.integrationBranch}": ${errorMessage(error)}`,
            details: {
              runId: target.runId,
              taskId: target.taskId,
              baseBranch: target.baseBranch,
              integrationBranch: target.integrationBranch,
            },
          });
        }
      }
      await engine.advanceRun(input.runId);
    }
    return promRes;
  }
  if (input.action === "park") {
    let parkedLease: { agentRef: AgentRef; attemptId: string } | null = null;
    const parkRes = await mutate(engine, input.runId, callerRef, (state, now) => {
      const parked = parkActiveLease(
        state,
        input.taskId,
        {
          reason: input.reason,
          ...(input.waitingForTaskIds !== undefined
            ? { waitingForTaskIds: input.waitingForTaskIds }
            : {}),
        },
        now,
      );
      if (!parked.ok) return { error: parked.error };
      parkedLease = {
        agentRef: parked.value.lease.agentRef,
        attemptId: parked.value.lease.attemptId,
      };
      return {
        state: parked.value.state,
        events: parked.value.events,
        advance: false,
        data: {
          runId: state.runId,
          taskId: input.taskId,
          attemptId: parked.value.lease.attemptId,
          leaseEpoch: parked.value.lease.leaseEpoch,
          status: parked.value.lease.status,
          taskStatus: parked.value.task.status,
          role: parked.value.lease.role,
          reason: input.reason,
          waitingForTaskIds: parked.value.waitingForTaskIds,
          task: parked.value.task,
          lease: parked.value.lease,
        },
      };
    });
    if (!parkRes.isError && parkedLease) {
      const pl = parkedLease as { agentRef: AgentRef; attemptId: string };
      engine.leaseRegistry.setLeaseStatus(
        pl.agentRef,
        pl.attemptId,
        "waiting_dependency",
      );
    }
    return parkRes;
  }
  if (input.action === "unpark") {
    let notifyTarget: {
      role: string;
      taskId: string;
      attemptId: string;
      leaseEpoch: number;
      agentRef: AgentRef;
      reason?: string;
    } | null = null;
    const trimmedReason = input.reason?.trim();
    const unparkRes = await mutate(engine, input.runId, callerRef, (state, now) => {
      const resumed = unparkLease(state, input.taskId, trimmedReason, now);
      if (!resumed.ok) return { error: resumed.error };
      notifyTarget = {
        role: resumed.value.lease.role,
        taskId: resumed.value.lease.taskId,
        attemptId: resumed.value.lease.attemptId,
        leaseEpoch: resumed.value.lease.leaseEpoch,
        agentRef: resumed.value.lease.agentRef,
        ...(trimmedReason ? { reason: trimmedReason } : {}),
      };
      return {
        state: resumed.value.state,
        events: resumed.value.events,
        advance: false,
        data: {
          runId: state.runId,
          taskId: input.taskId,
          attemptId: resumed.value.lease.attemptId,
          leaseEpoch: resumed.value.lease.leaseEpoch,
          status: resumed.value.lease.status,
          taskStatus: resumed.value.task.status,
          role: resumed.value.lease.role,
          lastActivityAt: resumed.value.lease.lastActivityAt,
          remindersSent: resumed.value.lease.remindersSent,
          ...(trimmedReason ? { reason: trimmedReason } : {}),
          task: resumed.value.task,
          lease: resumed.value.lease,
        },
      };
    });
    if (!unparkRes.isError && notifyTarget) {
      const target = notifyTarget as {
        role: string;
        taskId: string;
        attemptId: string;
        leaseEpoch: number;
        agentRef: AgentRef;
        reason?: string;
      };
      engine.leaseRegistry.setLeaseStatus(
        target.agentRef,
        target.attemptId,
        "active",
      );
      const noteText =
        `[lease_resumed] Task "${target.taskId}" has been unparked and is active again. ` +
        `Resume work in-place with your original attemptId="${target.attemptId}" and leaseEpoch=${target.leaseEpoch}.` +
        (target.reason ? ` Reason: ${target.reason}` : "");
      const delivery = await deliverCaptainToMember(engine, {
        runId: input.runId,
        callerRef,
        targetRole: target.role,
        kind: "nudge",
        text: noteText,
        taskId: target.taskId,
        busyBehavior: "steer",
      });
      const baseData = (unparkRes.data ?? {}) as Record<string, unknown>;
      return successResult({
        ...baseData,
        notified: delivery.outcome?.delivered ?? false,
        queuedForRetry: delivery.outcome?.queuedForRetry ?? false,
        ...(delivery.error
          ? {
              deliveryError: delivery.error,
              notificationError: delivery.error.message,
            }
          : {}),
        ...(delivery.outcome?.errorMessage !== undefined
          ? { notificationError: delivery.outcome.errorMessage }
          : {}),
        ...(delivery.outcome?.commSeq !== undefined
          ? { commSeq: delivery.outcome.commSeq }
          : {}),
        ...(delivery.outcome?.deliveryId !== undefined
          ? { deliveryId: delivery.outcome.deliveryId }
          : {}),
      });
    }
    return unparkRes;
  }
  if (input.action === "renew_lease") {
    const preLoaded = await getAuthorized(engine, input.runId, callerRef);
    if (preLoaded.failure || !preLoaded.state) {
      return (
        preLoaded.failure ??
        failResult({ code: "ERR_NOT_FOUND", message: "Run not found" })
      );
    }
    const topology = await engine.resolveRunTopology(preLoaded.state);
    if (!topology) {
      return failResult({
        code: "ERR_NOT_FOUND",
        message: `${ROLE_UNRESOLVED_REASON}: cannot renew lease for task "${input.taskId}" because this run has no frozen flat team topology; create a new run`,
        details: { runId: input.runId, taskId: input.taskId },
      });
    }
    const trimmedReason = input.reason?.trim();
    let notifyTarget: {
      role: string;
      agentRef: AgentRef;
      taskId: string;
      attemptId: string;
      leaseEpoch: number;
      worktreePath: string | null;
      branchName: string | null;
      baseCommit: string | null;
      priorAttemptId: string;
      priorLeaseStatus: AttemptLease["status"];
      provider?: string;
      model?: string;
    } | null = null;
    let acquiredConcurrencyKey: string | null = null;
    const renewRes = await mutate(
      engine,
      input.runId,
      callerRef,
      (state, now) => {
        const renewed = renewStalledLease(
          state,
          input.taskId,
          trimmedReason && trimmedReason.length > 0 ? trimmedReason : undefined,
          now,
        );
        if (!renewed.ok) return { error: renewed.error };
        const newLease = renewed.value.lease;
        const roleSpec = resolveTeamRole(topology, newLease.role);
        const roleFamily = resolveRoleFamily(newLease.role, topology);
        const maxConcurrency = roleSpec?.maxConcurrency ?? 1;
        const concurrencyKey = formatRoleConcurrencyKey(state.runId, roleFamily);
        if (!engine.concurrency.acquire(concurrencyKey, maxConcurrency)) {
          return {
            error: {
              code: "ERR_CONCURRENCY_LIMIT",
              message: `Concurrency limit reached for role "${newLease.role}" (max=${maxConcurrency}) while renewing lease for task "${input.taskId}"`,
              details: {
                runId: state.runId,
                taskId: input.taskId,
                role: newLease.role,
                roleFamily,
                maxConcurrency,
              },
            },
          };
        }
        acquiredConcurrencyKey = concurrencyKey;
        const member = renewed.value.state.members[newLease.role];
        notifyTarget = {
          role: newLease.role,
          agentRef: newLease.agentRef,
          taskId: input.taskId,
          attemptId: newLease.attemptId,
          leaseEpoch: newLease.leaseEpoch,
          worktreePath: newLease.worktreePath,
          branchName: newLease.branchName,
          baseCommit: newLease.baseCommit,
          priorAttemptId: renewed.value.priorLease.attemptId,
          priorLeaseStatus: renewed.value.priorLease.status,
          ...(member?.provider !== undefined ? { provider: member.provider } : {}),
          ...(member?.model !== undefined ? { model: member.model } : {}),
        };
        return {
          state: renewed.value.state,
          events: renewed.value.events,
          advance: false,
          data: {
            runId: state.runId,
            taskId: input.taskId,
            attemptId: newLease.attemptId,
            leaseEpoch: newLease.leaseEpoch,
            status: newLease.status,
            taskStatus: renewed.value.task.status,
            role: newLease.role,
            worktreePath: newLease.worktreePath,
            branchName: newLease.branchName,
            baseCommit: newLease.baseCommit,
            priorAttemptId: renewed.value.priorLease.attemptId,
            priorLeaseStatus: renewed.value.priorLease.status,
            ...(trimmedReason && trimmedReason.length > 0
              ? { reason: trimmedReason }
              : {}),
            leaseRenewed: true,
            task: renewed.value.task,
            lease: newLease,
          },
        };
      },
    );
    if (renewRes.isError) {
      if (acquiredConcurrencyKey !== null) {
        engine.concurrency.release(acquiredConcurrencyKey);
      }
      return renewRes;
    }
    const target = notifyTarget as unknown as {
      role: string;
      agentRef: AgentRef;
      taskId: string;
      attemptId: string;
      leaseEpoch: number;
      worktreePath: string | null;
      branchName: string | null;
      baseCommit: string | null;
      priorAttemptId: string;
      priorLeaseStatus: AttemptLease["status"];
      provider?: string;
      model?: string;
    };
    engine.registerLeaseRole(target.attemptId, acquiredConcurrencyKey!);
    const dynamicSession = engine.leaseRegistry.getSessionByAgent(
      target.agentRef,
    );
    if (dynamicSession && !dynamicSession.revoked) {
      engine.leaseRegistry.bindLease(
        target.agentRef,
        {
          attemptId: target.attemptId,
          taskId: target.taskId,
          leaseEpoch: target.leaseEpoch,
          status: "active",
        },
        {
          agentRef: target.agentRef,
          cwd: target.worktreePath,
          ...(target.provider !== undefined
            ? { provider: target.provider }
            : {}),
          ...(target.model !== undefined ? { model: target.model } : {}),
          lastTaskId: target.taskId,
          idleSince: null,
        },
      );
    }
    const noteText =
      `[lease_renewed] Task "${target.taskId}" lease renewed in place after prior attempt "${target.priorAttemptId}" (${target.priorLeaseStatus}). ` +
      `Your new active attemptId="${target.attemptId}" has leaseEpoch=${target.leaseEpoch}; ` +
      `worktreePath=${target.worktreePath ?? "none"}, branchName=${target.branchName ?? "none"}, baseCommit=${target.baseCommit ?? "unknown"} are preserved. ` +
      `Keep your existing edits, verify them, then submit member_task(action="done") with the NEW attemptId "${target.attemptId}" (the old attemptId is no longer active).`;
    let notified = false;
    let notificationError: string | undefined;
    try {
      notified = await engine.deps.driver.sendMessage(
        target.agentRef,
        noteText,
        {
          queueIfBusy: true,
          busyBehavior: "steer",
          sourceAgentId: callerRef.agentId,
        },
      );
    } catch (error) {
      notificationError = errorMessage(error);
    }
    const baseData = (renewRes.data ?? {}) as Record<string, unknown>;
    return successResult({
      ...baseData,
      notified,
      ...(notificationError !== undefined ? { notificationError } : {}),
    });
  }
  const action = input.action;
  if (action === "reassign") {
    const preLoaded = await getAuthorized(engine, input.runId, callerRef);
    if (preLoaded.failure || !preLoaded.state) {
      return preLoaded.failure ?? failResult({ code: "ERR_NOT_FOUND", message: "Run not found" });
    }
    const topology = await engine.resolveRunTopology(preLoaded.state);
    if (!topology) {
      return failResult({
        code: "ERR_NOT_FOUND",
        message: `${ROLE_UNRESOLVED_REASON}: cannot reassign task "${input.taskId}" to "${input.targetRole}" because this run has no frozen flat team topology; create a new run`,
        details: { runId: input.runId, taskId: input.taskId, targetRole: input.targetRole },
      });
    }
    if (!isRoleEnabledForRun(preLoaded.state, input.targetRole)) {
      return failResult({
        code: "ERR_PERMISSION_DENIED",
        message: `Role "${input.targetRole}" is not enabled in this launch-locked run (${preLoaded.state.mode})`,
        details: {
          runId: input.runId,
          taskId: input.taskId,
          targetRole: input.targetRole,
          mode: preLoaded.state.mode,
          enabledRoles: [...preLoaded.state.enabledRoles],
        },
      });
    }
    const resolvedTarget = resolveDispatchRole(preLoaded.state, input.targetRole, topology);
    if (!resolvedTarget.ok) return failResult(resolvedTarget.error);
    const reassignedTask = preLoaded.state.tasks[input.taskId];
    if (reassignedTask && reassignedTask.kind === "review") {
      const reviewScope: ReviewScope = reassignedTask.reviewScope ?? "task";
      if (!isRoleAllowedForReview(preLoaded.state, input.targetRole, reviewScope)) {
        const allowedRoles = resolveAllowedReviewRoles(preLoaded.state, reviewScope);
        return failResult({
          code: "ERR_ROLE_NOT_ALLOWED_FOR_REVIEW",
          message: `Cannot reassign review task "${input.taskId}" to role "${input.targetRole}": role is not in allowedRoles for ${reviewScope} review`,
          hint: "该角色不在当前门禁允许的审查角色列表中",
          details: {
            runId: input.runId,
            taskId: input.taskId,
            targetRole: input.targetRole,
            reviewScope,
            allowedRoles,
          },
        });
      }
    }
    if (
      reassignedTask &&
      resolvedTarget.value.role.permissions !== "write" &&
      isWorkspaceWriterKind(reassignedTask.kind)
    ) {
      return failResult({
        code: "ERR_PERMISSION_DENIED",
        message: `Role "${input.targetRole}" is read-only and cannot be reassigned write task "${input.taskId}" (${reassignedTask.kind}); read-only roles never bypass file write policy.`,
        details: {
          runId: input.runId,
          taskId: input.taskId,
          targetRole: input.targetRole,
          taskKind: reassignedTask.kind,
          permissions: resolvedTarget.value.role.permissions,
        },
      });
    }
    if (reassignedTask) {
      const l3Check = validateL3Phase2SmokeCommandsForRole(
        preLoaded.state,
        reassignedTask,
        input.targetRole,
      );
      if (!l3Check.ok) return failResult(l3Check.error);
      // Reassigning a task that carries non-empty `task.skills` MUST hard-validate
      // those skills against the NEW target role: never silently intersect or drop.
      if (reassignedTask.skills !== undefined && reassignedTask.skills.length > 0) {
        const violation = await validateTaskSkillsForRole(
          preLoaded.state,
          input.targetRole,
          reassignedTask.skills,
          { taskId: input.taskId },
        );
        if (violation) return failResult(violation);
      }
    }
  }
  let revokedAgentRef: AgentRef | null = null;
  let revokedAttemptId: string | null = null;
  let revokedAt: number | null = null;
  let shouldAdvance = false;
  let cancelReviewCleanup: { repoRoot: string; taskId: string } | null = null;
  const res = await engine.runWithAbortBarrier(input.runId, async () => {
    const mutRes = await mutate(engine, input.runId, callerRef, async (state, now) => {
      revokedAgentRef = null;
      revokedAttemptId = null;
      revokedAt = null;
      shouldAdvance = false;
      cancelReviewCleanup = null;
      const task = state.tasks[input.taskId];
      if (!task) return { error: { code: "ERR_NOT_FOUND", message: `Task "${input.taskId}" not found` } };
      if (action === "cancel" && (task.status === "done" || task.status === "cancelled")) {
        return { error: { code: "ERR_INVALID_STATE", message: `Cannot cancel task in status "${task.status}"`, details: { status: task.status } } };
      }
      if (action === "reassign" && TERMINAL_TASK.has(task.status)) {
        return { error: { code: "ERR_INVALID_STATE", message: `Cannot reassign task in status "${task.status}"`, details: { status: task.status } } };
      }
      if (action === "reassign" && task.kind === "review") {
        const reviewScope: ReviewScope = task.reviewScope ?? "task";
        if (!isRoleAllowedForReview(state, input.targetRole, reviewScope)) {
          return {
            error: {
              code: "ERR_ROLE_NOT_ALLOWED_FOR_REVIEW",
              message: `Cannot reassign review task "${input.taskId}" to role "${input.targetRole}": role is not in allowedRoles for ${reviewScope} review`,
              hint: "该角色不在当前门禁允许的审查角色列表中",
              details: {
                runId: state.runId,
                taskId: input.taskId,
                targetRole: input.targetRole,
                reviewScope,
                allowedRoles: resolveAllowedReviewRoles(state, reviewScope),
              },
            },
          };
        }
      }
      if (action === "reassign") {
        const l3Check = validateL3Phase2SmokeCommandsForRole(
          state,
          task,
          input.targetRole,
        );
        if (!l3Check.ok) return { error: l3Check.error };
        const skillViolation = await validateTaskSkillsForRole(
          state,
          input.targetRole,
          task.skills,
          { taskId: input.taskId },
        );
        if (skillViolation) return { error: skillViolation };
      }
      let next = state;
      const events: OrchEvent[] = [];
      const attemptId = task.activeAttemptId;
      if (attemptId) {
        const prevLease = next.leases[attemptId];
        const revoked = revokeActiveLease(next, input.taskId, action === "cancel" ? `cancelled:${input.reason}` : `reassigned:${input.reason}`, now);
        if (revoked.ok) {
          next = revoked.value.state;
          events.push(...revoked.value.events);
          revokedAttemptId = attemptId;
          revokedAt = now;
          if (prevLease) revokedAgentRef = prevLease.agentRef;
        }
      }
      const current = next.tasks[input.taskId] ?? task;
      let updated: TaskContract;
      if (action === "cancel") {
        updated = { ...current, status: "cancelled", updatedAt: now };
      } else {
        const depsDone = current.after.every((depId) => next.tasks[depId]?.status === "done");
        const status =
          current.status === "escalated" ||
          current.status === "doing" ||
          current.status === "waiting_dependency" ||
          current.status === "failed" ||
          current.status === "pending"
            ? (depsDone ? "todo" : "pending")
            : current.status;
        // Hard validation above guarantees every non-empty `current.skills`
        // entry exists and is allowed for the new target role; preserve it
        // verbatim (never intersect it down to 0 or silently drop skills).
        updated = {
          ...current,
          role: input.targetRole,
          status,
          ...(current.skills !== undefined ? { skills: current.skills } : {}),
          contractRevision: current.contractRevision + 1,
          updatedAt: now,
        };
      }
      const evt = appendEvent(next, now, { type: "task.amended", taskId: updated.id, contractRevision: updated.contractRevision });
      events.push(evt.event);
      next = { ...evt.state, tasks: { ...evt.state.tasks, [updated.id]: updated } };
      shouldAdvance = true;
      if (action === "cancel" && task.kind === "review") {
        cancelReviewCleanup = { repoRoot: state.repoRoot, taskId: task.id };
      }
      return {
        state: next, events, advance: false,
        data: action === "cancel"
          ? { runId: state.runId, taskId: input.taskId, task: updated, status: "cancelled", reason: input.reason }
          : {
              runId: state.runId,
              taskId: input.taskId,
              task: updated,
              fromRole: task.role,
              targetRole: input.targetRole,
              reason: input.reason,
            },
      };
    });
    if (!mutRes.isError) {
      const agentRefToAbort = revokedAgentRef;
      const attemptIdToRelease = revokedAttemptId;
        if (agentRefToAbort || attemptIdToRelease) {
          try {
            if (agentRefToAbort) {
              await engine.deps.driver.abortAgent(agentRefToAbort);
              if (action === "reassign") {
                const reassignReason = `reassigned:${input.reason}`;
                engine.markAgentIntentionallyArchived(agentRefToAbort);
                engine.leaseRegistry.revokeByAgent(
                  agentRefToAbort,
                  reassignReason,
                  engine.now(),
                );
                await engine.deps.driver.archiveAgent(agentRefToAbort).catch(() => undefined);
              }
            }
          } catch {
            /* best-effort abort: handles both async rejections and synchronous throws */
          } finally {
            if (attemptIdToRelease) {
              engine.releaseLeaseRole(attemptIdToRelease);
              engine.leaseRegistry.unbindByAttempt(input.runId, attemptIdToRelease, {
                now: revokedAt ?? engine.now(),
                ...(action === "reassign" && input.reason !== undefined
                  ? { idleSince: engine.now() }
                  : {}),
              });
            }
          }
      }
    }
    return mutRes;
  });
  const pendingReviewCleanup = cancelReviewCleanup as {
    repoRoot: string;
    taskId: string;
  } | null;
  if (!res.isError && pendingReviewCleanup) {
    try {
      await engine
        .worktreesFor(pendingReviewCleanup.repoRoot)
        .removeDetachedReviewWorktree(
          input.runId,
          pendingReviewCleanup.taskId,
        );
    } catch {
      // Best-effort detached review worktree cleanup on review task cancel.
    }
  }
  if (!res.isError && shouldAdvance) {
    await engine.advanceRun(input.runId);
  }
  return res;
}

async function appendResolvedNoteRefs(
  engine: OrchestratorEngine,
  runId: string,
  state: RunState,
  text: string,
  refs: readonly string[] | undefined,
): Promise<{ finalText: string; resolvedKeys: string[]; inlined: boolean }> {
  if (!refs || refs.length === 0) {
    return { finalText: text, resolvedKeys: [], inlined: false };
  }
  const resolved: Array<{ key: string; title: string; revision: number; body: string }> = [];
  let totalChars = 0;
  for (const rawRef of refs) {
    if (!rawRef.startsWith("note:")) continue;
    const key = rawRef.slice("note:".length).trim();
    const parsedKey = SharedNoteKeySchema.safeParse(key);
    if (!parsedKey.success) continue;
    const meta = state.sharedNotes[parsedKey.data];
    if (!meta) continue;
    const body = await engine.deps.store.readSharedNote(runId, parsedKey.data);
    if (body === null) continue;
    totalChars += body.length;
    resolved.push({ key: meta.key, title: meta.title, revision: meta.revision, body });
  }
  if (resolved.length === 0) {
    return { finalText: text, resolvedKeys: [], inlined: false };
  }
  if (totalChars <= NOTE_INLINE_MAX_CHARS) {
    const appendix = resolved
      .map(
        (n) =>
          `\n\n[note:${n.key}] (rev=${n.revision}, ${n.title})\n${n.body}`,
      )
      .join("");
    return {
      finalText: `${text}${appendix}`,
      resolvedKeys: resolved.map((n) => n.key),
      inlined: true,
    };
  }
  const pointers = resolved
    .map(
      (n) =>
        `- note:${n.key} (rev=${n.revision}, ${n.title}) -> call member_note(action="read", key="${n.key}")`,
    )
    .join("\n");
  return {
    finalText: `${text}\n\n[Attached shared notes — exceed inline limit, read on demand]\n${pointers}`,
    resolvedKeys: resolved.map((n) => n.key),
    inlined: false,
  };
}

interface CaptainDeliveryOutcome {
  delivered: boolean;
  queuedForRetry: boolean;
  deliveryId?: string;
  commSeq: number;
  targetState: MemberRecord["state"];
  busyBehavior: BusyDeliveryBehavior;
  errorMessage?: string;
}

async function deliverCaptainToMember(
  engine: OrchestratorEngine,
  params: {
    runId: string;
    callerRef: AgentRef;
    targetRole: string;
    kind: "direct" | "nudge" | "broadcast_fanout";
    text: string;
    refs?: readonly string[];
    taskId?: string;
    busyBehavior: BusyDeliveryBehavior;
  },
): Promise<{ error?: ToolError; outcome?: CaptainDeliveryOutcome }> {
  const { runId, callerRef, targetRole, kind, text, taskId, busyBehavior } = params;
  const refs = params.refs ? [...params.refs] : [];
  let targetRef: AgentRef | null = null;
  let targetState: MemberRecord["state"] = "idle";
  let finalText = text;
  let commSeq = 0;
  let lockError: ToolError | undefined;

  await engine.deps.store.withRunLock(runId, async () => {
    const state = await engine.deps.store.loadSnapshot(runId);
    if (!state) {
      lockError = { code: "ERR_NOT_FOUND", message: `Run "${runId}" not found` };
      return;
    }
    if (!agentRefEquals(state.captainRef, callerRef)) {
      lockError = { code: "ERR_PERMISSION_DENIED", message: `Caller is not captain of run "${runId}"` };
      return;
    }
    const member = state.members[targetRole];
    if (!member) {
      lockError = { code: "ERR_NOT_FOUND", message: `Role "${targetRole}" not found` };
      return;
    }
    if (member.state === "retired") {
      lockError = { code: "ERR_INVALID_STATE", message: `Role "${targetRole}" is retired` };
      return;
    }
    if (taskId !== undefined && !state.tasks[taskId]) {
      lockError = { code: "ERR_NOT_FOUND", message: `Task "${taskId}" not found` };
      return;
    }

    const noteResolved = await appendResolvedNoteRefs(engine, runId, state, text, refs);
    finalText = noteResolved.finalText;

    const activeLease =
      member.activeAttemptId !== null ? state.leases[member.activeAttemptId] : undefined;
    const isActiveLease =
      activeLease !== undefined &&
      (activeLease.status === "active" ||
        activeLease.status === "waiting_dependency");

    const logged = recordCommLog(
      state,
      {
        direction: "captain_to_member",
        fromRole: "captain",
        toRole: targetRole,
        kind,
        text,
        taskId: taskId ?? (isActiveLease ? activeLease.taskId : null),
        attemptId: isActiveLease ? activeLease.attemptId : null,
        leaseEpoch: isActiveLease ? activeLease.leaseEpoch : 0,
        refs,
        deliveryStatus: "pending",
      },
      engine.now(),
    );
    await engine.deps.store.appendCommLog(runId, logged.entry);
    await engine.persistAndEmit(logged.state, logged.events);
    commSeq = logged.entry.seq;
    targetRef = member.agentRef;
    targetState = member.state;
  });

  if (lockError || !targetRef) {
    return { error: lockError ?? { code: "ERR_NOT_FOUND", message: `Role "${targetRole}" not found` } };
  }

  let sent = false;
  let sendError: string | undefined;
  try {
    sent = await engine.deps.driver.sendMessage(targetRef, finalText, {
      queueIfBusy: true,
      busyBehavior,
      sourceAgentId: callerRef.agentId,
    });
  } catch (error) {
    sent = false;
    sendError = errorMessage(error);
  }

  if (sent) {
    return {
      outcome: {
        delivered: true,
        queuedForRetry: false,
        commSeq,
        targetState,
        busyBehavior,
      },
    };
  }

  let deliveryId: string | undefined;
  await engine.deps.store.withRunLock(runId, async () => {
    const current = await engine.deps.store.loadSnapshot(runId);
    if (!current) return;
    const enq = enqueueMemberPendingDelivery(
      current,
      targetRole,
      {
        commSeq,
        from: "captain",
        text: finalText,
        refs,
        ...(taskId !== undefined ? { taskId } : {}),
      },
      engine.now(),
    );
    if (enq.ok) {
      deliveryId = enq.value.delivery.id;
      await engine.persistAndEmit(enq.value.state, []);
    }
  });

  return {
    outcome: {
      delivered: false,
      queuedForRetry: deliveryId !== undefined,
      ...(deliveryId !== undefined ? { deliveryId } : {}),
      commSeq,
      targetState,
      busyBehavior,
      ...(sendError !== undefined ? { errorMessage: sendError } : {}),
    },
  };
}

async function handleMessage(engine: OrchestratorEngine, input: OrchMessageInput, callerRef: AgentRef): Promise<ToolCallResult> {
  if (input.action === "broadcast") {
    const loaded = await getAuthorized(engine, input.runId, callerRef);
    if (loaded.failure || !loaded.state) return loaded.failure ?? failResult({ code: "ERR_NOT_FOUND", message: "Run not found" });
    const state = loaded.state;
    if (isTerminalRunStatus(state.status)) {
      return failResult({ code: "ERR_INVALID_STATE", message: `Run "${state.runId}" is closed` });
    }
    const targetStates = input.targetStates ?? ["working"];
    const allowedStates = new Set<string>(targetStates);
    const recipients = Object.values(state.members).filter(
      (m) => m.state !== "retired" && allowedStates.has(m.state),
    );
    const busyBehavior = input.busyBehavior ?? "steer";
    const deliveredRoles: string[] = [];
    const queuedForRetryRoles: string[] = [];
    const results: Array<Record<string, unknown>> = [];
    for (const member of recipients) {
      const res = await deliverCaptainToMember(engine, {
        runId: input.runId,
        callerRef,
        targetRole: member.role,
        kind: "broadcast_fanout",
        text: input.text,
        refs: input.refs,
        busyBehavior,
      });
      if (res.outcome?.delivered) {
        deliveredRoles.push(member.role);
      } else if (res.outcome?.queuedForRetry) {
        queuedForRetryRoles.push(member.role);
      }
      results.push({
        role: member.role,
        delivered: res.outcome?.delivered ?? false,
        queuedForRetry: res.outcome?.queuedForRetry ?? false,
        ...(res.outcome?.deliveryId ? { deliveryId: res.outcome.deliveryId } : {}),
        ...(res.outcome?.commSeq ? { commSeq: res.outcome.commSeq } : {}),
      });
    }
    return successResult({
      runId: input.runId,
      targetStates,
      deliveredRoles,
      queuedForRetryRoles,
      count: recipients.length,
      results,
    });
  }

  const busyBehavior = input.busyBehavior ?? "steer";
  const res = await deliverCaptainToMember(engine, {
    runId: input.runId,
    callerRef,
    targetRole: input.targetRole,
    kind: input.action,
    text: input.text,
    refs: input.refs,
    ...(input.action === "nudge" ? { taskId: input.taskId } : {}),
    busyBehavior,
  });
  if (res.error || !res.outcome) {
    return failResult(res.error ?? { code: "ERR_INTERNAL", message: "Delivery failed unexpectedly" });
  }
  const out = res.outcome;
  if (!out.delivered) {
    const label = input.action === "nudge" ? "Nudge" : "Message";
    return failResult({
      code: "ERR_HOST_OFFLINE",
      message: `${label} to role "${input.targetRole}" was not accepted by the host; queued in pendingDeliveries for retry`,
      details: {
        runId: input.runId,
        targetRole: input.targetRole,
        ...(input.action === "nudge" ? { taskId: input.taskId } : { targetState: out.targetState }),
        busyBehavior: out.busyBehavior,
        delivered: false,
        queuedForRetry: out.queuedForRetry,
        ...(out.deliveryId !== undefined ? { deliveryId: out.deliveryId } : {}),
        commSeq: out.commSeq,
        ...(out.errorMessage !== undefined ? { error: out.errorMessage } : {}),
      },
    });
  }
  return successResult({
    runId: input.runId,
    targetRole: input.targetRole,
    ...(input.action === "nudge" ? { taskId: input.taskId } : { targetState: out.targetState }),
    busyBehavior: out.busyBehavior,
    delivered: true,
    queuedForRetry: false,
    commSeq: out.commSeq,
  });
}

async function handleNote(engine: OrchestratorEngine, input: OrchNoteInput, callerRef: AgentRef): Promise<ToolCallResult> {
  const maxBytes = engine.getSharedNoteMaxBytes();
  if (input.action === "list") {
    const loaded = await getAuthorized(engine, input.runId, callerRef);
    if (loaded.failure || !loaded.state) return loaded.failure ?? failResult({ code: "ERR_NOT_FOUND", message: "Run not found" });
    const policy = MODE_POLICY_TABLE[loaded.state.mode];
    if (!policy.allowSharedNotes) {
      return failResult({
        code: "ERR_TIER_LIMIT",
        message: `${policy.tier} (${loaded.state.mode}) does not enable SharedNotes; run mode is launch-locked, use member reporting or an inline pointer here, or start a separate L1/L2 run`,
        details: { mode: loaded.state.mode, tier: policy.tier, feature: "sharedNotes" },
      });
    }
    const notes = Object.values(loaded.state.sharedNotes);
    return successResult({ runId: input.runId, notes, count: notes.length });
  }
  if (input.action === "read") {
    const loaded = await getAuthorized(engine, input.runId, callerRef);
    if (loaded.failure || !loaded.state) return loaded.failure ?? failResult({ code: "ERR_NOT_FOUND", message: "Run not found" });
    const policy = MODE_POLICY_TABLE[loaded.state.mode];
    if (!policy.allowSharedNotes) {
      return failResult({
        code: "ERR_TIER_LIMIT",
        message: `${policy.tier} (${loaded.state.mode}) does not enable SharedNotes; run mode is launch-locked, use member reporting or an inline pointer here, or start a separate L1/L2 run`,
        details: { mode: loaded.state.mode, tier: policy.tier, feature: "sharedNotes" },
      });
    }
    const meta = loaded.state.sharedNotes[input.key];
    if (!meta) {
      return failResult({
        code: "ERR_NOT_FOUND",
        message: `Shared note "${input.key}" not found`,
        details: { key: input.key, maxBytes },
      });
    }
    const body = await engine.deps.store.readSharedNote(input.runId, input.key);
    if (body === null) {
      return failResult({
        code: "ERR_NOT_FOUND",
        message: `Shared note "${input.key}" body not found`,
        details: { key: input.key, maxBytes },
      });
    }
    return successResult({ runId: input.runId, meta, body });
  }
  const bytes = Buffer.byteLength(input.body, "utf8");
  if (bytes > maxBytes) {
    return failResult({
      code: "ERR_CONTRACT_VIOLATION",
      message: `Shared note "${input.key}" exceeds maximum size (${bytes} > ${maxBytes} bytes)`,
      details: { key: input.key, bytes, maxBytes },
    });
  }
  return await mutate(engine, input.runId, callerRef, async (state, now) => {
    const policy = MODE_POLICY_TABLE[state.mode];
    if (!policy.allowSharedNotes) {
      return {
        error: {
          code: "ERR_TIER_LIMIT",
          message: `${policy.tier} (${state.mode}) does not enable SharedNotes; run mode is launch-locked, use member reporting or an inline pointer here, or start a separate L1/L2 run`,
          details: { mode: state.mode, tier: policy.tier, feature: "sharedNotes" },
        },
      };
    }
    if (isTerminalRunStatus(state.status)) {
      return { error: { code: "ERR_INVALID_STATE", message: `Run "${state.runId}" is closed` } };
    }
    const metaRes = recordSharedNoteMeta(
      state,
      {
        key: input.key,
        title: input.title,
        authorRole: "captain",
        bytes,
        maxBytes,
        ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      },
      now,
    );
    if (!metaRes.ok) return { error: metaRes.error };
    await engine.deps.store.writeSharedNote(input.runId, input.key, input.body, maxBytes);
    return {
      state: metaRes.value.state,
      events: metaRes.value.events,
      data: { runId: state.runId, meta: metaRes.value.meta },
    };
  });
}

async function handleMerge(engine: OrchestratorEngine, input: OrchMergeInput, callerRef: AgentRef, suppressSelfEcho = false): Promise<ToolCallResult> {
  if (input.action === "status") {
    const loaded = await getAuthorized(engine, input.runId, callerRef);
    if (loaded.failure || !loaded.state) return loaded.failure ?? failResult({ code: "ERR_NOT_FOUND", message: "Run not found" });
    const byStatus: Record<string, number> = {};
    for (const e of loaded.state.mergeQueue) byStatus[e.status] = (byStatus[e.status] ?? 0) + 1;
    return successResult({ runId: input.runId, mergeQueue: loaded.state.mergeQueue, summary: { total: loaded.state.mergeQueue.length, byStatus } });
  }
  if (input.action === "deliver") {
    const loaded = await getAuthorized(engine, input.runId, callerRef);
    if (loaded.failure || !loaded.state) return loaded.failure ?? failResult({ code: "ERR_NOT_FOUND", message: "Run not found" });
    const delivered = await executeDeliverWithGate({
      engine,
      runId: input.runId,
      ...(input.targetBranch !== undefined ? { targetBranch: input.targetBranch } : {}),
      ...(input.requireClean !== undefined ? { requireClean: input.requireClean } : {}),
      ...(input.skipFullVerify !== undefined ? { skipFullVerify: input.skipFullVerify } : {}),
      ...(input.skipReason !== undefined ? { skipReason: input.skipReason } : {}),
      suppressSelfEcho,
      authorize: (state) =>
        agentRefEquals(state.captainRef, callerRef)
          ? { ok: true }
          : {
              ok: false,
              code: "ERR_PERMISSION_DENIED",
              message: `Only Captain owning run "${state.runId}" may control it`,
              details: { runId: state.runId },
            },
    });
    if (!delivered.ok) {
      return failResult({
        code: delivered.code,
        message: delivered.message,
        details: {
          ...(delivered.details ?? {}),
          ...(delivered.failedSlot ? { failedSlot: delivered.failedSlot } : {}),
          ...(delivered.summary ? { summary: delivered.summary } : {}),
          ...(delivered.warnings && delivered.warnings.length > 0 ? { warnings: delivered.warnings } : {}),
        },
      });
    }
    return successResult({
      runId: delivered.runId,
      targetBranch: delivered.targetBranch,
      commit: delivered.commit,
      warnings: delivered.warnings,
      skippedFullVerify: delivered.skippedFullVerify,
      ...(delivered.skipReason !== undefined ? { skipReason: delivered.skipReason } : {}),
      ...(delivered.verificationSummary !== undefined ? { verificationSummary: delivered.verificationSummary } : {}),
    });
  }
  if (input.action === "enqueue") {
    return await mutate(engine, input.runId, callerRef, (state, now) => {
      const policy = MODE_POLICY_TABLE[state.mode];
      if (!policy.allowMergeQueue) {
        return {
          error: {
            code: "ERR_TIER_LIMIT",
            message: `${policy.tier} (${state.mode}) does not enable MergeQueue; run mode is launch-locked, deliver changes in this L2 run or start a separate L3 run`,
            details: { mode: state.mode, tier: policy.tier, feature: "mergeQueue" },
          },
        };
      }
      if (state.status !== "active") {
        return { error: { code: "ERR_INVALID_STATE", message: `Cannot enqueue merge while run "${state.runId}" is "${state.status}" (expected "active")`, details: { status: state.status } } };
      }
      const task = state.tasks[input.taskId];
      if (!task) return { error: { code: "ERR_NOT_FOUND", message: `Task "${input.taskId}" not found` } };
      const effectiveQuorum = resolveEffectiveReviewQuorum(state.mode, task, state.runOverlay, state.reviewPolicy);
      if (
        effectiveQuorum > 0 &&
        isMergeableTaskKind(task.kind) &&
        !hasIndependentReviewPass(state, task)
      ) {
        return {
          error: {
            code: "ERR_INVALID_STATE",
            message:
              effectiveQuorum > 1
                ? `Task "${input.taskId}" requires ${effectiveQuorum} independent review(pass) verdicts before enqueueing into MergeQueue`
                : `L3 (contract) requires a heterogeneous independent review(pass) before enqueueing task "${input.taskId}" into MergeQueue`,
            details: {
              mode: state.mode,
              tier: policy.tier,
              taskId: task.id,
              effectiveQuorum,
              reason: "independent_review_required",
            },
          },
        };
      }
      const evidence = task.evidence;
      if (task.status !== "done" || !evidence || evidence.kind !== "git-diff") {
        return { error: { code: "ERR_INVALID_STATE", message: `Task "${input.taskId}" has no completed git-diff evidence to merge` } };
      }
      const lease = Object.values(state.leases).filter((l) => l.taskId === input.taskId).sort((a, b) => b.leaseEpoch - a.leaseEpoch)[0];
      if (!lease || !lease.branchName) return { error: { code: "ERR_INVALID_STATE", message: `Task "${input.taskId}" has no task branch to merge` } };
      const duplicate = state.mergeQueue.some((e) => e.taskId === input.taskId && e.attemptId === evidence.attemptId && ["queued", "merging", "merged"].includes(e.status));
      if (duplicate) return { error: { code: "ERR_INVALID_STATE", message: `Task "${input.taskId}" is already enqueued or merged` } };
      const entry: MergeQueueEntry = {
        id: `mq-${input.taskId}-${now}`, taskId: input.taskId, attemptId: evidence.attemptId, branchName: lease.branchName,
        resultTreeHash: evidence.resultTreeHash, strategy: state.mergeStrategy,
        mergeAfter: task.mergeAfter ?? [],
        status: "queued", conflictFiles: [], enqueuedAt: now, updatedAt: now,
      };
      const evt = appendEvent(state, now, { type: "merge.enqueued", entryId: entry.id, taskId: entry.taskId, branchName: entry.branchName });
      return { state: { ...evt.state, mergeQueue: [...state.mergeQueue, entry] }, events: [evt.event], advance: true, data: { runId: state.runId, entry } };
    });
  }
  if (input.action === "retry") {
    return await mutate(engine, input.runId, callerRef, (state, now) => {
      const policy = MODE_POLICY_TABLE[state.mode];
      if (!policy.allowMergeQueue) {
        return {
          error: {
            code: "ERR_TIER_LIMIT",
            message: `${policy.tier} (${state.mode}) does not enable MergeQueue; run mode is launch-locked, deliver changes in this L2 run or start a separate L3 run`,
            details: { mode: state.mode, tier: policy.tier, feature: "mergeQueue" },
          },
        };
      }
      if (state.status !== "active") {
        return { error: { code: "ERR_INVALID_STATE", message: `Cannot retry merge while run "${state.runId}" is "${state.status}" (expected "active")`, details: { status: state.status } } };
      }
      const index = state.mergeQueue.findIndex((e) => e.id === input.entryId);
      if (index === -1) return { error: { code: "ERR_NOT_FOUND", message: `Merge queue entry "${input.entryId}" not found` } };
      const entry = state.mergeQueue[index]!;
      if (!["conflict", "smoke_failed", "aborted", "failed", "merging"].includes(entry.status)) {
        return { error: { code: "ERR_INVALID_STATE", message: `Merge entry in status "${entry.status}" cannot be retried` } };
      }
      const updated: MergeQueueEntry = {
        ...entry, status: "queued", conflictFiles: [], strategy: state.mergeStrategy, updatedAt: now,
      };
      delete updated.error;
      const nextQueue = [...state.mergeQueue];
      nextQueue[index] = updated;
      const evt = appendEvent(state, now, { type: "merge.enqueued", entryId: updated.id, taskId: updated.taskId, branchName: updated.branchName });
      return { state: { ...evt.state, mergeQueue: nextQueue }, events: [evt.event], advance: true, data: { runId: state.runId, entry: updated } };
    });
  }
  return await mutate(engine, input.runId, callerRef, (state, now) => {
    const policy = MODE_POLICY_TABLE[state.mode];
    if (!policy.allowMergeQueue) {
      return {
        error: {
          code: "ERR_TIER_LIMIT",
          message: `${policy.tier} (${state.mode}) does not enable MergeQueue; run mode is launch-locked, deliver changes in this L2 run or start a separate L3 run`,
          details: { mode: state.mode, tier: policy.tier, feature: "mergeQueue" },
        },
      };
    }
    if (state.status !== "active") {
      return { error: { code: "ERR_INVALID_STATE", message: `Cannot resolve merge while run "${state.runId}" is "${state.status}" (expected "active")`, details: { status: state.status } } };
    }
    const entry = state.mergeQueue.find((e) => e.id === input.entryId);
    if (!entry) return { error: { code: "ERR_NOT_FOUND", message: `Merge queue entry "${input.entryId}" not found` } };
    if (!["conflict", "smoke_failed", "failed"].includes(entry.status)) {
      return { error: { code: "ERR_INVALID_STATE", message: `Merge entry in status "${entry.status}" does not need debugger handoff` } };
    }
    const debuggerRole = input.integratorRole ?? "debugger";
    const origTask = state.tasks[entry.taskId];
    const derivedScope = new Set<string>(entry.conflictFiles);
    if (origTask) {
      for (const p of origTask.inScope) derivedScope.add(p);
      if (origTask.evidence?.kind === "git-diff") {
        for (const p of origTask.evidence.actualChangedPaths) derivedScope.add(p);
      }
    }
    const inScope = derivedScope.size > 0 ? [...derivedScope] : ["**"];
    const added = addTasksToRun(state, [{
      title: `Resolve merge failure for ${entry.taskId}`, objective: entry.error ?? `Merge entry "${entry.id}" needs manual debugger resolution.`,
      role: debuggerRole, kind: "integration", grade: "contract", difficulty: "M", inScope,
      outOfScope: [], acceptance: ["Resolve the merge conflict or smoke failure and verify the integration"],
      verifyCommands: [...state.integrationSmokeCommands], after: [], maxRepairRounds: 2, planApprovalRequired: false,
      mergeAfter: [],
    }], now);
    if (!added.ok) return { error: added.error };
    const nextQueue = added.value.state.mergeQueue.map((e) => e.id === entry.id ? { ...e, status: "aborted" as const, error: `Handed to debugger role "${debuggerRole}"`, updatedAt: now } : e);
    return { state: { ...added.value.state, mergeQueue: nextQueue }, events: added.value.events, advance: true, data: { runId: state.runId, entryId: entry.id, status: "aborted", debuggerRole, addedTaskIds: added.value.addedIds } };
  });
}

async function handleApprove(engine: OrchestratorEngine, input: OrchApproveInput, callerRef: AgentRef, suppressSelfEcho = false): Promise<ToolCallResult> {
  if (input.action === "request_user_confirm") {
    return await mutate(engine, input.runId, callerRef, (state, now) => {
      if (input.taskId && !state.tasks[input.taskId]) return { error: { code: "ERR_NOT_FOUND", message: `Task "${input.taskId}" not found` } };
      const res = requestApproval(state, { kind: "user_confirm", summary: input.summary, role: "captain", ...(input.taskId ? { taskId: input.taskId } : {}) }, now);
      return {
        state: res.state,
        events: res.events,
        ...(suppressSelfEcho
          ? { suppressEventNoticeTypes: new Set<OrchEvent["type"]>(["approval.requested"]) }
          : {}),
        data: { runId: state.runId, approval: res.approval },
      };
    });
  }
  if (input.action === "approve_risk" || input.action === "reject_risk") {
    const decision = input.action === "approve_risk" ? "approved" as const : "rejected" as const;
    return await mutate(engine, input.runId, callerRef, (state, now) => {
      const res = resolveApproval(state, input.approvalId, decision, input.feedback ?? "", now);
      if (!res.ok) return { error: res.error };
      return { state: res.value.state, events: res.value.events, advance: true, data: { runId: state.runId, approvalId: input.approvalId, status: decision } };
    });
  }
  const decision = input.action === "approve_plan" ? "approved" as const : "rejected" as const;
  return await mutate(engine, input.runId, callerRef, (state, now) => {
    const task = state.tasks[input.taskId];
    if (!task) return { error: { code: "ERR_NOT_FOUND", message: `Task "${input.taskId}" not found` } };
    if (!task.plan) return { error: { code: "ERR_INVALID_STATE", message: `Task "${input.taskId}" has no submitted plan` } };
    const pending = Object.values(state.approvals).filter((a) => a.kind === "plan" && a.taskId === input.taskId && a.status === "pending").sort((a, b) => a.createdAt - b.createdAt)[0];
    let next = state;
    const events: OrchEvent[] = [];
    let approvalId = `plan-${input.taskId}`;
    if (pending) {
      const resolved = resolveApproval(state, pending.id, decision, input.feedback ?? "", now);
      if (!resolved.ok) return { error: resolved.error };
      next = resolved.value.state;
      events.push(...resolved.value.events);
      approvalId = pending.id;
    } else {
      const evt = appendEvent(state, now, { type: "approval.resolved", approvalId, status: decision });
      next = evt.state;
      events.push(evt.event);
    }
    const plan = { ...task.plan, status: decision, feedback: input.feedback ?? "", decidedAt: now };
    const updatedTask: TaskContract = { ...task, plan, updatedAt: now };
    next = { ...next, tasks: { ...next.tasks, [task.id]: updatedTask } };
    return { state: next, events, advance: true, data: { runId: state.runId, taskId: input.taskId, approvalId, status: decision, plan } };
  });
}

const CAPTAIN_ACTION_SIGNATURES: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = {
  orch_status: {
    default: "{ runId?, includeTasks?, includeMembers?, includeMergeQueue? }",
  },
  orch_run: {
    create: '{ action:"create", teamName, mode:"none"|"delegation"|"team"|"contract", gate?, mergeStrategy?, language?, displayName?, repoRoot?, baseBranch?, budget?, runOverlay?, integrationSmokeCommands? }',
    brief: '{ action:"brief", runId, title, goal, acceptance:string[], displayName?, estimatedRoles?, risks? }',
    kickoff: '{ action:"kickoff", runId, userConfirmation? }',
    pause: '{ action:"pause", runId, reason? }',
    resume: '{ action:"resume", runId, reason? }',
    resume_wake: '{ action:"resume_wake", runId, reason? }',
    close: '{ action:"close", runId, confirmDisband?:boolean, reason? }',
    set_merge_strategy: '{ action:"set_merge_strategy", runId, mergeStrategy:"rebase"|"merge" }',
    set_integration_smoke_commands: '{ action:"set_integration_smoke_commands", runId, integrationSmokeCommands:string[] }',
  },
  orch_tasks: {
    add: '{ action:"add", runId, tasks:[{ kind, title, objective, role, grade?, after?, difficulty?, whyNotSplittable?, inScope?, acceptance?, verifyCommands?, isolation?, reviewedTaskId?, ... }] }',
    amend: '{ action:"amend", runId, taskId, inScope?, outOfScope?, acceptance?, verifyCommands?, objective?, after?, role? }',
    reassign: '{ action:"reassign", runId, taskId, targetRole, reason }',
    cancel: '{ action:"cancel", runId, taskId, reason }',
    park: '{ action:"park", runId, taskId, reason, waitingForTaskIds? }',
    unpark: '{ action:"unpark", runId, taskId, reason? }',
    renew_lease: '{ action:"renew_lease", runId, taskId, reason? }',
    promote: '{ action:"promote", runId, taskId, inScope:string[], acceptance:string[], outOfScope?, verifyCommands?, isolation? }',
    list: '{ action:"list", runId, status?, role? }',
    detail: '{ action:"detail", runId, taskId, includeDiffLogs? }',
  },
  orch_message: {
    direct: '{ action:"direct", runId, targetRole, text, busyBehavior?:"steer"|"queue"|"interrupt", refs? }',
    nudge: '{ action:"nudge", runId, targetRole, taskId, text, busyBehavior?:"steer"|"queue"|"interrupt", refs? }',
    broadcast: '{ action:"broadcast", runId, text, refs?, targetStates?, busyBehavior?:"steer"|"queue"|"interrupt" }',
  },
  orch_note: {
    write: '{ action:"write", runId, key, title, body, expectedRevision? }',
    read: '{ action:"read", runId, key }',
    list: '{ action:"list", runId }',
  },
  orch_merge: {
    status: '{ action:"status", runId }',
    enqueue: '{ action:"enqueue", runId, taskId }',
    retry: '{ action:"retry", runId, entryId }',
    resolve: '{ action:"resolve", runId, entryId, integratorRole? }',
    deliver: '{ action:"deliver", runId, targetBranch?, requireClean?, skipFullVerify?, skipReason? }',
  },
  orch_approve: {
    approve_plan: '{ action:"approve_plan", runId, taskId, feedback? }',
    reject_plan: '{ action:"reject_plan", runId, taskId, feedback? }',
    approve_risk: '{ action:"approve_risk", runId, approvalId, feedback? }',
    reject_risk: '{ action:"reject_risk", runId, approvalId, feedback? }',
    request_user_confirm: '{ action:"request_user_confirm", runId, summary, taskId? }',
  },
};

function buildCaptainSchemaViolation(
  name: string,
  rawInput: unknown,
  error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] },
): ToolCallResult {
  const issues = schemaIssues(error);
  const issuePaths = [
    ...new Set(
      error.issues.map((issue) => issue.path.map((part) => String(part)).join(".") || "input"),
    ),
  ];
  const table = CAPTAIN_ACTION_SIGNATURES[name] ?? {};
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
  const issueSummary = issues.join("; ");
  const callLabel =
    attemptedAction && matchedSignature && !hasDefault
      ? `${name}(${attemptedAction})`
      : name;
  const hintPrefix = matchedSignature
    ? `Invalid input for ${callLabel}. Expected ${expectedSignature}. Issues: `
    : `Invalid input for ${name}: valid actions are ${validActions.join(" | ")}. Issues: `;
  const hintBudget = Math.max(0, 480 - hintPrefix.length);
  const boundedIssueSummary =
    issueSummary.length <= hintBudget
      ? issueSummary
      : hintBudget > 3
        ? `${issueSummary.slice(0, hintBudget - 3)}...`
        : "";
  const hint = boundedIssueSummary
    ? `${hintPrefix}${boundedIssueSummary}`
    : hintPrefix.replace(/\. Issues: $/, ".");
  const nextSteps = [
    `Fix field(s): ${issuePaths.join(", ") || "input"} (${issueSummary})`,
    matchedSignature
      ? expectedSignature
      : `Valid actions: ${validActions.join(" | ")}`,
    "Retry once with corrected arguments; do not resend the same payload unchanged.",
  ];
  return failResult({
    code: "ERR_CONTRACT_VIOLATION",
    message: `Invalid input for "${callLabel}": ${issueSummary}. Expected: ${expectedSignature}`,
    details: {
      tool: name,
      ...(attemptedAction ? { action: attemptedAction } : {}),
      issues,
      ...(validActions.length > 0 ? { validActions } : {}),
      expectedSignature,
    },
    hint,
    nextSteps,
  });
}

export async function routeCaptainTool(
  engine: OrchestratorEngine,
  name: string,
  rawInput: unknown,
  callerRef: AgentRef,
  opts?: { suppressSelfEcho?: boolean },
): Promise<ToolCallResult> {
  const suppressSelfEcho = opts?.suppressSelfEcho === true;
  if (!CAPTAIN_NAMES.has(name)) {
    return failResult({ code: "ERR_PERMISSION_DENIED", message: `Tool "${name}" is not available to captain role`, details: { tool: name } });
  }
  const schema = SCHEMAS[name];
  if (!schema) return failResult({ code: "ERR_PERMISSION_DENIED", message: `Tool "${name}" is not available to captain role` });
  // Probe raw `verifyCommands` presence BEFORE Zod applies `.default([])` (RFC §2.4).
  const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  let normalizedInput: unknown = rawInput;
  if (name === "orch_run" && isPlainRecord(rawInput) && rawInput.action === "create") {
    if (rawInput.team !== undefined) {
      return failResult({
        code: "ERR_CONTRACT_VIOLATION",
        message: `Legacy field "team" is no longer accepted on orch_run(create); use "teamName" with a flat team`,
        details: { field: "team", replacement: "teamName" },
      });
    }
  }
  // Legacy route/profile overlays are rejected explicitly, never hidden or
  // silently ignored. Role provider/model/thinking live on flat TeamRole.
  if (
    name === "orch_run" &&
    isPlainRecord(normalizedInput) &&
    normalizedInput.action === "create" &&
    isPlainRecord(normalizedInput.runOverlay)
  ) {
    const allowedOverlayKeys = new Set([
      "maxConcurrentWriters",
      "reviewQuorum",
      "stallTriage",
    ]);
    const legacyKeys = Object.keys(normalizedInput.runOverlay).filter(
      (key) => !allowedOverlayKeys.has(key),
    );
    if (legacyKeys.length > 0) {
      const message = `Legacy runOverlay field(s) ${legacyKeys.join(", ")} are no longer supported; model/provider/thinking, tool policies, MCP endpoint and fallback chains are not run overlays (bind them on the flat team role or global MCP settings)`;
      return applyRemediation(
        failResult({
          code: "ERR_CONTRACT_VIOLATION",
          message,
          details: { legacyFields: legacyKeys, allowedFields: [...allowedOverlayKeys] },
        }),
        remediateCaptainError(null, name, "create", {
          code: "ERR_CONTRACT_VIOLATION",
          message,
          details: { legacyFields: legacyKeys },
        }),
      );
    }
  }
  const rawVerifyProvided =
    name === "orch_tasks" &&
    isPlainRecord(normalizedInput) &&
    normalizedInput.action === "add" &&
    Array.isArray(normalizedInput.tasks)
      ? normalizedInput.tasks.map(
          (t) =>
            isPlainRecord(t) &&
            Object.prototype.hasOwnProperty.call(t, "verifyCommands") &&
            t.verifyCommands !== undefined,
        )
      : undefined;
  const parsed = schema.safeParse(normalizedInput);
  if (!parsed.success) {
    return buildCaptainSchemaViolation(name, normalizedInput, parsed.error);
  }
  let result = await (async () => {
    try {
      switch (name) {
        case "orch_status": return await handleStatus(engine, parsed.data as OrchStatusInput, callerRef);
        case "orch_run": return await handleRun(engine, parsed.data as OrchRunInput, callerRef, suppressSelfEcho);
        case "orch_tasks": return await handleTasks(engine, parsed.data as OrchTasksInput, callerRef, { verifyCommandsProvided: rawVerifyProvided });
        case "orch_message": return await handleMessage(engine, parsed.data as OrchMessageInput, callerRef);
        case "orch_note": return await handleNote(engine, parsed.data as OrchNoteInput, callerRef);
        case "orch_merge": return await handleMerge(engine, parsed.data as OrchMergeInput, callerRef, suppressSelfEcho);
        case "orch_approve": return await handleApprove(engine, parsed.data as OrchApproveInput, callerRef, suppressSelfEcho);
        default: return failResult({ code: "ERR_PERMISSION_DENIED", message: `Tool "${name}" is not available to captain role` });
      }
    } catch (error) {
      return failResult({ code: "ERR_INTERNAL", message: `Captain tool "${name}" failed unexpectedly: ${errorMessage(error)}`, details: { tool: name } });
    }
  })();
  if (result.isError) {
    const inp = parsed.data as { runId?: string; action?: string };
    let state: RunState | null = null;
    if (inp.runId) {
      state = (await engine.getRun(inp.runId).catch(() => null)) ?? null;
    }
    const errorPayload = result.data as {
      code: string;
      message: string;
      details?: Record<string, unknown>;
      hint?: string;
      nextSteps?: string[];
    };
    const remediationState =
      state !== null && agentRefEquals(state.captainRef, callerRef)
        ? state
        : null;
    const remediation = remediateCaptainError(
      remediationState,
      name,
      inp.action ?? "",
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
  if (name !== "orch_status") {
    const inp = parsed.data as { runId?: string; action?: string; targetRole?: string; taskId?: string };
    engine.logger[result.isError ? "warn" : "debug"]("captain-tool", name, `Captain tool ${name}${inp.action ? `(${inp.action})` : ""} -> ${result.isError ? "error" : "ok"}`, {
      runId: inp.runId,
      taskId: inp.taskId,
      role: "captain",
      agentId: callerRef.agentId,
      details: { action: inp.action, targetRole: inp.targetRole, isError: Boolean(result.isError) },
    });
  }
  return result;
}
