/**
 * Read-only patient patterns, supporting entries, and measures. Clinicians manage their own
 * encrypted notes separately.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ApiError,
  api,
  THERAPIST_ENTRY_PAGE_SIZE,
  type Note,
  type Patient,
  type PortalEntry,
  type PortalMeasure,
} from "../api";
import {
  decryptEntry,
  decryptInsights,
  decryptNoteAny,
  encryptNote,
  decryptAudio,
  decryptMeasure,
  type MeasureReading,
  type MoodSummary,
  unwrapPatientDataKey,
  type PatternPayload,
} from "../crypto";
import { Button, Card, Disclosure, ErrorBanner, Note as NoteText, SectionJump, theme } from "../ui";
import { usePortalDrafts } from "../noteDrafts";
import { printPage, randomBytes, visitAnchorStore } from "../platform";
import { displayError } from "../errors";

interface AccountStats {
  avg_sentiment?: number | null;
  mood_summary?: MoodSummary;
  total_entries?: number;
  active_days?: number;
  first_date?: string;
  last_date?: string;
}

function averageReading(stats: AccountStats): string {
  const summary = stats.mood_summary;
  const average = typeof stats.avg_sentiment === "number"
    ? `average reading ${stats.avg_sentiment.toFixed(2)}` : "average reading unavailable";
  if (!summary) return `${average} · source and coverage unavailable for this older analysis`;
  if (summary.observations === 0) return `${average} · no eligible mood observations; ${summary.excluded_entries} entries excluded`;
  return `${average} · ${summary.observations} observations (${summary.explicit_mood} explicit mood ratings, ${summary.text_estimates} text estimates); ${summary.excluded_entries} entries excluded`;
}

export interface PortalSession {
  username: string;
  userId: string;
  /** Legacy password-derived key retained for old note decryption. */
  noteKey: Uint8Array<ArrayBuffer>;
  /** Active notes key: identity-derived for older accounts, or the active
   * key from independent notes custody when a keyring is installed. */
  noteKeyV2: Uint8Array<ArrayBuffer>;
  historicalNoteKeys?: Uint8Array<ArrayBuffer>[];
  custodyVersion?: number;
  privateKey: CryptoKey;
  publicKeyB64: string;
}

interface OpenNote extends Note {
  text: string;
  unreadable?: boolean;
}

interface EntryRow {
  id: string;
  entry_date: string;
  text: string;
  sentiment: number | null | undefined;
  english_text?: string | null;
  transcript_lang?: string;
  client_entry_id?: string;
  audio?: { attachment_id: string; expires_at: string } | null;
  /** Bind playback state to the patient whose entry owns the recording. */
  patientUserId?: string;
}

const dayOf = (iso: string): string => iso.slice(0, 10);

/** Version is authoritative: create timestamps can differ by microseconds.
 * Only legacy rows without a version use their timestamps as evidence. */
function noteWasEdited(note: Note): boolean {
  if (note.version !== undefined) return Number.isSafeInteger(note.version) && note.version > 1;
  return note.updated_at > note.created_at;
}

/** Report playback failures in the row after releasing the recording. */
function describePlaybackFailure(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === "consent_voice_share_required") return "the patient has not shared voice recordings with you";
    if (err.code === "audio_expired") return "this recording expired and was deleted";
    if (err.code === "audio_storage_unconfigured" || err.code === "audio_storage_failed") {
      return "recording storage is unavailable on this server";
    }
    if (err.status === 404) return "this recording is no longer available";
  }
  if (err instanceof Error && err.name === "TamperError") {
    return "this recording failed its integrity check and was not played";
  }
  return "playback failed — try again";
}

/** Round up partial retention days and stop at zero. */
function recordingDaysLeft(expiresAt: string): number {
  const ms = Date.parse(expiresAt) - Date.now();
  if (!Number.isFinite(ms)) return 0;
  return Math.max(0, Math.ceil(ms / 86_400_000));
}

/**
 * Fetch the recording under the active consent, decrypt it for playback, and release its object URL
 * when the row closes.
 */
