import {
  CapabilityTierSchema,
  TierRouteSpecSchema,
  ToolPolicySpecSchema,
  err,
  ok,
  type CapabilityTier,
  type FallbackTrigger,
  type HostRouteProfile,
  type KernelResult,
  type RouteEndpoint,
  type TeamTopology,
  type TierRouteSpec,
  type ToolPolicySpec,
} from "@baton/protocol";

/**
 * Per-tier concurrency semaphore. Tracks how many attempts are currently
 * dispatched on each logical tier and enforces the local `maxConcurrency` cap.
 */
export interface ConcurrencyTracker {
  activeCount(tier: string): number;
  acquire(tier: string, max: number): boolean;
  release(tier: string): void;
}

export class ConcurrencyTracker {
  private readonly activeByTier = new Map<string, number>();

  activeCount(tier: string): number {
    return this.activeByTier.get(tier) ?? 0;
  }

  acquire(tier: string, max: number): boolean {
    const limit = Math.floor(max);
    if (!Number.isFinite(limit) || limit <= 0) return false;
    const current = this.activeCount(tier);
    if (current >= limit) return false;
    this.activeByTier.set(tier, current + 1);
    return true;
  }

  release(tier: string): void {
    const current = this.activeCount(tier);
    if (current <= 0) return;
    if (current === 1) {
      this.activeByTier.delete(tier);
    } else {
      this.activeByTier.set(tier, current - 1);
    }
  }

  /** Diagnostic snapshot of non-zero tier counters. */
  snapshot(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [tier, count] of this.activeByTier) {
      if (count > 0) out[tier] = count;
    }
    return out;
  }

  /** Drop all counters (used when a run is closed or GC'd). */
  reset(): void {
    this.activeByTier.clear();
  }
}

export function createConcurrencyTracker(): ConcurrencyTracker {
  return new ConcurrencyTracker();
}

/** Canonical fallback trigger order; used to validate and rank triggers. */
export const FALLBACK_TRIGGER_ORDER: readonly FallbackTrigger[] = [
  "RATE_LIMIT",
  "QUOTA",
  "TIMEOUT",
  "SERVER",
  "AUTH",
];

/**
 * Marker attached to the `details` payload and the message prefix whenever a
 * logical tier cannot be mapped onto this host's route profile. The frozen
 * `OrchErrorCode` enum has no dedicated route code, so the canonical error code
 * is `ERR_NOT_FOUND` and `ERR_ROUTE_UNRESOLVED` is carried as the reason.
 */
export const ROUTE_UNRESOLVED_REASON = "ERR_ROUTE_UNRESOLVED";

const DEFAULT_TOOL_POLICY: ToolPolicySpec = {
  allowWrite: false,
  enforceTaskInScope: false,
  allowShell: [],
  allowNetwork: false,
};

function routeUnresolved<T>(
  message: string,
  details: Record<string, unknown>,
): KernelResult<T> {
  return err("ERR_NOT_FOUND", `${ROUTE_UNRESOLVED_REASON}: ${message}`, {
    reason: ROUTE_UNRESOLVED_REASON,
    ...details,
  });
}

function schemaIssues(error: {
  issues: readonly { path: readonly PropertyKey[]; message: string }[];
}): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.map((p) => String(p)).join(".");
    return path.length > 0 ? `${path}: ${issue.message}` : issue.message;
  });
}

/**
 * Maps a logical capability tier (from the shared team topology) onto this host's
 * concrete route binding (`provider` / `model` / `reasoningEffort` / fallback /
 * `host` / `os` / `capabilities` / `transportMode`) plus its tool policy.
 *
 * Missing tier definitions, missing route bindings, missing tool policies and
 * unmet `requiredCapabilities` all resolve to `ERR_ROUTE_UNRESOLVED`.
 */
