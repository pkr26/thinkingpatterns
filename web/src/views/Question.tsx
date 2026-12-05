/**
 * Daily reflection and explicit consent to refresh patterns.
 *
 * An explicit refresh opens a processing session with the data key and
 * includes encrypted feedback. When no question is available, the device
 * chooses a deterministic, localized question from its built-in pool.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "../api/client";
import { usePatientOperation } from "../patientOperation";
import { toBase64,zeroize } from "../crypto/core";
import { decryptQuestion } from "../crypto/patient";
import { genericQuestionForDate } from "../genericQuestions";
import { localDateISO } from "../dates";
import { buildFeedbackBlob, clearFeedback, recordFeedbackTap, type FeedbackReceipt } from "../questionFeedback";
import { reconcile } from "../sync";
import { isOnline } from "../platform";
import { getLocale, t } from "../strings";
import { displayError } from "../errors";
import { vault } from "../vault";
import { kv } from "../kvstore";
import { Button, Card, Chip, ErrorBanner, Icon, Note } from "../ui";

export function QuestionView(props: { onRefreshed: (message: string) => void }): React.JSX.Element {
  const beginOperation = usePatientOperation();
  const [question, setQuestion] = useState<{ text: string; pid?: string; forDate: string } | null>(null);
  const [answered, setAnswered] = useState<"resonated" | "not-me" | null>(null);
  const [savingFeedback, setSavingFeedback] = useState(false);
  const feedbackInFlight = useRef(false);
  // The on-device fallback question (M-W5): `offline` picks the honest caption — status 0 never
  // claims to know the account's phase.
  const [generic, setGeneric] = useState<{ text: string; offline: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const lastQuestionIdentity = useRef<string | null>(null);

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
    // Keys snapshotted at entry, AFTER the guard: vault.get() used to sit after the network await,
    // where a lock landing mid-flight turned its throw into a reject-shaped banner. A zeroized
    // shared buffer simply fails the decrypt below — handled, quiet.
    const keys = vault.get();
    try {
      const today = await api.questionToday();
      if (generation.current !== run || !operation.current()) return;
      const payload = await decryptQuestion(keys.dataKey, owner, today.for_date, today.blob);
      if (generation.current !== run || !operation.current()) return;
      const identity = JSON.stringify([today.for_date, payload.question, payload.pattern_pid ?? null]);
      if (lastQuestionIdentity.current !== identity) setAnswered(null);
      lastQuestionIdentity.current = identity;
      setQuestion({ text: payload.question, pid: payload.pattern_pid, forDate: today.for_date });
      setGeneric(null);
    } catch (err) {
      if (generation.current !== run || !operation.current()) return;
      if (err instanceof ApiError && err.status === 404) {
        // A 404 means there is no saved question for today. The
        // reflective question comes from the built-in LOCALIZED pool,
        // computed on-device; nothing leaves this device for it.
        setQuestion(null);
        setGeneric({ text: genericQuestionForDate(localDateISO(), getLocale()), offline: false });
        return;
      }
      if (err instanceof ApiError && err.status === 0) {
        // Keep the phase visibly unverified when the server is unreachable.
        setQuestion(null);
        setGeneric({ text: genericQuestionForDate(localDateISO(), getLocale()), offline: true });
        return;
      }
      setQuestion(null);
      setGeneric(null);
      setError(displayError(err, t("question.loadFailed")));
    }
  }, [beginOperation]);

  useEffect(() => {
    void load();
  }, [load]);

  const tap = useCallback(async (resonated: boolean): Promise<void> => {
    const operation = beginOperation();
    if (!operation || !question?.pid || answered !== null || feedbackInFlight.current) return;
    const questionIdentity = lastQuestionIdentity.current;
    const stillCurrent = () => operation.current() && lastQuestionIdentity.current === questionIdentity;
    feedbackInFlight.current = true;
    setSavingFeedback(true);
    setError("");
    try {
      await recordFeedbackTap(operation.keys.dataKey, operation.owner, question.pid, resonated);
      if (stillCurrent()) setAnswered(resonated ? "resonated" : "not-me");
    } catch {
      if (stillCurrent()) setError(t("question.feedbackSaveFailed"));
    } finally {
      feedbackInFlight.current = false;
      if (operation.viewCurrent()) setSavingFeedback(false);
    }
  }, [answered, beginOperation, question]);

  const refreshPatterns = useCallback(async (): Promise<void> => {
    const operation = beginOperation();
    const owner = operation?.owner;
    if (!owner || !operation) {
      setError(t("common.sessionLocked"));
      return;
    }
    if (!isOnline()) {
      setError(t("question.refreshOffline"));
      return;
    }
    setBusy(true);
    setError("");
    const keys = vault.get();
    const dataKey=new Uint8Array(keys.dataKey);
    try {
      const permit=await kv.captureWritePermit(owner,dataKey);
      if (!operation.current()) return;
      // Opening this single-use, TTL-bounded session sends the data key.
      const session = await api.openProcessingSession(toBase64(dataKey));
      if (!operation.current()) return;
      let feedbackReceipt: FeedbackReceipt | null = null;
      const feedback = await buildFeedbackBlob(dataKey, owner, receipt => { feedbackReceipt = receipt; }).catch(() => null);
      if (!operation.current()) return;
      const result = await api.recompute(session.session_token, feedback ?? undefined);
      if (!operation.current()) return;
      if (feedback && feedbackReceipt) await clearFeedback(owner,permit,{dataKey,receipt:feedbackReceipt}).catch(() => undefined);
      if (!operation.current()) return;
      await reconcile().catch(() => undefined);
      if (!operation.current()) return;
      props.onRefreshed(
        result.phase === "baseline"
          ? t("question.refreshNoAnalysis")
          : t("question.refreshDone"),
      );
      await load();
    } catch (err) {
      if (operation.current()) setError(displayError(err, t("question.refreshFailed")));
    } finally {
      zeroize(dataKey);
      if (operation.current()) setBusy(false);
    }
  }, [load, props, beginOperation]);

  return (
    <>
      <Card title={t("question.titleWeb")}>
        {question ? (
          <>
            <Note tone="lead">{question.text}</Note>
            {question.pid ? (
              <div className="row row--wrap">
                <Chip label={t("question.resonated")} icon="heart" selected={answered === "resonated"} disabled={savingFeedback || answered !== null} onPress={() => void tap(true)} />
                <Chip label={t("question.notMe")} icon="x" selected={answered === "not-me"} disabled={savingFeedback || answered !== null} onPress={() => void tap(false)} />
              </div>
            ) : (
              <Note tone="muted">{t("question.noPidNote")}</Note>
            )}
            {answered && <Note role="status" tone="ok">{t("question.noted")}</Note>}
          </>
        ) : generic ? (
          <>
            <Note tone="lead">{generic.text}</Note>
            <Note tone="muted">{t(generic.offline ? "question.captionOffline" : "question.captionBaseline")}</Note>
          </>
        ) : !error ? (
          <Note role="status">{t("common.loading")}</Note>
        ) : null}
        <ErrorBanner message={error} />
      </Card>

      <Card title={t("question.refreshTitle")}>
        <span className="row" style={{ gap: 10, alignItems: "flex-start" }}>
          <span style={{ color: "var(--primary-strong)", flex: "none", paddingTop: 2 }}><Icon name="shield" size={22} /></span>
          <Note>{t("question.refreshBody")}</Note>
        </span>
        <Button label={busy ? t("question.refreshing") : t("question.refreshPatterns")} icon="refresh" onPress={() => void refreshPatterns()} disabled={busy} />
      </Card>
    </>
  );
}
