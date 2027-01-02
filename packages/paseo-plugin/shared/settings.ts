import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import {
  DEFAULT_LOGICAL_TEAMS,
  DEFAULT_STANDARD_TEAM,
  ReviewPolicySchema,
  TeamTopologySchema,
  WorkspaceRoleSkillsSchema,
  WorkspaceTeamConfigSchema,
  normalizeSkillIdList,
  type ReviewPolicy,
  type TeamTopology,
  type WorkspaceRoleSkills,
  type WorkspaceTeamConfig,
} from "./contracts.js";

export { DEFAULT_LOGICAL_TEAMS, DEFAULT_STANDARD_TEAM, WorkspaceRoleSkillsSchema };
export type { WorkspaceRoleSkills };

/**
 * Paseo host settings document `teams` (mirrors `<configDir>/teams.json`).
 * Stores the flat logical team templates shared by this host's UI/engine.
 * Legacy `logical-teams` / `host-routes` documents are migrated and retired.
 */
export const TeamsSettingsSchema = z.object({
  teams: z.array(TeamTopologySchema),
});
export type TeamsSettings = z.infer<typeof TeamsSettingsSchema>;

export const teamsSettings = defineSettings({
  id: "teams",
  scope: "host",
  version: 1,
  schema: TeamsSettingsSchema,
});

/** Paseo workspace metadata key storing the authoritative per-workspace team config. */
export const WORKSPACE_TEAM_METADATA_KEY = "orchestrator.teamConfig";

/** Paseo workspace metadata key storing per-team ReviewPolicy overrides without cloning global teams. */
export const WORKSPACE_REVIEW_POLICY_OVERRIDES_METADATA_KEY =
  "orchestrator.reviewPolicyOverrides";

export const WorkspaceReviewPolicyOverridesSchema = z.record(
  z.string().min(1),
  ReviewPolicySchema,
);
export type WorkspaceReviewPolicyOverrides = z.infer<
  typeof WorkspaceReviewPolicyOverridesSchema
>;

const BLOCKED_METADATA_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/** Paseo workspace metadata key storing per-team extra role skill mounts (`teamId -> roleId -> skillIds`). */
export const WORKSPACE_ROLE_SKILL_OVERRIDES_METADATA_KEY =
  "orchestrator.workspaceRoleSkills";

const WorkspaceRoleSkillOverridesInnerSchema = z
  .record(z.string().min(1), WorkspaceRoleSkillsSchema)
  .superRefine((raw, ctx) => {
    for (const teamId of Object.keys(raw)) {
      const trimmed = teamId.trim();
      if (trimmed.length === 0 || BLOCKED_METADATA_KEYS.has(trimmed)) {
        ctx.addIssue({
          code: "custom",
          path: [teamId],
          message:
            "Team id key must be non-empty and not a reserved prototype property",
        });
      }
    }
  });

function preprocessWorkspaceRoleSkillOverridesInput(
  raw: Record<string, WorkspaceRoleSkills>,
  ctx: z.RefinementCtx,
): unknown {
  const candidate: unknown = raw;
  if (
    candidate !== null &&
    typeof candidate === "object" &&
    !Array.isArray(candidate) &&
    Object.prototype.hasOwnProperty.call(candidate, "__proto__")
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["__proto__"],
      message:
        "Team id key must be non-empty and not a reserved prototype property",
    });
    return z.NEVER;
  }
  return candidate;
}

/**
 * Per-team workspace role skill overrides (`teamId -> roleId -> skillIds`).
 * Uses standard JSON Schema-compatible `z.record(...)` wrapped with a lightweight
 * `z.preprocess` guard so `z.toJSONSchema()` succeeds while still rejecting
 * non-objects, empty/blank keys, invalid nested role maps, and prototype pollution
 * keys (`__proto__`, `constructor`, `prototype`, including JSON-parsed own
 * `__proto__` properties that `z.record` skips silently).
 */
export const WorkspaceRoleSkillOverridesSchema = z.preprocess(
  preprocessWorkspaceRoleSkillOverridesInput,
  WorkspaceRoleSkillOverridesInnerSchema,
);
export type WorkspaceRoleSkillOverrides = z.infer<
  typeof WorkspaceRoleSkillOverridesSchema
