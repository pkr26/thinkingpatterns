/** Security and recovery tests for the origin/account-scoped offline queue. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import storage from "./helpers/storageMock";

let baseUrl = "https://one.example.test";

vi.mock("../src/api/client", async (importOriginal) => {
  // canonicalOrigin is the REAL shared helper (H-1): the queue's scoping
  // and the send-point origin pin must never drift apart, so the mock keeps
  // the production implementation while stubbing the network surface.
  const { canonicalOrigin } = await importOriginal<typeof import("../src/api/client")>();
  class ApiError extends Error {
    constructor(public status: number, message: string, public code?: string, public retryAfterMs?: number) {
      super(message);
    }
  }
  class OriginPinnedError extends Error {
    constructor(public expected: string, public actual: string) {
      super(`refusing to send data pinned to ${expected} while ${actual} is selected`);
    }
  }
  return {
    canonicalOrigin,
    ApiError,
    OriginPinnedError,
    getBaseUrl: vi.fn(async () => baseUrl),
    api: {
      createEntry: vi.fn(async () => ({})),
      createQueuedEntry: vi.fn(async () => ({})),
      getUserId: vi.fn(async () => "alice"),
      // M-5 (2026-09-20): the 409-verification primitive. Default 404 —
      // an unverified 409 parks the item (per-test overrides flip it).
      getEntry: vi.fn(async () => {
        throw new ApiError(404, "entry not found", "not_found");
      }),
    },
  };
});

const { api, ApiError, OriginPinnedError } = await import("../src/api/client") as any;
const {
  enqueue,
  flushQueue,
  clearQueue,
  queueLength,
  quarantinedQueueExists,
  rejectedEntries,
  rejectedEntryCount,
  requeueRejected,
  hasLegacyQueueRecovery,
  abortInFlightFlush,
  drainPendingQueueForRotation,
  rewrapQueue,
  MAX_QUEUE_LENGTH,
  MAX_QUEUE_BYTES,
  QueueFullError,
  SessionExpiredError,
} = await import("../src/offlineQueue");

const entry = (userId: string, id: string) => ({
  userId,
  clientEntryId: id,
  blobB64: Buffer.alloc(48, id.length).toString("base64"),
  entryDate: "2026-09-01",
});

const scopedKeys = async (kind: "items" | "rejected" | "quarantine") =>
  (await storage.getAllKeys()).filter((key: string) => key.startsWith(`@mindpattern/queue.v2.${kind}.`));

/** The items key of whichever scope currently stores the given entry id —
 * several accounts' scopes can coexist, so [0]-destructuring is not enough. */
async function itemsKeyContaining(entryId: string): Promise<string> {
  for (const key of await scopedKeys("items")) {
    const raw = await storage.getItem(key);
    if (raw && raw.includes(`"clientEntryId":"${entryId}"`)) return key;
  }
  throw new Error(`no items key contains entry ${entryId}`);
}

beforeEach(() => {
  storage.__reset();
  baseUrl = "https://one.example.test";
  vi.mocked(api.createQueuedEntry).mockReset();
  vi.mocked(api.createQueuedEntry).mockImplementation(async () => ({}));
  vi.mocked(api.getUserId).mockReset();
  vi.mocked(api.getUserId).mockResolvedValue("alice");
});

describe("offline queue scope", () => {
  it("refuses implicit queue access when no account is signed in", async () => {
    vi.mocked(api.getUserId).mockResolvedValue(null);
    await expect(queueLength()).rejects.toThrow("cannot access an offline queue without an account id");
    await expect(rejectedEntries()).rejects.toThrow("cannot access an offline queue without an account id");
    expect(await scopedKeys("items")).toHaveLength(0);
  });

  it("uses physically separate origin/account stores and never uploads a foreign scope", async () => {
    await enqueue(entry("alice", "a-1"));
    await enqueue(entry("bob", "b-1"));

    expect(await scopedKeys("items")).toHaveLength(2);
    expect(await flushQueue("alice")).toBe(1);
    expect(api.createQueuedEntry).toHaveBeenCalledWith("a-1", expect.any(String), "2026-09-01", "https://one.example.test", expect.objectContaining({ userId: "alice" }));
    expect(await queueLength("alice")).toBe(0);
    expect(await queueLength("bob")).toBe(1);

    // Account deletion only deletes this account's selected-origin stores.
    await clearQueue("alice");
    expect(await queueLength("bob")).toBe(1);
  });

  it("does not expose or upload pending ciphertext after an origin change", async () => {
    await enqueue(entry("alice", "a-on-one"));
    baseUrl = "https://two.example.test";

    expect(await queueLength("alice")).toBe(0);
    expect(await flushQueue("alice")).toBe(0);
    expect(api.createQueuedEntry).not.toHaveBeenCalled();

    baseUrl = "https://one.example.test";
    expect(await flushQueue("alice")).toBe(1);
    expect(api.createQueuedEntry).toHaveBeenCalledTimes(1);
  });

  it("preserves an explicitly recorded zero retry count on an entry rejected on its first upload", async () => {
    const item = { ...entry("alice", "first-rejection"), attempts: 0 };
    await enqueue(item);
    vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(new ApiError(422, "could not accept this entry"));
    await flushQueue("alice");
    await expect(rejectedEntries("alice")).resolves.toEqual([item]);
  });

  it("keeps rejected recovery scoped to the same account and origin", async () => {
    await enqueue(entry("alice", "a-rejected"));
    await enqueue(entry("bob", "b-live"));
    vi.mocked(api.createQueuedEntry).mockImplementation(async (id: string) => {
      if (id === "a-rejected") throw new ApiError(422, "invalid encrypted blob");
      return {};
    });

    expect(await flushQueue("alice")).toBe(0);
    expect((await rejectedEntries("alice")).map((item: any) => item.clientEntryId)).toEqual(["a-rejected"]);
    expect(await rejectedEntryCount("bob")).toBe(0);
    expect(await queueLength("bob")).toBe(1);

    vi.mocked(api.createQueuedEntry).mockImplementation(async () => ({}));
    expect(await requeueRejected("alice")).toBe(1);
    expect(await flushQueue("alice")).toBe(1);
    expect(await rejectedEntryCount("alice")).toBe(0);
  });

  it("keeps every scope's ciphertext QUEUED after an authentic 401 (M-14 auto-recovery)", async () => {
    await enqueue(entry("alice", "a-1"));
    await enqueue(entry("alice", "a-2"));
    await enqueue(entry("bob", "b-1"));
    vi.mocked(api.createQueuedEntry).mockRejectedValue(new ApiError(401, "expired"));

    await expect(flushQueue("alice")).rejects.toBeInstanceOf(SessionExpiredError);
    // M-14: nothing is parked in the rejected store anymore — after a
    // re-login the next flush (e.g. flushQueueOnReconnect) sees a NON-empty
    // queue and uploads automatically, instead of requiring the manual
    // Settings "Recover" button.
    expect(await rejectedEntries("alice")).toEqual([]);
    expect(await queueLength("alice")).toBe(2);
    expect(await queueLength("bob")).toBe(1);
    // The attempted item backs off far enough that a dead session is not
    // hammered item-by-item from every foreground…
    const aliceKey = await itemsKeyContaining("a-1");
    const stored = JSON.parse((await storage.getItem(aliceKey))!);
    const attempted = stored.items.find((i: any) => i.clientEntryId === "a-1");
    expect(attempted.attempts).toBe(1);
    expect(attempted.notBefore).toBeGreaterThan(Date.now() + 14 * 60_000);
    // …but the unattempted item stays due, so the first healthy flush after
    // re-auth recovers it immediately.
    const untouched = stored.items.find((i: any) => i.clientEntryId === "a-2");
    expect(untouched.notBefore).toBeUndefined();
  });

  it("fences an in-flight flush on sign-out rather than rejecting its ciphertext", async () => {
    await enqueue(entry("alice", "a-1"));
    let release!: () => void;
    vi.mocked(api.createQueuedEntry).mockImplementationOnce(
      () => new Promise((resolve) => { release = () => resolve({}); }),
    );
    const flushing = flushQueue("alice");
    await new Promise((resolve) => setTimeout(resolve, 0));
    try {
    abortInFlightFlush();
    await clearQueue("alice");
    const { buildAad, encrypt } = await import("../src/crypto/envelope");
    const fresh = { ...entry("alice", "a-1"), blobB64: encrypt(Buffer.alloc(32, 17), Buffer.from(JSON.stringify({ text: "fresh same-id retained writing" })), buildAad("entry", "alice", "a-1", "1")).toString("base64") };
    await enqueue(fresh);
    release();

    // The upload reached the server, but the local commit was fence-
    // abandoned and the entry is still queued — so the flush must NOT
    // report it as sent (the badge/UI count would overstate progress; a
    // later flush safely receives server-side 409 dedupe).
    expect(await flushing).toBe(0);
    expect(await queueLength("alice")).toBe(1);
    expect(await rejectedEntries("alice")).toEqual([]);
    expect(JSON.parse((await storage.getItem(await itemsKeyContaining("a-1")))!).items).toEqual([fresh]);
    } finally { release(); await flushing; }
  });
});

