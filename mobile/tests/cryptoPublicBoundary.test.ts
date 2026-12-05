import nodeCrypto from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { engine } from "./helpers/nodeEngine";
import * as journal from "../src/crypto/journalCrypto";
import * as keyEnvelope from "../src/crypto/keyEnvelope";
import * as recovery from "../src/crypto/recovery";
import { serverFingerprintMatches, therapistKeyFingerprint, wrapDataKeyForTherapist } from "../src/crypto/sharing";
import { encryptWithFixedNonce } from "../src/crypto/envelope";
import * as envelope from "../src/crypto/envelope";

afterEach(() => vi.restoreAllMocks());
const KEY = Buffer.alloc(32, 7), USER = "dddddddddddddddddddddddddddddddd", ID = "journal-one";
function wireAad(...parts: string[]) { return Buffer.from(JSON.stringify(parts), "ascii"); }
function wireOpen(blob: Buffer, key: Buffer, aad: Buffer): Buffer {
  const decipher = nodeCrypto.createDecipheriv("aes-256-gcm", key, blob.subarray(0, 12));
  decipher.setAAD(aad); decipher.setAuthTag(blob.subarray(-16));
  return Buffer.concat([decipher.update(blob.subarray(12, -16)), decipher.final()]);
}
function wireSeal(payload: unknown, aad: Buffer): string {
  const nonce = Buffer.alloc(12, 6), cipher = nodeCrypto.createCipheriv("aes-256-gcm", KEY, nonce);
  cipher.setAAD(aad);
  return Buffer.concat([nonce, cipher.update(Buffer.from(JSON.stringify(payload))), cipher.final(), cipher.getAuthTag()]).toString("base64");
}

it("writes optional structured channels and version bindings for an independent wire reader", () => {
  for (const structured of [undefined, {}, { energy: 0 }, { sleep: 0 }, { tags: ["work"] }, { tod: "night" }, { energy: 3, sleep: 4, tags: ["family"], tod: "morning" }]) {
    for (const version of [undefined, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1, 2]) {
      const { blobB64 } = journal.encryptEntry({ dataKey: KEY }, USER, ID, "edited", "2026-10-05T12:00:00Z", 0, structured, version);
      const aad = Number.isSafeInteger(version) && version! >= 1 ? wireAad("entry", USER, ID, String(version)) : wireAad("entry", USER, ID);
      const actual = JSON.parse(wireOpen(Buffer.from(blobB64, "base64"), KEY, aad).toString());
      expect(actual).toEqual({ v: structured && Object.keys(structured).length ? 2 : 1, text: "edited", sentiment: 0, created_at: "2026-10-05T12:00:00Z", ...(structured ?? {}) });
    }
  }
});

it("preserves additive authenticated fields while clearing old optional channels on a typed edit", () => {
  const original = { v: 3 as const, text: "old", sentiment: -1, created_at: "old-date", energy: 4, sleep: 5, tags: ["work"], tod: "night", input_mode: "voice" as const, transcript_lang: "es", english_text: "old translation", future_field: { retained: true } };
  const { blobB64 } = journal.encryptEntry({ dataKey: KEY }, USER, ID, "edited", "new-date", null, undefined, undefined, undefined, original);
  expect(JSON.parse(wireOpen(Buffer.from(blobB64, "base64"), KEY, wireAad("entry", USER, ID)).toString())).toEqual({ v: 1, text: "edited", sentiment: null, created_at: "new-date", future_field: { retained: true } });
});

it("notifies the consumer only for independently authenticated version-bound entries", () => {
  const payload = { v: 1, text: "stored", sentiment: null, created_at: "date" };
  for (const version of [1, 2, 8]) {
    const bound = vi.fn();
    const blob = wireSeal(payload, wireAad("entry", USER, ID, String(version)));
    expect(journal.decryptEntry({ dataKey: KEY }, USER, ID, blob, version, { onV2Bound: bound })).toEqual(payload);
    expect(bound).toHaveBeenCalledTimes(1);
    expect(() => journal.decryptEntry({ dataKey: KEY }, USER, ID, blob, version + 1, { forbidLegacyAad: true })).toThrow();
  }
  const legacy = wireSeal(payload, wireAad("entry", USER, ID));
  for (const version of [undefined, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1, 8]) {
    const bound = vi.fn();
    expect(journal.decryptEntry({ dataKey: KEY }, USER, ID, legacy, version, { onV2Bound: bound })).toEqual(payload);
    expect(bound).not.toHaveBeenCalled();
  }
});

