import { runTestControl } from "./helpers/testControl";
/** Control native completion order while using the notification reconciliation adapter. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import storage from "./helpers/storageMock";
import {
  __resetLocalKeyLifecycleForTests, changeLocalSessionOwner, markAccountDeleted,
  freezeLocalKeyWrites, installLocalDataKey, waitLocalWriteCommits, localWriteScopeEpoch,
} from "../src/localWriteGuard";
import { assertNotificationOwner, beginNotificationUpdate, runNotificationCancellation, runOwnedNotification } from "../src/notificationOwnership";

const live = new Set<string>();
const events: string[] = [];
const requestPermission = vi.fn(async () => ({ authorizationStatus: 1 }));
const createChannel = vi.fn(async () => "channel");
const createTriggerNotification = vi.fn(async (notification: { id: string }, _trigger: unknown) => {
  live.add(notification.id); events.push(`create:${notification.id}`); return notification.id;
});
const cancelNotification = vi.fn(async (id: string) => { live.delete(id); events.push(`cancel:${id}`); });
const cancelAllNotifications = vi.fn(async () => { live.clear(); events.push("cancel:all"); });
vi.mock("@notifee/react-native", () => ({
  default: { requestPermission, createChannel, createTriggerNotification, cancelNotification, cancelAllNotifications },
  TriggerType: { TIMESTAMP: 0 }, RepeatFrequency: { DAILY: 1 },
}));
const native = await import("../src/nativeFeatures");
const { syncReminderSchedule, syncMeasureReminderSchedule } = await import("../src/reminderSync");
const { setReminderEnabled, setReminderTime, getReminderPrefs } = await import("../src/reminders");
const { setMeasureReminderEnabled, recordMeasureCompleted, getMeasureReminderPrefs } = await import("../src/measureReminders");
const migrationKey = "@mindpattern/reminder.migration.v2.done";
const dailyId = "mindpattern-daily-reminder";
const measureId = "mindpattern-measure-reminder";
const pendingNativeReceipts = new Set<() => void>();
function deferred<T>() {
  let done!: (value: T) => void;
  const promise = new Promise<T>(finish => { done = finish; });
  const cleanup = () => done(undefined as T);
  pendingNativeReceipts.add(cleanup);
  const resolve = (value: T) => { pendingNativeReceipts.delete(cleanup); done(value); };
  return { promise, resolve };
}
async function seed(user = "a") {
  await setReminderEnabled(user, true);
  await setMeasureReminderEnabled(user, true);
  await recordMeasureCompleted(user, new Date().toISOString().slice(0, 10));
}
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));
beforeEach(async () => {
  runTestControl(__resetLocalKeyLifecycleForTests); changeLocalSessionOwner("a"); storage.__reset();
  await storage.setItem(migrationKey, "1");
  live.clear(); events.length = 0;
  requestPermission.mockReset().mockResolvedValue({ authorizationStatus: 1 });
  createChannel.mockReset().mockResolvedValue("channel");
  createTriggerNotification.mockReset().mockImplementation(async notification => { live.add(notification.id); events.push(`create:${notification.id}`); return notification.id; });
  cancelNotification.mockReset().mockImplementation(async id => { live.delete(id); events.push(`cancel:${id}`); });
  cancelAllNotifications.mockReset().mockImplementation(async () => { live.clear(); events.push("cancel:all"); });
});
afterEach(async () => {
  for (const release of pendingNativeReceipts) release();
  pendingNativeReceipts.clear();
  await tick(); await tick();
  vi.restoreAllMocks();
});

for (const kind of ["daily", "measure"] as const) {
  it(`${kind}: cancellation followed by a newer disable cannot revive an older captured enable`, async () => {
    await seed();
    const slot = kind === "daily" ? "@mindpattern/reminders_a" : "@mindpattern/measure_reminders_a";
    const read = storage.getItem.bind(storage);
    const gate = deferred<void>();
    let captured = false;
    vi.spyOn(storage, "getItem").mockImplementation(async key => {
      const value = await read(key);
      if (key === slot && !captured) { captured = true; await gate.promise; }
      return value;
    });
    const sync = kind === "daily" ? syncReminderSchedule : syncMeasureReminderSchedule;
    const disabled = kind === "daily" ? setReminderEnabled : setMeasureReminderEnabled;
    const old = sync("a");
    await vi.waitFor(() => expect(captured).toBe(true));
    await (kind === "daily" ? native.cancelDailyReminder() : native.cancelMeasureReminder());
    await disabled("a", false);
    await sync("a");
    gate.resolve();
    expect(await old).toBe(false);
    expect(live.has(kind === "daily" ? dailyId : measureId)).toBe(false);
  });
}

it("a queued administrative cancellation superseded for one kind preserves the other live reminder", async () => {
  await seed();
  await syncReminderSchedule("a");
  const permission = deferred<{ authorizationStatus: number }>();
  let entered = false;
  requestPermission.mockImplementationOnce(async () => { entered = true; return permission.promise; });
  const occupied = syncReminderSchedule("a");
  await vi.waitFor(() => expect(entered).toBe(true));
  const oldCancel = native.cancelOriginNotifications();
  await setMeasureReminderEnabled("a", false);
  const newest = syncMeasureReminderSchedule("a");
  permission.resolve({ authorizationStatus: 1 });
  await Promise.all([occupied, oldCancel, newest]);
  expect(live.has(dailyId)).toBe(true);
  expect(live.has(measureId)).toBe(false);
});

it("a queued administrative cancellation cannot remove reminders retained by a renewed same-account session", async () => {
  await seed();
  await syncReminderSchedule("a");
  await syncMeasureReminderSchedule("a");
  const permission = deferred<{ authorizationStatus: number }>();
  let occupied = false;
  requestPermission.mockImplementationOnce(async () => { occupied = true; return permission.promise; });
  const first = syncReminderSchedule("a");
  await vi.waitFor(() => expect(occupied).toBe(true));
  const obsolete = native.cancelOriginNotifications();
  changeLocalSessionOwner("a");
  permission.resolve({ authorizationStatus: 1 });
  await Promise.all([first, obsolete]);
  expect(live.has(dailyId)).toBe(true);
  expect(live.has(measureId)).toBe(true);
});

it("an already-retired queued migration cannot reserve a Native receipt and obstruct the replacement reminder", async () => {
  await seed();
  const permission = deferred<{ authorizationStatus: number }>();
  let occupied = false;
  requestPermission.mockImplementationOnce(async () => { occupied = true; return permission.promise; });
  const first = syncReminderSchedule("a");
  await vi.waitFor(() => expect(occupied).toBe(true));
  const old = native.migrateOrphanedReminderNotifications("a");
  changeLocalSessionOwner("b");
  await storage.setItem("@mindpattern/reminders_b", JSON.stringify({ enabled: true, hour: 19, minute: 0 }));
  const delayedReceipt = deferred<void>();
  let holdDispatch = true;
  const read = storage.getItem.bind(storage);
  vi.spyOn(storage, "getItem").mockImplementation(async key => {
    const value = await read(key);
    // This Native request window closes before the replacement action.
    // A receipt already dispatched during it stays pending independently.
    if (holdDispatch && key === migrationKey) await delayedReceipt.promise;
    return value;
  });
  permission.resolve({ authorizationStatus: 1 });
  await tick(); await tick();
  holdDispatch = false;
  const replacement = syncReminderSchedule("b");
  try {
    await vi.waitFor(() => expect(live.has(dailyId)).toBe(true), { timeout: 1000 });
  } finally {
    delayedReceipt.resolve();
    await Promise.all([first, old, replacement]);
  }
});

it("a superseded daily reconciliation reports refusal while an unrelated admitted Native action is still pending", async () => {
  await seed();
  const receipt = deferred<void>();
  let captured = false;
  const read = storage.getItem.bind(storage);
  vi.spyOn(storage, "getItem").mockImplementation(async key => {
    const value = await read(key);
    if (!captured && key === "@mindpattern/reminders_a") { captured = true; await receipt.promise; }
    return value;
  });
  let refusalPublished = false;
  // Settings' concrete capability consumer uses !scheduled.
  const old = syncReminderSchedule("a").then(value => { refusalPublished = !value; });
  await vi.waitFor(() => expect(captured).toBe(true));
  const permission = deferred<{ authorizationStatus: number }>();
  let occupied = false;
  requestPermission.mockImplementationOnce(async () => { occupied = true; return permission.promise; });
  const newest = syncReminderSchedule("a");
  await vi.waitFor(() => expect(occupied).toBe(true));
  receipt.resolve();
  try {
    await vi.waitFor(() => expect(refusalPublished).toBe(true), { timeout: 1000 });
    expect(live.has(dailyId)).toBe(false);
  } finally {
    permission.resolve({ authorizationStatus: 1 });
    await Promise.all([old, newest]);
  }
});

it("a superseded measure preference does not wait for a Native cadence receipt it no longer owns", async () => {
  await seed();
  const prefsReceipt = deferred<void>(), cadenceReceipt = deferred<void>();
  let captured = false, holdCadence = false;
  const read = storage.getItem.bind(storage);
  vi.spyOn(storage, "getItem").mockImplementation(async key => {
    const value = await read(key);
    if (!captured && key === "@mindpattern/measure_reminders_a") { captured = true; await prefsReceipt.promise; }
    if (holdCadence && key === "@mindpattern/last_measure_a") await cadenceReceipt.promise;
    return value;
  });
  let settled = false;
  const old = syncMeasureReminderSchedule("a").then(() => { settled = true; });
  await vi.waitFor(() => expect(captured).toBe(true));
  await setMeasureReminderEnabled("a", false);
  await syncMeasureReminderSchedule("a");
  holdCadence = true;
  prefsReceipt.resolve();
  try {
    await vi.waitFor(() => expect(settled).toBe(true), { timeout: 1000 });
    expect(live.has(measureId)).toBe(false);
  } finally { cadenceReceipt.resolve(); await old; }
});

it("a superseded measure cadence reports refusal without waiting behind unrelated Native work", async () => {
  await seed();
  const permission = deferred<{ authorizationStatus: number }>();
  let occupied = false;
  requestPermission.mockImplementationOnce(async () => { occupied = true; return permission.promise; });
  const first = syncReminderSchedule("a");
  await vi.waitFor(() => expect(occupied).toBe(true));
  const receipt = deferred<void>();
  let captured = false;
  const read = storage.getItem.bind(storage);
  vi.spyOn(storage, "getItem").mockImplementation(async key => {
    const value = await read(key);
    if (!captured && key === "@mindpattern/last_measure_a") { captured = true; await receipt.promise; }
    return value;
  });
  let settled = false;
  const old = syncMeasureReminderSchedule("a").then(() => { settled = true; });
  await vi.waitFor(() => expect(captured).toBe(true));
  await setMeasureReminderEnabled("a", false);
  const newest = syncMeasureReminderSchedule("a");
  receipt.resolve();
  try {
    await vi.waitFor(() => expect(settled).toBe(true), { timeout: 1000 });
    expect(live.has(measureId)).toBe(false);
  } finally {
    permission.resolve({ authorizationStatus: 1 });
    await Promise.all([first, old, newest]);
  }
});

for (const kind of ["daily", "measure"] as const) {
  const slot = kind === "daily" ? "@mindpattern/reminders_a" : "@mindpattern/measure_reminders_a";
  const setEnabled = kind === "daily" ? setReminderEnabled : setMeasureReminderEnabled;
  const getPrefs = kind === "daily" ? getReminderPrefs : getMeasureReminderPrefs;
  const sync = kind === "daily" ? syncReminderSchedule : syncMeasureReminderSchedule;

  it(`${kind}: overlapping preference writes cannot let an older enable override the newest disable`, async () => {
    await recordMeasureCompleted("a", new Date().toISOString().slice(0, 10));
    const wait = deferred<void>();
    const originalRead = storage.getItem.bind(storage);
    let held = false;
    vi.spyOn(storage, "getItem").mockImplementation(async key => {
      const value = await originalRead(key);
      if (key === slot && !held) { held = true; await wait.promise; }
      return value;
    });
    const oldEnable = setEnabled("a", true).then(() => sync("a"));
    await vi.waitFor(() => expect(held).toBe(true));
    const latestDisable = setEnabled("a", false).then(() => sync("a"));
    await tick();
    wait.resolve();
    await Promise.all([oldEnable, latestDisable]);
    expect((await getPrefs("a")).enabled).toBe(false);
    expect(live.size).toBe(0);
  });

  for (const retirement of ["session", "key"] as const) {
    it(`${kind}: a preference read admitted before ${retirement} retirement cannot write into its replacement`, async () => {
      const wait = deferred<void>();
      const originalRead = storage.getItem.bind(storage);
      let held = false;
      vi.spyOn(storage, "getItem").mockImplementation(async key => {
        const value = await originalRead(key);
        if (key === slot && !held) { held = true; await wait.promise; }
        return value;
      });
      const update = setEnabled("a", true);
      // Observe rejection immediately to keep delayed ownership failure handled.
      const outcome = update.then(() => "written", () => "retired");
      await vi.waitFor(() => expect(held).toBe(true));
      if (retirement === "session") { changeLocalSessionOwner(null); changeLocalSessionOwner("a"); }
      else { freezeLocalKeyWrites("a"); installLocalDataKey("a", Buffer.alloc(32, 9)); }
      wait.resolve();
      expect(await outcome).toBe("retired");
      expect(await storage.getItem(slot)).toBeNull();
    });
  }
}

for (const kind of ["daily", "measure"] as const) {
  for (const boundary of ["permission", "channel", "cancel"] as const) {
    it(`${kind}: retirement during ${boundary} drains before final cancellation and never dispatches a late create`, async () => {
      await seed();
      const wait = deferred<void>();
      const seam = boundary === "permission" ? requestPermission : boundary === "channel" ? createChannel : cancelNotification;
      if (boundary === "permission") requestPermission.mockImplementationOnce(async () => { await wait.promise; return { authorizationStatus: 1 }; });
      if (boundary === "channel") createChannel.mockImplementationOnce(async () => { await wait.promise; return "channel"; });
      if (boundary === "cancel") cancelNotification.mockImplementationOnce(async () => { await wait.promise; });
      const work = kind === "daily" ? syncReminderSchedule("a") : syncMeasureReminderSchedule("a");
      await vi.waitFor(() => expect(seam).toHaveBeenCalledTimes(1));
      markAccountDeleted("a"); changeLocalSessionOwner(null);
      let drained = false;
      const drain = waitLocalWriteCommits("a").then(() => { drained = true; });
      const cancel = native.cancelOriginNotifications();
      await tick();
      expect(drained).toBe(false);
      expect(cancelAllNotifications).not.toHaveBeenCalled();
      wait.resolve();
      await expect(work).resolves.toBe(false);
      await drain; await expect(cancel).resolves.toBe(true);
      expect(createTriggerNotification).not.toHaveBeenCalled();
      expect(live.size).toBe(0);
      expect(events.at(-1)).toBe("cancel:all");
    });
  }
}

describe("native work already dispatched", () => {
  it("deletion waits for a pending native create, then removes the late result", async () => {
    await seed();
    const wait = deferred<void>();
    createTriggerNotification.mockImplementationOnce(async notification => {
      await wait.promise; live.add(notification.id); events.push(`create:${notification.id}`); return notification.id;
    });
    const work = syncReminderSchedule("a");
    await vi.waitFor(() => expect(createTriggerNotification).toHaveBeenCalledTimes(1));
    markAccountDeleted("a"); changeLocalSessionOwner(null);
    let done = false;
    const cleanup = (async () => {
      await waitLocalWriteCommits("a");
      await Promise.all([native.cancelDailyReminder(), native.cancelMeasureReminder()]);
      done = true;
    })();
    await tick(); expect(done).toBe(false);
    wait.resolve();
    await expect(work).resolves.toBe(false); await cleanup;
    expect(live.size).toBe(0);
    expect(events.indexOf(`create:${dailyId}`)).toBeLessThan(events.lastIndexOf(`cancel:${dailyId}`));
  });

  it("the full account-erasure pipeline drains pending work and leaves neither reminder nor a cleanup retry", async () => {
    const { api } = await import("../src/api/client");
    const { eraseDeletedAccountLocals } = await import("../src/accountErasure");
    const user = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    await api.setSession("synthetic-local-test-session", user, "synthetic-test-account");
    await seed(user);
    const wait = deferred<void>();
    requestPermission.mockImplementationOnce(async () => { await wait.promise; return { authorizationStatus: 1 }; });
    const work = syncReminderSchedule(user);
    await vi.waitFor(() => expect(requestPermission).toHaveBeenCalled());
    const epoch = localWriteScopeEpoch();
    let completed = false;
    const erasure = eraseDeletedAccountLocals(user, "synthetic-test-account").then(result => { completed = true; return result; });
    try {
      await vi.waitFor(() => expect(localWriteScopeEpoch()).toBeGreaterThan(epoch));
      expect(completed).toBe(false);
    } finally { wait.resolve(); }
    await expect(work).resolves.toBe(false);
    await expect(erasure).resolves.toEqual([]);
    expect(await api.getUserId()).toBeNull();
    expect(live.size).toBe(0);
    expect(createTriggerNotification).not.toHaveBeenCalled();
    expect((await storage.getAllKeys()).some(key => key.startsWith("@mindpattern/erasure.v1."))).toBe(false);
  });

  it("a new account owns the final schedule, even when old permission and a queued old cancellation finish later", async () => {
    await seed();
    const wait = deferred<void>();
    requestPermission.mockImplementationOnce(async () => { await wait.promise; return { authorizationStatus: 1 }; });
    const oldWork = syncReminderSchedule("a");
    await vi.waitFor(() => expect(requestPermission).toHaveBeenCalled());
    changeLocalSessionOwner(null);
    const oldCancel = native.cancelOriginNotifications();
    changeLocalSessionOwner("b");
    await setReminderEnabled("b", true); await setReminderTime("b", 7, 45);
    const newWork = syncReminderSchedule("b");
    wait.resolve();
    await expect(oldWork).resolves.toBe(false);
    await expect(oldCancel).resolves.toBe(false);
    await expect(newWork).resolves.toBe(true);
    expect(cancelAllNotifications).not.toHaveBeenCalled();
    expect(createTriggerNotification).toHaveBeenCalledTimes(1);
    const trigger = createTriggerNotification.mock.calls[0]![1] as { timestamp: number };
    expect(new Date(trigger.timestamp).getHours()).toBe(7);
    expect(new Date(trigger.timestamp).getMinutes()).toBe(45);
    expect(live).toEqual(new Set([dailyId]));
  });

  it("the latest disabled preference supersedes an earlier pending enable", async () => {
    await seed();
    const wait = deferred<void>();
    requestPermission.mockImplementationOnce(async () => { await wait.promise; return { authorizationStatus: 1 }; });
    const enabled = syncReminderSchedule("a");
    await vi.waitFor(() => expect(requestPermission).toHaveBeenCalled());
    await setReminderEnabled("a", false);
    const disabled = syncReminderSchedule("a");
    wait.resolve();
    await expect(enabled).resolves.toBe(false); await expect(disabled).resolves.toBe(true);
    expect(createTriggerNotification).not.toHaveBeenCalled(); expect(live.size).toBe(0);
    expect(events.at(-1)).toBe(`cancel:${dailyId}`);
  });

  it("unfreezing after rekey cannot revive a permit captured before the key generation changed", async () => {
    await seed();
    const wait = deferred<void>();
    requestPermission.mockImplementationOnce(async () => { await wait.promise; return { authorizationStatus: 1 }; });
    const oldWork = syncMeasureReminderSchedule("a");
    await vi.waitFor(() => expect(requestPermission).toHaveBeenCalled());
    freezeLocalKeyWrites("a"); installLocalDataKey("a", Buffer.alloc(32, 7));
    wait.resolve(); await expect(oldWork).resolves.toBe(false);
    expect(createTriggerNotification).not.toHaveBeenCalled();
    await expect(syncMeasureReminderSchedule("a")).resolves.toBe(true);
    expect(live).toEqual(new Set([measureId]));
  });
});

describe("migration and sibling restoration", () => {
  it("migration cannot restore siblings or commit its flag after retirement during its cancel-all", async () => {
    await seed(); await storage.removeItem(migrationKey);
    const wait = deferred<void>();
    cancelAllNotifications.mockImplementationOnce(async () => { await wait.promise; live.clear(); });
    const work = native.migrateOrphanedReminderNotifications("a");
    await vi.waitFor(() => expect(cancelAllNotifications).toHaveBeenCalled());
    changeLocalSessionOwner(null);
    const cleanup = native.cancelOriginNotifications();
    wait.resolve(); await work; await cleanup;
    expect(createTriggerNotification).not.toHaveBeenCalled();
    expect(await storage.getItem(migrationKey)).toBeNull();
  });

  it("a fallback sibling restore stops at a late permission result after account retirement", async () => {
    await seed();
    const mod = await import("@notifee/react-native") as unknown as { default: Record<string, unknown> };
    const perId = mod.default.cancelNotification;
    delete mod.default.cancelNotification;
    try {
      const wait = deferred<void>();
      requestPermission.mockImplementationOnce(async () => { await wait.promise; return { authorizationStatus: 1 }; });
      const work = native.cancelDailyReminder("a");
      await vi.waitFor(() => expect(requestPermission).toHaveBeenCalled());
      changeLocalSessionOwner(null);
      const cleanup = native.cancelOriginNotifications();
      wait.resolve(); await expect(work).resolves.toBe(false); await cleanup;
      expect(createTriggerNotification).not.toHaveBeenCalled(); expect(live.size).toBe(0);
    } finally { mod.default.cancelNotification = perId; }
  });

  it("concurrent current-owner daily and measure syncs, including migration, retain both schedules", async () => {
    await seed(); await storage.removeItem(migrationKey);
    await expect(Promise.all([syncReminderSchedule("a"), syncMeasureReminderSchedule("a")])).resolves.toEqual([true, true]);
    expect(live).toEqual(new Set([dailyId, measureId]));
    expect(cancelAllNotifications).toHaveBeenCalledTimes(1);
    expect(await storage.getItem(migrationKey)).toBe("1");
  });

  it("a caller cannot reuse an earlier daily intent after a new daily reconciliation", async () => {
    const stale = beginNotificationUpdate("a", "daily");
    const current = beginNotificationUpdate("a", "daily");
    await expect(native.scheduleDailyReminder(8, 0, stale)).resolves.toBe(false);
    expect(requestPermission).not.toHaveBeenCalled();
    await expect(native.scheduleDailyReminder(9, 0, current)).resolves.toBe(true);
    expect(createTriggerNotification).toHaveBeenCalledTimes(1);

    expect(() => assertNotificationOwner(stale, "daily"), "the exported stale reminder assertion preserves its public Error message")
      .toThrow("The reminder preference changed");

    const queued = deferred<void>();
    const released = deferred<void>();
    const blocker = runOwnedNotification(beginNotificationUpdate("a", "daily"), async () => {
      queued.resolve();
      await released.promise;
      return 0;
    });
    const blockerOutcome = blocker.then(
      value => ({ status: "fulfilled" as const, value }),
      error => ({ status: "rejected" as const, message: error instanceof Error ? error.message : String(error) }),
    );
    let cancellationOutcome: Promise<unknown> | null = null;
    try {
      await Promise.race([
        queued.promise,
        blockerOutcome.then(() => { throw new Error("The public notification lane did not reach its admitted callback"); }),
      ]);
      const caller = vi.fn(async () => true);
      const cancellation = runNotificationCancellation(["daily"], caller);
      const outcome = cancellation.then(
        value => ({ status: "fulfilled" as const, value }),
        error => ({ status: "rejected" as const, message: error instanceof Error ? error.message : String(error) }),
      );
      cancellationOutcome = outcome;
      beginNotificationUpdate("a", "daily");
      released.resolve();
      expect(await blockerOutcome).toEqual({ status: "fulfilled", value: 0 });
      expect(await outcome, "a retired exported cancellation preserves its Error message and refuses before invoking the public callback")
        .toEqual({ status: "rejected", message: "The notification cancellation belongs to a retired session" });
      expect(caller).not.toHaveBeenCalled();
    } finally {
      released.resolve();
      await Promise.allSettled(cancellationOutcome ? [blockerOutcome, cancellationOutcome] : [blockerOutcome]);
    }
  });
});
