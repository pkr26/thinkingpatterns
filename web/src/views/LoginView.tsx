/**
 * Patient sign-in and registration with client-side key derivation.
 *
 * Passwords remain local; only derived verifiers cross the network. New
 * accounts wrap a random data key in a v2 envelope. Existing v1 accounts keep
 * their original derivation. Transient key material is erased on failure.
 * Registration records an affirmative age attestation without a birth date.
 */
import { useLayoutEffect, useRef, useState } from "react";
import { ApiError, api, auth, clearSession, MINIMUM_AGE_ATTESTATION, sessionAbortSignal, setSession, type TokenResponse } from "../api/client";
import { displayError } from "../errors";
import { deriveMasterKey, fromBase64, toBase64, zeroize, KDF_ITERATIONS, type Bytes } from "../crypto/core";
import { createRegistrationEnvelope, isKnownKeyScheme, unwrapEnvelope, validateKdfParams } from "../crypto/envelope";
import { derivePatientKeys, type PatientKeys } from "../crypto/keys";
import { randomBytes } from "../platform";
import { t } from "../strings";
import { vault } from "../vault";
import { Button, Card, Checkbox, ErrorBanner, Field, Logo, Note } from "../ui";

/** Mirrors the backend's USERNAME_PATTERN (schemas.py): honest client-side
 *  validation so the server's validation_error never surprises anyone. */
const USERNAME_PATTERN = /^[a-zA-Z0-9_.-]{3,64}$/;
/**
 * Server account ids are 32-hex (uuid4().hex). The login response is hostile-server-controllable
 * text like any other server payload: a malformed id must never reach the vault owner binding or
 * storage keys.
 */
const USER_ID_PATTERN = /^[0-9a-f]{32}$/;
const PASSWORD_MIN = 12;

export interface LoginSuccess {
  userId: string;
  username: string;
}

/** Use the same password policy as the mobile client. */
const COMMON_PASSWORD_WORDS = [
  "fathom",
  "password", "qwerty", "123456", "12345678", "123456789", "letmein",
  "iloveyou", "welcome", "admin", "monkey", "dragon", "sunshine",
  "princess", "football", "baseball", "master", "abc123", "111111",
  "mindpattern", "journal",
];

/**
 * M-W5: policy copy resolves through the t() catalog so a Spanish device reads its own password
 * rules.
 */
export function passwordPolicyError(password: string): string | null {
  if (password.length < PASSWORD_MIN) return t("login.policyMinWeb", { min: PASSWORD_MIN });
  if (password.length < 16) {
    const variety =
      (/[a-z]/.test(password) ? 1 : 0)
      + (/[A-Z]/.test(password) ? 1 : 0)
      + (/[0-9]/.test(password) ? 1 : 0)
      + (/[^a-zA-Z0-9]/.test(password) ? 1 : 0);
    if (variety < 3) return t("login.policyVarietyWeb");
  }
  const lowered = password.toLowerCase();
  if (
    COMMON_PASSWORD_WORDS.some((word) => lowered.includes(word))
    || /^(.)\1+$/.test(password)
    || /^(0123|1234|2345|3456|4567|5678|6789|qwer|asdf|zxcv)/i.test(password)
  ) {
    return t("login.policyCommonWeb");
  }
  return null;
}

/** Visual strength (1–4) for the registration meter — display-only; the
 *  enforceable contract stays passwordPolicyError above. */
function strengthOf(password: string): 0 | 1 | 2 | 3 | 4 {
  if (password.length === 0) return 0;
  if (password.length < PASSWORD_MIN) return 1;
  if (passwordPolicyError(password) !== null) return 2;
  if (password.length < 16) return 3;
  return 4;
}

/** Adopt a successful token response: install the session, hand the keys
 *  to the vault (which zeroizes the master key), or wipe everything. */
function validateTokenResponse(token: TokenResponse): void {
  if (!token || typeof token.token !== "string" || !token.token.trim() ||
      typeof token.user_id !== "string" || !USER_ID_PATTERN.test(token.user_id) ||
      typeof token.role !== "string" || !token.role ||
      !Number.isSafeInteger(token.expires_in) || token.expires_in <= 0) {
    vault.lock();
    clearSession();
    throw new ApiError(0, "Invalid sign-in response", "invalid_token_response");
  }
}

