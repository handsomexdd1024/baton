import path from "node:path";
import type { OrchestratorLogger } from "@baton/core";
import type { AgentRef, FallbackTrigger, TargetOs } from "@baton/protocol";
import type {
  HostAgentEvent,
  HostDriver,
  HostInfo,
  ProviderCatalogEntry,
  SendMessageOpts,
  SpawnAgentSpec,
} from "@baton/server";
import {
  clearLivePaseo,
  onLivePaseo,
  tryLivePaseo,
  type PaseoAgentHandle,
  type PaseoAgentUpdate,
  type PaseoApi,
} from "./live-paseo.js";

declare module "@baton/server" {
  interface HostInfo {
    /** Real Paseo serverId for this host, or null when the host has none. */
    serverId: string | null;
  }
}

const LOCAL_HOST = "local";
const MCP_SERVER_KEY = "orchestrator";
const DEFAULT_POLL_INTERVAL_MS = 60_000;
const TIMELINE_PAGE_LIMIT = 200;
const MAX_TIMELINE_PAGES = 25;

export interface PaseoHostDriverOptions {
  now?: () => number;
  /** How often to probe `paseo.hosts.list()` for host_offline detection; 0 disables polling. */
  pollIntervalMs?: number;
  /** Optional structured logger for driver diagnostics. */
  logger?: OrchestratorLogger;
}

type HostDirectory = Awaited<ReturnType<PaseoApi["hosts"]["list"]>>;
type PaseoHostSummary = HostDirectory["hosts"][number];
type ProviderSnapshotEntry = Awaited<
  ReturnType<PaseoApi["providers"]["snapshot"]>
>["entries"][number];
type ProviderAvailabilityPayload = Awaited<
  ReturnType<PaseoApi["providers"]["listAvailable"]>
>;
type PaseoAgentPhase = {
  status: string;
  attentionReason: string | null;
  pendingCount: number;
  lastError: string | null;
  closed: boolean;
};
type HostTarget = {
  api: PaseoApi | null;
  scopeKey: string;
  hostId: string;
  online: boolean;
};

const QUEUE_UNSUPPORTED_PATTERN =
  /(activeTurnBehavior|nonAgentMessageQueue|messageQueue|message\s*queue|queue)/i;
const STEER_UNSUPPORTED_PATTERN =
  /(steer|activeTurnBehavior|agentActiveTurnBehaviors|update the paseo host)/i;
const UNSUPPORTED_FEATURE_PATTERN =
  /unsupported|not supported|not implemented|not available|unknown|invalid|unrecognized|not allowed|no such|does not support|disabled|update the paseo host/i;

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeFsPath(value: string): string {
  const normalized = path.resolve(value);
  const trimmed = normalized.replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : "/";
}

function isQueueUnsupportedError(message: string): boolean {
  return QUEUE_UNSUPPORTED_PATTERN.test(message) && UNSUPPORTED_FEATURE_PATTERN.test(message);
}

function normalizeHostKey(raw: string): string {
  return raw.trim().toLowerCase();
}

function isCallerAgentNotFoundError(error: unknown): boolean {
  return /caller agent .+ not found/i.test(errorText(error));
}

async function resolveSafeParentId(
  api: PaseoApi,
  parentAgentId: string | undefined,
  degraded: string[],
): Promise<string | undefined> {
  if (!parentAgentId) return undefined;
  const agentsApi = api.agents;
  if (!agentsApi || typeof agentsApi.ref !== "function") {
    degraded.push(`parent-unavailable:${parentAgentId}`);
    return undefined;
  }
  try {
    const ref = agentsApi.ref(parentAgentId);
    const current = typeof ref.current === "function" ? ref.current() : null;
    const snap =
      current ??
      (typeof ref.refresh === "function"
        ? await ref.refresh().catch(() => null)
        : null);
    const agent =
      snap && typeof snap === "object" && "agent" in snap
        ? (snap as { agent?: unknown }).agent
        : snap;
    if (!agent || typeof agent !== "object") {
      degraded.push(`parent-unavailable:${parentAgentId}`);
      return undefined;
    }
    const record = agent as { archivedAt?: unknown; background?: unknown };
    if (record.archivedAt) {
      degraded.push(`parent-archived:${parentAgentId}`);
      return undefined;
    }
    // Omit `parent` if the captain itself is marked background so Paseo's
    // `inheritAgentBackground` does not hide the spawned member from
    // `selectSubagentsForParent`.
    if (record.background === true) {
      degraded.push(`parent-background:${parentAgentId}`);
      return undefined;
    }
    return parentAgentId;
  } catch {
    degraded.push(`parent-unavailable:${parentAgentId}`);
    return undefined;
  }
}

