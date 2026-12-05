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
import { assertLocalWritesAllowed, localWriteScopeEpoch, subscribeLocalWriteScope } from "../localWriteGuard";

type PendingAction =
  | { kind: "grant"; code: string; lookup: PairingLookup }
  | { kind: "revoke"; consentId: string }
  // Share-voice toggle: a scope change on a live grant — verifier-gated through the same
  // typed-password card. The therapist's display name rides along for the card's title.
  | { kind: "shareVoice"; consentId: string; enabled: boolean; name: string }
  | null;

/**
 * The sharing-disclosure version this app renders. The current copy names journal entries,
 * patterns/insights, all wellbeing measures (PHQ-9, GAD-7, and PHQ-2) and the caseload summaries.
 * The server echoes its own current version in GET /meta (sharing_disclosure_version) and rejects a
 * grant whose reviewed disclosure is stale with 409 disclosure_outdated — the screen compares the
 * two BEFORE offering the grant card, so the person never spends a password proof and a key wrap on
 * a consent that cannot land.
 *
 * NOTE: both sides pin the exported client constant (client.ts SHARING_DISCLOSURE_VERSION, server
 * consents.py), and the sanitized code allowlist carries disclosure_outdated — the 409 branch below
 * is belt-and-braces for a server that moves first.
 */

/**
 * True when the 409 is specifically the disclosure gate. The sanitized code allowlist in client.ts
 * carries disclosure_outdated; the detail-string fallback stays as belt-and-braces for older
 * builds.
 */
function isDisclosureOutdated(err: unknown): boolean {
  if (!(err instanceof ApiError) || err.status !== 409) return false;
  if ((err.code as string | undefined) === "disclosure_outdated") return true;
  return typeof err.message === "string" && err.message.toLowerCase().includes("disclosure");
}

/**
 * A granted/revoked-at timestamp renders through the locale date format, not a raw ISO slice —
 * `iso.slice(0, 10)` leaked UTC (wrong day for non-UTC evenings) and read like machine output in a
 * disclosure row. Garbage input falls back to the raw string (the formatEntryDate discipline).
 */
const dayOf = (iso: string): string => {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleDateString(dateLocaleTag(), { year: "numeric", month: "long", day: "numeric" });
};

