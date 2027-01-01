import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { useSettings, useTranslation, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ActionButton, ErrorBanner, ScrollView, TextInput } from "../ui-kit.js";
import { DraftNumericInput } from "../components/DraftNumericInput.js";
import { messages } from "../i18n.js";
import {
  DEFAULT_MCP_SETTINGS,
  MAX_CAPTAIN_KEEPALIVE_INTERVAL_SEC,
  MAX_SHARED_NOTE_MAX_BYTES,
  MIN_CAPTAIN_KEEPALIVE_INTERVAL_SEC,
  MIN_SHARED_NOTE_MAX_BYTES,
  mcpSettingsDefinition,
} from "../../shared/mcp-settings.js";

/** Global daemon settings. No team selector or per-role network fields belong here. */
export function McpSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(mcpSettingsDefinition);
  const [host, setHost] = useState(DEFAULT_MCP_SETTINGS.mcpAdvertiseHost);
  const [port, setPort] = useState<number>(DEFAULT_MCP_SETTINGS.mcpPort);
  const [sharedNoteMaxBytes, setSharedNoteMaxBytes] = useState<number>(
    DEFAULT_MCP_SETTINGS.sharedNoteMaxBytes,
  );
  const [captainKeepaliveIntervalSec, setCaptainKeepaliveIntervalSec] = useState<number>(
    DEFAULT_MCP_SETTINGS.captainKeepaliveIntervalSec,
  );
  const [hostError, setHostError] = useState(false);

  useEffect(() => {
    if (settings.status !== "ready") return;
    setHost(settings.values.mcpAdvertiseHost);
    setPort(settings.values.mcpPort);
    setSharedNoteMaxBytes(settings.values.sharedNoteMaxBytes);
    setCaptainKeepaliveIntervalSec(settings.values.captainKeepaliveIntervalSec);
    setHostError(false);
  }, [settings.status, settings.status === "ready" ? settings.revision : ""]);

  const save = async () => {
    const trimmed = host.trim();
    if (!trimmed || settings.status !== "ready") {
      setHostError(!trimmed);
      return;
    }
    setHost(trimmed);
    setHostError(false);
    await settings.save(
      {
        ...settings.values,
        mcpAdvertiseHost: trimmed,
        mcpPort: port,
        sharedNoteMaxBytes,
        captainKeepaliveIntervalSec,
      },
      settings.revision,
    );
  };
  const reset = async () => {
    const ok = await settings.reset();
    if (ok) {
      setHost(DEFAULT_MCP_SETTINGS.mcpAdvertiseHost);
      setPort(DEFAULT_MCP_SETTINGS.mcpPort);
      setSharedNoteMaxBytes(DEFAULT_MCP_SETTINGS.sharedNoteMaxBytes);
      setCaptainKeepaliveIntervalSec(DEFAULT_MCP_SETTINGS.captainKeepaliveIntervalSec);
      setHostError(false);
    }
  };

  return (
    <ScrollView
      testID="baton-mcp-settings-screen"
      contentContainerStyle={{ padding: layout.compact ? 16 : 24, gap: 16 }}
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
    >
      <View style={{ maxWidth: 680, width: "100%", alignSelf: "center", gap: 12 }}>
        <View style={{ gap: 4 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.xl ?? 20, fontWeight: "700" }}>
            {t("settings.title")}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.base ?? 14 }}>
            {t("settings.subtitle")}
          </Text>
        </View>
        {settings.status === "loading" ? (
          <Text style={{ color: theme.colors.foregroundMuted }}>{t("settings.loading")}</Text>
        ) : null}
        {settings.status === "error" || settings.status === "invalid" ? (
          <ErrorBanner theme={theme} layout={layout} message={settings.error} />
        ) : null}
        {settings.saveError ? <ErrorBanner theme={theme} layout={layout} message={settings.saveError} /> : null}
        <View style={{ gap: 4 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "500" }}>
            {t("settings.mcpHostLabel")}
          </Text>
          <TextInput
            testID="baton-mcp-advertise-host"
            value={host}
            onChangeText={(value: string) => { setHost(value); setHostError(false); }}
            onBlur={() => { if (!host.trim()) setHostError(true); }}
            placeholder={t("settings.mcpHostPlaceholder")}
            editable={settings.status === "ready" && !settings.saving}
            autoCapitalize="none"
            autoCorrect={false}
            style={{
              minHeight: layout.compact ? 44 : 40,
              paddingHorizontal: 10,
              borderWidth: 1,
              borderRadius: 8,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              color: theme.colors.foreground,
              fontSize: theme.fontSize?.base ?? 14,
            }}
          />
          {hostError ? <ErrorBanner theme={theme} layout={layout} message={t("settings.invalidHost")} /> : null}
        </View>
        <DraftNumericInput
          theme={theme}
          layout={layout}
          label={t("settings.mcpPortLabel")}
          value={port}
          onChange={(next) => setPort(next ?? DEFAULT_MCP_SETTINGS.mcpPort)}
          min={1}
          max={65_535}
          integer
          allowEmpty={false}
          inputTestID="baton-mcp-port"
        />
        <View style={{ gap: 4 }}>
          <DraftNumericInput
            theme={theme}
            layout={layout}
            label={t("settings.sharedNoteMaxBytesLabel")}
            value={sharedNoteMaxBytes}
            onChange={(next) =>
              setSharedNoteMaxBytes(next ?? DEFAULT_MCP_SETTINGS.sharedNoteMaxBytes)
            }
            min={MIN_SHARED_NOTE_MAX_BYTES}
            max={MAX_SHARED_NOTE_MAX_BYTES}
            integer
            allowEmpty={false}
            inputTestID="baton-shared-note-max-bytes"
          />
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: theme.fontSize?.sm ?? 12,
              lineHeight: (theme.fontSize?.sm ?? 12) * 1.35,
            }}
          >
            {t("settings.sharedNoteMaxBytesHint")}
          </Text>
        </View>
        <View style={{ gap: 4 }}>
          <DraftNumericInput
            theme={theme}
            layout={layout}
            label={t("settings.captainKeepaliveIntervalLabel")}
            value={captainKeepaliveIntervalSec}
            onChange={(next) =>
              setCaptainKeepaliveIntervalSec(
                next ?? DEFAULT_MCP_SETTINGS.captainKeepaliveIntervalSec,
              )
            }
            min={MIN_CAPTAIN_KEEPALIVE_INTERVAL_SEC}
            max={MAX_CAPTAIN_KEEPALIVE_INTERVAL_SEC}
            integer
            allowEmpty={false}
            inputTestID="baton-captain-keepalive-interval-sec"
          />
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: theme.fontSize?.sm ?? 12,
              lineHeight: (theme.fontSize?.sm ?? 12) * 1.35,
            }}
          >
            {t("settings.captainKeepaliveIntervalHint")}
          </Text>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <ActionButton
            testID="baton-mcp-save"
            theme={theme}
            layout={layout}
            label={t("settings.save")}
            variant="primary"
            disabled={settings.status !== "ready"}
            loading={settings.saving}
            onPress={save}
          />
          <ActionButton
            testID="baton-mcp-reset"
            theme={theme}
            layout={layout}
            label={t("settings.reset")}
            disabled={settings.status === "loading" || settings.saving}
            onPress={reset}
          />
        </View>
      </View>
    </ScrollView>
  );
}