async function createWorkspaceAgentWithParentFallback(
  create: (opts: Record<string, unknown>) => Promise<PaseoAgentHandle>,
  baseOptions: Record<string, unknown>,
  safeParentId: string | undefined,
  degraded: string[],
): Promise<PaseoAgentHandle> {
  if (!safeParentId) {
    return await create(baseOptions);
  }
  try {
    return await create({ ...baseOptions, parent: safeParentId });
  } catch (error) {
    if (!isCallerAgentNotFoundError(error)) {
      throw error;
    }
    degraded.push(`parent-retry-without-caller:${safeParentId}`);
    return await create(baseOptions);
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function agentKey(agentId: string): string {
  return agentId;
}

function hostError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

function localOs(): TargetOs {
  switch (process.platform) {
    case "win32":
      return "windows";
    case "darwin":
      return "macos";
    case "linux":
      return "linux";
    default:
      return "unknown";
  }
}

function inferOsFromText(text: string | null | undefined): TargetOs | null {
  if (typeof text !== "string" || text.trim().length === 0) return null;
  if (/win(dows|32|64)?/i.test(text)) return "windows";
  if (/mac(os|intosh)?|darwin|osx/i.test(text)) return "macos";
  if (/linux|ubuntu|debian|wsl/i.test(text)) return "linux";
  return null;
}

function capabilitiesFromMetadata(
  metadata: Record<string, string>,
  os: TargetOs,
): string[] {
  const tags = new Set<string>();
  if (os !== "unknown") tags.add(os);
  for (const field of [metadata["capabilities"], metadata["tags"]]) {
    if (typeof field !== "string" || field.trim().length === 0) continue;
    for (const part of field.split(/[,，\s;]+/)) {
      const cleaned = part.trim();
      if (cleaned.length > 0) tags.add(cleaned);
    }
  }
  for (const [key, rawValue] of Object.entries(metadata)) {
    if (key === "capabilities" || key === "tags" || key === "os" || key === "platform") continue;
    const val = rawValue.trim().toLowerCase();
    if (val === "true" || val === "1" || val === "yes") {
      tags.add(key);
    } else if (val.length > 0 && !key.startsWith("orchestrator.")) {
      tags.add(`${key}=${rawValue.trim()}`);
    }
  }
  return [...tags];
}

function summaryHostId(host: PaseoHostSummary): string {
  const label = host.label?.trim();
  if (label && label.length > 0) return label;
  return host.serverId ?? host.registrationId;
}

function summaryOnline(host: PaseoHostSummary): boolean {
  return host.enabled && host.status === "online" && host.serverId !== null;
}

function buildHostInfoForSummary(host: PaseoHostSummary): HostInfo {
  const hostId = summaryHostId(host);
  const metadata = { ...host.metadata };
  const os =
    inferOsFromText(metadata["os"]) ??
    inferOsFromText(metadata["platform"]) ??
    inferOsFromText(host.targetDescription) ??
    inferOsFromText(host.label) ??
    "unknown";
  return {
    hostId,
    serverId: host.serverId ?? null,
    label: host.label?.trim() || hostId,
    online: summaryOnline(host),
    os,
    capabilities: capabilitiesFromMetadata(metadata, os),
    registrationId: host.registrationId,
    metadata,
  };
}

function capabilitiesFromEntry(
  entry: ProviderSnapshotEntry,
  allModels: readonly { thinkingOptions?: readonly unknown[]; defaultThinkingOptionId?: string | null }[],
): ProviderCatalogEntry["capabilities"] {
  const supportsReasoningEffort =
    allModels.length === 0 ||
    allModels.some(
      (model) =>
        (model.thinkingOptions?.length ?? 0) > 0 ||
        model.defaultThinkingOptionId !== undefined &&
        model.defaultThinkingOptionId !== null,
    );
  return {
    supportsReasoningEffort,
    supportsToolPolicies: true,
    supportsMcpServers: true,
    supportsAppendSystemPrompt: true,
  };
}

function providerCatalogFromSnapshot(
  catalogHostId: string,
  entries: readonly ProviderSnapshotEntry[],
): ProviderCatalogEntry[] {
  const result: ProviderCatalogEntry[] = [];
  for (const entry of entries) {
    if (entry.enabled === false || entry.status === "unavailable") continue;
    const allModels = entry.models ?? [];
    const models = allModels
      .filter((model) => model.isSelectable !== false)
      .map((model) => ({
        id: model.id,
        label: model.label?.trim() ? model.label : model.id,
      }));
    result.push({
      hostId: catalogHostId,
      provider: entry.provider,
      ready: entry.status === "ready",
      models,
      capabilities: capabilitiesFromEntry(entry, allModels),
    });
  }
  return result;
}

function providerCatalogFromAvailability(
  catalogHostId: string,
  payload: ProviderAvailabilityPayload,
): ProviderCatalogEntry[] {
  return payload.providers
    .filter((entry) => entry.available)
    .map((entry) => ({
      hostId: catalogHostId,
      provider: entry.provider,
      ready: true,
      models: [],
      capabilities: {
        supportsReasoningEffort: true,
        supportsToolPolicies: true,
        supportsMcpServers: true,
        supportsAppendSystemPrompt: true,
      },
    }));
}

function triggerForError(message: string): FallbackTrigger {
  if (/rate[\s_-]?limit|429|too many requests/i.test(message)) return "RATE_LIMIT";
  if (/quota|billing|credit|insufficient|usage limit/i.test(message)) return "QUOTA";
  if (/auth|unauthori[sz]ed|forbidden|401|403|api key|token.*(expired|invalid)/i.test(message)) {
    return "AUTH";
  }
  if (/timeout|timed out|deadline|ETIMEDOUT|504/i.test(message)) return "TIMEOUT";
  return "SERVER";
}

function attemptIdFromSpec(spec: SpawnAgentSpec): string | undefined {
  const artifactsUrl = spec.mcpEndpoint?.artifactsUrl;
  if (typeof artifactsUrl === "string" && artifactsUrl.length > 0) {
    const pathOnly = artifactsUrl.split(/[?#]/)[0] ?? "";
    const segments = pathOnly.split("/").filter((segment) => segment.length > 0);
    const last = segments[segments.length - 1];
    if (last !== undefined) {
      try {
        return decodeURIComponent(last);
      } catch {
        return last;
      }
    }
  }
  const candidates = [spec.labels["attemptId"], spec.labels["attempt"], spec.labels["orchestrator.attempt"]];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return undefined;
}

function buildAgentLabels(spec: SpawnAgentSpec, attemptId: string | undefined): Record<string, string> {
  const labels: Record<string, string> = { ...spec.labels };
  const lead = spec.role === "captain" || spec.role === "lead";
  if (labels["orchestrator"] === undefined) labels["orchestrator"] = lead ? "lead" : "member";
  if (labels["orchestrator.run"] === undefined) labels["orchestrator.run"] = spec.runId;
  if (spec.parentAgentId) {
    labels["orchestrator.parent"] = spec.parentAgentId;
    // Always mirror parent in Paseo's native label namespace. Workspace-bound
    // spawns also pass `parent` when the captain is live, unarchived, and
    // visible; the no-workspace fallback branch omits `parent` so Paseo's
    // `resolvePlacement` cannot override the worktree `cwd`.
    if (labels["paseo.parent-agent-id"] === undefined) {
      labels["paseo.parent-agent-id"] = spec.parentAgentId;
    }
  }
  const attempt = attemptId ?? labels["orchestrator.attempt"] ?? labels["attemptId"] ?? labels["attempt"];
  if (attempt !== undefined && labels["orchestrator.attempt"] === undefined) {
    labels["orchestrator.attempt"] = attempt;
  }
  // The engine already sets `config.systemPrompt` for spawned members; mark
  // that so `agent.open.before` does not append the same prompt a second time.
  if (
    spec.systemPrompt.trim().length > 0 &&
    labels["orchestrator.system-prompt"] === undefined
  ) {
    labels["orchestrator.system-prompt"] = "injected";
  }
  return labels;
}

function mcpServersForSpec(
  endpoint: SpawnAgentSpec["mcpEndpoint"],
): Record<string, { type: "http"; url: string; headers: Record<string, string> }> | undefined {
  if (endpoint === undefined) return undefined;
  return {
    [MCP_SERVER_KEY]: {
      type: "http",
      url: endpoint.url,
      headers: { Authorization: `Bearer ${endpoint.bearerToken}` },
    },
  };
}

function phaseFromSnapshot(snapshot: NonNullable<ReturnType<PaseoAgentHandle["current"]>>): PaseoAgentPhase {
  const pending = snapshot.pendingPermissions ?? [];
  return {
    status: snapshot.status,
    attentionReason: snapshot.attentionReason ?? null,
    pendingCount: pending.length,
    lastError: snapshot.lastError ?? null,
    closed: snapshot.status === "closed" || snapshot.archivedAt !== undefined && snapshot.archivedAt !== null,
  };
}

const INTERACTIVE_QUESTION_TOOL_NAMES = new Set([
  "ask_user_question",
  "askuserquestion",
  "ask_question",
  "askquestion",
  "request_user_input",
  "user_question",
  "question",
]);

function isInteractiveQuestionTool(name: unknown): boolean {
  if (typeof name !== "string") return false;
  const trimmed = name.trim().toLowerCase();
  if (!trimmed) return false;
  if (INTERACTIVE_QUESTION_TOOL_NAMES.has(trimmed)) return true;
  const lastDoubleUnderscore = trimmed.lastIndexOf("__");
  if (
    lastDoubleUnderscore !== -1 &&
    INTERACTIVE_QUESTION_TOOL_NAMES.has(trimmed.slice(lastDoubleUnderscore + 2))
  ) {
    return true;
  }
  const lastSlash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("."));
  if (
    lastSlash !== -1 &&
    INTERACTIVE_QUESTION_TOOL_NAMES.has(trimmed.slice(lastSlash + 1))
  ) {
    return true;
  }
  return false;
}

function collectAnswerStrings(raw: unknown, out: string[]): void {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length > 0) out.push(trimmed);
    return;
  }
  if (Array.isArray(raw)) {
    for (const item of raw) collectAnswerStrings(item, out);
    return;
  }
  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    if ("answers" in rec) {
      const answers = rec.answers;
      if (Array.isArray(answers)) {
        for (const entry of answers) {
          if (entry && typeof entry === "object") {
            const item = entry as Record<string, unknown>;
            collectAnswerStrings(item.selected, out);
            collectAnswerStrings(item.text, out);
            collectAnswerStrings(item.answer, out);
            collectAnswerStrings(item.custom, out);
            collectAnswerStrings(item.value, out);
          } else {
            collectAnswerStrings(entry, out);
          }
        }
        return;
      }
      if (answers && typeof answers === "object") {
        for (const val of Object.values(answers as Record<string, unknown>)) {
          collectAnswerStrings(val, out);
        }
        return;
      }
    }
    for (const key of ["selected", "text", "answer", "response", "custom", "value"]) {
      if (key in rec) collectAnswerStrings(rec[key], out);
    }
  }
}

