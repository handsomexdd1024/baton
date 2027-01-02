import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ActivityIndicator,
  Pressable,
  Text,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { useRpc, useTranslation, type PluginScreenProps } from "@getpaseo/plugin/client";
import {
  ActionButton,
  ErrorBanner,
  ScrollView,
  StatusBadge,
  TextInput,
  TierChip,
  resolveReadableTextOnSurface,
  resolveSolidButtonForeground,
} from "../ui-kit.js";
import { ConfirmModal } from "../components/ConfirmModal.js";
import { DraftNumericInput } from "../components/DraftNumericInput.js";
import { ReviewPolicyEditor } from "../command-center/ReviewPolicyEditor.js";
import { messages, resolveUiLocale, tKey } from "../i18n.js";
import {
  orchCatalogRpc,
  orchTeamsAssistApplyRpc,
  orchTeamsAssistRpc,
  orchTeamsAssistStatusRpc,
  orchTeamsReadRpc,
  orchTeamsSaveRpc,
  orchSkillsListRpc,
  type DiscoveredSkill,
} from "../../shared/rpc.js";
import {
  CaptainSkillsConfigSchema,
  DEFAULT_ROLE_PROMPTS,
  REASONING_EFFORTS,
  ReviewPolicySchema,
  SKILL_WILDCARD,
  TEAM_NAME_MAX_LENGTH,
  getDefaultRolePrompt,
  isWildcardSkillList,
  resetTeamInListToStandard,
  resolveCaptainSkillsForMode,
  resolveEffectiveReviewPolicy,
  resolveSkillMaskEnabled,
  teamDisplayName,
  teamKey,
  validateReviewPolicyForTopology,
  validateTeamName,
  type CaptainSkillsConfig,
  type HumanGate,
  type MergeStrategy,
  type PromptLanguage,
  type ReviewPolicy,
  type RunMode,
  type TeamRole,
  type TeamTopology,
} from "../../shared/contracts.js";
import { DEFAULT_LOGICAL_TEAMS } from "../../shared/settings.js";
import { catalogKey, skillsKey, teamsKey } from "../query-keys.js";

const AUTOSAVE_DEBOUNCE_MS = 450;
const ASSIST_POLL_MS = 500;
const ASSIST_POLL_LIMIT = 40;
const RIGHT_MAX_WIDTH = 680;

export const WORKBENCH_MODES = ["delegation", "team", "contract"] as const;
export type WorkbenchMode = (typeof WORKBENCH_MODES)[number];

export const CAPTAIN_SKILL_MODE_KEYS = {
  delegation: "teamWorkbench.captainSkillsModeDelegation",
  team: "teamWorkbench.captainSkillsModeTeam",
  contract: "teamWorkbench.captainSkillsModeContract",
} as const satisfies Readonly<Record<WorkbenchMode, string>>;

export const BUILTIN_ROLE_TEMPLATE_IDS: ReadonlyArray<string> =
  Object.keys(DEFAULT_ROLE_PROMPTS);

export const WORKBENCH_THINKING = REASONING_EFFORTS;
export type WorkbenchThinking = (typeof WORKBENCH_THINKING)[number];

export type ThinkingChoice = "none" | WorkbenchThinking;
export const THINKING_CHOICES: readonly ThinkingChoice[] = [
  "none",
  ...WORKBENCH_THINKING,
];

export const FALLBACK_THINKING_CHOICES: readonly ThinkingChoice[] = [
  "none",
  "low",
  "medium",
  "high",
];

export const FALLBACK_XHIGH_THINKING_CHOICES: readonly ThinkingChoice[] = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
];

const THINKING_ORDER = new Map<string, number>(
  WORKBENCH_THINKING.map((effort, index) => [effort, index]),
);

function modelSupportsXHighFallback(modelId: string | undefined): boolean {
  if (!modelId) return false;
  const normalized = modelId.trim().toLowerCase();
  if (!normalized) return false;
  if (/gemini.*neon|\bneon\b/.test(normalized)) return true;
  if (/(?:^|[/:-])o[134](?:$|[-._\s])/.test(normalized)) return true;
  return false;
}

export function resolveSupportedThinkingChoices(params: {
  readonly modelId?: string;
  readonly modelThinkingOptions?: readonly string[];
  readonly supportsReasoningEffort?: boolean;
}): readonly ThinkingChoice[] {
  if (params.supportsReasoningEffort === false) {
    return ["none"];
  }
  const reported = (params.modelThinkingOptions ?? []).filter(
    (option): option is WorkbenchThinking => VALID_THINKING.has(option),
  );
  if (reported.length > 0) {
    const deduped = [...new Set(reported)].sort(
      (a, b) => (THINKING_ORDER.get(a) ?? 99) - (THINKING_ORDER.get(b) ?? 99),
    );
    return ["none", ...deduped];
  }
  return modelSupportsXHighFallback(params.modelId)
    ? FALLBACK_XHIGH_THINKING_CHOICES
    : FALLBACK_THINKING_CHOICES;
}

const MODE_LABEL_KEYS = {
  delegation: "teamWorkbench.modeLabelDelegation",
  team: "teamWorkbench.modeLabelTeam",
  contract: "teamWorkbench.modeLabelContract",
} as const;
const MODE_SHORT_KEYS = {
  delegation: "teamWorkbench.modeShortDelegation",
  team: "teamWorkbench.modeShortTeam",
  contract: "teamWorkbench.modeShortContract",
} as const;
const VALID_MODES = new Set<string>(WORKBENCH_MODES);
const VALID_THINKING = new Set<string>(WORKBENCH_THINKING);
const VALID_MERGE = new Set<string>(["rebase", "merge"]);
const VALID_GATE = new Set<string>(["auto", "brief-confirm", "risk-gate"]);
const VALID_LANGUAGE = new Set<string>(["zh", "en"]);
const VALID_RUN_MODES = new Set<string>(["none", "delegation", "team", "contract"]);

export interface CatalogHostView {
  readonly id: string;
  readonly label: string;
  readonly online: boolean;
}

export interface CatalogModelView {
  readonly id: string;
  readonly label: string;
  /** Live provider options; undefined means the catalog cannot supply them. */
  readonly thinkingOptions?: readonly string[];
}

export interface CatalogProviderView {
  readonly hostId: string;
  readonly provider: string;
  readonly ready: boolean;
  readonly models: readonly CatalogModelView[];
  readonly supportsReasoningEffort?: boolean;
}

export interface CatalogProfileView {
  readonly id: string;
  readonly name: string;
  readonly hostId?: string;
  readonly provider: string;
  readonly model?: string;
  readonly thinkingOptionId?: string;
}

export interface CatalogView {
  readonly hosts: readonly CatalogHostView[];
  readonly providers: readonly CatalogProviderView[];
  readonly profiles: readonly CatalogProfileView[];
}

export type ValidationField =
  | "team"
  | "teamName"
  | "roles"
  | "catalog"
  | "id"
  | "profile"
  | "defaultCaptainProfile"
  | "host"
  | "provider"
  | "model"
  | "maxConcurrency"
  | "reviewPolicy";

export type ValidationIssueKey =
  | "teamWorkbench.catalogUnavailable"
  | "teamWorkbench.validationTeamNameEmpty"
  | "teamWorkbench.validationTeamNameTooLong"
  | "teamWorkbench.validationTeamNameInvalidChars"
  | "teamWorkbench.validationTeamNameReserved"
  | "teamWorkbench.validationTeamNameDuplicate"
  | "teamWorkbench.validationRolesEmpty"
  | "teamWorkbench.validationRoleIdEmpty"
  | "teamWorkbench.validationRoleIdDuplicate"
  | "teamWorkbench.validationProfileEmpty"
  | "teamWorkbench.validationProfileUnavailable"
  | "teamWorkbench.validationDefaultCaptainProfileUnavailable"
  | "teamWorkbench.validationProviderEmpty"
  | "teamWorkbench.validationModelEmpty"
  | "teamWorkbench.validationMaxConcurrency"
  | "teamWorkbench.validationHostMissing"
  | "teamWorkbench.validationHostOffline"
  | "teamWorkbench.validationProviderMissing"
  | "teamWorkbench.validationProviderNotReady"
  | "teamWorkbench.validationModelsEmpty"
  | "teamWorkbench.validationModelUnavailable"
  | "reviewPolicy.errAllowedRolesEmpty"
  | "reviewPolicy.errInsufficientCapacity";

export interface WorkbenchValidationIssue {
  readonly teamIndex: number;
  readonly roleIndex: number | null;
  readonly field: ValidationField;
  readonly key: ValidationIssueKey;
  readonly vars?: Record<string, string | number>;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Canonical skill id allowlist normalization. `undefined` and `[]` both mean
 *  0 skills mounted; non-string entries are ignored and duplicates collapsed. */
export function normalizeSkillIdList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const ids: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const id = entry.trim();
    if (id.length > 0 && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** Normalize the redacted `orch.skills.list` response for the role skills picker. */
export function normalizeDiscoveredSkills(raw: unknown): DiscoveredSkill[] {
  const obj = asObject(raw);
  const skills: DiscoveredSkill[] = [];
  for (const entry of asArray(obj.skills)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const src = asObject(entry);
    const id = asString(src.id).trim();
    if (id.length === 0) continue;
    const name = asString(src.name).trim() || id;
    const files = asArray(src.files)
      .filter((file): file is string => typeof file === "string" && file.trim().length > 0)
      .map((file) => file.trim());
    skills.push({
      id,
      name,
      description: asString(src.description).trim(),
      scope:
        src.scope === "global"
          ? "global"
          : src.scope === "bundled"
            ? "bundled"
            : "repo",
      files,
    });
  }
  return skills;
}

/**
 * Normalizes loaded or locally edited team templates into the flat
 * `TeamTopology` shape. Invalid values are preserved as far as possible so the
 * editor can surface readable inline validation rather than crashing.
 */
export function normalizeWorkbenchTeams(raw: unknown): TeamTopology[] {
  const list = asArray(raw);
  const out: TeamTopology[] = [];
  list.forEach((entry, teamIndex) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
    const obj = asObject(entry);
    const id = asString(obj.id);
    const name = asString(obj.name) || id || `team-${teamIndex + 1}`;
    const rawMode = asString(obj.defaultMode);
    const rawGate = asString(obj.defaultGate);
    const rawMerge = asString(obj.mergeStrategy);
    const rawLanguage = asString(obj.language);
    const rawMembers = obj.maxActiveMembers;
    const maxActiveMembers =
      typeof rawMembers === "number" &&
      Number.isInteger(rawMembers) &&
      rawMembers > 0
        ? rawMembers
        : 8;
    const rawDefaultCaptainProfileId = asString(obj.defaultCaptainProfileId).trim();
    const roles: TeamRole[] = asArray(obj.roles)
      .filter((role) => role && typeof role === "object" && !Array.isArray(role))
      .map((role) => {
        const src = asObject(role);
        const modes = asArray(src.enabledInModes).filter(
          (mode): mode is WorkbenchMode =>
            typeof mode === "string" && VALID_MODES.has(mode),
        );
        const thinkingRaw = asString(src.thinking);
        const thinking =
          thinkingRaw && VALID_THINKING.has(thinkingRaw)
            ? (thinkingRaw as WorkbenchThinking)
            : undefined;
        const rawConcurrency = src.maxConcurrency;
        const maxConcurrency =
          typeof rawConcurrency === "number" ? rawConcurrency : 1;
        const hostRaw = asString(src.host);
        const permissions =
          src.permissions === "write" ? ("write" as const) : ("read-only" as const);
        const allowBash =
          typeof src.allowBash === "boolean" ? src.allowBash : undefined;
        const legacyRoleSkillMaskDisabled = src.skillMaskEnabled === false;
        const parsedEnabledSkills = normalizeSkillIdList(src.enabledSkills);
        const enabledSkills =
          legacyRoleSkillMaskDisabled && !isWildcardSkillList(parsedEnabledSkills)
            ? [SKILL_WILDCARD]
            : parsedEnabledSkills;
        const common = {
          id: asString(src.id),
          permissions,
          ...(allowBash !== undefined ? { allowBash } : {}),
          maxConcurrency,
          enabledInModes: modes,
          whenToUse: asString(src.whenToUse),
          ...(typeof src.rolePrompt === "string"
            ? { rolePrompt: src.rolePrompt }
            : {}),
          ...(enabledSkills !== undefined ? { enabledSkills } : {}),
        };
        if (typeof src.profileId === "string") {
          return {
            ...common,
            profileId: src.profileId.trim(),
          };
        }
        return {
          ...common,
          ...(hostRaw ? { host: hostRaw } : {}),
          provider: asString(src.provider),
          model: asString(src.model),
          ...(thinking ? { thinking } : {}),
        };
      });
    const parsedReviewPolicy = ReviewPolicySchema.safeParse(obj.reviewPolicy);
    const parsedCaptainSkills = CaptainSkillsConfigSchema.safeParse(obj.captainSkills);
    out.push({
      id,
      name,
      description: asString(obj.description),
      defaultMode: (VALID_RUN_MODES.has(rawMode) ? rawMode : "contract") as RunMode,
      defaultGate: (VALID_GATE.has(rawGate) ? rawGate : "brief-confirm") as HumanGate,
      mergeStrategy: (VALID_MERGE.has(rawMerge) ? rawMerge : "rebase") as MergeStrategy,
      language: (VALID_LANGUAGE.has(rawLanguage) ? rawLanguage : "zh") as PromptLanguage,
      maxActiveMembers,
      ...(rawDefaultCaptainProfileId
        ? { defaultCaptainProfileId: rawDefaultCaptainProfileId }
        : {}),
      ...(parsedReviewPolicy.success
        ? { reviewPolicy: parsedReviewPolicy.data }
        : {}),
      ...(typeof obj.stallAlertsEnabled === "boolean"
        ? { stallAlertsEnabled: obj.stallAlertsEnabled }
        : {}),
      ...(typeof obj.skillMaskEnabled === "boolean"
        ? { skillMaskEnabled: obj.skillMaskEnabled }
        : {}),
      ...(parsedCaptainSkills.success
        ? { captainSkills: parsedCaptainSkills.data }
        : {}),
      roles,
    });
  });
  return out;
}

export function normalizeCatalog(raw: unknown): CatalogView {
  const obj = asObject(raw);
  const hosts: CatalogHostView[] = asArray(obj.hosts)
    .map((entry) => asObject(entry))
    .map((entry) => {
      const id = asString(entry.hostId) || asString(entry.id);
      return {
        id,
        label: asString(entry.label) || id,
        online: entry.online === true,
      };
    })
    .filter((entry) => entry.id.length > 0);
  const providers: CatalogProviderView[] = asArray(obj.providers)
    .map((entry) => asObject(entry))
    .map((entry) => {
      const models: CatalogModelView[] = asArray(entry.models)
        .map((model) => asObject(model))
        .map((model) => {
          const id = asString(model.id) || asString(model.name);
          const rawThinkingOptions = model.thinkingOptions;
          const thinkingOptions =
            rawThinkingOptions === undefined
              ? undefined
              : asArray(rawThinkingOptions)
                  .map((option) => asString(asObject(option).id).trim())
                  .filter(
                    (option, index, options) =>
                      option.length > 0 && options.indexOf(option) === index,
                  );
          return {
            id,
            label: asString(model.label) || id,
            ...(thinkingOptions !== undefined ? { thinkingOptions } : {}),
          };
        })
        .filter((model) => model.id.length > 0);
      const capabilities = asObject(entry.capabilities);
      const supportsReasoningEffort =
        typeof capabilities.supportsReasoningEffort === "boolean"
          ? capabilities.supportsReasoningEffort
          : undefined;
      return {
        hostId: asString(entry.hostId) || "local",
        provider: asString(entry.provider) || asString(entry.id),
        ready: entry.ready === true,
        models,
        ...(supportsReasoningEffort !== undefined
          ? { supportsReasoningEffort }
          : {}),
      };
    })
    .filter((entry) => entry.provider.length > 0);
  const profiles: CatalogProfileView[] = asArray(obj.profiles)
    .map((entry) => asObject(entry))
    .map((entry) => {
      const id = asString(entry.id);
      const model = asString(entry.model);
      const thinkingOptionId = asString(entry.thinkingOptionId);
      return {
        id,
        name: asString(entry.name) || id,
        hostId: asString(entry.hostId) || "local",
        provider: asString(entry.provider),
        ...(model ? { model } : {}),
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
      };
    })
    .filter((entry) => entry.id.length > 0);
  return { hosts, providers, profiles };
}

export function isCatalogReady(catalog: CatalogView): boolean {
  return (
    catalog.hosts.length > 0 ||
    catalog.providers.length > 0 ||
    catalog.profiles.length > 0
  );
}

function effectiveRoleHost(role: TeamRole): string {
  return role.host?.trim() || "local";
}

function effectiveProfileHost(profile: CatalogProfileView): string {
  return profile.hostId?.trim() || "local";
}

/**
 * Validates every saved team template against the flat role contract and the
 * live host catalog. Model choices are never silently swapped or reset when a
 * host/catalog entry is unavailable.
 */
export function validateWorkbenchTeams(
  teams: readonly TeamTopology[],
  catalog: CatalogView,
  catalogReady: boolean,
): WorkbenchValidationIssue[] {
  const issues: WorkbenchValidationIssue[] = [];
  if (!catalogReady) {
    issues.push({
      teamIndex: 0,
      roleIndex: null,
      field: "catalog",
      key: "teamWorkbench.catalogUnavailable",
    });
  }
  teams.forEach((team, teamIndex) => {
    const nameValidation = validateTeamName(team.name);
    if (!nameValidation.ok) {
      const key: ValidationIssueKey =
        nameValidation.code === "ERR_TEAM_NAME_EMPTY"
          ? "teamWorkbench.validationTeamNameEmpty"
          : nameValidation.code === "ERR_TEAM_NAME_TOO_LONG"
            ? "teamWorkbench.validationTeamNameTooLong"
            : nameValidation.code === "ERR_TEAM_NAME_RESERVED"
              ? "teamWorkbench.validationTeamNameReserved"
              : "teamWorkbench.validationTeamNameInvalidChars";
      issues.push({
        teamIndex,
        roleIndex: null,
        field: "teamName",
        key,
        ...(nameValidation.code === "ERR_TEAM_NAME_TOO_LONG"
          ? { vars: { max: TEAM_NAME_MAX_LENGTH } }
          : {}),
      });
    } else {
      const normalizedName = nameValidation.name;
      const hasConflict = teams.some(
        (other, otherIndex) =>
          otherIndex !== teamIndex &&
          (other.name.trim() === normalizedName ||
            teamKey(other) === normalizedName),
      );
      if (hasConflict) {
        issues.push({
          teamIndex,
          roleIndex: null,
          field: "teamName",
          key: "teamWorkbench.validationTeamNameDuplicate",
          vars: { name: normalizedName },
        });
      }
    }
    if (team.roles.length === 0) {
      issues.push({
        teamIndex,
        roleIndex: null,
        field: "roles",
        key: "teamWorkbench.validationRolesEmpty",
      });
    }
    const idCounts = new Map<string, number>();
    team.roles.forEach((role) => {
      const id = role.id.trim();
      if (id) idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
    });
    if (team.defaultCaptainProfileId !== undefined) {
      const profileId = team.defaultCaptainProfileId.trim();
      if (!profileId) {
        issues.push({
          teamIndex,
          roleIndex: null,
          field: "defaultCaptainProfile",
          key: "teamWorkbench.validationProfileEmpty",
        });
      } else if (
        catalogReady &&
        !catalog.profiles.some(
          (entry) => entry.id === profileId && effectiveProfileHost(entry) === "local",
        )
      ) {
        issues.push({
          teamIndex,
          roleIndex: null,
          field: "defaultCaptainProfile",
          key: "teamWorkbench.validationDefaultCaptainProfileUnavailable",
          vars: { profile: profileId },
        });
      }
    }
    team.roles.forEach((role, roleIndex) => {
      const id = role.id.trim();
      if (!id) {
        issues.push({
          teamIndex,
          roleIndex,
          field: "id",
          key: "teamWorkbench.validationRoleIdEmpty",
        });
      } else if ((idCounts.get(id) ?? 0) > 1) {
        issues.push({
          teamIndex,
          roleIndex,
          field: "id",
          key: "teamWorkbench.validationRoleIdDuplicate",
          vars: { id },
        });
      }

      if (
        !Number.isInteger(role.maxConcurrency) ||
        role.maxConcurrency < 1
      ) {
        issues.push({
          teamIndex,
          roleIndex,
          field: "maxConcurrency",
          key: "teamWorkbench.validationMaxConcurrency",
        });
      }

      if (role.profileId !== undefined) {
        const profileId = role.profileId.trim();
        const hostId = effectiveRoleHost(role);
        if (catalogReady) {
          const host = catalog.hosts.find((entry) => entry.id === hostId);
          if (!host) {
            issues.push({
              teamIndex, roleIndex, field: "host",
              key: "teamWorkbench.validationHostMissing",
              vars: { host: hostId },
            });
          } else if (host.online === false) {
            issues.push({
              teamIndex, roleIndex, field: "host",
              key: "teamWorkbench.validationHostOffline",
              vars: { host: hostId },
            });
          }
        }
        if (!profileId) {
          issues.push({
            teamIndex,
            roleIndex,
            field: "profile",
            key: "teamWorkbench.validationProfileEmpty",
          });
        } else if (
          catalogReady &&
          !catalog.profiles.some(
            (entry) => entry.id === profileId && effectiveProfileHost(entry) === hostId,
          )
        ) {
          issues.push({
            teamIndex,
            roleIndex,
            field: "profile",
            key: "teamWorkbench.validationProfileUnavailable",
          vars: { profile: profileId, host: hostId },
          });
        }
        return;
      }

      const provider = role.provider?.trim() ?? "";
      const model = role.model?.trim() ?? "";
      if (!provider) {
        issues.push({
          teamIndex,
          roleIndex,
          field: "provider",
          key: "teamWorkbench.validationProviderEmpty",
        });
      }
      if (!model) {
        issues.push({
          teamIndex,
          roleIndex,
          field: "model",
          key: "teamWorkbench.validationModelEmpty",
        });
      }
      if (catalogReady) {
        const hostId = effectiveRoleHost(role);
        const host = catalog.hosts.find((entry) => entry.id === hostId);
        if (!host) {
          issues.push({
            teamIndex,
            roleIndex,
            field: "host",
            key: "teamWorkbench.validationHostMissing",
            vars: { host: hostId },
          });
        } else if (provider) {
          const providerEntry = catalog.providers.find(
            (entry) => entry.hostId === hostId && entry.provider === provider,
          );
          if (!providerEntry) {
            issues.push({
              teamIndex,
              roleIndex,
              field: "provider",
              key: "teamWorkbench.validationProviderMissing",
              vars: { host: hostId, provider },
            });
          } else if (!providerEntry.ready) {
            issues.push({
              teamIndex,
              roleIndex,
              field: "provider",
              key: "teamWorkbench.validationProviderNotReady",
              vars: { host: hostId, provider },
            });
          } else if (providerEntry.models.length === 0) {
            issues.push({
              teamIndex,
              roleIndex,
              field: "model",
              key: "teamWorkbench.validationModelsEmpty",
              vars: { host: hostId, provider },
            });
          } else if (
            model &&
            !providerEntry.models.some((entry) => entry.id === model)
          ) {
            issues.push({
              teamIndex,
              roleIndex,
              field: "model",
              key: "teamWorkbench.validationModelUnavailable",
              vars: { host: hostId, provider, model },
            });
          }
        }
      }
    });
    if (team.reviewPolicy) {
      const rpIssues = validateReviewPolicyForTopology(team.reviewPolicy, team);
      for (const issue of rpIssues) {
        issues.push({
          teamIndex,
          roleIndex: null,
          field: "reviewPolicy",
          key:
            issue.code === "allowed_roles_empty"
              ? "reviewPolicy.errAllowedRolesEmpty"
              : "reviewPolicy.errInsufficientCapacity",
          ...(issue.code === "insufficient_capacity"
            ? {
                vars: {
                  required: issue.required,
                  available: issue.available,
                },
              }
            : {}),
        });
      }
    }
  });
  return issues;
}

export function createCustomRole(
  team: TeamTopology,
  catalog: CatalogView,
  templateRoleId?: string,
): TeamRole {
  const trimmedTemplateId = templateRoleId?.trim() ?? "";
  const templatePrompt =
    trimmedTemplateId.length > 0
      ? getDefaultRolePrompt(trimmedTemplateId)
      : undefined;
  const existing = new Set(team.roles.map((role) => role.id.trim()));
  let suffix = 1;
  let id =
    templatePrompt !== undefined && trimmedTemplateId.length > 0
      ? trimmedTemplateId
      : "custom-role";
  while (existing.has(id)) {
    suffix += 1;
    id =
      templatePrompt !== undefined && trimmedTemplateId.length > 0
        ? `${trimmedTemplateId}-${suffix}`
        : `custom-role-${suffix}`;
  }
  const localProviders = catalog.providers.filter(
    (provider) => provider.hostId === "local",
  );
  const provider =
    localProviders.find(
      (entry) => entry.ready && entry.models.length > 0,
    ) ?? localProviders[0];
  const model = provider?.models[0]?.id ?? "";
  return {
    id,
    permissions: "read-only",
    maxConcurrency: 1,
    enabledInModes: ["delegation"],
    provider: provider?.provider ?? "",
    model,
    whenToUse: "",
    rolePrompt: templatePrompt ?? "",
    enabledSkills: [],
  };
}

/**
 * Add a role from a built-in role template. The saved role always gets the
 * explicit default `rolePrompt` from `DEFAULT_ROLE_PROMPTS` (never undefined).
 */
export function createRoleFromTemplate(
  team: TeamTopology,
  catalog: CatalogView,
  templateRoleId: string,
): TeamRole {
  const trimmed = templateRoleId.trim();
  const base = createCustomRole(team, catalog, trimmed);
  const templateTeam = normalizeWorkbenchTeams(DEFAULT_LOGICAL_TEAMS)[0];
  const template = templateTeam?.roles.find((role) => role.id === trimmed);
  if (!template) return base;
  const defaultPrompt = getDefaultRolePrompt(trimmed) ?? base.rolePrompt;
  return {
    ...template,
    id: base.id,
    enabledInModes: [...template.enabledInModes],
    ...(template.enabledSkills !== undefined
      ? { enabledSkills: [...template.enabledSkills] }
      : {}),
    rolePrompt: defaultPrompt,
  };
}

export function workbenchErrorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error.trim()) return error;
  if (error && typeof error === "object") {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;
  }
  return "";
}