it("erases the plaintext buffer passed to the encryption consumer", () => {
  const original = engine.createCipheriv;
  const observed: Buffer[] = [];
  vi.spyOn(engine, "createCipheriv").mockImplementation(((...args: Parameters<typeof original>) => {
    const cipher = original(...args), update = cipher.update.bind(cipher);
    cipher.update = ((data: Buffer) => { observed.push(data); return update(data); }) as typeof cipher.update;
    return cipher;
  }) as typeof original);
  journal.encryptEntry({ dataKey: KEY }, USER, ID, "private journal", "date", null);
  expect(observed).toHaveLength(1); expect(observed[0]!.every(byte => byte === 0)).toBe(true);
  expect(KEY.equals(Buffer.alloc(32, 7))).toBe(true);
});

it("keeps the voice payload and recording context consistent with an independent wire reader", () => {
  const keys = { dataKey: KEY };
  const voice = { inputMode: "voice" as const, transcriptLang: "es", englishText: "English translation" };
  const entry = journal.encryptEntry(keys, USER, ID, "Texto grabado", "date", null, undefined, 2, voice);
  expect(JSON.parse(wireOpen(Buffer.from(entry.blobB64, "base64"), KEY, wireAad("entry", USER, ID, "2")).toString())).toEqual({
    v: 3, text: "Texto grabado", sentiment: null, created_at: "date", input_mode: "voice", transcript_lang: "es", english_text: "English translation",
  });
  const original = Buffer.from("private recording data");
  expect(() => journal.encryptAudio(keys, USER, ID, original)).not.toThrow();
  const audio = journal.encryptAudio(keys, USER, ID, original);
  expect(audio?.blobB64).toBeTypeOf("string");
  const opened = () => wireOpen(Buffer.from(audio.blobB64, "base64"), KEY, wireAad("audio", USER, ID, "1"));
  expect(opened).not.toThrow();
  expect(opened()).toEqual(original);
  const decoded = () => journal.decryptAudio(keys, USER, ID, audio.blobB64);
  expect(decoded).not.toThrow();
  expect(decoded()).toEqual(original);
});

it("erases private plaintext buffers after valid reads and rejected payload versions", () => {
  const opened: Buffer[] = [];
  const decrypt = envelope.decrypt;
  vi.spyOn(envelope, "decrypt").mockImplementation((...args) => {
    const plaintext = decrypt(...args);
    opened.push(plaintext);
    return plaintext;
  });
  const keys = { dataKey: KEY };
  const entry = { v: 1, text: "private entry", sentiment: null, created_at: "date" };
  const entryAad = wireAad("entry", USER, ID, "2");
  expect(journal.decryptEntry(keys, USER, ID, wireSeal(entry, entryAad), 2)).toEqual(entry);
  expect(() => journal.decryptEntry(keys, USER, ID, wireSeal({ ...entry, v: 9 }, entryAad), 2)).toThrow("unsupported entry payload version");
  const insightsAad = wireAad("insights", USER, "patterns");
  const insights = { v: 2, stats: { language: "en" } };
  expect(journal.decryptInsights(keys, USER, wireSeal(insights, insightsAad))).toEqual(insights);
  expect(() => journal.decryptInsights(keys, USER, wireSeal({ ...insights, v: 9 }, insightsAad))).toThrow("unsupported insights payload version");
  const question = { for_date: "date", question: "a private question" };
  expect(journal.decryptQuestion(keys, USER, "date", wireSeal(question, wireAad("question", USER, "date")))).toEqual(question);
  expect(opened).toHaveLength(5);
  expect(opened.every(bytes => bytes.every(value => value === 0))).toBe(true);
  expect(KEY.equals(Buffer.alloc(32, 7))).toBe(true);
});

