import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  err,
  isWildcardSkillList,
  mergeSkillLists,
  normalizeSkillIdList,
  resolveCaptainSkillsForMode,
  resolveSkillMaskEnabled,
  SKILL_WILDCARD,
  type CaptainSkillsConfig,
  type KernelResult,
  type RunMode,
  type SkillScope,
  type TeamRole,
  type TeamTopology,
  type WorkspaceRoleSkills,
} from "@baton/protocol";
import { resolveRoleFamily, resolveTeamRole } from "../machine/mode.js";
import { resolveConfigDir } from "./config-loader.js";
import { BUNDLED_SKILLS_ARCHIVE } from "./bundled-skills.generated.js";

export type { SkillScope };

export const SKILL_ENTRY_FILE = "SKILL.md";
export const DEFAULT_SKILL_MAX_BYTES = 256 * 1024;
export const DEFAULT_GLOBAL_SKILLS_SUBDIR = "skills";
export const DEFAULT_BUNDLED_SKILLS_DIR_NAME = "bundled-skills";

/**
 * Resolve the default bundled skill root safely across all runtime layouts:
 * - ESM compiled (`packages/core/dist/store/skills.js`) and Vitest source
 *   (`packages/core/src/store/skills.ts`) via `import.meta.url` (when `file:`).
 * - Single-file esbuild CJS bundles (`import.meta.url` is undefined or a shim
 *   object) via `__dirname`.
 * - Arbitrary hosts where only `process.cwd()`-relative directories exist.
 *
 * Never calls `new URL(...)` on a missing/invalid base and NEVER throws.
 * Candidate lookup order when `moduleDir` is available:
 *   `bundled-skills`, `../bundled-skills`, `../../bundled-skills`,
 *   `../../../bundled-skills`, `../../../../bundled-skills`.
 * Then `<cwd>/bundled-skills` and `<cwd>/packages/core/dist/bundled-skills`.
 * If none exist, returns `moduleDir ? resolve(moduleDir, "../bundled-skills")
 * : resolve(cwd, "bundled-skills")`.
 */
export function resolveDefaultBundledSkillsDir(): string {
  let moduleDir: string | undefined;
  try {
    if (
      typeof import.meta?.url === "string" &&
      import.meta.url.startsWith("file:")
    ) {
      moduleDir = path.dirname(fileURLToPath(import.meta.url));
    }
  } catch {
    moduleDir = undefined;
  }
  if (!moduleDir) {
    try {
      if (typeof __dirname === "string" && __dirname.length > 0) {
        moduleDir = __dirname;
      }
    } catch {
      moduleDir = undefined;
    }
  }

  const candidateDirs: string[] = [];
  if (moduleDir) {
    for (const rel of [
      "bundled-skills",
      "../bundled-skills",
      "../../bundled-skills",
      "../../../bundled-skills",
      "../../../../bundled-skills",
    ]) {
      candidateDirs.push(path.resolve(moduleDir, rel));
    }
  }
  candidateDirs.push(
    path.resolve(process.cwd(), "bundled-skills"),
    path.resolve(process.cwd(), "packages", "core", "dist", "bundled-skills"),
  );

  for (const candidatePath of candidateDirs) {
    if (existsSync(candidatePath)) return candidatePath;
  }
  return moduleDir
    ? path.resolve(moduleDir, "../bundled-skills")
    : path.resolve(process.cwd(), "bundled-skills");
}

/** Virtual directory prefix identifying skills materialized from the embedded archive. */
const EMBEDDED_BUNDLED_SKILL_DIR_PREFIX = "bundled://";

function embeddedBundledSkillDirPath(id: string): string {
  return `${EMBEDDED_BUNDLED_SKILL_DIR_PREFIX}${id}`;
}

function embeddedBundledSkillFilePath(id: string): string {
  return `${embeddedBundledSkillDirPath(id)}/${SKILL_ENTRY_FILE}`;
}

function hasExplicitBundledDir(options: DiscoverSkillsOptions): boolean {
  return Boolean(
    options.bundledDir?.trim() || options.bundledSkillsDir?.trim(),
  );
}

/**
 * Embedded archive fallback is enabled ONLY when:
 * - bundled discovery is on (`includeBundled !== false`),
 * - no explicit `bundledDir` / `bundledSkillsDir` override was supplied, and
 * - the resolved default bundled directory does not exist on disk
 *   (e.g. single-file esbuild CJS bundle installed into an isolated plugin dir).
 */
function shouldUseEmbeddedBundledArchive(
  options: DiscoverSkillsOptions,
): boolean {
  if (options.includeBundled === false) return false;
  if (hasExplicitBundledDir(options)) return false;
  return !existsSync(resolveDefaultBundledSkillsDir());
}

/**
 * Default repository-relative skill roots scanned in strict priority order:
 * 1. `<repoRoot>/.baton/skills/<id>/SKILL.md`
 * 2. `<repoRoot>/.agents/skills/<id>/SKILL.md`
 * 3. `<configDir>/skills/<id>/SKILL.md` (global)
 *
 * Earlier roots strictly override later roots when two skills share the same directory `id`.
 */
export const DEFAULT_REPO_SKILL_DIRS = [
  ".baton/skills",
  ".agents/skills",
] as const;

