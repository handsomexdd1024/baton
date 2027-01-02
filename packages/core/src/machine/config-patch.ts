import {
  ConfigPatchOpSchema,
  TeamTopologySchema,
  err,
  ok,
  teamKey,
  type AssistRecipeId,
  type ConfigPatchOp,
  type KernelResult,
  type SemanticDiffEntry,
  type TeamRole,
  type TeamTopology,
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
  issues: readonly { path: PropertyKey[]; message: string }[];
}): string {
  return error.issues
    .map(
      (issue) =>
        `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`,
    )
    .join("; ");
}

function formatDiffValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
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

function valuesEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function findTeamEntry(
  teams: readonly TeamTopology[],
  teamId: string,
): { team: TeamTopology; index: number } | undefined {
  const index = teams.findIndex(
    (team) => teamKey(team) === teamId || team.name === teamId,
  );
  return index >= 0 ? { team: teams[index]!, index } : undefined;
}

const ROLE_FIELDS: readonly (keyof TeamRole)[] = [
  "permissions",
  "allowBash",
  "maxConcurrency",
  "enabledInModes",
  "host",
  "provider",
  "model",
  "thinking",
  "whenToUse",
  "rolePrompt",
  "enabledSkills",
];

function roleFieldValue(role: TeamRole, field: keyof TeamRole): unknown {
  const value = role[field];
  return value === undefined ? null : value;
}

function setRoleField(
  role: TeamRole,
  field: string,
  value: unknown,
): void {
  switch (field) {
    case "permissions":
      role.permissions = value as TeamRole["permissions"];
      break;
    case "allowBash":
      if (value === null) delete role.allowBash;
      else role.allowBash = Boolean(value);
      break;
    case "maxConcurrency":
      role.maxConcurrency = Number(value);
      break;
    case "enabledInModes":
      role.enabledInModes = value as TeamRole["enabledInModes"];
      break;
    case "host":
      if (value === null) delete role.host;
      else role.host = String(value);
      break;
    case "provider":
      role.provider = String(value);
      break;
    case "model":
      role.model = String(value);
      break;
    case "thinking":
      if (value === null) delete role.thinking;
      else role.thinking = value as TeamRole["thinking"];
      break;
    case "whenToUse":
      role.whenToUse = String(value);
      break;
    case "rolePrompt":
      if (value === null) {
        delete role.rolePrompt;
      } else {
        // Explicit empty string "" is preserved verbatim (never deleted) so
        // schema backfill cannot inject a hidden default prompt.
        role.rolePrompt = String(value);
      }
      break;
    case "enabledSkills":
      if (value === null) delete role.enabledSkills;
      else role.enabledSkills = value as TeamRole["enabledSkills"];
      break;
    default:
      break;
  }
}

function roleFieldPatchValue(
  op: Extract<ConfigPatchOp, { op: "update_role_field" }>,
): unknown {
  if (op.field === "rolePrompt") {
    // Only explicit null clears the field (triggering default backfill on parse);
    // explicit empty string "" is preserved verbatim.
    if (op.value === null) return null;
    return op.value;
  }
  return op.value;
}

function getTeamFieldValue(team: TeamTopology, field: string): unknown {
  switch (field) {
    case "description":
    case "defaultMode":
    case "defaultGate":
    case "mergeStrategy":
    case "language":
    case "maxActiveMembers":
    case "stallAlertsEnabled":
    case "skillMaskEnabled":
    case "captainSkills":
      return team[field];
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
    case "maxActiveMembers":
      team.maxActiveMembers = op.value;
      break;
    case "stallAlertsEnabled":
      team.stallAlertsEnabled = op.value;
      break;
    case "skillMaskEnabled":
      if (op.value === null) delete team.skillMaskEnabled;
      else team.skillMaskEnabled = op.value;
      break;
    case "captainSkills":
      if (op.value === null) delete team.captainSkills;
      else team.captainSkills = op.value;
      break;
  }
}

export interface ApplyConfigPatchResult {
  teams: TeamTopology[];
  diff: SemanticDiffEntry[];
  warnings: string[];
}

/**
 * Pure, in-memory patch applier for flat Team/role work config ops:
 * `upsert_role | update_role_field | remove_role | set_team_field`.
 * Never mutates inputs, validates each op and every resulting TeamTopology,
 * and returns structured `SemanticDiffEntry[]`.
 */
