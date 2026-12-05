import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MeasuresView } from "../src/views/Measures";
import { api, clearSession } from "../src/api/client";
import * as cryptoCore from "../src/crypto/core";
import { buildAad } from "../src/crypto/aad";
import { vault } from "../src/vault";
import { t } from "../src/strings";
import { installSession, jsonResponse, resetTestState, stubFetch } from "./helpers/api";
import { render, settle, textOf, textOfNode, waitForResult } from "./helpers/rtr";

const owner = "measure-page-owner";
const key = () => crypto.getRandomValues(new Uint8Array(32));
const unlock = () => vault.unlock({ authKey: key(), dataKey: key() }, owner);

function latch() {
  let open!: () => void;
  const waiting = new Promise<void>(resolve => { open = resolve; });
  return { waiting, open };
}

async function record(id: string, corrupt = false) {
  const payload = new TextEncoder().encode(JSON.stringify({ measure: "phq2", score: 2 }));
  const blob = await cryptoCore.encrypt(vault.get().dataKey, payload, buildAad("measure", owner, id));
  if (corrupt) blob[blob.length - 1] = blob[blob.length - 1]! ^ 1;
  return { id, client_measure_id: id, blob: cryptoCore.toBase64(blob), measure_date: "2026-01-15", received_at: "2026-01-15" };
}

