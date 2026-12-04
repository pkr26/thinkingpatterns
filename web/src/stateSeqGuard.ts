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

async function loadHighWater(userId: string): Promise<number> {
  const mirrored = memoryMirror.get(userId);
  let stored = 0;
  let storageReadable = true;
  try {
    const raw = await kv.getItem(storageKey(userId));
    const parsed = raw == null ? NaN : Number(raw);
    if (Number.isFinite(parsed)) {
      stored = parsed;
    }
  } catch {
    // Device storage unavailable: the in-memory mirror is the fallback
    // authority; 0 means "no mark this session".
    storageReadable = false;
  }
  const highWater = Math.max(mirrored ?? 0, stored);
  if (highWater > 0) {
    memoryMirror.set(userId, highWater);
    // Self-heal: a persisted mark that reads BELOW the session's mirror was tampered with or
    // restored from a stale backup — rewrite it so the defense survives the next process start too.
    if (storageReadable && stored < highWater) {
      await kv.setItem(storageKey(userId), String(highWater));
    }
  }
  return highWater;
}

export async function checkAnalysisGeneration(
  userId: string,
  payloadSeq: number | undefined,
  echoedSeq: number | undefined,
): Promise<void> {
  const highWater = await loadHighWater(userId);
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
    // The durable mark must be monotonic ACROSS TABS too: a plain setItem let tab B write an older
    // value over a newer one tab A had just persisted. The Web Lock serializes the
    // read-compare-write, and the compare refuses to move the mark backwards — a sibling that raced
    // ahead wins.
    await withLock(`mindpattern-stateSeq.${userId}`, async () => {
      const raw = await kv.getItem(storageKey(userId));
      const stored = raw == null ? NaN : Number(raw);
      if (!Number.isFinite(stored) || stored < payload) {
        await kv.setItem(storageKey(userId), String(payload));
      }
    });
  }
}

/** Test/rotation helper: forget the pinned high-water mark for a user. */
export async function forgetAnalysisGeneration(userId: string): Promise<void> {
  memoryMirror.delete(userId);
  await kv.removeItem(storageKey(userId));
}
