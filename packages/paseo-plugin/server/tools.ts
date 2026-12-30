import {
  CAPTAIN_TOOL_METADATA,
  CAPTAIN_TOOL_NAMES,
  CAPTAIN_TOOL_SCHEMAS,
  MEMBER_TOOL_METADATA,
  MEMBER_TOOL_NAMES,
  MEMBER_TOOL_SCHEMAS,
  type AgentRef,
  type CaptainToolName,
  type MemberToolName,
  type OrchestratorToolMetadata,
  type ToolCallResult,
} from "@baton/protocol";
import type { ToolRouter } from "@baton/server";
import {
  defineAgentTool,
  type AgentToolContext,
  type AgentToolDefinition,
  type AgentToolResult,
} from "@getpaseo/plugin/server";

export {
  CAPTAIN_TOOL_METADATA,
  MEMBER_TOOL_METADATA,
  type OrchestratorToolMetadata,
};

export interface OrchestratorToolFactoryOptions {
  /** Fallback hostId when agent metadata does not carry a `hostId` string. Defaults to `"local"`. */
  defaultHostId?: string;
  /** Optional custom caller-identity resolver used to build `AgentRef` for each tool invocation. */
  resolveCallerRef?: (context: AgentToolContext) => AgentRef;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Builds the caller identity from Paseo's agent metadata. `spawnAgent` writes
 * the canonical hostId into `metadata.hostId`, so reading it here keeps the
 * native tool callerRef aligned with the engine's stored AgentRef.
 */
export function callerRefFromAgent(
  agent: AgentToolContext["agent"],
  defaultHostId = "local",
): AgentRef {
  const metadata = agent.metadata as Record<string, unknown> | undefined;
  const hostId =
    nonEmptyString(metadata?.["hostId"]) ??
    nonEmptyString(metadata?.["orchestrator.hostId"]) ??
    nonEmptyString(defaultHostId) ??
    "local";
  const workspaceId =
    nonEmptyString(agent.workspaceId) ?? "paseo";
  return {
    hostId,
    workspaceId,
    agentId: agent.id,
  };
}

function defaultCallerRef(
  context: AgentToolContext,
  defaultHostId: string,
): AgentRef {
  return callerRefFromAgent(context.agent, defaultHostId);
}

function toAgentToolResult(result: ToolCallResult): AgentToolResult {
  const out: AgentToolResult = {
    text: result.text,
  };
  if (result.data !== undefined) {
    out.structuredContent = result.data;
  }
  if (result.isError) {
    out.isError = true;
  }
  return out;
}

function buildAgentTool(
  name: string,
  meta: OrchestratorToolMetadata,
  input: (typeof CAPTAIN_TOOL_SCHEMAS)[CaptainToolName] | (typeof MEMBER_TOOL_SCHEMAS)[MemberToolName],
  invoke: (rawInput: unknown, callerRef: AgentRef) => Promise<ToolCallResult>,
  options: OrchestratorToolFactoryOptions,
): AgentToolDefinition {
  const fallbackHostId = options.defaultHostId ?? "local";
  return defineAgentTool({
    name,
    title: meta.title,
    description: meta.description,
    input,
    async execute(rawInput, context) {
      const callerRef = options.resolveCallerRef
        ? options.resolveCallerRef(context)
        : defaultCallerRef(context, fallbackHostId);
      const result = await invoke(rawInput, callerRef);
      return toAgentToolResult(result);
    },
  });
}

/**
 * Wraps the 8 captain ToolRouter tools as Paseo AgentToolDefinitions with
 * bilingual titles/descriptions.
 */
export function createCaptainAgentTools(
  router: ToolRouter,
  options: OrchestratorToolFactoryOptions = {},
): AgentToolDefinition[] {
  return CAPTAIN_TOOL_NAMES.map((name) =>
    buildAgentTool(
      name,
      CAPTAIN_TOOL_METADATA[name],
      CAPTAIN_TOOL_SCHEMAS[name],
      (rawInput, callerRef) => router.callCaptainTool(name, rawInput, callerRef),
      options,
    ),
  );
}

/**
 * Wraps all 5 member ToolRouter tools as Paseo AgentToolDefinitions with
 * bilingual titles/descriptions (no mode-based pruning).
 */
export function createMemberAgentTools(
  router: ToolRouter,
  options: OrchestratorToolFactoryOptions = {},
): AgentToolDefinition[] {
  return MEMBER_TOOL_NAMES.map((name) =>
    buildAgentTool(
      name,
      MEMBER_TOOL_METADATA[name],
      MEMBER_TOOL_SCHEMAS[name],
      (rawInput, callerRef) => router.callMemberTool(name, rawInput, callerRef),
      options,
    ),
  );
}
