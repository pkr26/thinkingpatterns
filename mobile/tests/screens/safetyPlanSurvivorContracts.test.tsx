import React from "react";
import ReactTestRenderer, { act } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Alert, Text, TextInput, TouchableOpacity } from "react-native";
import { api } from "../../src/api/client";
import { vault } from "../../src/vault";
import { SafetyPlanScreen } from "../../src/screens/SafetyPlanScreen";
import { emptySafetyPlan, loadSafetyPlan, loadSafetyPlanDraft, saveSafetyPlanDraft } from "../../src/safetyPlan";
import { accountStorageKey } from "../../src/accountStorage";
import { installLocalDataKey, waitLocalWriteCommits, __resetLocalKeyLifecycleForTests } from "../../src/localWriteGuard";
import { secureStore, setSecureStoreBackend } from "../../src/secureStore";
import { t } from "../../src/strings";
import { runTestControl } from "../helpers/testControl";
import storage from "../helpers/storageMock";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const USER = "c".repeat(32), KEY = Buffer.alloc(32, 17);
let root: ReturnType<typeof ReactTestRenderer.create> | undefined;
let releases: Array<() => void> = [];
async function flush() {
  await act(async () => { for (let turn = 0; turn < 100; turn++) await Promise.resolve(); });
}
function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  releases.push(release); return { promise, release };
}
async function edit(value: string) {
  const field = root!.root.findAllByType(TextInput).find(node => node.props.accessibilityLabel === "My warning signs");
  expect(field).toBeDefined();
  await act(async () => field!.props.onChangeText(value));
  await flush();
}
async function mount(goBack = () => {}) {
  await act(async () => {
    root = ReactTestRenderer.create(<SafetyPlanScreen navigation={{ goBack, navigate() {} }} />);
  });
  await flush();
}
function showsStatus(message: string): boolean {
  return root!.root.findAllByType(Text).some(node => node.props.children === message);
}
async function save() {
  const action = root!.root.findAllByType(TouchableOpacity).find(node => node.props.accessibilityLabel === "Save my safety plan");
  expect(action).toBeDefined();
  await act(async () => { void action!.props.onPress(); });
  await flush();
}
async function openDiscard() {
  const back = root!.root.findAllByType(TouchableOpacity).find(node => node.props.accessibilityLabel === t("common.back"));
  expect(back).toBeDefined();
  await act(async () => back!.props.onPress());
  const discard = vi.mocked(Alert.alert).mock.lastCall?.[2]?.find(action => action.text === t("safetyplan.discardConfirm"));
  expect(discard?.onPress).toBeTypeOf("function");
  return discard!.onPress!;
}
beforeEach(async () => {
  vi.restoreAllMocks(); storage.__reset(); releases = [];
  runTestControl(setSecureStoreBackend, null);
  runTestControl(__resetLocalKeyLifecycleForTests);
  vault.lock();
  await api.setSession("safety-plan-current-bearer", USER, "safety-plan-current");
  vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 2), dataKey: Buffer.from(KEY) }, USER);
  installLocalDataKey(USER, vault.get().dataKey);
  vi.useFakeTimers();
});
afterEach(async () => {
  for (const release of releases) release(); await flush();
  if (root) { await act(async () => root!.unmount()); root = undefined; }
  await flush(); await waitLocalWriteCommits();
  vi.useRealTimers(); vault.lock(); await api.clearSession(); vi.restoreAllMocks();
});

it("a later edit remains recoverable when an admitted draft write outlives Save and one native retry refuses", async () => {
  await mount();
  const firstDraft = gate(), savedPlan = gate(), write = storage.setItem;
  let draftStarted = false, saveStarted = false, draftWrites = 0;
  vi.spyOn(storage, "setItem").mockImplementation(async (key, value) => {
    if (key === accountStorageKey.safetyPlanDraft(USER)) {
      draftWrites++;
      if (draftWrites === 1) { draftStarted = true; await firstDraft.promise; }
      else if (draftWrites === 2) throw new Error("Native draft space temporarily unavailable");
    }
    if (key === accountStorageKey.safetyPlan(USER)) { saveStarted = true; await savedPlan.promise; }
    await write(key, value);
  });
  await edit("The explicitly saved earlier plan");
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(draftStarted, "an admitted autosave must reach encrypted native persistence").toBe(true);
  await save();
  expect(saveStarted, "the explicit save uses its independent encrypted slot").toBe(true);
  await edit("The newer unfinished plan must remain recoverable");
  savedPlan.release(); await flush();
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  firstDraft.release(); await flush(); await waitLocalWriteCommits(); await flush();
  expect((await loadSafetyPlan(KEY, USER))?.warningSigns).toBe("The explicitly saved earlier plan");
  expect((await loadSafetyPlanDraft(KEY, USER))?.warningSigns).toBe("The newer unfinished plan must remain recoverable");
});

