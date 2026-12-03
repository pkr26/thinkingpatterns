import { getEventListeners } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, clearSession, setSession } from "../src/api";

const origin = "https://clinic.example.test";
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  clearSession();
  vi.useFakeTimers();
  setSession("first-clinician", origin);
});
afterEach(() => {
  clearSession();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("reads a cached profile twice through a transport with only a JSON reader", async () => {
  const profile = { username: "reader", display_name: "Clinic reader" };
  // A transport can cache parsed metadata and share the envelope. Its existing
  // JSON method remains configurable, but callers can't add unsupported codecs.
  const cache = Object.preventExtensions(
    Object.defineProperty(
      {
        status: 200,
        ok: true,
        headers: new Headers(),
        url: origin + "/api/v1/therapist/me",
      },
      "json",
      { configurable: true, writable: false, value: async () => ({ ...profile }) },
    ),
  );
  const fetchProfile = vi.fn(async () => cache);
  vi.stubGlobal("fetch", fetchProfile);
  for (const read of [1, 2]) {
    const result = await api.me().then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    expect(result, "cached metadata read " + read).toEqual({ value: profile });
  }
  expect(fetchProfile).toHaveBeenCalledTimes(2);
});

it("retires an old account action when the session changes after its empty acknowledgment arrives", async () => {
  const acknowledged = deferred<void>();
  // Alternate transports can expose an empty releasable body for HTTP 204.
  const response = {
    status: 204,
    ok: true,
    headers: new Headers(),
    url: "",
    body: {
      cancel: async () => {
        acknowledged.resolve();
      },
    },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => response),
  );
  const action = api.totpDisable("test-verifier", "123456").then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  await acknowledged.promise;
  setSession("second-clinician", origin);
  expect(await action).toMatchObject({ error: { status: 0, message: "session ended" } });
});

it("cancels the native response source when the clinician leaves at the header handoff", async () => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ cancel });
  const headers = Promise.resolve(new Response(body));
  vi.stubGlobal(
    "fetch",
    vi.fn(() => headers),
  );
  const profile = api.me().then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  // Both parties observe the same real header promise. The portal has registered
  // first; the account switch runs before its next promise continuation.
  await headers.then(() => setSession("second-clinician", origin));
  expect(await profile).toMatchObject({ error: { status: 0, message: "session ended" } });
  expect(
    cancel,
    "the transport owning a stale response must release its producer",
  ).toHaveBeenCalledOnce();
});

it("immediately releases the body reader's native abort subscription during sign-out", async () => {
  const began = deferred<void>();
  const bytes = deferred<unknown>();
  let transport!: AbortSignal;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url, init: RequestInit) => {
      transport = init.signal!;
      return {
        status: 200,
        ok: true,
        url: "",
        headers: new Headers(),
        json: () => {
          began.resolve();
          return bytes.promise;
        },
      };
    }),
  );
  const profile = api.me().then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  await began.promise;
  expect(getEventListeners(transport, "abort")).toHaveLength(1);
  clearSession();
  const listenersAtSignOut = getEventListeners(transport, "abort").length;
  bytes.resolve({ username: "retired" });
  expect(await profile).toMatchObject({ error: { status: 0 } });
  expect(listenersAtSignOut, "sign-out releases the pending native listener before returning").toBe(
    0,
  );
});

it.each(["sign-out", "deadline"] as const)(
  "cancels a partially delivered native JSON stream exactly once on %s",
  async (cause) => {
    const waiting = deferred<void>();
    const cancel = vi.fn();
    let sent = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(new TextEncoder().encode('{"username":"'));
            return;
          }
          waiting.resolve();
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    let signal!: AbortSignal;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, init: RequestInit) => {
        signal = init.signal!;
        return new Response(stream);
      }),
    );
    const profile = api.me().then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await waiting.promise;
    if (cause === "sign-out") clearSession();
    else vi.advanceTimersByTime(15_000);
    const observed = await profile;
    expect(observed).toMatchObject({
      error: { status: 0, message: expect.stringMatching(/session ended|timed out/) },
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  },
);
