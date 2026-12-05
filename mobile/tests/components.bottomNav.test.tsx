/**
 * BottomNav + MainShell: the persistent navigation.
 *
 * Pins: all six destinations always render (crisis help is one tap from every main screen — the
 * navigation contract), the active tab carries selection state, taps navigate, and the bar's
 * styling matches the design system.
 */
import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";

const navigate = vi.fn();

const { BottomNav, bottomNavItems, MainShell } = await import("../src/components/BottomNav");
const { Text, View } = await import("react-native");
const { render, textOf, touchableByLabel, pressLabel } = await import("./helpers/rtr");
const { SafeAreaInsetsContext } = await import("./helpers/safeAreaMock");

describe("BottomNav", () => {
  it("always renders all six destinations, Get help last", async () => {
    const labels = bottomNavItems().map((i) => i.label);
    expect(labels).toEqual(["Today", "History", "Patterns", "Question", "Settings", "Get help"]);
    const root = await render(<BottomNav current="Entry" navigation={{ navigate }} />);
    for (const label of labels) {
      expect(textOf(root)).toContain(label);
    }
  });

  it("marks the current destination selected (accessibility tab state)", async () => {
    const root = await render(<BottomNav current="History" navigation={{ navigate }} />);
    expect(touchableByLabel(root, "History").props.accessibilityState).toEqual({ selected: true });
    expect(touchableByLabel(root, "Patterns").props.accessibilityState).toBeUndefined();
  });

  it("navigates on tap", async () => {
    const root = await render(<BottomNav current="Entry" navigation={{ navigate }} />);
    await pressLabel(root, "Patterns");
    expect(navigate).toHaveBeenCalledWith("Insights");
    touchableByLabel(root, "Get help").props.onPress();
    expect(navigate).toHaveBeenCalledWith("Crisis");
  });

  it("the help action keeps its distinct surface and weight", async () => {
    const { allStyles } = await import("./helpers/rtr");
    const root = await render(<BottomNav current="none" navigation={{ navigate }} />);
    expect(allStyles(root).some((s) => s.backgroundColor === "#1c1915")).toBe(true); // helpBg
  });

  it("current='none' selects nothing", async () => {
    const root = await render(<BottomNav current="none" navigation={{ navigate }} />);
    expect(textOf(root)).toContain("Today"); // renders without selection
    expect(touchableByLabel(root, "Today").props.accessibilityState).toBeUndefined();
  });

  it("moves tabs inside the bottom and lateral system safe areas", async () => {
    let root!: ReturnType<typeof TestRenderer.create>;
    await act(async () => {
      root = TestRenderer.create(
        <SafeAreaInsetsContext.Provider value={{ top: 16, left: 7, right: 9, bottom: 32 }}>
          <BottomNav current="History" navigation={{ navigate }} />
        </SafeAreaInsetsContext.Provider>,
      );
    });
    try {
      const bar = root.root.findAllByType(View).find(view => view.props.accessibilityRole === "tablist");
      expect(Object.assign({}, ...bar!.props.style)).toMatchObject({
        paddingBottom: 40, paddingLeft: 15, paddingRight: 17,
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each([
    { top: 0, left: 0, right: 0, bottom: 34, paddingBottom: 42, paddingLeft: 8 },
    { top: 0, left: 47, right: 0, bottom: 0, paddingBottom: 8, paddingLeft: 55 },
  ])("keeps the tabs clear of an isolated bottom or left native inset ($bottom, $left)", async ({ paddingBottom, paddingLeft, ...insets }) => {
    let root!: ReturnType<typeof TestRenderer.create>;
    await act(async () => {
      root = TestRenderer.create(
        <SafeAreaInsetsContext.Provider value={insets}>
          <BottomNav current="History" navigation={{ navigate }} />
        </SafeAreaInsetsContext.Provider>,
      );
    });
    try {
      const bar = root.root.findAllByType(View).find(view => view.props.accessibilityRole === "tablist");
      expect(bar).toBeDefined();
      expect(Object.assign({}, ...bar!.props.style)).toMatchObject({ paddingBottom, paddingLeft });
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("MainShell", () => {
  it("renders children above the persistent bar", async () => {
    const root = await render(
      <MainShell current="Settings" navigation={{ navigate }}>
        <Text>screen content</Text>
      </MainShell>,
    );
    expect(textOf(root)).toContain("screen content");
    expect(textOf(root)).toContain("Today");
    expect(textOf(root)).toContain("Settings");
  });
});
