import { afterEach, expect, it, vi } from "vitest";
import { createRegistrationEnvelope, isKnownKeyScheme, unwrapDataKey, validateKdfParams, wrapDataKey } from "../src/crypto/envelope";
import { type Bytes } from "../src/crypto/core";

const bytes = (length: number, value: number): Bytes => new Uint8Array(new ArrayBuffer(length)).fill(value);
const params = { algorithm: "pbkdf2-sha256" as const, version: 1, iterations: 100000 };
afterEach(() => vi.restoreAllMocks());

it("accepts only the two account-key formats the web client can open", () => {
  expect(isKnownKeyScheme("v1")).toBe(true);
  expect(isKnownKeyScheme("v2")).toBe(true);
  for (const value of [undefined, null, "", "v3", "V1", ["v2"], { key_scheme: "v2" }]) {
    expect(isKnownKeyScheme(value)).toBe(false);
  }
});

it("clears the generated wrap buffers if the browser random source fails", async () => {
  const nativeEncode = TextEncoder.prototype.encode;
  let associatedData: Uint8Array | undefined;
  let nonce: Uint8Array | undefined;
  const failure = new Error("The platform random source is unavailable");
  vi.spyOn(TextEncoder.prototype, "encode").mockImplementation(function (this: TextEncoder, input) {
    const encoded = nativeEncode.call(this, input);
    if (input?.includes('"context":"envelope"')) associatedData = encoded;
    return encoded;
  });
  vi.spyOn(crypto, "getRandomValues").mockImplementation(value => {
    if (value instanceof Uint8Array) {
      nonce = value;
      value.fill(61);
    }
    throw failure;
  });
  await expect(wrapDataKey(bytes(32, 31), bytes(32, 47), "alice", params)).rejects.toBe(failure);
  expect(associatedData?.length).toBeGreaterThan(0);
  expect(associatedData?.every(value => value === 0)).toBe(true);
  expect(nonce).toEqual(bytes(12, 0));
});

it("clears the registration key buffer when its random-source request fails", async () => {
  let dataKey: Uint8Array | undefined;
  const failure = new Error("The platform random source is unavailable");
  vi.spyOn(crypto, "getRandomValues").mockImplementation(value => {
    if (value instanceof Uint8Array) {
      dataKey = value;
      value.fill(61);
    }
    throw failure;
  });
  await expect(createRegistrationEnvelope(bytes(32, 31), bytes(16, 47), "alice")).rejects.toBe(failure);
  expect(dataKey).toEqual(bytes(32, 0));
});

it.each(["iterations", "memory_kib", "parallelism"] as const)("refuses negative Argon2 %s as a malformed cost before selecting a supported range", field => {
  expect(() => validateKdfParams({ algorithm: "argon2id", version: 1, iterations: 2, memory_kib: 19456, parallelism: 1, [field]: -1 }))
    .toThrow(`argon2id kdf_params require ${field}`);
});

it.each(["fixed", "generated"] as const)("releases the %s wrap's browser BufferSource custody after a decryptable receipt", async kind => {
  const encrypt = crypto.subtle.encrypt.bind(crypto.subtle), observed: Array<{ aad: Bytes; nonce: Bytes }> = [];
  vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (algorithm, key, plaintext) => {
    const gcm = algorithm as AesGcmParams;
    observed.push({ aad: gcm.additionalData as Bytes, nonce: gcm.iv as Bytes });
    return encrypt(algorithm, key, plaintext);
  });
  const dataKey = bytes(32, 31), kek = bytes(32, 47), nonce = kind === "fixed" ? bytes(12, 59) : undefined;
  const wrapped = await wrapDataKey(dataKey, kek, "alice", params, nonce);
  expect(await unwrapDataKey(wrapped, kek, "alice", params)).toEqual(dataKey);
  expect(observed).toHaveLength(1);
  expect(observed[0]!.aad.every(value => value === 0)).toBe(true);
  if (nonce) expect(nonce).toEqual(bytes(12, 59));
  else expect(observed[0]!.nonce.every(value => value === 0)).toBe(true);
  expect(dataKey).toEqual(bytes(32, 31)); expect(kek).toEqual(bytes(32, 47));
});

it.each(["accepted", "wrong-account"] as const)("releases the browser authentication BufferSource after an %s envelope receipt", async outcome => {
  const dataKey = bytes(32, 31), kek = bytes(32, 47), wrapped = await wrapDataKey(dataKey, kek, "alice", params);
  const decrypt = crypto.subtle.decrypt.bind(crypto.subtle), observed: Bytes[] = [];
  vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (algorithm, key, ciphertext) => {
    observed.push((algorithm as AesGcmParams).additionalData as Bytes);
    return decrypt(algorithm, key, ciphertext);
  });
  const pending = unwrapDataKey(wrapped, kek, outcome === "accepted" ? "alice" : "other-account", params);
  if (outcome === "accepted") expect(await pending).toEqual(dataKey);
  else await expect(pending).rejects.toThrow("blob failed authentication");
  expect(observed).toHaveLength(1);
  expect(observed[0]!.every(value => value === 0)).toBe(true);
  expect(kek).toEqual(bytes(32, 47));
});