it("keeps an authenticated entry's observer failure separate from legacy authentication", () => {
  const cause = new Error("The version receipt could not be recorded");
  const entry = { v: 1, text: "private entry", sentiment: null, created_at: "date" };
  const ciphertext = wireSeal(entry, wireAad("entry", USER, ID, "2"));
  let failure: unknown;
  try {
    journal.decryptEntry({ dataKey: KEY }, USER, ID, ciphertext, 2, { onV2Bound: () => { throw cause; } });
  } catch (error) {
    failure = error;
  }
  expect(failure).toBe(cause);
});

it("erases temporary legacy recovery KEKs after a seal, a valid opening and a refused opening", () => {
  const allocations: ArrayBuffer[] = [];
  const derive = engine.hkdfSync;
  vi.spyOn(engine, "hkdfSync").mockImplementation((...args) => {
    const bytes = derive(...args);
    allocations.push(bytes);
    return bytes;
  });
  const recoveryKey = Buffer.alloc(32, 31);
  const sealed = recovery.sealDataKeyForRecovery(recoveryKey, KEY, USER);
  expect(recovery.unsealDataKeyWithRecovery(recoveryKey, sealed, USER)).toEqual(KEY);
  expect(recovery.unsealDataKeyWithRecovery(recoveryKey, sealed, "foreign-account")).toBeNull();
  expect(allocations).toHaveLength(3);
  expect(allocations.every(bytes => new Uint8Array(bytes).every(value => value === 0))).toBe(true);
  expect(recoveryKey.equals(Buffer.alloc(32, 31))).toBe(true);
});

it("returns no legacy recovery key when the native derivation fails before allocating a KEK", () => {
  vi.spyOn(engine, "hkdfSync").mockImplementationOnce(() => { throw new Error("Native derivation unavailable"); });
  expect(recovery.unsealDataKeyWithRecovery(Buffer.alloc(32, 31), Buffer.alloc(60), USER)).toBeNull();
});

