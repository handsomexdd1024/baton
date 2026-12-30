import { spawn, type ChildProcess } from "node:child_process";
import type { AgentRef, FallbackTrigger } from "@baton/protocol";
import type { HostAgentEvent, HostDriver, HostInfo, ProviderCatalogEntry, SendMessageOpts, SpawnAgentSpec } from "../driver.js";

type AgentState = "idle" | "working" | "attention" | "closed";
type JsonObject = Record<string, unknown>;

export interface AcpDriverOptions {
  hosts?: HostInfo[];
  providers?: ProviderCatalogEntry[];
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  requestTimeoutMs?: number;
  killGraceMs?: number;
}

interface AgentRecord {
  ref: AgentRef; spec: SpawnAgentSpec; state: AgentState; messages: { text: string; at: number }[];
  child: ChildProcess; starting: boolean; pendingEvents: HostAgentEvent[]; closedEventEmitted: boolean;
}

interface PendingRequest {
  record: AgentRecord; method: string; resolve: (value: unknown) => void;
  reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>;
}

const ALL_CAPS: ProviderCatalogEntry["capabilities"] = {
  supportsReasoningEffort: true, supportsToolPolicies: true,
  supportsMcpServers: true, supportsAppendSystemPrompt: true,
};
const EVENT_TYPES = new Set(["turn_finished", "permission_waiting", "agent_closed", "provider_error", "host_status_changed"]);
const FALLBACK_TRIGGERS = new Set(["RATE_LIMIT", "QUOTA", "TIMEOUT", "SERVER", "AUTH"]);
const isRecord = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
const copyHost = (h: HostInfo): HostInfo => ({ ...h, capabilities: [...h.capabilities] });
const copyProvider = (p: ProviderCatalogEntry): ProviderCatalogEntry => ({
  ...p, models: p.models.map((m) => ({ ...m })), capabilities: { ...p.capabilities },
});
const copyRef = (r: AgentRef): AgentRef => ({ ...r });
const keyOf = (r: AgentRef): string => `${r.hostId}\0${r.workspaceId}\0${r.agentId}`;

/** Standalone subprocess driver speaking line-delimited JSON-RPC 2.0; SIGTERM then SIGKILL. */
export class AcpHostDriver implements HostDriver {
  readonly name = "acp";
  private hosts = new Map<string, HostInfo>();
  private providers = new Map<string, ProviderCatalogEntry>();
  private agents = new Map<string, AgentRecord>();
  private listeners = new Set<(ev: HostAgentEvent) => void>();
  private pending = new Map<number, PendingRequest>();
  private requestSeq = 0;
  private agentSeq = 0;
  private requestTimeoutMs: number;
  private killGraceMs: number;
  private command: string;
  private args: string[];
  private baseEnv: Record<string, string>;
  private defaultCwd: string;

  constructor(options: AcpDriverOptions = {}) {
    this.command = options.command ?? process.env.ORCH_ACP_COMMAND ?? "acp-agent";
    this.args = [...(options.args ?? [])];
    this.baseEnv = { ...(options.env ?? {}) };
    this.defaultCwd = options.cwd ?? process.cwd();
    this.requestTimeoutMs = options.requestTimeoutMs ?? 5000;
    this.killGraceMs = options.killGraceMs ?? 1500;
    const platformOs = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : process.platform === "linux" ? "linux" : "unknown";
    const defaultHost: HostInfo = { hostId: "local", label: "Local ACP Host", online: true, os: platformOs, capabilities: ["git", "node", "shell", "acp"] };
    for (const host of options.hosts ?? [defaultHost]) this.addHost(host);
    for (const provider of options.providers ?? []) this.addProvider(provider);
  }

