import { Script } from "node:vm";
import { expect, it } from "vitest";
import { buildAad } from "../src/aad";
import { setKvBackendForTests } from "../src/kvstore";
import { drainPortalDraftWritesForTests, loadPortalDraft, savePortalDraft } from "../src/noteDrafts";
import { runTestControl } from "./helpers/testControl";

const invocation = new Script("operation()");

function beginWithinEventLoopTurn<T>(operation: () => T): { state: "started"; result: T } | { state: "blocked" } {
  try {
    return { state: "started", result: invocation.runInNewContext({ operation }, { timeout: 250 }) as T };
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
      return { state: "blocked" };
    }
    throw error;
  }
}

it("returns canonical AAD without blocking the event loop", () => {
  const outcome = beginWithinEventLoopTurn(() => buildAad("therapist", "é", "🙂"));
  expect(outcome.state, "canonical AAD must return in the calling turn").toBe("started");
  if (outcome.state === "started") {
    expect(new TextDecoder().decode(outcome.result)).toBe(String.raw`["therapist","\u00e9","\ud83d\ude42"]`);
  }
});

it("yields to the pending encrypted draft write and then drains it", async () => {
  const stored = new Map<string, string>();
  let beginWrite!: () => void;
  let completeWrite!: () => void;
  const writing = new Promise<void>(resolve => { beginWrite = resolve; });
  const commit = new Promise<void>(resolve => { completeWrite = resolve; });
  runTestControl(setKvBackendForTests, {
    getItem: async id => stored.get(id) ?? null,
    setItem: async (id, ciphertext) => {
      beginWrite();
      await commit;
      stored.set(id, ciphertext);
    },
    removeItem: async id => { stored.delete(id); },
  });
  const key = new Uint8Array(32).fill(31);
  const draft = { text: { general: "Waiting for native storage" }, editing: null, pending: {} };
  const saving = savePortalDraft("clinician", "patient", key, draft);
  try {
    await writing;
    const outcome = beginWithinEventLoopTurn(drainPortalDraftWritesForTests);
    expect(outcome.state, "the drain must yield so the pending write can settle").toBe("started");
    if (outcome.state === "started") {
      let drained = false;
      const draining = outcome.result.then(() => { drained = true; });
      await Promise.resolve();
      expect(drained).toBe(false);
      completeWrite();
      await draining;
    }
    await expect(loadPortalDraft("clinician", "patient", [key])).resolves.toEqual(draft);
  } finally {
    completeWrite();
    await saving;
  }
});
