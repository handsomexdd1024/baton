import { RUNS_SCREEN_ID } from "../chrome/SidebarEntry.js";
import { orchRunDetailRpc } from "../../shared/rpc.js";

/** Unified workspace panel id hosting the Activity tab (replaces legacy "board" panel). */
export const INBOX_BOARD_PANEL_ID = "orchestrator";
export const INBOX_ORCHESTRATOR_PANEL_ID = "orchestrator";

export interface InboxNavigator {
  canOpen: boolean;
  canOpenRun: boolean;
  canOpenBoard: boolean;
  openRun: (runId: string) => boolean;
  openBoard?: (runId: string) => Promise<boolean>;
}

export interface InboxNavigatorHost {
  openScreen?: (input: {
    screenId: string;
    params?: Record<string, string>;
  }) => void;
  workspaceLayout?: (workspaceId: string) => {
    open: (
      target: { panelId: string; params?: Record<string, string> },
      options?: { placement?: { type: "explorer" } },
    ) => void;
  };
  rpc?: (input: { runId: string }) => Promise<unknown>;
}

let currentNav: InboxNavigator | null = null;

function readWorkspaceId(detail: unknown): string | null {
  if (!detail || typeof detail !== "object") return null;
  const rec = detail as { run?: unknown };
  if (!rec.run || typeof rec.run !== "object") return null;
  const run = rec.run as { captainRef?: unknown };
  if (!run.captainRef || typeof run.captainRef !== "object") return null;
  const wsId = (run.captainRef as { workspaceId?: unknown }).workspaceId;
  return typeof wsId === "string" && wsId.length > 0 ? wsId : null;
}

/**
 * Build a navigation bridge from whichever host capabilities exist. Older
 * hosts without timeline/navigation APIs simply yield `null` (or a run-only
 * bridge) so the card can hide unavailable actions without throwing.
 */
export function createInboxNavigator(
  host: InboxNavigatorHost,
): InboxNavigator | null {
  const openScreen =
    typeof host.openScreen === "function" ? host.openScreen : undefined;
  const layout =
    typeof host.workspaceLayout === "function"
      ? host.workspaceLayout
      : undefined;
  const rpc = typeof host.rpc === "function" ? host.rpc : undefined;

  const canRun = openScreen !== undefined;
  const canBoardPanel = layout !== undefined && rpc !== undefined;
  const canBoard = openScreen !== undefined || canBoardPanel;
  if (!canRun && !canBoard) return null;

  const openRun = (runId: string): boolean => {
    if (!openScreen) return false;
    openScreen({ screenId: RUNS_SCREEN_ID, params: { runId } });
    return true;
  };

  let openBoard: ((runId: string) => Promise<boolean>) | undefined;
  if (canBoardPanel) {
    openBoard = async (runId: string): Promise<boolean> => {
      try {
        const detail = await rpc({ runId });
        const workspaceId = readWorkspaceId(detail);
        if (workspaceId) {
          layout(workspaceId).open(
            {
              panelId: INBOX_ORCHESTRATOR_PANEL_ID,
              params: { tab: "activity", runId },
            },
            { placement: { type: "explorer" } },
          );
          return true;
        }
      } catch {
        // Fall through to the primary runs screen.
      }
      return openRun(runId);
    };
  }

  return {
    canOpen: canBoard,
    canOpenRun: canRun,
    canOpenBoard: canBoard,
    openRun,
    ...(openBoard ? { openBoard } : {}),
  };
}

export function setInboxNavigator(nav: InboxNavigator | null): void {
  currentNav = nav;
}

export function clearInboxNavigator(): void {
  currentNav = null;
}

export function getInboxNavigator(): InboxNavigator | null {
  return currentNav;
}

export function hasInboxNavigator(): boolean {
  return currentNav !== null && currentNav.canOpen;
}

/** Whether the primary runs-screen action can actually navigate. */
export function canOpenInboxRun(): boolean {
  return currentNav !== null && currentNav.canOpen && currentNav.canOpenRun;
}

/** Whether the comm-feed board action can actually navigate. */
export function canOpenInboxBoard(): boolean {
  return currentNav !== null && currentNav.canOpen && currentNav.canOpenBoard;
}

/** Primary action: open the runs screen focused on this run id. */
export function openInboxRun(runId: string): boolean {
  const nav = currentNav;
  if (!nav || !nav.canOpen || !nav.canOpenRun || !runId) return false;
  try {
    return nav.openRun(runId);
  } catch {
    return false;
  }
}

/**
 * Optional comm-feed panel action: resolve the run's workspace and open the
 * board panel there; fall back to the runs screen when that is unavailable.
 */
export async function openInboxBoard(runId: string): Promise<boolean> {
  const nav = currentNav;
  if (!nav || !nav.canOpen || !runId) return false;
  if (nav.openBoard) {
    try {
      return await nav.openBoard(runId);
    } catch {
      // Fall back to the runs screen below.
    }
  }
  if (!nav.canOpenRun) return false;
  try {
    return nav.openRun(runId);
  } catch {
    return false;
  }
}

/** Convenience contract lookup for hosts wiring the bridge. */
export const INBOX_NAVIGATION_RPC = orchRunDetailRpc;
