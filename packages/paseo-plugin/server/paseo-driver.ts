import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { OrchestratorLogger } from "@baton/core";
import type { AgentRef } from "@baton/protocol";
import type { RoleRouteEndpoint } from "@baton/core";
import type { CatalogProfile } from "../shared/rpc.js";
import type {
  AgentActivityItem,
  AgentActivitySnapshot,
  HostAgentEvent,
  HostDriver,
  HostInfo,
  ProviderCatalogEntry,
  ProviderErrorTrigger,
  ResolvedAgentProfile,
  SendMessageOpts,
  SpawnAgentSpec,
  StatelessTriageRequest,
  TargetOs,
} from "@baton/server";
import {
  appendNativeOrchestration,
  listNativeAgentProfiles,
  nativeProfileLaunchConfig,
  readNativeAgentProfile,
  type NativeAgentConfig,
} from "./native-profiles.js";
import {
  clearLivePaseo,
  onLivePaseo,
  tryLivePaseo,
  type PaseoAgentHandle,
  type PaseoAgentUpdate,
  type PaseoApi,
} from "./live-paseo.js";
import {
  buildThinkingCatalogFromSnapshot,
  sanitizeThinkingOption,
} from "./thinking-options.js";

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
const MAX_ACTIVITY_PAGE_LIMIT = 40;
const MIN_TRIAGE_TIMEOUT_MS = 1_000;
const MAX_TRIAGE_TIMEOUT_MS = 20_000;
const SIDECAR_LABEL_VALUE = "stall-triage-sidecar";
const SIDECAR_METADATA_KEY = "orchestrator.sidecar";
const SIDECAR_METADATA_VALUE = "stall-triage";
const SIDECAR_DENY_MESSAGE =
  "Stall triage sidecar is strictly read-only and has no tools.";
const UNSAFE_SIDECAR_MODE_PATTERN =
  /(unattended|bypass[\s_-]*permissions?|yolo|danger|full[\s_-]*access|auto[\s_-]*approve|skip[\s_-]*permissions?|accept[\s_-]*edits?|auto[\s_-]*edit)/i;
const PLANNING_READONLY_MODE_PATTERN =
  /^(plan|planning|read[-_]?only|readonly|ask[-_]?only)$/i;
