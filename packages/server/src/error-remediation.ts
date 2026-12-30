import {
  CAPTAIN_TOOL_NAMES,
  ERROR_HINT_MAX_CHARS,
  ERROR_NEXT_STEPS_MAX,
  MEMBER_TOOL_NAMES,
  SHARED_NOTE_MAX_BYTES,
  getDefaultRemediation,
  sanitizeHintText,
  sanitizeRemediation,
  type AgentRef,
  type RunState,
  type TaskContract,
} from "@baton/protocol";

export interface RemediableError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
  hint?: string;
  nextSteps?: string[];
}

export interface RemediationCaller {
  role?: string;
  attemptId?: string;
  taskId?: string;
  runId?: string;
  callerRef?: AgentRef;
}

export interface RemediationResult {
  hint: string;
  nextSteps: string[];
  message?: string;
  details?: Record<string, unknown>;
}

const MAX_CONTEXT_IDS = 8;
const ALL_CAPTAIN_TOOLS = [...CAPTAIN_TOOL_NAMES].join(", ");
const ALL_MEMBER_TOOLS = [...MEMBER_TOOL_NAMES].join(", ");
const AUTHORIZATION_BOUNDARY_CODES = new Set([
  "ERR_PERMISSION_DENIED",
  "ERR_LEASE_REVOKED",
]);

function isAuthorizationBoundaryCode(code: string): boolean {
  return AUTHORIZATION_BOUNDARY_CODES.has(code);
}

function capList(values: readonly string[]): string[] {
  return values.slice(0, MAX_CONTEXT_IDS);
}

function sortedKeys(record: Record<string, unknown> | undefined): string[] {
  return capList(Object.keys(record ?? {}).sort());
}

function refEquals(a: AgentRef | undefined, b: AgentRef): boolean {
  return Boolean(
    a &&
      a.hostId === b.hostId &&
      a.workspaceId === b.workspaceId &&
      a.agentId === b.agentId,
  );
}

function resolveCaller(
  state: RunState | null | undefined,
  caller: string | AgentRef | RemediationCaller | null | undefined,
): RemediationCaller {
  if (!caller) return {};
  if (typeof caller === "string") {
    if (state?.members[caller]) return { role: caller };
    if (state?.leases[caller]) return { attemptId: caller };
    return {};
  }
  const obj = caller as RemediationCaller & Partial<AgentRef>;
  const info: RemediationCaller = {
    role: obj.role,
    attemptId: obj.attemptId,
    taskId: obj.taskId,
    runId: obj.runId,
  };
  const ref =
    obj.callerRef ??
    (typeof obj.hostId === "string" &&
    typeof obj.workspaceId === "string" &&
    typeof obj.agentId === "string"
      ? (obj as AgentRef)
      : undefined);
  if (ref && state) {
    for (const member of Object.values(state.members)) {
      if (refEquals(member.agentRef, ref)) {
        info.role = info.role ?? member.role;
        if (!info.attemptId && member.activeAttemptId) {
          info.attemptId = member.activeAttemptId;
        }
      }
    }
  }
  return info;
}

