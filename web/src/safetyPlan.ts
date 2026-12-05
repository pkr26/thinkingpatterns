/**
 * Patient-authored safety-plan fields stored only on this device.
 *
 * The plan is encrypted under the account data key and bound to its owner.
 * It survives locks and participates in local data-key migration. Unreadable
 * records throw so saved writing is retained for recovery. The plan is never
 * synced, exported, or shared; static crisis resources remain available while
 * it is locked.
 */
import { buildAad } from "./crypto/aad";
import { decrypt, encrypt, fromBase64, toBase64, zeroize, type Bytes } from "./crypto/core";
import { kv, StorageReadError, type WritePermit } from "./kvstore";
import { vault } from "./vault";

/** The six Stanley-Brown-inspired fields, in display order. All free
 *  text; all optional (an empty plan is "nothing written yet"). */
export interface SafetyPlan {
  warningSigns: string;
  coping: string;
  peoplePlaces: string;
  helpers: string;
  professionals: string;
  saferEnvironment: string;
}

/** Generous but bounded: a plan is a set of short lists in prose, not a
 *  second journal. */
export const FIELD_MAX = 4_000;

export const EMPTY_SAFETY_PLAN: SafetyPlan = {
  warningSigns: "",
  coping: "",
  peoplePlaces: "",
  helpers: "",
  professionals: "",
  saferEnvironment: "",
};

const key = (userId: string): string => `mindpattern.safetyPlan.${userId}`;

/** An all-empty plan is "nothing written yet" — nothing to seal, and a
 *  reason to clear a stale slot (the user erased the plan on purpose). */
export function safetyPlanIsEmpty(plan: SafetyPlan): boolean {
  return Object.values(plan).every((field) => field.trim() === "");
}

/** Full validation of anything read back from storage, the entryDraft
 *  discipline: a hostile or half-written record is null, never
 *  wrong-typed state reaching the editor. */
function parsePlan(raw: string | null): SafetyPlan | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const plan: Partial<SafetyPlan> = {};
    for (const field of Object.keys(EMPTY_SAFETY_PLAN) as (keyof SafetyPlan)[]) {
      const value = (parsed as Record<string, unknown>)[field];
      if (typeof value !== "string" || value.length > FIELD_MAX) return null;
      plan[field] = value;
    }
    return plan as SafetyPlan;
  } catch {
    return null;
  }
}

const planWrites = new Map<string, Promise<unknown>>();
function serializePlanWrite<T>(userId: string, operation: () => Promise<T>): Promise<T> {
  const run = (planWrites.get(userId) ?? Promise.resolve()).then(operation, operation);
  const tail = run.catch(() => undefined);
  planWrites.set(userId, tail);
  void tail.then(() => {
    if (planWrites.get(userId) === tail) planWrites.delete(userId);
  });
  return run;
}

/** Seal the plan under the data key. An all-empty plan clears the slot
 *  (the caller never wants a erased plan resurrected over a blank
 *  editor). Throws on a storage failure — the view surfaces it, the plan
 *  also stays on screen. */
export async function saveSafetyPlan(dataKey: Bytes, userId: string, plan: SafetyPlan): Promise<void> {
  const admittedPlan = parsePlan(JSON.stringify(plan));
  if (!admittedPlan) throw new Error(`Each safety-plan field must be text of at most ${FIELD_MAX} characters.`);
  const empty = safetyPlanIsEmpty(admittedPlan);
  const payload = new TextEncoder().encode(JSON.stringify(admittedPlan));
  const keyCopy = new Uint8Array(dataKey);
  try {
    const permitPromise = kv.captureWritePermit(userId,keyCopy);
    // Enqueue before awaiting the captured permit so later writes stay ordered.
    const queued = serializePlanWrite(userId, async () => {
      const permit = await permitPromise;
      if (empty) {
        await kv.removeItem(key(userId), permit);
        return;
      }
      const blob = await encrypt(keyCopy, payload, buildAad("safety-plan", userId));
      await kv.setItem(key(userId), toBase64(blob),permit);
    });
    void queued.catch(() => undefined);
    await permitPromise;
    await queued;
  } finally {
    zeroize(payload,keyCopy);
  }
}

/** Return null only for an absent record. Unreadable ciphertext is retained
 *  and raises StorageReadError so hydration cannot replace it as empty. */
export async function loadSafetyPlan(dataKey: Bytes, userId: string): Promise<SafetyPlan | null> {
  // Reopening the view may race the previous editor’s encrypted save on navigation.
  const pending = planWrites.get(userId);
  if (pending) await pending;
  const raw = await kv.getItem(key(userId));
  if (raw === null) return null;
  let plaintext: Bytes | null = null;
  try {
    plaintext = await decrypt(dataKey, fromBase64(raw), buildAad("safety-plan", userId));
    const plan = parsePlan(new TextDecoder().decode(plaintext));
    if (!plan) throw new Error("Stored safety-plan shape is invalid.");
    return plan;
  } catch (cause) {
    throw new StorageReadError("A saved safety plan could not be authenticated or restored. Retry with the correct account key before changing stored writing.", { cause });
  } finally {
    zeroize(plaintext);
  }
}

/** The plan's custody ended: erased field-by-field, or the account is
 *  gone (deletion's per-account sweep). */
export async function clearSafetyPlan(userId: string,permit?:WritePermit): Promise<void> {
  await serializePlanWrite(userId, () => kv.removeItem(key(userId),permit));
}

/** Re-encrypt the saved safety plan with the incoming data key during rotation. */
export async function rewrapSafetyPlan(oldKey: Bytes, newKey: Bytes, userId: string): Promise<void> {
  const plan = await loadSafetyPlan(oldKey, userId);
  if (plan === null) return;
  await saveSafetyPlan(newKey, userId, plan);
}

// live-plan custody
//
// The entry draft got a seal-on-lock/crash registry; the safety plan shipped without the
// equivalent: half-written Stanley-Brown text was destroyed by every idle/hidden-tab lock, bfcache
// restore, or render crash — clinically significant writing, lost in exactly the states the locks
// fire in. Same shape as entryDraft's registry: the view publishes a getter, App's lockDown seals
// it FIRST.

/** The live plan, or null when the mounted editor has no unsaved edits
 *  (a clean editor must never resurrect over itself). */
let planSource: (() => SafetyPlan | null | undefined) | null = null;

export function registerSafetyPlanSource(
  source: () => SafetyPlan | null | undefined,
): () => void {
  planSource = source;
  return () => {
    if (planSource === source) planSource = null;
  };
}

/** Seal the live plan for the lock/crash/navigation happening RIGHT NOW —
 *  the entryDraft.preserveActiveDraft idiom (key snapshotted
 *  synchronously; async seal on the private copy; best-effort). */
export function preserveSafetyPlan(): Promise<void> {
  const plan = planSource?.() ?? null;
  const owner = vault.ownerUserId();
  if (!plan || !owner || !vault.isUnlocked()) return Promise.resolve();
  const current = vault.get();
  const keyCopy = new Uint8Array(new ArrayBuffer(current.dataKey.length));
  keyCopy.set(current.dataKey);
  return (async () => {
    try {
      await saveSafetyPlan(keyCopy, owner, plan);
    } finally {
      zeroize(keyCopy);
    }
  })().catch(() => undefined);
}