describe("cross-origin upload containment (2026-09-18 audit)", () => {
  it("stops the flush when the selected origin moves between iterations", async () => {
    await enqueue(entry("alice", "a-first"));
    await enqueue(entry("alice", "a-second"));
    // The first upload succeeds and flips the server selection before the
    // loop's next iteration: exactly the origin-switch + re-login window.
    vi.mocked(api.createQueuedEntry).mockImplementationOnce(async () => {
      baseUrl = "https://two.example.test";
      return {};
    });

    expect(await flushQueue("alice")).toBe(1);
    expect(api.createQueuedEntry).toHaveBeenCalledTimes(1);
    expect(api.createQueuedEntry).toHaveBeenCalledWith("a-first", expect.any(String), "2026-09-01", "https://one.example.test", expect.objectContaining({ userId: "alice" }));
    // Under the NEW origin the old scope is invisible — the containment
    // guarantee itself — and nothing was moved to any rejected store.
    expect(await queueLength("alice")).toBe(0);
    expect(await rejectedEntries("alice")).toEqual([]);

    // Back on the original origin, the un-uploaded item is still queued —
    // never sent to the new origin, never lost.
    baseUrl = "https://one.example.test";
    expect(await queueLength("alice")).toBe(1);
    expect(await flushQueue("alice")).toBe(1);
    expect(await queueLength("alice")).toBe(0);
  });

  it("aborts without touching the queue when the send-point origin pin refuses", async () => {
    await enqueue(entry("alice", "a-pinned"));
    vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(
      new OriginPinnedError("https://one.example.test", "https://two.example.test"),
    );

    expect(await flushQueue("alice")).toBe(0);
    expect(await queueLength("alice")).toBe(1);
    expect(await rejectedEntries("alice")).toEqual([]);
  });

  it("treats loopback spellings of one server as the same queue scope", async () => {
    baseUrl = "http://localhost:8000";
    await enqueue(entry("alice", "a-loop"));

    // Saving the alias (or a restore that persisted the other spelling)
    // must not strand the ciphertext behind a different storage key.
    baseUrl = "http://127.0.0.1:8000";
    expect(await queueLength("alice")).toBe(1);
    expect(await flushQueue("alice")).toBe(1);
    expect(api.createQueuedEntry).toHaveBeenCalledWith("a-loop", expect.any(String), "2026-09-01", "http://127.0.0.1:8000", expect.objectContaining({ userId: "alice" }));

    baseUrl = "http://[::1]:8000";
    await enqueue(entry("alice", "a-v6"));
    baseUrl = "http://localhost:8000";
    expect(await queueLength("alice")).toBe(1);
    expect(await flushQueue("alice")).toBe(1);
  });
});

