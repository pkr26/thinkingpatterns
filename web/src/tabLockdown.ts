/**
 * Broadcast lock events to the account’s other tabs and leave queued ciphertext available for its
 * owner.
 */
const CHANNEL_NAME = "mindpattern-session-lockdown";
// BroadcastChannel excludes the sending CHANNEL OBJECT, not its whole page.
// A separate subscriber channel in this page would otherwise lock our own
// credential change before it can commit.
const PAGE_SOURCE_ID = globalThis.crypto.randomUUID();

export type TabLockdownReason = "rotation";

interface LikeChannel {
  postMessage(message: unknown): void;
  close(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

type ChannelCtor = new (name: string) => LikeChannel;

function channelCtor(): ChannelCtor | null {
  const candidate = (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;
  return typeof candidate === "function" ? (candidate as ChannelCtor) : null;
}

/** Tell every OTHER live tab of this origin to lock down NOW. Fire and
 *  forget: a tab that misses the message keeps the drain's protection. */
export function broadcastTabLockdown(reason: TabLockdownReason): void {
  const Ctor = channelCtor();
  if (Ctor === null) return;
  try {
    const channel = new Ctor(CHANNEL_NAME);
    channel.postMessage({ reason, source_id: PAGE_SOURCE_ID });
    channel.close();
  } catch {
    // Broadcasting must never break the caller's own rotation.
  }
}

/** Subscribe this tab to other tabs' lockdown broadcasts; returns the
 *  unsubscribe (the App's effect cleanup). */
export function subscribeTabLockdown(handler: (reason: TabLockdownReason) => void): () => void {
  const Ctor = channelCtor();
  if (Ctor === null) return () => undefined;
  const channel = new Ctor(CHANNEL_NAME);
  channel.onmessage = (event) => {
    if ((event.data as { source_id?: unknown } | null)?.source_id === PAGE_SOURCE_ID) return;
    const reason = (event.data as { reason?: unknown } | null)?.reason;
    if (reason === "rotation") handler("rotation");
  };
  return () => {
    channel.onmessage = null;
    channel.close();
  };
}
