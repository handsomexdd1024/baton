import type { AgentRef } from "@baton/protocol";
import type {
  HostAgentEvent,
  HostDriver,
  HostInfo,
  ProviderCatalogEntry,
  ProviderErrorTrigger,
  SendMessageOpts,
  SpawnAgentSpec,
  TargetOs,
} from "../driver.js";

type AgentState = "idle" | "working" | "attention" | "closed";
const ALL_CAPS: ProviderCatalogEntry["capabilities"] = {
  supportsReasoningEffort: true,
  supportsToolPolicies: true,
  supportsMcpServers: true,
  supportsAppendSystemPrompt: true,
};

export interface MockHostConfig {
  hostId: string;
  label?: string;
  online?: boolean;
  os?: TargetOs;
  capabilities?: string[];
}

export type MockEventDraft =
  | { type: "turn_finished"; lastText?: string; agentRef?: AgentRef; at?: number }
  | { type: "permission_waiting"; reason: string; agentRef?: AgentRef; at?: number }
  | { type: "agent_closed"; agentRef?: AgentRef; at?: number }
  | { type: "provider_error"; trigger: ProviderErrorTrigger; message: string; agentRef?: AgentRef; at?: number }
  | { type: "host_status_changed"; online: boolean; hostId?: string; at?: number };

export interface MockRuleContext {
  rule: MockEventRule;
  trigger: "spawnAgent" | "sendMessage" | "abortAgent" | "archiveAgent";
  matchCount: number;
  hostId: string;
  agentRef: AgentRef;
  spec: SpawnAgentSpec;
  text?: string;
  driver: MockHostDriver;
}

export interface MockEventRule {
  /** Defaults to "spawnAgent". */
  on?: MockRuleContext["trigger"];
  match?: {
    hostId?: string;
    role?: string;
    agentId?: string;
    provider?: string;
    model?: string;
    textIncludes?: string;
  };
  /** 1-based matching-call occurrences to fire on. Default: every match. */
  occurrences?: number[];
  /** Maximum emissions. Defaults to unlimited; `once` forces 1. */
  maxFires?: number;
  once?: boolean;
  /** Emit via setTimeout after this delay (0 = after the call resolves). */
  delayMs?: number;
  event: MockEventDraft | ((ctx: MockRuleContext) => MockEventDraft | null | undefined);
}

export type MockDriverCall =
  | { method: "spawnAgent"; at: number; spec: SpawnAgentSpec; agentRef?: AgentRef; degraded?: string[]; error?: string }
  | { method: "sendMessage"; at: number; agentRef: AgentRef; text: string; opts: SendMessageOpts; result?: boolean }
  | { method: "abortAgent"; at: number; agentRef: AgentRef }
  | { method: "archiveAgent"; at: number; agentRef: AgentRef };

export interface MockDriverOptions {
  hosts?: MockHostConfig[];
  providers?: ProviderCatalogEntry[];
  rules?: MockEventRule[];
  now?: () => number;
}

interface AgentRecord {
  ref: AgentRef;
  spec: SpawnAgentSpec;
  state: AgentState;
  messages: { text: string; at: number }[];
}

const copyRef = (r: AgentRef): AgentRef => ({ ...r });
const keyOf = (r: AgentRef): string => `${r.hostId}\0${r.workspaceId}\0${r.agentId}`;
const copyHost = (h: HostInfo): HostInfo => ({ ...h, capabilities: [...h.capabilities] });
const copyProvider = (p: ProviderCatalogEntry): ProviderCatalogEntry => ({
  ...p,
  models: p.models.map((m) => ({ ...m })),
  capabilities: { ...p.capabilities },
});
const matchesPattern = (pattern: string, value: string): boolean =>
  pattern.endsWith("*") ? value.startsWith(pattern.slice(0, -1)) : pattern === value;

/**
 * Deterministic programmable HostDriver for chaos simulation and unit tests:
 * multiple hosts, provider degradation, rule-injected events, call history and a
 * controllable recent-user-message timeline.
 */
