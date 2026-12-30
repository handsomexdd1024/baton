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
import { z } from "zod";

export {
  CAPTAIN_TOOL_METADATA,
  MEMBER_TOOL_METADATA,
  type OrchestratorToolMetadata,
};

function unwrapFieldSchema(schema: z.ZodType): {
  inner: z.ZodType;
  description?: string;
} {
  let current: z.ZodType = schema;
  const descriptions: string[] = [];
  const collectDescription = (candidate: z.ZodType): void => {
    const desc = candidate.description;
    if (typeof desc === "string" && desc.trim().length > 0 && !descriptions.includes(desc)) {
      descriptions.push(desc);
    }
  };
  collectDescription(current);
  while (true) {
    if (current instanceof z.ZodOptional || current instanceof z.ZodDefault || current instanceof z.ZodPrefault) {
      current = (current as unknown as { unwrap(): z.ZodType }).unwrap();
      collectDescription(current);
      continue;
    }
    break;
  }
  return {
    inner: current,
    ...(descriptions.length > 0 ? { description: descriptions.join(" / ") } : {}),
  };
}

function jsonSchemaKey(schema: z.ZodType): string | null {
  try {
    return JSON.stringify(z.toJSONSchema(schema));
  } catch {
    return null;
  }
}

function buildNonBlockingProperty(
  variants: readonly { inner: z.ZodType; description?: string }[],
): z.ZodType {
  const unique: z.ZodType[] = [];
  const seenKeys = new Set<string>();
  const descriptions: string[] = [];
  let hasUnserializable = false;

  for (const variant of variants) {
    if (variant.description && !descriptions.includes(variant.description)) {
      descriptions.push(variant.description);
    }
    const key = jsonSchemaKey(variant.inner);
    if (key === null) {
      hasUnserializable = true;
      continue;
    }
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      unique.push(variant.inner);
    }
  }

  // Putting z.unknown() first guarantees safeParse returns the caller's raw
  // value verbatim (no validation rejection, no default injection, no key
  // stripping) so ToolRouter performs strict validation and returns field-level
  // error hints, while z.toJSONSchema keeps property types and descriptions.
  let field: z.ZodType;
  if (hasUnserializable || unique.length === 0) {
    field = z.unknown().optional();
  } else {
    field = z.union([z.unknown(), ...unique]).optional();
  }

  if (descriptions.length > 0) {
    field = field.describe(descriptions.join(" / "));
  }
  return field;
}

/**
 * Converts strict ToolRouter Zod schemas (discriminatedUnion or object) into
 * flat, non-blocking, passthrough Zod object schemas for Paseo's
 * `defineAgentTool`. Eliminates top-level `oneOf` in `z.toJSONSchema()` while
 * preserving property listings and descriptions so invalid/missing arguments
 * always reach ToolRouter for field-level diagnostics and signature hints.
 */
export function toFlatAgentToolInputSchema(schema: z.ZodType): z.ZodType {
  if (schema instanceof z.ZodDiscriminatedUnion) {
    const discriminator = schema.def.discriminator;
    const options = schema.def.options as readonly z.ZodType[];
    const actionValues: string[] = [];
    const fieldVariants = new Map<
      string,
      Array<{ inner: z.ZodType; description?: string }>
    >();

    for (const option of options) {
      if (!(option instanceof z.ZodObject)) continue;
      const shape = option.shape as Record<string, z.ZodType>;
      for (const [key, propSchema] of Object.entries(shape)) {
        if (key === discriminator) {
          const { inner } = unwrapFieldSchema(propSchema);
          if (inner instanceof z.ZodLiteral && typeof inner.value === "string") {
            if (!actionValues.includes(inner.value)) {
              actionValues.push(inner.value);
            }
          }
          continue;
        }
        const entry = unwrapFieldSchema(propSchema);
        const list = fieldVariants.get(key) ?? [];
        list.push(entry);
        fieldVariants.set(key, list);
      }
    }

    const flatShape: Record<string, z.ZodType> = {
      [discriminator]:
        actionValues.length > 0
          ? z.string().optional().describe(`Action: ${actionValues.join(" | ")}`)
          : z.string().optional(),
    };
    for (const [key, variants] of fieldVariants) {
      flatShape[key] = buildNonBlockingProperty(variants);
    }
    return z.object(flatShape).passthrough();
  }

  if (schema instanceof z.ZodObject) {
    const shape = schema.shape as Record<string, z.ZodType>;
    const flatShape: Record<string, z.ZodType> = {};
    for (const [key, propSchema] of Object.entries(shape)) {
      flatShape[key] = buildNonBlockingProperty([unwrapFieldSchema(propSchema)]);
    }
    return z.object(flatShape).passthrough();
  }

  return schema;
}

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
    input: toFlatAgentToolInputSchema(input),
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
