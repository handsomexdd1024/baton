import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { OrchestratorLogger } from "@baton/core";
import {
  normalizeSkillIdList,
  teamKey,
  WorkspaceTeamConfigSchema,
  type WorkspaceRoleSkills,
  type WorkspaceTeamConfig,
} from "@baton/protocol";
import {
  WORKSPACE_ROLE_SKILL_OVERRIDES_METADATA_KEY,
  WORKSPACE_TEAM_METADATA_KEY,
  parseWorkspaceRoleSkillOverridesMetadata,
  parseWorkspaceTeamMetadata,
  WorkspaceTeamsCacheSchema,
  type WorkspaceRoleSkillOverrides,
  type WorkspaceTeamReadResult,
  type WorkspaceTeamSaveResult,
  type WorkspaceTeamsCache,
} from "../shared/settings.js";
import type { PaseoApi } from "./live-paseo.js";
import { configRevision } from "./rpc-handlers.js";

export { WORKSPACE_TEAM_METADATA_KEY };

type StoreOptions = {
  configDir: string;
  logger?: OrchestratorLogger;
};

type WorkspaceMetadata = Record<string, unknown>;

type WorkspaceLike = {
  id?: string;
  metadata?: WorkspaceMetadata | null;
};

type WorkspaceHandleLike = {
  metadata?: WorkspaceMetadata | null;
  current?: () => WorkspaceLike | null;
  refresh?: () => Promise<WorkspaceLike | null>;
  setMetadata?: (patch: Record<string, unknown>) => Promise<void>;
};

