import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import {
  DEFAULT_LOGICAL_TEAMS,
  DEFAULT_STANDARD_TEAM,
  TeamTopologySchema,
  WorkspaceTeamConfigSchema,
  type TeamTopology,
  type WorkspaceTeamConfig,
} from "./contracts.js";

export { DEFAULT_LOGICAL_TEAMS, DEFAULT_STANDARD_TEAM };

/**
 * Paseo host settings document `teams` (mirrors `<configDir>/teams.json`).
 * Stores the flat logical team templates shared by this host's UI/engine.
 * Legacy `logical-teams` / `host-routes` documents are migrated and retired.
 */
export const TeamsSettingsSchema = z.object({
  teams: z.array(TeamTopologySchema),
});
export type TeamsSettings = z.infer<typeof TeamsSettingsSchema>;

export const teamsSettings = defineSettings({
  id: "teams",
  scope: "host",
  version: 1,
  schema: TeamsSettingsSchema,
});

/** Paseo workspace metadata key storing the authoritative per-workspace team config. */
export const WORKSPACE_TEAM_METADATA_KEY = "orchestrator.teamConfig";

/** Local plugin cache file schema (`configDir/workspace-teams.json`). */
export const WorkspaceTeamsCacheSchema = z.object({
  version: z.literal(1),
  workspaces: z.record(z.string(), WorkspaceTeamConfigSchema),
});
export type WorkspaceTeamsCache = z.infer<typeof WorkspaceTeamsCacheSchema>;

/** Result of reading a workspace team config (metadata or cache fallback). */
export type WorkspaceTeamReadResult = {
  config: WorkspaceTeamConfig | null;
  revision: string | null;
};

/** Result of saving/clearing a workspace team config. */
export type WorkspaceTeamSaveResult = WorkspaceTeamReadResult;

/** Safely parse a Paseo workspace metadata record into a workspace team config. */
export function parseWorkspaceTeamMetadata(
  metadata: unknown,
): WorkspaceTeamConfig | null {
  if (metadata === null || typeof metadata !== "object") return null;
  const raw = (metadata as Record<string, unknown>)[WORKSPACE_TEAM_METADATA_KEY];
  if (raw === null || raw === undefined) return null;
  const parsed = WorkspaceTeamConfigSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export const DEFAULT_LOGICAL_TEAMS_SETTINGS: TeamsSettings = {
  teams: DEFAULT_LOGICAL_TEAMS,
};
export const DEFAULT_TEAMS_SETTINGS: TeamsSettings = DEFAULT_LOGICAL_TEAMS_SETTINGS;
