import type {
  PromptLanguage,
  RunMode,
  RunState,
  TeamTopology,
} from "@baton/protocol";
import { MODE_POLICY_TABLE } from "../machine/mode.js";
import { t } from "./i18n.js";

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function listOrNone(values: readonly string[], noneLabel: string): string {
  return values.length > 0 ? values.join(", ") : noneLabel;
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
  const allowWorktree = MODE_POLICY_TABLE[state.mode].allowWorktree;
  const effectiveTemplateIsolation = (iso: string): string =>
    !allowWorktree && iso === "worktree" ? "shared-soft" : iso;
  const roleBoundaryLines: string[] = [
    t(lang, "run.tail.roleBoundaries"),
    t(lang, "run.tail.roleBoundary.captain"),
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
    roleBoundaryLines.push(t(lang, "run.tail.roleBoundary.review"));
  }
  sections.push(roleBoundaryLines.join("\n"));

  // Tier duties plus the anchor and dynamic roles declared by this topology.
  const tiers: string[] = [t(lang, "run.tail.tiers")];
  const tierLines = Object.entries(topology.tiers)
    .sort(([a], [b]) => compareStrings(a, b))
    .map(([tierId, tier]) =>
      t(lang, "run.tail.tierLine", {
        tier: tierId,
        summary: tier.summary,
        forbid: listOrNone(tier.forbid, none),
        requiredCapabilities: listOrNone(tier.requiredCapabilities, none),
      }),
    );
  const anchors = [...topology.anchors]
    .sort(
      (a, b) =>
        compareStrings(a.role, b.role) || compareStrings(a.tier, b.tier),
    );
  const anchorLines: string[] = [];
  for (const anchor of anchors) {
    anchorLines.push(
      t(lang, "run.tail.anchorLine", {
        role: anchor.role,
        tier: anchor.tier,
        singleton: anchor.singleton ? yes : no,
        isolation: effectiveTemplateIsolation(anchor.isolation),
        toolPolicy: anchor.toolPolicy,
      }),
    );
    if (anchor.instructions.trim().length > 0) {
      anchorLines.push(
        t(lang, "run.tail.instructions", {
          instructions: anchor.instructions,
        }),
      );
    }
  }
  const dynamicRoles = [...topology.dynamicRoles].sort(
    (a, b) =>
      compareStrings(a.pattern, b.pattern) || compareStrings(a.tier, b.tier),
  );
  const dynamicLines: string[] = [];
  for (const role of dynamicRoles) {
    dynamicLines.push(
      t(lang, "run.tail.dynamicRoleLine", {
        pattern: role.pattern,
        tier: role.tier,
        upgradeTiers: listOrNone(role.upgradeTiers, none),
        maxInstances: role.maxInstances,
        isolation: effectiveTemplateIsolation(role.isolation),
        toolPolicy: role.toolPolicy,
      }),
    );
    if (role.instructions.trim().length > 0) {
      dynamicLines.push(
        t(lang, "run.tail.instructions", {
          instructions: role.instructions,
        }),
      );
    }
  }
  if (
    tierLines.length === 0 &&
    anchorLines.length === 0 &&
    dynamicLines.length === 0
  ) {
    tiers.push(t(lang, "run.tail.tiersEmpty"));
  } else {
    tiers.push(...tierLines);
    if (anchorLines.length > 0) {
      tiers.push(t(lang, "run.tail.anchorRoles"), ...anchorLines);
    }
    if (dynamicLines.length > 0) {
      tiers.push(t(lang, "run.tail.dynamicRoles"), ...dynamicLines);
    }
  }
  sections.push(tiers.join("\n"));

  // Current mode / gate rules are dynamic tail state, never static prefix state.
  sections.push(
    [
      t(lang, "run.tail.mode"),
      buildTierPolicyBrief(state.mode, lang),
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
