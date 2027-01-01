import {
  createElement,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  useSubscription,
  useWorkspace,
  type PluginSubscriptionState,
} from "@getpaseo/plugin/client";
import type { PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import { orchRunEventsSubscription } from "../shared/rpc.js";
import type { OrchEvent } from "../shared/contracts.js";

// AUD-09/32/34/47: single source of truth for client query keys, workspace root
// normalisation, serverId resolution and live run event subscriptions.
// All run list query/invalidation keys share the ["orchestrator", "runs"] prefix so
// invalidating the prefix covers both includeClosed variants.

export const QUERY_SCOPE = "orchestrator";

export function runsListKey(includeClosed: boolean) {
  return [QUERY_SCOPE, "runs", includeClosed ? "all" : "open"] as const;
}

export function runDetailKey(runId: string) {
  return [QUERY_SCOPE, "run", runId] as const;
}

export function sharedNoteKey(runId: string, key: string) {
  return [QUERY_SCOPE, "note", runId, key] as const;
}

export function teamsKey() {
  return [QUERY_SCOPE, "teams"] as const;
}

export function routesKey() {
  return [QUERY_SCOPE, "routes"] as const;
}

export function catalogKey() {
  return [QUERY_SCOPE, "catalog"] as const;
}

export function skillsKey(workspaceId?: string) {
  return [QUERY_SCOPE, "skills", workspaceId ?? null] as const;
}

export function logsKey(params?: {
  level?: string;
  scope?: string;
  runId?: string;
  search?: string;
  limit?: number;
}) {
  return [QUERY_SCOPE, "logs", params ?? {}] as const;
}

/** Normalise path separators and trailing slashes; only Windows drive-letter
 *  paths (C:\..., C:/...) fold case. Linux/Unix paths keep their exact case. */
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:/;
export function normalizeRoot(input: string): string {
  const normalized = input.replace(/\\/g, "/").replace(/\/+$/, "");
  return WINDOWS_DRIVE_PATH.test(normalized) ? normalized.toLowerCase() : normalized;
}

/** Catalog host rows may come from `orch.catalog` (hostId) or test fixtures (id).
 *  Match all common identifiers so downstream callers can pass catalog.hosts directly. */
export interface CatalogHostLike {
  readonly id?: string;
  readonly hostId?: string;
  readonly label?: string;
  readonly serverId?: string | null;
}

/** AUD-10: local navigation must omit serverId; remote hosts resolve to their
 *  native Paseo serverId. Unknown/unresolved hosts also return undefined rather
 *  than passing a display label as a serverId. */
export function resolveServerId(
  hostId: string | undefined,
  catalogHosts: readonly CatalogHostLike[] = [],
): string | undefined {
  if (hostId === undefined || hostId.length === 0 || hostId === "local") {
    return undefined;
  }
  const host = catalogHosts.find(
    (entry) => entry.id === hostId || entry.hostId === hostId || entry.label === hostId,
  );
  const serverId = host?.serverId;
  return serverId !== undefined && serverId !== null && serverId.length > 0
    ? serverId
    : undefined;
}

const NO_WORKSPACE_REF = "__orchestrator_no_workspace__";

function selectWorkspaceRoots(workspace: PluginWorkspaceSnapshot): readonly string[] {
  const roots: string[] = [];
  for (const candidate of [workspace.projectRootPath, workspace.directory]) {
    if (!candidate) continue;
    const normalized = normalizeRoot(candidate);
    if (normalized.length > 0 && !roots.includes(normalized)) {
      roots.push(normalized);
    }
  }
  return roots;
}

export interface WorkspaceRootsResult {
  readonly ready: boolean;
  readonly roots: readonly string[];
}

/** Order runs with active (non-closed) runs first, newest updatedAt first
 *  within each group. Closed runs are terminal history and only surface when
 *  the workspace has no active run. Does not mutate the input array. */
export function sortRunsActiveFirst<T extends { status: string; updatedAt: number }>(
  runs: readonly T[],
): T[] {
  return [...runs].sort((a, b) => {
    const aClosed = a.status === "closed" || a.status === "aborted" ? 1 : 0;
    const bClosed = b.status === "closed" || b.status === "aborted" ? 1 : 0;
    if (aClosed !== bClosed) return aClosed - bClosed;
    return b.updatedAt - a.updatedAt;
  });
}

/** Pick the preferred run for a workspace: active runs first (updatedAt desc),
 *  falling back to the most recently updated closed run when no active run
 *  matches. Never falls back to unrelated workspaces while roots are not
 *  ready; roots match via normalizeRoot. */
export function selectPreferredWorkspaceRun<
  T extends { repoRoot: string; status: string; updatedAt: number },
>(
  runs: readonly T[],
  workspaceRoots: WorkspaceRootsResult,
): T | undefined {
  if (!workspaceRoots.ready || workspaceRoots.roots.length === 0) return undefined;
  const normalizedRoots = workspaceRoots.roots.map(normalizeRoot);
  return sortRunsActiveFirst(runs).find((run) =>
    normalizedRoots.includes(normalizeRoot(run.repoRoot)),
  );
}

/** AUD-32: select only the workspace root strings (shallow-stable selector), and
 *  never fall back to all runs while the workspace is loading/missing. */
export function useWorkspaceRoots(workspaceId: string | null | undefined): WorkspaceRootsResult {
  const hasWorkspace =
    typeof workspaceId === "string" && workspaceId.trim().length > 0;
  // useWorkspace must always be called unconditionally (Rules of Hooks). The
  // synthetic ref has no workspace entry, so loading/null yields a null selection.
  const roots = useWorkspace(hasWorkspace ? workspaceId : NO_WORKSPACE_REF, selectWorkspaceRoots);
  if (!hasWorkspace || roots === null) {
    return { ready: false, roots: [] };
  }
  return { ready: true, roots };
}

export type RunEventsLiveStatus = "idle" | PluginSubscriptionState["status"];

const DEFAULT_DEBOUNCE_MS = 400;
const SEEN_LIMIT = 2000;

function normalizeRunId(runId: string | null | undefined): string | null {
  return typeof runId === "string" && runId.trim().length > 0 ? runId : null;
}

function addSeen(seen: Set<string>, key: string): void {
  seen.add(key);
  if (seen.size > SEEN_LIMIT) {
    const oldest = seen.values().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
}

export interface RunEventsSubscriberProps {
  readonly runId: string | null | undefined;
  readonly debounceMs?: number;
  readonly onEvent?: (event: OrchEvent) => void;
  readonly onStatusChange?: (status: RunEventsLiveStatus) => void;
}

function RunEventsIdle({
  onStatusChange,
}: {
  onStatusChange?: (status: RunEventsLiveStatus) => void;
}): null {
  const statusRef = useRef(onStatusChange);
  statusRef.current = onStatusChange;
  useEffect(() => {
    statusRef.current?.("idle");
  }, []);
  return null;
}

interface MountedRunEventsSubscriberProps extends RunEventsSubscriberProps {
  readonly runId: string;
}

function MountedRunEventsSubscriber({
  runId,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  onEvent,
  onStatusChange,
}: MountedRunEventsSubscriberProps): null {
  const queryClient = useQueryClient();
  const seenRef = useRef<Set<string>>(new Set());
  const pendingRunsRef = useRef<Set<string>>(new Set());
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const onStatusRef = useRef(onStatusChange);
  onStatusRef.current = onStatusChange;
  const debounce =
    Number.isFinite(debounceMs) && debounceMs >= 0 ? debounceMs : DEFAULT_DEBOUNCE_MS;

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      pendingRunsRef.current.clear();
    };
  }, []);

  const scheduleInvalidation = (eventRunId: string): void => {
    pendingRunsRef.current.add(eventRunId);
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    // AUD-34: trailing debounce so bursts of events collapse into one query invalidation.
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      const runIds = [...pendingRunsRef.current];
      pendingRunsRef.current.clear();
      for (const id of runIds) {
        void queryClient.invalidateQueries({ queryKey: runDetailKey(id) });
      }
      void queryClient.invalidateQueries({ queryKey: [QUERY_SCOPE, "runs"] });
    }, debounce);
  };

  const handleEvent = (event: OrchEvent): void => {
    if (event.runId !== runId) return;
    const dedupeKey = `${event.runId}:${event.seq}`;
    if (seenRef.current.has(dedupeKey)) return;
    addSeen(seenRef.current, dedupeKey);
    onEventRef.current?.(event);
    scheduleInvalidation(event.runId);
  };

  const subscription = useSubscription(orchRunEventsSubscription, { runId }, handleEvent);
  useEffect(() => {
    onStatusRef.current?.(subscription.status);
  }, [subscription.status]);

  return null;
}