it("validates declared password envelope costs and refuses unknown or malformed wire fields", () => {
  expect(keyEnvelope.defaultKdfParams()).toEqual({ algorithm: "pbkdf2-sha256", version: 1, iterations: 600000 });
  const valid = { algorithm: "pbkdf2-sha256", version: 1, iterations: 100000 } as const;
  for (const iterations of [100000, 100001, 600000, 10000000]) expect(keyEnvelope.validateKdfParams({ ...valid, iterations })).toEqual({ ...valid, iterations });
  const invalid: unknown[] = [null, false, 1, "params", [], {}, { ...valid, extra: true }, { ...valid, algorithm: "sha256" }, { ...valid, version: 2 }, { ...valid, version: "1" }, { ...valid, version: 1.5 }];
  for (const iterations of [undefined, "100000", 99999, 10000001, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) invalid.push({ ...valid, iterations });
  for (const value of invalid) expect(keyEnvelope.validateKdfParams(value), JSON.stringify(value)).toBeNull();
  expect(keyEnvelope.generateDataKey()).toHaveLength(32);
  for (const [data, kek] of [[Buffer.alloc(31), KEY], [KEY, Buffer.alloc(31)]] as [Buffer, Buffer][]) expect(() => keyEnvelope.wrapDataKey(data, kek, "alice", valid)).toThrow(/32/);
  expect(() => keyEnvelope.envelopeKek(Buffer.alloc(15), Buffer.alloc(16))).toThrow();
  expect(keyEnvelope.envelopeKek(Buffer.alloc(16, 1), Buffer.alloc(16))).toHaveLength(32);
  expect(() => keyEnvelope.unwrapDataKey(Buffer.alloc(59), KEY, "alice", valid)).toThrow();
});

it("authenticates a valid random data-key wrap under the independently constructed envelope context", () => {
  const params = keyEnvelope.defaultKdfParams();
  const dataKey = Buffer.alloc(32, 55);
  const context = Buffer.from(JSON.stringify({ context: "envelope", kdf_params: params, username: "alice" }), "utf8");
  expect(keyEnvelope.envelopeAad("alice", params)).toEqual(context);
  expect(() => keyEnvelope.wrapDataKey(dataKey, KEY, "alice", params)).not.toThrow();
  const wrapped = keyEnvelope.wrapDataKey(dataKey, KEY, "alice", params);
  expect(wireOpen(wrapped, KEY, context)).toEqual(dataKey);
  expect(() => keyEnvelope.unwrapDataKey(wrapped, KEY, "alice", params)).not.toThrow();
  expect(keyEnvelope.unwrapDataKey(wrapped, KEY, "alice", params)).toEqual(dataKey);
});

it("matches the independent server fingerprint and treats unsupported legacy representations as undecidable", () => {
  // A fixed public P-256 point keeps the digest alphabetic: random all-digit
  // fingerprints are already valid after uppercasing and are not malformed.
  const encoded = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEaxfR8uEsQkf4vOblY6RA8ncDfYEt6zOg9KE5RdiYwpZP40Li/hp/m47n60p8D54WK84zV2sxXs7LtkBoN79R9Q==";
  const der = Buffer.from(encoded, "base64");
  const digest = nodeCrypto.createHash("sha256").update(der).digest("hex");
  const honest = digest.slice(0, 16);
  expect(honest).toBe("5cd252fb0ce89324");
  expect(() => therapistKeyFingerprint(encoded)).not.toThrow();
  expect(therapistKeyFingerprint(encoded)).toBe(digest.slice(0, 32).toUpperCase().match(/.{4}/g)?.join(" "));
  const mismatch = `0${honest.slice(1)}`;
  const charCodeAt = String.prototype.charCodeAt;
  const positions: number[] = [];
  const observe = vi.spyOn(String.prototype, "charCodeAt").mockImplementation(function (this: string, index: number) {
    const chars = String(this);
    if (chars === mismatch) {
      if (index < 0 || index >= mismatch.length) throw new Error("Fingerprint comparison exceeded its finite operation budget");
      positions.push(index);
    }
    return Reflect.apply(charCodeAt, this, [index]) as number;
  });
  let matches: boolean | null;
  try {
    matches = serverFingerprintMatches(encoded, mismatch);
  } finally {
    observe.mockRestore();
  }
  expect(matches).toBe(false);
  expect(positions).toEqual(Array.from({ length: mismatch.length }, (_, i) => i));
  expect(serverFingerprintMatches(encoded, honest)).toBe(true);
  for (const unsupported of ["", honest.toUpperCase(), `x${honest}`, `${honest}x`, honest.slice(1), `${honest}${honest}`]) expect(serverFingerprintMatches(encoded, unsupported)).toBeNull();
});

it("reads both generations of recovery kits without giving the server's verifier a decryption key", () => {
  const kit = Buffer.alloc(32, 3), data = Buffer.alloc(32, 4), b64 = kit.toString("base64");
  expect(recovery.recoveryKeyToB64(kit)).toBe(b64);
  expect(recovery.recoveryKitText(kit)).toBe(`mindpattern-recovery:v2:${b64}`);
  for (const input of [b64, `mindpattern-recovery:v1:${b64}`, `mindpattern-recovery:v2:${b64}`, ` \n${b64.slice(0, 20)}\t${b64.slice(20)} `]) expect(recovery.recoveryKeyFromB64(input)).toEqual(kit);
  for (const input of ["", `x${b64}`, `${b64}x`, b64.slice(1), b64.replace(/=$/, ""), `mindpattern-recovery:v3:${b64}`, `${b64.slice(0, 20)}mindpattern-recovery:v2:${b64.slice(20)}`, b64.slice(0, -2) + "B="]) expect(recovery.recoveryKeyFromB64(input)).toBeNull();
  expect(recovery.generateRecoveryKey()).toHaveLength(32);
  const verifier = Buffer.from(nodeCrypto.hkdfSync("sha256", kit, Buffer.alloc(32), Buffer.from("mindpattern/recovery-verifier/v2"), 32));
  expect(recovery.recoveryVerifierKeyV2(kit)).toEqual(verifier);
  for (const scheme of ["v1", "v2"] as const) {
    const label = scheme === "v1" ? "mindpattern/recovery/v1" : "mindpattern/recovery-seal/v2";
    const kek = Buffer.from(nodeCrypto.hkdfSync("sha256", kit, Buffer.alloc(32), Buffer.from(label), 32));
    const sealed = scheme === "v1" ? recovery.sealDataKeyForRecovery(kit, data, USER) : recovery.sealDataKeyForRecoveryV2(kit, data, USER);
    expect(wireOpen(sealed, kek, wireAad("recovery", USER, "data-key"))).toEqual(data);
    expect(recovery.unsealDataKeyWithRecoveryScheme(kit, sealed, USER, scheme)).toEqual(data);
    expect(recovery.unsealDataKeyWithRecoveryScheme(kit, sealed, "other-user", scheme)).toBeNull();
  }
});

it("refuses malformed recovery kits before allocating decoded key bytes", () => {
  const from = Buffer.from;
  const decoded: Buffer[] = [];
  vi.spyOn(Buffer, "from").mockImplementation(((value: unknown, encoding?: unknown) => {
    const bytes = from(value as string, encoding as BufferEncoding);
    if (encoding === "base64") decoded.push(bytes);
    return bytes;
  }) as typeof Buffer.from);
  for (const input of ["A".repeat(65536), "@".repeat(43) + "=", "mindpattern-recovery:v2:" + "A".repeat(65536), "@" + ("A".repeat(43) + "="), ("A".repeat(43) + "=") + "!"]) {
    expect(recovery.recoveryKeyFromB64(input)).toBeNull();
  }
  expect(decoded).toEqual([]);
});

it("clears explicitly removed nullable and empty structured fields in the authenticated wire payload", () => {
  // Older decoded draft records can contain explicit null for an optional time-of-day value.
  const variants = [{ energy: null, sleep: 2 }, { sleep: null, energy: 2 }, { tags: [], energy: 2 }, { tags: null as unknown as string[], energy: 2 }, { tod: null as unknown as string, energy: 2 }];
  for (const structured of variants) {
    const { blobB64 } = journal.encryptEntry({ dataKey: KEY }, USER, ID, "text", "date", null, structured);
    const actual = JSON.parse(wireOpen(Buffer.from(blobB64, "base64"), KEY, wireAad("entry", USER, ID)).toString());
    expect(actual).toEqual({ v: 2, text: "text", sentiment: null, created_at: "date", ...(structured.energy != null ? { energy: structured.energy } : {}), ...(structured.sleep != null ? { sleep: structured.sleep } : {}) });
  }
});

it("refuses a known legacy replay and never interprets invalid generations as a valid binding", () => {
  const payload = { v: 1, text: "stored", sentiment: null, created_at: "date" };
  const legacy = wireSeal(payload, wireAad("entry", USER, ID));
  expect(() => journal.decryptEntry({ dataKey: KEY }, USER, ID, legacy, 2, { forbidLegacyAad: true })).toThrow("blob failed authentication");
  for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const malformedBinding = wireSeal(payload, wireAad("entry", USER, ID, String(invalid)));
    const onV2Bound = vi.fn();
    expect(() => journal.decryptEntry({ dataKey: KEY }, USER, ID, malformedBinding, invalid, { onV2Bound })).toThrow("blob failed authentication");
    expect(onV2Bound).not.toHaveBeenCalled();
  }
});