it.each(["installed key change", "vault replacement"] as const)("does not retain a new editor key copy after %s refuses draft ownership", async retirement => {
  await mount();
  const firstDraft = gate();
  const write = storage.setItem;
  let firstWriteStarted = false;
  vi.spyOn(storage, "setItem").mockImplementation(async (key, value) => {
    if (key === accountStorageKey.safetyPlanDraft(USER) && !firstWriteStarted) {
      firstWriteStarted = true;
      await firstDraft.promise;
    }
    await write(key, value);
  });
  await edit("The previously admitted draft");
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(firstWriteStarted).toBe(true);

  await edit("This draft belongs to the retired edit key");
  if (retirement === "installed key change") installLocalDataKey(USER, Buffer.alloc(32, 18));
  else vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 2), dataKey: Buffer.from(KEY) }, USER);
  const from = Buffer.from;
  const copies: Buffer[] = [];
  const tracing = vi.spyOn(Buffer, "from").mockImplementation(((...args: unknown[]) => {
    const result = Reflect.apply(from, Buffer, args) as Buffer;
    if (Buffer.isBuffer(args[0]) && args[0].equals(KEY)) copies.push(result);
    return result;
  }) as typeof Buffer.from);
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(copies.every(copy => !copy.equals(KEY))).toBe(true);
  } finally {
    tracing.mockRestore();
    firstDraft.release();
    await waitLocalWriteCommits();
    await flush();
  }
  expect((await loadSafetyPlanDraft(KEY, USER))?.warningSigns).toBe("The previously admitted draft");
});

it("keeps the draft-restored status visible while an unfinished plan is edited", async () => {
  await saveSafetyPlanDraft(KEY, USER, { ...emptySafetyPlan(), warningSigns: "Earlier notes" });
  await mount();
  const restored = t("safetyplan.draftRestored");
  expect(showsStatus(restored)).toBe(true);
  await edit("Updated notes");
  expect(showsStatus(restored)).toBe(true);
});

it("gives the second save its own status duration after an intervening edit", async () => {
  await mount();
  const saved = t("safetyplan.saved");
  await edit("First edit");
  await save();
  expect(showsStatus(saved)).toBe(true);

  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  await edit("Second edit");
  expect(showsStatus(saved)).toBe(false);
  await save();
  expect(showsStatus(saved)).toBe(true);

  await act(async () => { await vi.advanceTimersByTimeAsync(1_600); });
  expect(showsStatus(saved)).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(showsStatus(saved)).toBe(false);
});

it.each(["save", "back"] as const)("ignores a pending native %s press after the safety-plan editor retires", async action => {
  const goBack = vi.fn();
  const notify = vi.mocked(Alert.alert);
  notify.mockClear();
  await mount(goBack);
  await edit("Unfinished local notes");
  const label = action === "save" ? t("safetyplan.save") : t("common.back");
  const button = root!.root.findAllByType(TouchableOpacity).find(node => node.props.accessibilityLabel === label);
  expect(button).toBeDefined();
  const pendingPress = button!.props.onPress;

  await act(async () => { root!.unmount(); root = undefined; });
  await flush();
  await waitLocalWriteCommits();
  await act(async () => { await pendingPress(); });
  await flush();
  await waitLocalWriteCommits();

  expect((await loadSafetyPlanDraft(KEY, USER))?.warningSigns).toBe("Unfinished local notes");
  expect(await loadSafetyPlan(KEY, USER)).toBeNull();
  expect(goBack).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
});

it("keeps a current hydration loading when a retired draft read settles", async () => {
  const earlier = gate(), current = gate();
  const read = storage.getItem.bind(storage);
  let starts = 0;
  vi.spyOn(storage, "getItem").mockImplementation(async slot => {
    if (slot === accountStorageKey.safetyPlan(USER)) {
      starts++;
      await (starts === 1 ? earlier.promise : current.promise);
    }
    return read(slot);
  });
  const render = (mode: "visible" | "hidden") => (
    <React.Activity mode={mode}><SafetyPlanScreen navigation={{ goBack() {}, navigate() {} }} /></React.Activity>
  );
  await act(async () => { root = ReactTestRenderer.create(render("visible")); });
  await flush();
  expect(starts).toBe(1);
  await act(async () => root!.update(render("hidden")));
  await act(async () => root!.update(render("visible")));
  await flush();
  expect(starts).toBe(2);

  earlier.release();
  await flush();
  expect(root!.root.findAllByType(TextInput)).toHaveLength(0);

  current.release();
  await flush();
  expect(root!.root.findAllByType(TextInput).length).toBeGreaterThan(0);
});

