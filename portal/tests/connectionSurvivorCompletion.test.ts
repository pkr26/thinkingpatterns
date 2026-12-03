import { forceCloseDatabase, IDBFactory } from "fake-indexeddb";
import { expect, it, vi } from "vitest";
import { kv, resetKvConnectionForTests, setKvBackendForTests } from "../src/kvstore";
import { runTestControl } from "./helpers/testControl";

it("keeps the replacement encrypted-storage connection when the retiring connection also reports an abnormal close", async () => {
  runTestControl(setKvBackendForTests, null); runTestControl(resetKvConnectionForTests);
  const factory = new IDBFactory(), connections: IDBDatabase[] = [], events: string[] = [];
  vi.stubGlobal("indexedDB", factory);
  const open = factory.open.bind(factory);
  const opened = vi.spyOn(factory, "open").mockImplementation((...args) => {
    const req = open(...args);
    req.addEventListener("success", () => connections.push(req.result));
    return req;
  });
  try {
    await kv.setItem("original", "old acknowledged ciphertext");
    const old = connections[0]!;
    const tx = old.transaction("kv", "readonly");
    const store = tx.objectStore("kv");
    let notified = false, finished = false, outstanding = 0;
    const read = (): void => {
      const request = store.get("original");
      request.onsuccess = () => {
        outstanding++;
        if (!notified && outstanding < 80) read();
      };
    };
    read();
    tx.addEventListener("complete", () => { finished = true; });
    const closed = new Promise<void>((resolve) => old.addEventListener("close", () => { events.push("abnormal close"); resolve(); }));
    const replacement = new Promise<void>((resolve, reject) => {
      old.addEventListener("versionchange", () => {
        notified = true;
        queueMicrotask(() => {
          // The original onversionchange has called close(), but this live
          // transaction keeps the old handle from finishing its graceful close.
          if (finished) { reject(new Error("SetupError: original transaction already retired")); return; }
          events.push("replacement requested");
          const write = kv.setItem("new", "replacement acknowledged ciphertext");
          // The installed helper receives a live connection; its declaration
          // incorrectly describes the constructor instead of the instance.
          const reportHostDisconnect = forceCloseDatabase as unknown as (db: IDBDatabase) => void;
          reportHostDisconnect(old);
          void write.then(resolve, reject);
        });
      });
    });
    const deletion = factory.deleteDatabase("mindpattern-portal");
    const deleted = new Promise<void>((resolve, reject) => {
      deletion.onsuccess = () => resolve(); deletion.onerror = () => reject(deletion.error);
    });
    await Promise.all([deleted, replacement, closed]);
    expect(events).toEqual(["replacement requested", "abnormal close"]);
    // New handles can be denied while the already-open connection remains usable.
    // The current connection must still serve its acknowledged record.
    opened.mockImplementation(() => { throw new DOMException("New connections unavailable", "NotAllowedError"); });
    const result = await kv.getItem("new").then((value) => ({ value }), (error: Error) => ({ error: error.name }));
    expect(result, "the still-open replacement can read its acknowledged record").toEqual({ value: "replacement acknowledged ciphertext" });
    expect(await kv.getItem("original")).toBeNull();
    expect(opened, "a late close cannot evict the healthy replacement connection").toHaveBeenCalledTimes(2);
  } finally {
    for (const db of connections) db.close();
    opened.mockRestore(); runTestControl(resetKvConnectionForTests); vi.unstubAllGlobals();
  }
});