export function extractQuestionAnswerText(item: unknown): string | null {
  if (!item || typeof item !== "object") return null;
  const rec = item as Record<string, unknown>;
  if (rec.type !== "tool_call") return null;
  if (rec.status !== "completed" || (rec.error !== null && rec.error !== undefined)) {
    return null;
  }
  if (!isInteractiveQuestionTool(rec.name)) return null;

  const detail = rec.detail as Record<string, unknown> | undefined;
  if (!detail || typeof detail !== "object") return null;

  const rawOutput =
    detail.type === "unknown"
      ? detail.output
      : detail.type === "plain_text"
        ? detail.text
        : detail.output ?? detail.text;
  if (rawOutput === undefined || rawOutput === null) return null;

  let parsed: unknown = rawOutput;
  if (typeof rawOutput === "string") {
    const trimmed = rawOutput.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = trimmed;
      }
    } else {
      return trimmed;
    }
  }
  const parts: string[] = [];
  collectAnswerStrings(parsed, parts);
  if (parts.length === 0) return null;
  return parts.join("; ");
}

/**
 * HostDriver backed by the Paseo plugin SDK. Captures the host-bound PaseoApi
 * through livePaseo(), addresses remote hosts by serverId/label, and degrades
 * gracefully (recording notes in `degradations`) when an older host lacks an API.
 */
export class PaseoHostDriver implements HostDriver {
  readonly name = "paseo";
  readonly degradations: string[] = [];

  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly logger: OrchestratorLogger | undefined;
  private readonly listeners = new Set<(ev: HostAgentEvent) => void>();
  private readonly refs = new Map<string, AgentRef>();
  private readonly phases = new Map<string, PaseoAgentPhase>();
  private readonly remoteClients = new Map<string, Promise<PaseoApi>>();
  private readonly attached = new Map<PaseoApi, () => void>();
  private readonly hostOnline = new Map<string, boolean>();
  private readonly hostAliases = new Map<string, string>();
  private readonly ephemeralWorkspaces = new Map<string, { hostId: string; workspaceId: string }>();
  private localApi: PaseoApi | null = null;
  private detachLive: (() => void) | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private abortReloadLogged = false;
  private disposed = false;

  constructor(options: PaseoHostDriverOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.logger = options.logger;
    this.detachLive = onLivePaseo((api) => {
      this.bindLocal(api);
    });
  }

  /** Polls `hosts.list()` immediately (also used by the background timer). */
  async pollHostStatuses(): Promise<HostInfo[]> {
    return this.listHosts();
  }

  async listHosts(): Promise<HostInfo[]> {
    const paseo = tryLivePaseo();
    if (paseo === null) {
      throw hostError(
        "No active Paseo client captured yet; call capturing(host) from a plugin hook before using the host driver.",
        "PASEO_NOT_READY",
      );
    }
    const directory = await paseo.hosts.list();
    this.registerHostAliases(directory);
    const hostOs = localOs();
    const hosts: HostInfo[] = [
      {
        hostId: LOCAL_HOST,
        serverId: nonEmptyString(directory.self.serverId) ?? null,
        label: directory.self.label?.trim() || "Local Paseo",
        online: true,
        os: hostOs,
        capabilities: [hostOs, process.arch, "git", "node", "shell", "paseo"],
        metadata: { os: hostOs, arch: process.arch },
      },
      ...directory.hosts.map((host) => buildHostInfoForSummary(host)),
    ];
    this.reconcileHostOnline(hosts);
    return hosts;
  }

