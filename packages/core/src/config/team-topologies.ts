import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import {
  resetTeamInListToStandard,
  TeamTopologySchema,
  type TeamTopology,
} from "@baton/protocol";
import { DEFAULT_LOGICAL_TEAMS, DEFAULT_STANDARD_TEAM } from "@baton/protocol";
import {
  LegacyMigrationReportSchema,
  TeamMigrationIssueSchema,
  migrateLegacyTeams,
  type LegacyMigrationReport,
  type MigrateLegacyTeamsResult,
  type TeamMigrationIssue,
} from "./team-migration.js";

export { DEFAULT_LOGICAL_TEAMS, DEFAULT_STANDARD_TEAM, resetTeamInListToStandard };
export type { LegacyMigrationReport, TeamMigrationIssue };
export { LegacyMigrationReportSchema, TeamMigrationIssueSchema };

export const TEAMS_FILE_NAME = "teams.json";
export const LEGACY_LOGICAL_TEAMS_FILE_NAME = "logical-teams.json";
export const LEGACY_HOST_ROUTES_FILE_NAME = "host-routes.json";
export const LEGACY_ROUTES_YAML_FILE_NAME = "routes.yaml";
export const MIGRATION_REPORT_FILE_NAME = "teams-migration-report.json";
export const LEGACY_BACKUP_SUFFIX = ".migrated.bak";

/** New `teams.json` shape: exactly `{ teams: TeamTopology[] }`. */
export const TeamsFileSchema = z
  .object({
    teams: z.array(TeamTopologySchema),
  })
  .strict();
export type TeamsFile = z.infer<typeof TeamsFileSchema>;

export interface ConfigDirOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  /** Explicit config dir override; takes precedence over env/home resolution. */
  configDir?: string;
}

export interface TeamStoreOptions extends ConfigDirOptions {
  /** Injectable clock for deterministic migration reports/tests. */
  now?: () => number;
}

export interface TeamsConfigPaths {
  configDir: string;
  teamsPath: string;
  legacyLogicalTeamsPath: string;
  legacyHostRoutesPath: string;
  legacyRoutesYamlPath: string;
  migrationReportPath: string;
}

/**
 * Resolve the host config directory. Precedence mirrors the legacy loader:
 * explicit `configDir` -> `BATON_CONFIG_DIR` -> `ORCH_CONFIG_DIR` ->
 * `~/.config/baton` if it exists -> `~/.config/orchestrator` if it exists ->
 * `~/.config/baton`.
 */
export function resolveTeamsConfigDir(options: ConfigDirOptions = {}): string {
  if (options.configDir?.trim()) return path.resolve(options.configDir.trim());
  const env = options.env ?? process.env;
  const explicit = env.BATON_CONFIG_DIR?.trim() || env.ORCH_CONFIG_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  const homeDir = options.homeDir ?? os.homedir();
  const batonDir = path.join(homeDir, ".config", "baton");
  const legacyDir = path.join(homeDir, ".config", "orchestrator");
  if (existsSync(batonDir)) return batonDir;
  if (existsSync(legacyDir)) return legacyDir;
  return batonDir;
}

export function resolveTeamsConfigPaths(
  options: ConfigDirOptions = {},
): TeamsConfigPaths {
  const configDir = resolveTeamsConfigDir(options);
  return {
    configDir,
    teamsPath: path.join(configDir, TEAMS_FILE_NAME),
    legacyLogicalTeamsPath: path.join(
      configDir,
      LEGACY_LOGICAL_TEAMS_FILE_NAME,
    ),
    legacyHostRoutesPath: path.join(
      configDir,
      LEGACY_HOST_ROUTES_FILE_NAME,
    ),
    legacyRoutesYamlPath: path.join(
      configDir,
      LEGACY_ROUTES_YAML_FILE_NAME,
    ),
    migrationReportPath: path.join(configDir, MIGRATION_REPORT_FILE_NAME),
  };
}

/** Content-addressed revision used by teams RPC optimistic concurrency. */
export function teamsRevision(teams: readonly TeamTopology[]): string {
  return createHash("sha256")
    .update(JSON.stringify(teams))
    .digest("hex")
    .slice(0, 16);
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random()
    .toString(16)
    .slice(2)}`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    await writeFile(tempPath, payload, { encoding: "utf8", flag: "wx" });
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Atomically write the `{ teams }` file (temp file + rename in same dir). */
export async function writeTeamsFileAtomic(
  teams: readonly TeamTopology[],
  options: TeamStoreOptions = {},
): Promise<{ path: string; teams: TeamTopology[]; revision: string }> {
  const validated = z.array(TeamTopologySchema).safeParse(teams);
  if (!validated.success) {
    throw new Error(
      `ERR_TEAMS_INVALID: ${validated.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  const paths = resolveTeamsConfigPaths(options);
  await atomicWriteJson(paths.teamsPath, { teams: validated.data });
  return {
    path: paths.teamsPath,
    teams: validated.data,
    revision: teamsRevision(validated.data),
  };
}

