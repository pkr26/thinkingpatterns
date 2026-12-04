/**
 * Question/pattern feedback queue — ported from mobile's
 * questionFeedback.ts onto the kvstore seam + async WebCrypto. Taps
 * ("this resonated / not me") and pattern mutes are encrypted under the
 * DATA key locally (AAD "feedback-local", bound to the user) and ride the
 * NEXT recompute as one opaque blob (AAD "feedback", bound to the user and
 * the seal DATE — C-5: a blob captured by a hostile server cannot be
 * replayed across recomputes). The shipped shape partitions taps from
 * mutes: {"feedback": [...], "muted": [pids], "unmuted": [pids]}.
 */
import { buildAad } from "./crypto/aad";
import { decrypt, encrypt, fromBase64, toBase64, zeroize, type Bytes } from "./crypto/core";
import { kv,type WritePermit } from "./kvstore";
import { randomBytes, withLock } from "./platform";

const key = (userId: string): string => `mindpattern.feedback.${userId}`;
const MAX_PENDING = 64;

export interface FeedbackTap {
  pid: string;
  resonated: boolean;
}

export interface MuteEvent {
  pid: string;
  mute: boolean;
}

export type FeedbackEvent = FeedbackTap | MuteEvent;
type PendingEvent = FeedbackEvent & { event_id?: string };
export interface FeedbackReceipt { events: ReadonlyArray<PendingEvent>; }

function isTap(event: FeedbackEvent): event is FeedbackTap {
  return typeof (event as FeedbackTap).resonated === "boolean";
}

/** Serializes read-modify-write cycles (audit M-35): two taps landing in
 *  the same frame must not read the same pending list and silently drop
 *  each other. */
let feedbackMutex: Promise<unknown> = Promise.resolve();
function serialized<T>(userId: string, operation: () => Promise<T>): Promise<T> {
  return withLock(`mindpattern-feedback-${userId}`, () => {
    const run = feedbackMutex.then(operation, operation);
    feedbackMutex = run.catch(() => {});
    return run;
  });
}

async function readPending(dataKey: Bytes, userId: string): Promise<PendingEvent[]> {
  const raw = await kv.getItem(key(userId));
  if (!raw) return [];
  let plaintext: Bytes | null = null;
  try {
    plaintext = await decrypt(dataKey, fromBase64(raw), buildAad("feedback-local", userId));
    const parsed = JSON.parse(new TextDecoder().decode(plaintext)) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (e): e is FeedbackEvent =>
        typeof e === "object" && e !== null && typeof (e as FeedbackEvent).pid === "string"
        && (typeof (e as FeedbackTap).resonated === "boolean" || typeof (e as MuteEvent).mute === "boolean"),
    );
  } catch {
    return []; // wrong key / corruption: disposable
  } finally {
    zeroize(plaintext);
  }
}

/** Local mute decisions that still await the next explicit recompute. */
export async function readPendingPatternMutes(dataKey: Bytes, userId: string): Promise<Map<string, boolean>> {
  const keyCopy = new Uint8Array(dataKey);
  try {
    const mutes = new Map<string, boolean>();
    for (const event of await readPending(keyCopy, userId)) {
      if (!isTap(event)) mutes.set(event.pid, event.mute);
    }
    return mutes;
  } finally {
    zeroize(keyCopy);
  }
}

/** Record one tap (fire-and-forget friendly). */
export async function recordFeedbackTap(dataKey: Bytes, userId: string, pid: string, resonated: boolean): Promise<void> {
  await appendEvent(dataKey, userId, { pid, resonated });
}

/** Queue a pattern mute (or unmute) for the next recompute. */
export async function recordPatternMute(dataKey: Bytes, userId: string, pid: string, mute: boolean): Promise<void> {
  await appendEvent(dataKey, userId, { pid, mute });
}