/** AUD-07/34: mount useSubscription only when runId is non-empty (never pass
 *  an empty run id to the zod-validated subscription input). Deduplicates by
 *  runId:seq and invalidates run queries with a 400ms trailing debounce. */
export function RunEventsSubscriber(props: RunEventsSubscriberProps): ReactElement | null {
  const runId = normalizeRunId(props.runId);
  if (runId === null) {
    return createElement(RunEventsIdle, { onStatusChange: props.onStatusChange });
  }
  return createElement(MountedRunEventsSubscriber, {
    ...props,
    key: runId,
    runId,
  });
}

export interface RunEventsLiveOptions {
  readonly debounceMs?: number;
  readonly maxEvents?: number;
  readonly onEvent?: (event: OrchEvent) => void;
  readonly onStatusChange?: (status: RunEventsLiveStatus) => void;
}

export interface RunEventsLiveResult {
  readonly events: readonly OrchEvent[];
  readonly liveEvents: readonly OrchEvent[];
  readonly status: RunEventsLiveStatus;
  readonly liveStatus: RunEventsLiveStatus;
  /** Render this element in the component tree; it owns the conditional hook mounting. */
  readonly subscriber: ReactElement;
}

const DEFAULT_MAX_EVENTS = 200;

/** Shared live-events hook: returns the buffered, de-duplicated event list and
 *  connection status while `subscriber` performs the guarded subscription and
 *  debounced query invalidation. Callers must render `subscriber`.
 *
 *  Usage:
 *    const live = useRunEventsLive(effectiveRunId);
 *    return createElement(Fragment, null, live.subscriber, ...badge using live.status...)
 */
