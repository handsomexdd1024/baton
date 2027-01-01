import {
  DEFAULT_DOCS_ONLY_GLOBS,
  agentRefEquals,
  err,
  ok,
  type KernelResult,
  type NewTaskInput,
  type OrchEvent,
  type ReviewFinding,
  type ReviewVerdict,
  type RunMode,
  type RunState,
  type TaskAmendInput,
  type TaskContract,
  type TaskIsolation,
  type TaskKind,
  type VerificationPolicy,
  type VerifyConfig,
  type VerifySlotName,
} from "@baton/protocol";
import { pruneStaleMemberDeliveries } from "./comm.js";
import { normalizeSkillIds } from "../store/skills.js";
import {
  MODE_POLICY_TABLE,
  hasIndependentReviewPass,
  isRoleAllowedForReview,
  isRoleEnabledForRun,
  isPhase2WriteKind,
  isReadOnlyTaskKind,
  isWorkspaceWriterKind,
  resolveAllowedReviewRoles,
  resolveRoleFamily,
  resolveRunVisibleRoles,
  resolveTeamRole,
  resolveDefaultIsolation,
  resolveEffectiveReviewQuorum,
  type ModePolicy,
} from "./mode.js";

function isTerminalStatus(status: TaskContract["status"]): boolean {
  return status === "done" || status === "cancelled";
}

function normalizeScope(pattern: string): string {
  return pattern
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

function scopeFixedPrefix(pattern: string): string {
  const norm = normalizeScope(pattern);
  const idx = norm.search(/[*?[\]]/);
  if (idx === -1) return norm;
  const before = norm.slice(0, idx);
  const slash = before.lastIndexOf("/");
  return slash === -1 ? "" : before.slice(0, slash);
}

function isWildcard(pattern: string): boolean {
  return /[*?[\]]/.test(pattern);
}

const KNOWN_EXTENSIONLESS_FILES: ReadonlySet<string> = new Set([
  "makefile",
  "dockerfile",
  "containerfile",
  "license",
  "readme",
  "changelog",
  "codeowners",
  "notice",
  "authors",
  "procfile",
  "gemfile",
  "rakefile",
  "vagrantfile",
  "brewfile",
  "justfile",
]);

function isKnownExtensionlessFile(basename: string): boolean {
  const lower = basename.toLowerCase();
  if (KNOWN_EXTENSIONLESS_FILES.has(lower)) return true;
  if (
    lower.startsWith("readme") ||
    lower.startsWith("license") ||
    lower.startsWith("changelog")
  ) {
    return true;
  }
  return false;
}

/**
 * Normalize a scope entry in POSIX form and expand bare directory literals
 * (no wildcard, basename has no dot/extension, and not a known extensionless
 * file such as `Makefile`/`Dockerfile`/`LICENSE`) to `${norm}/**`.
 */
export function expandScopePattern(raw: string): string {
  const norm = normalizeScope(raw);
  if (norm.length === 0 || isWildcard(norm)) return norm;
  if (norm === ".") return "**";
  const slash = norm.lastIndexOf("/");
  const base = slash === -1 ? norm : norm.slice(slash + 1);
  if (base.length === 0) return norm;
  if (base.includes(".")) return norm;
  if (isKnownExtensionlessFile(base)) return norm;
  return `${norm}/**`;
}

function escapeRegExpChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function globToRegExp(rawPattern: string): RegExp {
  const pattern = normalizeScope(rawPattern);
  let regex = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else {
      regex += escapeRegExpChar(ch);
    }
  }
  regex += "$";
  return new RegExp(regex);
}

function matchesGlobStrict(filePath: string, rawPattern: string): boolean {
  const p = normalizeScope(filePath);
  const pat = normalizeScope(rawPattern);
  if (p.length === 0 || pat.length === 0) return false;
  return globToRegExp(pat).test(p);
}

function extractTrailingSuffix(pattern: string): string | null {
  const norm = normalizeScope(pattern);
  const slash = norm.lastIndexOf("/");
  const base = slash === -1 ? norm : norm.slice(slash + 1);
  if (base.length === 0 || base === "*" || base === "**") return null;
  const starDot = base.lastIndexOf("*.");
  if (starDot !== -1) {
    const suffix = base.slice(starDot + 1);
    if (!isWildcard(suffix) && suffix.length > 1) return suffix.toLowerCase();
  }
  if (!isWildcard(base)) {
    const dot = base.indexOf(".");
    if (dot > 0) return base.slice(dot).toLowerCase();
  }
  return null;
}

/**
 * Exact byPath glob matcher for verification slot selection (intentionally
 * separate from `scopesOverlap`, which is a conservative write-lock upper bound).
 *
 * - Concrete file `inScopeEntry` matches only when `matchesGlobStrict(entry, byPathKey)` is true.
 * - Directory / wildcard `inScopeEntry` matches only when fixed prefixes overlap,
 *   depth is reachable when one side lacks `**`, and trailing suffix constraints
 *   do not conflict (e.g. `packages/core/src/*.md` does NOT match `packages/core/**\/*.test.ts`).
 */
export function matchByPathGlob(
  inScopeEntry: string,
  byPathKey: string,
): boolean {
  const entryRaw = normalizeScope(inScopeEntry);
  const keyRaw = normalizeScope(byPathKey);
  if (entryRaw.length === 0 || keyRaw.length === 0) return false;

  const entry = expandScopePattern(entryRaw);
  const key = expandScopePattern(keyRaw);
  const wildEntry = isWildcard(entry);
  const wildKey = isWildcard(key);

  if (!wildEntry && !wildKey) {
    return entry === key;
  }
  if (!wildEntry) {
    return matchesGlobStrict(entry, key);
  }
  if (!wildKey) {
    return matchesGlobStrict(key, entry);
  }

  const preEntry = scopeFixedPrefix(entry);
  const preKey = scopeFixedPrefix(key);
  if (!segmentPrefix(preEntry, preKey) && !segmentPrefix(preKey, preEntry)) {
    return false;
  }

  if (preEntry.length > preKey.length && !key.includes("**")) {
    return false;
  }
  if (preKey.length > preEntry.length && !entry.includes("**")) {
    return false;
  }

  const suffixEntry = extractTrailingSuffix(entry);
  const suffixKey = extractTrailingSuffix(key);
  if (suffixEntry !== null && suffixKey !== null) {
    if (
      !suffixEntry.endsWith(suffixKey) &&
      !suffixKey.endsWith(suffixEntry)
    ) {
      return false;
    }
  }

  return true;
}

/**
 * Returns true when `inScope` is non-empty and EVERY entry (after bare-dir
 * expansion, e.g. `"docs"` -> `"docs/**"`) matches
 * `DEFAULT_DOCS_ONLY_GLOBS ∪ verifyConfig.docsOnlyGlobs`.
 */
export function isDocsOnlyScope(
  inScope: readonly string[],
  verifyConfig?: VerifyConfig | null,
): boolean {
  const hasTraversal = (value: string): boolean =>
    /(?:^|\/)\.\.(?:\/|$)/.test(value.replace(/\\/g, "/"));
  if (inScope.some((raw) => hasTraversal(raw.trim()))) {
    return false;
  }
  const entries = inScope
    .map((raw) => normalizeScope(raw))
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) return false;
  if (entries.some((entry) => hasTraversal(entry))) {
    return false;
  }

  const globs = [
    ...DEFAULT_DOCS_ONLY_GLOBS,
    ...(verifyConfig?.docsOnlyGlobs ?? []),
  ];

  return entries.every((entry) => {
    const expanded = expandScopePattern(entry);
    return globs.some((glob) => matchesGlobStrict(expanded, glob));
  });
}

function verifyConfigHasAnyCommand(
  config: VerifyConfig | null | undefined,
): boolean {
  if (!config) return false;
  const { slots } = config;
  if (slots.typecheck.length > 0 || slots.lint.length > 0) return true;
  if ((slots.unit.fast?.length ?? 0) > 0) return true;
  if ((slots.unit.full?.length ?? 0) > 0) return true;
  if (Object.values(slots.unit.byPath).some((list) => list.length > 0)) {
    return true;
  }
  if ((slots.e2e.full?.length ?? 0) > 0) return true;
  if (Object.values(slots.e2e.byPath).some((list) => list.length > 0)) {
    return true;
  }
  return false;
}

function pushUniqueCommands(target: string[], seen: Set<string>, cmds: readonly string[]): void {
  for (const raw of cmds) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    target.push(trimmed);
  }
}

function resolveSlotCommands(
  config: VerifyConfig,
  slots: readonly VerifySlotName[],
  unitScope: VerificationPolicy["unitScope"],
  inScope: readonly string[],
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();

  for (const slot of slots) {
    if (slot === "typecheck") {
      pushUniqueCommands(out, seen, config.slots.typecheck);
      continue;
    }
    if (slot === "lint") {
      pushUniqueCommands(out, seen, config.slots.lint);
      continue;
    }
    if (slot === "unit") {
      if (unitScope === "none") continue;
      if (unitScope === "full") {
        pushUniqueCommands(
          out,
          seen,
          config.slots.unit.full ?? config.slots.unit.fast ?? [],
        );
        continue;
      }
      let matched = false;
      for (const [pattern, cmds] of Object.entries(config.slots.unit.byPath)) {
        if (inScope.some((entry) => matchByPathGlob(entry, pattern))) {
          pushUniqueCommands(out, seen, cmds);
          matched = true;
        }
      }
      if (!matched && unitScope === "byPathOrFast") {
        pushUniqueCommands(
          out,
          seen,
          config.slots.unit.fast ?? config.slots.unit.full ?? [],
        );
      }
      continue;
    }
    if (slot === "e2e") {
      let matched = false;
      for (const [pattern, cmds] of Object.entries(config.slots.e2e.byPath)) {
        if (inScope.some((entry) => matchByPathGlob(entry, pattern))) {
          pushUniqueCommands(out, seen, cmds);
          matched = true;
        }
      }
      if (!matched) {
        pushUniqueCommands(out, seen, config.slots.e2e.full ?? []);
      }
    }
  }

  return out;
}

function resolveDefaultSlotsForKind(
  kind: TaskKind,
  modePolicy: ModePolicy,
): readonly VerifySlotName[] {
  if (kind === "skeleton") {
    return ["typecheck", "lint"];
  }
  if (kind === "verification") {
    return ["typecheck", "unit"];
  }
  if (isReadOnlyTaskKind(kind)) {
    return [];
  }
  return modePolicy.verificationPolicy.defaultSlots;
}

export type VerifyResolutionOutcome =
  | "explicit"
  | "auto-filled"
  | "exempt"
  | "warned"
  | "rejected";

export interface ResolveTaskVerifyCommandsInput {
  mode: RunMode;
  task: Pick<
    TaskContract,
    "kind" | "inScope" | "isolation" | "verifyCommands" | "title"
  >;
  /** Whether the caller explicitly provided `verifyCommands` before schema `.default([])`. */
  verifyCommandsProvided?: boolean;
  /** Loaded or auto-probed VerifyConfig (null when missing or invalid). */
  verifyConfig?: VerifyConfig | null;
  /** Explicit availability flag when only a boolean is known (e.g. amend context). */
  hasAvailableVerifyCommands?: boolean;
}

export interface ResolveTaskVerifyCommandsResult {
  ok: boolean;
  outcome: VerifyResolutionOutcome;
  verifyCommands: string[];
  warnings: string[];
  errorCode?: "ERR_CONTRACT_VIOLATION";
  errorMessage?: string;
  exemptReason?: string;
}

const STRICT_L3_VERIFY_KINDS: ReadonlySet<TaskKind> = new Set([
  "implementation",
  "repair",
  "integration",
  "custom",
]);

/**
 * Resolve effective `verifyCommands` for any of the 9 `TaskKind`s according to
 * `MODE_POLICY_TABLE[mode].verificationPolicy` and RFC §2.4 Config/Probe-Gated
 * Enforcement (empty temp repos without config/probe warn instead of breaking).
 */