it("an earlier discard confirmation cannot delete a draft edited after reappearance", async () => {
  const goBack = vi.fn();
  const render = (mode: "visible" | "hidden") => (
    <React.Activity mode={mode}><SafetyPlanScreen navigation={{ goBack, navigate() {} }} /></React.Activity>
  );
  await act(async () => { root = ReactTestRenderer.create(render("visible")); });
  await flush();
  await edit("Prior draft");
  const back = root!.root.findAllByType(TouchableOpacity).find(node => node.props.accessibilityLabel === t("common.back"));
  expect(back).toBeDefined();
  await act(async () => back!.props.onPress());
  const discard = vi.mocked(Alert.alert).mock.lastCall?.[2]?.find(action => action.text === t("safetyplan.discardConfirm"));
  expect(discard?.onPress).toBeTypeOf("function");

  await act(async () => root!.update(render("hidden")));
  await flush();
  await act(async () => root!.update(render("visible")));
  await flush();
  await edit("Current draft");
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  await waitLocalWriteCommits();

  await act(async () => { await discard!.onPress!(); });
  await flush();
  expect((await loadSafetyPlanDraft(KEY, USER))?.warningSigns).toBe("Current draft");
  expect(goBack).not.toHaveBeenCalled();
});

it.each(["credential renewal", "vault replacement"] as const)("preserves the current encrypted plan draft after %s retires its discard confirmation", async retirement => {
  const goBack = vi.fn();
  vi.mocked(Alert.alert).mockClear();
  await mount(goBack);
  await edit("Notes in the previous credential scope");
  const discard = await openDiscard();

  if (retirement === "credential renewal") await api.setSession("renewed-safety-plan-bearer", USER, "safety-plan-current");
  else vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 2), dataKey: Buffer.from(KEY) }, USER);
  await saveSafetyPlanDraft(KEY, USER, { ...emptySafetyPlan(), warningSigns: "Notes saved for the current credential" });
  await act(async () => { await discard(); });

  expect((await loadSafetyPlanDraft(KEY, USER))?.warningSigns).toBe("Notes saved for the current credential");
  expect(goBack).not.toHaveBeenCalled();
  expect(Alert.alert).toHaveBeenCalledTimes(1);

  await act(async () => { root!.unmount(); root = undefined; });
  await flush();
  await waitLocalWriteCommits();
  expect((await loadSafetyPlanDraft(KEY, USER))?.warningSigns).toBe("Notes saved for the current credential");
});

it("a retained editor cannot request a discard in a replacement credential scope", async () => {
  const goBack = vi.fn();
  await mount(goBack);
  await edit("Notes retained in the old form");
  await api.setSession("replacement-safety-plan-bearer", USER, "safety-plan-current");
  await saveSafetyPlanDraft(KEY, USER, { ...emptySafetyPlan(), warningSigns: "New credential draft" });

  const discard = await openDiscard();
  await act(async () => { await discard(); });

  expect((await loadSafetyPlanDraft(KEY, USER))?.warningSigns).toBe("New credential draft");
  expect(goBack).not.toHaveBeenCalled();
});

it("an authorized discard removes only the active editor's recoverable draft and leaves the screen", async () => {
  const goBack = vi.fn();
  await mount(goBack);
  await edit("An active draft that the user chooses to discard");
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  await waitLocalWriteCommits();
  expect(await loadSafetyPlanDraft(KEY, USER)).not.toBeNull();

  const discard = await openDiscard();
  await act(async () => { await discard(); });

  expect(await loadSafetyPlanDraft(KEY, USER)).toBeNull();
  expect(goBack).toHaveBeenCalledTimes(1);
});

