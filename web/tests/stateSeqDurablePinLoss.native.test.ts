import { expect, it, vi } from "vitest";

async function freshGuardWithStorage(records: Map<string, string>) {
  vi.resetModules();
  const { kv, setKvBackendForTests } = await import("../src/kvstore");
  const { checkAnalysisGeneration } = await import("../src/stateSeqGuard");
  setKvBackendForTests({
    getItem: async key => records.get(key) ?? null,
    setItem: async (key, value) => { records.set(key, value); },
    removeItem: async key => { records.delete(key); },
    keys: async () => [...records.keys()],
  });
  return { kv, checkAnalysisGeneration, close: () => setKvBackendForTests(null) };
}

it("checks the retained generation before accepting the first analysis response in a fresh session", async () => {
  const owner = "first-analysis-generation-owner";
  const slot = `mindpattern.stateSeq.${owner}`;
  const guard = await freshGuardWithStorage(new Map([[slot, "9"]]));
  try {
    await expect(guard.checkAnalysisGeneration(owner, 8, 8)).rejects.toThrow("freshness check");
    expect(await guard.kv.getItem(slot)).toBe("9");
  } finally {
    guard.close();
  }
});

it("retains an observed durable generation when its stored copy disappears", async () => {
  const owner = "previously-stored-generation-owner";
  const slot = `mindpattern.stateSeq.${owner}`;
  const guard = await freshGuardWithStorage(new Map([[slot, "9"]]));
  try {
    await guard.checkAnalysisGeneration(owner, 9, 9);
    await guard.kv.removeItem(slot);
    // Removing the durable copy cannot authorize an older authenticated
    // response during the same process lifetime.
    await expect(guard.checkAnalysisGeneration(owner, 8, 8)).rejects.toThrow();
  } finally {
    guard.close();
  }
});

it("preserves a newer generation committed while repairing a stale local pin", async () => {
  const owner = "healing-raced-by-another-tab";
  const slot = `mindpattern.stateSeq.${owner}`;
  const records = new Map([[slot, "9"]]);
  const guard = await freshGuardWithStorage(records);
  await guard.checkAnalysisGeneration(owner, 9, 9);
  records.set(slot, "5");
  const readStored = records.get.bind(records);
  const staleRead = vi.spyOn(records, "get").mockImplementationOnce(key => {
    const previous = readStored(key);
    records.set(slot, "12");
    return previous;
  });
  try {
    const result = await Promise.allSettled([guard.checkAnalysisGeneration(owner, 9, 9)]);
    expect(records.get(slot)).toBe("12");
    expect(result[0]).toMatchObject({ status: "rejected", reason: { message: expect.stringContaining("freshness check") } });
    records.delete(slot);
    await expect(guard.checkAnalysisGeneration(owner, 10, 10)).rejects.toThrow("freshness check");
  } finally {
    staleRead.mockRestore();
    guard.close();
  }
});

it("uses a newer in-process pin after an older storage read completes", async () => {
  const owner = "older-storage-read";
  const slot = `mindpattern.stateSeq.${owner}`;
  const records = new Map([[slot, "3"]]);
  const guard = await freshGuardWithStorage(records);
  let entered!: () => void;
  let release!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  const getItem = guard.kv.getItem.bind(guard.kv);
  const oldRead = vi.spyOn(guard.kv, "getItem").mockImplementationOnce(async key => {
    const previous = await getItem(key);
    entered();
    await hold;
    return previous;
  });
  const older = guard.checkAnalysisGeneration(owner, 7, 7);
  void older.catch(() => undefined);
  try {
    const first = await Promise.race([
      reading.then(() => "reading"),
      older.then(() => "completed", () => "refused"),
    ]);
    expect(first).toBe("reading");
    await guard.checkAnalysisGeneration(owner, 12, 12);
    release();
    await expect(older).rejects.toThrow("freshness check");
    expect(records.get(slot)).toBe("12");
  } finally {
    release();
    await older.catch(() => undefined);
    oldRead.mockRestore();
    guard.close();
  }
});

