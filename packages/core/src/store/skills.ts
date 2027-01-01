import {
  err,
  type KernelResult,
  type TeamRole,
  type TeamTopology,
} from "@baton/protocol";
import { resolveRoleFamily, resolveTeamRole } from "../machine/mode.js";

export type SkillScope = "repo" | "global";

export const SKILL_ENTRY_FILE = "SKILL.md";
export const DEFAULT_SKILL_MAX_BYTES = 256 * 1024;

/**
 * Default repository-relative skill roots scanned in priority order.
 * Earlier entries take precedence over later entries on name collision.
 */
export const DEFAULT_REPO_SKILL_DIRS: readonly string[] = [
  ".baton/skills",
  ".agents/skills",
  ".claude/skills",
  ".codex/skills",
  ".cursor/skills",
  ".gemini/skills",
];

/**
 * Default user-home-relative global skill roots scanned in priority order.
 * Any repo-scoped skill always overrides a global-scoped skill of the same name.
 */
export const DEFAULT_GLOBAL_SKILL_DIRS: readonly string[] = [
  ".config/baton/skills",
  ".baton/skills",
  ".agents/skills",
  ".claude/skills",
  ".codex/skills",
  ".gemini/config/skills",
  ".gemini/antigravity/skills",
];

const BLOCKED_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface DiscoveredSkill {
  /** Canonical skill identifier (unique after precedence deduplication). */
  readonly name: string;
  /** Short description parsed from SKILL.md frontmatter or first heading/summary line. */
  readonly description: string;
  /** Discovery scope: repo-scoped skills override global-scoped skills of the same name. */
  readonly scope: SkillScope;
  /** Human-readable discovery source root label (e.g. ".baton/skills", "~/.agents/skills"). */
  readonly source: string;
  /** Canonical resolved realpath of the skill root directory (server-side sandbox root). */
  readonly dirPath: string;
  /** Canonical resolved realpath of the skill's SKILL.md entry file. */
  readonly skillFilePath: string;
}

export interface DiscoverSkillsOptions {
  /** Repository root for repo-scoped skill discovery. */
  readonly repoRoot?: string;
  /** Home directory override for global skill discovery (defaults to `os.homedir()`). */
  readonly homeDir?: string;
  /** Optional extra repository-relative or absolute repo-scoped skill roots. */
  readonly extraRepoDirs?: readonly string[];
  /** Optional extra global skill roots. */
  readonly extraGlobalDirs?: readonly string[];
  /** Optional environment overrides (e.g. `BATON_CONFIG_DIR`). */
  readonly env?: NodeJS.ProcessEnv;
}

export interface ResolveRoleAllowedSkillsInput {
  /** Exact member role or role instance id (e.g. "engineer" or "engineer-1"). */
  readonly role: string;
  /** Run-level frozen role-to-skill allowlist mask (takes precedence when own key is present). */
  readonly roleSkillMask?: Readonly<Record<string, readonly string[]>>;
  /** Frozen team topology snapshot (used for role-family resolution and role.enabledSkills fallback). */
  readonly topology?: Pick<TeamTopology, "roles">;
  /** Optional pre-resolved TeamRole (used when topology is not provided). */
  readonly roleSpec?: Pick<TeamRole, "id" | "enabledSkills">;
}

export interface ReadAuthorizedSkillFileOptions {
  /** Canonical skill name requested by the member. */
  readonly name: string;
  /**
   * Relative path inside the authorized skill directory (defaults to `"SKILL.md"`).
   * Must never be absolute, contain `..` segments or NUL bytes, or escape `dirPath` via symlink.
   */
  readonly file?: string;
  /**
   * Effective authorized skill allowlist for the caller (already resolved via
   * `resolveRoleAllowedSkills` and narrowed via `intersectTaskSkills`).
   * Empty array means 0 skills authorized — never allow-all.
   */
  readonly allowedSkills: readonly string[];
  /** Discovery options used to locate skills on disk when `discoveredSkills` is omitted. */
  readonly discoverOptions?: DiscoverSkillsOptions;
  /** Pre-discovered skill list (optional cache or deterministic test fixture). */
  readonly discoveredSkills?: readonly DiscoveredSkill[];
  /** Maximum file size in bytes (defaults to `DEFAULT_SKILL_MAX_BYTES`). */
  readonly maxBytes?: number;
}

