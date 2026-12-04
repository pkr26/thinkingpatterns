/**
 * Analysis cards with evidence, local mutes, and a device-local mood history.
 *
 * Crisis-adjacent patterns never quote sensitive text; they link to support.
 * Muted pattern ids are content-derived and persist encrypted. Server mute
 * updates travel only with an explicit recompute.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { sessionAbortSignal } from "../api/client";
import { matchesCrisisSuppress } from "../crisisDetect";
import { displayError } from "../errors";
import { usePatientOperation, type PatientOperation } from "../patientOperation";
import { recentMoods } from "../moodLog";
import { readPendingPatternMutes, recordPatternMute } from "../questionFeedback";
import { adoptLegacyPlaintextMutes, writeMutedPids } from "../patternMutes";
import { reconcile, type ReconcileOutcome } from "../sync";
import { recordThresholdNotice, thresholdNoticeShown } from "../thresholdNotice";
import { t } from "../strings";
import { vault } from "../vault";
import { moodFill, usePaletteVersion } from "../tokens";
import { Button, Card, ErrorBanner, Icon, Note, Skeleton } from "../ui";

/** One surfaced pattern, as the brain's encrypted payload carries it. */
export interface PatternPayload {
  kind: string;
  label: string;
  occurrences: number;
  confidence: number;
  detail: {
    pattern_pid?: string;
    pattern_state?: string;
    muted?: boolean;
    strength?: number;
    first_seen?: string;
    last_seen?: string;
    is_new?: boolean;
    sample_days?: number;
    sample_entries?: number;
    evidence_dates?: string[];
    sensitive?: boolean;
    [key: string]: unknown;
  };
}

/** Lifecycle label per declared state, as CATALOG KEYS (M-W5): the copy
 *  resolves through t() so a Spanish device reads Spanish evidence
 *  labels. Unknown states fall back to the raw wire token below. */
const LIFECYCLE_KEY: Record<string, string> = {
  candidate: "insights.state.emerging",
  emerging: "insights.state.emerging",
  confirmed: "insights.stateWeb.confirmed",
  fading: "insights.state.fading",
  archived: "insights.stateWeb.archived",
};

/** Plain-language method copy per pattern kind, as catalog keys (M-W5). */
const METHOD_KEY: Record<string, string> = {
  temporal: "insights.webmethod.temporal",
  mood_correlation: "insights.webmethod.mood_correlation",
  link: "insights.webmethod.link",
  inertia: "insights.webmethod.inertia",
  energy_inertia: "insights.webmethod.energy_inertia",
  pa_inertia: "insights.webmethod.pa_inertia",
  na_inertia: "insights.webmethod.na_inertia",
  energy_mood_coupling: "insights.webmethod.energy_mood_coupling",
  sense_making: "insights.webmethod.sense_making",
  activity_diversity: "insights.webmethod.activity_diversity",
  instability: "insights.webmethod.instability",
  mood_shift: "insights.webmethod.mood_shift",
  rumination: "insights.webmethod.rumination",
  topic: "insights.webmethod.topic",
  recurring_phrase: "insights.webmethod.recurring_phrase",
  avoidance: "insights.webmethod.avoidance",
  cadence: "insights.webmethod.cadence",
};

function methodText(kind: string): string {
  const key = Object.hasOwn(METHOD_KEY, kind) ? METHOD_KEY[kind] : undefined;
  return key === undefined ? t("insights.methodFallbackWeb") : t(key);
}

/**
 * Belt-and-braces with mobile and the backend: trust the payload's `sensitive` flag, but ALSO run
 * the suppress-tier matcher on the label — an insights blob that carries a crisis-adjacent phrase
 * without the flag (legacy payload, LLM extra, upstream regression) must still never have its text
 * echoed by this view.
 */
function isSensitivePattern(pattern: PatternPayload): boolean {
  return pattern.detail.sensitive === true || matchesCrisisSuppress(pattern.label);
}

/** Diverging bar chart of the device-local mood trend (never synced):
 *  bars grow up/down from the zero baseline, colored by the mood scale. */
