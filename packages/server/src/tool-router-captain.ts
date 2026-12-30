import {
  MODE_POLICY_TABLE,
  addTasksToRun,
  amendTaskInRun,
  applyRunRouteOverlay,
  buildMemberSystemPrompt,
  buildRunTailInjection,
  computePiggybackBufferLimit,
  computeReadyTaskIds,
  confirmBriefAndKickoff,
  enqueueMemberPendingDelivery,
  finalizeNonTerminalLeases,
  hasAnyVerifyCommands,
  hasIndependentReviewPass,
  isMergeableTaskKind,
  loadVerifyConfig,
  negotiateCapabilities,
  parkActiveLease,
  promoteTaskToContract,
  recordCommLog,
  recordSharedNoteMeta,
  requestApproval,
  resolveApproval,
  resolveDefaultIsolation,
  resolveEffectiveReviewQuorum,
  resolveTaskVerifyCommands,
  resolveTierRoute,
  resumePausedRun,
  revokeActiveLease,
  submitRunBrief,
  summarizeTierPolicy,
  transitionRunMode,
  unparkLease,
} from "@baton/core";
import {
  CAPTAIN_TOOL_NAMES,
  CAPTAIN_TOOL_SCHEMAS,
  NOTE_INLINE_MAX_CHARS,
  SHARED_NOTE_MAX_BYTES,
  SharedNoteKeySchema,
  TeamTopologySchema,
  agentRefEquals,
  buildErrorPayload,
  formatAgentRef,
  type AgentRef,
  type BusyDeliveryBehavior,
  type CapabilityTier,
  type HostRouteProfile,
  type MemberRecord,
  type MergeQueueEntry,
  type NewTaskInput,
  type OrchApproveInput,
  type OrchEvent,
  type OrchMergeInput,
  type OrchMessageInput,
  type OrchNoteInput,
  type OrchRoleInput,
  type OrchRunInput,
  type OrchStatusInput,
  type OrchTasksInput,
  type RouteEndpoint,
  type RunState,
  type TaskContract,
  type TaskIsolation,
  type TeamTopology,
  type TierRouteSpec,
  type ToolCallResult,
  type WorkspaceTeamConfig,
} from "@baton/protocol";
import type { ZodType } from "zod";
import {
  pruneStalePauseOutboxNotices,
  type OrchestratorEngine,
} from "./engine.js";
import { executeDeliverWithGate } from "./merge-deliver.js";
import {
  buildMcpEndpointForLease,
  isSameHostAsCaptain,
} from "./engine-dispatch.js";
import {
  applyRemediation,
  remediateCaptainError,
} from "./error-remediation.js";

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
  const tasks = Object.values(state.tasks);
  const done = tasks.filter((t) => t.status === "done").length;
  const leases = Object.values(state.leases);
  const stalledTaskIds = [...new Set(leases.filter((l) => l.status === "stalled").map((l) => l.taskId))];
  const parkedTaskIds = [...new Set(leases.filter((l) => l.status === "waiting_dependency").map((l) => l.taskId))];
  const offlineTaskIds = [...new Set(leases.filter((l) => l.status === "host_offline").map((l) => l.taskId))];
  const escalatedTaskIds = tasks.filter((t) => t.status === "escalated").map((t) => t.id);
  const activeMembers = Object.values(state.members).filter((m) => m.state === "working" || m.state === "attention").length;
  const byStatus: Record<string, number> = {};
  for (const entry of state.mergeQueue) byStatus[entry.status] = (byStatus[entry.status] ?? 0) + 1;
  return {
    runId: state.runId,
    teamName: state.teamName,
    displayName: state.displayName ?? state.teamName,
    customDisplayName: state.customDisplayName ?? false,
    status: state.status,
    mode: state.mode,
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
      role: m.role, tier: m.tier, state: m.state, agentRef: m.agentRef,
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
      if (input.runOverlay !== undefined) {
        let baseRoutes: HostRouteProfile;
        try {
          baseRoutes = await engine.deps.loadRoutes();
        } catch (error) {
          return failResult({
            code: "ERR_INVALID_STATE",
            message: `Failed to load base routes to validate runOverlay: ${errorMessage(error)}`,
          });
        }
        const overlaid = applyRunRouteOverlay(baseRoutes, input.runOverlay);
        if (!overlaid.ok) {
          return failResult(overlaid.error);
        }
      }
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
        integrationSmokeCommands: input.integrationSmokeCommands,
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
    case "close": {
      const toArchive = new Map<string, AgentRef>();
      let revokedLeaseIds: string[] = [];
      let pendingOutboxCount = 0;
      const res = await mutate(engine, input.runId, callerRef, (state, now) => {
        toArchive.clear();
        revokedLeaseIds = [];
        if (state.status === "closed") return { error: { code: "ERR_INVALID_STATE", message: `Run "${state.runId}" is already closed` } };
        if (input.confirmDisband !== true) {
          return {
            error: {
              code: "ERR_RISK_GATE_REQUIRED",
              message: `Refusing to close run "${state.runId}" without confirmDisband: true. Keep the run active and reuse team members by default; only disband when the user explicitly requests disbanding or rebuilding the team.`,
              details: {
                action: "close",
                requiresUserDisbandConfirmation: true,
              },
            },
          };
        }
        const reason = input.reason ?? "captain_close";
        // AUD-22: finalize ALL non-terminal leases (active/stalled/interrupted/host_offline)
        // and retire ALL members atomically.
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
          state: { ...evt.state, status: "closed" },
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
          engine.releaseLeaseTier(leaseId);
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
    case "set_mode": {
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
      const preview = loaded.state;
      if (MODE_POLICY_TABLE[input.mode].allowMergeQueue) {
        const check = transitionRunMode(preview, input.mode, engine.now());
        if (!check.ok) {
          return failResult(check.error);
        }
        try {
          await engine
            .worktreesFor(preview.repoRoot)
            .ensureIntegrationBranch(preview.runId, preview.baseBranch);
        } catch (error) {
          return failResult({
            code: "ERR_INVALID_STATE",
            message: `Failed to initialize integration branch "${preview.integrationBranch}" before switching run "${preview.runId}" to "${input.mode}": ${errorMessage(error)}`,
            details: {
              runId: preview.runId,
              targetMode: input.mode,
              baseBranch: preview.baseBranch,
              integrationBranch: preview.integrationBranch,
            },
          });
        }
      }
      return await mutate(engine, input.runId, callerRef, (state, now) => {
        const res = transitionRunMode(state, input.mode, now);
        if (!res.ok) return { error: res.error };
        return {
          state: res.value.state,
          events: res.value.events,
          data: {
            runId: state.runId,
            from: state.mode,
            to: input.mode,
            gate: res.value.state.gate,
            tierPolicy: summarizeTierPolicy(input.mode),
          },
        };
      });
    }
    case "set_merge_strategy":
      return await mutate(engine, input.runId, callerRef, (state, now) => {
        if (state.status === "closed") {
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

function memberModelFields(
  endpoint: RouteEndpoint,
): Pick<MemberRecord, "provider" | "model" | "reasoningEffort"> {
  return {
    provider: endpoint.provider,
    model: endpoint.model,
    ...(endpoint.reasoningEffort !== undefined ? { reasoningEffort: endpoint.reasoningEffort } : {}),
  };
}

function matchesPattern(pattern: string, role: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
  return new RegExp(`^${escaped}$`).test(role);
}

function resolveRoleCfg(topology: TeamTopology, role: string): { tierId: string; instructions: string } {
  const anchor = topology.anchors.find((a) => a.role === role);
  if (anchor) return { tierId: anchor.tier, instructions: anchor.instructions ?? "" };
  const dynamic = topology.dynamicRoles.find((d) => matchesPattern(d.pattern, role));
  if (dynamic) return { tierId: dynamic.tier, instructions: dynamic.instructions ?? "" };
  const base = role.replace(/-\d+$/, "");
  const tier = topology.tiers[base] ? base : (Object.keys(topology.tiers)[0] ?? "engineer");
  return { tierId: tier, instructions: "" };
}

function buildTemplateDefaultIsolationMap(
  topology: TeamTopology | null,
  tasks: readonly NewTaskInput[],
): Record<string, TaskIsolation> | undefined {
  if (!topology) return undefined;
  const map: Record<string, TaskIsolation> = {};
  for (const task of tasks) {
    const anchor = topology.anchors.find((a) => a.role === task.role);
    const dynamic = !anchor
      ? topology.dynamicRoles.find((d) => matchesPattern(d.pattern, task.role))
      : undefined;
    const iso = anchor?.isolation ?? dynamic?.isolation;
    if (!iso) continue;
    map[task.role] = iso;
    if (task.id) map[task.id] = iso;
  }
  return Object.keys(map).length > 0 ? map : undefined;
}

async function resolveRoleRoute(
  engine: OrchestratorEngine, state: RunState, role: string, targetTier?: string,
): Promise<{ topology: TeamTopology; tierId: string; instructions: string; route: TierRouteSpec; routes: HostRouteProfile; tierSpec: CapabilityTier } | { error: ToolError }> {
  try {
    const topology = await engine.resolveRunTopology(state);
    if (!topology) return { error: { code: "ERR_NOT_FOUND", message: `Team topology "${state.teamName}" not found`, details: { teamName: state.teamName } } };
    const cfg = resolveRoleCfg(topology, role);
    if (targetTier !== undefined && !topology.tiers[targetTier]) {
      return { error: { code: "ERR_NOT_FOUND", message: `Tier "${targetTier}" is not declared in topology "${topology.name}"`, details: { tier: targetTier } } };
    }
    const routes = await engine.resolveEffectiveRoutes(state);
    const resolved = resolveTierRoute(topology, routes, targetTier ?? cfg.tierId);
    if (!resolved.ok) return { error: resolved.error };
    return { topology, tierId: resolved.value.tierSpec.id, instructions: cfg.instructions, route: resolved.value.route, routes, tierSpec: resolved.value.tierSpec };
  } catch (error) {
    return { error: { code: "ERR_INVALID_STATE", message: `Failed to load team topology/routes: ${errorMessage(error)}` } };
  }
}

async function spawnRoleAgent(
  engine: OrchestratorEngine, state: RunState, role: string,
  tierSpec: CapabilityTier, instructions: string, route: TierRouteSpec,
  routes: HostRouteProfile, cwd: string, initialPrompt: string,
): Promise<{ agentRef: AgentRef; degraded: string[]; endpoint: RouteEndpoint; sessionId: string | null }> {
  let caps = { supportsReasoningEffort: true, supportsToolPolicies: true, supportsMcpServers: true, supportsAppendSystemPrompt: true };
  try {
    const catalog = await engine.deps.driver.listProviders(route.host);
    const entry = catalog.find((e) => e.hostId === route.host && e.provider === route.primary.provider);
    if (entry) caps = entry.capabilities;
  } catch {
    // Keep permissive defaults when provider catalog probing is unavailable.
  }
  const negotiated = negotiateCapabilities(route.primary, caps);
  const baseSystemPrompt = buildMemberSystemPrompt(role, tierSpec, instructions, state.language, state.teamName);
  const runContextNote = state.language === "zh"
    ? `\n\n[Run 上下文]\nrunId=${state.runId}\nrole=${role}\ntier=${tierSpec.id}\nrepoRoot=${state.repoRoot}\n未收到正式任务包（包含 taskId 与 attemptId）前保持静默待命，不要自行扫描仓库或调用工具。`
    : `\n\n[Run Context]\nrunId=${state.runId}\nrole=${role}\ntier=${tierSpec.id}\nrepoRoot=${state.repoRoot}\nStand by silently until the orchestrator delivers a formal task packet (with taskId and attemptId); do not explore files or call tools before then.`;
  const sameHostAsCaptain = await isSameHostAsCaptain(
    engine,
    route.host,
    state.captainRef.hostId,
  );
  const issuedSession =
    route.transportMode === "direct-mcp"
      ? engine.leaseRegistry.issueSession({
          runId: state.runId,
          role,
          cwd,
          provider: negotiated.effective.provider,
          model: negotiated.effective.model,
          idleSince: engine.now(),
          activeLease: null,
          now: engine.now(),
        })
      : null;
  const mcpEndpoint = issuedSession
    ? buildMcpEndpointForLease(engine, routes, route, {
        runId: state.runId,
        taskId: "standby",
        attemptId: "standby",
        leaseEpoch: 0,
        role,
        sessionId: issuedSession.sessionId,
      })
    : undefined;
  let spawned: { agentRef: AgentRef; degraded: string[] };
  try {
    spawned = await engine.deps.driver.spawnAgent({
      runId: state.runId,
      role,
      hostId: route.host,
      ...(sameHostAsCaptain ? { workspaceId: state.captainRef.workspaceId, parentAgentId: state.captainRef.agentId } : {}),
      title: role,
      cwd,
      endpoint: negotiated.effective,
      systemPrompt: `${baseSystemPrompt}${runContextNote}`,
      initialPrompt,
      env: {},
      labels: {
        runId: state.runId,
        role,
        tier: tierSpec.id,
        mode: "idle",
        ...(sameHostAsCaptain
          ? { "orchestrator.parent": state.captainRef.agentId }
          : {}),
      },
      ...(mcpEndpoint !== undefined ? { mcpEndpoint } : {}),
      transportMode: route.transportMode,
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
  if (issuedSession) {
    engine.leaseRegistry.attachAgent(issuedSession.sessionId, spawned.agentRef, {
      cwd,
      provider: negotiated.effective.provider,
      model: negotiated.effective.model,
      idleSince: engine.now(),
    });
  }
  return {
    agentRef: spawned.agentRef,
    degraded: [...new Set([...negotiated.degraded, ...spawned.degraded])],
    endpoint: negotiated.effective,
    sessionId: issuedSession?.sessionId ?? null,
  };
}

async function handleRole(engine: OrchestratorEngine, input: OrchRoleInput, callerRef: AgentRef): Promise<ToolCallResult> {
  if (input.action === "list") {
    const loaded = await getAuthorized(engine, input.runId, callerRef);
    if (loaded.failure || !loaded.state) return loaded.failure ?? failResult({ code: "ERR_NOT_FOUND", message: "Run not found" });
    const members = Object.values(loaded.state.members);
    return successResult({ runId: input.runId, members, count: members.length });
  }
  const loaded = await getAuthorized(engine, input.runId, callerRef);
  if (loaded.failure || !loaded.state) return loaded.failure ?? failResult({ code: "ERR_NOT_FOUND", message: "Run not found" });
  const snapshot = loaded.state;
  if (snapshot.status === "closed") return failResult({ code: "ERR_INVALID_STATE", message: `Run "${snapshot.runId}" is closed` });

  if (input.action === "spawn") {
    const existing = snapshot.members[input.role];
    if (existing && existing.state !== "retired") return failResult({ code: "ERR_INVALID_STATE", message: `Role "${input.role}" already exists in state "${existing.state}"` });
    const resolved = await resolveRoleRoute(engine, snapshot, input.role, input.tier);
    if ("error" in resolved) return failResult(resolved.error);
    const activeCount = Object.values(snapshot.members).filter((m) => m.state !== "retired").length;
    if (activeCount >= resolved.topology.maxActiveMembers) return failResult({ code: "ERR_CONCURRENCY_LIMIT", message: `Team "${resolved.topology.name}" reached maxActiveMembers (${resolved.topology.maxActiveMembers})` });
    const template = resolved.topology.dynamicRoles.find((d) => matchesPattern(d.pattern, input.role));
    if (template) {
      const sameKind = Object.values(snapshot.members).filter((m) => m.state !== "retired" && matchesPattern(template.pattern, m.role)).length;
      if (sameKind >= template.maxInstances) return failResult({ code: "ERR_CONCURRENCY_LIMIT", message: `Dynamic role template "${template.pattern}" reached maxInstances (${template.maxInstances})` });
    }
    let spawned: { agentRef: AgentRef; degraded: string[]; endpoint: RouteEndpoint; sessionId: string | null };
    try {
      spawned = await spawnRoleAgent(engine, snapshot, input.role, resolved.tierSpec, input.instructions ?? resolved.instructions, resolved.route, resolved.routes, snapshot.repoRoot, "");
    } catch (error) {
      return failResult({ code: "ERR_INVALID_STATE", message: `Failed to spawn role "${input.role}": ${errorMessage(error)}` });
    }
    const result = await mutate(engine, input.runId, callerRef, (state, now) => {
      const current = state.members[input.role];
      if (current && current.state !== "retired" && !agentRefEquals(current.agentRef, spawned.agentRef)) {
        return { error: { code: "ERR_INVALID_STATE", message: `Role "${input.role}" changed concurrently` } };
      }
      const evt = appendEvent(state, now, { type: "role.spawned", role: input.role, tier: resolved.tierId, agentRef: spawned.agentRef, degraded: spawned.degraded });
      const member: MemberRecord = {
        role: input.role, tier: resolved.tierId, ...memberModelFields(spawned.endpoint),
        agentRef: spawned.agentRef, transportMode: resolved.route.transportMode,
        state: "idle", activeTaskId: null, activeAttemptId: null, degradedCapabilities: spawned.degraded,
        pendingDeliveries: [],
        spawnedAt: now, lastSeenAt: now,
      };
      return { state: { ...evt.state, members: { ...state.members, [input.role]: member } }, events: [evt.event], advance: true, data: { runId: state.runId, role: input.role, member } };
    });
    if (result.isError) {
      if (spawned.sessionId) {
        engine.leaseRegistry.revokeSession(spawned.sessionId, "role_spawn_not_persisted", engine.now());
      }
      engine.markAgentIntentionallyArchived(spawned.agentRef);
      await engine.deps.driver.archiveAgent(spawned.agentRef).catch(() => undefined);
    }
    return result;
  }

  const member = snapshot.members[input.role];
  if (!member) return failResult({ code: "ERR_NOT_FOUND", message: `Role "${input.role}" not found in run "${input.runId}"` });
  if (input.action === "upgrade") {
    if (member.state === "retired") return failResult({ code: "ERR_INVALID_STATE", message: `Role "${input.role}" is retired` });
    if (member.tier === input.targetTier) return failResult({ code: "ERR_INVALID_STATE", message: `Role "${input.role}" is already at tier "${input.targetTier}"` });
    const resolved = await resolveRoleRoute(engine, snapshot, input.role, input.targetTier);
    if ("error" in resolved) return failResult(resolved.error);
    const lease = member.activeAttemptId ? snapshot.leases[member.activeAttemptId] : undefined;
    let spawned: { agentRef: AgentRef; degraded: string[]; endpoint: RouteEndpoint; sessionId: string | null };
    try {
      spawned = await spawnRoleAgent(engine, snapshot, input.role, resolved.tierSpec, resolved.instructions, resolved.route, resolved.routes, lease?.worktreePath ?? snapshot.repoRoot, "");
    } catch (error) {
      return failResult({ code: "ERR_INVALID_STATE", message: `Failed to upgrade role "${input.role}": ${errorMessage(error)}` });
    }
    const oldAgent = member.agentRef;
    let revokedAttemptId: string | null = null;
    let shouldAdvance = false;
    const result = await mutate(engine, input.runId, callerRef, (state, now) => {
      revokedAttemptId = null;
      shouldAdvance = false;
      const current = state.members[input.role];
      if (!current || !agentRefEquals(current.agentRef, oldAgent)) return { error: { code: "ERR_INVALID_STATE", message: `Role "${input.role}" changed concurrently` } };
      let next = state;
      const events: OrchEvent[] = [];
      if (current.activeTaskId && current.activeAttemptId) {
        const revoked = revokeActiveLease(next, current.activeTaskId, `role_upgraded:${input.role}:${input.reason}`, now);
        if (revoked.ok) {
          next = revoked.value.state;
          events.push(...revoked.value.events);
          revokedAttemptId = current.activeAttemptId;
        }
      }
      const evt = appendEvent(next, now, { type: "role.upgraded", role: input.role, fromTier: current.tier, toTier: input.targetTier, newAgentRef: spawned.agentRef });
      events.push(evt.event);
      const upgraded: MemberRecord = {
        ...current, ...memberModelFields(spawned.endpoint), tier: input.targetTier,
        agentRef: spawned.agentRef, transportMode: resolved.route.transportMode,
        state: "idle", activeTaskId: null, activeAttemptId: null, degradedCapabilities: spawned.degraded,
        spawnedAt: now, lastSeenAt: now,
      };
      shouldAdvance = true;
      return { state: { ...evt.state, members: { ...evt.state.members, [input.role]: upgraded } }, events, advance: false, data: { runId: state.runId, role: input.role, fromTier: current.tier, toTier: input.targetTier, newAgentRef: spawned.agentRef, member: upgraded } };
    });
    if (result.isError) {
      if (spawned.sessionId) {
        engine.leaseRegistry.revokeSession(spawned.sessionId, "role_upgrade_not_persisted", engine.now());
      }
      engine.markAgentIntentionallyArchived(spawned.agentRef);
      await engine.deps.driver.archiveAgent(spawned.agentRef).catch(() => undefined);
    } else {
      if (revokedAttemptId) {
        engine.releaseLeaseTier(revokedAttemptId);
      }
      engine.leaseRegistry.revokeByAgent(
        oldAgent,
        `role_upgraded:${input.role}:${input.reason}`,
        engine.now(),
      );
      engine.markAgentIntentionallyArchived(oldAgent);
      await engine.deps.driver.archiveAgent(oldAgent).catch(() => undefined);
      if (shouldAdvance) {
        await engine.advanceRun(input.runId);
      }
    }
    return result;
  }

  if (member.state === "retired") return failResult({ code: "ERR_INVALID_STATE", message: `Role "${input.role}" is already retired` });
  const oldAgent = member.agentRef;
  let revokedAttemptId: string | null = null;
  let shouldAdvance = false;
  const result = await mutate(engine, input.runId, callerRef, (state, now) => {
    revokedAttemptId = null;
    shouldAdvance = false;
    const current = state.members[input.role];
    if (!current) return { error: { code: "ERR_NOT_FOUND", message: `Role "${input.role}" not found` } };
    let next = state;
    const events: OrchEvent[] = [];
    let revokedLease = false;
    if (current.activeTaskId && current.activeAttemptId) {
      const revoked = revokeActiveLease(next, current.activeTaskId, `role_retired:${input.reason ?? "captain"}`, now);
      if (revoked.ok) {
        next = revoked.value.state;
        events.push(...revoked.value.events);
        revokedAttemptId = current.activeAttemptId;
        revokedLease = true;
      }
    }
    const evt = appendEvent(next, now, { type: "role.retired", role: input.role, ...(input.reason !== undefined ? { reason: input.reason } : {}) });
    events.push(evt.event);
    const retired: MemberRecord = { ...(next.members[input.role] ?? current), state: "retired", activeTaskId: null, activeAttemptId: null, lastSeenAt: now };
    shouldAdvance = revokedLease;
    return { state: { ...evt.state, members: { ...evt.state.members, [input.role]: retired } }, events, advance: false, data: { runId: state.runId, role: input.role, status: "retired", revokedLease } };
  });
  if (!result.isError) {
    if (revokedAttemptId) {
      engine.releaseLeaseTier(revokedAttemptId);
    }
    const retireReason = `role_retired:${input.reason ?? "captain"}`;
    const retireTs = engine.now();
    engine.leaseRegistry.revokeByRole(input.runId, input.role, retireReason, retireTs);
    engine.leaseRegistry.revokeByAgent(oldAgent, retireReason, retireTs);
    engine.markAgentIntentionallyArchived(oldAgent);
    await engine.deps.driver.archiveAgent(oldAgent).catch(() => undefined);
    if (shouldAdvance) {
      await engine.advanceRun(input.runId);
    }
  }
  return result;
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
    const tasks = Object.values(loaded.state.tasks).filter((t) => (input.status === undefined || t.status === input.status) && (input.role === undefined || t.role === input.role));
    return successResult({ runId: input.runId, tasks, count: tasks.length });
  }
  if (input.action === "detail") {
    const loaded = await getAuthorized(engine, input.runId, callerRef);
    if (loaded.failure || !loaded.state) return loaded.failure ?? failResult({ code: "ERR_NOT_FOUND", message: "Run not found" });
    const state = loaded.state;
    const task = state.tasks[input.taskId];
    if (!task) return failResult({ code: "ERR_NOT_FOUND", message: `Task "${input.taskId}" not found` });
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
  if (input.action === "add") {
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
    const topology = await engine.resolveRunTopology(pre).catch(() => null);
    const templateDefaultIsolation = buildTemplateDefaultIsolationMap(
      topology,
      input.tasks as NewTaskInput[],
    );
    const addCtx = templateDefaultIsolation ? { templateDefaultIsolation } : undefined;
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
        const templateIso =
          (t.id ? templateDefaultIsolation?.[t.id] : undefined) ??
          templateDefaultIsolation?.[t.role];
        const effectiveIso =
          t.isolation ??
          resolveDefaultIsolation(mode, t.kind, undefined, false, undefined, templateIso);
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
    const addRes = await mutate(engine, input.runId, callerRef, (state, now) => {
      const verified = resolveVerifyForTasks(state.mode, input.tasks as NewTaskInput[]);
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
      const mutRes = await mutate(engine, input.runId, callerRef, (state, now) => {
        revokedAgentRef = null;
        revokedAttemptId = undefined;
        amendedTaskId = undefined;
        shouldAdvance = false;
        const { action: _ignored, ...patch } = input;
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
          engine.clearFallbackState(input.runId, amendedTaskId);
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
              engine.releaseLeaseTier(attemptIdToRelease);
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
  const action = input.action;
  let revokedAgentRef: AgentRef | null = null;
  let revokedAttemptId: string | null = null;
  let revokedAt: number | null = null;
  let shouldAdvance = false;
  const res = await engine.runWithAbortBarrier(input.runId, async () => {
    const mutRes = await mutate(engine, input.runId, callerRef, (state, now) => {
      revokedAgentRef = null;
      revokedAttemptId = null;
      revokedAt = null;
      shouldAdvance = false;
      const task = state.tasks[input.taskId];
      if (!task) return { error: { code: "ERR_NOT_FOUND", message: `Task "${input.taskId}" not found` } };
      if (action === "cancel" && (task.status === "done" || task.status === "cancelled")) {
        return { error: { code: "ERR_INVALID_STATE", message: `Cannot cancel task in status "${task.status}"`, details: { status: task.status } } };
      }
      if (action === "reassign" && TERMINAL_TASK.has(task.status)) {
        return { error: { code: "ERR_INVALID_STATE", message: `Cannot reassign task in status "${task.status}"`, details: { status: task.status } } };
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
        updated = { ...current, role: input.targetRole, status, contractRevision: current.contractRevision + 1, updatedAt: now };
      }
      const evt = appendEvent(next, now, { type: "task.amended", taskId: updated.id, contractRevision: updated.contractRevision });
      events.push(evt.event);
      next = { ...evt.state, tasks: { ...evt.state.tasks, [updated.id]: updated } };
      shouldAdvance = true;
      return {
        state: next, events, advance: false,
        data: action === "cancel"
          ? { runId: state.runId, taskId: input.taskId, task: updated, status: "cancelled", reason: input.reason }
          : { runId: state.runId, taskId: input.taskId, task: updated, fromRole: task.role, targetRole: input.targetRole, reason: input.reason },
      };
    });
    if (!mutRes.isError) {
      engine.clearFallbackState(input.runId, input.taskId);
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
            engine.releaseLeaseTier(attemptIdToRelease);
            engine.leaseRegistry.unbindByAttempt(input.runId, attemptIdToRelease, {
              now: revokedAt ?? engine.now(),
            });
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
    if (state.status === "closed") {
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
  if (input.action === "list") {
    const loaded = await getAuthorized(engine, input.runId, callerRef);
    if (loaded.failure || !loaded.state) return loaded.failure ?? failResult({ code: "ERR_NOT_FOUND", message: "Run not found" });
    const policy = MODE_POLICY_TABLE[loaded.state.mode];
    if (!policy.allowSharedNotes) {
      return failResult({
        code: "ERR_TIER_LIMIT",
        message: `${policy.tier} (${loaded.state.mode}) does not enable SharedNotes; escalate to L1 (delegation) or L2 (team)`,
        details: { mode: loaded.state.mode, tier: policy.tier, feature: "sharedNotes", recommendedMode: "delegation" },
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
        message: `${policy.tier} (${loaded.state.mode}) does not enable SharedNotes; escalate to L1 (delegation) or L2 (team)`,
        details: { mode: loaded.state.mode, tier: policy.tier, feature: "sharedNotes", recommendedMode: "delegation" },
      });
    }
    const meta = loaded.state.sharedNotes[input.key];
    if (!meta) return failResult({ code: "ERR_NOT_FOUND", message: `Shared note "${input.key}" not found` });
    const body = await engine.deps.store.readSharedNote(input.runId, input.key);
    if (body === null) return failResult({ code: "ERR_NOT_FOUND", message: `Shared note "${input.key}" body not found` });
    return successResult({ runId: input.runId, meta, body });
  }
  const bytes = Buffer.byteLength(input.body, "utf8");
  if (bytes > SHARED_NOTE_MAX_BYTES) {
    return failResult({
      code: "ERR_CONTRACT_VIOLATION",
      message: `Shared note "${input.key}" exceeds maximum size (${bytes} > ${SHARED_NOTE_MAX_BYTES} bytes)`,
      details: { key: input.key, bytes, maxBytes: SHARED_NOTE_MAX_BYTES },
    });
  }
  return await mutate(engine, input.runId, callerRef, async (state, now) => {
    const policy = MODE_POLICY_TABLE[state.mode];
    if (!policy.allowSharedNotes) {
      return {
        error: {
          code: "ERR_TIER_LIMIT",
          message: `${policy.tier} (${state.mode}) does not enable SharedNotes; escalate to L1 (delegation) or L2 (team)`,
          details: { mode: state.mode, tier: policy.tier, feature: "sharedNotes", recommendedMode: "delegation" },
        },
      };
    }
    if (state.status === "closed") {
      return { error: { code: "ERR_INVALID_STATE", message: `Run "${state.runId}" is closed` } };
    }
    const metaRes = recordSharedNoteMeta(
      state,
      {
        key: input.key,
        title: input.title,
        authorRole: "captain",
        bytes,
        ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      },
      now,
    );
    if (!metaRes.ok) return { error: metaRes.error };
    await engine.deps.store.writeSharedNote(input.runId, input.key, input.body);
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
            message: `${policy.tier} (${state.mode}) does not enable MergeQueue; escalate to L3 (contract)`,
            details: { mode: state.mode, tier: policy.tier, feature: "mergeQueue", recommendedMode: "contract" },
          },
        };
      }
      if (state.status !== "active") {
        return { error: { code: "ERR_INVALID_STATE", message: `Cannot enqueue merge while run "${state.runId}" is "${state.status}" (expected "active")`, details: { status: state.status } } };
      }
      const task = state.tasks[input.taskId];
      if (!task) return { error: { code: "ERR_NOT_FOUND", message: `Task "${input.taskId}" not found` } };
      const effectiveQuorum = resolveEffectiveReviewQuorum(state.mode, task, state.runOverlay);
      if (
        (policy.requireIndependentReviewForMerge || effectiveQuorum > 1) &&
        isMergeableTaskKind(task.kind) &&
        !hasIndependentReviewPass(state, task)
      ) {
        return {
          error: {
            code: "ERR_TIER_LIMIT",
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
            message: `${policy.tier} (${state.mode}) does not enable MergeQueue; escalate to L3 (contract)`,
            details: { mode: state.mode, tier: policy.tier, feature: "mergeQueue", recommendedMode: "contract" },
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
          message: `${policy.tier} (${state.mode}) does not enable MergeQueue; escalate to L3 (contract)`,
          details: { mode: state.mode, tier: policy.tier, feature: "mergeQueue", recommendedMode: "contract" },
        },
      };
    }
    if (state.status !== "active") {
      return { error: { code: "ERR_INVALID_STATE", message: `Cannot resolve merge while run "${state.runId}" is "${state.status}" (expected "active")`, details: { status: state.status } } };
    }
    const entry = state.mergeQueue.find((e) => e.id === input.entryId);
    if (!entry) return { error: { code: "ERR_NOT_FOUND", message: `Merge queue entry "${input.entryId}" not found` } };
    if (!["conflict", "smoke_failed", "failed"].includes(entry.status)) {
      return { error: { code: "ERR_INVALID_STATE", message: `Merge entry in status "${entry.status}" does not need integrator handoff` } };
    }
    const integratorRole = input.integratorRole ?? "integrator";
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
      title: `Resolve merge failure for ${entry.taskId}`, objective: entry.error ?? `Merge entry "${entry.id}" needs manual integration resolution.`,
      role: integratorRole, kind: "integration", grade: "contract", difficulty: "M", inScope,
      outOfScope: [], acceptance: ["Resolve the merge conflict or smoke failure and verify the integration"],
      verifyCommands: [...state.integrationSmokeCommands], after: [], maxRepairRounds: 2, planApprovalRequired: false,
    }], now);
    if (!added.ok) return { error: added.error };
    const nextQueue = added.value.state.mergeQueue.map((e) => e.id === entry.id ? { ...e, status: "aborted" as const, error: `Handed to integrator role "${integratorRole}"`, updatedAt: now } : e);
    return { state: { ...added.value.state, mergeQueue: nextQueue }, events: added.value.events, advance: true, data: { runId: state.runId, entryId: entry.id, status: "aborted", integratorRole, addedTaskIds: added.value.addedIds } };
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
    set_mode: '{ action:"set_mode", runId, mode:"none"|"delegation"|"team"|"contract" }',
    set_merge_strategy: '{ action:"set_merge_strategy", runId, mergeStrategy:"rebase"|"merge" }',
  },
  orch_role: {
    spawn: '{ action:"spawn", runId, role, tier?, instructions? }',
    upgrade: '{ action:"upgrade", runId, role, targetTier, reason }',
    retire: '{ action:"retire", runId, role, reason? }',
    list: '{ action:"list", runId }',
  },
  orch_tasks: {
    add: '{ action:"add", runId, tasks:[{ kind, title, objective, role, grade?, after?, difficulty?, whyNotSplittable?, inScope?, acceptance?, verifyCommands?, isolation?, reviewedTaskId?, ... }] }',
    amend: '{ action:"amend", runId, taskId, inScope?, outOfScope?, acceptance?, verifyCommands?, objective?, after?, role? }',
    reassign: '{ action:"reassign", runId, taskId, targetRole, reason }',
    cancel: '{ action:"cancel", runId, taskId, reason }',
    park: '{ action:"park", runId, taskId, reason, waitingForTaskIds? }',
    unpark: '{ action:"unpark", runId, taskId, reason? }',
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
  // Compat alias: normalize legacy `team` -> `teamName` on orch_run(create) when
  // explicit non-empty `teamName` is absent (explicit `teamName` always wins).
  let normalizedInput: unknown = rawInput;
  if (name === "orch_run" && isPlainRecord(rawInput) && rawInput.action === "create") {
    const hasTeamName =
      typeof rawInput.teamName === "string" && rawInput.teamName.trim().length > 0;
    const legacyTeam =
      typeof rawInput.team === "string" && rawInput.team.trim().length > 0
        ? rawInput.team.trim()
        : undefined;
    if (!hasTeamName && legacyTeam !== undefined) {
      normalizedInput = { ...rawInput, teamName: legacyTeam };
    }
  }
  // Reject forbidden `runOverlay.tiers[tier].toolPolicy` BEFORE Zod strips unknown keys (RFC §3.1).
  if (
    name === "orch_run" &&
    isPlainRecord(normalizedInput) &&
    normalizedInput.action === "create" &&
    isPlainRecord(normalizedInput.runOverlay) &&
    isPlainRecord(normalizedInput.runOverlay.tiers)
  ) {
    for (const [tierId, spec] of Object.entries(normalizedInput.runOverlay.tiers)) {
      if (isPlainRecord(spec) && Object.prototype.hasOwnProperty.call(spec, "toolPolicy")) {
        const res = failResult({
          code: "ERR_CONTRACT_VIOLATION",
          message: `RunOverlay tier "${tierId}" cannot override toolPolicy`,
          details: { reason: "ERR_TOOL_POLICY_OVERRIDE_FORBIDDEN", tier: tierId },
        });
        return applyRemediation(
          res,
          remediateCaptainError(null, name, "create", {
            code: "ERR_CONTRACT_VIOLATION",
            message: `RunOverlay tier "${tierId}" cannot override toolPolicy`,
            details: { reason: "ERR_TOOL_POLICY_OVERRIDE_FORBIDDEN", tier: tierId },
          }),
        );
      }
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
        case "orch_role": return await handleRole(engine, parsed.data as OrchRoleInput, callerRef);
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
