/**
 * Reconcile analysis on login, focus, and restored connectivity under a Web Lock.
 *
 * Insights pass the analysis-generation guard before rendering. A decryption
 * failure with a still-current session reports credential rotation; a racing
 * lock reports a locked session. Entry history performs its own revision-bound
 * fetch and is not downloaded by reconciliation.
 */
import { ApiError, api, hasSession, sessionAbortSignal, sessionUserId, type InsightsResponse } from "./api/client";
import { displayError } from "./errors";
import { t } from "./strings";
import { decryptInsights, type InsightsPayload } from "./crypto/patient";
import { checkAnalysisGeneration, FRESHNESS_ERROR } from "./stateSeqGuard";
import { withLock } from "./platform";
import { vault } from "./vault";

export type ReconcileOutcome =
  | { kind: "ok"; phase: string; stateSeq: number | null; summary: InsightsResponse; payload: InsightsPayload | null }
  | { kind: "offline" }
  | { kind: "locked" }
  | { kind: "credentialRotated" }
  | { kind: "freshness" }
  | { kind: "error"; message: string };

/** Pull the account's analysis state and verify its generation. Called at
 *  the honest moments; every insight render routes through here so the
 *  state_seq guard is not a screen-by-screen convention. */
export async function reconcileInsights(): Promise<ReconcileOutcome> {
  if (!hasSession()) return { kind: "locked" };
  const owner = sessionUserId();
  // isUnlocked BEFORE get(): the getter throws on a locked vault, and this
  // path must report "locked", not crash.
  if (!owner || !vault.isUnlocked() || vault.ownerUserId() !== owner) return { kind: "locked" };
  const keys = vault.get();
  const signal = sessionAbortSignal();
  const current = (): boolean => !!signal && !signal.aborted && sessionUserId() === owner && vault.isUnlocked() && vault.ownerUserId() === owner && vault.get().dataKey === keys.dataKey;
  let summary;
  try {
    summary = await api.insights();
  } catch (err) {
    if (!current()) return { kind: "locked" };
    if (err instanceof ApiError && err.status === 0) return { kind: "offline" };
    // 401/410 funnels fire the client's session-expiry latch (App handles
    // the lockdown); here they only end this reconciliation.
    if (err instanceof ApiError && (err.status === 401 || err.status === 410)) return { kind: "locked" };
    return { kind: "error", message: displayError(err, t("errors.generic")) };
  }
  if (!current()) return { kind: "locked" };
  if (!summary || (summary.blob !== null && (typeof summary.blob !== "string" || !summary.blob))) {
    return { kind: "error", message: t("insights.summaryFailedWeb") };
  }
  if (summary.blob === null) {
    // There is no stored analysis generation to verify.
    return { kind: "ok", phase: summary.phase, stateSeq: null, summary, payload: null };
  }
  let payload: InsightsPayload;
  try {
    // The data key was fetched BEFORE the insights round trip, and vault.get()'s buffers are SHARED
    // — a lock landing during that await zeroizes them, and the decrypt below then fails for a
    // reason that is NOT "the key changed elsewhere". Re-check the lock first so a post-lock
    // failure maps to the locked funnel.
    if (!current()) return { kind: "locked" };
    payload = await decryptInsights(keys.dataKey, owner, summary.blob);
  } catch {
    // A lock during the decrypt itself is the same story: the shared key
    // died mid-flight — locked, never a false credential-rotation funnel.
    if (!current()) return { kind: "locked" };
    // The session is alive but the data key cannot open the blob: the password was rotated on
    // ANOTHER device and the corpus was rekeyed. Fail closed with the actionable funnel — never
    // loop.
    return { kind: "credentialRotated" };
  }
  if (!current()) return { kind: "locked" };
  try {
    await checkAnalysisGeneration(owner, payload.state_seq, summary.state_seq);
  } catch (err) {
    if (!current()) return { kind: "locked" };
    if (err instanceof Error && err.message === FRESHNESS_ERROR) return { kind: "freshness" };
    throw err;
  }
  if (!current()) return { kind: "locked" };
  return { kind: "ok", phase: summary.phase, stateSeq: payload.state_seq ?? null, summary, payload };
}

/**
 * The full honest-moment pull: the analysis state under a Web Lock, serialized across tabs. Screens
 * subscribe to the outcome; nothing here merges.
 *
 * This deliberately does NOT walk the entries anymore: the walk re-downloaded the account's entire
 * ciphertext on every focus event and discarded it — the History view performs its own
 * revision-pinned walk whenever it is shown, which is the only consumer of that data, so
 * reconcile() stays one cheap insights round trip.
 */
export async function reconcile(): Promise<ReconcileOutcome> {
  return withLock("mindpattern-reconcile", () => reconcileInsights());
}