export function applyConfigPatchOps(
  baseTeams: readonly TeamTopology[],
  ops: readonly ConfigPatchOp[],
): KernelResult<ApplyConfigPatchResult> {
  const teams = baseTeams.map((team) => cloneDeepSafe(team));
  const diff: SemanticDiffEntry[] = [];
  const warnings: string[] = [];

  for (let i = 0; i < ops.length; i += 1) {
    const parsedOp = ConfigPatchOpSchema.safeParse(ops[i]);
    if (!parsedOp.success) {
      return err(
        "ERR_CONTRACT_VIOLATION",
        `Invalid ConfigPatchOp at index ${i}`,
        { index: i, issues: schemaIssues(parsedOp.error) },
      );
    }
    const op = parsedOp.data;
    if (BLOCKED_KEYS.has(op.teamId)) {
      return err(
        "ERR_CONTRACT_VIOLATION",
        `Forbidden teamId "${op.teamId}"`,
        { index: i, teamId: op.teamId },
      );
    }
    const entry = findTeamEntry(teams, op.teamId);
    if (!entry) {
      return err(
        "ERR_NOT_FOUND",
        `Team "${op.teamId}" not found in candidate teams`,
        { index: i, teamId: op.teamId },
      );
    }
    const team = entry.team;
    const teamLabel = teamKey(team);

    switch (op.op) {
      case "upsert_role": {
        const roleIndex = team.roles.findIndex((role) => role.id === op.role.id);
        if (roleIndex < 0) {
          team.roles.push(cloneDeepSafe(op.role));
          diff.push({
            scope: "role",
            target: op.role.id,
            kind: "added",
            after: `${op.role.provider}/${op.role.model}`,
            summary: `Added role "${op.role.id}" (${op.role.permissions}, ${op.role.provider}/${op.role.model})`,
          });
        } else {
          const before = team.roles[roleIndex]!;
          const after = cloneDeepSafe(op.role);
          team.roles[roleIndex] = after;
          for (const field of ROLE_FIELDS) {
            const prev = roleFieldValue(before, field);
            const next = roleFieldValue(after, field);
            if (valuesEqual(prev, next)) continue;
            diff.push({
              scope: "role",
              target: after.id,
              field: String(field),
              kind: "updated",
              before: formatDiffValue(prev),
              after: formatDiffValue(next),
              summary: `Updated role "${after.id}" field "${String(field)}"`,
            });
          }
        }
        break;
      }
      case "update_role_field": {
        const role = team.roles.find((r) => r.id === op.roleId);
        if (!role) {
          return err(
            "ERR_NOT_FOUND",
            `Role "${op.roleId}" not found in team "${teamLabel}"`,
            { index: i, teamId: op.teamId, roleId: op.roleId },
          );
        }
        const prev = roleFieldValue(role, op.field as keyof TeamRole);
        const value = roleFieldPatchValue(op);
        if (!valuesEqual(prev, value)) {
          setRoleField(role, op.field, value);
          diff.push({
            scope: "role",
            target: role.id,
            field: op.field,
            kind: "updated",
            before: formatDiffValue(prev),
            after: formatDiffValue(value),
            summary: `Updated role "${role.id}" field "${op.field}"`,
          });
        }
        break;
      }
      case "remove_role": {
        const roleIndex = team.roles.findIndex((r) => r.id === op.roleId);
        if (roleIndex < 0) {
          return err(
            "ERR_NOT_FOUND",
            `Role "${op.roleId}" not found in team "${teamLabel}"`,
            { index: i, teamId: op.teamId, roleId: op.roleId },
          );
        }
        if (team.roles.length <= 1) {
          return err(
            "ERR_CONTRACT_VIOLATION",
            `Cannot remove the last role "${op.roleId}" from team "${teamLabel}"`,
            { index: i, teamId: op.teamId, roleId: op.roleId },
          );
        }
        const removed = team.roles.splice(roleIndex, 1)[0]!;
        diff.push({
          scope: "role",
          target: removed.id,
          kind: "removed",
          before: `${removed.provider}/${removed.model}`,
          summary: `Removed role "${removed.id}"`,
        });
        break;
      }
      case "set_team_field": {
        const prev = getTeamFieldValue(team, op.field);
        if (!valuesEqual(prev, op.value)) {
          applyTeamField(team, op);
          diff.push({
            scope: "team",
            target: teamLabel,
            field: op.field,
            kind: "updated",
            before: formatDiffValue(prev),
            after: formatDiffValue(op.value),
            summary: `Updated team "${teamLabel}" field "${op.field}"`,
          });
        }
        break;
      }
    }

    const parsed = TeamTopologySchema.safeParse(team);
    if (!parsed.success) {
      return err(
        "ERR_CONTRACT_VIOLATION",
        `ConfigPatchOp at index ${i} produces invalid team "${teamLabel}"`,
        { index: i, teamId: op.teamId, issues: schemaIssues(parsed.error) },
      );
    }
    teams[entry.index] = parsed.data;
  }

  return ok({ teams, diff, warnings });
}