export function resolveTaskVerifyCommands(
  input: ResolveTaskVerifyCommandsInput,
): ResolveTaskVerifyCommandsResult {
  const { mode, task, verifyConfig, hasAvailableVerifyCommands } = input;
  const cleaned = task.verifyCommands
    .map((cmd) => cmd.trim())
    .filter((cmd) => cmd.length > 0);
  const explicitlyProvided =
    input.verifyCommandsProvided !== undefined
      ? input.verifyCommandsProvided
      : cleaned.length > 0;

  if (cleaned.length > 0) {
    return {
      ok: true,
      outcome: "explicit",
      verifyCommands: cleaned,
      warnings: [],
    };
  }

  // Exemptions: read-only kinds, read-only / remote-env isolation, or docs-only scope.
  if (isReadOnlyTaskKind(task.kind)) {
    return {
      ok: true,
      outcome: "exempt",
      verifyCommands: [],
      warnings: [],
      exemptReason: "read-only-kind",
    };
  }
  if (task.isolation === "read-only" || task.isolation === "remote-env") {
    return {
      ok: true,
      outcome: "exempt",
      verifyCommands: [],
      warnings: [],
      exemptReason: task.isolation,
    };
  }
  if (isDocsOnlyScope(task.inScope, verifyConfig)) {
    return {
      ok: true,
      outcome: "exempt",
      verifyCommands: [],
      warnings: [],
      exemptReason: "docs-only",
    };
  }

  const modePolicy = MODE_POLICY_TABLE[mode];
  const verifyPolicy = modePolicy.verificationPolicy;
  const enforced =
    hasAvailableVerifyCommands === true ||
    verifyConfig?.enforceNonEmptyInL3 === true ||
    verifyConfigHasAnyCommand(verifyConfig);

  const hasNonEmptyInScope = task.inScope.some((entry) => entry.trim().length > 0);

  // Case A: caller explicitly passed `verifyCommands: []`.
  if (explicitlyProvided) {
    if (!verifyPolicy.allowEmptyForCodeTasks) {
      if (STRICT_L3_VERIFY_KINDS.has(task.kind)) {
        const customEmptyScope = task.kind === "custom" && !hasNonEmptyInScope;
        if (enforced && !customEmptyScope) {
          return {
            ok: false,
            outcome: "rejected",
            verifyCommands: [],
            warnings: [],
            errorCode: "ERR_CONTRACT_VIOLATION",
            errorMessage: `L3 (contract) forbids empty verifyCommands for ${task.kind} task "${task.title}" when verify config or auto-probed commands exist`,
          };
        }
        return {
          ok: true,
          outcome: "warned",
          verifyCommands: [],
          warnings: [
            `Task "${task.title}" (${task.kind}) has empty verifyCommands under ${modePolicy.tier} (${mode})`,
          ],
        };
      }
      // `skeleton` and `verification` warn without blocking.
      return {
        ok: true,
        outcome: "warned",
        verifyCommands: [],
        warnings: [
          `Task "${task.title}" (${task.kind}) has empty verifyCommands under ${modePolicy.tier} (${mode}); consider adding verification commands`,
        ],
      };
    }
    return {
      ok: true,
      outcome: "explicit",
      verifyCommands: [],
      warnings: [],
    };
  }

  // Case B: caller omitted `verifyCommands` -> auto-fill from verifyConfig when available.
  const targetSlots = resolveDefaultSlotsForKind(task.kind, modePolicy);
  const autoFilled = verifyConfig
    ? resolveSlotCommands(
        verifyConfig,
        targetSlots,
        verifyPolicy.unitScope,
        task.inScope,
      )
    : [];

  if (autoFilled.length > 0) {
    return {
      ok: true,
      outcome: "auto-filled",
      verifyCommands: autoFilled,
      warnings: [],
    };
  }

  if (!verifyPolicy.allowEmptyForCodeTasks) {
    return {
      ok: true,
      outcome: "warned",
      verifyCommands: [],
      warnings: [
        `Task "${task.title}" (${task.kind}) has no verifyCommands and no verify config or auto-probed commands are available`,
      ],
    };
  }

  return {
    ok: true,
    outcome: "explicit",
    verifyCommands: [],
    warnings: [],
  };
}

function segmentPrefix(prefix: string, full: string): boolean {
  if (prefix === "") return true;
  if (full === prefix) return true;
  return full.startsWith(`${prefix}/`);
}

const FULL_REPO_SCOPE_PATTERNS: ReadonlySet<string> = new Set([
  ".",
  "*",
  "**",
  "**/*",
  "**/**",
  "/*",
  "/**",
  "/",
]);

/**
 * Returns true when an `inScope` list degrades to a full-repo exclusive lock
 * (empty after normalization, whole-repo wildcard like `**`, `.`, `*`, `/**`,
 * or any wildcard pattern with an empty fixed prefix such as `**\/*.ts` or `*.ts`).
 */
export function isFullRepoScope(inScope: readonly string[]): boolean {
  const normalized = inScope
    .map(normalizeScope)
    .filter((entry) => entry.length > 0);
  if (normalized.length === 0) return true;
  return normalized.some(
    (entry) =>
      FULL_REPO_SCOPE_PATTERNS.has(entry) ||
      (isWildcard(entry) && scopeFixedPrefix(entry).length === 0),
  );
}

export function scopesOverlap(rawA: string, rawB: string): boolean {
  const a = normalizeScope(rawA);
  const b = normalizeScope(rawB);
  if (a.length === 0 || b.length === 0) return false;
  if (a === b) return true;
  if (FULL_REPO_SCOPE_PATTERNS.has(a) || FULL_REPO_SCOPE_PATTERNS.has(b)) {
    return true;
  }

  const wildA = isWildcard(a);
  const wildB = isWildcard(b);
  const preA = scopeFixedPrefix(a);
  const preB = scopeFixedPrefix(b);

  if (!wildA && !wildB) {
    return segmentPrefix(a, b) || segmentPrefix(b, a);
  }
  if (wildA && wildB) {
    return segmentPrefix(preA, preB) || segmentPrefix(preB, preA);
  }
  if (wildA) {
    return segmentPrefix(preA, b);
  }
  return segmentPrefix(preB, a);
}

/**
 * Shared-soft mutex check: returns true when two tasks cannot run concurrently
 * (either degrades to a full-repo lock, or any pair of inScope entries overlap).
 */
export function scopesConflictForSharedSoft(
  scopeA: readonly string[],
  scopeB: readonly string[],
): boolean {
  if (isFullRepoScope(scopeA) || isFullRepoScope(scopeB)) return true;
  for (const a of scopeA) {
    for (const b of scopeB) {
      if (scopesOverlap(a, b)) return true;
    }
  }
  return false;
}

function findCyclePath(
  tasks: Record<string, TaskContract>,
  candidates: Set<string>,
): string[] {
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];

  const sortedCandidates = [...candidates].sort();
  const dfs = (id: string): string[] | null => {
    state.set(id, 1);
    stack.push(id);
    const task = tasks[id];
    const deps = task ? [...task.after].sort() : [];
    for (const dep of deps) {
      if (!candidates.has(dep)) continue;
      const s = state.get(dep) ?? 0;
      if (s === 1) {
        const start = stack.indexOf(dep);
        return [...stack.slice(start), dep];
      }
      if (s === 0) {
        const found = dfs(dep);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };

  for (const id of sortedCandidates) {
    if ((state.get(id) ?? 0) === 0) {
      const cycle = dfs(id);
      if (cycle) return cycle;
    }
  }
  return sortedCandidates;
}

export function validateAcyclic(
  tasks: Record<string, TaskContract>,
): KernelResult<string[]> {
  const ids = Object.keys(tasks).sort();
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const id of ids) {
    inDegree.set(id, 0);
    dependents.set(id, []);
  }

  for (const id of ids) {
    const task = tasks[id];
    if (!task) continue;
    const seen = new Set<string>();
    for (const dep of task.after) {
      if (!Object.prototype.hasOwnProperty.call(tasks, dep) || seen.has(dep)) {
        continue;
      }
      seen.add(dep);
      inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
      const list = dependents.get(dep);
      if (list) list.push(id);
    }
  }

  const queue: string[] = [];
  for (const id of ids) {
    if ((inDegree.get(id) ?? 0) === 0) {
      queue.push(id);
    }
  }

  const ordered: string[] = [];
  while (queue.length > 0) {
    queue.sort();
    const current = queue.shift()!;
    ordered.push(current);
    const nextList = dependents.get(current) ?? [];
    for (const nextId of nextList) {
      const updated = (inDegree.get(nextId) ?? 0) - 1;
      inDegree.set(nextId, updated);
      if (updated === 0) {
        queue.push(nextId);
      }
    }
  }

  if (ordered.length !== ids.length) {
    const remaining = ids.filter((id) => (inDegree.get(id) ?? 0) > 0);
    const cycle = findCyclePath(tasks, new Set(remaining));
    return err(
      "ERR_DAG_CYCLE",
      `Cycle detected in task DAG: ${cycle.join(" -> ")}`,
      { cycle, remaining },
    );
  }

  return ok(ordered);
}

export function computeReadyTaskIds(state: RunState): string[] {
  const ready: string[] = [];
  for (const [id, task] of Object.entries(state.tasks)) {
    if (task.status !== "todo") continue;
    const allDepsDone = task.after.every((depId) => {
      const dep = state.tasks[depId];
      return dep !== undefined && dep.status === "done";
    });
    if (allDepsDone) {
      ready.push(id);
    }
  }
  ready.sort();
  return ready;
}

function buildAncestorMap(
  tasks: Record<string, TaskContract>,
): Map<string, Set<string>> {
  const memo = new Map<string, Set<string>>();
  const visit = (id: string, visiting: Set<string>): Set<string> => {
    const cached = memo.get(id);
    if (cached) return cached;
    const result = new Set<string>();
    if (visiting.has(id)) return result;
    visiting.add(id);
    const task = tasks[id];
    if (task) {
      for (const dep of task.after) {
        if (!Object.prototype.hasOwnProperty.call(tasks, dep)) continue;
        result.add(dep);
        for (const anc of visit(dep, visiting)) {
          result.add(anc);
        }
      }
    }
    visiting.delete(id);
    memo.set(id, result);
    return result;
  };
  for (const id of Object.keys(tasks)) {
    visit(id, new Set());
  }
  return memo;
}

function resolveIsolationForMode(
  mode: RunState["mode"],
  input: NewTaskInput,
  hostIsRemote: boolean,
  templateIsolation?: TaskIsolation,
): { isolation: TaskIsolation; clampedFromWorktree: boolean } {
  const policy = MODE_POLICY_TABLE[mode];
  if (mode === "delegation" && !hostIsRemote) {
    // L1 enforces read-only for read tasks and shared-soft for write/other tasks.
    if (isReadOnlyTaskKind(input.kind)) {
      return { isolation: "read-only", clampedFromWorktree: false };
    }
    const clampedFromWorktree =
      input.isolation === undefined && templateIsolation === "worktree";
    return { isolation: "shared-soft", clampedFromWorktree };
  }
  if (input.isolation !== undefined) {
    if (input.isolation === "worktree" && !policy.allowWorktree) {
      return { isolation: "shared-soft", clampedFromWorktree: true };
    }
    return { isolation: input.isolation, clampedFromWorktree: false };
  }
  const resolved = resolveDefaultIsolation(
    mode,
    input.kind,
    undefined,
    hostIsRemote,
    undefined,
    templateIsolation,
  );
  const clampedFromWorktree =
    templateIsolation === "worktree" &&
    !policy.allowWorktree &&
    !hostIsRemote &&
    !isReadOnlyTaskKind(input.kind) &&
    resolved === "shared-soft";
  return { isolation: resolved, clampedFromWorktree };
}

export interface AddTasksToRunContext {
  /** Select isolation using the host policy (for example remote-git / remote-env). */
  hostIsRemote?: boolean;
  /**
   * Optional role-template default isolation (single value or map keyed by role/task id).
   * Unlike explicit `input.isolation === "worktree"`, template defaults are silently
   * clamped to `"shared-soft"` (with a non-blocking warning) when `!policy.allowWorktree`.
   */
  templateDefaultIsolation?: TaskIsolation | Readonly<Record<string, TaskIsolation>>;
  /** Reject unsplit L tasks and parallel inScope overlaps instead of warning. */
  strict?: boolean;
  /** Explicitly allow L tasks to remain unsplit even under strict policy. */
  allowUnsplit?: boolean;
}