  async listProviders(hostId?: string): Promise<ProviderCatalogEntry[]> {
    if (hostId !== undefined) {
      const target = await this.getTarget(hostId, false);
      if (target.api === null || !target.online) return [];
      return this.providersForTarget(target.api, target.hostId);
    }
    const paseo = tryLivePaseo();
    if (paseo === null) {
      throw hostError(
        "No active Paseo client captured yet; call capturing(host) from a plugin hook before using the host driver.",
        "PASEO_NOT_READY",
      );
    }
    const result: ProviderCatalogEntry[] = [];
    result.push(...await this.providersForTarget(paseo, LOCAL_HOST));
    const directory = await paseo.hosts.list();
    for (const host of directory.hosts) {
      if (!summaryOnline(host)) continue;
      const canonical = summaryHostId(host);
      try {
        const target = await this.getTarget(canonical, false);
        if (target.api !== null) {
          result.push(...await this.providersForTarget(target.api, canonical));
        }
      } catch (error) {
        this.noteDegradation(`listProviders:${canonical}:${errorText(error)}`);
      }
    }
    return result;
  }

  async spawnAgent(spec: SpawnAgentSpec): Promise<{ agentRef: AgentRef; degraded: string[] }> {
    const degraded: string[] = [];
    const target = await this.getTarget(spec.hostId, true);
    if (target.api === null) {
      throw hostError(`HOST_OFFLINE: Paseo host "${spec.hostId}" is offline`, "host_offline");
    }
    const cwd = spec.cwd !== null && spec.cwd.length > 0 ? spec.cwd : ".";
    if (spec.cwd === null || spec.cwd.length === 0) degraded.push("cwd-missing-using-dot");
    const attemptId = attemptIdFromSpec(spec);
    if (spec.mcpEndpoint !== undefined && spec.transportMode !== "direct-mcp") {
      degraded.push("mcpEndpoint-ignored-for-proxy-relay");
    }
    // Local Paseo agents receive native in-process `member_*` tools via the
    // `agent.open.before` hook, so persisting `config.mcpServers["orchestrator"]`
    // is unnecessary on the local host and would collide with plugin MCP config.
    // Remote hosts still receive HTTP MCP credentials in `config.mcpServers`.
    const mcpServers =
      spec.mcpEndpoint !== undefined && target.hostId !== LOCAL_HOST
        ? mcpServersForSpec(spec.mcpEndpoint)
        : undefined;
    const title = spec.title?.trim() || spec.role;
    const metadata: Record<string, string> = { hostId: target.hostId };
    if (spec.parentAgentId) metadata["orchestrator.parentAgentId"] = spec.parentAgentId;
    const baseOptions = {
      config: {
        provider: `${spec.endpoint.provider}/${spec.endpoint.model}`,
        ...(spec.endpoint.modeId !== undefined ? { modeId: spec.endpoint.modeId } : {}),
        ...(spec.endpoint.reasoningEffort !== undefined
          ? { thinkingOptionId: spec.endpoint.reasoningEffort }
          : {}),
        ...(spec.endpoint.features !== undefined ? { options: spec.endpoint.features } : {}),
        systemPrompt: spec.systemPrompt,
        ...(mcpServers !== undefined ? { mcpServers } : {}),
      },
      title,
      env: spec.env,
      ...(spec.initialPrompt.length > 0 ? { prompt: spec.initialPrompt } : {}),
      labels: buildAgentLabels(spec, attemptId),
      metadata,
    };

    let useWorkspaceCreate = false;
    let captainProjectId: string | null = null;
    if (
      spec.workspaceId &&
      spec.workspaceId !== "paseo" &&
      target.api.workspaces &&
      typeof target.api.workspaces.ref === "function"
    ) {
      try {
        const wsHandle = target.api.workspaces.ref(spec.workspaceId);
        const wsSnap =
          wsHandle.current() ??
          (await wsHandle.refresh().catch(() => null));
        captainProjectId = nonEmptyString(wsSnap?.projectId);
        const wsDir = wsSnap?.workspaceDirectory;
        if (
          wsDir &&
          (spec.cwd === null ||
            spec.cwd.length === 0 ||
            path.resolve(wsDir) === path.resolve(cwd))
        ) {
          useWorkspaceCreate = true;
        }
      } catch {
        useWorkspaceCreate = false;
      }
    }

    let handle: PaseoAgentHandle;
    let createdEphemeralWorkspaceId: string | null = null;
    let spawnBranch: "same-workspace" | "ephemeral-workspace" | "direct-fallback" = "direct-fallback";
    let resolvedSafeParentId: string | undefined;
    try {
      if (useWorkspaceCreate && spec.workspaceId) {
        spawnBranch = "same-workspace";
        // Same-workspace member (read-only / shared-soft): reuse Captain's workspace
        // directly. `wsHandle.agents.create` sets `explicitWorkspaceId`, so passing
        // `parent` when Captain is live/visible will not override `cwd` and keeps
        // the native parent relationship intact (omitting `background` avoids both
        // hiding the member and triggering `requireBackgroundCreation` on older hosts).
        const wsRef = target.api.workspaces.ref(spec.workspaceId);
        const safeParentId = await resolveSafeParentId(target.api, spec.parentAgentId, degraded);
        resolvedSafeParentId = safeParentId;
        handle = await createWorkspaceAgentWithParentFallback(
          (opts) => wsRef.agents.create(opts as never),
          baseOptions,
          safeParentId,
          degraded,
        );
      } else if (
        target.api.workspaces &&
        typeof target.api.workspaces.create === "function"
      ) {
        spawnBranch = "ephemeral-workspace";
        // Isolated worktree / alternate-cwd member: provision an ephemeral
        // `background: true` workspace bound to Captain's existing `projectId`
        // so Paseo neither creates a bogus top-level project (e.g. "FIX-1")
        // nor pollutes the sidebar. Do NOT mark the member agent itself
        // `background: true`: Paseo 0.22.4 Desktop UI `selectSubagentsForParent`
        // and daemon `admits()` exclude background agents from the parent's
        // subagent track and non-background clients, while non-background agents
        // inside a `background: true` workspace remain admitted for
        // `includeBackground: true` clients (Desktop UI + older clients).
        // `wsHandle.agents.create` sets `explicitWorkspaceId`, which takes
        // precedence over `caller` in `resolvePlacement`, preserving worktree `cwd`.
        const wsHandle = await target.api.workspaces.create({
          source: {
            kind: "directory",
            path: cwd,
            ...(captainProjectId !== null ? { projectId: captainProjectId } : {}),
          },
          title,
          background: true,
        });
        createdEphemeralWorkspaceId = wsHandle.id;
        try {
          const safeParentId = await resolveSafeParentId(target.api, spec.parentAgentId, degraded);
          resolvedSafeParentId = safeParentId;
          handle = await createWorkspaceAgentWithParentFallback(
            (opts) => wsHandle.agents.create(opts as never),
            baseOptions,
            safeParentId,
            degraded,
          );
        } catch (spawnErr) {
          if (typeof target.api.workspaces.archive === "function") {
            await target.api.workspaces.archive(wsHandle.id, { force: true }).catch(() => {});
          }
          createdEphemeralWorkspaceId = null;
          throw spawnErr;
        }
      } else {
        spawnBranch = "direct-fallback";
        // Fallback for hosts/mocks lacking `workspaces.create`: omit `parent`
        // because `explicitWorkspaceId` is unset and `resolvePlacement` would
        // override worktree `cwd` with `caller.cwd`. Also omit `background`
        // so the member stays visible in `selectSubagentsForParent` via
        // `labels["paseo.parent-agent-id"]`.
        handle = await target.api.agents.create({
          ...baseOptions,
          cwd,
        });
      }
    } catch (error) {
      degraded.push(`spawnAgent:${errorText(error)}`);
      this.logger?.error("paseo-driver", "spawn_failed", `spawnAgent failed for role "${spec.role}"`, {
        runId: spec.runId,
        role: spec.role,
        details: {
          hostId: target.hostId,
          spawnBranch,
          requestedParent: spec.parentAgentId,
          safeParentId: resolvedSafeParentId,
          degraded,
          error: errorText(error),
        },
      });
      throw error;
    }
    let snapshot = handle.current();
    if (snapshot === null && typeof handle.refresh === "function") {
      snapshot = (await handle.refresh().catch(() => null))?.agent ?? null;
    }
    const expectedCwd = spec.cwd !== null && spec.cwd.length > 0
      ? normalizeFsPath(spec.cwd)
      : null;
    if (expectedCwd !== null) {
      const actualCwd = nonEmptyString(snapshot?.cwd ?? handle.cwd);
      if (actualCwd === null || normalizeFsPath(actualCwd) !== expectedCwd) {
        if (
          createdEphemeralWorkspaceId !== null &&
          typeof target.api.workspaces?.archive === "function"
        ) {
          await target.api.workspaces
            .archive(createdEphemeralWorkspaceId, { force: true })
            .catch(() => {});
        }
        const actualLabel = actualCwd === null ? "missing" : actualCwd;
        degraded.push(`cwd-mismatch:${actualLabel}`);
        this.noteDegradation(`spawnAgent:cwd-mismatch(${target.hostId}:${actualLabel})`);
        throw hostError(
          `spawnAgent cwd mismatch on host "${target.hostId}": expected "${expectedCwd}", got "${actualLabel}"`,
          "SPAWN_CWD_MISMATCH",
        );
      }
    }
    const workspaceId =
      snapshot?.workspaceId ??
      handle.workspaceId ??
      createdEphemeralWorkspaceId ??
      spec.workspaceId ??
      "paseo";
    const agentRef: AgentRef = {
      hostId: target.hostId,
      workspaceId,
      agentId: handle.id,
    };
    this.refs.set(agentKey(handle.id), agentRef);
    if (createdEphemeralWorkspaceId !== null && createdEphemeralWorkspaceId !== spec.workspaceId) {
      this.ephemeralWorkspaces.set(agentKey(handle.id), {
        hostId: target.hostId,
        workspaceId: createdEphemeralWorkspaceId,
      });
    }
    this.logger?.info("paseo-driver", "spawn_succeeded", `Spawned agent "${handle.id}" for role "${spec.role}" (${spawnBranch})`, {
      runId: spec.runId,
      role: spec.role,
      agentId: handle.id,
      details: {
        hostId: target.hostId,
        workspaceId,
        spawnBranch,
        requestedParent: spec.parentAgentId,
        safeParentId: resolvedSafeParentId,
        ephemeralWorkspaceId: createdEphemeralWorkspaceId,
        degraded,
      },
    });
    return { agentRef, degraded };
  }

