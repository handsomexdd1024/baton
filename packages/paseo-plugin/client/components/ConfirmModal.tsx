import { useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { messages } from "../i18n.js";
import {
  resolveReadableTextOnSurface,
  resolveSolidButtonForeground,
  type UiLayout,
  type UiTheme,
} from "../ui-kit.js";

export type ConfirmModalTone = "danger" | "warning";

export interface ConfirmModalProps {
  readonly theme: UiTheme;
  readonly layout: UiLayout;
  readonly open: boolean;
  readonly title: string;
  readonly message: string;
  readonly detailLines?: ReadonlyArray<string>;
  readonly extraContent?: ReactNode;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  readonly tone?: ConfirmModalTone;
  readonly busy?: boolean;
  readonly testID?: string;
  readonly confirmTestID?: string;
  readonly cancelTestID?: string;
  readonly onConfirm: () => void | Promise<void>;
  readonly onCancel: () => void;
}

/**
 * Unified confirmation dialog built on Paseo's host `<Modal>`.
 *
 * - Supports `"danger"` and `"warning"` tones with WCAG AA contrast adaptation
 * - Blocks duplicate submissions and dismissal while `busy` or confirming
 * - Ensures all action buttons keep at least 44px touch targets
 */
export function ConfirmModal({
  theme,
  layout,
  open,
  title,
  message,
  detailLines,
  extraContent,
  confirmLabel,
  cancelLabel,
  tone = "danger",
  busy = false,
  testID = "orch-confirm-modal",
  confirmTestID = "orch-confirm-modal-confirm",
  cancelTestID = "orch-confirm-modal-cancel",
  onConfirm,
  onCancel,
}: ConfirmModalProps) {
  const { t } = useTranslation(messages);
  const [pending, setPending] = useState(false);
  const confirmingRef = useRef(false);
  const isBusy = busy || pending;
  const compact = layout.compact;

  const toneRaw =
    tone === "warning" ? theme.colors.statusWarning : theme.colors.statusDanger;
  const iconColor = resolveReadableTextOnSurface(toneRaw, theme.colors.surface1);
  const detailBg = theme.colors.surface2;
  const detailBorder = resolveReadableTextOnSurface(toneRaw, detailBg);
  const confirmBg = toneRaw;
  const confirmFg = resolveSolidButtonForeground(confirmBg);
  const cancelFg = resolveReadableTextOnSurface(
    theme.colors.foreground,
    theme.colors.surface2,
  );
  const bodyFg = resolveReadableTextOnSurface(
    theme.colors.foreground,
    theme.colors.surface1,
  );
  const detailFg = resolveReadableTextOnSurface(
    theme.colors.foregroundMuted,
    detailBg,
  );

  const handleConfirm = () => {
    if (isBusy || confirmingRef.current) return;
    confirmingRef.current = true;
    let result: void | Promise<void>;
    try {
      result = onConfirm();
    } catch {
      confirmingRef.current = false;
      return;
    }
    if (result && typeof (result as PromiseLike<void>).then === "function") {
      setPending(true);
      Promise.resolve(result)
        .catch(() => {
          // Swallow rejection so callers surface errors via their own state without unhandled rejection.
        })
        .finally(() => {
          confirmingRef.current = false;
          setPending(false);
        });
    } else {
      confirmingRef.current = false;
    }
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && !isBusy) {
      onCancel();
    }
  };

  const resolvedConfirmLabel = confirmLabel ?? t("confirm.defaultConfirm");
  const resolvedCancelLabel = cancelLabel ?? t("confirm.defaultCancel");
  const baseFontSize = theme.fontSize?.base ?? 14;
  const smFontSize = theme.fontSize?.sm ?? 12;

  return (
    <Modal
      title={title}
      icon={<Icon name="AlertTriangle" size={16} color={iconColor} />}
      open={open}
      onOpenChange={handleOpenChange}
    >
      <Modal.Content contentContainerStyle={{ gap: 12, padding: compact ? 16 : 20 }}>
        <View testID={testID} accessibilityRole="alert" style={{ gap: 12 }}>
          <Text
            selectable
            style={{
              color: bodyFg,
              fontSize: baseFontSize,
              lineHeight: Math.round(baseFontSize * 1.45),
            }}
          >
            {message}
          </Text>

          {detailLines && detailLines.length > 0 ? (
            <View
              testID={`${testID}-details`}
              style={{
                backgroundColor: detailBg,
                borderColor: detailBorder,
                borderWidth: 1,
                borderRadius: 8,
                padding: 10,
                gap: 4,
              }}
            >
              {detailLines.map((line, index) => (
                <Text
                  key={`${index}-${line}`}
                  selectable
                  style={{
                    color: detailFg,
                    fontSize: smFontSize,
                    lineHeight: Math.round(smFontSize * 1.4),
                  }}
                >
                  {line}
                </Text>
              ))}
            </View>
          ) : null}

          {extraContent ?? null}

          <View
            style={{
              flexDirection: compact ? "column-reverse" : "row",
              justifyContent: "flex-end",
              alignItems: compact ? "stretch" : "center",
              gap: 8,
              paddingTop: 4,
            }}
          >
            <Pressable
              testID={cancelTestID}
              accessibilityRole="button"
              accessibilityLabel={resolvedCancelLabel}
              accessibilityState={{ disabled: isBusy }}
              disabled={isBusy}
              onPress={() => {
                if (!isBusy) onCancel();
              }}
              style={({ pressed }) => ({
                minHeight: 44,
                paddingHorizontal: 14,
                paddingVertical: 10,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
                alignItems: "center",
                justifyContent: "center",
                opacity: isBusy ? 0.5 : pressed ? 0.78 : 1,
              })}
            >
              <Text
                style={{
                  color: cancelFg,
                  fontSize: baseFontSize,
                  fontWeight: "600",
                  textAlign: "center",
                }}
              >
                {resolvedCancelLabel}
              </Text>
            </Pressable>

            <Pressable
              testID={confirmTestID}
              accessibilityRole="button"
              accessibilityLabel={isBusy ? t("confirm.busyLabel") : resolvedConfirmLabel}
              accessibilityState={{ disabled: isBusy, busy: isBusy }}
              disabled={isBusy}
              onPress={handleConfirm}
              style={({ pressed }) => ({
                minHeight: 44,
                paddingHorizontal: 16,
                paddingVertical: 10,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: confirmBg,
                backgroundColor: confirmBg,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 6,
                opacity: isBusy ? 0.65 : pressed ? 0.8 : 1,
              })}
            >
              {isBusy ? <ActivityIndicator size="small" color={confirmFg} /> : null}
              <Text
                style={{
                  color: confirmFg,
                  fontSize: baseFontSize,
                  fontWeight: "700",
                  textAlign: "center",
                }}
              >
                {isBusy ? t("confirm.busyLabel") : resolvedConfirmLabel}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
