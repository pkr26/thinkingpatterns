import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { setKvBackendForTests } from "../src/kvstore";
import { loadPendingMeasure, savePendingMeasure, type PendingMeasure } from "../src/pendingMeasure";
import { t } from "../src/strings";
import { vault } from "../src/vault";
import { MeasuresView } from "../src/views/Measures";
import { installSession, jsonResponse, memoryKvBackend, resetTestState, stubFetch } from "./helpers/api";
import { settle, render, textOf } from "./helpers/rtr";

afterEach(() => {
  vi.unstubAllGlobals();
  setKvBackendForTests(null);
  resetTestState();
});

it("keeps encrypted answers when a conflict code arrives without an HTTP 409 receipt", async () => {
  resetTestState();
  setKvBackendForTests(memoryKvBackend());
  const owner = "measures-rejected-receipt-owner";
  const dataKey = new Uint8Array(new ArrayBuffer(32)).fill(7);
  installSession(owner);
  vault.unlock({ authKey: new Uint8Array(new ArrayBuffer(32)).fill(8), dataKey }, owner);
  const saved: PendingMeasure = {
    kind: "phq2", clientMeasureId: "m-preserved-no-receipt", picks: [2, 3], date: "2026-10-05",
  };
  await savePendingMeasure(dataKey, owner, saved);

  const posted: string[] = [];
  stubFetch((url, init) => {
    if (!new URL(url).pathname.endsWith("/measures")) return jsonResponse({}, { status: 404 });
    if (init.method !== "POST") return jsonResponse([], { headers: { "X-Measures-Revision": "3" } });
    posted.push((JSON.parse(String(init.body)) as { client_measure_id: string }).client_measure_id);
    return jsonResponse({ code: "conflict", detail: "No duplicate receipt was issued" }, { status: 422 });
  });
  const root = await render(<MeasuresView onCrisis={() => undefined} />);

  try {
    for (let attempt = 0; attempt < 25 && posted.length === 0; attempt += 1) await settle(10, 2);
    await settle(30, 3);
    expect(posted).toEqual([saved.clientMeasureId]);
    expect(textOf(root)).not.toContain(t("measures.alreadyToday"));
    expect(root.root.findAllByProps({ role: "alert" })).toHaveLength(1);
    expect(await loadPendingMeasure(dataKey, owner)).toEqual(saved);
  } finally {
    await act(async () => { root.unmount(); });
  }
});
