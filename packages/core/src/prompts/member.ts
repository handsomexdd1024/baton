import {
  getDefaultRolePrompt,
  type AttemptLease,
  type MemberPendingDelivery,
  type PromptLanguage,
  type TaskContract,
  type TeamRole,
} from "@baton/protocol";
import { isReadOnlyTaskKind } from "../machine/mode.js";
import { normalizeSkillIds, type PublicSkillSummary } from "../store/skills.js";
import { t } from "./i18n.js";

export const MAX_DEP_SUMMARY_CHARS = 2_000;
export const MAX_TOTAL_DEP_SUMMARY_CHARS = 12_000;
export const MAX_HOT_DIRTY_FILES = 10;

export interface BuildInitialTaskPacketOptions {
  /** Run identifier injected into the initial lease header for shared-soft/read-only members. */
  runId?: string;
  /** Dirty files inside inScope modified within the last 60s (capped to 10 lines). */
  hotDirtyFiles?: readonly string[];
}

/**
 * Fallback team label for callers that do not know the run's team name. Callers
 * that have the run state should pass the real teamName instead.
 */
const DEFAULT_TEAM_LABEL = "Orchestrator";

/**
 * Roles that own independent review / verification. Their system prompt must state
 * that review tasks are concluded via member_verdict and never member_task(done).
 */
function isReviewRole(role: string): boolean {
  const normalized = role.toLowerCase();
  return normalized.includes("review") || normalized.includes("verif");
}

function bulletList(values: readonly string[], none: string): string {
  return values.length > 0
    ? values.map((value) => `- ${value}`).join("\n")
    : none;
}

/**
 * Resolves a role's preset system prompt instructions for member dispatch/hooks.
 * When `profileId` is set (reusing a native Paseo agent profile), returns `""`
 * so the native profile supplies its own system prompt.
 *
 * Explicit emptiness semantics:
 * - `rolePrompt === ""` (user explicitly cleared the prompt) MUST return `""`;
 *   never fall back to hidden default text.
 * - `rolePrompt === undefined` falls back to `getDefaultRolePrompt(roleSpec.id)`
 *   (or `""` when id is absent/unknown).
 * - Any other non-empty string is used trimmed verbatim.
 */
export function resolveRolePresetPrompt(
  roleSpec: Pick<TeamRole, "profileId" | "rolePrompt"> &
    Partial<Pick<TeamRole, "id">>,
): string {
  if (typeof roleSpec.profileId === "string" && roleSpec.profileId.trim().length > 0) {
    return "";
  }
  if (roleSpec.rolePrompt === undefined) {
    const id = typeof roleSpec.id === "string" ? roleSpec.id.trim() : "";
    if (id.length === 0) return "";
    return (getDefaultRolePrompt(id) ?? "").trim();
  }
  if (roleSpec.rolePrompt === "") return "";
  return roleSpec.rolePrompt.trim();
}

function compareSkillIds(a: PublicSkillSummary, b: PublicSkillSummary): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Member system prompt: this role's direct-model config, permissions, role
 * instructions and the common member safety red lines. Conductor dispatch rules and
 * other roles' rules are deliberately absent to keep the prompt small.
 *
 * Prefix-cache protection: when `authorizedSkills` is provided, the minimal skill
 * index is frozen at Turn 0 sorted by `id` (id, description, optional companion
 * file names only); an empty allowlist emits no skill section at all.
 */