it("requires a positive content version before reading a known version-bound journal entry", () => {
  const payload = { v: 1, text: "sample", sentiment: null, created_at: "date" };
  const current = wireSeal(payload, wireAad("entry", USER, ID, "2"));
  const onV2Bound = vi.fn();
  for (const missingVersion of [undefined, 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => journal.decryptEntry({ dataKey: KEY }, USER, ID, current, missingVersion, {
      forbidLegacyAad: true, onV2Bound,
    })).toThrow("Missing or invalid content version for a version-bound entry");
  }
  expect(onV2Bound).not.toHaveBeenCalled();
  expect(journal.decryptEntry({ dataKey: KEY }, USER, ID, current, 2, {
    forbidLegacyAad: true, onV2Bound,
  })).toEqual(payload);
  expect(onV2Bound).toHaveBeenCalledOnce();
});

it("provides actionable envelope validation errors before cryptographic work", () => {
  const params = { algorithm: "pbkdf2-sha256" as const, version: 1, iterations: 100000 };
  expect(keyEnvelope.validateKdfParams(Object.assign([], params))).toBeNull();
  expect(keyEnvelope.validateKdfParams(Object.assign(() => undefined, params))).toBeNull();
  expect(() => keyEnvelope.envelopeKek(Buffer.alloc(15), Buffer.alloc(16))).toThrow("password-derived key material must be at least 16 bytes");
  expect(() => keyEnvelope.wrapDataKey(KEY, Buffer.alloc(31), "alice", params)).toThrow("kek must be 32 bytes");
  expect(() => keyEnvelope.wrapDataKeyWithFixedNonce(Buffer.alloc(31), KEY, "alice", params, Buffer.alloc(12))).toThrow("data_key must be 32 bytes");
  expect(() => keyEnvelope.wrapDataKeyWithFixedNonce(KEY, Buffer.alloc(31), "alice", params, Buffer.alloc(12))).toThrow("kek must be 32 bytes");
  expect(() => keyEnvelope.wrapDataKeyWithFixedNonce(KEY, KEY, "alice", params, Buffer.alloc(11))).toThrow("nonce must be 12 bytes");
  expect(() => keyEnvelope.unwrapDataKey(Buffer.alloc(59), KEY, "alice", params)).toThrow("wrapped data key must be exactly 60 bytes");
  expect(() => keyEnvelope.unwrapDataKey(Buffer.alloc(60), Buffer.alloc(31), "alice", params)).toThrow("kek must be 32 bytes");
  expect(() => encryptWithFixedNonce(KEY, Buffer.from("text"), undefined, Buffer.alloc(11))).toThrow("nonce must be 12 bytes");
});

