import { afterEach, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { requestAccountDownload, storageKeys, withLock } from "../src/platform";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("preserves the local storage API in a cold browser environment", async () => {
  const dom = new JSDOM("", { url: "https://example.test" });
  vi.stubGlobal("window", dom.window);
  vi.resetModules();
  try {
    const { localStore } = await import("../src/platform");
    const key = "mindpattern.language.pref";
    localStore.set(key, "es");
    expect(dom.window.localStorage.getItem(key)).toBe("es");
    expect(localStore.get(key)).toBe("es");
    localStore.remove(key);
    expect(dom.window.localStorage.getItem(key)).toBeNull();
    expect(localStore.get(key)).toBeNull();
  } finally {
    dom.window.close();
  }
});

it("hands the download ticket to the native form as a successful hidden input", () => {
  const dom = new JSDOM("", { url: "https://example.test" });
  vi.stubGlobal("document", dom.window.document);
  try {
    const ticket = "A".repeat(43);
    let postedTicket: FormDataEntryValue | null | undefined;
    vi.spyOn(dom.window.HTMLFormElement.prototype, "submit").mockImplementation(function (this: HTMLFormElement) {
      postedTicket = new dom.window.FormData(this).get("ticket");
    });
    expect(requestAccountDownload(ticket)).toBe(true);
    expect(postedTicket).toBe(ticket);
    expect(dom.window.document.querySelector("form")).toBeNull();
  } finally {
    dom.window.close();
  }
});

it("omits a vanished browser storage key when records change during enumeration", () => {
  const dom = new JSDOM("", { url: "https://example.test" });
  const storage = dom.window.localStorage;
  try {
    storage.setItem("remove-during-read", "payload");
    const readKey = dom.window.Storage.prototype.key;
    vi.spyOn(dom.window.Storage.prototype, "key").mockImplementation(function (this: Storage, index: number) {
      this.removeItem("remove-during-read");
      return readKey.call(this, index);
    });
    expect(storageKeys(storage)).toEqual([]);
  } finally {
    dom.window.close();
  }
});

it("finishes at the reduced browser storage boundary during concurrent replacement", () => {
  const dom = new JSDOM("", { url: "https://example.test" });
  const storage = dom.window.localStorage;
  try {
    storage.setItem("retained-key", "payload");
    storage.setItem("retired-first", "payload");
    storage.setItem("retired-second", "payload");
    const readKey = dom.window.Storage.prototype.key;
    vi.spyOn(dom.window.Storage.prototype, "key").mockImplementation(function (this: Storage, index: number) {
      if (index === 0) {
        this.removeItem("retired-first");
        this.removeItem("retired-second");
      } else {
        this.setItem("newly-written-key", "payload");
      }
      return readKey.call(this, index);
    });
    expect(storageKeys(storage)).toEqual(["retained-key"]);
  } finally {
    dom.window.close();
  }
});

it("returns the supported retry message when the browser supplies no lock capability", async () => {
  vi.stubGlobal("navigator", undefined);
  await expect(withLock("preference-change", async () => undefined)).rejects.toThrow("Safe shared storage locking is unavailable");
});