export function buildMemberSystemPrompt(
  role: string,
  roleSpec: TeamRole,
  roleInstructions: string,
  lang: PromptLanguage,
  teamName: string = DEFAULT_TEAM_LABEL,
  authorizedSkills?: readonly PublicSkillSummary[],
): string {
  const none = t(lang, "member.initial.none");
  const resolvedTeamName =
    teamName.trim().length > 0 ? teamName : DEFAULT_TEAM_LABEL;

  const sections: string[] = [
    t(lang, "member.system.header", {
      teamName: resolvedTeamName,
      role,
    }),
    t(lang, "member.system.roleLine", {
      provider: roleSpec.profileId ? `Profile:${roleSpec.profileId}` : roleSpec.provider ?? none,
      model: roleSpec.model ?? none,
      thinking: roleSpec.thinking ?? none,
      permissions: roleSpec.permissions,
      bash: roleSpec.allowBash === true ? t(lang, "run.tail.yes") : t(lang, "run.tail.no"),
      whenToUse: roleSpec.whenToUse,
    }),
  ];

  if (roleInstructions.trim().length > 0) {
    sections.push(
      t(lang, "member.system.instructions", { instructions: roleInstructions }),
    );
  } else {
    sections.push(t(lang, "member.system.noInstructions"));
  }

  if (authorizedSkills && authorizedSkills.length > 0) {
    const sortedSkills = [...authorizedSkills].sort(compareSkillIds);
    const skillLines: string[] = [t(lang, "member.skills.header")];
    for (const skill of sortedSkills) {
      const fileSuffix =
        skill.files && skill.files.length > 0
          ? t(lang, "member.skills.files", { files: skill.files.join(", ") })
          : "";
      skillLines.push(
        t(lang, "member.skills.line", {
          id: skill.id,
          description: skill.description,
          filesSuffix: fileSuffix,
        }),
      );
    }
    sections.push(skillLines.join("\n"));
  }

  sections.push(
    t(lang, "member.system.permissionRule"),
    t(lang, "member.system.boundaries"),
    t(lang, "member.system.reporting"),
  );

  if (isReviewRole(role)) {
    sections.push(t(lang, "member.system.reviewRule"));
  }

  return sections.join("\n\n");
}

/** Full artifact paths already recorded as evidence for a completed dependency. */
function artifactPathsOf(dep: TaskContract): string[] {
  const evidence = dep.evidence;
  if (!evidence) return [];
  if (evidence.kind === "artifact-bundle") {
    return evidence.artifacts.map((artifact) => artifact.path);
  }
  return [...evidence.actualChangedPaths];
}

/**
 * Initial task packet for the first turn of a lease: full contract fields plus
 * directly completed dependency summaries. Each dependency summary is capped at
 * MAX_DEP_SUMMARY_CHARS and the combined summary text at
 * MAX_TOTAL_DEP_SUMMARY_CHARS with deterministic head truncation; artifact
 * paths and a task_show lookup handle stay attached for retrieval.
 */
