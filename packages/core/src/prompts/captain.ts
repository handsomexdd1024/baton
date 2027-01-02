import {
  isWildcardSkillList,
  normalizeSkillIdList,
  type PromptLanguage,
  type RunMode,
  type RunState,
  type TeamTopology,
} from "@baton/protocol";
import { resolveRunVisibleRoles } from "../machine/mode.js";
import {
  isRoleSkillMaskEnabled,
  resolveRoleAllowedSkills,
} from "../store/skills.js";
import { t } from "./i18n.js";

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Concise unified skill summary: `skills: [*]`, `skills: [a, b]` or `skills: []`. */
function formatSkillSummary(skills: readonly string[]): string {
  const normalized = normalizeSkillIdList(skills);
  if (normalized.length === 0) return "skills: []";
  if (isWildcardSkillList(normalized)) return "skills: [*]";
  return `skills: [${normalized.join(", ")}]`;
}

/**
 * Prefix-cache invariant: the output depends only on the sorted team catalog and
 * the language. It never receives or embeds run state, run ids, timestamps, task
 * counts or active status.
 */
export function buildStaticCaptainSystemPrompt(
  teamCatalog: readonly { name: string; description: string }[],
  lang: PromptLanguage,
): string {
  const sorted = [...teamCatalog].sort(
    (a, b) =>
      compareStrings(a.name, b.name) ||
      compareStrings(a.description, b.description),
  );
  const teams =
    sorted.length > 0
      ? sorted
          .map((team) =>
            t(lang, "captain.static.teamLine", {
              name: team.name,
              description: team.description,
            }),
          )
          .join("\n")
      : t(lang, "captain.static.teamsEmpty");
  return t(lang, "captain.static.prefix", { teams });
}

/**
 * Returns a concise, mode-specific hard-rule brief for runtime tail injection
 * and tool responses without modifying the static captain system prompt prefix.
 */
export function buildTierPolicyBrief(
  mode: RunMode,
  lang: PromptLanguage,
): string {
  return t(lang, `run.tail.mode.${mode}`);
}