export class MockHostDriver implements HostDriver {
  readonly name = "mock";
  private hosts = new Map<string, HostInfo>();
  private providers = new Map<string, ProviderCatalogEntry>();
  private agents = new Map<string, AgentRecord>();
  private listeners = new Set<(ev: HostAgentEvent) => void>();
  private rules: MockEventRule[] = [];
  private matches = new Map<MockEventRule, number>();
  private fires = new Map<MockEventRule, number>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private waiters: (() => void)[] = [];
  private log: MockDriverCall[] = [];
  private seq = 0;
  private now: () => number;

  constructor(options: MockDriverOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    for (const h of options.hosts ?? [{ hostId: "local", label: "Local Mock Host", os: "linux", capabilities: ["git", "node", "shell"] }]) {
      this.addHost(h);
    }
    for (const p of options.providers ?? []) this.addProvider(p);
    for (const r of options.rules ?? []) this.addRule(r);
  }

  /** Recorded spawnAgent/sendMessage/abortAgent/archiveAgent calls, in order. */
  get calls(): readonly MockDriverCall[] {
    return this.log;
  }

  getCallHistory(): MockDriverCall[] {
    return this.log.map((call) => ({ ...call }));
  }

  addHost(config: MockHostConfig): HostInfo {
    const host: HostInfo = {
      hostId: config.hostId,
      label: config.label ?? config.hostId,
      online: config.online ?? true,
      os: config.os ?? "linux",
      capabilities: [...(config.capabilities ?? [])],
    };
    this.hosts.set(host.hostId, host);
    return copyHost(host);
  }

  addProvider(entry: ProviderCatalogEntry): ProviderCatalogEntry {
    this.providers.set(`${entry.hostId}\0${entry.provider}`, copyProvider(entry));
    return copyProvider(entry);
  }

  addRule(rule: MockEventRule): void {
    this.rules.push(rule);
    this.matches.set(rule, 0);
    this.fires.set(rule, 0);
  }

  clearRules(): void {
    this.rules = [];
    this.matches.clear();
    this.fires.clear();
  }

  /** Immediately (synchronously) notify all subscribers and update local state. */
  emitEvent(ev: HostAgentEvent): void {
    if (ev.type === "host_status_changed") {
      const host = this.hosts.get(ev.hostId);
      if (host !== undefined) host.online = ev.online;
    } else {
      const record = this.agents.get(keyOf(ev.agentRef));
      if (record !== undefined && record.state !== "closed") {
        if (ev.type === "turn_finished" || ev.type === "provider_error") record.state = "idle";
        else if (ev.type === "permission_waiting") record.state = "attention";
        else if (ev.type === "agent_closed") record.state = "closed";
      }
    }
    for (const listener of [...this.listeners]) {
      try { listener(ev); } catch { /* isolate subscriber failures */ }
    }
  }

  injectEvent(ev: HostAgentEvent): void {
    this.emitEvent(ev);
  }

  emitTurnFinished(agentRef: AgentRef, lastText?: string): void {
    this.emitEvent({ type: "turn_finished", agentRef: copyRef(agentRef), at: this.now(), ...(lastText !== undefined ? { lastText } : {}) });
  }

  emitPermissionWaiting(agentRef: AgentRef, reason: string): void {
    this.emitEvent({ type: "permission_waiting", agentRef: copyRef(agentRef), reason, at: this.now() });
  }

  emitProviderError(agentRef: AgentRef, trigger: ProviderErrorTrigger, message: string): void {
    this.emitEvent({ type: "provider_error", agentRef: copyRef(agentRef), trigger, message, at: this.now() });
  }

  /** Simulate a remote host disconnect (`online=false`) or recovery. */
  setHostOnline(hostId: string, online: boolean): void {
    const host = this.hosts.get(hostId);
    if (host === undefined) throw new Error(`Unknown mock host "${hostId}"`);
    if (host.online === online) return;
    host.online = online;
    this.emitEvent({ type: "host_status_changed", hostId, online, at: this.now() });
  }

  /** Append to an agent's controllable recent-user-message timeline. */
  pushUserMessage(agentRef: AgentRef, text: string, at?: number): void {
    this.ensureAgent(agentRef).messages.push({ text, at: at ?? this.now() });
  }

  addUserMessage(agentRef: AgentRef, text: string, at?: number): void {
    this.pushUserMessage(agentRef, text, at);
  }

  async listHosts(): Promise<HostInfo[]> {
    return [...this.hosts.values()].map(copyHost);
  }