function MoodTrendChart({ days }: { days: { date: string; value: number }[] }): React.JSX.Element {
  const barWidth = 10;
  const gap = 4;
  const width = days.length * (barWidth + gap);
  const height = 88;
  const mid = height / 2;
  const scale = 34; // |value| ≤ 1 → max 34px of bar
  return (
    <>
    <svg
      className="chart"
      viewBox={`0 0 ${Math.max(width, 120)} ${height + 16}`}
      role="img"
      aria-label={t("insights.localTrendA11y")}
      style={{ maxWidth: 520 }}
    >
      <line x1={0} y1={mid} x2={Math.max(width, 120)} y2={mid} className="chart__baseline" />
      {days.map((day, index) => {
        const magnitude = Math.max(2, Math.abs(day.value) * scale);
        const x = index * (barWidth + gap);
        const y = day.value === 0 ? mid - magnitude / 2 : day.value > 0 ? mid - magnitude : mid;
        return (
          <rect key={day.date} x={x} y={y} width={barWidth} height={magnitude} rx={2.5} className="chart__bar" style={{ fill: moodFill(day.value) }}>
            <title>{`${day.date}: ${day.value.toFixed(2)}`}</title>
          </rect>
        );
      })}
      <text x={0} y={height + 12} className="chart__axis">{days[0]!.date.slice(5)}</text>
      {days.length > 1 && <text x={Math.max(width, 120)} y={height + 12} textAnchor="end" className="chart__axis">{days[days.length - 1]!.date.slice(5)}</text>}
    </svg>
    <details className="disclosure"><summary>{t("insights.trendData")}</summary>
      <table><thead><tr><th scope="col">{t("insights.chartDate")}</th><th scope="col">{t("insights.chartMood")}</th></tr></thead>
      <tbody>{days.map((row,index) => <tr key={`${row.date}:${index}`}><th scope="row">{row.date}</th><td>{row.value.toFixed(2)}</td></tr>)}</tbody></table>
    </details>
    </>
  );
}