type WorkspacesApiLike = {
  list?: () => Promise<{ entries?: WorkspaceLike[] } | null>;
  ref?: (workspaceId: string) => WorkspaceHandleLike | null;
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function codedError(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

const FORBIDDEN_CACHE_KEYS = new Set(["__proto__", "prototype"]);

function assertCacheKeyAllowed(workspaceId: string): void {
  if (FORBIDDEN_CACHE_KEYS.has(workspaceId)) {
    throw codedError(
      "ERR_INVALID_WORKSPACE_ID",
      `Workspace id "${workspaceId}" is not allowed in the workspace team cache`,
    );
  }
}

function cloneCacheEntries(
  source: Record<string, WorkspaceTeamConfig>,
): Record<string, WorkspaceTeamConfig> {
  const copy = Object.create(null) as Record<string, WorkspaceTeamConfig>;
  for (const key of Object.keys(source)) {
    Object.defineProperty(copy, key, {
      value: source[key],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, filePath);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readFileStamp(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return null;
  }
}

const BLOCKED_ROLE_SKILL_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function isBlockedRoleSkillKey(key: string): boolean {
  return BLOCKED_ROLE_SKILL_KEYS.has(key);
}

/**
 * Normalize a workspace role-skill map (`roleId -> skillIds`):
 * trims role ids, drops blank/reserved prototype keys and non-array values,
 * normalizes each skill list (`"*"` absorbs the list), and drops roles whose
 * skill list is empty. Returns `null` when no roles remain so callers can
 * remove the owning `teamId` override key.
 */
export function normalizeWorkspaceRoleSkills(
  input: unknown,
): WorkspaceRoleSkills | null {
  if (input === null || input === undefined || typeof input !== "object" || Array.isArray(input)) {
    return null;
  }
  const out: Record<string, string[]> = {};
  for (const [rawRole, rawSkills] of Object.entries(input as Record<string, unknown>)) {
    const role = rawRole.trim();
    if (role.length === 0 || isBlockedRoleSkillKey(role)) continue;
    if (!Array.isArray(rawSkills)) continue;
    const skills = normalizeSkillIdList(rawSkills as readonly string[]);
    if (skills.length === 0) continue;
    out[role] = skills;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function normalizeRoleSkillOverrideMap(input: unknown): WorkspaceRoleSkillOverrides {
  const out: WorkspaceRoleSkillOverrides = {};
  if (input === null || input === undefined || typeof input !== "object" || Array.isArray(input)) {
    return out;
  }
  for (const [rawTeamId, rawRoles] of Object.entries(input as Record<string, unknown>)) {
    const teamId = rawTeamId.trim();
    if (teamId.length === 0 || isBlockedRoleSkillKey(teamId)) continue;
    const normalized = normalizeWorkspaceRoleSkills(rawRoles);
    if (normalized !== null) out[teamId] = normalized;
  }
  return out;
}

function roleSkillMapsEqual(
  left: WorkspaceRoleSkills,
  right: WorkspaceRoleSkills,
): boolean {
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  if (leftKeys.length !== rightKeys.length) return false;
  for (let index = 0; index < leftKeys.length; index += 1) {
    const key = leftKeys[index]!;
    if (key !== rightKeys[index]) return false;
    const leftSkills = left[key] ?? [];
    const rightSkills = right[key] ?? [];
    if (leftSkills.length !== rightSkills.length) return false;
    for (let skillIndex = 0; skillIndex < leftSkills.length; skillIndex += 1) {
      if (leftSkills[skillIndex] !== rightSkills[skillIndex]) return false;
    }
  }
  return true;
}

/**
 * Merge a workspace role-skill override update into the current overrides map.
 * - `patch === undefined` keeps current overrides.
 * - `patch === null` or `{}` clears all overrides.
 * - An entry whose normalized role map is empty (or `null`) removes that teamId.
 * - When `patch` is an unchanged proper subset of current team ids, it is treated
 *   as a full-table replacement (removing omitted teamIds); otherwise entries are
 *   applied incrementally so omitted teamIds are preserved.
 */
export function mergeWorkspaceRoleSkillOverrides(
  current: WorkspaceRoleSkillOverrides | null | undefined,
  patch:
    | WorkspaceRoleSkillOverrides
    | Readonly<Record<string, WorkspaceRoleSkills | null>>
    | null
    | undefined,
): WorkspaceRoleSkillOverrides {
  const base = normalizeRoleSkillOverrideMap(current);
  if (patch === undefined) return base;
  if (patch === null) return {};
  if (typeof patch !== "object" || Array.isArray(patch)) return base;
  const normalizedEntries: Array<[string, WorkspaceRoleSkills | null]> = [];
  for (const [rawTeamId, rawRoles] of Object.entries(patch as Record<string, unknown>)) {
    const teamId = rawTeamId.trim();
    if (teamId.length === 0 || isBlockedRoleSkillKey(teamId)) continue;
    normalizedEntries.push([teamId, normalizeWorkspaceRoleSkills(rawRoles)]);
  }
  if (normalizedEntries.length === 0) return {};
  const patchKeys = new Set(normalizedEntries.map(([teamId]) => teamId));
  const omittedCurrentKeys = Object.keys(base).filter((teamId) => !patchKeys.has(teamId));
  const allPatchEntriesMatchCurrent = normalizedEntries.every(([teamId, roleSkills]) => {
    const existing = base[teamId];
    return roleSkills !== null && existing !== undefined && roleSkillMapsEqual(existing, roleSkills);
  });
  if (omittedCurrentKeys.length > 0 && allPatchEntriesMatchCurrent) {
    const replacement: WorkspaceRoleSkillOverrides = {};
    for (const [teamId, roleSkills] of normalizedEntries) {
      if (roleSkills !== null) replacement[teamId] = roleSkills;
    }
    return replacement;
  }
  const next: WorkspaceRoleSkillOverrides = { ...base };
  for (const [teamId, roleSkills] of normalizedEntries) {
    if (roleSkills === null) {
      delete next[teamId];
    } else {
      next[teamId] = roleSkills;
    }
  }
  return next;
}

/** Read and normalize `orchestrator.workspaceRoleSkills` from workspace metadata. */
export function readWorkspaceRoleSkillOverridesMetadata(
  metadata: unknown,
): WorkspaceRoleSkillOverrides {
  return normalizeRoleSkillOverrideMap(
    parseWorkspaceRoleSkillOverridesMetadata(metadata),
  );
}

export type WorkspaceRoleSkillMetadataHandle = {
  setMetadata?: (patch: Record<string, unknown>) => Promise<void>;
};

/**
 * Persist normalized `orchestrator.workspaceRoleSkills` metadata. Clears the
 * metadata key (`null`) when no team overrides remain.
 */
export async function writeWorkspaceRoleSkillOverridesMetadata(
  handle: WorkspaceRoleSkillMetadataHandle | null | undefined,
  overrides: WorkspaceRoleSkillOverrides,
): Promise<WorkspaceRoleSkillOverrides> {
  if (!handle || typeof handle.setMetadata !== "function") {
    throw codedError(
      "ERR_UNAVAILABLE",
      "Paseo workspace metadata API is unavailable on this host",
    );
  }
  const normalized = normalizeRoleSkillOverrideMap(overrides);
  try {
    await handle.setMetadata({
      [WORKSPACE_ROLE_SKILL_OVERRIDES_METADATA_KEY]:
        Object.keys(normalized).length > 0 ? normalized : null,
    } as never);
  } catch (error) {
    throw codedError(
      "ERR_METADATA_WRITE_FAILED",
      `Failed to write workspace role skill metadata: ${errorText(error)}`,
    );
  }
  return normalized;
}

type ResolvableWorkspaceLike = WorkspaceLike & {
  workspaceDirectory?: unknown;
  cwd?: unknown;
};

function pathMatchesRepoRoot(workspaceDirectory: unknown, repoRoot: string): boolean {
  if (typeof workspaceDirectory !== "string" || workspaceDirectory.trim().length === 0) {
    return false;
  }
  const workspacePath = path.resolve(workspaceDirectory.trim());
  const repoPath = path.resolve(repoRoot.trim());
  if (workspacePath === repoPath) return true;
  const relative = path.relative(workspacePath, repoPath);
  return (
    relative.length > 0 &&
    !relative.startsWith("..") &&
    !path.isAbsolute(relative)
  );
}

/**
 * Resolve the persisted `orchestrator.workspaceRoleSkills[teamId]` role map for
 * an engine run. Workspace lookup prefers an explicit `workspaceId`; otherwise
 * it matches the workspace whose directory contains (or equals) `repoRoot`.
 */
export async function resolveWorkspaceRoleSkillsFromPaseo(
  paseo: PaseoApi | null | undefined,
  params: { workspaceId?: string; repoRoot?: string; teamId: string },
): Promise<WorkspaceRoleSkills | undefined> {
  const teamId = params.teamId.trim();
  if (teamId.length === 0) return undefined;
  const wsApi = paseo?.workspaces as unknown as WorkspacesApiLike | undefined;
  if (!wsApi) return undefined;

  const readMetadataById = async (workspaceId: string): Promise<unknown> => {
    try {
      if (typeof wsApi.ref === "function") {
        const handle = wsApi.ref(workspaceId);
        if (handle) {
          let snapshot: WorkspaceLike | null = null;
          if (typeof handle.current === "function") {
            snapshot = handle.current();
          }
          if (typeof handle.refresh === "function") {
            try {
              const refreshed = await handle.refresh();
              if (refreshed) snapshot = refreshed;
            } catch {
              // Fall back to cached snapshot / handle metadata / list below.
            }
          }
          const metadata =
            snapshot !== null
              ? (snapshot.metadata ?? handle.metadata ?? null)
              : (handle.metadata ?? null);
          if (metadata !== null && metadata !== undefined) return metadata;
        }
      }
    } catch {
      // Fall through to list metadata.
    }
    try {
      if (typeof wsApi.list === "function") {
        const listed = await wsApi.list();
        const entry = (listed?.entries ?? []).find(
          (workspace) => workspace.id === workspaceId,
        );
        if (entry && entry.metadata !== null && entry.metadata !== undefined) {
          return entry.metadata;
        }
      }
    } catch {
      // No authoritative metadata available.
    }
    return undefined;
  };

  let metadata: unknown = undefined;
  const explicitWorkspaceId = params.workspaceId?.trim();
  if (explicitWorkspaceId) {
    metadata = await readMetadataById(explicitWorkspaceId);
  }
  if (
    (metadata === undefined || metadata === null) &&
    params.repoRoot?.trim()
  ) {
    const repoRoot = params.repoRoot.trim();
    try {
      if (typeof wsApi.list === "function") {
        const listed = await wsApi.list();
        const entries = (listed?.entries ?? []) as ResolvableWorkspaceLike[];
        let bestEntry: ResolvableWorkspaceLike | null = null;
        let bestLength = -1;
        for (const entry of entries) {
          const directory =
            typeof entry.workspaceDirectory === "string"
              ? entry.workspaceDirectory
              : typeof entry.cwd === "string"
                ? entry.cwd
                : null;
          if (!directory || !pathMatchesRepoRoot(directory, repoRoot)) continue;
          const resolvedLength = path.resolve(directory.trim()).length;
          if (resolvedLength > bestLength) {
            bestEntry = entry;
            bestLength = resolvedLength;
          }
        }
        if (bestEntry) {
          const listedMetadata = bestEntry.metadata;
          if (listedMetadata !== null && listedMetadata !== undefined) {
            metadata = listedMetadata;
          } else if (typeof bestEntry.id === "string" && bestEntry.id.trim()) {
            metadata = await readMetadataById(bestEntry.id.trim());
          }
        }
      }
    } catch {
      // Fall through to no overrides.
    }
  }
  if (metadata === undefined || metadata === null) return undefined;
  const overrides = readWorkspaceRoleSkillOverridesMetadata(metadata);
  let roleSkills = overrides[teamId];
  if (!roleSkills) {
    const workspaceTeam = parseWorkspaceTeamMetadata(metadata);
    if (workspaceTeam) {
      const topology = workspaceTeam.topology;
      if (teamId === topology.id || teamId === topology.name) {
        roleSkills = overrides[teamKey(topology)];
      }
    }
  }
  if (!roleSkills) return undefined;
  return normalizeWorkspaceRoleSkills(roleSkills) ?? undefined;
}

export type WorkspaceTeamStore = {
  readonly metaKey: string;
  read(
    workspaceId: string,
    paseo?: PaseoApi,
  ): Promise<WorkspaceTeamReadResult>;
  save(
    workspaceId: string,
    config: WorkspaceTeamConfig | null,
    paseo?: PaseoApi,
    expectedRevision?: string | null,
  ): Promise<WorkspaceTeamSaveResult>;
  loadCached(workspaceId: string): Promise<WorkspaceTeamConfig | null>;
};

/**
 * Per-workspace team config store.
 *
 * Paseo workspace metadata (`orchestrator.teamConfig`) is authoritative; the
 * plugin cache file mirrors it for engine/hook reads that have no Paseo
 * context available.
 */
export function createWorkspaceTeamStore(
  options: StoreOptions,
): WorkspaceTeamStore {
  const cachePath = path.join(options.configDir, "workspace-teams.json");
  const logger = options.logger;
  let cachedWorkspaces: Record<string, WorkspaceTeamConfig> | null = null;
  let cacheStamp: string | null = null;
  let cacheUpdateQueue: Promise<void> = Promise.resolve();

  const warn = (event: string, message: string, error?: unknown): void => {
    if (logger) {
      logger.warn("workspace-teams", event, message, {
        ...(error !== undefined ? { details: { error: errorText(error) } } : {}),
      });
      return;
    }
    if (error !== undefined) {
      console.warn(`[orchestrator] ${message}:`, errorText(error));
    } else {
      console.warn(`[orchestrator] ${message}`);
    }
  };

  const loadCache = async (): Promise<Record<string, WorkspaceTeamConfig>> => {
    const stamp = await readFileStamp(cachePath);
    if (cachedWorkspaces !== null && cacheStamp === stamp) {
      return cachedWorkspaces;
    }
    if (stamp === null) {
      cachedWorkspaces = cloneCacheEntries({});
      cacheStamp = null;
      return cachedWorkspaces;
    }
    try {
      const raw = await readFile(cachePath, "utf8");
      const parsed = WorkspaceTeamsCacheSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        cachedWorkspaces = cloneCacheEntries(parsed.data.workspaces);
        cacheStamp = stamp;
        return cachedWorkspaces;
      }
      warn(
        "cache_invalid",
        `workspace team cache at ${cachePath} is invalid; ignoring cached entries`,
      );
    } catch (error) {
      warn(
        "cache_read_failed",
        `failed to read workspace team cache at ${cachePath}`,
        error,
      );
    }
    cachedWorkspaces = cloneCacheEntries({});
    cacheStamp = stamp;
    return cachedWorkspaces;
  };

  const writeCache = async (
    workspaces: Record<string, WorkspaceTeamConfig>,
  ): Promise<void> => {
    const payload: WorkspaceTeamsCache = { version: 1, workspaces };
    await writeJsonAtomic(cachePath, payload);
    cachedWorkspaces = cloneCacheEntries(workspaces);
    cacheStamp = await readFileStamp(cachePath);
  };

  const updateCacheEntry = async (
    workspaceId: string,
    config: WorkspaceTeamConfig | null,
  ): Promise<void> => {
    const run = cacheUpdateQueue.then(async () => {
      assertCacheKeyAllowed(workspaceId);
      const current = await loadCache();
      const next = cloneCacheEntries(current);
      if (config === null) {
        delete next[workspaceId];
      } else {
        Object.defineProperty(next, workspaceId, {
          value: config,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      await writeCache(next);
    });
    // Keep the queue alive even when this update fails so later writes proceed.
    cacheUpdateQueue = run.catch(() => undefined);
    return run;
  };

  const readAuthoritative = async (
    workspaceId: string,
    paseo?: PaseoApi,
  ): Promise<{ available: boolean; metadata: WorkspaceMetadata | null }> => {
    const wsApi = paseo?.workspaces as unknown as WorkspacesApiLike | undefined;
    if (!wsApi) return { available: false, metadata: null };
    if (typeof wsApi.ref === "function") {
      try {
        const handle = wsApi.ref(workspaceId);
        if (handle) {
          let snapshot: WorkspaceLike | null = null;
          if (typeof handle.current === "function") {
            snapshot = handle.current();
          }
          if (typeof handle.refresh === "function") {
            try {
              const refreshed = await handle.refresh();
              if (refreshed) snapshot = refreshed;
            } catch (error) {
              if (snapshot === null && handle.metadata == null) {
                warn(
                  "metadata_refresh_failed",
                  `workspace metadata refresh failed for "${workspaceId}"`,
                  error,
                );
              }
            }
          }
          const metadata =
            snapshot !== null ? snapshot.metadata ?? null : handle.metadata ?? null;
          if (snapshot !== null || metadata !== null) {
            return { available: true, metadata };
          }
        }
      } catch (error) {
        warn(
          "workspace_ref_failed",
          `failed to resolve workspace "${workspaceId}" for team read`,
          error,
        );
      }
    }
    if (typeof wsApi.list === "function") {
      try {
        const listed = await wsApi.list();
        const entry = (listed?.entries ?? []).find(
          (workspace) => workspace.id === workspaceId,
        );
        if (entry) {
          return { available: true, metadata: entry.metadata ?? null };
        }
      } catch (error) {
        warn(
          "workspace_list_failed",
          `failed to list workspaces while reading "${workspaceId}"`,
          error,
        );
      }
    }
    return { available: false, metadata: null };
  };

  const resolveSaveHandle = async (
    workspaceId: string,
    paseo?: PaseoApi,
  ): Promise<{
    handle: WorkspaceHandleLike;
    metadata: WorkspaceMetadata | null;
    available: boolean;
  }> => {
    const wsApi = paseo?.workspaces as unknown as WorkspacesApiLike | undefined;
    if (!wsApi || typeof wsApi.ref !== "function") {
      throw codedError(
        "ERR_UNAVAILABLE",
        "Paseo workspace API is unavailable on this host",
      );
    }
    let handle: WorkspaceHandleLike | null = null;
    try {
      handle = wsApi.ref(workspaceId);
    } catch (error) {
      throw codedError(
        "ERR_UNAVAILABLE",
        `Failed to resolve workspace "${workspaceId}": ${errorText(error)}`,
      );
    }
    if (!handle) {
      throw codedError(
        "ERR_NOT_FOUND",
        `Workspace "${workspaceId}" not found on this host`,
      );
    }
    if (typeof handle.setMetadata !== "function") {
      throw codedError(
        "ERR_UNAVAILABLE",
        "Paseo workspace metadata API is unavailable on this host",
      );
    }
    let metadata: WorkspaceMetadata | null = null;
    let available = false;
    if (typeof handle.refresh === "function") {
      try {
        const refreshed = await handle.refresh();
        if (refreshed) {
          metadata = refreshed.metadata ?? null;
          available = true;
        }
      } catch (error) {
        if (handle.metadata != null) {
          metadata = handle.metadata;
          available = true;
        } else {
          warn(
            "metadata_read_before_save_failed",
            `failed to refresh workspace "${workspaceId}" metadata before save`,
            error,
          );
        }
      }
    }
    if (!available && typeof handle.current === "function") {
      try {
        const snapshot = handle.current();
        if (snapshot) {
          metadata = snapshot.metadata ?? null;
          available = true;
        }
      } catch (error) {
        warn(
          "metadata_read_before_save_failed",
          `failed to read workspace "${workspaceId}" snapshot before save`,
          error,
        );
      }
    }
    if (!available && handle.metadata != null) {
      metadata = handle.metadata;
      available = true;
    }
    if (!available || metadata === null) {
      // Fall back to listing metadata for hosts that only expose list snapshots.
      const authoritative = await readAuthoritative(workspaceId, paseo);
      if (authoritative.available) {
        metadata = authoritative.metadata;
        available = true;
      }
    }
    return { handle, metadata, available };
  };

  const read = async (
    workspaceId: string,
    paseo?: PaseoApi,
  ): Promise<WorkspaceTeamReadResult> => {
    const authoritative = await readAuthoritative(workspaceId, paseo);
    if (authoritative.available) {
      const config = parseWorkspaceTeamMetadata(authoritative.metadata);
      try {
        await updateCacheEntry(workspaceId, config);
      } catch (error) {
        warn(
          "cache_sync_failed",
          `failed to sync workspace team cache for "${workspaceId}" after metadata read`,
          error,
        );
      }
      return {
        config,
        revision: config ? configRevision(config) : null,
      };
    }
    const cached = await loadCached(workspaceId);
    return {
      config: cached,
      revision: cached ? configRevision(cached) : null,
    };
  };

  const save = async (
    workspaceId: string,
    config: WorkspaceTeamConfig | null,
    paseo?: PaseoApi,
    expectedRevision?: string | null,
  ): Promise<WorkspaceTeamSaveResult> => {
    assertCacheKeyAllowed(workspaceId);
    const { handle, metadata, available } = await resolveSaveHandle(
      workspaceId,
      paseo,
    );
    if (!available && expectedRevision !== undefined) {
      throw codedError(
        "ERR_UNAVAILABLE",
        `Workspace "${workspaceId}" metadata is unavailable; cannot enforce expected revision "${expectedRevision ?? "null"}".`,
      );
    }
    const currentConfig = parseWorkspaceTeamMetadata(metadata);
    const currentRevision = currentConfig
      ? configRevision(currentConfig)
      : null;
    if (
      expectedRevision !== undefined &&
      expectedRevision !== currentRevision
    ) {
      throw codedError(
        "ERR_CONFLICT",
        `Workspace team revision conflict: expected "${expectedRevision}", current is "${currentRevision}". Reload and retry.`,
      );
    }

    const nextConfig = config === null
      ? null
      : WorkspaceTeamConfigSchema.parse(config);
    try {
      await handle.setMetadata?.({
        [WORKSPACE_TEAM_METADATA_KEY]: nextConfig,
      });
    } catch (error) {
      throw codedError(
        "ERR_METADATA_WRITE_FAILED",
        `Failed to write workspace team metadata for "${workspaceId}": ${errorText(error)}`,
      );
    }

    try {
      await updateCacheEntry(workspaceId, nextConfig);
    } catch (error) {
      warn(
        "cache_sync_failed",
        `workspace team metadata saved for "${workspaceId}" but cache update failed`,
        error,
      );
    }
    return {
      config: nextConfig,
      revision: nextConfig ? configRevision(nextConfig) : null,
    };
  };

  const loadCached = async (
    workspaceId: string,
  ): Promise<WorkspaceTeamConfig | null> => {
    const cache = await loadCache();
    if (!Object.prototype.hasOwnProperty.call(cache, workspaceId)) return null;
    const raw = cache[workspaceId];
    if (raw === undefined) return null;
    return raw;
  };

  return {
    metaKey: WORKSPACE_TEAM_METADATA_KEY,
    read,
    save,
    loadCached,
  };
}
