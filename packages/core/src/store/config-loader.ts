import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { TeamTopologySchema, type TeamTopology } from "@baton/protocol";
import { parse as parseYaml } from "yaml";

export const BATON_DIR = ".baton";
export const LEGACY_DIR = ".orchestrator";
const BATON_TEAMS_DIR = path.join(BATON_DIR, "teams");
const LEGACY_TEAMS_DIR = path.join(LEGACY_DIR, "teams");
const BATON_CONFIG_SUBDIR = path.join(".config", "baton");
const LEGACY_CONFIG_SUBDIR = path.join(".config", "orchestrator");
const TEAM_FILE_PATTERN = /\.(yaml|yml|json)$/i;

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

function expandHome(input: string, home = homedir()): string {
  if (input === "~") return home;
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(home, input.slice(2));
  }
  return input;
}

/**
 * Resolve the global Baton configuration directory:
 * 1. `BATON_CONFIG_DIR` env override
 * 2. existing `<home>/.config/baton`
 * 3. default `<home>/.config/baton`
 */
export function resolveConfigDir(options: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
} = {}): string {
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();
  const batonOverride = env.BATON_CONFIG_DIR?.trim();
  if (batonOverride) return path.resolve(expandHome(batonOverride, home));
  const orchOverride = env.ORCH_CONFIG_DIR?.trim();
  if (orchOverride) return path.resolve(expandHome(orchOverride, home));
  const batonDir = path.join(home, BATON_CONFIG_SUBDIR);
  if (existsSync(batonDir)) return path.resolve(batonDir);
  return path.resolve(batonDir);
}

/**
 * Resolve the workspace logical teams directory:
 * `<repoRoot>/.baton/teams` -> legacy `<repoRoot>/.orchestrator/teams` (when present)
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
 * Load logical team templates from the repo-local teams directory. Every
 * `.yaml` / `.yml` / `.json` file validates independently so one broken
 * template cannot block healthy ones. Missing directory -> empty catalog.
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