beforeEach(() => { resetTestState(); installSession(owner); unlock(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("discards a page delivered after the unlocked data key was replaced", async () => {
  const gate = latch();
  const row = await record("from-retired-key");
  const decrypt = vi.spyOn(cryptoCore, "decrypt");
  let pending = false;
  stubFetch(async () => {
    pending = true;
    await gate.waiting;
    return jsonResponse([row]);
  });
  const view = await render(<MeasuresView onCrisis={() => undefined} />);
  try {
    await waitForResult(() => pending, "requested authenticated measure page");
    unlock();
    await act(async () => { gate.open(); });
    await settle(10, 3);
    expect(textOf(view)).toContain("Loading…");
    expect(textOf(view)).not.toContain("Nothing recorded yet.");
    expect(decrypt, "a retired page must not submit ciphertext to a replaced key").not.toHaveBeenCalled();
  } finally {
    gate.open();
    await act(async () => view.unmount());
  }
});

it("does not publish an old no-session refusal after this account's session is restored", async () => {
  clearSession();
  const attempted = latch(), release = latch();
  const readPage = api.listMeasuresPage;
  vi.spyOn(api, "listMeasuresPage").mockImplementation(async params => {
    try { return await readPage(params); }
    catch (error) {
      attempted.open();
      await release.waiting;
      throw error;
    }
  });
  const view = await render(<MeasuresView onCrisis={() => undefined} />);
  try {
    await attempted.waiting;
    installSession(owner);
    await act(async () => { release.open(); });
    await settle(10, 3);

    expect(textOf(view)).not.toContain(t("measures.loadOffline"));
    expect(vault.isUnlocked()).toBe(true);
  } finally {
    release.open();
    await act(async () => view.unmount());
  }
});

it("announces an unmapped server refusal as a measures history alert", async () => {
  stubFetch(() => jsonResponse({ detail: "Unmapped server validation receipt" }, { status: 422 }));
  const view = await render(<MeasuresView onCrisis={() => undefined} />);
  try {
    await vi.waitFor(() => {
      const alert = view.root.findAll(node => typeof node.type === "string" && node.props.role === "alert");
      expect(alert.map(textOfNode)).toContain(t("measures.loadFailed"));
    });
  } finally {
    await act(async () => view.unmount());
  }
});

it.each(["authenticated page", "native decryption"] as const)("keeps retired history private when its held %s arrives at a locked successor", async stage => {
  const first = await record("retired-first-measure");
  const second = await record("retired-second-measure");
  const release = latch();
  let admitted = false;
  stubFetch(() => jsonResponse([first, second], { headers: { "X-Measures-Revision": "7" } }));
  if (stage === "authenticated page") {
    const readPage = api.listMeasuresPage;
    vi.spyOn(api, "listMeasuresPage").mockImplementation(async params => {
      const result = await readPage(params);
      admitted = true;
      await release.waiting;
      return result;
    });
  } else {
    const decrypt = cryptoCore.decrypt;
    vi.spyOn(cryptoCore, "decrypt").mockImplementation(async (...args) => {
      const plaintext = await decrypt(...args);
      if (cryptoCore.toBase64(args[1]) === first.blob) {
        admitted = true;
        await release.waiting;
      }
      return plaintext;
    });
  }
  const view = await render(<MeasuresView onCrisis={() => undefined} />);
  try {
    await waitForResult(() => admitted, `${stage} from the retired history request`);
    installSession("next-measure-owner");
    vault.lock();
    await act(async () => { release.open(); });
    await settle(10, 3);

    expect(view.root.findAll(node => node.props.role === "img")).toHaveLength(0);
    expect(textOf(view)).not.toContain(t("common.sessionLocked"));
  } finally {
    release.open();
    await act(async () => view.unmount());
  }
});

it.each([
  { label: "next page", lastPage: 1, continuation: true, corrupt: true },
  { label: "terminal probe", lastPage: 20, continuation: true, corrupt: true },
  { label: "terminal history", lastPage: 1, continuation: false, corrupt: true },
  { label: "remaining ciphertext", lastPage: 1, continuation: false, corrupt: false },
])("abandons the old owner's $label when a native decryption settles", async ({ lastPage, continuation, corrupt }) => {
  const sample = await record("older-page");
  const held = await record("in-flight-measure", corrupt);
  const next = await record("unread-measure");
  const waiting = latch();
  const pages: number[] = [];
  let selectedSettlement: "authenticated" | "rejected" | undefined;
  const nativeDecrypt = cryptoCore.decrypt;
  const decrypt = vi.spyOn(cryptoCore, "decrypt").mockImplementation(async (...input) => {
    if (cryptoCore.toBase64(input[1]) !== held.blob) return nativeDecrypt(...input);
    try {
      const bytes = await nativeDecrypt(...input);
      selectedSettlement = "authenticated";
      await waiting.waiting;
      return bytes;
    } catch (error) {
      selectedSettlement = "rejected";
      await waiting.waiting;
      throw error;
    }
  });
  stubFetch(url => {
    const offset = Number(new URL(url).searchParams.get("offset") ?? "0");
    pages.push(offset);
    const page = offset + 1;
    const rows = page < lastPage ? [sample] : page === lastPage ? (corrupt ? [held] : [held, next]) : [];
    const headers: Record<string, string> = { "X-Measures-Revision": "7" };
    if (page < lastPage || (page === lastPage && continuation)) headers["X-Next-Offset"] = String(offset + rows.length);
    return jsonResponse(rows, { headers });
  });
  const view = await render(<MeasuresView onCrisis={() => undefined} />);
  try {
    await waitForResult(() => selectedSettlement !== undefined, "native measure decryption settlement");
    expect(selectedSettlement).toBe(corrupt ? "rejected" : "authenticated");
    installSession("next-measure-owner");
    vault.unlock({ dataKey: key(), authKey: key() }, "next-measure-owner");
    await act(async () => { waiting.open(); });
    await settle(10, 3);
    expect(pages, "the retired walker may not request a page using the successor's session").toEqual(
      Array.from({ length: lastPage }, (_, i) => i),
    );
    expect(decrypt.mock.calls.map(([, blob]) => cryptoCore.toBase64(blob))).not.toContain(next.blob);
    expect(textOf(view)).toContain("Loading…");
    expect(textOf(view)).not.toContain("Nothing recorded yet.");
  } finally {
    waiting.open();
    await act(async () => view.unmount());
  }
});