function diffRoleField(
  diff: SemanticDiffEntry[],
  teamLabel: string,
  before: TeamRole,
  after: TeamRole,
  field: keyof TeamRole,
): void {
  const prev = roleFieldValue(before, field);
  const next = roleFieldValue(after, field);
  if (valuesEqual(prev, next)) return;
  diff.push({
    scope: "role",
    target: after.id,
    field: String(field),
    kind: "updated",
    before: formatDiffValue(prev),
    after: formatDiffValue(next),
    summary: `Role "${after.id}" in team "${teamLabel}" changed ${String(field)}`,
  });
}

/** Pure semantic diff generator comparing before/after flat team topologies. */
export function generateSemanticDiff(
  beforeTeams: readonly TeamTopology[],
  afterTeams: readonly TeamTopology[],
): SemanticDiffEntry[] {
  const diff: SemanticDiffEntry[] = [];
  const prevByKey = new Map(beforeTeams.map((team) => [teamKey(team), team]));
  const nextByKey = new Map(afterTeams.map((team) => [teamKey(team), team]));

  for (const key of [...new Set([...prevByKey.keys(), ...nextByKey.keys()])].sort()) {
    const prev = prevByKey.get(key);
    const next = nextByKey.get(key);
    if (!prev && next) {
      diff.push({
        scope: "team",
        target: key,
        kind: "added",
        after: next.name,
        summary: `Added team "${key}"`,
      });
      continue;
    }
    if (prev && !next) {
      diff.push({
        scope: "team",
        target: key,
        kind: "removed",
        before: prev.name,
        summary: `Removed team "${key}"`,
      });
      continue;
    }
    if (!prev || !next) continue;

    for (const field of [
      "name",
      "description",
      "defaultMode",
      "defaultGate",
      "mergeStrategy",
      "language",
      "maxActiveMembers",
      "stallAlertsEnabled",
      "skillMaskEnabled",
      "captainSkills",
    ] as const) {
      if (valuesEqual(prev[field], next[field])) continue;
      diff.push({
        scope: "team",
        target: key,
        field,
        kind: "updated",
        before: formatDiffValue(prev[field]),
        after: formatDiffValue(next[field]),
        summary: `Team "${key}" changed ${field}`,
      });
    }

    const prevRoles = new Map(prev.roles.map((role) => [role.id, role]));
    const nextRoles = new Map(next.roles.map((role) => [role.id, role]));
    const roleIds = [
      ...new Set([...prevRoles.keys(), ...nextRoles.keys()]),
    ].sort();
    for (const roleId of roleIds) {
      const prevRole = prevRoles.get(roleId);
      const nextRole = nextRoles.get(roleId);
      if (!prevRole && nextRole) {
        diff.push({
          scope: "role",
          target: roleId,
          kind: "added",
          after: `${nextRole.provider}/${nextRole.model}`,
          summary: `Added role "${roleId}" in team "${key}"`,
        });
        continue;
      }
      if (prevRole && !nextRole) {
        diff.push({
          scope: "role",
          target: roleId,
          kind: "removed",
          before: `${prevRole.provider}/${prevRole.model}`,
          summary: `Removed role "${roleId}" in team "${key}"`,
        });
        continue;
      }
      if (!prevRole || !nextRole) continue;
      for (const field of ROLE_FIELDS) {
        diffRoleField(diff, key, prevRole, nextRole, field);
      }
    }
  }

  return diff;
}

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
  providers?: readonly RecipeProviderCatalogEntry[];
  /** Optional target team key/name; defaults to all teams in `ctx.teams`. */
  teamName?: string;
}

export interface BuildRecipeResult {
  ops: ConfigPatchOp[];
  warnings: string[];
  errors: string[];
}