function parseQuoted(message: string, patterns: RegExp[]): string | undefined {
  for (const pattern of patterns) {
    const match = pattern.exec(message);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

function detailsString(
  details: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = details?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function buildContext(
  state: RunState | null | undefined,
  taskId?: string,
  attemptId?: string,
): Record<string, unknown> | undefined {
  if (!state) return undefined;
  const task: TaskContract | undefined = taskId ? state.tasks[taskId] : undefined;
  const tiers = capList(
    [
      ...new Set([
        ...Object.keys(state.teamTopology?.tiers ?? {}),
        ...Object.values(state.members).map((member) => member.tier),
      ]),
    ].sort(),
  );
  const context: Record<string, unknown> = {
    runId: state.runId,
    runStatus: state.status,
    taskIds: capList(sortedKeys(state.tasks)),
    roles: capList(Object.keys(state.members).sort()),
    tiers,
    noteKeys: capList(sortedKeys(state.sharedNotes)),
    mergeEntryIds: capList(state.mergeQueue.map((entry) => entry.id)),
  };
  if (taskId) {
    context.taskId = taskId;
    if (task) {
      context.taskStatus = task.status;
      context.planStatus = task.plan?.status ?? "missing";
      context.activeAttemptId = task.activeAttemptId ?? null;
      context.unfinishedDependencies = capList(
        task.after.filter((depId) => state.tasks[depId]?.status !== "done"),
      );
    }
  }
  if (attemptId) context.attemptId = attemptId;
  return context;
}

function idsOrNone(ids: readonly string[]): string {
  return ids.length > 0 ? ids.join(", ") : "none";
}

function remediationForRole(
  role: "captain" | "member",
  tool: string,
  action: string,
  state: RunState | null | undefined,
  info: RemediationCaller,
  error: RemediableError,
): RemediationResult {
  const fallback = getDefaultRemediation(error.code);
  const details = error.details ?? {};
  const message = error.message;
  const restricted = isAuthorizationBoundaryCode(error.code);
  const taskId =
    detailsString(details, "taskId") ??
    info.taskId ??
    parseQuoted(message, [
      /Task "([^"]+)"/,
      /Review task "([^"]+)"/,
      /review task "([^"]+)"/,
      /Reviewed task "([^"]+)"/,
      /task "([^"]+)"/,
    ]);
  const attemptId = restricted
    ? detailsString(details, "attemptId") ?? info.attemptId
    : detailsString(details, "attemptId") ??
      detailsString(details, "activeAttemptId") ??
      info.attemptId;
  const runId =
    detailsString(details, "runId") ??
    info.runId ??
    parseQuoted(message, [/Run "([^"]+)"/, /run "([^"]+)"/]) ??
    state?.runId;
  const roleName =
    info.role ??
    (role === "captain"
      ? "captain"
      : parseQuoted(message, [/Role "([^"]+)"/, /role "([^"]+)"/]));
  const context = restricted ? undefined : buildContext(state, taskId, attemptId);
  let result: RemediationResult = {
    hint: fallback.hint,
    nextSteps: [...fallback.nextSteps],
  };
  const extra: Record<string, unknown> = {};
  if (context) extra.context = context;
  const markExtra = (updated: RemediationResult): RemediationResult => {
    if (Object.keys(extra).length === 0) return updated;
    return {
      ...updated,
      details: { ...(updated.details ?? {}), ...extra },
    };
  };

  if (typeof details.nextHint === "string" && details.nextHint.trim().length > 0) {
    result.hint = details.nextHint;
  }

  if (error.code === "ERR_NOT_FOUND") {
    const availableTasks = context?.taskIds as string[] | undefined;
    const noteKeys = context?.noteKeys as string[] | undefined;
    const mergeIds = context?.mergeEntryIds as string[] | undefined;
    const roles = context?.roles as string[] | undefined;
    const tiers = context?.tiers as string[] | undefined;
    if (/Shared note/i.test(message) && /not found/i.test(message)) {
      const key = detailsString(details, "key") ?? parseQuoted(message, [/Shared note "([^"]+)"/]) ?? "unknown";
      result = {
        message: `Shared note "${key}" not found. Existing: ${idsOrNone(noteKeys ?? [])}.`,
        hint: `Use an existing shared note key or create it with a body <= ${SHARED_NOTE_MAX_BYTES} bytes; do not retry the missing key.`,
        nextSteps: [
          role === "captain"
            ? "Call orch_note(action=\"list\") to see existing note keys."
            : "Call member_note(action=\"list\") to see existing note keys.",
          "Retry read/write with an exact listed key or create a new note key.",
          `Keep note bodies <= ${SHARED_NOTE_MAX_BYTES} bytes and pass note:<key> refs in reports.`,
        ],
      };
    } else if (/Merge queue entry/i.test(message) && /not found/i.test(message)) {
      const entryId = parseQuoted(message, [/Merge queue entry "([^"]+)"/]) ?? "unknown";
      result = {
        message: `Merge queue entry "${entryId}" not found. Existing: ${idsOrNone(mergeIds ?? [])}.`,
        hint: "Use an existing merge queue entry id from orch_merge(status); do not retry the missing id.",
        nextSteps: [
          "Call orch_merge(action=\"status\", runId) to list merge entries and ids.",
          "Retry with an exact entry id from that list.",
          "If the entry was never enqueued, finish the task and enqueue it again.",
        ],
      };
    } else if (/Team topology/i.test(message) && /not found/i.test(message)) {
      result = {
        message: `Team topology "${state?.teamName ?? "unknown"}" not found; check run topology/teamName via orch_status.`,
        hint: "The run's team topology is missing; verify the configured topology before retrying.",
        nextSteps: [
          "Call orch_status(runId) to inspect the run's teamName and topology.",
          "Use a declared team topology name when creating a new run.",
          "Report a blocker if the run still cannot resolve its topology.",
        ],
      };
    } else if (
      /tier/i.test(message) &&
      /(not found|not declared|no host route binding|no route)/i.test(message)
    ) {
      const missing =
        detailsString(details, "tier") ??
        parseQuoted(message, [/tier "([^"]+)"/i]) ??
        "unknown";
      result = {
        message: `Tier "${missing}" not found; valid tiers: ${idsOrNone(tiers ?? [])}.`,
        hint: `Use a tier declared by the topology (${idsOrNone(tiers ?? [])}); do not retry the missing tier.`,
        nextSteps: [
          "Call orch_role(action=\"list\", runId) or orch_status to inspect available tiers.",
          "Spawn the role with a declared tier/role before messaging it.",
          "Report a blocker if no declared tier matches the requested capability.",
        ],
      };
    } else if (/Role\b/i.test(message) && /not found/i.test(message)) {
      const missing = parseQuoted(message, [/Role "([^"]+)"/]) ?? "unknown";
      result = {
        message: `Role "${missing}" not found; valid roles: ${idsOrNone(roles ?? [])}.`,
        hint: `Use a declared or spawned role (${idsOrNone(roles ?? [])}); spawn it before sending messages.`,
        nextSteps: [
          "Call orch_role(action=\"list\", runId) and orch_status to inspect roles.",
          "Spawn the declared role via orch_role(action=\"spawn\") before messaging it.",
          "Retry with an exact role name from the topology.",
        ],
      };
    } else if (/Run\b/i.test(message) && /not found/i.test(message)) {
      result =
        role === "captain"
          ? {
              message: `Run "${runId ?? "unknown"}" not found for this caller; verify runId.`,
              hint: "No run with this runId for the current caller; list existing runs or create one instead of retrying.",
              nextSteps: [
                "Call orch_status without runId to list existing runs and ids.",
                "Retry with the exact runId or create one via orch_run(action=\"create\", teamName, mode).",
                "Report a blocker if this caller should own an existing run.",
              ],
            }
          : {
              message: `Run "${runId ?? "unknown"}" not found for this caller; verify the bound runId.`,
              hint: "No run matches your bound runId; do not invent run ids and do not retry unchanged.",
              nextSteps: [
                "Use the runId bound to your lease/member prompt; verify via member_task(action=\"show\").",
                "Do not call actions with a guessed runId.",
                "Report a blocker to the Captain if your bound run is missing.",
              ],
            };
    } else if (/Task\b/i.test(message) && /not found/i.test(message)) {
      const available = idsOrNone(availableTasks ?? []);
      result =
        role === "captain"
          ? {
              message: `Task "${taskId ?? "unknown"}" not found. Available: ${available}.`,
              hint: `Use an existing task id from run "${runId ?? "unknown"}" (${available}); do not retry the missing id.`,
              nextSteps: [
                "Call orch_tasks(action=\"list\", runId) to see task ids and statuses.",
                "Retry with an exact task id from that list.",
                "If the task was never added, create it with orch_tasks(action=\"add\").",
              ],
            }
          : {
              message: `Task "${taskId ?? "unknown"}" not found. Available: ${available}.`,
              hint: "Use a task id you own or directly depend on; do not retry the missing id.",
              nextSteps: [
                "Call member_task(action=\"show\", runId, taskId) with an id from your binding or deps.",
                "Ask the Captain to add or assign the task to your role if it is missing.",
                "Report a blocker if the id came from your binding.",
              ],
            };
    } else {
      const available = idsOrNone((availableTasks ?? noteKeys ?? mergeIds ?? []) as string[]);
      result = {
        hint: `Resource "${taskId ?? "requested"}" not found; available ids: ${available}; do not retry unchanged.`,
        nextSteps: [
          "List valid ids via the relevant list/status action.",
          "Retry with an exact listed id or create the resource explicitly.",
          "Report a blocker if the expected resource is absent.",
        ],
      };
    }
    return markExtra(result);
  }

  if (error.code === "ERR_PERMISSION_DENIED") {
    const toolName = detailsString(details, "tool") ?? tool;
    if (/not captain/i.test(message) || /Only Captain owning/i.test(message)) {
      result = {
        message: `Only Captain owning run "${runId ?? "unknown"}" may control it.`,
        hint: "This caller is not the Captain of the run; control actions require the owning Captain identity.",
        nextSteps: [
          "Use the agent identity matching the run's captainRef and agent metadata.",
          "Call orch_status to confirm the run and owning Captain.",
          "Report a blocker if the caller identity mapping is wrong; do not retry unchanged.",
        ],
      };
    } else if (/Caller is not a member/i.test(message)) {
      result = {
        message: `Caller is not a member of run "${runId ?? "unknown"}"; use a role bound to this run.`,
        hint: "Your identity is not bound to this run's roster; retrying unchanged repeats the denial.",
        nextSteps: [
          "Use the agent/role identity bound to the run or inspect bindings with member_task(action=\"show\").",
          "Ask the Captain to confirm your spawn/binding if this call is expected to work.",
          "Report a blocker if your lease identity is stale.",
        ],
      };
    } else if (
      /not available to (?:captain|member) role/i.test(message) ||
      /is not a (?:captain|member) tool/i.test(message)
    ) {
      const allowed = role === "captain" ? ALL_CAPTAIN_TOOLS : ALL_MEMBER_TOOLS;
      result = {
        message: `Tool "${toolName}" belongs to the other role; yours: ${allowed}.`,
        hint: `Tool "${toolName}" is not allowed for your role; use only your role's tools instead of retrying it.`,
        nextSteps: [
          `Use tools available to your role: ${allowed}.`,
          "Map the intent to an allowed tool/action and retry.",
          "Report a blocker if you believe your role binding is wrong.",
        ],
      };
    } else if (/can only inspect|may only inspect/i.test(message)) {
      result = {
        message: `Role "${roleName ?? "member"}" may only inspect its own tasks and direct dependencies.`,
        hint: "This task/plan is outside your role's inspection scope; use your own task or direct dependency ids.",
        nextSteps: [
          "Call member_task(action=\"show\") only for tasks owned by your role or direct dependencies.",
          "Ask the Captain for access or a scope change if you need another task.",
          "Report a blocker if the required task is not visible to you.",
        ],
      };
    } else if (
      /belongs to role|bound to a different agent instance|Lease .* belongs to role/i.test(
        message,
      ) ||
      /Task ".*" belongs to role/i.test(message)
    ) {
      const ownerRole = parseQuoted(message, [
        /belongs to role "([^"]+)"/,
        /belongs to role "([^"]+)", not/,
      ]);
      result = {
        message:
          taskId && ownerRole
            ? `Task "${taskId}" belongs to role "${ownerRole}", not your role "${roleName ?? "member"}".`
            : message,
        hint: "Use the lease/task bound to your own role and agent instance; another role's lease is off-limits.",
        nextSteps: [
          "Call member_task(action=\"show\") to find your active task and attemptId.",
          "Do not claim or complete another role's task or lease.",
          "Report a blocker if your binding/lease ownership looks wrong.",
        ],
      };
    } else if (/Invalid caller identity/i.test(message)) {
      result = {
        message: "Caller identity is invalid; hostId, workspaceId and agentId must be non-empty.",
        hint: "The tool caller identity is incomplete; fix agent metadata/binding before retrying.",
        nextSteps: [
          "Invoke through a bound agent/tool caller with non-empty hostId, workspaceId, agentId.",
          "Check Paseo agent metadata hostId and workspaceId values.",
          "Report a blocker if the runtime cannot supply a valid identity.",
        ],
      };
    } else {
      result = {
        hint: fallback.hint,
        nextSteps: [...fallback.nextSteps],
      };
    }
    return markExtra(result);
  }

  if (error.code === "ERR_LEASE_REVOKED") {
    const hint =
      typeof details.nextHint === "string" && details.nextHint.trim().length > 0
        ? details.nextHint
        : "Lease is revoked or inactive; stop writing and never reuse the stale attemptId.";
    result = {
      message: `Lease "${attemptId ?? detailsString(details, "attemptId") ?? "unknown"}" is revoked or inactive; stop writing and do not reuse it.`,
      hint,
      nextSteps:
        role === "member"
          ? [
              "Call member_task(action=\"show\") to inspect your current attemptId and task status.",
              "Wait for a fresh lease assignment; re-claim only when instructed.",
              "Report a blocker via member_report and stop writing until a fresh lease arrives.",
            ]
          : [
              "Inspect the lease/attempt status before issuing further actions.",
              "Do not reuse the revoked attemptId in any call.",
              "Ask for a fresh lease or reassign the work.",
            ],
    };
    return markExtra(result);
  }

  if (error.code === "ERR_LEASE_CONFLICT") {
    result = {
      message: `Task "${taskId ?? "unknown"}" already leased by "${attemptId ?? "another member"}".`,
      hint: "Another active lease holds this task; re-claiming repeats the same conflict.",
      nextSteps: [
        "Wait for the current lease to be released or revoked; inspect the task with member_task(action=\"show\").",
        "Use member_report(blocker) if reassignment is needed.",
        "Retry claim only after the task is unleased and in todo status.",
      ],
    };
    return markExtra(result);
  }

  if (error.code === "ERR_SELF_REVIEW_FORBIDDEN") {
    result = {
      message: `Role "${roleName ?? "member"}" cannot claim review task "${taskId ?? "unknown"}"; self-review forbidden.`,
      hint: "You cannot review your own work; an independent role must claim the review task.",
      nextSteps: [
        "Report to the Captain via member_report and request an independent reviewer.",
        "Do not claim the review task or call member_verdict for your own work.",
        "Wait for reassignment to a different member.",
      ],
    };
    return markExtra(result);
  }

  if (error.code === "ERR_CONCURRENCY_LIMIT") {
    const isRoster = /maxActiveMembers|Dynamic role template|Roster cap/i.test(message);
    if (isRoster) {
      const max =
        parseQuoted(message, [/maxActiveMembers \((\d+)\)/, /maxInstances \((\d+)\)/]) ??
        parseQuoted(message, [/\((\d+)\)/]);
      result = {
        message: /maxActiveMembers|maxInstances/.test(message)
          ? `Roster cap reached (max=${max ?? "?"}); ${message}`
          : `Roster cap reached (max=${max ?? "?"}); wait for a slot before spawning.`,
        hint: "Active roster/dynamic-role cap reached; spawning again repeats the concurrency error.",
        nextSteps: [
          "Wait for an active member to finish/retire to free a slot before spawning.",
          "Ask the user to adjust maxActiveMembers/maxInstances if more capacity is required.",
          "Use idle members or reassign tasks instead of looping spawn retries.",
        ],
      };
    } else {
      const tier = detailsString(details, "tier") ?? parseQuoted(message, [/tier "([^"]+)"/]) ?? "unknown";
      const max = details.maxConcurrency ?? parseQuoted(message, [/max=(\d+)/]);
      result = {
        message: `Tier "${tier}" limit reached (max=${max ?? "?"}); task not claimed.`,
        hint: "Concurrency cap reached for this tier; retrying claim immediately repeats the failure.",
        nextSteps: [
          "Finish or release an active task to free a slot in your tier, then wait.",
          "Ask the Captain via member_report(blocker) to raise concurrency or reassign the task.",
          "Do not loop claim retries while the tier cap is full.",
        ],
      };
    }
    return markExtra(result);
  }

  if (error.code === "ERR_TIER_LIMIT") {
    const mode = detailsString(details, "mode") ?? state?.mode ?? "unknown";
    const tier = detailsString(details, "tier") ?? "";
    const recommendedMode =
      detailsString(details, "recommendedMode") ??
      (mode === "none" ? "delegation" : mode === "delegation" ? "team" : mode === "team" ? "contract" : undefined);
    const reason = detailsString(details, "reason");
    const isMember = role === "member";
    if (reason === "independent_review_required") {
      result = {
        message: error.message,
        hint: `L3 (contract) requires a heterogeneous independent review(pass) before enqueueing "${taskId ?? "task"}" into MergeQueue.`,
        nextSteps: isMember
          ? [
              "Report to the Captain via member_report that an independent review task is required before merging.",
              "Do not retry the blocked action or review your own task.",
              "Wait for Captain confirmation or review completion.",
            ]
          : [
              `Add an independent review task targeting "${taskId ?? "<taskId>"}" via orch_tasks(action="add", kind="review", reviewedTaskId="${taskId ?? "<taskId>"}").`,
              "Wait for member_verdict(verdict=\"pass\") from a different role than the author.",
              "Do not retry orch_merge(enqueue) before review passes.",
            ],
      };
    } else if (mode === "delegation" || tier === "L1") {
      const targetMode = recommendedMode === "contract" ? "contract" : "team";
      const targetLabel = targetMode === "contract" ? "L3 (contract)" : "L2 (team)";
      result = {
        message: error.message,
        hint: "L1 (delegation) limits runs to <=4 active light tasks, <=1 concurrent writer, shared-soft/read-only isolation, allows SharedNotes, and disables worktree, review, and MergeQueue.",
        nextSteps: isMember
          ? [
              `Report to the Captain via member_report(kind="blocker") to request escalating the run from L1 (delegation) to ${targetLabel}.`,
              "Avoid tier-restricted features (worktree, review, MergeQueue) while in L1 (delegation); SharedNotes is allowed.",
              "Wait for the Captain to escalate or reassign the task before retrying.",
            ]
          : [
              `Call orch_run(action="set_mode", runId="${runId ?? "<runId>"}", mode="${targetMode}") to escalate to ${targetLabel}.`,
              "Or keep the run within L1 limits (<=4 active light tasks, <=1 concurrent writer, SharedNotes allowed, no worktree/review/merge).",
              "Inspect current tierPolicy via orch_status(runId) before retrying.",
            ],
      };
    } else if (mode === "team" || tier === "L2") {
      result = {
        message: error.message,
        hint: "L2 (team) runs in-place in shared-soft (<=3 concurrent writers gated by inScope mutex) with SharedNotes and review allowed, and forbids worktree and MergeQueue; escalate to L3 (contract) for worktree/MergeQueue.",
        nextSteps: isMember
          ? [
              "Report to the Captain via member_report(kind=\"blocker\") to request escalating the run from L2 (team) to L3 (contract).",
              "Use shared-soft/remote-env/remote-git isolation and avoid worktree or MergeQueue while in L2 (team).",
              "Wait for the Captain to escalate or amend the task before retrying.",
            ]
          : [
              `Call orch_run(action="set_mode", runId="${runId ?? "<runId>"}", mode="contract") to escalate to L3 (contract).`,
              "Or keep the run in-place under L2 (shared-soft, <=3 concurrent writers with inScope mutex, no worktree/MergeQueue).",
              "Inspect current tierPolicy via orch_status(runId) before retrying.",
            ],
      };
    } else if (mode === "none" || tier === "L0") {
      result = {
        message: error.message,
        hint: "L0 (none) forbids orchestration tasks, SharedNotes, and MergeQueue; escalate to L1 (delegation) or L2 (team).",
        nextSteps: isMember
          ? [
              "Report to the Captain via member_report(kind=\"blocker\") to request escalating the run from L0 (none) to L1 (delegation) or L2 (team).",
              "Do not retry task claims or SharedNotes while the run mode is \"none\".",
              "Wait for the Captain to change the run tier before continuing.",
            ]
          : [
              `Call orch_run(action="set_mode", runId="${runId ?? "<runId>"}", mode="delegation") for quick light tasks.`,
              `Or call orch_run(action="set_mode", runId="${runId ?? "<runId>"}", mode="team") for multi-task collaboration.`,
              "Do not retry under mode=\"none\".",
            ],
      };
    } else if (mode === "contract" || tier === "L3") {
      result = {
        message: error.message,
        hint: "L3 (contract) requires phase-2 write tasks to use grade='contract' and isolation in [worktree, remote-env, remote-git] (shared-soft forbidden).",
        nextSteps: isMember
          ? [
              "Report to the Captain via member_report(kind=\"blocker\") that this task violates L3 (contract) grade/isolation requirements.",
              "Do not retry claiming or editing in shared-soft under L3 (contract).",
              "Wait for the Captain to amend or promote the task to contract with isolated worktree.",
            ]
          : [
              "Set grade='contract' and isolation='worktree' (or 'remote-env'/'remote-git') for write tasks.",
              "Keep phase-1 research/architecture/skeleton tasks as read-only or light.",
              "Retry with a contract-compliant task definition instead of repeating the rejected call.",
            ],
      };
    } else {
      result = {
        message: error.message,
        hint: fallback.hint,
        nextSteps: isMember
          ? [
              `Report to the Captain via member_report(kind="blocker") to request tier escalation${recommendedMode ? ` to "${recommendedMode}"` : ""}.`,
              "Avoid retrying the tier-restricted action unchanged.",
              "Wait for the Captain to update the run mode or reassign the task.",
            ]
          : recommendedMode
            ? [
                `Call orch_run(action="set_mode", runId="${runId ?? "<runId>"}", mode="${recommendedMode}") to escalate.`,
                "Inspect current tierPolicy via orch_status(runId).",
                "Do not retry the blocked action unchanged.",
              ]
            : [...fallback.nextSteps],
      };
    }
    return markExtra(result);
  }

  if (error.code === "ERR_INVALID_STATE") {
    if (details.blockers && typeof details.blockers === "object") {
      const fromMode = detailsString(details, "from") ?? state?.mode ?? "unknown";
      const toMode = detailsString(details, "to") ?? "target";
      const blockerMap = details.blockers as Record<string, unknown>;
      const blockerSummary = Object.entries(blockerMap)
        .filter(([, v]) => Array.isArray(v) && v.length > 0)
        .map(([k, v]) => `${k}=${(v as unknown[]).length}`)
        .join(", ");
      const isUpgradeToL3 = toMode === "contract";
      const hasSharedSoft =
        Array.isArray(blockerMap.sharedSoftWriteLeases) &&
        blockerMap.sharedSoftWriteLeases.length > 0;
      const hasIncompatible =
        Array.isArray(blockerMap.incompatibleTasks) &&
        blockerMap.incompatibleTasks.length > 0;
      const upgradeHint =
        hasSharedSoft && !hasIncompatible
          ? `Cannot escalate from "${fromMode}" to "contract" while shared-soft write leases are active (${blockerSummary}).`
          : hasIncompatible && !hasSharedSoft
            ? `Cannot escalate from "${fromMode}" to "contract" while incompatible phase-2 write tasks remain (${blockerSummary}).`
            : `Cannot escalate from "${fromMode}" to "contract" until upgrade blockers clear (${blockerSummary}).`;
      const upgradeFirstStep =
        hasSharedSoft && !hasIncompatible
          ? "Wait for or cancel/release all in-flight shared-soft write tasks listed in details.blockers.sharedSoftWriteLeases."
          : hasIncompatible && !hasSharedSoft
            ? "Promote, amend non-empty inScope/worktree isolation, or cancel/complete tasks in details.blockers.incompatibleTasks."
            : "Clear details.blockers.sharedSoftWriteLeases (wait/cancel/release) and incompatibleTasks (promote, amend inScope/worktree, or cancel).";
      result = {
        message: error.message,
        hint: isUpgradeToL3
          ? upgradeHint
          : `Cannot downgrade from "${fromMode}" to "${toMode}" while dirty state remains (${blockerSummary}).`,
        nextSteps: isUpgradeToL3
          ? [
              upgradeFirstStep,
              "Verify zero remaining shared-soft write leases and incompatible tasks via orch_status(runId, includeTasks=true).",
              `Retry orch_run(action="set_mode", runId="${runId ?? "<runId>"}", mode="contract") once clean.`,
            ]
          : [
              "Finish or cancel active worktrees, contract leases, and pending reviews listed in details.blockers.",
              "Drain or abort pending MergeQueue entries so mergeQueue is clear.",
              `Retry orch_run(action="set_mode", runId="${runId ?? "<runId>"}", mode="${toMode}") once blockers are zero.`,
            ],
      };
      return markExtra(result);
    }
    const runStateMatch =
      /while run\s+"([^"]+)"\s+is\s+"([a-z_]+)"/i.exec(message) ??
      /Run\s+"([^"]+)"\s+is\s+(paused|closed|draft|awaiting_brief)\b/i.exec(message);
    const runStatus = runStateMatch
      ? (runStateMatch[2] ?? "").toLowerCase()
      : /run.*\b(?:paused|closed|draft|awaiting_brief)\b/i.test(message)
        ? state?.status
        : undefined;
    if (
      runStatus === "paused" ||
      runStatus === "closed" ||
      runStatus === "draft" ||
      runStatus === "awaiting_brief"
    ) {
      if (runStatus === "paused") {
        result = {
          message: `Run "${runId ?? "unknown"}" is paused; action blocked.`,
          hint: "This run is paused; retrying the action fails until the run is resumed.",
          nextSteps:
            role === "captain"
              ? [
                  "Call orch_run(action=\"resume\", runId) to resume; apply resume_wake only if the pause policy requires it.",
                  "Do not retry the blocked action while status is paused.",
                  "Report a blocker if the pause reason is unexpected.",
                ]
              : [
                  "Stop writing and do not retry this action while the run is paused.",
                  "Report a blocker/question to the Captain via member_report and end the turn.",
                  "Wait for resume confirmation or a fresh message before continuing.",
                ],
        };
      } else if (runStatus === "closed") {
        result = {
          message: `Run "${runId ?? "unknown"}" is closed; cannot accept action.`,
          hint: "Closed runs cannot be reopened; retrying actions against it will keep failing.",
          nextSteps:
            role === "captain"
              ? [
                  "Do not retry; closed runs cannot be reopened.",
                  "Call orch_status to inspect runs or orch_run(action=\"create\") for new work.",
                  "Report a blocker if the task requires continuation in a new run.",
                ]
              : [
                  "Stop writing; the run is closed and accepts no actions.",
                  "Report a blocker to the Captain with files written and remaining work.",
                  "Do not retry this call.",
                ],
        };
      } else {
        result = {
          message: `Run "${runId ?? "unknown"}" requires brief confirmation and kickoff before actions (status="${runStatus}").`,
          hint: "The run is not active yet; submit/confirm the brief and kick off before dispatching or claiming.",
          nextSteps:
            role === "captain"
              ? [
                  "Submit the brief via orch_run(action=\"brief\", runId) and get real user confirmation.",
                  "Call orch_run(action=\"kickoff\", runId) once the brief is user-confirmed.",
                  "Do not dispatch tasks until the run status is active.",
                ]
              : [
                  "The run is not active yet; do not claim or write and do not retry.",
                  "Report a blocker to the Captain and end the turn.",
                  "Wait for an active run notification before continuing.",
                ],
        };
      }
      return markExtra(result);
    }
    if (/review task/i.test(message) && /member_task\(done\)|cannot be completed/i.test(message)) {
      result = {
        message: `Task "${taskId ?? "unknown"}" is a review task; member_task(done) cannot close it.`,
        hint: "Review tasks must be concluded with member_verdict, never member_task(done).",
        nextSteps: [
          "Call member_verdict({ runId, taskId, attemptId, verdict: \"pass\" | \"needs_revision\" | \"reject\", summary, findings }).",
          "Use your active review lease attemptId; inspect it with member_task(action=\"show\").",
          "Never call member_task(done) to finish a review task.",
        ],
      };
      return markExtra(result);
    }
    if (/is not a review task/i.test(message)) {
      result = {
        message: `Task "${taskId ?? "unknown"}" is not a review task; member_verdict applies only to review tasks.`,
        hint: "member_verdict only closes review tasks; use member_task(done) with evidence for non-review tasks.",
        nextSteps: [
          "Call member_task(action=\"done\", runId, taskId, attemptId, summary, assertions/artifactPaths).",
          "Provide real evidence and artifactPaths under artifacts/<attemptId>/ when required.",
          "Do not call member_verdict for non-review tasks.",
        ],
      };
      return markExtra(result);
    }
    if (/requires an approved plan before completion/i.test(message)) {
      const planStatus =
        detailsString(details, "planStatus") ??
        (context?.planStatus as string | undefined) ??
        "missing";
      result = {
        message: `Task "${taskId ?? "unknown"}" requires an approved plan before completion (planStatus="${planStatus}").`,
        hint: "Submit the plan via member_plan and wait for Captain approval before calling member_task(done).",
        nextSteps: [
          "Call member_plan(action=\"submit\", runId, taskId, attemptId, planText) if no plan exists.",
          "Wait for plan approval; check status with member_plan(action=\"status\", runId, taskId).",
          "Do not call member_task(done) again until plan.status is approved.",
        ],
      };
      extra.planStatus = planStatus;
      return markExtra(result);
    }
    if (/does not require plan approval/i.test(message)) {
      result = {
        message: `Task "${taskId ?? "unknown"}" does not require plan approval.`,
        hint: "This task does not need a plan submission or approval; proceed with the work instead.",
        nextSteps: [
          "Proceed directly with task execution and real evidence.",
          "Call member_task(done) when work and verification are complete.",
          "Do not call member_plan(action=\"submit\") for this task.",
        ],
      };
      return markExtra(result);
    }
    if (/already approved/i.test(message)) {
      result = {
        message: `Plan for task "${taskId ?? "unknown"}" is already approved; no resubmission needed.`,
        hint: "The plan is already approved; resubmitting it repeats the error.",
        nextSteps: [
          "Stop editing the plan; proceed with implementation.",
          "Call member_task(done) with evidence once implementation and verification are complete.",
          "Report a blocker if the approved plan needs revision.",
        ],
      };
      return markExtra(result);
    }
    if (
      /is not ready to claim|has unfinished dependencies/i.test(message) ||
      (action === "claim" && state && taskId && state.tasks[taskId]?.status !== "todo")
    ) {
      const status =
        detailsString(details, "status") ??
        (context?.taskStatus as string | undefined) ??
        "unknown";
      const planStatus = (context?.planStatus as string | undefined) ?? "missing";
      const deps = (context?.unfinishedDependencies as string[] | undefined) ?? [];
      const activeAttemptId = context?.activeAttemptId;
      extra.status = status;
      extra.planStatus = planStatus;
      if (activeAttemptId !== undefined) extra.activeAttemptId = activeAttemptId;
      if (deps.length > 0) extra.unfinishedDependencies = deps;
      if (/has unfinished dependencies/i.test(message)) {
        result = {
          message: `Task "${taskId ?? "unknown"}" cannot be claimed yet (status="${status}"); unfinished dependencies: ${idsOrNone(deps)}.`,
          hint: "Task dependencies are not done; retrying claim fails until they finish.",
          nextSteps: [
            "Inspect dependencies with member_task(action=\"show\"); every dependency must be done.",
            "Wait for dependency tasks to finish; do not loop claim retries.",
            "Ask the Captain to reassign or unblock if dependencies are stalled.",
          ],
        };
      } else {
        result = {
          message: `Task "${taskId ?? "unknown"}" cannot be claimed yet (status="${status}", planStatus="${planStatus}").`,
          hint: "Task is not claimable in its current status; inspect status/activeAttemptId before retrying.",
          nextSteps: [
            "Call member_task(action=\"show\") to inspect status and activeAttemptId.",
            "Claim only a todo task with all dependencies done and no active lease.",
            "If status is doing, wait/report blocker; if done, no claim is needed.",
          ],
        };
      }
      return markExtra(result);
    }
    if (detailsString(details, "reason") === "ERR_INTEGRATION_COMMIT_DRIFT") {
      result = {
        message: error.message,
        hint: "Integration branch advanced concurrently during delivery verification; retry orch_merge(deliver) once.",
        nextSteps: [
          "Inspect the current integration branch via orch_merge(action=\"status\", runId).",
          "Retry orch_merge(action=\"deliver\", runId) to re-verify against the new commit.",
          "Ensure no parallel merge queue advancement is in flight.",
        ],
      };
      return markExtra(result);
    }
    if (detailsString(details, "reason") === "ERR_TARGET_BRANCH_DRIFT") {
      result = {
        message: error.message,
        hint: "Protected target branch moved concurrently during delivery verification; retry orch_merge(deliver) to re-verify against the new target HEAD.",
        nextSteps: [
          "Inspect the updated target branch HEAD before retrying.",
          "Retry orch_merge(action=\"deliver\", runId) to run trial merge and verification against the latest target commit.",
          "Avoid concurrent pushes to the protected target branch during delivery.",
        ],
      };
      return markExtra(result);
    }
    return markExtra(result);
  }

  if (error.code === "ERR_CONTRACT_VIOLATION") {
    const overlayReason = detailsString(details, "reason");
    if (overlayReason === "ERR_UNKNOWN_TIER") {
      const missingTier = detailsString(details, "tier") ?? "unknown";
      result = {
        message: error.message,
        hint: `RunOverlay references unknown tier "${missingTier}"; use a tier declared in the base host route profile.`,
        nextSteps: [
          "Inspect valid tier IDs in the configured host route profile.",
          `Remove or fix runOverlay.tiers["${missingTier}"] and retry orch_run(action="create").`,
          "Never expect RunOverlay to create new global tiers or mutate disk config.",
        ],
      };
    } else if (overlayReason === "ERR_TOOL_POLICY_OVERRIDE_FORBIDDEN") {
      result = {
        message: error.message,
        hint: "RunOverlay cannot override toolPolicy to prevent per-run privilege escalation.",
        nextSteps: [
          "Remove toolPolicy from runOverlay.tiers entries.",
          "Use the workspace/global route configuration when a deliberate policy change is required.",
          "Retry orch_run(action=\"create\") with allowed fields only (host, primary, fallback, maxConcurrency).",
        ],
      };
    } else if (overlayReason === "ERR_HOST_TIER_DISALLOWED") {
      result = {
        message: error.message,
        hint: "Target host policy (worker-only / allowedTiers) disallows this tier binding in RunOverlay.",
        nextSteps: [
          "Choose a host that permits this tier or pick an allowed tier for that host.",
          "Check host policies (role / allowedTiers) in the route profile.",
          "Retry orch_run(action=\"create\") with a compliant host binding.",
        ],
      };
    } else if (/forbids empty verifyCommands|requires non-empty verifyCommands/i.test(message)) {
      result = {
        message: error.message,
        hint: "L3 (contract) forbids explicit empty verifyCommands when verify config or auto-probed commands exist; omit verifyCommands to auto-fill or supply real commands.",
        nextSteps: [
          "Omit verifyCommands to let Baton auto-fill from .baton/verify.yaml or auto-probe.",
          "Or provide explicit non-empty verification commands (typecheck/lint/unit).",
          "Use docs-only scope or read-only/remote-env isolation only when the task genuinely skips code verification.",
        ],
      };
    } else if (/skipReason must be non-empty/i.test(message)) {
      result = {
        message: error.message,
        hint: "Skipping full verification on a protected branch requires a non-empty skipReason for audit logging.",
        nextSteps: [
          "Remove skipFullVerify to run full verification in a temporary detached worktree.",
          "Or provide an explicit non-empty skipReason explaining why verification was bypassed.",
        ],
      };
    } else if (/planText must|non-whitespace/i.test(message)) {
      result = {
        message: "planText must contain non-whitespace text.",
        hint: "A blank plan is rejected; write a concrete plan in planText before resubmitting.",
        nextSteps: [
          "Write a concrete plan covering approach, files, and verification.",
          "Resubmit member_plan(action=\"submit\") with non-whitespace planText.",
          "If plan approval is not required, do not call member_plan.",
        ],
      };
    } else if (/Shared note .*exceeds|exceeds maximum size/i.test(message)) {
      const key = detailsString(details, "key") ?? parseQuoted(message, [/Shared note "([^"]+)"/]) ?? "unknown";
      const bytes = details.bytes ?? parseQuoted(message, [/\((\d+) >/]) ?? "?";
      const maxBytes = details.maxBytes ?? SHARED_NOTE_MAX_BYTES;
      result = {
        message: `Note "${key}" is ${bytes} bytes > ${maxBytes} bytes; nothing was written.`,
        hint: `Shorten or split the note to <= ${maxBytes} bytes; nothing was written and identical retry fails.`,
        nextSteps: [
          "Move long detail into a persisted file/artifact and reference it instead.",
          `Trim or split the note body to <= ${maxBytes} bytes and retry the same key.`,
          "Never resend the oversized payload unchanged.",
        ],
      };
      extra.key = key;
      extra.bytes = bytes;
      extra.maxBytes = maxBytes;
    } else if (/Artifact path .*must stay|must stay inside artifacts/i.test(message)) {
      const artifactPath =
        detailsString(details, "artifactPath") ??
        parseQuoted(message, [/Artifact path "([^"]+)"/]) ??
        "unknown";
      result = {
        message: `Artifact path "${artifactPath}" must stay inside artifacts/${attemptId ?? "<attemptId>"}/.`,
        hint: "Artifact must stay under artifacts/<attemptId>/; move the file first and never pass out-of-tree paths.",
        nextSteps: [
          `Place the file under artifacts/${attemptId ?? "<attemptId>"}/.`,
          "Upload/register the artifact so the upload manifest records that exact path.",
          "Call member_task(done) again with corrected artifactPaths.",
        ],
      };
      extra.artifactPath = artifactPath;
    } else if (/Invalid input for/i.test(message)) {
      const toolName = detailsString(details, "tool") ?? tool;
      result = {
        message: `Invalid input for "${toolName}"; fix listed issues and retry once.`,
        hint: "Input validation failed; fix every listed issue and never resend the same payload unchanged.",
        nextSteps: [
          "Read details.issues and correct every listed field/format/limit.",
          "Check supported actions and fields for the tool, then retry once with corrected input.",
          "Report a blocker if the schema contract is unclear.",
        ],
      };
    } else {
      result = {
        hint: `Input or contract validation failed${tool ? ` for "${tool}"` : ""}; fix the listed issue and retry once.`,
        nextSteps: [...fallback.nextSteps],
      };
    }
    return markExtra(result);
  }

  if (error.code === "ERR_VERIFY_FAILED") {
    const artifactPath =
      detailsString(details, "artifactPath") ?? parseQuoted(message, [/Artifact "([^"]+)"/]);
    if (/upload manifest/i.test(message) && artifactPath) {
      result = {
        message: `Artifact "${artifactPath}" is not in the upload manifest for attempt "${attemptId ?? "unknown"}"; member_task(done) cannot accept it.`,
        hint: "Artifact must stay under artifacts/<attemptId>/ and be registered in the upload manifest.",
        nextSteps: [
          `Keep/move the file under artifacts/${attemptId ?? "<attemptId>"}/ and upload it via the artifact upload endpoint.`,
          "Confirm the upload manifest records that exact path.",
          "Call member_task(done) again with artifactPaths/assertions; do not resubmit unregistered paths.",
        ],
      };
      extra.artifactPath = artifactPath;
    } else if (detailsString(details, "failedSlot")) {
      const failedSlot = detailsString(details, "failedSlot")!;
      result = {
        message: error.message,
        hint: `Protected-branch delivery verification failed in slot "${failedSlot}"; target branch was not modified.`,
        nextSteps: [
          `Fix the failing command reported in details.command / details.stderrTail for slot "${failedSlot}".`,
          "Merge the fix into the integration branch via MergeQueue.",
          "Retry orch_merge(action=\"deliver\", runId) once the fix is integrated.",
        ],
      };
    } else {
      const messageTask =
        taskId ?? parseQuoted(message, [/for task "([^"]+)"/]);
      const messageAttempt =
        attemptId ?? parseQuoted(message, [/attempt "([^"]+)"/]);
      result = {
        message:
          messageTask !== undefined
            ? `Verification failed for task "${messageTask}" (attempt "${messageAttempt ?? "unknown"}"); do not resubmit unchanged evidence.`
            : message,
        hint: "Verification failed; read the failing output, fix it, rerun verifyCommands, and do not resubmit identical evidence.",
        nextSteps: [
          "Read the failed verify output/evidence via member_task(action=\"show\") or orch_tasks(detail).",
          "Fix the failures and rerun verifyCommands to exit 0; keep git diff within inScope.",
          "Call member_task(done) with the same active attemptId and corrected evidence; artifact-bundle paths must be under artifacts/<attemptId>/ and in the manifest.",
        ],
      };
    }
    return markExtra(result);
  }

  if (error.code === "ERR_RISK_GATE_REQUIRED") {
    const isCloseGuard =
      role === "captain" &&
      (details.requiresUserDisbandConfirmation === true ||
        detailsString(details, "action") === "close" ||
        (tool === "orch_run" && action === "close"));
    if (isCloseGuard) {
      result = {
        message: `Refusing to close run "${runId ?? "unknown"}" without confirmDisband: true (默认保持 Run 活跃并复用团队成员).`,
        hint: "Default to keeping the Run active and reusing current team members. Only call orch_run(action=\"close\", confirmDisband=true) when the user explicitly requests disbanding or rebuilding the team. 默认保持 Run 活跃并复用团队成员，仅在用户明确要求解散或重建团队时传 confirmDisband: true 调用 close。",
        nextSteps: [
          "Keep the Run active and deliver results to the user without closing; 默认保持 Run 活跃并直接汇报交付结果。",
          "Reuse existing team members via orch_role(list) or orch_tasks(add); 后续任务直接复用现有团队成员。",
          "Only if the user explicitly asks to disband or rebuild the team, retry orch_run(action=\"close\", confirmDisband=true).",
        ],
      };
      return markExtra(result);
    }
  }

  if (error.code === "ERR_BRIEF_UNCONFIRMED" && runId) {
    result.message = `Run "${runId}" cannot kick off until the brief is submitted and user-confirmed (status="${state?.status ?? "unknown"}").`;
    return markExtra(result);
  }

  const nextHint =
    typeof details.nextHint === "string"
      ? sanitizeRemediation({ hint: details.nextHint }).hint
      : undefined;
  if (nextHint && nextHint !== result.hint) {
    result = { ...result, hint: nextHint };
  }
  return markExtra(result);
}