/**
 * Filename patterns ignored when enumerating companion relative `files` under `<skillDir>`.
 * Hidden dotfiles/dotdirs (segments starting with `.`) and symlinks are always ignored too.
 */
export const IGNORED_SENSITIVE_SKILL_FILE_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\.|$)/i,
  /\.(?:pem|key|p12|pfx|jks|keystore)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /^(?:credentials?|secrets?)(?:[._-].*)?$/i,
];

const BLOCKED_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function expandHomePath(input: string, home: string): string {
  if (input === "~") return home;
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(home, input.slice(2));
  }
  return input;
}

/**
 * Public / member-visible redacted summary of a discovered skill.
 *
 * Deliberately excludes server-side absolute paths (`dirPath`, `skillFilePath`).
 * Shared contract for `orch.skills.list` RPC and `member_skill(action="list")`.
 */
export interface PublicSkillSummary {
  /** Canonical stable skill identifier (= skill directory basename `<id>`). */
  readonly id: string;
  /** Display name parsed from SKILL.md YAML frontmatter `name`, falling back to `id`. */
  readonly name: string;
  /** Single-line collapsed description parsed from SKILL.md frontmatter or first summary line. */
  readonly description: string;
  /** Discovery scope: repo-scoped skills override global-scoped skills of the same `id`. */
  readonly scope: SkillScope;
  /**
   * Sorted POSIX relative paths of companion/auxiliary files under `<skillDir>`
   * (excluding `SKILL.md`, hidden dotfiles/dotdirs, sensitive credential files, and all symlinks).
   * Wire-compatible `string[]` so `PublicSkillSummary`, RPC `DiscoveredSkillSchema`,
   * and UI `DiscoveredSkillSummary` are mutually assignable without readonly friction.
   */
  readonly files: string[];
}

/**
 * Full server-side discovered skill record.
 * NEVER serialize `dirPath` or `skillFilePath` to RPC clients or member tools;
 * always project via `toPublicSkillSummary`.
 */
export interface DiscoveredSkill extends Omit<PublicSkillSummary, "files"> {
  /** Sorted POSIX relative paths of companion/auxiliary files (readonly internally; copied to `string[]` on projection). */
  readonly files: readonly string[];
  /** Canonical resolved realpath of the skill root directory (server-side sandbox root). */
  readonly dirPath: string;
  /** Canonical resolved realpath of the skill's `SKILL.md` entry file (server-side only). */
  readonly skillFilePath: string;
}

/**
 * Project a `DiscoveredSkill` into its safe public/member summary, stripping
 * server-side absolute paths (`dirPath`, `skillFilePath`) and returning a fresh
 * mutable `string[]` copy of `files`.
 */
export function toPublicSkillSummary(
  skill: DiscoveredSkill,
): PublicSkillSummary {
  return {
    id: skill.id,
    name: skill.name,
    description: skill.description,
    scope: skill.scope,
    files: [...skill.files],
  };
}

/**
 * Returns true when a POSIX relative path inside a skill directory must be
 * excluded from `files` enumeration (hidden dotfile/dotdir segments, `SKILL.md`,
 * or sensitive key/credential filenames).
 */
export function isIgnoredSkillCompanionPath(relPosixPath: string): boolean {
  const normalized = relPosixPath.replaceAll("\\", "/").replace(/^\/+/, "");
  if (normalized.length === 0 || normalized === SKILL_ENTRY_FILE) return true;
  const segments = normalized.split("/").filter((seg) => seg.length > 0);
  if (segments.length === 0) return true;
  for (const seg of segments) {
    if (seg.startsWith(".")) return true;
  }
  const base = segments[segments.length - 1]!;
  return IGNORED_SENSITIVE_SKILL_FILE_PATTERNS.some((pattern) =>
    pattern.test(base),
  );
}

export interface DiscoverSkillsOptions {
  /** Repository root for repo-scoped skill discovery (`.baton/skills`, `.agents/skills`). */
  readonly repoRoot?: string;
  /**
   * Explicit Baton config directory override whose `skills/` subdirectory is scanned
   * as the global skill root (`<configDir>/skills/<id>/SKILL.md`).
   * Takes precedence over `env.BATON_CONFIG_DIR` and `homeDir` defaults.
   */
  readonly configDir?: string;
  /** Home directory override for default global config dir resolution (`<homeDir>/.config/baton`). */
  readonly homeDir?: string;
  /** Optional environment overrides (e.g. `BATON_CONFIG_DIR`). */
  readonly env?: NodeJS.ProcessEnv;
  /** Optional extra repo-scoped skill roots scanned after `.baton/skills` and `.agents/skills`. */
  readonly extraRepoDirs?: readonly string[];
  /** Optional extra global skill roots scanned after `<configDir>/skills` and `<homeDir>/.agents/skills`. */
  readonly extraGlobalDirs?: readonly string[];
  /** Explicit bundled skill directory override (highest bundled priority). */
  readonly bundledDir?: string;
  /** Alias for `bundledDir`. */
  readonly bundledSkillsDir?: string;
  /** Include the bundled skill root unless explicitly `false` (default true). */
  readonly includeBundled?: boolean;
}

export interface SkillDiscoveryRoot {
  readonly rootPath: string;
  readonly scope: SkillScope;
}