it("leaves the admitted draft intact if a queued discard loses its editor before reaching storage", async () => {
  const goBack = vi.fn();
  const view = (mode: "visible" | "hidden") => <React.Activity mode={mode}><SafetyPlanScreen navigation={{ goBack, navigate() {} }} /></React.Activity>;
  await act(async () => { root = ReactTestRenderer.create(view("visible")); });
  await flush();
  const writing = gate(), ready = gate();
  const nativeWrite = storage.setItem.bind(storage);
  vi.spyOn(storage, "setItem").mockImplementation(async (slot, value) => {
    if (slot === accountStorageKey.safetyPlanDraft(USER)) {
      ready.release();
      await writing.promise;
    }
    await nativeWrite(slot, value);
  });
  await edit("A draft whose native save was already admitted");
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  await ready.promise;
  const discard = await openDiscard();
  let pending!: Promise<unknown>;
  await act(async () => { pending = Promise.resolve(discard()); });
  await act(async () => root!.update(view("hidden")));

  writing.release();
  await act(async () => { await pending; });
  await waitLocalWriteCommits();

  expect((await loadSafetyPlanDraft(KEY, USER))?.warningSigns).toBe("A draft whose native save was already admitted");
  expect(goBack).not.toHaveBeenCalled();
});

it("a finishing discard cannot acknowledge the plan restored by the newly visible editor", async () => {
  const goBack = vi.fn();
  const view = (mode: "visible" | "hidden") => <React.Activity mode={mode}><SafetyPlanScreen navigation={{ goBack, navigate() {} }} /></React.Activity>;
  await act(async () => { root = ReactTestRenderer.create(view("visible")); });
  await flush();
  await edit("An unsaved plan that the next visible editor will restore");
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  await waitLocalWriteCommits();
  const remove = storage.removeItem.bind(storage), deleting = gate(), ready = gate();
  vi.spyOn(storage, "removeItem").mockImplementation(async slot => {
    if (slot === accountStorageKey.safetyPlanDraft(USER)) {
      ready.release();
      await deleting.promise;
    }
    await remove(slot);
  });
  const discard = await openDiscard();
  let pending!: Promise<unknown>;
  await act(async () => { pending = Promise.resolve(discard()); });
  await ready.promise;
  await act(async () => root!.update(view("hidden")));
  await act(async () => root!.update(view("visible")));
  await flush();
  expect(showsStatus(t("safetyplan.draftRestored"))).toBe(true);

  deleting.release();
  await act(async () => { await pending; });
  vi.mocked(Alert.alert).mockClear();
  await openDiscard();

  expect(goBack).not.toHaveBeenCalled();
});

it("does not queue a clean plan snapshot that could replace an admitted draft", async () => {
  await mount();
  const writing = gate(), ready = gate();
  const nativeWrite = storage.setItem.bind(storage);
  vi.spyOn(storage, "setItem").mockImplementation(async (slot, value) => {
    if (slot === accountStorageKey.safetyPlanDraft(USER)) {
      ready.release();
      await writing.promise;
    }
    await nativeWrite(slot, value);
  });
  await edit("First admitted draft");
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  await ready.promise;
  await edit("");
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  await edit("A later edit with its own debounce interval");

  writing.release();
  await flush();
  await waitLocalWriteCommits();
  await flush();

  expect((await loadSafetyPlanDraft(KEY, USER))?.warningSigns).toBe("First admitted draft");
});

it.each(["open", "suspended", "relocked"] as const)("drops queued draft work after the same account's replacement vault is %s", async replacement => {
  await mount();
  const writing = gate(), ready = gate();
  const nativeWrite = storage.setItem.bind(storage);
  vi.spyOn(storage, "setItem").mockImplementation(async (slot, value) => {
    if (slot === accountStorageKey.safetyPlanDraft(USER)) {
      ready.release();
      await writing.promise;
    }
    await nativeWrite(slot, value);
  });
  await edit("The old editor's already admitted draft");
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  await ready.promise;
  await edit("Notes still awaiting a native write");
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 2), dataKey: Buffer.from(KEY) }, USER, { writeSuspended: replacement === "suspended" });
  if (replacement === "relocked") vault.lock();

  writing.release();
  await flush();
  await waitLocalWriteCommits();
  await flush();

  expect((await loadSafetyPlanDraft(KEY, USER))?.warningSigns).toBe("The old editor's already admitted draft");
});

it("does not publish a pending plan save after the same account replaces its native vault", async () => {
  await mount();
  await edit("Edits approved only for the previous vault");
  const checkedOwner = gate(), admitted = gate();
  const read = secureStore.getItem.bind(secureStore);
  vi.spyOn(secureStore, "getItem").mockImplementation(async slot => {
    const current = await read(slot);
    if (slot === "@mindpattern/user_id") {
      admitted.release();
      await checkedOwner.promise;
    }
    return current;
  });

  await save();
  await admitted.promise;
  vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 2), dataKey: Buffer.from(KEY) }, USER);
  checkedOwner.release();
  await flush();
  await waitLocalWriteCommits();

  expect(await loadSafetyPlan(KEY, USER)).toBeNull();
  expect(showsStatus(t("safetyplan.saved"))).toBe(false);
});
