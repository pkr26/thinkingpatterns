// @vitest-environment jsdom
import { webcrypto } from "node:crypto";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, clearSession, type Note, type Patient, setSession } from "../src/api";
import { decryptNoteAny, encryptNote } from "../src/crypto";
import { drainPortalDraftWritesForTests } from "../src/noteDrafts";
import { kv } from "../src/kvstore";
import { PatientView, type PortalSession } from "../src/views/PatientView";
import { expectPublicObservation } from "./helpers/publicObservation";

const owner = "a".repeat(32);
const patient: Patient = {
  user_id: "b".repeat(32), username: "Synthetic chart", status: "revoked",
  granted_at: "2026-10-01", revoked_at: "2026-10-05", ephemeral_pub: null, wrapped_key: null,
};
let session: PortalSession;
let saved: Note;
let container: HTMLDivElement;
let root: Root;
const originalText = "Recorded visit";
const writing = "Patient chose a new follow-up date";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, refuse) => { resolve = accept; reject = refuse; });
  return { promise, resolve, reject };
}
beforeEach(async () => {
  vi.stubGlobal("crypto", webcrypto);
  const identity = await webcrypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  session = {
    userId: owner, username: "chart-reader", privateKey: identity.privateKey as CryptoKey,
    publicKeyB64: "", noteKey: new Uint8Array(32).fill(17), noteKeyV2: new Uint8Array(32).fill(19),
  };
  const client = "original-clinical-operation";
  const encrypted = await encryptNote(session.noteKeyV2, owner, patient.user_id, client, originalText);
  saved = {
    id: "server-note", client_note_id: client, blob: encrypted.blobB64, pattern_pid: null,
    version: 1, created_at: "2026-10-01", updated_at: "2026-10-01",
  };
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [saved], nextOffset: null });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  await drainPortalDraftWritesForTests();
  clearSession();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  container.remove();
});
async function show(row = patient, account = session) {
  await act(async () => root.render(
    <PatientView key={account.userId + ":" + row.user_id} session={account} patient={row} onBack={() => {}} />,
  ));
  await expectOpenChart("The chart displays its authenticated note and allows composing", originalText);
}
function expectOpenChart(description: string, note: string) {
  return expectPublicObservation(description, () => ({
    text: container.textContent,
    editorEnabled: container.querySelector<HTMLTextAreaElement>("textarea")?.disabled === false,
  }), chart => chart.editorEnabled && chart.text?.includes(note) === true);
}
function button(label: string) {
  const match = Array.from(container.querySelectorAll("button")).find((item) => item.textContent === label);
  expect(match?.isConnected, `The chart displays the ${label} action`).toBe(true);
  expect(match?.disabled, `The ${label} action is available`).toBe(false);
  return match!;
}
async function press(label: string, count = 1) {
  await act(async () => {
    for (let i = 0; i < count; i++) button(label).click();
  });
}
async function type(placeholder: string, text: string) {
  const box = Array.from(container.querySelectorAll("textarea")).find((node) => node.placeholder === placeholder);
  expect(box?.disabled, `The chart editor accepts input for ${placeholder}`).toBe(false);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
    box!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function expectRequests(description: string, requestCount: () => number, expected = 1) {
  return expectPublicObservation(description, requestCount, count => count === expected);
}
const draftBox = () => container.querySelector<HTMLTextAreaElement>('textarea[placeholder="Note about this patient…"]')!;

describe("chart note ownership", () => {
  it.each([undefined, 0, 4])("sends the expected custody field on the wire for version %s", async (version) => {
    setSession("chart-contract-token", "https://clinic.example.test");
    const captured: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      captured.push(body);
      return new Response(JSON.stringify({ ...saved, ...body, id: "created-note" }), {
        status: 201, headers: { "Content-Type": "application/json" },
      });
    }));
    await show(patient, { ...session, custodyVersion: version });
    await type("Note about this patient…", writing);
    await press("Save note");
    await expectRequests("Saving sends one encrypted note request to the service", () => captured.length);
    await drainPortalDraftWritesForTests();
    expect(captured).toHaveLength(1);
    const body = captured[0]!;
    expect(Object.keys(body).sort()).toEqual(
      (version === undefined ? ["client_note_id", "pattern_pid", "blob"]
        : ["client_note_id", "pattern_pid", "blob", "custody_version"]).sort(),
    );
    if (version !== undefined) expect(body.custody_version).toBe(version);
    expect(await decryptNoteAny(session.noteKeyV2, session.noteKey, owner, patient.user_id, String(body.client_note_id), String(body.blob))).toBe(writing);
  });

  it("preserves the newer composer text while a previously submitted note is acknowledged", async () => {
    const pending = deferred<Note>();
    const send = vi.spyOn(api, "createNote").mockReturnValue(pending.promise);
    await show();
    await type("Note about this patient…", writing);
    await press("Save note");
    await expectRequests("Saving sends the current note", () => send.mock.calls.length);
    await type("Note about this patient…", "Next visit's separate note");
    const payload = send.mock.calls[0]![1];
    await act(async () => pending.resolve({ ...saved, ...payload, id: "added" }));
    await drainPortalDraftWritesForTests();
    expect(draftBox().value).toBe("Next visit's separate note");
    expect(container.textContent).toContain(writing);
  });

  it("preserves the written note and explains a storage failure after an identity conflict", async () => {
    const pending = deferred<Note>();
    const send = vi.spyOn(api, "createNote").mockReturnValue(pending.promise);
    await show();
    await type("Note about this patient…", writing);
    await press("Save note");
    await expectRequests("Saving offers the encrypted note to the service", () => send.mock.calls.length);
    const set = kv.setItem.bind(kv);
    const storage = vi.spyOn(kv, "setItem").mockRejectedValueOnce(new Error("Local record could not be committed."));
    try {
      await act(async () => pending.reject(new ApiError(409, "retry identity conflicted", "version_conflict")));
      await expectPublicObservation("The conflicted operation writes its retained local draft", () => storage.mock.calls.length, count => count > 0);
      await drainPortalDraftWritesForTests();
      expect(container.textContent).toContain("Local record could not be committed.");
      expect(draftBox().value).toBe(writing);
      expect(send).toHaveBeenCalledOnce();
    } finally {
      storage.mockImplementation(set);
    }
  });

  it("keeps a retired note acknowledgment out of a different patient's composer", async () => {
    const pending = deferred<Note>();
    const send = vi.spyOn(api, "createNote").mockReturnValue(pending.promise);
    await show();
    await type("Note about this patient…", writing);
    await press("Save note");
    await expectRequests("The original chart dispatches its pending note", () => send.mock.calls.length);
    const nextPatient = { ...patient, user_id: "c".repeat(32), username: "Replacement chart" };
    vi.mocked(api.notes).mockResolvedValue({ notes: [], nextOffset: null });
    await act(async () => root.render(
      <PatientView key={nextPatient.user_id} patient={nextPatient} session={session} onBack={() => {}} />,
    ));
    await expectOpenChart("The replacement chart opens its own empty and editable composer", "No notes yet.");
    await type("Note about this patient…", "Writing in the replacement chart");
    await act(async () => pending.resolve({ ...saved, ...send.mock.calls[0]![1] }));
    await drainPortalDraftWritesForTests();
    expect(draftBox().value).toBe("Writing in the replacement chart");
    expect(container.textContent).not.toContain(writing);
    expect(send).toHaveBeenCalledOnce();
  });

  it("explains a rejected draft-encryption commit even when the platform error comes from another realm", async () => {
    const pending = deferred<Note>();
    const send = vi.spyOn(api, "createNote").mockReturnValue(pending.promise);
    await show();
    await type("Note about this patient…", writing);
    await press("Save note");
    await expectRequests("The original draft reaches the note service", () => send.mock.calls.length);

    const frame = document.createElement("iframe");
    container.append(frame);
    const realm = frame.contentWindow as (Window & typeof globalThis) | null;
    if (!realm) throw new Error("SetupError: no independent DOM exception realm");
    const unavailable = new realm.DOMException("Encryption provider unavailable", "OperationError");
    if (unavailable instanceof Error) throw new Error("SetupError: expected a foreign platform error");
    const encrypt = vi.spyOn(webcrypto.subtle, "encrypt").mockRejectedValueOnce(unavailable);
    try {
      await act(async () => pending.reject(new ApiError(409, "retry identity conflicted", "version_conflict")));
      await expectPublicObservation("Resolving the conflicting operation requests encrypted local storage", () => encrypt.mock.calls.length, count => count > 0);
      await act(async () => drainPortalDraftWritesForTests());
      const alert = container.querySelector('[role="alert"]')?.textContent ?? "";
      expect(alert, "the clinician is told the local commit failed").toContain("Draft was not saved locally.");
      expect(draftBox().value).toBe(writing);
    } finally {
      encrypt.mockRestore();
      frame.remove();
    }
  });
});

