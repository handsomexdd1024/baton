import { z } from "zod";
import {
  HumanGateSchema,
  MergeStrategySchema,
  PromptLanguageSchema,
  REASONING_EFFORTS,
  RunModeSchema,
  TeamTopologySchema,
  type HumanGate,
  type MergeStrategy,
  type PromptLanguage,
  type ReasoningEffort,
  type RunMode,
  type TeamRole,
  type TeamTopology,
} from "@baton/protocol";

/**
 * Private legacy shapes. These exist ONLY for one-shot migration and tests;
 * they are never re-exported from the public protocol or used at runtime.
 */
const LegacyAnchorRoleSchema = z
  .object({
    role: z.string().min(1),
    tier: z.string().min(1),
    singleton: z.boolean().default(false),
    isolation: z.string().default("worktree"),
    toolPolicy: z.string().min(1),
    instructions: z.string().default(""),
  })
  .passthrough();

const LegacyDynamicRoleSchema = z
  .object({
    pattern: z.string().min(1),
    tier: z.string().min(1),
    upgradeTiers: z.array(z.string()).default([]),
    isolation: z.string().default("worktree"),
    toolPolicy: z.string().min(1),
    maxInstances: z.number().int().positive().default(4),
    instructions: z.string().default(""),
  })
  .passthrough();

const LegacyTopologySchema = z
  .object({
    version: z.unknown().optional(),
    id: z.string().min(1).optional(),
    name: z.string().min(1),
    description: z.string().default(""),
    defaultMode: RunModeSchema.default("contract"),
    defaultGate: HumanGateSchema.default("risk-gate"),
    mergeStrategy: MergeStrategySchema.default("rebase"),
    language: PromptLanguageSchema.default("zh"),
    orchestratorTier: z.string().optional(),
    maxActiveMembers: z.number().int().positive().default(10),
    stallAlertsEnabled: z.boolean().optional(),
    skillMaskEnabled: z.boolean().optional(),
    tiers: z.record(z.string(), z.unknown()).optional(),
    anchors: z.array(LegacyAnchorRoleSchema).default([]),
    dynamicRoles: z.array(LegacyDynamicRoleSchema).default([]),
    rolePresets: z.record(z.string(), z.array(z.string())).optional(),
  })
  .passthrough();

const LegacyToolPolicySchema = z
  .object({
    allowWrite: z.boolean().default(false),
    allowShell: z.array(z.string()).default([]),
  })
  .passthrough();

const LegacyRouteEndpointSchema = z
  .object({
    provider: z.string().min(1),
    model: z.string().min(1),
    reasoningEffort: z.string().nullable().optional(),
  })
  .passthrough();

const LegacyTierRouteSchema = z
  .object({
    host: z.string().min(1).default("local"),
    primary: LegacyRouteEndpointSchema,
    maxConcurrency: z.number().int().positive().default(4),
  })
  .passthrough();

const LegacyRouteProfileSchema = z
  .object({
    toolPolicies: z.record(z.string(), LegacyToolPolicySchema).default({}),
    tiers: z.record(z.string(), LegacyTierRouteSchema).default({}),
  })
  .passthrough();

export const TeamMigrationIssueCodeSchema = z.enum([
  "LEGACY_PARSE_ERROR",
  "LEGACY_TEAM_INVALID",
  "LEGACY_TEAM_EMPTY",
  "UNRESOLVED_ROLE_POLICY",
  "UNRESOLVED_TIER_ROUTE",
  "DUPLICATE_ROLE_CONFLICT",
  "UNSUPPORTED_THINKING",
]);
export type TeamMigrationIssueCode = z.infer<
  typeof TeamMigrationIssueCodeSchema
>;

export const TeamMigrationIssueSchema = z.object({
  code: TeamMigrationIssueCodeSchema,
  teamId: z.string().optional(),
  teamName: z.string(),
  roleId: z.string().optional(),
  tier: z.string().optional(),
  message: z.string().min(1),
});
export type TeamMigrationIssue = z.infer<typeof TeamMigrationIssueSchema>;

/**
 * Structured result of migrating legacy `logical-teams.json` + route profile
 * data. Teams with any unresolved binding are omitted and reported as issues;
 * no model or fallback is guessed.
 */
