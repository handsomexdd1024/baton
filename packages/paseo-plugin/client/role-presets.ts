import type {
  LogicalTeamSummary,
  SelectableEscalatorMode,
} from "../shared/ui-contracts.js";

/** Actual collaboration modes selectable before launch, not model tiers. */
export const ROLE_PRESET_MODES = [
  "delegation",
  "team",
  "contract",
] as const satisfies readonly SelectableEscalatorMode[];

export interface LaunchRolePreset {
  readonly roles: readonly string[];
}

/** Per-role enabledInModes is the single source of launch membership. */
export function resolveLaunchRolePreset(
  team: Pick<LogicalTeamSummary, "roles">,
  mode: SelectableEscalatorMode,
): LaunchRolePreset {
  return {
    roles: team.roles
      .filter((role) => role.enabledInModes.includes(mode))
      .map((role) => role.id),
  };
}