/**
 * Compute the ordered skill discovery roots enforcing the canonical priority:
 * 1. `<repoRoot>/.baton/skills` (`repo`)
 * 2. `<repoRoot>/.agents/skills` (`repo`)
 * 3. `extraRepoDirs` (`repo`, if supplied)
 * 4. `<configDir>/skills` (`global`, where `configDir` prefers explicit `options.configDir`
 *    over `BATON_CONFIG_DIR` > `ORCH_CONFIG_DIR` > `<homeDir>/.config/baton`)
 * 5. `<homeDir>/.agents/skills` (`global`)
 * 6. `extraGlobalDirs` (`global`, if supplied)
 * 7. bundled skills root (`bundled`, lowest priority; included unless `includeBundled === false`):
 *    explicit `options.bundledDir` (or alias `bundledSkillsDir`) wins, otherwise
 *    `resolveDefaultBundledSkillsDir()`.
 */
export function resolveSkillDiscoveryRoots(
  options: DiscoverSkillsOptions = {},
): SkillDiscoveryRoot[] {
  const home = options.homeDir?.trim()
    ? path.resolve(options.homeDir.trim())
    : homedir();
  const roots: SkillDiscoveryRoot[] = [];
  const seen = new Set<string>();

  const pushRoot = (rootPath: string, scope: SkillScope): void => {
    const resolved = path.resolve(rootPath);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    roots.push({ rootPath: resolved, scope });
  };

  if (options.repoRoot?.trim()) {
    const repoRoot = path.resolve(expandHomePath(options.repoRoot.trim(), home));
    for (const rel of DEFAULT_REPO_SKILL_DIRS) {
      pushRoot(path.join(repoRoot, rel), "repo");
    }
    for (const extra of options.extraRepoDirs ?? []) {
      const trimmed = extra.trim();
      if (trimmed.length === 0) continue;
      const expanded = expandHomePath(trimmed, home);
      pushRoot(
        path.isAbsolute(expanded) ? expanded : path.join(repoRoot, expanded),
        "repo",
      );
    }
  }

  const resolvedConfigDir = options.configDir?.trim()
    ? path.resolve(expandHomePath(options.configDir.trim(), home))
    : resolveConfigDir({ env: options.env, homeDir: home });
  pushRoot(path.join(resolvedConfigDir, DEFAULT_GLOBAL_SKILLS_SUBDIR), "global");
  pushRoot(path.join(home, ".agents", "skills"), "global");

  for (const extra of options.extraGlobalDirs ?? []) {
    const trimmed = extra.trim();
    if (trimmed.length === 0) continue;
    const expanded = expandHomePath(trimmed, home);
    pushRoot(
      path.isAbsolute(expanded) ? expanded : path.join(home, expanded),
      "global",
    );
  }

  if (options.includeBundled !== false) {
    const explicitBundled = options.bundledDir?.trim() || options.bundledSkillsDir?.trim();
    const bundledPath = explicitBundled
      ? path.resolve(expandHomePath(explicitBundled, home))
      : resolveDefaultBundledSkillsDir();
    pushRoot(bundledPath, "bundled");
  }

  return roots;
}

export interface ResolveRoleAllowedSkillsInput {
  /** Exact member role or role instance id (e.g. "engineer" or "engineer-1"). */
  readonly role: string;
  /** Run-level frozen role-to-skill-id allowlist mask (takes precedence when own key is present). */
  readonly roleSkillMask?: Readonly<Record<string, readonly string[]>>;
  /** Frozen team topology snapshot (used for role-family resolution and role.enabledSkills fallback). */
  readonly topology?: Pick<TeamTopology, "roles"> & {
    readonly skillMaskEnabled?: boolean;
  };
  /** Optional pre-resolved TeamRole (used when topology is not provided). */
  readonly roleSpec?: Pick<TeamRole, "id" | "enabledSkills">;
}

/**
 * Determine whether team-level skill masking is enabled for the given topology.
 * Defaults to `true` unless `topology.skillMaskEnabled === false`.
 * Per-role full access is represented via `role.enabledSkills: ["*"]`.
 */
export function isRoleSkillMaskEnabled(
  input: Pick<ResolveRoleAllowedSkillsInput, "role" | "topology" | "roleSpec">,
): boolean {
  return resolveSkillMaskEnabled(input.topology?.skillMaskEnabled);
}

export interface ReadAuthorizedSkillFileOptions {
  /** Canonical skill directory identifier (`id`) requested by the member. */
  readonly id: string;
  /**
   * Relative path inside the authorized skill directory (defaults to `"SKILL.md"`).
   * Must never be absolute, contain `..` segments or NUL bytes, or escape `dirPath` via symlink.
   */
  readonly file?: string;
  /**
   * Effective authorized skill `id` allowlist for the caller (already resolved via
   * `resolveRoleAllowedSkills` and narrowed via `intersectTaskSkills`).
   * Empty array means 0 skills authorized — never allow-all.
   */
  readonly allowedSkills: readonly string[];
  /** Discovery options used to locate skills on disk when `discoveredSkills` is omitted. */
  readonly discoverOptions?: DiscoverSkillsOptions;
  /** Pre-discovered skill list (optional cache or deterministic test fixture), matched by `skill.id`. */
  readonly discoveredSkills?: readonly DiscoveredSkill[];
  /** Maximum file size in bytes (defaults to `DEFAULT_SKILL_MAX_BYTES`). */
  readonly maxBytes?: number;
}

