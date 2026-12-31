import {
  DEFAULT_STANDARD_TEAM,
  StallTriageConfigSchema,
  err,
  ok,
  type KernelResult,
  type ReasoningEffort,
  type RunOverlay,
  type StallTriageConfig,
  type StallTriagePatch,
  type TeamRole,
  type TeamTopology,
} from "@baton/protocol";
import { resolveRoleFamily } from "./mode.js";

/**
 * Resolve a concrete role instance (`engineer-2`, `engineer-test-1`,
 * `reviewer`) or a family id to its flat `TeamRole`. No tier/profile lookup is
 * involved: provider/model/thinking live directly on the role.
 */
export function resolveRole(
  topology: Pick<TeamTopology, "roles"> | undefined,
  role: string,
): TeamRole | undefined {
  if (!topology) return undefined;
  const family = resolveRoleFamily(role, topology);
  return topology.roles.find((entry) => entry.id === family);
}

export const ROLE_UNRESOLVED_REASON = "ERR_ROLE_UNRESOLVED";

function roleUnresolved<T>(
  message: string,
  details: Record<string, unknown>,
): KernelResult<T> {
  return err("ERR_NOT_FOUND", `${ROLE_UNRESOLVED_REASON}: ${message}`, {
    reason: ROLE_UNRESOLVED_REASON,
    ...details,
  });
}

export interface RoleRouteEndpoint {
  host: string;
  provider: string;
  model: string;
  thinking?: ReasoningEffort;
  /** Native host Agent Profile binding; unresolved until expanded on the host. */
  profileId?: string;
}
export type RoleRoute = RoleRouteEndpoint;

/** Role binding directly copied from the role; `host` defaults to local/selected host. */
export function resolveRoleRouteEndpoint(
  role: Pick<TeamRole, "host" | "profileId" | "provider" | "model" | "thinking">,
  defaultHost = "local",
): RoleRouteEndpoint {
  return {
    host: role.host ?? defaultHost,
    provider: role.provider ?? "",
    model: role.model ?? "",
    ...(role.thinking !== undefined ? { thinking: role.thinking } : {}),
    ...(role.profileId !== undefined ? { profileId: role.profileId } : {}),
  };
}

export interface ResolvedRoleForTask {
  /** Flat role definition (family). */
  role: TeamRole;
  family: string;
  /** Concrete engine role instance: exact id for singleton roles, `id-N` for pools. */
  instance: string;
  maxConcurrency: number;
  endpoint: RoleRouteEndpoint;
}

export interface ResolveRoleForTaskOptions {
  defaultHost?: string;
  /** Preferred 1-based pool slot when the task names only the family id. */
  instanceIndex?: number;
}

/**
 * Resolve a task's `role` field to its flat team role and concrete engine role
 * name. `maxConcurrency === 1` is a singleton and always maps to the exact role
 * id; `maxConcurrency > 1` is an engine pool whose instances are `role-1..N`.
 * Existing `role-N` task names keep their slot; a bare family id resolves to
 * `role-1` (or the preferred `instanceIndex`).
 */
export function resolveRoleForTask(
  topology: Pick<TeamTopology, "roles"> | undefined,
  taskRole: string,
  options: ResolveRoleForTaskOptions = {},
): KernelResult<ResolvedRoleForTask> {
  const requested = typeof taskRole === "string" ? taskRole.trim() : "";
  if (requested.length === 0) {
    return roleUnresolved("task role is empty", { role: taskRole });
  }
  const family = resolveRoleFamily(requested, topology);
  const role = topology?.roles.find((entry) => entry.id === family);
  if (!role) {
    return roleUnresolved(
      `role "${requested}" is not declared in team topology`,
      { role: requested, family, teamName: topology ? undefined : null },
    );
  }
  if (role.maxConcurrency === 1) {
    return ok({
      role,
      family: role.id,
      instance: role.id,
      maxConcurrency: 1,
      endpoint: resolveRoleRouteEndpoint(role, options.defaultHost),
    });
  }
  const numeric =
    requested.startsWith(`${role.id}-`) &&
    /^([0-9]+)$/.test(requested.slice(role.id.length + 1))
      ? Number(requested.slice(role.id.length + 1))
      : undefined;
  const index =
    numeric !== undefined && numeric >= 1
      ? numeric
      : options.instanceIndex !== undefined && options.instanceIndex >= 1
        ? Math.floor(options.instanceIndex)
        : 1;
  const instance =
    requested !== role.id && requested.startsWith(`${role.id}-`)
      ? requested
      : `${role.id}-${index}`;
  return ok({
    role,
    family: role.id,
    instance,
    maxConcurrency: role.maxConcurrency,
    endpoint: resolveRoleRouteEndpoint(role, options.defaultHost),
  });
}

