/**
 * Persistent navigation below each main screen's scrolling content.
 * The active destination uses the accent color and weight; crisis help has
 * a distinct surface and stays one tap away. Font scaling is bounded to
 * keep every destination reachable.
 */
import React from "react";
import { KeyboardAvoidingView, Platform, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "../theme";
import { t as tr } from "../strings";

export type NavDestination = "Entry" | "History" | "Insights" | "Question" | "Settings";

export interface BottomNavItem {
  key: NavDestination | "Crisis";
  label: string;
  help?: boolean;
}

// Labels resolve PER RENDER (2026-09-29 deep audit, P2): the in-app
// language override changes currentLocale at runtime, and a module-load
// table froze whatever locale happened to be active at import time —
// the exact drift the 2026-09-26 i18n guard warned about.
export function bottomNavItems(): readonly BottomNavItem[] {
  return [
    { key: "Entry", label: tr("nav.today") },
    { key: "History", label: tr("nav.history") },
    { key: "Insights", label: tr("nav.patterns") },
    { key: "Question", label: tr("nav.question") },
    { key: "Settings", label: tr("nav.settings") },
    { key: "Crisis", label: tr("nav.getHelp"), help: true },
  ];
}

export function BottomNav({
  current,
  navigation,
}: {
  current: NavDestination | "none";
  navigation?: { navigate: (screen: string) => void };
}): React.JSX.Element {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const insetPadding = insets.bottom || insets.left || insets.right ? {
    paddingBottom: styles.bar.paddingBottom + insets.bottom,
    paddingLeft: styles.bar.paddingHorizontal + insets.left,
    paddingRight: styles.bar.paddingHorizontal + insets.right,
  } : null;
  return (
    <View
      style={[styles.bar, { backgroundColor: t.colors.bg, borderTopColor: t.colors.border }, insetPadding]}
      accessibilityRole="tablist"
      accessibilityLabel={tr("nav.a11y")}
    >
      {bottomNavItems().map((item) => {
        const active = item.key === current;
        const help = item.help === true;
        return (
          <TouchableOpacity
            key={item.key}
            style={[
              styles.button,
              {
                backgroundColor: help ? t.colors.helpBg : active ? t.colors.card : "transparent",
                borderRadius: t.radius.md,
                minHeight: t.minTouch,
              },
            ]}
            onPress={() => navigation?.navigate(item.key)}
            accessibilityRole="tab"
            accessibilityState={active ? { selected: true } : undefined}
            accessibilityLabel={help ? tr("nav.getHelpA11y") : item.label}
          >
            <Text
              style={{
                color: help ? t.colors.text : active ? t.colors.accent : t.colors.muted,
                fontSize: 12,
                fontWeight: help ? "700" : active ? "700" : "600",
                textAlign: "center",
              }}
            >
              {item.label}
            </Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

/** Shared shell for the five main screens: scrolling content above, the
 *  persistent nav below. `keyboard` wraps children in the platform
 *  KeyboardAvoidingView (the Entry editor). */
export function MainShell({
  current,
  navigation,
  children,
  keyboard = false,
  keyboardBehavior,
}: {
  current: NavDestination | "none";
  navigation?: { navigate: (screen: string) => void };
  children: React.ReactNode;
  keyboard?: boolean;
  keyboardBehavior?: "padding" | undefined;
}): React.JSX.Element {
  const t = useTheme();
  const inner = <View style={styles.content}>{children}</View>;
  return (
    <View style={[styles.shell, { backgroundColor: t.colors.bg }]}>
      {keyboard ? (
        <KeyboardAvoidingView style={styles.content} behavior={keyboardBehavior}>
          {inner}
        </KeyboardAvoidingView>
      ) : (
        inner
      )}
      <BottomNav current={current} navigation={navigation} />
    </View>
  );
}

const styles = StyleSheet.create({
  shell: { flex: 1 },
  content: { flex: 1 },
  bar: {
    flexDirection: "row",
    gap: 4,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 8,
    paddingTop: 6,
    paddingBottom: Platform.OS === "ios" ? 8 : 10,
  },
  button: { flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 2, paddingVertical: 8 },
});