export interface ReadAuthorizedSkillFileResult {
  /** Canonical skill name. */
  readonly name: string;
  /** Discovery scope of the resolved skill. */
  readonly scope: SkillScope;
  /** Normalized POSIX relative file path inside the skill directory. */
  readonly file: string;
  /** UTF-8 file contents. */
  readonly content: string;
  /** UTF-8 byte length of `content`. */
  readonly bytes: number;
  /** True when content was bounded/truncated by `maxBytes`. */
  readonly truncated: boolean;
}

/**
 * Normalize a skill name list: trims whitespace, drops blanks, deduplicates,
 * and sorts lexicographically for deterministic snapshots and prompt cache keys.
 *
 * Zero-trust invariant: `undefined` and `[]` BOTH return `[]` (0 skills).
 */
export function normalizeSkillNames(
  skills: readonly string[] | undefined,
): string[] {
  if (!skills || skills.length === 0) return [];
  const seen = new Set<string>();
  for (const raw of skills) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    seen.add(trimmed);
  }
  return [...seen].sort(compareLex);
}

/**
 * Normalize a role-to-skill allowlist mask into a deterministic, prototype-safe
 * record with sorted role keys and sorted deduplicated skill arrays.
 *
 * When `topology` is provided:
 * - Every role in `topology.roles` is seeded with `normalizeSkillNames(role.enabledSkills)`
 *   (so unset or `[]` explicitly becomes `[]` — 0 skills mounted).
 * - Any entry in `mask` overrides that role family (resolved via `resolveRoleFamily`),
 *   including explicit `[]` to zero out a role's skills for the run.
 */
export function normalizeRoleSkillMask(
  mask: Readonly<Record<string, readonly string[]>> | undefined,
  topology?: Pick<TeamTopology, "roles">,
): Record<string, string[]> {
  const acc = new Map<string, string[]>();

  if (topology) {
    for (const role of topology.roles) {
      const id = role.id.trim();
      if (id.length === 0 || BLOCKED_KEYS.has(id)) continue;
      acc.set(id, normalizeSkillNames(role.enabledSkills));
    }
  }

  if (mask) {
    for (const [rawKey, rawSkills] of Object.entries(mask)) {
      const trimmedKey = rawKey.trim();
      if (trimmedKey.length === 0 || BLOCKED_KEYS.has(trimmedKey)) continue;
      const canonicalKey = topology
        ? resolveRoleFamily(trimmedKey, topology)
        : trimmedKey;
      if (canonicalKey.length === 0 || BLOCKED_KEYS.has(canonicalKey)) continue;
      acc.set(canonicalKey, normalizeSkillNames(rawSkills));
    }
  }

  const out: Record<string, string[]> = {};
  for (const key of [...acc.keys()].sort(compareLex)) {
    out[key] = acc.get(key)!;
  }
  return out;
}

/**
 * Resolve the exact sorted, deduplicated skill allowlist for a role (or role instance).
 *
 * Zero-trust invariant:
 * - Unset (`undefined`) and empty (`[]`) ALWAYS resolve to `[]` (0 skills mounted).
 * - NEVER interpret omitted/empty as allow-all.
 * - Resolution precedence:
 *   1. Exact `role` own key in `roleSkillMask` (e.g. `"engineer-1"`)
 *   2. Role-family own key in `roleSkillMask` (e.g. `"engineer"`)
 *   3. `roleSpec.enabledSkills` (when supplied)
 *   4. Matched `topology.roles` entry's `enabledSkills`
 *   5. `[]`
 */
export function resolveRoleAllowedSkills(
  input: ResolveRoleAllowedSkillsInput,
): string[] {
  const role = input.role.trim();
  if (role.length === 0 || BLOCKED_KEYS.has(role)) return [];

  const family = resolveRoleFamily(role, input.topology);
  const mask = input.roleSkillMask;
  if (mask) {
    if (Object.prototype.hasOwnProperty.call(mask, role)) {
      return normalizeSkillNames(mask[role]);
    }
    if (
      family.length > 0 &&
      !BLOCKED_KEYS.has(family) &&
      Object.prototype.hasOwnProperty.call(mask, family)
    ) {
      return normalizeSkillNames(mask[family]);
    }
  }

  if (input.roleSpec) {
    return normalizeSkillNames(input.roleSpec.enabledSkills);
  }

  const teamRole = resolveTeamRole(input.topology, role);
  return normalizeSkillNames(teamRole?.enabledSkills);
}