describe("offline queue durability", () => {
  it("quarantines corrupt data in the current scope without touching another scope", async () => {
    await enqueue(entry("alice", "a-corrupt"));
    await enqueue(entry("bob", "b-safe"));
    const [aliceKey] = await scopedKeys("items");
    await storage.setItem(aliceKey!, "{not json");

    expect(await queueLength("alice")).toBe(0);
    expect(await quarantinedQueueExists("alice")).toBe(true);
    expect(await queueLength("bob")).toBe(1);
    expect(await scopedKeys("quarantine")).toHaveLength(1);
  });

  it("preserves pre-v2 global bytes without assigning them to the current server", async () => {
    await storage.setItem("@mindpattern/queue", JSON.stringify([entry("alice", "old-global")]));

    expect(await queueLength("alice")).toBe(0);
    expect(await hasLegacyQueueRecovery()).toBe(true);
    expect(await storage.getItem("@mindpattern/queue")).toBeNull();
    const retained = await storage.getItem("@mindpattern/queue.legacy-unscoped.v1");
    expect(retained).toContain("old-global");
    expect(await flushQueue("alice")).toBe(0);
  });

  it("erases preserved legacy bytes with the deleting account (right to erasure)", async () => {
    await storage.setItem("@mindpattern/queue", JSON.stringify([entry("alice", "old-global")]));
    await enqueue(entry("alice", "a-live"));
    await enqueue(entry("bob", "b-live"));
    expect(await hasLegacyQueueRecovery()).toBe(true);

    await clearQueue("alice");
    // Account deletion removed this account's scoped stores AND the
    // pre-upgrade bytes it owned; another account's queue survives.
    expect(await hasLegacyQueueRecovery()).toBe(false);
    expect(await queueLength("alice")).toBe(0);
    expect(await queueLength("bob")).toBe(1);
  });

  it("quarantines a parseable but unrecognized envelope instead of losing it on the next write", async () => {
    await enqueue(entry("alice", "a-shape"));
    const [aliceKey] = await scopedKeys("items");
    // A future/wrong envelope version parses as JSON but is not a v1 items
    // array: it must land in quarantine, not silently read as empty and be
    // overwritten by the next enqueue.
    await storage.setItem(aliceKey!, JSON.stringify({ v: 2, items: [] }));

    expect(await queueLength("alice")).toBe(0);
    expect(await quarantinedQueueExists("alice")).toBe(true);
    const [quarantineKey] = await scopedKeys("quarantine");
    const readQuarantine = async (): Promise<{ v: number; records: string[] }> =>
      JSON.parse((await storage.getItem(quarantineKey!))!);
    const first = await readQuarantine();
    expect(first.v).toBe(1);
    expect(first.records).toHaveLength(1);
    expect(first.records[0]).toContain('"v":2');

    await enqueue(entry("alice", "a-fresh"));
    expect(await queueLength("alice")).toBe(1);
    expect((await readQuarantine()).records[0]).toContain('"v":2');
  });
  it("enforces a per-scope capacity and preserves every existing ciphertext", async () => {
    for (let i = 0; i < MAX_QUEUE_LENGTH; i++) await enqueue(entry("alice", `a-${i}`));
    await expect(enqueue(entry("alice", "overflow"))).rejects.toBeInstanceOf(QueueFullError);
    expect(await queueLength("alice")).toBe(MAX_QUEUE_LENGTH);
    expect(await queueLength("bob")).toBe(0);
  });

  it("bounds the scope by SERIALIZED BYTES as well as count (M-13)", async () => {
    // ~15 max-size entries (100k chars each) would blow past Android's
    // ~2 MB per-row cursor-window limit — the count cap alone never sees
    // them. The byte cap must refuse long before the row becomes
    // unreadable, with the same QueueFullError surface the UI already
    // handles, and must not disturb an existing entry.
    const big = (userId: string, id: string, kilobytes: number) => ({
      userId,
      clientEntryId: id,
      blobB64: Buffer.alloc(kilobytes * 1024, 7).toString("base64"),
      entryDate: "2026-09-01",
    });
    await enqueue(big("alice", "a-big-1", 200));
    await expect(enqueue(big("alice", "a-big-2", 200))).resolves.toBeUndefined();
    // 600 KB of new blob data tips the serialized value past 1 MB.
    await expect(enqueue(big("alice", "a-big-3", 600))).rejects.toMatchObject({
      name: "QueueFullError",
      message: "offline queue is full (over 1 MB of pending entries) — sync before writing more",
    });
    expect(await queueLength("alice")).toBe(2);
    // The byte cap is per scope: bob's queue is untouched.
    await enqueue(big("bob", "b-big", 600));
    expect(await queueLength("bob")).toBe(1);
  });

  it("recovers the scope when AsyncStorage refuses to hand back an oversize row (M-13)", async () => {
    await enqueue({
      userId: "alice",
      clientEntryId: "a-wedge",
      blobB64: Buffer.alloc(64 * 1024, 7).toString("base64"), // ~87 KB serialized
      entryDate: "2026-09-01",
    });
    const [aliceKey] = await scopedKeys("items");
    const original = storage.getItem.bind(storage);
    const spy = vi.spyOn(storage, "getItem").mockImplementation(async (key: string) => {
      const raw = await original(key);
      // The platform refuses rows near its cursor-window limit while small
      // values keep reading fine — the threshold below models that: only an
      // actually-large value throws.
      if (key === aliceKey && raw !== null && raw.length > 50_000) {
        throw new Error("Row too big to be processed due to CursorWindow");
      }
      return raw;
    });
    try {
      // Before the fix, getItem threw OUTSIDE readItems' try/catch — every
      // queue operation on the scope rejected forever. Now the scope stays
      // usable and the unreadable row lands in quarantine.
      expect(await queueLength("alice")).toBe(0);
      await enqueue(entry("alice", "a-fresh"));
      expect(await queueLength("alice")).toBe(1);
      expect(await quarantinedQueueExists("alice")).toBe(true);
    } finally {
      spy.mockRestore();
    }
    const [quarantineKey] = await scopedKeys("quarantine");
    const records = JSON.parse((await storage.getItem(quarantineKey!))!);
    expect(records.records.some((r: string) => r.includes('"unreadable":true'))).toBe(true);
  });

  it("quarantines well-formed FOREIGN-userId records instead of dropping them on rewrite (L-52)", async () => {
    await enqueue(entry("alice", "a-own"));
    const [aliceKey] = await scopedKeys("items");
    const stored = JSON.parse((await storage.getItem(aliceKey!))!);
    // A backup-restore/tamper artifact: a fully valid record for ANOTHER
    // account sitting inside alice's scope key. It can never be uploaded
    // from this scope — but it must not be silently destroyed either.
    stored.items.push(entry("mallory", "m-foreign"));
    await storage.setItem(aliceKey!, JSON.stringify(stored));

    expect(await queueLength("alice")).toBe(1); // mallory's row is not alice's
    const [quarantineKey] = await scopedKeys("quarantine");
    const records = JSON.parse((await storage.getItem(quarantineKey!))!).records as string[];
    expect(records.some((r) => r.includes("m-foreign"))).toBe(true);
    // And the persisted scope no longer carries the foreign record — the
    // quarantine happened exactly once, not on every read.
    const after = JSON.parse((await storage.getItem(aliceKey!))!);
    expect(after.items.map((i: any) => i.clientEntryId)).toEqual(["a-own"]);
  });
});

