import { z } from "zod";

export const OrchErrorCodeSchema = z.enum([
  "ERR_LEASE_REVOKED",
  "ERR_LEASE_CONFLICT",
  "ERR_DAG_CYCLE",
  "ERR_OUT_OF_SCOPE",
  "ERR_VERIFY_FAILED",
  "ERR_SELF_REVIEW_FORBIDDEN",
  "ERR_TREE_HASH_DRIFT",
  "ERR_BRIEF_UNCONFIRMED",
  "ERR_BUDGET_EXCEEDED",
  "ERR_RISK_GATE_REQUIRED",
  "ERR_HOST_OFFLINE",
  "ERR_CONCURRENCY_LIMIT",
  "ERR_TIER_LIMIT",
  "ERR_PERMISSION_DENIED",
  "ERR_INVALID_STATE",
  "ERR_CONTRACT_VIOLATION",
  "ERR_REVIEW_GATE_PENDING",
  "ERR_ROLE_NOT_ALLOWED_FOR_REVIEW",
  "ERR_SKILL_MASKED",
  "ERR_UNKNOWN_SKILL",
  "ERR_SKILL_NOT_ALLOWED",
  "ERR_NOT_FOUND",
]);
export type OrchErrorCode = z.infer<typeof OrchErrorCodeSchema>;

