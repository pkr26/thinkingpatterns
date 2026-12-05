/**
 * Per-account preferences for opt-in local journaling reminders.
 * nativeFeatures.ts schedules notifications and reminderSync.ts reconciles
 * the saved preference with the native schedule.
 *
 * The AsyncStorage record contains only an enabled flag and a local clock
 * time. Invalid or unreadable records use the disabled default. Account
 * erasure removes the record through the shared account-storage registry.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { accountStorageKey } from "./accountStorage";
import { commitReminderPreferenceWrite } from "./reminderPreferences";

export interface ReminderPrefs {
  enabled: boolean;
  /** Local clock hour 0..23. */
  hour: number;
  /** Local clock minute 0..59. */
  minute: number;
}

/** The calm default: 20:00 local — an evening write, never a morning alarm. */
export const DEFAULT_REMINDER_TIME: Readonly<Pick<ReminderPrefs, "hour" | "minute">> = {
  hour: 20,
  minute: 0,
};

/** Disabled until the user opts in — the app never installs a notification
 *  unasked, and onboarding's opt-in row defaults to off. */
export const DEFAULT_REMINDER_PREFS: Readonly<ReminderPrefs> = {
  enabled: false,
  ...DEFAULT_REMINDER_TIME,
};

const key = accountStorageKey.reminders;

/** Full validation of anything read back from storage. null = not a usable
 *  record (absent, unparsable, or hostile). */
function parsePrefs(raw: string | null): ReminderPrefs | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const { enabled, hour, minute } = parsed as Record<string, unknown>;
    if (typeof enabled !== "boolean") return null;
    if (typeof hour !== "number" || !Number.isInteger(hour) || hour < 0 || hour > 23) return null;
    if (typeof minute !== "number" || !Number.isInteger(minute) || minute < 0 || minute > 59) return null;
    return { enabled, hour, minute };
  } catch {
    return null;
  }
}

async function readReminderPrefs(userId: string): Promise<ReminderPrefs> {
  return parsePrefs(await AsyncStorage.getItem(key(userId))) ?? { ...DEFAULT_REMINDER_PREFS };
}

/** The stored preference, or the disabled default when absent/corrupt.
 *  Never throws — Settings and the onboarding row read this on mount. */
export async function getReminderPrefs(userId: string): Promise<ReminderPrefs> {
  try {
    return await readReminderPrefs(userId);
  } catch {
    return { ...DEFAULT_REMINDER_PREFS };
  }
}

async function updatePrefs(userId: string, patch: Partial<ReminderPrefs>): Promise<void> {
  await commitReminderPreferenceWrite(userId, async check => {
    const prefs = await readReminderPrefs(userId);
    check();
    await AsyncStorage.setItem(key(userId), JSON.stringify({ ...prefs, ...patch }));
  });
}

/** Flip the opt-in, preserving the stored time (or the default when none
 *  was ever chosen). Throwing surfaces to the caller as an honest failure —
 *  the UI never pretends a preference was saved when it was not. */
export async function setReminderEnabled(userId: string, enabled: boolean): Promise<void> {
  await updatePrefs(userId, { enabled });
}

/** Choose the reminder time (local clock). The caller validates intent;
 *  this validates range defensively for its own writes. */
export async function setReminderTime(userId: string, hour: number, minute: number): Promise<void> {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return;
  await updatePrefs(userId, { hour, minute });
}

/** Account-deletion hygiene: the preference must not outlive its account. */
export async function clearReminderPrefs(userId: string): Promise<void> {
  await AsyncStorage.removeItem(key(userId));
}

/**
 * PURE: the next LOCAL fire time for a daily H:M reminder — today at H:M
 * when that moment is still (strictly) ahead of `now`, otherwise tomorrow.
 * Exactly-now rolls to tomorrow: a reminder scheduled for the current
 * second has already missed its moment. Local-time semantics throughout —
 * new Date(y, m, d+1, …) crosses month/year boundaries (and DST) the way
 * the user's clock does, never via a UTC 24h offset that lands an hour off.
 */
export function nextReminderFireTime(now: Date, hour: number, minute: number): Date {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
  if (today.getTime() > now.getTime()) return today;
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, hour, minute, 0, 0);
}
