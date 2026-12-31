import type {
  PluginButtonRegistration,
  PluginClientContext,
  PluginText,
} from "@getpaseo/plugin/client";
import { z } from "zod";
import {
  CaptainGateSelect,
  CaptainModeSelect,
  CaptainTeamSelect,
} from "./client/chrome/CaptainToggle.js";
import {
  createCaptainStandbyFooter,
  createRunPill,
} from "./client/chrome/RunPill.js";
import {
  RUNS_SCREEN_ID,
  SidebarEntry,
  TEAMS_SCREEN_ID,
} from "./client/chrome/SidebarEntry.js";
import { OrchestratorPanel } from "./client/command-center/OrchestratorPanel.js";
import { setOrchestratorPaseoApi } from "./client/hooks/useOrchestratorState.js";
import { messages, resolveUiLocale, tKey } from "./client/i18n.js";
import { InboxCard } from "./client/inbox/InboxCard.js";
import {
  ORCH_INBOX_KIND,
  ORCH_INBOX_VERSION,
} from "./client/inbox/parseInbox.js";
import {
  clearInboxNavigator,
  createInboxNavigator,
  setInboxNavigator,
} from "./client/inbox/runtime.js";
import { inboxRenderDataSchema } from "./client/inbox/schema.js";
import { createInboxTimelineTransformer } from "./client/inbox/transformer.js";
import { RunsScreen } from "./client/screens/RunsScreen.js";
import { TeamsScreen } from "./client/screens/TeamsScreen.js";
import { McpSettingsScreen } from "./client/screens/McpSettingsScreen.js";
import {
  orchCatalogRpc,
  orchRunControlRpc,
  orchRunDetailRpc,
  orchWakeRpc,
} from "./shared/rpc.js";

/** Unified 5-in-1 workspace panel id (Paseo qualifies it as `<pluginId>/<panelId>`). */
export const ORCHESTRATOR_PANEL_ID = "orchestrator";
/** Workspace header toggle button id. */
export const HEADER_TOGGLE_BUTTON_ID = "toggle-orchestrator";

const orchestratorPanelParamsSchema = z.object({
  tab: z.enum(["tasks", "members", "deliver", "activity"]).optional(),
  taskId: z.string().optional(),
  runId: z.string().optional(),
});

/**
 * Paseo client contribution for Orchestrator (M2 unified command center).
 *
 * Registers:
 * - Two global screens (`teams`, `runs`)
 * - One unified workspace panel (`orchestrator`) with `tab` / `taskId` / `runId` params
 * - One per-workspace header button (`toggle-orchestrator`) via `client.addHeaderButton`
 * - Sidebar entry (`sidebar`), composer Run pill (`run-pill`), Captain composer items
 * - Inbox timeline transformer & renderer (`orch-inbox`)
 * - Three Command Center items (`open-orchestrator`, `open-teams`, `gc-worktrees`)
 */