const adoptionMessages = {
  "therapist-role": "login.therapistRoleWeb",
  "unsupported-scheme": "login.keySchemeUnsupportedWeb",
} as const;
type AdoptionResult = "ok" | keyof typeof adoptionMessages;
async function adoptSession(keys: PatientKeys, token: TokenResponse, username: string, onSuccess: (s: LoginSuccess) => void | Promise<void>): Promise<AdoptionResult> {
  if (token.role !== "user") {
    // Clear any preinstalled session if the account role cannot use the patient app.
    zeroize(keys.authKey, keys.dataKey, keys.masterKey);
    vault.lock();
    clearSession();
    return "therapist-role";
  }
  const unsupportedScheme = token.key_scheme !== undefined && !isKnownKeyScheme(token.key_scheme);
  if (unsupportedScheme) {
    zeroize(keys.authKey, keys.dataKey, keys.masterKey);
    vault.lock();
    clearSession();
    return "unsupported-scheme";
  }
  // expires_in rides along: the client schedules the proactive lockDown slightly before the token
  // dies, instead of discovering expiry as a 401 mid-write.
  setSession(token.token, token.user_id, username, token.expires_in);
  const signal = sessionAbortSignal();
  vault.unlock(keys, token.user_id); // zeroizes masterKey
  let abortAdoption: (() => void) | null = null;
  try {
    if (!signal || signal.aborted) throw new ApiError(0, "session ended");
    const retired = new Promise<never>((_resolve, reject) => {
      abortAdoption = () => reject(new ApiError(0, "session ended"));
      signal.addEventListener("abort", abortAdoption, { once: true });
    });
    // Observe both branches even if the callback throws or retires this
    // session synchronously before Promise.race can be constructed.
    void retired.catch(() => undefined);
    if (signal.aborted) throw new ApiError(0, "session ended");
    const adoption = Promise.resolve(onSuccess({ userId: token.user_id, username }));
    void adoption.catch(() => undefined);
    if (signal.aborted) throw new ApiError(0, "session ended");
    await Promise.race([adoption, retired]);
    return "ok";
  } catch (error) {
    // Resource notifications may synchronously install a successor. Clear
    // only this session, then recheck before touching its exact vault keys.
    if (signal && sessionAbortSignal() === signal) clearSession();
    const currentSignal = sessionAbortSignal();
    if ((currentSignal === null || currentSignal === signal) && vault.isUnlocked() && vault.ownerUserId() === token.user_id) {
      const currentKeys = vault.get();
      if (currentKeys.authKey === keys.authKey && currentKeys.dataKey === keys.dataKey && (sessionAbortSignal() === null || sessionAbortSignal() === signal)) vault.lock();
    }
    throw error;
  } finally {
    if (signal && abortAdoption) signal.removeEventListener("abort", abortAdoption);
  }
}

/**
 * V2 unlock half: a key_scheme "v2" account's data key is NOT the HKDF data label — it is the
 * random key inside the envelope. Fetch the envelope, unwrap it under the SAME master the login
 * verifier proved, and swap it in for the (now wrong) derived label. Any failure leaves NOTHING
 * behind: no session, no keys — an envelope that does not open under the just-proven password is a
 * tampered or inconsistent server state, never something to paper over with the v1 derivation.
 *
 * The unwrap HONORS the envelope's declared kdf_params — when the account declares a NON-default
 * pbkdf2-sha256 iteration count, the KEK master is re-derived at exactly that count (the params and
 * the KEK from one source); when the params name an algorithm this build cannot derive (argon2id —
 * no native WebCrypto Argon2), the answer is the explicit unsupported-params outcome so the caller
 * says THAT, never a misleading invalid-credentials-shaped envelope failure. The pre-login salt
 * lookup deliberately does not echo params (backend existence oracle), so the verifier-side derive
 * keeps the pinned default — the declared params are honored the moment they become visible.
 */
