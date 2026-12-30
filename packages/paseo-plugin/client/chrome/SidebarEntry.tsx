import { useTranslation, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { messages } from "../i18n.js";

/** Screen IDs shared by SidebarEntry, RunPill and the plugin client contribution. */
export const TEAMS_SCREEN_ID = "teams";
export const RUNS_SCREEN_ID = "runs";

/**
 * Two sidebar rows in one Paseo sidebar item: Orchestrator (Runs) and Teams.
 * Labels are localized through Paseo's `useTranslation` runtime.
 */
export function SidebarEntry({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const { t } = useTranslation(messages);
  const screenId = currentScreen?.screenId ?? null;
  return (
    <>
      <SidebarRow
        id="orchestrator"
        icon="Workflow"
        label={t("sidebar.orchestrator")}
        active={screenId === RUNS_SCREEN_ID}
        onPress={() => openScreen({ screenId: RUNS_SCREEN_ID })}
      />
      <SidebarRow
        id="teams"
        icon="Users"
        label={t("sidebar.teams")}
        active={screenId === TEAMS_SCREEN_ID}
        onPress={() => openScreen({ screenId: TEAMS_SCREEN_ID })}
      />
    </>
  );
}

export default SidebarEntry;
