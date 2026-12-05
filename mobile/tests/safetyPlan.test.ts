/**
 * The local safety plan: encrypted round-trip under the data key, the hostile/oversized-record
 * discipline (a plan that cannot be validated fails closed as unreadable, never as a partial plan),
 * the locked/wrong-key fallback, deletion hygiene, and per-user slot isolation. Idiom:
 * tests/measures.test.tsx / the pendingMeasure discipline — REAL envelope crypto, the in-memory
 * AsyncStorage mock, no module mocks.
 */
import { createCipheriv, createDecipheriv } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { accountStorageKey } from "../src/accountStorage";
import { buildAad, encrypt } from "../src/crypto/envelope";
import {
  SAFETY_PLAN_FIELDS,
  clearSafetyPlan,
  emptySafetyPlan,
  loadSafetyPlan,
  loadSafetyPlanDraft,
  saveSafetyPlan,
  saveSafetyPlanDraft,
  SafetyPlanReadError,
  type SafetyPlan,
} from "../src/safetyPlan";
const storage = (await import("./helpers/storageMock")).default;

const USER = "user-1";
const OTHER_USER = "user-2";
const dataKey = Buffer.alloc(32, 7);
const otherKey = Buffer.alloc(32, 11);

const aPlan = (): SafetyPlan => ({
  warningSigns: "Sleep slipping, skipping meals, canceling plans",
  copingStrategies: "Cold water, a walk around the block, the breathing count",
  peoplePlaces: "The library; my sister's kitchen",
  askForHelp: "Ana — 555-0142",
  professionals: "Dr. Okafor (Tue/Thu), the 988 line",
  environmentSafer: "Meds stay at a friend's; no cords in my room",
});


// Independent storage oracle: neither production decrypt nor buildAad is used.
const expectedStoredPlanJson = "{\"warningSigns\":\"Sleep slipping, skipping meals, canceling plans\",\"copingStrategies\":\"Cold water, a walk around the block, the breathing count\",\"peoplePlaces\":\"The library; my sister's kitchen\",\"askForHelp\":\"Ana — 555-0142\",\"professionals\":\"Dr. Okafor (Tue/Thu), the 988 line\",\"environmentSafer\":\"Meds stay at a friend's; no cords in my room\"}";
const independentPlanAad = Buffer.from('["safety-plan","user-1"]', "utf8");

class StoredPlanCiphertextRejection extends Error {
  constructor() {
    super("Stored safety-plan bytes are not the authenticated account envelope");
    this.name = "StoredPlanCiphertextRejection";
  }
}

function openStoredPlanIndependently(raw: string, key = Buffer.alloc(32, 7), aad = independentPlanAad): string {
  const packed = Buffer.from(raw, "base64");
  if (packed.toString("base64") !== raw || packed.length < 28) throw new StoredPlanCiphertextRejection();
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, packed.subarray(0, 12));
    decipher.setAAD(aad);
    decipher.setAuthTag(packed.subarray(packed.length - 16));
    return Buffer.concat([decipher.update(packed.subarray(12, packed.length - 16)), decipher.final()]).toString("utf8");
  } catch (error) {
    // Node22's genuine GCM authentication rejection is the only native error
    // expected from deliberately invalid ciphertext. Provider faults stay setup.
    if (error instanceof Error && error.constructor === Error && error.name === "Error"
      && error.message === "Unsupported state or unable to authenticate data" && !("code" in error)) {
      throw new StoredPlanCiphertextRejection();
    }
    throw new Error("SetupError: independent safety-plan crypto oracle encountered an unexpected native error", { cause: error });
  }
}

/** Seed the slot directly, the way a hostile or half-written record would
 *  look: any blob "encrypted" under the given key and AAD. */
async function seedSlot(userId: string, key: Buffer, plaintext: string, aadUser = userId): Promise<void> {
  const blob = encrypt(key, Buffer.from(plaintext, "utf8"), buildAad("safety-plan", aadUser));
  await storage.setItem(`@mindpattern/safety_plan_${userId}`, blob.toString("base64"));
}

beforeEach(() => {
  storage.__reset();
});

