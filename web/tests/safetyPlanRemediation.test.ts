import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import { kv, setKvBackendForTests, StorageReadError } from "../src/kvstore";
import { clearSafetyPlan, EMPTY_SAFETY_PLAN, loadSafetyPlan, rewrapSafetyPlan, saveSafetyPlan } from "../src/safetyPlan";
import { vault } from "../src/vault";
import { memoryKvBackend } from "./helpers/api";

const account = "plan-storage-contract";
const slot = "mindpattern.safetyPlan." + account;
const dataKey = () => new Uint8Array(32).fill(39);
const plan = { ...EMPTY_SAFETY_PLAN, coping: "Take a walk with a friend" };

beforeEach(() => {
  setKvBackendForTests(memoryKvBackend());
  vault.unlock({ authKey: dataKey(), dataKey: dataKey() }, account);
});

afterEach(() => {
  vault.lock();
  setKvBackendForTests(null);
});

it("round-trips the authored safety plan through the account's encrypted slot", async () => {
  const saved = await saveSafetyPlan(dataKey(), account, plan).then(() => true, (error: unknown) => error);
  expect(saved).toBe(true);
  const ciphertext = await kv.getItem(slot);
  expect(ciphertext).toEqual(expect.any(String));
  expect(ciphertext).not.toContain(plan.coping);
  expect(await loadSafetyPlan(dataKey(), account).catch((error: unknown) => error)).toEqual(plan);
});

it("reports an empty stored ciphertext as unreadable and leaves the slot in place", async () => {
  expect(await loadSafetyPlan(dataKey(), account)).toBeNull();
  await kv.setItem(slot, "");
  expect(await loadSafetyPlan(dataKey(), account).catch((error: unknown) => error)).toBeInstanceOf(StorageReadError);
  expect(await kv.getItem(slot)).toBe("");
});

it("keeps the admitted clear decision tied to the same captured plan text", async () => {
  await saveSafetyPlan(dataKey(), account, plan);
  const mutablePlan = { ...EMPTY_SAFETY_PLAN };
  const saving = saveSafetyPlan(dataKey(), account, mutablePlan);
  mutablePlan.coping = "Editing the next revision";
  await saving;
  expect(await loadSafetyPlan(dataKey(), account)).toBeNull();
});

it("waits for an already-admitted safety plan seal before reopening the editor", async () => {
  const backend = memoryKvBackend();
  let notifyEntered!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { notifyEntered = resolve; });
  const commit = new Promise<void>(resolve => { release = resolve; });
  setKvBackendForTests({
    ...backend,
    async setItem(key, value, permit) {
      if (key === slot) {
        notifyEntered();
        await commit;
      }
      await backend.setItem(key, value, permit);
    },
  });
  const saving = saveSafetyPlan(dataKey(), account, plan);
  let loading: ReturnType<typeof loadSafetyPlan> | undefined;
  try {
    const first = await Promise.race([entered.then(() => "held"), saving.then(() => "settled", () => "settled")]);
    expect(first).toBe("held");
    let restored = false;
    loading = loadSafetyPlan(dataKey(), account);
    void loading.then(() => { restored = true; }, () => { restored = true; });
    await setImmediate();
    expect(restored).toBe(false);
    release();
    expect(await loading).toEqual(plan);
  } finally {
    release();
    await Promise.allSettled([saving, loading]);
  }
});

it("runs the later clear after both plan seals even if the first seal completes", async () => {
  const backend = memoryKvBackend();
  let writes = 0;
  let notifyEntered!: () => void;
  let release!: () => void;
  const secondWrite = new Promise<void>(resolve => { notifyEntered = resolve; });
  const commit = new Promise<void>(resolve => { release = resolve; });
  setKvBackendForTests({
    ...backend,
    async setItem(key, value, permit) {
      if (key === slot && ++writes === 2) {
        notifyEntered();
        await commit;
      }
      await backend.setItem(key, value, permit);
    },
  });
  const first = saveSafetyPlan(dataKey(), account, plan);
  const second = saveSafetyPlan(dataKey(), account, { ...plan, warningSigns: "Current plan revision" });
  let clear: Promise<void> | undefined;
  try {
    expect(await Promise.race([secondWrite.then(() => "held"), second.then(() => "settled")])).toBe("held");
    await first;
    let cleared = false;
    clear = clearSafetyPlan(account).then(() => { cleared = true; });
    await setImmediate();
    expect(cleared).toBe(false);
    release();
    await Promise.all([second, clear]);
    expect(await loadSafetyPlan(dataKey(), account)).toBeNull();
  } finally {
    release();
    await Promise.allSettled([first, second, clear]);
  }
});

it("rewraps the verified safety plan so it opens under the incoming key", async () => {
  await saveSafetyPlan(dataKey(), account, plan);
  const rotated = new Uint8Array(32).fill(40);
  await rewrapSafetyPlan(dataKey(), rotated, account);
  expect(await loadSafetyPlan(rotated, account).catch((error: unknown) => error)).toEqual(plan);
});