describe("a single chart write", () => {
  it("keeps a pending save and a queued deletion from modifying the chart together", async () => {
    const held = deferred<Note>();
    const create = vi.spyOn(api, "createNote").mockReturnValue(held.promise);
    const remove = vi.spyOn(api, "deleteNote").mockResolvedValue(null);
    await show();
    await press("Delete");
    await type("Note about this patient…", writing);
    await act(async () => { button("Save note").click(); button("Confirm delete").click(); });
    await expectRequests("The pending save dispatches one note", () => create.mock.calls.length);
    await act(async () => held.resolve({ ...saved, ...create.mock.calls[0]![1], id: "confirmed-create" }));
    await drainPortalDraftWritesForTests();
    expect(remove, "the pending note save excludes another chart write").not.toHaveBeenCalled();
    await vi.waitFor(() => button("Confirm delete"));
    await press("Confirm delete");
    expect(remove).toHaveBeenCalledOnce();
  });

  it("allows a failed request to be retried using the same encrypted note operation", async () => {
    const create = vi.spyOn(api, "createNote")
      .mockRejectedValueOnce(new ApiError(503, "temporary failure"))
      .mockImplementation(async (_id, payload) => ({ ...saved, ...payload, id: "saved-retry" }));
    await show();
    await type("Note about this patient…", writing);
    await press("Save note");
    await vi.waitFor(() => expect(container.textContent).toContain("server is busy"));
    await press("Save note");
    await expectRequests("Retry initiates the second submission", () => create.mock.calls.length, 2);
    expect(create.mock.calls[1]).toEqual(create.mock.calls[0]);
    await drainPortalDraftWritesForTests();
  });

  it("keeps an old acknowledgment from unlocking the replacement clinician's pending write", async () => {
    const old = deferred<Note>(), current = deferred<Note>();
    const send = vi.spyOn(api, "createNote").mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    await show();
    await type("Note about this patient…", "First clinician's writing");
    await press("Save note");
    await expectRequests("The departing clinician has a pending note", () => send.mock.calls.length);
    const other = { ...session, userId: "d".repeat(32), username: "new-clinician" };
    vi.mocked(api.notes).mockResolvedValue({ notes: [], nextOffset: null });
    await act(async () => root.render(
      <PatientView key={other.userId + ":" + patient.user_id} patient={patient} session={other} onBack={() => {}} />,
    ));
    await expectOpenChart("The replacement clinician opens their own empty composer", "No notes yet.");
    await type("Note about this patient…", "Current clinician's writing");
    await press("Save note");
    await expectRequests("Both clinicians sent their own note request", () => send.mock.calls.length, 2);
    await act(async () => old.resolve({ ...saved, ...send.mock.calls[0]![1], id: "old-note" }));
    const saving = Array.from(container.querySelectorAll("button")).find((node) => node.textContent === "Saving…");
    expect(saving?.disabled).toBe(true);
    expect(container.textContent).not.toContain("First clinician's writing");
    await act(async () => current.resolve({ ...saved, ...send.mock.calls[1]![1], id: "current-note" }));
    await drainPortalDraftWritesForTests();
    expect(container.textContent).toContain("Current clinician's writing");
  });

  it.each(["create", "edit", "delete"] as const)("sends one %s operation for queued confirmations", async (action) => {
    const held = deferred<void>();
    const issued: string[] = [];
    const create = vi.spyOn(api, "createNote").mockImplementation(async (_user, payload) => {
      issued.push(payload.client_note_id); await held.promise;
      return { ...saved, ...payload, id: payload.client_note_id };
    });
    vi.spyOn(api, "updateNote").mockImplementation(async (id, blob) => {
      issued.push(id); await held.promise; return { ...saved, blob, version: 2 };
    });
    vi.spyOn(api, "deleteNote").mockImplementation(async (id) => {
      issued.push(id); await held.promise; return null;
    });
    await show();
    if (action === "edit") { await press("Edit"); await type("Editing note…", writing); }
    if (action === "create") await type("Note about this patient…", writing);
    if (action === "delete") await press("Delete");
    await press({ create: "Save note", edit: "Save edit", delete: "Confirm delete" }[action], 2);
    await expectPublicObservation("The queued confirmation reaches the chart service", () => issued.length, count => count > 0);
    await drainPortalDraftWritesForTests();
    const concurrent = [...issued];
    await act(async () => held.resolve());
    await drainPortalDraftWritesForTests();
    expect(concurrent, "one clinical operation per queued confirmation").toHaveLength(1);
    await type("Note about this patient…", "Another deliberate note");
    await press("Save note");
    await expectRequests("A later deliberate save sends the next chart write", () => create.mock.calls.length, action === "create" ? 2 : 1);
    expect(issued).toHaveLength(2);
  });
});
