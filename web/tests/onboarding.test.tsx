/** Onboarding panels + the per-account completion stamp, and the static
 *  privacy screen. */
import { describe, expect, it, vi } from "vitest";
import { hasSeenOnboarding, markOnboardingSeen, Onboarding } from "../src/views/Onboarding";
import { Privacy } from "../src/views/Privacy";
import { press, render, textOf } from "./helpers/rtr";

describe("onboarding", () => {
  it("advances through the three panels and finishes", async () => {
    const onDone = vi.fn();
    const root = await render(<Onboarding onDone={onDone} />);
    expect(textOf(root)).toContain("A journal that is yours alone");
    expect(textOf(root)).toContain("Step 1 of 3");
    await press(root, "Next");
    expect(textOf(root)).toContain("Start with one entry");
    await press(root, "Next");
    expect(textOf(root)).toContain("You are in control");
    expect(onDone).not.toHaveBeenCalled();
    await press(root, "Start journaling");
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("the generation-fenced completion stamp is per-account and round-trips", async () => {
    expect(await hasSeenOnboarding("onboarding-user-1")).toBe(false);
    await markOnboardingSeen("onboarding-user-1");
    expect(await hasSeenOnboarding("onboarding-user-1")).toBe(true);
    expect(await hasSeenOnboarding("onboarding-user-2")).toBe(false);
  });
});

describe("privacy screen", () => {
  it("states the honest security model and goes back", async () => {
    const onBack = vi.fn();
    const root = await render(<Privacy onBack={onBack} />);
    const text = textOf(root);
    expect(text).toContain("encrypted on this device before they sync");
    expect(text).toContain("read and analyze your journal in memory");
    expect(text).toContain("Changing your password can also send the journal key");
    expect(text).toContain("never what");
    await press(root, "Back");
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});