  async listProviders(hostId?: string): Promise<ProviderCatalogEntry[]> {
    return [...this.providers.values()]
      .filter((p) => hostId === undefined || p.hostId === hostId)
      .map(copyProvider);
  }

  async spawnAgent(spec: SpawnAgentSpec): Promise<{ agentRef: AgentRef; degraded: string[] }> {
    const at = this.now();
    const host = this.hosts.get(spec.hostId);
    if (host === undefined) {
      this.log.push({ method: "spawnAgent", at, spec, error: `Unknown mock host "${spec.hostId}"` });
      throw new Error(`Unknown mock host "${spec.hostId}"`);
    }
    if (!host.online) {
      this.log.push({ method: "spawnAgent", at, spec, error: `HOST_OFFLINE: host "${spec.hostId}" is offline` });
      throw new Error(`HOST_OFFLINE: host "${spec.hostId}" is offline`);
    }
    const provider = this.providers.get(`${spec.hostId}\0${spec.endpoint.provider}`);
    if (provider !== undefined && !provider.ready) {
      this.log.push({ method: "spawnAgent", at, spec, error: `PROVIDER_NOT_READY: ${spec.endpoint.provider}` });
      throw new Error(`PROVIDER_NOT_READY: ${spec.endpoint.provider} on "${spec.hostId}"`);
    }
    const caps = provider?.capabilities ?? ALL_CAPS;
    const degraded: string[] = [];
    if (spec.endpoint.thinking !== undefined && !caps.supportsReasoningEffort) degraded.push("thinking");
    if (!caps.supportsToolPolicies) degraded.push("toolPolicies");
    if (!caps.supportsMcpServers) degraded.push("mcpServers");
    if (!caps.supportsAppendSystemPrompt) degraded.push("appendSystemPrompt");
    const agentRef: AgentRef = {
      hostId: spec.hostId,
      workspaceId: spec.workspaceId ?? "mock-workspace",
      agentId: `mock-agent-${++this.seq}`,
    };
    this.agents.set(keyOf(agentRef), {
      ref: agentRef,
      spec,
      state: spec.initialPrompt.trim().length > 0 ? "working" : "idle",
      messages: [],
    });
    this.log.push({ method: "spawnAgent", at, spec, agentRef: copyRef(agentRef), degraded: [...degraded] });
    this.trigger("spawnAgent", { hostId: spec.hostId, agentRef, spec, text: spec.initialPrompt });
    return { agentRef: copyRef(agentRef), degraded };
  }

  async sendMessage(agentRef: AgentRef, text: string, opts: SendMessageOpts): Promise<boolean> {
    const at = this.now();
    const record = this.agents.get(keyOf(agentRef));
    if (record === undefined) throw new Error(`Unknown mock agent ${keyOf(agentRef)}`);
    const accepted =
      this.hosts.get(agentRef.hostId)?.online !== false &&
      record.state !== "closed" &&
      (record.state !== "working" || opts.queueIfBusy);
    this.log.push({ method: "sendMessage", at, agentRef: copyRef(agentRef), text, opts: { ...opts }, result: accepted });
    if (!accepted) return false;
    record.messages.push({ text, at });
    record.state = "working";
    this.trigger("sendMessage", { hostId: agentRef.hostId, agentRef, spec: record.spec, text });
    return true;
  }

  async abortAgent(agentRef: AgentRef): Promise<void> {
    const at = this.now();
    const record = this.agents.get(keyOf(agentRef));
    if (record === undefined) throw new Error(`Unknown mock agent ${keyOf(agentRef)}`);
    this.log.push({ method: "abortAgent", at, agentRef: copyRef(agentRef) });
    if (record.state !== "closed") record.state = "idle";
    this.trigger("abortAgent", { hostId: agentRef.hostId, agentRef, spec: record.spec });
  }

  async archiveAgent(agentRef: AgentRef): Promise<void> {
    const at = this.now();
    const record = this.agents.get(keyOf(agentRef));
    if (record === undefined) throw new Error(`Unknown mock agent ${keyOf(agentRef)}`);
    this.log.push({ method: "archiveAgent", at, agentRef: copyRef(agentRef) });
    record.state = "closed";
    this.trigger("archiveAgent", { hostId: agentRef.hostId, agentRef, spec: record.spec });
  }