/**
 * Redacted result of `readAuthorizedSkillFile` (no `dirPath`, no `skillFilePath`,
 * no host filesystem paths).
 */
export interface ReadAuthorizedSkillFileResult {
  /** Canonical skill directory identifier (`id`). */
  readonly id: string;
  /** Display name parsed from SKILL.md frontmatter `name` (fallback to `id`). */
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
 * Normalize a skill `id` list: trims whitespace, drops blanks, deduplicates,
 * and sorts lexicographically for deterministic snapshots and prompt cache keys.
 *
 * Zero-trust invariant: `undefined` and `[]` BOTH return `[]` (0 skills).
 */
export function normalizeSkillIds(
  skills: readonly string[] | undefined,
): string[] {
  return normalizeSkillIdList(skills);
}

/** Topology subset required to seed a run role-skill mask. */
export type RoleSkillMaskTopology = Pick<TeamTopology, "roles"> & {
  readonly skillMaskEnabled?: boolean;
  readonly captainSkills?: CaptainSkillsConfig;
  readonly defaultMode?: RunMode;
};

/** Optional context for `normalizeRoleSkillMask` (Captain flatten + workspace overrides). */
export interface NormalizeRoleSkillMaskOptions {
  /** Effective Run mode used to flatten Captain skills (falls back to topology.defaultMode then "contract"). */
  readonly mode?: RunMode;
  /** Workspace-level per-role skill overrides unioned with team role lists (and Captain list). */
  readonly workspaceRoleSkills?: WorkspaceRoleSkills;
}

function ownSkillList(
  record: Readonly<Record<string, readonly string[]>> | undefined,
  key: string,
): readonly string[] | undefined {
  if (!record || key.length === 0 || BLOCKED_KEYS.has(key)) return undefined;
  if (!Object.prototype.hasOwnProperty.call(record, key)) return undefined;
  const value = record[key];
  return Array.isArray(value) ? value : undefined;
}

/**
 * Normalize a role-to-skill-id allowlist mask into a deterministic, prototype-safe
 * record with sorted role keys and sorted deduplicated skill `id` arrays.
 *
 * When `topology` is provided and the team skill-mask gate is enabled
 * (`resolveSkillMaskEnabled(topology.skillMaskEnabled)`):
 * - Every role in `topology.roles` is seeded with
 *   `mergeSkillLists(role.enabledSkills, workspaceRoleSkills?.[role.id])`
 *   (union, dedup; `"*"` on either side absorbs to `["*"]`).
 * - Captain is seeded at `mask["captain"]` with
 *   `mergeSkillLists(resolveCaptainSkillsForMode(topology.captainSkills, mode ?? topology.defaultMode ?? "contract"), workspaceRoleSkills?.captain)`.
 * - Any entry in `mask` overrides that role family (resolved via `resolveRoleFamily`),
 *   including explicit `[]` to zero out a role's skills for the run.
 */
export function normalizeRoleSkillMask(
  mask: Readonly<Record<string, readonly string[]>> | undefined,
  topology?: RoleSkillMaskTopology,
  options: NormalizeRoleSkillMaskOptions = {},
): Record<string, string[]> {
  const acc = new Map<string, string[]>();
  const workspaceRoleSkills = options.workspaceRoleSkills;

  if (topology && resolveSkillMaskEnabled(topology.skillMaskEnabled)) {
    for (const role of topology.roles) {
      const id = role.id.trim();
      if (id.length === 0 || BLOCKED_KEYS.has(id)) continue;
      acc.set(
        id,
        mergeSkillLists(role.enabledSkills, ownSkillList(workspaceRoleSkills, id)),
      );
    }
    const captainMode = options.mode ?? topology.defaultMode ?? "contract";
    acc.set(
      "captain",
      mergeSkillLists(
        resolveCaptainSkillsForMode(topology.captainSkills, captainMode),
        ownSkillList(workspaceRoleSkills, "captain"),
      ),
    );
  }

  if (mask) {
    for (const [rawKey, rawSkills] of Object.entries(mask)) {
      const trimmedKey = rawKey.trim();
      if (trimmedKey.length === 0 || BLOCKED_KEYS.has(trimmedKey)) continue;
      const canonicalKey = topology
        ? resolveRoleFamily(trimmedKey, topology)
        : trimmedKey;
      if (canonicalKey.length === 0 || BLOCKED_KEYS.has(canonicalKey)) continue;
      acc.set(canonicalKey, normalizeSkillIds(rawSkills));
    }
  }

  const out: Record<string, string[]> = {};
  for (const key of [...acc.keys()].sort(compareLex)) {
    out[key] = acc.get(key)!;
  }
  return out;
}

/** Options-object input accepted by the `buildRunRoleSkillMask` convenience overload. */
export interface BuildRunRoleSkillMaskInput {
  readonly mask?: Readonly<Record<string, readonly string[]>>;
  readonly topology?: RoleSkillMaskTopology;
  readonly mode?: RunMode;
  readonly workspaceRoleSkills?: WorkspaceRoleSkills;
}

/**
 * Convenience builder for a Run-level frozen role skill mask. Accepts either
 * the options-object form `{ mask?, topology?, mode?, workspaceRoleSkills? }`
 * or the positional `(mask, topology, options)` form of `normalizeRoleSkillMask`.
 */
export function buildRunRoleSkillMask(
  input: BuildRunRoleSkillMaskInput,
): Record<string, string[]>;
export function buildRunRoleSkillMask(
  mask: Readonly<Record<string, readonly string[]>> | undefined,
  topology?: RoleSkillMaskTopology,
  options?: NormalizeRoleSkillMaskOptions,
): Record<string, string[]>;
export function buildRunRoleSkillMask(
  maskOrInput:
    | Readonly<Record<string, readonly string[]>>
    | BuildRunRoleSkillMaskInput
    | undefined,
  topology?: RoleSkillMaskTopology,
  options?: NormalizeRoleSkillMaskOptions,
): Record<string, string[]> {
  if (
    maskOrInput !== undefined &&
    typeof maskOrInput === "object" &&
    !Array.isArray(maskOrInput) &&
    ("topology" in maskOrInput ||
      "mode" in maskOrInput ||
      "workspaceRoleSkills" in maskOrInput ||
      "mask" in maskOrInput)
  ) {
    const input = maskOrInput as BuildRunRoleSkillMaskInput;
    return normalizeRoleSkillMask(input.mask, input.topology, {
      mode: input.mode,
      workspaceRoleSkills: input.workspaceRoleSkills,
    });
  }
  return normalizeRoleSkillMask(
    maskOrInput as Readonly<Record<string, readonly string[]>> | undefined,
    topology,
    options,
  );
}

/**
 * Resolve the exact sorted, deduplicated skill `id` allowlist for a role (or role instance).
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
  if (role === "captain" && input.roleSkillMask) {
    if (Object.prototype.hasOwnProperty.call(input.roleSkillMask, "captain")) {
      return normalizeSkillIds(input.roleSkillMask["captain"]);
    }
  }

  const family = resolveRoleFamily(role, input.topology);
  const mask = input.roleSkillMask;
  if (mask) {
    if (Object.prototype.hasOwnProperty.call(mask, role)) {
      return normalizeSkillIds(mask[role]);
    }
    if (
      family.length > 0 &&
      !BLOCKED_KEYS.has(family) &&
      Object.prototype.hasOwnProperty.call(mask, family)
    ) {
      return normalizeSkillIds(mask[family]);
    }
  }

  if (input.roleSpec) {
    return normalizeSkillIds(input.roleSpec.enabledSkills);
  }

  const teamRole = resolveTeamRole(input.topology, role);
  return normalizeSkillIds(teamRole?.enabledSkills);
}

/**
 * Intersect a role's allowed skill `id`s with an optional task-level `skills` subset.
 *
 * Zero-trust invariant:
 * - Task `skills` may ONLY NARROW the role's allowed skill `id`s; it can NEVER expand
 *   access to a skill `id` not present in `roleAllowedSkills`.
 * - If `roleAllowedSkills` is empty, returns `[]`.
 * - If `roleAllowedSkills` is wildcard `["*"]`:
 *   - `taskSkills === undefined` -> `["*"]` (inherit wildcard);
 *   - `taskSkills === []` -> `[]` (narrow to zero);
 *   - non-empty `taskSkills` -> normalized task ids without `"*"`.
 * - If `taskSkills` is `undefined`, inherits normalized `roleAllowedSkills`.
 * - If `taskSkills` is `[]`, narrows to `[]` (0 skills for this task).
 */
export function intersectTaskSkills(
  roleAllowedSkills: readonly string[],
  taskSkills?: readonly string[],
): string[] {
  const allowed = normalizeSkillIds(roleAllowedSkills);
  if (allowed.length === 0) return [];
  if (isWildcardSkillList(allowed)) {
    if (taskSkills === undefined) return [SKILL_WILDCARD];
    const requested = normalizeSkillIdList(taskSkills);
    return requested.filter((skillId) => skillId !== SKILL_WILDCARD);
  }
  if (taskSkills === undefined) return allowed;
  const requested = normalizeSkillIds(taskSkills);
  if (requested.length === 0) return [];
  const allowedSet = new Set(allowed);
  return requested.filter((skillId) => allowedSet.has(skillId));
}

function validateRelativeSkillFile(
  rawFile: string | undefined,
): KernelResult<string> {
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
    );
  }
  if (normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) {
    return err(
      "ERR_PERMISSION_DENIED",
      "Skill file path must be relative to the skill directory",
    );
  }
  const segments = normalized.split("/").filter((seg) => seg.length > 0);
  if (
    segments.length === 0 ||
    segments.some((seg) => seg === "." || seg === "..")
  ) {
    return err(
      "ERR_PERMISSION_DENIED",
      "Skill file path must not contain traversal segments",
    );
  }
  return { ok: true, value: segments.join("/") };
}

