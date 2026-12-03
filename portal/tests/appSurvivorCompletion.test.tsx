// @vitest-environment jsdom
import { webcrypto } from "node:crypto";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { api, auth, clearSession, hasSession, type Patient, type Note } from "../src/api";
import * as crypto from "../src/crypto";
import { drainPortalDraftWritesForTests } from "../src/noteDrafts";

const owner = "a".repeat(32);
const patients: Patient[] = ["North", "South"].map((name, i) => ({
  username: name, user_id: String(i + 1).repeat(32), status: "revoked",
  granted_at: "2026-10-01", revoked_at: "2026-10-02", ephemeral_pub: null, wrapped_key: null,
}));
let host: HTMLDivElement, root: Root, key: Uint8Array<ArrayBuffer>, saved: Note;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}
beforeEach(async () => {
  clearSession(); window.history.replaceState(null, "", "/");
  vi.stubGlobal("crypto", webcrypto);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  key = new Uint8Array(32).fill(27);
  const pair = await webcrypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const clientNote = "stable-clinician-note-op";
  const sealed = await crypto.encryptNote(key, owner, patients[0]!.user_id, clientNote, "North chart original");
  saved = { id: "north-note", client_note_id: clientNote, pattern_pid: null, blob: sealed.blobB64, version: 1, created_at: "2026-10-01", updated_at: "2026-10-01" };
  vi.spyOn(auth, "saltFor").mockResolvedValue({ salt: "QUJDREVGR0hJSktMTU5PUA==" });
  vi.spyOn(auth, "login").mockResolvedValue({ token: "fixture-token", role: "therapist", user_id: owner, expires_in: 600 });
  vi.spyOn(crypto, "deriveMasterKey").mockImplementation(async () => new Uint8Array(32));
  vi.spyOn(crypto, "derivePortalKeys").mockImplementation(async () => ({
    authKey: new Uint8Array(32), wrapKek: new Uint8Array(32), noteKey: new Uint8Array(32).fill(18),
  }));
  vi.spyOn(crypto, "unlockWrapPrivateKeyWithNotesKey").mockImplementation(async () => ({
    privateKey: pair.privateKey as CryptoKey, noteKeyV2: new Uint8Array(key),
  }));
  vi.spyOn(api, "me").mockResolvedValue({ username: "reader", display_name: "Dr. Reader", wrap_pub_key: "fixture-public", wrap_key_blob: "fixture-wrap" });
  vi.spyOn(api, "patients").mockResolvedValue(patients);
  vi.spyOn(api, "notes").mockImplementation(async (id) => ({ notes: id === patients[0]!.user_id ? [saved] : [], nextOffset: null }));
});
afterEach(async () => {
  await act(async () => root.unmount());
  await drainPortalDraftWritesForTests();
  clearSession(); vi.restoreAllMocks(); vi.unstubAllGlobals(); host.remove(); key.fill(0);
  window.history.replaceState(null, "", "/");
});
async function input(selector: string, value: string) {
  const field = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
  if (!field || field.disabled) throw new Error("SetupError: editable field unavailable");
  const prototype = field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function click(label: string) {
  const button = Array.from(host.querySelectorAll("button")).find((node) => node.textContent === label);
  if (!button || button.disabled) throw new Error("SetupError: button unavailable: " + label);
  await act(async () => button.click());
}
async function login() {
  await act(async () => root.render(<App />));
  await input('input[autocomplete="username"]', "reader");
  await input('input[autocomplete="current-password"]', "fixture password");
  await click("Sign in");
}
async function routedChart(index: number) {
  const patient = patients[index]!;
  window.history.pushState(null, "", "#/patient/" + patient.user_id);
  await act(async () => window.dispatchEvent(new PopStateEvent("popstate")));
  await vi.waitFor(() => {
    if (!host.querySelector("h1")?.textContent?.includes(patient.username)) throw new Error("SetupError: expected the accessible chart");
  });
}

it.each(["keep chart", "navigate to another chart"] as const)(
  "finishes a note edit only for its existing chart when history says %s", async (route) => {
    await login();
    await routedChart(0);
    await vi.waitFor(() => { if (!host.textContent?.includes("North chart original")) throw new Error("SetupError: saved note not open"); });
    await click("Edit");
    await input('textarea[placeholder="Editing note…"]', "An updated North note");
    const originalEncrypt = crypto.encryptNote;
    const completed = deferred<void>(), deliver = deferred<void>();
    const sealing = vi.spyOn(crypto, "encryptNote").mockImplementation(async (...args) => {
      const ciphertext = await originalEncrypt(...args);
      completed.resolve(); await deliver.promise;
      return ciphertext;
    });
    const submitted: string[] = [];
    const patch = vi.spyOn(api, "updateNote").mockImplementation(async (id, blob) => {
      const text = await crypto.decryptNoteAny(key, key, owner, patients[0]!.user_id, saved.client_note_id, blob);
      submitted.push(text);
      return { ...saved, id, blob, version: 2 };
    });
    try {
      await click("Save edit"); await completed.promise;
      if (route === "navigate to another chart") await routedChart(1);
      await act(async () => deliver.resolve());
      if (route === "keep chart") {
        await vi.waitFor(() => expect(submitted).toEqual(["An updated North note"]));
        expect(host.textContent).toContain("An updated North note");
      } else {
        expect(patch, "leaving the chart retires its pending ciphertext before dispatch").not.toHaveBeenCalled();
        expect(host.querySelector("h1")?.textContent).toContain("South");
        expect(host.textContent).not.toContain("An updated North note");
      }
    } finally { deliver.resolve(); sealing.mockRestore(); }
  },
);

it("keeps the anonymous page restore local and retains no credential", async () => {
  const fetcher = vi.fn(async () => new Response(null, {status: 204}));
  vi.stubGlobal("fetch", fetcher);
  await act(async () => root.render(<App />));
  await act(async () => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  expect(host.textContent).toContain("Restored from the browser cache");
  expect(host.textContent).toContain("Sign in"); expect(hasSession()).toBe(false);
  expect(fetcher).not.toHaveBeenCalled();
});

it("opens the caseload with no patient fragment and resolves only accessible deep links", async () => {
  await login();
  await vi.waitFor(() => expect(host.querySelector("h1")?.textContent).toContain("Patients"));
  expect(api.notes).not.toHaveBeenCalled();
  await routedChart(0);
  expect(vi.mocked(api.notes).mock.calls.map(([id]) => id)).toEqual([patients[0]!.user_id]);
});