  async sendMessage(
    agentRef: AgentRef,
    text: string,
    opts: SendMessageOpts,
  ): Promise<boolean> {
    const target = await this.getTarget(agentRef.hostId, false);
    if (target.api === null || !target.online) return false;
    const handle = target.api.agents.ref(agentRef.agentId);
    const snapshot = handle.current() ?? (await handle.refresh())?.agent ?? null;
    if (snapshot === null) {
      throw new Error(`Unknown Paseo agent "${agentRef.agentId}" on host "${agentRef.hostId}"`);
    }
    if (snapshot.status === "closed" || (snapshot.archivedAt !== undefined && snapshot.archivedAt !== null)) {
      this.logger?.debug("paseo-driver", "send_skipped_closed", `Skipped sendMessage to closed/archived agent "${agentRef.agentId}"`, {
        agentId: agentRef.agentId,
        details: { hostId: agentRef.hostId, status: snapshot.status },
      });
      return false;
    }
    const busy =
      snapshot.status === "running" ||
      snapshot.status === "initializing" ||
      (snapshot.activeTurn !== undefined && snapshot.activeTurn !== null);
    if (busy && !opts.queueIfBusy) {
      this.logger?.debug("paseo-driver", "send_skipped_busy", `Skipped sendMessage to busy agent "${agentRef.agentId}" (queueIfBusy=false)`, {
        agentId: agentRef.agentId,
        details: { hostId: agentRef.hostId, status: snapshot.status },
      });
      return false;
    }

    const desiredBehavior = opts.busyBehavior ?? "queue";
    const sourceOpts = opts.sourceAgentId ? { sourceAgentId: opts.sourceAgentId } : {};

    // When idle, start a fresh turn directly without forcing an active-turn mode.
    if (!busy) {
      try {
        await handle.send(text, sourceOpts);
        return true;
      } catch (error) {
        const message = errorText(error);
        if (!opts.sourceAgentId || !UNSUPPORTED_FEATURE_PATTERN.test(message)) {
          throw error;
        }
        await handle.send(text);
        return true;
      }
    }

    try {
      await handle.send(text, {
        ...sourceOpts,
        activeTurnBehavior: desiredBehavior,
      });
      return true;
    } catch (error) {
      const message = errorText(error);
      // Graceful fallback when an older Paseo host rejects `"steer"` or `"interrupt"`:
      // retry with `"queue"` before giving up.
      if (
        desiredBehavior !== "queue" &&
        (STEER_UNSUPPORTED_PATTERN.test(message) || UNSUPPORTED_FEATURE_PATTERN.test(message))
      ) {
        this.noteDegradation(`sendMessage:${desiredBehavior}-unsupported(${message})`);
        try {
          await handle.send(text, { ...sourceOpts, activeTurnBehavior: "queue" });
          return true;
        } catch (queueError) {
          const queueMsg = errorText(queueError);
          if (!isQueueUnsupportedError(queueMsg)) {
            throw queueError;
          }
          this.noteDegradation(`sendMessage:queue-unsupported(${queueMsg})`);
          return false;
        }
      }
      if (!isQueueUnsupportedError(message)) {
        throw error;
      }
      this.noteDegradation(`sendMessage:queue-unsupported(${message})`);
      return false;
    }
  }

