/**
 * Offline host UI primitives re-exported through the real react-native-web
 * runtime. `SidebarRow` is a stub because `inbox/runtime.ts` only imports the
 * screen-id constant from `SidebarEntry.tsx`; the sidebar is not rendered here.
 */
// react-native is esbuild-alias-resolved to the installed react-native-web
// runtime in the offline fixture bundle; tsc does not carry RN types here.
// @ts-expect-error react-native is provided by the bundle alias
export { ScrollView, TextInput } from "react-native";

export function SidebarRow(_props: Record<string, unknown>) {
  return null;
}