export function resolveTierRoute(
  topology: TeamTopology,
  profile: HostRouteProfile,
  tier: string,
): KernelResult<{
  tierSpec: CapabilityTier;
  route: TierRouteSpec;
  policy: ToolPolicySpec;
}> {
  const tierId = typeof tier === "string" ? tier.trim() : "";
  if (tierId.length === 0) {
    return routeUnresolved("tier name is empty", { tier });
  }

  const rawTier = topology.tiers[tierId];
  if (rawTier === undefined) {
    return routeUnresolved(
      `tier "${tierId}" is not declared in team topology "${topology.name}"`,
      { tier: tierId, scope: "topology", teamName: topology.name },
    );
  }

  const rawRoute = profile.tiers[tierId];
  if (rawRoute === undefined) {
    return routeUnresolved(
      `tier "${tierId}" has no host route binding in the local route profile`,
      { tier: tierId, scope: "host-route-profile" },
    );
  }

  const tierParsed = CapabilityTierSchema.safeParse({ ...rawTier, id: tierId });
  if (!tierParsed.success) {
    return err(
      "ERR_CONTRACT_VIOLATION",
      `Invalid capability tier "${tierId}" in team topology`,
      { tier: tierId, issues: schemaIssues(tierParsed.error) },
    );
  }
  const tierSpec = tierParsed.data;

  const routeParsed = TierRouteSpecSchema.safeParse(rawRoute);
  if (!routeParsed.success) {
    return err(
      "ERR_CONTRACT_VIOLATION",
      `Invalid host route binding for tier "${tierId}"`,
      { tier: tierId, issues: schemaIssues(routeParsed.error) },
    );
  }
  const route = routeParsed.data;

  // Host-level policy guardrail: a `worker-only` host (or any host declaring an
  // explicit `allowedTiers` allowlist) may only execute explicitly whitelisted tiers.
  const hostPolicy = profile.hosts?.[route.host];
  if (hostPolicy !== undefined) {
    const allowed = hostPolicy.allowedTiers;
    if (
      (hostPolicy.role === "worker-only" && (!allowed || allowed.length === 0)) ||
      (allowed !== undefined && !allowed.includes(tierId))
    ) {
      return err(
        "ERR_CONTRACT_VIOLATION",
        `Host "${route.host}" (${hostPolicy.role}) does not allow tier "${tierId}"${
          allowed && allowed.length > 0 ? ` (allowedTiers: ${allowed.join(", ")})` : " (no allowedTiers configured)"
        }`,
        {
          reason: "ERR_HOST_TIER_DISALLOWED",
          host: route.host,
          role: hostPolicy.role,
          tier: tierId,
          allowedTiers: allowed ?? [],
        },
      );
    }
  }

  // Remote capability tags: the target OS and host-level capabilities count as
  // implicit capabilities, so a tier requiring "windows" resolves against `os: windows`
  // or host policy capabilities without repeating tags on every route.
  const available = new Set<string>([
    ...route.capabilities,
    ...(hostPolicy?.capabilities ?? []),
  ]);
  if (route.os !== "unknown") available.add(route.os);
  const missingCapabilities = tierSpec.requiredCapabilities.filter(
    (cap) => !available.has(cap),
  );
  if (missingCapabilities.length > 0) {
    return routeUnresolved(
      `tier "${tierId}" requires capabilities [${missingCapabilities.join(", ")}] that host "${route.host}" (os=${route.os}) does not provide`,
      {
        tier: tierId,
        host: route.host,
        os: route.os,
        missingCapabilities,
      },
    );
  }

  let policy: ToolPolicySpec;
  const policyName = route.toolPolicy;
  if (policyName !== undefined) {
    const rawPolicy = profile.toolPolicies[policyName];
    if (rawPolicy === undefined) {
      return routeUnresolved(
        `toolPolicy "${policyName}" referenced by tier "${tierId}" is not defined in the local route profile`,
        { tier: tierId, toolPolicy: policyName, scope: "tool-policies" },
      );
    }
    const policyParsed = ToolPolicySpecSchema.safeParse(rawPolicy);
    if (!policyParsed.success) {
      return err(
        "ERR_CONTRACT_VIOLATION",
        `Invalid tool policy "${policyName}" for tier "${tierId}"`,
        {
          tier: tierId,
          toolPolicy: policyName,
          issues: schemaIssues(policyParsed.error),
        },
      );
    }
    policy = policyParsed.data;
  } else {
    // Conservative default: no writes, no shell, no network.
    policy = { ...DEFAULT_TOOL_POLICY, allowShell: [] };
  }

  return ok({ tierSpec, route, policy });
}

/**
 * Selects the first, not-yet-tried fallback endpoint whose `on` list contains
 * the exact error-code trigger. Triggers are matched strictly against the
 * canonical `RATE_LIMIT | QUOTA | TIMEOUT | SERVER | AUTH` set (no fuzzy
 * matching); fallback rules are considered in declaration order.
 */
export function selectFallbackEndpoint(
  route: TierRouteSpec,
  trigger: FallbackTrigger,
  triedModels: ReadonlySet<string>,
): RouteEndpoint | null {
  if (!FALLBACK_TRIGGER_ORDER.includes(trigger)) return null;

  for (const rule of route.fallback) {
    if (!rule.on.includes(trigger)) continue;
    if (triedModels.has(rule.model)) continue;
    const endpoint: RouteEndpoint = {
      provider: rule.provider,
      model: rule.model,
    };
    if (rule.reasoningEffort !== undefined) {
      endpoint.reasoningEffort = rule.reasoningEffort;
    }
    if (rule.modeId !== undefined) {
      endpoint.modeId = rule.modeId;
    }
    if (rule.features !== undefined) {
      endpoint.features = { ...rule.features };
    }
    return endpoint;
  }
  return null;
}

/**
 * Capability negotiation between the routed endpoint and the provider catalog.
 * Unsupported fine-grained parameters are never silently dropped: the effective
 * endpoint is narrowed and every loss is recorded in `degraded[]`.
 */
export function negotiateCapabilities(
  endpoint: RouteEndpoint,
  providerCaps: {
    supportsReasoningEffort: boolean;
    supportsToolPolicies: boolean;
    supportsMcpServers: boolean;
    supportsAppendSystemPrompt: boolean;
  },
): { effective: RouteEndpoint; degraded: string[] } {
  const effective: RouteEndpoint = { ...endpoint };
  const degraded: string[] = [];

  if (effective.reasoningEffort !== undefined) {
    if (!providerCaps.supportsReasoningEffort) {
      delete effective.reasoningEffort;
      degraded.push("reasoningEffort");
    }
  }

  if (!providerCaps.supportsToolPolicies) {
    degraded.push("toolPolicies");
  }
  if (!providerCaps.supportsMcpServers) {
    degraded.push("mcpServers");
  }
  if (!providerCaps.supportsAppendSystemPrompt) {
    degraded.push("appendSystemPrompt");
  }

  return { effective, degraded };
}
