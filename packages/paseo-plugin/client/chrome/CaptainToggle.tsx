import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import type { TextInput as NativeTextInput } from "react-native";
import {
  useComposer,
  useRpc,
  useTranslation,
  type PluginComposerItemProps,
} from "@getpaseo/plugin/client";
import { Action, Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { messages } from "../i18n.js";
import { resolveReadableTextOnSurface } from "../ui-kit.js";
import { teamsKey } from "../query-keys.js";
import { orchTeamsReadRpc, orchTeamsRenameRpc } from "../../shared/rpc.js";
import { DEFAULT_LOGICAL_TEAMS } from "../../shared/settings.js";
import {
  TEAM_NAME_MAX_LENGTH,
  teamKey,
  validateTeamName,
  type HumanGate,
  type RunMode,
  teamDisplayName,
  type TeamNameValidationError,
  type TeamTopology,
} from "../../shared/contracts.js";

export const CAPTAIN_METADATA_KEY = "orchestrator.captain";
export const TEAM_METADATA_KEY = "orchestrator.team";
export const MODE_METADATA_KEY = "orchestrator.mode";
export const GATE_METADATA_KEY = "orchestrator.gate";

const OFF_VALUE = "__off__";

const CONDUCTOR_KIND_VALUES = new Set(["conductor", "captain", "lead"]);

function isConductorKindValue(raw: unknown): boolean {
  return (
    typeof raw === "string" &&
    CONDUCTOR_KIND_VALUES.has(raw.trim().toLowerCase())
  );
}

function isCaptainEnabled(metadata: Readonly<Record<string, unknown>>): boolean {
  return (
    metadata[CAPTAIN_METADATA_KEY] === true ||
    isConductorKindValue(metadata["orchestrator"]) ||
    isConductorKindValue(metadata["orchestrator.kind"]) ||
    isConductorKindValue(metadata["orchestrator.role"]) ||
    isConductorKindValue(metadata["orchestrator.label"]) ||
    isConductorKindValue(metadata["orchestrator.type"]) ||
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
  editable = false,
  editing = false,
  editor,
  renameHint,
  renameReadOnlyHint,
  renameTitle,
  onDoubleClick,
  error,
}: {
  theme: PluginComposerItemProps["theme"];
  label: string;
  description?: string;
  selected: boolean;
  disabled?: boolean;
  onPress: () => void;
  testID?: string;
  editable?: boolean;
  editing?: boolean;
  editor?: ReactNode;
  renameHint?: string;
  renameReadOnlyHint?: string;
  renameTitle?: string;
  onDoubleClick?: () => void;
  error?: string | null;
}) {
  const fontSize = theme.fontSize;
  const doubleClickHandler = onDoubleClick;
  const pressableEvents = doubleClickHandler && !editing
    ? ({
        onDoubleClick: () => doubleClickHandler(),
      } as unknown as Partial<ComponentProps<typeof Pressable>>)
    : {};
  const labelEvents = doubleClickHandler && !editing
    ? ({
        onDoubleClick: (event?: { stopPropagation?: () => void }) => {
          event?.stopPropagation?.();
          doubleClickHandler();
        },
        title: renameTitle,
      } as unknown as Partial<ComponentProps<typeof Text>>)
    : {};
  const accessibilityHint = editing
    ? undefined
    : editable
      ? renameHint
      : renameReadOnlyHint;
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={editing ? undefined : onPress}
      {...pressableEvents}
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
        {editor ?? (
          <Text
            testID={testID ? `${testID}-label` : undefined}
            numberOfLines={2}
            selectable={false}
            {...labelEvents}
            style={{
              color: theme.colors.foreground,
              fontSize: fontSize?.base ?? 14,
              fontWeight: selected ? "600" : "500",
            }}
          >
            {label}
          </Text>
        )}
        {error ? (
          <Text
            testID="captain-team-rename-error"
            accessibilityRole="alert"
            style={{
              color: resolveReadableTextOnSurface(
                theme.colors.statusDanger,
                selected ? theme.colors.surface2 : theme.colors.surface1,
              ),
              fontSize: fontSize?.sm ?? 12,
              lineHeight: (fontSize?.sm ?? 12) * 1.35,
            }}
          >
            {error}
          </Text>
        ) : null}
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
  const renameTeam = useRpc(orchTeamsRenameRpc);
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const teamsQuery = useQuery({
    queryKey: teamsKey(),
    queryFn: () => readTeams({}),
    staleTime: 30_000,
  });
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [renameError, setRenameError] = useState<{
    key: string;
    message: string;
  } | null>(null);
  const [renameBusy, setRenameBusy] = useState(false);
  const [localRename, setLocalRename] = useState<{
    revision: string;
    teams: TeamTopology[];
  } | null>(null);
  const inputRef = useRef<NativeTextInput | null>(null);
  const editingKeyRef = useRef<string | null>(null);
  const busyRef = useRef(false);
  const cancelOnBlurRef = useRef(false);
  const composingRef = useRef(false);

  useEffect(() => {
    if (editingKey === null) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus?.();
    input.setSelection?.(0, draftName.length);
  }, [editingKey]);

  if (composer.context === "agent") return null;

  const serverRevision = teamsQuery.data?.revision ?? null;
  const localActive =
    localRename !== null && serverRevision !== localRename.revision;
  const teams: readonly TeamTopology[] = localActive
    ? localRename.teams
    : teamsQuery.data?.teams ?? (teamsQuery.isError ? [] : DEFAULT_LOGICAL_TEAMS);
  const usingDefaultTemplates =
    !localActive && !teamsQuery.isError && teamsQuery.data === undefined;
  const templatesReadOnly = localActive
    ? false
    : usingDefaultTemplates || teamsQuery.data?.source === "defaults";
  const enabled = isCaptainEnabled(composer.agent.metadata);
  const metaTeam =
    typeof composer.agent.metadata[TEAM_METADATA_KEY] === "string"
      ? (composer.agent.metadata[TEAM_METADATA_KEY] as string)
      : "";
  const teamNames = new Set(
    teams.flatMap((item) => [teamKey(item), item.name]),
  );
  const isUnknownTeam =
    enabled && metaTeam.trim().length > 0 && !teamNames.has(metaTeam);
  const currentTeam = teams.find(
    (item) => teamKey(item) === metaTeam || item.name === metaTeam,
  );
  const currentKey = currentTeam ? teamKey(currentTeam) : metaTeam;
  const currentValue = enabled
    ? isUnknownTeam
      ? metaTeam
      : currentTeam
        ? currentKey
        : teams[0]
          ? teamKey(teams[0])
          : OFF_VALUE
    : OFF_VALUE;
  const currentDisplayName = currentTeam
    ? teamDisplayName(currentTeam)
    : currentValue;

  const clearEditing = () => {
    editingKeyRef.current = null;
    setEditingKey(null);
    setDraftName("");
    composingRef.current = false;
  };
  const cancelRename = () => {
    clearEditing();
    setRenameError(null);
  };
  const startRename = (team: TeamTopology) => {
    const key = teamKey(team);
    if (busyRef.current) return;
    if (editingKeyRef.current !== null) return;
    if (templatesReadOnly) {
      setRenameError({ key, message: t("composer.renameReadOnly") });
      return;
    }
    cancelOnBlurRef.current = false;
    setRenameError(null);
    setDraftName(teamDisplayName(team));
    editingKeyRef.current = key;
    setEditingKey(key);
  };
  const validationMessage = (code: TeamNameValidationError): string => {
    if (code === "ERR_TEAM_NAME_EMPTY") return t("composer.renameEmpty");
    if (code === "ERR_TEAM_NAME_TOO_LONG") {
      return t("composer.renameTooLong", { max: TEAM_NAME_MAX_LENGTH });
    }
    if (code === "ERR_TEAM_NAME_RESERVED") {
      return t("composer.renameReserved");
    }
    return t("composer.renameInvalidChars");
  };
  const commitRename = async () => {
    if (busyRef.current) return;
    const key = editingKeyRef.current;
    if (key === null) return;
    const team = teams.find(
      (item) => teamKey(item) === key || item.name === key,
    );
    if (!team) {
      cancelRename();
      return;
    }
    if (templatesReadOnly) {
      setRenameError({ key, message: t("composer.renameReadOnly") });
      return;
    }
    const validation = validateTeamName(draftName);
    if (!validation.ok) {
      setRenameError({ key, message: validationMessage(validation.code) });
      return;
    }
    const nextName = validation.name;
    if (nextName === team.name) {
      cancelRename();
      return;
    }
    const conflict = teams.some(
      (other) =>
        teamKey(other) !== key &&
        (other.name === nextName || teamKey(other) === nextName),
    );
    if (conflict) {
      setRenameError({
        key,
        message: t("composer.renameConflict", { name: nextName }),
      });
      return;
    }
    busyRef.current = true;
    setRenameBusy(true);
    setRenameError(null);
    const sentRevision = localActive
      ? localRename.revision
      : teamsQuery.data?.revision ?? null;
    try {
      const result = await renameTeam({
        teamId: key,
        name: nextName,
        revision: sentRevision,
      });
      setLocalRename({
        revision: result.revision,
        teams: result.teams,
      });
      clearEditing();
      setRenameError(null);
      void queryClient
        ?.invalidateQueries?.({ queryKey: teamsKey() })
        .catch?.(() => undefined);
    } catch (error) {
      const failure = error as { code?: string; message?: string };
      let message = t("composer.renameFailed");
      if (failure?.code === "ERR_PERMISSION_DENIED") {
        message = t("composer.renameReadOnly");
      } else if (failure?.code === "ERR_CONFLICT") {
        message = failure.message?.includes("revision conflict")
          ? t("composer.renameRevisionConflict")
          : t("composer.renameConflict", { name: nextName });
      } else if (failure?.code === "ERR_NOT_FOUND") {
        message = t("composer.renameNotFound");
      } else if (failure?.code === "ERR_CONTRACT_VIOLATION") {
        message = t("composer.renameInvalidChars");
      }
      setRenameError({ key, message });
    } finally {
      busyRef.current = false;
      setRenameBusy(false);
    }
  };
  const handleEditorChange = (value: string) => {
    composingRef.current = false;
    setDraftName(value);
    if (renameError && renameError.key === editingKeyRef.current) {
      setRenameError(null);
    }
  };
  const handleEditorKeyPress = (event: {
    nativeEvent?: { key?: string; isComposing?: boolean };
  }) => {
    if (busyRef.current) return;
    const nativeEvent = event.nativeEvent ?? {};
    composingRef.current = Boolean(nativeEvent.isComposing);
    if (nativeEvent.isComposing) return;
    const key = nativeEvent.key;
    if (key === "Escape") {
      cancelOnBlurRef.current = true;
      cancelRename();
      return;
    }
    if (key === "Enter") {
      void commitRename();
    }
  };
  const handleEditorSubmit = () => {
    if (composingRef.current || busyRef.current) return;
    void commitRename();
  };
  const handleEditorBlur = () => {
    if (cancelOnBlurRef.current) {
      cancelOnBlurRef.current = false;
      return;
    }
    if (busyRef.current || editingKeyRef.current === null) return;
    void commitRename();
  };
  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) {
      cancelRename();
    }
  };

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
      ? `${t("composer.team")}: ${currentDisplayName}`
      : t("composer.team");
  const a11yLabel =
    enabled && currentValue !== OFF_VALUE
      ? `${t("pills.captainA11y")} (${currentDisplayName})`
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
        onOpenChange={handleOpenChange}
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
                  const picked = teams.find(
                    (item) =>
                      teamKey(item) === metaTeam || item.name === metaTeam,
                  );
                  if (!picked) return;
                  return composer.setMetadata({
                    [CAPTAIN_METADATA_KEY]: true,
                    [TEAM_METADATA_KEY]: teamKey(picked),
                    [MODE_METADATA_KEY]: picked.defaultMode,
                    [GATE_METADATA_KEY]: picked.defaultGate,
                  });
                }}
              />
            ) : null}
            {teams.map((team) => {
              const key = teamKey(team);
              const isEditing = editingKey === key;
              const rowError =
                renameError && renameError.key === key
                  ? renameError.message
                  : null;
              return (
                <ChoiceRow
                  key={key}
                  theme={theme}
                  label={teamDisplayName(team)}
                  description={`${modeShort(team.defaultMode)} · ${gateShort(team.defaultGate)}${team.description ? ` · ${team.description.slice(0, 60)}` : ""}${usingDefaultTemplates ? ` · ${t("composer.defaultTemplates")}` : ""}`}
                  selected={enabled && currentValue === key}
                  testID={`captain-team-${teamDisplayName(team)}`}
                  editable={!templatesReadOnly}
                  editing={isEditing}
                  renameHint={
                    templatesReadOnly
                      ? t("composer.renameReadOnlyHint")
                      : t("composer.renameHint")
                  }
                  renameReadOnlyHint={t("composer.renameReadOnlyHint")}
                  renameTitle={
                    templatesReadOnly
                      ? t("composer.renameReadOnlyHint")
                      : t("composer.renameHint")
                  }
                  error={rowError}
                  onDoubleClick={() => startRename(team)}
                  editor={
                    isEditing ? (
                      <TextInput
                        ref={inputRef}
                        testID="captain-team-rename-input"
                        value={draftName}
                        onChangeText={handleEditorChange}
                        onKeyPress={handleEditorKeyPress}
                        onSubmitEditing={handleEditorSubmit}
                        onBlur={handleEditorBlur}
                        autoFocus
                        selectTextOnFocus
                        editable={!renameBusy}
                        accessibilityLabel={t("composer.renameInputLabel")}
                        placeholder={t("composer.renamePlaceholder")}
                        style={{
                          color: theme.colors.foreground,
                          fontSize: fontSize?.base ?? 14,
                          borderWidth: 1,
                          borderColor: theme.colors.accent,
                          borderRadius: 6,
                          paddingHorizontal: 8,
                          paddingVertical: 4,
                        }}
                      />
                    ) : undefined
                  }
                  onPress={() =>
                    composer.setMetadata({
                      [CAPTAIN_METADATA_KEY]: true,
                      [TEAM_METADATA_KEY]: key,
                      [MODE_METADATA_KEY]: team.defaultMode,
                      [GATE_METADATA_KEY]: team.defaultGate,
                    })
                  }
                />
              );
            })}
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
