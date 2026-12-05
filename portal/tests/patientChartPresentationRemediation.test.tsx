import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../src/api";
import * as crypto from "../src/crypto";
import { setKvBackendForTests } from "../src/kvstore";
import { PatientView, resetInsightsFreshness } from "../src/views/PatientView";
import { flush, render, textOfNode } from "./helpers/rtr";
import { runTestControl } from "./helpers/testControl";

const patient = {
  user_id: "chart-patient",
  username: "Chart patient",
  status: "active",
  granted_at: "2026-10-01T16:20:00Z",
  revoked_at: null,
  ephemeral_pub: "public-key",
  wrapped_key: "wrapped-key",
};
const session = {
  username: "clinician",
  userId: "chart-clinician",
  noteKey: new Uint8Array(32),
  noteKeyV2: new Uint8Array(32),
  privateKey: {} as CryptoKey,
  publicKeyB64: "public-key",
};
const clinicalNotes = ["Reviewed meals", "Reviewed sleep", "Reviewed exercise"];

beforeEach(() => {
  runTestControl(resetInsightsFreshness);
  vi.spyOn(crypto, "unwrapPatientDataKey").mockImplementation(async () => new Uint8Array(32));
  vi.spyOn(crypto, "decryptInsights").mockResolvedValue({
    state_seq: 5,
    stats: {
      total_entries: 26,
      active_days: 16,
      patterns: [{ kind: "temporal", label: "family", occurrences: 4, confidence: 0.8, detail: {} }],
    },
  });
  vi.spyOn(crypto, "decryptNoteAny").mockImplementation(async (_current, _previous, _owner, _patient, _id, blob) => blob);
  vi.spyOn(api, "notes").mockResolvedValue({
    notes: clinicalNotes.map((blob, index) => ({
      id: String(index),
      client_note_id: "client-" + index,
      blob,
      pattern_pid: null,
      created_at: "2026-10-01T00:00:00Z",
      updated_at: "2026-10-01T00:00:00Z",
      version: 1,
    })),
    nextOffset: null,
  });
  vi.spyOn(api, "patientInsights").mockResolvedValue({
    phase: "insight",
    state_seq: 5,
    active_days: 16,
    streak: 2,
    days_remaining: 0,
    blob: "sealed-insights",
  });
  vi.spyOn(api, "patientMeasures").mockResolvedValue({ measures: [], nextOffset: null });
  vi.spyOn(api, "checkPatientSharing").mockResolvedValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function openChart() {
  return render(<PatientView patient={patient} session={session} onBack={() => {}} onSignOut={() => {}} />);
}

it("keeps private notes and explains the status on screen and in print when sharing cannot be confirmed", async () => {
  vi.mocked(api.checkPatientSharing).mockRejectedValue(new Error("Sharing status is temporarily unavailable"));
  const opened = await openChart().then(
    root => ({ root, error: undefined }),
    (error: unknown) => ({ root: undefined, error }),
  );
  expect(opened.error).toBeUndefined();
  const root = opened.root!;
  await flush(8);
  const headings = () => root.root.findAllByType("h2").map(textOfNode);
  expect(headings()).toContain("Account summary");
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await flush(4);
  expect(headings()).not.toContain("Account summary");
  const header = textOfNode(root.root.findByType("header"));
  expect(header).toContain("sharing status unconfirmed · private notes remain available");
  const printed = textOfNode(root.root.findAllByType("div").find(node => node.props.className === "print-only"));
  expect(printed).toContain("Sharing unconfirmed — notes-only record");
  expect(printed).toContain("Reviewed sleep");
  expect(printed).not.toContain("26 entries");
});

it("filters the retained note bodies by the clinician's search", async () => {
  const root = await openChart();
  await flush(8);
  const search = root.root.findAllByType("input").find(input => input.props["aria-label"] === "Search notes");
  expect(search).toBeDefined();
  await act(async () => { search?.props.onChange({ target: { value: " SLEEP " } }); });
  const notes = root.root.findAllByType("div").filter(node => node.props.className === "entry-row").map(textOfNode);
  expect(notes).toHaveLength(1);
  expect(notes[0]).toContain("Reviewed sleep");
});

it("keeps all draft-writing shortcuts disabled until encrypted draft storage loads", async () => {
  let finishRead!: () => void;
  const waiting = new Promise<null>(resolve => { finishRead = () => resolve(null); });
  runTestControl(setKvBackendForTests, {
    getItem: () => waiting,
    setItem: async () => {},
    removeItem: async () => {},
  });
  let root: Awaited<ReturnType<typeof openChart>> | undefined;
  try {
    root = await openChart();
    await flush(8);
    const button = (label: string) => root?.root.findAllByType("button").find(node => textOfNode(node) === label);
    expect(button("Session focus")?.props.disabled).toBe(true);
    expect(button("Copy forward last note")?.props.disabled).toBe(true);
    await act(async () => { finishRead(); });
    await flush(4);
    expect(button("Session focus")?.props.disabled).toBe(false);
    expect(button("Copy forward last note")?.props.disabled).toBe(false);
  } finally {
    finishRead();
  }
});
