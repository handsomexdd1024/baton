import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import {
  useComposer,
  useRpc,
  useTranslation,
  type PluginComposerItemProps,
} from "@getpaseo/plugin/client";
import { Action, Icon, Modal } from "@getpaseo/plugin/client/ui";
import { messages } from "../i18n.js";
import { resolveReadableTextOnSurface } from "../ui-kit.js";
import { teamsKey } from "../query-keys.js";
import { orchTeamsReadRpc } from "../../shared/rpc.js";
import { DEFAULT_LOGICAL_TEAMS } from "../../shared/settings.js";
import type { HumanGate, RunMode } from "../../shared/contracts.js";

export const CAPTAIN_METADATA_KEY = "orchestrator.captain";
export const TEAM_METADATA_KEY = "orchestrator.team";
export const MODE_METADATA_KEY = "orchestrator.mode";
export const GATE_METADATA_KEY = "orchestrator.gate";

const OFF_VALUE = "__off__";

function isCaptainEnabled(metadata: Readonly<Record<string, unknown>>): boolean {
  return (
    metadata[CAPTAIN_METADATA_KEY] === true ||
    (typeof metadata[TEAM_METADATA_KEY] === "string" &&
      (metadata[TEAM_METADATA_KEY] as string).trim().length > 0)
  );
}

const RUN_MODES: readonly RunMode[] = ["none", "delegation", "team", "contract"];
const HUMAN_GATES: readonly HumanGate[] = ["auto", "brief-confirm", "risk-gate"];

function readMode(metadata: Readonly<Record<string, unknown>>): RunMode {
  const raw = metadata[MODE_METADATA_KEY];
  return raw === "none" || raw === "delegation" || raw === "team" || raw === "contract"
    ? raw
    : "contract";
}

function readGate(metadata: Readonly<Record<string, unknown>>): HumanGate {
  const raw = metadata[GATE_METADATA_KEY];
  return raw === "auto" || raw === "brief-confirm" || raw === "risk-gate"
    ? raw
    : "brief-confirm";
}

function ChoiceRow({
  theme,
  label,
  description,
  selected,
  disabled = false,
  onPress,
  testID,
}: {
  theme: PluginComposerItemProps["theme"];
  label: string;
  description?: string;
  selected: boolean;
  disabled?: boolean;
  onPress: () => void;
  testID?: string;
}) {
  const fontSize = theme.fontSize;
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: 44,
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: selected ? theme.colors.accent : theme.colors.border,
        backgroundColor: selected
          ? theme.colors.surface2
          : pressed
            ? theme.colors.surface2
            : theme.colors.surface1,
        opacity: disabled ? 0.5 : 1,
      })}
    >
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text
          numberOfLines={2}
          style={{
            color: theme.colors.foreground,
            fontSize: fontSize?.base ?? 14,
            fontWeight: selected ? "600" : "500",
          }}
        >
          {label}
        </Text>
        {description ? (
          <Text
            numberOfLines={3}
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: fontSize?.sm ?? 12,
              lineHeight: (fontSize?.sm ?? 12) * 1.35,
            }}
          >
            {description}
          </Text>
        ) : null}
      </View>
      {selected ? (
        <Icon
          name="Check"
          size={16}
          color={resolveReadableTextOnSurface(
            theme.colors.accent,
            selected ? theme.colors.surface2 : theme.colors.surface1,
          )}
        />
      ) : null}
    </Pressable>
  );
}

/**
 * Compact Composer control: a single icon button that opens a modal for the
 * Team Template, collaboration mode and approval gate. Keeping this as one
 * Action (~28px) prevents Paseo's adaptive composer toolbar from folding the
 * control into the features sheet once model/thinking controls appear in a
 * fresh conversation.
 */
