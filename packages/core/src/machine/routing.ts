import {
  CapabilityTierSchema,
  HostRouteProfileSchema,
  RunOverlaySchema,
  StallTriageConfigSchema,
  TierRouteSpecSchema,
  ToolPolicySpecSchema,
  err,
  ok,
  type CapabilityTier,
  type FallbackTrigger,
  type HostRouteProfile,
  type KernelResult,
  type RouteEndpoint,
  type RunOverlay,
  type TeamTopology,
  type TierRouteSpec,
  type ToolPolicySpec,
} from "@baton/protocol";

const BLOCKED_MERGE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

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
      if (BLOCKED_MERGE_KEYS.has(key)) continue;
      out[key] = cloneDeepSafe(value[key]);
    }
    return out as T;
  }
  return value;
}

function mergeDefinedFields(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out = cloneDeepSafe(base);
  for (const key of Object.keys(patch)) {
    if (BLOCKED_MERGE_KEYS.has(key)) continue;
    const next = patch[key];
    if (next === undefined) continue;
    if (isPlainObject(next) && isPlainObject(out[key])) {
      out[key] = mergeDefinedFields(
        out[key] as Record<string, unknown>,
        next,
      );
    } else {
      out[key] = cloneDeepSafe(next);
    }
  }
  return out;
}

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

export const DEFAULT_SIDECAR_TIER = "stall-inspector";
export const SIDECAR_FALLBACK_TIERS: readonly string[] = [
  "fast-researcher",
  "fast-mechanical",
  "planner-fast",
];
export const HIGH_COST_TIER_BLOCKLIST: ReadonlySet<string> = new Set([
  "architect-brain",
  "lead-escalated",
  "security-principal",
]);

export type SidecarReasoningEffort = "low" | "medium";

export interface ResolveSidecarRouteOptions {
  maxReasoningEffort?: SidecarReasoningEffort;
  isHostOnline?: (hostId: string) => boolean;
  isProviderReady?: (provider: string, hostId: string) => boolean;
  supportsReadOnlySandbox?: (
    provider: string,
    model: string,
    hostId: string,
  ) => boolean;
}

export interface SidecarRouteSkipEntry {
  tier: string;
  reason: string;
  host?: string;
}

export interface ResolvedSidecarRoute {
  tier: string;
  host: string;
  route: TierRouteSpec;
  endpoint: RouteEndpoint;
  skipped: SidecarRouteSkipEntry[];
}

function capSidecarReasoningEffort(
  desired: RouteEndpoint["reasoningEffort"],
  maxEffort: SidecarReasoningEffort,
): SidecarReasoningEffort {
  if (maxEffort === "low") return "low";
  if (desired === "low") return "low";
  return "medium";
}

function capSidecarEndpoint(
  endpoint: RouteEndpoint,
  maxEffort: SidecarReasoningEffort,
): RouteEndpoint {
  const capped: RouteEndpoint = {
    ...endpoint,
    reasoningEffort: capSidecarReasoningEffort(
      endpoint.reasoningEffort,
      maxEffort,
    ),
  };
  if (endpoint.features !== undefined) {
    capped.features = { ...endpoint.features };
  }
  return capped;
}

/**
 * Resolves a low-cost sidecar route directly against `profile.tiers` WITHOUT
 * consulting `topology.tiers`. Walks
 *   `preferredTier -> fast-researcher -> fast-mechanical -> planner-fast`,
 * skips disallowed (`ERR_HOST_TIER_DISALLOWED`), invalid, offline, or unsafe
 * candidates, caps `reasoningEffort` at `"medium"` (or `"low"`), and never
 * falls back to high-cost tiers.
 */
