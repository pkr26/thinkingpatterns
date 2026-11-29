/**
 * Share with my therapist — the patient side of the zero-knowledge sharing
 * flow (see backend/app/api/consents.py for the server contract).
 *
 * Flow: the therapist's portal shows a short-lived pairing code; the
 * patient types it here. Lookup answers with the therapist's NAME and
 * public key — nothing is shared yet. Only after the disclosure below and
 * a password re-authentication does the app wrap its data key to that
 * therapist's public key (crypto/sharing.ts) and grant. The data key
 * leaves the device exactly once, inside that wrap.
 *
 * Revoking is symmetric: password re-auth, then the server drops the
 * wrapped key — future access dies instantly. The disclosure is honest
 * that already-read data cannot be unread.
 */
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Alert, ScrollView, StyleSheet, Switch, Text, TextInput, View } from "react-native";
import { api, ApiError, SHARING_DISCLOSURE_VERSION, type ListedConsent, type PairingLookup } from "../api/client";
import { vault } from "../vault";
import { verifyPasswordForVault, isVerificationFailedError, isSessionExpiredError } from "../reauth";
import { therapistKeyFingerprint, serverFingerprintMatches, wrapDataKeyForTherapist } from "../crypto/sharing";
import { useTheme } from "../theme";
import { PrimaryButton, GhostButton, CrisisHelpButton } from "../components/buttons";
import { calmFallbackCopy } from "../components/errors";
import { t as tr, dateLocaleTag } from "../strings";
import { localWriteScopeEpoch, subscribeLocalWriteScope } from "../localWriteGuard";

type PendingAction =
  | { kind: "grant"; code: string; lookup: PairingLookup }
  | { kind: "revoke"; consentId: string }
  // Share-voice toggle (VOICE_PLAN 2026-09-29): a scope change on a live
  // grant — verifier-gated through the same typed-password card. The
  // therapist's display name rides along for the card's title.
  | { kind: "shareVoice"; consentId: string; enabled: boolean; name: string }
  | null;

/**
 * The sharing-disclosure version THIS app renders (audit M-25 / H-14,
 * 2026-10-04): "v3" copy names journal entries, patterns/insights, all
 * wellbeing measures (PHQ-9, GAD-7, and PHQ-2) and
 * the caseload summaries. The server echoes its own current version in
 * GET /meta (sharing_disclosure_version) and rejects a grant whose reviewed
 * disclosure is stale with 409 disclosure_outdated — the screen compares
 * the two BEFORE offering the grant card, so the person never spends a
 * password proof and a key wrap on a consent that cannot land.
 *
 * NOTE: both sides pin the exported client constant (client.ts
 * SHARING_DISCLOSURE_VERSION, server consents.py), and the sanitized
 * code allowlist carries disclosure_outdated — the 409 branch below is
 * belt-and-braces for a server that moves first.
 */

/** True when the 409 is specifically the disclosure gate. The sanitized
 *  code allowlist in client.ts carries disclosure_outdated (audit H-14);
 *  the detail-string fallback stays as belt-and-braces for older builds. */
function isDisclosureOutdated(err: unknown): boolean {
  if (!(err instanceof ApiError) || err.status !== 409) return false;
  if ((err.code as string | undefined) === "disclosure_outdated") return true;
  return typeof err.message === "string" && err.message.toLowerCase().includes("disclosure");
}

/** 2026-09-26 audit LOW: a granted/revoked-at timestamp renders through the
 *  locale date format, not a raw ISO slice — `iso.slice(0, 10)` leaked UTC
 *  (wrong day for non-UTC evenings) and read like machine output in a
 *  disclosure row. Garbage input falls back to the raw string (the
 *  formatEntryDate discipline). */
const dayOf = (iso: string): string => {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleDateString(dateLocaleTag(), { year: "numeric", month: "long", day: "numeric" });
};

/** SAS (2026-09-26): the pairing checksum is SERVER-CONTROLLED text on a
 *  security screen — accept only the exact shape the contract defines
 *  ("ddd ddd"), never free-form rendering. Absent/invalid → null → the
 *  line is simply not shown (an older server predates the field).
 *  (The wrap-key fingerprint's shape validation + cross-check moved into
 *  crypto/sharing.ts serverFingerprintMatches — independent audit
 *  2026-09-27.) */
export function validSas(value: unknown): string | null {
  return typeof value === "string" && /^\d{3} \d{3}$/.test(value) ? value : null;
}

