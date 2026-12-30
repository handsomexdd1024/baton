import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  FOLLOW_SESSION_TIER,
  HostRouteProfileSchema,
  TeamTopologySchema,
  type HostRouteProfile,
  type TeamTopology,
  type ToolPolicySpec,
} from "@baton/protocol";
import { parse as parseYaml } from "yaml";

export const BATON_DIR = ".baton";
export const LEGACY_DIR = ".orchestrator";
const BATON_TEAMS_DIR = path.join(BATON_DIR, "teams");
const LEGACY_TEAMS_DIR = path.join(LEGACY_DIR, "teams");
const BATON_CONFIG_SUBDIR = path.join(".config", "baton");
const LEGACY_CONFIG_SUBDIR = path.join(".config", "orchestrator");
const TEAM_FILE_PATTERN = /\.(yaml|yml|json)$/i;
const BLOCKED_MERGE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// Host-side defaults from docs/PLAN.md §3.1 B: usable when no routes.yaml exists.
const DEFAULT_TOOL_POLICIES: Record<string, ToolPolicySpec> = {
  "read-only": {
    allowWrite: false,
    enforceTaskInScope: false,
    allowShell: ["git-read", "rg", "ls"],
    allowNetwork: false,
  },
  "doc-writer": {
    allowWrite: true,
    writeGlobs: ["docs/**", "*.md"],
    enforceTaskInScope: false,
    allowShell: ["git-read"],
    allowNetwork: false,
  },
  "scoped-writer": {
    allowWrite: true,
    enforceTaskInScope: true,
    allowShell: ["build", "test", "git-read"],
    allowNetwork: false,
  },
  "test-runner": {
    allowWrite: true,
    enforceTaskInScope: true,
    allowShell: ["test", "build", "browser"],
    allowNetwork: false,
  },
  "merge-integrator": {
    allowWrite: true,
    enforceTaskInScope: false,
    allowShell: ["git-merge", "build", "test"],
    allowNetwork: false,
  },
};

function defaultHostRouteProfile(): HostRouteProfile {
  return HostRouteProfileSchema.parse({
    version: 1,
    toolPolicies: DEFAULT_TOOL_POLICIES,
    tiers: {},
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatIssues(
  issues: readonly { path: PropertyKey[]; message: string }[],
): string {
  return issues
    .map(
      (issue) =>
        `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`,
    )
    .join("; ");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneDeep(item)) as T;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (BLOCKED_MERGE_KEYS.has(key)) continue;
      out[key] = cloneDeep(value[key]);
    }
    return out as T;
  }
  return value;
}

function mergeDeep(base: unknown, overlay: unknown): unknown {
  if (overlay === undefined) return cloneDeep(base);
  if (Array.isArray(overlay)) return cloneDeep(overlay);
  if (isPlainObject(base) && isPlainObject(overlay)) {
    const out = cloneDeep(base) as Record<string, unknown>;
    for (const key of Object.keys(overlay)) {
      if (BLOCKED_MERGE_KEYS.has(key)) continue;
      const next = overlay[key];
      if (next === undefined) continue;
      out[key] = Object.prototype.hasOwnProperty.call(out, key)
        ? mergeDeep(out[key], next)
        : cloneDeep(next);
    }
    return out;
  }
  return cloneDeep(overlay);
}

function expandHome(input: string, home = homedir()): string {
  if (input === "~") return home;
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(home, input.slice(2));
  }
  return input;
}

/**
 * Resolve the global Baton configuration directory with smooth legacy fallback:
 * 1. `BATON_CONFIG_DIR` env override
 * 2. `ORCH_CONFIG_DIR` legacy env override
 * 3. `<home>/.config/baton` when it exists
 * 4. `<home>/.config/orchestrator` when it exists
 * 5. Default `<home>/.config/baton`
 */
export function resolveConfigDir(options: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
} = {}): string {
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();
  const batonOverride = env.BATON_CONFIG_DIR?.trim();
  if (batonOverride) return path.resolve(expandHome(batonOverride, home));

  const legacyOverride = env.ORCH_CONFIG_DIR?.trim();
  if (legacyOverride) return path.resolve(expandHome(legacyOverride, home));

  const batonDir = path.join(home, BATON_CONFIG_SUBDIR);
  if (existsSync(batonDir)) return path.resolve(batonDir);

  const legacyDir = path.join(home, LEGACY_CONFIG_SUBDIR);
  if (existsSync(legacyDir)) return path.resolve(legacyDir);

  return path.resolve(batonDir);
}

/**
 * Resolve the workspace logical teams directory with smooth legacy fallback:
 * `<repoRoot>/.baton/teams` -> `<repoRoot>/.orchestrator/teams` (when present)
 * -> default `<repoRoot>/.baton/teams`.
 */
export function resolveTeamsDir(repoRoot: string): string {
  const batonDir = path.join(repoRoot, BATON_TEAMS_DIR);
  if (existsSync(batonDir)) return batonDir;

  const legacyDir = path.join(repoRoot, LEGACY_TEAMS_DIR);
  if (existsSync(legacyDir)) return legacyDir;

  return batonDir;
}

/**
 * Load logical team templates from `<repoRoot>/.baton/teams` (falling back to
 * `<repoRoot>/.orchestrator/teams` when the new directory does not exist).
 * Every `.yaml` / `.yml` / `.json` file is validated independently, so one
 * broken template cannot block the healthy ones. A missing teams directory is
 * treated as an empty catalog.
 */