describe("flush retry semantics (restored 2026-09-18)", () => {
  const queuedItem = async (): Promise<any> => {
    const [key] = await scopedKeys("items");
    const raw = await storage.getItem(key!);
    return JSON.parse(raw!).items[0];
  };

  it("defers a retryable failure with exponential backoff and jitter", async () => {
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      await enqueue(entry("alice", "a-5xx"));
      vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(new ApiError(503, "unavailable"));

      expect(await flushQueue("alice")).toBe(0);
      const item = await queuedItem();
      expect(item.attempts).toBe(1);
      // attempts=0 -> base 30s, jitter floor half the window (random=0).
      expect(item.notBefore).toBeGreaterThan(Date.now() + 14_000);
      expect(item.notBefore).toBeLessThanOrEqual(Date.now() + 30_500);

      // The due-gate has its own test; force the item due again so this
      // test pins the SECOND retry's window growth, not the skip.
      const [key] = await scopedKeys("items");
      const stored = JSON.parse((await storage.getItem(key!))!);
      stored.items[0].notBefore = Date.now() - 1;
      await storage.setItem(key!, JSON.stringify(stored));
      vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(new ApiError(502, "bad gateway"));
      expect(await flushQueue("alice")).toBe(0);
      const again = await queuedItem();
      expect(again.attempts).toBe(2);
      // attempts=1 -> base 60s window.
      expect(again.notBefore).toBeGreaterThan(Date.now() + 29_000);
    } finally {
      randomSpy.mockRestore();
    }
  });

  it("honors Retry-After from a 429 instead of local backoff", async () => {
    await enqueue(entry("alice", "a-429"));
    vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(
      new ApiError(429, "slow down", undefined, 5_000),
    );

    expect(await flushQueue("alice")).toBe(0);
    const item = await queuedItem();
    expect(item.attempts).toBe(1);
    expect(item.notBefore).toBeLessThanOrEqual(Date.now() + 5_000);
    expect(item.notBefore).toBeGreaterThan(Date.now() + 3_000);
  });

  it("honors Retry-After from a 503 maintenance response too (L-54)", async () => {
    await enqueue(entry("alice", "a-503"));
    // The backend attaches Retry-After to 503s as well; dropping the
    // advisory in classifyError made the queue ignore it and fall back
    // to the 30 s+ local exponential backoff instead.
    vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(
      new ApiError(503, "maintenance", undefined, 5_000),
    );

    expect(await flushQueue("alice")).toBe(0);
    const item = await queuedItem();
    expect(item.attempts).toBe(1);
    expect(item.notBefore).toBeLessThanOrEqual(Date.now() + 5_000);
    expect(item.notBefore).toBeGreaterThan(Date.now() + 3_000);
  });

  it("no longer re-clamps a server advisory above 30 min down to RETRY_MAX_MS (L-51)", async () => {
    await enqueue(entry("alice", "a-429-hour"));
    // The server legitimately said one hour (the upstream clamp ceiling):
    // honoring only 30 minutes guaranteed one doomed request per item per
    // pass for the whole remaining advisory window.
    vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(
      new ApiError(429, "slow down", undefined, 60 * 60_000),
    );

    expect(await flushQueue("alice")).toBe(0);
    const item = await queuedItem();
    expect(item.notBefore).toBeGreaterThan(Date.now() + 59 * 60_000);
    expect(item.notBefore).toBeLessThanOrEqual(Date.now() + 60 * 60_000 + 1_000);
    // The LOCAL backoff (no advisory) stays bounded by RETRY_MAX_MS.
    const [key] = await scopedKeys("items");
    const stored = JSON.parse((await storage.getItem(key!))!);
    stored.items[0].notBefore = Date.now() - 1;
    await storage.setItem(key!, JSON.stringify(stored));
    vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(new ApiError(503, "unavailable"));
    expect(await flushQueue("alice")).toBe(0);
    const again = await queuedItem();
    expect(again.notBefore).toBeLessThanOrEqual(Date.now() + 30 * 60_000);
  });

  it("stops flushing on 429 and network failure but keeps the ciphertext queued", async () => {
    await enqueue(entry("alice", "a-ratelimit"));
    vi.mocked(api.createQueuedEntry).mockRejectedValue(new ApiError(429, "slow down"));

    expect(await flushQueue("alice")).toBe(0);
    expect(await queueLength("alice")).toBe(1);
    expect(await rejectedEntries("alice")).toEqual([]);

    // A fresh, due item so the status-0 path is actually exercised (the
    // 429'd item is now inside its backoff window and would be skipped).
    await enqueue(entry("alice", "a-offline"));
    vi.mocked(api.createQueuedEntry).mockRejectedValue(new ApiError(0, "network unreachable"));
    expect(await flushQueue("alice")).toBe(0);
    expect(await queueLength("alice")).toBe(2);
    expect(await rejectedEntries("alice")).toEqual([]);
  });

  it("moves the item to the rejected store on 413 (stop) and plain 4xx (terminal)", async () => {
    await enqueue(entry("alice", "a-too-big"));
    vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(new ApiError(413, "too large"));
    expect(await flushQueue("alice")).toBe(0);
    expect((await rejectedEntries("alice")).map((i: any) => i.clientEntryId)).toEqual(["a-too-big"]);

    await enqueue(entry("alice", "a-bad"));
    vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(new ApiError(400, "bad request"));
    expect(await flushQueue("alice")).toBe(0);
    expect((await rejectedEntries("alice")).map((i: any) => i.clientEntryId)).toEqual(["a-too-big", "a-bad"]);
  });

  it("drops the item on a VERIFIED 409 duplicate (single-entry GET proves the row exists)", async () => {
    await enqueue(entry("alice", "a-dup"));
    vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(new ApiError(409, "already exists"));
    // M-5 (2026-09-20): the 409 is only believed once the idempotency GET
    // confirms the server really holds the row.
    vi.mocked(api.getEntry).mockResolvedValueOnce({ id: "x", client_entry_id: "a-dup", blob: "b", entry_date: "2026-09-20", received_at: "2026-09-20T00:00:00Z", content_version: 1 } as never);

    expect(await flushQueue("alice")).toBe(0);
    expect(vi.mocked(api.getEntry)).toHaveBeenCalledWith("a-dup", expect.any(String), expect.objectContaining({ userId: "alice" }));
    expect(await queueLength("alice")).toBe(0);
    expect(await rejectedEntries("alice")).toEqual([]);
  });

  it("parks the item in the rejected store when a 409 lies (M-5: no silent data loss)", async () => {
    await enqueue(entry("alice", "a-lied"));
    vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(new ApiError(409, "already exists"));
    // The verification GET answers 404: the server never stored the row —
    // the only copy is the queued ciphertext, and it must NOT be deleted.
    vi.mocked(api.getEntry).mockRejectedValueOnce(new ApiError(404, "entry not found", "not_found"));

    expect(await flushQueue("alice")).toBe(0);
    expect(await queueLength("alice")).toBe(0);
    expect((await rejectedEntries("alice")).map((i: any) => i.clientEntryId)).toEqual(["a-lied"]);
  });

  it("keeps the item queued when the 409 verification itself cannot run", async () => {
    await enqueue(entry("alice", "a-unverified"));
    vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(new ApiError(409, "already exists"));
    vi.mocked(api.getEntry).mockRejectedValueOnce(new ApiError(0, "network unreachable"));

    expect(await flushQueue("alice")).toBe(0);
    expect(await queueLength("alice")).toBe(1);
    expect(await rejectedEntries("alice")).toEqual([]);
  });

  it("skips an item whose backoff window has not elapsed", async () => {
    await enqueue(entry("alice", "a-later"));
    await enqueue(entry("alice", "a-now"));
    const [key] = await scopedKeys("items");
    const raw = JSON.parse((await storage.getItem(key!))!);
    raw.items = raw.items.map((item: any, index: number) =>
      index === 0 ? { ...item, notBefore: Date.now() + 60_000 } : item,
    );
    await storage.setItem(key!, JSON.stringify(raw));
    vi.mocked(api.createQueuedEntry).mockImplementation(async (id: string) => {
      if (id !== "a-now") throw new Error(`unexpected upload of ${id}`);
      return {};
    });

    expect(await flushQueue("alice")).toBe(1);
    const remaining = await queuedItem();
    expect(remaining.clientEntryId).toBe("a-later");
  });

  it("normalizes hostile attempts/notBefore fields instead of poisoning retry math", async () => {
    await enqueue(entry("alice", "a-poison"));
    const [key] = await scopedKeys("items");
    const raw = JSON.parse((await storage.getItem(key!))!);
    raw.items[0].attempts = "many"; // string, must be dropped
    raw.items[0].notBefore = 1e999; // Infinity in JSON, must be dropped
    await storage.setItem(key!, JSON.stringify(raw));

    // With the hostile fields ignored, the item is due immediately.
    expect(await queueLength("alice")).toBe(1);
    expect(await flushQueue("alice")).toBe(1);

    await enqueue(entry("alice", "a-poison2"));
    const [key2] = await scopedKeys("items");
    const raw2 = JSON.parse((await storage.getItem(key2!))!);
    raw2.items[0].attempts = "many";
    await storage.setItem(key2!, JSON.stringify(raw2));
    vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(new ApiError(503, "unavailable"));
    expect(await flushQueue("alice")).toBe(0);
    const item = await queuedItem();
    expect(item.attempts).toBe(1); // string attempts did not seed the counter
  });
});

