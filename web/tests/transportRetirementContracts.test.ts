import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, ApiError, clearSession } from "../src/api/client";
import { storageKeys } from "../src/platform";
import { installSession, resetTestState, stubFetch } from "./helpers/api";

beforeEach(() => { resetTestState(); installSession(); });
afterEach(() => { clearSession(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

it("retains a diagnosed transport failure if sign-out follows its rejection", async () => {
  const pending = deferred<Response>();
  const failure = new ApiError(503, "Service unavailable", "service_unavailable");
  stubFetch(() => pending.promise);
  const result = api.meta();
  pending.reject(failure);
  // The host delivered the failed request before the session ended.
  await Promise.resolve();
  clearSession();
  await expect(result).rejects.toBe(failure);
});

it.each(["metadata", "export"] as const)("refuses %s headers retired before delivery", async operation => {
  const pending = deferred<Response>();
  stubFetch(() => pending.promise);
  const result = operation === "export" ? api.exportAccountRaw() : api.meta();
  pending.resolve(new Response(null, {status: 204}));
  // Give transport and response construction their turns, then retire the
  // session before its consumer can observe the result.
  await Promise.resolve();
  await Promise.resolve();
  clearSession();
  await expect(result).rejects.toMatchObject({status: 0, message: "session ended"});
});

it("cancels the upstream export when sign-out wins after headers arrive", async () => {
  const pending = deferred<Response>();
  const canceled = vi.fn();
  const upstream = new ReadableStream<Uint8Array>({cancel: canceled});
  stubFetch(() => pending.promise);
  const result = api.exportAccountRaw();
  pending.resolve(new Response(upstream));
  await Promise.resolve();
  clearSession();
  await expect(result).rejects.toMatchObject({status: 0, message: "session ended"});
  expect(canceled).toHaveBeenCalledOnce();
});

it("stops querying storage indexes removed during enumeration", () => {
  const backing = new Map([["first","a"],["second","b"],["third","c"]]);
  const indexes: number[] = [];
  const storage: Storage = {
    get length() { return backing.size; },
    key(index) {
      indexes.push(index);
      const key = [...backing.keys()][index] ?? null;
      if (index === 0) {
        // Another owner prunes obsolete entries while the scan is in flight.
        backing.delete("second");
        backing.delete("third");
      }
      return key;
    },
    getItem(key) { return backing.get(key) ?? null; },
    setItem(key, value) { backing.set(key, value); },
    removeItem(key) { backing.delete(key); },
    clear() { backing.clear(); },
  };
  expect(storageKeys(storage)).toEqual(["first"]);
  expect(indexes).toEqual([0]);
});

it("reports the retired session before starting to decode its response body", async () => {
  const pending = deferred<Response>();
  stubFetch(() => pending.promise);
  const result = api.meta();
  pending.resolve(new Response(new ReadableStream<Uint8Array>()));
  await Promise.resolve();
  await Promise.resolve();
  clearSession();
  await expect(result).rejects.toMatchObject({ status: 0, message: "session ended" });
});

it("cancels the export reader once when a host read fails during sign-out", async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const upstream = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
  const getReader = vi.spyOn(upstream, "getReader");
  stubFetch(() => new Response(upstream));
  const result = await api.exportAccountRaw();
  const reader = getReader.mock.results[0]?.value;
  if (!reader) throw new Error("Export did not acquire the upstream reader");
  const cancel = vi.spyOn(reader, "cancel");
  const reading = result.body!.getReader().read();
  controller.error(new Error("connection closed"));
  clearSession();
  await expect(reading).rejects.toBeInstanceOf(ApiError);
  await Promise.resolve();
  expect(cancel, "the host must receive a single cleanup request").toHaveBeenCalledTimes(1);
});

it("does not close a response controller again after its reader canceled the export", async () => {
  const canceled = vi.fn();
  const upstream = new ReadableStream<Uint8Array>({ cancel: canceled });
  stubFetch(() => new Response(upstream));
  const response = await api.exportAccountRaw();
  const consumer = response.body!.getReader();
  const pending = consumer.read();
  const close = vi.spyOn(ReadableStreamDefaultController.prototype, "close");
  await consumer.cancel("reader left");
  await expect(pending).resolves.toMatchObject({ done: true });
  expect(canceled).toHaveBeenCalledOnce();
  expect(close, "canceled streams already have a terminal state").not.toHaveBeenCalled();
});

it("skips even an empty native body read after its session retires", async () => {
  const pending = deferred<Response>();
  const response = new Response(null, { status: 200 });
  const bodyRead = vi.spyOn(response, "text");
  stubFetch(() => pending.promise);
  const result = api.meta();
  pending.resolve(response);
  await Promise.resolve();
  await Promise.resolve();
  clearSession();
  await expect(result).rejects.toMatchObject({ status: 0, message: "session ended" });
  expect(bodyRead, "the old session is already known to be unusable").not.toHaveBeenCalled();
});
