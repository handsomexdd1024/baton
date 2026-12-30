import {
  HIGH_COST_TIER_BLOCKLIST,
  SIDECAR_FALLBACK_TIERS,
  applyConfigPatchOps,
  validateTopologyAgainstRoutes,
} from "@baton/core";
import {
  ConfigPatchOpSchema,
  FOLLOW_SESSION_TIER,
  type ConfigPatchOp,
  type DryRunValidation,
  type HostRouteProfile,
  type SemanticDiffEntry,
  type TeamTopology,
} from "@baton/protocol";
import type { HostInfo, ProviderCatalogEntry } from "./driver.js";

/**
 * Non-retryable abort error thrown by `generatePatchOps` when an LLM turn ends
 * with a terminal abort status (`timeout` / `failed` / `canceled`).
 * `runConfigAssistDryRun` immediately stops without retrying, preserving the
 * original error message and accurate attempt count.
 */
export class ConfigAssistAbortError extends Error {
  readonly retryable = false;
  readonly turnStatus?: string;

  constructor(message: string, turnStatus?: string) {
    super(message);
    this.name = "ConfigAssistAbortError";
    if (turnStatus !== undefined) {
      this.turnStatus = turnStatus;
    }
  }
}

function isNonRetryableAbortError(error: unknown): boolean {
  if (error instanceof ConfigAssistAbortError) return true;
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { retryable?: unknown }).retryable === false
  );
}

/**
 * Pure dependency-injected dry-run validator for `orch.teams.assist` patch mode
 * (RFC §3.3). Intentionally imports only `@baton/protocol`, `@baton/core`, and
 * local driver types — NEVER imports `@baton/paseo-plugin`.
 */
export interface RunConfigAssistDryRunDeps {
  baseTeams: readonly TeamTopology[];
  baseProfile: HostRouteProfile;
  /** Must preserve authoritative `capabilities.supportsReadOnlySandbox` from `driver.listProviders()`. */
  providers: readonly ProviderCatalogEntry[];
  hosts: readonly HostInfo[];
  /** LLM mode supplies retryable generation; recipe mode passes deterministic ops with `allowRetry: false`. */
  generatePatchOps: (ctx: {
    attempt: 0 | 1;
    previousErrors?: readonly string[];
  }) => Promise<ConfigPatchOp[]>;
  allowRetry: boolean;
}

export interface RunConfigAssistDryRunResult {
  validation: DryRunValidation;
  patchOps: ConfigPatchOp[];
  diffSummary: SemanticDiffEntry[];
  candidateTeams?: TeamTopology[];
  candidateProfile?: HostRouteProfile;
}

const MAX_RETRY_ERRORS = 12;