/** Name of a concrete pool member for a role and 1-based index. */
export function roleInstanceName(role: TeamRole, index: number): string {
  if (role.maxConcurrency === 1) return role.id;
  return `${role.id}-${Math.max(1, Math.floor(index))}`;
}

/**
 * Per-role concurrency semaphore. Tracks active attempts per role family and
 * enforces the role's own `maxConcurrency`. No tier/profile map is consulted.
 */
export interface ConcurrencyTracker {
  activeCount(role: string): number;
  acquire(role: string, max: number): boolean;
  release(role: string): void;
}

export class ConcurrencyTracker {
  private readonly activeByRole = new Map<string, number>();

  activeCount(role: string): number {
    return this.activeByRole.get(role) ?? 0;
  }

  acquire(role: string, max: number): boolean {
    const limit = Math.floor(max);
    if (!Number.isFinite(limit) || limit <= 0) return false;
    const current = this.activeCount(role);
    if (current >= limit) return false;
    this.activeByRole.set(role, current + 1);
    return true;
  }

  release(role: string): void {
    const current = this.activeCount(role);
    if (current <= 0) return;
    if (current === 1) {
      this.activeByRole.delete(role);
    } else {
      this.activeByRole.set(role, current - 1);
    }
  }

  /** Diagnostic snapshot of non-zero role counters. */
  snapshot(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [role, count] of this.activeByRole) {
      if (count > 0) out[role] = count;
    }
    return out;
  }

  /** Drop all counters (used when a run is closed or GC'd). */
  reset(): void {
    this.activeByRole.clear();
  }
}

export function createConcurrencyTracker(): ConcurrencyTracker {
  return new ConcurrencyTracker();
}

/** Acquire a slot using the concrete team role's own `maxConcurrency`. */
export function acquireRoleSlot(
  tracker: ConcurrencyTracker,
  topology: Pick<TeamTopology, "roles"> | undefined,
  role: string,
): boolean {
  const resolved = resolveRole(topology, role);
  if (!resolved) return false;
  return tracker.acquire(resolved.id, resolved.maxConcurrency);
}

/**
 * Capability negotiation between a role endpoint and the provider catalog.
 * Unsupported parameters are never silently dropped: the effective endpoint is
 * narrowed and every loss is recorded in `degraded[]`.
 */
export function negotiateCapabilities(
  endpoint: RoleRouteEndpoint,
  providerCaps: {
    supportsReasoningEffort: boolean;
    supportsToolPolicies: boolean;
    supportsMcpServers: boolean;
    supportsAppendSystemPrompt: boolean;
  },
): { effective: RoleRouteEndpoint; degraded: string[] } {
  const effective: RoleRouteEndpoint = { ...endpoint };
  const degraded: string[] = [];

  if (effective.thinking !== undefined) {
    if (!providerCaps.supportsReasoningEffort) {
      delete effective.thinking;
      degraded.push("thinking");
    }
  }

  if (!providerCaps.supportsToolPolicies) degraded.push("toolPolicies");
  if (!providerCaps.supportsMcpServers) degraded.push("mcpServers");
  if (!providerCaps.supportsAppendSystemPrompt) degraded.push("appendSystemPrompt");

  return { effective, degraded };
}

/** Resolve the effective stall-triage config from defaults + per-run overlay only. */
export function resolveStallTriageConfig(
  overlay?: Pick<RunOverlay, "stallTriage"> | StallTriagePatch,
): StallTriageConfig {
  const patch = overlay
    ? "stallTriage" in overlay
      ? overlay.stallTriage
      : (overlay as StallTriagePatch)
    : undefined;
  const parsed = StallTriageConfigSchema.safeParse(patch ?? {});
  return parsed.success ? parsed.data : StallTriageConfigSchema.parse({});
}

/** Default triage role binding, derived from the standard team's researcher role. */
export function resolveStallTriageRole(
  topology: Pick<TeamTopology, "roles"> = DEFAULT_STANDARD_TEAM,
): TeamRole | undefined {
  return topology.roles.find((role) => role.id === "researcher");
}