  async getAgentState(agentRef: AgentRef): Promise<"idle" | "working" | "attention" | "closed" | "offline"> {
    const record = this.agents.get(keyOf(agentRef));
    if (record === undefined) throw new Error(`Unknown mock agent ${keyOf(agentRef)}`);
    if (record.state === "closed") return "closed";
    return this.hosts.get(agentRef.hostId)?.online === false ? "offline" : record.state;
  }

  async readRecentUserMessages(agentRef: AgentRef, sinceMs: number): Promise<{ text: string; at: number }[]> {
    const record = this.agents.get(keyOf(agentRef)) ?? this.ensureAgent(agentRef);
    return record.messages.filter((m) => m.at >= sinceMs).map((m) => ({ ...m }));
  }

  subscribeEvents(listener: (ev: HostAgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Resolves once every rule-scheduled event has been emitted. */
  flush(): Promise<void> {
    if (this.timers.size === 0) return Promise.resolve();
    return new Promise((resolve) => { this.waiters.push(resolve); });
  }

  private ensureAgent(agentRef: AgentRef): AgentRecord {
    const key = keyOf(agentRef);
    let record = this.agents.get(key);
    if (record === undefined) {
      record = { ref: copyRef(agentRef), spec: {} as SpawnAgentSpec, state: "idle", messages: [] };
      this.agents.set(key, record);
    }
    return record;
  }

  private trigger(
    trigger: MockRuleContext["trigger"],
    c: { hostId: string; agentRef: AgentRef; spec: SpawnAgentSpec; text?: string },
  ): void {
    for (const rule of [...this.rules]) {
      if ((rule.on ?? "spawnAgent") !== trigger) continue;
      const m = rule.match;
      if (
        m !== undefined &&
        ((m.hostId !== undefined && m.hostId !== c.hostId) ||
          (m.role !== undefined && !matchesPattern(m.role, c.spec.role)) ||
          (m.agentId !== undefined && m.agentId !== c.agentRef.agentId) ||
          (m.provider !== undefined && m.provider !== c.spec.endpoint.provider) ||
          (m.model !== undefined && m.model !== c.spec.endpoint.model) ||
          (m.textIncludes !== undefined && !(c.text ?? "").includes(m.textIncludes)))
      ) continue;
      const matchCount = (this.matches.get(rule) ?? 0) + 1;
      this.matches.set(rule, matchCount);
      if (rule.occurrences !== undefined && !rule.occurrences.includes(matchCount)) continue;
      const limit = rule.once ? 1 : rule.maxFires ?? Infinity;
      const fired = this.fires.get(rule) ?? 0;
      if (fired >= limit) continue;
      this.fires.set(rule, fired + 1);
      const ctx: MockRuleContext = { rule, trigger, matchCount, ...c, driver: this };
      const draft = typeof rule.event === "function" ? rule.event(ctx) : rule.event;
      if (draft === null || draft === undefined) continue;
      this.schedule(this.materialize(draft, c), rule.delayMs ?? 0);
    }
  }

  private materialize(draft: MockEventDraft, c: { hostId: string; agentRef: AgentRef }): HostAgentEvent {
    const at = draft.at ?? this.now();
    if (draft.type === "host_status_changed") {
      return { type: "host_status_changed", hostId: draft.hostId ?? c.hostId, online: draft.online, at };
    }
    const agentRef = draft.agentRef ?? c.agentRef;
    if (draft.type === "turn_finished") return { type: "turn_finished", agentRef, at, ...(draft.lastText !== undefined ? { lastText: draft.lastText } : {}) };
    if (draft.type === "permission_waiting") return { type: "permission_waiting", agentRef, at, reason: draft.reason };
    if (draft.type === "provider_error") return { type: "provider_error", agentRef, at, trigger: draft.trigger, message: draft.message };
    return { type: "agent_closed", agentRef, at };
  }

  private schedule(ev: HostAgentEvent, delayMs: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.emitEvent(ev);
      if (this.timers.size === 0) for (const done of this.waiters.splice(0)) done();
    }, Math.max(0, delayMs));
    this.timers.add(timer);
  }
}