export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void> = [];
  const headerButtons = new Map<string, PluginButtonRegistration<PluginText>>();
  let disposed = false;

  // Expose the plugin's single Paseo client handle to client-side standby
  // Captain detection (cleared on plugin unload).
  if (client.paseo) {
    setOrchestratorPaseoApi(client.paseo as never);
    cleanups.push(() => setOrchestratorPaseoApi(null));
  }

  // Wake the plugin server on client load so live Paseo capture and cold-start
  // reconciliation run even before any panel/screen is opened.
  if (typeof client.rpc === "function") {
    void client.rpc(orchWakeRpc, {}).catch(() => undefined);
  }

  const isOrchestratorPanelId = (panelId: string): boolean =>
    panelId === ORCHESTRATOR_PANEL_ID ||
    panelId.endsWith(`/${ORCHESTRATOR_PANEL_ID}`);

  const openOrchestratorPanel = (
    workspaceId: string,
    params?: {
      tab?: "tasks" | "members" | "deliver" | "activity";
      taskId?: string;
      runId?: string;
    },
  ): void => {
    if (typeof client.workspaceLayout === "function") {
      try {
        client.workspaceLayout(workspaceId).open(
          params
            ? { panelId: ORCHESTRATOR_PANEL_ID, params }
            : { panelId: ORCHESTRATOR_PANEL_ID },
          { placement: { type: "explorer" } },
        );
        return;
      } catch {
        // Fall through to the Runs screen fallback.
      }
    }
    if (typeof client.openScreen === "function") {
      client.openScreen({ screenId: RUNS_SCREEN_ID });
    }
  };

  const toggleOrchestratorPanel = (workspaceId: string): void => {
    if (typeof client.workspaceLayout === "function") {
      try {
        const layout = client.workspaceLayout(workspaceId);
        if (typeof layout.get === "function" && typeof layout.close === "function") {
          const state = layout.get();
          const tabs = Array.isArray(state?.tabs) ? state.tabs : [];
          const panes = Array.isArray(state?.panes) ? state.panes : [];
          const existing = tabs.find((tab) => isOrchestratorPanelId(tab.panelId));
          if (existing) {
            const pane = existing.paneId
              ? panes.find((entry) => entry.id === existing.paneId)
              : undefined;
            const isExplorerVisibleActive =
              pane?.kind === "explorer" &&
              pane.activeTabId === existing.id &&
              state.explorer?.visible !== false;
            const isFocused = state.focusedTabId === existing.id;
            if (isFocused || isExplorerVisibleActive) {
              layout.close(existing.id);
              return;
            }
          }
        }
        layout.open(
          { panelId: ORCHESTRATOR_PANEL_ID },
          { placement: { type: "explorer" } },
        );
        return;
      } catch {
        // Fall through to the Runs screen fallback.
      }
    }
    if (typeof client.openScreen === "function") {
      client.openScreen({ screenId: RUNS_SCREEN_ID });
    }
  };

  const ensureHeaderButton = (workspaceId: string): void => {
    if (
      disposed ||
      !workspaceId ||
      typeof client.addHeaderButton !== "function" ||
      headerButtons.has(workspaceId)
    ) {
      return;
    }
    const registration = client.addHeaderButton({
      id: HEADER_TOGGLE_BUTTON_ID,
      workspaceId,
      button: {
        title: messages.message("header.toggleButton"),
        icon: "Cpu",
        behavior: {
          kind: "action",
          onPress: () => {
            toggleOrchestratorPanel(workspaceId);
          },
        },
      },
    });
    headerButtons.set(workspaceId, registration);
  };

  const removeHeaderButton = (workspaceId: string): void => {
    const existing = headerButtons.get(workspaceId);
    if (!existing) return;
    headerButtons.delete(workspaceId);
    try {
      existing.remove();
    } catch {
      // Best-effort header button cleanup.
    }
  };

  let unsubscribeWorkspaces: (() => void) | null = null;
  cleanups.push(() => {
    disposed = true;
    if (unsubscribeWorkspaces) {
      try {
        unsubscribeWorkspaces();
      } catch {
        // Best-effort workspace subscription cleanup.
      }
      unsubscribeWorkspaces = null;
    }
    for (const workspaceId of [...headerButtons.keys()]) {
      removeHeaderButton(workspaceId);
    }
    headerButtons.clear();
  });

  // Register per-workspace header buttons for all currently known workspaces,
  // and keep registrations synchronized with workspace lifecycle updates.
  if (typeof client.addHeaderButton === "function") {
    const registerFromCatalog = (): void => {
      if (disposed || typeof client.rpc !== "function") return;
      void client
        .rpc(orchCatalogRpc, {})
        .then((catalog) => {
          if (disposed || !Array.isArray(catalog?.workspaces)) return;
          for (const ws of catalog.workspaces) {
            if (ws && typeof ws.id === "string" && ws.id.length > 0) {
              ensureHeaderButton(ws.id);
            }
          }
        })
        .catch(() => undefined);
    };

    const listWorkspaces =
      typeof client.paseo?.workspaces?.list === "function"
        ? () => client.paseo.workspaces.list()
        : null;
    if (listWorkspaces) {
      void listWorkspaces()
        .then((result) => {
          if (disposed) return;
          const entries = result?.entries;
          if (!Array.isArray(entries)) {
            registerFromCatalog();
            return;
          }
          for (const item of entries) {
            if (
              item &&
              typeof item.id === "string" &&
              item.id.length > 0 &&
              !item.archivingAt
            ) {
              ensureHeaderButton(item.id);
            }
          }
        })
        .catch(() => {
          registerFromCatalog();
        });
    } else {
      registerFromCatalog();
    }

    if (typeof client.paseo?.workspaces?.subscribe === "function") {
      try {
        const unsub = client.paseo.workspaces.subscribe((update) => {
          if (disposed || !update || typeof update !== "object") return;
          if (update.kind === "upsert") {
            const ws = update.workspace;
            if (!ws || typeof ws.id !== "string" || ws.id.length === 0) return;
            if (ws.archivingAt) {
              removeHeaderButton(ws.id);
            } else {
              ensureHeaderButton(ws.id);
            }
          } else if (update.kind === "remove") {
            if (typeof update.id === "string" && update.id.length > 0) {
              removeHeaderButton(update.id);
            }
          }
        });
        if (typeof unsub === "function") {
          unsubscribeWorkspaces = unsub;
        }
      } catch {
        // Best-effort subscription; initial list/catalog fallback still runs.
      }
    }
  }

  cleanups.push(
    client.addScreen({
      id: TEAMS_SCREEN_ID,
      title: messages.message("screen.teams"),
      Component: TeamsScreen,
    }),
  );
  cleanups.push(
    client.addScreen({
      id: RUNS_SCREEN_ID,
      title: messages.message("screen.orchestrator"),
      Component: RunsScreen,
    }),
  );

  cleanups.push(
    client.addWorkspacePanel({
      id: ORCHESTRATOR_PANEL_ID,
      title: messages.message("panel.orchestrator"),
      icon: "Layers",
      locations: ["explorer", "workspace"],
      minWidth: 360,
      params: orchestratorPanelParamsSchema,
      Component: OrchestratorPanel,
    }),
  );

  if (typeof client.addSettingsScreen === "function") {
    cleanups.push(client.addSettingsScreen({
      id: "mcp",
      title: messages.message("settings.title"),
      icon: "Settings",
      Component: McpSettingsScreen,
    }));
  }

  cleanups.push(
    client.addSidebarHeaderItem({
      id: "sidebar",
      title: messages.message("plugin.title"),
      Component: SidebarEntry,
    }),
  );

  const RunPillComponent = createRunPill({
    openOrchestratorPanel: (workspaceId, params) => {
      ensureHeaderButton(workspaceId);
      openOrchestratorPanel(workspaceId, params);
    },
    openTeamPanel: (workspaceId) => {
      ensureHeaderButton(workspaceId);
      openOrchestratorPanel(workspaceId);
    },
  });
  cleanups.push(
    client.addComposerPillItem({
      id: "run-pill",
      title: messages.message("pill.run"),
      Component: RunPillComponent,
    }),
  );

  if (typeof client.addChatFooterItem === "function") {
    const CaptainStandbyFooterComponent = createCaptainStandbyFooter({
      openOrchestratorPanel: (workspaceId, params) => {
        ensureHeaderButton(workspaceId);
        openOrchestratorPanel(workspaceId, params);
      },
      openTeamPanel: (workspaceId) => {
        ensureHeaderButton(workspaceId);
        openOrchestratorPanel(workspaceId);
      },
    });
    cleanups.push(
      client.addChatFooterItem({
        id: "captain-standby",
        Component: CaptainStandbyFooterComponent,
      }),
    );
  }

  if (typeof client.addComposerItem === "function") {
    cleanups.push(
      client.addComposerItem({
        id: "captain-team",
        Component: CaptainTeamSelect,
      }),
    );
    cleanups.push(
      client.addComposerItem({
        id: "captain-mode",
        Component: CaptainModeSelect,
      }),
    );
    cleanups.push(
      client.addComposerItem({
        id: "captain-gate",
        Component: CaptainGateSelect,
      }),
    );
  }

  cleanups.push(
    client.addCommandCenterItem({
      id: "open-orchestrator",
      title: messages.message("cmd.openOrchestrator"),
      icon: "Layers",
      keywords: ["orchestrator", "command", "center", "tasks", "deliver", "activity"],
      context: "workspace",
      onSelect: (context) => {
        ensureHeaderButton(context.workspace.id);
        try {
          context.workspaceLayout.open(
            { panelId: ORCHESTRATOR_PANEL_ID },
            { placement: { type: "explorer" } },
          );
        } catch (error) {
          console.error("[orchestrator] open-orchestrator command failed:", error);
          context.openScreen({ screenId: RUNS_SCREEN_ID });
        }
      },
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "open-teams",
      title: messages.message("cmd.openTeams"),
      icon: "Users",
      keywords: ["orchestrator", "teams", "routes", "profiles"],
      context: "global",
      onSelect: (context) => {
        context.openScreen({ screenId: TEAMS_SCREEN_ID });
      },
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "gc-worktrees",
      title: messages.message("cmd.gcWorktrees"),
      icon: "Trash2",
      keywords: ["orchestrator", "gc", "worktree", "cleanup"],
      context: "global",
      onSelect: async (context) => {
        const feedbackHost = context as unknown as {
          toast?: {
            show?: (message: string, options?: { variant?: string }) => void;
            error?: (message: string) => void;
          };
          notify?: (message: string, options?: { variant?: string }) => void;
        };
        const reportFeedback = (message: string, ok: boolean): void => {
          if (ok && typeof feedbackHost.toast?.show === "function") {
            feedbackHost.toast.show(message, { variant: "success" });
            return;
          }
          if (!ok && typeof feedbackHost.toast?.error === "function") {
            feedbackHost.toast.error(message);
            return;
          }
          if (!ok && typeof feedbackHost.toast?.show === "function") {
            feedbackHost.toast.show(message, { variant: "error" });
            return;
          }
          if (typeof feedbackHost.notify === "function") {
            feedbackHost.notify(message, { variant: ok ? "success" : "error" });
            return;
          }
          if (typeof context.openScreen === "function") {
            context.openScreen({
              screenId: RUNS_SCREEN_ID,
              params: { gcFeedback: message, gcOk: ok ? "true" : "false" },
            });
          }
        };

        const locale = resolveUiLocale(client.i18n?.locale);
        try {
          const result = await context.rpc(orchRunControlRpc, { action: "gc" });
          if (result.action === "gc") {
            const summary = tKey(locale, "runs.gcDone", {
              paths: result.removedPaths.length,
              branches: result.removedBranches.length,
            });
            reportFeedback(summary, true);
          }
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : String(error);
          const summary = tKey(locale, "runs.gcCommandFailed", { error: errMsg });
          console.error("[orchestrator] gc-worktrees command failed:", error);
          reportFeedback(summary, false);
        }
      },
    }),
  );

  if (
    typeof client.addTimelineTransformer === "function" &&
    typeof client.addTimelineRenderer === "function"
  ) {
    const inboxNav = createInboxNavigator({
      openScreen:
        typeof client.openScreen === "function"
          ? (input) => client.openScreen(input)
          : undefined,
      workspaceLayout:
        typeof client.workspaceLayout === "function"
          ? (workspaceId) => client.workspaceLayout(workspaceId)
          : undefined,
      rpc:
        typeof client.rpc === "function"
          ? (input) => client.rpc(orchRunDetailRpc, input)
          : undefined,
    });
    cleanups.push(
      client.addTimelineTransformer(createInboxTimelineTransformer()),
    );
    cleanups.push(
      client.addTimelineRenderer({
        kind: ORCH_INBOX_KIND,
        version: ORCH_INBOX_VERSION,
        schema: inboxRenderDataSchema,
        Component: InboxCard,
      }),
    );
    setInboxNavigator(inboxNav);
    cleanups.push(() => clearInboxNavigator());
  }

  return () => {
    for (const dispose of cleanups.splice(0).reverse()) {
      try {
        dispose();
      } catch {
        // Best-effort cleanup during plugin unload.
      }
    }
  };
}