export async function loadTeamTopologies(
  repoRoot: string,
): Promise<{ teams: Record<string, TeamTopology>; errors: string[] }> {
  const teams: Record<string, TeamTopology> = {};
  const errors: string[] = [];
  const dir = resolveTeamsDir(repoRoot);
  const relDir = path.relative(repoRoot, dir).replaceAll("\\", "/");

  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { teams, errors };
    }
    errors.push(`${relDir}: ${errorMessage(error)}`);
    return { teams, errors };
  }

  const names = entries
    .filter(
      (entry) =>
        (entry.isFile() || entry.isSymbolicLink()) &&
        TEAM_FILE_PATTERN.test(entry.name),
    )
    .map((entry) => entry.name)
    .sort();

  for (const name of names) {
    const rel = `${relDir}/${name}`;
    try {
      const text = await readFile(path.join(dir, name), "utf8");
      const parsed = TeamTopologySchema.safeParse(parseYaml(text));
      if (!parsed.success) {
        errors.push(`${rel}: ${formatIssues(parsed.error.issues)}`);
        continue;
      }
      teams[parsed.data.name] = parsed.data;
    } catch (error) {
      errors.push(`${rel}: ${errorMessage(error)}`);
    }
  }

  return { teams, errors };
}

/**
 * Load the host-local route profile from `<configDir>/routes.yaml`
 * (resolved via `resolveConfigDir()` — `BATON_CONFIG_DIR`, `ORCH_CONFIG_DIR`,
 * `~/.config/baton`, or existing `~/.config/orchestrator`) or the explicit
 * path. When the file does not exist, return a valid empty profile carrying the
 * five default tool policies. Invalid files are reported in `errors[]` and also
 * fall back to that valid default profile.
 */
export async function loadHostRouteProfile(
  profilePath?: string,
): Promise<{ profile: HostRouteProfile; errors: string[] }> {
  const explicit = profilePath?.trim();
  const resolved =
    explicit && explicit.length > 0
      ? expandHome(explicit)
      : path.join(resolveConfigDir(), "routes.yaml");

  try {
    const text = await readFile(resolved, "utf8");
    const parsed = HostRouteProfileSchema.safeParse(parseYaml(text));
    if (!parsed.success) {
      return {
        profile: defaultHostRouteProfile(),
        errors: [`${resolved}: ${formatIssues(parsed.error.issues)}`],
      };
    }
    return { profile: parsed.data, errors: [] };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { profile: defaultHostRouteProfile(), errors: [] };
    }
    return {
      profile: defaultHostRouteProfile(),
      errors: [`${resolved}: ${errorMessage(error)}`],
    };
  }
}

/**
 * Deep-merge an overlay (e.g. Host Settings overrides) onto a base route
 * profile. Arrays replace, plain objects merge, `undefined` overlay fields are
 * ignored, and prototype-polluting keys are dropped. Inputs are never mutated.
 * The merged result is validated; an invalid overlay leaves the base intact.
 */
export function mergeRouteOverlay(
  base: HostRouteProfile,
  overlay?: Partial<HostRouteProfile>,
): HostRouteProfile {
  const baseParsed = HostRouteProfileSchema.safeParse(base);
  const baseProfile = baseParsed.success ? baseParsed.data : cloneDeep(base);
  if (overlay === undefined || overlay === null) return baseProfile;

  const merged = mergeDeep(baseProfile, overlay);
  const parsed = HostRouteProfileSchema.safeParse(merged);
  if (parsed.success) return parsed.data;
  return baseProfile;
}

/**
 * Report every logical tier referenced by the topology (`orchestratorTier`,
 * anchor tiers, dynamic role base tiers, and dynamic role upgrade tiers) that
 * has no binding in `profile.tiers`. One precise warning per missing reference.
 */
export function validateTopologyAgainstRoutes(
  topology: TeamTopology,
  profile: HostRouteProfile,
): string[] {
  const warnings: string[] = [];
  const bound = (tier: string): boolean =>
    Object.prototype.hasOwnProperty.call(profile.tiers, tier);
  const isOptional = (tier: string): boolean =>
    topology.tiers[tier]?.optional === true;

  if (
    topology.orchestratorTier !== FOLLOW_SESSION_TIER &&
    !bound(topology.orchestratorTier)
  ) {
    warnings.push(
      `missing tier binding in profile.tiers for orchestratorTier "${topology.orchestratorTier}"`,
    );
  }

  for (const anchor of topology.anchors) {
    if (!bound(anchor.tier) && !isOptional(anchor.tier)) {
      warnings.push(
        `missing tier binding in profile.tiers for anchor "${anchor.role}" (tier "${anchor.tier}")`,
      );
    }
  }

  for (const dynamic of topology.dynamicRoles) {
    if (!bound(dynamic.tier) && !isOptional(dynamic.tier)) {
      warnings.push(
        `missing tier binding in profile.tiers for dynamic role "${dynamic.pattern}" (tier "${dynamic.tier}")`,
      );
    }
    for (const upgradeTier of dynamic.upgradeTiers) {
      if (!bound(upgradeTier) && !isOptional(upgradeTier)) {
        warnings.push(
          `missing tier binding in profile.tiers for dynamic role "${dynamic.pattern}" upgrade tier "${upgradeTier}"`,
        );
      }
    }
  }

  // Flag any bound tier that violates its target host's worker-only / allowedTiers guardrail.
  for (const [tierId, route] of Object.entries(profile.tiers)) {
    const hostPolicy = profile.hosts?.[route.host];
    if (!hostPolicy) continue;
    const allowed = hostPolicy.allowedTiers;
    if (
      (hostPolicy.role === "worker-only" && (!allowed || allowed.length === 0)) ||
      (allowed !== undefined && !allowed.includes(tierId))
    ) {
      warnings.push(
        `tier "${tierId}" is bound to host "${route.host}" (${hostPolicy.role}), which does not allow it`,
      );
    }
  }

  return warnings;
}
