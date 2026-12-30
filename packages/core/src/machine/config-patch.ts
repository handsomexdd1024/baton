import {
  ConfigPatchOpSchema,
  HostRouteProfileSchema,
  StallTriageConfigSchema,
  StallTriagePatchSchema,
  TeamTopologySchema,
  err,
  ok,
  type AssistRecipeId,
  type ConfigPatchOp,
  type HostRouteProfile,
  type KernelResult,
  type SemanticDiffEntry,
  type StallTriageConfig,
  type TeamTopology,
  type TierRouteSpec,
} from "@baton/protocol";

const BLOCKED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneDeepSafe<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneDeepSafe(item)) as T;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (BLOCKED_KEYS.has(key)) continue;
      out[key] = cloneDeepSafe(value[key]);
    }
    return out as T;
  }
  return value;
}

function schemaIssues(error: {
  issues: readonly { path: readonly PropertyKey[]; message: string }[];
}): string[] {
  return error.issues.map((issue) => {
    const p = issue.path.map((part) => String(part)).join(".");
    return p.length > 0 ? `${p}: ${issue.message}` : issue.message;
  });
}

function formatDiffValue(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function formatRouteSummary(route: TierRouteSpec): string {
  const effort = route.primary.reasoningEffort
    ? `:${route.primary.reasoningEffort}`
    : "";
  return `${route.host} -> ${route.primary.provider}/${route.primary.model}${effort}`;
}

export interface ApplyConfigPatchResult {
  teams: TeamTopology[];
  profile: HostRouteProfile;
  diff: SemanticDiffEntry[];
  warnings: string[];
}

function findTeam(
  teams: TeamTopology[],
  teamName: string,
): TeamTopology | undefined {
  return teams.find((team) => team.name === teamName);
}

function getTierFieldValue(route: TierRouteSpec, field: string): unknown {
  switch (field) {
    case "host":
      return route.host;
    case "primary.provider":
      return route.primary.provider;
    case "primary.model":
      return route.primary.model;
    case "primary.reasoningEffort":
      return route.primary.reasoningEffort ?? null;
    case "fallback":
      return route.fallback;
    case "maxConcurrency":
      return route.maxConcurrency;
    case "toolPolicy":
      return route.toolPolicy ?? null;
    case "transportMode":
      return route.transportMode;
    default:
      return undefined;
  }
}

function applyTierField(
  route: TierRouteSpec,
  op: Extract<ConfigPatchOp, { op: "update_tier_field" }>,
): void {
  switch (op.field) {
    case "host":
      route.host = op.value;
      break;
    case "primary.provider":
      route.primary.provider = op.value;
      break;
    case "primary.model":
      route.primary.model = op.value;
      break;
    case "primary.reasoningEffort":
      if (op.value === null) {
        delete route.primary.reasoningEffort;
      } else {
        route.primary.reasoningEffort = op.value;
      }
      break;
    case "fallback":
      route.fallback = cloneDeepSafe(op.value);
      break;
    case "maxConcurrency":
      route.maxConcurrency = op.value;
      break;
    case "toolPolicy":
      if (op.value === null) {
        delete route.toolPolicy;
      } else {
        route.toolPolicy = op.value;
      }
      break;
    case "transportMode":
      route.transportMode = op.value;
      break;
  }
}

function getTeamFieldValue(team: TeamTopology, field: string): unknown {
  switch (field) {
    case "description":
      return team.description;
    case "defaultMode":
      return team.defaultMode;
    case "defaultGate":
      return team.defaultGate;
    case "mergeStrategy":
      return team.mergeStrategy;
    case "language":
      return team.language;
    case "orchestratorTier":
      return team.orchestratorTier;
    case "maxActiveMembers":
      return team.maxActiveMembers;
    default:
      return undefined;
  }
}

function applyTeamField(
  team: TeamTopology,
  op: Extract<ConfigPatchOp, { op: "set_team_field" }>,
): void {
  switch (op.field) {
    case "description":
      team.description = op.value;
      break;
    case "defaultMode":
      team.defaultMode = op.value;
      break;
    case "defaultGate":
      team.defaultGate = op.value;
      break;
    case "mergeStrategy":
      team.mergeStrategy = op.value;
      break;
    case "language":
      team.language = op.value;
      break;
    case "orchestratorTier":
      team.orchestratorTier = op.value;
      break;
    case "maxActiveMembers":
      team.maxActiveMembers = op.value;
      break;
  }
}

function valuesEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Pure, in-memory patch applier for the 7 strongly typed `ConfigPatchOp` variants.
 * Never mutates `baseTeams` or `baseProfile`, validates every op and resulting
 * schema, and returns structured `SemanticDiffEntry[]`.
 */
export function applyConfigPatchOps(
  baseTeams: readonly TeamTopology[],
  baseProfile: HostRouteProfile,
  ops: readonly ConfigPatchOp[],
): KernelResult<ApplyConfigPatchResult> {
  const teams = baseTeams.map((team) => cloneDeepSafe(team));
  const profile: HostRouteProfile = cloneDeepSafe(baseProfile);
  const diff: SemanticDiffEntry[] = [];
  const warnings: string[] = [];

  for (let i = 0; i < ops.length; i += 1) {
    const rawOp = ops[i];
    const parsedOp = ConfigPatchOpSchema.safeParse(rawOp);
    if (!parsedOp.success) {
      return err(
        "ERR_CONTRACT_VIOLATION",
        `Invalid ConfigPatchOp at index ${i}`,
        { index: i, issues: schemaIssues(parsedOp.error) },
      );
    }
    const op = parsedOp.data;

    switch (op.op) {
      case "set_tier_route": {
        if (BLOCKED_KEYS.has(op.tierId)) {
          return err(
            "ERR_CONTRACT_VIOLATION",
            `Forbidden tierId "${op.tierId}"`,
            { index: i, tierId: op.tierId },
          );
        }
        const existed = Object.prototype.hasOwnProperty.call(
          profile.tiers,
          op.tierId,
        );
        const beforeRoute = existed ? profile.tiers[op.tierId]! : undefined;
        const nextRoute = cloneDeepSafe(op.route);
        if (existed && valuesEqual(beforeRoute, nextRoute)) {
          break;
        }
        profile.tiers[op.tierId] = nextRoute;
        const before = beforeRoute ? formatRouteSummary(beforeRoute) : null;
        const after = formatRouteSummary(nextRoute);
        diff.push({
          scope: "tier",
          target: op.tierId,
          kind: existed ? "updated" : "added",
          before,
          after,
          summary: existed
            ? `Updated tier "${op.tierId}" route: ${before} -> ${after}`
            : `Added tier "${op.tierId}" route: ${after}`,
        });
        break;
      }

      case "update_tier_field": {
        if (!Object.prototype.hasOwnProperty.call(profile.tiers, op.tierId)) {
          return err(
            "ERR_NOT_FOUND",
            `Tier "${op.tierId}" not found in host route profile`,
            { index: i, op: op.op, tierId: op.tierId },
          );
        }
        const route = profile.tiers[op.tierId]!;
        const beforeVal = getTierFieldValue(route, op.field);
        applyTierField(route, op);
        const afterVal = getTierFieldValue(route, op.field);
        if (!valuesEqual(beforeVal, afterVal)) {
          const before = formatDiffValue(beforeVal);
          const after = formatDiffValue(afterVal);
          diff.push({
            scope: "tier",
            target: op.tierId,
            field: op.field,
            kind: "updated",
            before,
            after,
            summary: `Updated tier "${op.tierId}".${op.field}: ${before ?? "(unset)"} -> ${after ?? "(unset)"}`,
          });
        }
        break;
      }

      case "upsert_anchor": {
        const team = findTeam(teams, op.teamName);
        if (!team) {
          return err("ERR_NOT_FOUND", `Team "${op.teamName}" not found`, {
            index: i,
            op: op.op,
            teamName: op.teamName,
          });
        }
        const nextAnchor = cloneDeepSafe(op.anchor);
        const idx = team.anchors.findIndex((a) => a.role === nextAnchor.role);
        if (idx === -1) {
          team.anchors.push(nextAnchor);
          diff.push({
            scope: "role",
            target: `${op.teamName}/${nextAnchor.role}`,
            field: "anchor",
            kind: "added",
            before: null,
            after: `tier=${nextAnchor.tier}, isolation=${nextAnchor.isolation}, toolPolicy=${nextAnchor.toolPolicy}`,
            summary: `Added anchor role "${nextAnchor.role}" to team "${op.teamName}" (tier "${nextAnchor.tier}")`,
          });
        } else {
          const beforeAnchor = team.anchors[idx]!;
          if (!valuesEqual(beforeAnchor, nextAnchor)) {
            team.anchors[idx] = nextAnchor;
            diff.push({
              scope: "role",
              target: `${op.teamName}/${nextAnchor.role}`,
              field: "anchor",
              kind: "updated",
              before: `tier=${beforeAnchor.tier}, isolation=${beforeAnchor.isolation}, toolPolicy=${beforeAnchor.toolPolicy}`,
              after: `tier=${nextAnchor.tier}, isolation=${nextAnchor.isolation}, toolPolicy=${nextAnchor.toolPolicy}`,
              summary: `Updated anchor role "${nextAnchor.role}" in team "${op.teamName}" (tier "${beforeAnchor.tier}" -> "${nextAnchor.tier}")`,
            });
          }
        }
        break;
      }

      case "upsert_dynamic_role": {
        const team = findTeam(teams, op.teamName);
        if (!team) {
          return err("ERR_NOT_FOUND", `Team "${op.teamName}" not found`, {
            index: i,
            op: op.op,
            teamName: op.teamName,
          });
        }
        const nextRole = cloneDeepSafe(op.dynamicRole);
        const idx = team.dynamicRoles.findIndex(
          (r) => r.pattern === nextRole.pattern,
        );
        if (idx === -1) {
          team.dynamicRoles.push(nextRole);
          diff.push({
            scope: "role",
            target: `${op.teamName}/${nextRole.pattern}`,
            field: "dynamicRole",
            kind: "added",
            before: null,
            after: `tier=${nextRole.tier}, maxInstances=${nextRole.maxInstances}, isolation=${nextRole.isolation}`,
            summary: `Added dynamic role "${nextRole.pattern}" to team "${op.teamName}" (tier "${nextRole.tier}")`,
          });
        } else {
          const beforeRole = team.dynamicRoles[idx]!;
          if (!valuesEqual(beforeRole, nextRole)) {
            team.dynamicRoles[idx] = nextRole;
            diff.push({
              scope: "role",
              target: `${op.teamName}/${nextRole.pattern}`,
              field: "dynamicRole",
              kind: "updated",
              before: `tier=${beforeRole.tier}, maxInstances=${beforeRole.maxInstances}, isolation=${beforeRole.isolation}`,
              after: `tier=${nextRole.tier}, maxInstances=${nextRole.maxInstances}, isolation=${nextRole.isolation}`,
              summary: `Updated dynamic role "${nextRole.pattern}" in team "${op.teamName}" (tier "${beforeRole.tier}" -> "${nextRole.tier}")`,
            });
          }
        }
        break;
      }

      case "remove_role": {
        const team = findTeam(teams, op.teamName);
        if (!team) {
          return err("ERR_NOT_FOUND", `Team "${op.teamName}" not found`, {
            index: i,
            op: op.op,
            teamName: op.teamName,
          });
        }
        if (op.roleKind === "anchor") {
          const idx = team.anchors.findIndex((a) => a.role === op.identifier);
          if (idx === -1) {
            return err(
              "ERR_NOT_FOUND",
              `Anchor role "${op.identifier}" not found in team "${op.teamName}"`,
              { index: i, op: op.op, teamName: op.teamName, identifier: op.identifier },
            );
          }
          const removed = team.anchors.splice(idx, 1)[0]!;
          diff.push({
            scope: "role",
            target: `${op.teamName}/${op.identifier}`,
            field: "anchor",
            kind: "removed",
            before: `tier=${removed.tier}, isolation=${removed.isolation}`,
            after: null,
            summary: `Removed anchor role "${op.identifier}" from team "${op.teamName}"`,
          });
        } else {
          const idx = team.dynamicRoles.findIndex(
            (r) => r.pattern === op.identifier,
          );
          if (idx === -1) {
            return err(
              "ERR_NOT_FOUND",
              `Dynamic role "${op.identifier}" not found in team "${op.teamName}"`,
              { index: i, op: op.op, teamName: op.teamName, identifier: op.identifier },
            );
          }
          const removed = team.dynamicRoles.splice(idx, 1)[0]!;
          diff.push({
            scope: "role",
            target: `${op.teamName}/${op.identifier}`,
            field: "dynamicRole",
            kind: "removed",
            before: `tier=${removed.tier}, maxInstances=${removed.maxInstances}`,
            after: null,
            summary: `Removed dynamic role "${op.identifier}" from team "${op.teamName}"`,
          });
        }
        break;
      }

      case "set_team_field": {
        const team = findTeam(teams, op.teamName);
        if (!team) {
          return err("ERR_NOT_FOUND", `Team "${op.teamName}" not found`, {
            index: i,
            op: op.op,
            teamName: op.teamName,
          });
        }
        const beforeVal = getTeamFieldValue(team, op.field);
        applyTeamField(team, op);
        const afterVal = getTeamFieldValue(team, op.field);
        if (!valuesEqual(beforeVal, afterVal)) {
          const before = formatDiffValue(beforeVal);
          const after = formatDiffValue(afterVal);
          diff.push({
            scope: "team",
            target: op.teamName,
            field: op.field,
            kind: "updated",
            before,
            after,
            summary: `Updated team "${op.teamName}".${op.field}: ${before ?? "(unset)"} -> ${after ?? "(unset)"}`,
          });
        }
        break;
      }

      case "set_stall_triage": {
        const patchParsed = StallTriagePatchSchema.safeParse(op.patch);
        if (!patchParsed.success) {
          return err(
            "ERR_CONTRACT_VIOLATION",
            `Invalid stallTriage patch at index ${i}`,
            { index: i, issues: schemaIssues(patchParsed.error) },
          );
        }
        const hadExisting = profile.stallTriage !== undefined;
        const prevStall: Partial<StallTriageConfig> = profile.stallTriage
          ? cloneDeepSafe(profile.stallTriage)
          : {};
        const mergedRaw: Record<string, unknown> = { ...prevStall };
        for (const [key, val] of Object.entries(patchParsed.data)) {
          if (BLOCKED_KEYS.has(key) || val === undefined) continue;
          mergedRaw[key] = cloneDeepSafe(val);
        }
        const stallParsed = StallTriageConfigSchema.safeParse(mergedRaw);
        if (!stallParsed.success) {
          return err(
            "ERR_CONTRACT_VIOLATION",
            `Invalid resulting stallTriage configuration at index ${i}`,
            { index: i, issues: schemaIssues(stallParsed.error) },
          );
        }
        profile.stallTriage = stallParsed.data;
        for (const [key, val] of Object.entries(patchParsed.data)) {
          if (BLOCKED_KEYS.has(key) || val === undefined) continue;
          const prevVal = (prevStall as Record<string, unknown>)[key];
          if (!valuesEqual(prevVal, val)) {
            const before = formatDiffValue(prevVal);
            const after = formatDiffValue(val);
            diff.push({
              scope: "stallTriage",
              target: "stallTriage",
              field: key,
              kind: hadExisting && prevVal !== undefined ? "updated" : "added",
              before,
              after,
              summary: `Updated stallTriage.${key}: ${before ?? "(unset)"} -> ${after ?? "(unset)"}`,
            });
          }
        }
        break;
      }
    }
  }

  // Final schema validation on all mutated teams and profile.
  const validatedTeams: TeamTopology[] = [];
  for (const team of teams) {
    const parsed = TeamTopologySchema.safeParse(team);
    if (!parsed.success) {
      return err(
        "ERR_CONTRACT_VIOLATION",
        `Invalid team topology "${team.name}" after applying patch`,
        { teamName: team.name, issues: schemaIssues(parsed.error) },
      );
    }
    validatedTeams.push(parsed.data);
  }

  const profileParsed = HostRouteProfileSchema.safeParse(profile);
  if (!profileParsed.success) {
    return err(
      "ERR_CONTRACT_VIOLATION",
      "Invalid host route profile after applying patch",
      { issues: schemaIssues(profileParsed.error) },
    );
  }

  return ok({
    teams: validatedTeams,
    profile: profileParsed.data,
    diff,
    warnings,
  });
}

/**
 * Pure semantic diff generator comparing before/after team topologies and
 * host route profiles without needing patch ops.
 */
export function generateSemanticDiff(
  beforeTeams: readonly TeamTopology[],
  beforeProfile: HostRouteProfile,
  afterTeams: readonly TeamTopology[],
  afterProfile: HostRouteProfile,
): SemanticDiffEntry[] {
  const diff: SemanticDiffEntry[] = [];

  // Tier diffs
  const allTierIds = [
    ...new Set([
      ...Object.keys(beforeProfile.tiers),
      ...Object.keys(afterProfile.tiers),
    ]),
  ].sort();

  const tierFields = [
    "host",
    "primary.provider",
    "primary.model",
    "primary.reasoningEffort",
    "fallback",
    "maxConcurrency",
    "toolPolicy",
    "transportMode",
  ] as const;

  for (const tierId of allTierIds) {
    const prev = beforeProfile.tiers[tierId];
    const next = afterProfile.tiers[tierId];
    if (!prev && next) {
      const after = formatRouteSummary(next);
      diff.push({
        scope: "tier",
        target: tierId,
        kind: "added",
        before: null,
        after,
        summary: `Added tier "${tierId}" route: ${after}`,
      });
      continue;
    }
    if (prev && !next) {
      const before = formatRouteSummary(prev);
      diff.push({
        scope: "tier",
        target: tierId,
        kind: "removed",
        before,
        after: null,
        summary: `Removed tier "${tierId}" route: ${before}`,
      });
      continue;
    }
    if (prev && next) {
      for (const field of tierFields) {
        const b = getTierFieldValue(prev, field);
        const a = getTierFieldValue(next, field);
        if (!valuesEqual(b, a)) {
          const before = formatDiffValue(b);
          const after = formatDiffValue(a);
          diff.push({
            scope: "tier",
            target: tierId,
            field,
            kind: "updated",
            before,
            after,
            summary: `Updated tier "${tierId}".${field}: ${before ?? "(unset)"} -> ${after ?? "(unset)"}`,
          });
        }
      }
    }
  }

  // StallTriage diffs
  const prevStall = (beforeProfile.stallTriage ?? {}) as Record<string, unknown>;
  const nextStall = (afterProfile.stallTriage ?? {}) as Record<string, unknown>;
  const stallKeys = [
    ...new Set([...Object.keys(prevStall), ...Object.keys(nextStall)]),
  ].sort();
  for (const key of stallKeys) {
    const b = prevStall[key];
    const a = nextStall[key];
    if (!valuesEqual(b, a)) {
      const before = formatDiffValue(b);
      const after = formatDiffValue(a);
      diff.push({
        scope: "stallTriage",
        target: "stallTriage",
        field: key,
        kind: b === undefined ? "added" : a === undefined ? "removed" : "updated",
        before,
        after,
        summary: `Updated stallTriage.${key}: ${before ?? "(unset)"} -> ${after ?? "(unset)"}`,
      });
    }
  }

  // Team & role diffs
  const beforeTeamMap = new Map(beforeTeams.map((t) => [t.name, t]));
  const afterTeamMap = new Map(afterTeams.map((t) => [t.name, t]));
  const allTeamNames = [
    ...new Set([...beforeTeamMap.keys(), ...afterTeamMap.keys()]),
  ].sort();

  const teamFields = [
    "description",
    "defaultMode",
    "defaultGate",
    "mergeStrategy",
    "language",
    "orchestratorTier",
    "maxActiveMembers",
  ] as const;

  for (const teamName of allTeamNames) {
    const prev = beforeTeamMap.get(teamName);
    const next = afterTeamMap.get(teamName);
    if (!prev && next) {
      diff.push({
        scope: "team",
        target: teamName,
        kind: "added",
        before: null,
        after: next.defaultMode,
        summary: `Added team "${teamName}"`,
      });
      continue;
    }
    if (prev && !next) {
      diff.push({
        scope: "team",
        target: teamName,
        kind: "removed",
        before: prev.defaultMode,
        after: null,
        summary: `Removed team "${teamName}"`,
      });
      continue;
    }
    if (!prev || !next) continue;

    for (const field of teamFields) {
      const b = getTeamFieldValue(prev, field);
      const a = getTeamFieldValue(next, field);
      if (!valuesEqual(b, a)) {
        const before = formatDiffValue(b);
        const after = formatDiffValue(a);
        diff.push({
          scope: "team",
          target: teamName,
          field,
          kind: "updated",
          before,
          after,
          summary: `Updated team "${teamName}".${field}: ${before ?? "(unset)"} -> ${after ?? "(unset)"}`,
        });
      }
    }

    // Anchors
    const prevAnchors = new Map(prev.anchors.map((a) => [a.role, a]));
    const nextAnchors = new Map(next.anchors.map((a) => [a.role, a]));
    for (const role of new Set([...prevAnchors.keys(), ...nextAnchors.keys()])) {
      const pa = prevAnchors.get(role);
      const na = nextAnchors.get(role);
      if (!pa && na) {
        diff.push({
          scope: "role",
          target: `${teamName}/${role}`,
          field: "anchor",
          kind: "added",
          before: null,
          after: `tier=${na.tier}, isolation=${na.isolation}, toolPolicy=${na.toolPolicy}`,
          summary: `Added anchor role "${role}" to team "${teamName}" (tier "${na.tier}")`,
        });
      } else if (pa && !na) {
        diff.push({
          scope: "role",
          target: `${teamName}/${role}`,
          field: "anchor",
          kind: "removed",
          before: `tier=${pa.tier}, isolation=${pa.isolation}`,
          after: null,
          summary: `Removed anchor role "${role}" from team "${teamName}"`,
        });
      } else if (pa && na && !valuesEqual(pa, na)) {
        diff.push({
          scope: "role",
          target: `${teamName}/${role}`,
          field: "anchor",
          kind: "updated",
          before: `tier=${pa.tier}, isolation=${pa.isolation}, toolPolicy=${pa.toolPolicy}`,
          after: `tier=${na.tier}, isolation=${na.isolation}, toolPolicy=${na.toolPolicy}`,
          summary: `Updated anchor role "${role}" in team "${teamName}"`,
        });
      }
    }

    // Dynamic roles
    const prevDynamic = new Map(prev.dynamicRoles.map((r) => [r.pattern, r]));
    const nextDynamic = new Map(next.dynamicRoles.map((r) => [r.pattern, r]));
    for (const pattern of new Set([
      ...prevDynamic.keys(),
      ...nextDynamic.keys(),
    ])) {
      const pd = prevDynamic.get(pattern);
      const nd = nextDynamic.get(pattern);
      if (!pd && nd) {
        diff.push({
          scope: "role",
          target: `${teamName}/${pattern}`,
          field: "dynamicRole",
          kind: "added",
          before: null,
          after: `tier=${nd.tier}, maxInstances=${nd.maxInstances}, isolation=${nd.isolation}`,
          summary: `Added dynamic role "${pattern}" to team "${teamName}" (tier "${nd.tier}")`,
        });
      } else if (pd && !nd) {
        diff.push({
          scope: "role",
          target: `${teamName}/${pattern}`,
          field: "dynamicRole",
          kind: "removed",
          before: `tier=${pd.tier}, maxInstances=${pd.maxInstances}`,
          after: null,
          summary: `Removed dynamic role "${pattern}" from team "${teamName}"`,
        });
      } else if (pd && nd && !valuesEqual(pd, nd)) {
        diff.push({
          scope: "role",
          target: `${teamName}/${pattern}`,
          field: "dynamicRole",
          kind: "updated",
          before: `tier=${pd.tier}, maxInstances=${pd.maxInstances}, isolation=${pd.isolation}`,
          after: `tier=${nd.tier}, maxInstances=${nd.maxInstances}, isolation=${nd.isolation}`,
          summary: `Updated dynamic role "${pattern}" in team "${teamName}"`,
        });
      }
    }
  }

  return diff;
}

// ---------------------------------------------------------------------------
// Built-in Quick Recipes (grounded in real SHARED_TIERS names)
// ---------------------------------------------------------------------------

export interface RecipeModelEntry {
  id: string;
  costTier?: "low" | "medium" | "high";
  supportsReasoningEffort?: boolean;
}

export interface RecipeProviderCatalogEntry {
  id: string;
  ready?: boolean;
  supportsReasoningEffort?: boolean;
  models?: readonly RecipeModelEntry[];
}

export interface BuildRecipeContext {
  teams: readonly TeamTopology[];
  profile: HostRouteProfile;
  providers?: readonly RecipeProviderCatalogEntry[];
  /** Optional target team name; defaults to all teams in `ctx.teams`. */
  teamName?: string;
}

export interface BuildRecipeResult {
  ops: ConfigPatchOp[];
  warnings: string[];
  errors: string[];
}

export const COST_SAVER_TIERS = [
  "fast-coder",
  "fast-mechanical",
  "fast-researcher",
  "fast-verifier",
  "planner-fast",
] as const;

export const COST_SAVER_PROTECTED_TIERS: ReadonlySet<string> = new Set([
  "security-principal",
  "hetero-reviewer",
]);

export const MAX_QUALITY_TIERS = [
  "architect-brain",
  "core-builder",
  "security-principal",
] as const;

export const FAST_ITERATION_WRITER_TIERS = [
  "fast-coder",
  "core-builder",
  "fast-mechanical",
] as const;

const LOW_COST_MODEL_RE = /(?:^|[-_./])(mini|haiku|flash|nano|small|lite|fast)(?:$|[-_./])/i;

function supportsReasoningEffort(
  providers: readonly RecipeProviderCatalogEntry[] | undefined,
  providerId: string,
  modelId: string,
): boolean {
  if (!providers) return true;
  const provider = providers.find((p) => p.id === providerId);
  if (!provider) return true;
  const model = provider.models?.find((m) => m.id === modelId);
  if (model?.supportsReasoningEffort === false) return false;
  if (provider.supportsReasoningEffort === false) return false;
  return true;
}

function findLowCostModelAlternative(
  providers: readonly RecipeProviderCatalogEntry[] | undefined,
  providerId: string,
  currentModelId: string,
): string | null {
  if (!providers) return null;
  const provider = providers.find(
    (p) => p.id === providerId && p.ready !== false,
  );
  if (!provider || !provider.models || provider.models.length === 0) {
    return null;
  }
  const explicitLow = provider.models.find(
    (m) => m.costTier === "low" && m.id !== currentModelId,
  );
  if (explicitLow) return explicitLow.id;

  const heuristicLow = provider.models.find(
    (m) => LOW_COST_MODEL_RE.test(m.id) && m.id !== currentModelId,
  );
  return heuristicLow ? heuristicLow.id : null;
}

function selectTargetTeams(ctx: BuildRecipeContext): TeamTopology[] {
  if (ctx.teamName !== undefined) {
    const match = ctx.teams.find((t) => t.name === ctx.teamName);
    return match ? [match] : [];
  }
  return [...ctx.teams];
}

/**
 * Pure deterministic recipe generator producing strongly typed `ConfigPatchOp[]`
 * grounded in real `SHARED_TIERS` identifiers. Never mutates input objects or
 * invokes any LLM.
 */
export function buildRecipePatchOps(
  recipeId: AssistRecipeId,
  ctx: BuildRecipeContext,
): BuildRecipeResult {
  const ops: ConfigPatchOp[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const targetTeams = selectTargetTeams(ctx);

  switch (recipeId) {
    case "cost_saver": {
      for (const tierId of COST_SAVER_TIERS) {
        if (COST_SAVER_PROTECTED_TIERS.has(tierId)) continue;
        const route = ctx.profile.tiers[tierId];
        if (!route) continue;

        if (
          supportsReasoningEffort(
            ctx.providers,
            route.primary.provider,
            route.primary.model,
          )
        ) {
          ops.push({
            op: "update_tier_field",
            tierId,
            field: "primary.reasoningEffort",
            value: "low",
          });
        } else {
          warnings.push(
            `Skipped reasoningEffort for tier "${tierId}": provider "${route.primary.provider}" does not support reasoningEffort`,
          );
        }

        const cheaperModel = findLowCostModelAlternative(
          ctx.providers,
          route.primary.provider,
          route.primary.model,
        );
        if (cheaperModel !== null) {
          ops.push({
            op: "update_tier_field",
            tierId,
            field: "primary.model",
            value: cheaperModel,
          });
        } else if (ctx.providers && ctx.providers.length > 0) {
          warnings.push(
            `No lower-cost model alternative found on provider "${route.primary.provider}" for tier "${tierId}"`,
          );
        }
      }

      ops.push({
        op: "set_stall_triage",
        patch: { reasoningEffort: "low" },
      });
      return { ops, warnings, errors };
    }

    case "max_quality": {
      for (const tierId of MAX_QUALITY_TIERS) {
        const route = ctx.profile.tiers[tierId];
        if (!route) continue;
        if (
          supportsReasoningEffort(
            ctx.providers,
            route.primary.provider,
            route.primary.model,
          )
        ) {
          ops.push({
            op: "update_tier_field",
            tierId,
            field: "primary.reasoningEffort",
            value: "high",
          });
        } else {
          warnings.push(
            `Skipped reasoningEffort for tier "${tierId}": provider "${route.primary.provider}" does not support reasoningEffort`,
          );
        }
      }

      for (const team of targetTeams) {
        ops.push({
          op: "set_team_field",
          teamName: team.name,
          field: "defaultMode",
          value: "contract",
        });
        ops.push({
          op: "set_team_field",
          teamName: team.name,
          field: "defaultGate",
          value: "risk-gate",
        });
      }
      return { ops, warnings, errors };
    }

    case "fast_iteration": {
      for (const team of targetTeams) {
        ops.push({
          op: "set_team_field",
          teamName: team.name,
          field: "defaultMode",
          value: "team",
        });
        ops.push({
          op: "set_team_field",
          teamName: team.name,
          field: "defaultGate",
          value: "brief-confirm",
        });
      }

      for (const tierId of FAST_ITERATION_WRITER_TIERS) {
        const route = ctx.profile.tiers[tierId];
        if (!route) continue;
        const nextConcurrency = Math.min(6, Math.max(route.maxConcurrency + 2, 4));
        if (nextConcurrency !== route.maxConcurrency && route.maxConcurrency < 6) {
          ops.push({
            op: "update_tier_field",
            tierId,
            field: "maxConcurrency",
            value: nextConcurrency,
          });
        }
      }

      const mechanical = ctx.profile.tiers["fast-mechanical"];
      if (mechanical) {
        if (
          supportsReasoningEffort(
            ctx.providers,
            mechanical.primary.provider,
            mechanical.primary.model,
          )
        ) {
          ops.push({
            op: "update_tier_field",
            tierId: "fast-mechanical",
            field: "primary.reasoningEffort",
            value: "low",
          });
        } else {
          warnings.push(
            `Skipped reasoningEffort for tier "fast-mechanical": provider "${mechanical.primary.provider}" does not support reasoningEffort`,
          );
        }
      }

      ops.push({
        op: "set_stall_triage",
        patch: { enabled: true },
      });
      return { ops, warnings, errors };
    }

    case "enable_hetero_review": {
      const builderRoute = ctx.profile.tiers["core-builder"];
      const implProvider = builderRoute?.primary.provider;
      const implModel = builderRoute?.primary.model;
      const readyProviders = (ctx.providers ?? []).filter(
        (p) => p.ready !== false && (p.models?.length ?? 0) > 0,
      );

      // Collect target review tier IDs (always include hetero-reviewer when present or declared).
      const reviewTierIds = new Set<string>();
      if (Object.prototype.hasOwnProperty.call(ctx.profile.tiers, "hetero-reviewer")) {
        reviewTierIds.add("hetero-reviewer");
      }
      for (const team of targetTeams) {
        if (Object.prototype.hasOwnProperty.call(team.tiers, "hetero-reviewer")) {
          reviewTierIds.add("hetero-reviewer");
        }
        for (const anchor of team.anchors) {
          if (
            anchor.role.toLowerCase().includes("review") &&
            anchor.tier !== "core-builder" &&
            anchor.tier !== "architect-brain"
          ) {
            reviewTierIds.add(anchor.tier);
          }
        }
      }

      if (reviewTierIds.size === 0) {
        errors.push(
          "No heterogeneous review tier (e.g. \"hetero-reviewer\") found in teams or route profile",
        );
        return { ops, warnings, errors };
      }

      // 1. Prefer a ready provider strictly different from core-builder's provider.
      const heteroProvider = implProvider
        ? readyProviders.find((p) => p.id !== implProvider)
        : readyProviders[0];

      if (heteroProvider && heteroProvider.models && heteroProvider.models.length > 0) {
        const chosenModel = heteroProvider.models[0]!.id;
        for (const tierId of reviewTierIds) {
          if (Object.prototype.hasOwnProperty.call(ctx.profile.tiers, tierId)) {
            ops.push({
              op: "update_tier_field",
              tierId,
              field: "primary.provider",
              value: heteroProvider.id,
            });
            ops.push({
              op: "update_tier_field",
              tierId,
              field: "primary.model",
              value: chosenModel,
            });
          } else {
            ops.push({
              op: "set_tier_route",
              tierId,
              route: {
                host: builderRoute?.host ?? "local",
                os: builderRoute?.os ?? "linux",
                capabilities: [],
                transportMode: builderRoute?.transportMode ?? "direct-mcp",
                primary: {
                  provider: heteroProvider.id,
                  model: chosenModel,
                  ...(supportsReasoningEffort(
                    ctx.providers,
                    heteroProvider.id,
                    chosenModel,
                  )
                    ? { reasoningEffort: "high" as const }
                    : {}),
                },
                fallback: [],
                toolPolicy: "read-only",
                maxConcurrency: 2,
              },
            });
          }
        }
        return { ops, warnings, errors };
      }

      // 2. Fallback: single ready provider -> pick a different model on the same provider.
      const sameProvider = implProvider
        ? readyProviders.find((p) => p.id === implProvider)
        : undefined;
      const altModel = sameProvider?.models?.find((m) => m.id !== implModel);
      if (sameProvider && altModel) {
        warnings.push(
          `Only one ready provider ("${sameProvider.id}") is available; falling back to different model "${altModel.id}" for heterogeneous review`,
        );
        for (const tierId of reviewTierIds) {
          if (Object.prototype.hasOwnProperty.call(ctx.profile.tiers, tierId)) {
            ops.push({
              op: "update_tier_field",
              tierId,
              field: "primary.provider",
              value: sameProvider.id,
            });
            ops.push({
              op: "update_tier_field",
              tierId,
              field: "primary.model",
              value: altModel.id,
            });
          } else {
            ops.push({
              op: "set_tier_route",
              tierId,
              route: {
                host: builderRoute?.host ?? "local",
                os: builderRoute?.os ?? "linux",
                capabilities: [],
                transportMode: builderRoute?.transportMode ?? "direct-mcp",
                primary: {
                  provider: sameProvider.id,
                  model: altModel.id,
                },
                fallback: [],
                toolPolicy: "read-only",
                maxConcurrency: 2,
              },
            });
          }
        }
        return { ops, warnings, errors };
      }

      // 3. No alternative ready provider or model -> block.
      errors.push(
        "No alternative ready provider or model available to configure heterogeneous independent review",
      );
      return { ops, warnings, errors };
    }
  }
}