/** Display only a well-formed six-digit pairing checksum returned by the server. */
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
  const currentCode = useRef("");
  const draftOwner = useRef<string | null>(null);
  const [consents, setConsents] = useState<ListedConsent[]>([]);
  /**
   * A FAILED consents load is "unknown", not "not sharing" — this screen is where a revoke gets
   * verified, so the empty-state copy must only ever follow a successful empty answer.
   */
  const [consentsFailed, setConsentsFailed] = useState(false);
  const [consentsPending, setConsentsPending] = useState(true);
  const [code, setCode] = useState("");
  const [lookup, setLookup] = useState<PairingLookup | null>(null);
  const keyMismatch = lookup !== null && serverFingerprintMatches(
    lookup.wrap_pub_key,
    typeof lookup.wrap_key_fingerprint === "string" ? lookup.wrap_key_fingerprint : "",
  ) === false;
  const [pending, setPending] = useState<PendingAction>(null);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  /** Unknown is rendered as unavailable until the server explicitly opts in;
   * that prevents an old/misconfigured server from presenting a pairing flow
   * which will only fail later with a confusing 404/403. */
  const [sharingAvailable, setSharingAvailable] = useState<boolean | null>(null);
  /**
   * `null` also covers the INITIAL fetch, so the "Can't reach the server" error card used to flash
   * before the first answer arrived. This flag keeps "still checking" distinct from "the check
   * failed" — the error card renders only after a real failure.
   */
  const [metaPending, setMetaPending] = useState(true);
  /**
   * The server's disclosure version differs from the one this app's copy represents. No new grant
   * is offered while true; existing consents and revoking stay fully available.
   */
  const [disclosureStale, setDisclosureStale] = useState(false);

  const interactionScope = localWriteScopeEpoch();
  const ownsInteraction = () => mounted.current && interactionScope === localWriteScopeEpoch();
  const updateCode = useCallback((value: string) => {
    if (value.trim() !== currentCode.current.trim()) setLookup(null);
    currentCode.current = value;
    setCode(value);
    if (value.trim()) draftOwner.current = vault.ownerUserId();
  }, []);
  const onDialogDecision = (decide: () => void) => {
    const lifetime = viewLifetime.current;
    return () => {
      if (!ownsInteraction() || lifetime !== viewLifetime.current) return;
      draftOwner.current = vault.ownerUserId();
      decide();
    };
  };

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
        // A new grant requires an explicit match with the terms this client presents.
        const serverVersion = (meta as { sharing_disclosure_version?: unknown } | undefined)
          ?.sharing_disclosure_version;
        setDisclosureStale(enabled && serverVersion !== SHARING_DISCLOSURE_VERSION);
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
      setPassword("");
      const owner = draftOwner.current;
      let keepDraft = false;
      if (owner !== null && owner === vault.ownerUserId()) {
        try { assertLocalWritesAllowed(owner); keepDraft = true; } catch { /* The account retired. */ }
      }
      if (!keepDraft) {
        draftOwner.current = null;
        setLookup(null);
        setPending(null);
        updateCode("");
      }
      refresh();
    });
    return () => {
      unsubscribe();
      mounted.current = false;
      viewLifetime.current += 1;
    };
  }, [refresh, updateCode]);

  const findTherapist = async () => {
    const pairingCode = code.trim();
    if (!ownsInteraction() || submitting.current || busy || sharingAvailable !== true || disclosureStale ||
        !pairingCode || pairingCode !== currentCode.current.trim()) return;
    const lifetime = viewLifetime.current;
    const current = () => ownsInteraction() && lifetime === viewLifetime.current && pairingCode === currentCode.current.trim();
    submitting.current = true;
    setBusy(true);
    try {
      const found = await api.pairingLookup(pairingCode);
      if (!current()) return;
      setLookup(found);
    } catch (err) {
      if (!current()) return;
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
    const pairingCode = code.trim();
    const currentPairing = () => pairingCode === currentCode.current.trim();
    if (!ownsInteraction() || !currentPairing() || !lookup || disclosureStale || keyMismatch) return;
    // Require an explicit fingerprint comparison on the confirmation step before sharing the key.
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
          onPress: onDialogDecision(() => {
            if (currentPairing()) Alert.alert(tr("share.mismatchTitle"), tr("share.mismatchBody"));
          }),
        },
        {
          text: tr("share.fingerprintsMatch"),
          onPress: onDialogDecision(() => {
            if (currentPairing()) setPending({ kind: "grant", code: pairingCode, lookup });
          }),
        },
      ],
    );
  };

  const askRevoke = (consent: ListedConsent) => {
    if (!ownsInteraction() || busy) return;
    Alert.alert(tr("share.revokeTitle", { name: consent.display_name }), tr("share.revokeBody"), [
      { text: tr("common.cancel"), style: "cancel" },
      {
        text: tr("share.stopSharing"),
        style: "destructive",
        onPress: onDialogDecision(() => setPending({ kind: "revoke", consentId: consent.id })),
      },
    ]);
  };

  /**
   * Share-voice toggle: explain, then gate the verifier call behind the typed-password card like
   * every other scope change on a live grant (web's Share view calls the same endpoint).
   */
  const askShareVoice = (consent: ListedConsent, enabled: boolean) => {
    if (!ownsInteraction() || busy) return;
    Alert.alert(
      tr("share.voiceTitle"),
      tr(enabled ? "share.voiceOnBody" : "share.voiceOffBody"),
      [
        { text: tr("common.cancel"), style: "cancel" },
        {
          text: tr("common.continue"),
          onPress: onDialogDecision(() =>
            setPending({ kind: "shareVoice", consentId: consent.id, enabled, name: consent.display_name })),
        },
      ],
    );
  };

  /** Every verifier-gated flow lands here: the action only runs after the
   *  typed password re-derives the vault's own auth key (the reauth.ts
   *  contract). */
  const confirmWithPassword = async () => {
    if (!ownsInteraction() || submitting.current || !pending || busy || !password || !vault.isUnlocked()) return;
    if (pending.kind === "grant" && (sharingAvailable !== true || disclosureStale)) return;
    submitting.current = true;
    const scope = interactionScope, owner = vault.ownerUserId(), lifetime = viewLifetime.current;
    const key = vault.isUnlocked() ? vault.get().dataKey : null;
    const current = () => mounted.current && lifetime === viewLifetime.current && scope === localWriteScopeEpoch() &&
      owner === vault.ownerUserId() && (key === null || (vault.isUnlocked() && vault.get().dataKey === key));
    setBusy(true);
    const done = () => { setBusy(false); setPending(null); setPassword(""); setLookup(null); updateCode(""); };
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
        // The server refused the grant because the disclosure this screen reviewed is no longer
        // current (409 disclosure_outdated). The password was RIGHT and nothing was shared —
        // dedicated calm copy instead of a generic conflict or a wrong-password dead end.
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

      {/*
        * Only AFTER the availability check actually failed — never during the initial fetch (the
        * flash read as an outage).
        */}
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
      {/*
        * Unknown status is never dressed up as the verified empty state — the note says the list
        * could not be loaded.
        */}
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
                : // A non-active row with no revoked_at (older servers) rendered "Stopped " with a dangling empty date — render the bare status instead.
                  consent.revoked_at
                  ? tr("share.stoppedOn", { date: dayOf(consent.revoked_at) })
                  : tr("share.stopped")}
            </Text>
          </Text>
          {consent.status === "active" && (
            <>
              {consent.disclosure !== SHARING_DISCLOSURE_VERSION && (
                <Text style={themed.footnote}>{tr("share.reviewGrant")}</Text>
              )}
              {/*
                * Share-voice: additive scope on the live grant; absent on older backends reads as
                * OFF, never guessed as on.
                */}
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

      {/*
        * The server's sharing-disclosure version differs from the one this app's copy represents —
        * show the calm "terms updated" state instead of a grant card that can only 409 after a
        * password proof and a key wrap. Existing sharing stays visible and revocable.
        */}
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
          {/*
            * SAS: the expectation rides BESIDE the pairing-code input — the user knows before
            * typing that a match code and a fingerprint must be compared out of band afterwards.
            */}
          <Text style={themed.footnote}>{tr("share.sasIntro")}</Text>
          <TextInput
            style={themed.input}
            value={code}
            onChangeText={value => { if (ownsInteraction()) updateCode(value); }}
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

      {sharingAvailable === true && !disclosureStale && lookup && !pending && (
        <View style={[styles.card, { backgroundColor: t.colors.card, borderRadius: t.radius.lg }]}>
          <Text style={[styles.cardTitle, { color: t.colors.text }]}>{lookup.display_name}</Text>
          {/*
            * SAS: the server-computed match code beside the locally computed fingerprint, with the
            * compare-out-of-band copy. Hidden when the server sent nothing valid (older servers) —
            * never guessed, never free-form.
            */}
          {validSas(lookup.sas) !== null && (
            <Text style={themed.footnote} accessibilityLabel={tr("share.sasNote", { sas: validSas(lookup.sas)! })}>
              {tr("share.sasNote", { sas: validSas(lookup.sas)! })}
            </Text>
          )}
          {/*
            * Compare the server’s claimed fingerprint with the one derived locally from the
            * returned wrap-key bytes.
            */}
          {keyMismatch && (
            <Text style={{ color: t.colors.error, fontSize: 12, lineHeight: 18 }} accessibilityRole="alert">
              {tr("share.mismatchTitle")}: {tr("share.mismatchBody")}
            </Text>
          )}
          <Text style={themed.footnote}>
            {tr("share.fingerprintNote", { fingerprint: therapistKeyFingerprint(lookup.wrap_pub_key) })}
          </Text>
          <Text style={themed.footnote}>{tr("share.disclosure")}</Text>
          <PrimaryButton
            label={tr("share.shareWithName", { name: lookup.display_name })}
            onPress={confirmGrant}
            disabled={busy || keyMismatch}
          />
          <GhostButton
            label={tr("common.cancel")}
            disabled={busy}
            onPress={() => { if (ownsInteraction()) updateCode(""); }}
          />
        </View>
      )}

      {sharingAvailable === true && pending && (pending.kind !== "grant" || !disclosureStale) && (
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
            onChangeText={value => { if (ownsInteraction()) setPassword(value); }}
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