it("merges a newer in-process pin before completing a waiting repair", async () => {
  const owner = "generation-repair-waiting-for-lock";
  const slot = `mindpattern.stateSeq.${owner}`;
  const records = new Map([[slot, "9"]]);
  const guard = await freshGuardWithStorage(records);
  await guard.checkAnalysisGeneration(owner, 9, 9);
  records.set(slot, "5");
  let requested!: () => void;
  let release!: () => void;
  const queued = new Promise<void>(resolve => { requested = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  const request = vi.spyOn(navigator.locks, "request").mockImplementationOnce(async (_name, run) => {
    requested();
    await hold;
    return (run as () => Promise<void>)();
  });
  const older = guard.checkAnalysisGeneration(owner, 9, 9);
  void older.catch(() => undefined);
  try {
    const first = await Promise.race([queued.then(() => "queued"), older.then(() => "accepted", () => "refused")]);
    expect(first).toBe("queued");
    records.set(slot, "12");
    await guard.checkAnalysisGeneration(owner, 12, 12);
    records.set(slot, "5");
    release();
    await expect(older).rejects.toThrow("freshness check");
    expect(records.get(slot)).toBe("12");
  } finally {
    release();
    await older.catch(() => undefined);
    request.mockRestore();
    guard.close();
  }
});

it("checks a pin that advances between lock completion and the older check returning", async () => {
  const owner = "generation-advanced-after-lock";
  const slot = `mindpattern.stateSeq.${owner}`;
  const records = new Map([[slot, "9"]]);
  const guard = await freshGuardWithStorage(records);
  await guard.checkAnalysisGeneration(owner, 9, 9);
  records.set(slot, "5");
  const request = vi.spyOn(navigator.locks, "request").mockImplementationOnce(async (_name, run) => {
    const repaired = await (run as () => Promise<void>)();
    records.set(slot, "12");
    await guard.checkAnalysisGeneration(owner, 12, 12);
    return repaired;
  });
  try {
    await expect(guard.checkAnalysisGeneration(owner, 9, 9)).rejects.toThrow("freshness check");
    expect(records.get(slot)).toBe("12");
  } finally {
    request.mockRestore();
    guard.close();
  }
});

it("retains a newly accepted generation when its stored copy disappears", async () => {
  const owner = "newly-accepted-generation-owner";
  const slot = `mindpattern.stateSeq.${owner}`;
  const guard = await freshGuardWithStorage(new Map());
  try {
    await guard.checkAnalysisGeneration(owner, 9, 9);
    expect(await guard.kv.getItem(slot)).toBe("9");
    await guard.kv.removeItem(slot);
    await expect(guard.checkAnalysisGeneration(owner, 8, 8)).rejects.toThrow();
  } finally {
    guard.close();
  }
});

it("accepts legacy responses with either generation missing only while the account has no pin", async () => {
  const owner = "legacy-partial-generation";
  const guard = await freshGuardWithStorage(new Map());
  try {
    await expect(guard.checkAnalysisGeneration(owner, undefined, 3)).resolves.toBeUndefined();
    await expect(guard.checkAnalysisGeneration(owner, 3, undefined)).resolves.toBeUndefined();
    await guard.checkAnalysisGeneration(owner, 3, 3);
    await expect(guard.checkAnalysisGeneration(owner, undefined, 3)).rejects.toThrow("freshness check");
    await expect(guard.checkAnalysisGeneration(owner, 3, undefined)).rejects.toThrow("freshness check");
  } finally {
    guard.close();
  }
});

it("accepts the pinned generation while the device refuses writes or becomes unreadable", async () => {
  const owner = "read-only-generation";
  const records = new Map([[`mindpattern.stateSeq.${owner}`, "9"]]);
  const guard = await freshGuardWithStorage(records);
  try {
    await guard.checkAnalysisGeneration(owner, 9, 9);
    vi.spyOn(records, "set").mockImplementation(() => { throw new Error("Device cannot write"); });
    await expect(guard.checkAnalysisGeneration(owner, 9, 9)).resolves.toBeUndefined();
    vi.spyOn(records, "get").mockImplementation(() => { throw new Error("Device cannot read"); });
    await expect(guard.checkAnalysisGeneration(owner, 9, 9)).resolves.toBeUndefined();
    await expect(guard.checkAnalysisGeneration(owner, 8, 8)).rejects.toThrow("freshness check");
  } finally {
    guard.close();
  }
});

it("retains the newest durable generation when another tab advances it before lock acquisition", async () => {
  const owner = "concurrent-generation";
  const slot = `mindpattern.stateSeq.${owner}`;
  const records = new Map([[slot, "3"]]);
  const guard = await freshGuardWithStorage(records);
  const hostLock = vi.spyOn(navigator.locks, "request").mockImplementationOnce(async (_name, run) => {
    records.set(slot, "12");
    return (run as () => Promise<void>)();
  });
  try {
    await expect(guard.checkAnalysisGeneration(owner, 7, 7)).resolves.toBeUndefined();
    expect(records.get(slot)).toBe("12");
    await expect(guard.checkAnalysisGeneration(owner, 8, 8)).rejects.toThrow("freshness check");
  } finally {
    hostLock.mockRestore();
    guard.close();
  }
});

it("makes an advancing response durable for the next fresh process", async () => {
  const owner = "advance-past-existing-pin";
  const records = new Map([[`mindpattern.stateSeq.${owner}`, "3"]]);
  const first = await freshGuardWithStorage(records);
  try { await first.checkAnalysisGeneration(owner, 7, 7); }
  finally { first.close(); }
  const restarted = await freshGuardWithStorage(records);
  try {
    await expect(restarted.checkAnalysisGeneration(owner, 6, 6)).rejects.toThrow("freshness check");
  } finally {
    restarted.close();
  }
});

it("accepts a sibling tab's equal durable commit if a redundant write would fail", async () => {
  const owner = "concurrent-equal-generation";
  const slot = `mindpattern.stateSeq.${owner}`;
  const records = new Map([[slot, "3"]]);
  const guard = await freshGuardWithStorage(records);
  const hostLock = vi.spyOn(navigator.locks, "request").mockImplementationOnce(async (_name, run) => {
    records.set(slot, "7");
    vi.spyOn(records, "set").mockImplementation(() => { throw new Error("Storage quota reached"); });
    return (run as () => Promise<void>)();
  });
  try {
    await expect(guard.checkAnalysisGeneration(owner, 7, 7)).resolves.toBeUndefined();
    expect(records.get(slot)).toBe("7");
  } finally {
    hostLock.mockRestore();
    guard.close();
  }
});

it("can display an already validated generation when the browser refuses new lock requests", async () => {
  const owner = "read-only-lock-generation";
  const guard = await freshGuardWithStorage(new Map([[`mindpattern.stateSeq.${owner}`, "9"]]));
  const unavailable = vi.spyOn(navigator.locks, "request").mockRejectedValue(new Error("Device lock service unavailable"));
  try {
    await expect(guard.checkAnalysisGeneration(owner, 9, 9)).resolves.toBeUndefined();
    await expect(guard.checkAnalysisGeneration(owner, 10, 10)).rejects.toThrow();
    unavailable.mockRestore();
    await expect(guard.checkAnalysisGeneration(owner, 9, 9)).rejects.toThrow("freshness check");
  } finally {
    unavailable.mockRestore();
    guard.close();
  }
});

it("accepts a legacy response with an unusable negative pin on read-only storage", async () => {
  const owner = "damaged-legacy-generation";
  const records = new Map([[`mindpattern.stateSeq.${owner}`, "-1"]]);
  const guard = await freshGuardWithStorage(records);
  vi.spyOn(records, "set").mockImplementation(() => { throw new Error("Storage is read-only"); });
  try {
    await expect(guard.checkAnalysisGeneration(owner, undefined, undefined)).resolves.toBeUndefined();
  } finally {
    guard.close();
  }
});

it("uses independent browser locks when two accounts advance their durable pins", async () => {
  const records = new Map<string, string>();
  const guard = await freshGuardWithStorage(records);
  const locks = vi.spyOn(navigator.locks, "request");
  try {
    await guard.checkAnalysisGeneration("first-owner", 2, 2);
    const first = new Set(locks.mock.calls.map(call => call[0]));
    locks.mockClear();
    await guard.checkAnalysisGeneration("second-owner", 1, 1);
    const second = locks.mock.calls.map(call => call[0]);
    expect(first.size).toBeGreaterThan(0);
    expect(second.length).toBeGreaterThan(0);
    expect(second.every(name => !first.has(name))).toBe(true);
    expect([...records.values()].sort()).toEqual(["1", "2"]);
  } finally {
    locks.mockRestore();
    guard.close();
  }
});