export const OrchErrorSchema = z.object({
  code: OrchErrorCodeSchema,
  message: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type OrchError = z.infer<typeof OrchErrorSchema>;

export type KernelResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: OrchError };

export function ok<T>(value: T): KernelResult<T> {
  return { ok: true, value };
}

export function err<T = never>(
  code: OrchErrorCode,
  message: string,
  details?: Record<string, unknown>,
): KernelResult<T> {
  return {
    ok: false,
    error: details ? { code, message, details } : { code, message },
  };
}

export const ERROR_HINT_MAX_CHARS = 480;
export const ERROR_NEXT_STEPS_MAX = 3;
export const ERROR_NEXT_STEP_MAX_CHARS = 200;

export interface ErrorRemediation {
  hint: string;
  nextSteps: string[];
}

export interface ErrorPayload {
  ok: false;
  code: string;
  message: string;
  details?: Record<string, unknown>;
  hint: string;
  nextSteps: string[];
}

const DEFAULT_ERROR_REMEDIATION_TABLE: Record<
  OrchErrorCode | "ERR_INTERNAL",
  ErrorRemediation
> = {
  ERR_LEASE_REVOKED: {
    hint: "Lease is inactive; stop writing and never reuse the old attemptId.",
    nextSteps: [
      "Call member_task(action=\"show\") to inspect the current attemptId and task status.",
      "Wait for a fresh lease assignment; re-claim only when instructed.",
      "Report a blocker via member_report if blocked and stop writing until a fresh lease arrives.",
    ],
  },
  ERR_LEASE_CONFLICT: {
    hint: "Another active lease holds the task; re-claiming repeats the same conflict.",
    nextSteps: [
      "Wait for the existing lease to be released or revoked.",
      "Call member_report(blocker) if the task needs reassignment.",
      "Retry claim only after the task is unleased and in todo status.",
    ],
  },
  ERR_DAG_CYCLE: {
    hint: "The dependency edge creates a cycle; the task graph cannot be scheduled.",
    nextSteps: [
      "Remove the circular dependency edge or split the task into smaller slices.",
      "Inspect the task DAG via orch_tasks(action=\"list\") or orch_status.",
      "Do not retry the same edit unchanged.",
    ],
  },
  ERR_OUT_OF_SCOPE: {
    hint: "The change touches paths outside inScope; move the work or amend the contract first.",
    nextSteps: [
      "Move the change inside inScope or drop the out-of-scope edit.",
      "Propose a scope amendment via member_report or ask the Captain via member_task(propose_subtask).",
      "Re-run verification after the diff is confined to inScope.",
    ],
  },
  ERR_VERIFY_FAILED: {
    hint: "Verification failed; resubmitting identical evidence fails again.",
    nextSteps: [
      "Read the failed verification output and evidence via member_task(action=\"show\").",
      "Fix the failures, rerun verifyCommands, and register artifacts under artifacts/<attemptId>/ with a manifest.",
      "Call member_task(done) again with the same attemptId and corrected evidence.",
    ],
  },
  ERR_SELF_REVIEW_FORBIDDEN: {
    hint: "You cannot claim or submit a review of your own work.",
    nextSteps: [
      "Report to the Captain via member_report and request an independent reviewer.",
      "Do not claim the review task or call member_verdict for it.",
      "Wait for reassignment to a different member.",
    ],
  },
  ERR_TREE_HASH_DRIFT: {
    hint: "The worktree changed after evidence was captured; the evidence is stale.",
    nextSteps: [
      "Stop editing files and report a blocker to the Captain.",
      "Wait for evidence/lease reissue instead of resubmitting stale evidence.",
      "Regenerate evidence only from a clean, matching baseline.",
    ],
  },
  ERR_BRIEF_UNCONFIRMED: {
    hint: "The run brief is not yet confirmed by the user; kickoff is blocked.",
    nextSteps: [
      "Get a real user confirmation after the brief is submitted; quoted restatement does not count.",
      "Submit the brief via orch_run(action=\"brief\") and then run orch_run(action=\"kickoff\").",
      "Wait for confirmation before dispatching tasks.",
    ],
  },
  ERR_BUDGET_EXCEEDED: {
    hint: "The run budget cap is exceeded; further dispatch is blocked.",
    nextSteps: [
      "Stop dispatching new work and pause the run.",
      "Ask the Captain/user to raise the budget or close the run.",
      "Do not loop retries against the same cap.",
    ],
  },
  ERR_RISK_GATE_REQUIRED: {
    hint: "This risky action requires approval before it can proceed.",
    nextSteps: [
      "Request approval via orch_approve with the concrete risk details.",
      "End the turn and wait for the approval decision.",
      "Do not retry the risky action unchanged while approval is pending.",
    ],
  },
  ERR_HOST_OFFLINE: {
    hint: "The target host is offline; delivery is queued in pendingDeliveries.",
    nextSteps: [
      "Do not resend the message; inspect pendingDeliveries to confirm it is queued.",
      "Wait for the host to reconnect or ask the user to bring it back.",
      "Report a blocker if the queued delivery never drains.",
    ],
  },
  ERR_CONCURRENCY_LIMIT: {
    hint: "The role or roster concurrency cap is reached; new work waits for a slot.",
    nextSteps: [
      "Finish or release an active task/slot before retrying.",
      "Ask the Captain/user to raise the cap or reassign work.",
      "Do not loop identical retries while the cap is full.",
    ],
  },
  ERR_TIER_LIMIT: {
    hint: "Action exceeds the current run mode policy, which is immutable after run creation.",
    nextSteps: [
      "Inspect current mode constraints via orch_status(runId).",
      "Revise the task or its inputs to fit the selected mode instead of retrying unchanged.",
      "If a different mode is truly required, create a new run with that mode at launch.",
    ],
  },
  ERR_PERMISSION_DENIED: {
    hint: "The caller, tool, role, or scope is not permitted for this action.",
    nextSteps: [
      "Use tools and bound ids allowed for your own role.",
      "Check the binding via member_task(action=\"show\") or orch_status.",
      "Report a blocker if the identity or binding looks wrong.",
    ],
  },
  ERR_INVALID_STATE: {
    hint: "The run or task state does not allow this action right now.",
    nextSteps: [
      "Inspect current run/task state via orch_status or member_task(action=\"show\").",
      "Choose an action valid for the current status instead of repeating the call.",
      "Wait for the state transition or report a blocker if it is stuck.",
    ],
  },
  ERR_CONTRACT_VIOLATION: {
    hint: "Input or contract validation failed; fix the listed issues before retrying.",
    nextSteps: [
      "Fix every field issue or limit listed in message/details.",
      "Retry once with corrected input; never resend the identical failing payload.",
      "Check supported tools/actions and artifact or note size limits.",
    ],
  },
  ERR_REVIEW_GATE_PENDING: {
    hint: "The required review gate has not passed yet; complete the required review(s) or ask the human to adjust ReviewPolicy.",
    nextSteps: [
      "Dispatch or complete the required review task(s) from allowedRoles against the current target HEAD/treeHash.",
      "Do not attempt to force-close or bypass the review gate as Captain.",
      "If the human wants to relax or disable the gate, they can update ReviewPolicy or close the run from the UI.",
    ],
  },
  ERR_ROLE_NOT_ALLOWED_FOR_REVIEW: {
    hint: "The target role is not in the active review gate's allowedRoles list.",
    nextSteps: [
      "Choose a role listed in details.allowedRoles that is enabled in this run.",
      "Do not retry assigning or reassigning the review task to a disallowed role.",
      "If another role should review, ask the human to add it to allowedRoles via ReviewPolicy.",
    ],
  },
  ERR_SKILL_MASKED: {
    hint: "Requested skill is not authorized for your current role or task mask (unset/empty enabledSkills means 0 skills allowed). 请求的 Skill 未对当前角色或任务授权（未配置或空数组均表示 0 个 Skill）。",
    nextSteps: [
      "Call member_skill(action=\"list\", runId) to inspect the skills authorized for your current role/task.",
      "Do not retry reading unmounted skills or read skill directories directly outside member_skill.",
      "Report via member_report(question|blocker) if this task genuinely requires another skill.",
    ],
  },
  ERR_UNKNOWN_SKILL: {
    hint: "One or more requested skill ids were not found in discovered repo, global, or bundled skill roots. 请求的 Skill ID 不存在于已发现的仓库、全局或内置技能目录中。",
    nextSteps: [
      "Check details.unknownSkills and verify exact canonical skill directory ids against discovered skills.",
      "Remove nonexistent skill ids or install the missing skill under .baton/skills, .agents/skills, or global skills.",
      "Retry once with valid discovered skill ids; do not repeat the same unknown id unchanged.",
    ],
  },
  ERR_SKILL_NOT_ALLOWED: {
    hint: "One or more requested skill ids are outside the target role's authorized skill mask for this run. 请求的 Skill ID 不在目标角色本次运行的授权技能白名单内。",
    nextSteps: [
      "Inspect details.allowedSkills or call orch_status(runId) to check the frozen roleSkillMask for the target role.",
      "Retry with only skill ids inside details.allowedSkills (or omit skills to inherit the role's allowlist).",
      "If the role genuinely needs this skill, ask the human to add it in team or workspace role skills before launching.",
    ],
  },
  ERR_NOT_FOUND: {
    hint: "The resource is absent from this run/state; verify the exact id via a list action.",
    nextSteps: [
      "List valid ids via the relevant list/status action (orch_status, orch_tasks, member_task, note list).",
      "Retry with an exact listed id or create the resource explicitly.",
      "Do not repeat the same missing id unchanged.",
    ],
  },
  ERR_INTERNAL: {
    hint: "Unexpected server failure; an identical retry is unlikely to help.",
    nextSteps: [
      "Report a blocker with the tool, action, and runId.",
      "Inspect server logs for the stack trace; stacks are kept out of agent payloads.",
      "Retry only after the state or input changes.",
    ],
  },
};

export const DEFAULT_ERROR_REMEDIATION: Readonly<
  Record<OrchErrorCode | "ERR_INTERNAL", ErrorRemediation>
> = DEFAULT_ERROR_REMEDIATION_TABLE;

const SUPPLEMENTAL_ERROR_REMEDIATION: Record<string, ErrorRemediation> = {
  ERR_METHOD_NOT_ALLOWED: {
    hint: "The HTTP method is not supported by this endpoint.",
    nextSteps: [
      "Use the documented HTTP method for this route.",
      "Inspect the route path and retry with a supported method.",
      "Report a blocker if the client cannot issue the expected method.",
    ],
  },
  ERR_INVALID_ARGUMENT: {
    hint: "The request argument or body is invalid.",
    nextSteps: [
      "Fix the argument or body shape shown by the message.",
      "Retry once with corrected input; do not resend the identical payload.",
      "Inspect the endpoint contract for supported fields.",
    ],
  },
};

export function getDefaultRemediation(code: string): ErrorRemediation {
  const entry =
    DEFAULT_ERROR_REMEDIATION_TABLE[code as keyof typeof DEFAULT_ERROR_REMEDIATION_TABLE] ??
    SUPPLEMENTAL_ERROR_REMEDIATION[code];
  if (entry) {
    return { hint: entry.hint, nextSteps: [...entry.nextSteps] };
  }
  return {
    hint: `Unexpected error code "${code}"; change the input or state before retrying.`,
    nextSteps: [
      "Inspect the error message and details for the failing field or state.",
      "Change the input or wait for a state transition before retrying.",
      "Report a blocker if the same error persists with corrected input.",
    ],
  };
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, "Bearer [REDACTED]"],
  [/\bAuthorization\s*[:=]\s*[^,;\s]+(?:\s+[^,;\s]+)?/gi, "Authorization: [REDACTED]"],
  [
    /\b(access[_-]?token|refresh[_-]?token|api[_-]?key|id[_-]?token|token|secret|password|passwd|ipcToken)\b\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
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

function stripStackText(text: string): string {
  return text
    .split(/\r?\n/)
    .filter(
      (line) =>
        !/^\s*(?:at\s+|stack\s*:)/i.test(line),
    )
    .join(" ")
    .replace(/\s+at\s+(?:[^\s(]+\s+)?\(?[^)]*?:\d+:\d+\)?/g, " ");
}

export function sanitizeHintText(value: unknown, maxChars = ERROR_HINT_MAX_CHARS): string {
  if (value === null || value === undefined) return "";
  let text = typeof value === "string" ? value : String(value);
  text = stripStackText(text);
  text = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, " ");
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  text = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");
  text = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(text);
  if (chars.length > maxChars) {
    text = `${chars.slice(0, Math.max(0, maxChars - 1)).join("")}…`;
  }
  return text;
}

export function sanitizeRemediation(input: {
  hint?: unknown;
  nextSteps?: unknown;
}): ErrorRemediation {
  const hint = sanitizeHintText(input.hint, ERROR_HINT_MAX_CHARS);
  const rawSteps = Array.isArray(input.nextSteps) ? input.nextSteps : [];
  const nextSteps: string[] = [];
  for (const item of rawSteps) {
    if (nextSteps.length >= ERROR_NEXT_STEPS_MAX) break;
    const step = sanitizeHintText(item, ERROR_NEXT_STEP_MAX_CHARS);
    if (step.length > 0) nextSteps.push(step);
  }
  return { hint, nextSteps };
}

function stripStackValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripStackValue);
  if (value && typeof value === "object") {
    return stripStackFromDetails(value as Record<string, unknown>);
  }
  return value;
}