export function remediateCaptainError(
  state: RunState | null | undefined,
  tool: string,
  action: string,
  error: RemediableError,
): RemediationResult {
  return remediationForRole("captain", tool, action, state, {}, error);
}

export function remediateMemberError(
  state: RunState | null | undefined,
  tool: string,
  action: string,
  caller: string | AgentRef | RemediationCaller | null | undefined,
  error: RemediableError,
): RemediationResult {
  const restricted = isAuthorizationBoundaryCode(error.code);
  const info = resolveCaller(restricted ? null : state, caller);
  return remediationForRole("member", tool, action, state, info, error);
}

/**
 * Rebuilds an existing error ToolCallResult with contextual remediation,
 * preserving success results untouched.
 */
function sanitizeRemediationDetailsValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeRemediationDetailsValue);
  if (value && typeof value === "object") {
    return sanitizeRemediationDetails(value as Record<string, unknown>);
  }
  return value;
}

function sanitizeRemediationDetails(
  details: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!details) return undefined;
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    if (key.toLowerCase() === "stack") continue;
    if (key === "nextHint" && typeof value === "string") {
      const sanitized = sanitizeHintText(value, ERROR_HINT_MAX_CHARS);
      if (sanitized.length > 0) cleaned[key] = sanitized;
      continue;
    }
    cleaned[key] = sanitizeRemediationDetailsValue(value);
  }
  return cleaned;
}