function collapseSingleLine(input: string): string {
  return input.replace(/\s+/g, " ").trim();
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

interface ParsedSkillDocument {
  readonly name?: string;
  readonly description?: string;
  readonly body: string;
}

function parseSkillDocument(rawContent: string): ParsedSkillDocument {
  const content = rawContent.replace(/^\uFEFF/, "");
  const lines = content.split(/\r?\n/);
  let bodyStart = 0;
  const fields: Record<string, string> = {};

  if (lines.length > 0 && lines[0]!.trim() === "---") {
    let closing = -1;
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i]!.trim();
      if (line === "---" || line === "...") {
        closing = i;
        break;
      }
    }
    if (closing > 0) {
      bodyStart = closing + 1;
      let blockKey: string | null = null;
      let blockValue: string[] = [];
      const flushBlock = (): void => {
        if (blockKey && blockValue.length > 0) {
          fields[blockKey] = blockValue.join(" ");
        }
        blockKey = null;
        blockValue = [];
      };
      for (let i = 1; i < closing; i += 1) {
        const line = lines[i]!;
        const trimmed = line.trim();
        const keyMatch = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
        if (keyMatch && !/^\s/.test(line)) {
          flushBlock();
          const key = keyMatch[1]!.toLowerCase();
          const value = keyMatch[2]!.trim();
          if (/^[>|][+-]?$/.test(value)) {
            blockKey = key;
            blockValue = [];
          } else if (value.length === 0) {
            // Nested mapping or list: ignore for simple frontmatter parsing.
            blockKey = null;
          } else {
            fields[key] = unquoteYamlScalar(value);
          }
        } else if (blockKey && trimmed.length > 0 && /^\s/.test(line)) {
          blockValue.push(trimmed);
        } else if (trimmed.length === 0) {
          // Blank line inside block scalar: harmless.
        } else {
          flushBlock();
        }
      }
      flushBlock();
    }
  }

  const bodyLines = lines.slice(bodyStart);
  let bodyFirstLine = "";
  for (const line of bodyLines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    bodyFirstLine = trimmed.replace(/^#+\s*/, "").replace(/^[-*]\s+/, "").trim();
    if (bodyFirstLine.length > 0) break;
  }

  const parsedName = fields["name"] !== undefined
    ? collapseSingleLine(fields["name"])
    : undefined;
  const parsedDescription = fields["description"] !== undefined
    ? collapseSingleLine(fields["description"])
    : undefined;

  return {
    name: parsedName && parsedName.length > 0 ? parsedName : undefined,
    description:
      parsedDescription && parsedDescription.length > 0
        ? parsedDescription
        : undefined,
    body: bodyFirstLine,
  };
}