function stripStackFromDetails(
  details: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!details) return undefined;
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    if (key.toLowerCase() === "stack") continue;
    if (key === "nextHint" && typeof value === "string") {
      const sanitizedHint = sanitizeHintText(value, ERROR_HINT_MAX_CHARS);
      if (sanitizedHint.length > 0) cleaned[key] = sanitizedHint;
      continue;
    }
    cleaned[key] = stripStackValue(value);
  }
  return cleaned;
}

export interface BuildErrorPayloadInput {
  code: string;
  message: string;
  details?: Record<string, unknown>;
  hint?: unknown;
  nextSteps?: unknown;
}

export function buildErrorPayload(input: BuildErrorPayloadInput): ErrorPayload {
  const details = stripStackFromDetails(input.details);
  const fallback = getDefaultRemediation(input.code);
  const detailsNextHint =
    details && typeof details.nextHint === "string" ? details.nextHint : undefined;
  const requestedHint =
    typeof input.hint === "string" && input.hint.trim().length > 0
      ? input.hint
      : detailsNextHint ?? fallback.hint;
  const requestedSteps =
    Array.isArray(input.nextSteps) && input.nextSteps.length > 0
      ? input.nextSteps
      : fallback.nextSteps;
  let sanitized = sanitizeRemediation({
    hint: requestedHint,
    nextSteps: requestedSteps,
  });
  if (!sanitized.hint) {
    sanitized = {
      hint: sanitizeHintText(fallback.hint, ERROR_HINT_MAX_CHARS),
      nextSteps: sanitized.nextSteps.length
        ? sanitized.nextSteps
        : sanitizeRemediation({ nextSteps: fallback.nextSteps }).nextSteps,
    };
  }
  if (sanitized.nextSteps.length === 0) {
    sanitized = {
      ...sanitized,
      nextSteps: sanitizeRemediation({ nextSteps: fallback.nextSteps }).nextSteps,
    };
  }
  const payload: ErrorPayload = {
    ok: false,
    code: input.code,
    message: input.message,
    hint: sanitized.hint,
    nextSteps: sanitized.nextSteps,
  };
  if (details && Object.keys(details).length > 0) {
    payload.details = details;
  }
  return payload;
}
