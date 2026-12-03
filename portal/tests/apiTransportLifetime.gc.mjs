// Run under Node 22 with --expose-gc --experimental-transform-types.
import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { test } from "node:test";
import { api, clearSession, setSession } from "../src/api.ts";

const origin = "https://clinician.example.invalid";
const patientId = "synthetic-clinician-audit-patient";

function makeAuditedResponse(partial, refs, stats, readPending) {
  let sent = false;
  const body = new ReadableStream({
    pull(controller) {
      if (sent) {
        readPending();
        return;
      }
      sent = true;
      const bytes = new TextEncoder().encode(partial
        ? '[{"patient_id":"'
        : JSON.stringify([{ patient_id: patientId, action: "synthetic-chart-read" }]));
      refs.responseBytes = new WeakRef(bytes);
      controller.enqueue(bytes);
      if (!partial) controller.close();
    },
    cancel() { stats.cancellations++; },
  }, { highWaterMark: 0 });
  refs.originalStream = new WeakRef(body);
  const response = new Response(body, { headers: { "Content-Type": "application/json" } });
  refs.originalResponse = new WeakRef(response);
  return response;
}

async function settle(partial, refs, heldSignals, stats) {
  const originalFetch = globalThis.fetch;
  let markReadPending;
  const readPending = new Promise(resolve => { markReadPending = resolve; });
  globalThis.fetch = async (url, init) => {
    assert.equal(new URL(url).pathname, "/api/v1/therapist/access-log");
    assert.ok(init.signal instanceof AbortSignal);
    heldSignals.push(init.signal);
    return makeAuditedResponse(partial, refs, stats, markReadPending);
  };
  try {
    setSession("synthetic-clinician", origin);
    const operation = api.accessLog();
    if (partial) {
      // A second native pull means the first bytes were delivered and a read is pending.
      const observed = operation.catch(error => error);
      await readPending;
      clearSession();
      const failure = await observed;
      assert.equal(failure.status, 0);
      assert.equal(failure.message, "session ended");
      refs.publicFailure = new WeakRef(failure);
      assert.equal(stats.cancellations, 1);
    } else {
      const entries = await operation;
      assert.equal(entries.length, 1);
      assert.equal(entries[0].patient_id, patientId);
      refs.publicResult = new WeakRef(entries);
      refs.publicRow = new WeakRef(entries[0]);
      assert.equal(stats.cancellations, 0);
    }
  } finally {
    clearSession();
    globalThis.fetch = originalFetch;
  }
}

function releasedControl() {
  return new WeakRef({ calibration: "released clinical object" });
}

async function measure(refs, retained, signal, partial) {
  assert.equal(typeof globalThis.gc, "function", "This case requires --expose-gc.");
  const names = Object.keys(refs);
  for (let attempt = 1; attempt <= 24; attempt++) {
    // Dereferencing extends an object's lifetime only to the end of its current job.
    await nextTurn();
    globalThis.gc();
    await nextTurn();
    assert.equal(retained.ref.deref(), retained.value);
    assert.equal(signal.aborted, partial);
    const alive = names.filter(name => refs[name].deref() !== undefined);
    if (!alive.length) return;
    if (attempt === 24) assert.deepEqual(alive, [], "Retaining transport telemetry must not keep patient objects or body bytes alive.");
  }
}

test("retaining request signals releases settled clinical data and canceled response bytes", { timeout: 10_000 }, async () => {
  const heldSignals = [];
  const retained = { value: { calibration: "retained clinical object" } };
  retained.ref = new WeakRef(retained.value);
  for (const partial of [false, true]) {
    const refs = { releasedControl: releasedControl() };
    const stats = { cancellations: 0 };
    await settle(partial, refs, heldSignals, stats);
    assert.equal(heldSignals.length, partial ? 2 : 1);
    assert.deepEqual(Object.keys(refs).sort(), [
      "releasedControl", "responseBytes", "originalStream", "originalResponse",
      ...(partial ? ["publicFailure"] : ["publicResult", "publicRow"]),
    ].sort());
    await measure(refs, retained, heldSignals.at(-1), partial);
  }
  assert.equal(heldSignals.length, 2);
  assert.equal(heldSignals[0].aborted, false);
  assert.equal(heldSignals[1].aborted, true);
});