export function buildRunTailInjection(
  state: RunState,
  topology: TeamTopology,
): string {
  const lang = state.language;
  const none = t(lang, "run.tail.none");
  const yes = t(lang, "run.tail.yes");
  const no = t(lang, "run.tail.no");
  const sections: string[] = [];

  const taskCount = Object.keys(state.tasks).length;
  const activeLeaseCount = Object.values(state.leases).filter(
    (lease) => lease.status === "active",
  ).length;
  const pendingApprovalCount = Object.values(state.approvals).filter(
    (approval) => approval.status === "pending",
  ).length;

  const effectiveGate =
    state.mode === "none"
      ? "none"
      : state.mode === "delegation"
        ? "auto"
        : state.gate;

  sections.push(t(lang, "run.tail.header"));
  sections.push(
    t(lang, "run.tail.identity", {
      runId: state.runId,
      teamName: state.teamName,
      topologyName: topology.name,
      status: state.status,
      mode: state.mode,
      gate: effectiveGate,
      taskCount,
      activeLeaseCount,
      pendingApprovalCount,
      mergeQueueCount: state.mergeQueue.length,
      commSeq: state.commSeq,
    }),
  );
  if (topology.description.trim().length > 0) {
    sections.push(
      t(lang, "run.tail.topologyDescription", {
        description: topology.description,
      }),
    );
  }

  // Role boundaries adapt by tier: L0 omits SharedNotes & review; L1 enables SharedNotes but omits review.
  const isNoneMode = state.mode === "none";
  const isDelegationMode = state.mode === "delegation";
  const isLightMode = isNoneMode || isDelegationMode;
  const roleBoundaryLines: string[] = [
    t(lang, "run.tail.roleBoundaries"),
    t(
      lang,
      isNoneMode
        ? "run.tail.roleBoundary.captain.none"
        : isDelegationMode
          ? "run.tail.roleBoundary.captain.delegation"
          : "run.tail.roleBoundary.captain",
    ),
    t(
      lang,
      isNoneMode
        ? "run.tail.roleBoundary.member.none"
        : isDelegationMode
          ? "run.tail.roleBoundary.member.delegation"
          : "run.tail.roleBoundary.member",
    ),
  ];
  if (!isLightMode) {
    roleBoundaryLines.push(
      t(
        lang,
        state.mode === "team"
          ? "run.tail.roleBoundary.review.team"
          : "run.tail.roleBoundary.review",
      ),
    );
  }
  sections.push(roleBoundaryLines.join("\n"));

  // Explicit / bounded enabledRoles is the authoritative immutable launch-time
  // role-family mask (preserving opted-in optional roles such as `specialist`);
  // only legacy pre-v1.5 unbounded snapshots fall back to `enabledInModes`.
  const modeRoles = [...resolveRunVisibleRoles(state, topology)].sort((a, b) =>
    compareStrings(a.id, b.id),
  );
  const roleLines = modeRoles.map((role) => {
    const maskEnabled = isRoleSkillMaskEnabled({
      role: role.id,
      topology,
      roleSpec: role,
    });
    const skillSummary = maskEnabled
      ? formatSkillSummary(
          resolveRoleAllowedSkills({
            role: role.id,
            roleSkillMask: state.roleSkillMask,
            topology,
            roleSpec: role,
          }),
        )
      : formatSkillSummary(["*"]);
    return (
      t(lang, "run.tail.roleLine", {
        role: role.id,
        provider: role.profileId ? `Profile:${role.profileId}` : role.provider ?? none,
        model: role.model ?? none,
        thinking: role.thinking ?? none,
        permissions: role.permissions,
        bash: role.allowBash === true ? yes : no,
        maxConcurrency: role.maxConcurrency,
        whenToUse: role.whenToUse,
        host: role.host ?? "local",
      }) + t(lang, "run.tail.roleSkills", { skills: skillSummary })
    );
  });
  const captainMaskEnabled = isRoleSkillMaskEnabled({
    role: "captain",
    topology,
  });
  const captainSkillSummary = captainMaskEnabled
    ? formatSkillSummary(
        resolveRoleAllowedSkills({
          role: "captain",
          roleSkillMask: state.roleSkillMask,
          topology,
        }),
      )
    : formatSkillSummary(["*"]);
  const roleSection: string[] = [
    t(lang, "run.tail.roles"),
    t(lang, "run.tail.captainSkills", { skills: captainSkillSummary }),
  ];
  if (roleLines.length === 0) {
    roleSection.push(t(lang, "run.tail.rolesEmpty"));
  } else {
    roleSection.push(...roleLines);
  }
  roleSection.push(t(lang, "run.tail.roleDirective"));
  sections.push(roleSection.join("\n"));

  // Current mode / gate rules are dynamic tail state, never static prefix state.
  sections.push(
    [
      t(lang, "run.tail.mode"),
      buildTierPolicyBrief(state.mode, lang),
      t(lang, "run.tail.modeLock"),
    ].join("\n"),
  );
  sections.push(
    [
      t(lang, "run.tail.gate"),
      t(
        lang,
        state.mode === "none"
          ? "run.tail.gate.none"
          : state.mode === "delegation"
            ? "run.tail.gate.delegation"
            : `run.tail.gate.${state.gate}`,
      ),
    ].join("\n"),
  );

  const expansionBody =
    state.mode === "none"
      ? t(lang, "run.tail.expansion.none")
      : state.mode === "delegation"
        ? t(lang, "run.tail.expansion.delegation")
        : state.mode === "team"
          ? t(lang, "run.tail.expansion.team", {
              maxActiveMembers: topology.maxActiveMembers,
            })
          : t(lang, "run.tail.expansion.body", {
              maxActiveMembers: topology.maxActiveMembers,
            });
  sections.push([t(lang, "run.tail.expansion"), expansionBody].join("\n"));

  const smokeCommands =
    state.integrationSmokeCommands.length > 0
      ? state.integrationSmokeCommands.join(" && ")
      : t(lang, "run.tail.smokeNone");
  const wrapupBody =
    state.mode === "none"
      ? t(lang, "run.tail.wrapup.none")
      : state.mode === "delegation"
        ? t(lang, "run.tail.wrapup.delegation")
        : state.mode === "team"
          ? t(lang, "run.tail.wrapup.team", {
              integrationBranch: state.integrationBranch,
              smokeCommands,
            })
          : t(lang, "run.tail.wrapup.body", {
              integrationBranch: state.integrationBranch,
              smokeCommands,
            });
  sections.push([t(lang, "run.tail.wrapup"), wrapupBody].join("\n"));

  return sections.join("\n\n");
}

function utf8Bytes(input: string): number[] {
  const bytes: number[] = [];
  for (let index = 0; index < input.length; index += 1) {
    let code = input.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < input.length) {
      const low = input.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        index += 1;
      }
    }
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return bytes;
}

/** Pure-JS deterministic FNV-1a 64-bit fingerprint rendered as 16 lowercase hex chars. */
export function computePromptFingerprint(prompt: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of utf8Bytes(prompt)) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}