type EnvelopeAdoption = "ok" | "unsupported-params" | "failed";
async function adoptEnvelopeDataKey(
  password: string,
  keys: PatientKeys,
  saltB64: string,
  username: string,
  ownsSession: () => boolean,
): Promise<EnvelopeAdoption> {
  try {
    const envelope = await api.keyEnvelope();
    if (envelope.key_scheme !== "v2" || typeof envelope.wrapped_data_key !== "string") {
      throw new Error("not a v2 envelope");
    }
    // The envelope's salt must be the salt the master key was derived from
    // (a mismatched server answer cannot open the envelope by construction).
    if (envelope.salt !== saltB64) {
      throw new Error("envelope salt mismatch");
    }
    const params = validateKdfParams(envelope.kdf_params);
    if (params.algorithm !== "pbkdf2-sha256") {
      zeroize(keys.authKey, keys.dataKey, keys.masterKey);
      if (ownsSession()) vault.lock();
      return "unsupported-params";
    }
    const salt = fromBase64(saltB64);
    // The declared count differs from the verifier-side derive: re-derive
    // the master AT the declared count (mobile's unwrapSessionDataKey
    // rule). The re-derivation is zeroized as soon as the KEK consumed it.
    let master: Bytes = keys.masterKey;
    let rederived: Bytes | null = null;
    if (params.iterations !== KDF_ITERATIONS) {
      rederived = await deriveMasterKey(password, salt, params.iterations);
      master = rederived;
    }
    let unwrapped: Bytes;
    try {
      unwrapped = await unwrapEnvelope(master, salt, username, envelope.wrapped_data_key, params);
    } finally {
      if (rederived) zeroize(rederived);
    }
    zeroize(salt, keys.dataKey);
    keys.dataKey = unwrapped;
    return "ok";
  } catch {
    zeroize(keys.authKey, keys.dataKey, keys.masterKey);
    if (ownsSession()) vault.lock();
    return "failed";
  }
}