  addHost(host: HostInfo): HostInfo {
    this.hosts.set(host.hostId, copyHost(host)); return copyHost(host);
  }
  addProvider(entry: ProviderCatalogEntry): ProviderCatalogEntry {
    this.providers.set(`${entry.hostId}\0${entry.provider}`, copyProvider(entry)); return copyProvider(entry);
  }
  async listHosts(): Promise<HostInfo[]> {
    return [...this.hosts.values()].map(copyHost);
  }
  async listProviders(hostId?: string): Promise<ProviderCatalogEntry[]> {
    return [...this.providers.values()].filter((p) => hostId === undefined || p.hostId === hostId).map(copyProvider);
  }
  async spawnAgent(spec: SpawnAgentSpec): Promise<{ agentRef: AgentRef; degraded: string[] }> {
    const host = this.hosts.get(spec.hostId);
    if (host === undefined) throw new Error(`Unknown ACP host "${spec.hostId}"`);
    if (!host.online) throw new Error(`HOST_OFFLINE: host "${spec.hostId}" is offline`);
    const provider = this.providers.get(`${spec.hostId}\0${spec.endpoint.provider}`);
    if (provider !== undefined && !provider.ready) throw new Error(`PROVIDER_NOT_READY: ${spec.endpoint.provider} on "${spec.hostId}"`);
    const caps = provider?.capabilities ?? ALL_CAPS;
    const degraded: string[] = [];
    if (spec.endpoint.reasoningEffort !== undefined && !caps.supportsReasoningEffort) degraded.push("reasoningEffort");
    if (!caps.supportsToolPolicies) degraded.push("toolPolicies");
    if (!caps.supportsMcpServers) degraded.push("mcpServers");
    if (!caps.supportsAppendSystemPrompt) degraded.push("appendSystemPrompt");

    const agentRef: AgentRef = { hostId: spec.hostId, workspaceId: spec.workspaceId ?? "acp-workspace", agentId: `acp-agent-${++this.agentSeq}` };
    const child = spawn(this.command, this.args, {
      cwd: spec.cwd ?? this.defaultCwd,
      env: {
        ...process.env,
        ...this.baseEnv,
        ORCH_RUN_ID: spec.runId,
        ORCH_ROLE: spec.role,
        ORCH_HOST_ID: spec.hostId,
        ORCH_AGENT_ID: agentRef.agentId,
        ...spec.env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const record: AgentRecord = { ref: agentRef, spec, state: spec.initialPrompt.trim().length > 0 ? "working" : "idle",
      messages: [], child, starting: true, pendingEvents: [], closedEventEmitted: false };
    this.agents.set(keyOf(agentRef), record);
    this.attachChild(record);
    child.stderr?.resume();
    try {
      await waitForSpawn(child);
      const result = await this.request(record, "spawnAgent", { agentRef, spec });
      if (isRecord(result) && Array.isArray(result.degraded)) {
        for (const item of result.degraded) {
          if (typeof item === "string" && !degraded.includes(item)) degraded.push(item);
        }
      }
      record.starting = false;
      setTimeout(() => {
        for (const ev of record.pendingEvents.splice(0)) this.deliverEvent(ev);
      }, 0);
      return { agentRef: copyRef(agentRef), degraded };
    } catch (error) {
      await this.stopChild(child);
      this.agents.delete(keyOf(agentRef));
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  async sendMessage(agentRef: AgentRef, text: string, opts: SendMessageOpts): Promise<boolean> {
    const record = this.requireAgent(agentRef);
    if (this.hosts.get(agentRef.hostId)?.online === false || record.state === "closed") return false;
    if (record.state === "working" && !opts.queueIfBusy) return false;
    const previousState: AgentState = record.state;
    record.state = "working";
    let result: unknown;
    try {
      result = await this.request(record, "sendMessage", { agentRef, text, opts });
    } catch (error) {
      if (record.state === "working") record.state = previousState;
      throw error;
    }
    const accepted = typeof result === "boolean" ? result : isRecord(result) && typeof result.accepted === "boolean" ? result.accepted : true;
    if (!accepted) {
      if (record.state === "working") record.state = previousState;
      return false;
    }
    record.messages.push({ text, at: Date.now() });
    return true;
  }
  async abortAgent(agentRef: AgentRef): Promise<void> {
    const record = this.requireAgent(agentRef);
    if (record.state === "closed") return;
    try {
      await this.request(record, "abortAgent", { agentRef });
    } catch {
      // Even without acknowledgement the child must still terminate.
    }
    await this.stopChild(record.child);
    record.state = "closed";
  }
  async archiveAgent(agentRef: AgentRef): Promise<void> {
    const record = this.requireAgent(agentRef);
    if (record.state !== "closed") {
      try {
        await this.request(record, "archiveAgent", { agentRef });
      } catch {
        // Archive must still release the child process.
      }
    }
    await this.stopChild(record.child);
    record.state = "closed";
  }
  async getAgentState(agentRef: AgentRef): Promise<"idle" | "working" | "attention" | "closed" | "offline"> {
    const record = this.requireAgent(agentRef);
    if (record.state === "closed") return "closed";
    return this.hosts.get(agentRef.hostId)?.online === false ? "offline" : record.state;
  }
  async readRecentUserMessages(agentRef: AgentRef, sinceMs: number): Promise<{ text: string; at: number }[]> {
    const record = this.agents.get(keyOf(agentRef));
    if (record === undefined) return [];
    return record.messages.filter((m) => m.at >= sinceMs).map((m) => ({ ...m }));
  }
  subscribeEvents(listener: (ev: HostAgentEvent) => void): () => void {
    this.listeners.add(listener); return () => { this.listeners.delete(listener); };
  }

  /** Gracefully stop every child process (SIGTERM, then SIGKILL). */
  async dispose(): Promise<void> {
    const records = [...this.agents.values()];
    await Promise.all(records.map((record) => this.stopChild(record.child)));
    for (const record of records) record.state = "closed";
  }

  private requireAgent(agentRef: AgentRef): AgentRecord {
    const record = this.agents.get(keyOf(agentRef));
    if (record === undefined) throw new Error(`Unknown ACP agent ${keyOf(agentRef)}`);
    return record;
  }
  private attachChild(record: AgentRecord): void {
    let buffer = "";
    record.child.stdout?.on("data", (chunk: Buffer | string) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.trim();
        if (line.length > 0) this.handleLine(record, line);
      }
    });
    record.child.on("error", () => { /* observed by waitForSpawn or isolated */ });
    record.child.on("exit", () => this.handleChildExit(record));
  }
  private handleLine(record: AgentRecord, line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(message)) return;
    const id = typeof message.id === "number" ? message.id : undefined;
    const method = typeof message.method === "string" ? message.method : undefined;

    if (method === undefined && id !== undefined && ("result" in message || "error" in message)) {
      const pending = this.pending.get(id);
      if (pending === undefined) return;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (message.error !== undefined) {
        const err = isRecord(message.error) ? message.error : {};
        const code = typeof err.code === "number" ? err.code : -32000;
        const text = typeof err.message === "string" ? err.message : String(message.error);
        pending.reject(new Error(`ACP error ${code} from ${pending.method}: ${text}`));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (method === undefined) return;
    const params = isRecord(message.params) ? message.params : {};
    const candidate = isRecord(params.event) ? params.event : params;
    if (isRecord(candidate) && typeof candidate.type === "string" && EVENT_TYPES.has(candidate.type)) {
      const event = this.normalizeEvent(record, candidate);
      if (event === null) return;
      if (record.starting) record.pendingEvents.push(event);
      else this.deliverEvent(event);
      if (id !== undefined) this.send(record, { jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (id !== undefined) {
      if (method === "ping") this.send(record, { jsonrpc: "2.0", id, result: {} });
      else this.send(record, { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  }

  private normalizeEvent(record: AgentRecord, raw: JsonObject): HostAgentEvent | null {
    const at = typeof raw.at === "number" ? raw.at : Date.now();
    const type = raw.type as HostAgentEvent["type"];
    if (type === "host_status_changed") {
      const hostId = typeof raw.hostId === "string" ? raw.hostId : record.ref.hostId;
      return typeof raw.online === "boolean" ? { type, hostId, online: raw.online, at } : null;
    }
    const rawRef = isRecord(raw.agentRef) ? raw.agentRef : record.ref;
    const agentRef: AgentRef = {
      hostId: typeof rawRef.hostId === "string" ? rawRef.hostId : record.ref.hostId,
      workspaceId: typeof rawRef.workspaceId === "string" ? rawRef.workspaceId : record.ref.workspaceId,
      agentId: typeof rawRef.agentId === "string" ? rawRef.agentId : record.ref.agentId,
    };
    if (type === "turn_finished") {
      return typeof raw.lastText === "string" ? { type, agentRef, at, lastText: raw.lastText } : { type, agentRef, at };
    }
    if (type === "permission_waiting") {
      return typeof raw.reason === "string" ? { type, agentRef, at, reason: raw.reason } : null;
    }
    if (type === "agent_closed") return { type, agentRef, at };
    if (type === "provider_error") {
      if (typeof raw.trigger !== "string" || !FALLBACK_TRIGGERS.has(raw.trigger) || typeof raw.message !== "string") return null;
      return { type, agentRef, at, trigger: raw.trigger as FallbackTrigger, message: raw.message };
    }
    return null;
  }

  private deliverEvent(ev: HostAgentEvent): void {
    if (ev.type === "host_status_changed") {
      const host = this.hosts.get(ev.hostId);
      if (host !== undefined) host.online = ev.online;
    } else {
      const record = this.agents.get(keyOf(ev.agentRef));
      if (record !== undefined) {
        if (ev.type === "turn_finished" && record.state !== "closed") record.state = "idle";
        if (ev.type === "permission_waiting" && record.state !== "closed") record.state = "attention";
        if (ev.type === "provider_error" && record.state !== "closed") record.state = "idle";
        if (ev.type === "agent_closed") {
          record.state = "closed";
          record.closedEventEmitted = true;
        }
      }
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(ev);
      } catch {
        // Isolate subscriber failures.
      }
    }
  }

  private handleChildExit(record: AgentRecord): void {
    this.rejectPending(record);
    record.state = "closed";
    if (record.starting) {
      record.pendingEvents.push({ type: "agent_closed", agentRef: copyRef(record.ref), at: Date.now() });
      return;
    }
    if (record.closedEventEmitted) return;
    record.closedEventEmitted = true;
    this.deliverEvent({ type: "agent_closed", agentRef: copyRef(record.ref), at: Date.now() });
  }

  private rejectPending(record: AgentRecord): void {
    for (const [id, pending] of [...this.pending]) {
      if (pending.record !== record) continue;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new Error(`ACP child exited while awaiting "${pending.method}"`));
    }
  }

  private request(record: AgentRecord, method: string, params: JsonObject): Promise<unknown> {
    const id = ++this.requestSeq;
    const child = record.child;
    if (child.exitCode !== null || child.signalCode !== null || child.stdin === null)
      return Promise.reject(new Error(`ACP child is closed before "${method}"`));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP request timeout: ${method}`));
      }, this.requestTimeoutMs);
      this.pending.set(id, { record, method, resolve, reject, timer });
      child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (error) => {
        if (error === null || error === undefined) return;
        const pending = this.pending.get(id);
        if (pending === undefined) return;
        this.pending.delete(id);
        clearTimeout(pending.timer);
        pending.reject(error);
      });
    });
  }
  private send(record: AgentRecord, message: JsonObject): void {
    record.child.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  private async stopChild(child: ChildProcess): Promise<void> {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      let grace: ReturnType<typeof setTimeout> | undefined;
      let force: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (grace !== undefined) clearTimeout(grace);
        if (force !== undefined) clearTimeout(force);
        child.off("exit", onExit);
        resolve();
      };
      const onExit = (): void => finish();
      child.once("exit", onExit);
      try { child.kill("SIGTERM"); } catch { /* process may already be gone */ }
      grace = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* process may already be gone */ }
        force = setTimeout(finish, 1000);
      }, this.killGraceMs);
    });
  }
}

function waitForSpawn(child: ChildProcess): Promise<void> {
  if (child.pid !== undefined) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onSpawn = (): void => {
      child.off("error", onError);
      resolve();
    };
    const onError = (error: Error): void => {
      child.off("spawn", onSpawn);
      reject(error);
    };
    child.once("spawn", onSpawn);
    child.once("error", onError);
  });
}
