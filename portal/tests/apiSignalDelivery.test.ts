import { expect, it } from "vitest";
import { api, clearSession, setSession } from "../src/api";

it("explains a canceled clinical response when the transport consumes abort notification", async () => {
  let notifyPending!: () => void;
  const pendingRead = new Promise<void>(resolve => { notifyPending = resolve; });
  let upstreamCancellations = 0;
  let abortNotifications = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    expect(new URL(String(url)).pathname).toBe("/api/v1/therapist/access-log");
    const signal = init?.signal;
    if (!signal) throw new Error("The clinical request requires a cancellation signal.");
    let first = true;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (first) {
          first = false;
          // This adapter takes responsibility for its upstream read when the
          // body starts. Other consumers sharing the signal may not be notified.
          signal.addEventListener("abort", event => {
            abortNotifications++;
            event.stopImmediatePropagation();
            controller.error(signal.reason);
          }, { once: true });
          controller.enqueue(new TextEncoder().encode('[{"patient_id":"'));
        } else {
          notifyPending();
        }
      },
      cancel() { upstreamCancellations++; },
    }, { highWaterMark: 0 });
    return new Response(stream, { headers: { "Content-Type": "application/json" } });
  };
  try {
    setSession("synthetic-clinician", "https://clinician.example.invalid");
    const result = api.accessLog().catch(error => error);
    await pendingRead;
    clearSession();
    const failure = await result;
    expect(abortNotifications).toBe(1);
    expect(upstreamCancellations).toBe(1);
    expect(failure).toMatchObject({ status: 0 });
    expect(failure.message, "A clinician must learn why their audit response stopped.").toMatch(/session ended|timed out/i);
  } finally {
    clearSession();
    globalThis.fetch = originalFetch;
  }
});