export function LoginView(props: { onSuccess: (success: LoginSuccess) => void | Promise<void> }): React.JSX.Element {
  const [mode, setMode] = useState<"signin" | "register">("signin");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  // The DPIA-required age gate: an honest self-declaration — the register action stays disabled
  // until the box is ticked. Nothing is stored beyond the existing registration flow (no extra
  // data, no extra request): the checkbox is UI state only, reset with the other fields on a mode
  // switch.
  const [ageConfirmed, setAgeConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const viewLifetime = useRef<object | null>(null);
  const temporarySession = useRef<AbortSignal | null>(null);
  useLayoutEffect(() => {
    viewLifetime.current = {};
    return () => {
      viewLifetime.current = null;
      const signal = temporarySession.current;
      temporarySession.current = null;
      if (signal !== null && sessionAbortSignal() === signal) clearSession();
    };
  }, []);

  const switchMode = (next: "signin" | "register"): void => {
    setMode(next);
    setPassword("");
    setConfirm("");
    setAgeConfirmed(false);
    setError("");
  };

  const describeError = (err: unknown): string => {
    if (err instanceof ApiError) {
      if (err.code === "invalid_token_response") return t("login.invalidResponseWeb");
      if (err.code === "invalid_credentials") return t("login.invalidCredentialsWeb");
      if (mode === "register" && err.code === "conflict") return t("login.usernameTakenWeb");
      if (err.code === "rate_limited" && err.retryAfterMs !== undefined) {
        const seconds = Math.max(1, Math.round(err.retryAfterMs / 1000));
        return t("login.rateLimitedWeb", { seconds });
      }
      return displayError(err, t("login.genericWeb"));
    }
    return t("login.genericWeb");
  };

  const submit = async (): Promise<void> => {
    const view = viewLifetime.current;
    if (view === null) return;
    setError("");
    if (!USERNAME_PATTERN.test(username)) {
      setError(t("login.usernameRuleWeb"));
      return;
    }
    if (mode === "register") {
      // The age gate's own guard (defense-in-depth under the disabled
      // button — a synthetic submit path cannot skip the declaration).
      if (!ageConfirmed) {
        setError(t("login.ageGateNeeded"));
        return;
      }
      const policy = passwordPolicyError(password);
      if (policy) {
        setError(policy);
        return;
      }
      if (confirm !== password) {
        setError(t("login.pwMismatchWeb"));
        return;
      }
    } else if (password.length === 0) {
      setError(t("login.enterPwWeb"));
      return;
    }
    const startingSession = sessionAbortSignal();
    const ownsView = () => viewLifetime.current === view;
    const retired = Symbol();
    const assertCurrent = () => {
      if (!ownsView() || sessionAbortSignal() !== startingSession) throw retired;
    };
    setBusy(true);
    try {
      if (mode === "signin") {
        const { salt } = await auth.saltFor(username);
        assertCurrent();
        const keys = await derivePatientKeys(await deriveMasterKey(password, fromBase64(salt)));
        let token: TokenResponse;
        try {
          assertCurrent();
          token = await auth.login(username, toBase64(keys.authKey));
          assertCurrent();
          validateTokenResponse(token);
        } catch (err) {
          zeroize(keys.authKey, keys.dataKey, keys.masterKey);
          throw err;
        }
        // Fetch the v2 envelope with the temporary session and unwrap the account’s data key before
        // adopting it. Legacy accounts use the derived key.
        if (token.key_scheme === "v2") {
          setSession(token.token, token.user_id, username, token.expires_in);
          const temporary = sessionAbortSignal();
          temporarySession.current = temporary;
          const ownsSession = () => ownsView() && !!temporary && !temporary.aborted && sessionAbortSignal() === temporary;
          const adoption = await adoptEnvelopeDataKey(password, keys, salt, username, ownsSession);
          if (temporarySession.current === temporary) temporarySession.current = null;
          if (!ownsSession()) {
            zeroize(keys.authKey, keys.dataKey, keys.masterKey);
            return;
          }
          if (adoption !== "ok") {
            clearSession();
            setError(t(adoption === "unsupported-params" ? "login.kdfUnsupportedWeb" : "login.envelopeUnlockWeb"));
            return;
          }
        }
        const adoption = await adoptSession(keys, token, username, props.onSuccess);
        if (adoption !== "ok") {
          setError(t(adoptionMessages[adoption]));
          return;
        }
      } else {
        const saltBytes = randomBytes(16);
        const saltB64 = toBase64(saltBytes);
        const keys = await derivePatientKeys(await deriveMasterKey(password, saltBytes));
        let derivedDataKey: Bytes | null = keys.dataKey;
        let token: TokenResponse;
        try {
          // V2 DEFAULT for new accounts: the data key is a random 32 bytes wrapped under the
          // password-derived KEK — the derived data label is drawn only to be discarded (the master
          // key still feeds the auth verifier and, for v1 servers, the legacy path). Registration
          // carries kdf_params + the 60-byte wrapped_data_key together.
          const envelope = await createRegistrationEnvelope(keys.masterKey, saltBytes, username);
          // The REGISTER RESPONSE is the only authority on which scheme was stored. Hold the
          // derived v1 label until the server ECHOES key_scheme "v2" — a backend that ignored the
          // envelope fields (older server, hostile mirror) stored no wrapped_data_key, and adopting
          // the random key anyway would seal every entry under a key no unlock path can ever
          // reproduce. The login path's documented ambiguity defense, mirrored here.
          keys.dataKey = envelope.dataKey;
          assertCurrent();
          token = await auth.register(username, saltB64, toBase64(keys.authKey), MINIMUM_AGE_ATTESTATION, {
            kdfParams: envelope.kdfParams as unknown as Record<string, unknown>,
            wrappedDataKeyB64: envelope.wrappedDataKeyB64,
          });
          assertCurrent();
          validateTokenResponse(token);
          if (token.key_scheme === "v2") {
            zeroize(derivedDataKey); // the derived label is dead weight now
          } else {
            // No v2 echo: v1 semantics — restore the derived label and
            // discard the random key the server never stored.
            zeroize(keys.dataKey);
            keys.dataKey = derivedDataKey;
          }
          derivedDataKey = null; // erased or transferred back to the owned key set
        } catch (err) {
          zeroize(keys.authKey, keys.dataKey, keys.masterKey, derivedDataKey);
          throw err;
        }
        const adoption = await adoptSession(keys, token, username, props.onSuccess);
        if (adoption !== "ok") {
          setError(t(adoptionMessages[adoption]));
          return;
        }
      }
    } catch (err) {
      if (ownsView() && err !== retired) setError(describeError(err));
    } finally {
      if (ownsView()) setBusy(false);
    }
  };

  const strength = strengthOf(password);
  const strengthLabel = strength === 0 ? "" : t(`login.strength${strength}`);

  return (
    <div className="login-wrap">
      <div className="login-hero">
        <Logo size={56} />
        <span className="login-hero__title">Fathom</span>
        <span className="login-hero__tagline">{t("login.brandTagline")}</span>
      </div>
      <Card title={mode === "signin" ? t("login.webSignInTitle") : t("login.webRegisterTitle")}>
        {/* A real form: Enter submits (the old card omitted it). The
            visible action stays a plain Button; this hidden native submit
            is what Enter activates — never tabbable, never clickable. */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy) void submit();
          }}
          style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)" }}
        >
          <button type="submit" tabIndex={-1} aria-hidden="true" style={{ position: "absolute", left: -9999, width: 1, height: 1, opacity: 0 }} />
          <Field label={t("login.webUsername")} value={username} onChange={setUsername} autoComplete="username" placeholder={t("login.webUsernamePlaceholder")} />
          {/*
            * No password placeholder: bullet-run placeholders read as a SAVED password at a glance
            * — the visible label is the only cue.
            */}
          <Field label={t("login.webPassword")} value={password} onChange={setPassword} type="password" autoComplete={mode === "signin" ? "current-password" : "new-password"} />
          {mode === "register" && (
            <>
              {/*
                * The meter rates the PASSWORD field, so it sits directly beneath it — under
                * "Confirm password" it looked like feedback for the wrong input.
                */}
              {strength > 0 && (
                <div className="strength" role="status" aria-label={t("login.strengthA11y", { level: strengthLabel })}>
                  <span className={`strength__bar${strength === 1 ? " strength__bar--1" : strength === 2 ? " strength__bar--2" : strength === 3 ? " strength__bar--3" : " strength__bar--4"}`} />
                  <span className={`strength__bar${strength >= 2 ? strength === 2 ? " strength__bar--2" : strength === 3 ? " strength__bar--3" : " strength__bar--4" : ""}`} />
                  <span className={`strength__bar${strength >= 3 ? (strength === 3 ? " strength__bar--3" : " strength__bar--4") : ""}`} />
                  <span className={`strength__bar${strength === 4 ? " strength__bar--4" : ""}`} />
                  <span className="note note--muted" style={{ whiteSpace: "nowrap" }}>{strengthLabel}</span>
                </div>
              )}
              <Field label={t("login.webConfirm")} value={confirm} onChange={setConfirm} type="password" autoComplete="new-password" />
              <Note>{t("login.webRegisterNote")}</Note>
              {/*
                * DPIA age gate: an honest self-declaration — 18+, per the DPIA's design (per-
                * jurisdiction guardian consent is an operator/policy matter, not an app control).
                * The server records only the versioned confirmation and its server-side timestamp.
                */}
              <Checkbox checked={ageConfirmed} onChange={setAgeConfirmed}>{t("login.ageGate")}</Checkbox>
            </>
          )}
          <ErrorBanner message={error} />
          <Button
            label={busy ? t("settings.working") : mode === "signin" ? t("login.webSignInTitle") : t("login.webCreateJournal")}
            onPress={() => void submit()}
            disabled={busy || (mode === "register" && !ageConfirmed)}
            block
          />
          <Button label={mode === "signin" ? t("login.webCreateAccount") : t("login.webHaveAccount")} onPress={() => switchMode(mode === "signin" ? "register" : "signin")} small variant="ghost" block />
        </form>
        <Note tone="muted">{t("login.webNeverLeaves")}</Note>
      </Card>
    </div>
  );
}