export const COST_SAVER_ROLES = ["researcher", "engineer", "debugger"] as const;
export const COST_SAVER_PROTECTED_ROLES: ReadonlySet<string> = new Set([
  "tech-lead",
  "reviewer",
  "specialist",
]);
export const MAX_QUALITY_ROLES = [
  "tech-lead",
  "engineer",
  "debugger",
  "reviewer",
  "specialist",
] as const;
export const FAST_ITERATION_WRITER_ROLES = ["engineer", "debugger"] as const;

const LOW_COST_MODEL_RE =
  /(?:^|[-_./])(mini|haiku|flash|nano|small|lite|fast)(?:$|[-_./])/i;

function supportsReasoningEffort(
  providers: readonly RecipeProviderCatalogEntry[] | undefined,
  providerId: string,
  modelId: string,
): boolean {
  if (!providers) return true;
  const provider = providers.find((p) => p.id === providerId);
  if (!provider) return false;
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
  if (!provider?.models || provider.models.length === 0) return null;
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
    const match = ctx.teams.find(
      (team) => teamKey(team) === ctx.teamName || team.name === ctx.teamName,
    );
    return match ? [match] : [];
  }
  return [...ctx.teams];
}

/**
 * Pure deterministic recipe generator producing flat role/team `ConfigPatchOp[]`
 * grounded in real team role ids and ready provider catalog entries.
 */
