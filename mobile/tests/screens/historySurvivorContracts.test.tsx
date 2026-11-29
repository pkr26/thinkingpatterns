import React from "react";
import ReactTestRenderer, { act } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Alert, FlatList, Text, TextInput, TouchableOpacity } from "react-native";
import { HistoryScreen } from "../../src/screens/HistoryScreen";
import { MoodCalendar } from "../../src/components/MoodCalendar";
import { api } from "../../src/api/client";
import { vault } from "../../src/vault";
import { accountStorageKey } from "../../src/accountStorage";
import { decryptEntry, encryptEntry } from "../../src/crypto/journalCrypto";
import { buildAad, encrypt } from "../../src/crypto/envelope";
import { clearCrisisDialogStamp } from "../../src/crisisDialog";
import { resetEntryVersionMirrors } from "../../src/entryVersions";
import { setSecureStoreBackend } from "../../src/secureStore";
import { __resetLocalKeyLifecycleForTests } from "../../src/localWriteGuard";
import { t } from "../../src/strings";
import { runTestControl } from "../helpers/testControl";
import storage from "../helpers/storageMock";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const USER = "c".repeat(32);
const KEY = Buffer.alloc(32, 7);
const DAY = "2026-10-05";
let root: ReturnType<typeof ReactTestRenderer.create> | undefined;

function response(url: string, body: unknown, headers: Record<string, string> = {}) {
  const result = new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json", ...headers } });
  Object.defineProperty(result, "url", { value: url });
  return result;
}
function entry(id: string, text: string) {
  return {
    id: `server-${id}`, client_entry_id: id, entry_date: DAY,
    received_at: `${DAY}T12:00:00Z`, content_version: 1,
    blob: encryptEntry({ dataKey: KEY }, USER, id, text, DAY, null, undefined, 1).blobB64,
  };
}
async function flush() {
  await act(async () => { for (let turn = 0; turn < 80; turn++) await Promise.resolve(); });
}
async function mount(navigation = { navigate: vi.fn() }) {
  await act(async () => { root = ReactTestRenderer.create(<HistoryScreen navigation={navigation} />); });
  await flush();
}
function text() {
  return root!.root.findAllByType(Text).flatMap(node => node.props.children).flat(Infinity)
    .filter(value => typeof value === "string" || typeof value === "number").join(" ");
}
async function press(label: string) {
  const button = root!.root.findAllByType(TouchableOpacity).find(node => node.props.accessibilityLabel === label);
  expect(button, `public History action: ${label}`).toBeDefined();
  expect(button!.props.disabled).not.toBe(true);
  await act(async () => { void button!.props.onPress(); });
  await flush();
}
async function chooseAlert(label: string) {
  const choices = vi.mocked(Alert.alert).mock.lastCall?.[2] ?? [];
  const choice = choices.find(button => button.text === label);
  expect(choice, `public History confirmation: ${label}`).toBeDefined();
  await act(async () => { void choice!.onPress?.(); });
  await flush();
}

