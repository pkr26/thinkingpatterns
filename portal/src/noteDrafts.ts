/** Encrypted local clinician drafts, including exact idempotent note requests. */
import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { buildAad } from "./aad";
import { decrypt, encrypt, fromBase64, toBase64, type Bytes } from "./crypto";
import { kv } from "./kvstore";

export interface DraftState {
  text: Record<string, string>;
  editing: {
    id: string;
    text: string;
  } | null;
  pending: Record<string, {
    client_note_id: string;
    blob: string;
    text: string;
    pattern_pid: string | null;
  }>;
}
const emptyDraftState = (): DraftState => ({ text: {}, editing: null, pending: {} });
const pendingDraftWrites = new Map<string, Promise<unknown>>();
const draftStorageKey = (owner: string, patient: string) => `portal.draft.${owner}.${patient}`;

/** Test lifecycle seam: callers must drain encrypted writes before replacing
 * the injected storage backend. Production never swaps its IndexedDB backend. */

export async function drainPortalDraftWritesForTests(): Promise<void> {
  let settled: Promise<unknown>[] = [];
  while (pendingDraftWrites.size > 0) {
    const pending = [...pendingDraftWrites.values()];
    if (pending.length === settled.length && pending.every((write, index) => write === settled[index])) {
      throw new Error("Settled portal draft writes stayed in the test queue.");
    }
    await Promise.allSettled(pending);
    settled = pending;
  }
}

export async function savePortalDraft(owner: string, patient: string, key: Bytes, state: DraftState): Promise<void> {
  const id = draftStorageKey(owner, patient);
  const keyCopy = new Uint8Array(key);
  const plain = new TextEncoder().encode(JSON.stringify({ v: 1, state }));
  const run = async () => {
    try {
      await kv.setItem(id, toBase64(await encrypt(keyCopy, plain, buildAad("portal-draft", owner, patient))));
    } finally {
      keyCopy.fill(0);
      plain.fill(0);
    }
  };
  const result = (pendingDraftWrites.get(id) ?? Promise.resolve()).then(run, run);
  const tail = result.catch(() => undefined);
  pendingDraftWrites.set(id, tail);
  void tail.then(() => {
    if (pendingDraftWrites.get(id) === tail)
      pendingDraftWrites.delete(id);
  });
  await result;
}

