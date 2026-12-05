import { IDBFactory } from "fake-indexeddb";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { kv, resetKvConnectionForTests, setKvBackendForTests, StorageReadError } from "../src/kvstore";

const pending = Symbol("IndexedDB operation is pending");

async function observeStorage(operation: Promise<unknown>): Promise<unknown> {
  let value: unknown = pending;
  void operation.then(result => { value = result; }, error => { value = error; });
  for (let task = 0; task < 40 && value === pending; task += 1) await setImmediate();
  return value;
}

beforeEach(() => {
  setKvBackendForTests(null);
  resetKvConnectionForTests();
});

afterEach(() => {
  resetKvConnectionForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("opens the journal database and returns an absent record", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  expect(await observeStorage(kv.getItem("first-preference"))).toBeNull();
});

it("releases the cached connection when another context deletes the journal database", async () => {
  const factory = new IDBFactory();
  const nativeOpen = factory.open.bind(factory);
  let firstConnection: IDBDatabase | undefined;
  const opens = vi.spyOn(factory, "open").mockImplementation((...args) => {
    const request = nativeOpen(...args);
    request.addEventListener("success", () => { firstConnection ??= request.result; }, { once: true });
    return request;
  });
  vi.stubGlobal("indexedDB", factory);
  expect(await observeStorage(kv.setItem("earlier-preference", "old data"))).toBeUndefined();
  const closeReceipt = firstConnection?.onclose;

  const removal = factory.deleteDatabase("mindpattern");
  const outcome = new Promise<string>((resolve, reject) => {
    removal.onsuccess = () => resolve("deleted");
    removal.onblocked = () => resolve("blocked");
    removal.onerror = () => reject(removal.error);
  });
  expect(await observeStorage(outcome)).toBe("deleted");
  expect(await observeStorage(kv.getItem("earlier-preference"))).toBeNull();
  expect(await observeStorage(kv.setItem("fresh-preference", "new data"))).toBeUndefined();
  expect(opens).toHaveBeenCalledTimes(2);

  // A close receipt from the retired connection cannot invalidate the reopened one.
  closeReceipt?.call(firstConnection!, new Event("close"));
  expect(await observeStorage(kv.getItem("fresh-preference"))).toBe("new data");
  expect(opens).toHaveBeenCalledTimes(2);
});

it("closes a blocked open that succeeds after its storage request was refused", async () => {
  const connection = { close: vi.fn(), onclose: null, onversionchange: null };
  const openRequest = {
    result: connection,
    onupgradeneeded: null,
    onsuccess: null,
    onerror: null,
    onblocked: null,
  } as unknown as IDBOpenDBRequest;
  vi.stubGlobal("indexedDB", {
    open: () => {
      queueMicrotask(() => openRequest.onblocked?.(new Event("blocked") as IDBVersionChangeEvent));
      return openRequest;
    },
  });
  try {
    expect(await observeStorage(kv.getItem("index"))).toBeInstanceOf(StorageReadError);
  } finally {
    openRequest.onsuccess?.(new Event("success"));
  }
  expect(connection.close).toHaveBeenCalledOnce();
});