beforeEach(async () => {
  vi.restoreAllMocks();
  storage.__reset();
  runTestControl(setSecureStoreBackend, null);
  runTestControl(__resetLocalKeyLifecycleForTests);
  runTestControl(resetEntryVersionMirrors);
  vault.lock();
  await api.setSession("history-survivor-bearer", USER, "history-survivor");
  vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 3), dataKey: Buffer.from(KEY) }, USER);
  await clearCrisisDialogStamp(USER);
});
afterEach(async () => {
  if (root) { await act(async () => root!.unmount()); root = undefined; }
  vault.lock();
  await api.clearSession();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("History public boundary contracts", () => {
  it("editing an authenticated row discards string ratings rather than coercing them into check-ins", async () => {
    const id = "history-string-ratings";
    const row = entry(id, "Earlier plain writing");
    row.blob = encrypt(KEY, Buffer.from(JSON.stringify({
      v: 2, text: "Earlier plain writing", created_at: DAY,
      sentiment: "1", energy: "4", sleep: "3",
    })), buildAad("entry", USER, id, "1")).toString("base64");
    let accepted: ReturnType<typeof decryptEntry> | undefined;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (init.method === "PUT") {
        const body = JSON.parse(init.body as string);
        accepted = decryptEntry({ dataKey: KEY }, USER, id, body.blob, body.content_version);
        return response(url, {});
      }
      return response(url, [row], { "X-Entries-Revision": "1" });
    });
    await mount();
    await press("Entry from Monday, October 5, 2026");
    await press("Edit this entry");
    await act(async () => root!.root.findAllByType(TextInput)
      .find(node => node.props.accessibilityLabel === "Edit entry")!.props.onChangeText("Updated plain writing"));
    await press("Save changes");
    expect(accepted?.text).toBe("Updated plain writing");
    expect(accepted?.sentiment).toBeNull();
    expect(accepted).not.toHaveProperty("energy");
    expect(accepted).not.toHaveProperty("sleep");
    expect(text()).toContain("Updated plain writing");
  });

  it("a valid first page leaves its next encrypted page physically available", async () => {
    const rows = [entry("history-first-continuation", "First bounded writing")];
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      requested.push(url);
      return response(url, rows, { "X-Entries-Revision": "1", "X-Next-Offset": "1" });
    });
    await mount();
    expect(root!.root.findByType(FlatList).props.data).toHaveLength(1);
    expect(requested).toHaveLength(1);
    const download = root!.root.findAllByType(TouchableOpacity)
      .find(node => node.props.accessibilityLabel === "Load older encrypted journal entries");
    expect(download).toBeDefined();
    expect(download!.props.disabled).not.toBe(true);
  });

  it("ignores a queued older-page press while a replacement first page is pending", async () => {
    const row = entry("history-older-queued", "Existing history row");
    const offsets: string[] = [];
    let release!: () => void;
    const replacement = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal("fetch", async (url: string) => {
      const offset = new URL(url).searchParams.get("offset") ?? "0";
      offsets.push(offset);
      if (offset === "0" && offsets.length === 2) await replacement;
      return offset === "0"
        ? response(url, [row], { "X-Entries-Revision": "1", "X-Next-Offset": "1" })
        : response(url, [], { "X-Entries-Revision": "1" });
    });
    let focus!: () => void;
    const navigation = { navigate: vi.fn(), addListener: (_event: string, callback: () => void) => {
      focus = callback;
      return () => {};
    } };
    await mount(navigation);
    const download = root!.root.findAllByType(TouchableOpacity).find(node =>
      node.props.accessibilityLabel === "Load older encrypted journal entries");
    expect(download).toBeDefined();
    const oldPress = download!.props.onPress;
    try {
      await act(async () => { focus(); focus(); });
      await flush();
      expect(offsets).toEqual(["0", "0"]);
      await act(async () => oldPress());
      await flush();
      expect(offsets).toEqual(["0", "0"]);
    } finally {
      release();
      await flush();
    }
  });

  it("retires its queued older-page press when a replacement first page fails", async () => {
    const row = entry("history-older-retired", "Existing history row");
    const offsets: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const offset = new URL(url).searchParams.get("offset") ?? "0";
      offsets.push(offset);
      if (offset === "0" && offsets.length === 2) {
        const failure = new Response(JSON.stringify({ detail: "Temporarily unavailable" }), { status: 503 });
        Object.defineProperty(failure, "url", { value: url });
        return failure;
      }
      return offset === "0"
        ? response(url, [row], { "X-Entries-Revision": "1", "X-Next-Offset": "1" })
        : response(url, [], { "X-Entries-Revision": "1" });
    });
    let focus!: () => void;
    const navigation = { navigate: vi.fn(), addListener: (_event: string, callback: () => void) => {
      focus = callback;
      return () => {};
    } };
    await mount(navigation);
    const download = root!.root.findAllByType(TouchableOpacity).find(node =>
      node.props.accessibilityLabel === "Load older encrypted journal entries");
    expect(download).toBeDefined();
    const oldPress = download!.props.onPress;
    await act(async () => { focus(); focus(); });
    await flush();
    expect(offsets).toEqual(["0", "0"]);
    expect(root!.root.findAllByType(Text).some(node => node.props.accessibilityRole === "alert")).toBe(true);

    await act(async () => oldPress());
    await flush();
    expect(offsets).toEqual(["0", "0"]);
  });

  it("waits for the first page's local overlay before admitting another page", async () => {
    const row = entry("history-mood-overlay-pending", "The first journal page");
    const offsets: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const offset = new URL(url).searchParams.get("offset") ?? "0";
      offsets.push(offset);
      return offset === "0"
        ? response(url, [row], { "X-Entries-Revision": "1", "X-Next-Offset": "1" })
        : response(url, [], { "X-Entries-Revision": "1" });
    });
    let entered = false;
    let release!: () => void;
    const mood = new Promise<void>(resolve => { release = resolve; });
    const getItem = storage.getItem.bind(storage);
    vi.spyOn(storage, "getItem").mockImplementation(async slot => {
      if (slot === accountStorageKey.moodLog(USER)) { entered = true; await mood; }
      return getItem(slot);
    });
    const label = "Load older encrypted journal entries";
    try {
      await mount();
      expect(entered).toBe(true);
      await press(label);
      expect(offsets).toEqual(["0"]);
    } finally {
      release();
      await flush();
    }
    await press(label);
    expect(offsets).toEqual(["0", "1"]);
  });

  it("dispatches only one delete for two queued releases on the same confirmation", async () => {
    const row = entry("history-single-delete", "The selected entry");
    let deletes = 0;
    let release!: () => void;
    const receipt = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (init.method === "DELETE") {
        deletes++;
        await receipt;
        return new Response(null, { status: 204 });
      }
      return response(url, [row], { "X-Entries-Revision": "1" });
    });

    await mount();
    await press("Entry from Monday, October 5, 2026");
    await press("Delete this entry");
    await chooseAlert("Delete");
    const confirm = vi.mocked(Alert.alert).mock.lastCall?.[2]?.find(button => button.text === "Delete permanently");
    expect(confirm?.onPress).toBeTypeOf("function");
    try {
      await act(async () => { confirm!.onPress!(); confirm!.onPress!(); });
      await flush();
      expect(deletes).toBe(1);
    } finally {
      release();
      await flush();
    }
  });

  it("retires queued history loads and delete dialogs when their route unmounts", async () => {
    const row = entry("history-retired-controls", "Writing for the retired view");
    vi.stubGlobal("fetch", async (url: string) => response(url, [row], {
      "X-Entries-Revision": "1", "X-Next-Offset": "1",
    }));
    let focus: (() => void) | undefined;
    const navigation = { navigate: vi.fn(), addListener: (event: string, callback: () => void) => {
      if (event === "focus") focus = callback;
      return () => {};
    } };
    await mount(navigation);
    expect(focus).toBeTypeOf("function");
    const retiredFocus = focus!;
    await act(async () => retiredFocus());
    const retiredMonth = root!.root.findByType(MoodCalendar).props.onViewChange;
    const retiredOlder = root!.root.findAllByType(TouchableOpacity).find(node =>
      node.props.accessibilityLabel === "Load older encrypted journal entries")?.props.onPress;
    expect(retiredOlder).toBeTypeOf("function");
    await press("Entry from Monday, October 5, 2026");
    const retiredDelete = root!.root.findAllByType(TouchableOpacity).find(node =>
      node.props.accessibilityLabel === "Delete this entry")?.props.onPress;
    expect(retiredDelete).toBeTypeOf("function");

    const accountRead = vi.spyOn(api, "getUserId");
    await act(async () => { root!.unmount(); root = undefined; });
    accountRead.mockClear();
    vi.mocked(Alert.alert).mockClear();
    await act(async () => { retiredFocus(); retiredMonth(2025, 1); retiredOlder(); retiredDelete(); });
    await flush();
    expect(accountRead).not.toHaveBeenCalled();
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  it("keeps the five-page cap visible after a queued extra page tap", async () => {
    const offsets: number[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const offset = Number(new URL(url).searchParams.get("offset") ?? 0);
      offsets.push(offset);
      return response(url, [entry(`history-cap-${offset}`, `History row ${offset}`)], {
        "X-Entries-Revision": "1", "X-Next-Offset": String(offset + 1),
      });
    });
    await mount();
    const label = "Load older encrypted journal entries";
    const pending = root!.root.findAllByType(TouchableOpacity).find(node => node.props.accessibilityLabel === label);
    expect(pending).toBeDefined();
    const onPress = pending!.props.onPress;
    for (let page = 1; page < 5; page++) await press(label);
    const warning = t("history.limitReached", { rows: 500 });
    expect(text()).toContain(warning);
    await act(async () => onPress());
    await flush();
    expect(text()).toContain(warning);
    expect(offsets).toEqual([0, 1, 2, 3, 4]);
  });

  it.each(["data key", "vault owner"] as const)("a pending deletion cannot report into a mounted screen after its %s is replaced", async replacement => {
    const row = entry("history-key-replacement", "Writing owned by the earlier key");
    let reached = false;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (init.method === "DELETE") {
        reached = true;
        await held;
        throw new TypeError("The earlier deletion lost its connection");
      }
      return response(url, [row], { "X-Entries-Revision": "1" });
    });
    await mount();
    await press("Entry from Monday, October 5, 2026");
    await press("Delete this entry");
    await chooseAlert("Delete");
    await chooseAlert("Delete permanently");
    expect(reached).toBe(true);
    // The vault takes ownership and zeroizes the previous material itself.
    // A changed account must retire the operation even if the provider
    // reuses the key allocation during that handoff.
    const nextKey = replacement === "vault owner" ? vault.get().dataKey : Buffer.alloc(32, 19);
    await act(async () => vault.unlock({
      masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 4), dataKey: nextKey,
    }, replacement === "vault owner" ? "d".repeat(32) : USER));
    vi.mocked(Alert.alert).mockClear();
    release();
    await flush();
    expect(vi.mocked(Alert.alert).mock.calls).toEqual([]);
  });

  it("an overlapping calendar download preserves the authenticated rows already shown", async () => {
    const row = entry("history-replayed-wire-row", "Authenticated downloaded writing");
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      requests.push(url);
      const rows = new URL(url).searchParams.has("since") ? [row] : [row, row];
      return response(url, rows, { "X-Entries-Revision": "1" });
    });
    await mount();
    expect(root!.root.findByType(FlatList).props.data).toHaveLength(2);
    await press("Previous month");
    expect(requests.some(url => new URL(url).searchParams.has("since"))).toBe(true);
    expect(root!.root.findByType(FlatList).props.data).toHaveLength(2);
  });

  it("closing History releases its decrypted writing while a transient confirmation was visible", async () => {
    const row = entry("history-status-retirement", "Private writing must retire with the screen");
    vi.stubGlobal("fetch", async (url: string) => response(url,
      new URL(url).searchParams.has("since") ? [] : [row], { "X-Entries-Revision": "1" }));
    await mount();
    await press("Previous month");
    expect(text()).toContain("No entries");
    const retiredWriting = new WeakRef(root!.root.findByType(FlatList).props.data[0] as object);
    await act(async () => { root!.unmount(); root = undefined; });
    setFlagsFromString("--expose_gc");
    const collect = runInNewContext("gc") as () => void;
    for (let attempt = 0; attempt < 8; attempt++) {
      await new Promise<void>(resolve => setImmediate(resolve)); collect();
    }
    expect(retiredWriting.deref(), "a visible status must not retain a closed journal screen").toBeUndefined();
  });

  it.each(["older page", "deletion"] as const)(
    "a completed %s releases its controls after a same-account credential refresh", async operation => {
      const row = entry("history-credential-refresh", "Writing still owned by the same account");
      let reached = false, first = true;
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      let accepted: ReturnType<typeof decryptEntry> | undefined;
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        const older = new URL(url).searchParams.get("offset") === "1";
        if (first && ((operation === "older page" && older) || (operation === "deletion" && init.method === "DELETE"))) {
          first = false; reached = true; await held;
          throw new TypeError("The earlier request ended after credentials refreshed");
        }
        if (older || init.method === "PUT") {
          expect(new Headers(init.headers).get("Authorization")).toBe("Bearer history-fresh-credential-bearer");
          if (init.method === "PUT") {
            const body = JSON.parse(init.body as string);
            accepted = decryptEntry({ dataKey: KEY }, USER, row.client_entry_id, body.blob, body.content_version);
            return response(url, {});
          }
          return response(url, [entry("history-current-older-page", "Current authenticated older writing")], { "X-Entries-Revision": "1" });
        }
        return response(url, [row], { "X-Entries-Revision": "1", "X-Next-Offset": "1" });
      });
      try {
        await mount();
        if (operation === "older page") await press("Load older encrypted journal entries");
        else {
          await press("Entry from Monday, October 5, 2026"); await press("Delete this entry");
          await chooseAlert("Delete"); await chooseAlert("Delete permanently");
        }
        expect(reached).toBe(true);
        await api.setSession("history-fresh-credential-bearer", USER, "history-survivor");
        release(); await flush();
        if (operation === "older page") {
          await press("Load older encrypted journal entries");
          expect(root!.root.findByType(FlatList).props.data).toHaveLength(2);
        } else {
          await press("Edit this entry");
          await act(async () => root!.root.findAllByType(TextInput)
            .find(node => node.props.accessibilityLabel === "Edit entry")!.props.onChangeText("Writing saved with current credentials"));
          await press("Save changes");
          expect(accepted?.text).toBe("Writing saved with current credentials");
        }
      } finally { release(); await flush(); }
    },
  );

});