async function appendEvent(dataKey: Bytes, userId: string, event: FeedbackEvent): Promise<void> {
  const keyCopy = new Uint8Array(new ArrayBuffer(dataKey.length));
  keyCopy.set(dataKey);
  try {
    const permit=await kv.captureWritePermit(userId,keyCopy);
    await serialized(userId, async () => {
      const pending = await readPending(keyCopy, userId);
      pending.push({ ...event, event_id: toBase64(randomBytes(16)) });
      let payload: Uint8Array<ArrayBuffer> | null = new TextEncoder().encode(JSON.stringify(pending.slice(-MAX_PENDING)));
      try {
        const blob = await encrypt(keyCopy, payload, buildAad("feedback-local", userId));
        await kv.setItem(key(userId), toBase64(blob),permit);
      } finally {
        zeroize(payload);
        payload = null;
      }
    });
  } finally {
    zeroize(keyCopy);
  }
}

/** The opaque blob for the recompute body, or null when nothing is pending.
 *  Last write wins per pid for mutes; taps accumulate. */
export async function buildFeedbackBlob(dataKey: Bytes, userId: string, prepared?: (receipt: FeedbackReceipt) => void): Promise<string | null> {
  const keyCopy = new Uint8Array(new ArrayBuffer(dataKey.length));
  keyCopy.set(dataKey);
  try {
    const pending = await readPending(keyCopy, userId);
    if (pending.length === 0) return null;
    const taps = pending.filter(isTap).map(({ pid, resonated }) => ({ pid, resonated }));
    const mutes = new Map<string, boolean>();
    for (const event of pending) {
      if (!isTap(event)) mutes.set(event.pid, event.mute);
    }
    const payload = new TextEncoder().encode(
      JSON.stringify({
        feedback: taps,
        muted: [...mutes.entries()].filter(([, m]) => m).map(([pid]) => pid),
        unmuted: [...mutes.entries()].filter(([, m]) => !m).map(([pid]) => pid),
      }),
    );
    try {
      // C-5: the AAD carries the seal DATE (UTC); the server accepts today
      // or yesterday to tolerate clock straddles across UTC midnight.
      const blob = await encrypt(keyCopy, payload, buildAad("feedback", userId, new Date().toISOString().slice(0, 10)));
      prepared?.({ events: pending.map(event => ({ ...event })) });
      return toBase64(blob);
    } finally {
      zeroize(payload);
    }
  } finally {
    zeroize(keyCopy);
  }
}

/** Acknowledge only the submitted snapshot; later taps remain for the next refresh.
 * New event ids distinguish identical taps even after the bounded queue evicts
 * older entries. Counted matching retains compatibility with legacy receipts. */
export async function clearFeedback(userId: string,permit?:WritePermit, acknowledged?: {dataKey: Bytes; receipt: FeedbackReceipt}): Promise<void> {
  if (!acknowledged) { await serialized(userId, () => kv.removeItem(key(userId),permit)); return; }
  const keyCopy = new Uint8Array(acknowledged.dataKey);
  try {
    await serialized(userId, async () => {
      const pending = await readPending(keyCopy,userId);
      const consumed = [...acknowledged.receipt.events];
      const retained = pending.filter(event => {
        const index = consumed.findIndex(sent => typeof event.event_id === "string"
          ? event.event_id === sent.event_id
          : typeof sent.event_id !== "string" && event.pid === sent.pid && isTap(event) === isTap(sent)
            && (isTap(event) ? event.resonated === (sent as FeedbackTap).resonated : event.mute === (sent as MuteEvent).mute));
        if (index < 0) return true;
        consumed.splice(index,1);
        return false;
      });
      if (retained.length === 0) { await kv.removeItem(key(userId),permit); return; }
      const payload = new TextEncoder().encode(JSON.stringify(retained));
      try {
        const blob = await encrypt(keyCopy,payload,buildAad("feedback-local",userId));
        await kv.setItem(key(userId),toBase64(blob),permit);
      } finally { zeroize(payload); }
    });
  } finally { zeroize(keyCopy); }
}
