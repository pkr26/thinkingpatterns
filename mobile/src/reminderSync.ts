/**
 * Reconcile local notification scheduling with the stored preference after a settings change or app
 * restart.
 */
import { getReminderPrefs } from "./reminders";
import { assertNotificationOwner, beginNotificationUpdate } from "./notificationOwnership";
import {
  getMeasureReminderPrefs,
  lastMeasureCompletedOn,
  nextMeasureReminderFireTime,
} from "./measureReminders";
import {
  cancelDailyReminder,
  cancelMeasureReminder,
  migrateOrphanedReminderNotifications,
  scheduleDailyReminder,
  scheduleMeasureReminder,
} from "./nativeFeatures";

export async function syncReminderSchedule(userId: string): Promise<boolean> {
  try {
    const owner = beginNotificationUpdate(userId, "daily");
    // The first resync on this version sweeps the pre-stable-id era's orphaned random-id
    // notifications (cancel-all + reschedule from prefs), guarded by a persisted device flag so
    // later boots skip it. Idempotent, never throws, runs before the reconcile below re-establishes
    // the preference's own schedule.
    await migrateOrphanedReminderNotifications(userId, owner);
    const prefs = await getReminderPrefs(userId);
    assertNotificationOwner(owner, "daily");
    // The userId rides the cancel so a fallback cancel-all can re-schedule the surviving measure
    // nudge.
    if (!prefs.enabled) return await cancelDailyReminder(userId, owner);
    return await scheduleDailyReminder(prefs.hour, prefs.minute, owner);
  } catch {
    // A storage or native hiccup must never take a screen down; the next
    // sync point (next app start / next toggle) retries.
    return false;
  }
}

/**
 * Reconcile the measure check-in nudge: opt-in AND cadence decide. The last completion plus the
 * chosen interval determines the next local-evening nudge; a fresh completion replaces an older
 * schedule with its new future date. Disabled or unknown cadence is cancelled. Same call points as
 * the daily sync: preference changes (Settings) and once on session start (store.tsx), plus the
 * Measures screen's success path. The return reports whether a nudge is SCHEDULED right now (false
 * also covers "not available in this build"); never throws.
 */
export async function syncMeasureReminderSchedule(userId: string): Promise<boolean> {
  try {
    const owner = beginNotificationUpdate(userId, "measure");
    const prefs = await getMeasureReminderPrefs(userId);
    assertNotificationOwner(owner, "measure");
    // The userId rides the cancels so a fallback cancel-all can re-schedule the surviving daily
    // reminder.
    if (!prefs.enabled) return await cancelMeasureReminder(userId, owner);
    const last = await lastMeasureCompletedOn(userId);
    assertNotificationOwner(owner, "measure");
    if (last === null) {
      return await cancelMeasureReminder(userId, owner);
    }
    return await scheduleMeasureReminder(nextMeasureReminderFireTime(new Date(), last, prefs.intervalWeeks), owner);
  } catch {
    return false;
  }
}