function allocateTaskId(existing: Record<string, TaskContract>): string {
  let maxNum = 0;
  for (const id of Object.keys(existing)) {
    const m = /^T(\d+)$/.exec(id);
    if (m && m[1]) {
      const n = Number.parseInt(m[1], 10);
      if (n > maxNum) maxNum = n;
    }
  }
  return `T${maxNum + 1}`;
}

function allocateUniqueId(
  base: string,
  tasks: Record<string, TaskContract>,
): string {
  if (!Object.prototype.hasOwnProperty.call(tasks, base)) return base;
  let suffix = 2;
  while (Object.prototype.hasOwnProperty.call(tasks, `${base}-${suffix}`)) {
    suffix += 1;
  }
  return `${base}-${suffix}`;
}

const WRITE_REVIEWED_KINDS: ReadonlySet<TaskContract["kind"]> = new Set([
  "implementation",
  "repair",
  "integration",
  "skeleton",
]);

function isEngineerRole(role: string): boolean {
  return role === "engineer" || role.startsWith("engineer-");
}

function isPhase2BusinessEngineerTask(task: TaskContract): boolean {
  return (
    task.testAuthor !== true &&
    task.kind === "implementation" &&
    isEngineerRole(task.role)
  );
}

/**
 * Validates the L3 phase-2 integration smoke-command contract for a business
 * engineer task assigned to `targetRole`. Shared by task add and reassign paths
 * so both enforce identical rules: only contract-mode non-exempt implementation
 * tasks held by engineer-* roles require at least one non-empty
 * `integrationSmokeCommands` entry.
 */
export function validateL3Phase2SmokeCommandsForRole(
  state: RunState,
  task: Pick<TaskContract, "id" | "kind" | "testAuthor">,
  targetRole: string,
): KernelResult<void> {
  if (
    state.mode !== "contract" ||
    state.testAuthorExempt ||
    task.kind !== "implementation" ||
    task.testAuthor === true ||
    !isEngineerRole(targetRole)
  ) {
    return ok(undefined);
  }
  if (
    !state.integrationSmokeCommands.some(
      (command) => command.trim().length > 0,
    )
  ) {
    return err(
      "ERR_CONTRACT_VIOLATION",
      `L3 phase-2 business-engineer task "${task.id}" (role "${targetRole}") requires non-empty integrationSmokeCommands unless testAuthorExempt is enabled; set them via orch_run(action="set_integration_smoke_commands", runId, integrationSmokeCommands[...]) or enable testAuthorExempt`,
      { taskId: task.id, role: targetRole },
    );
  }
  return ok(undefined);
}

function isIndependentTestAuthorInput(task: TaskContract): boolean {
  return task.testAuthor === true && task.kind === "implementation";
}

function resolveRepairRole(
  state: RunState,
  reviewedTask: TaskContract,
): KernelResult<string> {
  const preferredRole = reviewedTask.authorRole ?? reviewedTask.role;
  const preferredMember = state.members[preferredRole];
  if (!preferredMember || preferredMember.state !== "retired") {
    return ok(preferredRole);
  }

  const alternateRole =
    reviewedTask.role !== preferredRole ? reviewedTask.role : null;
  const alternateMember = alternateRole
    ? state.members[alternateRole]
    : undefined;
  if (alternateRole && alternateMember && alternateMember.state !== "retired") {
    return ok(alternateRole);
  }

  const preferredFamily = resolveRoleFamily(preferredRole, state.teamTopology);
  const candidates = Object.values(state.members)
    .filter(
      (member) =>
        resolveRoleFamily(member.role, state.teamTopology) === preferredFamily &&
        member.state !== "retired" &&
        member.role !== preferredRole &&
        member.role !== alternateRole,
    )
    .sort((a, b) => {
      const idleA = a.state === "idle" ? 0 : 1;
      const idleB = b.state === "idle" ? 0 : 1;
      if (idleA !== idleB) return idleA - idleB;
      return a.role.localeCompare(b.role);
    });
  const fallback = candidates[0];
  if (fallback) return ok(fallback.role);

  return err(
    "ERR_INVALID_STATE",
    `Author role "${preferredRole}" is retired and no available role remains in family "${preferredFamily}" to spawn repair for "${reviewedTask.id}"`,
    {
      reviewedTaskId: reviewedTask.id,
      role: preferredRole,
      roleFamily: preferredFamily,
    },
  );
}

function unlockPendingDependents(
  tasks: Record<string, TaskContract>,
  now: number,
): Record<string, TaskContract> {
  let nextTasks: Record<string, TaskContract> | null = null;
  for (const [id, task] of Object.entries(tasks)) {
    if (task.status !== "pending") continue;
    const allDepsDone = task.after.every((depId) => {
      const dep = tasks[depId];
      return dep !== undefined && dep.status === "done";
    });
    if (allDepsDone) {
      if (!nextTasks) nextTasks = { ...tasks };
      nextTasks[id] = { ...task, status: "todo", updatedAt: now };
    }
  }
  return nextTasks ?? tasks;
}

export const TASK_TITLE_MAX_LENGTH = 72;
export const TASK_TITLE_EXTRACT_MAX_LENGTH = 60;

/**
 * Guardrail against Captains stuffing long prompts or multi-line instructions
 * into `title`: when `title` exceeds 72 characters or contains a newline,
 * extract the first sentence / up to 60 characters as a concise short title
 * and preserve/prepend the full original text inside `objective`.
 */
export function normalizeTaskTitleAndObjective(
  rawTitle: string,
  rawObjective: string,
): { title: string; objective: string } {
  const trimmedTitle = rawTitle.trim();
  const hasNewline = /[\r\n]/.test(rawTitle);
  if (!hasNewline && trimmedTitle.length <= TASK_TITLE_MAX_LENGTH) {
    return {
      title: trimmedTitle.length > 0 ? trimmedTitle : rawTitle,
      objective: rawObjective,
    };
  }

  const firstLine =
    trimmedTitle
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? trimmedTitle;

  let shortTitle: string | null = null;
  const cjkOrBangMatch = firstLine.match(/^(.{1,60}?[。！？!?])/u);
  if (cjkOrBangMatch?.[1]) {
    shortTitle = cjkOrBangMatch[1].trim();
  } else {
    const dotMatch = firstLine.match(/^(.{1,59}?\.)(?:\s|$)/);
    if (dotMatch?.[1]) {
      shortTitle = dotMatch[1].trim();
    }
  }

  if (!shortTitle) {
    if (firstLine.length <= TASK_TITLE_EXTRACT_MAX_LENGTH) {
      shortTitle = firstLine;
    } else {
      const slice = firstLine.slice(0, TASK_TITLE_EXTRACT_MAX_LENGTH - 1);
      const lastSpace = slice.lastIndexOf(" ");
      const base =
        lastSpace >= 36 ? slice.slice(0, lastSpace).trimEnd() : slice.trimEnd();
      shortTitle = `${base}…`;
    }
  }

  const trimmedObjective = rawObjective.trim();
  const nextObjective =
    trimmedObjective.length === 0
      ? trimmedTitle
      : trimmedObjective.includes(trimmedTitle)
        ? rawObjective
        : `${trimmedTitle}\n\n${trimmedObjective}`;

  return {
    title: shortTitle,
    objective: nextObjective,
  };
}