it("erases engine-held HKDF output after returning an independent envelope key", () => {
  const original = engine.hkdfSync, observed: ArrayBuffer[] = [];
  vi.spyOn(engine, "hkdfSync").mockImplementation((...args) => { const bytes = original(...args); observed.push(bytes); return bytes; });
  const output = keyEnvelope.envelopeKek(Buffer.alloc(32, 4), Buffer.alloc(16, 3));
  const expected = Buffer.from(original("sha256", Buffer.alloc(32, 4), Buffer.alloc(16, 3), Buffer.from("mindpattern/envelope/v2"), 32));
  expect(output).toEqual(expected); expect(observed).toHaveLength(1);
  expect(new Uint8Array(observed[0]!).every(byte => byte === 0)).toBe(true);
});

it.each([false, true])("erases recovery sealing keys after a consumer finishes (failure=%s)", fail => {
  const originalCipher = engine.createCipheriv, originalDecipher = engine.createDecipheriv;
  const keys: Buffer[] = [], error = new Error("encryption backend unavailable");
  const kit = Buffer.alloc(32, 3), data = Buffer.alloc(32, 4);
  vi.spyOn(engine, "createCipheriv").mockImplementation((...args) => {
    keys.push(args[1]); if (fail) throw error; return originalCipher(...args);
  });
  if (fail) expect(() => recovery.sealDataKeyForRecoveryV2(kit, data, USER)).toThrow(error);
  else {
    const sealed = recovery.sealDataKeyForRecoveryV2(kit, data, USER);
    vi.spyOn(engine, "createDecipheriv").mockImplementation((...args) => { keys.push(args[1]); return originalDecipher(...args); });
    expect(recovery.unsealDataKeyWithRecoveryScheme(kit, sealed, USER, "v2")).toEqual(data);
    expect(recovery.unsealDataKeyWithRecoveryScheme(kit, sealed, "wrong-user", "v2")).toBeNull();
  }
  expect(keys.length).toBe(fail ? 1 : 3);
  for (const key of keys) expect(key.every(byte => byte === 0)).toBe(true);
  expect(kit).toEqual(Buffer.alloc(32, 3)); expect(data).toEqual(Buffer.alloc(32, 4));
});

