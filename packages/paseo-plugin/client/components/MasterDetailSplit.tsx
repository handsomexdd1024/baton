import { useEffect, useState, type ReactNode } from "react";
import { View, type LayoutChangeEvent, type StyleProp, type ViewStyle } from "react-native";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import type { UiLayout, UiTheme } from "../ui-kit.js";

export const MASTER_DETAIL_BREAKPOINT = 840;
export const MASTER_PANE_MIN_WIDTH = 260;
export const MASTER_PANE_MAX_WIDTH = 300;
export const MASTER_PANE_DEFAULT_WIDTH = 280;
export const DETAIL_PANE_MAX_WIDTH = 720;

export interface MasterDetailSplitProps {
  readonly theme: UiTheme;
  readonly layout: UiLayout;
  readonly master: ReactNode;
  readonly detail: ReactNode;
  /** Optional narrow/compact layout replacement (e.g. single-column accordions). */
  readonly fallback?: ReactNode;
  /** Minimum measured container width to enable side-by-side split (default 840). */
  readonly breakpoint?: number;
  /** Width of the left master list pane, clamped to 260–300px (default 280). */
  readonly masterWidth?: number;
  /** Maximum width of the right detail pane (default 720). */
  readonly detailMaxWidth?: number;
  /** Optional initial width before `onLayout` fires (defaults to 0 / narrow). */
  readonly initialWidth?: number;
  /** Optional externally controlled width (prevents nested-padding breakpoint drift). */
  readonly width?: number;
  readonly gap?: number;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}

function clampMasterWidth(width: number): number {
  return Math.max(MASTER_PANE_MIN_WIDTH, Math.min(MASTER_PANE_MAX_WIDTH, width));
}

/**
 * Pure React Native responsive master-detail split driven solely by `onLayout`
 * (zero DOM/window access).
 *
 * - Wide mode (`!layout.compact && containerWidth >= 840`): left 260–300px
 *   scrollable catalog pane + right `flex: 1, minWidth: 0, maxWidth: 720` form.
 * - Narrow mode (`layout.compact || containerWidth < 840`): renders `fallback`
 *   (or a vertical single-column stack when omitted).
 */
export function MasterDetailSplit({
  theme,
  layout,
  master,
  detail,
  fallback,
  breakpoint = MASTER_DETAIL_BREAKPOINT,
  masterWidth = MASTER_PANE_DEFAULT_WIDTH,
  detailMaxWidth = DETAIL_PANE_MAX_WIDTH,
  initialWidth = 0,
  width,
  gap = 16,
  style,
  testID = "master-detail-split",
}: MasterDetailSplitProps) {
  const [measuredWidth, setMeasuredWidth] = useState(initialWidth);

  useEffect(() => {
    if (width === undefined && initialWidth > 0) {
      setMeasuredWidth((prev) => (Math.abs(prev - initialWidth) >= 1 ? initialWidth : prev));
    }
  }, [initialWidth, width]);

  const effectiveWidth =
    typeof width === "number" && Number.isFinite(width) && width > 0
      ? width
      : measuredWidth;
  const isWide = !layout.compact && effectiveWidth >= breakpoint;
  const clampedMasterWidth = clampMasterWidth(masterWidth);

  const handleLayout = (event: LayoutChangeEvent) => {
    if (typeof width === "number" && width > 0) return;
    const nextWidth = event.nativeEvent.layout.width;
    if (Number.isFinite(nextWidth) && Math.abs(nextWidth - measuredWidth) >= 1) {
      setMeasuredWidth(nextWidth);
    }
  };

  return (
    <View testID={testID} onLayout={handleLayout} style={[{ width: "100%", minWidth: 0 }, style]}>
      {isWide ? (
        <View
          testID={`${testID}-wide`}
          style={{
            flexDirection: "row",
            alignItems: "flex-start",
            gap,
            width: "100%",
            minWidth: 0,
          }}
        >
          <View
            testID={`${testID}-master`}
            style={{
              width: clampedMasterWidth,
              flexShrink: 0,
              minWidth: 0,
              borderColor: theme.colors.border,
              borderWidth: 1,
              borderRadius: 12,
              backgroundColor: theme.colors.surface1,
              overflow: "hidden",
            }}
          >
            <ScrollView
              nestedScrollEnabled
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={{ padding: 10, gap: 6 }}
            >
              {master}
            </ScrollView>
          </View>

          <View
            testID={`${testID}-detail`}
            style={{
              flex: 1,
              minWidth: 0,
              maxWidth: detailMaxWidth,
              gap: 12,
            }}
          >
            {detail}
          </View>
        </View>
      ) : (
        <View testID={`${testID}-narrow`} style={{ width: "100%", minWidth: 0, gap: 10 }}>
          {fallback ?? (
            <>
              {master}
              {detail}
            </>
          )}
        </View>
      )}
    </View>
  );
}