export function buildInitialTaskPacket(
  task: TaskContract,
  lease: AttemptLease,
  completedDeps: readonly TaskContract[],
  lang: PromptLanguage,
  pendingDeliveries?: readonly MemberPendingDelivery[],
  opts?: BuildInitialTaskPacketOptions,
): string {
  const none = t(lang, "member.initial.none");
  const sections: string[] = [
    t(lang, "member.initial.header", { taskId: task.id, title: task.title }),
    t(lang, "member.initial.lease", {
      runId: opts?.runId ?? none,
      attemptId: lease.attemptId,
      leaseEpoch: lease.leaseEpoch,
      isolation: task.isolation,
      worktreePath: lease.worktreePath ?? none,
    }),
  ];

  const hotFiles = [
    ...new Set(
      (opts?.hotDirtyFiles ?? [])
        .map((file) => file.trim())
        .filter((file) => file.length > 0),
    ),
  ].slice(0, MAX_HOT_DIRTY_FILES);
  if (hotFiles.length > 0) {
    sections.push(
      t(lang, "member.initial.hotDirtyFiles", {
        files: hotFiles.map((file) => `- ${file}`).join("\n"),
      }),
    );
  }

  sections.push(
    t(lang, "member.initial.objective", { objective: task.objective }),
    t(lang, "member.initial.inScope", {
      value: bulletList(task.inScope, none),
    }),
    t(lang, "member.initial.outOfScope", {
      value: bulletList(task.outOfScope, none),
    }),
    t(lang, "member.initial.acceptance", {
      value: bulletList(task.acceptance, none),
    }),
    t(lang, "member.initial.verifyCommands", {
      value: bulletList(task.verifyCommands, none),
    }),
  );

  if (task.isolation === "shared-soft" && !isReadOnlyTaskKind(task.kind)) {
    sections.push(t(lang, "member.initial.sharedSoftSafety"));
  }

  const assignedSkills = normalizeSkillIds(task.skills);
  if (assignedSkills.length > 0) {
    sections.push(
      t(lang, "member.initial.skillsHint", {
        skills: assignedSkills.join(", "),
      }),
    );
  }

  if (completedDeps.length > 0) {
    const depLines: string[] = [
      t(lang, "member.deps.header", { count: completedDeps.length }),
    ];
    let remainingTotal = MAX_TOTAL_DEP_SUMMARY_CHARS;

    for (const dep of completedDeps) {
      const original = dep.summary;
      const originalChars = original.length;
      const allowed = Math.min(
        MAX_DEP_SUMMARY_CHARS,
        Math.max(0, remainingTotal),
      );
      const kept = original.slice(0, allowed);
      const keptChars = kept.length;
      const truncated = keptChars < originalChars;
      remainingTotal -= keptChars;

      const annotations: string[] = [];
      const paths = artifactPathsOf(dep);
      if (paths.length > 0) {
        annotations.push(`artifacts: ${paths.join(", ")}`);
      }
      annotations.push(`task_show: ${dep.id}`);

      const body = keptChars > 0 ? kept : none;
      const summary = `${body} (${annotations.join("; ")})`;

      depLines.push(
        t(lang, "member.deps.line", {
          taskId: dep.id,
          title: dep.title,
          summary,
        }),
      );
      if (truncated) {
        depLines.push(
          t(lang, "member.deps.truncated", { originalChars, keptChars }),
        );
      }
    }

    sections.push(depLines.join("\n"));
  }

  if (task.isolation === "remote-env") {
    sections.push(
      t(lang, "member.initial.artifactBundle", {
        attemptId: lease.attemptId,
      }),
    );
  }

  if (pendingDeliveries && pendingDeliveries.length > 0) {
    const packet = buildMemberPendingDeliveriesPacket(pendingDeliveries, lang, {
      lease,
    });
    if (packet.length > 0) {
      sections.push(packet);
    }
  }

  return sections.join("\n\n");
}

/**
 * Renders pending 1:1 fallback deliveries destined for a member (filtering out
 * expired items and items scoped to a foreign lease epoch / attempt / task).
 */
export function buildMemberPendingDeliveriesPacket(
  deliveries: readonly MemberPendingDelivery[],
  lang: PromptLanguage,
  opts?: { lease?: AttemptLease; now?: number },
): string {
  const lease = opts?.lease;
  const now = opts?.now;
  const fresh = deliveries.filter((item) => {
    if (now !== undefined && item.expiresAt <= now) return false;
    if (!lease) {
      return item.leaseEpoch === 0 && item.attemptId === null && item.taskId === null;
    }
    if (item.leaseEpoch !== 0 && item.leaseEpoch !== lease.leaseEpoch) {
      return false;
    }
    if (item.attemptId !== null && item.attemptId !== lease.attemptId) {
      return false;
    }
    if (item.taskId !== null && item.taskId !== lease.taskId) {
      return false;
    }
    return true;
  });

  if (fresh.length === 0) return "";

  const lines: string[] = [
    t(lang, "member.piggyback.header", { count: fresh.length }),
  ];
  for (const item of fresh) {
    const refsSuffix =
      item.refs.length > 0 ? ` [refs: ${item.refs.join(", ")}]` : "";
    lines.push(
      t(lang, "member.piggyback.line", {
        from: item.from,
        text: `${item.text}${refsSuffix}`,
      }),
    );
  }
  return lines.join("\n");
}