function readTeamsResponse(raw: unknown): {
  teams: TeamTopology[];
  revision: string | null;
} {
  const obj = asObject(raw);
  return {
    teams: normalizeWorkbenchTeams(obj.teams),
    revision: typeof obj.revision === "string" ? obj.revision : null,
  };
}

interface AssistValidationView {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

interface AssistDiffView {
  readonly summary: string;
  readonly scope?: string;
  readonly target?: string;
  readonly field?: string;
  readonly kind?: string;
  readonly before?: string;
  readonly after?: string;
}

function readDiffValue(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value);
}

/** Translate the server's structured recipe preview, not arbitrary human/agent prose. */
export function localizedAssistReply(locale: "en" | "zh", job: AssistJobView): string {
  const match = /^Prepared preview for recipe "([^"]+)"/.exec(job.reply);
  if (!match) return job.reply;
  const recipe = match[1]!;
  const recipeLabels: Record<string, string> = {
    cost_saver: "assist.recipeCostSaver",
    max_quality: "assist.recipeMaxQuality",
    fast_iteration: "assist.recipeFastIteration",
    enable_hetero_review: "assist.recipeEnableHeteroReview",
  };
  const recipeLabel = recipeLabels[recipe] ? tKey(locale, recipeLabels[recipe]!) : recipe;
  return tKey(locale, "assist.recipePreviewMsg", {
    recipe: recipeLabel,
    count: /\((\d+) change\(s\)\)/.exec(job.reply)?.[1] ?? job.patchOpsCount,
  });
}

export function localizedAssistDiff(locale: "en" | "zh", diff: AssistDiffView): string {
  if (!diff.target || !diff.kind || !diff.scope || !["added", "updated", "removed"].includes(diff.kind)) {
    return diff.summary;
  }
  const kind = tKey(locale, `assist.diffKind${diff.kind[0]!.toUpperCase()}${diff.kind.slice(1)}`);
  const scope = diff.scope === "role" ? "assist.diffScopeRole" : "assist.diffScopeTeam";
  const summary = tKey(locale,
    diff.field ? "assist.diffSummaryWithField" : "assist.diffSummaryNoField",
    { kind, scope: tKey(locale, scope), target: diff.target, field: diff.field ?? "" },
  );
  const before = diff.before ?? tKey(locale, "assist.diffEmptyValue");
  return diff.before !== undefined || diff.after !== undefined
    ? `${summary} (${before} ${tKey(locale, "assist.diffArrow")} ${diff.after ?? tKey(locale, "assist.diffEmptyValue")})`
    : summary;
}

interface AssistJobView {
  readonly jobId: string;
  readonly status: string;
  readonly ok: boolean;
  readonly patchOpsCount: number;
  readonly hasCandidateTeams: boolean;
  readonly requiresApply: boolean;
  readonly teamsRevision: string | null;
  readonly validation?: AssistValidationView;
  readonly diff: readonly AssistDiffView[];
  readonly reply: string;
  readonly error: string;
}

function readAssistView(raw: unknown): AssistJobView {
  const obj = asObject(raw);
  const rawValidationObj = obj.validation;
  const validation =
    rawValidationObj && typeof rawValidationObj === "object"
      ? (() => {
          const v = asObject(rawValidationObj);
          const errors = asArray(v.errors)
            .filter((entry): entry is string => typeof entry === "string")
            .map((entry) => entry.trim())
            .filter(Boolean);
          const warnings = asArray(v.warnings)
            .filter((entry): entry is string => typeof entry === "string")
            .map((entry) => entry.trim())
            .filter(Boolean);
          return {
            ok: v.ok === true,
            errors,
            warnings,
          };
        })()
      : undefined;
  const diff: AssistDiffView[] = asArray(obj.diffSummary)
    .map((entry) => asObject(entry))
    .map((entry) => {
      const summary = asString(entry.summary);
      const parts = [
        asString(entry.scope),
        asString(entry.target),
        asString(entry.field),
      ].filter(Boolean);
      return {
        summary: summary || parts.join(" / "),
        scope: asString(entry.scope) || undefined,
        target: asString(entry.target) || undefined,
        field: asString(entry.field) || undefined,
        kind: asString(entry.kind) || undefined,
        before: readDiffValue(entry.before),
        after: readDiffValue(entry.after),
      };
    });
  const patchOps = asArray(obj.patchOps);
  const candidateTeams = asArray(obj.candidateTeams);
  const directTeams = asArray(obj.teams);
  return {
    jobId: asString(obj.jobId),
    status: asString(obj.status) || "failed",
    ok: obj.ok !== false,
    patchOpsCount: patchOps.length,
    hasCandidateTeams:
      candidateTeams.length > 0 ||
      directTeams.length > 0 ||
      obj.updated === true,
    requiresApply: obj.requiresApply === true,
    teamsRevision:
      typeof obj.teamsRevision === "string" ? obj.teamsRevision : null,
    validation,
    diff,
    reply: asString(obj.reply),
    error: asString(obj.error),
  };
}

type AssistPhase =
  | "idle"
  | "requesting"
  | "polling"
  | "completed"
  | "applying"
  | "applied"
  | "apply-error"
  | "error";

interface AssistState {
  readonly phase: AssistPhase;
  readonly job?: AssistJobView;
  readonly message?: string;
}

type AutoSaveStatus =
  | { readonly kind: "idle" }
  | { readonly kind: "saving" }
  | { readonly kind: "saved" }
  | { readonly kind: "invalid"; readonly count: number }
  | { readonly kind: "conflict" }
  | { readonly kind: "error"; readonly error: string };

type ConfirmState =
  | { readonly kind: "reset" }
  | { readonly kind: "delete-team"; readonly name: string }
  | { readonly kind: "delete-role"; readonly id: string; readonly roleIndex: number };

function safeWindowDimensions(): { width: number; height: number } {
  if (typeof useWindowDimensions === "function") {
    const dims = useWindowDimensions();
    if (
      dims &&
      typeof dims.width === "number" &&
      typeof dims.height === "number"
    ) {
      return dims;
    }
  }
  return { width: 0, height: 0 };
}

function hasAssistPatch(job: AssistJobView): boolean {
  return (
    job.patchOpsCount > 0 ||
    job.hasCandidateTeams ||
    job.requiresApply
  );
}

function assistValidationOk(job: AssistJobView): boolean {
  if (!job.validation) return true;
  return job.validation.ok && job.validation.errors.length === 0;
}

/** Reads the measured content height from RN / RNW onContentSizeChange events. */
function readContentSizeHeight(event: unknown): number | null {
  if (!event || typeof event !== "object") return null;
  const source = event as {
    nativeEvent?: { contentSize?: { height?: unknown } };
    contentSize?: { height?: unknown };
  };
  const height =
    source.nativeEvent?.contentSize?.height ?? source.contentSize?.height;
  if (typeof height !== "number" || !Number.isFinite(height) || height <= 0) {
    return null;
  }
  return Math.ceil(height);
}

/** Clamps a measured multiline height to the configured min/max bounds. */
function clampMultilineHeight(
  measured: number | null,
  minHeight: number,
  maxHeight: number,
): number {
  if (measured === null) return minHeight;
  return Math.min(Math.max(measured, minHeight), maxHeight);
}

/**
 * RNW reports scrollHeight without the 1px border, so a border-box height
 * feeds back 2px smaller than the measured content. Ignoring differences up
 * to this tolerance prevents a render -> measure -> shrink -> render loop.
 */
const MULTILINE_HEIGHT_STABILITY_TOLERANCE_PX = 4;

/** Returns the next clamped height only when it meaningfully differs. */
function resolveMultilineHeightUpdate(
  event: unknown,
  minHeight: number,
  maxHeight: number,
  current: number | null,
): number | null {
  const measured = readContentSizeHeight(event);
  if (measured === null) return null;
  const clamped = clampMultilineHeight(measured, minHeight, maxHeight);
  if (
    current !== null &&
    Math.abs(clamped - current) <= MULTILINE_HEIGHT_STABILITY_TOLERANCE_PX
  ) {
    return null;
  }
  return clamped;
}