describe("safetyPlan: encrypted round-trip", () => {
  it("keeps a temporarily unreadable unfinished draft guarded until native storage recovers", async () => {
    const draft = aPlan();
    await saveSafetyPlanDraft(dataKey, USER, draft);
    const slot = accountStorageKey.safetyPlanDraft(USER);
    const originalRead = storage.getItem.bind(storage);
    const original = await originalRead(slot);
    const read = vi.spyOn(storage, "getItem").mockImplementation(async key => {
      if (key === slot) throw new Error("The native storage provider refused the draft read");
      return originalRead(key);
    });
    try {
      const result = await loadSafetyPlanDraft(dataKey, USER).catch((error: unknown) => error);
      expect(result).toBeInstanceOf(SafetyPlanReadError);
      expect(await originalRead(slot)).toBe(original);
    } finally {
      read.mockRestore();
    }
    expect(await loadSafetyPlanDraft(dataKey, USER)).toEqual(draft);
  });

  it("saves and loads the plan under the account's data key", async () => {
    const saved = await saveSafetyPlan(dataKey, USER, aPlan()).then(() => true, (error: unknown) => error);
    expect(saved).toBe(true);
    const loaded = await loadSafetyPlan(dataKey, USER).catch((error: unknown) => error);
    expect(loaded).toEqual(aPlan());
  });

  it("an absent plan reads as null", async () => {
    expect(await loadSafetyPlan(dataKey, USER)).toBeNull();
  });

  it("keeps a truncated saved slot in its unreadable state", async () => {
    const slot = `@mindpattern/safety_plan_${USER}`;
    await storage.setItem(slot, "");

    await expect(loadSafetyPlan(dataKey, USER)).rejects.toThrow(SafetyPlanReadError);
    expect(await storage.getItem(slot)).toBe("");
  });

  it("the persisted slot is ciphertext — no field name or value ever hits storage", async () => {
    await saveSafetyPlan(dataKey, USER, aPlan());
    const raw = await storage.getItem(`@mindpattern/safety_plan_${USER}`);
    expect(raw).not.toBeNull();
    let opened: string | undefined;
    expect(() => { opened = openStoredPlanIndependently(raw!); }).not.toThrow();
    expect(opened).toBe(expectedStoredPlanJson);

    // A real authenticated envelope can begin with 988 by chance. Its nonce
    // is independently authored here; production random encryption is untouched.
    const nonce = Buffer.from("988AAAAAAAAAAAAA", "base64");
    const cipher = createCipheriv("aes-256-gcm", Buffer.alloc(32, 7), nonce);
    cipher.setAAD(Buffer.from('["safety-plan","user-1"]', "utf8"));
    const ciphertext = Buffer.concat([cipher.update(Buffer.from(expectedStoredPlanJson, "utf8")), cipher.final()]);
    const validPacked = Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]);
    const valid = validPacked.toString("base64");
    expect(nonce).toHaveLength(12);
    expect(valid.startsWith("988")).toBe(true);
    expect(openStoredPlanIndependently(valid)).toBe(expectedStoredPlanJson);

    const corruptedTag = Buffer.from(validPacked);
    corruptedTag[corruptedTag.length - 1] = corruptedTag[corruptedTag.length - 1]! ^ 1;
    expect(() => openStoredPlanIndependently(corruptedTag.toString("base64"))).toThrow(StoredPlanCiphertextRejection);
    expect(() => openStoredPlanIndependently(valid, Buffer.alloc(32, 7), Buffer.from('["safety-plan","user-2"]', "utf8"))).toThrow(StoredPlanCiphertextRejection);
    expect(() => openStoredPlanIndependently(valid, Buffer.alloc(32, 11))).toThrow(StoredPlanCiphertextRejection);
    expect(() => openStoredPlanIndependently(expectedStoredPlanJson)).toThrow(StoredPlanCiphertextRejection);
  });

  it("every field survives the round trip, in the fixed display order", async () => {
    const plan = aPlan();
    await saveSafetyPlan(dataKey, USER, plan);
    const loaded = await loadSafetyPlan(dataKey, USER);
    expect(Object.keys(loaded ?? {})).toEqual([...SAFETY_PLAN_FIELDS]);
    for (const field of SAFETY_PLAN_FIELDS) {
      expect(loaded![field]).toBe(plan[field]);
    }
  });

  it("the key is snapshotted at call time — zeroizing the caller's buffer afterwards cannot corrupt the saved plan", async () => {
    // The moodLog/pendingMeasure idiom: the vault may lock (zeroizing the
    // SHARED buffer) between the call and the serialized write; the save
    // must have taken its own copy.
    const volatileKey = Buffer.alloc(32, 7);
    await saveSafetyPlan(volatileKey, USER, aPlan());
    volatileKey.fill(0); // the vault.lock() shape
    expect(await loadSafetyPlan(dataKey, USER)).toEqual(aPlan());
  });
});

