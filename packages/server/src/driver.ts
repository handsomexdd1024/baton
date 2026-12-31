import type { RoleRouteEndpoint } from "@baton/core";
import type { AgentRef, TransportMode } from "@baton/protocol";

export type TargetOs = "linux" | "macos" | "windows" | "unknown";
export type ProviderErrorTrigger = "RATE_LIMIT" | "QUOTA" | "TIMEOUT" | "SERVER" | "AUTH";

export interface HostInfo {
  hostId: string;
  label: string;
  online: boolean;
  os: TargetOs;
  capabilities: string[];
  /** Native Paseo host registration ID (present for registered remote hosts). */
  registrationId?: string;
  /** Native Paseo host metadata key-value pairs (`hosts.json` / `paseo.hosts`). */
  metadata?: Record<string, string>;
}

export interface ProviderCatalogEntry {
  hostId: string;
  provider: string;
  ready: boolean;
  models: { id: string; label: string; thinkingOptions?: { id: string }[] }[];
  capabilities: {
    supportsReasoningEffort: boolean;
    supportsToolPolicies: boolean;
    supportsMcpServers: boolean;
    supportsAppendSystemPrompt: boolean;
    supportsReadOnlySandbox?: boolean;
  };
}

export interface SpawnAgentSpec {
  runId: string;
  role: string;
  hostId: string;
  workspaceId?: string;
  parentAgentId?: string;
  title?: string;
  cwd: string | null;
  endpoint: RoleRouteEndpoint;
  systemPrompt: string;
  initialPrompt: string;
  env: Record<string, string>;
  labels: Record<string, string>;
  mcpEndpoint?: { url: string; bearerToken: string; artifactsUrl: string };
  transportMode: TransportMode;
  /** Effective file/command policy derived from role permissions + task kind. */
  effectivePermissions?: {
    permissions: "read-only" | "write";
    allowBash: boolean;
  };
  /** Present for roles bound to a native host Agent Profile. */
  profile?: ResolvedAgentProfile;
  /**
   * The local `agent.open.before` appendSystemPrompt hook should append the
   * Baton member prompt instead of the driver persisting it in config.
   */
  appendMemberPromptViaHook?: boolean;
}

/**
 * Native host Agent Profile launch values copied from
 * `api.config.get().config.agentProfiles`. The host create API has no
 * `profileId` parameter, so Baton expands these fields itself.
 */
export interface ResolvedAgentProfileLaunchConfig {
  /** Native Paseo launch `provider` (provider or provider/model). */
  provider: string;
  thinkingOptionId?: string;
  modeId?: string;
  featureValues?: Record<string, unknown>;
  options?: Record<string, unknown>;
  /** Native tool policy from the chosen host profile; Baton has no model fallback. */
  toolPolicy?: unknown;
  /** Creation-only profile system prompt; Baton appends its own prompt. */
  systemPrompt?: string;
  /** Optional host-profile MCP extension; never contains Baton's key. */
  mcpServers?: Record<string, unknown>;
}

export interface ResolvedAgentProfile {
  id: string;
  hostId: string;
  provider: string;
  model?: string;
  launch: ResolvedAgentProfileLaunchConfig;
}

export type HostAgentEvent =
  | { type: "turn_finished"; agentRef: AgentRef; at: number; lastText?: string }
  | { type: "turn_canceled"; agentRef: AgentRef; reason?: string; at: number }
  | { type: "permission_waiting"; agentRef: AgentRef; reason: string; at: number }
  | { type: "agent_closed"; agentRef: AgentRef; at: number }
  | {
      type: "provider_error";
      agentRef: AgentRef;
      trigger: ProviderErrorTrigger;
      message: string;
      at: number;
    }
  | { type: "host_status_changed"; hostId: string; online: boolean; at: number };

export type BusyDeliveryBehavior = "queue" | "steer" | "interrupt";