export function addTasksToRun(
  state: RunState,
  inputs: NewTaskInput[],
  now: number,
  context?: boolean | AddTasksToRunContext,
): KernelResult<{
  state: RunState;
  addedIds: string[];
  warnings: string[];
  events: OrchEvent[];
}> {
  if (inputs.length === 0) {
    return err("ERR_CONTRACT_VIOLATION", "At least one task is required");
  }

  const policy = MODE_POLICY_TABLE[state.mode];
  const existingActiveCount = Object.values(state.tasks).filter(
    (t) => !isTerminalStatus(t.status),
  ).length;

  // L0 (none) forbids orchestration tasks entirely.
  if (state.mode === "none") {
    return err(
      "ERR_TIER_LIMIT",
      `L0 (none) does not allow orchestration tasks`,
      {
        mode: state.mode,
        tier: policy.tier,
        limit: 0,
        requested: inputs.length,
      },
    );
  }

  // Enforce active non-terminal task cap (L1: <= 4).
  if (
    policy.maxActiveTasks !== null &&
    existingActiveCount + inputs.length > policy.maxActiveTasks
  ) {
    return err(
      "ERR_TIER_LIMIT",
      `${policy.tier} (${state.mode}) allows at most ${policy.maxActiveTasks} active non-terminal tasks (currently ${existingActiveCount}, adding ${inputs.length}); finish or cancel active work first`,
      {
        mode: state.mode,
        tier: policy.tier,
        activeTasks: existingActiveCount,
        requested: inputs.length,
        limit: policy.maxActiveTasks,
      },
    );
  }

  const nextTasks: Record<string, TaskContract> = { ...state.tasks };
  const addedIds: string[] = [];
  const warnings: string[] = [];
  const normalizedContext =
    typeof context === "boolean" ? { hostIsRemote: context } : (context ?? {});
  const hostIsRemote = normalizedContext.hostIsRemote === true;
  const rejectUnsplitL =
    normalizedContext.allowUnsplit === false ||
    (normalizedContext.strict === true && normalizedContext.allowUnsplit !== true);

  for (const input of inputs) {
    if (input.kind === "review" && input.reviewScope === "run" && state.mode !== "team") {
      return err(
        "ERR_CONTRACT_VIOLATION",
        `Review scope "run" requires mode="team" (L2 runBase + primary workspace), got mode="${state.mode}"`,
        {
          taskId: input.id ?? null,
          reviewScope: "run",
          mode: state.mode,
          expectedMode: "team",
        },
      );
    }
    if (
      input.kind === "review" &&
      input.reviewScope === "delivery" &&
      state.mode !== "contract"
    ) {
      return err(
        "ERR_CONTRACT_VIOLATION",
        `Review scope "delivery" requires mode="contract" (L3 integrationHead), got mode="${state.mode}"`,
        {
          taskId: input.id ?? null,
          reviewScope: "delivery",
          mode: state.mode,
          expectedMode: "contract",
        },
      );
    }

    if (!isRoleEnabledForRun(state, input.role)) {
      return err(
        "ERR_PERMISSION_DENIED",
        `Role "${input.role}" is outside the enabled role-family mask for run "${state.runId}"`,
        {
          taskId: input.id ?? null,
          role: input.role,
          roleFamily: resolveRoleFamily(input.role, state.teamTopology),
          enabledRoles: [...state.enabledRoles],
        },
      );
    }

    if (state.mode === "delegation") {
      if (input.kind === "review") {
        return err(
          "ERR_TIER_LIMIT",
          `L1 (delegation) does not allow independent review tasks ("${input.title}")`,
          {
            mode: state.mode,
            tier: policy.tier,
            taskId: input.id ?? null,
            kind: input.kind,
          },
        );
      }
      if (input.grade !== "light") {
        return err(
          "ERR_TIER_LIMIT",
          `L1 (delegation) only allows grade='light' tasks ("${input.title}" has grade='${input.grade}')`,
          {
            mode: state.mode,
            tier: policy.tier,
            taskId: input.id ?? null,
            grade: input.grade,
          },
        );
      }
    }

    if (
      state.mode !== "team" &&
      !policy.allowWorktree &&
      input.isolation === "worktree"
    ) {
      return err(
        "ERR_TIER_LIMIT",
        `${policy.tier} (${state.mode}) forbids worktree isolation for task "${input.title}"; use "shared-soft"`,
        {
          mode: state.mode,
          tier: policy.tier,
          taskId: input.id ?? null,
          isolation: input.isolation,
        },
      );
    }

    const templateDefault = normalizedContext.templateDefaultIsolation;
    const templateIsolation =
      typeof templateDefault === "string"
        ? templateDefault
        : templateDefault?.[input.role] ??
          (input.id ? templateDefault?.[input.id] : undefined);

    const { isolation: resolvedIsolation, clampedFromWorktree } =
      resolveIsolationForMode(
        state.mode,
        input,
        hostIsRemote,
        templateIsolation,
      );
    if (clampedFromWorktree) {
      warnings.push(
        `Clamped role template isolation from "worktree" to "shared-soft" for task "${input.title}" under ${policy.tier} (${state.mode})`,
      );
    }

    if (state.mode === "contract" && isPhase2WriteKind(input.kind)) {
      if (input.grade !== "contract") {
        return err(
          "ERR_TIER_LIMIT",
          `L3 (contract) requires phase-2 write task "${input.title}" to have grade='contract' (got '${input.grade}')`,
          {
            mode: state.mode,
            tier: policy.tier,
            taskId: input.id ?? null,
            kind: input.kind,
            grade: input.grade,
          },
        );
      }
      if (!policy.allowedWriteIsolations.includes(resolvedIsolation)) {
        return err(
          "ERR_TIER_LIMIT",
          `L3 (contract) forbids isolation '${resolvedIsolation}' for write task "${input.title}"; use one of [${policy.allowedWriteIsolations.join(", ")}]`,
          {
            mode: state.mode,
            tier: policy.tier,
            taskId: input.id ?? null,
            kind: input.kind,
            isolation: resolvedIsolation,
            allowedWriteIsolations: [...policy.allowedWriteIsolations],
          },
        );
      }
      if (!input.inScope.some((entry) => entry.trim().length > 0)) {
        return err(
          "ERR_CONTRACT_VIOLATION",
          `Contract write task "${input.title}" requires a non-empty inScope`,
          { taskId: input.id ?? null },
        );
      }
    }
    if (
      input.difficulty === "X" &&
      (!input.whyNotSplittable || input.whyNotSplittable.trim().length === 0)
    ) {
      return err(
        "ERR_CONTRACT_VIOLATION",
        `Task "${input.title}" has difficulty 'X' and requires a non-empty whyNotSplittable justification`,
      );
    }
    if (input.difficulty === "L") {
      if (rejectUnsplitL) {
        return err(
          "ERR_CONTRACT_VIOLATION",
          `Task "${input.title}" is marked difficulty 'L' — pre-split into S/M slices`,
          { taskId: input.id ?? null },
        );
      }
      warnings.push(
        `Task "${input.title}" is marked difficulty 'L' — consider pre-splitting into S/M slices`,
      );
    }

    const id = input.id ? input.id.trim() : allocateTaskId(nextTasks);
    if (id.length === 0) {
      return err("ERR_CONTRACT_VIOLATION", "Task id must be non-empty");
    }
    if (Object.prototype.hasOwnProperty.call(nextTasks, id)) {
      return err("ERR_CONTRACT_VIOLATION", `Duplicate task id: ${id}`, { taskId: id });
    }

    let normalizedRootTaskId: string | undefined;
    if (input.rootTaskId !== undefined) {
      const trimmedRoot = input.rootTaskId.trim();
      if (trimmedRoot.length === 0) {
        return err(
          "ERR_CONTRACT_VIOLATION",
          `Task "${input.title}" rootTaskId must be non-empty when provided`,
        );
      }
      normalizedRootTaskId = trimmedRoot;
    }

    const normalizedText = normalizeTaskTitleAndObjective(
      input.title,
      input.objective,
    );
    const dedupedAfter = [...new Set(input.after)];
    const normalizedSkills =
      input.skills !== undefined ? normalizeSkillIds(input.skills) : undefined;
    const contract: TaskContract = {
      id,
      grade: input.grade,
      kind: input.kind,
      title: normalizedText.title,
      objective: normalizedText.objective,
      role: input.role,
      after: dedupedAfter,
      difficulty: input.difficulty,
      whyNotSplittable: input.whyNotSplittable,
      inScope: [...input.inScope],
      outOfScope: [...input.outOfScope],
      acceptance: [...input.acceptance],
      ...(normalizedSkills !== undefined ? { skills: normalizedSkills } : {}),
      verifyCommands: [...input.verifyCommands],
      isolation: resolvedIsolation,
      reviewedTaskId: input.reviewedTaskId,
      reviewQuorum: resolveEffectiveReviewQuorum(
        state.mode,
        {
          kind: input.kind,
          difficulty: input.difficulty,
          reviewQuorum: input.reviewQuorum,
          riskGate: input.riskGate,
          testAuthor: input.testAuthor,
        },
        state.runOverlay,
        state.reviewPolicy,
      ),
      reviewScope: input.reviewScope ?? "task",
      reviewTargetHead: input.reviewTargetHead ?? null,
      testAuthor: input.testAuthor ?? false,
      mergeAfter: [...(input.mergeAfter ?? [])],
      riskGate: input.riskGate ?? false,
      ...(normalizedRootTaskId !== undefined
        ? { rootTaskId: normalizedRootTaskId }
        : {}),
      maxRepairRounds: input.maxRepairRounds,
      repairRound: 0,
      contractRevision: 1,
      status: "pending",
      planApprovalRequired: input.planApprovalRequired,
      plan: null,
      activeAttemptId: null,
      leaseEpoch: 0,
      authorAgentRef: null,
      authorRole: null,
      evidence: null,
      verdict: null,
      summary: "",
      failureStreak: 0,
      verifyFailCount: 0,
      debuggerVerifyAttempts: 0,
      verificationFailures: [],
      preDebuggerRef: null,
      createdAt: now,
      updatedAt: now,
    };

    nextTasks[id] = contract;
    addedIds.push(id);
  }

  for (const id of addedIds) {
    const task = nextTasks[id]!;
    for (const depId of task.after) {
      if (!Object.prototype.hasOwnProperty.call(nextTasks, depId)) {
        return err(
          "ERR_NOT_FOUND",
          `Task "${id}" depends on unknown task "${depId}"`,
          { taskId: id, missingDependency: depId },
        );
      }
    }
    if (
      task.reviewedTaskId &&
      !Object.prototype.hasOwnProperty.call(nextTasks, task.reviewedTaskId)
    ) {
      return err(
        "ERR_NOT_FOUND",
        `Review task "${id}" references unknown reviewedTaskId "${task.reviewedTaskId}"`,
        { taskId: id, missingReviewedTaskId: task.reviewedTaskId },
      );
    }
    if (task.kind === "review" && task.reviewedTaskId) {
      const target = nextTasks[task.reviewedTaskId];
      if (target && task.repairRound !== target.repairRound) {
        nextTasks[id] = { ...task, repairRound: target.repairRound };
      }
    }
  }

  const cycleCheck = validateAcyclic(nextTasks);
  if (!cycleCheck.ok) {
    return cycleCheck;
  }

  // Promote newly added tasks whose dependencies are already done to "todo".
  for (const id of addedIds) {
    const task = nextTasks[id]!;
    const ready = task.after.every((depId) => nextTasks[depId]?.status === "done");
    if (ready) {
      nextTasks[id] = { ...task, status: "todo" };
    }
  }

  // Detect parallel inScope overlaps and enforce L1/L2 concurrent writer policies.
  const overlapErrors: string[] = [];
  const ancestors = buildAncestorMap(nextTasks);
  const areConcurrent = (idA: string, idB: string): boolean => {
    const aDependsOnB = ancestors.get(idA)?.has(idB) ?? false;
    const bDependsOnA = ancestors.get(idB)?.has(idA) ?? false;
    return !aDependsOnB && !bDependsOnA;
  };
  const allIds = Object.keys(nextTasks).sort();
  const addedSet = new Set(addedIds);

  if (state.mode === "contract") {
    const newBusinessIds = addedIds.filter((id) =>
      isPhase2BusinessEngineerTask(nextTasks[id]!),
    );
    const newTestAuthorIds = addedIds.filter(
      (id) => isIndependentTestAuthorInput(nextTasks[id]!),
    );
    const allBusinessTasks = allIds
      .map((id) => nextTasks[id]!)
      .filter(isPhase2BusinessEngineerTask);
    const allBusinessRoles = new Set(allBusinessTasks.map((task) => task.role));
    const usedRoles = new Set([
      ...Object.values(nextTasks).map((task) => task.role),
      ...Object.keys(state.members),
    ]);

    // Test authors must use distinct engineer instances. Auto-rename only the
    // test-author side so an ordinary engineer role is never silently moved.
    for (const id of newTestAuthorIds) {
      let task = nextTasks[id]!;
      if (!isEngineerRole(task.role)) {
        return err(
          "ERR_CONTRACT_VIOLATION",
          `Test-author task "${id}" must use role "engineer" or "engineer-*" (got "${task.role}")`,
          { taskId: id, role: task.role },
        );
      }
      if (allBusinessRoles.has(task.role)) {
        let suffix = 1;
        let candidate = `engineer-test-${suffix}`;
        while (allBusinessRoles.has(candidate) || usedRoles.has(candidate)) {
          suffix += 1;
          candidate = `engineer-test-${suffix}`;
        }
        usedRoles.add(candidate);
        task = { ...task, role: candidate };
        nextTasks[id] = task;
        warnings.push(
          `Renamed test-author task "${id}" to distinct role "${candidate}" to avoid sharing a business-engineer role`,
        );
      }
      usedRoles.add(task.role);

      for (const depId of task.after) {
        if (nextTasks[depId]?.kind !== "skeleton") {
          return err(
            "ERR_CONTRACT_VIOLATION",
            `Test-author task "${id}" may depend only on skeleton tasks; dependency "${depId}" has kind "${nextTasks[depId]?.kind ?? "unknown"}"`,
            { taskId: id, dependencyId: depId },
          );
        }
      }
    }

    const phase2WaveSignature = (id: string): string =>
      [...(ancestors.get(id) ?? [])]
        .filter((ancestorId) => isPhase2WriteKind(nextTasks[ancestorId]!.kind))
        .sort()
        .join("\u0000");
    const areTestAndBusinessConcurrent = (
      testAuthorId: string,
      businessId: string,
    ): boolean =>
      areConcurrent(testAuthorId, businessId) &&
      phase2WaveSignature(testAuthorId) === phase2WaveSignature(businessId);

    // Default mergeAfter links each test author to every same-wave business
    // engineer, including business tasks already present in this run.
    const allTestAuthors = allIds
      .map((id) => nextTasks[id]!)
      .filter(
        (task) => isIndependentTestAuthorInput(task) && isEngineerRole(task.role),
      );
    for (const id of newTestAuthorIds) {
      let task = nextTasks[id]!;
      const sameWaveBusinessIds = allBusinessTasks
        .filter((business) => areTestAndBusinessConcurrent(id, business.id))
        .map((business) => business.id);
      if (task.mergeAfter.length === 0) {
        task = { ...task, mergeAfter: sameWaveBusinessIds };
        nextTasks[id] = task;
      }
      for (const targetId of task.mergeAfter) {
        const target = nextTasks[targetId];
        if (!target) {
          return err(
            "ERR_NOT_FOUND",
            `Test-author task "${id}" references unknown mergeAfter task "${targetId}"`,
            { taskId: id, missingTaskId: targetId },
          );
        }
        if (
          !isPhase2BusinessEngineerTask(target) ||
          !areTestAndBusinessConcurrent(id, targetId)
        ) {
          return err(
            "ERR_CONTRACT_VIOLATION",
            `Test-author task "${id}" mergeAfter target "${targetId}" must be a same-wave business engineer`,
            { taskId: id, targetTaskId: targetId },
          );
        }
      }

      for (const business of allBusinessTasks) {
        if (
          scopesConflictForSharedSoft(task.inScope, business.inScope) &&
          (addedSet.has(id) || addedSet.has(business.id))
        ) {
          return err(
            "ERR_CONTRACT_VIOLATION",
            `Test-author task "${id}" inScope overlaps business engineer "${business.id}"`,
            { taskId: id, businessTaskId: business.id },
          );
        }
      }
      task = { ...task, mergeAfter: [...new Set(task.mergeAfter)] };
      nextTasks[id] = task;
    }

    if (!state.testAuthorExempt && newBusinessIds.length > 0) {
      for (const businessId of newBusinessIds) {
        const business = nextTasks[businessId]!;
        const smokeValidation = validateL3Phase2SmokeCommandsForRole(
          state,
          business,
          business.role,
        );
        if (!smokeValidation.ok) {
          return err(
            smokeValidation.error.code,
            smokeValidation.error.message,
            { taskIds: newBusinessIds },
          );
        }
      }

      const existingIndependentTests = Object.values(state.tasks).filter(
        (task) =>
          isIndependentTestAuthorInput(task) &&
          task.status !== "cancelled" &&
          isEngineerRole(task.role),
      );
      for (const businessId of newBusinessIds) {
        const business = nextTasks[businessId]!;
        const globallyCovered = existingIndependentTests.some(
          (testAuthor) => testAuthor.role !== business.role,
        );
        const coveredInWave = newTestAuthorIds.some((testAuthorId) => {
          const testAuthor = nextTasks[testAuthorId]!;
          return (
            testAuthor.role !== business.role &&
            testAuthor.mergeAfter.includes(businessId) &&
            areTestAndBusinessConcurrent(testAuthorId, businessId)
          );
        });
        if (!globallyCovered && !coveredInWave) {
          return err(
            "ERR_CONTRACT_VIOLATION",
            `L3 phase-2 business engineer "${businessId}" requires an independent testAuthor in the same wave or an existing global testAuthor`,
            { taskId: businessId },
          );
        }
      }
    }

    // Validate overlap introduced by a new business task against a previously
    // admitted test author as well (the reverse pair is covered above only
    // when this batch also adds that test author).
    if (newBusinessIds.length > 0) {
      for (const testAuthor of allTestAuthors) {
        if (addedSet.has(testAuthor.id)) continue;
        for (const businessId of newBusinessIds) {
          const business = nextTasks[businessId]!;
          if (scopesConflictForSharedSoft(testAuthor.inScope, business.inScope)) {
            return err(
              "ERR_CONTRACT_VIOLATION",
              `Business engineer "${businessId}" inScope overlaps existing testAuthor "${testAuthor.id}"`,
              { taskId: businessId, testAuthorTaskId: testAuthor.id },
            );
          }
        }
      }
    }
  }

  // L1 (delegation): reject a 2nd concurrent non-terminal workspace writer task (includes skeleton).
  // L2 (team, maxConcurrentWriters = 3): concurrency and inScope mutex queuing happen at dispatch time.
  if (policy.maxConcurrentWriters === 1) {
    const activeWriteIds = allIds.filter((id) => {
      const task = nextTasks[id]!;
      return !isTerminalStatus(task.status) && isWorkspaceWriterKind(task.kind);
    });
    for (let i = 0; i < activeWriteIds.length; i += 1) {
      for (let j = i + 1; j < activeWriteIds.length; j += 1) {
        const idA = activeWriteIds[i]!;
        const idB = activeWriteIds[j]!;
        if (!addedSet.has(idA) && !addedSet.has(idB)) continue;
        if (areConcurrent(idA, idB)) {
          return err(
            "ERR_TIER_LIMIT",
            `${policy.tier} (${state.mode}) allows at most ${policy.maxConcurrentWriters} concurrent write task(s); "${idA}" and "${idB}" would run concurrently; add a dependency between them`,
            {
              mode: state.mode,
              tier: policy.tier,
              conflictingTaskIds: [idA, idB],
              limit: policy.maxConcurrentWriters,
            },
          );
        }
      }
    }
  }

  for (let i = 0; i < allIds.length; i += 1) {
    const idA = allIds[i]!;
    const taskA = nextTasks[idA]!;
    if (isTerminalStatus(taskA.status) || taskA.isolation === "read-only") continue;
    if (taskA.inScope.length === 0) continue;

    for (let j = i + 1; j < allIds.length; j += 1) {
      const idB = allIds[j]!;
      if (!addedSet.has(idA) && !addedSet.has(idB)) continue;
      const taskB = nextTasks[idB]!;
      if (isTerminalStatus(taskB.status) || taskB.isolation === "read-only") continue;
      if (taskB.inScope.length === 0) continue;

      if (!areConcurrent(idA, idB)) continue;

      outer: for (const scopeA of taskA.inScope) {
        for (const scopeB of taskB.inScope) {
          if (scopesOverlap(scopeA, scopeB)) {
            const message = `Parallel inScope overlap between ${idA} and ${idB}: "${scopeA}" <-> "${scopeB}"`;
            if (normalizedContext.strict === true) {
              overlapErrors.push(message);
            } else {
              warnings.push(message);
            }
            break outer;
          }
        }
      }
    }
  }

  if (overlapErrors.length > 0) {
    return err("ERR_CONTRACT_VIOLATION", overlapErrors.join("; "), {
      overlaps: overlapErrors,
    });
  }

  const nextSeq = state.eventSeq + 1;
  const events: OrchEvent[] = [
    {
      seq: nextSeq,
      runId: state.runId,
      at: now,
      type: "task.added",
      taskIds: addedIds,
    },
  ];

  const nextState: RunState = {
    ...state,
    tasks: nextTasks,
    eventSeq: nextSeq,
    updatedAt: now,
  };

  return ok({ state: nextState, addedIds, warnings, events });
}