export function PatternsView(props: { onCrisis: () => void; onOpenQuestion?: () => void }): React.JSX.Element {
  const beginOperation = usePatientOperation();
  // The trend bars draw with JS-side palette values — re-render on theme flips.
  usePaletteVersion();
  const [summary, setSummary] = useState<{ activeDays: number; hasAnalysis: boolean } | null>(null);
  const [patterns, setPatterns] = useState<PatternPayload[] | null>(null);
  const [muted, setMuted] = useState<Set<string>>(new Set());
  const [pendingMutes, setPendingMutes] = useState<Map<string, boolean>>(new Map());
  const [localTrend, setLocalTrend] = useState<{ date: string; value: number }[] | null>(null);
  const [notice, setNotice] = useState<{ text: string; operation: PatientOperation; run: number } | null>(null);
  const [error, setError] = useState("");
  const generation = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    const run = generation.current + 1;
    generation.current = run;
    const operation = beginOperation();
    const owner = operation?.owner;
    if (!owner || !operation) {
      setError(t("common.sessionLocked"));
      return;
    }
    setError("");
    const loadLocalTrend = (): void => {
      void recentMoods(operation.keys.dataKey, owner, 30)
        .catch(() => [])
        .then((days) => {
          if (generation.current !== run || !operation.current()) return;
          setLocalTrend(days.map((day) => ({ date: day.date, value: day.value })));
        });
    };
    // Load the encrypted local preferences and pending changes before rendering
    // the verified patterns, so a muted card never flashes into the main list.
    const muteState = Promise.all([
      adoptLegacyPlaintextMutes(operation.keys.dataKey, owner).catch(() => new Set<string>()),
      readPendingPatternMutes(operation.keys.dataKey, owner).catch(() => new Map<string, boolean>()),
    ]);
    const outcome: ReconcileOutcome = await reconcile().catch((err: unknown) => ({
      kind: "error",
      message: displayError(err, t("errors.generic")),
    }) as ReconcileOutcome);
    if (generation.current !== run || !operation.viewCurrent()) return;
    if (outcome.kind === "credentialRotated") {
      setError(t("insights.unreadableWeb"));
      return;
    }
    if (outcome.kind === "locked") {
      setError(t("errors.sessionEndedWeb"));
      return;
    }
    if (outcome.kind === "freshness") {
      setError(t("insights.freshnessWeb"));
      return;
    }
    if (outcome.kind === "error") {
      setError(outcome.message);
      return;
    }
    if (outcome.kind === "offline") {
      setError(t("insights.offlineWeb"));
      loadLocalTrend();
      return;
    }
    // ok: pull the decrypted summary directly for the richer fields. Immediate re-check after the
    // awaits above: a lock that landed mid-reconcile is a quiet no-op, never vault.get()'s throw as
    // an unhandled rejection.
    if (!operation.current()) return;
    const summary = outcome.summary;
    if (!summary || generation.current !== run) {
      if (!summary) setError(t("insights.summaryFailedWeb"));
      return;
    }
    // Keep support for the legacy baseline phase while rejecting unknown wire values.
    if (summary.phase !== "baseline" && summary.phase !== "insight") {
      setError(t("insights.unknownPhase"));
      return;
    }
    if (!Number.isSafeInteger(summary.active_days) || summary.active_days < 0) {
      setError(t("insights.summaryFailedWeb"));
      return;
    }
    setSummary({ activeDays: summary.active_days, hasAnalysis: outcome.payload !== null });
    if (summary.blob) {
      try {
        const payload = outcome.payload;
        if (!payload) throw new Error("Missing verified insights payload");
        const stats = payload.stats as { patterns?: PatternPayload[] } | undefined;
        const [localMutes, pending] = await muteState;
        if (generation.current !== run || !operation.current()) return;
        setMuted(localMutes);
        setPendingMutes(pending);
        setPatterns(Array.isArray(stats?.patterns) ? stats!.patterns! : []);
        // The one-time notice follows the first verified analysis.
        if (summary.phase !== "baseline") {
          const shown = await thresholdNoticeShown(owner);
          if (generation.current !== run || !operation.current()) return;
          if (!shown) {
            setNotice({ text: t("insights.thresholdNotice"), operation, run });
          }
        }
      } catch {
        if (generation.current === run && operation.current()) setError(t("insights.decryptFailedWeb"));
      }
    } else {
      setPatterns([]);
    }
    loadLocalTrend();
  }, [beginOperation]);

  // A durable “shown” stamp follows the committed notice. A view retired
  // before that commit must leave the next mounted view its first notice.
  useEffect(() => {
    if (!notice || generation.current !== notice.run || !notice.operation.current()) return;
    void recordThresholdNotice(notice.operation.owner).catch(() => {
      if (generation.current === notice.run && notice.operation.current()) setError(t("insights.decryptFailedWeb"));
    });
  }, [notice]);

  useEffect(() => {
    void load();
  }, [load]);

  const changeMute = useCallback(async (pid: string | undefined, muting: boolean): Promise<void> => {
    const operation = beginOperation();
    if (!pid || !operation) return;
    const { owner, keys } = operation;
    const signal = sessionAbortSignal();
    const next = new Set(muted);
    if (muting) next.add(pid);
    else next.delete(pid);
    setMuted(next);
    setPendingMutes((pending) => new Map(pending).set(pid, muting));
    // M-W4: the local set persists as ONE data-key-encrypted blob — never
    // plaintext localStorage (the pids are content-derived theme words).
    await writeMutedPids(keys.dataKey, owner, next).catch(() => undefined);
    // A deliberate mute can finish after navigation. A retiring login or
    // unlocked key still fences the encrypted feedback write.
    if (signal?.aborted || !vault.isUnlocked() || vault.ownerUserId() !== owner || vault.get().dataKey !== keys.dataKey) return;
    // The mute also rides the next recompute (server-side suppression):
    await recordPatternMute(keys.dataKey, owner, pid, muting).catch(() => undefined);
  }, [beginOperation, muted]);

  const { visible, hidden } = useMemo(() => {
    if (!patterns) return { visible: null, hidden: [] };
    const visible: PatternPayload[] = [];
    const hidden: PatternPayload[] = [];
    for (const pattern of patterns) {
      const { pattern_pid: pid, muted: serverMuted } = pattern.detail;
      // A queued local choice is optimistic; a current server flag beats
      // the browser-only fallback used by older pattern payloads.
      const isMuted = pid ? pendingMutes.get(pid) ?? serverMuted ?? muted.has(pid) : serverMuted === true;
      (isMuted ? hidden : visible).push(pattern);
    }
    return { visible, hidden };
  }, [patterns, muted, pendingMutes]);
  const mutedCount = hidden.length;

  return (
    <>
      {notice && <Note role="status" tone="ok">{notice.text}</Note>}
      <Card title={t("insights.titleWeb")}>
        {summary && (
          <>
            <Note>{t("insights.activeIntro")}</Note>
            <Note tone="muted">
              {t(summary.activeDays === 1 ? "insights.writingDayOne" : "insights.writingDayMany", { count: summary.activeDays })}
            </Note>
            {!summary.hasAnalysis && (
              <Note role="status">{t(summary.activeDays === 0 ? "insights.startWriting" : "insights.readyToRefresh")}</Note>
            )}
            {summary.activeDays > 0 && props.onOpenQuestion && (
              <Button label={t("insights.openRefresh")} icon="refresh" onPress={props.onOpenQuestion} variant="ghost" small />
            )}
          </>
        )}
        {!summary && !error && <Note role="status">{t("common.loading")}</Note>}
        {localTrend === null && !error && <Skeleton lines={2} />}
        {localTrend && localTrend.length > 0 && (
          <>
            <MoodTrendChart days={localTrend} />
            <Note tone="muted">{t("insights.baselineNote")}</Note>
          </>
        )}
        {mutedCount > 0 && (
          <>
            <Note tone="muted">{t(mutedCount === 1 ? "insights.mutedCountOne" : "insights.mutedCountMany", { count: mutedCount })}</Note>
            {hidden
              .filter((pattern) => pattern.detail.pattern_pid)
              .map((pattern) => (
                <Button
                  key={pattern.detail.pattern_pid}
                  label={t("insights.unmuteLabel", { label: isSensitivePattern(pattern) ? t("insights.privatePattern") : pattern.label })}
                  onPress={() => void changeMute(pattern.detail.pattern_pid, false)}
                  small
                  variant="ghost"
                />
              ))}
          </>
        )}
        <ErrorBanner message={error} />
      </Card>

      {visible?.map((pattern, index) => {
        const pid = pattern.detail.pattern_pid ?? `#${index}`;
        const stateToken = pattern.detail.pattern_state ?? "";
        const stateKey = Object.hasOwn(LIFECYCLE_KEY, stateToken) ? LIFECYCLE_KEY[stateToken] : undefined;
        const state = stateKey === undefined ? (pattern.detail.pattern_state ?? "") : t(stateKey);
        const method = methodText(pattern.kind);
        const sensitive = isSensitivePattern(pattern);
        return (
          <Card key={pid} title={sensitive ? t("insights.sensitiveTitle") : pattern.label} tone={sensitive ? "sensitive" : undefined}>
            {sensitive ? (
              <>
                <Note tone="warn">{t("insights.sensitiveBodyWeb")}</Note>
                <Button label={t("measures.getSupport")} onPress={props.onCrisis} small variant="ghost" />
              </>
            ) : (
              <Note>{pattern.label}</Note>
            )}
            <div className="row row--wrap">
              <Note tone="muted">{`${t("insights.evidencePrefix")}: ${state || "—"}${pattern.detail.is_new ? t("insights.newFlag") : ""}`}</Note>
              <Note tone="muted">{t(pattern.occurrences === 1 ? "insights.seenOne" : "insights.seenMany", { count: pattern.occurrences })}</Note>
              <Note tone="muted">{t("insights.lastSeen", { date: pattern.detail.last_seen ?? "—" })}</Note>
            </div>
            <details className="disclosure">
              <summary>
                <Icon name="chevron-down" size={14} />
                {t("insights.whySeeing")}
              </summary>
              <div className="disclosure__body">
                <Note tone="muted">{t("insights.evidenceLine", { days: pattern.detail.sample_entries !== undefined ? (pattern.detail.sample_days ?? "—") : "—", entries: pattern.detail.sample_entries ?? "—", count: pattern.occurrences, confidence: (pattern.confidence * 100).toFixed(0), method, firstSeen: pattern.detail.first_seen ?? "—" })}</Note>
                <Note tone="muted">{t(pattern.detail.pattern_pid ? "insights.evidenceFootnoteWeb" : "insights.evidenceFootnote2")}</Note>
              </div>
            </details>
            <div className="row">
              <Button
                label={t("insights.muteVerbWeb")}
                onPress={() => void changeMute(pattern.detail.pattern_pid, true)}
                disabled={!pattern.detail.pattern_pid}
                small
                variant="ghost"
              />
            </div>
          </Card>
        );
      })}
      {summary?.hasAnalysis && visible !== null && visible.length === 0 && mutedCount === 0 && (
        <Card>
          <Note>{t("insights.noneYetWeb")}</Note>
        </Card>
      )}
    </>
  );
}
