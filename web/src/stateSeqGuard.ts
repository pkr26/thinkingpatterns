/**
 * Bind the greatest authenticated analysis generation to its account. Valid ciphertext can still be
 * stale.
 */
import { kv } from "./kvstore";
import { withLock } from "./platform";

const STORAGE_PREFIX = "mindpattern.stateSeq.";

export const FRESHNESS_ERROR = "your pattern data failed its freshness check";

/** Process-lifetime mirror of the persisted high-water marks. */
const memoryMirror = new Map<string, number>();

function storageKey(userId: string): string {
  return `${STORAGE_PREFIX}${userId}`;
}

async function readStoredGeneration(userId: string): Promise<number> {
  const raw = await kv.getItem(storageKey(userId));
  const parsed = raw === null ? NaN : Number(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

async function pinGeneration(userId: string, generation: number): Promise<number> {
  return withLock(`mindpattern-stateSeq.${userId}`, async () => {
    const stored = await readStoredGeneration(userId);
    const highWater = Math.max(generation, memoryMirror.get(userId) ?? 0, stored);
    memoryMirror.set(userId, highWater);
    if (stored < highWater) await kv.setItem(storageKey(userId), String(highWater));
    return highWater;
  });
}

async function loadHighWater(userId: string): Promise<number> {
  let stored = 0;
  let storageReadable = true;
  try {
    stored = await readStoredGeneration(userId);
  } catch {
    // Device storage unavailable: the in-memory mirror is the fallback
    // authority; 0 means "no mark this session".
    storageReadable = false;
  }
  const highWater = Math.max(memoryMirror.get(userId) ?? 0, stored);
  if (highWater > 0) {
    memoryMirror.set(userId, highWater);
    // Repair a stale durable mark under the same lock used to advance it across tabs.
    if (storageReadable && stored < highWater) {
      return pinGeneration(userId, highWater);
    }
  }
  return highWater;
}

export async function checkAnalysisGeneration(
  userId: string,
  payloadSeq: number | undefined,
  echoedSeq: number | undefined,
): Promise<void> {
  const highWater = Math.max(await loadHighWater(userId), memoryMirror.get(userId) ?? 0);
  if (!Number.isFinite(payloadSeq) || !Number.isFinite(echoedSeq)) {
    // Fail closed once ANY mark exists: a server that previously served numbered generations cannot
    // legitimately go back to unnumbered ones. No mark yet — old server, baseline account, fresh
    // install — still passes: there is nothing to compare against.
    if (highWater > 0) {
      throw new Error(FRESHNESS_ERROR);
    }
    return;
  }
  const payload = payloadSeq as number;
  const echoed = echoedSeq as number;
  if (payload !== echoed) {
    throw new Error(FRESHNESS_ERROR);
  }
  if (payload < highWater) {
    throw new Error(FRESHNESS_ERROR);
  }
  if (payload > highWater) {
    memoryMirror.set(userId, payload);
    await pinGeneration(userId, payload);
  }
}

/** Test/rotation helper: forget the pinned high-water mark for a user. */
export async function forgetAnalysisGeneration(userId: string): Promise<void> {
  memoryMirror.delete(userId);
  await kv.removeItem(storageKey(userId));
}