export interface AmendTaskContext {
  /** Whether the repository has verify config / auto-probed commands available. */
  hasAvailableVerifyCommands?: boolean;
  /** Optional loaded/probed VerifyConfig (for docsOnlyGlobs & enforceNonEmptyInL3). */
  verifyConfig?: VerifyConfig | null;
}

export function amendTaskInRun(
  state: RunState,
  patch: TaskAmendInput,
  now: number,
  context?: AmendTaskContext,
): KernelResult<{
  state: RunState;
  task: TaskContract;
  requiresRevoke: boolean;
  events: OrchEvent[];
}> {
  const existing = state.tasks[patch.taskId];
  if (!existing) {
    return err("ERR_NOT_FOUND", `Task "${patch.taskId}" not found`, {
      taskId: patch.taskId,
    });
  }
  if (isTerminalStatus(existing.status)) {
    return err(
      "ERR_INVALID_STATE",
      `Cannot amend terminal task "${patch.taskId}" in status "${existing.status}"`,
      { taskId: patch.taskId, status: existing.status },
    );
  }

  const nextAfter = patch.after ? [...new Set(patch.after)] : existing.after;
  if (patch.after) {
    for (const depId of nextAfter) {
      if (depId === patch.taskId) {
        return err(
          "ERR_DAG_CYCLE",
          `Task "${patch.taskId}" cannot depend on itself`,
          { cycle: [patch.taskId, patch.taskId] },
        );
      }
      if (!Object.prototype.hasOwnProperty.call(state.tasks, depId)) {
        return err(
          "ERR_NOT_FOUND",
          `Task "${patch.taskId}" depends on unknown task "${depId}"`,
          { taskId: patch.taskId, missingDependency: depId },
        );
      }
    }
  }

  const contractChanged =
    patch.inScope !== undefined ||
    patch.outOfScope !== undefined ||
    patch.acceptance !== undefined ||
    patch.verifyCommands !== undefined ||
    patch.objective !== undefined ||
    patch.after !== undefined ||
    patch.role !== undefined ||
    patch.skills !== undefined;

  const updatedTask: TaskContract = {
    ...existing,
    inScope: patch.inScope ? [...patch.inScope] : existing.inScope,
    outOfScope: patch.outOfScope ? [...patch.outOfScope] : existing.outOfScope,
    acceptance: patch.acceptance ? [...patch.acceptance] : existing.acceptance,
    verifyCommands: patch.verifyCommands
      ? [...patch.verifyCommands]
      : existing.verifyCommands,
    objective: patch.objective ?? existing.objective,
    after: nextAfter,
    role: patch.role ?? existing.role,
    ...(patch.skills !== undefined ? { skills: normalizeSkillIds(patch.skills) } : {}),
    contractRevision: existing.contractRevision + 1,
    updatedAt: now,
  };

  // Recompute pending/todo status if dependencies changed and no lease is active.
  if (patch.after !== undefined && existing.activeAttemptId === null) {
    const allDepsDone = updatedTask.after.every(
      (depId) => state.tasks[depId]?.status === "done",
    );
    if (existing.status === "pending" && allDepsDone) {
      updatedTask.status = "todo";
    } else if (existing.status === "todo" && !allDepsDone) {
      updatedTask.status = "pending";
    }
  }

  const nextTasks: Record<string, TaskContract> = {
    ...state.tasks,
    [patch.taskId]: updatedTask,
  };

  if (patch.after !== undefined) {
    const cycleCheck = validateAcyclic(nextTasks);
    if (!cycleCheck.ok) {
      return cycleCheck;
    }
  }

  const policy = MODE_POLICY_TABLE[state.mode];
  if (
    state.mode === "contract" &&
    isPhase2WriteKind(updatedTask.kind) &&
    updatedTask.grade === "contract" &&
    !updatedTask.inScope.some((entry) => entry.trim().length > 0)
  ) {
    return err(
      "ERR_CONTRACT_VIOLATION",
      `Contract write task "${updatedTask.id}" requires a non-empty inScope`,
      { taskId: updatedTask.id, mode: state.mode, tier: policy.tier },
    );
  }

  if (
    state.mode === "contract" &&
    (patch.verifyCommands !== undefined ||
      (patch.inScope !== undefined &&
        !updatedTask.verifyCommands.some((c) => c.trim().length > 0)))
  ) {
    const verifyCheck = resolveTaskVerifyCommands({
      mode: state.mode,
      task: updatedTask,
      verifyCommandsProvided: true,
      verifyConfig: context?.verifyConfig,
      hasAvailableVerifyCommands: context?.hasAvailableVerifyCommands,
    });
    if (!verifyCheck.ok) {
      return err(
        verifyCheck.errorCode ?? "ERR_CONTRACT_VIOLATION",
        verifyCheck.errorMessage ??
          `Task "${updatedTask.id}" requires non-empty verifyCommands`,
        {
          taskId: updatedTask.id,
          kind: updatedTask.kind,
          mode: state.mode,
          tier: policy.tier,
        },
      );
    }
  }

  if (
    (patch.after !== undefined || isWorkspaceWriterKind(updatedTask.kind)) &&
    policy.maxConcurrentWriters === 1
  ) {
    const ancestors = buildAncestorMap(nextTasks);
    const areConcurrent = (idA: string, idB: string): boolean => {
      const aDependsOnB = ancestors.get(idA)?.has(idB) ?? false;
      const bDependsOnA = ancestors.get(idB)?.has(idA) ?? false;
      return !aDependsOnB && !bDependsOnA;
    };
    const writerIds = Object.keys(nextTasks)
      .sort()
      .filter((id) => {
        const task = nextTasks[id]!;
        return !isTerminalStatus(task.status) && isWorkspaceWriterKind(task.kind);
      });

    for (let i = 0; i < writerIds.length; i += 1) {
      for (let j = i + 1; j < writerIds.length; j += 1) {
        const idA = writerIds[i]!;
        const idB = writerIds[j]!;
        if (
          patch.after === undefined &&
          idA !== updatedTask.id &&
          idB !== updatedTask.id
        ) {
          continue;
        }
        if (areConcurrent(idA, idB)) {
          return err(
            "ERR_TIER_LIMIT",
            `${policy.tier} (${state.mode}) allows at most ${policy.maxConcurrentWriters} concurrent write task(s); amending "${updatedTask.id}" would let "${idA}" and "${idB}" run concurrently; preserve or add a dependency`,
            {
              mode: state.mode,
              tier: policy.tier,
              conflictingTaskIds: [idA, idB],
              limit: policy.maxConcurrentWriters,
            },
          );
        }
      }
    }
  }

  const activeLease = existing.activeAttemptId
    ? state.leases[existing.activeAttemptId]
    : undefined;
  const requiresRevoke =
    contractChanged &&
    existing.activeAttemptId !== null &&
    (activeLease === undefined ||
      activeLease.status === "active" ||
      activeLease.status === "waiting_dependency");

  const nextSeq = state.eventSeq + 1;
  const events: OrchEvent[] = [
    {
      seq: nextSeq,
      runId: state.runId,
      at: now,
      type: "task.amended",
      taskId: updatedTask.id,
      contractRevision: updatedTask.contractRevision,
    },
  ];

  const nextState: RunState = {
    ...state,
    tasks: nextTasks,
    eventSeq: nextSeq,
    updatedAt: now,
  };

  return ok({ state: nextState, task: updatedTask, requiresRevoke, events });
}