async function enumerateCompanionFiles(rootRealDir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dirPath: string, relPrefix: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const name = entry.name;
      if (name.length === 0 || name.startsWith(".")) continue;
      const relPosix = relPrefix.length > 0 ? `${relPrefix}/${name}` : name;
      if (isIgnoredSkillCompanionPath(relPosix)) continue;
      const absPath = path.join(dirPath, name);
      let stat;
      try {
        stat = await fs.lstat(absPath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        await walk(absPath, relPosix);
      } else if (stat.isFile()) {
        out.push(relPosix);
      }
    }
  };
  await walk(rootRealDir, "");
  return out.sort(compareLex);
}

async function lstatSafe(
  targetPath: string,
): Promise<Awaited<ReturnType<typeof fs.lstat>> | null> {
  try {
    return await fs.lstat(targetPath);
  } catch {
    return null;
  }
}

async function realpathSafe(targetPath: string): Promise<string | null> {
  try {
    return await fs.realpath(targetPath);
  } catch {
    return null;
  }
}

async function readSkillEntryFile(skillDir: string): Promise<string | null> {
  try {
    return await fs.readFile(path.join(skillDir, SKILL_ENTRY_FILE), "utf8");
  } catch {
    return null;
  }
}

/**
 * Discover available skills across repository-scoped and global-scoped roots.
 *
 * Scans roots from `resolveSkillDiscoveryRoots(options)` in strict priority order:
 *   `<repoRoot>/.baton/skills/<id>/SKILL.md` -> `<repoRoot>/.agents/skills/<id>/SKILL.md`
 *   -> `extraRepoDirs` -> `<configDir>/skills/<id>/SKILL.md` -> `extraGlobalDirs`.
 * Earlier roots strictly override later roots on identical directory `id`.
 */