export function resolveSidecarRoute(
  profile: HostRouteProfile,
  preferredTier: string = DEFAULT_SIDECAR_TIER,
  opts?: ResolveSidecarRouteOptions,
): KernelResult<ResolvedSidecarRoute> {
  const maxEffort: SidecarReasoningEffort =
    opts?.maxReasoningEffort === "low" ? "low" : "medium";
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const raw of [preferredTier, ...SIDECAR_FALLBACK_TIERS]) {
    const id = typeof raw === "string" ? raw.trim() : "";
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }

  const skipped: SidecarRouteSkipEntry[] = [];

  for (const tierId of ordered) {
    if (HIGH_COST_TIER_BLOCKLIST.has(tierId)) {
      skipped.push({
        tier: tierId,
        reason: "ERR_HIGH_COST_TIER_FORBIDDEN",
      });
      continue;
    }

    const rawRoute = profile.tiers[tierId];
    if (rawRoute === undefined) {
      skipped.push({
        tier: tierId,
        reason: ROUTE_UNRESOLVED_REASON,
      });
      continue;
    }

    const routeParsed = TierRouteSpecSchema.safeParse(rawRoute);
    if (!routeParsed.success) {
      skipped.push({
        tier: tierId,
        reason: "ERR_CONTRACT_VIOLATION",
      });
      continue;
    }
    const route = routeParsed.data;

    const hostPolicy = profile.hosts?.[route.host];
    if (hostPolicy !== undefined) {
      const allowed = hostPolicy.allowedTiers;
      if (
        (hostPolicy.role === "worker-only" &&
          (!allowed || allowed.length === 0)) ||
        (allowed !== undefined && !allowed.includes(tierId))
      ) {
        skipped.push({
          tier: tierId,
          host: route.host,
          reason: "ERR_HOST_TIER_DISALLOWED",
        });
        continue;
      }
    }

    if (opts?.isHostOnline && !opts.isHostOnline(route.host)) {
      skipped.push({
        tier: tierId,
        host: route.host,
        reason: "ERR_HOST_OFFLINE",
      });
      continue;
    }

    if (
      opts?.isProviderReady &&
      !opts.isProviderReady(route.primary.provider, route.host)
    ) {
      skipped.push({
        tier: tierId,
        host: route.host,
        reason: "ERR_PROVIDER_NOT_READY",
      });
      continue;
    }

    if (
      opts?.supportsReadOnlySandbox &&
      !opts.supportsReadOnlySandbox(
        route.primary.provider,
        route.primary.model,
        route.host,
      )
    ) {
      skipped.push({
        tier: tierId,
        host: route.host,
        reason: "ERR_UNSAFE_PROVIDER",
      });
      continue;
    }

    const cappedPrimary = capSidecarEndpoint(route.primary, maxEffort);
    const cappedFallback = route.fallback
      .filter((rule) =>
        opts?.supportsReadOnlySandbox
          ? opts.supportsReadOnlySandbox(rule.provider, rule.model, route.host)
          : true,
      )
      .map((rule) => ({
        ...rule,
        reasoningEffort: capSidecarReasoningEffort(
          rule.reasoningEffort,
          maxEffort,
        ),
        ...(rule.features !== undefined ? { features: { ...rule.features } } : {}),
      }));

    const cappedRoute: TierRouteSpec = {
      ...route,
      primary: cappedPrimary,
      fallback: cappedFallback,
    };

    return ok({
      tier: tierId,
      host: route.host,
      route: cappedRoute,
      endpoint: cappedPrimary,
      skipped,
    });
  }

  return routeUnresolved(
    `no safe sidecar route resolved for preferredTier="${preferredTier}"`,
    { preferredTier, candidates: ordered, skipped },
  );
}

/**
 * Pure three-layer overlay merger for `RunOverlay > Workspace > Global`.
 * Intentionally separate from `mergeRouteOverlay` (which silently drops an
 * entire overlay when one tier is incomplete):
 * - Rejects unknown `tierId`s explicitly with `ERR_CONTRACT_VIOLATION`.
 * - Rejects any attempt to override `toolPolicy` (privilege escalation guardrail).
 * - Enforces target host `worker-only` / `allowedTiers` policy guardrails.
 * - Deep-merges `primary` (arrays like `fallback` replace wholesale).
 * - Never mutates `baseProfile` or `runOverlay`, and drops prototype-polluting keys.
 */