export const REVIEW_QUORUM_TRAILING_WINDOW_MS = 180_000;

export type ReviewQuorumStatus =
  | "single"
  | "pending"
  | "awaiting_sibling"
  | "passed"
  | "needs_revision"
  | "rejected"
  | "escalated";

export interface ApplyReviewVerdictOptions {
  /** Force finalize trailing window even if sibling review tasks are still in flight. */
  forceFinalizeTrailing?: boolean;
  /** Override trailing window duration in ms (defaults to REVIEW_QUORUM_TRAILING_WINDOW_MS). */
  trailingWindowMs?: number;
}

export interface TrailingQuorumTimeoutCandidate {
  reviewedTaskId: string;
  triggerReviewTaskId: string;
  inFlightSiblingIds: string[];
  earliestNeedsRevisionAt: number;
  deadlineAt: number;
}

const IN_FLIGHT_REVIEW_STATUSES: ReadonlySet<TaskContract["status"]> = new Set([
  "pending",
  "todo",
  "doing",
  "waiting_dependency",
]);

const FINDING_SEVERITY_RANK: Readonly<Record<ReviewFinding["severity"], number>> = {
  blocker: 0,
  high: 1,
  medium: 2,
  low: 3,
};

function deduplicateReviewFindings(
  findings: readonly ReviewFinding[],
): ReviewFinding[] {
  const byKey = new Map<string, ReviewFinding>();
  const order: string[] = [];

  for (const finding of findings) {
    const fileKey = (finding.file ?? "").trim().toLowerCase();
    const lineKey = finding.line !== undefined ? String(finding.line) : "";
    const probKey = finding.problem.trim().toLowerCase().replace(/\s+/g, " ");
    const key =
      fileKey.length > 0
        ? `loc:${fileKey}:${lineKey}:${probKey}`
        : `id:${finding.id.trim().toLowerCase()}:${probKey}`;

    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, finding);
      order.push(key);
    } else if (
      FINDING_SEVERITY_RANK[finding.severity] <
      FINDING_SEVERITY_RANK[existing.severity]
    ) {
      byKey.set(key, finding);
    }
  }

  return order
    .map((key) => byKey.get(key)!)
    .sort(
      (a, b) =>
        FINDING_SEVERITY_RANK[a.severity] - FINDING_SEVERITY_RANK[b.severity],
    );
}

function hasSpawnedRepairForReviewedTask(
  tasks: Record<string, TaskContract>,
  reviewedTaskId: string,
): boolean {
  const allReviewIds = new Set(
    Object.values(tasks)
      .filter((t) => t.kind === "review" && t.reviewedTaskId === reviewedTaskId)
      .map((t) => t.id),
  );
  if (allReviewIds.size === 0) return false;
  return Object.values(tasks).some(
    (t) => t.kind === "repair" && t.after.some((depId) => allReviewIds.has(depId)),
  );
}

function resolveRereviewRoles(params: {
  effectiveQuorum: 1 | 2;
  primaryReviewerRole: string;
  repairRole: string;
  roundReviews: readonly TaskContract[];
  siblingReviews: readonly TaskContract[];
  state: RunState;
  reviewedTask: TaskContract;
}): string[] {
  const {
    effectiveQuorum,
    primaryReviewerRole,
    repairRole,
    roundReviews,
    siblingReviews,
    state,
    reviewedTask,
  } = params;
  const isDistinctFromAuthor = (role: string): boolean =>
    role !== reviewedTask.role &&
    role !== repairRole &&
    (reviewedTask.authorRole === null || role !== reviewedTask.authorRole);
  const isActiveRole = (role: string): boolean =>
    state.members[role]?.state !== "retired";

  const roles: string[] = [];
  if (
    isActiveRole(primaryReviewerRole) &&
    isDistinctFromAuthor(primaryReviewerRole)
  ) {
    roles.push(primaryReviewerRole);
  }

  if (roles.length >= effectiveQuorum) {
    return roles.slice(0, effectiveQuorum);
  }

  const completedRoles = roundReviews
    .map((r) => r.verdict?.reviewerRole)
    .filter((r): r is string => Boolean(r))
    .sort();
  for (const role of completedRoles) {
    if (roles.length >= effectiveQuorum) break;
    if (!roles.includes(role) && isActiveRole(role) && isDistinctFromAuthor(role)) {
      roles.push(role);
    }
  }

  const siblingRoles = siblingReviews.map((r) => r.role).sort();
  for (const role of siblingRoles) {
    if (roles.length >= effectiveQuorum) break;
    if (!roles.includes(role) && isActiveRole(role) && isDistinctFromAuthor(role)) {
      roles.push(role);
    }
  }

  if (roles.length < effectiveQuorum) {
    const memberCandidates = Object.values(state.members)
      .filter(
        (m) =>
          m.state !== "retired" &&
          !roles.includes(m.role) &&
          isDistinctFromAuthor(m.role),
      )
      .sort((a, b) => {
        const isReviewA =
          resolveTeamRole(state.teamTopology, a.role)?.permissions === "read-only"
            ? 0
            : 1;
        const isReviewB =
          resolveTeamRole(state.teamTopology, b.role)?.permissions === "read-only"
            ? 0
            : 1;
        const revA = isReviewA;
        const revB = isReviewB;
        if (revA !== revB) return revA - revB;
        const idleA = a.state === "idle" ? 0 : 1;
        const idleB = b.state === "idle" ? 0 : 1;
        if (idleA !== idleB) return idleA - idleB;
        return a.role.localeCompare(b.role);
      });
    for (const candidate of memberCandidates) {
      if (roles.length >= effectiveQuorum) break;
      roles.push(candidate.role);
    }
  }

  // Flat roles: dual quorum draws from allowedRoles enabled in this run
  // (e.g. reviewer, specialist, tech-lead) or multi-instance siblings.
  // Singleton role ids must never be fabricated as `id-2`.
  // Use `resolveRunVisibleRoles` so bounded/explicit `enabledRoles` masks
  // preserve opted-in optional roles (e.g. `specialist` with `enabledInModes: []`),
  // while legacy pre-v1.5 unbounded snapshots retain `enabledInModes` fallback.
  const allowedReviewSet = new Set(resolveAllowedReviewRoles(state, "task"));
  const visibleReviewTopologyRoles = state.teamTopology
    ? resolveRunVisibleRoles(state, state.teamTopology)
    : [];
  const reviewRoleCandidates = visibleReviewTopologyRoles
    .filter(
      (entry) =>
        (allowedReviewSet.has(entry.id) ||
          isRoleAllowedForReview(state, entry.id, "task")) &&
        !roles.includes(entry.id) &&
        isDistinctFromAuthor(entry.id) &&
        isRoleEnabledForRun(state, entry.id),
    )
    .map((entry) => entry.id)
    .sort((a, b) => a.localeCompare(b));
  for (const candidate of reviewRoleCandidates) {
    if (roles.length >= effectiveQuorum) break;
    if (state.members[candidate]?.state === "retired") continue;
    roles.push(candidate);
  }
  const primaryRole = resolveTeamRole(state.teamTopology, primaryReviewerRole);
  if (primaryRole && primaryRole.maxConcurrency > 1) {
    let fallbackIdx = 2;
    while (roles.length < effectiveQuorum && fallbackIdx <= primaryRole.maxConcurrency) {
      const candidate = `${primaryRole.id}-${fallbackIdx}`;
      if (
        !roles.includes(candidate) &&
        isActiveRole(candidate) &&
        isDistinctFromAuthor(candidate)
      ) {
        roles.push(candidate);
      }
      fallbackIdx += 1;
    }
  }

  return roles.slice(0, effectiveQuorum);
}

/**
 * Pure detector for dual-review quorum rounds where at least one seat has
 * already submitted `needs_revision` and sibling review seat(s) are either
 * still in-flight past the 180s trailing window OR have already terminated
 * (cancelled/escalated/failed), leaving an orphaned `awaiting_sibling` round.
 */
export function findExpiredTrailingReviewQuorums(
  state: RunState,
  now: number,
  trailingWindowMs: number = REVIEW_QUORUM_TRAILING_WINDOW_MS,
): TrailingQuorumTimeoutCandidate[] {
  const candidates: TrailingQuorumTimeoutCandidate[] = [];
  const allTasks = Object.values(state.tasks);

  for (const reviewedTask of allTasks) {
    if (reviewedTask.status === "escalated" || reviewedTask.status === "cancelled") {
      continue;
    }
    const effectiveQuorum = resolveEffectiveReviewQuorum(
      state.mode,
      reviewedTask,
      state.runOverlay,
      state.reviewPolicy,
    );
    if (effectiveQuorum < 2) continue;

    const roundReviews = allTasks
      .filter(
        (t) =>
          t.kind === "review" &&
          t.reviewedTaskId === reviewedTask.id &&
          t.status !== "cancelled",
      )
      .sort((a, b) => a.id.localeCompare(b.id));

    const needsRevisionReviews = roundReviews.filter(
      (t) => t.status === "done" && t.verdict?.verdict === "needs_revision",
    );
    if (needsRevisionReviews.length === 0) continue;

    const hasReject = roundReviews.some(
      (t) => t.status === "done" && t.verdict?.verdict === "reject",
    );
    if (hasReject) continue;

    // Skip if a repair task depending on any review targeting this reviewedTaskId already exists.
    if (hasSpawnedRepairForReviewedTask(state.tasks, reviewedTask.id)) continue;

    const inFlightSiblings = roundReviews.filter((t) =>
      IN_FLIGHT_REVIEW_STATUSES.has(t.status),
    );

    const orderedTriggers = [...needsRevisionReviews].sort(
      (a, b) =>
        (a.verdict!.submittedAt ?? 0) - (b.verdict!.submittedAt ?? 0) ||
        a.id.localeCompare(b.id),
    );
    const earliest = orderedTriggers[0]!;
    const earliestAt = earliest.verdict!.submittedAt;

    if (inFlightSiblings.length === 0) {
      // Orphaned awaiting_sibling round: all siblings terminated (cancelled/escalated/failed).
      candidates.push({
        reviewedTaskId: reviewedTask.id,
        triggerReviewTaskId: earliest.id,
        inFlightSiblingIds: [],
        earliestNeedsRevisionAt: earliestAt,
        deadlineAt: earliestAt,
      });
      continue;
    }

    const deadlineAt = earliestAt + trailingWindowMs;
    if (now < deadlineAt) continue;

    candidates.push({
      reviewedTaskId: reviewedTask.id,
      triggerReviewTaskId: earliest.id,
      inFlightSiblingIds: inFlightSiblings.map((t) => t.id),
      earliestNeedsRevisionAt: earliestAt,
      deadlineAt,
    });
  }

  return candidates.sort((a, b) => a.reviewedTaskId.localeCompare(b.reviewedTaskId));
}