export function buildRecipePatchOps(
  recipeId: AssistRecipeId,
  ctx: BuildRecipeContext,
): BuildRecipeResult {
  const ops: ConfigPatchOp[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const targetTeams = selectTargetTeams(ctx);
  if (targetTeams.length === 0) {
    errors.push(
      ctx.teamName
        ? `Team "${ctx.teamName}" not found in candidate teams`
        : "No teams available for assist recipe",
    );
    return { ops, warnings, errors };
  }

  switch (recipeId) {
    case "cost_saver": {
      for (const team of targetTeams) {
        const teamId = teamKey(team);
        for (const role of team.roles) {
          if (role.profileId !== undefined || role.provider === undefined || role.model === undefined) {
            continue; // Native Profiles own model/thinking; malformed direct roles cannot be guessed.
          }
          if (COST_SAVER_PROTECTED_ROLES.has(role.id)) continue;
          if (!(COST_SAVER_ROLES as readonly string[]).includes(role.id)) continue;
          if (
            role.thinking !== undefined &&
            role.thinking !== "low" &&
            supportsReasoningEffort(ctx.providers, role.provider, role.model)
          ) {
            ops.push({
              op: "update_role_field",
              teamId,
              roleId: role.id,
              field: "thinking",
              value: "low",
            });
          }
          const cheaperModel = findLowCostModelAlternative(
            ctx.providers,
            role.provider,
            role.model,
          );
          if (cheaperModel !== null) {
            ops.push({
              op: "update_role_field",
              teamId,
              roleId: role.id,
              field: "model",
              value: cheaperModel,
            });
          } else if (ctx.providers && ctx.providers.length > 0) {
            warnings.push(
              `No lower-cost ready model found on provider "${role.provider}" for role "${role.id}"`,
            );
          }
        }
      }
      if (ops.length === 0) {
        errors.push(
          "No cost-saver role changes are available (need a ready provider/model or reasoning-effort-capable role)",
        );
      }
      return { ops, warnings, errors };
    }

    case "max_quality": {
      for (const team of targetTeams) {
        const teamId = teamKey(team);
        for (const role of team.roles) {
          if (!(MAX_QUALITY_ROLES as readonly string[]).includes(role.id)) continue;
          if (role.profileId !== undefined || role.provider === undefined || role.model === undefined) {
            warnings.push(`Skipped native Profile "${role.profileId}" for role "${role.id}"`);
            continue;
          }
          if (
            supportsReasoningEffort(ctx.providers, role.provider, role.model)
          ) {
            ops.push({
              op: "update_role_field",
              teamId,
              roleId: role.id,
              field: "thinking",
              value: "high",
            });
          } else {
            warnings.push(
              `Skipped thinking for role "${role.id}": provider "${role.provider}" does not support reasoning effort`,
            );
          }
        }
        if (team.defaultMode !== "contract") {
          ops.push({
            op: "set_team_field",
            teamId,
            field: "defaultMode",
            value: "contract",
          });
        }
        if (team.defaultGate !== "risk-gate") {
          ops.push({
            op: "set_team_field",
            teamId,
            field: "defaultGate",
            value: "risk-gate",
          });
        }
      }
      return { ops, warnings, errors };
    }

    case "fast_iteration": {
      for (const team of targetTeams) {
        const teamId = teamKey(team);
        if (team.defaultMode !== "team") {
          ops.push({
            op: "set_team_field",
            teamId,
            field: "defaultMode",
            value: "team",
          });
        }
        if (team.defaultGate !== "brief-confirm") {
          ops.push({
            op: "set_team_field",
            teamId,
            field: "defaultGate",
            value: "brief-confirm",
          });
        }
        for (const role of team.roles) {
          if (
            (FAST_ITERATION_WRITER_ROLES as readonly string[]).includes(role.id) &&
            role.maxConcurrency < 6
          ) {
            const nextConcurrency = Math.min(
              6,
              Math.max(role.maxConcurrency + 2, 4),
            );
            if (nextConcurrency !== role.maxConcurrency) {
              ops.push({
                op: "update_role_field",
                teamId,
                roleId: role.id,
                field: "maxConcurrency",
                value: nextConcurrency,
              });
            }
          }
          if (
            role.id === "debugger" &&
            role.profileId === undefined &&
            role.thinking !== undefined &&
            role.provider !== undefined &&
            role.model !== undefined &&
            supportsReasoningEffort(ctx.providers, role.provider, role.model)
          ) {
            ops.push({
              op: "update_role_field",
              teamId,
              roleId: role.id,
              field: "thinking",
              value: "low",
            });
          }
        }
      }
      return { ops, warnings, errors };
    }

    case "enable_hetero_review": {
      const readyProviders = (ctx.providers ?? []).filter(
        (p) => p.ready !== false && (p.models?.length ?? 0) > 0,
      );
      const implRole = targetTeams
        .flatMap((team) => team.roles)
        .find((role) => role.id === "engineer" || role.id === "tech-lead");
      const implProvider = implRole?.provider;
      const implModel = implRole?.model;
      const reviewRoles: { team: TeamTopology; role: TeamRole }[] = [];
      for (const team of targetTeams) {
        for (const role of team.roles) {
          if (
            role.permissions === "read-only" &&
            (role.id === "reviewer" ||
              role.id === "specialist" ||
              role.id.toLowerCase().includes("review") ||
              role.whenToUse.toLowerCase().includes("review"))
          ) {
            reviewRoles.push({ team, role });
          }
        }
      }
      if (reviewRoles.length === 0) {
        errors.push(
          "No read-only review role found in the selected team(s) to configure heterogeneous review",
        );
        return { ops, warnings, errors };
      }
      const nativeReviewRoles = reviewRoles.filter(
        ({ role }) => role.profileId !== undefined,
      );
      const directReviewRoles = reviewRoles.filter(
        ({ role }) => role.profileId === undefined,
      );
      for (const { team, role } of nativeReviewRoles) {
        warnings.push(
          `Team "${team.name}" review role "${role.id}" has host native Profile "${role.profileId}" retained for independent review; native Profile binding resolves at dispatch`,
        );
      }
      if (directReviewRoles.length === 0) {
        return { ops, warnings, errors };
      }
      const heteroProvider = implProvider
        ? readyProviders.find((p) => p.id !== implProvider)
        : readyProviders[0];
      if (heteroProvider?.models && heteroProvider.models.length > 0) {
        const chosenModel = heteroProvider.models[0]!.id;
        for (const { team, role } of directReviewRoles) {
          const teamId = teamKey(team);
          if (role.provider !== heteroProvider.id) {
            ops.push({
              op: "update_role_field",
              teamId,
              roleId: role.id,
              field: "provider",
              value: heteroProvider.id,
            });
          }
          if (role.model !== chosenModel) {
            ops.push({
              op: "update_role_field",
              teamId,
              roleId: role.id,
              field: "model",
              value: chosenModel,
            });
          }
        }
        return { ops, warnings, errors };
      }
      const sameProvider = implProvider
        ? readyProviders.find((p) => p.id === implProvider)
        : undefined;
      const altModel = sameProvider?.models?.find((m) => m.id !== implModel);
      if (sameProvider && altModel) {
        warnings.push(
          `Only one ready provider ("${sameProvider.id}") is available; using a different model "${altModel.id}" for independent review`,
        );
        for (const { team, role } of directReviewRoles) {
          ops.push({
            op: "update_role_field",
            teamId: teamKey(team),
            roleId: role.id,
            field: "model",
            value: altModel.id,
          });
        }
        return { ops, warnings, errors };
      }
      errors.push(
        "No ready alternative provider or model is available to configure heterogeneous independent review",
      );
      return { ops, warnings, errors };
    }
  }
}