/**
 * Intersect a role's allowed skills with an optional task-level `skills` subset.
 *
 * Zero-trust invariant:
 * - Task `skills` may ONLY NARROW the role's allowed skills; it can NEVER expand
 *   access to a skill not present in `roleAllowedSkills`.
 * - If `roleAllowedSkills` is empty, returns `[]`.
 * - If `taskSkills` is `undefined`, inherits normalized `roleAllowedSkills`.
 * - If `taskSkills` is `[]`, narrows to `[]` (0 skills for this task).
 */
export function intersectTaskSkills(
  roleAllowedSkills: readonly string[],
  taskSkills?: readonly string[],
): string[] {
  const allowed = normalizeSkillNames(roleAllowedSkills);
  if (allowed.length === 0) return [];
  if (taskSkills === undefined) return allowed;
  const requested = normalizeSkillNames(taskSkills);
  if (requested.length === 0) return [];
  const allowedSet = new Set(allowed);
  return requested.filter((skill) => allowedSet.has(skill));
}

function validateRelativeSkillFile(rawFile: string | undefined): KernelResult<string> {
  if (rawFile === undefined) {
    return { ok: true, value: SKILL_ENTRY_FILE };
  }
  const normalized = rawFile.replaceAll("\\", "/").trim();
  if (normalized.length === 0) {
    return { ok: true, value: SKILL_ENTRY_FILE };
  }
  if (normalized.includes("\0")) {
    return err(
      "ERR_PERMISSION_DENIED",
      "Skill file path contains illegal NUL byte",
      { file: rawFile },
    );
  }
  if (normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) {
    return err(
      "ERR_PERMISSION_DENIED",
      `Skill file path must be relative to the skill directory: "${rawFile}"`,
      { file: rawFile },
    );
  }
  const segments = normalized.split("/").filter((seg) => seg.length > 0);
  if (segments.length === 0 || segments.some((seg) => seg === "." || seg === "..")) {
    return err(
      "ERR_PERMISSION_DENIED",
      `Skill file path must not contain traversal segments: "${rawFile}"`,
      { file: rawFile },
    );
  }
  return { ok: true, value: segments.join("/") };
}

/**
 * Discover available skills across repository-scoped and global-scoped roots.
 *
 * Phase 1 Code-as-Contract skeleton. Phase 2 implements:
 * - Scanning `DEFAULT_REPO_SKILL_DIRS` (+ `extraRepoDirs`) under `repoRoot` and
 *   `DEFAULT_GLOBAL_SKILL_DIRS` (+ `extraGlobalDirs`) under `homeDir` / `BATON_CONFIG_DIR`
 * - Deduplicating by skill `name` with repo > global and earlier-root precedence
 * - Parsing `SKILL.md` frontmatter (`name`, `description`) with safe fallback
 * - Resolving canonical `realpath` for `dirPath` and `skillFilePath`
 * - Deterministic lexicographical ordering by `name`
 */
export async function discoverSkills(
  _options: DiscoverSkillsOptions = {},
): Promise<DiscoveredSkill[]> {
  return [];
}

/**
 * Zero-trust sandboxed skill file reader for `member_skill(action="read")`.
 *
 * Enforces:
 * 1. `name` MUST be present in `allowedSkills` (empty `allowedSkills` denies all
 *    with `ERR_SKILL_MASKED`).
 * 2. `file` MUST be a safe relative path (defaults to `SKILL.md`); absolute paths
 *    and `..` traversal fail immediately with `ERR_PERMISSION_DENIED`.
 * 3. Phase 2 completes disk lookup (`discoveredSkills ?? await discoverSkills(...)`),
 *    `fs.realpath` containment verification ensuring target stays strictly inside
 *    `realpath(skill.dirPath)` (blocking symlink escapes), regular-file check, and
 *    bounded UTF-8 read (`maxBytes`).
 */
export async function readAuthorizedSkillFile(
  options: ReadAuthorizedSkillFileOptions,
): Promise<KernelResult<ReadAuthorizedSkillFileResult>> {
  const skillName = options.name.trim();
  const allowed = normalizeSkillNames(options.allowedSkills);
  if (skillName.length === 0 || !allowed.includes(skillName)) {
    return err(
      "ERR_SKILL_MASKED",
      `Skill "${options.name}" is not authorized for this role/task`,
      { skill: options.name, allowedSkills: allowed },
    );
  }

  const fileCheck = validateRelativeSkillFile(options.file);
  if (!fileCheck.ok) {
    return fileCheck;
  }

  return err(
    "ERR_NOT_FOUND",
    `Authorized skill "${skillName}" file "${fileCheck.value}" is not available yet (Phase 1 contract skeleton)`,
    { skill: skillName, file: fileCheck.value },
  );
}