it("returns null if recovery parsing cannot allocate decoded bytes, and erases rejected noncanonical bytes", () => {
  const original = Buffer.from, b64 = Buffer.alloc(32, 3).toString("base64"), observed: Buffer[] = [];
  vi.spyOn(Buffer, "from").mockImplementation(((value: unknown, encoding?: unknown) => {
    if (encoding === "base64" && value === b64) throw new Error("decoder unavailable");
    const raw = original(value as string, encoding as BufferEncoding); if (encoding === "base64") observed.push(raw); return raw;
  }) as typeof Buffer.from);
  expect(recovery.recoveryKeyFromB64(b64)).toBeNull();
  expect(recovery.recoveryKeyFromB64(b64.slice(0, -2) + "B=")).toBeNull();
  expect(observed).toHaveLength(1); expect(observed[0]!.every(byte => byte === 0)).toBe(true);
});

it.each([false, true])("erases ephemeral therapist wrapping secrets even when encryption fails (failure=%s)", fail => {
  const { publicKey } = nodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const publicB64 = publicKey.export({ format: "der", type: "spki" }).toString("base64");
  expect(() => wrapDataKeyForTherapist(KEY, publicB64 + "=", USER, "therapist")).toThrow("therapist public key has the wrong format");
  const originalDh = engine.diffieHellman, originalCipher = engine.createCipheriv;
  const observed: Buffer[] = [], failure = new Error("native wrapping failed");
  vi.spyOn(engine, "diffieHellman").mockImplementation((...args) => { const shared = originalDh(...args); observed.push(shared); return shared; });
  vi.spyOn(engine, "createCipheriv").mockImplementation((...args) => { observed.push(args[1]); if (fail) throw failure; return originalCipher(...args); });
  if (fail) expect(() => wrapDataKeyForTherapist(KEY, publicB64, USER, "therapist")).toThrow(failure);
  else expect(wrapDataKeyForTherapist(KEY, publicB64, USER, "therapist").wrappedKeyB64).not.toBe("");
  expect(observed).toHaveLength(2); for (const value of observed) expect(value.every(byte => byte === 0)).toBe(true);
  expect(KEY).toEqual(Buffer.alloc(32, 7));
});

it("preserves authenticated empty-name additive field during entryedit", () => {
  const stored = { v: 3, text: "old", sentiment: -1, created_at: "old-date", "": { retained: true } };
  const original = journal.decryptEntry({ dataKey: KEY }, USER, ID, wireSeal(stored, wireAad("entry", USER, ID)));
  const { blobB64 } = journal.encryptEntry({ dataKey: KEY }, USER, ID, "edited", "new-date", null, undefined, undefined, undefined, original);
  const actual = JSON.parse(wireOpen(Buffer.from(blobB64, "base64"), KEY, wireAad("entry", USER, ID)).toString("utf8"));
  expect(actual[""]).toEqual({ retained: true });
  expect(actual).toEqual({ v: 1, text: "edited", sentiment: null, created_at: "new-date", "": { retained: true } });
});

it("encodes mixed Unicode AAD without reading before the supplied text", async () => {
  const { jsonEnsureAscii } = await import("../src/crypto/aad");
  const text = '["aé🦝"]';
  const charCodeAt = String.prototype.charCodeAt;
  const observed = vi.spyOn(String.prototype, "charCodeAt").mockImplementation(function (this: string, index: number) {
    if (String(this) === text && index < 0) throw new RangeError("AAD encoding read before the start of the supplied JSON");
    return charCodeAt.call(this, index);
  });
  try {
    expect(() => jsonEnsureAscii(text)).not.toThrow();
    expect(jsonEnsureAscii(text)).toBe('["a\\u00e9\\ud83e\\udd9d"]');
  } finally {
    observed.mockRestore();
  }
});