export function CaptainTeamSelect({ theme }: PluginComposerItemProps) {
  const composer = useComposer();
  const { t } = useTranslation(messages);
  const readTeams = useRpc(orchTeamsReadRpc);
  const [open, setOpen] = useState(false);
  const teamsQuery = useQuery({
    queryKey: teamsKey(),
    queryFn: () => readTeams({}),
    staleTime: 30_000,
  });

  if (composer.context === "agent") return null;

  const teams =
    teamsQuery.data?.teams ??
    (teamsQuery.isError ? [] : DEFAULT_LOGICAL_TEAMS);
  const usingDefaultTemplates =
    !teamsQuery.isError && teamsQuery.data === undefined;
  const enabled = isCaptainEnabled(composer.agent.metadata);
  const metaTeam =
    typeof composer.agent.metadata[TEAM_METADATA_KEY] === "string"
      ? (composer.agent.metadata[TEAM_METADATA_KEY] as string)
      : "";
  const teamNames = new Set(teams.map((item) => item.name));
  const isUnknownTeam =
    enabled && metaTeam.trim().length > 0 && !teamNames.has(metaTeam);
  const currentValue = enabled
    ? isUnknownTeam
      ? metaTeam
      : teamNames.has(metaTeam)
        ? metaTeam
        : teams[0]?.name ?? OFF_VALUE
    : OFF_VALUE;

  const modeShort = (mode: RunMode): string => {
    if (mode === "none") return t("mode.none");
    if (mode === "delegation") return t("mode.delegation");
    if (mode === "team") return t("mode.team");
    return t("mode.contract");
  };
  const gateShort = (gate: HumanGate): string => {
    if (gate === "auto") return t("gate.auto");
    if (gate === "brief-confirm") return t("gate.briefConfirm");
    return t("gate.riskGate");
  };

  const mode = readMode(composer.agent.metadata);
  const gate = readGate(composer.agent.metadata);
  const modeLabel = (value: RunMode): string => {
    if (value === "none") return t("mode.none");
    if (value === "delegation") return t("mode.delegation");
    if (value === "team") return t("mode.team");
    return t("mode.contract");
  };
  const gateLabel = (value: HumanGate): string => {
    if (value === "auto") return t("gate.auto");
    if (value === "brief-confirm") return t("gate.briefConfirm");
    return t("gate.riskGate");
  };
  const modeDescription = (value: RunMode): string => {
    if (value === "none") return t("modeDesc.none");
    if (value === "delegation") return t("modeDesc.delegation");
    if (value === "team") return t("modeDesc.team");
    return t("modeDesc.contract");
  };
  const gateDescription = (value: HumanGate): string => {
    if (value === "auto") return t("gateDesc.auto");
    if (value === "brief-confirm") return t("gateDesc.briefConfirm");
    return t("gateDesc.riskGate");
  };

  const actionTitle =
    enabled && currentValue !== OFF_VALUE
      ? `${t("composer.team")}: ${currentValue}`
      : t("composer.team");
  const a11yLabel =
    enabled && currentValue !== OFF_VALUE
      ? `${t("pills.captainA11y")} (${currentValue})`
      : t("pills.captainA11y");
  const fontSize = theme.fontSize;

  return (
    <>
      <View
        testID="orch-captain-toggle-pill"
        accessibilityRole="switch"
        accessibilityLabel={a11yLabel}
        accessibilityState={{ checked: enabled }}
      >
        <Action
          title={actionTitle}
          icon="Users"
          onPress={() => setOpen(true)}
        />
      </View>
      <Modal
        title={t("composer.team")}
        icon={<Icon name="Users" size={16} color={theme.colors.foreground} />}
        open={open}
        onOpenChange={setOpen}
      >
        <Modal.Content contentContainerStyle={{ gap: 12 }}>
          {teamsQuery.isError ? (
            <View
              style={{
                gap: 2,
                padding: 10,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.statusDanger,
                backgroundColor: theme.colors.surface1,
              }}
            >
              <Text
                style={{
                  color: resolveReadableTextOnSurface(
                    theme.colors.statusDanger,
                    theme.colors.surface1,
                  ),
                  fontSize: fontSize?.base ?? 14,
                  fontWeight: "600",
                }}
              >
                {t("composer.teamsLoadError")}
              </Text>
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: fontSize?.sm ?? 12,
                  lineHeight: (fontSize?.sm ?? 12) * 1.35,
                }}
              >
                {t("composer.teamsLoadErrorDesc")}
              </Text>
            </View>
          ) : null}
          {usingDefaultTemplates && !teamsQuery.isError ? (
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: fontSize?.sm ?? 12,
                lineHeight: (fontSize?.sm ?? 12) * 1.35,
              }}
            >
              {t("composer.teamsLoadingDesc")}
            </Text>
          ) : null}
          <View style={{ gap: 6 }}>
            <ChoiceRow
              theme={theme}
              label={t("composer.off")}
              description={t("composer.offDesc")}
              selected={!enabled}
              testID="captain-team-off"
              onPress={() =>
                composer.setMetadata({
                  [CAPTAIN_METADATA_KEY]: null,
                  [TEAM_METADATA_KEY]: null,
                  [MODE_METADATA_KEY]: null,
                  [GATE_METADATA_KEY]: null,
                })
              }
            />
            {isUnknownTeam ? (
              <ChoiceRow
                theme={theme}
                label={`${metaTeam} (${t("composer.unknownTeam")})`}
                description={t("composer.unknownTeamDesc")}
                selected={enabled && currentValue === metaTeam}
                testID={`captain-team-${metaTeam}`}
                onPress={() => {
                  const picked = teams.find((item) => item.name === metaTeam);
                  if (!picked) return;
                  return composer.setMetadata({
                    [CAPTAIN_METADATA_KEY]: true,
                    [TEAM_METADATA_KEY]: metaTeam,
                    [MODE_METADATA_KEY]: picked.defaultMode,
                    [GATE_METADATA_KEY]: picked.defaultGate,
                  });
                }}
              />
            ) : null}
            {teams.map((team) => (
              <ChoiceRow
                key={team.name}
                theme={theme}
                label={team.name}
                description={`${modeShort(team.defaultMode)} · ${gateShort(team.defaultGate)}${team.description ? ` · ${team.description.slice(0, 60)}` : ""}${usingDefaultTemplates ? ` · ${t("composer.defaultTemplates")}` : ""}`}
                selected={enabled && currentValue === team.name}
                testID={`captain-team-${team.name}`}
                onPress={() =>
                  composer.setMetadata({
                    [CAPTAIN_METADATA_KEY]: true,
                    [TEAM_METADATA_KEY]: team.name,
                    [MODE_METADATA_KEY]: team.defaultMode,
                    [GATE_METADATA_KEY]: team.defaultGate,
                  })
                }
              />
            ))}
          </View>
          {enabled ? (
            <>
              <View style={{ gap: 6 }}>
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: fontSize?.sm ?? 12,
                    fontWeight: "600",
                  }}
                >
                  {t("composer.mode")}
                </Text>
                {RUN_MODES.map((value) => (
                  <ChoiceRow
                    key={value}
                    theme={theme}
                    label={modeLabel(value)}
                    description={modeDescription(value)}
                    selected={mode === value}
                    testID={`captain-mode-${value}`}
                    onPress={() =>
                      composer.setMetadata({ [MODE_METADATA_KEY]: value })
                    }
                  />
                ))}
              </View>
              <View style={{ gap: 6 }}>
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: fontSize?.sm ?? 12,
                    fontWeight: "600",
                  }}
                >
                  {t("composer.gate")}
                </Text>
                {HUMAN_GATES.map((value) => (
                  <ChoiceRow
                    key={value}
                    theme={theme}
                    label={gateLabel(value)}
                    description={gateDescription(value)}
                    selected={gate === value}
                    testID={`captain-gate-${value}`}
                    onPress={() =>
                      composer.setMetadata({ [GATE_METADATA_KEY]: value })
                    }
                  />
                ))}
              </View>
            </>
          ) : null}
        </Modal.Content>
      </Modal>
    </>
  );
}

/**
 * Registered for compatibility with the existing composer item ids. Mode and
 * gate are configured inside the single Team Template action modal so the
 * toolbar keeps only one stable, compact entry.
 */
export function CaptainModeSelect() {
  return null;
}

/**
 * Registered for compatibility with the existing composer item ids; see
 * CaptainModeSelect.
 */
export function CaptainGateSelect() {
  return null;
}

export const CaptainToggle = CaptainTeamSelect;
export default CaptainTeamSelect;
