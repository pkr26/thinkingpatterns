import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MeasuresView } from "../src/views/Measures";
import * as cryptoCore from "../src/crypto/core";
import { buildAad } from "../src/crypto/aad";
import { vault } from "../src/vault";
import { installSession, jsonResponse, resetTestState, stubFetch } from "./helpers/api";
import { render, settle, textOf, waitForResult } from "./helpers/rtr";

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