describe("mutation hardening (2026-09-18)", () => {
  const itemsKey = async (): Promise<string> => (await scopedKeys("items"))[0]!;
  const stored = async (key: string): Promise<any> => JSON.parse((await storage.getItem(key))!);

  it("pins the public error surface (names and exact copy)", async () => {
    for (let i = 0; i < MAX_QUEUE_LENGTH; i++) await enqueue(entry("alice", `f-${i}`));
    await expect(enqueue(entry("alice", "one-more"))).rejects.toMatchObject({
      name: "QueueFullError",
      message: `offline queue is full (${MAX_QUEUE_LENGTH} entries) — sync before writing more`,
    });
    await clearQueue("alice");
    await expect(flushQueue("")).rejects.toMatchObject({
      name: "Error",
      message: "cannot access an offline queue without an account id",
    });
    vi.mocked(api.getUserId).mockResolvedValue(null as never);
    await expect((await import("../src/offlineQueue")).queueLength()).rejects.toThrow(
      "cannot access an offline queue without an account id",
    );
    await enqueue(entry("alice", "auth-expired"));
    vi.mocked(api.getUserId).mockResolvedValue("alice");
    vi.mocked(api.createQueuedEntry).mockRejectedValue(new ApiError(401, "expired"));
    const err = await flushQueue("alice").catch((e: unknown) => e);
    expect(err).toMatchObject({
      name: "SessionExpiredError",
      message: "session expired mid-flush — unsent entries were preserved for recovery",
    });
  });

  it("preserves ALL THREE legacy stores and chains repeated migrations", async () => {
    await storage.setItem("@mindpattern/queue", JSON.stringify([entry("alice", "old-q")]));
    await storage.setItem("@mindpattern/queue_rejected", JSON.stringify([entry("alice", "old-r")]));
    await storage.setItem("@mindpattern/queue_quarantine", "{not json");

    expect(await queueLength("alice")).toBe(0);
    const first = await storage.getItem("@mindpattern/queue.legacy-unscoped.v1");
    expect(first).toContain("old-q");
    expect(first).toContain("old-r");
    expect(first).toContain("queue_quarantine");

    // A restored backup can re-introduce global keys later; the second
    // migration must run again and preserve the first envelope via
    // `previous` instead of silently dropping it.
    await storage.setItem("@mindpattern/queue", JSON.stringify([entry("alice", "second-wave")]));
    expect(await queueLength("alice")).toBe(0);
    const second = JSON.parse((await storage.getItem("@mindpattern/queue.legacy-unscoped.v1"))!);
    expect(second.previous).toContain("old-q");
    expect(JSON.stringify(second.records)).toContain("second-wave");
  });

  it("canonicalizes a portless loopback origin too", async () => {
    baseUrl = "http://localhost";
    await enqueue(entry("alice", "a-portless"));
    baseUrl = "http://127.0.0.1";
    expect(await queueLength("alice")).toBe(1);
    expect(await flushQueue("alice")).toBe(1);
    expect(api.createQueuedEntry).toHaveBeenCalledWith(
      "a-portless", expect.any(String), "2026-09-01", "http://127.0.0.1", expect.objectContaining({ userId: "alice" }),
    );
  });

  it("normalizes hostile per-field shapes instead of reading them as entries", async () => {
    await enqueue(entry("alice", "a-seed"));
    const key = await itemsKey();
    await storage.setItem(key, JSON.stringify([
      41,
      null,
      "not-an-object",
      { userId: 7, clientEntryId: "x", blobB64: "y", entryDate: "2026-09-01" },
      { clientEntryId: "no-user" },
      { userId: "alice" },
      // Wrong-typed fields ON a scope-matching entry: each must be dropped
      // on its own, or the per-field validation has a mutant-shaped hole.
      { userId: "alice", clientEntryId: 7, blobB64: "y", entryDate: "2026-09-01" },
      { userId: "alice", clientEntryId: "c", blobB64: false, entryDate: "2026-09-01" },
      { userId: "alice", clientEntryId: "d", blobB64: "y", entryDate: {} },
      entry("alice", "a-valid"),
    ]));
    // Only the one fully-typed, scope-matching entry survives; nothing 500s.
    expect(await queueLength("alice")).toBe(1);
    await storage.setItem(key, JSON.stringify([entry("alice", "a-bare-array")]));
    expect(await queueLength("alice")).toBe(1); // bare-array envelope shape
    await storage.setItem(key, JSON.stringify({ v: 1, items: { not: "an array" } }));
    expect(await queueLength("alice")).toBe(0);
    expect(await quarantinedQueueExists("alice")).toBe(true);
  });

  it("appends every quarantine record and tolerates a hostile quarantine store", async () => {
    await enqueue(entry("alice", "a-seed"));
    const key = await itemsKey();
    const quarantineKey = key.replace(".items.", ".quarantine.");
    const records = async (): Promise<unknown[]> => (await stored(quarantineKey)).records;

    // First corruption seeds the quarantine envelope.
    await storage.setItem(key, "{one");
    expect(await queueLength("alice")).toBe(0);
    expect(await records()).toEqual(["{one"]);

    // A corrupt (non-JSON) previous quarantine degrades to one raw record
    // (the hostile overwrite deliberately discarded the history).
    await storage.setItem(quarantineKey, "not json at all");
    await storage.setItem(key, "{two");
    expect(await queueLength("alice")).toBe(0);
    expect(await records()).toEqual(["not json at all", "{two"]);

    // A v1 envelope with non-string records filters them and keeps appending.
    await storage.setItem(quarantineKey, JSON.stringify({ v: 1, records: [7, null, "kept"] }));
    await storage.setItem(key, "{three");
    expect(await queueLength("alice")).toBe(0);
    expect(await records()).toEqual(["kept", "{three"]);

    // An unrecognized previous envelope keeps the raw bytes as one record.
    await storage.setItem(quarantineKey, JSON.stringify({ v: 9 }));
    await storage.setItem(key, "{four");
    expect(await queueLength("alice")).toBe(0);
    expect(await records()).toEqual(['{"v":9}', "{four"]);

    // The corrupt source key itself is removed after quarantine on every path.
    expect(await storage.getItem(key)).toBeNull();
  });

  it("writes rejections under the scope's rejected key", async () => {
    await enqueue(entry("alice", "a-reject-key"));
    vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(new ApiError(422, "invalid encrypted blob"));
    await flushQueue("alice");
    expect(await scopedKeys("rejected")).toHaveLength(1);
    expect((await stored((await scopedKeys("rejected"))[0]!)).items[0].clientEntryId).toBe("a-reject-key");
  });

  it("abandons an enqueue that crosses a wipe instead of persisting it", async () => {
    const { abortInFlightFlush } = await import("../src/offlineQueue");
    const original = storage.getItem.bind(storage);
    const spy = vi.spyOn(storage, "getItem").mockImplementation(async (key: string) => {
      abortInFlightFlush(); // generation moves AFTER enqueue captured it
      return original(key);
    });
    try {
      await expect(enqueue(entry("alice", "a-fenced"))).rejects.toMatchObject({
        name: "QueueAbandonedError",
        message: "the queue was cleared while saving — the entry was NOT queued",
      });
    } finally {
      spy.mockRestore();
    }
    expect(await queueLength("alice")).toBe(0);
  });

  it("keeps the queue when sign-out wins the 401 race (no rejected move, no throw)", async () => {
    await enqueue(entry("alice", "a-401-fence"));
    await enqueue(entry("alice", "a-401-fence-2"));
    const { abortInFlightFlush } = await import("../src/offlineQueue");
    const original = storage.getItem.bind(storage);
    const queueKey = await itemsKey();
    let itemReads = 0;
    vi.mocked(api.createQueuedEntry).mockRejectedValue(new ApiError(401, "expired"));
    const spy = vi.spyOn(storage, "getItem").mockImplementation(async (key: string) => {
      // The peek is this key's first read; bump before the session-expired
      // commit's read so the fence wins between them (legacy-migration reads
      // touch other keys and must not count).
      if (key === queueKey && ++itemReads === 2) abortInFlightFlush();
      return original(key);
    });
    try {
      await expect(flushQueue("alice")).resolves.toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(await queueLength("alice")).toBe(2);
    expect(await rejectedEntries("alice")).toEqual([]);
  });

  it("counts a remotely-won upload as sent when another flush already removed it", async () => {
    await enqueue(entry("alice", "a-resolved"));
    const original = storage.getItem.bind(storage);
    const queueKey = await itemsKey();
    let queueKeyReads = 0;
    const spy = vi.spyOn(storage, "getItem").mockImplementation(async (key: string) => {
      if (key !== queueKey) return original(key);
      queueKeyReads += 1;
      const raw = await original(key);
      if (!raw) return raw;
      if (queueKeyReads === 1) return raw; // the peek sees the real queue
      // From the commit read onward, every view of the stored queue no
      // longer contains the item — another flush resolved it first (and
      // its removal persists for later peeks).
      const parsed = JSON.parse(raw);
      const remaining = parsed.items.filter((x: any) => x.clientEntryId !== "a-resolved");
      return JSON.stringify({ v: 1, items: remaining });
    });
    try {
      expect(await flushQueue("alice")).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(api.createQueuedEntry).toHaveBeenCalledTimes(1);
    // The storage copy was never really removed — only this flush's view.
    expect(await queueLength("alice")).toBe(1);
  });

  it("stops after a 413/429/network failure but continues through 5xx and 409", async () => {
    const fresh = async () => {
      await clearQueue("alice");
      await enqueue(entry("alice", "a-multi-1"));
      await enqueue(entry("alice", "a-multi-2"));
      vi.mocked(api.createQueuedEntry).mockClear();
    };
    const attemptsById = async (): Promise<Record<string, number | undefined>> => {
      const raw = await stored(await itemsKey());
      const out: Record<string, number | undefined> = {};
      for (const item of raw.items) out[item.clientEntryId] = item.attempts;
      return out;
    };

    await fresh();
    vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(new ApiError(413, "too large"));
    expect(await flushQueue("alice")).toBe(0);
    expect(api.createQueuedEntry).toHaveBeenCalledTimes(1); // stopped, not drained
    expect((await attemptsById())["a-multi-2"]).toBeUndefined(); // never attempted
    expect((await rejectedEntries("alice")).map((i: any) => i.clientEntryId)).toEqual(["a-multi-1"]);

    await fresh();
    vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(new ApiError(429, "slow down"));
    expect(await flushQueue("alice")).toBe(0);
    expect(api.createQueuedEntry).toHaveBeenCalledTimes(1);

    await fresh();
    vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(new Error("network"));
    expect(await flushQueue("alice")).toBe(0);
    expect(api.createQueuedEntry).toHaveBeenCalledTimes(1);

    await fresh();
    vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(new ApiError(0, "offline"));
    expect(await flushQueue("alice")).toBe(0);
    expect(api.createQueuedEntry).toHaveBeenCalledTimes(1);

    await fresh();
    vi.mocked(api.createQueuedEntry)
      .mockRejectedValueOnce(new ApiError(503, "unavailable"))
      .mockRejectedValueOnce(new ApiError(503, "unavailable"));
    expect(await flushQueue("alice")).toBe(0);
    expect(api.createQueuedEntry).toHaveBeenCalledTimes(2); // retried THROUGH
    const both = await attemptsById();
    expect(both["a-multi-1"]).toBe(1);
    expect(both["a-multi-2"]).toBe(1);

    await fresh();
    vi.mocked(api.createQueuedEntry)
      .mockRejectedValueOnce(new ApiError(409, "duplicate"))
      .mockResolvedValueOnce({});
    expect(await flushQueue("alice")).toBe(1); // only the true send counts
    expect(api.createQueuedEntry).toHaveBeenCalledTimes(2);
    expect(await queueLength("alice")).toBe(0);
  });

  it("preserves a valid stored attempts counter through the retry math", async () => {
    await enqueue(entry("alice", "a-counted"));
    const key = await itemsKey();
    const raw = await stored(key);
    raw.items[0].attempts = 4;
    await storage.setItem(key, JSON.stringify(raw));
    vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(new ApiError(503, "unavailable"));

    expect(await flushQueue("alice")).toBe(0);
    expect((await stored(key)).items[0].attempts).toBe(5);
  });

  it("a 401 mid-flush leaves the rejected store untouched (nothing is parked there)", async () => {
    await enqueue(entry("alice", "a-merge-1"));
    await enqueue(entry("alice", "a-merge-2"));
    const rejectedKey = (await itemsKeyContaining("a-merge-1")).replace(".items.", ".rejected.");
    await storage.setItem(rejectedKey, JSON.stringify({ v: 1, items: [entry("alice", "a-earlier-reject")] }));
    vi.mocked(api.createQueuedEntry).mockRejectedValue(new ApiError(401, "expired"));

    await expect(flushQueue("alice")).rejects.toMatchObject({ name: "SessionExpiredError" });
    // M-14: session expiry neither merges into nor drains the rejected
    // store — both stores keep exactly what they held before the 401.
    const rejected = (await stored(rejectedKey)).items.map((i: any) => i.clientEntryId);
    expect(rejected).toEqual(["a-earlier-reject"]);
    expect(await queueLength("alice")).toBe(2);
  });

  it("keeps the queue when the wipe lands during the 401 backoff write", async () => {
    await enqueue(entry("alice", "a-late-wipe"));
    const { abortInFlightFlush } = await import("../src/offlineQueue");
    const original = storage.setItem.bind(storage);
    const spy = vi.spyOn(storage, "setItem").mockImplementation(async (key: string, value: string) => {
      // The long-notBefore queue write is the first setItem inside the 401
      // commit under M-14 semantics (no rejected-store append anymore).
      abortInFlightFlush();
      return original(key, value);
    });
    vi.mocked(api.createQueuedEntry).mockRejectedValue(new ApiError(401, "expired"));
    try {
      await expect(flushQueue("alice")).resolves.toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(await queueLength("alice")).toBe(1); // the item is still queued
    expect(await rejectedEntries("alice")).toEqual([]);
  });

  it("keeps a 422-rejected item queued when the wipe lands after its recovery append", async () => {
    await enqueue(entry("alice", "a-reject-wipe"));
    const { abortInFlightFlush } = await import("../src/offlineQueue");
    const original = storage.setItem.bind(storage);
    const spy = vi.spyOn(storage, "setItem").mockImplementation(async (key: string, value: string) => {
      abortInFlightFlush();
      return original(key, value);
    });
    vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(new ApiError(422, "invalid encrypted blob"));
    try {
      expect(await flushQueue("alice")).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(await queueLength("alice")).toBe(1);
  });

  it("treats exactly-500 like any other 5xx: retryable without stopping", async () => {
    await enqueue(entry("alice", "a-500-1"));
    await enqueue(entry("alice", "a-500-2"));
    vi.mocked(api.createQueuedEntry).mockRejectedValue(new ApiError(500, "server error"));
    expect(await flushQueue("alice")).toBe(0);
    expect(api.createQueuedEntry).toHaveBeenCalledTimes(2);
    const raw = await stored(await itemsKey());
    expect(raw.items.every((i: any) => i.attempts === 1)).toBe(true);
  });

  it("does not preserve an empty-string legacy store value", async () => {
    await storage.setItem("@mindpattern/queue", "");
    expect(await queueLength("alice")).toBe(0);
    expect(await hasLegacyQueueRecovery()).toBe(false);
  });

  it("treats an undefined-code 422 future-date rejection as retryable", async () => {
    await enqueue(entry("alice", "a-future-nc"));
    vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(new ApiError(422, "entry date is in the future"));
    await flushQueue("alice");
    expect(await queueLength("alice")).toBe(1);
    const raw = await stored(await itemsKey());
    expect(raw.items[0].attempts).toBe(1);
  });

  it("requeueRejected is a no-op for an empty store, skips queued ids, and respects capacity", async () => {
    const unavailable = new Error("native recovery storage is read-only");
    const write = vi.spyOn(storage, "setItem").mockRejectedValue(unavailable), remove = vi.spyOn(storage, "removeItem").mockRejectedValue(unavailable);
    try { await expect(requeueRejected("alice")).resolves.toBe(0); }
    finally { write.mockRestore(); remove.mockRestore(); }
    expect(await requeueRejected("alice")).toBe(0);

    // A rejected id that is already back in the queue is skipped; a second
    // distinct id moves over, stripped of its retry bookkeeping.
    await enqueue(entry("alice", "a-in-queue"));
    const rejectedKey = (await itemsKey()).replace(".items.", ".rejected.");
    await storage.setItem(
      rejectedKey,
      JSON.stringify({ v: 1, items: [
        { ...entry("alice", "a-in-queue"), attempts: 3, notBefore: 99 },
        entry("alice", "a-waiting"),
      ] }),
    );
    expect(await requeueRejected("alice")).toBe(1);
    const queueRaw = await stored(await itemsKey());
    expect(queueRaw.items.map((i: any) => i.clientEntryId)).toEqual(["a-in-queue", "a-waiting"]);
    expect(queueRaw.items[1].attempts).toBeUndefined();
    expect(await storage.getItem(rejectedKey)).toBeNull(); // empty rejected store removed

    // Queue at capacity: nothing moves, the item stays in the rejected store.
    await clearQueue("alice");
    for (let i = 0; i < MAX_QUEUE_LENGTH; i++) await enqueue(entry("alice", `c-${i}`));
    await storage.setItem(rejectedKey, JSON.stringify({ v: 1, items: [entry("alice", "a-blocked")] }));
    expect(await requeueRejected("alice")).toBe(0);
    expect(await storage.getItem(rejectedKey)).toBeTruthy();
  });
});

// --- 2026-09-26 audit M-M2: the quarantine/rejected stores are bounded, and
// the recovery catch can never wedge the scope --------------------------------

describe("quarantine and rejected store bounds (M-M2, 2026-09-26)", () => {
  // Sibling keys are derived from the (existing) items key — the quarantine
  // and rejected keys do not exist until first written.
  const itemsKey = async (): Promise<string> => (await scopedKeys("items"))[0]!;
  const quarantineKeyOf = async (): Promise<string> => (await itemsKey()).replace(".items.", ".quarantine.");
  const rejectedKeyOf = async (): Promise<string> => (await itemsKey()).replace(".items.", ".rejected.");
  const stored = async (key: string): Promise<any> => JSON.parse((await storage.getItem(key))!);

  it("bounds the quarantine store by record count (drop-oldest keeps the newest)", async () => {
    const { MAX_QUARANTINE_RECORDS } = await import("../src/offlineQueue");
    // Seed an already-full v1 quarantine envelope directly (the tamper
    // surface), then trigger one more quarantine append through a corrupt
    // queue row: the store must stay at the cap, keeping the NEWEST record.
    const seed = Array.from({ length: MAX_QUARANTINE_RECORDS }, (_i, i) => `old-record-${i}`);
    await enqueue(entry("alice", "a-capped"));
    const quarantineKey = await quarantineKeyOf();
    await storage.setItem(quarantineKey, JSON.stringify({ v: 1, records: seed }));
    const queueKey = await itemsKey();
    await storage.setItem(queueKey, "{corrupt"); // readItems quarantines this
    expect(await queueLength("alice")).toBe(0);
    const after = (await stored(quarantineKey)).records as string[];
    expect(after).toHaveLength(MAX_QUARANTINE_RECORDS);
    expect(after[after.length - 1]).toContain("corrupt");
    expect(after).not.toContain("old-record-0"); // the oldest record dropped
    expect(after).toContain(`old-record-${MAX_QUARANTINE_RECORDS - 1}`);
  });

  it("bounds the quarantine store by serialized bytes (cursor-window safety)", async () => {
    // One record near the shared per-row byte ceiling: a second push must
    // drop the older one so the serialized row stays under the ceiling.
    await enqueue(entry("alice", "a-byte-capped"));
    const quarantineKey = await quarantineKeyOf();
    const huge = "x".repeat(1_100_000);
    await storage.setItem(quarantineKey, JSON.stringify({ v: 1, records: [huge] }));
    const queueKey = await itemsKey();
    await storage.setItem(queueKey, "{corrupt");
    expect(await queueLength("alice")).toBe(0);
    const after = (await stored(quarantineKey)).records as string[];
    expect(after).toEqual(["{corrupt"]); // the oversize record was dropped
    const serialized = await storage.getItem(quarantineKey);
    expect(Buffer.byteLength(serialized!, "utf8")).toBeLessThanOrEqual(
      (await import("../src/offlineQueue")).MAX_QUEUE_BYTES,
    );
  });

  // 2026-09-26 audit follow-up: when the NEWEST quarantine record alone
  // exceeds MAX_QUEUE_BYTES, the drop-oldest loop used to keep shifting
  // until the store was EMPTY — destroying the newest record and breaking
  // the "keeps the NEWEST" preservation promise. The loop must stop at the
  // last remaining record, keeping it even oversize (readItems' catch
  // already tolerates an unreadable quarantine row without wedging).
  it("never drops the LAST quarantine record even when it alone exceeds the byte cap", async () => {
    await enqueue(entry("alice", "a-oversize-newest"));
    const quarantineKey = await quarantineKeyOf();
    await storage.setItem(quarantineKey, JSON.stringify({ v: 1, records: ["old-small-1", "old-small-2"] }));
    const queueKey = await itemsKey();
    // A corrupt queue row LARGER than the cap: readItems quarantines it as
    // the newest record, which on its own is already over the ceiling.
    const oversizeCorrupt = `{"corrupt ${"x".repeat(1_100_000)}`;
    await storage.setItem(queueKey, oversizeCorrupt);
    expect(await queueLength("alice")).toBe(0);
    const after = (await stored(quarantineKey)).records as string[];
    // The two older records were dropped, but the NEWEST — though alone
    // over the cap — survived instead of emptying the store.
    expect(after).toHaveLength(1);
    expect(after[0]).toBe(oversizeCorrupt);
    expect(Buffer.byteLength(after[0]!, "utf8")).toBeGreaterThan(MAX_QUEUE_BYTES);
  });

  it("readItems still resolves when the QUARANTINE row itself is unreadable (the catch never wedges)", async () => {
    // The M-M2 wedge: an oversize quarantine key made getItem throw inside
    // the recovery catch, so EVERY queue op on the scope rejected forever.
    await enqueue(entry("alice", "a-wedge-proof"));
    const quarantineKey = await quarantineKeyOf();
    const original = storage.getItem.bind(storage);
    const spy = vi.spyOn(storage, "getItem").mockImplementation(async (key: string) => {
      if (key === quarantineKey) throw new Error("Row too big to be processed due to CursorWindow");
      return original(key);
    });
    try {
      const queueKey = await itemsKey();
      await storage.setItem(queueKey, "{corrupt");
      // Both calls resolve despite the poisoned quarantine read.
      await expect(queueLength("alice")).resolves.toBe(0);
      await expect(enqueue(entry("alice", "a-after-wedge"))).resolves.toBeUndefined();
      expect(await queueLength("alice")).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("bounds the rejected store by count (drop-oldest keeps the newest rejections)", async () => {
    const { MAX_REJECTED_LENGTH } = await import("../src/offlineQueue");
    // A restored/legacy rejected store already at the cap, then one more
    // rejection lands through the flush path.
    await enqueue(entry("alice", "a-latest"));
    const rejectedKey = await rejectedKeyOf();
    const seed = Array.from({ length: MAX_REJECTED_LENGTH }, (_i, i) => entry("alice", `old-rej-${i}`));
    await storage.setItem(rejectedKey, JSON.stringify({ v: 1, items: seed }));
    vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(new ApiError(422, "invalid encrypted blob"));
    expect(await flushQueue("alice")).toBe(0);
    const ids = (await rejectedEntries("alice")).map((i: any) => i.clientEntryId);
    expect(ids).toHaveLength(MAX_REJECTED_LENGTH);
    expect(ids[ids.length - 1]).toBe("a-latest"); // the newest rejection kept
    expect(ids).not.toContain("old-rej-0"); // the oldest dropped
  });

  // 2026-09-26 audit follow-up: the rejected byte bound had the same hole
  // as the quarantine one — a NEWEST rejection that alone exceeds
  // MAX_QUEUE_BYTES emptied the store. Such an item cannot pass enqueue's
  // own cap, but a restored/tampered queue row (never re-capped on read)
  // can carry one into the flush, so the rejection path must honor the
  // same keep-the-last promise.
  it("never drops the LAST rejected entry even when it alone exceeds the byte cap", async () => {
    await enqueue(entry("alice", "a-seed-for-keys"));
    const queueKey = await itemsKey();
    const rejectedKey = await rejectedKeyOf();
    // The queue holds a single entry whose serialized form is ALREADY over
    // the cap (a shape only a restored backup or tamper can produce), and
    // the rejected store holds one small older record.
    const oversize = {
      userId: "alice",
      clientEntryId: "a-huge-newest",
      blobB64: Buffer.alloc(800 * 1024, 7).toString("base64"), // ~1.07 MB serialized
      entryDate: "2026-09-01",
    };
    await storage.setItem(queueKey, JSON.stringify({ v: 1, items: [oversize] }));
    await storage.setItem(rejectedKey, JSON.stringify({ v: 1, items: [entry("alice", "old-rej-small")] }));
    vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(new ApiError(422, "invalid encrypted blob"));

    expect(await flushQueue("alice")).toBe(0);
    expect(await queueLength("alice")).toBe(0);
    // The older small rejection was dropped; the oversize NEWEST survived
    // instead of silently emptying the recovery store.
    const ids = (await rejectedEntries("alice")).map((i: any) => i.clientEntryId);
    expect(ids).toEqual(["a-huge-newest"]);
  });
});

describe("clearQueue mutual exclusion (2026-09-26 audit LOW)", () => {
  it("an enqueue racing clearQueue inside the commit window cannot resurrect the wiped queue", async () => {
    // Hold the enqueue's storage commit open (the exact window where the
    // un-serialized bump+multiRemove used to interleave), fire the wipe
    // while it is pending, then let both settle: nothing may remain.
    let releaseWrite: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    let commitStarted = false;
    const original = storage.setItem.bind(storage);
    const spy = vi.spyOn(storage, "setItem").mockImplementation(async (key: string, value: string) => {
      if (key.includes(".items.")) {
        commitStarted = true;
        await gate; // the enqueue's queue write pends here
      }
      return original(key, value);
    });
    try {
      const saving = enqueue(entry("alice", "a-race"));
      await vi.waitFor(() => expect(commitStarted).toBe(true));
      const wiping = clearQueue("alice");
      releaseWrite();
      await Promise.all([saving, wiping]);
    } finally {
      spy.mockRestore();
    }
    expect(await queueLength("alice")).toBe(0);
    expect(await scopedKeys("items")).toHaveLength(0);
  });
});

// --- rotation parity (independent audit 2026-09-27, P2) ------------------------
//
// The v1 password rotation drains the queue BEFORE any server-side step and
// re-seals whatever is still held locally (rejected entries, or items queued
// by a racing write mid-rotation) old→new data key afterwards. These pin the
// queue-side halves; the rotation orchestration is pinned in
// tests/securityPins.test.ts.
describe("drainPendingQueueForRotation + rewrapQueue", () => {
  const OLD_KEY = Buffer.alloc(32, 1);
  const NEW_KEY = Buffer.alloc(32, 2);

  it("drain flushes best-effort and reports the REMAINING count honestly", async () => {
    await enqueue(entry("alice", "d-1"));
    expect(await drainPendingQueueForRotation("alice")).toBe(0); // it left
    expect(await queueLength("alice")).toBe(0);

    // A 503 (retryable) keeps the item queued — the rotation must see 1 and
    // abort rather than orphan the blob under the retired key.
    vi.mocked(api.createQueuedEntry).mockRejectedValue(new ApiError(503, "server busy"));
    await enqueue(entry("alice", "d-2"));
    expect(await drainPendingQueueForRotation("alice")).toBe(1);
  });

  it("rewrapQueue re-seals queue AND rejected blobs old→new under the SAME AAD; corrupt blobs stay as-is", async () => {
    const { encrypt, decrypt } = await import("../src/crypto/envelope");
    const { buildAad } = await import("../src/crypto/aad");

    // One item parked in REJECTED (a 400 upload rejection moves it there).
    vi.mocked(api.createQueuedEntry).mockRejectedValueOnce(new ApiError(400, "invalid blob"));
    await enqueue({
      userId: "alice",
      clientEntryId: "rejected-1",
      blobB64: encrypt(OLD_KEY, Buffer.from("rejected text"), buildAad("entry", "alice", "rejected-1", "1")).toString("base64"),
      entryDate: "2026-09-01",
    });
    await flushQueue("alice");
    expect(await rejectedEntryCount("alice")).toBe(1);

    // One item still QUEUED (the mid-rotation race), legacy-AAD-bound.
    await enqueue({
      userId: "alice",
      clientEntryId: "queued-1",
      blobB64: encrypt(OLD_KEY, Buffer.from("queued text"), buildAad("entry", "alice", "queued-1")).toString("base64"),
      entryDate: "2026-09-01",
    });
    // One corrupt blob that no key can open.
    const corruptB64 = Buffer.alloc(48, 7).toString("base64");
    await enqueue({ userId: "alice", clientEntryId: "corrupt-1", blobB64: corruptB64, entryDate: "2026-09-01" });

    await rewrapQueue("alice", OLD_KEY, NEW_KEY);

    const rejected = await rejectedEntries("alice");
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.clientEntryId).toBe("rejected-1");
    // Opens under the NEW key with the SAME version-bound AAD…
    expect(
      decrypt(NEW_KEY, Buffer.from(rejected[0]!.blobB64, "base64"), buildAad("entry", "alice", "rejected-1", "1")).toString(),
    ).toBe("rejected text");
    // …and no longer under the old one (the rewrap really happened).
    expect(() =>
      decrypt(OLD_KEY, Buffer.from(rejected[0]!.blobB64, "base64"), buildAad("entry", "alice", "rejected-1", "1")),
    ).toThrow();

    const raw = await storage.getItem(await itemsKeyContaining("queued-1"));
    const parsed = JSON.parse(raw!) as { items: Array<{ clientEntryId: string; blobB64: string }> };
    const queued = parsed.items.find((i) => i.clientEntryId === "queued-1")!;
    // The legacy three-part AAD is honored on rewrap (first-generation rule).
    expect(
      decrypt(NEW_KEY, Buffer.from(queued.blobB64, "base64"), buildAad("entry", "alice", "queued-1")).toString(),
    ).toBe("queued text");

    // The corrupt blob is left EXACTLY as-is — visible quarantine on requeue,
    // never silently destroyed and never blocking the rotation.
    const corrupt = parsed.items.find((i) => i.clientEntryId === "corrupt-1")!;
    expect(corrupt.blobB64).toBe(corruptB64);
  });
});

it.each(["accepted", "rejected"] as const)("does not send a finished %s entry a second time when the connection subsequently fails", async outcome => {
  const row = entry("alice", "finite-network-receipt");
  await enqueue(row);
  let observedDuplicate!: () => void;
  let releaseDuplicate!: () => void;
  const duplicate = new Promise<void>(resolve => { observedDuplicate = resolve; });
  const connectionFailure = new Promise<void>(resolve => { releaseDuplicate = resolve; });
  api.createQueuedEntry.mockImplementation(async () => {
    observedDuplicate();
    await connectionFailure;
    throw new ApiError(503, "temporarily unavailable");
  });
  if (outcome === "accepted") api.createQueuedEntry.mockResolvedValueOnce({});
  else api.createQueuedEntry.mockRejectedValueOnce(new ApiError(422, "entry was rejected"));

  const flushing = flushQueue("alice");
  try {
    // Either delivery finishes or the transport actually receives a duplicate.
    // Both are observable without a timer, including from a looping sender.
    await Promise.race([flushing, duplicate]);
    expect(api.createQueuedEntry).toHaveBeenCalledTimes(1);
    await expect(flushing).resolves.toBe(outcome === "accepted" ? 1 : 0);
    expect(await queueLength("alice")).toBe(0);
    expect(await rejectedEntryCount("alice")).toBe(outcome === "rejected" ? 1 : 0);
  } finally {
    abortInFlightFlush();
    releaseDuplicate();
    await flushing;
  }
});
