import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useTranslation, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { messages } from "../i18n.js";
import { resolveReadableTextOnSurface } from "../ui-kit.js";
import {
  OrchNoteReadOutputSchema,
  orchNoteReadRpc,
} from "../../shared/rpc.js";
import type { SharedNoteMeta } from "../../shared/contracts.js";

export type InboxNoteReader = (input: {
  runId: string;
  key: string;
}) => Promise<{ meta: SharedNoteMeta; body: string }>;

/** A real note chip; closed until its owner asks for the full note. */
export function InlineSharedNote({
  runId,
  noteKey,
  theme,
  testID,
  noteReader,
}: {
  runId: string;
  noteKey: string;
  theme: PluginTimelineItemProps["theme"];
  testID: string;
  noteReader?: InboxNoteReader;
}) {
  const { t } = useTranslation(messages);
  const rpcNoteReader = useRpc(orchNoteReadRpc);
  const [expanded, setExpanded] = useState(false);
  const [note, setNote] = useState<{ meta: SharedNoteMeta; body: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const epochRef = useRef(0);
  const loadingRef = useRef(false);

  useEffect(() => () => {
    epochRef.current += 1;
  }, []);

  const load = async (): Promise<void> => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    const epoch = ++epochRef.current;
    setLoading(true);
    setError(null);
    try {
      const output = noteReader
        ? await noteReader({ runId, key: noteKey })
        : OrchNoteReadOutputSchema.parse(
            await rpcNoteReader({ runId, key: noteKey }),
          );
      if (epoch === epochRef.current) setNote(output);
    } catch (cause) {
      if (epoch === epochRef.current) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      loadingRef.current = false;
      if (epoch === epochRef.current) setLoading(false);
    }
  };

  const toggle = (event?: { stopPropagation?: () => void }): void => {
    event?.stopPropagation?.();
    if (expanded) {
      setExpanded(false);
      return;
    }
    setExpanded(true);
    if (!note && !loadingRef.current) void load();
  };

  return (
    <View testID={testID} style={{ alignSelf: "flex-start", maxWidth: "100%" }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={expanded
          ? t("inbox.noteCollapse", { key: noteKey })
          : t("inbox.noteOpen", { key: noteKey })}
        accessibilityState={{ expanded, busy: loading }}
        onPress={toggle}
        style={{
          minHeight: 44,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: theme.colors.accent,
          backgroundColor: theme.colors.surface1,
          paddingHorizontal: 8,
        }}
      >
        <Text style={{ color: resolveReadableTextOnSurface(theme.colors.accent, theme.colors.surface1) }}>
          {`note:${noteKey}`}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted }}>
          {expanded ? t("inbox.collapse") : t("inbox.expand")}
        </Text>
      </Pressable>
      {expanded ? (
        <View
          testID={`${testID}-body`}
          style={{
            marginTop: 4,
            paddingTop: 6,
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
            gap: 6,
          }}
        >
          {loading ? <Text style={{ color: theme.colors.foregroundMuted }}>{t("inbox.noteLoading")}</Text> : null}
          {error ? (
            <>
              <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
                {t("inbox.noteLoadFailed", { error })}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("inbox.retry")}
                onPress={(event?: { stopPropagation?: () => void }) => {
                  event?.stopPropagation?.();
                  void load();
                }}
                style={{ minHeight: 44, justifyContent: "center", alignSelf: "flex-start" }}
              >
                <Text style={{ color: theme.colors.accent }}>{t("inbox.retry")}</Text>
              </Pressable>
            </>
          ) : null}
          {note ? (
            <>
              <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>{note.meta.title}</Text>
              <Text selectable style={{ color: theme.colors.foreground }}>
                {note.body}
              </Text>
            </>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