>;

const SkillIdArraySchema = z.array(z.string().min(1));

/** Safely parse per-team ReviewPolicy overrides from Paseo workspace metadata. */
export function parseWorkspaceReviewPolicyOverridesMetadata(
  metadata: unknown,
): WorkspaceReviewPolicyOverrides {
  if (metadata === null || typeof metadata !== "object") return {};
  const raw = (metadata as Record<string, unknown>)[
    WORKSPACE_REVIEW_POLICY_OVERRIDES_METADATA_KEY
  ];
  if (raw === null || raw === undefined || typeof raw !== "object") return {};
  const out: WorkspaceReviewPolicyOverrides = {};
  for (const [teamId, value] of Object.entries(raw as Record<string, unknown>)) {
    const trimmed = teamId.trim();
    if (!trimmed || BLOCKED_METADATA_KEYS.has(trimmed)) continue;
    const parsed = ReviewPolicySchema.safeParse(value);
    if (parsed.success) {
      out[trimmed] = parsed.data;
    }
  }
  return out;
}

/**
 * Safely parse per-team workspace role skill overrides from Paseo workspace metadata.
 * Filters invalid/blank team keys, invalid/blank role keys, prototype pollution keys
 * (`__proto__`, `constructor`, `prototype`), and non-array/invalid skill entries.
 */
export function parseWorkspaceRoleSkillOverridesMetadata(
  metadata: unknown,
): WorkspaceRoleSkillOverrides {
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) {
    return {};
  }
  const raw = (metadata as Record<string, unknown>)[
    WORKSPACE_ROLE_SKILL_OVERRIDES_METADATA_KEY
  ];
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out: WorkspaceRoleSkillOverrides = {};
  for (const [teamId, rawRoles] of Object.entries(raw as Record<string, unknown>)) {
    const trimmedTeamId = teamId.trim();
    if (!trimmedTeamId || BLOCKED_METADATA_KEYS.has(trimmedTeamId)) continue;
    if (rawRoles === null || typeof rawRoles !== "object" || Array.isArray(rawRoles)) {
      continue;
    }
    const roleMap: WorkspaceRoleSkills = {};
    for (const [roleId, rawSkills] of Object.entries(
      rawRoles as Record<string, unknown>,
    )) {
      const trimmedRoleId = roleId.trim();
      if (!trimmedRoleId || BLOCKED_METADATA_KEYS.has(trimmedRoleId)) continue;
      const parsedSkills = SkillIdArraySchema.safeParse(rawSkills);
      if (parsedSkills.success) {
        roleMap[trimmedRoleId] = normalizeSkillIdList(parsedSkills.data);
      }
    }
    if (Object.keys(roleMap).length > 0) {
      out[trimmedTeamId] = roleMap;
    }
  }
  return out;
}

/** Local plugin cache file schema (`configDir/workspace-teams.json`). */
export const WorkspaceTeamsCacheSchema = z.object({
  version: z.literal(1),
  workspaces: z.record(z.string(), WorkspaceTeamConfigSchema),
});
export type WorkspaceTeamsCache = z.infer<typeof WorkspaceTeamsCacheSchema>;

/** Result of reading a workspace team config (metadata or cache fallback). */
export type WorkspaceTeamReadResult = {
  config: WorkspaceTeamConfig | null;
  revision: string | null;
};

/** Result of saving/clearing a workspace team config. */
export type WorkspaceTeamSaveResult = WorkspaceTeamReadResult;

/** Safely parse a Paseo workspace metadata record into a workspace team config. */
export function parseWorkspaceTeamMetadata(
  metadata: unknown,
): WorkspaceTeamConfig | null {
  if (metadata === null || typeof metadata !== "object") return null;
  const raw = (metadata as Record<string, unknown>)[WORKSPACE_TEAM_METADATA_KEY];
  if (raw === null || raw === undefined) return null;
  const parsed = WorkspaceTeamConfigSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export const DEFAULT_LOGICAL_TEAMS_SETTINGS: TeamsSettings = {
  teams: DEFAULT_LOGICAL_TEAMS,
};
export const DEFAULT_TEAMS_SETTINGS: TeamsSettings = DEFAULT_LOGICAL_TEAMS_SETTINGS;