describe("safetyPlan: hostile and oversized records", () => {
  it("a legacy plan above the new write bound remains readable for repair", async () => {
    const hostile = JSON.stringify({ ...emptySafetyPlan(), copingStrategies: "x".repeat(4001) });
    await seedSlot(USER, dataKey, hostile);
    expect((await loadSafetyPlan(dataKey, USER))?.copingStrategies).toHaveLength(4001);
    await expect(saveSafetyPlan(dataKey, USER, { ...emptySafetyPlan(), copingStrategies: "x".repeat(4001) })).rejects.toThrow("4000");
    expect((await loadSafetyPlan(dataKey, USER))?.copingStrategies).toHaveLength(4001);
  });

  it("a field of exactly 4000 characters is accepted (the inclusive bound)", async () => {
    const maximal = JSON.stringify({ ...emptySafetyPlan(), copingStrategies: "x".repeat(4000) });
    await seedSlot(USER, dataKey, maximal);
    const loaded = await loadSafetyPlan(dataKey, USER);
    expect(loaded?.copingStrategies).toHaveLength(4000);
  });

  it("a non-object record, a wrong-typed field, a missing field, and garbage bytes fail closed", async () => {
    await seedSlot(USER, dataKey, JSON.stringify(["not", "an", "object"]));
    await expect(loadSafetyPlan(dataKey, USER)).rejects.toThrow(SafetyPlanReadError);

    await seedSlot(USER, dataKey, JSON.stringify({ ...emptySafetyPlan(), askForHelp: 42 }));
    await expect(loadSafetyPlan(dataKey, USER)).rejects.toThrow(SafetyPlanReadError);

    const missing = emptySafetyPlan();
    delete (missing as unknown as Record<string, unknown>).professionals;
    await seedSlot(USER, dataKey, JSON.stringify(missing));
    await expect(loadSafetyPlan(dataKey, USER)).rejects.toThrow(SafetyPlanReadError);

    await seedSlot(USER, dataKey, "not json at all {{");
    await expect(loadSafetyPlan(dataKey, USER)).rejects.toThrow(SafetyPlanReadError);
  });

  it("extra unknown fields are ignored, never trusted into the plan", async () => {
    await seedSlot(USER, dataKey, JSON.stringify({ ...aPlan(), crisisAdvice: "take these pills" }));
    const loaded = await loadSafetyPlan(dataKey, USER);
    expect(loaded).toEqual(aPlan());
    expect(loaded && "crisisAdvice" in loaded).toBe(false);
  });
});

describe("safetyPlan: locked / wrong-key fallback", () => {
  it("a DIFFERENT key (account switch / rotation) fails closed", async () => {
    await saveSafetyPlan(dataKey, USER, aPlan());
    const unreadable = loadSafetyPlan(otherKey, USER);
    await expect(unreadable).rejects.toThrow(SafetyPlanReadError);
    await expect(unreadable).rejects.toHaveProperty("name", "SafetyPlanReadError");
    await expect(unreadable).rejects.toHaveProperty("message", expect.stringMatching(/\S/));
  });

  it("a blob bound to a DIFFERENT user (cross-account AAD) fails closed", async () => {
    await seedSlot(USER, dataKey, JSON.stringify(aPlan()), OTHER_USER);
    await expect(loadSafetyPlan(dataKey, USER)).rejects.toThrow(SafetyPlanReadError);
  });

  it("a tampered blob fails closed (GCM authentication fails)", async () => {
    await saveSafetyPlan(dataKey, USER, aPlan());
    const slotKey = `@mindpattern/safety_plan_${USER}`;
    const raw = Buffer.from((await storage.getItem(slotKey))!, "base64");
    raw[5] = raw[5]! ^ 0xff; // flip one ciphertext byte
    await storage.setItem(slotKey, raw.toString("base64"));
    await expect(loadSafetyPlan(dataKey, USER)).rejects.toThrow(SafetyPlanReadError);
  });

  it("a zeroized (locked-vault) key buffer fails closed", async () => {
    await saveSafetyPlan(dataKey, USER, aPlan());
    const lockedKey = Buffer.alloc(32); // all zeros — the vault.lock() aftermath
    await expect(loadSafetyPlan(lockedKey, USER)).rejects.toThrow(SafetyPlanReadError);
  });

  it("the empty plan shape is fully blanked", () => {
    expect(emptySafetyPlan()).toEqual({
      warningSigns: "",
      copingStrategies: "",
      peoplePlaces: "",
      askForHelp: "",
      professionals: "",
      environmentSafer: "",
    });
  });
});

describe("safetyPlan: deletion hygiene and per-user isolation", () => {
  it("clearSafetyPlan wipes the slot — the plan does not outlive its account", async () => {
    await saveSafetyPlan(dataKey, USER, aPlan());
    expect(await loadSafetyPlan(dataKey, USER)).toEqual(aPlan());
    await clearSafetyPlan(USER);
    expect(await storage.getItem(`@mindpattern/safety_plan_${USER}`)).toBeNull();
    expect(await loadSafetyPlan(dataKey, USER)).toBeNull();
  });

  it("plans live in per-user slots: another account's plan is untouched by this one", async () => {
    await saveSafetyPlan(dataKey, USER, aPlan());
    const otherPlan = { ...aPlan(), askForHelp: "Miguel — 555-0199" };
    await saveSafetyPlan(otherKey, OTHER_USER, otherPlan);

    expect(await loadSafetyPlan(dataKey, USER)).toEqual(aPlan());
    expect(await loadSafetyPlan(otherKey, OTHER_USER)).toEqual(otherPlan);

    await clearSafetyPlan(USER);
    expect(await loadSafetyPlan(dataKey, USER)).toBeNull();
    expect(await loadSafetyPlan(otherKey, OTHER_USER)).toEqual(otherPlan);
    expect(await storage.getItem(`@mindpattern/safety_plan_${OTHER_USER}`)).not.toBeNull();
  });
});
