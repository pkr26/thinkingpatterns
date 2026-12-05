import { afterEach, expect, it, vi } from "vitest";
import { decryptAudio, decryptEntry, decryptInsights, encryptAudio, encryptEntry, type EntryStructured } from "../src/crypto/patient";
import { buildAad } from "../src/crypto/aad";
import { encrypt, fromBase64, TamperError, toBase64 } from "../src/crypto/core";
import { createDecipheriv } from "node:crypto";

afterEach(() => vi.restoreAllMocks());

it("reads a genuine legacy entry only while that entry is eligible for the legacy binding", async () => {
  const key = new Uint8Array(new ArrayBuffer(32)).fill(29);
  const user = "entry-binding-owner";
  const id = "legacy-entry";
  const text = "Authenticated legacy writing";
  const date = "2026-10-07T12:00:00Z";
  const { blobB64 } = await encryptEntry(key, user, id, text, date, null, {});
  expect(await decryptEntry(key, user, id, blobB64)).toEqual({ v: 1, text, sentiment: null, created_at: date });
  const onV2Bound = vi.fn();
  expect(await decryptEntry(key, user, id, blobB64, 2, { onV2Bound })).toMatchObject({ text });
  expect(onV2Bound).not.toHaveBeenCalled();
  for (const generation of [undefined, 1]) {
    const result = await decryptEntry(key, user, id, blobB64, generation, { forbidLegacyAad: true })
      .catch((error: unknown) => error);
    expect(result).toBeInstanceOf(TamperError);
  }
});

it("propagates a version-bound entry's observer failure without trying legacy authentication", async () => {
  const key = new Uint8Array(32).fill(29);
  const owner = "version-observer-owner";
  const entryId = "version-observer-entry";
  const { blobB64 } = await encryptEntry(key, owner, entryId, "Authenticated writing", "2026-12-04", null, {}, 2);
  const nativeDecrypt = vi.spyOn(crypto.subtle, "decrypt");
  const cause = new Error("Could not record the authenticated entry version");
  const result = await decryptEntry(key, owner, entryId, blobB64, 2, {
    onV2Bound: () => { throw cause; },
  }).catch((error: unknown) => error);
  expect(result).toBe(cause);
  expect(nativeDecrypt).toHaveBeenCalledOnce();
});

it("authenticates the muted pattern flag only when the encrypted payload supplies a boolean", async () => {
  const key = new Uint8Array(new ArrayBuffer(32)).fill(43);
  const user = "pattern-flag-owner";
  const seal = async (muted: unknown) => {
    const payload = { v: 2, stats: { patterns: [{
      kind: "topic",
      label: "work",
      confidence: 0.8,
      occurrences: 3,
      detail: { muted },
    }] } };
    return toBase64(await encrypt(key, new TextEncoder().encode(JSON.stringify(payload)), buildAad("insights", user, "patterns")));
  };
  expect(await decryptInsights(key, user, await seal(false))).toMatchObject({
    stats: { patterns: [{ detail: { muted: false } }] },
  });
  await expect(decryptInsights(key, user, await seal("false"))).rejects.toThrow("Invalid encrypted pattern flags.");
});

it.each(["foreign account", "altered ciphertext"])("a refused %s audio envelope erases its owned bytes accepted by real WebCrypto", async refusal => {
  const key = new Uint8Array(new ArrayBuffer(32)).fill(29);
  const audio = new TextEncoder().encode("The caller retains these original recorded audio bytes");
  const originalAudio = audio.slice();
  const { blobB64 } = await encryptAudio(key, "audio-custody-owner", "audio-custody-entry", audio);
  const wire = Buffer.from(blobB64, "base64");
  if (refusal === "altered ciphertext") wire[12] = wire[12]! ^ 1;
  const accepted: Uint8Array[] = [];
  const nativeDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
    const value = args[2];
    const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    // The public Native provider sees ciphertext, not an invented helper
    // invocation. Retain the actual backing allocation it was given.
    expect(Array.from(bytes)).toEqual(Array.from(wire.subarray(12)));
    accepted.push(new Uint8Array(bytes.buffer));
    return nativeDecrypt(...args);
  });
  await expect(decryptAudio(key, refusal === "foreign account" ? "another-audio-owner" : "audio-custody-owner", "audio-custody-entry", wire.toString("base64"))).rejects.toBeInstanceOf(TamperError);
  expect(accepted.length).toBeGreaterThan(0);
  for (const allocation of accepted) expect(allocation).toEqual(new Uint8Array(allocation.length));
  expect(audio).toEqual(originalAudio);
  expect(key).toEqual(new Uint8Array(32).fill(29));
});

function independentEntry(key: Uint8Array, blobB64: string, user: string, id: string): Record<string, unknown> {
  const wire = Buffer.from(blobB64, "base64"), reader = createDecipheriv("aes-256-gcm", key, wire.subarray(0, 12));
  reader.setAAD(Buffer.from(JSON.stringify(["entry", user, id, "1"])));
  reader.setAuthTag(wire.subarray(-16));
  return JSON.parse(Buffer.concat([reader.update(wire.subarray(12, -16)), reader.final()]).toString("utf8"));
}

it("a real authenticated additive empty-name field survives a patient edit with all newly supplied required fields", async () => {
  const key = new Uint8Array(new ArrayBuffer(32)).fill(31), user = "patient-additive-owner", id = "patient-additive-entry", date = "2026-10-07T12:00:00Z";
  const prior = { v: 1, text: "The earlier authenticated writing", sentiment: 1, created_at: date, "": { retained: "A valid opaque additive JSON field" } };
  const sealed = toBase64(await encrypt(key, new TextEncoder().encode(JSON.stringify(prior)), new TextEncoder().encode(JSON.stringify(["entry", user, id, "1"]))));
  const original = await decryptEntry(key, user, id, sealed, 1);
  expect(original).toEqual(prior);
  const { blobB64 } = await encryptEntry(key, user, id, "The newly edited writing", date, null, undefined, 1, undefined, original);
  expect(independentEntry(key, blobB64, user, id)).toEqual({ "": prior[""], v: 1, text: "The newly edited writing", sentiment: null, created_at: date });
});

it("the exported patient encoder keeps an absent typed read-through tags value out of its encrypted payload", async () => {
  const key = new Uint8Array(new ArrayBuffer(32)).fill(37), user = "patient-read-through-owner", id = "patient-read-through-entry", date = "2026-10-07T12:00:00Z";
  // A JavaScript getter is valid EntryStructured input. The oracle is the
  // independent authenticated payload; getter invocations are not counted.
  let supplied = false;
  const structured: EntryStructured = { energy: 0, get tags() { if (!supplied) { supplied = true; return undefined; } return ["A later read-through collection"]; } };
  const { blobB64 } = await encryptEntry(key, user, id, "Read-through typed encoder input", date, null, structured, 1);
  expect(independentEntry(key, blobB64, user, id)).toEqual({ v: 2, text: "Read-through typed encoder input", sentiment: null, created_at: date, energy: 0 });
  expect(fromBase64(blobB64).length).toBeGreaterThan(28);
});