export function TeamsScreen({ theme, layout }: PluginScreenProps) {
  const { t, locale: rawLocale } = useTranslation(messages);
  const locale = resolveUiLocale(rawLocale);
  const translateIssue = (issue: WorkbenchValidationIssue): string => {
    switch (issue.key) {
      case "teamWorkbench.catalogUnavailable":
        return t("teamWorkbench.catalogUnavailable");
      case "teamWorkbench.validationTeamNameEmpty":
        return t("teamWorkbench.validationTeamNameEmpty");
      case "teamWorkbench.validationTeamNameTooLong":
        return t("teamWorkbench.validationTeamNameTooLong", {
          max: issue.vars?.max ?? TEAM_NAME_MAX_LENGTH,
        });
      case "teamWorkbench.validationTeamNameInvalidChars":
        return t("teamWorkbench.validationTeamNameInvalidChars");
      case "teamWorkbench.validationTeamNameReserved":
        return t("teamWorkbench.validationTeamNameReserved");
      case "teamWorkbench.validationTeamNameDuplicate":
        return t("teamWorkbench.validationTeamNameDuplicate", {
          name: issue.vars?.name ?? "",
        });
      case "teamWorkbench.validationRolesEmpty":
        return t("teamWorkbench.validationRolesEmpty");
      case "teamWorkbench.validationRoleIdEmpty":
        return t("teamWorkbench.validationRoleIdEmpty");
      case "teamWorkbench.validationRoleIdDuplicate":
        return t("teamWorkbench.validationRoleIdDuplicate", {
          id: issue.vars?.id ?? "",
        });
      case "teamWorkbench.validationProfileEmpty":
        return t("teamWorkbench.validationProfileEmpty");
      case "teamWorkbench.validationProfileUnavailable":
        return t("teamWorkbench.validationProfileUnavailable", {
          profile: issue.vars?.profile ?? "",
        });
      case "teamWorkbench.validationDefaultCaptainProfileUnavailable":
        return t("teamWorkbench.validationDefaultCaptainProfileUnavailable", {
          profile: issue.vars?.profile ?? "",
        });
      case "teamWorkbench.validationProviderEmpty":
        return t("teamWorkbench.validationProviderEmpty");
      case "teamWorkbench.validationModelEmpty":
        return t("teamWorkbench.validationModelEmpty");
      case "teamWorkbench.validationMaxConcurrency":
        return t("teamWorkbench.validationMaxConcurrency");
      case "teamWorkbench.validationHostMissing":
        return t("teamWorkbench.validationHostMissing", {
          host: issue.vars?.host ?? "",
        });
      case "teamWorkbench.validationHostOffline":
        return t("teamWorkbench.validationHostOffline", {
          host: issue.vars?.host ?? "",
        });
      case "teamWorkbench.validationProviderMissing":
        return t("teamWorkbench.validationProviderMissing", {
          host: issue.vars?.host ?? "",
          provider: issue.vars?.provider ?? "",
        });
      case "teamWorkbench.validationProviderNotReady":
        return t("teamWorkbench.validationProviderNotReady", {
          host: issue.vars?.host ?? "",
          provider: issue.vars?.provider ?? "",
        });
      case "teamWorkbench.validationModelsEmpty":
        return t("teamWorkbench.validationModelsEmpty", {
          host: issue.vars?.host ?? "",
          provider: issue.vars?.provider ?? "",
        });
      case "teamWorkbench.validationModelUnavailable":
        return t("teamWorkbench.validationModelUnavailable", {
          host: issue.vars?.host ?? "",
          provider: issue.vars?.provider ?? "",
          model: issue.vars?.model ?? "",
        });
      case "reviewPolicy.errAllowedRolesEmpty":
        return t("reviewPolicy.errAllowedRolesEmpty");
      case "reviewPolicy.errInsufficientCapacity":
        return t("reviewPolicy.errInsufficientCapacity", {
          required: issue.vars?.required ?? 2,
          available: issue.vars?.available ?? 0,
        });
    }
  };
  const queryClient = useQueryClient();
  const readTeams = useRpc(orchTeamsReadRpc);
  const saveTeamsRpc = useRpc(orchTeamsSaveRpc);
  const readCatalog = useRpc(orchCatalogRpc);
  const readSkills = useRpc(orchSkillsListRpc);
  const assistRpc = useRpc(orchTeamsAssistRpc);
  const assistStatusRpc = useRpc(orchTeamsAssistStatusRpc);
  const assistApplyRpc = useRpc(orchTeamsAssistApplyRpc);

  const windowDims = safeWindowDimensions();
  const [containerWidth, setContainerWidth] = useState(0);
  const windowWidth = windowDims.width;
  const windowHeight = windowDims.height;
  const effectiveWidth =
    containerWidth > 0
      ? containerWidth
      : windowWidth > 0
        ? windowWidth
        : layout.compact
          ? 390
          : 1280;
  const effectiveHeight =
    windowHeight > 0 ? windowHeight : layout.compact ? 844 : 900;
  const compact = effectiveWidth < 720;
  const whenToUseMinHeight = compact ? 64 : 58;
  const whenToUseMaxHeight = compact ? 160 : 200;
  const rolePromptMinHeight = compact ? 132 : 120;
  const rolePromptMaxHeight = compact ? 280 : 340;
  const horizontalPad = compact ? 6 : 16;
  const workbenchGap = compact ? 8 : 14;
  const leftWidth = compact
    ? Math.min(190, Math.max(160, Math.round(effectiveWidth * 0.43)))
    : Math.min(320, Math.max(260, Math.round(effectiveWidth * 0.25)));
  const workbenchMaxWidth = leftWidth + workbenchGap + RIGHT_MAX_WIDTH;

  const [teamsDraft, setTeamsDraft] = useState<TeamTopology[] | null>(null);
  const [selectedTeamIndex, setSelectedTeamIndex] = useState(0);
  const [selectedRoleIndex, setSelectedRoleIndex] = useState(0);
  const [activeDetailView, setActiveDetailView] = useState<"role" | "team">("role");
  const [customModelOpen, setCustomModelOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [autoSaveStatus, setAutoSaveStatus] = useState<AutoSaveStatus>({
    kind: "idle",
  });
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const [assistOpen, setAssistOpen] = useState(false);
  const [assistPrompt, setAssistPrompt] = useState("");
  const [assistState, setAssistState] = useState<AssistState>({
    phase: "idle",
  });
  const [bulkSkillIds, setBulkSkillIds] = useState<string[]>([]);
  const [bulkSkillAction, setBulkSkillAction] = useState<"enable" | "disable">(
    "enable",
  );
  const [bulkSkillFeedback, setBulkSkillFeedback] = useState<string | null>(
    null,
  );
  // Measured multiline heights live at the screen level: the test harness
  // re-renders nested function components with fresh hooks, and RNW only
  // reports content size on mount and on edits.
  const [whenToUseHeight, setWhenToUseHeight] = useState<number | null>(null);
  const [rolePromptHeight, setRolePromptHeight] = useState<number | null>(null);
  const whenToUseHeightRef = useRef<number | null>(null);
  const rolePromptHeightRef = useRef<number | null>(null);
  const resetWhenToUseHeight = () => {
    whenToUseHeightRef.current = null;
    setWhenToUseHeight(null);
  };
  const resetRolePromptHeight = () => {
    rolePromptHeightRef.current = null;
    setRolePromptHeight(null);
  };
  // Stable callbacks keep the RNW TextInput ref from being re-attached on
  // every render, which previously triggered React error #185 update loops.
  const handleWhenToUseContentSizeChange = useCallback(
    (event: unknown) => {
      const next = resolveMultilineHeightUpdate(
        event,
        whenToUseMinHeight,
        whenToUseMaxHeight,
        whenToUseHeightRef.current,
      );
      if (next === null) return;
      whenToUseHeightRef.current = next;
      setWhenToUseHeight(next);
    },
    [whenToUseMinHeight, whenToUseMaxHeight],
  );
  const handleRolePromptContentSizeChange = useCallback(
    (event: unknown) => {
      const next = resolveMultilineHeightUpdate(
        event,
        rolePromptMinHeight,
        rolePromptMaxHeight,
        rolePromptHeightRef.current,
      );
      if (next === null) return;
      rolePromptHeightRef.current = next;
      setRolePromptHeight(next);
    },
    [rolePromptMinHeight, rolePromptMaxHeight],
  );
  const resetMultilineHeights = () => {
    resetWhenToUseHeight();
    resetRolePromptHeight();
  };

  const lastSavedRef = useRef<string | null>(null);
  const revisionRef = useRef<string | null>(null);
  const selectionRef = useRef<{ teamId: string | null; roleId: string | null }>({ teamId: null, roleId: null });
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveSeqRef = useRef(0);
  const saveInFlightRef = useRef<Promise<void> | null>(null);
  const assistSeqRef = useRef(0);

  const teamsQuery = useQuery({
    queryKey: teamsKey(),
    queryFn: () => readTeams({}),
  });
  const catalogQuery = useQuery({
    queryKey: catalogKey(),
    queryFn: () => readCatalog({ refresh: true }),
  });
  const skillsQuery = useQuery({
    queryKey: skillsKey(),
    queryFn: () => readSkills({}),
  });

  const catalog = normalizeCatalog(catalogQuery.data);
  const catalogIsReady = !catalogQuery.isError && isCatalogReady(catalog);
  const validationIssues = teamsDraft
    ? validateWorkbenchTeams(teamsDraft, catalog, catalogIsReady)
    : [];

  const teams = teamsDraft ?? [];
  const currentTeam: TeamTopology | null =
    teamsDraft !== null ? (teams[selectedTeamIndex] ?? null) : null;
  const selectedRole: TeamRole | null =
    currentTeam !== null ? (currentTeam.roles[selectedRoleIndex] ?? null) : null;
  const skillsLoaded = !skillsQuery.isPending && !skillsQuery.isError;
  const discoveredSkills = skillsLoaded
    ? normalizeDiscoveredSkills(skillsQuery.data)
    : [];
  const discoveredSkillIds = new Set(discoveredSkills.map((skill) => skill.id));
  const selectedSkillIds = selectedRole?.enabledSkills ?? [];
  const missingSkillIds = skillsLoaded
    ? selectedSkillIds.filter(
        (skillId) =>
          skillId !== SKILL_WILDCARD && !discoveredSkillIds.has(skillId),
      )
    : [];
  const selectedBulkSkillIds = skillsLoaded
    ? bulkSkillIds.filter((skillId) => discoveredSkillIds.has(skillId))
    : [];
  const roleHasWildcardSkills = selectedRole
    ? isWildcardSkillList(selectedRole.enabledSkills)
    : false;
  const selectedDefaultRolePrompt = selectedRole
    ? getDefaultRolePrompt(selectedRole.id)
    : undefined;
  selectionRef.current = {
    teamId: currentTeam?.id ?? null,
    roleId: selectedRole?.id ?? null,
  };

  // Hydrate the draft once from the initial teams read.
  useEffect(() => {
    if (lastSavedRef.current !== null) return;
    if (teamsQuery.data === undefined || teamsQuery.data === null) return;
    const parsed = readTeamsResponse(teamsQuery.data);
    lastSavedRef.current = JSON.stringify(parsed.teams);
    revisionRef.current = parsed.revision;
    setTeamsDraft(parsed.teams);
    setSelectedTeamIndex(0);
    setSelectedRoleIndex(0);
    setCustomModelOpen(false);
    resetMultilineHeights();
  }, [teamsQuery.data]);

  // Debounced autosave of the full flat teams list. Only the server's response
  // marks a revision as saved; validation failures do not schedule a save.
  useEffect(() => {
    if (saveTimerRef.current !== null) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (teamsDraft === null || lastSavedRef.current === null) return;
    const teamsToSave = teamsDraft.map((team) => ({
      ...team,
      name: team.name.trim(),
    }));
    const rawDraft = JSON.stringify(teamsDraft);
    const rawToSave = JSON.stringify(teamsToSave);
    if (rawToSave === lastSavedRef.current) {
      setAutoSaveStatus((previous) =>
        previous.kind === "idle" || previous.kind === "saved"
          ? previous
          : { kind: "idle" },
      );
      return;
    }
    const seq = ++saveSeqRef.current;
    const catalogForSave = normalizeCatalog(catalogQuery.data);
    const readyForSave =
      !catalogQuery.isError && isCatalogReady(catalogForSave);
    const issues = validateWorkbenchTeams(
      teamsDraft,
      catalogForSave,
      readyForSave,
    );
    if (issues.length > 0) {
      setAutoSaveStatus({ kind: "invalid", count: issues.length });
      return;
    }
    setAutoSaveStatus({ kind: "saving" });
    const draftSnapshot = teamsToSave;
    const timer = setTimeout(() => {
      saveTimerRef.current = null;
      const previous = saveInFlightRef.current ?? Promise.resolve();
      const pending = previous.catch(() => undefined).then(async () => {
        if (saveSeqRef.current !== seq) return;
        try {
          const result = await saveTeamsRpc({
            teams: draftSnapshot,
            revision: revisionRef.current,
          });
          const savedTeams =
            result.saved && Array.isArray(result.teams)
              ? normalizeWorkbenchTeams(result.teams)
              : draftSnapshot;
          // A write can still commit after a newer edit or an explicit reload;
          // advance OCC for the subsequent debounce before dropping stale UI.
          if (result.saved) {
            lastSavedRef.current = JSON.stringify(savedTeams);
            revisionRef.current =
              typeof result.revision === "string"
                ? result.revision
                : revisionRef.current;
          }
          if (saveSeqRef.current !== seq) return;
          if (!result.saved) {
            setAutoSaveStatus({ kind: "conflict" });
            return;
          }
          if (JSON.stringify(savedTeams) !== rawDraft) {
            setTeamsDraft(savedTeams);
          }
          setAutoSaveStatus({ kind: "saved" });
          void queryClient.invalidateQueries({ queryKey: teamsKey() });
        } catch (error) {
          if (saveSeqRef.current !== seq) return;
          setAutoSaveStatus({
            kind: "error",
            error: workbenchErrorText(error),
          });
        }
      });
      const tracked = pending.finally(() => {
        if (saveInFlightRef.current === tracked) saveInFlightRef.current = null;
      });
      saveInFlightRef.current = tracked;
    }, AUTOSAVE_DEBOUNCE_MS);
    saveTimerRef.current = timer;
    return () => {
      if (saveTimerRef.current === timer) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [teamsDraft, catalogQuery.data, catalogQuery.isError, catalogQuery.isPending]);

  const cancelPendingSave = () => {
    if (saveTimerRef.current !== null) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    saveSeqRef.current += 1;
  };

  const applyDraftFromServer = (
    rawTeams: unknown,
    rawRevision: unknown,
    keepTeamIndex: number,
    keepRoleIndex: number,
  ) => {
    const normalized = normalizeWorkbenchTeams(rawTeams);
    const requestedTeamIndex = normalized.findIndex(
      (team) => team.id !== undefined && team.id === selectionRef.current.teamId,
    );
    const nextTeamIndex = requestedTeamIndex >= 0 ? requestedTeamIndex : Math.min(
      Math.max(0, keepTeamIndex), Math.max(0, normalized.length - 1),
    );
    const nextTeam = normalized[nextTeamIndex];
    const requestedRoleIndex = nextTeam?.roles.findIndex(
      (role) => role.id === selectionRef.current.roleId,
    ) ?? -1;
    const nextRoleIndex = requestedRoleIndex >= 0 ? requestedRoleIndex : Math.min(
      Math.max(0, keepRoleIndex), Math.max(0, (nextTeam?.roles.length ?? 1) - 1),
    );
    lastSavedRef.current = JSON.stringify(normalized);
    revisionRef.current =
      typeof rawRevision === "string" ? rawRevision : null;
    setTeamsDraft(normalized);
    setSelectedTeamIndex(nextTeamIndex);
    setSelectedRoleIndex(nextRoleIndex);
    setCustomModelOpen(false);
    resetMultilineHeights();
  };

  const reloadAll = async () => {
    cancelPendingSave();
    try {
      const result = await readTeams({});
      const parsed = readTeamsResponse(result);
      applyDraftFromServer(
        parsed.teams,
        parsed.revision,
        selectedTeamIndex,
        selectedRoleIndex,
      );
      setAutoSaveStatus({ kind: "idle" });
      void queryClient.invalidateQueries({ queryKey: teamsKey() });
      const catalogRefetch = (
        catalogQuery as { refetch?: () => unknown }
      ).refetch;
      if (typeof catalogRefetch === "function") void catalogRefetch();
    } catch (error) {
      setAutoSaveStatus({
        kind: "error",
        error: workbenchErrorText(error),
      });
    }
  };

  const handleReload = () => {
    void reloadAll();
  };

  const updateRole = (
    patch:
      | Partial<TeamRole>
      | ((role: TeamRole) => TeamRole),
  ) => {
    setTeamsDraft((previous) => {
      if (previous === null) return previous;
      const team = previous[selectedTeamIndex];
      const role = team?.roles[selectedRoleIndex];
      if (!team || !role) return previous;
      const nextRole =
        typeof patch === "function" ? patch(role) : { ...role, ...patch };
      const nextRoles = team.roles.map((entry, index) =>
        index === selectedRoleIndex ? nextRole : entry,
      );
      return previous.map((entry, index) =>
        index === selectedTeamIndex ? { ...entry, roles: nextRoles } : entry,
      );
    });
  };

  const toggleRoleSkill = (skillId: string) => {
    updateRole((role) => {
      const current = role.enabledSkills ?? [];
      const base = isWildcardSkillList(current) ? [] : current;
      const next = base.includes(skillId)
        ? base.filter((id) => id !== skillId)
        : [...base, skillId];
      return { ...role, enabledSkills: next };
    });
  };

  const toggleRoleWildcard = () => {
    updateRole((role) => {
      if (isWildcardSkillList(role.enabledSkills)) {
        return { ...role, enabledSkills: [] };
      }
      return { ...role, enabledSkills: [SKILL_WILDCARD] };
    });
  };

  const setCaptainSkillsForMode = (
    mode: WorkbenchMode,
    updater: (current: string[]) => string[],
  ) => {
    setTeamsDraft((previous) => {
      if (previous === null) return previous;
      const team = previous[selectedTeamIndex];
      if (!team) return previous;
      const nextMap: Record<WorkbenchMode, string[]> = {
        delegation: resolveCaptainSkillsForMode(team.captainSkills, "delegation"),
        team: resolveCaptainSkillsForMode(team.captainSkills, "team"),
        contract: resolveCaptainSkillsForMode(team.captainSkills, "contract"),
      };
      nextMap[mode] = updater(nextMap[mode]);
      const nextCaptainSkills: CaptainSkillsConfig = {
        delegation: nextMap.delegation,
        team: nextMap.team,
        contract: nextMap.contract,
      };
      const nextTeam: TeamTopology = {
        ...team,
        captainSkills: nextCaptainSkills,
      };
      return previous.map((entry, index) =>
        index === selectedTeamIndex ? nextTeam : entry,
      );
    });
  };

  const toggleCaptainWildcard = (mode: WorkbenchMode) => {
    setCaptainSkillsForMode(mode, (current) =>
      isWildcardSkillList(current) ? [] : [SKILL_WILDCARD],
    );
  };

  const toggleCaptainSkill = (mode: WorkbenchMode, skillId: string) => {
    setCaptainSkillsForMode(mode, (current) => {
      const base = isWildcardSkillList(current) ? [] : current;
      return base.includes(skillId)
        ? base.filter((id) => id !== skillId)
        : [...base, skillId];
    });
  };

  const toggleBulkSkill = (skillId: string) => {
    setBulkSkillFeedback(null);
    setBulkSkillIds((previous) =>
      previous.includes(skillId)
        ? previous.filter((id) => id !== skillId)
        : [...previous, skillId],
    );
  };

  const applyBulkSkills = () => {
    if (!currentTeam || currentTeam.roles.length === 0) return;
    if (selectedBulkSkillIds.length === 0) return;
    const targetIds = new Set(selectedBulkSkillIds);
    const skillCount = selectedBulkSkillIds.length;
    const roleCount = currentTeam.roles.length;
    setTeamsDraft((previous) => {
      if (previous === null) return previous;
      const team = previous[selectedTeamIndex];
      if (!team) return previous;
      const nextRoles = team.roles.map((role) => {
        const current = normalizeSkillIdList(role.enabledSkills) ?? [];
        const nextSet = new Set(current);
        if (bulkSkillAction === "enable") {
          for (const id of selectedBulkSkillIds) nextSet.add(id);
        } else {
          for (const id of targetIds) nextSet.delete(id);
        }
        const nextSkills = [...nextSet].sort((a, b) =>
          a < b ? -1 : a > b ? 1 : 0,
        );
        return { ...role, enabledSkills: nextSkills };
      });
      return previous.map((entry, index) =>
        index === selectedTeamIndex ? { ...entry, roles: nextRoles } : entry,
      );
    });
    setBulkSkillIds([]);
    setBulkSkillFeedback(
      t(
        bulkSkillAction === "enable"
          ? "teamWorkbench.bulkSkillsAppliedEnable"
          : "teamWorkbench.bulkSkillsAppliedDisable",
        { skillCount, roleCount },
      ),
    );
  };

  const updateCurrentTeam = (patch: Partial<TeamTopology>) => {
    setTeamsDraft((previous) => {
      if (previous === null) return previous;
      const team = previous[selectedTeamIndex];
      if (!team) return previous;
      const nextTeam: TeamTopology = { ...team, ...patch };
      if ("skillMaskEnabled" in patch && patch.skillMaskEnabled === undefined) {
        delete nextTeam.skillMaskEnabled;
      }
      return previous.map((entry, index) =>
        index === selectedTeamIndex ? nextTeam : entry,
      );
    });
  };

  const selectDefaultCaptainProfile = (profileId: string | undefined) => {
    updateCurrentTeam({ defaultCaptainProfileId: profileId });
  };

  const switchRoleToProfile = () => {
    if (!selectedRole || selectedRole.profileId !== undefined) return;
    const hostId = effectiveRoleHost(selectedRole);
    const availableProfiles = catalog.profiles.filter(
      (profile) => effectiveProfileHost(profile) === hostId,
    );
    const preferredProfileId =
      currentTeam?.defaultCaptainProfileId &&
      hostId === "local" && availableProfiles.some(
        (profile) => profile.id === currentTeam.defaultCaptainProfileId,
      )
        ? currentTeam.defaultCaptainProfileId
        : (availableProfiles[0]?.id ?? "");
    updateRole((role) => ({
      id: role.id,
      permissions: role.permissions,
      ...(role.allowBash !== undefined ? { allowBash: role.allowBash } : {}),
      maxConcurrency: role.maxConcurrency,
      enabledInModes: [...role.enabledInModes],
      ...(role.enabledSkills !== undefined
        ? { enabledSkills: [...role.enabledSkills] }
        : {}),
      ...(role.host ? { host: role.host } : {}),
      profileId: preferredProfileId,
      whenToUse: role.whenToUse,
      rolePrompt: role.rolePrompt ?? "",
    }));
    setCustomModelOpen(false);
    resetRolePromptHeight();
  };

  const switchRoleToDirect = () => {
    if (!selectedRole || selectedRole.profileId === undefined) return;
    const providers = [
      ...catalog.providers.filter((entry) => entry.hostId === effectiveRoleHost(selectedRole)),
      ...catalog.providers.filter((entry) => entry.hostId !== effectiveRoleHost(selectedRole)),
    ];
    const provider =
      providers.find((entry) => entry.ready && entry.models.length > 0) ??
      providers[0];
    const host =
      provider?.hostId && provider.hostId !== "local"
        ? provider.hostId
        : undefined;
    updateRole((role) => ({
      id: role.id,
      permissions: role.permissions,
      ...(role.allowBash !== undefined ? { allowBash: role.allowBash } : {}),
      maxConcurrency: role.maxConcurrency,
      enabledInModes: [...role.enabledInModes],
      ...(role.enabledSkills !== undefined
        ? { enabledSkills: [...role.enabledSkills] }
        : {}),
      ...(host ? { host } : {}),
      provider: provider?.provider ?? "",
      model: provider?.models[0]?.id ?? "",
      whenToUse: role.whenToUse,
      rolePrompt: role.rolePrompt ?? "",
    }));
    setCustomModelOpen(false);
    resetRolePromptHeight();
  };

  const selectTeam = (index: number) => {
    setSelectedTeamIndex(index);
    setSelectedRoleIndex(0);
    setCustomModelOpen(false);
    setBulkSkillIds([]);
    setBulkSkillFeedback(null);
    resetMultilineHeights();
  };

  const selectRole = (index: number) => {
    setSelectedRoleIndex(index);
    setActiveDetailView("role");
    setCustomModelOpen(false);
    resetMultilineHeights();
  };

  const handleRootLayout = (event: LayoutChangeEvent) => {
    const nextWidth = event?.nativeEvent?.layout?.width;
    if (
      typeof nextWidth === "number" &&
      nextWidth > 0 &&
      Math.abs(nextWidth - containerWidth) > 1
    ) {
      setContainerWidth(nextWidth);
    }
  };

  const selectHost = (hostId: string) => {
    updateRole((role) => {
      const host = hostId === "local" ? undefined : hostId;
      if (role.profileId === undefined) {
        return { ...role, host };
      }
      const nextProfile = catalog.profiles.find(
        (entry) => effectiveProfileHost(entry) === hostId && entry.id === role.profileId,
      ) ?? catalog.profiles.find((entry) => effectiveProfileHost(entry) === hostId);
      return { ...role, host, profileId: nextProfile?.id ?? "" };
    });
  };

  const toggleMode = (mode: WorkbenchMode) => {
    updateRole((role) => {
      const enabled = role.enabledInModes.includes(mode);
      const nextSet = new Set(role.enabledInModes);
      if (enabled) nextSet.delete(mode);
      else nextSet.add(mode);
      return {
        ...role,
        enabledInModes: WORKBENCH_MODES.filter((entry) =>
          nextSet.has(entry),
        ),
      };
    });
  };

  const appendRole = (role: TeamRole) => {
    if (!currentTeam) return;
    const nextRoles = [...currentTeam.roles, role];
    setTeamsDraft((previous) =>
      previous === null
        ? previous
        : previous.map((entry, index) =>
            index === selectedTeamIndex
              ? { ...entry, roles: nextRoles }
              : entry,
          ),
    );
    setSelectedRoleIndex(nextRoles.length - 1);
    setActiveDetailView("role");
    setCustomModelOpen(false);
    resetMultilineHeights();
  };

  const handleAddRole = () => {
    if (!currentTeam) return;
    appendRole(createCustomRole(currentTeam, catalog));
  };

  const handleAddRoleFromTemplate = (templateRoleId: string) => {
    if (!currentTeam) return;
    appendRole(createRoleFromTemplate(currentTeam, catalog, templateRoleId));
  };

  const handleAddTeam = () => {
    const nativeTeams = normalizeWorkbenchTeams(DEFAULT_LOGICAL_TEAMS);
    if (nativeTeams.length === 0) return;
    const usedNames = new Set(
      teams
        .flatMap((team) => [
          team.id.trim(),
          team.name.trim(),
          teamDisplayName(team).trim(),
        ])
        .filter(Boolean),
    );
    const base = nativeTeams[0]!;
    const baseName = t("teamWorkbench.newTeamName");
    let name = baseName;
    let suffix = 2;
    while (usedNames.has(name)) {
      name = `${baseName} ${suffix}`;
      suffix += 1;
    }
    const nextTeam: TeamTopology = {
      ...base,
      id: "",
      name,
      roles: base.roles.map((role) => ({
        ...role,
        enabledInModes: [...role.enabledInModes],
        ...(role.enabledSkills !== undefined
          ? { enabledSkills: [...role.enabledSkills] }
          : {}),
      })),
    };
    const next = [...teams, nextTeam];
    setTeamsDraft(next);
    setSelectedTeamIndex(next.length - 1);
    setSelectedRoleIndex(0);
    setCustomModelOpen(false);
    setMenuOpen(false);
    resetMultilineHeights();
  };

  const handleCloneTeam = () => {
    if (!currentTeam) return;
    const usedNames = new Set(
      teams
        .flatMap((team) => [
          team.id.trim(),
          team.name.trim(),
          teamDisplayName(team).trim(),
        ])
        .filter(Boolean),
    );
    const baseName = t("teamWorkbench.clonedTeamName", {
      name: teamDisplayName(currentTeam),
    });
    let name = baseName;
    let suffix = 2;
    while (usedNames.has(name)) {
      name = `${baseName} ${suffix}`;
      suffix += 1;
    }
    const cloned: TeamTopology = {
      ...currentTeam,
      id: "",
      name,
      roles: currentTeam.roles.map((role) => ({
        ...role,
        enabledInModes: [...role.enabledInModes],
        ...(role.enabledSkills !== undefined
          ? { enabledSkills: [...role.enabledSkills] }
          : {}),
      })),
    };
    const next = [...teams, cloned];
    setTeamsDraft(next);
    setSelectedTeamIndex(next.length - 1);
    setSelectedRoleIndex(0);
    setCustomModelOpen(false);
    setMenuOpen(false);
    resetMultilineHeights();
  };

  const handleDeleteTeam = (teamIndex: number) => {
    const next = teams.filter((_, index) => index !== teamIndex);
    setTeamsDraft(next);
    const nextTeamIndex = Math.min(
      Math.max(0, teamIndex),
      Math.max(0, next.length - 1),
    );
    setSelectedTeamIndex(nextTeamIndex);
    setSelectedRoleIndex(0);
    setCustomModelOpen(false);
    setConfirmState(null);
    resetMultilineHeights();
  };

  const handleDeleteRole = (roleIndex: number) => {
    if (!currentTeam) return;
    const nextRoles = currentTeam.roles.filter(
      (_, index) => index !== roleIndex,
    );
    setTeamsDraft((previous) =>
      previous === null
        ? previous
        : previous.map((entry, index) =>
            index === selectedTeamIndex
              ? { ...entry, roles: nextRoles }
              : entry,
          ),
    );
    const nextRoleIndex =
      roleIndex < nextRoles.length
        ? roleIndex
        : Math.max(0, nextRoles.length - 1);
    setSelectedRoleIndex(nextRoleIndex);
    setCustomModelOpen(false);
    setConfirmState(null);
    resetMultilineHeights();
  };

  const handleResetDefaults = () => {
    cancelPendingSave();
    const currentTeams = teamsDraft ?? [];
    if (
      currentTeams.length === 0 ||
      selectedTeamIndex < 0 ||
      selectedTeamIndex >= currentTeams.length
    ) {
      setConfirmState(null);
      return;
    }
    const targetTeam = currentTeams[selectedTeamIndex]!;
    // Reset only the selected target so invalid unsaved draft fields on sibling
    // teams never trip TeamTopologySchema.parse inside the shared helper.
    const resetTarget = resetTeamInListToStandard([targetTeam], 0)[0]!;
    const nextTeams = currentTeams.map((team, index) =>
      index === selectedTeamIndex ? resetTarget : team,
    );
    // Keep the current revision for optimistic concurrency. Only bump the
    // pre-reset baseline when the reset actually changes the draft: when the
    // target already matches defaults, preserving the server-confirmed
    // baseline lets pending debounced edits on sibling teams still autosave.
    const rawCurrent = JSON.stringify(currentTeams);
    if (JSON.stringify(nextTeams) !== rawCurrent) {
      lastSavedRef.current = rawCurrent;
    }
    setTeamsDraft(nextTeams);
    // Stay on the team being reset; only the selected role resets to the first
    // role of the rebuilt default role list.
    setSelectedRoleIndex(0);
    setCustomModelOpen(false);
    setAutoSaveStatus({ kind: "idle" });
    setConfirmState(null);
    resetMultilineHeights();
  };

  const handleConfirm = () => {
    if (!confirmState) return;
    if (confirmState.kind === "reset") {
      handleResetDefaults();
      return;
    }
    if (confirmState.kind === "delete-team") {
      handleDeleteTeam(selectedTeamIndex);
      return;
    }
    handleDeleteRole(confirmState.roleIndex);
  };

  const openAssist = () => {
    assistSeqRef.current += 1;
    setAssistOpen(true);
    setAssistPrompt("");
    setAssistState({ phase: "idle" });
    setMenuOpen(false);
  };

  const closeAssist = () => {
    assistSeqRef.current += 1;
    setAssistOpen(false);
    setAssistPrompt("");
    setAssistState({ phase: "idle" });
  };

  const handleAssistSubmit = async () => {
    const prompt = assistPrompt.trim();
    if (!prompt) {
      setAssistState({
        phase: "error",
        message: t("teamWorkbench.assistEmptyMessage"),
      });
      return;
    }
    const seq = ++assistSeqRef.current;
    setAssistState({ phase: "requesting" });
    try {
      let job = readAssistView(
        await assistRpc({
          message: prompt,
          mode: "patch",
          teamsRevision: revisionRef.current,
          waitMs: 15_000,
        }),
      );
      if (assistSeqRef.current !== seq) return;
      let pollCount = 0;
      while (job.status === "running" && pollCount < ASSIST_POLL_LIMIT) {
        pollCount += 1;
        setAssistState({ phase: "polling" });
        await new Promise<void>((resolve) => {
          setTimeout(resolve, ASSIST_POLL_MS);
        });
        if (assistSeqRef.current !== seq) return;
        job = readAssistView(await assistStatusRpc({ jobId: job.jobId }));
        if (assistSeqRef.current !== seq) return;
      }
      if (job.status !== "completed" || !job.ok) {
        setAssistState({
          phase: "error",
          message: t("teamWorkbench.assistJobFailed", {
            error: job.error || t("teamWorkbench.unknownError"),
          }),
        });
        return;
      }
      setAssistState({ phase: "completed", job });
    } catch (error) {
      if (assistSeqRef.current !== seq) return;
      setAssistState({
        phase: "error",
        message: t("teamWorkbench.assistJobFailed", {
          error:
            workbenchErrorText(error) || t("teamWorkbench.unknownError"),
        }),
      });
    }
  };

  const handleAssistApply = async () => {
    if (assistState.phase !== "completed" || !assistState.job) return;
    const job = assistState.job;
    if (!assistValidationOk(job) || !hasAssistPatch(job)) return;
    const seq = ++assistSeqRef.current;
    setAssistState({ phase: "applying", job });
    try {
      const result = await assistApplyRpc({
        jobId: job.jobId,
        teamsRevision: revisionRef.current,
      });
      if (assistSeqRef.current !== seq) return;
      if (result.ok === false || result.saved !== true) {
        setAssistState({
          phase: "apply-error",
          job,
          message: t("teamWorkbench.assistConflict"),
        });
        setAutoSaveStatus({ kind: "conflict" });
        return;
      }
      cancelPendingSave();
      if (Array.isArray(result.teams)) {
        applyDraftFromServer(
          result.teams,
          typeof result.teamsRevision === "string"
            ? result.teamsRevision
            : revisionRef.current,
          selectedTeamIndex,
          selectedRoleIndex,
        );
      } else {
        await reloadAll();
      }
      setAutoSaveStatus({ kind: "saved" });
      void queryClient.invalidateQueries({ queryKey: teamsKey() });
      void queryClient.invalidateQueries({ queryKey: catalogKey() });
      const teamsRefetch = (teamsQuery as { refetch?: () => unknown })
        .refetch;
      if (typeof teamsRefetch === "function") void teamsRefetch();
      const catalogRefetch = (catalogQuery as { refetch?: () => unknown })
        .refetch;
      if (typeof catalogRefetch === "function") void catalogRefetch();
      setAssistState({ phase: "applied", job });
    } catch (error) {
      if (assistSeqRef.current !== seq) return;
      setAssistState({
        phase: "apply-error",
        job,
        message: t("teamWorkbench.assistApplyFailed", {
          error:
            workbenchErrorText(error) || t("teamWorkbench.unknownError"),
        }),
      });
    }
  };

  const handleAssistRecipe = async (
    recipeId:
      | "cost_saver"
      | "max_quality"
      | "fast_iteration"
      | "enable_hetero_review",
  ) => {
    const seq = ++assistSeqRef.current;
    setAssistState({ phase: "requesting" });
    try {
      const job = readAssistView(
        await assistRpc({
          recipeId,
          mode: "patch",
          teamsRevision: revisionRef.current,
          waitMs: 15_000,
        }),
      );
      if (assistSeqRef.current !== seq) return;
      if (job.status !== "completed" || !job.ok) {
        setAssistState({
          phase: "error",
          message: t("teamWorkbench.assistJobFailed", {
            error: job.error || t("teamWorkbench.unknownError"),
          }),
        });
        return;
      }
      setAssistState({ phase: "completed", job });
    } catch (error) {
      if (assistSeqRef.current !== seq) return;
      setAssistState({
        phase: "error",
        message: t("teamWorkbench.assistJobFailed", {
          error:
            workbenchErrorText(error) || t("teamWorkbench.unknownError"),
        }),
      });
    }
  };

  const handleAssistDiscard = () => {
    assistSeqRef.current += 1;
    setAssistState({ phase: "idle" });
    setAssistPrompt("");
  };

  const baseFont = theme.fontSize?.base ?? 14;
  const smallFont = theme.fontSize?.sm ?? 12;
  const largeFont = theme.fontSize?.lg ?? 16;
  const codeFont = theme.fontSize?.code ?? 12;
  const mutedText = resolveReadableTextOnSurface(
    theme.colors.foregroundMuted,
    theme.colors.surface2,
    { fallback: theme.colors.foreground },
  );
  const dangerText = resolveReadableTextOnSurface(
    theme.colors.statusDanger,
    theme.colors.surface1,
  );
  const dangerTextOnSurface2 = resolveReadableTextOnSurface(
    theme.colors.statusDanger,
    theme.colors.surface2,
  );
  const warningText = resolveReadableTextOnSurface(
    theme.colors.statusWarning,
    theme.colors.surface1,
    { fallback: theme.colors.foreground },
  );
  const teamDefaultsSelected = activeDetailView === "team";
  const teamDefaultsForeground = teamDefaultsSelected
    ? resolveSolidButtonForeground(
        theme.colors.accent,
        theme.colors.accentForeground,
      )
    : theme.colors.foreground;
  const inputStyle: TextStyle = {
    minWidth: 0,
    width: "100%",
    minHeight: compact ? 44 : 38,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
    color: theme.colors.foreground,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: baseFont,
  };
  const accentText = resolveReadableTextOnSurface(
    theme.colors.accent,
    theme.colors.surface1,
    { fallback: theme.colors.foreground },
  );
  const scopeLabelFor = (scope: DiscoveredSkill["scope"]): string => {
    if (scope === "global") return t("teamWorkbench.skillsScopeGlobal");
    if (scope === "bundled") return t("teamWorkbench.skillsScopeBundled");
    return t("teamWorkbench.skillsScopeRepo");
  };
  const fieldLabelStyle: TextStyle = {
    color: mutedText,
    fontSize: smallFont,
    fontWeight: "600",
  };
  const chipRowStyle: ViewStyle = {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: compact ? 6 : 8,
    minWidth: 0,
  };
  const fieldBlockStyle: ViewStyle = {
    gap: 4,
    minWidth: 0,
  };
  const chipStyle: ViewStyle = {
    maxWidth: "100%",
    flexShrink: 1,
  };
  const scrollStyle: ViewStyle = {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  };
  const editorContentStyle: ViewStyle = {
    padding: compact ? 8 : 14,
    gap: compact ? 10 : 12,
    paddingBottom: compact ? 18 : 24,
    minWidth: 0,
  };
  const rolesContentStyle: ViewStyle = {
    padding: compact ? 8 : 12,
    gap: compact ? 8 : 10,
    paddingBottom: compact ? 16 : 20,
    minWidth: 0,
  };

  const effectiveHost = selectedRole ? effectiveRoleHost(selectedRole) : "local";
  const hostOptions: CatalogHostView[] = [...catalog.hosts];
  if (!hostOptions.some((entry) => entry.id === effectiveHost)) {
    hostOptions.push({
      id: effectiveHost,
      label: effectiveHost,
      online: false,
    });
  }
  const hostProviders = selectedRole
    ? catalog.providers.filter((entry) => entry.hostId === effectiveHost)
    : [];
  const providerOptions: CatalogProviderView[] = [...hostProviders];
  if (
    selectedRole &&
    selectedRole.provider &&
    !providerOptions.some(
      (entry) => entry.provider === selectedRole.provider,
    )
  ) {
    providerOptions.push({
      hostId: effectiveHost,
      provider: selectedRole.provider,
      ready: false,
      models: [],
    });
  }
  const selectedProvider = selectedRole
    ? providerOptions.find(
        (entry) => entry.provider === selectedRole.provider,
      ) ?? null
    : null;
  const availableModels = selectedProvider?.models ?? [];
  const selectedModel = selectedRole
    ? availableModels.find((entry) => entry.id === selectedRole.model)
    : undefined;
  const supportedThinkingChoices: readonly ThinkingChoice[] =
    resolveSupportedThinkingChoices({
      modelId: selectedRole?.model,
      modelThinkingOptions: selectedModel?.thinkingOptions,
      supportsReasoningEffort: selectedProvider?.supportsReasoningEffort,
    });
  // Preserve an explicitly saved, now-unsupported value for manual correction;
  // new selections always come from the live supported list.
  const currentThinking: ThinkingChoice =
    selectedRole?.thinking === undefined ? "none" : selectedRole.thinking;
  const thinkingChoices = supportedThinkingChoices.includes(currentThinking)
    ? supportedThinkingChoices
    : [currentThinking, ...supportedThinkingChoices];
  const isProfileRole = selectedRole?.profileId !== undefined;
  const profileOptions = catalog.profiles.filter(
    (entry) => effectiveProfileHost(entry) === effectiveHost,
  );
  const selectedProfile =
    selectedRole?.profileId !== undefined
      ? (profileOptions.find((entry) => entry.id === selectedRole.profileId) ?? null)
      : null;
  const inheritedProfile = currentTeam?.defaultCaptainProfileId
    ? (catalog.profiles.find(
        (entry) =>
          entry.id === currentTeam.defaultCaptainProfileId &&
          effectiveProfileHost(entry) === "local",
      ) ?? null)
    : null;
  const profileInheritedText = (profile: CatalogProfileView): string => {
    const model = profile.model || t("teamWorkbench.emptyValue");
    const thinkingSuffix = profile.thinkingOptionId
      ? ` (${profile.thinkingOptionId})`
      : "";
    return `${profile.provider || t("teamWorkbench.emptyValue")} \u00b7 ${model}${thinkingSuffix}`;
  };

  const fieldIssues = (field: ValidationField) =>
    validationIssues.filter(
      (issue) =>
        issue.teamIndex === selectedTeamIndex &&
        issue.roleIndex === selectedRoleIndex &&
        issue.field === field,
    );
  const teamFieldIssues = (field: ValidationField) =>
    validationIssues.filter(
      (issue) =>
        issue.teamIndex === selectedTeamIndex &&
        issue.roleIndex === null &&
        issue.field === field,
    );
  const globalIssues = validationIssues.filter(
    (issue) =>
      issue.roleIndex === null &&
      !(issue.teamIndex === selectedTeamIndex && issue.field === "teamName"),
  );

  const renderTeamFieldErrors = (field: ValidationField) => {
    const issues = teamFieldIssues(field);
    if (issues.length === 0) return null;
    return (
      <View
        testID={`teams-validation-${field}`}
        style={{ gap: 2, minWidth: 0 }}
      >
        {issues.map((issue, index) => (
          <Text
            key={`${issue.key}-${index}`}
            style={{
              color: dangerTextOnSurface2,
              fontSize: smallFont,
              lineHeight: smallFont * 1.35,
              flexShrink: 1,
            }}
          >
            {translateIssue(issue)}
          </Text>
        ))}
      </View>
    );
  };

  const renderFieldErrors = (field: ValidationField) => {
    const issues = fieldIssues(field);
    if (issues.length === 0) return null;
    return (
      <View
        testID={`teams-validation-${field}`}
        style={{ gap: 2, minWidth: 0 }}
      >
        {issues.map((issue, index) => (
          <Text
            key={`${issue.key}-${index}`}
            style={{
              color: dangerText,
              fontSize: smallFont,
              lineHeight: smallFont * 1.35,
              flexShrink: 1,
            }}
          >
            {translateIssue(issue)}
          </Text>
        ))}
      </View>
    );
  };

  const renderRoleRow = (role: TeamRole, roleIndex: number) => {
    const selected =
      activeDetailView === "role" && roleIndex === selectedRoleIndex;
    const hostLabel = role.host ? role.host : t("teamWorkbench.hostLocal");
    const thinkingSuffix = role.thinking ? ` (${role.thinking})` : "";
    const profile =
      role.profileId !== undefined
        ? catalog.profiles.find((entry) => entry.id === role.profileId)
        : undefined;
    const summary =
      role.profileId !== undefined
        ? `${t("teamWorkbench.profileBindingLabel")} ${profile?.name || role.profileId || t("teamWorkbench.emptyValue")} \u00b7 ${profile?.provider || t("teamWorkbench.emptyValue")} \u00b7 ${profile?.model || t("teamWorkbench.emptyValue")}${profile?.thinkingOptionId ? ` (${profile.thinkingOptionId})` : ""}`
        : `${hostLabel} \u00b7 ${role.provider || t("teamWorkbench.emptyValue")} \u00b7 ${role.model || t("teamWorkbench.emptyValue")}${thinkingSuffix}`;
    return (
      <Pressable
        key={`${role.id}-${roleIndex}`}
        testID={`teams-role-option-${role.id}`}
        accessibilityRole="button"
        accessibilityLabel={t("teamWorkbench.editRoleA11y", {
          id: role.id || t("teamWorkbench.emptyValue"),
        })}
        accessibilityState={{ selected }}
        onPress={() => selectRole(roleIndex)}
        style={{
          width: "100%",
          minWidth: 0,
          gap: 6,
          padding: compact ? 8 : 10,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: selected ? theme.colors.accent : theme.colors.border,
          backgroundColor: selected
            ? theme.colors.surface2
            : theme.colors.surface0,
        }}
      >
        <Text
          selectable
          style={{
            color: theme.colors.foreground,
            fontSize: baseFont,
            fontWeight: "700",
            flexShrink: 1,
            minWidth: 0,
          }}
        >
          {role.id || t("teamWorkbench.emptyValue")}
        </Text>
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 4,
            minWidth: 0,
          }}
        >
          <StatusBadge
            theme={theme}
            layout={layout}
            label={t(
              role.permissions === "write"
                ? "teamWorkbench.permissionWrite"
                : "teamWorkbench.permissionReadOnly",
            )}
            tone={role.permissions === "write" ? "accent" : "neutral"}
          />
          {WORKBENCH_MODES.map((mode) => (
            <TierChip
              key={mode}
              theme={theme}
              layout={layout}
              label={t(MODE_SHORT_KEYS[mode])}
              selected={role.enabledInModes.includes(mode)}
              testID={`teams-role-mode-mark-${role.id}-${mode}`}
              style={chipStyle}
            />
          ))}
        </View>
        <Text
          style={{
            color: mutedText,
            fontSize: smallFont,
            lineHeight: smallFont * 1.35,
            flexShrink: 1,
            minWidth: 0,
          }}
        >
          {summary}
        </Text>
      </Pressable>
    );
  };

  const renderHostStatus = () => {
    if (catalogQuery.isError) {
      return (
        <Text
          testID="teams-host-status"
          style={{
            color: dangerText,
            fontSize: smallFont,
            lineHeight: smallFont * 1.35,
            flexShrink: 1,
            minWidth: 0,
          }}
        >
          {t("teamWorkbench.catalogError", {
            error:
              workbenchErrorText(catalogQuery.error) ||
              t("teamWorkbench.unknownError"),
          })}
        </Text>
      );
    }
    if (catalog.hosts.length === 0) {
      return (
        <Text
          testID="teams-host-status"
          style={{
            color: mutedText,
            fontSize: smallFont,
            lineHeight: smallFont * 1.35,
            flexShrink: 1,
            minWidth: 0,
          }}
        >
          {catalogQuery.isPending
            ? t("teamWorkbench.loadingCatalog")
            : t("teamWorkbench.hostStatusUnavailable")}
        </Text>
      );
    }
    return (
      <View
        testID="teams-host-status"
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: compact ? 6 : 10,
          minWidth: 0,
        }}
      >
        {catalog.hosts.map((host) => (
          <View
            key={host.id}
            testID={`teams-host-status-${host.id}`}
            style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
          >
            <View
              style={{
                width: 7,
                height: 7,
                borderRadius: 4,
                backgroundColor: host.online
                  ? theme.colors.statusSuccess
                  : theme.colors.foregroundMuted,
              }}
            />
            <Text
              style={{
                color: mutedText,
                fontSize: smallFont,
                flexShrink: 1,
              }}
            >
              {`${host.label} ${host.online ? t("teamWorkbench.hostOnline") : t("teamWorkbench.hostOffline")}`}
            </Text>
          </View>
        ))}
      </View>
    );
  };

  const renderAutoSaveStatus = () => {
    if (autoSaveStatus.kind === "idle") {
      return (
        <Text
          testID="teams-autosave-status"
          style={{
            color: mutedText,
            fontSize: smallFont,
            flexShrink: 1,
          }}
        >
          {t("teamWorkbench.autosaveIdle")}
        </Text>
      );
    }
    if (autoSaveStatus.kind === "saving") {
      return (
        <StatusBadge
          theme={theme}
          layout={layout}
          label={t("teamWorkbench.autosaveSaving")}
          tone="info"
          testID="teams-autosave-status"
        />
      );
    }
    if (autoSaveStatus.kind === "saved") {
      return (
        <StatusBadge
          theme={theme}
          layout={layout}
          label={t("teamWorkbench.autosaveSaved")}
          tone="success"
          testID="teams-autosave-status"
        />
      );
    }
    if (autoSaveStatus.kind === "invalid") {
      return (
        <StatusBadge
          theme={theme}
          layout={layout}
          label={t("teamWorkbench.autosaveInvalid", {
            count: autoSaveStatus.count,
          })}
          tone="warning"
          testID="teams-autosave-status"
        />
      );
    }
    if (autoSaveStatus.kind === "conflict") {
      return (
        <StatusBadge
          theme={theme}
          layout={layout}
          label={t("teamWorkbench.autosaveConflictBadge")}
          tone="danger"
          testID="teams-autosave-status"
        />
      );
    }
    return (
      <StatusBadge
        theme={theme}
        layout={layout}
        label={t("teamWorkbench.autosaveErrorBadge")}
        tone="danger"
        testID="teams-autosave-status"
      />
    );
  };

  const autoSaveDetail =
    autoSaveStatus.kind === "conflict" ? (
      <View
        testID="teams-autosave-detail"
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
          minWidth: 0,
        }}
      >
        <Text
          style={{
            color: dangerText,
            fontSize: smallFont,
            lineHeight: smallFont * 1.35,
            flexShrink: 1,
            minWidth: 0,
          }}
        >
          {t("teamWorkbench.autosaveConflict")}
        </Text>
        <ActionButton
          theme={theme}
          layout={layout}
          testID="teams-reload-btn"
          label={t("teamWorkbench.reload")}
          onPress={handleReload}
          variant="secondary"
        />
      </View>
    ) : autoSaveStatus.kind === "error" ? (
      <View
        testID="teams-autosave-detail"
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
          minWidth: 0,
        }}
      >
        <Text
          style={{
            color: dangerText,
            fontSize: smallFont,
            lineHeight: smallFont * 1.35,
            flexShrink: 1,
            minWidth: 0,
          }}
        >
          {t("teamWorkbench.autosaveError", {
            error:
              autoSaveStatus.error || t("teamWorkbench.unknownError"),
          })}
        </Text>
        <ActionButton
          theme={theme}
          layout={layout}
          testID="teams-reload-btn"
          label={t("teamWorkbench.reload")}
          onPress={handleReload}
          variant="secondary"
        />
      </View>
    ) : null;

  const confirmCopy = (() => {
    if (!confirmState) {
      return {
        title: "",
        message: "",
        confirmLabel: t("teamWorkbench.cancel"),
        tone: "danger" as const,
      };
    }
    if (confirmState.kind === "reset") {
      return {
        title: t("teamWorkbench.resetConfirmTitle"),
        message: t("teamWorkbench.resetConfirmMessage", {
          name: currentTeam ? teamDisplayName(currentTeam) : "",
        }),
        confirmLabel: t("teamWorkbench.resetConfirmBtn"),
        tone: "warning" as const,
      };
    }
    if (confirmState.kind === "delete-team") {
      return {
        title: t("teamWorkbench.deleteTeamConfirmTitle", {
          name: confirmState.name,
        }),
        message: t("teamWorkbench.deleteTeamConfirmMessage"),
        confirmLabel: t("teamWorkbench.deleteTeamConfirmBtn"),
        tone: "danger" as const,
      };
    }
    return {
      title: t("teamWorkbench.deleteRoleConfirmTitle", {
        id: confirmState.id,
      }),
      message: t("teamWorkbench.deleteRoleConfirmMessage"),
      confirmLabel: t("teamWorkbench.deleteRoleConfirmBtn"),
      tone: "danger" as const,
    };
  })();

  const assistBusy =
    assistState.phase === "requesting" ||
    assistState.phase === "polling" ||
    assistState.phase === "applying";
  const assistJob = assistState.job;
  const assistCanApply =
    assistState.phase === "completed" &&
    assistJob !== undefined &&
    assistJob.status === "completed" &&
    assistJob.ok &&
    assistValidationOk(assistJob) &&
    hasAssistPatch(assistJob);

  const teamsLoading =
    teamsDraft === null &&
    (teamsQuery.isPending ||
      (!teamsQuery.isError && teamsQuery.data === undefined));
  const teamsLoadError =
    teamsDraft === null && teamsQuery.isError
      ? t("teamWorkbench.loadTeamsError", {
          error:
            workbenchErrorText(teamsQuery.error) ||
            t("teamWorkbench.unknownError"),
        })
      : null;

  return (
    <View
      testID="teams-screen"
      onLayout={handleRootLayout}
      style={{
        flex: 1,
        minHeight: 0,
        height: effectiveHeight,
        maxHeight: effectiveHeight,
        overflow: "hidden",
        backgroundColor: theme.colors.surface0,
      }}
    >
      <View
        testID="teams-topbar"
        style={{
          flexShrink: 0,
          paddingHorizontal: compact ? 8 : 16,
          paddingTop: compact ? 8 : 12,
          paddingBottom: compact ? 8 : 10,
          gap: compact ? 6 : 8,
          backgroundColor: theme.colors.surface1,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          alignItems: "center",
        }}
      >
        <View
          style={{
            width: "100%",
            maxWidth: workbenchMaxWidth,
            gap: compact ? 6 : 8,
            minWidth: 0,
          }}
        >
          <View
            testID="teams-topbar-actions"
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              gap: compact ? 6 : 8,
              minWidth: 0,
            }}
          >
            {teams.map((team, index) => {
              const selected = index === selectedTeamIndex;
              const selectedForeground = resolveSolidButtonForeground(
                theme.colors.accent,
                theme.colors.accentForeground,
              );
              const pillForeground = selected
                ? selectedForeground
                : resolveReadableTextOnSurface(
                    theme.colors.foreground,
                    theme.colors.surface2,
                    { fallback: theme.colors.foreground },
                  );
              return (
                <Pressable
                  key={`${team.id.trim() || team.name.trim() || index}-${index}`}
                  testID={`teams-team-option-${team.id.trim() || team.name.trim() || index}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => selectTeam(index)}
                  style={{
                    minHeight: compact ? 44 : 36,
                    maxWidth: "100%",
                    justifyContent: "center",
                    paddingHorizontal: compact ? 10 : 12,
                    paddingVertical: 6,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: selected
                      ? theme.colors.accent
                      : theme.colors.border,
                    backgroundColor: selected
                      ? theme.colors.accent
                      : theme.colors.surface2,
                  }}
                >
                  <Text
                    style={{
                      color: pillForeground,
                      fontSize: smallFont,
                      fontWeight: "700",
                      flexShrink: 1,
                    }}
                  >
                    {teamDisplayName(team)}
                  </Text>
                </Pressable>
              );
            })}
            <ActionButton
              theme={theme}
              layout={layout}
              testID="teams-add-team-btn"
              label={t("teamWorkbench.addTeam")}
              onPress={handleAddTeam}
              variant="secondary"
              disabled={teamsDraft === null}
            />
            <ActionButton
              theme={theme}
              layout={layout}
              testID="teams-clone-team-btn"
              label={t("teamWorkbench.cloneTeam")}
              onPress={handleCloneTeam}
              variant="secondary"
              disabled={currentTeam === null}
            />
            <ActionButton
              theme={theme}
              layout={layout}
              testID="teams-more-btn"
              label={"\u22ef"}
              onPress={() => setMenuOpen((previous) => !previous)}
              variant="ghost"
              disabled={teamsDraft === null}
            />
          </View>
          <View
            testID="teams-topbar-status"
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              gap: compact ? 8 : 12,
              minWidth: 0,
            }}
          >
            {renderHostStatus()}
            {renderAutoSaveStatus()}
          </View>
          {autoSaveDetail}
          {menuOpen ? (
            <View
              testID="teams-more-menu"
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                gap: compact ? 6 : 8,
                minWidth: 0,
              }}
            >
              <ActionButton
                theme={theme}
                layout={layout}
                testID="teams-reset-defaults-btn"
                label={t("teamWorkbench.resetDefaults")}
                onPress={() => {
                  if (!currentTeam) return;
                  setMenuOpen(false);
                  setConfirmState({ kind: "reset" });
                }}
                variant="secondary"
                disabled={currentTeam === null}
              />
              <ActionButton
                theme={theme}
                layout={layout}
                testID="teams-remove-team-btn"
                label={t("teamWorkbench.deleteTeam")}
                onPress={() => {
                  if (!currentTeam) return;
                  setMenuOpen(false);
                  setConfirmState({
                    kind: "delete-team",
                    name: teamDisplayName(currentTeam),
                  });
                }}
                variant="danger"
                disabled={currentTeam === null}
              />
              <ActionButton
                theme={theme}
                layout={layout}
                testID="teams-assist-toggle-btn"
                label={t("teamWorkbench.assistEntry")}
                onPress={openAssist}
                variant="secondary"
                disabled={teamsDraft === null}
              />
            </View>
          ) : null}
        </View>
      </View>

      <View
        testID="teams-workbench"
        style={{
          flex: 1,
          minHeight: 0,
          minWidth: 0,
          width: "100%",
          maxWidth: workbenchMaxWidth,
          alignSelf: "center",
          flexDirection: "row",
          gap: workbenchGap,
          paddingHorizontal: horizontalPad,
          paddingBottom: compact ? 6 : 12,
          overflow: "hidden",
        }}
      >
        <View
          testID="teams-roles-column"
          style={{
            width: leftWidth,
            minWidth: 0,
            alignSelf: "stretch",
            overflow: "hidden",
          }}
        >
          {currentTeam !== null ? (
            <View
              testID="teams-team-defaults-bar"
              style={{
                flexShrink: 0,
                paddingHorizontal: compact ? 8 : 12,
                paddingTop: compact ? 8 : 12,
                paddingBottom: compact ? 4 : 6,
                minWidth: 0,
              }}
            >
              <Pressable
                testID="teams-team-defaults-entry"
                accessibilityRole="button"
                accessibilityLabel={t("teamWorkbench.teamDefaultsEntry")}
                accessibilityState={{ selected: teamDefaultsSelected }}
                onPress={() => setActiveDetailView("team")}
                style={{
                  width: "100%",
                  minHeight: compact ? 44 : 32,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 6,
                  paddingHorizontal: compact ? 8 : 10,
                  paddingVertical: compact ? 4 : 6,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: teamDefaultsSelected
                    ? theme.colors.accent
                    : theme.colors.border,
                  backgroundColor: teamDefaultsSelected
                    ? theme.colors.accent
                    : theme.colors.surface2,
                }}
              >
                <Text
                  style={{
                    color: teamDefaultsForeground,
                    fontSize: smallFont,
                    fontWeight: "600",
                    flexShrink: 1,
                  }}
                >
                  {t("teamWorkbench.teamDefaultsEntry")}
                </Text>
                <Text
                  style={{
                    color: teamDefaultsSelected
                      ? teamDefaultsForeground
                      : mutedText,
                    fontSize: smallFont,
                    fontWeight: "600",
                  }}
                >
                  {teamDefaultsSelected ? "✓" : "›"}
                </Text>
              </Pressable>
            </View>
          ) : null}
          <ScrollView
            testID="teams-roles-scroll"
            style={{ ...scrollStyle, width: leftWidth }}
            contentContainerStyle={rolesContentStyle}
          >
            {teamsLoading ? (
              <View
                style={{
                  alignItems: "center",
                  gap: 8,
                  paddingVertical: 16,
                }}
              >
                <ActivityIndicator
                  size="small"
                  color={theme.colors.accent}
                />
                <Text
                  style={{
                    color: mutedText,
                    fontSize: smallFont,
                    textAlign: "center",
                  }}
                >
                  {t("teamWorkbench.loadingTeams")}
                </Text>
              </View>
            ) : null}
            {teamsLoadError ? (
              <ErrorBanner
                theme={theme}
                layout={layout}
                message={teamsLoadError}
                onRetry={handleReload}
                retryLabel={t("teamWorkbench.retry")}
                testID="teams-load-error"
              />
            ) : null}
            {teamsDraft !== null && currentTeam === null ? (
              <Text
                testID="teams-no-teams"
                style={{
                  color: mutedText,
                  fontSize: smallFont,
                  lineHeight: smallFont * 1.4,
                }}
              >
                {t("teamWorkbench.noTeams")}
              </Text>
            ) : null}
            {currentTeam !== null ? (
              <Text
                testID="teams-roles-heading"
                style={{
                  color: mutedText,
                  fontSize: smallFont,
                  fontWeight: "600",
                }}
              >
                {t("teamWorkbench.rolesHeading", {
                  count: currentTeam.roles.length,
                })}
              </Text>
            ) : null}
            {currentTeam !== null && currentTeam.roles.length === 0 ? (
              <Text
                testID="teams-roles-empty"
                style={{
                  color: mutedText,
                  fontSize: smallFont,
                  lineHeight: smallFont * 1.4,
                }}
              >
                {t("teamWorkbench.noRoles")}
              </Text>
            ) : null}
            {currentTeam !== null
              ? currentTeam.roles.map((role, roleIndex) =>
                  renderRoleRow(role, roleIndex),
                )
              : null}
            {currentTeam !== null ? (
              <>
                <ActionButton
                  theme={theme}
                  layout={layout}
                  testID="teams-add-role-btn"
                  label={t("teamWorkbench.addRole")}
                  onPress={handleAddRole}
                  variant="secondary"
                  fullWidth
                />
                {BUILTIN_ROLE_TEMPLATE_IDS.some(
                  (templateId) =>
                    !currentTeam.roles.some(
                      (role) => role.id.trim() === templateId,
                    ),
                ) ? (
                  <View
                    testID="teams-add-role-templates"
                    style={{ gap: 4, minWidth: 0 }}
                  >
                    <Text
                      style={{
                        color: mutedText,
                        fontSize: smallFont,
                        fontWeight: "600",
                      }}
                    >
                      {t("teamWorkbench.addRoleTemplateLabel")}
                    </Text>
                    <View style={chipRowStyle}>
                      {BUILTIN_ROLE_TEMPLATE_IDS.filter(
                        (templateId) =>
                          !currentTeam.roles.some(
                            (role) => role.id.trim() === templateId,
                          ),
                      ).map((templateId) => (
                        <Pressable
                          key={templateId}
                          testID={`teams-add-role-template-${templateId}`}
                          accessibilityRole="button"
                          accessibilityLabel={t(
                            "teamWorkbench.addRoleTemplateA11y",
                            { id: templateId },
                          )}
                          onPress={() =>
                            handleAddRoleFromTemplate(templateId)
                          }
                          style={({ pressed }) => ({
                            minHeight: compact ? 40 : 32,
                            maxWidth: "100%",
                            minWidth: 0,
                            flexShrink: 1,
                            paddingHorizontal: 9,
                            paddingVertical: 4,
                            borderRadius: 999,
                            borderWidth: 1,
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface2,
                            justifyContent: "center",
                            opacity: pressed ? 0.8 : 1,
                          })}
                        >
                          <Text
                            style={{
                              color: theme.colors.foreground,
                              fontSize: smallFont,
                              fontWeight: "500",
                              flexShrink: 1,
                            }}
                          >
                            {`+ ${templateId}`}
                          </Text>
                        </Pressable>
                      ))}
                    </View>
                  </View>
                ) : null}
              </>
            ) : null}
          </ScrollView>
        </View>

        <View
          testID="teams-role-editor-column"
          style={{
            flex: 1,
            minWidth: 0,
            maxWidth: RIGHT_MAX_WIDTH,
            alignSelf: "stretch",
            overflow: "hidden",
          }}
        >
          <ScrollView
            testID="teams-role-editor-scroll"
            style={{
              ...scrollStyle,
              minWidth: 0,
              maxWidth: RIGHT_MAX_WIDTH,
            }}
            contentContainerStyle={editorContentStyle}
          >
            {teamsLoading || teamsLoadError ? (
              <Text
                testID="teams-editor-hint"
                style={{
                  color: mutedText,
                  fontSize: smallFont,
                  lineHeight: smallFont * 1.4,
                }}
              >
                {t("teamWorkbench.selectRole")}
              </Text>
            ) : null}
            {teamsDraft !== null && currentTeam === null ? (
              <Text
                testID="teams-editor-hint"
                style={{
                  color: mutedText,
                  fontSize: smallFont,
                  lineHeight: smallFont * 1.4,
                }}
              >
                {t("teamWorkbench.noTeams")}
              </Text>
            ) : null}
            {globalIssues.length > 0 ? (
              <View
                testID="teams-editor-validation"
                style={{ gap: 2, minWidth: 0 }}
              >
                {globalIssues.map((issue, index) => (
                  <Text
                    key={`${issue.field}-${issue.key}-${index}`}
                    style={{
                      color: dangerText,
                      fontSize: smallFont,
                      lineHeight: smallFont * 1.35,
                      flexShrink: 1,
                    }}
                  >
                    {translateIssue(issue)}
                  </Text>
                ))}
              </View>
            ) : null}
            {currentTeam !== null && activeDetailView === "team" ? (
              <View
                testID="teams-team-config-page"
                style={{ gap: compact ? 10 : 12, minWidth: 0 }}
              >
                <Text
                  testID="teams-team-config-heading"
                  style={{
                    color: theme.colors.foreground,
                    fontSize: largeFont,
                    fontWeight: "700",
                    flexShrink: 1,
                  }}
                >
                  {t("teamWorkbench.teamConfigHeading")}
                </Text>
                <View
                  testID="teams-team-name-section"
                style={{
                  gap: 6,
                  minWidth: 0,
                  padding: compact ? 8 : 10,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface2,
                }}
              >
                <Text style={fieldLabelStyle}>
                  {t("teamWorkbench.teamNameLabel")}
                </Text>
                <TextInput
                  testID="teams-team-name-input"
                  accessibilityLabel={t("teamWorkbench.teamNameLabel")}
                  value={currentTeam.name}
                  onChangeText={(value) => updateCurrentTeam({ name: value })}
                  onBlur={() => {
                    const trimmed = currentTeam.name.trim();
                    if (trimmed !== currentTeam.name) {
                      updateCurrentTeam({ name: trimmed });
                    }
                  }}
                  placeholder={t("teamWorkbench.teamNamePlaceholder")}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={inputStyle}
                />
                {renderTeamFieldErrors("teamName")}
                </View>
                <View
                  testID="teams-default-captain-section"
                style={{
                  gap: 6,
                  minWidth: 0,
                  padding: compact ? 8 : 10,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface2,
                }}
              >
                <Text style={fieldLabelStyle}>
                  {t("teamWorkbench.defaultCaptainProfileLabel")}
                </Text>
                <View style={chipRowStyle}>
                  <TierChip
                    theme={theme}
                    layout={layout}
                    testID="teams-default-captain-profile-none"
                    label={t("teamWorkbench.defaultCaptainProfileNone")}
                    selected={!currentTeam.defaultCaptainProfileId}
                    onPress={() => selectDefaultCaptainProfile(undefined)}
                    style={chipStyle}
                  />
                  {catalog.profiles.filter((profile) => effectiveProfileHost(profile) === "local").map((profile) => (
                    <TierChip
                      key={profile.id}
                      theme={theme}
                      layout={layout}
                      testID={`teams-default-captain-profile-${profile.id}`}
                      label={profile.name || profile.id}
                      selected={
                        currentTeam.defaultCaptainProfileId === profile.id
                      }
                      onPress={() => selectDefaultCaptainProfile(profile.id)}
                      style={chipStyle}
                    />
                  ))}
                </View>
                {currentTeam.defaultCaptainProfileId ? (
                  <Text
                    testID="teams-default-captain-profile-inherited"
                    style={{
                      color: mutedText,
                      fontSize: smallFont,
                      lineHeight: smallFont * 1.35,
                      flexShrink: 1,
                      minWidth: 0,
                    }}
                  >
                    {inheritedProfile
                      ? profileInheritedText(inheritedProfile)
                      : currentTeam.defaultCaptainProfileId}
                  </Text>
                ) : null}
                <Text
                  testID="teams-default-captain-profile-hint"
                  style={{
                    color: mutedText,
                    fontSize: smallFont,
                    lineHeight: smallFont * 1.35,
                    flexShrink: 1,
                    minWidth: 0,
                  }}
                >
                  {t("teamWorkbench.defaultCaptainProfileHint")}
                </Text>
                {!catalog.profiles.some((profile) => effectiveProfileHost(profile) === "local") ? (
                  <Text
                    testID="teams-default-captain-profile-empty"
                    style={{
                      color: mutedText,
                      fontSize: smallFont,
                      lineHeight: smallFont * 1.35,
                    }}
                  >
                    {t("teamWorkbench.noProfilesAvailable")}
                  </Text>
                ) : null}
                </View>
                <View
                  testID="teams-default-gate-section"
                style={{
                  gap: 6,
                  minWidth: 0,
                  padding: compact ? 8 : 10,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface2,
                }}
              >
                <Text style={fieldLabelStyle}>
                  {t("teamWorkbench.defaultGateLabel")}
                </Text>
                <View
                  accessibilityRole="radiogroup"
                  accessibilityLabel={t("teamWorkbench.defaultGateLabel")}
                  style={chipRowStyle}
                >
                  {(
                    [
                      { id: "auto", labelKey: "gate.auto" },
                      { id: "brief-confirm", labelKey: "gate.briefConfirm" },
                      { id: "risk-gate", labelKey: "gate.riskGate" },
                    ] as const
                  ).map((option) => (
                    <TierChip
                      key={option.id}
                      theme={theme}
                      layout={layout}
                      testID={`teams-default-gate-${option.id}`}
                      label={t(option.labelKey)}
                      selected={currentTeam.defaultGate === option.id}
                      onPress={() =>
                        updateCurrentTeam({ defaultGate: option.id })
                      }
                      style={chipStyle}
                    />
                  ))}
                </View>
                <Text
                  testID="teams-default-gate-desc"
                  style={{
                    color: mutedText,
                    fontSize: smallFont,
                    lineHeight: smallFont * 1.35,
                    flexShrink: 1,
                    minWidth: 0,
                  }}
                >
                  {currentTeam.defaultGate === "auto"
                    ? t("gateDesc.auto")
                    : currentTeam.defaultGate === "risk-gate"
                      ? t("gateDesc.riskGate")
                      : t("gateDesc.briefConfirm")}
                </Text>
                <Text
                  testID="teams-default-gate-hint"
                  style={{
                    color: mutedText,
                    fontSize: smallFont,
                    lineHeight: smallFont * 1.35,
                    flexShrink: 1,
                    minWidth: 0,
                  }}
                >
                  {t("teamWorkbench.defaultGateHint")}
                </Text>
                </View>
                <View
                  testID="teams-stall-alerts-section"
                  style={{
                    gap: 6,
                    minWidth: 0,
                    padding: compact ? 8 : 10,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface2,
                  }}
                >
                  <Text style={fieldLabelStyle}>
                    {t("teamWorkbench.stallAlertsLabel")}
                  </Text>
                  <View
                    accessibilityRole="radiogroup"
                    accessibilityLabel={t("teamWorkbench.stallAlertsLabel")}
                    style={chipRowStyle}
                  >
                    <TierChip
                      theme={theme}
                      layout={layout}
                      testID="teams-stall-alerts-on"
                      label={t("teamWorkbench.stallAlertsEnabled")}
                      selected={currentTeam.stallAlertsEnabled !== false}
                      onPress={() =>
                        updateCurrentTeam({ stallAlertsEnabled: true })
                      }
                      style={chipStyle}
                    />
                    <TierChip
                      theme={theme}
                      layout={layout}
                      testID="teams-stall-alerts-off"
                      label={t("teamWorkbench.stallAlertsDisabled")}
                      selected={currentTeam.stallAlertsEnabled === false}
                      onPress={() =>
                        updateCurrentTeam({ stallAlertsEnabled: false })
                      }
                      style={chipStyle}
                    />
                  </View>
                  <Text
                    testID="teams-stall-alerts-hint"
                    style={{
                      color: mutedText,
                      fontSize: smallFont,
                      lineHeight: smallFont * 1.35,
                      flexShrink: 1,
                      minWidth: 0,
                    }}
                  >
                    {t("teamWorkbench.stallAlertsHint")}
                  </Text>
                  {currentTeam.defaultMode === "none" ||
                  currentTeam.defaultMode === "delegation" ? (
                    <Text
                      testID="teams-stall-alerts-mode-note"
                      style={{
                        color: mutedText,
                        fontSize: smallFont,
                        lineHeight: smallFont * 1.35,
                        flexShrink: 1,
                        minWidth: 0,
                      }}
                    >
                      {t("teamWorkbench.stallAlertsInactiveNotice")}
                    </Text>
                  ) : null}
                </View>
                <View
                  testID="teams-skill-mask-section"
                  style={{
                    gap: 8,
                    minWidth: 0,
                    padding: compact ? 8 : 10,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface2,
                  }}
                >
                  <Pressable
                    testID="teams-skill-mask-toggle"
                    accessibilityRole="switch"
                    accessibilityLabel={t("teamWorkbench.skillMaskTeamLabel")}
                    accessibilityState={{
                      checked: resolveSkillMaskEnabled(
                        currentTeam.skillMaskEnabled,
                      ),
                    }}
                    onPress={() =>
                      updateCurrentTeam({
                        skillMaskEnabled: !resolveSkillMaskEnabled(
                          currentTeam.skillMaskEnabled,
                        ),
                      })
                    }
                    style={({ pressed }) => ({
                      minHeight: compact ? 44 : 36,
                      flexDirection: "row",
                      flexWrap: "wrap",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: resolveSkillMaskEnabled(
                        currentTeam.skillMaskEnabled,
                      )
                        ? theme.colors.accent
                        : theme.colors.border,
                      backgroundColor: resolveSkillMaskEnabled(
                        currentTeam.skillMaskEnabled,
                      )
                        ? theme.colors.surface1
                        : theme.colors.surface0,
                      opacity: pressed ? 0.8 : 1,
                    })}
                  >
                    <Text style={fieldLabelStyle}>
                      {t("teamWorkbench.skillMaskTeamLabel")}
                    </Text>
                    <Text
                      testID="teams-skill-mask-toggle-state"
                      style={{
                        color: resolveSkillMaskEnabled(
                          currentTeam.skillMaskEnabled,
                        )
                          ? accentText
                          : mutedText,
                        fontSize: smallFont,
                        fontWeight: "700",
                      }}
                    >
                      {t(
                        resolveSkillMaskEnabled(currentTeam.skillMaskEnabled)
                          ? "teamWorkbench.skillMaskToggleOn"
                          : "teamWorkbench.skillMaskToggleOff",
                      )}
                    </Text>
                  </Pressable>
                  <Text
                    testID="teams-skill-mask-hint"
                    style={{
                      color: mutedText,
                      fontSize: smallFont,
                      lineHeight: smallFont * 1.35,
                      flexShrink: 1,
                      minWidth: 0,
                    }}
                  >
                    {t("teamWorkbench.skillMaskTeamHint")}
                  </Text>

                  <View
                    testID="teams-bulk-skills-section"
                    style={{
                      gap: 6,
                      minWidth: 0,
                      paddingTop: 8,
                      borderTopWidth: 1,
                      borderTopColor: theme.colors.border,
                    }}
                  >
                    <View
                      style={{
                        flexDirection: "row",
                        flexWrap: "wrap",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        minWidth: 0,
                      }}
                    >
                      <Text
                        style={{
                          color: theme.colors.foreground,
                          fontSize: smallFont,
                          fontWeight: "600",
                        }}
                      >
                        {t("teamWorkbench.bulkSkillsTitle")}
                      </Text>
                      <Text
                        testID="teams-bulk-skills-count"
                        style={{
                          color: mutedText,
                          fontSize: smallFont,
                          lineHeight: smallFont * 1.35,
                        }}
                      >
                        {t("teamWorkbench.bulkSkillsSelectedCount", {
                          count: selectedBulkSkillIds.length,
                        })}
                      </Text>
                    </View>
                    <Text
                      style={{
                        color: mutedText,
                        fontSize: smallFont,
                        lineHeight: smallFont * 1.35,
                        flexShrink: 1,
                        minWidth: 0,
                      }}
                    >
                      {t("teamWorkbench.bulkSkillsHint")}
                    </Text>
                    {currentTeam.skillMaskEnabled === false ? (
                      <Text
                        testID="teams-bulk-skills-team-off-notice"
                        style={{
                          color: warningText,
                          fontSize: smallFont,
                          lineHeight: smallFont * 1.35,
                          flexShrink: 1,
                          minWidth: 0,
                        }}
                      >
                        {t("teamWorkbench.bulkSkillsTeamMaskOffNotice")}
                      </Text>
                    ) : null}
                    <View
                      accessibilityRole="radiogroup"
                      accessibilityLabel={t("teamWorkbench.bulkSkillsTitle")}
                      style={chipRowStyle}
                    >
                      <TierChip
                        theme={theme}
                        layout={layout}
                        testID="teams-bulk-skills-mode-enable"
                        label={t("teamWorkbench.bulkSkillsModeEnable")}
                        selected={bulkSkillAction === "enable"}
                        onPress={() => {
                          setBulkSkillAction("enable");
                          setBulkSkillFeedback(null);
                        }}
                        style={chipStyle}
                      />
                      <TierChip
                        theme={theme}
                        layout={layout}
                        testID="teams-bulk-skills-mode-disable"
                        label={t("teamWorkbench.bulkSkillsModeDisable")}
                        selected={bulkSkillAction === "disable"}
                        onPress={() => {
                          setBulkSkillAction("disable");
                          setBulkSkillFeedback(null);
                        }}
                        style={chipStyle}
                      />
                    </View>

                    {skillsQuery.isPending ? (
                      <Text
                        testID="teams-bulk-skills-loading"
                        style={{
                          color: mutedText,
                          fontSize: smallFont,
                          lineHeight: smallFont * 1.35,
                        }}
                      >
                        {t("teamWorkbench.skillsLoading")}
                      </Text>
                    ) : skillsQuery.isError ? (
                      <Text
                        testID="teams-bulk-skills-error"
                        style={{
                          color: dangerText,
                          fontSize: smallFont,
                          lineHeight: smallFont * 1.35,
                          flexShrink: 1,
                        }}
                      >
                        {t("teamWorkbench.skillsLoadError", {
                          error:
                            workbenchErrorText(skillsQuery.error) ||
                            t("teamWorkbench.unknownError"),
                        })}
                      </Text>
                    ) : discoveredSkills.length === 0 ? (
                      <Text
                        testID="teams-bulk-skills-none"
                        style={{
                          color: mutedText,
                          fontSize: smallFont,
                          lineHeight: smallFont * 1.35,
                          flexShrink: 1,
                        }}
                      >
                        {t("teamWorkbench.skillsNoAvailable")}
                      </Text>
                    ) : (
                      <View
                        testID="teams-bulk-skills-list"
                        style={chipRowStyle}
                      >
                        {discoveredSkills.map((skill) => {
                          const selected = selectedBulkSkillIds.includes(
                            skill.id,
                          );
                          const scopeLabel = scopeLabelFor(skill.scope);
                          const skillForeground = resolveReadableTextOnSurface(
                            selected
                              ? theme.colors.accent
                              : theme.colors.foreground,
                            selected
                              ? theme.colors.surface1
                              : theme.colors.surface0,
                            { fallback: theme.colors.foreground },
                          );
                          return (
                            <Pressable
                              key={skill.id}
                              testID={`teams-bulk-skill-${skill.id}`}
                              accessibilityRole="checkbox"
                              accessibilityLabel={t(
                                "teamWorkbench.skillsToggleA11y",
                                { name: skill.name, id: skill.id },
                              )}
                              accessibilityState={{ checked: selected }}
                              onPress={() => toggleBulkSkill(skill.id)}
                              style={{
                                minHeight: compact ? 44 : 36,
                                maxWidth: "100%",
                                minWidth: 0,
                                flexShrink: 1,
                                gap: 3,
                                paddingHorizontal: 10,
                                paddingVertical: 6,
                                borderRadius: 10,
                                borderWidth: 1,
                                borderColor: selected
                                  ? theme.colors.accent
                                  : theme.colors.border,
                                backgroundColor: selected
                                  ? theme.colors.surface1
                                  : theme.colors.surface0,
                              }}
                            >
                              <View
                                style={{
                                  flexDirection: "row",
                                  flexWrap: "wrap",
                                  alignItems: "center",
                                  gap: 5,
                                  minWidth: 0,
                                }}
                              >
                                <Text
                                  style={{
                                    color: skillForeground,
                                    fontSize: smallFont,
                                    fontWeight: "700",
                                    flexShrink: 1,
                                  }}
                                >
                                  {`${selected ? "✓ " : ""}${skill.name}`}
                                </Text>
                                {skill.name !== skill.id ? (
                                  <Text
                                    style={{
                                      color: mutedText,
                                      fontSize: smallFont,
                                      flexShrink: 1,
                                    }}
                                  >
                                    {`(${skill.id})`}
                                  </Text>
                                ) : null}
                                <View
                                  style={{
                                    paddingHorizontal: 6,
                                    paddingVertical: 1,
                                    borderRadius: 999,
                                    borderWidth: 1,
                                    borderColor: theme.colors.border,
                                    backgroundColor: theme.colors.surface2,
                                  }}
                                >
                                  <Text
                                    style={{
                                      color: mutedText,
                                      fontSize: smallFont,
                                      fontWeight: "600",
                                    }}
                                  >
                                    {scopeLabel}
                                  </Text>
                                </View>
                              </View>
                            </Pressable>
                          );
                        })}
                      </View>
                    )}

                    <View
                      style={{
                        flexDirection: "row",
                        flexWrap: "wrap",
                        alignItems: "center",
                        gap: 8,
                        minWidth: 0,
                      }}
                    >
                      <ActionButton
                        theme={theme}
                        layout={layout}
                        testID="teams-bulk-skills-apply"
                        label={t("teamWorkbench.bulkSkillsApply")}
                        disabled={
                          selectedBulkSkillIds.length === 0 ||
                          currentTeam.roles.length === 0
                        }
                        onPress={applyBulkSkills}
                        variant="primary"
                      />
                      {bulkSkillFeedback ? (
                        <Text
                          testID="teams-bulk-skills-feedback"
                          style={{
                            color: mutedText,
                            fontSize: smallFont,
                            lineHeight: smallFont * 1.35,
                            flexShrink: 1,
                          }}
                        >
                          {bulkSkillFeedback}
                        </Text>
                      ) : null}
                    </View>
                  </View>
                </View>
                <View
                  testID="teams-captain-skills-section"
                  accessibilityLabel={t("teamWorkbench.captainSkillsTitle")}
                  style={{
                    gap: 8,
                    minWidth: 0,
                    padding: compact ? 8 : 10,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface2,
                  }}
                >
                  <Text style={fieldLabelStyle}>
                    {t("teamWorkbench.captainSkillsTitle")}
                  </Text>
                  <Text
                    testID="teams-captain-skills-hint"
                    style={{
                      color: mutedText,
                      fontSize: smallFont,
                      lineHeight: smallFont * 1.35,
                      flexShrink: 1,
                      minWidth: 0,
                    }}
                  >
                    {t("teamWorkbench.captainSkillsHint")}
                  </Text>
                  {!resolveSkillMaskEnabled(currentTeam.skillMaskEnabled) ? (
                    <Text
                      testID="teams-captain-skills-unmasked-note"
                      style={{
                        color: mutedText,
                        fontSize: smallFont,
                        lineHeight: smallFont * 1.35,
                        flexShrink: 1,
                        minWidth: 0,
                      }}
                    >
                      {t("teamWorkbench.skillMaskDisabledNotice")}
                    </Text>
                  ) : null}
                  {skillsQuery.isPending ? (
                    <Text
                      testID="teams-captain-skills-loading"
                      style={{
                        color: mutedText,
                        fontSize: smallFont,
                        lineHeight: smallFont * 1.35,
                      }}
                    >
                      {t("teamWorkbench.skillsLoading")}
                    </Text>
                  ) : skillsQuery.isError ? (
                    <Text
                      testID="teams-captain-skills-error"
                      style={{
                        color: dangerText,
                        fontSize: smallFont,
                        lineHeight: smallFont * 1.35,
                        flexShrink: 1,
                      }}
                    >
                      {t("teamWorkbench.skillsLoadError", {
                        error:
                          workbenchErrorText(skillsQuery.error) ||
                          t("teamWorkbench.unknownError"),
                      })}
                    </Text>
                  ) : (
                    <>
                      {discoveredSkills.length === 0 ? (
                        <Text
                          testID="teams-captain-skills-none"
                          style={{
                            color: mutedText,
                            fontSize: smallFont,
                            lineHeight: smallFont * 1.35,
                            flexShrink: 1,
                          }}
                        >
                          {t("teamWorkbench.skillsNoAvailable")}
                        </Text>
                      ) : null}
                      {WORKBENCH_MODES.map((mode) => {
                        const modeLabel = t(CAPTAIN_SKILL_MODE_KEYS[mode]);
                        const modeSkills = resolveCaptainSkillsForMode(
                          currentTeam.captainSkills,
                          mode,
                        );
                        const wildcardActive =
                          isWildcardSkillList(modeSkills);
                        const missingCaptainIds = modeSkills.filter(
                          (skillId) =>
                            skillId !== SKILL_WILDCARD &&
                            !discoveredSkillIds.has(skillId),
                        );
                        const wildcardForeground =
                          resolveReadableTextOnSurface(
                            wildcardActive
                              ? theme.colors.accent
                              : theme.colors.foreground,
                            wildcardActive
                              ? theme.colors.surface2
                              : theme.colors.surface0,
                            { fallback: theme.colors.foreground },
                          );
                        return (
                          <View
                            key={mode}
                            testID={`teams-captain-skills-row-${mode}`}
                            style={{ gap: 4, minWidth: 0 }}
                          >
                            <Text
                              style={{
                                color: theme.colors.foreground,
                                fontSize: smallFont,
                                fontWeight: "600",
                                flexShrink: 1,
                              }}
                            >
                              {modeLabel}
                            </Text>
                            <View style={chipRowStyle}>
                              <Pressable
                                testID={`teams-captain-skill-wildcard-${mode}`}
                                accessibilityRole="checkbox"
                                accessibilityLabel={t(
                                  "teamWorkbench.captainSkillsWildcardA11y",
                                  { mode: modeLabel },
                                )}
                                accessibilityState={{
                                  checked: wildcardActive,
                                }}
                                onPress={() => toggleCaptainWildcard(mode)}
                                style={({ pressed }) => ({
                                  minHeight: compact ? 44 : 36,
                                  maxWidth: "100%",
                                  minWidth: 0,
                                  flexShrink: 1,
                                  flexDirection: "row",
                                  alignItems: "center",
                                  gap: 4,
                                  paddingHorizontal: 9,
                                  paddingVertical: 5,
                                  borderRadius: 999,
                                  borderWidth: 1,
                                  borderColor: wildcardActive
                                    ? theme.colors.accent
                                    : theme.colors.border,
                                  backgroundColor: wildcardActive
                                    ? theme.colors.surface1
                                    : theme.colors.surface0,
                                  opacity: pressed ? 0.8 : 1,
                                })}
                              >
                                <Text
                                  style={{
                                    color: wildcardForeground,
                                    fontSize: smallFont,
                                    fontWeight: wildcardActive
                                      ? "700"
                                      : "500",
                                    flexShrink: 1,
                                  }}
                                >
                                  {`${wildcardActive ? "✓ " : ""}${t("teamWorkbench.skillsWildcardLabel")}`}
                                </Text>
                              </Pressable>
                              {discoveredSkills.map((skill) => {
                                const checked =
                                  wildcardActive ||
                                  modeSkills.includes(skill.id);
                                const pillForeground =
                                  resolveReadableTextOnSurface(
                                    checked
                                      ? theme.colors.accent
                                      : theme.colors.foreground,
                                    checked
                                      ? theme.colors.surface2
                                      : theme.colors.surface0,
                                    { fallback: theme.colors.foreground },
                                  );
                                return (
                                  <Pressable
                                    key={skill.id}
                                    testID={`teams-captain-skill-${mode}-${skill.id}`}
                                    accessibilityRole="checkbox"
                                    accessibilityLabel={t(
                                      "teamWorkbench.captainSkillsToggleA11y",
                                      { mode: modeLabel, name: skill.name },
                                    )}
                                    accessibilityState={{
                                      checked,
                                      disabled: wildcardActive,
                                    }}
                                    disabled={wildcardActive}
                                    onPress={() =>
                                      toggleCaptainSkill(mode, skill.id)
                                    }
                                    style={({ pressed }) => ({
                                      minHeight: compact ? 44 : 36,
                                      maxWidth: "100%",
                                      minWidth: 0,
                                      flexShrink: 1,
                                      flexDirection: "row",
                                      alignItems: "center",
                                      gap: 4,
                                      paddingHorizontal: 8,
                                      paddingVertical: 4,
                                      borderRadius: 999,
                                      borderWidth: 1,
                                      borderColor: checked
                                        ? theme.colors.accent
                                        : theme.colors.border,
                                      backgroundColor: checked
                                        ? theme.colors.surface2
                                        : theme.colors.surface0,
                                      opacity: pressed ? 0.8 : 1,
                                    })}
                                  >
                                    <Text
                                      style={{
                                        color: pillForeground,
                                        fontSize: smallFont,
                                        fontWeight: checked ? "700" : "500",
                                        flexShrink: 1,
                                      }}
                                    >
                                      {`${checked ? "✓ " : ""}${skill.name}`}
                                    </Text>
                                    <Text
                                      testID={`teams-captain-skill-scope-${mode}-${skill.id}`}
                                      style={{
                                        color: mutedText,
                                        fontSize: smallFont,
                                        fontWeight: "600",
                                      }}
                                    >
                                      {scopeLabelFor(skill.scope)}
                                    </Text>
                                  </Pressable>
                                );
                              })}
                            </View>
                            {missingCaptainIds.length > 0 ? (
                              <View
                                testID={`teams-captain-skills-missing-${mode}`}
                                style={{ gap: 4, minWidth: 0 }}
                              >
                                <Text
                                  style={{
                                    color: warningText,
                                    fontSize: smallFont,
                                    lineHeight: smallFont * 1.35,
                                    flexShrink: 1,
                                  }}
                                >
                                  {t("teamWorkbench.captainSkillsMissingHint", {
                                    mode: modeLabel,
                                  })}
                                </Text>
                                <View style={chipRowStyle}>
                                  {missingCaptainIds.map((skillId) => (
                                    <Pressable
                                      key={skillId}
                                      testID={`teams-captain-skill-missing-${mode}-${skillId}`}
                                      accessibilityRole="button"
                                      accessibilityLabel={t(
                                        "teamWorkbench.captainSkillsMissingA11y",
                                        { mode: modeLabel, id: skillId },
                                      )}
                                      onPress={() =>
                                        toggleCaptainSkill(mode, skillId)
                                      }
                                      style={{
                                        minHeight: compact ? 44 : 36,
                                        maxWidth: "100%",
                                        minWidth: 0,
                                        flexShrink: 1,
                                        paddingHorizontal: 9,
                                        paddingVertical: 4,
                                        borderRadius: 999,
                                        borderWidth: 1,
                                        borderColor: theme.colors.statusWarning,
                                        backgroundColor: theme.colors.surface1,
                                      }}
                                    >
                                      <Text
                                        style={{
                                          color: warningText,
                                          fontSize: smallFont,
                                          fontWeight: "700",
                                          flexShrink: 1,
                                        }}
                                      >
                                        {`⚠ ${skillId} · ×`}
                                      </Text>
                                    </Pressable>
                                  ))}
                                </View>
                              </View>
                            ) : null}
                          </View>
                        );
                      })}
                    </>
                  )}
                </View>
                <View
                  testID="teams-review-policy-section"
                style={{
                  gap: 6,
                  padding: 12,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface2,
                }}
              >
                <Text
                  style={{
                    color: theme.colors.foreground,
                    fontSize: smallFont,
                    fontWeight: "600",
                  }}
                >
                  {t("reviewPolicy.sectionTitle")}
                </Text>
                <Text
                  style={{
                    color: mutedText,
                    fontSize: smallFont,
                    lineHeight: smallFont * 1.35,
                    flexShrink: 1,
                    minWidth: 0,
                  }}
                >
                  {t("reviewPolicy.sectionHint")}
                </Text>
                <ReviewPolicyEditor
                  theme={theme}
                  layout={layout}
                  roles={currentTeam.roles}
                  value={resolveEffectiveReviewPolicy(
                    currentTeam.reviewPolicy,
                    currentTeam.roles,
                  )}
                  modeScope="all"
                  testIDPrefix="teams-review-policy"
                  onChange={(next: ReviewPolicy) =>
                    updateCurrentTeam({ reviewPolicy: next })
                  }
                />
                </View>
              </View>
            ) : null}
            {activeDetailView === "role" ? (
              selectedRole === null ? (
              <Text
                testID="teams-editor-hint"
                style={{
                  color: mutedText,
                  fontSize: smallFont,
                  lineHeight: smallFont * 1.4,
                }}
              >
                {currentTeam !== null && currentTeam.roles.length === 0
                  ? t("teamWorkbench.noRoles")
                  : t("teamWorkbench.selectRole")}
              </Text>
              ) : (
              <View
                testID="teams-role-editor"
                style={{ gap: compact ? 10 : 12, minWidth: 0 }}
              >
                <Text
                  style={{
                    color: theme.colors.foreground,
                    fontSize: largeFont,
                    fontWeight: "700",
                    flexShrink: 1,
                  }}
                >
                  {t("teamWorkbench.roleEditorHeading")}
                </Text>

                <View style={fieldBlockStyle}>
                  <Text style={fieldLabelStyle}>
                    {t("teamWorkbench.roleIdLabel")}
                  </Text>
                  <TextInput
                    testID="teams-role-id-input"
                    accessibilityLabel={t("teamWorkbench.roleIdLabel")}
                    value={selectedRole.id}
                    onChangeText={(value) => updateRole({ id: value })}
                    placeholder={t("teamWorkbench.roleIdPlaceholder")}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={inputStyle}
                  />
                  {renderFieldErrors("id")}
                </View>

                <View
                  testID="teams-role-binding-section"
                  style={fieldBlockStyle}
                >
                  <Text style={fieldLabelStyle}>
                    {t("teamWorkbench.roleBindingLabel")}
                  </Text>
                  <View style={chipRowStyle}>
                    <TierChip
                      theme={theme}
                      layout={layout}
                      testID="teams-role-binding-profile"
                      label={t("teamWorkbench.bindingProfile")}
                      selected={isProfileRole}
                      onPress={switchRoleToProfile}
                      style={chipStyle}
                    />
                    <TierChip
                      theme={theme}
                      layout={layout}
                      testID="teams-role-binding-direct"
                      label={t("teamWorkbench.bindingDirect")}
                      selected={!isProfileRole}
                      onPress={switchRoleToDirect}
                      style={chipStyle}
                    />
                  </View>
                </View>

                <View style={fieldBlockStyle}>
                  <Text style={fieldLabelStyle}>
                    {t("teamWorkbench.hostSelectLabel")}
                  </Text>
                  <View style={chipRowStyle}>
                    {hostOptions.map((host) => (
                      <TierChip
                        key={host.id}
                        theme={theme}
                        layout={layout}
                        testID={`teams-host-choice-${host.id}`}
                        label={host.label}
                        selected={effectiveHost === host.id}
                        onPress={() => selectHost(host.id)}
                        style={chipStyle}
                      />
                    ))}
                  </View>
                  {renderFieldErrors("host")}
                </View>

                {isProfileRole ? (
                  <View
                    testID="teams-role-profile-section"
                    style={fieldBlockStyle}
                  >
                    <Text style={fieldLabelStyle}>
                      {t("teamWorkbench.profileSelectLabel")}
                    </Text>
                    {profileOptions.length > 0 ? (
                      <View style={chipRowStyle}>
                        {profileOptions.map((profile) => (
                          <TierChip
                            key={`${effectiveProfileHost(profile)}:${profile.id}`}
                            theme={theme}
                            layout={layout}
                            testID={`teams-role-profile-choice-${profile.id}`}
                            label={profile.name || profile.id}
                            selected={selectedRole.profileId === profile.id}
                            onPress={() =>
                              updateRole({ profileId: profile.id })
                            }
                            style={chipStyle}
                          />
                        ))}
                      </View>
                    ) : (
                      <Text
                        testID="teams-role-profile-empty"
                        style={{
                          color: mutedText,
                          fontSize: smallFont,
                          lineHeight: smallFont * 1.35,
                          flexShrink: 1,
                        }}
                      >
                        {t("teamWorkbench.noProfilesAvailable")}
                      </Text>
                    )}
                    {renderFieldErrors("profile")}
                    {selectedProfile ? (
                      <View
                        testID="teams-role-profile-inherited"
                        style={{
                          gap: 2,
                          minWidth: 0,
                          padding: compact ? 8 : 10,
                          borderRadius: 8,
                          borderWidth: 1,
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface2,
                        }}
                      >
                        <Text
                          style={{
                            color: theme.colors.foreground,
                            fontSize: smallFont,
                            fontWeight: "700",
                            flexShrink: 1,
                          }}
                        >
                          {t("teamWorkbench.profileInheritedFrom", {
                            profile: selectedProfile.name || selectedProfile.id,
                          })}
                        </Text>
                        <Text
                          testID="teams-role-profile-inherited-model"
                          style={{
                            color: mutedText,
                            fontSize: smallFont,
                            lineHeight: smallFont * 1.35,
                            flexShrink: 1,
                          }}
                        >
                          {profileInheritedText(selectedProfile)}
                        </Text>
                        <Text
                          testID="teams-role-profile-inherited-hint"
                          style={{
                            color: mutedText,
                            fontSize: smallFont,
                            lineHeight: smallFont * 1.35,
                            flexShrink: 1,
                          }}
                        >
                          {t("teamWorkbench.profileInheritedHint")}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                ) : null}

                {!isProfileRole ? (
                  <>
                <View style={fieldBlockStyle}>
                  <Text style={fieldLabelStyle}>
                    {t("teamWorkbench.providerSelectLabel")}
                  </Text>
                  <View style={chipRowStyle}>
                    {providerOptions.map((provider) => (
                      <TierChip
                        key={provider.provider}
                        theme={theme}
                        layout={layout}
                        testID={`teams-provider-choice-${provider.provider}`}
                        label={provider.provider}
                        selected={selectedRole.provider === provider.provider}
                        onPress={() =>
                          updateRole({ provider: provider.provider })
                        }
                        style={chipStyle}
                      />
                    ))}
                  </View>
                  {renderFieldErrors("provider")}
                </View>

                <View style={fieldBlockStyle}>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <Text style={fieldLabelStyle}>
                      {t("teamWorkbench.modelLabel")}
                    </Text>
                    <Pressable
                      testID="teams-custom-model-toggle"
                      accessibilityRole="switch"
                      accessibilityLabel={
                        customModelOpen
                          ? t("teamWorkbench.customModelCloseAction")
                          : t("teamWorkbench.customModelOpenAction")
                      }
                      accessibilityState={{ checked: customModelOpen }}
                      onPress={() =>
                        setCustomModelOpen((previous) => !previous)
                      }
                      style={{
                        minHeight: compact ? 36 : 26,
                        paddingHorizontal: 6,
                        paddingVertical: 2,
                        borderRadius: 6,
                        backgroundColor: "transparent",
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <Text
                        style={{
                          color: resolveReadableTextOnSurface(
                            theme.colors.accent,
                            theme.colors.surface1,
                          ),
                          fontSize: smallFont,
                          fontWeight: "600",
                        }}
                      >
                        {customModelOpen
                          ? t("teamWorkbench.customModelCloseAction")
                          : t("teamWorkbench.customModelOpenAction")}
                      </Text>
                    </Pressable>
                  </View>
                  {!customModelOpen && availableModels.length > 0 ? (
                    <View style={chipRowStyle}>
                      {availableModels.map((model) => (
                        <TierChip
                          key={model.id}
                          theme={theme}
                          layout={layout}
                          testID={`teams-model-choice-${model.id}`}
                          label={model.label}
                          selected={selectedRole.model === model.id}
                          onPress={() => updateRole({ model: model.id })}
                          style={chipStyle}
                        />
                      ))}
                    </View>
                  ) : null}
                  {customModelOpen ? (
                    <TextInput
                      testID="teams-custom-model-input"
                      accessibilityLabel={t(
                        "teamWorkbench.customModelToggle",
                      )}
                      value={selectedRole.model}
                      onChangeText={(value) =>
                        updateRole({ model: value })
                      }
                      placeholder={t(
                        "teamWorkbench.customModelPlaceholder",
                      )}
                      autoCapitalize="none"
                      autoCorrect={false}
                      style={inputStyle}
                    />
                  ) : null}
                  {renderFieldErrors("model")}
                </View>

                <View style={fieldBlockStyle}>
                  <Text style={fieldLabelStyle}>
                    {t("teamWorkbench.thinkingLabel")}
                  </Text>
                  <View style={chipRowStyle}>
                    {thinkingChoices.map((choice) => {
                      const value =
                        choice === "none"
                          ? undefined
                          : (choice as WorkbenchThinking);
                      const selected =
                        choice === "none"
                          ? selectedRole.thinking === undefined
                          : selectedRole.thinking === value;
                      return (
                        <TierChip
                          key={choice}
                          theme={theme}
                          layout={layout}
                          testID={`teams-thinking-choice-${choice}`}
                          label={
                            choice === "none"
                              ? t("teamWorkbench.thinkingDefault")
                              : choice
                          }
                          selected={selected}
                          onPress={() => updateRole({ thinking: value })}
                          style={chipStyle}
                        />
                      );
                    })}
                  </View>
                  {selectedRole.thinking === "xhigh" ? (
                    <Text
                      testID="teams-thinking-xhigh-hint"
                      style={{
                        color: mutedText,
                        fontSize: smallFont,
                        lineHeight: smallFont * 1.35,
                      }}
                    >
                      {t("teamWorkbench.thinkingXHighHint")}
                    </Text>
                  ) : null}
                </View>
                  </>
                ) : null}

                <View
                  testID="teams-role-compact-attrs"
                  style={{
                    flexDirection: "row",
                    flexWrap: "wrap",
                    alignItems: "flex-end",
                    gap: compact ? 10 : 16,
                  }}
                >
                  <View style={{ gap: 4, flexShrink: 1, minWidth: 0 }}>
                    <Text style={fieldLabelStyle}>
                      {t("teamWorkbench.permissionsLabel")}
                    </Text>
                    <View
                      style={{
                        flexDirection: "row",
                        flexWrap: "wrap",
                        alignItems: "center",
                        gap: 6,
                      }}
                    >
                      <TierChip
                        theme={theme}
                        layout={layout}
                        testID="teams-role-permission-read-only"
                        label={t("teamWorkbench.permissionReadOnly")}
                        selected={selectedRole.permissions === "read-only"}
                        onPress={() =>
                          updateRole({ permissions: "read-only" })
                        }
                        style={chipStyle}
                      />
                      <TierChip
                        theme={theme}
                        layout={layout}
                        testID="teams-role-permission-write"
                        label={t("teamWorkbench.permissionWrite")}
                        selected={selectedRole.permissions === "write"}
                        onPress={() => updateRole({ permissions: "write" })}
                        style={chipStyle}
                      />
                      <Pressable
                        testID="teams-role-allow-bash"
                        accessibilityRole="switch"
                        accessibilityLabel={t("teamWorkbench.allowBashLabel")}
                        accessibilityState={{
                          checked: selectedRole.allowBash === true,
                        }}
                        onPress={() =>
                          updateRole({
                            allowBash: selectedRole.allowBash !== true,
                          })
                        }
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 5,
                          minHeight: compact ? 44 : 34,
                          paddingHorizontal: compact ? 10 : 12,
                          paddingVertical: 4,
                          borderRadius: 999,
                          borderWidth: 1,
                          borderColor:
                            selectedRole.allowBash === true
                              ? theme.colors.accent
                              : theme.colors.border,
                          backgroundColor:
                            selectedRole.allowBash === true
                              ? theme.colors.surface2
                              : theme.colors.surface0,
                        }}
                      >
                        <Text
                          style={{
                            color:
                              selectedRole.allowBash === true
                                ? resolveReadableTextOnSurface(
                                    theme.colors.accent,
                                    theme.colors.surface2,
                                  )
                                : resolveReadableTextOnSurface(
                                    theme.colors.foregroundMuted,
                                    theme.colors.surface0,
                                    { fallback: theme.colors.foreground },
                                  ),
                            fontSize: smallFont,
                            fontWeight: "600",
                          }}
                        >
                          {selectedRole.allowBash === true
                            ? `✓ ${t("teamWorkbench.allowBashLabel")}`
                            : t("teamWorkbench.allowBashLabel")}
                        </Text>
                      </Pressable>
                    </View>
                  </View>

                  <View style={{ gap: 4 }}>
                    <Text style={fieldLabelStyle}>
                      {t("teamWorkbench.maxConcurrencyLabel")}
                    </Text>
                    <View
                      testID="teams-max-concurrency-stepper"
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        width: 96,
                        minHeight: compact ? 44 : 34,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface0,
                        overflow: "hidden",
                      }}
                    >
                      <Pressable
                        testID="teams-max-concurrency-dec"
                        accessibilityRole="button"
                        accessibilityLabel={t("teamWorkbench.maxConcurrencyDecrease")}
                        accessibilityState={{
                          disabled: selectedRole.maxConcurrency <= 1,
                        }}
                        disabled={selectedRole.maxConcurrency <= 1}
                        onPress={() => {
                          if (selectedRole.maxConcurrency > 1) {
                            updateRole({
                              maxConcurrency: selectedRole.maxConcurrency - 1,
                            });
                          }
                        }}
                        style={{
                          width: 28,
                          minHeight: compact ? 42 : 32,
                          alignItems: "center",
                          justifyContent: "center",
                          opacity: selectedRole.maxConcurrency <= 1 ? 0.4 : 1,
                        }}
                      >
                        <Text
                          style={{
                            color: theme.colors.foreground,
                            fontSize: baseFont,
                            fontWeight: "600",
                          }}
                        >
                          −
                        </Text>
                      </Pressable>
                      <DraftNumericInput
                        theme={theme}
                        layout={layout}
                        label={t("teamWorkbench.maxConcurrencyLabel")}
                        inputTestID="teams-max-concurrency"
                        value={selectedRole.maxConcurrency}
                        onChange={(next) => {
                          if (next !== undefined) {
                            updateRole({ maxConcurrency: next });
                          }
                        }}
                        min={1}
                        integer
                        allowEmpty={false}
                        hideLabel
                        borderless
                        inputWidth={38}
                      />
                      <Pressable
                        testID="teams-max-concurrency-inc"
                        accessibilityRole="button"
                        accessibilityLabel={t("teamWorkbench.maxConcurrencyIncrease")}
                        onPress={() =>
                          updateRole({
                            maxConcurrency: selectedRole.maxConcurrency + 1,
                          })
                        }
                        style={{
                          width: 28,
                          minHeight: compact ? 42 : 32,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <Text
                          style={{
                            color: theme.colors.foreground,
                            fontSize: baseFont,
                            fontWeight: "600",
                          }}
                        >
                          +
                        </Text>
                      </Pressable>
                    </View>
                    {renderFieldErrors("maxConcurrency")}
                  </View>
                </View>

                <View style={fieldBlockStyle}>
                  <Text style={fieldLabelStyle}>
                    {t("teamWorkbench.enabledModesLabel")}
                  </Text>
                  <View style={chipRowStyle}>
                    {WORKBENCH_MODES.map((mode) => (
                      <TierChip
                        key={mode}
                        theme={theme}
                        layout={layout}
                        testID={`teams-role-modes-${mode}`}
                        label={t(MODE_LABEL_KEYS[mode])}
                        selected={selectedRole.enabledInModes.includes(
                          mode,
                        )}
                        onPress={() => toggleMode(mode)}
                        style={chipStyle}
                      />
                    ))}
                  </View>
                </View>

                <View style={fieldBlockStyle}>
                  <Text style={fieldLabelStyle}>
                    {t("teamWorkbench.whenToUseLabel")}
                  </Text>
                  <TextInput
                    testID="teams-role-when-to-use"
                    accessibilityLabel={t("teamWorkbench.whenToUseLabel")}
                    value={selectedRole.whenToUse}
                    onChangeText={(value) =>
                      updateRole({ whenToUse: value })
                    }
                    placeholder={t("teamWorkbench.whenToUsePlaceholder")}
                    multiline
                    onContentSizeChange={handleWhenToUseContentSizeChange}
                    style={{
                      ...inputStyle,
                      height: clampMultilineHeight(
                        whenToUseHeight,
                        whenToUseMinHeight,
                        whenToUseMaxHeight,
                      ),
                      minHeight: whenToUseMinHeight,
                      maxHeight: whenToUseMaxHeight,
                      textAlignVertical: "top",
                    }}
                  />
                </View>

                <View style={fieldBlockStyle}>
                  <View
                    style={{
                      flexDirection: "row",
                      flexWrap: "wrap",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      minWidth: 0,
                    }}
                  >
                    <Text style={fieldLabelStyle}>
                      {t("teamWorkbench.rolePromptLabel")}
                    </Text>
                    {selectedDefaultRolePrompt !== undefined &&
                    (selectedRole.rolePrompt ?? "") !==
                      selectedDefaultRolePrompt ? (
                      <Pressable
                        testID="teams-role-prompt-reset-btn"
                        accessibilityRole="button"
                        accessibilityLabel={t(
                          "teamWorkbench.rolePromptResetA11y",
                        )}
                        onPress={() =>
                          updateRole({
                            rolePrompt: selectedDefaultRolePrompt ?? "",
                          })
                        }
                        style={({ pressed }) => ({
                          minHeight: compact ? 44 : 32,
                          paddingHorizontal: 9,
                          paddingVertical: 4,
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface1,
                          justifyContent: "center",
                          opacity: pressed ? 0.8 : 1,
                        })}
                      >
                        <Text
                          style={{
                            color: accentText,
                            fontSize: smallFont,
                            fontWeight: "600",
                            flexShrink: 1,
                          }}
                        >
                          {t("teamWorkbench.rolePromptResetBtn")}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                  {isProfileRole ? (
                    <Text
                      testID="teams-role-prompt-profile-note"
                      style={{
                        color: mutedText,
                        fontSize: smallFont,
                        lineHeight: smallFont * 1.35,
                        flexShrink: 1,
                        padding: compact ? 8 : 10,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface2,
                      }}
                    >
                      {t("teamWorkbench.rolePromptProfileNote")}
                    </Text>
                  ) : (
                    <>
                      <TextInput
                        testID="teams-role-prompt"
                        accessibilityLabel={t("teamWorkbench.rolePromptLabel")}
                        value={selectedRole.rolePrompt ?? ""}
                        onChangeText={(value) =>
                          updateRole({ rolePrompt: value })
                        }
                        placeholder={t("teamWorkbench.rolePromptPlaceholder")}
                        multiline
                        onContentSizeChange={handleRolePromptContentSizeChange}
                        style={{
                          ...inputStyle,
                          height: clampMultilineHeight(
                            rolePromptHeight,
                            rolePromptMinHeight,
                            rolePromptMaxHeight,
                          ),
                          minHeight: rolePromptMinHeight,
                          maxHeight: rolePromptMaxHeight,
                          textAlignVertical: "top",
                        }}
                      />
                      <Text
                        testID="teams-role-prompt-hint"
                        style={{
                          color: mutedText,
                          fontSize: smallFont,
                          lineHeight: smallFont * 1.35,
                          flexShrink: 1,
                        }}
                      >
                        {t("teamWorkbench.rolePromptHint")}
                      </Text>
                    </>
                  )}
                </View>

                <View
                  testID="teams-role-skills-section"
                  accessibilityLabel={t("teamWorkbench.skillsA11y")}
                  style={fieldBlockStyle}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      flexWrap: "wrap",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      minWidth: 0,
                    }}
                  >
                    <Text style={fieldLabelStyle}>
                      {t("teamWorkbench.skillsLabel")}
                    </Text>
                    <Text
                      testID="teams-role-skills-count"
                      style={{
                        color: mutedText,
                        fontSize: smallFont,
                        lineHeight: smallFont * 1.35,
                      }}
                    >
                      {t("teamWorkbench.skillsSelectedCount", {
                        count: roleHasWildcardSkills
                          ? discoveredSkills.length
                          : selectedSkillIds.length,
                      })}
                    </Text>
                  </View>

                  {currentTeam !== null &&
                  !resolveSkillMaskEnabled(currentTeam.skillMaskEnabled) ? (
                    <Text
                      testID="teams-role-skills-unmasked-note"
                      style={{
                        color: mutedText,
                        fontSize: smallFont,
                        lineHeight: smallFont * 1.35,
                        flexShrink: 1,
                        minWidth: 0,
                      }}
                    >
                      {t("teamWorkbench.skillMaskDisabledNotice")}
                    </Text>
                  ) : null}

                  {selectedSkillIds.length === 0 && !roleHasWildcardSkills ? (
                    <Text
                      testID="teams-role-skills-empty"
                      style={{
                        color: mutedText,
                        fontSize: smallFont,
                        lineHeight: smallFont * 1.35,
                        flexShrink: 1,
                      }}
                    >
                      {t("teamWorkbench.skillsEmptyHint")}
                    </Text>
                  ) : null}

                  {skillsQuery.isPending ? (
                    <Text
                      testID="teams-role-skills-loading"
                      style={{
                        color: mutedText,
                        fontSize: smallFont,
                        lineHeight: smallFont * 1.35,
                      }}
                    >
                      {t("teamWorkbench.skillsLoading")}
                    </Text>
                  ) : skillsQuery.isError ? (
                    <Text
                      testID="teams-role-skills-error"
                      style={{
                        color: dangerText,
                        fontSize: smallFont,
                        lineHeight: smallFont * 1.35,
                        flexShrink: 1,
                      }}
                    >
                      {t("teamWorkbench.skillsLoadError", {
                        error:
                          workbenchErrorText(skillsQuery.error) ||
                          t("teamWorkbench.unknownError"),
                      })}
                    </Text>
                  ) : (
                    <>
                      <View
                        testID="teams-role-skills-list"
                        style={chipRowStyle}
                      >
                          <Pressable
                            testID="teams-role-skill-wildcard"
                            accessibilityRole="checkbox"
                            accessibilityLabel={t(
                              "teamWorkbench.skillsWildcardA11y",
                            )}
                            accessibilityState={{
                              checked: roleHasWildcardSkills,
                            }}
                            onPress={toggleRoleWildcard}
                            style={({ pressed }) => ({
                              minHeight: compact ? 44 : 36,
                              maxWidth: "100%",
                              minWidth: 0,
                              flexShrink: 1,
                              paddingHorizontal: 10,
                              paddingVertical: 5,
                              borderRadius: 999,
                              borderWidth: 1,
                              borderColor: roleHasWildcardSkills
                                ? theme.colors.accent
                                : theme.colors.border,
                              backgroundColor: roleHasWildcardSkills
                                ? theme.colors.surface2
                                : theme.colors.surface0,
                              justifyContent: "center",
                              opacity: pressed ? 0.8 : 1,
                            })}
                          >
                            <Text
                              style={{
                                color: resolveReadableTextOnSurface(
                                  roleHasWildcardSkills
                                    ? theme.colors.accent
                                    : theme.colors.foreground,
                                  roleHasWildcardSkills
                                    ? theme.colors.surface2
                                    : theme.colors.surface0,
                                  { fallback: theme.colors.foreground },
                                ),
                                fontSize: smallFont,
                                fontWeight: roleHasWildcardSkills
                                  ? "700"
                                  : "500",
                                flexShrink: 1,
                              }}
                            >
                              {`${roleHasWildcardSkills ? "✓ " : ""}${t("teamWorkbench.skillsWildcardLabel")}`}
                            </Text>
                          </Pressable>
                          {discoveredSkills.map((skill) => {
                            const selected =
                              roleHasWildcardSkills ||
                              selectedSkillIds.includes(skill.id);
                            const skillForeground = resolveReadableTextOnSurface(
                              selected
                                ? theme.colors.accent
                                : theme.colors.foreground,
                              selected
                                ? theme.colors.surface2
                                : theme.colors.surface0,
                              { fallback: theme.colors.foreground },
                            );
                            return (
                              <Pressable
                                key={skill.id}
                                testID={`teams-role-skill-${skill.id}`}
                                accessibilityRole="checkbox"
                                accessibilityLabel={t(
                                  "teamWorkbench.skillsToggleA11y",
                                  { name: skill.name, id: skill.id },
                                )}
                                accessibilityState={{
                                  checked: selected,
                                  disabled: roleHasWildcardSkills,
                                }}
                                disabled={roleHasWildcardSkills}
                                onPress={() => toggleRoleSkill(skill.id)}
                                style={{
                                  minHeight: compact ? 44 : 36,
                                  maxWidth: "100%",
                                  minWidth: 0,
                                  flexShrink: 1,
                                  flexDirection: "row",
                                  alignItems: "center",
                                  gap: 4,
                                  paddingHorizontal: 9,
                                  paddingVertical: 5,
                                  borderRadius: 999,
                                  borderWidth: 1,
                                  borderColor: selected
                                    ? theme.colors.accent
                                    : theme.colors.border,
                                  backgroundColor: selected
                                    ? theme.colors.surface2
                                    : theme.colors.surface0,
                                }}
                              >
                                <Text
                                  style={{
                                    color: skillForeground,
                                    fontSize: smallFont,
                                    fontWeight: selected ? "700" : "500",
                                    flexShrink: 1,
                                  }}
                                >
                                  {`${selected ? "✓ " : ""}${skill.name}`}
                                </Text>
                                <Text
                                  testID={`teams-role-skill-scope-${skill.id}`}
                                  style={{
                                    color: mutedText,
                                    fontSize: smallFont,
                                    fontWeight: "600",
                                  }}
                                >
                                  {scopeLabelFor(skill.scope)}
                                </Text>
                                {skill.files.length > 0 ? (
                                  <Text
                                    testID={`teams-role-skill-files-${skill.id}`}
                                    style={{
                                      color: mutedText,
                                      fontSize: smallFont,
                                    }}
                                  >
                                    {t("teamWorkbench.skillsFilesCount", {
                                      count: skill.files.length,
                                    })}
                                  </Text>
                                ) : null}
                              </Pressable>
                            );
                          })}
                        </View>
                      {discoveredSkills.length === 0 ? (
                        <Text
                          testID="teams-role-skills-none"
                          style={{
                            color: mutedText,
                            fontSize: smallFont,
                            lineHeight: smallFont * 1.35,
                            flexShrink: 1,
                          }}
                        >
                          {t("teamWorkbench.skillsNoAvailable")}
                        </Text>
                      ) : null}
                      {missingSkillIds.length > 0 ? (
                        <View
                          testID="teams-role-skills-missing"
                          style={{ gap: 4, minWidth: 0 }}
                        >
                          <Text
                            testID="teams-role-skills-missing-hint"
                            style={{
                              color: warningText,
                              fontSize: smallFont,
                              lineHeight: smallFont * 1.35,
                              flexShrink: 1,
                            }}
                          >
                            {t("teamWorkbench.skillsMissingHint")}
                          </Text>
                          <View style={chipRowStyle}>
                            {missingSkillIds.map((skillId) => (
                              <Pressable
                                key={skillId}
                                testID={`teams-role-skill-missing-${skillId}`}
                                accessibilityRole="button"
                                accessibilityLabel={t(
                                  "teamWorkbench.skillsMissingA11y",
                                  { id: skillId },
                                )}
                                onPress={() => toggleRoleSkill(skillId)}
                                style={{
                                  minHeight: compact ? 44 : 36,
                                  maxWidth: "100%",
                                  flexShrink: 1,
                                  flexDirection: "row",
                                  alignItems: "center",
                                  gap: 4,
                                  paddingHorizontal: 10,
                                  paddingVertical: 4,
                                  borderRadius: 999,
                                  borderWidth: 1,
                                  borderColor: theme.colors.statusWarning,
                                  backgroundColor: theme.colors.surface1,
                                }}
                              >
                                <Text
                                  style={{
                                    color: warningText,
                                    fontSize: smallFont,
                                    fontWeight: "700",
                                    flexShrink: 1,
                                  }}
                                >
                                  {`⚠ ${skillId} · ${t("teamWorkbench.skillsMissingBadge")} · ×`}
                                </Text>
                              </Pressable>
                            ))}
                          </View>
                        </View>
                      ) : null}
                    </>
                  )}
                </View>

                {currentTeam !== null && currentTeam.roles.length > 1 ? (
                  <ActionButton
                    theme={theme}
                    layout={layout}
                    testID="teams-role-delete-btn"
                    label={t("teamWorkbench.deleteRole")}
                    onPress={() =>
                      setConfirmState({
                        kind: "delete-role",
                        id: selectedRole.id,
                        roleIndex: selectedRoleIndex,
                      })
                    }
                    variant="danger"
                  />
                ) : null}
              </View>
              )
            ) : null}
          </ScrollView>
        </View>
      </View>

      {confirmState !== null ? (
        <ConfirmModal
          theme={theme}
          layout={layout}
          open
          title={confirmCopy.title}
          message={confirmCopy.message}
          confirmLabel={confirmCopy.confirmLabel}
          cancelLabel={t("teamWorkbench.cancel")}
          tone={confirmCopy.tone}
          onConfirm={handleConfirm}
          onCancel={() => setConfirmState(null)}
        />
      ) : null}

      {assistOpen ? (
        <Modal
          title={t("teamWorkbench.assistTitle")}
          icon={
            <Icon name="Users" size={16} color={theme.colors.foreground} />
          }
          open
          onOpenChange={(next) => {
            if (!next) closeAssist();
          }}
        >
        <Modal.Content
          contentContainerStyle={{
            gap: compact ? 10 : 12,
            padding: compact ? 12 : 16,
          }}
        >
          <View
            testID="teams-assist-card"
            style={{ gap: compact ? 10 : 12, minWidth: 0 }}
          >
            <Text
              style={{
                color: mutedText,
                fontSize: smallFont,
                lineHeight: smallFont * 1.4,
                flexShrink: 1,
              }}
            >
              {t("teamWorkbench.assistIntro")}
            </Text>
            <Text style={fieldLabelStyle}>
              {t("teamWorkbench.assistPromptLabel")}
            </Text>
            <TextInput
              testID="teams-assist-prompt-input"
              accessibilityLabel={t("teamWorkbench.assistPromptLabel")}
              value={assistPrompt}
              onChangeText={setAssistPrompt}
              placeholder={t("teamWorkbench.assistPromptPlaceholder")}
              multiline
              style={{
                ...inputStyle,
                minHeight: compact ? 84 : 72,
                textAlignVertical: "top",
              }}
            />
            <View
              testID="teams-assist-recipes"
              style={{ gap: 6, minWidth: 0 }}
            >
              <Text style={fieldLabelStyle}>
                {t("teamWorkbench.assistRecipesLabel")}
              </Text>
              <View style={chipRowStyle}>
                {(
                  [
                    ["cost_saver", "assistRecipeCostSaver"],
                    ["max_quality", "assistRecipeMaxQuality"],
                    ["fast_iteration", "assistRecipeFastIteration"],
                    ["enable_hetero_review", "assistRecipeEnableHeteroReview"],
                  ] as const
                ).map(([recipeId, labelKey]) => (
                  <ActionButton
                    key={recipeId}
                    theme={theme}
                    layout={layout}
                    testID={`teams-assist-recipe-${recipeId}`}
                    label={t(`teamWorkbench.${labelKey}`)}
                    onPress={() => {
                      void handleAssistRecipe(recipeId);
                    }}
                    variant="ghost"
                    disabled={assistBusy}
                  />
                ))}
              </View>
            </View>
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                gap: 8,
                minWidth: 0,
              }}
            >
              <ActionButton
                theme={theme}
                layout={layout}
                testID="teams-assist-send"
                label={
                  assistState.phase === "requesting"
                    ? t("teamWorkbench.assistSubmitting")
                    : assistState.phase === "polling"
                      ? t("teamWorkbench.assistPolling")
                      : t("teamWorkbench.assistSubmit")
                }
                onPress={handleAssistSubmit}
                variant="primary"
                disabled={assistBusy}
              />
              <ActionButton
                theme={theme}
                layout={layout}
                testID="teams-assist-close-btn"
                label={t("teamWorkbench.assistClose")}
                onPress={closeAssist}
                variant="ghost"
              />
            </View>
            {assistState.phase === "error" ? (
              <Text
                testID="teams-assist-error"
                style={{
                  color: dangerText,
                  fontSize: smallFont,
                  lineHeight: smallFont * 1.35,
                  flexShrink: 1,
                }}
              >
                {assistState.message}
              </Text>
            ) : null}
            {assistState.phase === "apply-error" ? (
              <Text
                testID="teams-assist-error"
                style={{
                  color: dangerText,
                  fontSize: smallFont,
                  lineHeight: smallFont * 1.35,
                  flexShrink: 1,
                }}
              >
                {assistState.message}
              </Text>
            ) : null}
            {assistState.phase === "applied" ? (
              <Text
                testID="teams-assist-applied"
                style={{
                  color: theme.colors.statusSuccess,
                  fontSize: smallFont,
                  fontWeight: "600",
                  lineHeight: smallFont * 1.35,
                  flexShrink: 1,
                }}
              >
                {t("teamWorkbench.assistApplied")}
              </Text>
            ) : null}
            {assistJob && assistState.phase !== "applied" ? (
              <View
                testID="teams-assist-validation-banner"
                style={{ gap: 4, minWidth: 0 }}
              >
                {assistJob.validation ? (
                  <Text
                    style={{
                      color: assistValidationOk(assistJob)
                        ? theme.colors.statusSuccess
                        : dangerText,
                      fontSize: smallFont,
                      fontWeight: "600",
                      lineHeight: smallFont * 1.35,
                      flexShrink: 1,
                    }}
                  >
                    {assistValidationOk(assistJob)
                      ? t("teamWorkbench.assistValidationOk")
                      : t("teamWorkbench.assistValidationFailed", {
                          errors:
                            assistJob.validation.errors.join("; ") ||
                            t("teamWorkbench.unknownError"),
                        })}
                  </Text>
                ) : null}
                {assistJob.validation &&
                assistJob.validation.warnings.length > 0 ? (
                  <Text
                    style={{
                      color: theme.colors.statusWarning,
                      fontSize: smallFont,
                      lineHeight: smallFont * 1.35,
                      flexShrink: 1,
                    }}
                  >
                    {t("teamWorkbench.assistWarnings", {
                      warnings:
                        assistJob.validation.warnings.join("; "),
                    })}
                  </Text>
                ) : null}
                {!hasAssistPatch(assistJob) ? (
                  <Text
                    style={{
                      color: mutedText,
                      fontSize: smallFont,
                      lineHeight: smallFont * 1.35,
                      flexShrink: 1,
                    }}
                  >
                    {t("teamWorkbench.assistNoPatch")}
                  </Text>
                ) : null}
              </View>
            ) : null}
            {assistJob &&
            assistState.phase !== "applied" &&
            assistJob.reply ? (
              <View style={{ gap: 4, minWidth: 0 }}>
                <Text style={fieldLabelStyle}>
                  {t("teamWorkbench.assistReplyHeading")}
                </Text>
                <Text
                  selectable
                  style={{
                    color: theme.colors.foreground,
                    fontSize: baseFont,
                    lineHeight: baseFont * 1.4,
                    flexShrink: 1,
                  }}
                >
                  {localizedAssistReply(locale, assistJob)}
                </Text>
              </View>
            ) : null}
            {assistJob && assistState.phase !== "applied" ? (
              <View style={{ gap: 4, minWidth: 0 }}>
                <Text style={fieldLabelStyle}>
                  {t("teamWorkbench.assistDiffHeading", {
                    count: assistJob.diff.length,
                  })}
                </Text>
                <View
                  testID="teams-assist-diff-list"
                  style={{ gap: 4, minWidth: 0 }}
                >
                  {assistJob.diff.length > 0 ? (
                    assistJob.diff.map((entry, index) => (
                      <Text
                        key={`${entry.summary}-${index}`}
                        testID={`teams-assist-diff-${index}`}
                        style={{
                          color: theme.colors.foreground,
                          fontSize: smallFont,
                          lineHeight: smallFont * 1.4,
                          flexShrink: 1,
                        }}
                      >
                        {localizedAssistDiff(locale, entry) || t("teamWorkbench.emptyValue")}
                      </Text>
                    ))
                  ) : (
                    <Text
                      style={{
                        color: mutedText,
                        fontSize: smallFont,
                      }}
                    >
                      {t("teamWorkbench.assistDiffEmpty")}
                    </Text>
                  )}
                </View>
                {assistValidationOk(assistJob) && hasAssistPatch(assistJob) ? (
                  <Text
                    style={{
                      color: mutedText,
                      fontSize: smallFont,
                      lineHeight: smallFont * 1.35,
                      flexShrink: 1,
                    }}
                  >
                    {t("teamWorkbench.assistRequiresApplyHint")}
                  </Text>
                ) : null}
                <ActionButton
                  theme={theme}
                  layout={layout}
                  testID="teams-assist-apply-btn"
                  label={
                    assistState.phase === "applying"
                      ? t("teamWorkbench.assistApplying")
                      : t("teamWorkbench.assistApply")
                  }
                  onPress={handleAssistApply}
                  variant="primary"
                  disabled={!assistCanApply}
                  loading={assistState.phase === "applying"}
                />
                <ActionButton
                  theme={theme}
                  layout={layout}
                  testID="teams-assist-discard-btn"
                  label={t("teamWorkbench.assistDiscard")}
                  onPress={handleAssistDiscard}
                  variant="ghost"
                  disabled={assistBusy}
                />
              </View>
            ) : null}
          </View>
        </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}
