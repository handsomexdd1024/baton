import { useEffect, useRef, useState } from "react";
import { Text, View, type ViewStyle } from "react-native";
import {
  TextInput,
  resolveReadableTextOnSurface,
  type UiLayout,
  type UiTheme,
} from "../ui-kit.js";

/**
 * Numeric input that keeps the raw text while the user is typing. Clearing and
 * intermediate strings (empty, trailing separators, values outside the range) stay
 * local until they become valid or the field loses focus, so keystrokes are never
 * swallowed and clearing an optional number never turns into `0`.
 */
export function DraftNumericInput({
  theme,
  layout,
  label,
  value,
  onChange,
  placeholder,
  inRow = false,
  min,
  max,
  integer = true,
  allowEmpty = true,
  hideLabel = false,
  inputWidth,
  borderless = false,
  testID,
  inputTestID,
}: {
  theme: UiTheme;
  layout: UiLayout;
  label: string;
  value: number | undefined;
  onChange: (next: number | undefined) => void;
  placeholder?: string;
  inRow?: boolean;
  min?: number;
  max?: number;
  integer?: boolean;
  allowEmpty?: boolean;
  hideLabel?: boolean;
  inputWidth?: number;
  borderless?: boolean;
  testID?: string;
  inputTestID?: string;
}) {
  const [text, setText] = useState(() => (value === undefined ? "" : String(value)));
  const focusedRef = useRef(false);
  const lastEmittedRef = useRef<number | undefined>(value);

  const parseDraft = (raw: string): number | undefined => {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (integer ? !/^-?\d+$/.test(trimmed) : !/^-?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
      return undefined;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return undefined;
    if (min !== undefined && parsed < min) return undefined;
    if (max !== undefined && parsed > max) return undefined;
    return parsed;
  };

  const emit = (next: number | undefined) => {
    if (lastEmittedRef.current === next) return;
    lastEmittedRef.current = next;
    onChange(next);
  };

  useEffect(() => {
    lastEmittedRef.current = value;
    if (focusedRef.current) return;
    const next = value === undefined ? "" : String(value);
    setText((previous) => (previous === next ? previous : next));
  }, [value]);

  const containerStyle: ViewStyle = inRow && !layout.compact ? { flex: 1, minWidth: 0, gap: 4 } : { gap: 4 };
  const labelColor = resolveReadableTextOnSurface(
    theme.colors.foregroundMuted,
    theme.colors.surface2,
    { fallback: theme.colors.foreground },
  );

  return (
    <View style={hideLabel ? (inputWidth !== undefined ? { width: inputWidth } : undefined) : containerStyle}>
      {hideLabel ? null : (
        <Text style={{ color: labelColor, fontSize: theme.fontSize?.sm, fontWeight: "500" }}>
          {label}
        </Text>
      )}
      <TextInput
        testID={inputTestID ?? testID}
        accessibilityLabel={label}
        value={text}
        onFocus={() => {
          focusedRef.current = true;
        }}
        onBlur={() => {
          focusedRef.current = false;
          const trimmed = text.trim();
          if (!trimmed) {
            if (allowEmpty) {
              emit(undefined);
              setText("");
            } else {
              setText(value === undefined ? "" : String(value));
            }
            return;
          }
          const parsed = parseDraft(text);
          if (parsed === undefined) {
            setText(value === undefined ? "" : String(value));
            return;
          }
          emit(parsed);
          setText(String(parsed));
        }}
        onChangeText={(raw) => {
          setText(raw);
          if (!raw.trim()) {
            if (allowEmpty) emit(undefined);
            return;
          }
          const parsed = parseDraft(raw);
          if (parsed !== undefined) emit(parsed);
        }}
        placeholder={placeholder}
        placeholderTextColor={theme.colors.foregroundMuted}
        selectionColor={theme.colors.accent}
        keyboardType="numeric"
        style={{
          minHeight: layout.compact ? (borderless ? 38 : 44) : borderless ? 32 : 38,
          ...(inputWidth !== undefined ? { width: inputWidth } : {}),
          borderRadius: borderless ? 0 : 8,
          borderWidth: borderless ? 0 : 1,
          borderColor: theme.colors.border,
          backgroundColor: borderless ? "transparent" : theme.colors.surface0,
          color: theme.colors.foreground,
          paddingHorizontal: borderless ? 2 : 10,
          paddingVertical: borderless ? 2 : 6,
          fontSize: theme.fontSize?.base,
          textAlign: borderless ? "center" : undefined,
          textAlignVertical: "center",
        }}
      />
    </View>
  );
}
