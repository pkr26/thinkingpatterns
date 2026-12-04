/**
 * Track onboarding separately for each account. Registration marks it pending, and completion
 * persists so signing in or unlocking can resume at the correct screen.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { accountStorageKey } from "./accountStorage";
import { commitActiveAccountWrite } from "./localWriteGuard";

const key = accountStorageKey.onboardingSeen;

// Persist the panel index alongside completion so an interrupted onboarding session resumes where
// the user left it.
const LEGACY_PANEL_INDEX_KEY = "@mindpattern/onboarding_panel";

let pending = false;

export async function saveOnboardingPanel(index: number, userId: string): Promise<void> {
  try {
    await commitActiveAccountWrite(userId, () => AsyncStorage.setItem(accountStorageKey.onboardingPanel(userId), String(index)));
  } catch {
    // Storage pressure: the resume position is a nicety, never a crash —
    // the fail-safe direction is showing a dismissed panel once more.
  }
}

export async function loadOnboardingPanel(panelCount: number, userId: string): Promise<number> {
  try {
    const slot = accountStorageKey.onboardingPanel(userId);
    let raw = await AsyncStorage.getItem(slot);
    if (raw === null) {
      const legacy = await AsyncStorage.getItem(LEGACY_PANEL_INDEX_KEY);
      if (legacy !== null) {
        await commitActiveAccountWrite(userId, () => AsyncStorage.setItem(slot, legacy));
        await AsyncStorage.removeItem(LEGACY_PANEL_INDEX_KEY);
        raw = legacy;
      }
    }
    const parsed = Number.parseInt(raw ?? "0", 10);
    return Number.isInteger(parsed) && parsed > 0 && parsed < panelCount ? parsed : 0;
  } catch {
    return 0;
  }
}

/** Mirror of the persisted flag for the LAST account it was resolved for
 *  (null = not resolved yet in this process). */
let seenMemo: { userId: string; seen: boolean } | null = null;

/** Mark that THIS session just created its account — the navigator routes
 *  the first render of the main flow through onboarding. */
export function queueOnboarding(): void {
  pending = true;
}

/** One-shot read: true exactly once per queueOnboarding() call, so a later
 *  login inside the same session can never trigger onboarding. */
export function takePendingOnboarding(): boolean {
  const wasPending = pending;
  pending = false;
  return wasPending;
}

/** Reads STORAGE as the source of truth and refreshes the mirror on
 *  success. The mirror is deliberately NOT consulted here: a memo-first
 *  read would go stale against external storage changes and would defeat
 *  the failure semantics callers rely on (a broken store must REJECT, not
 *  silently answer from memory — OnboardingScreen fails toward showing,
 *  the navigator fails toward seen, both from the rejection). */
export async function hasSeenOnboarding(userId: string): Promise<boolean> {
  const seen = (await AsyncStorage.getItem(key(userId))) !== null;
  seenMemo = { userId, seen };
  return seen;
}

/**
 * Synchronous read of the in-memory mirror: the persisted answer for THIS account when it has been
 * resolved this process, else null. This is the navigator's render-time gate input — null means
 * "not known yet", which the navigator treats as seen rather than guessing.
 */
export function onboardingSeenCached(userId: string): boolean | null {
  return seenMemo?.userId === userId ? seenMemo.seen : null;
}

/** Completion keeps the mirror live so a lock/unlock cycle in the SAME
 *  session cannot re-derive "unseen" and lecture twice. */
export async function recordOnboardingSeen(userId: string): Promise<void> {
  await commitActiveAccountWrite(userId, async () => {
    await AsyncStorage.setItem(key(userId), "1");
    await AsyncStorage.removeItem(accountStorageKey.onboardingPanel(userId)).catch(() => {});
    seenMemo = { userId, seen: true };
  });
}

/** Account-deletion hygiene: the flag must not outlive its account. */
export async function clearOnboardingSeen(userId: string): Promise<void> {
  await AsyncStorage.removeItem(key(userId));
  await AsyncStorage.removeItem(accountStorageKey.onboardingPanel(userId)).catch(() => {});
  await AsyncStorage.removeItem(LEGACY_PANEL_INDEX_KEY).catch(() => {});
  if (seenMemo?.userId === userId) seenMemo = null; // next read hits storage
}