const SAFE_MODE_PATTERN =
  /^(read[-_]?only|readonly|safe|ask|ask[-_]?only|review|inspect|supervised)$/i;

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
  const modes = entry.modes;
  const supportsReadOnlySandbox =
    Array.isArray(modes) && modes.length > 0
      ? selectSafeSidecarModeId(modes) !== null
      : undefined;
  return {
    supportsReasoningEffort,
    supportsToolPolicies: true,
    supportsMcpServers: true,
    supportsAppendSystemPrompt: true,
    ...(supportsReadOnlySandbox !== undefined ? { supportsReadOnlySandbox } : {}),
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
        ...(model.thinkingOptions !== undefined
          ? {
              thinkingOptions: model.thinkingOptions.map((option) => ({
                id: option.id,
              })),
            }
          : {}),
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

function triggerForError(message: string): ProviderErrorTrigger {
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

/**
 * Copies spawn env entries verbatim, preserving empty-string values (for
 * example `BATON_SKILL_MASK: ""` which intentionally disables skill mounting).
 * Never filters entries by truthiness.
 */
function passthroughSpawnEnv(
  env: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!env) return out;
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

function buildAgentLabels(
  spec: SpawnAgentSpec,
  attemptId: string | undefined,
  options: { promptInjectedByConfig: boolean },
): Record<string, string> {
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
  // Mark persisted Baton prompt delivery so `agent.open.before` does not
  // append the same prompt a second time. Profile roles delivered through the
  // local hook leave this label unset on purpose.
  if (
    options.promptInjectedByConfig &&
    labels["orchestrator.system-prompt"] === undefined
  ) {
    labels["orchestrator.system-prompt"] = "injected";
  }
  return labels;
}

function profileLaunchToAgentConfig(profile: ResolvedAgentProfile): NativeAgentConfig {
  const launch = profile.launch;
  return {
    provider: launch.provider,
    ...(launch.thinkingOptionId !== undefined
      ? { thinkingOptionId: launch.thinkingOptionId }
      : {}),
    ...(launch.modeId !== undefined ? { modeId: launch.modeId } : {}),
    ...(launch.featureValues !== undefined
      ? { featureValues: launch.featureValues }
      : {}),
    ...(launch.options !== undefined ? { options: launch.options } : {}),
    ...(launch.toolPolicy !== undefined && launch.toolPolicy !== null
      ? { toolPolicy: launch.toolPolicy as NativeAgentConfig["toolPolicy"] }
      : {}),
    ...(launch.systemPrompt !== undefined
      ? { systemPrompt: launch.systemPrompt }
      : {}),
    ...(launch.mcpServers !== undefined
      ? { mcpServers: launch.mcpServers as NativeAgentConfig["mcpServers"] }
      : {}),
  };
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

function extractContextTokens(
  snapshot:
    | {
        lastUsage?: {
          contextWindowUsedTokens?: number;
          inputTokens?: number;
        };
      }
    | null
    | undefined,
): number | null {
  const used = snapshot?.lastUsage?.contextWindowUsedTokens;
  if (typeof used === "number" && Number.isFinite(used)) return used;
  const input = snapshot?.lastUsage?.inputTokens;
  if (typeof input === "number" && Number.isFinite(input)) return input;
  return null;
}

function truncateHead(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 1)}…`;
}

function truncateTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(text.length - maxChars);
  return `…${text.slice(text.length - (maxChars - 1))}`;
}

function stringifyCompact(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  if (value instanceof Error) return value.message;
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

function formatToolCallSummary(item: Record<string, unknown>): string {
  const name = typeof item.name === "string" ? item.name : "tool";
  const detail =
    item.detail && typeof item.detail === "object"
      ? (item.detail as Record<string, unknown>)
      : null;
  if (!detail) return name;
  switch (detail.type) {
    case "shell":
      return `${name}: ${typeof detail.command === "string" ? detail.command : ""}`.trim();
    case "read":
    case "edit":
    case "write":
      return `${name}: ${typeof detail.filePath === "string" ? detail.filePath : ""}`.trim();
    case "search":
      return `${name}: ${typeof detail.query === "string" ? detail.query : ""}`.trim();
    case "fetch":
      return `${name}: ${typeof detail.url === "string" ? detail.url : ""}`.trim();
    case "sub_agent":
      return `${name}: ${typeof detail.description === "string" ? detail.description : typeof detail.subAgentType === "string" ? detail.subAgentType : ""}`.trim();
    case "plain_text":
      return `${name}: ${typeof detail.label === "string" ? detail.label : typeof detail.text === "string" ? detail.text : ""}`.trim();
    case "plan":
      return `${name}: ${typeof detail.text === "string" ? detail.text : ""}`.trim();
    case "worktree_setup":
      return `${name}: ${typeof detail.worktreePath === "string" ? detail.worktreePath : ""}`.trim();
    case "unknown": {
      const inputStr = stringifyCompact(detail.input);
      return inputStr ? `${name}: ${inputStr}` : name;
    }
    default:
      return name;
  }
}

function formatToolResultSummary(item: Record<string, unknown>): string {
  if (item.error !== null && item.error !== undefined) {
    const errText = stringifyCompact(item.error).trim();
    if (errText.length > 0) return `error: ${errText}`;
  }
  const detail =
    item.detail && typeof item.detail === "object"
      ? (item.detail as Record<string, unknown>)
      : null;
  if (!detail) return "";
  switch (detail.type) {
    case "shell": {
      const parts: string[] = [];
      if (typeof detail.exitCode === "number") parts.push(`exit=${detail.exitCode}`);
      if (typeof detail.output === "string" && detail.output.trim().length > 0) {
        parts.push(detail.output.trim());
      }
      return parts.join(" ");
    }
    case "read":
    case "search":
      return typeof detail.content === "string" ? detail.content.trim() : "";
    case "fetch": {
      const parts: string[] = [];
      if (typeof detail.code === "number") parts.push(`http=${detail.code}`);
      if (typeof detail.result === "string" && detail.result.trim().length > 0) {
        parts.push(detail.result.trim());
      }
      return parts.join(" ");
    }
    case "sub_agent":
    case "worktree_setup":
      return typeof detail.log === "string" ? detail.log.trim() : "";
    case "plain_text":
      return typeof detail.text === "string" ? detail.text.trim() : "";
    case "unknown":
      return stringifyCompact(detail.output).trim();
    default:
      return "";
  }
}

type ProviderModeLike = {
  readonly id: string;
  readonly label: string;
  readonly colorTier?: string;
  readonly isUnattended?: boolean;
};

/**
 * Selects the lowest-privilege non-unattended read-only mode for the sidecar.
 * Returns `null` (fail-closed) when no safe mode can be confirmed.
 */
export function selectSafeSidecarModeId(
  modes: ReadonlyArray<ProviderModeLike> | undefined,
): string | null {
  if (!modes || modes.length === 0) return null;
  const ranked: Array<{ id: string; rank: number; index: number }> = [];
  for (let index = 0; index < modes.length; index += 1) {
    const mode = modes[index];
    if (!mode || typeof mode.id !== "string" || mode.id.trim().length === 0) {
      continue;
    }
    if (mode.isUnattended === true) continue;
    if (mode.colorTier?.toLowerCase() === "dangerous") continue;
    if (
      UNSAFE_SIDECAR_MODE_PATTERN.test(mode.id) ||
      UNSAFE_SIDECAR_MODE_PATTERN.test(mode.label ?? "")
    ) {
      continue;
    }
    const tier = mode.colorTier?.toLowerCase();
    let rank: number | null = null;
    if (tier === "planning" || PLANNING_READONLY_MODE_PATTERN.test(mode.id)) {
      rank = 0;
    } else if (tier === "safe" || SAFE_MODE_PATTERN.test(mode.id)) {
      rank = 1;
    }
    // Fail-closed: reject moderate and any unknown/unconfirmed permission modes.
    if (rank === null) continue;
    ranked.push({ id: mode.id, rank, index });
  }
  if (ranked.length === 0) return null;
  ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return ranked[0]!.id;
}

const UNATTENDED_MEMBER_MODE_IDS = new Set([
  "full-access",
  "full_access",
  "bypasspermissions",
  "bypass-permissions",
  "bypass_permissions",
  "danger-full-access",
  "danger_full_access",
  "unattended",
  "yolo",
  "auto-approve",
  "auto_approve",
  "auto",
]);

const EDIT_MEMBER_MODE_IDS = new Set([
  "accept-edits",
  "accept_edits",
  "auto-edit",
  "auto_edit",
]);

/**
 * Selects a non-destructive unattended/auto-approve mode for a write-capable
 * Baton member so flat roles (e.g. `rworker`) do not fall into the interactive
 * `ask` default. Returns `null` when the role is read-only without bash or no
 * matching mode is available.
 */
export function selectMemberModeId(
  modes: ReadonlyArray<ProviderModeLike> | undefined,
  effectivePermissions: SpawnAgentSpec["effectivePermissions"],
): string | null {
  if (!effectivePermissions) return null;
  if (
    effectivePermissions.permissions === "read-only" &&
    !effectivePermissions.allowBash
  ) {
    return null;
  }
  if (!(effectivePermissions.permissions === "write" || effectivePermissions.allowBash === true)) {
    return null;
  }
  if (!modes || modes.length === 0) return null;

  // Priority 1: explicit unattended metadata wins regardless of id spelling.
  for (const mode of modes) {
    if (!mode || typeof mode.id !== "string") continue;
    const id = mode.id.trim();
    if (id.length === 0) continue;
    if (mode.isUnattended === true) return id;
  }

  // Priority 2: legacy providers without `isUnattended` metadata. Strictly skip
  // modes that explicitly declare `isUnattended: false` (e.g. antigravity `auto`).
  for (const mode of modes) {
    if (!mode || typeof mode.id !== "string") continue;
    const id = mode.id.trim();
    if (id.length === 0) continue;
    if (mode.isUnattended === false) continue;
    if (UNATTENDED_MEMBER_MODE_IDS.has(id.toLowerCase())) return id;
  }

  // Priority 3: write-only roles (no bash) may use an accept-edits mode.
  if (
    effectivePermissions.permissions === "write" &&
    !effectivePermissions.allowBash
  ) {
    for (const mode of modes) {
      if (!mode || typeof mode.id !== "string") continue;
      const id = mode.id.trim();
      if (id.length === 0) continue;
      if (mode.isUnattended === false) continue;
      if (EDIT_MEMBER_MODE_IDS.has(id.toLowerCase())) return id;
    }
  }
  return null;
}

async function probeProviderModes(
  api: PaseoApi,
  providerName: string,
): Promise<ReadonlyArray<ProviderModeLike> | undefined> {
  let modes: ReadonlyArray<ProviderModeLike> | undefined;
  if (typeof api.providers?.snapshot === "function") {
    const snapshot = await api.providers.snapshot();
    const entry = (snapshot.entries ?? []).find(
      (candidate) => candidate.provider === providerName,
    );
    if (entry) modes = entry.modes;
  }
  if (
    (!modes || modes.length === 0) &&
    typeof api.providers?.listModes === "function"
  ) {
    const modePayload = await api.providers.listModes(providerName);
    modes = modePayload.modes;
  }
  return modes;
}

function isSidecarSnapshotMetadata(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  return metadata?.[SIDECAR_METADATA_KEY] === SIDECAR_METADATA_VALUE;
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
  private readonly sidecarAgentIds = new Set<string>();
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

  /** Enumerate native profiles in each host's own namespace for the team editor. */
  async listNativeAgentProfiles(hostId?: string): Promise<CatalogProfile[]> {
    let hosts: HostInfo[];
    try {
      hosts = await this.listHosts();
    } catch (error) {
      this.noteDegradation(`listNativeProfiles:${errorText(error)}`);
      hosts = [{
        hostId: LOCAL_HOST,
        serverId: null,
        label: "Local Paseo",
        online: true,
        os: localOs(),
        capabilities: [localOs(), process.arch, "paseo"],
      }];
    }
    const requested = hostId?.trim();
    const selected = hosts.filter((host) => !requested || host.hostId === requested);
    const result: CatalogProfile[] = [];
    for (const host of selected) {
      try {
        const target = await this.getTarget(host.hostId, false);
        if (target.api === null) continue;
        const profiles = await listNativeAgentProfiles(target.api);
        result.push(...profiles.map((profile) => ({ ...profile, hostId: target.hostId })));
      } catch (error) {
        this.noteDegradation(`listNativeProfiles:${host.hostId}:${errorText(error)}`);
      }
    }
    return result;
  }

  async resolveAgentProfile(
    hostId: string,
    profileId: string,
  ): Promise<ResolvedAgentProfile> {
    const fail = (message: string): Error =>
      Object.assign(new Error(`ERR_ROLE_UNRESOLVED: ${message}`), {
        code: "ERR_ROLE_UNRESOLVED",
      });
    let target: HostTarget;
    try {
      target = await this.getTarget(hostId, true);
    } catch (error) {
      throw fail(
        `cannot resolve native AgentProfile "${profileId}" on host "${hostId}": ${errorText(error)}`,
      );
    }
    if (target.api === null) {
      throw fail(
        `cannot resolve native AgentProfile "${profileId}" on host "${hostId}": host is offline`,
      );
    }
    try {
      const profile = await readNativeAgentProfile(target.api, profileId);
      const launch = nativeProfileLaunchConfig(profile);
      const provider = profile.provider.trim();
      if (!provider) {
        throw fail(`native AgentProfile "${profileId}" has no provider`);
      }
      return {
        id: profile.id,
        hostId: target.hostId,
        provider,
        ...(profile.model !== undefined ? { model: profile.model } : {}),
        launch: {
          provider: launch.provider,
          ...(launch.thinkingOptionId !== undefined
            ? { thinkingOptionId: launch.thinkingOptionId }
            : {}),
          ...(launch.modeId !== undefined ? { modeId: launch.modeId } : {}),
          ...(launch.featureValues !== undefined
            ? { featureValues: launch.featureValues }
            : {}),
          ...(launch.options !== undefined ? { options: launch.options } : {}),
          ...(launch.toolPolicy !== undefined && launch.toolPolicy !== null
            ? { toolPolicy: launch.toolPolicy }
            : {}),
          ...(launch.systemPrompt !== undefined
            ? { systemPrompt: launch.systemPrompt }
            : {}),
          ...(launch.mcpServers !== undefined
            ? {
                mcpServers:
                  launch.mcpServers as unknown as Record<string, unknown>,
              }
            : {}),
        },
      };
    } catch (error) {
      const message = errorText(error);
      if (message.startsWith("ERR_ROLE_UNRESOLVED:")) throw error;
      throw fail(
        `cannot resolve native AgentProfile "${profileId}" on host "${hostId}": ${message}`,
      );
    }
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
    const isLocalTarget = target.hostId === LOCAL_HOST;
    const profileHookAppend =
      spec.profile !== undefined &&
      isLocalTarget &&
      spec.appendMemberPromptViaHook === true;
    let config: NativeAgentConfig;
    if (spec.profile !== undefined) {
      const profileConfig = profileLaunchToAgentConfig(spec.profile);
      if (profileHookAppend) {
        // Local hook appends the Baton member prompt and the :18787 orchestrator
        // MCP; keep the profile's own systemPrompt and external MCP servers.
        config = profileConfig;
      } else if (isLocalTarget) {
        // Provider without appendSystemPrompt support still needs Baton's
        // prompt, so persist it with the profile prompt; local orchestrator MCP
        // remains hook-owned.
        config = appendNativeOrchestration({
          config: profileConfig,
          systemPrompt: spec.systemPrompt,
        });
      } else {
        config = appendNativeOrchestration({
          config: profileConfig,
          systemPrompt: spec.systemPrompt,
          ...(spec.mcpEndpoint !== undefined
            ? { mcpEndpoint: spec.mcpEndpoint }
            : {}),
        });
      }
    } else {
      // Local Paseo agents receive native in-process `member_*` tools via the
      // `agent.open.before` hook, so persisting `config.mcpServers["orchestrator"]`
      // is unnecessary on the local host and would collide with plugin MCP config.
      // Remote hosts still receive HTTP MCP credentials in `config.mcpServers`.
      const mcpServers =
        spec.mcpEndpoint !== undefined && !isLocalTarget
          ? mcpServersForSpec(spec.mcpEndpoint)
          : undefined;
      config = {
        provider: `${spec.endpoint.provider}/${spec.endpoint.model}`,
        ...(spec.endpoint.thinking !== undefined
          ? { thinkingOptionId: spec.endpoint.thinking }
          : {}),
        systemPrompt: spec.systemPrompt,
        ...(mcpServers !== undefined ? { mcpServers } : {}),
      };
    }
    if (
      config.modeId === undefined &&
      spec.effectivePermissions !== undefined &&
      (spec.effectivePermissions.permissions === "write" ||
        spec.effectivePermissions.allowBash === true)
    ) {
      const providerName = spec.profile?.provider ?? spec.endpoint.provider;
      try {
        const providerModes = await probeProviderModes(target.api, providerName);
        const memberModeId = selectMemberModeId(
          providerModes,
          spec.effectivePermissions,
        );
        if (memberModeId !== null) {
          config = { ...config, modeId: memberModeId };
        }
      } catch (error) {
        degraded.push(`member-mode-probe:${errorText(error)}`);
        this.noteDegradation(
          `spawnAgent:member-mode-probe(${errorText(error)})`,
        );
      }
    }
    const title = spec.title?.trim() || spec.role;
    const metadata: Record<string, string> = { hostId: target.hostId };
    if (spec.parentAgentId) metadata["orchestrator.parentAgentId"] = spec.parentAgentId;
    const baseOptions = {
      config,
      title,
      env: passthroughSpawnEnv(spec.env),
      ...(spec.initialPrompt.length > 0 ? { prompt: spec.initialPrompt } : {}),
      labels: buildAgentLabels(spec, attemptId, {
        promptInjectedByConfig: !profileHookAppend && spec.systemPrompt.trim().length > 0,
      }),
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

  async getAgentContextTokens(agentRef: AgentRef): Promise<number | null> {
    try {
      const target = await this.getTarget(agentRef.hostId, false);
      if (target.api === null || !target.online) return null;
      const handle = target.api.agents.ref(agentRef.agentId);
      const snapshot =
        handle.current() ??
        (typeof handle.refresh === "function"
          ? (await handle.refresh().catch(() => null))?.agent ?? null
          : null);
      return extractContextTokens(snapshot);
    } catch (error) {
      this.noteDegradation(`getAgentContextTokens(${errorText(error)})`);
      return null;
    }
  }

  async readRecentActivities(
    agentRef: AgentRef,
    opts: { limit: number; maxCharsPerItem: number },
  ): Promise<AgentActivitySnapshot | null> {
    const target = await this.getTarget(agentRef.hostId, false);
    if (target.api === null || !target.online) {
      this.noteDegradation("readRecentActivities:host-offline");
      return null;
    }
    try {
      const handle = target.api.agents.ref(agentRef.agentId);
      const limit = Math.max(
        1,
        Math.min(Math.trunc(opts.limit), MAX_ACTIVITY_PAGE_LIMIT),
      );
      const maxChars = Math.max(1, Math.trunc(opts.maxCharsPerItem));
      // Strictly single-page tail fetch (RFC §4.2): never paginate.
      const payload = await handle.timeline.refetch({
        direction: "tail",
        limit,
        projection: "projected",
      });
      const snapshot = payload.agent ?? handle.current() ?? null;
      const activeTurnId = snapshot?.activeTurn?.turnId ?? null;
      const contextTokens = extractContextTokens(snapshot);

      const orderedEntries = payload.entries
        .map((entry, index) => ({ entry, index }))
        .sort((a, b) => a.entry.seqEnd - b.entry.seqEnd || a.index - b.index);

      const activities: AgentActivityItem[] = [];
      let latestSeqEnd: number | null = null;
      let hasCompletedNonErrorToolCallInTail = false;

      for (const { entry } of orderedEntries) {
        if (typeof entry.seqEnd === "number" && Number.isFinite(entry.seqEnd)) {
          latestSeqEnd =
            latestSeqEnd === null
              ? entry.seqEnd
              : Math.max(latestSeqEnd, entry.seqEnd);
        }
        const seq = entry.seqEnd;
        const parsedAt = Date.parse(entry.timestamp);
        const at = Number.isFinite(parsedAt) ? parsedAt : 0;
        const item = entry.item;

        if (item.type === "reasoning") {
          activities.push({
            seq,
            at,
            kind: "thinking",
            text: truncateTail(item.text, maxChars),
          });
          continue;
        }
        if (item.type === "assistant_message") {
          activities.push({
            seq,
            at,
            kind: "assistant_message",
            text: truncateTail(item.text, maxChars),
          });
          continue;
        }
        if (item.type === "user_message") {
          if (item.text.trimStart().startsWith("<orchestrator_inbox")) {
            continue;
          }
          activities.push({
            seq,
            at,
            kind: "user_message",
            text: truncateHead(item.text, maxChars),
          });
          continue;
        }
        if (item.type === "error") {
          activities.push({
            seq,
            at,
            kind: "error",
            text: truncateTail(item.message, maxChars),
          });
          continue;
        }
        if (item.type === "tool_call") {
          const rec = item as unknown as Record<string, unknown>;
          const status = item.status;
          const hasError = item.error !== null && item.error !== undefined;
          if (status === "completed" && !hasError) {
            hasCompletedNonErrorToolCallInTail = true;
          }
          activities.push({
            seq,
            at,
            kind: "tool_call",
            name: item.name,
            status,
            text: truncateHead(formatToolCallSummary(rec), maxChars),
          });
          const resultText = formatToolResultSummary(rec);
          if (
            hasError ||
            status === "failed" ||
            status === "canceled" ||
            resultText.length > 0
          ) {
            activities.push({
              seq,
              at,
              kind: "tool_result",
              name: item.name,
              status,
              text: truncateTail(resultText || status, maxChars),
            });
          }
        }
      }

      return {
        activities,
        latestSeqEnd,
        activeTurnId,
        contextTokens,
        hasCompletedNonErrorToolCallInTail,
        truncated: payload.hasOlder === true,
      };
    } catch (error) {
      this.noteDegradation(
        `readRecentActivities:timeline-fallback(${errorText(error)})`,
      );
      return null;
    }
  }

  async runStatelessTriage(
    req: StatelessTriageRequest,
  ): Promise<{ rawText: string; durationMs: number; endpointUsed: RoleRouteEndpoint } | null> {
    if (req.signal?.aborted) return null;
    const hostId = req.hostId?.trim() || LOCAL_HOST;
    const timeoutMs = Math.max(
      MIN_TRIAGE_TIMEOUT_MS,
      Math.min(Math.trunc(req.timeoutMs), MAX_TRIAGE_TIMEOUT_MS),
    );
    const startedAt = this.now();

    let target: HostTarget;
    try {
      target = await this.getTarget(hostId, false);
    } catch (error) {
      this.noteDegradation(`runStatelessTriage:target(${errorText(error)})`);
      return null;
    }
    if (target.api === null || !target.online) {
      this.noteDegradation(`runStatelessTriage:host-offline(${hostId})`);
      return null;
    }

    // Fail-closed for remote hosts: we cannot safely create/clean an empty temp
    // directory on a remote filesystem, and passing a local os.tmpdir() path is invalid.
    if (target.hostId !== LOCAL_HOST) {
      this.warn("skipped_remote_sidecar_tmp_cwd", {
        hostId: target.hostId,
        provider: req.endpoint.provider,
        model: req.endpoint.model,
        reason: "remote host isolated temp cwd is not supported",
      });
      this.noteDegradation(`skipped_remote_sidecar_tmp_cwd:${target.hostId}`);
      return null;
    }

    // Resolve safe non-unattended read-only mode & sanitize thinking option.
    let providerModes: ProviderModeLike[] | undefined;
    let thinkingCatalog = new Map<
      string,
      Map<string, { readonly thinkingOptions?: ReadonlyArray<{ readonly id: string }> }>
    >();
    let supportsReasoningEffort: boolean | undefined;
    try {
      if (typeof target.api.providers?.snapshot === "function") {
        const snapshot = await target.api.providers.snapshot();
        thinkingCatalog = buildThinkingCatalogFromSnapshot(snapshot.entries);
        const entry = (snapshot.entries ?? []).find(
          (candidate) => candidate.provider === req.endpoint.provider,
        );
        if (entry) {
          providerModes = entry.modes;
          const selectableModels = (entry.models ?? []).filter(
            (model) => model.isSelectable !== false,
          );
          supportsReasoningEffort =
            selectableModels.length === 0 ||
            selectableModels.some(
              (model) =>
                (model.thinkingOptions?.length ?? 0) > 0 ||
                (model.defaultThinkingOptionId !== undefined &&
                  model.defaultThinkingOptionId !== null),
            );
        }
      }
      if (
        (!providerModes || providerModes.length === 0) &&
        typeof target.api.providers?.listModes === "function"
      ) {
        const modePayload = await target.api.providers.listModes(
          req.endpoint.provider,
        );
        providerModes = modePayload.modes;
      }
    } catch (error) {
      this.noteDegradation(
        `runStatelessTriage:provider-probe(${errorText(error)})`,
      );
    }

    const safeModeId = selectSafeSidecarModeId(providerModes);
    if (safeModeId === null) {
      this.warn("skipped_unsafe_provider", {
        hostId: target.hostId,
        provider: req.endpoint.provider,
        model: req.endpoint.model,
        reason: "no non-unattended read-only mode available",
      });
      this.noteDegradation(
        `skipped_unsafe_provider:${target.hostId}/${req.endpoint.provider}`,
      );
      return null;
    }

    const profileConfig = req.profile
      ? profileLaunchToAgentConfig(req.profile)
      : undefined;
    const profileModeId = req.profile?.launch.modeId;
    const profileSafeModeId =
      profileModeId !== undefined && providerModes !== undefined
        ? selectSafeSidecarModeId(
            providerModes.filter((mode) => mode.id === profileModeId),
          )
        : null;
    const sidecarModeId = profileSafeModeId ?? safeModeId;

    const desiredThinking =
      profileConfig?.thinkingOptionId ?? req.endpoint.thinking;
    const sanitizedThinking = sanitizeThinkingOption({
      thinkingCatalog,
      provider: req.endpoint.provider,
      model: req.endpoint.model,
      desired: desiredThinking,
      supportsReasoningEffort,
    });
    if (sanitizedThinking.cleared && desiredThinking) {
      this.logger?.debug(
        "paseo-driver",
        "clear_unsupported_thinking",
        `clearing unsupported thinking option "${desiredThinking}" for sidecar ${req.endpoint.provider}/${req.endpoint.model}`,
      );
    }

    if (req.signal?.aborted) return null;

    const { thinking: _requestedThinking, ...endpointBase } = req.endpoint;
    const endpointUsed: RoleRouteEndpoint = {
      ...endpointBase,
      ...(sanitizedThinking.thinking
        ? { thinking: sanitizedThinking.thinking as RoleRouteEndpoint["thinking"] }
        : {}),
    };

    let tmpDir: string | null = null;
    let handle: PaseoAgentHandle | null = null;
    let createdTriageWorkspaceId: string | null = null;
    let reloaded = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;

    const reloadOnce = async (): Promise<void> => {
      if (handle === null || reloaded) return;
      reloaded = true;
      await handle.reload().catch(() => undefined);
    };

    try {
      // Sandbox contract 1: isolated empty temp directory, always removed in finally.
      tmpDir = await mkdtemp(path.join(os.tmpdir(), "baton-stall-triage-"));
      if (req.signal?.aborted) return null;

      // Sandbox contracts 2, 3, 4:
      // - background: true + autoArchive: true + prompt bound at create so outputSchema/autoArchive apply
      // - mcpServers: {} + toolPolicy: unmatched:"deny" + non-unattended safe modeId
      // - outputSchema + dual-write labels/metadata for hooks early exit
      const effectiveSystemPrompt = profileConfig
        ? [profileConfig.systemPrompt, req.systemPrompt]
            .filter(
              (part): part is string =>
                typeof part === "string" && part.length > 0,
            )
            .join("\n\n")
        : req.systemPrompt;
      const agentCreateOptions = {
        config: {
          provider:
            profileConfig?.provider ??
            `${req.endpoint.provider}/${req.endpoint.model}`,
          modeId: sidecarModeId,
          ...(profileConfig?.featureValues !== undefined
            ? { featureValues: profileConfig.featureValues }
            : {}),
          ...(profileConfig?.options !== undefined
            ? { options: profileConfig.options }
            : {}),
          ...(sanitizedThinking.thinking
            ? { thinkingOptionId: sanitizedThinking.thinking }
            : {}),
          systemPrompt: effectiveSystemPrompt,
          mcpServers: {},
          toolPolicy: {
            preapproved: [],
            unmatched: "deny" as const,
            denyMessage: SIDECAR_DENY_MESSAGE,
          },
        },
        prompt: req.userPayload,
        background: true,
        autoArchive: true,
        outputSchema: req.outputSchema,
        labels: {
          orchestrator: SIDECAR_LABEL_VALUE,
          "orchestrator.ephemeral": "true",
        },
        metadata: {
          [SIDECAR_METADATA_KEY]: SIDECAR_METADATA_VALUE,
          hostId: target.hostId,
        },
      };

      // Ghost-project fix: when the Captain's Paseo workspace resolves to a
      // native project, run the sidecar inside a temporary background
      // workspace bound to that project instead of letting a top-level
      // `agents.create({ cwd: tmpDir })` materialize a `baton-stall-triage-*`
      // ghost project.
      const requestedWorkspaceId = nonEmptyString(req.workspaceId);
      if (
        requestedWorkspaceId !== null &&
        requestedWorkspaceId !== "paseo" &&
        target.api.workspaces &&
        typeof target.api.workspaces.ref === "function" &&
        typeof target.api.workspaces.create === "function"
      ) {
        let projectId: string | null = null;
        try {
          const captainWsHandle = target.api.workspaces.ref(requestedWorkspaceId);
          const captainWsSnap =
            captainWsHandle.current() ??
            (await captainWsHandle.refresh().catch(() => null));
          projectId = nonEmptyString(captainWsSnap?.projectId);
        } catch {
          projectId = null;
        }
        if (projectId !== null) {
          const wsHandle = await target.api.workspaces.create({
            source: { kind: "directory", path: tmpDir, projectId },
            title: "baton-stall-triage",
            background: true,
          });
          createdTriageWorkspaceId = wsHandle.id;
          handle = await wsHandle.agents.create(agentCreateOptions as never);
        }
      }

      if (handle === null) {
        handle = await target.api.agents.create({
          ...agentCreateOptions,
          cwd: tmpDir,
        });
      }
      this.sidecarAgentIds.add(agentKey(handle.id));

      if (req.signal?.aborted) {
        await reloadOnce();
        throw hostError("runStatelessTriage aborted", "TIMEOUT");
      }

      const elapsed = Math.max(0, this.now() - startedAt);
      const remainingMs = Math.max(1, timeoutMs - elapsed);

      // Wait directly on the initial create prompt turn so outputSchema & autoArchive bind properly.
      const runPromise = handle.waitForFinish(remainingMs);

      const raceResult = await Promise.race([
        runPromise.then((res) => ({ kind: "done" as const, res })),
        new Promise<{ kind: "timeout" }>((resolve) => {
          timer = setTimeout(() => resolve({ kind: "timeout" }), remainingMs);
        }),
        ...(req.signal
          ? [
              new Promise<{ kind: "aborted" }>((resolve) => {
                if (req.signal!.aborted) {
                  resolve({ kind: "aborted" });
                  return;
                }
                onAbort = () => resolve({ kind: "aborted" });
                req.signal!.addEventListener("abort", onAbort, { once: true });
              }),
            ]
          : []),
      ]);

      if (raceResult.kind !== "done") {
        await reloadOnce();
        this.noteDegradation(`runStatelessTriage:${raceResult.kind}`);
        throw hostError(
          `runStatelessTriage ${raceResult.kind} after ${remainingMs}ms`,
          "TIMEOUT",
        );
      }

      const { res } = raceResult;
      if (res.status !== "idle") {
        if (res.status === "timeout" || res.status === "permission") {
          await reloadOnce();
        }
        this.noteDegradation(`runStatelessTriage:status-${res.status}`);
        const detail = res.error ? String(res.error) : `status=${res.status}`;
        const trigger =
          res.status === "timeout" ? "TIMEOUT" : triggerForError(detail);
        throw hostError(`runStatelessTriage failed: ${detail}`, trigger);
      }

      const rawText = res.lastMessage ?? "";
      if (rawText.trim().length === 0) {
        this.noteDegradation("runStatelessTriage:empty-output");
        throw hostError("runStatelessTriage returned empty output", "SERVER");
      }

      return {
        rawText,
        durationMs: Math.max(0, this.now() - startedAt),
        endpointUsed,
      };
    } catch (error) {
      await reloadOnce();
      const message = errorText(error);
      this.noteDegradation(`runStatelessTriage:error(${message})`);
      const existingCode =
        error && typeof error === "object" && "code" in error
          ? String((error as { code: unknown }).code)
          : undefined;
      if (existingCode && /^(RATE_LIMIT|QUOTA|TIMEOUT|AUTH|SERVER)$/.test(existingCode)) {
        throw error;
      }
      throw hostError(message, triggerForError(message));
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
      if (onAbort !== null && req.signal) {
        req.signal.removeEventListener("abort", onAbort);
      }
      if (handle !== null) {
        await handle.archive().catch(() => undefined);
      }
      const wsId =
        createdTriageWorkspaceId ??
        (handle !== null &&
        typeof handle.workspaceId === "string" &&
        handle.workspaceId.trim().length > 0
          ? handle.workspaceId
          : null);
      if (wsId && typeof target.api.workspaces?.archive === "function") {
        await target.api.workspaces.archive(wsId, { force: true }).catch(() => undefined);
      }
      if (tmpDir !== null) {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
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
    this.sidecarAgentIds.clear();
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
      if (this.sidecarAgentIds.delete(key)) {
        this.phases.delete(key);
        this.refs.delete(key);
        return;
      }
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
    if (isSidecarSnapshotMetadata(snapshot.metadata)) {
      this.sidecarAgentIds.add(agentKey(snapshot.id));
      return;
    }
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