export async function discoverSkills(
  options: DiscoverSkillsOptions = {},
): Promise<DiscoveredSkill[]> {
  const roots = resolveSkillDiscoveryRoots(options);
  const discovered = new Map<string, DiscoveredSkill>();

  for (const root of roots) {
    let entries;
    try {
      entries = await fs.readdir(root.rootPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const id = entry.name;
      if (id.length === 0 || id.startsWith(".")) continue;
      if (discovered.has(id)) continue;
      if (BLOCKED_KEYS.has(id)) continue;

      const skillDir = path.join(root.rootPath, id);
      const dirStat = await lstatSafe(skillDir);
      if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        continue;
      }

      const skillFilePathRaw = path.join(skillDir, SKILL_ENTRY_FILE);
      const entryStat = await lstatSafe(skillFilePathRaw);
      if (
        !entryStat ||
        entryStat.isSymbolicLink() ||
        !entryStat.isFile()
      ) {
        continue;
      }

      const content = await readSkillEntryFile(skillDir);
      if (content === null) continue;

      const dirReal = await realpathSafe(skillDir);
      const skillFileReal = await realpathSafe(skillFilePathRaw);
      if (!dirReal || !skillFileReal) continue;

      const parsed = parseSkillDocument(content);
      const name = parsed.name ?? id;
      const description = parsed.description ?? collapseSingleLine(parsed.body);
      const files = await enumerateCompanionFiles(dirReal);

      discovered.set(id, {
        id,
        name,
        description,
        scope: root.scope,
        files,
        dirPath: dirReal,
        skillFilePath: skillFileReal,
      });
    }
  }

  // Lowest-priority embedded bundled archive fallback: ONLY when bundled
  // discovery is enabled with no explicit bundled dir override and the default
  // bundled directory is absent on disk (e.g. single-file esbuild bundle).
  // Any repo/global/bundled disk skill with the same id already won above.
  if (shouldUseEmbeddedBundledArchive(options)) {
    for (const entry of BUNDLED_SKILLS_ARCHIVE) {
      const id = entry.id;
      if (id.length === 0 || id.startsWith(".")) continue;
      if (BLOCKED_KEYS.has(id) || discovered.has(id)) continue;

      const parsed = parseSkillDocument(entry.content);
      const name = parsed.name ?? id;
      const description = parsed.description ?? collapseSingleLine(parsed.body);

      discovered.set(id, {
        id,
        name,
        description,
        scope: "bundled",
        files: [SKILL_ENTRY_FILE],
        dirPath: embeddedBundledSkillDirPath(id),
        skillFilePath: embeddedBundledSkillFilePath(id),
      });
    }
  }

  return [...discovered.values()].sort((a, b) => compareLex(a.id, b.id));
}

/**
 * Match a discovered skill back to its embedded archive entry. Requires the
 * exact virtual `bundled://<id>` dir path marker emitted by `discoverSkills`
 * so spoofed/disk-backed records never resolve from the archive.
 */
function findEmbeddedBundledSkill(
  skill: DiscoveredSkill,
): { readonly id: string; readonly content: string } | undefined {
  if (skill.scope !== "bundled") return undefined;
  if (skill.dirPath !== embeddedBundledSkillDirPath(skill.id)) return undefined;
  if (skill.skillFilePath !== embeddedBundledSkillFilePath(skill.id)) {
    return undefined;
  }
  return BUNDLED_SKILLS_ARCHIVE.find((entry) => entry.id === skill.id);
}

/** In-memory equivalent of `readBoundedUtf8` for embedded archive content. */
function readBoundedArchiveContent(
  content: string,
  maxBytes: number,
): { content: string; truncated: boolean } {
  const buffer = Buffer.from(content, "utf8");
  const limit = Math.max(0, Math.floor(maxBytes));
  const truncated = buffer.length > limit;
  if (limit <= 0 || buffer.length === 0) {
    return { content: "", truncated };
  }
  const toRead = Math.min(buffer.length, limit);
  const slice = buffer.subarray(0, toRead);
  return {
    content: new TextDecoder("utf-8", { fatal: false }).decode(slice),
    truncated,
  };
}

function isWithinDirectory(realTarget: string, realRoot: string): boolean {
  if (realTarget === realRoot) return false;
  const rootWithSep = realRoot.endsWith(path.sep)
    ? realRoot
    : `${realRoot}${path.sep}`;
  return realTarget.startsWith(rootWithSep);
}

async function readBoundedUtf8(
  targetPath: string,
  maxBytes: number,
): Promise<{ content: string; truncated: boolean } | null> {
  let handle;
  try {
    handle = await fs.open(targetPath, "r");
    const fileStat = await handle.stat();
    const limit = Math.max(0, Math.floor(maxBytes));
    const toRead = Math.min(fileStat.size, limit);
    const truncated = fileStat.size > limit;
    if (toRead <= 0) {
      return { content: "", truncated };
    }
    const buffer = Buffer.alloc(toRead);
    const { bytesRead } = await handle.read(buffer, 0, toRead, 0);
    const slice = buffer.subarray(0, bytesRead);
    const content = new TextDecoder("utf-8", { fatal: false }).decode(slice);
    return { content, truncated };
  } catch {
    return null;
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // ignore close failures
      }
    }
  }
}

/**
 * Build a redacted missing/unreadable error for an already-authorized skill.
 * Only publicly enumerated file names (or the canonical `SKILL.md` entry) may
 * be echoed; arbitrary request paths are omitted to preserve the zero-echo
 * contract for member-facing error payloads.
 */
function skillFileNotFoundError(
  skillId: string,
  skill: DiscoveredSkill | undefined,
  relFile: string,
): KernelResult<ReadAuthorizedSkillFileResult> {
  const publicFile =
    relFile === SKILL_ENTRY_FILE || (skill?.files.includes(relFile) ?? false)
      ? relFile
      : undefined;
  const details: { id: string; file?: string } = { id: skillId };
  if (publicFile) details.file = publicFile;
  return err(
    "ERR_NOT_FOUND",
    publicFile
      ? `Authorized skill "${skillId}" file "${publicFile}" was not found or could not be read`
      : `Authorized skill "${skillId}" was not found or its requested file could not be read`,
    details,
  );
}