export function useRunEventsLive(
  runId: string | null | undefined,
  options: RunEventsLiveOptions = {},
): RunEventsLiveResult {
  const normalizedRunId = normalizeRunId(runId);
  const maxEvents = Math.max(0, Math.floor(options.maxEvents ?? DEFAULT_MAX_EVENTS));
  const onEventRef = useRef(options.onEvent);
  onEventRef.current = options.onEvent;
  const onStatusRef = useRef(options.onStatusChange);
  onStatusRef.current = options.onStatusChange;

  const [events, setEvents] = useState<readonly OrchEvent[]>([]);
  const [status, setStatus] = useState<RunEventsLiveStatus>("idle");

  useEffect(() => {
    setEvents([]);
  }, [normalizedRunId]);

  const handleEvent = useCallback(
    (event: OrchEvent) => {
      onEventRef.current?.(event);
      if (maxEvents <= 0) return;
      setEvents((previous) => {
        if (
          previous.some(
            (item) => item.runId === event.runId && item.seq === event.seq,
          )
        ) {
          return previous;
        }
        if (previous.length >= maxEvents) {
          return [...previous.slice(previous.length - maxEvents + 1), event];
        }
        return [...previous, event];
      });
    },
    [maxEvents],
  );

  const handleStatus = useCallback((next: RunEventsLiveStatus) => {
    setStatus(next);
    onStatusRef.current?.(next);
  }, []);

  const subscriber = createElement(RunEventsSubscriber, {
    key: normalizedRunId ?? "idle",
    runId: normalizedRunId,
    debounceMs: options.debounceMs,
    onEvent: handleEvent,
    onStatusChange: handleStatus,
  });

  return {
    events,
    liveEvents: events,
    status,
    liveStatus: status,
    subscriber,
  };
}