  async abortAgent(agentRef: AgentRef): Promise<void> {
    const target = await this.getTarget(agentRef.hostId, false);
    if (target.api === null || !target.online) {
      this.noteDegradation("abortAgent:host-offline");
      return;
    }
    const handle = target.api.agents.ref(agentRef.agentId);
    const snapshot = handle.current();
    if (snapshot !== null && (snapshot.status === "closed" || (snapshot.archivedAt !== undefined && snapshot.archivedAt !== null))) {
      return;
    }
    if (!this.abortReloadLogged) {
      this.abortReloadLogged = true;
      this.noteDegradation("abortAgent:via-reload");
      this.warn("abort_agent_via_reload", { agentId: agentRef.agentId });
    }
    await handle.reload();
  }

  async archiveAgent(agentRef: AgentRef): Promise<void> {
    const target = await this.getTarget(agentRef.hostId, false);
    if (target.api === null || !target.online) {
      this.noteDegradation("archiveAgent:host-offline");
      return;
    }
    await target.api.agents.ref(agentRef.agentId).archive();
    const key = agentKey(agentRef.agentId);
    const ephemeral = this.ephemeralWorkspaces.get(key);
    if (ephemeral !== undefined) {
      this.ephemeralWorkspaces.delete(key);
      if (typeof target.api.workspaces?.archive === "function") {
        await target.api.workspaces
          .archive(ephemeral.workspaceId, { force: true })
          .catch(() => {});
      }
    }
  }

  async getAgentState(
    agentRef: AgentRef,
  ): Promise<"idle" | "working" | "attention" | "closed" | "offline"> {
    const key = agentKey(agentRef.agentId);
    const cachedPhase = this.phases.get(key);
    if (cachedPhase?.closed === true) return "closed";
    const target = await this.getTarget(agentRef.hostId, false);
    if (target.api === null || !target.online) return "offline";
    const handle = target.api.agents.ref(agentRef.agentId);
    const snapshot = handle.current() ?? (await handle.refresh())?.agent ?? null;
    if (snapshot === null) {
      throw new Error(`Unknown Paseo agent "${agentRef.agentId}" on host "${agentRef.hostId}"`);
    }
    if (snapshot.status === "closed" || (snapshot.archivedAt !== undefined && snapshot.archivedAt !== null)) {
      return "closed";
    }
    if (
      snapshot.status === "error" ||
      snapshot.attentionReason === "permission" ||
      snapshot.attentionReason === "error" ||
      (snapshot.pendingPermissions?.length ?? 0) > 0
    ) {
      return "attention";
    }
    if (
      snapshot.status === "running" ||
      snapshot.status === "initializing" ||
      (snapshot.activeTurn !== undefined && snapshot.activeTurn !== null)
    ) {
      return "working";
    }
    return "idle";
  }

  async readRecentUserMessages(agentRef: AgentRef, sinceMs: number): Promise<{ text: string; at: number }[]> {
    const target = await this.getTarget(agentRef.hostId, false);
    if (target.api === null || !target.online) {
      this.noteDegradation("readRecentUserMessages:host-offline");
      return [];
    }
    try {
      const handle = target.api.agents.ref(agentRef.agentId);
      let payload = await handle.timeline.refetch({
        direction: "tail",
        limit: TIMELINE_PAGE_LIMIT,
        projection: "projected",
      });
      const entries = new Map<string, (typeof payload.entries)[number]>();
      const seenCursors = new Set<string>();
      for (let pageIndex = 0; pageIndex < MAX_TIMELINE_PAGES; pageIndex += 1) {
        let reachedOlder = false;
        for (const entry of payload.entries) {
          const at = Date.parse(entry.timestamp);
          if (Number.isFinite(at) && at < sinceMs) reachedOlder = true;
          const key = `${entry.provider}:${entry.seqStart}:${entry.seqEnd}:${entry.timestamp}`;
          if (!entries.has(key)) entries.set(key, entry);
        }
        const startCursor = payload.startCursor;
        const hasOlder = payload.hasOlder !== false && startCursor !== null && startCursor !== undefined;
        if (reachedOlder || !hasOlder || payload.entries.length === 0) break;
        const cursorKey = `${startCursor.epoch}:${startCursor.seq}`;
        if (seenCursors.has(cursorKey)) break;
        seenCursors.add(cursorKey);
        try {
          payload = await handle.timeline.refetch({
            direction: "before",
            cursor: startCursor,
            limit: TIMELINE_PAGE_LIMIT,
            projection: "projected",
          });
        } catch (error) {
          this.noteDegradation(
            `readRecentUserMessages:older-page(${errorText(error)})`,
          );
          break;
        }
      }
      const messages: { text: string; at: number }[] = [];
      for (const entry of entries.values()) {
        const at = Date.parse(entry.timestamp);
        if (!Number.isFinite(at) || at < sinceMs) continue;
        if (entry.item.type === "user_message") {
          if (entry.item.text.trimStart().startsWith("<orchestrator_inbox")) {
            continue;
          }
          messages.push({ text: entry.item.text, at });
          continue;
        }
        const questionAnswer = extractQuestionAnswerText(entry.item);
        if (questionAnswer !== null) {
          messages.push({ text: questionAnswer, at });
        }
      }
      return messages.sort((left, right) => left.at - right.at);
    } catch (error) {
      this.noteDegradation(`readRecentUserMessages:timeline-fallback(${errorText(error)})`);
      return [];
    }
  }