/**
 * Zero-trust sandboxed skill file reader for `member_skill(action="read")`.
 *
 * Enforces:
 * 1. `id` MUST be present in `allowedSkills` (empty `allowedSkills` denies all
 *    with `ERR_SKILL_MASKED`, never leaking unauthorized skill names or host paths).
 * 2. `file` MUST be a safe relative path (defaults to `SKILL.md`); absolute paths,
 *    NUL bytes, and `.`/`..` traversal fail immediately with `ERR_PERMISSION_DENIED`
 *    without echoing host paths.
 * 3. Disk lookup (`discoveredSkills ?? await discoverSkills(discoverOptions)`),
 *    matching by canonical `skill.id`, rejecting hidden/sensitive targets unless `SKILL.md`,
 *    verifying `fs.realpath` containment strictly inside `realpath(skill.dirPath)` (blocking
 *    symlink escapes), regular-file check, and bounded UTF-8 read (`maxBytes`).
 */
export async function readAuthorizedSkillFile(
  options: ReadAuthorizedSkillFileOptions,
): Promise<KernelResult<ReadAuthorizedSkillFileResult>> {
  const skillId = options.id.trim();
  const allowed = normalizeSkillIds(options.allowedSkills);
  const wildcardAllowed = isWildcardSkillList(allowed);
  if (skillId.length === 0 || (!wildcardAllowed && !allowed.includes(skillId))) {
    return err(
      "ERR_SKILL_MASKED",
      "Requested skill is not authorized for this role/task",
      { authorizedCount: allowed.length },
    );
  }

  const fileCheck = validateRelativeSkillFile(options.file);
  if (!fileCheck.ok) {
    return fileCheck;
  }
  const relFile = fileCheck.value;

  if (relFile !== SKILL_ENTRY_FILE && isIgnoredSkillCompanionPath(relFile)) {
    // Never echo the requested hidden/sensitive target name (or skill id/host paths)
    // in member-facing error payloads; only a generic reason code is safe.
    return err(
      "ERR_PERMISSION_DENIED",
      "Requested skill file is hidden or sensitive and cannot be read",
      { reason: "path_not_permitted" },
    );
  }

  const maxBytes =
    options.maxBytes !== undefined && Number.isFinite(options.maxBytes)
      ? options.maxBytes
      : DEFAULT_SKILL_MAX_BYTES;

  const skills =
    options.discoveredSkills ?? (await discoverSkills(options.discoverOptions ?? {}));
  const skill = skills.find((candidate) => candidate.id === skillId);
  if (!skill) {
    return skillFileNotFoundError(skillId, undefined, relFile);
  }

  // Embedded bundled archive fallback (only skills materialized from
  // BUNDLED_SKILLS_ARCHIVE carry the `bundled://<id>` marker). All allowlist,
  // traversal, hidden/sensitive, and maxBytes checks above/below still apply.
  // Only `SKILL.md` exists in the archive; anything else is NOT_FOUND.
  const embeddedContent = findEmbeddedBundledSkill(skill);
  if (embeddedContent) {
    if (relFile !== SKILL_ENTRY_FILE) {
      return skillFileNotFoundError(skillId, skill, relFile);
    }
    const embeddedRead = readBoundedArchiveContent(
      embeddedContent.content,
      maxBytes,
    );
    return {
      ok: true,
      value: {
        id: skill.id,
        name: skill.name,
        scope: skill.scope,
        file: relFile,
        content: embeddedRead.content,
        bytes: Buffer.byteLength(embeddedRead.content, "utf8"),
        truncated: embeddedRead.truncated,
      },
    };
  }

  const dirReal = await realpathSafe(skill.dirPath);
  if (!dirReal) {
    return skillFileNotFoundError(skillId, skill, relFile);
  }

  const targetPath = path.join(dirReal, ...relFile.split("/"));
  const targetStat = await lstatSafe(targetPath);
  if (!targetStat) {
    return skillFileNotFoundError(skillId, skill, relFile);
  }
  if (targetStat.isSymbolicLink()) {
    return err(
      "ERR_PERMISSION_DENIED",
      "Skill file target must not be a symbolic link",
      { reason: "path_not_permitted" },
    );
  }

  const targetReal = await realpathSafe(targetPath);
  if (!targetReal || !isWithinDirectory(targetReal, dirReal)) {
    return err(
      "ERR_PERMISSION_DENIED",
      "Skill file path escapes the authorized skill directory",
      { reason: "path_not_permitted" },
    );
  }

  let resolvedStat;
  try {
    resolvedStat = await fs.stat(targetReal);
  } catch {
    return skillFileNotFoundError(skillId, skill, relFile);
  }
  if (!resolvedStat.isFile()) {
    return err(
      "ERR_PERMISSION_DENIED",
      "Requested skill path is not a regular file",
      { reason: "path_not_permitted" },
    );
  }

  const readResult = await readBoundedUtf8(targetReal, maxBytes);
  if (!readResult) {
    return skillFileNotFoundError(skillId, skill, relFile);
  }

  return {
    ok: true,
    value: {
      id: skill.id,
      name: skill.name,
      scope: skill.scope,
      file: relFile,
      content: readResult.content,
      bytes: Buffer.byteLength(readResult.content, "utf8"),
      truncated: readResult.truncated,
    },
  };
}