export function applyRunRouteOverlay(
  baseProfile: HostRouteProfile,
  runOverlay?: RunOverlay,
): KernelResult<HostRouteProfile> {
  const baseParsed = HostRouteProfileSchema.safeParse(cloneDeepSafe(baseProfile));
  if (!baseParsed.success) {
    return err(
      "ERR_CONTRACT_VIOLATION",
      "Invalid base host route profile",
      { issues: schemaIssues(baseParsed.error) },
    );
  }
  const nextProfile: HostRouteProfile = cloneDeepSafe(baseParsed.data);

  if (runOverlay === undefined) {
    return ok(nextProfile);
  }

  // Reject explicit privilege-escalation attempts via toolPolicy before Zod strips unknown keys.
  const rawOverlayObj = runOverlay as unknown;
  if (isPlainObject(rawOverlayObj) && isPlainObject(rawOverlayObj.tiers)) {
    for (const [tierId, rawTierOverlay] of Object.entries(rawOverlayObj.tiers)) {
      if (BLOCKED_MERGE_KEYS.has(tierId)) continue;
      if (
        isPlainObject(rawTierOverlay) &&
        Object.prototype.hasOwnProperty.call(rawTierOverlay, "toolPolicy") &&
        rawTierOverlay.toolPolicy !== undefined
      ) {
        return err(
          "ERR_CONTRACT_VIOLATION",
          `RunOverlay is forbidden from overriding toolPolicy on tier "${tierId}"`,
          { reason: "ERR_TOOL_POLICY_OVERRIDE_FORBIDDEN", tier: tierId },
        );
      }
    }
  }

  const overlayParsed = RunOverlaySchema.safeParse(cloneDeepSafe(runOverlay));
  if (!overlayParsed.success) {
    return err(
      "ERR_CONTRACT_VIOLATION",
      "Invalid RunOverlay specification",
      { issues: schemaIssues(overlayParsed.error) },
    );
  }
  const overlay = overlayParsed.data;

  if (overlay.tiers !== undefined) {
    for (const [tierId, tierOverlay] of Object.entries(overlay.tiers)) {
      if (BLOCKED_MERGE_KEYS.has(tierId)) continue;
      if (!Object.prototype.hasOwnProperty.call(nextProfile.tiers, tierId)) {
        return err(
          "ERR_CONTRACT_VIOLATION",
          `RunOverlay references unknown tier "${tierId}" not present in base route profile`,
          { reason: "ERR_UNKNOWN_TIER", tier: tierId },
        );
      }

      const baseTier = nextProfile.tiers[tierId]!;
      const mergedPrimary =
        tierOverlay.primary !== undefined
          ? (mergeDefinedFields(
              baseTier.primary as unknown as Record<string, unknown>,
              tierOverlay.primary as unknown as Record<string, unknown>,
            ) as unknown as RouteEndpoint)
          : cloneDeepSafe(baseTier.primary);

      const candidateTier: TierRouteSpec = {
        ...cloneDeepSafe(baseTier),
        ...(tierOverlay.host !== undefined ? { host: tierOverlay.host } : {}),
        primary: mergedPrimary,
        fallback:
          tierOverlay.fallback !== undefined
            ? cloneDeepSafe(tierOverlay.fallback)
            : cloneDeepSafe(baseTier.fallback),
        ...(tierOverlay.maxConcurrency !== undefined
          ? { maxConcurrency: tierOverlay.maxConcurrency }
          : {}),
      };

      const tierParsed = TierRouteSpecSchema.safeParse(candidateTier);
      if (!tierParsed.success) {
        return err(
          "ERR_CONTRACT_VIOLATION",
          `Invalid merged route binding for tier "${tierId}"`,
          { tier: tierId, issues: schemaIssues(tierParsed.error) },
        );
      }
      const mergedTier = tierParsed.data;

      const hostPolicy = nextProfile.hosts?.[mergedTier.host];
      if (hostPolicy !== undefined) {
        const allowed = hostPolicy.allowedTiers;
        if (
          (hostPolicy.role === "worker-only" &&
            (!allowed || allowed.length === 0)) ||
          (allowed !== undefined && !allowed.includes(tierId))
        ) {
          return err(
            "ERR_CONTRACT_VIOLATION",
            `Host "${mergedTier.host}" (${hostPolicy.role}) does not allow tier "${tierId}"${
              allowed && allowed.length > 0
                ? ` (allowedTiers: ${allowed.join(", ")})`
                : " (no allowedTiers configured)"
            }`,
            {
              reason: "ERR_HOST_TIER_DISALLOWED",
              host: mergedTier.host,
              role: hostPolicy.role,
              tier: tierId,
              allowedTiers: allowed ?? [],
            },
          );
        }
      }

      nextProfile.tiers[tierId] = mergedTier;
    }
  }

  if (overlay.stallTriage !== undefined) {
    const mergedStall = mergeDefinedFields(
      (nextProfile.stallTriage ?? {}) as Record<string, unknown>,
      overlay.stallTriage as Record<string, unknown>,
    );
    const stallParsed = StallTriageConfigSchema.safeParse(mergedStall);
    if (!stallParsed.success) {
      return err(
        "ERR_CONTRACT_VIOLATION",
        "Invalid merged stallTriage configuration in RunOverlay",
        { issues: schemaIssues(stallParsed.error) },
      );
    }
    nextProfile.stallTriage = stallParsed.data;
  }

  const finalParsed = HostRouteProfileSchema.safeParse(nextProfile);
  if (!finalParsed.success) {
    return err(
      "ERR_CONTRACT_VIOLATION",
      "Invalid host route profile after applying RunOverlay",
      { issues: schemaIssues(finalParsed.error) },
    );
  }
  return ok(finalParsed.data);
}