function useVoicePlayback(unwrapKey: () => Promise<Uint8Array<ArrayBuffer> | null>) {
  const [playingId, setPlayingId] = useState<string | null>(null);
  const urlRef = useRef<string | null>(null);
  const playbackGeneration = useRef(0);
  const [url, setUrl] = useState<string | null>(null);
  const [failedId, setFailedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const release = useCallback((): void => {
    playbackGeneration.current += 1;
    if (urlRef.current !== null) {
      URL.revokeObjectURL(urlRef.current);
      urlRef.current = null;
    }
    setUrl(null);
    setPlayingId(null);
  }, []);

  const fail = useCallback(
    (attachmentId: string, message: string): void => {
      release();
      setFailedId(attachmentId);
      setError(message);
    },
    [release],
  );

  const toggle = useCallback(
    async (entry: EntryRow): Promise<void> => {
      if (!entry.audio || !entry.client_entry_id || !entry.patientUserId) return;
      release();
      if (playingId === entry.audio.attachment_id) return;
      const operation = playbackGeneration.current;
      setFailedId(null);
      setError(null);
      const dataKey = await unwrapKey();
      if (operation !== playbackGeneration.current) { dataKey?.fill(0); return; }
      if (!dataKey) {
        fail(entry.audio.attachment_id, "could not unlock this patient's data key — sign out and back in, then retry");
        return;
      }
      try {
        const patientId = entry.patientUserId;
        if (!patientId) return;
        const fetched = await api.patientAudio(patientId, entry.audio.attachment_id);
        if (operation !== playbackGeneration.current) { dataKey.fill(0); return; }
        const plain = await decryptAudio(dataKey, patientId, entry.client_entry_id!, fetched.blob);
        dataKey.fill(0);
        if (operation !== playbackGeneration.current) { plain.fill(0); return; }
        let objectUrl: string;
        try { objectUrl = URL.createObjectURL(new Blob([plain], { type: fetched.mime_type })); }
        finally { plain.fill(0); }
        urlRef.current = objectUrl;
        setUrl(objectUrl);
        setPlayingId(entry.audio.attachment_id);
      } catch (err) {
        dataKey.fill(0);
        if (operation === playbackGeneration.current) fail(entry.audio.attachment_id, describePlaybackFailure(err));
      }
    },
    [fail, playingId, release, unwrapKey],
  );

  const finish = (source: string, failedAttachment?: string): void => {
    if (urlRef.current !== source) return;
    if (failedAttachment) fail(failedAttachment, "playback failed — try again");
    else release();
  };

  return { playingId, url, failedId, error, toggle, release, finish };
}
// The server also caps each page at 2 MiB of raw ciphertext.  Keep the
// client-side aggregate finite: an evidence card describes at most 60 dates,
// and 200 entries is already substantially more than a clinician can review
// in one drill-down without turning the browser into an unbounded cache.
const ENTRY_PAGE_SIZE = THERAPIST_ENTRY_PAGE_SIZE;
const MAX_ENTRY_PAGES = 8;
const MAX_EVIDENCE_ENTRIES = ENTRY_PAGE_SIZE * MAX_ENTRY_PAGES;
const MAX_NOTE_PAGES = 20;
const MAX_NOTES_PER_LOAD = 1_000;
// Traverse measures in server order before selecting each instrument’s display window.
const MAX_MEASURE_PAGES = 20;
const SHARING_CHECK_INTERVAL_MS = 30_000;
/** Rendering window per instrument: the trend row shows the newest 60
 *  readings and says so when older ones exist — an honest display slice,
 *  never a silent data truncation (everything fetched is decrypted and
 *  counted). */
const MEASURE_TREND_WINDOW = 60;
// A revision mismatch means the server refused to combine pages from two
// collection snapshots. Restart once from offset zero; retrying forever lets
// a busy or hostile server turn a read-only chart into an unbounded request
// loop.

const lastVisitKey = (therapistId: string, userId: string): string =>
  `mindpattern.lastVisit.${therapistId}.${userId}`;

/** Use the clinician’s local calendar for review dates and the printed summary. */
export function localDateISO(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

const NOTE_TEMPLATES: readonly string[] = [
  "Session focus:\n- \n- \n",
  "Observed together:\n- \n",
  "Homework / between-session plan:\n- \n",
  "Questions for next visit:\n- \n",
];

function describePattern(pattern: PatternPayload): string {
  const d = pattern.detail;
  // Crisis-adjacent wording is never quoted back (the same contract the
  // patient's app renders); the drill-down still shows the full entries.
  if (d.sensitive) {
    return "A difficult thought has been returning in the patient's writing — the entries below show it in the patient's own words.";
  }
  switch (pattern.kind) {
    case "temporal":
      return `'${pattern.label}' concentrates on ${d.day ?? "certain days"} (${d.day_count ?? "?"} of ${pattern.occurrences} mentions).`;
    case "mood_correlation":
      // Preserve an unknown direction when the backend cannot resolve it.
      return `Entries read ${String(d.direction ?? "?")} on days '${pattern.label}' appears (mood delta ${String(d.mood_delta ?? "?")}).`;
    case "link":
      return `About ${String(d.lag_days ?? 1)} day(s) after '${pattern.label}' comes up, entries read ${String(d.direction ?? "?")}.`;
    case "mood_shift":
      return `Entries have read ${String(d.direction ?? "?")} than the patient's own baseline lately.`;
    case "inertia":
      return "Mood has been carrying over day to day more than usual for this patient.";
    case "instability":
      return "Daily mood has swung more widely than usual for this patient.";
    case "rumination":
    case "recurring_phrase":
      return `The phrase '${pattern.label}' has returned ${pattern.occurrences} times.`;
    case "topic":
      return pattern.detail.trend === "rising" ? `'${pattern.label}' has been taking up more space in the writing.` : `'${pattern.label}' is a steady presence in the writing.`;
    case "avoidance":
      return `The day after '${pattern.label}' comes up, the patient tends not to write (${String(pattern.detail.silences ?? "?")} of ${String(pattern.detail.observed ?? "?")} observable such days).`;
    case "cadence":
      return "The patient's writing rhythm has been less regular than their earlier norm.";
    default:
      return `'${pattern.label}' — ${pattern.occurrences} mentions.`;
  }
}

/** Sort sensitive observations and downward changes first for review. */
function sortForReview(patterns: PatternPayload[]): PatternPayload[] {
  const rank = (p: PatternPayload): number => {
    if (p.detail.sensitive) return 0;
    if (p.kind === "mood_shift" && p.detail.direction !== "higher") return 1;
    if (p.kind === "rumination" || p.kind === "avoidance") return 2;
    return 3;
  };
  return [...patterns].sort((a, b) =>
    rank(a) - rank(b) || (b.detail.strength ?? 0) - (a.detail.strength ?? 0),
  );
}

/** Plot only the sentiment values available in the decrypted entries. */
function MoodSparkline(props: { points: { date: string; sentiment: number }[] }): React.JSX.Element | null {
  const pts = props.points;
  if (pts.length < 2) return null;
  const w = 320;
  const h = 48;
  const step = w / (pts.length - 1);
  const y = (v: number): number => h / 2 - (v * (h / 2 - 3));
  const path = pts.map((p, i) => `${i === 0 ? "M" : "L"}${(i * step).toFixed(1)},${y(p.sentiment).toFixed(1)}`).join(" ");
  const avg = pts.reduce((sum, p) => sum + p.sentiment, 0) / pts.length;
  return (
    <>
    <svg
      viewBox={`0 0 ${w} ${h}`}
      className="sparkline"
      role="img"
      aria-label={`Mood over the ${pts.length} mood-tagged evidence entries (average ${(avg).toFixed(2)})`}
    >
      <line x1={0} y1={h / 2} x2={w} y2={h / 2} stroke={theme.border} strokeWidth={1} />
      {/* The sparkline strokes with accentBright (#b7d5b2, the web dark
          theme's sage strong form) — text-grade on every dark surface. */}
      <path d={path} fill="none" stroke={theme.accentBright} strokeWidth={1.6} />
    </svg>
    <details className="disclosure"><summary>Mood chart data</summary>
      <table><thead><tr><th scope="col">Date</th><th scope="col">Recorded mood</th></tr></thead>
      <tbody>{pts.map((row,index) => <tr key={`${row.date}:${index}`}><th scope="row">{row.date}</th><td>{row.sentiment.toFixed(2)}</td></tr>)}</tbody></table>
    </details>
    </>
  );
}

/** Plot each instrument separately so scores are compared on the same scale. */
function MeasureTrend(props: { instrument: string; readings: { measureDate: string; score: number }[] }): React.JSX.Element | null {
  const pts = props.readings;
  if (pts.length < 2) return null;
  const w = 320;
  const h = 40;
  const max = Math.max(...pts.map((p) => p.score), 1);
  const step = w / (pts.length - 1);
  const y = (v: number): number => h - 4 - (v / max) * (h - 8);
  const path = pts.map((p, i) => `${i === 0 ? "M" : "L"}${(i * step).toFixed(1)},${y(p.score).toFixed(1)}`).join(" ");
  const scores = pts.map((p) => p.score);
  const first = scores[0]!;
  const last = scores[scores.length - 1]!;
  const low = Math.min(...scores);
  const high = Math.max(...scores);
  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      className="trend"
      role="img"
      aria-label={`${props.instrument} trend over ${pts.length} readings: first ${first}, latest ${last}, low ${low}, high ${high} (higher is more of what the instrument measures; interpretation is the clinician's)`}
    >
      <line x1={0} y1={h - 4} x2={w} y2={h - 4} stroke={theme.border} strokeWidth={1} />
      <path d={path} fill="none" stroke={theme.accentBright} strokeWidth={1.6} />
    </svg>
  );
}

function evidenceRows(pattern: PatternPayload): [string, string][] {
  const d = pattern.detail;
  const rows: [string, string][] = [];
  if (d.pattern_state) rows.push(["state", String(d.pattern_state)]);
  if (typeof d.first_seen === "string") rows.push(["first seen", dayOf(d.first_seen)]);
  if (typeof d.last_seen === "string") rows.push(["last seen", dayOf(d.last_seen)]);
  rows.push(["mentions", String(pattern.occurrences)]);
  if (typeof d.sample_entries === "number") rows.push(["sample entries", String(d.sample_entries)]);
  if (typeof d.sample_days === "number") rows.push([d.sample_entries === undefined ? "legacy sample size (unit unverified)" : "sample days", String(d.sample_days)]);
  if (d.p_value !== undefined) rows.push(["p (unadjusted)", String(d.p_value)]);
  if (d.cohens_d !== undefined) rows.push(["effect (Cohen's d)", String(d.cohens_d)]);
  if (typeof d.strength === "number") rows.push(["evidence density (heuristic; not diagnostic probability)", `${Math.round(d.strength * 100)}%`]);
  if (Array.isArray(d.evidence_dates)) rows.push(["evidence days", String(d.evidence_dates.length)]);
  return rows;
}

function newNoteId(): string {
  const bytes = randomBytes(8);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Format a note’s surviving pattern anchor for display after the share ends. */
export function patternAnchorLabel(pid: string | null): string {
  if (!pid) return "a pattern";
  const kind = pid.split(":")[0] ?? "";
  const names: Record<string, string> = {
    phrase: "a recurring phrase",
    rumination: "a recurring phrase",
    recurring_phrase: "a recurring phrase",
    temporal: "a day-of-week pattern",
    topic: "a topic pattern",
    link: "a day-after pattern",
    mood_correlation: "a mood correlation",
    mood_shift: "a mood shift",
    inertia: "a mood-carryover pattern",
    instability: "a mood-swing pattern",
    avoidance: "an avoidance pattern",
    cadence: "a writing-rhythm pattern",
    coupling: "an energy–mood coupling",
    sensemaking: "a sense-making pattern",
    diversity: "an activity-variety pattern",
  };
  return Object.hasOwn(names, kind) ? names[kind]! : "a pattern";
}

/**
 * Normalize pattern labels and journal text consistently while preserving the original text for
 * display.
 */
function normalizeForMatch(text: string): string {
  const folded = text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  return folded.replace(/[^a-z0-9]+/g, " ").trim();
}

/** Highlight all matched spans in the original entry. */
export function rawMatchSpans(text: string, label: string): Array<readonly [number, number]> {
  const needle = normalizeForMatch(label); if (!needle) return [];
  const normalized: string[] = []; const starts: number[] = []; const ends: number[] = [];
  let offset = 0; let separatorStart: number | null = null; let separatorEnd = 0;
  for (const ch of text) {
    const next = offset + ch.length;
    const folded = ch.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    const letters = folded.replace(/[^a-z0-9]/g, "");
    if (folded === "") { if (ends.length && separatorStart === null) ends[ends.length - 1] = next; }
    else if (letters) {
      if (separatorStart !== null && normalized.length) { normalized.push(" "); starts.push(separatorStart); ends.push(separatorEnd); }
      separatorStart = null;
      for (const letter of letters) { normalized.push(letter); starts.push(offset); ends.push(next); }
    } else if (normalized.length) { separatorStart ??= offset; separatorEnd = next; }
    offset = next;
  }
  const hay = normalized.join(""); const spans: Array<readonly [number, number]> = [];
  // normalizeForMatch leaves only ASCII letters, digits and spaces.
  for (const match of hay.matchAll(new RegExp(needle, "g"))) {
    const at = match.index;
    spans.push([starts[at]!, ends[at + needle.length - 1]!]);
  }
  return spans;
}

/** Render the entry text with every label occurrence <mark>ed — only the
 *  matched span, never the whole paragraph. */
export function HighlightedEntry({ text, label }: { text: string; label: string }): React.ReactNode {
  const spans = rawMatchSpans(text, label);
  if (spans.length === 0) return text;
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  spans.forEach(([start, end], i) => {
    if (start > cursor) parts.push(text.slice(cursor, start));
    parts.push(<mark key={i}>{text.slice(start, end)}</mark>);
    cursor = end;
  });
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

function patternKey(pattern: PatternPayload, index: number): string {
  return pattern.detail.pattern_pid ?? `${pattern.kind}:${pattern.label}:${index}`;
}

/** Flag an endorsed PHQ-9 item 9 independently of the overall score. */
function isItem9Flagged(reading: MeasureReading): boolean {
  return reading.measure === "phq9" && (reading.item9 ?? 0) > 0;
}

function isRetryableCollectionChange(error: unknown): boolean {  // The backend signals "rows changed while paging" two ways: the
  // Treat both supported revision-conflict codes as a reason to restart the traversal.
  return error instanceof ApiError
    && error.status === 409
    && (error.code === "collection_changed" || error.code === "conflict");
}

async function loadStableCollection<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (!isRetryableCollectionChange(error)) throw error;
  }
  return load();
}

/** The initial chart and conflict recovery share the same bounded snapshot traversal. */
async function loadPatientNotes(userId: string, current: () => boolean): Promise<Note[] | null> {
  return loadStableCollection(async (): Promise<Note[] | null> => {
    if (!current()) return null;
    const rows: Note[] = [];
    let offset = 0;
    let revision: string | undefined;
    // One extra request is a bounded terminal probe: compatibility mode
    // infers a cursor from a headerless full final page, so exactly twenty
    // complete pages must be allowed to prove there is no twenty-first.
    for (let page = 0; page <= MAX_NOTE_PAGES; page += 1) {
      if (!current()) return null;
      const currentPage = await api.notes(
        userId,
        revision === undefined ? { offset } : { offset, expectedRevision: revision },
      );
      if (!current()) return null;
      // A revision must be present on the first modern page and stay
      // constant thereafter. A header appearing only after a legacy
      // first page cannot prove that the already-retained rows belong to
      // its snapshot, so fail rather than silently mixing histories.
      if (revision === undefined && currentPage.revision !== undefined) {
        if (offset !== 0) {
          throw new Error("server changed the note pagination protocol mid-load");
        }
        revision = currentPage.revision;
      } else if (revision !== undefined && currentPage.revision !== revision) {
        throw new Error("server returned an inconsistent note snapshot revision");
      }
      if (page === MAX_NOTE_PAGES) {
        if (currentPage.notes.length > 0) {
          throw new Error("note history exceeds this portal's safe page limit");
        }
        break;
      }
      if (rows.length + currentPage.notes.length > MAX_NOTES_PER_LOAD) {
        throw new Error("note history exceeds this portal's safe entry limit");
      }
      rows.push(...currentPage.notes);
      if (currentPage.nextOffset === null) break;
      offset = currentPage.nextOffset;
    }
    return rows;
  });
}

/** Compare the decrypted analysis generation against the latest generation seen for this patient. */
const INSIGHTS_FRESHNESS_ERROR =
  "this patient's pattern data failed its freshness check — it may be an older snapshot replayed by the server; sign out and back in, then contact support if it repeats";

/** Session-lifetime high-water marks per patient user id. */
const insightsHighWater = new Map<string, number>();

/** Test seam: forget the in-memory high-water marks (the mirror of the
 *  patient client's forgetAnalysisGeneration helper). */
export function resetInsightsFreshness(): void {
  insightsHighWater.clear();
}

/** Apply the same freshness check to chart and caseload reads. */
export function verifyInsightsGeneration(
  userId: string,
  payloadSeq: unknown,
  echoedSeq: number,
): void {
  if (
    typeof payloadSeq !== "number"
    || !Number.isSafeInteger(payloadSeq)
    || payloadSeq < 0
    || payloadSeq !== echoedSeq
  ) {
    throw new Error(INSIGHTS_FRESHNESS_ERROR);
  }
  if (payloadSeq < (insightsHighWater.get(userId) ?? 0)) {
    throw new Error(INSIGHTS_FRESHNESS_ERROR);
  }
  insightsHighWater.set(userId, payloadSeq);
}

export function PatientView(props: {
  patient: Patient;
  session: PortalSession;
  onBack: () => void;
  onSignOut?: () => void;
}): React.JSX.Element {
  const { patient, session } = props;
  /**
   * After sharing ends, the clinician retains their notes while patient entries, patterns, and
   * measures are unavailable.
   */
  const [sharingAccess, setSharingAccess] = useState<"available" | "checking" | "unverified" | "ended">("available");
  const [checkedVoiceGrant, setCheckedVoiceGrant] = useState<{ patient: Patient; session: PortalSession; allowed: boolean } | null>(null);
  // A refreshed roster carries its own voice permission, even for the same patient.
  const voiceShared = checkedVoiceGrant?.patient === patient && checkedVoiceGrant.session === session
    ? checkedVoiceGrant.allowed
    : patient.share_voice === true;
  const sharingEnded = useRef(false);
  const notesOnly = patient.status !== "active" || sharingAccess === "ended";
  const showSharedData = !notesOnly && sharingAccess === "available";
  const [patterns, setPatterns] = useState<PatternPayload[] | null>(null);
  const [phaseNote, setPhaseNote] = useState<string | null>(null);
  const [error, setError] = useState("");
  /** Chart-level failures can retry the chart load. Row-level errors stay with their action. */
  const [loadFailed, setLoadFailed] = useState(false);
  const [activeSelection, setSelected] = useState<PatternPayload | null>(null);
  const selected = showSharedData ? activeSelection : null;
  const [entries, setEntries] = useState<EntryRow[] | null>(null);
  const [originals, setOriginals] = useState<Map<string, boolean>>(new Map());
  const voicePlayback = useVoicePlayback(
    useCallback(async (): Promise<Uint8Array<ArrayBuffer> | null> => {
      // wrapped_key/ephemeral_pub are NULL on a revoked consent — there is
      // nothing to unwrap with (the notes-only guard is the same wall).
      if (!showSharedData || !voiceShared || patient.wrapped_key == null || patient.ephemeral_pub == null) {
        return null;
      }
      try {
        return await unwrapPatientDataKey(
          session.privateKey,
          patient.ephemeral_pub,
          patient.wrapped_key,
          patient.user_id,
          session.userId,
          session.publicKeyB64,
        );
      } catch {
        return null;
      }
    }, [showSharedData, voiceShared, patient.ephemeral_pub, patient.wrapped_key, patient.user_id, session.privateKey, session.publicKeyB64, session.userId]),
  );
  const releaseVoicePlayback = voicePlayback.release;
  useLayoutEffect(() => releaseVoicePlayback, [patient, session, releaseVoicePlayback]);
  const [notes, setNotes] = useState<OpenNote[]>([]);
  // Keep separate drafts for general and pattern-specific notes.
  const { state: draftState, setState: setDraftState, latest: latestDraft, persist: persistDraft, status: draftStatus, restored: draftReady, restore: restoreDraft } = usePortalDrafts(session.userId, patient.user_id, session.noteKeyV2, [session.noteKey, ...(session.historicalNoteKeys ?? [])]);
  const scope = selected ? (selected.detail.pattern_pid ?? `${selected.kind}:${selected.label}`) : "general";
  const draft = draftState.text[scope] ?? "";
  const setDraft = (value: string): void => { setDraftState(prev => ({ ...prev, text: { ...prev.text, [scope]: value } })); };
  const [busy, setBusy] = useState(false);
  const noteWriteInFlight = useRef(false);
  const [newCount, setNewCount] = useState(0);
  const [lastReviewed, setLastReviewed] = useState<string | null>(null);
  /** Decrypt measures with the data key from the active consent. */
  const [measures, setMeasures] = useState<MeasureReading[] | null>(null);
  /** Distinguish an unavailable measures history from a successful empty read. */
  const [measuresError, setMeasuresError] = useState<string | null>(null);
  const [stats, setStats] = useState<AccountStats | null>(null);
  /** Notes search filter (client-side: notes are already decrypted here). */
  const [noteQuery, setNoteQuery] = useState("");
  /** Load and decrypt prior text on demand for each note. */
  const [history, setHistory] = useState<Record<string, string[]>>({});
  const [historyFailed, setHistoryFailed] = useState<Record<string, "fetch" | "decrypt">>({});
  const [historyBusy, setHistoryBusy] = useState<string | null>(null);
  /** The note being edited (id + textarea buffer). */
  const editing = draftState.editing;
  const setEditing = (value: { id: string; text: string } | null): void => { setDraftState(prev => ({ ...prev, editing: value })); };
  /** Confirm deletion for a specific note before sending the request. */
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  // Every async decrypt/load carries this generation.  Leaving the patient,
  // signing out, or selecting another pattern makes old plaintext results
  // ineligible to repopulate React state.
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; },[]);
  // The browser can deliver another activation before the disabled controls render.
  const beginNoteWrite = (): boolean => {
    if (noteWriteInFlight.current) return false;
    noteWriteInFlight.current = true;
    setBusy(true);
    return true;
  };
  const finishNoteWrite = (): void => {
    noteWriteInFlight.current = false;
    if (mounted.current) setBusy(false);
  };
  const loadGeneration = useRef(0);
  const drilldownGeneration = useRef(0);
  const clearSharedData = useCallback(() => {
    releaseVoicePlayback();
    setSelected(null);
    setEntries(null);
    setOriginals(new Map());
    setPatterns(null);
    setPhaseNote(null);
    setStats(null);
    setNewCount(0);
    setLastReviewed(null);
    setMeasures(null);
    setMeasuresError(null);
  }, [releaseVoicePlayback]);

  const endSharing = useCallback(() => {
    if (sharingEnded.current) return;
    sharingEnded.current = true;
    drilldownGeneration.current += 1;
    clearSharedData();
    setSharingAccess("ended");
  }, [clearSharedData]);
  /**
   * Reuse the draft’s idempotency key across retries so a lost response cannot create a second
   * note.
   */
  const load = useCallback(async () => {
    const operation = ++loadGeneration.current;
    const sharedLoadCurrent = () => !sharingEnded.current && operation === loadGeneration.current;
    const canReadSharedData = patient.status === "active" && !sharingEnded.current;
    setError("");
    setLoadFailed(false);
    clearSharedData();
    setNotes([]);
    setNoteQuery("");
    setConfirmDeleteId(null);

    // Load measures separately so they can be displayed before the patient has enough entries for
    // pattern analysis.
    const measuresLoad = (async (): Promise<void> => {
      try {
        if (!canReadSharedData || !patient.ephemeral_pub || !patient.wrapped_key) return;
        // Traverse all pages before choosing the display window for each instrument.
        const rows = await loadStableCollection(async (): Promise<PortalMeasure[]> => {
          const snapshotRows: PortalMeasure[] = [];
          let offset = 0;
          let revision: string | undefined;
          // One extra request is a bounded terminal probe: compatibility
          // mode infers a cursor from a headerless full final page, so
          // exactly twenty complete pages must be allowed to prove there is
          // no twenty-first (which is also the backend's 2_000-row quota).
          for (let page = 0; page <= MAX_MEASURE_PAGES; page += 1) {
            if (!sharedLoadCurrent()) return [];
            const currentPage = await api.patientMeasures(
              patient.user_id,
              revision === undefined ? { offset } : { offset, expectedRevision: revision },
            );
            // A revision must be present on the first modern page and stay
            // constant thereafter. A header appearing only after a legacy
            // first page cannot prove that the already-retained rows belong
            // to its snapshot, so fail rather than silently mixing
            // histories — the same fence as entries and notes.
            if (revision === undefined && currentPage.revision !== undefined) {
              if (offset !== 0) {
                throw new Error("server changed the measures pagination protocol mid-load");
              }
              revision = currentPage.revision;
            } else if (revision !== undefined && currentPage.revision !== revision) {
              throw new Error("server returned an inconsistent measures snapshot revision");
            }
            if (page === MAX_MEASURE_PAGES) {
              if (currentPage.measures.length > 0) {
                throw new Error("measure history exceeds this portal's safe page limit");
              }
              break;
            }
            snapshotRows.push(...currentPage.measures);
            if (currentPage.nextOffset === null) break;
            offset = currentPage.nextOffset;
          }
          return snapshotRows;
        });
        if (!sharedLoadCurrent() || rows.length === 0) return;
        const dataKey = await unwrapPatientDataKey(
          session.privateKey,
          patient.ephemeral_pub,
          patient.wrapped_key,
          patient.user_id,
          session.userId,
          session.publicKeyB64,
        );
        const readings: MeasureReading[] = [];
        try {
          for (const row of rows) {
            if (!sharedLoadCurrent()) return;
            const reading = await decryptMeasure(dataKey, patient.user_id, row);
            if (reading) readings.push(reading);
          }
        } finally {
          dataKey.fill(0);
        }
        // Oldest first for the trend row.
        readings.sort((a, b) => a.measureDate.localeCompare(b.measureDate));
        if (sharedLoadCurrent()) setMeasures(readings);
      } catch (err) {
        // Keep the rest of the chart available when the measures traversal fails.
        if (sharedLoadCurrent()) {
          if (err instanceof ApiError && err.status === 404) endSharing();
          else setMeasuresError(displayError(err, "could not load this patient's recorded measures"));
        }
      }
    })();

    // Notes are intentionally available during the patient's baseline
    // phase, and after a sharing revoke where the server permits the
    // therapist's own record.  Load them independently of insights so an
    // early baseline return cannot silently hide existing notes.
    const notesLoad = (async (): Promise<void> => {
      const noteRows = await loadPatientNotes(patient.user_id, () => operation === loadGeneration.current);
      if (!noteRows) return;
      const opened: OpenNote[] = [];
      for (const row of noteRows) {
        if (operation !== loadGeneration.current) return;
        try {
          opened.push({ ...row, text: await decryptNoteAny(session.noteKeyV2, session.noteKey, session.userId, patient.user_id, row.client_note_id, row.blob, session.historicalNoteKeys) });
        } catch {
          opened.push({ ...row, unreadable: true, text: "(note could not be decrypted with this account's key)" });
        }
      }
      if (operation === loadGeneration.current) setNotes(opened);
    })().catch((err: unknown) => {
      if (operation === loadGeneration.current) {
        setError(displayError(err, "could not load therapist notes"));
        setLoadFailed(true);
      }
    });

    if (!canReadSharedData) {
      // Clinician-owned notes remain available after the patient stops sharing.
      await notesLoad;
      return;
    }

    try {
      const summary = await api.patientInsights(patient.user_id);
      if (!sharedLoadCurrent()) return;
      if (!summary.blob || summary.phase !== "insight") {
        setPhaseNote(
          summary.phase === "baseline" && summary.active_days === 0
            ? "No journal entries yet. Patterns can appear as the patient writes and requests analysis."
            : "No pattern data has been computed yet for this patient. Your private clinician notes remain available below.",
        );
        setPatterns([]);
      } else {
        if (!patient.ephemeral_pub || !patient.wrapped_key) {
          throw new Error("this consent carries no key material");
        }
        const dataKey = await unwrapPatientDataKey(
          session.privateKey,
          patient.ephemeral_pub,
          patient.wrapped_key,
          patient.user_id,
          session.userId,
          session.publicKeyB64,
        );
        let payload: Awaited<ReturnType<typeof decryptInsights>>;
        try {
          payload = await decryptInsights(dataKey, patient.user_id, summary.blob);
        } finally {
          dataKey.fill(0);
        }
        // Compare the encrypted generation against the server’s response metadata.
        if (!sharedLoadCurrent()) return;
        verifyInsightsGeneration(patient.user_id, payload.state_seq, summary.state_seq);
        const surfaced = sortForReview(payload.stats.patterns ?? []);
        // Only an explicit review advances the date used to count new patterns.
        const stamp = visitAnchorStore.get(lastVisitKey(session.userId, patient.user_id));
        setLastReviewed(stamp ? dayOf(stamp) : null);
        setNewCount(stamp ? surfaced.filter((p) => p.detail.first_seen && p.detail.first_seen > stamp).length : surfaced.length);
        setStats(payload.stats);
        setPatterns(surfaced);
      }
    } catch (err) {
      if (sharedLoadCurrent()) {
        if (err instanceof ApiError && err.status === 404) endSharing();
        else {
          setError(displayError(err, "could not load this patient"));
          setLoadFailed(true);
        }
      }
    } finally {
      await notesLoad;
      await measuresLoad;
    }
  }, [patient, session, clearSharedData, endSharing]);

  useEffect(() => {
    void load();
    return () => {
      loadGeneration.current += 1;
      drilldownGeneration.current += 1;
    };
  }, [load]);

  useLayoutEffect(() => {
    if (notesOnly || typeof document === "undefined" || typeof window === "undefined") return;
    let closed = false;
    let checking = false;
    let visibilityGeneration = 0;
    let lastCheck = 0;

    // This status-only request uses the same active-grant check as the
    // content reads, without downloading data or adding access history.
    const checkSharing = async (): Promise<void> => {
      if (closed || sharingEnded.current || checking || document.hidden) return;
      const generation = visibilityGeneration;
      checking = true;
      lastCheck = Date.now();
      try {
        const voiceAllowed = await api.checkPatientSharing(patient.user_id);
        if (!closed && !sharingEnded.current && generation === visibilityGeneration && !document.hidden) {
          // Legacy servers confirm the grant but omit its voice scope. Release any cached take.
          // A replay still requires an authorized download from the server.
          if (voiceAllowed !== true) releaseVoicePlayback();
          if (typeof voiceAllowed === "boolean") setCheckedVoiceGrant({ patient, session, allowed: voiceAllowed });
          setSharingAccess("available");
        }
      } catch (err) {
        if (closed || sharingEnded.current || generation !== visibilityGeneration) return;
        if (err instanceof ApiError && err.status === 404) endSharing();
        else {
          releaseVoicePlayback();
          setSharingAccess("unverified");
        }
      } finally {
        checking = false;
        if (generation !== visibilityGeneration && !document.hidden) void checkSharing();
      }
    };

    const onVisibility = (): void => {
      if (closed || sharingEnded.current) return;
      if (document.hidden) {
        visibilityGeneration += 1;
        releaseVoicePlayback();
        setSharingAccess("checking");
      } else {
        void checkSharing();
      }
    };
    const onFocus = (): void => {
      // A visibility return also fires focus in many browsers.
      if (checking || sharingEnded.current || document.hidden || Date.now() - lastCheck <= 1_000) return;
      releaseVoicePlayback();
      setSharingAccess("checking");
      void checkSharing();
    };

    const timer = setInterval(() => void checkSharing(), SHARING_CHECK_INTERVAL_MS);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onFocus);
    if (document.hidden) onVisibility();
    return () => {
      closed = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onFocus);
    };
  }, [notesOnly, patient, session, endSharing, releaseVoicePlayback]);

  const selectedPid = selected?.detail.pattern_pid ?? null;
  const loadHistory = useCallback(
    async (note: { id: string; client_note_id: string }) => {
      if (!session || historyBusy) return;
      setHistoryBusy(note.id);
      try {
        const revisions = await api.noteRevisions(note.id);
        const texts: string[] = [];
        try {
          for (const rev of revisions) {
            texts.push(
              await decryptNoteAny(session.noteKeyV2, session.noteKey, session.userId, patient.user_id, note.client_note_id, rev.blob, session.historicalNoteKeys),
            );
          }
        } catch (err) {
          // Preserve a decryption failure separately from an empty revision history.
          console.warn("note_history_decrypt_failed");
          setHistoryFailed((prev) => ({ ...prev, [note.id]: "decrypt" }));
          setHistory((prev) => ({ ...prev, [note.id]: [] }));
          return;
        }
        setHistory((prev) => ({ ...prev, [note.id]: texts }));
      } catch {
        // Failure to fetch is unknown history, never evidence of absence.
        setHistoryFailed((prev) => ({ ...prev, [note.id]: "fetch" }));
        setHistory((prev) => ({ ...prev, [note.id]: [] }));
      } finally {
        setHistoryBusy(null);
      }
    },
    [session, patient.user_id, historyBusy],
  );

  const patternNotes = useMemo(
    () => notes.filter((n) => n.pattern_pid !== null && n.pattern_pid === selectedPid),
    [notes, selectedPid],
  );
  const generalNotes = useMemo(() => notes.filter((n) => n.pattern_pid === null), [notes]);
  /** In the notes-only chart, use the saved anchor when its pattern is no longer available. */
  const chartNotes = useMemo(
    () => (selected ? patternNotes : showSharedData ? generalNotes : notes),
    [selected, patternNotes, showSharedData, notes, generalNotes],
  );
  /** Group by instrument and order groups by their most recent activity. */
  const measureLabel = (instrument: string): string =>
    (
      {
        phq9: "PHQ-9 (depression)",
        gad7: "GAD-7 (anxiety)",
        phq2: "PHQ-2 (brief)",
      } as Record<string, string>
    )[instrument] ?? instrument;

  const measureGroups = useMemo(() => {
    if (!measures) return [] as { instrument: string; readings: MeasureReading[]; hidden: number }[];
    const byInstrument = new Map<string, MeasureReading[]>();
    for (const reading of measures) {
      const bucket = byInstrument.get(reading.measure);
      if (bucket) bucket.push(reading);
      else byInstrument.set(reading.measure, [reading]);
    }
    return [...byInstrument.entries()]
      .map(([instrument, readings]) => ({
        instrument,
        readings: readings.slice(-MEASURE_TREND_WINDOW),
        hidden: Math.max(0, readings.length - MEASURE_TREND_WINDOW),
      }))
      .sort((a, b) => {
        const aNewest = a.readings[a.readings.length - 1]?.measureDate ?? "";
        const bNewest = b.readings[b.readings.length - 1]?.measureDate ?? "";
        return bNewest.localeCompare(aNewest);
      });
  }, [measures]);
  const hiddenMeasureCount = measureGroups.reduce((sum, group) => sum + group.hidden, 0);

  const openDrilldown = async (pattern: PatternPayload) => {
    if (!showSharedData || sharingEnded.current) return;
    const operation = ++drilldownGeneration.current;
    setSelected(pattern);
    setEntries(null);
    setError("");
    try {
      const dates = pattern.detail.evidence_dates ?? [];
      if (dates.length === 0) {
        if (operation === drilldownGeneration.current) setEntries([]);
        return;
      }
      if (!patient.ephemeral_pub || !patient.wrapped_key) {
        throw new Error("this consent carries no key material");
      }
      const orderedDates = [...dates].sort();
      const rows = await loadStableCollection(async (): Promise<PortalEntry[]> => {
        const snapshotRows: PortalEntry[] = [];
        let offset = 0;
        let revision: string | undefined;
        // A headerless full page from an older backend has an ambiguous end.
        // Permit one empty probe after the retained-page cap, but never retain
        // its contents: an actual extra entry still fails closed below.
        for (let page = 0; page <= MAX_ENTRY_PAGES; page += 1) {
          if (operation !== drilldownGeneration.current) return [];
          const pageParams = {
            since: orderedDates[0],
            until: orderedDates[orderedDates.length - 1]!,
            offset,
          };
          const currentPage = await api.patientEntries(
            patient.user_id,
            revision === undefined ? pageParams : { ...pageParams, expectedRevision: revision },
          );
          if (revision === undefined && currentPage.revision !== undefined) {
            if (offset !== 0) {
              throw new Error("server changed the evidence pagination protocol mid-load");
            }
            revision = currentPage.revision;
          } else if (revision !== undefined && currentPage.revision !== revision) {
            throw new Error("server returned an inconsistent evidence snapshot revision");
          }
          if (page === MAX_ENTRY_PAGES) {
            if (currentPage.entries.length > 0) {
              throw new Error("evidence window exceeds this portal's safe page limit");
            }
            break;
          }
          if (snapshotRows.length + currentPage.entries.length > MAX_EVIDENCE_ENTRIES) {
            throw new Error("evidence window exceeds this portal's safe entry limit");
          }
          snapshotRows.push(...currentPage.entries);
          if (currentPage.nextOffset === null) break;
          offset = currentPage.nextOffset;
        }
        return snapshotRows;
      });
      if (operation !== drilldownGeneration.current) return;
      const dataKey = await unwrapPatientDataKey(
        session.privateKey,
        patient.ephemeral_pub,
        patient.wrapped_key,
        patient.user_id,
        session.userId,
        session.publicKeyB64,
      );
      const keep = new Set(dates);
      const decrypted: EntryRow[] = [];
      const seen = new Set<string>();
      try {
        for (const row of rows) {
          if (operation !== drilldownGeneration.current) return;
          if (!keep.has(row.entry_date) || seen.has(row.id)) continue;
          seen.add(row.id);
          // Allow other entries to render when a single blob cannot be decrypted.
          try {
            const payload = await decryptEntry(dataKey, patient.user_id, row);
            decrypted.push({
              id: row.id,
              entry_date: row.entry_date,
              text: payload.text,
              sentiment: payload.sentiment,
              english_text: payload.english_text,
              transcript_lang: payload.transcript_lang,
              client_entry_id: row.client_entry_id,
              audio: row.audio ?? null,
              patientUserId: patient.user_id,
            });
          } catch {
            decrypted.push({
              id: row.id,
              entry_date: row.entry_date,
              text: "(entry could not be decrypted with this consent's key)",
              sentiment: null,
            });
          }
        }
      } finally {
        dataKey.fill(0);
      }
      // Show the oldest reading on the left of the time axis.
      decrypted.sort((a, b) => a.entry_date.localeCompare(b.entry_date) || a.id.localeCompare(b.id));
      if (operation === drilldownGeneration.current) setEntries(decrypted);
    } catch (err) {
      if (operation === drilldownGeneration.current) {
        if (err instanceof ApiError && err.status === 404) endSharing();
        else setError(displayError(err, "could not load the evidence entries"));
      }
    }
  };

  const saveNote = async () => {
    if (!draftReady || !draft.trim() || !beginNoteWrite()) return;
    const submitted = draft.trim(); const savedScope = scope; const savedPid = selectedPid;
    setError("");
    try {
      let pending = latestDraft.current.pending[savedScope];
      if (!pending || pending.text !== submitted || pending.pattern_pid !== savedPid) {
        const id = newNoteId();
        const sealed = await encryptNote(session.noteKeyV2, session.userId, patient.user_id, id, submitted);
        if (!mounted.current) return;
        pending = { client_note_id: id, blob: sealed.blobB64, text: submitted, pattern_pid: savedPid };
        const snapshot = { ...latestDraft.current, pending: { ...latestDraft.current.pending, [savedScope]: pending } };
        setDraftState(snapshot);
        // Preserve the exact ciphertext + operation id BEFORE dispatch. A lost
        // response or reload retries the same request rather than duplicating a note.
        await persistDraft(snapshot);
      }
      // A durable draft write can outlive this chart. Do not publish the
      // retired chart's ciphertext through a replacement session's bearer.
      if (!mounted.current) return;
      const created = await api.createNote(patient.user_id, { client_note_id: pending.client_note_id, pattern_pid: savedPid, blob: pending.blob, ...(session.custodyVersion === undefined ? {} : { custody_version: session.custodyVersion }) });
      if (!mounted.current) return;
      setNotes(prev => [...prev.filter(row => row.id !== created.id), { ...created, text: submitted }]);
      const current = latestDraft.current;
      const text = { ...current.text }; if ((text[savedScope] ?? "").trim() === submitted) text[savedScope] = "";
      const nextPending = { ...current.pending }; delete nextPending[savedScope];
      const snapshot = { ...current, text, pending: nextPending };
      setDraftState(snapshot); await persistDraft(snapshot);
    } catch (err) {
      if (!mounted.current) return;
      let message = displayError(err, "could not save the note");
      if (err instanceof ApiError && err.status === 409 && (err.code === "conflict" || err.code === "version_conflict")) {
        const pending = { ...latestDraft.current.pending };
        delete pending[savedScope];
        const snapshot = { ...latestDraft.current, pending };
        setDraftState(snapshot);
        try {
          await persistDraft(snapshot);
        } catch (error) {
          message = error instanceof Error ? error.message : "Draft was not saved locally.";
        }
      }
      if (mounted.current) setError(message);
    }
    finally { finishNoteWrite(); }
  };

  const removeNote = async (note: OpenNote) => {
    if (!beginNoteWrite()) return;
    try {
      await api.deleteNote(note.id);
      setNotes((prev) => prev.filter((n) => n.id !== note.id));
      setConfirmDeleteId(null);
    } catch (err) {
      setError(displayError(err, "could not delete the note"));
    } finally {
      finishNoteWrite();
    }
  };

  const saveNoteEdit = async (note: OpenNote) => {
    if (!draftReady || !editing || note.unreadable || !beginNoteWrite()) return;
    const submitted = { ...editing, text: editing.text.trim() };
    const operation = loadGeneration.current;
    setError("");
    try {
      const sealed = await encryptNote(
        session.noteKeyV2,
        session.userId,
        patient.user_id,
        note.client_note_id,
        submitted.text,
      );
      // Encryption can outlive sign-out or a chart change. The API seam
      // captures its session at dispatch, so never send an old chart's
      // ciphertext using a replacement account's newly acquired bearer.
      if (!mounted.current) return;
      // Send the version being edited so the server can detect a concurrent update.
      const updated = session.custodyVersion === undefined
        ? await api.updateNote(note.id, sealed.blobB64, note.version ?? 1)
        : await api.updateNote(note.id, sealed.blobB64, note.version ?? 1, session.custodyVersion);
      if (!mounted.current) return;
      setNotes((prev) => prev.map((n) => (n.id === updated.id ? { ...updated, text: submitted.text } : n)));
      if (latestDraft.current.editing?.id === submitted.id && latestDraft.current.editing.text.trim() === submitted.text) setEditing(null);
    } catch (err) {
      if (!mounted.current) return;
      if (err instanceof ApiError && err.status === 409) {
        try {
          const rows = await loadPatientNotes(patient.user_id, () => mounted.current && operation === loadGeneration.current);
          if (!rows || !mounted.current || operation !== loadGeneration.current) return;
          const latest = rows.find(row => row.id === note.id);
          if (latest) {
            const text = await decryptNoteAny(session.noteKeyV2, session.noteKey, session.userId, patient.user_id, latest.client_note_id, latest.blob, session.historicalNoteKeys);
            if (!mounted.current || operation !== loadGeneration.current) return;
            setNotes(prev => prev.map(row => row.id === latest.id ? { ...latest, text } : row));
          }
          setError("This note changed on another device. Your draft is preserved. Compare the current saved text below before retrying your edit.");
        } catch {
          if (!mounted.current || operation !== loadGeneration.current) return;
          setError("This note changed on another device. Your draft is preserved, but the current saved version could not be loaded. Retry when connected.");
        }
        return;
      }
      setError(displayError(err, "could not save the note edit"));
    } finally {
      finishNoteWrite();
    }
  };

  const labelMatches = (text: string, label: string): boolean => {
    const needle = normalizeForMatch(label);
    return needle.length > 0 && normalizeForMatch(text).includes(needle);
  };

  return (
    <main className="portal-main portal-workspace">
      <header className="portal-head">
        <div>
          <h1>{patient.username}</h1>
          <NoteText>
            {notesOnly
              ? `sharing ended ${patient.revoked_at ? dayOf(patient.revoked_at) : "recently"} — their entries and patterns are no longer reachable; your private notes below remain`
              : showSharedData
                ? `sharing since ${dayOf(patient.granted_at)} · read-only — you cannot change their data`
                : "sharing status unconfirmed · private notes remain available"}
            {showSharedData && newCount > 0 && ` · ${newCount} pattern${newCount === 1 ? "" : "s"} new${lastReviewed ? ` since you marked reviewed ${lastReviewed}` : " for you to review"}`}
          </NoteText>
        </div>
        <div className="no-print row row--wrap">
          <Button label="Print session summary" small variant="ghost" onPress={printPage} />
          <Button label="Back to patients" small variant="ghost" onPress={props.onBack} />
          {props.onSignOut && <Button label="Sign out" small danger onPress={props.onSignOut} />}
        </div>
      </header>

      {showSharedData && (
        <nav className="workspace-nav no-print" aria-label="Patient chart sections">
          {(phaseNote || patterns !== null) && <SectionJump target="patterns-heading">Patterns</SectionJump>}
          {(measureGroups.length > 0 || measuresError) && <SectionJump target="measures-heading">Recorded measures</SectionJump>}
          {selected && <SectionJump target="evidence-heading">Evidence entries</SectionJump>}
          <SectionJump target="notes-heading">Clinician notes</SectionJump>
        </nav>
      )}

      {showSharedData && (
        <div className="no-print row row--wrap chart-review">
          <Button
            label="Mark reviewed"
            small
            onPress={() => {
              // Use a calendar date in the clinician’s time zone for the review anchor.
              const now = localDateISO(new Date());
              visitAnchorStore.set(lastVisitKey(session.userId, patient.user_id), now);
              setLastReviewed(now);
              setNewCount(0);
            }}
          />
          <span className="hint">
            {lastReviewed
              ? `Showing new patterns since your last review on ${lastReviewed}, on this computer's calendar.`
              : "Mark this chart reviewed to track patterns added after today."}
          </span>
        </div>
      )}

      <ErrorBanner message={error} />
      {loadFailed && (
        <div className="no-print mt-8">
          <Button label="Retry loading this patient" small onPress={() => void load()} />
        </div>
      )}

      {notesOnly && (
        <Card title="Sharing ended">
          <NoteText>
            This patient stopped sharing. Their journal entries, patterns, and recorded measures are no
            longer reachable; your private clinician notes below remain, and may remain in your account
            after the patient stops sharing — delete them when your records policy requires it.
          </NoteText>
        </Card>
      )}

      {!notesOnly && !showSharedData && (
        <NoteText role="status">
          {sharingAccess === "checking"
            ? "Checking whether this patient is still sharing."
            : "Could not confirm sharing. Shared data is hidden while the portal retries. Your private notes remain available."}
        </NoteText>
      )}

      {showSharedData && phaseNote && <Card title="Shared patterns" headingId="patterns-heading"><NoteText>{phaseNote}</NoteText></Card>}

      {showSharedData && measureGroups.length > 0 && (
        <Card headingId="measures-heading" title={`Recorded measures (${measures?.length ?? 0})`}>
          {measureGroups.map((group) => (
            <div key={group.instrument}>
              <MeasureTrend instrument={measureLabel(group.instrument)} readings={group.readings} />
              <NoteText>
                {measureLabel(group.instrument)}: {group.readings.map((m) => `${m.measureDate}: ${m.score}`).join("  ·  ")}
              </NoteText>
              {/* Flag any endorsed item 9 even when the PHQ-9 total is low. */}
              {group.readings.filter(isItem9Flagged).map((m) => (
                <div key={`${group.instrument}-${m.measureDate}-item9`} className="measure-flag">
                  {`${m.measureDate}: PHQ-9 item 9 endorsed (self-harm question) — follow your clinical protocol · C-SSRS follow-up recommended`}
                </div>
              ))}
            </div>
          ))}
          {hiddenMeasureCount > 0 && (
            <NoteText tone="warn">
              +{hiddenMeasureCount} earlier measure{hiddenMeasureCount === 1 ? "" : "s"} not shown — the trend shows the newest {MEASURE_TREND_WINDOW} per recorded instrument.
            </NoteText>
          )}
          <NoteText>
            Patient-recorded questionnaire scores, shared with you by consent.
            Fathom displays them; interpretation is yours.
          </NoteText>
        </Card>
      )}

      {showSharedData && measuresError && !measureGroups.length && (
        <Card headingId="measures-heading" title="Recorded measures">
          <NoteText tone="warn">
            Could not load this patient's recorded measures — {measuresError}.
            The rest of this chart is unaffected.
          </NoteText>
        </Card>
      )}

      {showSharedData && stats && patterns !== null && patterns.length > 0 && (
        <Card title="Account summary">
          <NoteText>
            {stats.total_entries ?? "?"} entries · {stats.active_days ?? "?"} active days
            {` · ${averageReading(stats)}`}
            {stats.first_date && stats.last_date && ` · ${dayOf(stats.first_date)} → ${dayOf(stats.last_date)}`}
          </NoteText>
        </Card>
      )}

      {showSharedData && patterns === null && !phaseNote && !error && (
        <NoteText>Loading decrypted patterns… (keys never leave this page)</NoteText>
      )}

      {showSharedData && patterns !== null && patterns.length === 0 && !phaseNote && (
        <Card headingId="patterns-heading" title="Shared patterns"><NoteText>No recurring pattern has enough evidence yet.</NoteText></Card>
      )}

      {showSharedData && patterns !== null && patterns.length > 0 && (
        <h2 className="workspace-heading" id="patterns-heading" tabIndex={-1}>
          Shared patterns<span className="workspace-count">{patterns.length}</span>
        </h2>
      )}
      {showSharedData && (selected ? (
        <Card title={selected.detail.sensitive ? "A difficult thought has been returning" : `${selected.kind} — ${selected.label}`}>
          <NoteText>{describePattern(selected)}</NoteText>
          <dl className="evidence-grid">
            {evidenceRows(selected).map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
          <Button label="Back to all patterns" small onPress={() => {
            voicePlayback.release();
            drilldownGeneration.current += 1;
            setSelected(null);
            setEntries(null);
          }} />
        </Card>
      ) : (
        patterns?.map((pattern, index) => (
          <Card key={patternKey(pattern, index)} title={pattern.detail.sensitive ? "A difficult thought has been returning" : pattern.label}>
            <NoteText>{describePattern(pattern)}</NoteText>
            {/* Count new patterns against the same local review date as the chart header. */}
            {(lastReviewed !== null
              ? Boolean(pattern.detail.first_seen && pattern.detail.first_seen > lastReviewed)
              : true) && (
              <NoteText tone="ok">
                {lastReviewed !== null
                  ? `new since you marked reviewed ${lastReviewed}`
                  : "new for you to review"}
              </NoteText>
            )}
            <Button label="See the evidence" small onPress={() => void openDrilldown(pattern)} />
          </Card>
        ))
      ))}

      {selected && (
        // Exclude the patient’s decrypted journal text from print.
        <Card headingId="evidence-heading" className="no-print" title={`Evidence entries (${entries?.length ?? 0})`}>
          {/* Omit entries without a mood score. A numeric zero would imply a neutral mood. */}
          {entries !== null && (
            <MoodSparkline
              points={entries
                .filter((e): e is EntryRow & { sentiment: number } => typeof e.sentiment === "number")
                .map((e) => ({ date: e.entry_date, sentiment: e.sentiment }))}
            />
          )}
          {entries === null && <NoteText>Decrypting the entries behind this pattern…</NoteText>}
          {entries !== null && entries.length === 0 && (
            <NoteText>No decryptable entries behind this pattern (the evidence window may predate the shared corpus).</NoteText>
          )}
          {entries?.map((entry) => {
            // English-first display for translated entries — the portal's working language — with
            // the patient's original words one toggle away (label matching stays on the ORIGINAL
            // text, where the pattern evidence lives).
            const translated = typeof entry.english_text === "string" && entry.english_text.length > 0;
            const showOriginal = originals.get(entry.id) === true;
            const displayText = translated && !showOriginal ? entry.english_text! : entry.text;
            return (
              <div key={entry.id} className="entry-row">
                <strong className="entry-date">{entry.entry_date}</strong>
                {typeof entry.sentiment === "number" && (
                  <span className="entry-mood">mood {entry.sentiment.toFixed(2)}</span>
                )}
                {translated && (
                  <button
                    type="button"
                    className="link-button"
                    onClick={() =>
                      setOriginals((current) => new Map(current).set(entry.id, !showOriginal))
                    }
                  >
                    {showOriginal ? "show translation" : `show original${entry.transcript_lang ? ` (${entry.transcript_lang})` : ""}`}
                  </button>
                )}
                <p className="entry-text">
                  {selected && labelMatches(entry.text, selected.label) ? (
                    <HighlightedEntry text={displayText} label={selected.label} />
                  ) : (
                    displayText
                  )}
                </p>
                {entry.audio && entry.client_entry_id && (
                  <div className="entry-audio">
                    {/* Offer playback only when the patient’s current grant includes voice. */}
                    {voiceShared && (
                      <button
                        type="button"
                        className="link-button"
                        onClick={() => void voicePlayback.toggle(entry)}
                      >
                        {voicePlayback.playingId === entry.audio.attachment_id ? "stop recording" : "play recording"}
                      </button>
                    )}
                    <span className="hint">
                      Recording available for {recordingDaysLeft(entry.audio.expires_at)} more day(s)
                    </span>
                    {voicePlayback.failedId === entry.audio.attachment_id && voicePlayback.error && (
                      <NoteText tone="warn">{voicePlayback.error}</NoteText>
                    )}
                    {voiceShared && voicePlayback.playingId === entry.audio.attachment_id && voicePlayback.url && (
                      <audio
                        controls
                        autoPlay
                        src={voicePlayback.url}
                        onEnded={() => voicePlayback.finish(voicePlayback.url!)}
                        onError={() => voicePlayback.finish(voicePlayback.url!, entry.audio!.attachment_id)}
                      />
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </Card>
      )}

      <Card
        headingId="notes-heading"
        className="no-print"
        title={
          selected
            ? "Notes on this pattern"
            : !showSharedData
              ? "My notes about this patient"
              : "General notes about this patient"
        }
      >
        {chartNotes.length > 2 && (
          <input
            value={noteQuery}
            onChange={(e) => setNoteQuery(e.target.value)}
            placeholder="Search notes…"
            aria-label="Search notes"
            className="input note-search"
          />
        )}
        {selected && patternNotes.length === 0 && <NoteText>No notes on this pattern yet.</NoteText>}
        {!selected && chartNotes.length === 0 && <NoteText>No notes yet.</NoteText>}
        {chartNotes
          .filter((n) => n.text.toLowerCase().includes(noteQuery.trim().toLowerCase()))
          .map((note) => (
          <div key={note.id} className="entry-row">
            {editing?.id === note.id ? (
              <>
                <NoteText>Current saved text: {note.text}</NoteText>
                <textarea
                  maxLength={100_000}
                  value={editing.text}
                  onChange={(e) => setEditing({ id: note.id, text: e.target.value })}
                  placeholder="Editing note…"
                  aria-label={`Edit note from ${dayOf(note.created_at)}`}
                  rows={3}
                  className="textarea"
                />
                <div className="row mt-6">
                  <Button label={busy ? "Saving…" : "Save edit"} small onPress={() => void saveNoteEdit(note)} disabled={busy || !editing.text.trim()} />
                  <Button label="Cancel" small onPress={() => setEditing(null)} disabled={busy} />
                </div>
              </>
            ) : (
              <NoteText>{note.text}</NoteText>
            )}
            <div className="row">
              <span className="note-date">{dayOf(note.created_at)}</span>
              {!showSharedData && note.pattern_pid && (
                <span className="note-anchor">on {patternAnchorLabel(note.pattern_pid)}</span>
              )}
              <Button label="Edit" small onPress={() => { setEditing({ id: note.id, text: note.text }); setConfirmDeleteId(null); }} disabled={busy || !draftReady || note.unreadable} />
              {/* Keep the edit-history control in the interactive chart. */}
              {noteWasEdited(note) && (
                <Button
                  label={
                    historyBusy === note.id
                      ? "Loading history…"
                      : history[note.id] === undefined
                        ? "View history"
                        : "Hide history"
                  }
                  small
                  onPress={() => {
                    if (history[note.id] !== undefined) {
                      setHistory((prev) => {
                        const next = { ...prev };
                        delete next[note.id];
                        return next;
                      });
                      setHistoryFailed((prev) => {
                        const next = { ...prev };
                        delete next[note.id];
                        return next;
                      });
                      return;
                    }
                    void loadHistory(note);
                  }}
                  disabled={busy || historyBusy === note.id}
                />
              )}
              <Button
                label={confirmDeleteId === note.id ? "Confirm delete" : "Delete"}
                small
                danger
                onPress={() => {
                  if (confirmDeleteId !== note.id) {
                    setConfirmDeleteId(note.id);
                    return;
                  }
                  void removeNote(note);
                }}
                disabled={busy}
              />
              {confirmDeleteId === note.id && (
                <span className="delete-confirm">
                  Permanently delete this note? Press again to confirm.
                </span>
              )}
            </div>
            {(() => {
              const priorTexts = history[note.id];
              if (priorTexts === undefined) return null;
              if (historyFailed[note.id] !== undefined) {
                return (
                  <p className="history-line">
                    {historyFailed[note.id] === "fetch" ? "(earlier versions could not be loaded; hide and show history to retry)" : "(earlier versions could not be decrypted)"}
                  </p>
                );
              }
              if (priorTexts.length === 0) {
                return (
                  <p className="history-line">
                    no earlier text recorded
                  </p>
                );
              }
              return (
                <div className="history-line">
                  {priorTexts.map((text, i) => (
                    <p key={i}>
                      previous ({i + 1}): {text}
                    </p>
                  ))}
                </div>
              );
            })()}
          </div>
        ))}
        <div className="tpl-row">
          <span className="hint tpl-row__label">Start from:</span>
          {NOTE_TEMPLATES.map((tpl) => (
            <button
              key={tpl}
              type="button"
              onClick={() => {
                if (!draftReady) return;
                setDraft(draft.trim() ? `${draft.trimEnd()}
${tpl}` : tpl);
              }}
              disabled={!draftReady}
              className="tpl-chip"
            >
              {tpl.split("\n")[0]!.split(":")[0]}
            </button>
          ))}
          {chartNotes.length > 0 && (
            <button
              type="button"
              onClick={() => {
                if (!draftReady) return;
                // The server orders notes by creation time ascending, so the last note supplies the
                // copy-forward text.
                const source = chartNotes.filter(note => !note.unreadable).at(-1);
                if (source) setDraft(source.text);
              }}
              disabled={!draftReady}
              className="tpl-chip"
            >
              Copy forward last note
            </button>
          )}
        </div>
        <textarea
          value={draft}
          disabled={!draftReady}
          maxLength={100_000}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={selected ? "Note about this pattern…" : "Note about this patient…"}
          aria-label={selected ? "New note about this pattern" : "New note about this patient"}
          rows={3}
          className="textarea"
        />
        <div>
          <NoteText role="status">{draftStatus}</NoteText>
          {!draftReady && <Button label="Retry restoring encrypted draft" small onPress={() => void restoreDraft()} />}
          <Button label={busy ? "Saving…" : "Save note"} onPress={saveNote} disabled={busy || !draftReady || !draft.trim()} />
        </div>
        <Disclosure summary="How private clinician notes are encrypted">
          Private clinician notes are encrypted under YOUR password before leaving this page. They are not shared with the patient or added to their journal, and may remain in your account after the patient stops sharing; delete them when your records policy requires it.
        </Disclosure>
      </Card>

      {/* Print a session summary without the chart’s interactive controls. */}
      <div className="print-only">
        <h1>Fathom session summary — {patient.username}</h1>
        <p className="print-meta">
          {notesOnly
            ? `Sharing ended ${patient.revoked_at ? dayOf(patient.revoked_at) : "recently"} — notes-only record`
            : showSharedData ? `Sharing since ${dayOf(patient.granted_at)}` : "Sharing unconfirmed — notes-only record"}{" "}
          · summary generated {localDateISO(new Date())}
          {showSharedData && lastReviewed && ` · delta anchored ${lastReviewed} (clinic-local date)`}
          {showSharedData && newCount > 0 && ` · ${newCount} new pattern${newCount === 1 ? "" : "s"}`}
        </p>
        {showSharedData && stats && (
          <p className="print-meta">
            {stats.total_entries ?? "?"} entries · {stats.active_days ?? "?"} active days
            {` · ${averageReading(stats)}`}
          </p>
        )}
        {showSharedData && measureGroups.length > 0 && (
          <>
            <h2 className="print-h2">Recorded measures</h2>
            {measureGroups.map((group) => (
              <div key={group.instrument}>
                <p className="print-line">
                  {measureLabel(group.instrument)}: {group.readings.map((m) => `${m.measureDate}: ${m.score}`).join("  ·  ")}
                  {group.hidden > 0 && ` · +${group.hidden} earlier not shown`}
                </p>
                {/* Include the item-9 response alongside the total on the printed summary. */}
                {group.readings.filter(isItem9Flagged).map((m) => (
                  <p key={`${group.instrument}-${m.measureDate}-item9`} className="print-line print-flag">
                    {`${m.measureDate}: PHQ-9 item 9 endorsed (self-harm question) — follow your clinical protocol · C-SSRS follow-up recommended`}
                  </p>
                ))}
              </div>
            ))}
          </>
        )}
        {showSharedData && (patterns ?? []).map((pattern, index) => (
          <div key={patternKey(pattern, index)} className="print-item">
            <strong>{pattern.detail.sensitive ? "A difficult thought (non-quoting)" : `${pattern.kind} — ${pattern.label}`}</strong>
            <p className="print-line">{describePattern(pattern)}</p>
            <p className="print-evidence">
              {evidenceRows(pattern).map(([k, v]) => `${k}: ${v}`).join(" · ")}
            </p>
          </div>
        ))}
        {chartNotes.length > 0 && (
          <>
            <h2 className="print-h2">
              Therapist notes ({selected ? "this pattern" : showSharedData ? "general" : "all"})
            </h2>
            {chartNotes.map((note) => {
              const edited = noteWasEdited(note);
              const priorTexts = history[note.id];
              return (
                <div key={note.id} className="print-note">
                  <p className="print-note-p">
                    {dayOf(note.created_at)} — {note.text}
                    {!showSharedData && note.pattern_pid && (
                      <span className="print-edited"> · on {patternAnchorLabel(note.pattern_pid)}</span>
                    )}
                    {edited && (
                      <span className="print-edited">edited</span>
                    )}
                  </p>
                  {priorTexts !== undefined && priorTexts.length > 0 && (
                    <div className="print-prior">
                      {priorTexts.map((text, i) => (
                        <p key={i}>
                          previous ({i + 1}): {text}
                        </p>
                      ))}
                    </div>
                  )}
                  {priorTexts !== undefined && priorTexts.length === 0 && (
                    <p className="print-prior-line">
                      {historyFailed[note.id] !== undefined
                        ? historyFailed[note.id] === "fetch" ? "(earlier versions could not be loaded)" : "(earlier versions could not be decrypted)"
                        : "no earlier text recorded"}
                    </p>
                  )}
                </div>
              );
            })}
          </>
        )}
        <p className="print-footer">
          Observations from the patient's own encrypted journal — not a diagnosis. Generated by Fathom.
        </p>
      </div>
    </main>
  );
}