async function readJsonFile(
  filePath: string,
): Promise<{ exists: false } | { exists: true; data: unknown; error?: string }> {
  if (!existsSync(filePath)) return { exists: false };
  try {
    const raw = await readFile(filePath, "utf8");
    return { exists: true, data: JSON.parse(raw) };
  } catch (error) {
    return {
      exists: true,
      data: undefined,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function readYamlFile(
  filePath: string,
): Promise<{ exists: false } | { exists: true; data: unknown; error?: string }> {
  if (!existsSync(filePath)) return { exists: false };
  try {
    const raw = await readFile(filePath, "utf8");
    return { exists: true, data: parseYaml(raw) };
  } catch (error) {
    return {
      exists: true,
      data: undefined,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function backupLegacyInput(filePath: string): Promise<string | undefined> {
  if (!existsSync(filePath)) return undefined;
  let candidate = `${filePath}${LEGACY_BACKUP_SUFFIX}`;
  let counter = 1;
  while (existsSync(candidate)) {
    candidate = `${filePath}.migrated.${counter}.bak`;
    counter += 1;
  }
  await rename(filePath, candidate);
  return candidate;
}

async function readMigrationReport(
  reportPath: string,
): Promise<LegacyMigrationReport | null> {
  const read = await readJsonFile(reportPath);
  if (!read.exists || read.error !== undefined) return null;
  const parsed = LegacyMigrationReportSchema.safeParse(read.data);
  return parsed.success ? parsed.data : null;
}

function readJsonFileSync(
  filePath: string,
): { exists: false } | { exists: true; data: unknown; error?: string } {
  if (!existsSync(filePath)) return { exists: false };
  try {
    const raw = readFileSync(filePath, "utf8");
    return { exists: true, data: JSON.parse(raw) };
  } catch (error) {
    return {
      exists: true,
      data: undefined,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function readMigrationReportSync(
  reportPath: string,
): LegacyMigrationReport | null {
  const read = readJsonFileSync(reportPath);
  if (!read.exists || read.error !== undefined) return null;
  const parsed = LegacyMigrationReportSchema.safeParse(read.data);
  return parsed.success ? parsed.data : null;
}

function migrationIssueWarnings(report: LegacyMigrationReport): string[] {
  return report.issues.map((issue) => {
    const team = issue.teamName && issue.teamName !== "*" ? `[${issue.teamName}] ` : "";
    return `${team}${issue.message}`;
  });
}

export interface TeamsMigrationStatus {
  /** Persisted teams when usable (teams.json), otherwise null. */
  teams: TeamTopology[] | null;
  /**
   * - `teams`: valid teams.json with no pending migration issues
   * - `migrated`: partial migration left usable teams.json plus an issue report
   * - `migration-failed`: no usable teams; pending migration report requires reset
   * - `defaults`: no teams.json and no pending migration report
   */
  source: "teams" | "migrated" | "migration-failed" | "defaults";
  /** Non-empty only for partial (`migrated`) or failed (`migration-failed`) migrations. */
  warnings: string[];
  migration: LegacyMigrationReport | null;
  /** True when a pending migration report needs an explicit reset/save to clear. */
  recoveryRequired: boolean;
}

function normalizeConfigDirInput(
  input?: string | ConfigDirOptions,
): ConfigDirOptions {
  if (typeof input === "string") return { configDir: input };
  return input ?? {};
}

/**
 * Synchronously inspect the on-disk teams store and migration report for the
 * active config directory. Never runs migration and never turns built-in
 * standard-team defaults into warnings.
 */
export function readTeamsMigrationStatus(
  input: string | ConfigDirOptions = {},
): TeamsMigrationStatus {
  const paths = resolveTeamsConfigPaths(normalizeConfigDirInput(input));
  const report = readMigrationReportSync(paths.migrationReportPath);

  if (existsSync(paths.teamsPath)) {
    const read = readJsonFileSync(paths.teamsPath);
    if (!read.exists) {
      return {
        teams: null,
        source: "defaults",
        warnings: [],
        migration: report,
        recoveryRequired: false,
      };
    }
    if (read.error === undefined) {
      const parsed = TeamsFileSchema.safeParse(read.data);
      if (parsed.success) {
        const warnings = report ? migrationIssueWarnings(report) : [];
        if (report && warnings.length > 0) {
          return {
            teams: parsed.data.teams,
            source: "migrated",
            warnings,
            migration: report,
            recoveryRequired: true,
          };
        }
        return {
          teams: parsed.data.teams,
          source: "teams",
          warnings: [],
          migration: report,
          recoveryRequired: false,
        };
      }
      const error = parsed.error.issues
        .map((issue) =>
          issue.path.length > 0
            ? `${issue.path.join(".")}: ${issue.message}`
            : issue.message,
        )
        .join("; ");
      return {
        teams: null,
        source: report && report.issues.length > 0 ? "migration-failed" : "defaults",
        warnings: [`teams.json could not be loaded: ${error}`],
        migration: report,
        recoveryRequired: true,
      };
    }
    return {
      teams: null,
      source: report && report.issues.length > 0 ? "migration-failed" : "defaults",
      warnings: [`teams.json could not be read: ${read.error}`],
      migration: report,
      recoveryRequired: true,
    };
  }

  if (report) {
    return {
      teams: null,
      source: "migration-failed",
      warnings: migrationIssueWarnings(report),
      migration: report,
      recoveryRequired: true,
    };
  }

  return {
    teams: null,
    source: "defaults",
    warnings: [],
    migration: null,
    recoveryRequired: false,
  };
}

/** Remove the pending `teams-migration-report.json` for the active config dir. */
export async function clearTeamsMigrationReport(
  input: string | ConfigDirOptions = {},
): Promise<void> {
  const paths = resolveTeamsConfigPaths(normalizeConfigDirInput(input));
  await rm(paths.migrationReportPath, { force: true });
}

export interface TeamsMigrationOutcome {
  status: "already-migrated" | "no-legacy" | "migrated" | "partial" | "needs-reset";
  teams: TeamTopology[];
  issues: TeamMigrationIssue[];
  backupPaths: string[];
  report: LegacyMigrationReport | null;
  sourcePaths: string[];
}

/**
 * One-shot legacy migration into `<configDir>/teams.json`.
 *
 * Reads legacy `logical-teams.json`, `host-routes.json` and `routes.yaml` only
 * when `teams.json` does not exist yet. Every legacy input that was read is
 * renamed to `*.migrated.bak` so it is never read again as active config.
 * Teams with any unresolved route/policy/binding are NOT guessed or replaced
 * with defaults; they are reported as structured issues in
 * `teams-migration-report.json` for the UI's "reset to current standard-team"
 * action. Valid teams are written atomically when present.
 */
export async function migrateLegacyTeamsStore(
  options: TeamStoreOptions = {},
): Promise<TeamsMigrationOutcome> {
  const paths = resolveTeamsConfigPaths(options);
  const reportPath = paths.migrationReportPath;

  if (existsSync(paths.teamsPath)) {
    const loaded = await loadTeamsFileOnly(paths.teamsPath);
    const teams = "error" in loaded ? [] : loaded.teams;
    return {
      status: "already-migrated",
      teams,
      issues: [],
      backupPaths: [],
      report: await readMigrationReport(reportPath),
      sourcePaths: [],
    };
  }

  const logical = await readJsonFile(paths.legacyLogicalTeamsPath);
  if (!logical.exists) {
    return {
      status: "no-legacy",
      teams: [],
      issues: [],
      backupPaths: [],
      report: await readMigrationReport(reportPath),
      sourcePaths: [],
    };
  }

  const hostRoutes = await readJsonFile(paths.legacyHostRoutesPath);
  const routesYaml = await readYamlFile(paths.legacyRoutesYamlPath);
  const sourcePaths: string[] = [paths.legacyLogicalTeamsPath];
  if (hostRoutes.exists) sourcePaths.push(paths.legacyHostRoutesPath);
  if (routesYaml.exists) sourcePaths.push(paths.legacyRoutesYamlPath);

  const fileIssues: TeamMigrationIssue[] = [];
  if (logical.error !== undefined) {
    fileIssues.push({
      code: "LEGACY_PARSE_ERROR",
      teamName: "*",
      message: `legacy logical-teams.json could not be parsed: ${logical.error}`,
    });
  }
  if (hostRoutes.exists && hostRoutes.error !== undefined) {
    fileIssues.push({
      code: "LEGACY_PARSE_ERROR",
      teamName: "*",
      message: `legacy host-routes.json could not be parsed: ${hostRoutes.error}`,
    });
  }
  if (routesYaml.exists && routesYaml.error !== undefined) {
    fileIssues.push({
      code: "LEGACY_PARSE_ERROR",
      teamName: "*",
      message: `legacy routes.yaml could not be parsed: ${routesYaml.error}`,
    });
  }

  let migrated: MigrateLegacyTeamsResult = { teams: [], issues: [] };
  if (logical.error === undefined) {
    migrated = migrateLegacyTeams({
      logicalTeams: logical.data,
      hostRoutes:
        hostRoutes.exists && hostRoutes.error === undefined
          ? hostRoutes.data
          : undefined,
      routesYaml:
        routesYaml.exists && routesYaml.error === undefined
          ? routesYaml.data
          : undefined,
    });
  }
  const issues = [...fileIssues, ...migrated.issues];
  const teams = migrated.teams;

  const backupPaths: string[] = [];
  const backupTargets = [logical, hostRoutes, routesYaml];
  const targetPaths = [
    paths.legacyLogicalTeamsPath,
    paths.legacyHostRoutesPath,
    paths.legacyRoutesYamlPath,
  ];
  for (let i = 0; i < backupTargets.length; i += 1) {
    if (!backupTargets[i]!.exists) continue;
    const backed = await backupLegacyInput(targetPaths[i]!);
    if (backed) backupPaths.push(backed);
  }

  if (issues.length === 0 && teams.length > 0) {
    await atomicWriteJson(paths.teamsPath, { teams });
    await rm(reportPath, { force: true });
    return {
      status: "migrated",
      teams,
      issues: [],
      backupPaths,
      report: null,
      sourcePaths,
    };
  }

  if (teams.length > 0) {
    await atomicWriteJson(paths.teamsPath, { teams });
  }
  const report: LegacyMigrationReport = {
    version: 1,
    migratedAt: Math.max(0, Math.floor((options.now ?? Date.now)())),
    issues,
    backupPaths,
    sourcePaths,
  };
  await atomicWriteJson(reportPath, report);
  return {
    status: teams.length > 0 ? "partial" : "needs-reset",
    teams,
    issues,
    backupPaths,
    report,
    sourcePaths,
  };
}

async function loadTeamsFileOnly(
  teamsPath: string,
): Promise<{ teams: TeamTopology[]; revision: string } | { error: string }> {
  const read = await readJsonFile(teamsPath);
  if (!read.exists) return { error: "teams.json is missing" };
  if (read.error !== undefined) {
    return { error: `teams.json could not be parsed: ${read.error}` };
  }
  const parsed = TeamsFileSchema.safeParse(read.data);
  if (!parsed.success) {
    return {
      error: `teams.json is invalid: ${parsed.error.issues
        .map((issue) =>
          issue.path.length > 0
            ? `${issue.path.join(".")}: ${issue.message}`
            : issue.message,
        )
        .join("; ")}`,
    };
  }
  return { teams: parsed.data.teams, revision: teamsRevision(parsed.data.teams) };
}

export interface LoadTeamsOptions extends TeamStoreOptions {
  /**
   * When true (default), a missing `teams.json` with legacy logical-teams input
   * triggers the one-shot atomic migration before returning.
   */
  autoMigrate?: boolean;
}

export interface LoadedTeamsResult {
  configDir: string;
  teamsPath: string;
  teams: TeamTopology[];
  /**
   * - `teams`: loaded from teams.json
   * - `migrated`: loaded after successful/partial legacy migration this call
   * - `migration-failed`: legacy migration had no usable teams; UI reset required
   * - `defaults`: no teams.json and no legacy inputs (current standard-team)
   */
  source: "teams" | "migrated" | "migration-failed" | "defaults";
  revision: string;
  errors: string[];
  migration: LegacyMigrationReport | null;
  backupPaths: string[];
}

/** Load the active teams store; runs the one-shot migration when required. */
export async function loadTeamsConfig(
  options: LoadTeamsOptions = {},
): Promise<LoadedTeamsResult> {
  const paths = resolveTeamsConfigPaths(options);
  const autoMigrate = options.autoMigrate !== false;

  if (existsSync(paths.teamsPath)) {
    const loaded = await loadTeamsFileOnly(paths.teamsPath);
    const report = await readMigrationReport(paths.migrationReportPath);
    if ("error" in loaded) {
      return {
        configDir: paths.configDir,
        teamsPath: paths.teamsPath,
        teams: DEFAULT_LOGICAL_TEAMS,
        source: "defaults",
        revision: teamsRevision(DEFAULT_LOGICAL_TEAMS),
        errors: [loaded.error],
        migration: report,
        backupPaths: report?.backupPaths ?? [],
      };
    }
    return {
      configDir: paths.configDir,
      teamsPath: paths.teamsPath,
      teams: loaded.teams,
      source: "teams",
      revision: loaded.revision,
      errors: [],
      migration: report,
      backupPaths: report?.backupPaths ?? [],
    };
  }

  const legacyReport = await readMigrationReport(paths.migrationReportPath);

  if (autoMigrate && existsSync(paths.legacyLogicalTeamsPath)) {
    const outcome = await migrateLegacyTeamsStore(options);
    if (outcome.status === "migrated" || outcome.status === "partial") {
      return {
        configDir: paths.configDir,
        teamsPath: paths.teamsPath,
        teams: outcome.teams,
        source: outcome.status === "partial" ? "migrated" : "migrated",
        revision: teamsRevision(outcome.teams),
        errors: [],
        migration: outcome.report,
        backupPaths: outcome.backupPaths,
      };
    }
    if (outcome.status === "needs-reset") {
      return {
        configDir: paths.configDir,
        teamsPath: paths.teamsPath,
        teams: [],
        source: "migration-failed",
        revision: teamsRevision([]),
        errors: [],
        migration: outcome.report,
        backupPaths: outcome.backupPaths,
      };
    }
  }

  if (legacyReport) {
    return {
      configDir: paths.configDir,
      teamsPath: paths.teamsPath,
      teams: [],
      source: "migration-failed",
      revision: teamsRevision([]),
      errors: [],
      migration: legacyReport,
      backupPaths: legacyReport.backupPaths,
    };
  }

  return {
    configDir: paths.configDir,
    teamsPath: paths.teamsPath,
    teams: DEFAULT_LOGICAL_TEAMS,
    source: "defaults",
    revision: teamsRevision(DEFAULT_LOGICAL_TEAMS),
    errors: [],
    migration: null,
    backupPaths: [],
  };
}

export interface SaveTeamsOptions extends TeamStoreOptions {
  /** Optional optimistic-concurrency check against the stored teams.json. */
  expectedRevision?: string;
}

export interface SavedTeamsResult {
  path: string;
  teams: TeamTopology[];
  revision: string;
}

/**
 * Persist teams CRUD/save atomically to `teams.json`; clears the migration
 * issue report once the user has explicitly saved a valid team set.
 */
export async function saveTeamsConfig(
  teams: readonly TeamTopology[],
  options: SaveTeamsOptions = {},
): Promise<SavedTeamsResult> {
  const paths = resolveTeamsConfigPaths(options);
  if (options.expectedRevision !== undefined) {
    if (options.expectedRevision.trim().length === 0) {
      throw new Error("ERR_REVISION_CONFLICT: expected revision is empty");
    }
    const current = existsSync(paths.teamsPath)
      ? await loadTeamsFileOnly(paths.teamsPath)
      : null;
    if (current && !("error" in current)) {
      if (current.revision !== options.expectedRevision) {
        throw new Error(
          `ERR_REVISION_CONFLICT: teams revision changed (${current.revision})`,
        );
      }
    }
  }
  const saved = await writeTeamsFileAtomic(teams, options);
  await rm(paths.migrationReportPath, { force: true });
  return saved;
}

export interface ResetTeamToStandardOptions extends SaveTeamsOptions {}

/**
 * Reset ONLY the selected team in `<configDir>/teams.json` to
 * `DEFAULT_STANDARD_TEAM` (preserving non-`standard-team` `id` and `name`,
 * and keeping all other teams intact), then persist atomically via
 * `saveTeamsConfig` (supporting optional `expectedRevision` OCC).
 */
export async function resetTeamToStandard(
  targetTeamIdOrIndex: string | number,
  options: ResetTeamToStandardOptions = {},
): Promise<SavedTeamsResult> {
  const loaded = await loadTeamsConfig({ ...options, autoMigrate: false });
  const nextTeams = resetTeamInListToStandard(
    loaded.teams,
    targetTeamIdOrIndex,
  );
  return saveTeamsConfig(nextTeams, options);
}

/**
 * UI action "reset to current standard-team": atomically replaces teams.json
 * with `DEFAULT_LOGICAL_TEAMS` and clears any pending migration issue report.
 */
export async function resetTeamsToStandard(
  options: TeamStoreOptions = {},
): Promise<SavedTeamsResult> {
  const cloned = z.array(TeamTopologySchema).parse(DEFAULT_LOGICAL_TEAMS);
  const paths = resolveTeamsConfigPaths(options);
  const saved = await writeTeamsFileAtomic(cloned, options);
  await rm(paths.migrationReportPath, { force: true });
  return saved;
}
