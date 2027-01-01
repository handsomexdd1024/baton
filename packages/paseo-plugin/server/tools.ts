import {
  CAPTAIN_TOOL_METADATA,
  CAPTAIN_TOOL_NAMES,
  CAPTAIN_TOOL_SCHEMAS,
  MEMBER_TOOL_METADATA,
  MEMBER_TOOL_NAMES,
  MEMBER_TOOL_SCHEMAS,
  ReviewPolicySchema,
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
import { CAPTAIN_ENABLED_ROLES_METADATA_KEY } from "../shared/rpc.js";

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

function toInputJsonSchema(schema: z.ZodType): Record<string, unknown> | null {
  try {
    const raw = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
    const cleaned: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (key === "$schema" || key === "id") continue;
      cleaned[key] = value;
    }
    return cleaned;
  } catch {
    return null;
  }
}

function simplifyUniqueJsonSchemas(
  rawSchemas: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
  const unique: Record<string, unknown>[] = [];
  const seenKeys = new Set<string>();
  for (const schema of rawSchemas) {
    const key = JSON.stringify(schema);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      unique.push(schema);
    }
  }
  if (unique.length <= 1) return unique;

  const hasBareString = unique.some(
    (s) => Object.keys(s).length === 1 && s.type === "string",
  );
  const arrayItemsWithoutMin = new Set<string>();
  for (const s of unique) {
    if (s.type === "array" && s.minItems === undefined && s.items !== undefined) {
      arrayItemsWithoutMin.add(JSON.stringify(s.items));
    }
  }

  return unique.filter((s) => {
    if (
      hasBareString &&
      s.type === "string" &&
      s.enum === undefined &&
      s.const === undefined &&
      s.pattern === undefined &&
      s.format === undefined &&
      Object.keys(s).length > 1
    ) {
      return false;
    }
    if (
      s.type === "array" &&
      s.minItems !== undefined &&
      s.items !== undefined &&
      arrayItemsWithoutMin.has(JSON.stringify(s.items))
    ) {
      return false;
    }
    return true;
  });
}

function buildNonBlockingProperty(
  variants: readonly { inner: z.ZodType; description?: string }[],
): z.ZodType {
  const jsonVariants: Record<string, unknown>[] = [];
  const descriptions: string[] = [];
  let hasUnserializable = false;

  for (const variant of variants) {
    if (variant.description && !descriptions.includes(variant.description)) {
      descriptions.push(variant.description);
    }
    const json = toInputJsonSchema(variant.inner);
    if (json === null) {
      hasUnserializable = true;
      continue;
    }
    const schemaDesc = json.description;
    if (typeof schemaDesc === "string" && schemaDesc.trim().length > 0 && !descriptions.includes(schemaDesc)) {
      descriptions.push(schemaDesc);
    }
    const withoutDesc: Record<string, unknown> = { ...json };
    delete withoutDesc.description;
    jsonVariants.push(withoutDesc);
  }

  const simplified = simplifyUniqueJsonSchemas(jsonVariants);
  const mergedDesc = descriptions.length > 0 ? descriptions.join(" / ") : undefined;

  // Use Zod v4 native `z.unknown().meta(jsonSchema).optional()` so `safeParse`
  // returns the caller's raw value verbatim (no validation rejection, no
  // default injection, no unknown-key stripping), while `z.toJSONSchema()` emits
  // clean input JSON schemas with ZERO empty `{}` branches inside `anyOf`.
  if (hasUnserializable || simplified.length === 0) {
    const field = z.unknown().optional();
    return mergedDesc ? field.describe(mergedDesc) : field;
  }

  const meta: Record<string, unknown> =
    simplified.length === 1
      ? { ...simplified[0]! }
      : { anyOf: simplified };
  if (mergedDesc) {
    meta.description = mergedDesc;
  }
  return z.unknown().meta(meta).optional();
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

    const actionMeta: Record<string, unknown> = {
      type: "string",
      ...(actionValues.length > 0
        ? { description: `Action: ${actionValues.join(" | ")}` }
        : {}),
    };
    const flatShape: Record<string, z.ZodType> = {
      [discriminator]: z.unknown().meta(actionMeta).optional(),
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
  /** Static launch-tool mask; omitted preserves the complete legacy catalog. */
  toolNames?: readonly CaptainToolName[];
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
  invoke: (
    rawInput: unknown,
    callerRef: AgentRef,
    context: AgentToolContext,
  ) => Promise<ToolCallResult>,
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
      const result = await invoke(rawInput, callerRef, context);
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
  const names = options.toolNames ?? CAPTAIN_TOOL_NAMES;
  return names.map((name) =>
    buildAgentTool(
      name,
      CAPTAIN_TOOL_METADATA[name],
      CAPTAIN_TOOL_SCHEMAS[name],
      (rawInput, callerRef, context) => {
        if (
          name === "orch_run" &&
          rawInput &&
          typeof rawInput === "object" &&
          (rawInput as Record<string, unknown>).action === "create"
        ) {
          const meta = context.agent.metadata as
            | Record<string, unknown>
            | undefined;
          const inputRecord = rawInput as Record<string, unknown>;
          const nextInput: Record<string, unknown> = { ...inputRecord };
          let changed = false;
          if (nextInput.reviewPolicy === undefined) {
            const parsedPolicy = ReviewPolicySchema.safeParse(
              meta?.["orchestrator.reviewPolicy"],
            );
            if (parsedPolicy.success) {
              nextInput.reviewPolicy = parsedPolicy.data;
              changed = true;
            }
          }
          if (nextInput.enabledRoles === undefined) {
            const rawRoles = meta?.[CAPTAIN_ENABLED_ROLES_METADATA_KEY];
            if (Array.isArray(rawRoles)) {
              nextInput.enabledRoles = [
                ...new Set(
                  rawRoles
                    .filter((role): role is string => typeof role === "string")
                    .map((role) => role.trim())
                    .filter((role) => role.length > 0),
                ),
              ];
              changed = true;
            }
          }
          if (changed) {
            return router.callCaptainTool(name, nextInput, callerRef);
          }
        }
        return router.callCaptainTool(name, rawInput, callerRef);
      },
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
