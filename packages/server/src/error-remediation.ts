import {
  isRoleSkillMaskEnabled,
  resolveRoleAllowedSkills,
} from "@baton/core";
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
  /**
   * When set, overrides the default code-based redaction decision in
   * `applyRemediation`: `true` strips restricted/sensitive detail keys, `false`
   * preserves them (e.g. captain `ERR_SKILL_MASKED` keeps `allowedSkills`).
   */
  restrictedDetails?: boolean;
}

const MAX_CONTEXT_IDS = 8;
const ALL_CAPTAIN_TOOLS = [...CAPTAIN_TOOL_NAMES].join(", ");
const ALL_MEMBER_TOOLS = [...MEMBER_TOOL_NAMES].join(", ");
const AUTHORIZATION_BOUNDARY_CODES = new Set([
  "ERR_PERMISSION_DENIED",
  "ERR_LEASE_REVOKED",
  "ERR_SKILL_MASKED",
  "ERR_UNKNOWN_SKILL",
  "ERR_SKILL_NOT_ALLOWED",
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

/**
 * Role-only lookup used for auth-boundary remediation guidance. Unlike
 * `resolveCaller`, it never copies `activeAttemptId` or other lease state into
 * the caller info, so restricted errors keep their redaction boundary while
 * still resolving zero-vs-nonzero skill guidance by role.
 */
function resolveRoleOnly(
  state: RunState | null | undefined,
  caller: string | AgentRef | RemediationCaller | null | undefined,
): string | undefined {
  if (!state || !caller) return undefined;
  if (typeof caller === "string") {
    if (state.members[caller]) return caller;
    return state.leases[caller]?.role;
  }
  const obj = caller as RemediationCaller & Partial<AgentRef>;
  if (typeof obj.role === "string" && obj.role.length > 0) return obj.role;
  const ref =
    obj.callerRef ??
    (typeof obj.hostId === "string" &&
    typeof obj.workspaceId === "string" &&
    typeof obj.agentId === "string"
      ? (caller as AgentRef)
      : undefined);
  if (!ref) return undefined;
  for (const member of Object.values(state.members)) {
    if (refEquals(member.agentRef, ref)) return member.role;
  }
  return undefined;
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

function resolveSharedNoteMaxBytes(
  details: Record<string, unknown> | undefined,
  context: Record<string, unknown> | undefined,
): number {
  for (const candidate of [details?.maxBytes, context?.maxBytes]) {
    if (
      typeof candidate === "number" &&
      Number.isInteger(candidate) &&
      candidate > 0
    ) {
      return candidate;
    }
  }
  return SHARED_NOTE_MAX_BYTES;
}

function buildContext(
  state: RunState | null | undefined,
  taskId?: string,
  attemptId?: string,
): Record<string, unknown> | undefined {
  if (!state) return undefined;
  const task: TaskContract | undefined = taskId ? state.tasks[taskId] : undefined;
  const context: Record<string, unknown> = {
    runId: state.runId,
    runStatus: state.status,
    taskIds: capList(sortedKeys(state.tasks)),
    roles: capList(Object.keys(state.members).sort()),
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

/**
 * Resolve the caller role's authorized skill allowlist for remediation
 * guidance only. Never emit the returned ids in member-facing text; callers
 * use this solely to distinguish a zero-mounted role (fail-closed: tell the
 * member they have no read access and must contact the Conductor) from a
 * non-zero allowlist (only then point at member_skill(action="list")).
 */
function roleSkillAllowlistForGuidance(
  state: RunState | null | undefined,
  roleName: string | undefined,
): readonly string[] | undefined {
  if (!state || !roleName) return undefined;
  if (
    !isRoleSkillMaskEnabled({
      role: roleName,
      topology: state.teamTopology,
    })
  ) {
    return undefined;
  }
  return resolveRoleAllowedSkills({
    role: roleName,
    ...(state.roleSkillMask !== undefined
      ? { roleSkillMask: state.roleSkillMask }
      : {}),
    ...(state.teamTopology !== undefined
      ? { topology: state.teamTopology }
      : {}),
  });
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
  const boundaryCode = isAuthorizationBoundaryCode(error.code);
  // Skill authorization boundary errors are redacted for member callers, while
  // the captain (Conductor) orch_tasks(add|create|amend|reassign) hard skill
  // violations retain their structured details (`allowedSkills`,
  // `unknownSkills`, `disallowedSkills`) and actionable hint.
  const restricted =
    boundaryCode &&
    !(
      role === "captain" &&
      (error.code === "ERR_SKILL_MASKED" ||
        error.code === "ERR_UNKNOWN_SKILL" ||
        error.code === "ERR_SKILL_NOT_ALLOWED")
    );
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
    detailsString(details, "role") ??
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
    const withDetails =
      Object.keys(extra).length === 0
        ? updated
        : {
            ...updated,
            details: { ...(updated.details ?? {}), ...extra },
          };
    if (!boundaryCode) return withDetails;
    return { ...withDetails, restrictedDetails: restricted };
  };

  if (typeof details.nextHint === "string" && details.nextHint.trim().length > 0) {
    result.hint = details.nextHint;
  }

  if (error.code === "ERR_UNKNOWN_SKILL") {
    const stringList = (value: unknown): string[] =>
      Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === "string")
        : [];
    const unknown = stringList(details.unknownSkills);
    const allowed = stringList(details.allowedSkills);
    const targetRole = detailsString(details, "role") ?? roleName ?? "role";
    const unknownLabel = unknown.length > 0 ? unknown.join(", ") : "(unknown)";
    result = {
      message: error.message,
      hint:
        typeof error.hint === "string" && error.hint.trim().length > 0
          ? error.hint
          : `Skill id(s) [${unknownLabel}] were not discovered under repo (.baton/skills, .agents/skills), global (<configDir>/skills), or bundled skill roots. Skill ids are canonical skill directory names (case-sensitive); "*" is not a valid task skill id, and task skills must be discovered before use.`,
      nextSteps: [
        `Replace or remove the unknown skill id(s) [${unknownLabel}] with discovered skill ids, or omit skills to inherit the role "${targetRole}" allowlist (pass [] to explicitly clear to 0 skills).`,
        allowed.length > 0
          ? `Skills currently allowed for role "${targetRole}": ${allowed.join(", ")}; use discovered ids within that list.`
          : "Discover available skill ids via member_skill(action=\"list\") in a member session or check the repo/global/bundled skill directories before retrying.",
        "Do not retry the same unknown skill ids unchanged.",
      ],
    };
    return markExtra(result);
  }

  if (error.code === "ERR_SKILL_NOT_ALLOWED") {
    const stringList = (value: unknown): string[] =>
      Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === "string")
        : [];
    const allowed = stringList(details.allowedSkills);
    const disallowed = stringList(
      details.disallowedSkills ?? details.unauthorizedSkills,
    );
    const targetRole = detailsString(details, "role") ?? roleName ?? "role";
    const family = detailsString(details, "roleFamily") ?? targetRole;
    const disallowedLabel =
      disallowed.length > 0 ? disallowed.join(", ") : "(not allowed)";
    const allowedHint =
      allowed.length === 0
        ? `Role "${targetRole}" (roleFamily "${family}") has 0 skills mounted; no skills are allowed. Omit skills to inherit the empty allowlist or pass [] to clear.`
        : `Role "${targetRole}" (roleFamily "${family}") is only authorized for: ${allowed.join(", ")}.`;
    result = {
      message: error.message,
      hint:
        typeof error.hint === "string" && error.hint.trim().length > 0
          ? error.hint
          : `${allowedHint} Disallowed request(s): ${disallowedLabel}.`,
      nextSteps: [
        "Call orch_status(runId) to inspect the run's frozen roleSkillMask.",
        allowed.length === 0
          ? `Omit skills on the task or create a run that mounts skills for role "${targetRole}" (the role currently has 0 skills mounted).`
          : `Retry with skills drawn only from the role's allowed list: ${allowed.join(", ")}.`,
        "Do not retry the same unauthorized skill list unchanged; reassigning or amending a task never silently intersects or drops skills.",
      ],
    };
    return markExtra(result);
  }

  if (error.code === "ERR_SKILL_MASKED") {
    if (role === "captain") {
      const allowed = Array.isArray(details.allowedSkills)
        ? details.allowedSkills.filter((entry): entry is string => typeof entry === "string")
        : [];
      const targetRole = detailsString(details, "role") ?? roleName ?? "role";
      const family = detailsString(details, "roleFamily") ?? targetRole;
      const allowedHint =
        allowed.length === 0
          ? `Role "${targetRole}" (roleFamily "${family}") has 0 skills mounted; no skills are allowed.`
          : `Allowed skills for role "${targetRole}" (roleFamily "${family}"): ${allowed.join(", ")}.`;
      result = {
        message: error.message,
        hint:
          typeof error.hint === "string" && error.hint.trim().length > 0
            ? error.hint
            : allowedHint,
        nextSteps: [
          "Call orch_status(runId) to inspect the run's frozen roleSkillMask.",
          allowed.length === 0
            ? "Either omit skills on this task or create a run that mounts skills for this role."
            : `Retry with skills drawn only from: ${allowed.join(", ")}.`,
          "Do not retry the same unauthorized skill list unchanged.",
        ],
      };
      return markExtra(result);
    }
    const allowedForGuidance = roleSkillAllowlistForGuidance(state, roleName);
    const hasAuthorizedSkills =
      allowedForGuidance !== undefined && allowedForGuidance.length > 0;
    result = hasAuthorizedSkills
      ? {
          message:
            "Skill access denied: requested skill is not authorized for your role or active task.",
          hint:
            "Requested skill is not authorized for your current role or task mask; only skills in your role/task allowlist are readable. 请求的 Skill 未对当前角色或任务授权；仅可读取角色/任务白名单中的 Skill。",
          nextSteps: [
            "Call member_skill(action=\"list\", runId) to see only the skills authorized for your role/task.",
            "Do not retry or attempt to read any skill outside that list.",
            "Report a question or blocker to the Conductor via member_report if you believe the mask is wrong.",
          ],
        }
      : {
          message:
            "Skill access denied: requested skill is not authorized for your role or active task.",
          hint:
            "Requested skill is not authorized for your current role or task mask. No skills are mounted for this role (unset/empty enabledSkills means 0 skills allowed), so you have no skill read access. 当前角色未挂载任何 Skill（未配置或空数组均表示 0 个），无权读取任何 Skill。",
          nextSteps: [
            "Do not call member_skill(list|read) for unmounted skills; this role has 0 authorized skills.",
            "Contact the Conductor via member_report(question|blocker) to adjust the role-skill mask or mount authorized skills.",
            "Do not retry the same unauthorized skill access unchanged and do not read skill directories directly.",
          ],
        };
    return markExtra(result);
  }

  if (error.code === "ERR_PERMISSION_DENIED" && role === "member" && tool === "member_skill") {
    const allowedForGuidance = roleSkillAllowlistForGuidance(state, roleName);
    const hasAuthorizedSkills =
      allowedForGuidance !== undefined && allowedForGuidance.length > 0;
    result = hasAuthorizedSkills
      ? {
          message: "Skill access denied: requested skill or file path is not authorized.",
          hint:
            "Only skills authorized by your role/task mask are readable, and file paths must stay inside the skill directory. 仅可读取角色/任务遮罩授权的 Skill，且文件路径不得离开技能目录。",
          nextSteps: [
            "Call member_skill(action=\"list\", runId) to inspect authorized skills.",
            "Retry only an authorized skill id with a safe relative file path.",
            "Report a question or blocker to the Conductor via member_report if access is still needed.",
          ],
        }
      : {
          message: "Skill access denied: requested skill or file path is not authorized.",
          hint:
            "Skill access denied. No skills are mounted for your role (unset/empty enabledSkills means 0 skills allowed), so no skill or file is readable. 当前角色未挂载任何 Skill（未配置或空数组均表示 0 个），无权读取任何 Skill 或文件。",
          nextSteps: [
            "Do not call member_skill(list|read); this role has 0 authorized skills.",
            "Contact the Conductor via member_report(question|blocker) to adjust the role-skill mask or mount authorized skills.",
            "Do not probe skill directories or host paths outside member_skill.",
          ],
        };
    return markExtra(result);
  }

  if (error.code === "ERR_NOT_FOUND") {
    const availableTasks = context?.taskIds as string[] | undefined;
    const noteKeys = context?.noteKeys as string[] | undefined;
    const mergeIds = context?.mergeEntryIds as string[] | undefined;
    const roles = context?.roles as string[] | undefined;
    if (/Shared note/i.test(message) && /not found/i.test(message)) {
      const key = detailsString(details, "key") ?? parseQuoted(message, [/Shared note "([^"]+)"/]) ?? "unknown";
      const maxBytes = resolveSharedNoteMaxBytes(details, context);
      result = {
        message: `Shared note "${key}" not found. Existing: ${idsOrNone(noteKeys ?? [])}.`,
        hint: `Use an existing shared note key or create it with a body <= ${maxBytes} bytes; do not retry the missing key.`,
        nextSteps: [
          role === "captain"
            ? "Call orch_note(action=\"list\") to see existing note keys."
            : "Call member_note(action=\"list\") to see existing note keys.",
          "Retry read/write with an exact listed key or create a new note key.",
          `Keep note bodies <= ${maxBytes} bytes and pass note:<key> refs in reports.`,
        ],
      };
      extra.key = key;
      extra.maxBytes = maxBytes;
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
      /ERR_ROLE_UNRESOLVED|no frozen flat team topology|no flat team topology/i.test(message)
    ) {
      const missing = detailsString(details, "role") ?? parseQuoted(message, [/role "([^"]+)"/]) ?? roleName ?? "unknown";
      result = {
        message: `Role "${missing}" cannot be resolved in this run's flat team topology.${roles !== undefined ? ` Available roles: ${idsOrNone(roles)}.` : ""}`,
        hint: "No legacy tier/profile/fallback lookup is available; bind the task to a configured flat team role or create a new run with a matching flat team topology.",
        nextSteps: [
          "Inspect the frozen flat team roles via orch_status(runId, includeMembers=true) or the team config.",
          "Fix the role id on the task/team configuration or use an enabled flat role on orch_tasks(action=\"add\").",
          "When a legacy snapshot has no resolvable flat role, create a new run with a configured flat team.",
        ],
      };
    } else if (/^Role\b/i.test(message) && /not found/i.test(message)) {
      const missing = parseQuoted(message, [/Role "([^"]+)"/]) ?? "unknown";
      result = {
        message: `Role "${missing}" not found; valid roles: ${idsOrNone(roles ?? [])}.`,
        hint: `Use a declared flat team role (${idsOrNone(roles ?? [])}); adding a task auto-spawns members on dispatch.`,
        nextSteps: [
          "Call orch_status(runId, includeMembers=true) to inspect active members and configured roles.",
          "Add a task for the declared flat role via orch_tasks(action=\"add\") — missing members auto-spawn on dispatch.",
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
                "Report a blocker to the Conductor if your bound run is missing.",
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
                "Ask the Conductor to add or assign the task to your role if it is missing.",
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
        message: `Only Conductor owning run "${runId ?? "unknown"}" may control it.`,
        hint: "This caller is not the Conductor of the run; control actions require the owning Conductor identity.",
        nextSteps: [
          "Use the agent identity matching the run's captainRef and agent metadata.",
          "Call orch_status to confirm the run and owning Conductor.",
          "Report a blocker if the caller identity mapping is wrong; do not retry unchanged.",
        ],
      };
    } else if (/Caller is not a member/i.test(message)) {
      result = {
        message: `Caller is not a member of run "${runId ?? "unknown"}"; use a role bound to this run.`,
        hint: "Your identity is not bound to this run's roster; retrying unchanged repeats the denial.",
        nextSteps: [
          "Use the agent/role identity bound to the run or inspect bindings with member_task(action=\"show\").",
          "Ask the Conductor to confirm your spawn/binding if this call is expected to work.",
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
          "Ask the Conductor for access or a scope change if you need another task.",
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
        "Report to the Conductor via member_report and request an independent reviewer.",
        "Do not claim the review task or call member_verdict for your own work.",
        "Wait for reassignment to a different member.",
      ],
    };
    return markExtra(result);
  }

  if (error.code === "ERR_CONCURRENCY_LIMIT") {
    const isRoster = /maxActiveMembers|Roster cap/i.test(message);
    if (isRoster) {
      const max =
        parseQuoted(message, [/maxActiveMembers \((\d+)\)/, /maxInstances \((\d+)\)/]) ??
        parseQuoted(message, [/\((\d+)\)/]);
      result = {
        message: /maxActiveMembers|maxInstances/.test(message)
          ? `Roster cap reached (max=${max ?? "?"}); ${message}`
          : `Roster cap reached (max=${max ?? "?"}); wait for a slot before spawning.`,
        hint: "Active roster cap reached; spawning again repeats the concurrency error.",
        nextSteps: [
          "Wait for an active member to finish/retire to free a slot before spawning.",
          "Ask the user to adjust maxActiveMembers if more capacity is required.",
          "Use idle members or reassign tasks instead of looping spawn retries.",
        ],
      };
    } else {
      const roleId =
        detailsString(details, "role") ??
        detailsString(details, "roleFamily") ??
        parseQuoted(message, [/role "([^"]+)"/]) ??
        "unknown";
      const max = details.maxConcurrency ?? parseQuoted(message, [/max=(\d+)/]);
      const instancePool = /live instance slots|instance slot/i.test(message);
      result = {
        message: instancePool
          ? `All live instance slots for role "${roleId}" are busy (max=${max ?? "?"}); task not claimed.`
          : `Role "${roleId}" concurrency limit reached (max=${max ?? "?"}); task not claimed.`,
        hint: "Flat role concurrency cap reached; retrying task/spawn immediately repeats the failure.",
        nextSteps: [
          "Finish or release an active task to free a role slot, then wait.",
          "Ask the Conductor via member_report(blocker) to reassign the task to an available flat role.",
          "Do not loop claim/spawn retries while the role cap is full.",
        ],
      };
    }
    return markExtra(result);
  }

  if (error.code === "ERR_TIER_LIMIT") {
    const mode = detailsString(details, "mode") ?? state?.mode ?? "unknown";
    const tier = detailsString(details, "tier") ?? "";
    const reason = detailsString(details, "reason");
    const isMember = role === "member";
    if (reason === "independent_review_required") {
      result = {
        message: error.message,
        hint: `L3 (contract) requires a heterogeneous independent review(pass) before enqueueing "${taskId ?? "task"}" into MergeQueue.`,
        nextSteps: isMember
          ? [
              "Report to the Conductor via member_report that an independent review task is required before merging.",
              "Do not retry the blocked action or review your own task.",
              "Wait for Conductor confirmation or review completion.",
            ]
          : [
              `Add an independent review task targeting "${taskId ?? "<taskId>"}" via orch_tasks(action="add", kind="review", reviewedTaskId="${taskId ?? "<taskId>"}").`,
              "Wait for member_verdict(verdict=\"pass\") from a different role than the author.",
              "Do not retry orch_merge(enqueue) before review passes.",
            ],
      };
    } else {
      result = {
        message: error.message,
        hint: `Run mode (${mode}) and frozen enabledRoles are launch-locked. ${fallback.hint}`,
        nextSteps: isMember
          ? [
              "Report the restricted operation to the Conductor via member_report(kind=\"blocker\"); do not retry it unchanged.",
              "Stay inside the current role's isolation and task contract, or stop and wait for reassignment.",
            ]
          : [
              "Reduce this task to the locked mode's available role/tool policy; a different Run cannot be manufactured by switching this Run's mode.",
              "If the user genuinely needs another workflow, create a new Run with the chosen mode and flat role bindings before launch.",
              "Do not attempt dynamic mode migration or task promotion to evade this limit.",
            ],
      };
    }
    return markExtra(result);
  }

  if (error.code === "ERR_INVALID_STATE") {
    if (details.blockers && typeof details.blockers === "object") {
      const blockerMap = details.blockers as Record<string, unknown>;
      const blockerSummary = Object.entries(blockerMap)
        .filter(([, v]) => Array.isArray(v) && v.length > 0)
        .map(([k, v]) => `${k}=${(v as unknown[]).length}`)
        .join(", ");
      result = {
        message: error.message,
        hint: `Run mode is launch-locked; legacy migration blockers (${blockerSummary}) cannot unlock a mode transition.`,
        nextSteps: [
          "Continue the existing Run only within its current mode; do not clear worktrees for a migration that is no longer supported.",
          "When a different workflow is genuinely needed, create a new Run with the desired mode and flat role bindings before launch.",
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
                  "Report a blocker/question to the Conductor via member_report and end the turn.",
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
                  "Report a blocker to the Conductor with files written and remaining work.",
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
                  "Report a blocker to the Conductor and end the turn.",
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
        hint: "Submit the plan via member_plan and wait for Conductor approval before calling member_task(done).",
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
            "Ask the Conductor to reassign or unblock if dependencies are stalled.",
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
    const legacyFields = Array.isArray(details?.legacyFields)
      ? (details.legacyFields as unknown[]).filter((field): field is string => typeof field === "string")
      : [];
    if (legacyFields.length > 0 || /Legacy runOverlay field\(s\)/i.test(message)) {
      const fieldsText = legacyFields.length > 0 ? legacyFields.join(", ") : "unknown";
      result = {
        message: error.message,
        hint: `Legacy RunOverlay field(s) "${fieldsText}" are no longer supported; bind provider/model/thinking and permissions on flat team roles, and configure global MCP in plugin host settings.`,
        nextSteps: [
          `Remove legacy field(s) ${fieldsText} from runOverlay.`,
          "Use only runOverlay fields maxConcurrentWriters, reviewQuorum or stallTriage.",
          "Bind role model/provider/thinking/permissions on the flat team role, then retry orch_run(action=\"create\").",
        ],
      };
    } else if (/Legacy field "team"|teamName/i.test(message)) {
      result = {
        message: error.message,
        hint: "Use a configured flat team name via teamName; legacy team/profile inputs are migrated once and never resolved at runtime.",
        nextSteps: [
          "Pass teamName with a flat team from teams config.",
          "Remove legacy team/profile fields from the create call.",
          "Retry orch_run(action=\"create\").",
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
      const maxBytes = resolveSharedNoteMaxBytes(details, context);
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
          "Reuse existing team members via orch_status or orch_tasks(add); 后续任务直接复用现有团队成员。",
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
  if (restricted && info.role === undefined) {
    info.role = resolveRoleOnly(state, caller);
  }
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
  // Defense-in-depth for ERR_SKILL_MASKED / skill authorization boundaries:
  // never expose unauthorized skill names or host filesystem paths.
  "skill",
  "dirPath",
  "skillFilePath",
  "path",
  "allowedSkills",
] as const;

function stripRestrictedKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripRestrictedKeysDeep);
  if (value && typeof value === "object") {
    const cleaned: Record<string, unknown> = { ...(value as Record<string, unknown>) };
    for (const key of RESTRICTED_DETAIL_KEYS) {
      delete cleaned[key];
    }
    for (const [key, entry] of Object.entries(cleaned)) {
      cleaned[key] = stripRestrictedKeysDeep(entry);
    }
    return cleaned;
  }
  return value;
}

function stripRestrictedDetails(
  details: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!details) return undefined;
  return stripRestrictedKeysDeep({ ...details }) as Record<string, unknown>;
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
  const shouldStripDetails =
    remediation.restrictedDetails ?? isAuthorizationBoundaryCode(payload.code);
  const mergedDetails = shouldStripDetails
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