export interface MigrateLegacyTeamsInput {
  /** Parsed legacy logical-teams JSON: either the array form or `{ teams }`. */
  logicalTeams: unknown;
  /** Parsed legacy host-routes.json profile object, when present. */
  hostRoutes?: unknown;
  /** Parsed legacy routes.yaml profile object, when present. */
  routesYaml?: unknown;
}

export interface MigrateLegacyTeamsResult {
  teams: TeamTopology[];
  issues: TeamMigrationIssue[];
}

const LEGACY_MODES: readonly RunMode[] = [
  "delegation",
  "team",
  "contract",
];

/** Preserve every effort emitted by legacy host configurations. */
const LEGACY_THINKING_MAP: Record<string, ReasoningEffort> = {
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

const LEGACY_FAMILY_PATTERN = /^(.+?)(?:-\*|\*)$/u;

function legacyFamilyName(raw: string): string {
  const trimmed = raw.trim();
  const patternMatch = LEGACY_FAMILY_PATTERN.exec(trimmed);
  if (patternMatch) return patternMatch[1]!;
  return trimmed.replace(/-\d+$/u, "");
}

function legacyTargetFamily(rawEntry: string): string {
  const trimmed = rawEntry.trim();
  if (trimmed.endsWith("-*")) return trimmed.slice(0, -2);
  return trimmed.replace(/-\d+$/u, "");
}

function collectLegacyTeams(raw: unknown): {
  teams: unknown[];
  error?: string;
} {
  if (Array.isArray(raw)) return { teams: raw };
  if (raw !== null && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    if (Array.isArray(record.teams)) return { teams: record.teams };
  }
  return {
    teams: [],
    error:
      "legacy logical-teams file must be a TeamTopology[] array or an object with a teams array",
  };
}

function schemaIssueText(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.map((part) => String(part)).join(".");
      return path.length > 0 ? `${path}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

interface ParsedRouteProfile {
  toolPolicies: Record<string, z.infer<typeof LegacyToolPolicySchema>>;
  tiers: Record<string, z.infer<typeof LegacyTierRouteSchema>>;
}

function parseLegacyProfile(
  raw: unknown,
): { profile?: ParsedRouteProfile; issues: TeamMigrationIssue[] } {
  if (raw === undefined || raw === null) return { issues: [] };
  const parsed = LegacyRouteProfileSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      issues: [
        {
          code: "LEGACY_PARSE_ERROR",
          teamName: "*",
          message: `legacy route profile is invalid: ${schemaIssueText(parsed.error)}`,
        },
      ],
    };
  }
  return {
    profile: {
      toolPolicies: parsed.data.toolPolicies,
      tiers: parsed.data.tiers,
    },
    issues: [],
  };
}

export function migrateLegacyTeams(
  input: MigrateLegacyTeamsInput,
): MigrateLegacyTeamsResult {
  const teams: TeamTopology[] = [];
  const issues: TeamMigrationIssue[] = [];

  const hostProfile = parseLegacyProfile(input.hostRoutes);
  const yamlProfile = parseLegacyProfile(input.routesYaml);
  issues.push(...hostProfile.issues, ...yamlProfile.issues);

  const collected = collectLegacyTeams(input.logicalTeams);
  if (collected.error) {
    issues.push({
      code: "LEGACY_PARSE_ERROR",
      teamName: "*",
      message: collected.error,
    });
    return { teams, issues };
  }
  if (collected.teams.length === 0) {
    issues.push({
      code: "LEGACY_TEAM_EMPTY",
      teamName: "*",
      message: "legacy logical-teams file contains no teams to migrate",
    });
    return { teams, issues };
  }

  const resolveTier = (tier: string) =>
    hostProfile.profile?.tiers[tier] ?? yamlProfile.profile?.tiers[tier];
  const resolvePolicy = (policyName: string) =>
    hostProfile.profile?.toolPolicies[policyName] ??
    yamlProfile.profile?.toolPolicies[policyName];

  for (const rawTeam of collected.teams) {
    const parsedTeam = LegacyTopologySchema.safeParse(rawTeam);
    if (!parsedTeam.success) {
      const teamName =
        rawTeam !== null && typeof rawTeam === "object"
          ? typeof (rawTeam as { name?: unknown }).name === "string"
            ? ((rawTeam as { name?: string }).name as string)
            : "*"
          : "*";
      issues.push({
        code: "LEGACY_TEAM_INVALID",
        teamName,
        message: `legacy team is invalid: ${schemaIssueText(parsedTeam.error)}`,
      });
      continue;
    }
    const legacyTeam = parsedTeam.data;
    const teamId = legacyTeam.id?.trim() || legacyTeam.name;
    const teamIssues: TeamMigrationIssue[] = [];
    const issue = (entry: Omit<TeamMigrationIssue, "teamName" | "teamId">) => {
      teamIssues.push({ ...entry, teamName: legacyTeam.name, teamId });
    };

    interface RoleAccumulator {
      id: string;
      tier: string;
      toolPolicy: string;
      permissions: "read-only" | "write";
      allowBash: boolean;
      maxConcurrency: number;
      host?: string;
      provider: string;
      model: string;
      thinking?: ReasoningEffort;
      modes: Set<RunMode>;
      instructions: string[];
    }
    const accumulators = new Map<string, RoleAccumulator>();

    const addRole = (params: {
      id: string;
      tier: string;
      toolPolicy: string;
      maxConcurrencyLimit: number;
      instructions: string;
    }) => {
      const roleId = params.id;
      const route = resolveTier(params.tier);
      if (!route) {
        issue({
          code: "UNRESOLVED_TIER_ROUTE",
          roleId,
          tier: params.tier,
          message: `role "${roleId}" uses tier "${params.tier}", which has no primary binding in host-routes.json or legacy routes.yaml`,
        });
        return;
      }
      const policy = resolvePolicy(params.toolPolicy);
      if (!policy) {
        issue({
          code: "UNRESOLVED_ROLE_POLICY",
          roleId,
          tier: params.tier,
          message: `role "${roleId}" uses tool policy "${params.toolPolicy}", which is absent from the legacy route profile`,
        });
        return;
      }
      const rawThinking = route.primary.reasoningEffort?.trim();
      let thinking: ReasoningEffort | undefined;
      if (rawThinking !== undefined && rawThinking.length > 0) {
        const mapped = LEGACY_THINKING_MAP[rawThinking];
        if (!mapped) {
          issue({
            code: "UNSUPPORTED_THINKING",
            roleId,
            tier: params.tier,
            message: `role "${roleId}" tier "${params.tier}" has unsupported legacy thinking "${rawThinking}" (expected ${REASONING_EFFORTS.join("/")})`,
          });
          return;
        }
        thinking = mapped;
      }
      const permissions: "read-only" | "write" = policy.allowWrite
        ? "write"
        : "read-only";
      const allowBash = permissions === "write" && policy.allowShell.length > 0;
      const host =
        route.host.trim().length > 0 && route.host.trim() !== "local"
          ? route.host.trim()
          : undefined;
      const maxConcurrency = Math.max(
        1,
        Math.min(params.maxConcurrencyLimit, route.maxConcurrency),
      );

      let modes: RunMode[];
      if (legacyTeam.rolePresets !== undefined) {
        modes = LEGACY_MODES.filter((mode) => {
          const preset = legacyTeam.rolePresets?.[mode] ?? [];
          return preset.some(
            (entry) => legacyTargetFamily(entry) === roleId,
          );
        });
      } else {
        modes = [...LEGACY_MODES];
      }

      const existing = accumulators.get(roleId);
      if (existing) {
        if (
          existing.tier !== params.tier ||
          existing.toolPolicy !== params.toolPolicy ||
          existing.provider !== route.primary.provider ||
          existing.model !== route.primary.model ||
          existing.thinking !== thinking ||
          existing.permissions !== permissions
        ) {
          issue({
            code: "DUPLICATE_ROLE_CONFLICT",
            roleId,
            tier: params.tier,
            message: `legacy role "${roleId}" appears with conflicting bindings (tiers "${existing.tier}" vs "${params.tier}")`,
          });
          return;
        }
        existing.maxConcurrency = Math.max(
          existing.maxConcurrency,
          maxConcurrency,
        );
        existing.allowBash = existing.allowBash || allowBash;
        for (const mode of modes) existing.modes.add(mode);
        if (
          params.instructions.trim().length > 0 &&
          !existing.instructions.includes(params.instructions)
        ) {
          existing.instructions.push(params.instructions);
        }
        return;
      }

      accumulators.set(roleId, {
        id: roleId,
        tier: params.tier,
        toolPolicy: params.toolPolicy,
        permissions,
        allowBash,
        maxConcurrency,
        ...(host !== undefined ? { host } : {}),
        provider: route.primary.provider,
        model: route.primary.model,
        ...(thinking !== undefined ? { thinking } : {}),
        modes: new Set(modes),
        instructions:
          params.instructions.trim().length > 0 ? [params.instructions] : [],
      });
    };

    for (const anchor of legacyTeam.anchors) {
      addRole({
        id: anchor.role.trim(),
        tier: anchor.tier.trim(),
        toolPolicy: anchor.toolPolicy,
        maxConcurrencyLimit: anchor.singleton ? 1 : 4,
        instructions: anchor.instructions,
      });
    }
    for (const dynamicRole of legacyTeam.dynamicRoles) {
      addRole({
        id: legacyFamilyName(dynamicRole.pattern),
        tier: dynamicRole.tier.trim(),
        toolPolicy: dynamicRole.toolPolicy,
        maxConcurrencyLimit: dynamicRole.maxInstances,
        instructions: dynamicRole.instructions,
      });
    }

    if (teamIssues.length > 0) {
      issues.push(...teamIssues);
      continue;
    }
    if (accumulators.size === 0) {
      issue({
        code: "LEGACY_TEAM_EMPTY",
        message: `legacy team "${legacyTeam.name}" declares no anchor or dynamic roles`,
      });
      issues.push(...teamIssues);
      continue;
    }

    const roles: TeamRole[] = [...accumulators.values()].map((acc) => ({
      id: acc.id,
      permissions: acc.permissions,
      ...(acc.allowBash ? { allowBash: true } : {}),
      maxConcurrency: acc.maxConcurrency,
      enabledInModes: LEGACY_MODES.filter((mode) => acc.modes.has(mode)),
      ...(acc.host !== undefined ? { host: acc.host } : {}),
      provider: acc.provider,
      model: acc.model,
      ...(acc.thinking !== undefined ? { thinking: acc.thinking } : {}),
      whenToUse: acc.instructions.join("\n"),
    }));

    const parsedNewTeam = TeamTopologySchema.safeParse({
      id: teamId,
      name: legacyTeam.name,
      description: legacyTeam.description,
      defaultMode: legacyTeam.defaultMode as RunMode,
      defaultGate: legacyTeam.defaultGate as HumanGate,
      mergeStrategy: legacyTeam.mergeStrategy as MergeStrategy,
      language: legacyTeam.language as PromptLanguage,
      maxActiveMembers: legacyTeam.maxActiveMembers,
      ...(typeof legacyTeam.stallAlertsEnabled === "boolean"
        ? { stallAlertsEnabled: legacyTeam.stallAlertsEnabled }
        : {}),
      ...(typeof legacyTeam.skillMaskEnabled === "boolean"
        ? { skillMaskEnabled: legacyTeam.skillMaskEnabled }
        : {}),
      roles,
    });
    if (!parsedNewTeam.success) {
      issue({
        code: "LEGACY_TEAM_INVALID",
        message: `migrated team "${legacyTeam.name}" is invalid: ${schemaIssueText(parsedNewTeam.error)}`,
      });
      issues.push(...teamIssues);
      continue;
    }
    teams.push(parsedNewTeam.data);
  }

  return { teams, issues };
}

export const LegacyMigrationReportSchema = z.object({
  version: z.literal(1),
  migratedAt: z.number().int().nonnegative(),
  issues: z.array(TeamMigrationIssueSchema),
  backupPaths: z.array(z.string()),
  sourcePaths: z.array(z.string()),
});
export type LegacyMigrationReport = z.infer<
  typeof LegacyMigrationReportSchema
>;