  subscribeEvents(listener: (ev: HostAgentEvent) => void): () => void {
    this.listeners.add(listener);
    const paseo = tryLivePaseo();
    if (paseo !== null) this.bindLocal(paseo);
    this.startPolling();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.stopPolling();
    };
  }

  /** Stops polling, detaches subscriptions, and disposes remote route clients. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopPolling();
    this.listeners.clear();
    if (this.detachLive !== null) {
      this.detachLive();
      this.detachLive = null;
    }
    for (const unsubscribe of this.attached.values()) {
      try {
        unsubscribe();
      } catch {
        // Subscription cleanup is best-effort.
      }
    }
    this.attached.clear();
    for (const pending of this.remoteClients.values()) {
      void pending.then((api) => api.dispose()).catch(() => undefined);
    }
    if (this.localApi !== null) clearLivePaseo(this.localApi);
    this.remoteClients.clear();
    this.refs.clear();
    this.phases.clear();
    this.hostOnline.clear();
    this.hostAliases.clear();
    this.localApi = null;
  }

  private bindLocal(api: PaseoApi): void {
    if (this.localApi === api) return;
    const previous = this.localApi;
    if (previous !== null) {
      const unsubscribe = this.attached.get(previous);
      if (unsubscribe !== undefined) {
        try {
          unsubscribe();
        } catch {
          // Subscription cleanup is best-effort.
        }
        this.attached.delete(previous);
      }
    }
    this.localApi = api;
    if (this.disposed) return;
    this.attachApi(api, LOCAL_HOST);
    if (this.listeners.size > 0) this.startPolling();
  }

  private attachApi(api: PaseoApi, fallbackHostId: string): void {
    if (this.attached.has(api)) return;
    try {
      const unsubscribe = api.agents.subscribe((update) => {
        this.onAgentUpdate(fallbackHostId, update);
      });
      this.attached.set(api, unsubscribe);
    } catch (error) {
      this.noteDegradation(`subscribeEvents:unavailable(${errorText(error)})`);
    }
  }

  private registerHostAliases(directory: HostDirectory): void {
    const selfLabel = nonEmptyString(directory.self.label);
    const selfServerId = nonEmptyString(
      (directory.self as { serverId?: unknown }).serverId,
    );
    this.hostAliases.clear();
    this.hostAliases.set(normalizeHostKey(LOCAL_HOST), LOCAL_HOST);
    if (selfLabel !== null) this.hostAliases.set(normalizeHostKey(selfLabel), LOCAL_HOST);
    if (selfServerId !== null) this.hostAliases.set(normalizeHostKey(selfServerId), LOCAL_HOST);
    for (const host of directory.hosts) {
      const canonical = summaryHostId(host);
      this.hostAliases.set(normalizeHostKey(canonical), canonical);
      const label = nonEmptyString(host.label);
      const serverId = nonEmptyString(host.serverId);
      const registrationId = nonEmptyString(host.registrationId);
      if (label !== null) this.hostAliases.set(normalizeHostKey(label), canonical);
      if (serverId !== null) this.hostAliases.set(normalizeHostKey(serverId), canonical);
      if (registrationId !== null) this.hostAliases.set(normalizeHostKey(registrationId), canonical);
    }
  }

  private async getTarget(hostId: string, requireOnline: boolean): Promise<HostTarget> {
    const paseo = tryLivePaseo();
    if (paseo === null) {
      throw hostError(
        "No active Paseo client captured yet; call capturing(host) from a plugin hook before using the host driver.",
        "PASEO_NOT_READY",
      );
    }
    const hostKey = normalizeHostKey(hostId);
    if (hostKey === LOCAL_HOST) {
      return { api: paseo, scopeKey: LOCAL_HOST, hostId: LOCAL_HOST, online: true };
    }
    const directory = await paseo.hosts.list();
    this.registerHostAliases(directory);
    const selfLabel = nonEmptyString(directory.self.label);
    const selfServerId = nonEmptyString(
      (directory.self as { serverId?: unknown }).serverId,
    );
    if (
      (selfLabel !== null && normalizeHostKey(selfLabel) === hostKey) ||
      (selfServerId !== null && normalizeHostKey(selfServerId) === hostKey)
    ) {
      return { api: paseo, scopeKey: LOCAL_HOST, hostId: LOCAL_HOST, online: true };
    }
    const canonical = this.hostAliases.get(hostKey) ?? null;
    if (canonical === LOCAL_HOST) {
      return { api: paseo, scopeKey: LOCAL_HOST, hostId: LOCAL_HOST, online: true };
    }
    const host =
      canonical === null
        ? undefined
        : directory.hosts.find((candidate) => summaryHostId(candidate) === canonical);
    if (host === undefined) {
      throw hostError(`Unknown Paseo host "${hostId}"`, "HOST_NOT_FOUND");
    }
    if (!summaryOnline(host)) {
      if (requireOnline) {
        throw hostError(`HOST_OFFLINE: Paseo host "${hostId}" is offline`, "host_offline");
      }
      return {
        api: null,
        scopeKey: host.serverId ?? host.registrationId,
        hostId: canonical ?? summaryHostId(host),
        online: false,
      };
    }
    const serverId = host.serverId;
    if (serverId === null) {
      throw hostError(`HOST_OFFLINE: Paseo host "${hostId}" has no serverId`, "host_offline");
    }
    const api = await this.getRemoteApi(paseo, serverId, summaryHostId(host));
    return { api, scopeKey: serverId, hostId: summaryHostId(host), online: true };
  }

  private getRemoteApi(
    paseo: PaseoApi,
    serverId: string,
    fallbackHostId: string,
  ): Promise<PaseoApi> {
    const existing = this.remoteClients.get(serverId);
    if (existing !== undefined) return existing;
    const pending = paseo.hosts
      .client(serverId)
      .then((api) => {
        if (this.disposed) {
          void api.dispose().catch(() => undefined);
        } else {
          this.attachApi(api, fallbackHostId);
        }
        return api;
      })
      .catch((error: unknown) => {
        this.remoteClients.delete(serverId);
        throw error;
      });
    this.remoteClients.set(serverId, pending);
    return pending;
  }

  private async providersForTarget(
    api: PaseoApi,
    catalogHostId: string,
  ): Promise<ProviderCatalogEntry[]> {
    try {
      const snapshot = await api.providers.snapshot();
      return providerCatalogFromSnapshot(catalogHostId, snapshot.entries);
    } catch (error) {
      this.noteDegradation(
        `listProviders:${catalogHostId}:snapshot-fallback(${errorText(error)})`,
      );
      try {
        const availability = await api.providers.listAvailable();
        return providerCatalogFromAvailability(catalogHostId, availability);
      } catch (fallbackError) {
        this.noteDegradation(
          `listProviders:${catalogHostId}:unavailable(${errorText(fallbackError)})`,
        );
        return [];
      }
    }
  }

  private reconcileHostOnline(hosts: readonly HostInfo[]): void {
    const seen = new Set<string>();
    for (const host of hosts) {
      seen.add(host.hostId);
      const previous = this.hostOnline.get(host.hostId);
      this.hostOnline.set(host.hostId, host.online);
      if (previous !== undefined && previous !== host.online) {
        this.publish({
          type: "host_status_changed",
          hostId: host.hostId,
          online: host.online,
          at: this.now(),
        });
      }
    }
    for (const [hostId, online] of [...this.hostOnline]) {
      if (seen.has(hostId)) continue;
      this.hostOnline.delete(hostId);
      if (online) {
        this.publish({
          type: "host_status_changed",
          hostId,
          online: false,
          at: this.now(),
        });
      }
    }
  }

  private onAgentUpdate(fallbackHostId: string, update: PaseoAgentUpdate): void {
    if (this.disposed) return;
    const at = this.now();
    // Local agents are covered by the plugin hooks (agent.turn.after,
    // agent.permission.before, agent.close.after, agent.archive.after). Let the
    // subscription publish only for remote-host agents so each engine event is
    // delivered once.
    const localHooksOwnEvents = fallbackHostId === LOCAL_HOST;
    if (update.kind === "remove") {
      const key = agentKey(update.agentId);
      const phase = this.phases.get(key);
      const agentRef: AgentRef = this.refs.get(key) ?? {
        hostId: fallbackHostId,
        workspaceId: "paseo",
        agentId: update.agentId,
      };
      if (!localHooksOwnEvents && phase?.closed !== true) {
        this.publish({ type: "agent_closed", agentRef, at });
      }
      this.phases.delete(key);
      this.refs.delete(key);
      return;
    }
    const snapshot = update.agent;
    const key = agentKey(snapshot.id);
    let agentRef = this.refs.get(key);
    if (agentRef === undefined) {
      agentRef = {
        hostId: fallbackHostId,
        workspaceId: snapshot.workspaceId ?? "paseo",
        agentId: snapshot.id,
      };
      this.refs.set(key, agentRef);
    }
    const previous = this.phases.get(key);
    const phase = phaseFromSnapshot(snapshot);
    const pendingFirst = snapshot.pendingPermissions?.[0];
    if (
      !localHooksOwnEvents &&
      phase.pendingCount > 0 &&
      (previous === undefined || previous.pendingCount === 0)
    ) {
      this.publish({
        type: "permission_waiting",
        agentRef,
        reason:
          pendingFirst?.title ??
          pendingFirst?.name ??
          pendingFirst?.description ??
          "permission requested",
        at,
      });
    }
    const wasRunning = previous?.status === "running" || previous?.status === "initializing";
    const finishedNow =
      snapshot.attentionReason === "finished" ||
      (wasRunning &&
        snapshot.status === "idle" &&
        (snapshot.attentionReason === null || snapshot.attentionReason === undefined) &&
        (snapshot.pendingPermissions?.length ?? 0) === 0);
    if (
      !localHooksOwnEvents &&
      finishedNow &&
      (previous === undefined ||
        previous.attentionReason !== "finished" ||
        previous.status === "running" ||
        previous.status === "initializing" ||
        previous.pendingCount > 0)
    ) {
      this.publish({ type: "turn_finished", agentRef, at });
    }
    const isErrorSnapshot =
      snapshot.status === "error" || snapshot.attentionReason === "error";
    if (
      !localHooksOwnEvents &&
      isErrorSnapshot &&
      (previous === undefined ||
        (previous.status !== "error" && previous.attentionReason !== "error") ||
        previous.lastError !== (snapshot.lastError ?? null))
    ) {
      const message = snapshot.lastError ?? "Paseo provider reported an error";
      this.publish({
        type: "provider_error",
        agentRef,
        trigger: triggerForError(message),
        message,
        at,
      });
    }
    if (!localHooksOwnEvents && phase.closed && previous?.closed !== true) {
      this.publish({ type: "agent_closed", agentRef, at });
    }
    this.phases.set(key, phase);
  }

  private publish(event: HostAgentEvent): void {
    this.logger?.debug("paseo-driver", "host_event", `Published host event "${event.type}"`, {
      agentId: "agentRef" in event ? event.agentRef.agentId : undefined,
      details: {
        type: event.type,
        ...("hostId" in event ? { hostId: event.hostId, online: event.online } : {}),
        ...("reason" in event ? { reason: event.reason } : {}),
        ...("trigger" in event ? { trigger: event.trigger } : {}),
      },
    });
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber failures; the engine reports driver errors elsewhere.
      }
    }
  }

  private warn(event: string, payload: Record<string, unknown>): void {
    if (this.logger) {
      this.logger.warn("paseo-driver", event, `paseo-driver ${event}`, {
        agentId: typeof payload.agentId === "string" ? payload.agentId : undefined,
        details: payload,
      });
      return;
    }
    console.warn(
      `[orchestrator] paseo-driver ${event}:`,
      JSON.stringify({ event, at: this.now(), ...payload }),
    );
  }

  private noteDegradation(note: string): void {
    if (!this.degradations.includes(note)) {
      this.degradations.push(note);
      this.logger?.warn("paseo-driver", "degradation", note);
    }
  }

  private startPolling(): void {
    if (this.disposed || this.pollIntervalMs <= 0 || this.pollTimer !== null) return;
    const timer = setInterval(() => {
      void this.listHosts().catch((error: unknown) => {
        this.warn("host_metadata_sync_failed", {
          message: errorText(error),
          code:
            error !== null && typeof error === "object" && "code" in error
              ? String((error as { code?: unknown }).code ?? "")
              : null,
        });
      });
    }, this.pollIntervalMs);
    timer.unref?.();
    this.pollTimer = timer;
  }

  private stopPolling(): void {
    if (this.pollTimer === null) return;
    clearInterval(this.pollTimer);
    this.pollTimer = null;
  }
}
