import { enrolledSession } from "./helpers/enrolledSession";
/**
 * App shell state machine: login -> unlock -> patients -> patient, and the
 * honest failure paths (role rejection at login is in views.test; here the
 * unlock failure and sign-out loop).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { publicSurface } from "./helpers/publicSurface";

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return {
    ...actual,
    auth: {
      meta: vi.fn(async () => ({ sharing_available: true })),
      saltFor: vi.fn(async () => ({ salt: "QUJDREVGR0hJSktMTU5P" })),
      login: vi.fn(async () => ({ token: "tok", user_id: "therapist-1", expires_in: 900, role: "therapist" })),
      logoutBearer: vi.fn(async () => null),
      registerTherapist: vi.fn(async () => ({ token: "tok", user_id: "therapist-1", expires_in: 900, role: "therapist" })),
    },
    api: {
      me: vi.fn(async () => ({
        username: "drportal",
        display_name: "Dr. Portal",
        wrap_pub_key: "P".repeat(124),
        wrap_key_blob: "KQ==",
      })),
      // 2026-09-26 audit M-P1: lockDown fires this best-effort before the
      // local teardown on every lock route (sign-out, idle, 401, bfcache).
      logout: vi.fn(async () => null),
      patients: vi.fn(async () => []),
      patientInsights: vi.fn(async () => ({
        phase: "baseline", active_days: 0, streak: 0, days_remaining: 30, blob: null, state_seq: 0,
      })),
      patientMeasures: vi.fn(async () => ({ measures: [], nextOffset: null })),
      patientEntries: vi.fn(async () => ({ entries: [], nextOffset: null })),
      notes: vi.fn(async () => ({ notes: [], nextOffset: null })),
      createNote: vi.fn(async () => ({})),
      updateNote: vi.fn(async () => ({})),
      deleteNote: vi.fn(async () => null),
      newPairingCode: vi.fn(async () => ({ code: "7X2KQM4N", expires_in: 900 })),
      totpSetup: vi.fn(async () => ({ secret_base32: "JBSWY3DPEHPK3PXP", otpauth_uri: "otpauth://totp/Fathom:test" })),
      totpEnable: vi.fn(async () => ({ session: enrolledSession, backup_codes: ["ABCDE12345", "FGHIJ67890"] })),
    },
  };
});

vi.mock("../src/crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/crypto")>();
  const decryptNoteMock = vi.fn(async () => "");
  return {
    ...actual,
    deriveMasterKey: vi.fn(async () => new Uint8Array(32)),
    // Audit fix P-1 (2026-09-20): the verifier is raw bytes (base64 derived
    // only at the send); key generation returns the sealed blob directly.
    derivePortalKeys: vi.fn(async () => ({
      authKey: new Uint8Array(32),
      wrapKek: new Uint8Array(32),
      noteKey: new Uint8Array(32),
      noteKeyV2: new Uint8Array(32),
    })),
    generateTherapistKeyPair: vi.fn(async () => ({
      publicKeySpkiB64: "P".repeat(124),
      wrapKeyBlobB64: "SEALED==",
    })),
    unlockWrapPrivateKey: vi.fn(async () => ({ algorithm: { name: "ECDH" } })),
    unlockWrapPrivateKeyWithNotesKey: vi.fn(async () => ({
      privateKey: { algorithm: { name: "ECDH" } } as unknown as CryptoKey,
      noteKeyV2: new Uint8Array(32),
    })),
    unwrapPatientDataKey: vi.fn(async () => new Uint8Array(32)),
    decryptInsights: vi.fn(async () => ({ stats: { patterns: [] } })),
    decryptEntry: vi.fn(async () => ({ text: "" })),
    encryptNote: vi.fn(async () => ({ blobB64: "S==" })),
    decryptNote: decryptNoteMock,
    decryptNoteAny: vi.fn(async (...args: unknown[]) =>
      decryptNoteMock(...(args.slice(1) as Parameters<typeof decryptNoteMock>)),
    ),
  };
});

const { api, auth, ApiError, clearSession, hasSession } = await import("../src/api");
const { App } = await import("../src/App");
const { render, flush, textOf, press, typeInto } = await import("./helpers/rtr");

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
  clearSession();
  window.location.hash = "";
});

it("shows exact initial, unlocked and signed-out shell output", async () => {
  const root = await render(<App />);
  await flush(); expect(textOf(root)).toContain("Sign in");
  expect(publicSurface(root.toJSON())).toMatchSnapshot("initial sign-in shell");
  await typeInto(root,"Username","drportal"); await typeInto(root,"Password","pw"); await press(root,"Sign in");
  await vi.waitFor(() => {
    expect(textOf(root)).toContain("Patients — Dr. Portal");
    expect(root.root.findAllByProps({ "data-testid": "key-fingerprint" })).toHaveLength(1);
  });
  expect(publicSurface(root.toJSON())).toMatchSnapshot("unlocked caseload shell");
  await press(root,"Sign out"); await flush();
  expect(publicSurface(root.toJSON())).toMatchSnapshot("signed-out shell and key custody notice");
});

it("preserves historical note custody through adoption and wipes every provider-held key at sign-out", async () => {
  const real = await vi.importActual<typeof import("../src/crypto")>("../src/crypto");
  const provider = vi.mocked(await import("../src/crypto"));
  const legacy=new Uint8Array(32).fill(3),wrap=new Uint8Array(32).fill(2),active=new Uint8Array(32).fill(42),historical=new Uint8Array(32).fill(7),identity=new Uint8Array(32).fill(9);
  provider.derivePortalKeys.mockResolvedValueOnce({authKey:new Uint8Array(32).fill(1),wrapKek:wrap,noteKey:legacy});
  provider.unlockWrapPrivateKeyWithNotesKey.mockResolvedValueOnce({privateKey:{} as CryptoKey,noteKeyV2:identity});
  const ring=vi.spyOn(provider,"openNotesKeyring").mockResolvedValueOnce({active,historical:[historical]});
  vi.mocked(api.me).mockResolvedValueOnce({username:"drportal",display_name:"Dr. Portal",wrap_pub_key:"public",wrap_key_blob:"sealed",notes_keyring_blob:"sealed-custody",custody_version:4});
  const patient={user_id:"custody-patient",username:"custodypatient",status:"revoked",granted_at:"2026-09-01",revoked_at:"2026-09-02",ephemeral_pub:null,wrapped_key:null};
  const old=await real.encryptNote(historical,"therapist-1",patient.user_id,"old","Older clinical custody note");
  const previousIdentity=await real.encryptNote(identity,"therapist-1",patient.user_id,"identity","Preserved identity custody note");
  vi.mocked(api.patients).mockResolvedValueOnce([patient]);
  vi.mocked(api.notes).mockResolvedValueOnce({notes:[old,previousIdentity].map((row,index)=>({id:`saved-${index}`,client_note_id:row.clientNoteId,blob:row.blobB64,created_at:"2026-09-01",updated_at:"2026-09-01",version:1,pattern_pid:null})),nextOffset:null});
  const open=provider.decryptNoteAny;open.mockImplementationOnce(real.decryptNoteAny).mockImplementationOnce(real.decryptNoteAny);
  try {
    const root=await login();await press(root,"Open my notes");
    await vi.waitFor(()=>expect(textOf(root)).toContain("Preserved identity custody note"));
    expect(textOf(root)).toContain("Older clinical custody note");
    expect(active).toEqual(new Uint8Array(32).fill(42));expect(historical).toEqual(new Uint8Array(32).fill(7));expect(identity).toEqual(new Uint8Array(32).fill(9));
    await press(root,"Sign out");await flush();
    for(const held of [legacy,wrap,active,historical,identity])expect(held).toEqual(new Uint8Array(32));
  } finally {ring.mockRestore();}
});

it("drops a late unlock's keys after the browser restores and locks the tab", async () => {
  const provider=vi.mocked(await import("../src/crypto"));
  const note=new Uint8Array(32).fill(7),wrap=new Uint8Array(32).fill(9),identity=new Uint8Array(32).fill(11);
  provider.derivePortalKeys.mockResolvedValueOnce({authKey:new Uint8Array(32).fill(1),wrapKek:wrap,noteKey:note});
  let release!: (value:{privateKey:CryptoKey;noteKeyV2:Uint8Array<ArrayBuffer>})=>void;
  provider.unlockWrapPrivateKeyWithNotesKey.mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
  const root=await login();await flush();
  try {
    await act(async()=>window.dispatchEvent({type:"pageshow",persisted:true} as unknown as Event));await flush();
    expect(textOf(root)).toContain("Restored from the browser cache — sign in again.");
    release({privateKey:{} as CryptoKey,noteKeyV2:identity});await flush(10);
    expect(textOf(root)).not.toContain("Patients — Dr. Portal");expect(hasSession()).toBe(false);
    for(const held of [note,wrap,identity])expect(held).toEqual(new Uint8Array(32));
    expect(publicSurface(root.toJSON())).toMatchSnapshot("restored tab remains locked after a late unlock");
  } finally {release({privateKey:{} as CryptoKey,noteKeyV2:identity});await flush();}
});

it("rejects an obsolete chart lookup after a newer browser-history lookup completes", async () => {
  const first={user_id:"old-route",username:"obsoletepatient",status:"revoked",granted_at:"2026-09-01",revoked_at:"2026-09-02",ephemeral_pub:null,wrapped_key:null};
  const second={...first,user_id:"new-route",username:"currentpatient"};
  const root=await login();await flush();
  let release!:(rows:typeof first[])=>void;
  const lookup=vi.mocked(api.patients);lookup.mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;})).mockResolvedValueOnce([second]);
  window.location.hash="#/patient/old-route";await act(async()=>window.dispatchEvent(new Event("popstate")));await flush();
  try {
    window.location.hash="#/patient/new-route";await act(async()=>window.dispatchEvent(new Event("hashchange")));await flush(8);
    expect(textOf(root)).toContain("currentpatient");
    release([first]);await flush(8);expect(textOf(root)).toContain("currentpatient");expect(textOf(root)).not.toContain("obsoletepatient");
    window.location.hash="#/patients";await act(async()=>window.dispatchEvent(new Event("popstate")));await flush(8);
    expect(textOf(root)).toContain("Patients — Dr. Portal");expect(textOf(root)).not.toContain("That patient is not available to this account.");
  } finally {release([first]);await flush();}
});

async function login() {
  const root = await render(<App />);
  await typeInto(root, "Username", "drportal");
  await typeInto(root, "Password", "pw");
  await press(root, "Sign in");
  await flush();
  return root;
}

describe("App", () => {
  it("blocks an existing unenrolled clinician before any patient or caseload request until MFA setup finishes", async () => {
    vi.mocked(auth.login).mockResolvedValueOnce({ token: "tok", user_id: "therapist-1", expires_in: 900, role: "therapist", mfa_enrollment_required: true });
    const root = await render(<App />);
    await typeInto(root, "Username", "drportal");
    await typeInto(root, "Password", "pw");
    await press(root, "Sign in");
    await flush();

    expect(textOf(root)).toContain("Set up two-factor authentication to continue");
    expect(textOf(root)).toContain("Patient data stays locked");
    expect(api.me).not.toHaveBeenCalled();
    expect(api.patients).not.toHaveBeenCalled();

    await typeInto(root, "Authenticator code", "123456");
    await press(root, "Enable two-factor authentication");
    await flush();
    expect(textOf(root)).toContain("ABCDE12345");
    expect(textOf(root)).not.toContain("JBSWY3DPEHPK3PXP");
    expect(textOf(root)).not.toContain("otpauth://");
    expect(api.me).not.toHaveBeenCalled();
    expect(api.patients).not.toHaveBeenCalled();

    await press(root, "I saved the codes — continue");
    await flush();
    expect(api.me).toHaveBeenCalledTimes(1);
    expect(api.patients).toHaveBeenCalledTimes(1);
    expect(textOf(root)).toContain("Patients — Dr. Portal");
  });

  it("revokes the newly minted bearer when mandatory MFA enrollment is cancelled", async () => {
    vi.mocked(auth.login).mockResolvedValueOnce({ token: "unenrolled-token", user_id: "therapist-1", expires_in: 900, role: "therapist", mfa_enrollment_required: true });
    const root = await render(<App />);
    await typeInto(root, "Username", "drportal");
    await typeInto(root, "Password", "pw");
    await press(root, "Sign in");
    await flush();

    await press(root, "Cancel and sign out");
    await flush();
    expect(auth.logoutBearer).toHaveBeenCalledWith(expect.any(String), "unenrolled-token");
    expect(hasSession()).toBe(false);
    expect(api.me).not.toHaveBeenCalled();
    expect(api.patients).not.toHaveBeenCalled();
    expect(textOf(root)).toContain("Sign in");
  });

  it("routes a newly registered clinician straight into the same blocking MFA enrollment", async () => {
    vi.mocked(auth.registerTherapist).mockResolvedValueOnce({ token: "tok", user_id: "therapist-1", expires_in: 900, role: "therapist", mfa_enrollment_required: true });
    const root = await render(<App />);
    await press(root, "Create a therapist account instead");
    await flush();
    await typeInto(root, "Your name", "Dr. New");
    await typeInto(root, "Username", "drnew");
    await typeInto(root, "Password", "Strong!pass123");
    await typeInto(root, "Repeat password", "Strong!pass123");
    const age = root.root.findAllByType("input").find((node) => node.props.type === "checkbox")!;
    await act(async () => { age.props.onChange({ target: { checked: true } }); });
    await press(root, "Create account");
    await flush();

    expect(auth.registerTherapist).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ age_attestation: "minimum_age_confirmed_v1" }),
    );
    expect(textOf(root)).toContain("Set up two-factor authentication to continue");
    expect(api.me).not.toHaveBeenCalled();
    expect(api.patients).not.toHaveBeenCalled();
  });

  it("logs in, unlocks the sharing key, and lands on Patients", async () => {
    const root = await login();
    expect(textOf(root)).toContain("Patients — Dr. Portal");
    expect(textOf(root)).toContain("No patients are sharing with you yet");
  });

  it("a failed key unlock returns to login with an honest message", async () => {
    const { unlockWrapPrivateKeyWithNotesKey } = vi.mocked(await import("../src/crypto"));
    const err = new Error("blob failed authentication");
    err.name = "TamperError";
    unlockWrapPrivateKeyWithNotesKey.mockRejectedValueOnce(err);
    const root = await login();
    await flush();
    expect(textOf(root)).toContain("could not be unlocked with this password");
    expect(textOf(root)).toContain("Sign in");
    // 2026-09-26 follow-up (portal N-3): this path runs AFTER a fresh 24 h
    // bearer was minted — dropping it from memory must also revoke it
    // server-side, like every other session end.
    expect(api.logout).toHaveBeenCalledTimes(1);
  });

  it("a non-tamper unlock failure reports the raw message", async () => {
    const { unlockWrapPrivateKeyWithNotesKey } = vi.mocked(await import("../src/crypto"));
    unlockWrapPrivateKeyWithNotesKey.mockRejectedValueOnce(new Error("network down"));
    const root = await login();
    await flush();
    expect(textOf(root)).toContain("network down");
  });

  it("post-login API failures render stable copy, never hostile server detail", async () => {
    const hostile = "<script>alert(1)</script> erreur interne";
    vi.mocked(api.me).mockRejectedValueOnce(new ApiError(500, hostile, "service_unavailable"));
    const root = await login();
    await flush();
    expect(textOf(root)).toContain("server is busy — try again");
    expect(textOf(root)).not.toContain(hostile);
  });

  it("opens a patient and comes back; sign out returns to login", async () => {
    vi.mocked(api.patients).mockResolvedValue([
      {
        user_id: "user-1",
        username: "patienta",
        status: "active",
        granted_at: "2026-09-01T00:00:00Z",
        revoked_at: null,
        ephemeral_pub: "E".repeat(124),
        wrapped_key: "W==",
      },
    ]);
    const root = await login();
    await flush();
    await press(root, "Open patterns");
    await flush();
    expect(textOf(root)).toContain("patienta");
    expect(textOf(root)).toContain("read-only");
    await press(root, "Back to patients");
    await flush();
    expect(textOf(root)).toContain("Connect a new patient");
    await press(root, "Sign out");
    await flush();
    expect(textOf(root)).toContain("Create a therapist account instead");
  });

  it("sign-out aborts the portal session, wipes raw keys, and clears the session-backed delta anchor (L-75 + 2026-09-26 round)", async () => {
    const crypto = vi.mocked(await import("../src/crypto"));
    const wrapKek = new Uint8Array(32).fill(7);
    const noteKey = new Uint8Array(32).fill(9);
    crypto.derivePortalKeys.mockResolvedValueOnce({ authKey: new Uint8Array(32), wrapKek, noteKey });
    vi.mocked(api.patients).mockResolvedValueOnce([
      {
        user_id: "user-1", username: "patienta", status: "active",
        granted_at: "2026-09-01T00:00:00Z", revoked_at: null,
        ephemeral_pub: "E".repeat(124), wrapped_key: "W==",
      },
    ]);
    window.sessionStorage.setItem("mindpattern.lastVisit.therapist-1.user-1", "2026-09-01T00:00:00.000Z");
    window.sessionStorage.setItem("mindpattern.lastVisit.other-therapist.user-9", "2026-09-01T00:00:00.000Z");
    const root = await login();
    await press(root, "Open patterns");
    await flush();
    // The wrap KEK's only job is the one-time unwrap of the private key:
    // it must be zeroed the moment that succeeds (2026-09-18 audit), not
    // retained in the session until sign-out.
    expect([...wrapKek]).toEqual(new Array(32).fill(0));
    expect([...noteKey]).not.toEqual(new Array(32).fill(0)); // still live for note decryption
    await press(root, "Sign out");
    await flush();

    expect(hasSession()).toBe(false);
    expect([...noteKey]).toEqual(new Array(32).fill(0));
    // 2026-09-26 audit round (L): an EXPLICIT sign-out clears this
    // therapist's session-backed anchors too — leaving the workstation for
    // the day must not leave per-patient date stamps on the shared machine.
    // Another therapist's stamps are untouched (the prefix is user-scoped).
    expect(window.sessionStorage.getItem("mindpattern.lastVisit.therapist-1.user-1")).toBeNull();
    expect(window.sessionStorage.getItem("mindpattern.lastVisit.other-therapist.user-9")).toBe("2026-09-01T00:00:00.000Z");
    expect(window.localStorage.getItem("mindpattern.lastVisit.therapist-1.user-1")).toBeNull();
    expect(textOf(root)).toContain("Your in-memory keys were cleared");
  });

  it("an IDLE lock keeps the session-backed delta anchor (the accepted L-75 retention)", async () => {
    // The carve-out above is sign-out ONLY: a 10-minute idle lock mid
    // clinic-day must not erase the "new since reviewed" delta — that is
    // the deliberate L-75 trade-off, documented at App's lockDown.
    window.sessionStorage.setItem("mindpattern.lastVisit.therapist-1.user-1", "2026-09-01T00:00:00.000Z");
    vi.useFakeTimers();
    try {
      const root = await login();
      await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60 * 1000); });
      expect(textOf(root)).toContain("Locked after inactivity");
      expect(window.sessionStorage.getItem("mindpattern.lastVisit.therapist-1.user-1")).toBe("2026-09-01T00:00:00.000Z");
    } finally {
      vi.useRealTimers();
    }
  });

  it("2026-09-26 audit M-P1: sign-out revokes the bearer server-side before the local teardown", async () => {
    // A copied bearer used to stay valid for its full 24h TTL after "sign
    // out" — lockDown now fires POST /auth/logout (token-epoch bump) as
    // part of every lock boundary.
    const root = await login();
    await press(root, "Sign out");
    await flush();
    expect(vi.mocked(api.logout)).toHaveBeenCalledTimes(1);
    expect(hasSession()).toBe(false);
    expect(textOf(root)).toContain("Signed out. Your in-memory keys were cleared.");
  });

  it("M-P1: a FAILING logout never blocks the local lockdown", async () => {
    // The revocation is best-effort by contract: an unreachable backend at
    // sign-out must not leave decrypted keys on screen waiting for it.
    vi.mocked(api.logout).mockRejectedValueOnce(new Error("offline backend"));
    const root = await login();
    await press(root, "Sign out");
    await flush();
    expect(vi.mocked(api.logout)).toHaveBeenCalledTimes(1);
    expect(hasSession()).toBe(false);
    expect(textOf(root)).toContain("Signed out. Your in-memory keys were cleared.");
    expect(textOf(root)).toContain("Sign in");
  });

  it("M-P1: the idle lock also revokes the bearer server-side", async () => {
    vi.useFakeTimers();
    try {
      const root = await login();
      await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60 * 1000); });
      expect(textOf(root)).toContain("Locked after inactivity");
      expect(vi.mocked(api.logout)).toHaveBeenCalledTimes(1);
      expect(hasSession()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // --- 2026-09-26 audit round (M): interaction-only re-arm + visibility ------

  it("bare mousemove does NOT re-arm the idle timer — a mouse jiggler cannot keep keys alive", async () => {
    vi.useFakeTimers();
    try {
      const root = await login();
      await act(async () => { await vi.advanceTimersByTimeAsync(9 * 60 * 1000); });
      // Jiggle away for the entire remaining window: passive mouse motion
      // is not interaction and must not reset anything.
      for (let i = 0; i < 30; i += 1) {
        await act(async () => { window.dispatchEvent({ type: "mousemove" } as Event); });
        await act(async () => { await vi.advanceTimersByTimeAsync(5 * 1000); });
      }
      expect(textOf(root)).toContain("Locked after inactivity");
      expect(hasSession()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a real interaction (click) re-arms the idle timer", async () => {
    vi.useFakeTimers();
    try {
      const root = await login();
      await act(async () => { await vi.advanceTimersByTimeAsync(9 * 60 * 1000); });
      await act(async () => { window.dispatchEvent({ type: "click" } as Event); });
      // 9 minutes past the ORIGINAL deadline: still unlocked.
      await act(async () => { await vi.advanceTimersByTimeAsync(9 * 60 * 1000); });
      expect(textOf(root)).toContain("Patients — Dr. Portal");
      // The re-armed timer fires at click + 10 min.
      await act(async () => { await vi.advanceTimersByTimeAsync(60 * 1000 + 1); });
      expect(textOf(root)).toContain("Locked after inactivity");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a tab hidden past the idle threshold locks on return even when no timer fired", async () => {
    vi.useFakeTimers();
    try {
      const root = await login();
      // Hide the tab, then move the WALL CLOCK past the threshold without
      // running any timer callbacks — the browser's background-tab timer
      // throttling case the visibilitychange handler exists for.
      (document as { hidden: boolean }).hidden = true;
      await act(async () => { document.dispatchEvent({ type: "visibilitychange" } as Event); });
      await act(async () => { vi.setSystemTime(Date.now() + 11 * 60 * 1000); });
      expect(textOf(root)).toContain("Patients — Dr. Portal"); // not locked while hidden
      (document as { hidden: boolean }).hidden = false;
      await act(async () => { document.dispatchEvent({ type: "visibilitychange" } as Event); });
      expect(textOf(root)).toContain("Locked after inactivity");
      expect(hasSession()).toBe(false);
      expect(vi.mocked(api.logout)).toHaveBeenCalledTimes(1); // same lockDown path
    } finally {
      vi.useRealTimers();
      (document as { hidden: boolean }).hidden = false;
    }
  });

  it("a short hide does NOT lock on return", async () => {
    vi.useFakeTimers();
    try {
      const root = await login();
      (document as { hidden: boolean }).hidden = true;
      await act(async () => { document.dispatchEvent({ type: "visibilitychange" } as Event); });
      await act(async () => { vi.setSystemTime(Date.now() + 4 * 60 * 1000); });
      (document as { hidden: boolean }).hidden = false;
      await act(async () => { document.dispatchEvent({ type: "visibilitychange" } as Event); });
      expect(textOf(root)).toContain("Patients — Dr. Portal");
      expect(hasSession()).toBe(true);
    } finally {
      vi.useRealTimers();
      (document as { hidden: boolean }).hidden = false;
    }
  });

  it("independent audit 2026-09-27: idle accrued BEFORE hiding counts — 9 idle minutes + a 2-minute hide locks on return", async () => {
    // The old visibility check used ONLY the hidden duration (2 min < 10 min
    // threshold), so the decrypted chart came back after a total of 11 idle
    // minutes. The lock now fires on max(hiddenFor, since-last-interaction).
    vi.useFakeTimers();
    try {
      const root = await login();
      // 9 minutes of foreground idle first — under the timer's own deadline,
      // so nothing has locked yet.
      await act(async () => { await vi.advanceTimersByTimeAsync(9 * 60 * 1000); });
      expect(textOf(root)).toContain("Patients — Dr. Portal");
      // Hide, then move the WALL CLOCK forward without running timer
      // callbacks (the background-tab throttling case).
      (document as { hidden: boolean }).hidden = true;
      await act(async () => { document.dispatchEvent({ type: "visibilitychange" } as Event); });
      await act(async () => { vi.setSystemTime(Date.now() + 2 * 60 * 1000); });
      expect(textOf(root)).toContain("Patients — Dr. Portal"); // not locked while hidden
      // Returning after 11 TOTAL idle minutes must lock through the same
      // lockDown path even though the tab was hidden for only 2 of them.
      (document as { hidden: boolean }).hidden = false;
      await act(async () => { document.dispatchEvent({ type: "visibilitychange" } as Event); });
      expect(textOf(root)).toContain("Locked after inactivity");
      expect(hasSession()).toBe(false);
      expect(vi.mocked(api.logout)).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      (document as { hidden: boolean }).hidden = false;
    }
  });

  it("a foreground interaction just before hiding pushes the idle clock back (max-of-two-clocks is honest both ways)", async () => {
    vi.useFakeTimers();
    try {
      const root = await login();
      await act(async () => { await vi.advanceTimersByTimeAsync(9 * 60 * 1000); });
      // A real interaction at minute 9 re-arms BOTH the timer and the
      // last-interaction stamp the visibility handler reads.
      await act(async () => { window.dispatchEvent({ type: "click" } as Event); });
      (document as { hidden: boolean }).hidden = true;
      await act(async () => { document.dispatchEvent({ type: "visibilitychange" } as Event); });
      await act(async () => { vi.setSystemTime(Date.now() + 2 * 60 * 1000); });
      (document as { hidden: boolean }).hidden = false;
      await act(async () => { document.dispatchEvent({ type: "visibilitychange" } as Event); });
      // 2 minutes hidden + 2 minutes since the click: under the threshold.
      expect(textOf(root)).toContain("Patients — Dr. Portal");
      expect(hasSession()).toBe(true);
    } finally {
      vi.useRealTimers();
      (document as { hidden: boolean }).hidden = false;
    }
  });

  it("L-75 fallback: without sessionStorage the old scrub-on-lock contract returns", async () => {
    // Some privacy modes expose no (or a dead) sessionStorage; the anchor
    // store then falls back to localStorage, which MUST keep the old
    // behavior of being removed at every lock boundary.
    const windowShim = (window as unknown as { sessionStorage?: Storage }).sessionStorage;
    delete (window as unknown as { sessionStorage?: Storage }).sessionStorage;
    try {
      vi.mocked(api.patients).mockResolvedValueOnce([
        {
          user_id: "user-1", username: "patienta", status: "active",
          granted_at: "2026-09-01T00:00:00Z", revoked_at: null,
          ephemeral_pub: "E".repeat(124), wrapped_key: "W==",
        },
      ]);
      window.localStorage.setItem("mindpattern.lastVisit.therapist-1.user-1", "2026-09-01T00:00:00.000Z");
      const root = await login();
      await press(root, "Open patterns");
      await flush();
      await press(root, "Sign out");
      await flush();
      expect(hasSession()).toBe(false);
      expect(window.localStorage.getItem("mindpattern.lastVisit.therapist-1.user-1")).toBeNull();
    } finally {
      (window as unknown as { sessionStorage?: Storage }).sessionStorage = windowShim;
    }
  });

  it("component teardown keeps the session-backed anchor and never touches localStorage (L-75)", async () => {
    const root = await login();
    window.sessionStorage.setItem("mindpattern.lastVisit.therapist-1.user-1", "2026-09-01T00:00:00.000Z");
    window.sessionStorage.setItem("mindpattern.lastVisit.other-therapist.user-1", "2026-09-01T00:00:00.000Z");

    await act(async () => { root.unmount(); });

    // Session-backed anchors survive teardown (the browser session owns
    // their lifetime) and localStorage was never involved.
    expect(window.sessionStorage.getItem("mindpattern.lastVisit.therapist-1.user-1")).toBeTruthy();
    expect(window.sessionStorage.getItem("mindpattern.lastVisit.other-therapist.user-1")).toBeTruthy();
    expect(window.localStorage.getItem("mindpattern.lastVisit.therapist-1.user-1")).toBeNull();
  });

  it("independent audit 2026-09-27: unmount resets the triage-scan 'don't ask again' latch (module state survives remounts)", async () => {
    // Same scenario as the sign-out latch test, but the session ends by
    // REMOUNT (HMR in dev; harmless belt-and-braces in production): the
    // acknowledgment must not leak into the next mount.
    vi.mocked(api.patients).mockResolvedValue([
      {
        user_id: "user-1", username: "patienta", status: "active",
        granted_at: "2026-09-01T00:00:00Z", revoked_at: null,
        ephemeral_pub: "E".repeat(124), wrapped_key: "W==",
      },
      {
        user_id: "user-2", username: "patientb", status: "active",
        granted_at: "2026-09-02T00:00:00Z", revoked_at: null,
        ephemeral_pub: "E".repeat(124), wrapped_key: "W==",
      },
    ]);
    const root = await login();
    await flush();
    await press(root, "Scan caseload for triage");
    await flush();
    const box = root.root.findAllByType("input").find((n) => n.props["aria-label"] === "Do not ask again in this browser session");
    await act(async () => { box!.props.onChange({ target: { checked: true } }); });
    await press(root, "Start the triage scan");
    await flush(8);

    await act(async () => { root.unmount(); });

    // A fresh mount + sign-in must ask for the footprint confirmation
    // again — the latch died with the unmount effect, not just lockDown.
    const root2 = await login();
    await flush();
    await press(root2, "Scan caseload for triage");
    await flush();
    expect(textOf(root2)).toContain("one request and one audit entry per patient");
  });

  it("re-audit 2026-09-27: sign-out resets the triage-scan 'don't ask again' latch — the next sign-in asks again", async () => {
    // The latch is MODULE state; without the lockDown reset it would leak
    // across sessions in the same tab, and a DIFFERENT therapist signing in
    // would silently inherit the previous therapist's acknowledgment of the
    // scan's access footprint.
    // The scan toolbar renders for 2+ active patients.
    vi.mocked(api.patients).mockResolvedValue([
      {
        user_id: "user-1", username: "patienta", status: "active",
        granted_at: "2026-09-01T00:00:00Z", revoked_at: null,
        ephemeral_pub: "E".repeat(124), wrapped_key: "W==",
      },
      {
        user_id: "user-2", username: "patientb", status: "active",
        granted_at: "2026-09-02T00:00:00Z", revoked_at: null,
        ephemeral_pub: "E".repeat(124), wrapped_key: "W==",
      },
    ]);
    const root = await login();
    await flush();
    // First scan: the footprint confirmation is asked; tick "don't ask
    // again" and run it — the latch is now set.
    await press(root, "Scan caseload for triage");
    await flush();
    expect(textOf(root)).toContain("one request and one audit entry per patient");
    const box = root.root.findAllByType("input").find((n) => n.props["aria-label"] === "Do not ask again in this browser session");
    expect(box).toBeTruthy();
    await act(async () => { box!.props.onChange({ target: { checked: true } }); });
    await press(root, "Start the triage scan");
    await flush(8);

    // Sign out, then sign back in (in production: a different therapist at
    // the shared clinic machine). The footprint question must be asked
    // again — the latch died with the session at the lockDown boundary.
    await press(root, "Sign out");
    await flush();
    await typeInto(root, "Username", "drportal");
    await typeInto(root, "Password", "pw");
    await press(root, "Sign in");
    await flush();
    expect(textOf(root)).toContain("Patients — Dr. Portal");
    await press(root, "Scan caseload for triage");
    await flush();
    expect(textOf(root)).toContain("one request and one audit entry per patient");
  });

  it("2026-09-19: a FAILED key unlock wipes the password-derived wrap KEK too", async () => {
    // The audit path: login succeeds, the unlock (me() or TamperError)
    // fails, onLoginReady catches its own error — so LoginView's finally
    // wipeKeys never ran and the wrap KEK (the key that decrypts the
    // therapist's stored private key) stayed live in the heap until GC.
    const crypto = vi.mocked(await import("../src/crypto"));
    const wrapKek = new Uint8Array(32).fill(7);
    const noteKey = new Uint8Array(32).fill(9);
    const authKey = new Uint8Array(32).fill(5);
    crypto.derivePortalKeys.mockResolvedValueOnce({ authKey, wrapKek, noteKey });
    crypto.unlockWrapPrivateKeyWithNotesKey.mockRejectedValueOnce(new Error("network down"));
    const root = await login();
    await flush();
    expect(textOf(root)).toContain("network down");
    expect([...wrapKek]).toEqual(new Array(32).fill(0));
    expect([...noteKey]).toEqual(new Array(32).fill(0));
    // P-1 (2026-09-20): the password-equivalent verifier bytes do not survive
    // the flow either — wiped at the login send, before the unlock failure.
    expect([...authKey]).toEqual(new Array(32).fill(0));
  });

  it("2026-09-19: a bfcache restore (persisted pageshow) locks the app down", async () => {
    // Navigating away and pressing Back past the idle window restores the
    // tab from the back/forward cache with the decrypted DOM frozen in it;
    // the overdue idle timer only fires AFTER restore. A persisted
    // pageshow must lock down synchronously, before paint.
    const root = await login();
    expect(textOf(root)).toContain("Patients — Dr. Portal");
    const pageshow = { type: "pageshow", persisted: true };
    await act(async () => { window.dispatchEvent(pageshow as unknown as Event); });
    expect(textOf(root)).toContain("Restored from the browser cache");
    expect(textOf(root)).toContain("Sign in");
    // 2026-09-26 follow-up: the fourth lock path revokes server-side too
    // (the M-P1 test coverage gap — the lockdown was pinned, the logout
    // fire was not).
    expect(api.logout).toHaveBeenCalledTimes(1);
  });

  it("a normal (non-persisted) pageshow does NOT lock the app", async () => {
    const root = await login();
    const initial = { type: "pageshow", persisted: false };
    await act(async () => { window.dispatchEvent(initial as unknown as Event); });
    expect(textOf(root)).toContain("Patients — Dr. Portal");
  });

  it("a 401 locks the app down, and a same-tab re-login re-arms the expiry hook", async () => {
    // The mock above replaces the api object only — setSession and the
    // 401 latch are the real module state, so drive a genuine 401 through
    // the real request core to exercise App's registered lockDown.
    const { api: actualApi } = await vi.importActual<typeof import("../src/api")>("../src/api");
    const expire = async (): Promise<void> => {
      vi.stubGlobal("fetch", vi.fn(async () =>
        new Response(JSON.stringify({ detail: "unauthorized", code: "unauthorized" }), { status: 401 })));
      await act(async () => {
        await actualApi.patients().catch(() => {});
      });
      vi.unstubAllGlobals();
    };

    const root = await login();
    await expire();
    expect(textOf(root)).toContain("Session expired — please sign in again.");
    // M-P1 (2026-09-26): the 401 latch teardown fires the same best-effort
    // revocation while the dying session still exists — an already-dead
    // token's 401 answer is swallowed like any other logout failure.
    expect(vi.mocked(api.logout)).toHaveBeenCalledTimes(1);

    // Sign back in on the same rendered app — no reload, no re-registration.
    await typeInto(root, "Username", "drportal");
    await typeInto(root, "Password", "pw");
    await press(root, "Sign in");
    await flush();
    expect(textOf(root)).toContain("Patients — Dr. Portal");
    expect(textOf(root)).not.toContain("Session expired");

    await expire();
    expect(textOf(root)).toContain("Session expired — please sign in again.");
  });
});

it("opens a deep chart URL only after authenticated accessible-patient resolution and follows browser history", async () => {
  const patient = { user_id: "route-patient", username: "routeperson", status: "active" as const, granted_at: "2026-09-01T00:00:00Z", revoked_at:null,ephemeral_pub:"E".repeat(124),wrapped_key:"W==" };
  const lookup = vi.mocked(api.patients); lookup.mockResolvedValue([patient]);
  window.location.hash = "#/patient/route-patient";
  const root = await login(); await flush(8);
  expect(textOf(root)).toContain("routeperson");
  expect(textOf(root)).toContain("Back to patients");
  window.location.hash = "#/patients";
  await act(async()=>{window.dispatchEvent(new Event("popstate"));});await flush(5);
  expect(textOf(root)).toContain("Patients — Dr. Portal");
  window.location.hash = "#/patient/route-patient";
  await act(async()=>{window.dispatchEvent(new Event("popstate"));});await flush(8);
  expect(textOf(root)).toContain("routeperson");
  expect(textOf(root)).toContain("Back to patients");
  await act(async()=>root.unmount());window.location.hash="";lookup.mockResolvedValue([]);
});

it("rejects a chart route absent from this account and maps lookup API detail to stable copy", async () => {
  const lookup = vi.mocked(api.patients); lookup.mockResolvedValue([]);
  window.location.hash = "#/patient/not-shared";
  const root = await login();await flush(8);
  expect(textOf(root)).toContain("Patients — Dr. Portal");
  expect(textOf(root)).not.toContain("Notes (private to you)");
  const hostile = "<img src=x onerror=alert(1)> échec de recherche";
  lookup.mockRejectedValue(new ApiError(500, hostile, "service_unavailable"));
  window.location.hash = "#/patient/still-not-shared";
  await act(async()=>{window.dispatchEvent(new Event("hashchange"));});await flush(8);
  expect(textOf(root)).toContain("Patients — Dr. Portal");
  expect(textOf(root)).toContain("server is busy — try again");
  expect(textOf(root)).not.toContain(hostile);
  await act(async()=>root.unmount());window.location.hash="";lookup.mockResolvedValue([]);
});

it("isolates and restores encrypted drafts when browser history switches directly between patients", async () => {
  const { savePortalDraft } = await import("../src/noteDrafts");
  const { typeTextarea } = await import("./helpers/rtr");
  const crypto = vi.mocked(await import("../src/crypto"));
  const draftKey = new Uint8Array(32).fill(7);
  crypto.unlockWrapPrivateKeyWithNotesKey.mockResolvedValueOnce({
    privateKey: { algorithm: { name: "ECDH" } } as unknown as CryptoKey,
    noteKeyV2: new Uint8Array(draftKey),
  });
  const patients = ["first", "second"].map(id => ({
    user_id: id, username: `patient-${id}`, status: "revoked",
    granted_at: "2026-09-01T00:00:00Z", revoked_at: "2026-09-02T00:00:00Z",
    ephemeral_pub: null, wrapped_key: null,
  }));
  const lookup = vi.mocked(api.patients); lookup.mockResolvedValue(patients);
  await savePortalDraft("therapist-1", "second", draftKey, {
    text: { general: "Second patient's saved draft" }, editing: null, pending: {},
  });
  window.location.hash = "#/patient/first";
  const root = await login(); await flush(8);
  try {
    await typeTextarea(root, "Note about this patient…", "First patient's private draft");
    window.location.hash = "#/patient/second";
    await act(async () => { window.dispatchEvent(new Event("popstate")); });
    await vi.waitFor(() => expect(root.root.findAllByType("textarea")[0]!.props.value).toBe("Second patient's saved draft"));
    expect(textOf(root)).not.toContain("First patient's private draft");
    window.location.hash = "#/patient/first";
    await act(async () => { window.dispatchEvent(new Event("popstate")); });
    await vi.waitFor(() => expect(root.root.findAllByType("textarea")[0]!.props.value).toBe("First patient's private draft"));
  } finally {
    await act(async () => root.unmount());
    window.location.hash = ""; lookup.mockResolvedValue([]);
  }
});