const RESTRICTED_DETAIL_KEYS = [
  "context",
  "activeAttemptId",
  "status",
  "taskStatus",
  "planStatus",
  "unfinishedDependencies",
] as const;

function stripRestrictedDetails(
  details: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!details) return undefined;
  const cleaned: Record<string, unknown> = { ...details };
  for (const key of RESTRICTED_DETAIL_KEYS) {
    delete cleaned[key];
  }
  return cleaned;
}

export function applyRemediation(
  result: { isError?: boolean; text: string; data?: unknown },
  remediation: RemediationResult,
): { isError?: boolean; text: string; data?: unknown } {
  if (!result.isError || !result.data || typeof result.data !== "object") {
    return result;
  }
  const payload = result.data as {
    ok?: boolean;
    code?: string;
    message?: string;
    details?: Record<string, unknown>;
    hint?: unknown;
    nextSteps?: unknown;
  };
  if (payload.ok !== false || typeof payload.code !== "string") return result;
  const rawDetails =
    payload.details || remediation.details
      ? { ...(payload.details ?? {}), ...(remediation.details ?? {}) }
      : undefined;
  const sanitizedDetails = sanitizeRemediationDetails(rawDetails);
  const mergedDetails = isAuthorizationBoundaryCode(payload.code)
    ? stripRestrictedDetails(sanitizedDetails)
    : sanitizedDetails;
  let sanitized = sanitizeRemediation({
    hint:
      remediation.hint.trim().length > 0 ? remediation.hint : payload.hint,
    nextSteps:
      remediation.nextSteps.length > 0 ? remediation.nextSteps : payload.nextSteps,
  });
  if (!sanitized.hint) {
    sanitized = {
      ...sanitized,
      hint: sanitizeHintText(
        getDefaultRemediation(payload.code).hint,
        ERROR_HINT_MAX_CHARS,
      ),
    };
  }
  if (sanitized.nextSteps.length === 0) {
    sanitized = {
      ...sanitized,
      nextSteps: sanitizeRemediation({
        nextSteps: getDefaultRemediation(payload.code).nextSteps,
      }).nextSteps,
    };
  }
  const nextPayload = {
    ok: false as const,
    code: payload.code,
    message: remediation.message ?? payload.message ?? "",
    hint: sanitized.hint,
    nextSteps: sanitized.nextSteps.slice(0, ERROR_NEXT_STEPS_MAX),
    ...(mergedDetails && Object.keys(mergedDetails).length > 0
      ? { details: mergedDetails }
      : {}),
  };
  return { isError: true, text: JSON.stringify(nextPayload), data: nextPayload };
}