function isDraftMap(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function loadPortalDraft(owner: string, patient: string, keys: Bytes[]): Promise<DraftState | null> {
  await pendingDraftWrites.get(draftStorageKey(owner, patient));
  const raw = await kv.getItem(draftStorageKey(owner, patient));
  if (raw === null)
    return null;
  for (const key of keys) {
    let plain: Bytes | null = null;
    try {
      plain = await decrypt(key, fromBase64(raw), buildAad("portal-draft", owner, patient));
      const row = JSON.parse(new TextDecoder().decode(plain));
      if (row?.v !== 1 || !isDraftMap(row.state?.text) || !isDraftMap(row.state?.pending))
        throw new Error("Invalid draft.");
      for (const [scope, text] of Object.entries(row.state.text))
        if (scope.length > 1200 || typeof text !== "string" || text.length > 100000)
          throw new Error("Invalid draft text.");
      const edit = row.state.editing;
      if (edit !== null && (!edit || typeof edit.id !== "string" || typeof edit.text !== "string" || edit.text.length > 100000))
        throw new Error("Invalid draft edit.");
      for (const pending of Object.values(row.state.pending) as Array<Record<string, unknown>>)
        if (!pending || typeof pending.client_note_id !== "string" || typeof pending.blob !== "string" || pending.blob.length > 300000 || typeof pending.text !== "string" || pending.text.length > 100000 || (pending.pattern_pid !== null && typeof pending.pattern_pid !== "string"))
          throw new Error("Invalid draft operation.");
      return row.state as DraftState;
    } catch { /* authenticated historical custody can unlock an older draft */ } finally {
      plain?.fill(0);
    }
  }
  throw new Error("A saved local draft could not be authenticated. Keep this view open and check account custody before clearing site data.");
}

const draftLoadingStatus = "Loading encrypted local draft…";

interface DraftPublication {
  context: {
    owner: string;
    patient: string;
    key: Bytes;
    latest: { current: DraftState };
    revision: number;
    restoreGeneration: number;
    alive: boolean;
    ready: boolean;
  };
  state: DraftState;
  restored: boolean;
  status: string;
}

function initialDraftPublication(owner: string, patient: string, active: Bytes): DraftPublication {
  const state = emptyDraftState();
  return {
    context: {
      owner, patient, key: new Uint8Array(active), latest: { current: state },
      revision: 0, restoreGeneration: 0, alive: true, ready: false,
    },
    state, restored: false, status: draftLoadingStatus,
  };
}

export function usePortalDrafts(owner: string, patient: string, active: Bytes, historical: Bytes[]) {
  const [publication, setPublication] = useState(() => initialDraftPublication(owner, patient, active));
  const { context, state, restored, status } = publication;
  const { latest } = context;
  if (context.owner !== owner || context.patient !== patient) {
    // React retries this render before publishing it. Cleanup retains the old
    // context and writes its draft using the key it owned before the switch.
    setPublication(initialDraftPublication(owner, patient, active));
  }
  const publish = (next: Partial<Omit<DraftPublication, "context">>) => {
    setPublication(current => current.context === context ? { ...current, ...next } : current);
  };
  const setState: Dispatch<SetStateAction<DraftState>> = (value) => {
    if (!context.alive) return;
    context.revision += 1;
    const next = typeof value === "function" ? value(latest.current) : value;
    latest.current = next;
    publish({ state: next });
  };
  const persist = async (snapshot: DraftState = latest.current) => {
    if (!context.alive)
      throw new Error("This draft view is no longer active. Its last encrypted snapshot is preserved.");
    if (!context.ready)
      throw new Error("Existing local drafts have not been restored. Retry restoring them before saving; your current writing is still on screen.");
    const key = context.key;
    try {
      await savePortalDraft(context.owner, context.patient, key, snapshot);
      if (context.alive && context.key === key) publish({ status: "Draft saved encrypted on this device." });
    } catch (err) {
      if (context.alive && context.key === key)
        publish({ status: err instanceof Error ? err.message : "Draft was not saved. Keep this view open and retry." });
      throw err;
    }
  };
  const restore = async (): Promise<void> => {
    const operation = ++context.restoreGeneration;
    const initialRevision = context.revision;
    try {
      const saved = await loadPortalDraft(context.owner, context.patient, [context.key, ...historical]);
      if (!context.alive || operation !== context.restoreGeneration)
        return;
      if (saved) {
        latest.current = context.revision === initialRevision ? saved : {
          text: { ...saved.text, ...latest.current.text },
          editing: latest.current.editing ?? saved.editing,
          pending: { ...saved.pending, ...latest.current.pending },
        };
      }
      context.ready = true;
      publish({
        state: latest.current,
        restored: true,
        status: saved ? "Restored encrypted local draft." : "Drafts are encrypted on this device.",
      });
    } catch (err) {
      if (context.alive && operation === context.restoreGeneration)
        publish({ status: err instanceof Error ? err.message : "Draft could not be restored." });
    }
  };
  useEffect(() => {
    if (!context.alive) {
      context.key = new Uint8Array(active);
      context.ready = false;
      context.alive = true;
      publish({ restored: false, status: draftLoadingStatus });
    }
    const key = context.key;
    void restore();
    return () => {
      context.alive = false;
      context.restoreGeneration += 1;
      if (context.ready)
        void savePortalDraft(context.owner, context.patient, key, latest.current).finally(() => key.fill(0)).catch(() => undefined);
      else
        key.fill(0);
    };
  }, [context]);
  useEffect(() => {
    if (!context.ready || context.revision === 0)
      return;
    const timer = setTimeout(() => { void persist(latest.current).catch(() => undefined); }, 250);
    return () => clearTimeout(timer);
  }, [context, state]);
  return { state, setState, latest, persist, status, restored, restore };
}