export function TherapistShareScreen({ navigation }: { navigation: any }): React.JSX.Element {
  const t = useTheme();
  const mounted = useRef(true);
  const submitting = useRef(false);
  const viewLifetime = useRef(0);
  const refreshGeneration = useRef(0);
  const clearPasswordOnReveal = useRef(false);
  const [consents, setConsents] = useState<ListedConsent[]>([]);
  /** L-66: a FAILED consents load is "unknown", not "not sharing" — this
   *  screen is where a revoke gets verified, so the empty-state copy must
   *  only ever follow a successful empty answer. */
  const [consentsFailed, setConsentsFailed] = useState(false);
  const [consentsPending, setConsentsPending] = useState(true);
  const [code, setCode] = useState("");
  const [lookup, setLookup] = useState<PairingLookup | null>(null);
  const [pending, setPending] = useState<PendingAction>(null);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  /** Unknown is rendered as unavailable until the server explicitly opts in;
   * that prevents an old/misconfigured server from presenting a pairing flow
   * which will only fail later with a confusing 404/403. */
  const [sharingAvailable, setSharingAvailable] = useState<boolean | null>(null);
  /** Audit 2026-09-28 (MEDIUM): `null` also covers the INITIAL fetch, so the
   *  "Can't reach the server" error card used to flash before the first
   *  answer arrived. This flag keeps "still checking" distinct from "the
   *  check failed" — the error card renders only after a real failure. */
  const [metaPending, setMetaPending] = useState(true);
  /** M-25: the server's disclosure version differs from the one this app's
   * copy represents. No new grant is offered while true; existing consents
   * and revoking stay fully available. */
  const [disclosureStale, setDisclosureStale] = useState(false);

  const refresh = useCallback(() => {
    const generation = ++refreshGeneration.current, lifetime = viewLifetime.current;
    const scope = localWriteScopeEpoch();
    const current = () => scope === localWriteScopeEpoch() && mounted.current &&
      lifetime === viewLifetime.current && generation === refreshGeneration.current;
    setMetaPending(true);
    setConsentsPending(true);
    api.meta()
      .then((meta) => {
        if (!current()) return;
        const enabled = meta?.sharing_available === true;
        setSharingAvailable(enabled);
        // Only a server that has sharing enabled reports a disclosure
        // version; absent (legacy server / disabled) never counts as stale.
        const serverVersion = (meta as { sharing_disclosure_version?: unknown } | undefined)
          ?.sharing_disclosure_version;
        setDisclosureStale(enabled && typeof serverVersion === "string" && serverVersion !== SHARING_DISCLOSURE_VERSION);
        if (enabled) {
          api.listConsents()
            .then((list) => {
              if (!current()) return;
              setConsents(list);
              setConsentsFailed(false);
            })
            .catch(() => {
              if (!current()) return;
              setConsents([]);
              setConsentsFailed(true);
            })
            .finally(() => { if (current()) setConsentsPending(false); });
        } else {
          setConsents([]);
          setConsentsFailed(false);
          setConsentsPending(false);
        }
      })
      .catch(() => {
        if (!current()) return;
        // Unreachable is UNKNOWN, not a server policy decision: null keeps
        // the two situations distinct in the copy (and sends nothing).
        setSharingAvailable(null);
        setConsents([]);
        setConsentsFailed(false);
        setConsentsPending(false);
      })
      .finally(() => { if (current()) setMetaPending(false); });
  }, []);
  useEffect(() => {
    mounted.current = true;
    if (!submitting.current) {
      setBusy(false);
      if (clearPasswordOnReveal.current) { clearPasswordOnReveal.current = false; setPassword(""); }
    }
    refresh();
    const unsubscribe = subscribeLocalWriteScope(() => {
      setSharingAvailable(null);
      setDisclosureStale(false);
      setConsents([]);
      setConsentsFailed(false);
      refresh();
    });
    return () => {
      unsubscribe();
      mounted.current = false;
      viewLifetime.current += 1;
    };
  }, [refresh]);

  const findTherapist = async () => {
    if (!mounted.current || submitting.current || busy || sharingAvailable !== true || !code.trim()) return;
    const scope = localWriteScopeEpoch(), lifetime = viewLifetime.current;
    submitting.current = true;
    setBusy(true);
    try {
      const found = await api.pairingLookup(code.trim());
      if (!mounted.current || lifetime !== viewLifetime.current || scope !== localWriteScopeEpoch()) return;
      setLookup(found);
    } catch (err) {
      if (!mounted.current || lifetime !== viewLifetime.current || scope !== localWriteScopeEpoch()) return;
      if (isSessionExpiredError(err)) {
        Alert.alert(tr("common.sessionExpiredTitle"), tr("common.unlockAgainBody"));
      } else if (err instanceof ApiError && err.status === 404) {
        Alert.alert(tr("share.codeNotFoundTitle"), tr("share.codeNotFoundBody"));
      } else {
        // Offline and server errors are NOT "wrong code": blaming the code
        // (or the therapist) for a dead connection erodes trust.
        Alert.alert(tr("share.lookupFailedTitle"), calmFallbackCopy(err, tr("errors.generic")));
      }
    } finally {
      submitting.current = false;
      // No newer action can start before this submission latch releases.
      // A same-origin server save retires the scope without closing this
      // route, so its settled lookup must release the local busy state.
      if (mounted.current) setBusy(false);
    }
  };

  const confirmGrant = () => {
    if (!lookup) return;
    // L-5 (2026-09-20): the key fingerprint rides the CONFIRMATION too —
    // it used to appear only on the lookup card, so the one dialog that
    // matters for the out-of-band check never repeated it.
    // C-7 (2026-09-21): the check is now an ACTION, not a display — the
    // password step unlocks only through an explicit "fingerprints match"
    // attestation tap; a mismatch opens guidance and never the grant.
    // SAS (2026-09-26): the match code rides the confirmation beside the
    // fingerprint — the two humans compare BOTH out of band.
    const sas = validSas(lookup.sas);
    const sasLine = sas !== null ? `\n\n${tr("share.sasNote", { sas })}` : "";
    Alert.alert(
      tr("share.grantTitle", { name: lookup.display_name }),
      `${tr("share.grantBody")}\n\n${tr("share.fingerprintNote", {
        fingerprint: therapistKeyFingerprint(lookup.wrap_pub_key),
      })}${sasLine}`,
      [
        { text: tr("common.cancel"), style: "cancel" },
        {
          text: tr("share.fingerprintsDontMatch"),
          style: "destructive",
          onPress: () => Alert.alert(tr("share.mismatchTitle"), tr("share.mismatchBody")),
        },
        {
          text: tr("share.fingerprintsMatch"),
          onPress: () => setPending({ kind: "grant", code: code.trim(), lookup }),
        },
      ],
    );
  };

  const askRevoke = (consent: ListedConsent) => {
    if (busy) return;
    Alert.alert(tr("share.revokeTitle", { name: consent.display_name }), tr("share.revokeBody"), [
      { text: tr("common.cancel"), style: "cancel" },
      {
        text: tr("share.stopSharing"),
        style: "destructive",
        onPress: () => setPending({ kind: "revoke", consentId: consent.id }),
      },
    ]);
  };

  /** Share-voice toggle (VOICE_PLAN 2026-09-29): explain, then gate the
   *  verifier call behind the typed-password card like every other scope
   *  change on a live grant (web's Share view calls the same endpoint). */
  const askShareVoice = (consent: ListedConsent, enabled: boolean) => {
    if (busy) return;
    Alert.alert(
      tr("share.voiceTitle"),
      tr(enabled ? "share.voiceOnBody" : "share.voiceOffBody"),
      [
        { text: tr("common.cancel"), style: "cancel" },
        {
          text: tr("common.continue"),
          onPress: () =>
            setPending({ kind: "shareVoice", consentId: consent.id, enabled, name: consent.display_name }),
        },
      ],
    );
  };

  /** Every verifier-gated flow lands here: the action only runs after the
   *  typed password re-derives the vault's own auth key (the reauth.ts
   *  contract). */
  const confirmWithPassword = async () => {
    if (!mounted.current || submitting.current || !pending || busy || !password || !vault.isUnlocked()) return;
    submitting.current = true;
    const scope = localWriteScopeEpoch(), owner = vault.ownerUserId(), lifetime = viewLifetime.current;
    const key = vault.isUnlocked() ? vault.get().dataKey : null;
    const current = () => mounted.current && lifetime === viewLifetime.current && scope === localWriteScopeEpoch() &&
      owner === vault.ownerUserId() && (key === null || (vault.isUnlocked() && vault.get().dataKey === key));
    setBusy(true);
    const done = () => { setBusy(false); setPending(null); setPassword(""); setLookup(null); setCode(""); };
    const retry = () => { setBusy(false); setPassword(""); };
    try {
      const reauth = await verifyPasswordForVault(password);
      if (!current()) return;
      if (!reauth.ok) {
        const messages = {
          locked: tr("common.reauthLocked"),
          "no-account": tr("common.reauthNoAccount"),
          "wrong-password": tr("common.wrongPassword"),
          offline: tr("common.reauthOffline"),
        } as const;
        Alert.alert(tr("common.couldNotVerifyTitle"), messages[reauth.reason]);
        retry();
        return;
      }
      if (pending.kind === "grant") {
        const userId = await api.getUserId();
        if (!current()) return;
        if (!userId) throw new Error(tr("share.noAccount"));
        // The data key leaves the device exactly once: inside this wrap.
        const wrap = wrapDataKeyForTherapist(
          vault.get().dataKey,
          pending.lookup.wrap_pub_key,
          userId,
          pending.lookup.therapist_id,
        );
        await api.grantConsent(pending.code, wrap.ephemeralPubB64, wrap.wrappedKeyB64, reauth.verifierB64);
        if (!current()) return;
        Alert.alert(
          tr("share.grantDoneTitle"),
          tr("share.grantDoneBody", { name: pending.lookup.display_name }),
        );
      } else if (pending.kind === "shareVoice") {
        // Optimistic-failure honest (web's Share discipline): the row only
        // flips on the server's own answer; a failure reloads the truth.
        await api.setShareVoice(pending.consentId, pending.enabled, reauth.verifierB64);
        if (!current()) return;
        setConsents((current) =>
          current.map((row) => (row.id === pending.consentId ? { ...row, share_voice: pending.enabled } : row)),
        );
      } else {
        await api.revokeConsent(pending.consentId, reauth.verifierB64);
        if (!current()) return;
        Alert.alert(tr("share.revokeDoneTitle"), tr("share.revokeDoneBody"));
      }
      refresh();
      done();
    } catch (err) {
      if (!current()) return;
      if (isDisclosureOutdated(err)) {
        // M-25: the server refused the grant because the disclosure this
        // screen reviewed is no longer current (409 disclosure_outdated).
        // The password was RIGHT and nothing was shared — dedicated calm
        // copy instead of a generic conflict or a wrong-password dead end.
        Alert.alert(tr("share.grantOutdatedTitle"), tr("share.grantOutdatedBody"));
        // Re-check the meta version so the stale-state card explains the
        // situation from here on instead of offering another doomed grant.
        refresh();
        done();
        return;
      }
      if (isVerificationFailedError(err)) {
        Alert.alert(tr("common.passwordMismatchTitle"), tr("common.passwordMismatchBody"));
        retry();
        return;
      }
      if (isSessionExpiredError(err)) {
        Alert.alert(tr("common.sessionExpiredTitle"), tr("common.unlockAgainBody"));
      } else {
        Alert.alert(tr("common.couldNotCompleteTitle"), calmFallbackCopy(err, tr("errors.generic")));
      }
      done();
    } finally {
      submitting.current = false;
      if (mounted.current) {
        setBusy(false);
        setPassword("");
      } else {
        clearPasswordOnReveal.current = true;
      }
    }
  };

  const themed = {
    label: { color: t.colors.muted, fontSize: 12, fontWeight: "700" as const, letterSpacing: 1, marginTop: 8 },
    input: {
      backgroundColor: t.colors.card,
      color: t.colors.text,
      borderRadius: t.radius.md,
      padding: 14,
      fontSize: 15,
    },
    rowText: { color: t.colors.body, fontSize: 13, flex: 1, lineHeight: 18 },
    footnote: { color: t.colors.muted, fontSize: 12, lineHeight: 18 },
  };

  return (
    <ScrollView
      style={[styles.container, { backgroundColor: t.colors.bg, padding: t.spacing.xxl, gap: 14 }]}
      contentContainerStyle={{ paddingBottom: t.spacing.xxxl }}
    >
      <CrisisHelpButton onPress={() => navigation.navigate("Crisis")} />

      {sharingAvailable === false && (
        <View style={[styles.card, { backgroundColor: t.colors.card, borderRadius: t.radius.lg }]} accessibilityRole="alert">
          <Text style={[styles.cardTitle, { color: t.colors.text }]}>{tr("share.unavailableTitle")}</Text>
          <Text style={themed.footnote}>{tr("share.unavailableBody")}</Text>
          <GhostButton label={tr("common.back")} center={false} onPress={() => navigation.goBack?.()} />
        </View>
      )}

      {/* Audit 2026-09-28: only AFTER the availability check actually failed
          — never during the initial fetch (the flash read as an outage). */}
      {sharingAvailable === null && !metaPending && (
        <View style={[styles.card, { backgroundColor: t.colors.card, borderRadius: t.radius.lg }]} accessibilityRole="alert">
          <Text style={[styles.cardTitle, { color: t.colors.text }]}>{tr("share.unreachableTitle")}</Text>
          <Text style={themed.footnote}>{tr("share.unreachableBody")}</Text>
          <GhostButton label={tr("common.back")} center={false} onPress={() => navigation.goBack?.()} />
        </View>
      )}

      {sharingAvailable === true && <Text style={themed.label}>{tr("share.sharingNowLabel")}</Text>}
      {sharingAvailable === true && !consentsPending && consents.length === 0 && !consentsFailed && (
        <Text style={themed.footnote}>{tr("share.notSharingNote")}</Text>
      )}
      {/* L-66: unknown status is never dressed up as the verified empty
          state — the note says the list could not be loaded. */}
      {sharingAvailable === true && consentsFailed && (
        <Text style={themed.footnote}>{tr("share.listFailedNote")}</Text>
      )}
      {sharingAvailable === true && consents.map((consent) => (
        <View
          key={consent.id}
          style={[styles.card, { backgroundColor: t.colors.card, borderRadius: t.radius.lg }]}
        >
          <Text style={themed.rowText}>
            {consent.display_name}{"\n"}
            <Text style={themed.footnote}>
              {consent.status === "active"
                ? tr("share.sharingSince", { date: dayOf(consent.granted_at) })
                : // Audit 2026-09-28 (INFO): a non-active row with no
                  // revoked_at (older servers) rendered "Stopped " with a
                  // dangling empty date — render the bare status instead.
                  consent.revoked_at
                  ? tr("share.stoppedOn", { date: dayOf(consent.revoked_at) })
                  : tr("share.stopped")}
            </Text>
          </Text>
          {consent.status === "active" && (
            <>
              {/* Share-voice (VOICE_PLAN 2026-09-29): additive scope on the
                  live grant; absent on older backends reads as OFF, never
                  guessed as on. */}
              <View style={{ flexDirection: "row", alignItems: "center", gap: 10, minHeight: 40 }}>
                <Text style={themed.rowText}>
                  {consent.share_voice === true ? tr("share.voiceOn") : tr("share.voiceOff")}
                </Text>
                <Switch
                  value={consent.share_voice === true}
                  disabled={busy}
                  onValueChange={(enabled) => askShareVoice(consent, enabled)}
                  trackColor={{ true: t.colors.primaryBright, false: t.colors.cardDeep }}
                  accessibilityLabel={tr("share.voiceA11y", { name: consent.display_name })}
                  accessibilityState={{ checked: consent.share_voice === true, disabled: busy }}
                />
              </View>
              {consent.share_voice === true && (
                <Text style={themed.footnote}>{tr("share.voiceNote")}</Text>
              )}
              <GhostButton
                label={tr("share.stopSharing")}
                center={false}
                disabled={busy}
                onPress={() => askRevoke(consent)}
              />
            </>
          )}
        </View>
      ))}

      {/* M-25: the server's sharing-disclosure version differs from the one
          this app's copy represents — show the calm "terms updated" state
          instead of a grant card that can only 409 after a password proof
          and a key wrap. Existing sharing stays visible and revocable. */}
      {sharingAvailable === true && disclosureStale && (
        <View style={[styles.card, { backgroundColor: t.colors.card, borderRadius: t.radius.lg }]} accessibilityRole="alert">
          <Text style={[styles.cardTitle, { color: t.colors.text }]}>{tr("share.termsUpdatedTitle")}</Text>
          <Text style={themed.footnote}>{tr("share.termsUpdatedBody")}</Text>
        </View>
      )}

      {sharingAvailable === true && !disclosureStale && !lookup && (
        <>
          <Text style={themed.label}>{tr("share.addLabel")}</Text>
          <Text style={themed.footnote}>{tr("share.addBody")}</Text>
          {/* SAS (2026-09-26): the expectation rides BESIDE the pairing-code
              input — the user knows before typing that a match code and a
              fingerprint must be compared out of band afterwards. */}
          <Text style={themed.footnote}>{tr("share.sasIntro")}</Text>
          <TextInput
            style={themed.input}
            value={code}
            onChangeText={setCode}
            autoCapitalize="characters"
            placeholder={tr("share.codePlaceholder")}
            placeholderTextColor={t.colors.placeholder}
            accessibilityLabel={tr("share.codeA11y")}
          />
          <PrimaryButton
            label={busy ? tr("share.lookingUp") : tr("share.findTherapist")}
            onPress={findTherapist}
            disabled={busy || !code.trim()}
          />
        </>
      )}

      {sharingAvailable === true && lookup && !pending && (
        <View style={[styles.card, { backgroundColor: t.colors.card, borderRadius: t.radius.lg }]}>
          <Text style={[styles.cardTitle, { color: t.colors.text }]}>{lookup.display_name}</Text>
          {/* SAS (2026-09-26): the server-computed match code beside the
              locally computed fingerprint, with the compare-out-of-band
              copy. Hidden when the server sent nothing valid (older
              servers) — never guessed, never free-form. */}
          {validSas(lookup.sas) !== null && (
            <Text style={themed.footnote} accessibilityLabel={tr("share.sasNote", { sas: validSas(lookup.sas)! })}>
              {tr("share.sasNote", { sas: validSas(lookup.sas)! })}
            </Text>
          )}
          {/* Cross-check: the server's fingerprint of the wrap key must equal
              THIS app's fingerprint of the same response's key bytes —
              disagreement means the response is internally inconsistent and
              is surfaced as the mismatch guidance, never silently ignored.
              independent audit 2026-09-27: the comparison goes through
              serverFingerprintMatches (the server value is 16 LOWERCASE hex
              chars, the display fingerprint is 32 UPPERCASE space-grouped —
              the old strict string compare could never be equal and fired
              the alert on every honest pairing). false = valid-but-different
              → alert; null = absent/invalid → treated as absent (no alert). */}
          {(() => {
            const match = serverFingerprintMatches(
              lookup.wrap_pub_key,
              typeof lookup.wrap_key_fingerprint === "string" ? lookup.wrap_key_fingerprint : "",
            );
            return match === false ? (
              <Text style={{ color: t.colors.error, fontSize: 12, lineHeight: 18 }} accessibilityRole="alert">
                {tr("share.mismatchTitle")}: {tr("share.mismatchBody")}
              </Text>
            ) : null;
          })()}
          <Text style={themed.footnote}>
            {tr("share.fingerprintNote", { fingerprint: therapistKeyFingerprint(lookup.wrap_pub_key) })}
          </Text>
          <Text style={themed.footnote}>{tr("share.disclosure")}</Text>
          <PrimaryButton
            label={tr("share.shareWithName", { name: lookup.display_name })}
            onPress={confirmGrant}
            disabled={busy}
          />
          <GhostButton
            label={tr("common.cancel")}
            disabled={busy}
            onPress={() => { setLookup(null); setCode(""); }}
          />
        </View>
      )}

      {sharingAvailable === true && pending && (
        <View style={[styles.reauthCard, { backgroundColor: t.colors.cardDeep, borderRadius: t.radius.lg }]}>
          <Text style={[styles.reauthTitle, { color: t.colors.text }]}>
            {pending.kind === "grant"
              ? tr("share.reauthGrantTitle", { name: pending.lookup.display_name })
              : pending.kind === "shareVoice"
                ? tr("share.reauthShareVoiceTitle", { name: pending.name })
                : tr("share.reauthRevokeTitle")}
          </Text>
          <TextInput
            style={themed.input}
            placeholder={tr("common.passwordPlaceholder")}
            placeholderTextColor={t.colors.placeholder}
            secureTextEntry
            value={password}
            onChangeText={setPassword}
            accessibilityLabel={tr("common.passwordConfirmA11y")}
            textContentType="password"
          />
          <PrimaryButton
            label={busy ? tr("common.verifying") : tr("common.confirmWithPassword")}
            onPress={confirmWithPassword}
            disabled={!password}
            danger={pending.kind === "revoke"}
            accessibilityLabel={tr("common.confirmWithPassword")}
          />
          <GhostButton
            label={tr("common.cancel")}
            disabled={busy}
            onPress={() => { setPending(null); setPassword(""); }}
          />
        </View>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  card: { padding: 16, gap: 8 },
  cardTitle: { fontSize: 15, fontWeight: "600" },
  reauthCard: { padding: 16, gap: 12 },
  reauthTitle: { fontSize: 15, fontWeight: "600", lineHeight: 20 },
});
