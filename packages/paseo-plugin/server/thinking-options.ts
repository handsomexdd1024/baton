export interface ThinkingModelEntry {
  readonly thinkingOptions?: ReadonlyArray<{ readonly id: string }>;
}

export type ThinkingCatalog = ReadonlyMap<
  string,
  ReadonlyMap<string, ThinkingModelEntry>
>;

export interface ProviderSnapshotThinkingSource {
  readonly provider: string;
  readonly enabled?: boolean;
  readonly status?: string;
  readonly models?: ReadonlyArray<{
    readonly id: string;
    readonly isSelectable?: boolean;
    readonly thinkingOptions?: ReadonlyArray<{ readonly id: string }>;
  }>;
}

/**
 * Pure helper that extracts a provider -> model -> thinkingOptions lookup table
 * from Paseo `providers.snapshot().entries`.
 */
export function buildThinkingCatalogFromSnapshot(
  entries: ReadonlyArray<ProviderSnapshotThinkingSource> | undefined,
): Map<string, Map<string, ThinkingModelEntry>> {
  const catalog = new Map<string, Map<string, ThinkingModelEntry>>();
  for (const entry of entries ?? []) {
    if (entry.enabled === false || entry.status === "unavailable") continue;
    const byModel = new Map<string, ThinkingModelEntry>();
    for (const model of entry.models ?? []) {
      if (model.isSelectable === false) continue;
      byModel.set(model.id, { thinkingOptions: model.thinkingOptions });
    }
    catalog.set(entry.provider, byModel);
  }
  return catalog;
}

export interface SanitizeThinkingOptionInput {
  readonly thinkingCatalog: ThinkingCatalog;
  readonly provider: string;
  readonly model: string;
  readonly desired?: string | null;
  readonly supportsReasoningEffort?: boolean;
}

export interface SanitizeThinkingOptionResult {
  readonly thinking: string | undefined;
  readonly cleared: boolean;
}

/**
 * Pure, side-effect-free validation and clearing helper for provider/model
 * `thinkingOptions`, shared by `rpc-handlers.ts` and `paseo-driver.ts`.
 */
export function sanitizeThinkingOption(
  input: SanitizeThinkingOptionInput,
): SanitizeThinkingOptionResult {
  const trimmed = input.desired?.trim();
  if (!trimmed) {
    return { thinking: undefined, cleared: false };
  }
  const modelMap = input.thinkingCatalog.get(input.provider);
  const modelDef = modelMap?.get(input.model);
  let valid: boolean | null = null;
  if (modelMap && modelDef) {
    const options = modelDef.thinkingOptions ?? [];
    valid = options.some((option) => option.id === trimmed);
  } else if (input.supportsReasoningEffort === false) {
    valid = false;
  }
  if (valid === false) {
    return { thinking: undefined, cleared: true };
  }
  return { thinking: trimmed, cleared: false };
}