function formatZodIssues(
  issues: readonly { path: readonly PropertyKey[]; message: string }[],
): string {
  return issues
    .map((issue) => {
      const p = issue.path.map((part) => String(part)).join(".");
      return p.length > 0 ? `${p}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

function collectAffectedTiers(ops: readonly ConfigPatchOp[]): {
  tierIds: Set<string>;
  touchedStallTriage: boolean;
  explicitStallTierSet: boolean;
} {
  const tierIds = new Set<string>();
  let touchedStallTriage = false;
  let explicitStallTierSet = false;
  for (const op of ops) {
    if (op.op === "set_tier_route" || op.op === "update_tier_field") {
      tierIds.add(op.tierId);
    } else if (op.op === "set_stall_triage") {
      touchedStallTriage = true;
      if (op.patch.tier !== undefined) {
        explicitStallTierSet = true;
      }
    }
  }
  return { tierIds, touchedStallTriage, explicitStallTierSet };
}

function validateOnlineTierRoute(
  tierId: string,
  profile: HostRouteProfile,
  hosts: readonly HostInfo[],
  providers: readonly ProviderCatalogEntry[],
  errors: string[],
  warnings: string[],
): void {
  if (!Object.prototype.hasOwnProperty.call(profile.tiers, tierId)) return;
  const route = profile.tiers[tierId]!;

  // Host liveness check.
  if (hosts.length === 0) {
    warnings.push(
      `Host list is empty; skipped online host check for tier "${tierId}" (host="${route.host}")`,
    );
  } else {
    const hostInfo = hosts.find((h) => h.hostId === route.host);
    if (!hostInfo) {
      errors.push(
        `Host "${route.host}" for tier "${tierId}" is not available in online hosts`,
      );
    } else if (!hostInfo.online) {
      errors.push(
        `Host "${route.host}" for tier "${tierId}" is currently offline`,
      );
    }
  }

  // Provider & model readiness check.
  if (providers.length === 0) {
    warnings.push(
      `Provider catalog is empty; skipped provider/model check for tier "${tierId}" (${route.primary.provider}/${route.primary.model})`,
    );
    return;
  }

  const hostProviders = providers.filter((p) => p.hostId === route.host);
  if (hostProviders.length === 0) {
    warnings.push(
      `No provider catalog entries reported for host "${route.host}"; skipped provider/model check for tier "${tierId}"`,
    );
    return;
  }

  const entry = hostProviders.find((p) => p.provider === route.primary.provider);
  if (!entry) {
    errors.push(
      `Provider "${route.primary.provider}" for tier "${tierId}" is not available on host "${route.host}"`,
    );
    return;
  }
  if (!entry.ready) {
    errors.push(
      `Provider "${route.primary.provider}" for tier "${tierId}" is not ready on host "${route.host}"`,
    );
    return;
  }
  if (entry.models.length === 0) {
    warnings.push(
      `Provider "${route.primary.provider}" on host "${route.host}" returned an empty model list; skipped model existence check for "${route.primary.model}"`,
    );
    return;
  }
  if (!entry.models.some((m) => m.id === route.primary.model)) {
    errors.push(
      `Model "${route.primary.model}" for tier "${tierId}" was not found in provider "${route.primary.provider}" catalog on host "${route.host}"`,
    );
  }
}

function validateDeclaredTeamTiersAndPolicies(
  teams: readonly TeamTopology[],
  profile: HostRouteProfile,
  errors: string[],
): void {
  const toolPolicies = profile.toolPolicies ?? {};
  const hasToolPolicies = Object.keys(toolPolicies).length > 0;
  const hasPolicy = (name: string): boolean =>
    Object.prototype.hasOwnProperty.call(toolPolicies, name);

  for (const team of teams) {
    const hasTeamTier = (tier: string): boolean =>
      Object.prototype.hasOwnProperty.call(team.tiers, tier);

    if (
      team.orchestratorTier !== FOLLOW_SESSION_TIER &&
      !hasTeamTier(team.orchestratorTier)
    ) {
      errors.push(
        `Team "${team.name}": orchestratorTier "${team.orchestratorTier}" is not declared in team.tiers`,
      );
    }

    for (const anchor of team.anchors) {
      if (!hasTeamTier(anchor.tier)) {
        errors.push(
          `Team "${team.name}": anchor "${anchor.role}" references undeclared tier "${anchor.tier}" missing from team.tiers`,
        );
      }
      if (
        hasToolPolicies &&
        anchor.toolPolicy !== undefined &&
        anchor.toolPolicy !== null &&
        !hasPolicy(anchor.toolPolicy)
      ) {
        errors.push(
          `Team "${team.name}": anchor "${anchor.role}" references undefined toolPolicy "${anchor.toolPolicy}" missing from profile.toolPolicies`,
        );
      }
    }

    for (const dynamic of team.dynamicRoles) {
      if (!hasTeamTier(dynamic.tier)) {
        errors.push(
          `Team "${team.name}": dynamic role "${dynamic.pattern}" references undeclared tier "${dynamic.tier}" missing from team.tiers`,
        );
      }
      for (const upgradeTier of dynamic.upgradeTiers) {
        if (!hasTeamTier(upgradeTier)) {
          errors.push(
            `Team "${team.name}": dynamic role "${dynamic.pattern}" upgradeTier "${upgradeTier}" is not declared in team.tiers`,
          );
        }
      }
      if (
        hasToolPolicies &&
        dynamic.toolPolicy !== undefined &&
        dynamic.toolPolicy !== null &&
        !hasPolicy(dynamic.toolPolicy)
      ) {
        errors.push(
          `Team "${team.name}": dynamic role "${dynamic.pattern}" references undefined toolPolicy "${dynamic.toolPolicy}" missing from profile.toolPolicies`,
        );
      }
    }
  }

  if (hasToolPolicies) {
    for (const [tierId, route] of Object.entries(profile.tiers)) {
      if (
        route.toolPolicy !== undefined &&
        route.toolPolicy !== null &&
        !hasPolicy(route.toolPolicy)
      ) {
        errors.push(
          `Tier "${tierId}" references undefined toolPolicy "${route.toolPolicy}" missing from profile.toolPolicies`,
        );
      }
    }
  }
}

function validateStallTriageSafety(
  profile: HostRouteProfile,
  hosts: readonly HostInfo[],
  providers: readonly ProviderCatalogEntry[],
  validatedOnlineTiers: ReadonlySet<string>,
  explicitStallTierSet: boolean,
  errors: string[],
  warnings: string[],
): void {
  const stall = profile.stallTriage;
  if (!stall || stall.enabled === false) return;

  const triageTier = stall.tier;
  if (HIGH_COST_TIER_BLOCKLIST.has(triageTier)) {
    errors.push(
      `stallTriage.tier "${triageTier}" is forbidden by HIGH_COST_TIER_BLOCKLIST`,
    );
    return;
  }

  let effectiveTier: string | null = null;
  let usedFallback = false;

  if (Object.prototype.hasOwnProperty.call(profile.tiers, triageTier)) {
    effectiveTier = triageTier;
  } else if (explicitStallTierSet) {
    errors.push(
      `stallTriage.tier "${triageTier}" is not bound in profile.tiers`,
    );
    return;
  } else {
    for (const candidate of SIDECAR_FALLBACK_TIERS) {
      if (Object.prototype.hasOwnProperty.call(profile.tiers, candidate)) {
        effectiveTier = candidate;
        usedFallback = true;
        break;
      }
    }
    if (!effectiveTier) {
      errors.push(
        `stallTriage.tier "${triageTier}" is not bound in profile.tiers and no SIDECAR_FALLBACK_TIERS (${SIDECAR_FALLBACK_TIERS.join(", ")}) are bound`,
      );
      return;
    }
    warnings.push(
      `stallTriage.tier "${triageTier}" is not bound in profile.tiers; falling back to "${effectiveTier}" at runtime`,
    );
  }

  if (usedFallback && !validatedOnlineTiers.has(effectiveTier)) {
    validateOnlineTierRoute(
      effectiveTier,
      profile,
      hosts,
      providers,
      errors,
      warnings,
    );
  }

  const triageRoute = profile.tiers[effectiveTier]!;
  const entry = providers.find(
    (p) =>
      p.hostId === triageRoute.host &&
      p.provider === triageRoute.primary.provider,
  );
  // Preserve authoritative supportsReadOnlySandbox === false rejection.
  if (entry && entry.capabilities.supportsReadOnlySandbox === false) {
    const label = usedFallback
      ? `stallTriage fallback tier "${effectiveTier}" (from "${triageTier}")`
      : `stallTriage tier "${effectiveTier}"`;
    errors.push(
      `${label} uses provider "${triageRoute.primary.provider}" on host "${triageRoute.host}" with supportsReadOnlySandbox=false`,
    );
  }
}

/**
 * Execute an in-memory dry-run validation pipeline against `structuredClone`
 * copies of `baseTeams` and `baseProfile`, never touching disk.
 * When `allowRetry` is true and attempt 0 fails validation, calls
 * `generatePatchOps` once more with concise structured `previousErrors`.
 */
export async function runConfigAssistDryRun(
  deps: RunConfigAssistDryRunDeps,
): Promise<RunConfigAssistDryRunResult> {
  const maxAttempts: (0 | 1)[] = deps.allowRetry ? [0, 1] : [0];
  let previousErrors: string[] | undefined;
  let lastResult: RunConfigAssistDryRunResult = {
    validation: {
      ok: false,
      errors: ["No validation attempt executed"],
      warnings: [],
      attempts: 1,
    },
    patchOps: [],
    diffSummary: [],
  };

  for (const attempt of maxAttempts) {
    const baseTeamsCopy = structuredClone(deps.baseTeams) as TeamTopology[];
    const baseProfileCopy = structuredClone(deps.baseProfile);

    let rawOps: ConfigPatchOp[];
    try {
      rawOps = await deps.generatePatchOps({
        attempt,
        ...(previousErrors !== undefined ? { previousErrors } : {}),
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const errors = [`Failed to generate patch ops: ${msg}`];
      lastResult = {
        validation: {
          ok: false,
          errors,
          warnings: [],
          attempts: (attempt + 1) as 1 | 2,
        },
        patchOps: [],
        diffSummary: [],
      };
      if (isNonRetryableAbortError(error)) {
        return lastResult;
      }
      previousErrors = errors.slice(0, MAX_RETRY_ERRORS);
      continue;
    }

    const errors: string[] = [];
    const warnings: string[] = [];
    const validOps: ConfigPatchOp[] = [];

    if (!Array.isArray(rawOps) || rawOps.length === 0) {
      errors.push("Patch ops list must be a non-empty array");
    } else {
      for (let i = 0; i < rawOps.length; i += 1) {
        const parsed = ConfigPatchOpSchema.safeParse(rawOps[i]);
        if (!parsed.success) {
          errors.push(
            `Invalid patch op at index ${i}: ${formatZodIssues(parsed.error.issues)}`,
          );
        } else {
          validOps.push(parsed.data);
        }
      }
    }

    if (errors.length > 0) {
      lastResult = {
        validation: {
          ok: false,
          errors,
          warnings,
          attempts: (attempt + 1) as 1 | 2,
        },
        patchOps: validOps,
        diffSummary: [],
      };
      previousErrors = errors.slice(0, MAX_RETRY_ERRORS);
      continue;
    }

    const applied = applyConfigPatchOps(baseTeamsCopy, baseProfileCopy, validOps);
    if (!applied.ok) {
      const detailIssues = Array.isArray(applied.error.details?.issues)
        ? ` (${applied.error.details.issues.map(String).join("; ")})`
        : "";
      errors.push(`${applied.error.message}${detailIssues}`);
      lastResult = {
        validation: {
          ok: false,
          errors,
          warnings,
          attempts: (attempt + 1) as 1 | 2,
        },
        patchOps: validOps,
        diffSummary: [],
      };
      previousErrors = errors.slice(0, MAX_RETRY_ERRORS);
      continue;
    }

    const { teams: candidateTeams, profile: candidateProfile, diff: diffSummary } =
      applied.value;
    warnings.push(...applied.value.warnings);

    // 2. Topology-to-routes consistency, hostPolicy guardrails, team.tiers & toolPolicies boundary checks.
    for (const team of candidateTeams) {
      const topoIssues = validateTopologyAgainstRoutes(team, candidateProfile);
      for (const issue of topoIssues) {
        errors.push(`Team "${team.name}": ${issue}`);
      }
    }
    validateDeclaredTeamTiersAndPolicies(candidateTeams, candidateProfile, errors);

    // 3. Online host / provider / model check for affected tiers (+ bound stallTriage tier when enabled).
    const { tierIds, touchedStallTriage, explicitStallTierSet } =
      collectAffectedTiers(validOps);
    if (
      touchedStallTriage &&
      candidateProfile.stallTriage?.enabled !== false &&
      candidateProfile.stallTriage?.tier &&
      Object.prototype.hasOwnProperty.call(
        candidateProfile.tiers,
        candidateProfile.stallTriage.tier,
      )
    ) {
      tierIds.add(candidateProfile.stallTriage.tier);
    }
    for (const tierId of tierIds) {
      validateOnlineTierRoute(
        tierId,
        candidateProfile,
        deps.hosts,
        deps.providers,
        errors,
        warnings,
      );
    }

    // 4. Read-only sandbox & high-cost blocklist check for stallTriage (including SIDECAR_FALLBACK_TIERS).
    validateStallTriageSafety(
      candidateProfile,
      deps.hosts,
      deps.providers,
      tierIds,
      explicitStallTierSet,
      errors,
      warnings,
    );

    const ok = errors.length === 0;
    lastResult = {
      validation: {
        ok,
        errors,
        warnings,
        attempts: (attempt + 1) as 1 | 2,
      },
      patchOps: validOps,
      diffSummary,
      candidateTeams,
      candidateProfile,
    };

    if (ok) {
      return lastResult;
    }
    previousErrors = errors.slice(0, MAX_RETRY_ERRORS);
  }

  return lastResult;
}
