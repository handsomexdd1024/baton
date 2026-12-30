import type {
  AgentRef,
  FallbackTrigger,
  RouteEndpoint,
  TargetOs,
  TransportMode,
} from "@baton/protocol";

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
  models: { id: string; label: string }[];
  capabilities: {
    supportsReasoningEffort: boolean;
    supportsToolPolicies: boolean;
    supportsMcpServers: boolean;
    supportsAppendSystemPrompt: boolean;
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
  endpoint: RouteEndpoint;
  systemPrompt: string;
  initialPrompt: string;
  env: Record<string, string>;
  labels: Record<string, string>;
  mcpEndpoint?: { url: string; bearerToken: string; artifactsUrl: string };
  transportMode: TransportMode;
}

export type HostAgentEvent =
  | { type: "turn_finished"; agentRef: AgentRef; at: number; lastText?: string }
  | { type: "turn_canceled"; agentRef: AgentRef; reason?: string; at: number }
  | { type: "permission_waiting"; agentRef: AgentRef; reason: string; at: number }
  | { type: "agent_closed"; agentRef: AgentRef; at: number }
  | {
      type: "provider_error";
      agentRef: AgentRef;
      trigger: FallbackTrigger;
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

export interface HostDriver {
  readonly name: string;
  listHosts(): Promise<HostInfo[]>;
  listProviders(hostId?: string): Promise<ProviderCatalogEntry[]>;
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
  subscribeEvents(listener: (ev: HostAgentEvent) => void): () => void;
}