export interface SendMessageOpts {
  queueIfBusy: boolean;
  /**
   * Delivery behavior when the target agent already has an active running turn.
   * Defaults to `"queue"` when omitted.
   * - `"steer"`: inject mid-turn on steering-capable providers (e.g. DSH), or safely queue on non-steering providers.
   * - `"interrupt"`: interrupt/replace the running turn immediately.
   * - `"queue"`: wait for the running turn to finish.
   */
  busyBehavior?: BusyDeliveryBehavior;
  /** Optional sender agentId (e.g. Captain's agentId) so Paseo treats agent steers without overriding human queues. */
  sourceAgentId?: string;
}

export interface AgentActivityItem {
  seq: number;
  at: number;
  kind:
    | "thinking"
    | "assistant_message"
    | "tool_call"
    | "tool_result"
    | "user_message"
    | "error";
  name?: string;
  status?: string;
  text: string;
}

export interface AgentActivitySnapshot {
  activities: AgentActivityItem[];
  latestSeqEnd: number | null;
  activeTurnId: string | null;
  contextTokens: number | null;
  hasCompletedNonErrorToolCallInTail: boolean;
  truncated: boolean;
}

export interface StatelessTriageRequest {
  /** Target host ID bound to `TierRouteSpec.host` (defaults to `"local"`). */
  hostId: string;
  endpoint: RoleRouteEndpoint;
  /** Expanded native profile for profile-bound triage roles. */
  profile?: ResolvedAgentProfile;
  /**
   * Captain's native Paseo workspace id. When present and resolvable to a
   * project, the sidecar runs inside a temporary background workspace bound to
   * that project instead of creating a new top-level project.
   */
  workspaceId?: string;
  systemPrompt: string;
  userPayload: string;
  outputSchema: Record<string, unknown>;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface HostDriver {
  readonly name: string;
  listHosts(): Promise<HostInfo[]>;
  listProviders(hostId?: string): Promise<ProviderCatalogEntry[]>;
  /** Expand a host-native Agent Profile by id from the selected host config. */
  resolveAgentProfile?(hostId: string, profileId: string): Promise<ResolvedAgentProfile>;
  spawnAgent(
    spec: SpawnAgentSpec,
  ): Promise<{ agentRef: AgentRef; degraded: string[] }>;
  sendMessage(
    agentRef: AgentRef,
    text: string,
    opts: SendMessageOpts,
  ): Promise<boolean>;
  abortAgent(agentRef: AgentRef): Promise<void>;
  archiveAgent(agentRef: AgentRef): Promise<void>;
  getAgentState(
    agentRef: AgentRef,
  ): Promise<"idle" | "working" | "attention" | "closed" | "offline">;
  /**
   * Optional hook returning the live context token count for an agent instance.
   * Used by Gate 4 of idle reuse eligibility; returning null/undefined treats
   * context token usage as unknown.
   */
  getAgentContextTokens?(agentRef: AgentRef): Promise<number | null>;
  readRecentUserMessages(
    agentRef: AgentRef,
    sinceMs: number,
  ): Promise<{ text: string; at: number }[]>;
  /**
   * Optional single-page tail activity collector used by the stall triage sidecar.
   * Must never paginate or mutate agent state.
   */
  readRecentActivities?(
    agentRef: AgentRef,
    opts: { limit: number; maxCharsPerItem: number },
  ): Promise<AgentActivitySnapshot | null>;
  /**
   * Optional sandboxed stateless triage inference runner (RFC §4.2).
   * Returns `null` strictly for preflight safety/availability skips
   * (e.g., unsafe provider mode, remote temp cwd unavailable, aborted before launch).
   * Runtime failures (timeout, abort mid-run, provider errors, empty/non-idle turn)
   * should throw an Error with a classified trigger/code so the caller can drive
   * circuit-breaking and fallback endpoint selection.
   */
  runStatelessTriage?(
    req: StatelessTriageRequest,
  ): Promise<{ rawText: string; durationMs: number; endpointUsed: RoleRouteEndpoint } | null>;
  subscribeEvents(listener: (ev: HostAgentEvent) => void): () => void;
}
