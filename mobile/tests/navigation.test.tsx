import { runTestControl } from "./helpers/testControl";
/**
 * AppNavigator tri-state: loading → BootSplash (never a flash of Login over
 * a live session), loggedOut → Login, loggedIn-but-locked → Unlock,
 * unlocked → the four app screens.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityIndicator } from "react-native";

vi.mock("../src/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api/client")>();
  const { makeApiMock, ApiError } = await import("./helpers/apiMock");
  return { ...actual, ApiError, api: makeApiMock() };
});

vi.mock("../src/offlineQueue", () => ({
  prepareQueueRekey: vi.fn(async () => []),
  pendingEntryIds: vi.fn(async () => []),
  abortInFlightFlush: vi.fn(),
  enqueue: vi.fn(async () => {}),
  flushQueue: vi.fn(async () => 0),
  QueueFullError: class QueueFullError extends Error {},
  // The Settings screen's recovery surface reads these on mount.
  rejectedEntryCount: vi.fn(async () => 0),
  requeueRejected: vi.fn(async () => 0),
  quarantinedQueueExists: vi.fn(async () => false),
  hasLegacyQueueRecovery: vi.fn(async () => false),
}));

let sessionState: Record<string, unknown> = { authStatus: "loading", unlocked: false };
vi.mock("../src/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/store")>();
  return {
    ...actual,
    useSession: () => sessionState,
  };
});

const { AppNavigator } = await import("../src/navigation");
const { api } = await import("../src/api/client");
const { takePendingOnboarding, recordOnboardingSeen, clearOnboardingSeen } = await import("../src/onboarding");
const { act, render: renderNavigator, flush, textOf, screenNames, screenOptions } = await import("./helpers/rtr");
const mountedNavigators: Awaited<ReturnType<typeof renderNavigator>>[] = [];
async function render(ui: React.ReactElement) {
  const root = await renderNavigator(ui);
  mountedNavigators.push(root);
  return root;
}
afterEach(async () => {
  await act(async () => { for (const root of mountedNavigators.splice(0)) root.unmount(); });
});
const { resetApi } = await import("./helpers/apiMock");
const { vault } = await import("../src/vault");
const { navigationStub } = await import("./helpers/navigationStackMock");

beforeEach(async () => {
  resetApi(api as never);
  navigationStub.navigate.mockClear();
  navigationStub.popToTop.mockClear();
  navigationStub.replace.mockClear();
  takePendingOnboarding(); // drain any leftover so tests cannot leak into each other
  // The navigator's onboarding gate is derived from the persisted per-account flag — every test
  // starts from a clean, unseen account and seeds "seen" explicitly where it simulates a settled
  // one.
  await clearOnboardingSeen("user-1");
  vault.lock();
  sessionState = { authStatus: "loading", unlocked: false };
});

describe("AppNavigator", () => {
  it("routes foreground and late cold notification taps once when navigation is ready", async () => {
    const { queueNotificationRoute, notifyNavigationReady, takePendingNotificationRoute } = await import("../src/notificationRoute");
    const { navigationRef } = await import("../src/navigation");
    const { act } = await import("./helpers/rtr");
    takePendingNotificationRoute();
    await recordOnboardingSeen("user-1");
    sessionState = { authStatus: "loggedIn", unlocked: true, activeDays: 30, unlockDays: 30 };
    const navigate = vi.fn(); let ready = true;
    navigationRef.current = { isReady: () => ready, navigate };
    const root = await render(<AppNavigator />); await flush();
    await act(async () => queueNotificationRoute("mindpattern-measure-reminder")); await flush();
    expect(navigate).toHaveBeenCalledExactlyOnceWith("Measures");
    await act(async () => notifyNavigationReady()); await flush();
    expect(navigate).toHaveBeenCalledTimes(1);
    ready = false;
    await act(async () => queueNotificationRoute("mindpattern-measure-reminder")); await flush();
    expect(navigate).toHaveBeenCalledTimes(1);
    ready = true;
    await act(async () => notifyNavigationReady()); await flush();
    expect(navigate).toHaveBeenCalledTimes(2);
    await act(async () => root.unmount()); navigationRef.current = null;
  });
  it("shows the boot splash while the saved session resolves", async () => {
    const root = await render(<AppNavigator />);
    await flush();
    // L8: crisis help stays reachable even during the boot gate.
    expect(screenNames(root)).toEqual(["Booting", "Crisis"]);
    expect(root.root.findAllByType(ActivityIndicator)).toHaveLength(1);
    expect(screenOptions(root, "Booting")).toEqual({ headerShown: false });
    // Branded splash (design-system pass): name + calm tagline, themed bg. The tagline is honest
    // copy: "Your patterns. Your keys. Nobody else's." overstated it — the key visits server memory
    // once during a consented analysis.
    expect(textOf(root)).toContain("Fathom");
    expect(textOf(root)).toContain("Your patterns, from your words. Encrypted on this device.");
    const { expectStyle } = await import("./helpers/rtr");
    expectStyle(root, { flex: 1, alignItems: "center", justifyContent: "center", gap: 12 });
    expectStyle(root, { backgroundColor: "#211e1a" });
    expectStyle(root, { fontSize: 28, fontWeight: "700" }); // brand
    expectStyle(root, { color: "#ede8df" }); // brand themed
  });

  it("logged out: the login screen plus crisis access — nothing else", async () => {
    sessionState = { authStatus: "loggedOut", unlocked: false };
    const root = await render(<AppNavigator />);
    await flush();
    expect(screenNames(root)).toEqual(["Login", "Recovery", "Crisis"]);
    expect(textOf(root)).toContain("Fathom");
    expect(screenOptions(root, "Login")).toEqual({ headerShown: false });
    // Crisis is a first-class screen even before sign-in.
    expect(screenOptions(root, "Crisis")).toEqual({ title: "Get help" });
  });

  it("cold restart: logged in but locked lands on the unlock gate, with crisis access", async () => {
    sessionState = { authStatus: "loggedIn", unlocked: false };
    const root = await render(<AppNavigator />);
    await flush();
    expect(screenNames(root)).toEqual(["Unlock", "Crisis"]);
    expect(textOf(root)).toContain("Locked");
    expect(screenOptions(root, "Unlock")).toEqual({ headerShown: false });
    expect(screenOptions(root, "Crisis")).toEqual({ title: "Get help" });
  });

  // The locked state is when users most need help — the affordance is one tap away and never
  // requires unlocking.
  it("the locked state's 'Get help' affordance navigates to Crisis without unlocking", async () => {
    sessionState = { authStatus: "loggedIn", unlocked: false };
    const root = await render(<AppNavigator />);
    await flush();
    const { pressLabel } = await import("./helpers/rtr");
    await pressLabel(root, "Need help now? Crisis resources");
    expect(navigationStub.navigate).toHaveBeenCalledWith("Crisis");
    expect(vault.isUnlocked()).toBe(false);
  });

  it("the logged-out state's 'Get help' affordance navigates to Crisis", async () => {
    sessionState = { authStatus: "loggedOut", unlocked: false };
    const root = await render(<AppNavigator />);
    await flush();
    const { pressLabel } = await import("./helpers/rtr");
    await pressLabel(root, "Need help now? Crisis resources");
    expect(navigationStub.navigate).toHaveBeenCalledWith("Crisis");
  });

  it("unlocked: all app screens are reachable", async () => {
    await recordOnboardingSeen("user-1"); // a settled account: no onboarding
    vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 1), dataKey: Buffer.alloc(32, 2) });
    sessionState = { authStatus: "loggedIn", unlocked: true };
    const root = await render(<AppNavigator />);
    await flush();

    expect(screenNames(root)).toEqual(["Entry", "History", "Insights", "Question", "Settings", "TherapistShare", "Measures", "SafetyPlan", "Privacy", "Crisis"]);
    const text = textOf(root);
    expect(text).toContain("Save entry");
    // The Question screen auto-loads its key-free content on mount: the
    // baseline card (with its caption) is visible without any tap.
    expect(text).toContain("Personal questions appear");
    expect(text).toContain("Save server URL");
    expect(text).toContain("Delete my account and data");
    // Screen titles are the product's navigation contract.
    expect(screenOptions(root, "Entry")).toEqual({ title: "Today" });
    expect(screenOptions(root, "History")).toEqual({ title: "History" });
    expect(screenOptions(root, "Insights")).toEqual({ title: "Patterns" });
    expect(screenOptions(root, "Question")).toEqual({ title: "One question" });
    expect(screenOptions(root, "Settings")).toEqual({ title: "Settings" });
    expect(screenOptions(root, "Privacy")).toEqual({ title: "Privacy" });
    // Crisis help is a first-class screen: offline, always one hop away.
    expect(screenOptions(root, "Crisis")).toEqual({ title: "Get help" });
  });

  it("a session-context re-render keeps the shell screens' component identity (no remount)", async () => {
    vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 1), dataKey: Buffer.alloc(32, 2) });
    sessionState = { authStatus: "loggedIn", unlocked: true };
    const root = await render(<AppNavigator />);
    await flush();
    const componentOf = (name: string): unknown =>
      (root.root
        .findAll((n) => (n.props as { name?: unknown } | undefined)?.name === name)
        .find(() => true)!.props as { component?: unknown }).component;
    const before = ["History", "Insights", "Question", "Settings"].map((n) => [n, componentOf(n)] as const);
    // Any session/active-days context change re-renders AppNavigator; a
    // fresh wrapped identity per render would REMOUNT the screen and destroy
    // its local state (e.g. a History edit draft mid-typing).
    sessionState = { authStatus: "loggedIn", unlocked: true, unlockDays: 45 };
    const { act } = await import("./helpers/rtr");
    await act(async () => {
      root.update(<AppNavigator />);
    });
    await flush();
    for (const [name, component] of before) {
      expect(componentOf(name)).toBe(component);
    }
  });

  // The navigator's screen titles resolve through tr() (nav.* keys) — they were hardcoded English.
  // Under the es locale every mounted title must come back Spanish (catalog parity is enforced
  // separately in tests/i18n.test.tsx).
  it("screen titles resolve in Spanish under the es locale (M-M4)", async () => {
    const { __setLocaleForTests } = await import("../src/strings");
    await recordOnboardingSeen("user-1"); // a settled account: no onboarding
    vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 1), dataKey: Buffer.alloc(32, 2) });
    sessionState = { authStatus: "loggedIn", unlocked: true };
    runTestControl(__setLocaleForTests, "es");
    try {
      const root = await render(<AppNavigator />);
      await flush();
      expect(screenOptions(root, "Entry")).toEqual({ title: "Hoy" });
      expect(screenOptions(root, "History")).toEqual({ title: "Historial" });
      expect(screenOptions(root, "Insights")).toEqual({ title: "Patrones" });
      expect(screenOptions(root, "Question")).toEqual({ title: "Una pregunta" });
      expect(screenOptions(root, "Settings")).toEqual({ title: "Ajustes" });
      expect(screenOptions(root, "TherapistShare")).toEqual({ title: "Mi terapeuta" });
      expect(screenOptions(root, "Measures")).toEqual({ title: "Cuestionarios de bienestar" });
      expect(screenOptions(root, "Privacy")).toEqual({ title: "Privacidad" });
      expect(screenOptions(root, "Crisis")).toEqual({ title: "Ayuda" });
    } finally {
      runTestControl(__setLocaleForTests, "en");
    }

    // Boot-state Crisis titles — and the splash tagline (login.subtitle) —
    // localize as well.
    sessionState = { authStatus: "loading", unlocked: false };
    runTestControl(__setLocaleForTests, "es");
    try {
      const root = await render(<AppNavigator />);
      await flush();
      expect(screenOptions(root, "Crisis")).toEqual({ title: "Ayuda" });
      expect(textOf(root)).toContain("Sus patrones, a partir de sus palabras. Cifrado en este dispositivo.");
    } finally {
      runTestControl(__setLocaleForTests, "en");
    }
  });

  it("a just-registered account lands on onboarding FIRST, before the journal", async () => {
    const { queueOnboarding } = await import("../src/onboarding");
    queueOnboarding(); // what LoginScreen does on a successful register
    vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 1), dataKey: Buffer.alloc(32, 2) });
    sessionState = { authStatus: "loggedIn", unlocked: true };
    const root = await render(<AppNavigator />);
    await flush();

    expect(screenNames(root)).toEqual([
      "Onboarding", "Entry", "History", "Insights", "Question", "Settings", "TherapistShare", "Measures", "SafetyPlan", "Privacy", "Crisis",
    ]);
    expect(screenOptions(root, "Onboarding")).toEqual({ headerShown: false });
    // The first panel is what a brand-new account actually sees.
    expect(textOf(root)).toContain("Write each day");
  });

  it("a plain login or unlock never sees onboarding for an account that completed it", async () => {
    await recordOnboardingSeen("user-1"); // onboarding done on a previous run
    vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 1), dataKey: Buffer.alloc(32, 2) });
    sessionState = { authStatus: "loggedIn", unlocked: true };
    const root = await render(<AppNavigator />);
    await flush();
    expect(screenNames(root)).not.toContain("Onboarding");
    // Even after a previous registration queued it, the flag was consumed
    // by that first transition — re-entering the main flow shows the
    // journal directly (the persisted flag agrees).
  });

  // Backgrounding mid-onboarding locks the vault and consumes the one-shot pending flag — the gate
  // used to re-enter main on the journal with the privacy/13+ panels never shown or completed. The
  // fix re-derives the gate from the persisted hasSeenOnboarding flag.
  it("re-entering main mid-onboarding RESTORES the panels (persisted-flag re-derivation)", async () => {
    const { queueOnboarding } = await import("../src/onboarding");
    queueOnboarding(); // registration queued the panels
    vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 1), dataKey: Buffer.alloc(32, 2) });
    sessionState = { authStatus: "loggedIn", unlocked: true };
    const root = await render(<AppNavigator />);
    await flush();
    expect(screenNames(root)[0]).toBe("Onboarding");

    // The app goes to the background mid-onboarding: the vault locks, the
    // main flow unmounts, the one-shot flag is consumed.
    vault.lock();
    sessionState = { authStatus: "loggedIn", unlocked: false };
    const { act } = await import("./helpers/rtr");
    await act(async () => {
      root.update(<AppNavigator />);
    });
    await flush();
    expect(screenNames(root)).toEqual(["Unlock", "Crisis"]);

    // Re-unlock: the panels come back — not the journal.
    vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 1), dataKey: Buffer.alloc(32, 2) });
    sessionState = { authStatus: "loggedIn", unlocked: true };
    await act(async () => {
      root.update(<AppNavigator />);
    });
    await flush();
    expect(screenNames(root)[0]).toBe("Onboarding");
    expect(textOf(root)).toContain("Write each day");

    // Completing onboarding persists the flag; the NEXT re-entry lands on
    // the journal for good.
    await recordOnboardingSeen("user-1");
    vault.lock();
    sessionState = { authStatus: "loggedIn", unlocked: false };
    await act(async () => {
      root.update(<AppNavigator />);
    });
    vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 1), dataKey: Buffer.alloc(32, 2) });
    sessionState = { authStatus: "loggedIn", unlocked: true };
    await act(async () => {
      root.update(<AppNavigator />);
    });
    await flush();
    expect(screenNames(root)).not.toContain("Onboarding");
  });

  it("a fresh login of an account that never completed onboarding shows it (restart edge)", async () => {
    // No pending flag at all (fresh process): the persisted flag alone
    // decides — the old memory-only gate landed these users on the journal.
    vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 1), dataKey: Buffer.alloc(32, 2) });
    sessionState = { authStatus: "loggedIn", unlocked: true };
    const root = await render(<AppNavigator />);
    await flush();
    expect(screenNames(root)[0]).toBe("Onboarding");
    expect(textOf(root)).toContain("Write each day");
  });

  it("leaving the main flow resets the onboarding gate (a LATER registration can show it again)", async () => {
    await recordOnboardingSeen("user-1"); // the earlier account completed onboarding
    vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 1), dataKey: Buffer.alloc(32, 2) });
    sessionState = { authStatus: "loggedIn", unlocked: true };
    const root = await render(<AppNavigator />);
    await flush();
    expect(screenNames(root)).not.toContain("Onboarding");

    // Sign out: the main branch unmounts; the gate re-arms.
    vault.lock();
    sessionState = { authStatus: "loggedOut", unlocked: false };
    const { act } = await import("./helpers/rtr");
    await act(async () => {
      root.update(<AppNavigator />);
    });
    await flush();
    expect(screenNames(root)).toEqual(["Login", "Recovery", "Crisis"]);

    // A new registration on the same device queues onboarding again.
    const { queueOnboarding } = await import("../src/onboarding");
    queueOnboarding();
    vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 1), dataKey: Buffer.alloc(32, 2) });
    sessionState = { authStatus: "loggedIn", unlocked: true };
    await act(async () => {
      root.update(<AppNavigator />);
    });
    await flush();
    expect(screenNames(root)[0]).toBe("Onboarding");
  });
});

it("names each mounted navigator shell for React diagnostics", async () => {
  const { default: TestRenderer } = await import("react-test-renderer");
  await recordOnboardingSeen("user-1");
  sessionState = { authStatus: "loggedIn", unlocked: true, activeDays: 30, unlockDays: 30 };
  let root: import("react-test-renderer").ReactTestRenderer | undefined;
  try {
    await act(async () => { root = TestRenderer.create(<AppNavigator />); });
    for (const name of ["History", "Insights", "Question", "Settings"]) {
      const screen = root!.root.findAll(node => node.props?.name === name)[0];
      expect(screen?.props.component?.displayName).toBe(`MainShell(${name})`);
    }
  } finally {
    if (root) await act(async () => root!.unmount());
  }
});

it("opens the queued check-in as the initial route on a signed-in cold start before navigation is ready", async () => {
  const { queueNotificationRoute, takePendingNotificationRoute } = await import("../src/notificationRoute");
  const { navigationRef } = await import("../src/navigation");
  const { default: TestRenderer } = await import("react-test-renderer");
  let root: import("react-test-renderer").ReactTestRenderer | undefined;
  const previous = navigationRef.current;
  takePendingNotificationRoute();
  navigationRef.current = { isReady: () => false, navigate: vi.fn() };
  try {
    await recordOnboardingSeen("user-1");
    sessionState = { authStatus: "loggedIn", unlocked: true, activeDays: 30, unlockDays: 30 };
    queueNotificationRoute("mindpattern-measure-reminder");
    await act(async () => { root = TestRenderer.create(<AppNavigator />); });
    expect(screenNames(root!)[0]).toBe("Measures");
    expect(navigationRef.current.navigate).not.toHaveBeenCalled();
  } finally {
    if (root) await act(async () => root!.unmount());
    navigationRef.current = previous;
    takePendingNotificationRoute();
  }
});