export function applyReviewVerdict(
  state: RunState,
  reviewTaskId: string,
  verdict: ReviewVerdict,
  now: number,
  options?: ApplyReviewVerdictOptions,
): KernelResult<{
  state: RunState;
  spawnedRepairId?: string;
  spawnedRereviewId?: string;
  spawnedRereviewIds?: string[];
  cancelledSiblingReviewIds?: string[];
  mergedFindings?: ReviewFinding[];
  quorumStatus?: ReviewQuorumStatus;
  effectiveQuorum?: 1 | 2;
  trailingTimeoutAt?: number;
  escalated?: boolean;
  events: OrchEvent[];
}> {
  const reviewTask = state.tasks[reviewTaskId];
  if (!reviewTask) {
    return err("ERR_NOT_FOUND", `Review task "${reviewTaskId}" not found`, {
      taskId: reviewTaskId,
    });
  }
  if (reviewTask.kind !== "review" || !reviewTask.reviewedTaskId) {
    return err(
      "ERR_CONTRACT_VIOLATION",
      `Task "${reviewTaskId}" is not a review task with reviewedTaskId`,
      { taskId: reviewTaskId, kind: reviewTask.kind },
    );
  }

  const reviewedTaskId = reviewTask.reviewedTaskId;
  const reviewedTask = state.tasks[reviewedTaskId];
  if (!reviewedTask) {
    return err(
      "ERR_NOT_FOUND",
      `Reviewed task "${reviewedTaskId}" not found`,
      { reviewTaskId, reviewedTaskId },
    );
  }

  const trailingWindowMs =
    options?.trailingWindowMs ?? REVIEW_QUORUM_TRAILING_WINDOW_MS;
  const forceFinalizeTrailing = options?.forceFinalizeTrailing === true;
  const isFinalizingExisting =
    forceFinalizeTrailing &&
    reviewTask.status === "done" &&
    reviewTask.verdict !== null;

  if (
    reviewTask.status === "cancelled" ||
    reviewTask.status === "escalated" ||
    reviewTask.status === "failed" ||
    (reviewTask.status === "done" && !isFinalizingExisting)
  ) {
    return err(
      "ERR_INVALID_STATE",
      reviewTask.status === "cancelled"
        ? `Review task "${reviewTaskId}" is cancelled`
        : `Review task "${reviewTaskId}" is already in terminal status "${reviewTask.status}"`,
      { reviewTaskId, reviewedTaskId, status: reviewTask.status },
    );
  }

  if (
    reviewedTask.status === "escalated" ||
    reviewedTask.status === "cancelled"
  ) {
    return err(
      "ERR_INVALID_STATE",
      `Reviewed task "${reviewedTaskId}" is already ${reviewedTask.status}`,
      { reviewTaskId, reviewedTaskId, status: reviewedTask.status },
    );
  }

  if (
    verdict.reviewerRole === reviewedTask.role ||
    (reviewedTask.authorRole !== null &&
      verdict.reviewerRole === reviewedTask.authorRole) ||
    (reviewedTask.authorAgentRef !== null &&
      agentRefEquals(reviewedTask.authorAgentRef, verdict.reviewerRef))
  ) {
    return err(
      "ERR_SELF_REVIEW_FORBIDDEN",
      `Reviewer "${verdict.reviewerRole}" cannot review their own task "${reviewedTaskId}"`,
      { reviewTaskId, reviewedTaskId },
    );
  }

  if (
    reviewedTask.evidence?.kind === "git-diff" &&
    reviewedTask.evidence.resultTreeHash !== verdict.verdictStartTreeHash
  ) {
    return err(
      "ERR_TREE_HASH_DRIFT",
      `Tree hash mismatch on "${reviewedTaskId}": expected ${reviewedTask.evidence.resultTreeHash}, got ${verdict.verdictStartTreeHash}`,
      {
        reviewTaskId,
        reviewedTaskId,
        expectedTreeHash: reviewedTask.evidence.resultTreeHash,
        verdictStartTreeHash: verdict.verdictStartTreeHash,
      },
    );
  }

  // A zero-quorum task may still have an explicitly created advisory review;
  // process such a verdict through the existing single-review lifecycle.
  const effectiveQuorum: 1 | 2 =
    resolveEffectiveReviewQuorum(
      state.mode,
      reviewedTask,
      state.runOverlay,
      state.reviewPolicy,
    ) === 2
      ? 2
      : 1;

  if (
    effectiveQuorum === 2 &&
    !isFinalizingExisting &&
    hasIndependentReviewPass(state, reviewedTask)
  ) {
    return err(
      "ERR_INVALID_STATE",
      `Reviewed task "${reviewedTaskId}" has already passed dual review quorum`,
      { reviewTaskId, reviewedTaskId },
    );
  }

  if (hasSpawnedRepairForReviewedTask(state.tasks, reviewedTaskId)) {
    return err(
      "ERR_INVALID_STATE",
      `Repair task has already been spawned for "${reviewedTaskId}"`,
      { reviewTaskId, reviewedTaskId },
    );
  }

  const siblingReviews = Object.values(state.tasks)
    .filter(
      (candidate) =>
        candidate.id !== reviewTaskId &&
        candidate.kind === "review" &&
        candidate.reviewedTaskId === reviewedTaskId &&
        candidate.status !== "cancelled",
    )
    .sort((a, b) => a.id.localeCompare(b.id));
  const doneSiblings = siblingReviews.filter(
    (candidate) => candidate.status === "done" && candidate.verdict !== null,
  );
  const inFlightSiblings = siblingReviews.filter((candidate) =>
    IN_FLIGHT_REVIEW_STATUSES.has(candidate.status),
  );

  if (effectiveQuorum === 2) {
    for (const sibling of doneSiblings) {
      const sv = sibling.verdict!;
      if (
        sv.reviewerRole === verdict.reviewerRole ||
        agentRefEquals(sv.reviewerRef, verdict.reviewerRef)
      ) {
        return err(
          "ERR_SELF_REVIEW_FORBIDDEN",
          `Dual review quorum for "${reviewedTaskId}" requires distinct independent reviewers (conflicts with "${sibling.id}")`,
          {
            reviewTaskId,
            reviewedTaskId,
            conflictingReviewTaskId: sibling.id,
          },
        );
      }
    }
  }

  const nextLeases = { ...state.leases };
  let nextMembers = state.members;
  if (reviewTask.activeAttemptId && nextLeases[reviewTask.activeAttemptId]) {
    const activeLease = nextLeases[reviewTask.activeAttemptId]!;
    nextLeases[reviewTask.activeAttemptId] = {
      ...activeLease,
      status: "completed",
      lastActivityAt: now,
    };
    const member = state.members[activeLease.role];
    if (member && member.activeAttemptId === activeLease.attemptId) {
      nextMembers = {
        ...nextMembers,
        [activeLease.role]: {
          ...member,
          state: member.state === "retired" ? "retired" : "idle",
          activeTaskId: null,
          activeAttemptId: null,
          lastSeenAt: now,
        },
      };
    }
  }

  const updatedReviewTask: TaskContract = {
    ...reviewTask,
    status: "done",
    activeAttemptId: null,
    verdict,
    summary: verdict.summary,
    failureStreak: 0,
    updatedAt: isFinalizingExisting ? reviewTask.updatedAt : now,
  };

  let nextTasks: Record<string, TaskContract> = {
    ...state.tasks,
    [reviewTaskId]: updatedReviewTask,
  };

  let eventSeq = state.eventSeq;
  const events: OrchEvent[] = [];
  if (!isFinalizingExisting) {
    eventSeq += 1;
    events.push({
      seq: eventSeq,
      runId: state.runId,
      at: now,
      type: "review.verdict",
      taskId: reviewTaskId,
      reviewedTaskId,
      reviewScope: reviewTask.reviewScope ?? "task",
      ...(reviewTask.reviewTargetHead
        ? { reviewTargetHead: reviewTask.reviewTargetHead }
        : {}),
      verdict: verdict.verdict,
    });
  }

  const cancelledSiblingReviewIds: string[] = [];
  const cancelSiblings = (
    targets: readonly TaskContract[],
    reason: string,
  ): void => {
    for (const sibling of targets) {
      if (sibling.activeAttemptId && nextLeases[sibling.activeAttemptId]) {
        const sibLease = nextLeases[sibling.activeAttemptId]!;
        nextLeases[sibling.activeAttemptId] = {
          ...sibLease,
          status: "revoked",
          lastActivityAt: now,
        };
        const member = nextMembers[sibLease.role];
        if (member && member.activeAttemptId === sibLease.attemptId) {
          nextMembers = {
            ...nextMembers,
            [sibLease.role]: {
              ...member,
              state: member.state === "retired" ? "retired" : "idle",
              activeTaskId: null,
              activeAttemptId: null,
              lastSeenAt: now,
            },
          };
        }
        eventSeq += 1;
        events.push({
          seq: eventSeq,
          runId: state.runId,
          at: now,
          type: "lease.revoked",
          taskId: sibling.id,
          attemptId: sibLease.attemptId,
          leaseEpoch: sibling.leaseEpoch,
          reason,
        });
        nextMembers = pruneStaleMemberDeliveries(
          { ...state, members: nextMembers },
          sibLease.role,
          sibLease.attemptId,
          now,
        ).state.members;
      }
      nextTasks[sibling.id] = {
        ...sibling,
        status: "cancelled",
        activeAttemptId: null,
        updatedAt: now,
      };
      cancelledSiblingReviewIds.push(sibling.id);
    }
  };

  const finalizeReject = (summaryText: string, quorumStatus: ReviewQuorumStatus) => {
    if (effectiveQuorum === 2 && inFlightSiblings.length > 0) {
      cancelSiblings(inFlightSiblings, `quorum_rejected_by:${reviewTaskId}`);
    }
    nextTasks[reviewedTaskId] = {
      ...reviewedTask,
      status: "escalated",
      updatedAt: now,
    };
    eventSeq += 1;
    events.push({
      seq: eventSeq,
      runId: state.runId,
      at: now,
      type: "task.escalated",
      taskId: reviewedTaskId,
      reason: `Review rejected: ${summaryText}`,
    });
    const nextState: RunState = {
      ...state,
      tasks: nextTasks,
      leases: nextLeases,
      members: nextMembers,
      eventSeq,
      updatedAt: now,
    };
    return ok({
      state: nextState,
      escalated: true,
      quorumStatus,
      effectiveQuorum,
      ...(cancelledSiblingReviewIds.length > 0
        ? { cancelledSiblingReviewIds }
        : {}),
      events,
    });
  };

  const finalizeNeedsRevision = (
    roundReviews: readonly TaskContract[],
    quorumStatus: ReviewQuorumStatus,
  ): KernelResult<{
    state: RunState;
    spawnedRepairId?: string;
    spawnedRereviewId?: string;
    spawnedRereviewIds?: string[];
    cancelledSiblingReviewIds?: string[];
    mergedFindings?: ReviewFinding[];
    quorumStatus?: ReviewQuorumStatus;
    effectiveQuorum?: 1 | 2;
    trailingTimeoutAt?: number;
    escalated?: boolean;
    events: OrchEvent[];
  }> => {
    if (
      effectiveQuorum === 2 &&
      forceFinalizeTrailing &&
      inFlightSiblings.length > 0
    ) {
      cancelSiblings(
        inFlightSiblings,
        `quorum_trailing_timeout:${reviewTaskId}`,
      );
    }

    const allFindings: ReviewFinding[] = [];
    for (const rev of roundReviews) {
      if (rev.verdict?.findings) {
        allFindings.push(...rev.verdict.findings);
      }
    }
    const mergedFindings =
      effectiveQuorum === 2
        ? deduplicateReviewFindings(allFindings)
        : allFindings;

    if (reviewedTask.repairRound >= reviewedTask.maxRepairRounds) {
      nextTasks[reviewedTaskId] = {
        ...reviewedTask,
        status: "escalated",
        updatedAt: now,
      };
      eventSeq += 1;
      events.push({
        seq: eventSeq,
        runId: state.runId,
        at: now,
        type: "task.escalated",
        taskId: reviewedTaskId,
        reason: `Max repair rounds (${reviewedTask.maxRepairRounds}) exhausted`,
      });
      const nextState: RunState = {
        ...state,
        tasks: nextTasks,
        leases: nextLeases,
        members: nextMembers,
        eventSeq,
        updatedAt: now,
      };
      return ok({
        state: nextState,
        escalated: true,
        quorumStatus: effectiveQuorum === 2 ? "escalated" : "single",
        effectiveQuorum,
        mergedFindings,
        ...(cancelledSiblingReviewIds.length > 0
          ? { cancelledSiblingReviewIds }
          : {}),
        events,
      });
    }

    const repairRole = resolveRepairRole(state, reviewedTask);
    if (!repairRole.ok) return repairRole;

    const nextRound = reviewedTask.repairRound + 1;
    const repairTaskId = allocateUniqueId(
      `${reviewedTaskId}-repair-r${nextRound}`,
      nextTasks,
    );

    const rereviewRoles = resolveRereviewRoles({
      effectiveQuorum,
      primaryReviewerRole: verdict.reviewerRole,
      repairRole: repairRole.value,
      roundReviews,
      siblingReviews,
      state,
      reviewedTask,
    });
    const spawnedRereviewIds: string[] = [];
    const reservedTasks: Record<string, TaskContract> = {
      ...nextTasks,
      [repairTaskId]: reviewedTask,
    };
    for (let i = 0; i < effectiveQuorum; i += 1) {
      const baseId =
        effectiveQuorum === 1
          ? `${reviewedTaskId}-rereview-r${nextRound}`
          : `${reviewedTaskId}-rereview-r${nextRound}-${i + 1}`;
      const rereviewId = allocateUniqueId(baseId, reservedTasks);
      spawnedRereviewIds.push(rereviewId);
      reservedTasks[rereviewId] = reviewedTask;
    }

    const completedReviewIds = [...new Set(roundReviews.map((r) => r.id))].sort();
    const roundSummaries = roundReviews
      .filter((r) => r.verdict && r.verdict.summary.trim().length > 0)
      .map((r) => `[${r.id}/${r.verdict!.reviewerRole}/${r.verdict!.verdict}] ${r.verdict!.summary}`);
    const findingsSummary =
      mergedFindings.length > 0
        ? mergedFindings
            .map(
              (f) =>
                `- [${f.severity}] ${f.id}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : ""}: ${f.problem} | Fix: ${f.requiredFix}`,
            )
            .join("\n")
        : roundSummaries.length > 0
          ? roundSummaries.join("\n")
          : verdict.summary;

    const repairObjectiveHeader =
      effectiveQuorum === 2
        ? `Address merged review findings from [${completedReviewIds.join(", ")}]${cancelledSiblingReviewIds.length > 0 ? ` (timed-out sibling cancelled: ${cancelledSiblingReviewIds.join(", ")})` : ""}:`
        : `Address review findings from ${reviewTaskId}:`;

    const repairTask: TaskContract = {
      id: repairTaskId,
      grade: reviewedTask.grade,
      kind: "repair",
      title: `Repair ${reviewedTaskId} (round ${nextRound})`,
      objective: `${repairObjectiveHeader}\n${findingsSummary}`,
      role: repairRole.value,
      after: completedReviewIds,
      difficulty: reviewedTask.difficulty,
      whyNotSplittable: reviewedTask.whyNotSplittable,
      inScope: [...reviewedTask.inScope],
      outOfScope: [...reviewedTask.outOfScope],
      acceptance: [...reviewedTask.acceptance],
      verifyCommands: [...reviewedTask.verifyCommands],
      isolation:
        reviewedTask.isolation === "read-only" &&
        WRITE_REVIEWED_KINDS.has(reviewedTask.kind)
          ? MODE_POLICY_TABLE[state.mode].defaultWriteIsolation
          : reviewedTask.isolation,
      ...(reviewedTask.reviewQuorum !== undefined
        ? { reviewQuorum: reviewedTask.reviewQuorum }
        : {}),
      reviewScope: reviewedTask.reviewScope ?? "task",
      reviewTargetHead: null,
      testAuthor: reviewedTask.testAuthor ?? false,
      mergeAfter: [...(reviewedTask.mergeAfter ?? [])],
      riskGate: reviewedTask.riskGate ?? false,
      rootTaskId: reviewedTask.rootTaskId ?? reviewedTask.id,
      maxRepairRounds: reviewedTask.maxRepairRounds,
      repairRound: nextRound,
      contractRevision: 1,
      status: "todo",
      planApprovalRequired: false,
      plan: null,
      activeAttemptId: null,
      leaseEpoch: 0,
      authorAgentRef: null,
      authorRole: null,
      evidence: null,
      verdict: null,
      summary: "",
      failureStreak: 0,
      verifyFailCount: 0,
      debuggerVerifyAttempts: 0,
      verificationFailures: [],
      preDebuggerRef: null,
      createdAt: now,
      updatedAt: now,
    };

    nextTasks[reviewedTaskId] = {
      ...reviewedTask,
      repairRound: nextRound,
      updatedAt: now,
    };
    nextTasks[repairTaskId] = repairTask;

    for (let i = 0; i < spawnedRereviewIds.length; i += 1) {
      const rereviewId = spawnedRereviewIds[i]!;
      const rereviewRole = rereviewRoles[i]!;
      const rereviewTask: TaskContract = {
        id: rereviewId,
        grade: reviewTask.grade,
        kind: "review",
        title:
          effectiveQuorum === 1
            ? `Re-review ${reviewedTaskId} (round ${nextRound})`
            : `Re-review ${reviewedTaskId} (round ${nextRound}, seat ${i + 1}/${effectiveQuorum})`,
        objective: `Re-verify ${reviewedTaskId} after repair task ${repairTaskId} addresses round ${nextRound} findings.`,
        role: rereviewRole,
        after: [repairTaskId],
        inScope: [],
        outOfScope: [],
        acceptance: [...reviewTask.acceptance],
        verifyCommands: [],
        isolation: reviewTask.isolation,
        reviewedTaskId: repairTaskId,
        reviewScope: reviewTask.reviewScope ?? "task",
        reviewTargetHead: reviewTask.reviewTargetHead ?? null,
        testAuthor: false,
        mergeAfter: [],
        riskGate: false,
        maxRepairRounds: reviewedTask.maxRepairRounds,
        repairRound: nextRound,
        contractRevision: 1,
        status: "pending",
        planApprovalRequired: false,
        plan: null,
        activeAttemptId: null,
        leaseEpoch: 0,
        authorAgentRef: null,
        authorRole: null,
        evidence: null,
        verdict: null,
        summary: "",
        failureStreak: 0,
        verifyFailCount: 0,
        debuggerVerifyAttempts: 0,
        verificationFailures: [],
        preDebuggerRef: null,
        createdAt: now,
        updatedAt: now,
      };
      nextTasks[rereviewId] = rereviewTask;
    }

    // Atomically rewire downstream todo/pending tasks that depended on any review
    // task targeting this reviewedTaskId (including previously cancelled, escalated,
    // or failed siblings) -> all spawned rereview tasks.
    const allTargetingReviewIds = Object.values(nextTasks)
      .filter((t) => t.kind === "review" && t.reviewedTaskId === reviewedTaskId)
      .map((t) => t.id);
    const roundReviewIdSet = new Set([
      ...allTargetingReviewIds,
      ...completedReviewIds,
      ...cancelledSiblingReviewIds,
    ]);
    const spawnedRereviewSet = new Set(spawnedRereviewIds);
    for (const [id, task] of Object.entries(nextTasks)) {
      if (
        id === repairTaskId ||
        spawnedRereviewSet.has(id) ||
        roundReviewIdSet.has(id)
      ) {
        continue;
      }
      if (task.status !== "todo" && task.status !== "pending") {
        continue;
      }
      if (!task.after.some((depId) => roundReviewIdSet.has(depId))) {
        continue;
      }
      const rewiredAfter: string[] = [];
      for (const depId of task.after) {
        if (roundReviewIdSet.has(depId)) {
          rewiredAfter.push(...spawnedRereviewIds);
        } else {
          rewiredAfter.push(depId);
        }
      }
      nextTasks[id] = {
        ...task,
        after: [...new Set(rewiredAfter)],
        status: "pending",
        updatedAt: now,
      };
    }

    const cycleCheck = validateAcyclic(nextTasks);
    if (!cycleCheck.ok) {
      return cycleCheck;
    }

    eventSeq += 1;
    events.push({
      seq: eventSeq,
      runId: state.runId,
      at: now,
      type: "repair.spawned",
      reviewedTaskId,
      repairTaskId,
      rereviewTaskId: spawnedRereviewIds[0]!,
      round: nextRound,
    });

    const nextState: RunState = {
      ...state,
      tasks: nextTasks,
      leases: nextLeases,
      members: nextMembers,
      eventSeq,
      updatedAt: now,
    };

    return ok({
      state: nextState,
      spawnedRepairId: repairTaskId,
      spawnedRereviewId: spawnedRereviewIds[0]!,
      spawnedRereviewIds,
      ...(cancelledSiblingReviewIds.length > 0
        ? { cancelledSiblingReviewIds }
        : {}),
      mergedFindings,
      quorumStatus,
      effectiveQuorum,
      events,
    });
  };

  if (verdict.verdict === "reject") {
    return finalizeReject(
      verdict.summary,
      effectiveQuorum === 2 ? "rejected" : "single",
    );
  }

  // Single-review fast path preserves exact existing semantics while writing rootTaskId.
  if (effectiveQuorum === 1) {
    if (verdict.verdict === "pass") {
      nextTasks = unlockPendingDependents(nextTasks, now);
      const nextState: RunState = {
        ...state,
        tasks: nextTasks,
        leases: nextLeases,
        members: nextMembers,
        eventSeq,
        updatedAt: now,
      };
      return ok({
        state: nextState,
        quorumStatus: "single",
        effectiveQuorum: 1,
        events,
      });
    }
    return finalizeNeedsRevision([updatedReviewTask], "single");
  }

  // effectiveQuorum === 2 join barrier.
  const roundReviews = [updatedReviewTask, ...doneSiblings].sort((a, b) =>
    a.id.localeCompare(b.id),
  );
  const rejectSibling = doneSiblings.find(
    (s) => s.verdict!.verdict === "reject",
  );
  if (rejectSibling) {
    return finalizeReject(rejectSibling.verdict!.summary, "rejected");
  }

  const hasNeedsRevision = roundReviews.some(
    (r) => r.verdict!.verdict === "needs_revision",
  );

  if (hasNeedsRevision) {
    if (inFlightSiblings.length > 0 && !forceFinalizeTrailing) {
      const earliestNeedsRevAt = Math.min(
        ...roundReviews
          .filter((r) => r.verdict!.verdict === "needs_revision")
          .map((r) => r.verdict!.submittedAt),
      );
      const nextState: RunState = {
        ...state,
        tasks: nextTasks,
        leases: nextLeases,
        members: nextMembers,
        eventSeq,
        updatedAt: now,
      };
      return ok({
        state: nextState,
        quorumStatus: "awaiting_sibling",
        effectiveQuorum: 2,
        trailingTimeoutAt: earliestNeedsRevAt + trailingWindowMs,
        events,
      });
    }
    return finalizeNeedsRevision(roundReviews, "needs_revision");
  }

  // All submitted verdicts so far are "pass".
  const candidateState: RunState = {
    ...state,
    tasks: nextTasks,
    leases: nextLeases,
    members: nextMembers,
    eventSeq,
    updatedAt: now,
  };
  if (hasIndependentReviewPass(candidateState, reviewedTask)) {
    if (inFlightSiblings.length > 0) {
      cancelSiblings(inFlightSiblings, `quorum_passed_by:${reviewTaskId}`);
    }
    if (cancelledSiblingReviewIds.length > 0) {
      const cancelledSet = new Set(cancelledSiblingReviewIds);
      const passedReviewIds = roundReviews
        .filter((r) => r.status === "done" && r.verdict?.verdict === "pass")
        .map((r) => r.id);
      for (const [id, task] of Object.entries(nextTasks)) {
        if (cancelledSet.has(id)) continue;
        if (task.status !== "todo" && task.status !== "pending") continue;
        if (!task.after.some((depId) => cancelledSet.has(depId))) continue;
        const rewiredAfter: string[] = [];
        for (const depId of task.after) {
          if (cancelledSet.has(depId)) {
            rewiredAfter.push(...passedReviewIds);
          } else {
            rewiredAfter.push(depId);
          }
        }
        nextTasks[id] = {
          ...task,
          after: [...new Set(rewiredAfter)],
          updatedAt: now,
        };
      }
      const cycleCheck = validateAcyclic(nextTasks);
      if (!cycleCheck.ok) {
        return cycleCheck;
      }
    }
    nextTasks = unlockPendingDependents(nextTasks, now);
    const nextState: RunState = {
      ...candidateState,
      tasks: nextTasks,
      leases: nextLeases,
      members: nextMembers,
      eventSeq,
      updatedAt: now,
    };
    return ok({
      state: nextState,
      quorumStatus: "passed",
      effectiveQuorum: 2,
      ...(cancelledSiblingReviewIds.length > 0
        ? { cancelledSiblingReviewIds }
        : {}),
      events,
    });
  }

  return ok({
    state: candidateState,
    quorumStatus: "pending",
    effectiveQuorum: 2,
    events,
  });
}
