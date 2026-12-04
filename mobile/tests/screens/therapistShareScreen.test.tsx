/**
 * TherapistShareScreen: the patient-side sharing flow — consent list
 * rendering, pairing lookup (found / not found / expired session), the
 * re-authenticated grant (the wrap is the REAL shipping code; the produced
 * envelope is unwrapped in-test back to the vault's data key), revoke, and
 * the honest error branches.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import nodeCrypto from "node:crypto";
import { readFileSync } from "node:fs";
import { Alert, Switch, TextInput } from "react-native";
import { GhostButton } from "../../src/components/buttons";
import { deriveWrapKek, WRAP_CONTEXT } from "../../src/crypto/sharing";
import { t } from "../../src/strings";
import { buildAad, decrypt } from "../../src/crypto/envelope";

vi.mock("../../src/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/api/client")>();
  const { makeApiMock } = await import("../helpers/apiMock");
  return { ...actual, api: makeApiMock() };
});

const authKey = Buffer.alloc(32, 2);
const authKeyB64 = () => authKey.toString("base64");
const verifyPasswordForVault = vi.fn(async () => ({ ok: true as const, verifierB64: authKeyB64() }));
vi.mock("../../src/reauth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/reauth")>();
  return {
    ...actual,
    verifyPasswordForVault: (...args: unknown[]) => verifyPasswordForVault(...(args as [string])),
  };
});

const { api, ApiError: RealApiError } = await import("../../src/api/client");
const { TherapistShareScreen } = await import("../../src/screens/TherapistShareScreen");
const { vault } = await import("../../src/vault");
const {
  render,
  flush,
  textOf,
  pressLabel,
  typeInto,
  pressAlertButton,
  lastAlert,
  inputByPlaceholder,
  touchableByLabel,
} = await import("../helpers/rtr");
const { resetApi, ApiError } = await import("../helpers/apiMock");

// A REAL therapist keypair so the screen's genuine wrap path succeeds and
// the produced envelope can be unwrapped in-test.
const vectors = JSON.parse(readFileSync(new URL("../../../shared/vectors.json", import.meta.url), "utf8")) as { wrap_vectors: { therapist_priv_pkcs8: string }[] };
const privateKey = nodeCrypto.createPrivateKey({ key: Buffer.from(vectors.wrap_vectors[0]!.therapist_priv_pkcs8, "base64"), format: "der", type: "pkcs8" });
const therapistPriv = { privateKey, publicKey: nodeCrypto.createPublicKey(privateKey) };
const THERAPIST_PUB = therapistPriv.publicKey.export({ format: "der", type: "spki" }).toString("base64");
const THERAPIST_ID = "t".repeat(32);

const dataKey = Buffer.alloc(32, 7);
const keys = { masterKey: Buffer.alloc(32), authKey, dataKey };
const nav = { popToTop: vi.fn(), navigate: vi.fn() };

const activeConsent = {
  id: "a".repeat(32),
  therapist_id: THERAPIST_ID,
  display_name: "Dr. Active",
  username: "dractive",
  disclosure: "v4",
  status: "active",
  granted_at: "2026-09-01T10:00:00Z",
  revoked_at: null,
};
const revokedConsent = {
  ...activeConsent,
  id: "b".repeat(32),
  therapist_id: "c".repeat(32),
  display_name: "Dr. Past",
  username: "drpast",
  status: "revoked",
  revoked_at: "2026-09-10T10:00:00Z",
};

/** Unwrap a grant produced by the screen, therapist-side, in-test. */
function unwrapGrant(wrappedKeyB64: string, ephemeralPubB64: string): Buffer {
  const shared = nodeCrypto.diffieHellman({
    privateKey: therapistPriv.privateKey,
    publicKey: nodeCrypto.createPublicKey({
      key: Buffer.from(ephemeralPubB64, "base64"),
      format: "der",
      type: "spki",
    }),
  });
  const kek = deriveWrapKek(
    shared,
    Buffer.from(ephemeralPubB64, "base64"),
    Buffer.from(THERAPIST_PUB, "base64"),
  );
  return decrypt(kek, Buffer.from(wrappedKeyB64, "base64"), buildAad(WRAP_CONTEXT, "user-1", THERAPIST_ID));
}

beforeEach(() => {
  resetApi(api as never);
  vi.mocked(api.listConsents).mockResolvedValue([]);
  vi.mocked(api.pairingLookup).mockResolvedValue({
    therapist_id: THERAPIST_ID,
    display_name: "Dr. Real",
    wrap_pub_key: THERAPIST_PUB,
  });
  Alert.alert.mockClear();
  nav.navigate.mockClear();
  vault.lock();
  vault.unlock({ masterKey: Buffer.from(keys.masterKey), authKey: Buffer.from(keys.authKey), dataKey: Buffer.from(keys.dataKey) });
  verifyPasswordForVault.mockClear();
  verifyPasswordForVault.mockImplementation(async () => ({ ok: true as const, verifierB64: authKeyB64() }));
});

async function reauth(root: Awaited<ReturnType<typeof render>>, password = "correct horse"): Promise<void> {
  await typeInto(root, "password", password);
  await pressLabel(root, "Confirm with password");
  await flush();
}

describe("consent list", () => {
  it("fails closed when the server has not enabled verified clinician sharing", async () => {
    vi.mocked(api.meta).mockResolvedValue({ sharing_available: false } as never);
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    expect(textOf(root)).toContain("Therapist sharing unavailable");
    expect(textOf(root)).not.toContain("Add your therapist");
    expect(vi.mocked(api.listConsents)).not.toHaveBeenCalled();
  });

  it("renders the empty state when nothing is shared", async () => {
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    expect(textOf(root)).toContain("You are not sharing with anyone");
    expect(textOf(root)).toContain("Add your therapist");
  });

  it("renders active and revoked consents; only active ones can be stopped", async () => {
    vi.mocked(api.listConsents).mockResolvedValue([activeConsent, revokedConsent] as never);
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    expect(textOf(root)).toContain("Dr. Active");
    expect(textOf(root)).not.toContain(t("share.reviewGrant"));
    // The granted-at timestamp renders through the locale date format (en-US long form), not a raw
    // ISO slice.
    expect(textOf(root)).toContain("Sharing since September 1, 2026");
    expect(textOf(root)).toContain("Dr. Past");
    expect(textOf(root)).toContain("Stopped September 10, 2026");
    expect(root.root.findAllByType(Switch).map(control => control.props.accessibilityLabel))
      .toEqual(["Let Dr. Active hear my recordings"]);
    const stopControls = root.root.findAllByType(GhostButton).filter(control => control.props.label === "Stop sharing");
    expect(stopControls).toHaveLength(1);
    await pressLabel(root, "Stop sharing");
    expect(lastAlert()[0]).toBe("Stop sharing with Dr. Active?");
  });
});

describe("pairing lookup", () => {
  it("shows the therapist card on success and resets on cancel", async () => {
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await typeInto(root, "e.g. 7X2KQM4N", "7X2KQM4N");
    await pressLabel(root, "Find my therapist");
    await flush();
    expect(textOf(root)).toContain("Dr. Real");
    await pressLabel(root, "Cancel");
    await flush();
    expect(textOf(root)).not.toContain("Dr. Real");
    expect(textOf(root)).toContain("Add your therapist");
  });

  it("a dead code explains itself without leaking anything", async () => {
    vi.mocked(api.pairingLookup).mockRejectedValue(new RealApiError(404, "pairing code not found"));
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await typeInto(root, "e.g. 7X2KQM4N", "ZZZZZZZZ");
    await pressLabel(root, "Find my therapist");
    await flush();
    expect(lastAlert()[0]).toBe("Code not found");
  });

  it("an expired session says so", async () => {
    vi.mocked(api.pairingLookup).mockRejectedValue(new RealApiError(401, "invalid token"));
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await typeInto(root, "e.g. 7X2KQM4N", "7X2KQM4N");
    await pressLabel(root, "Find my therapist");
    await flush();
    expect(lastAlert()[0]).toBe("Session expired");
  });
});

describe("grant", () => {
  async function driveToPasswordCard(root: Awaited<ReturnType<typeof render>>): Promise<void> {
    await typeInto(root, "e.g. 7X2KQM4N", "7X2KQM4N");
    await pressLabel(root, "Find my therapist");
    await flush();
    await pressLabel(root, "Share with Dr. Real");
    await flush();
    expect(lastAlert()[0]).toBe("Share with Dr. Real?");
    // The password card unlocks only through the explicit fingerprint attestation tap.
    await pressAlertButton("Fingerprints match — continue");
    await flush();
  }

  it("clears a previously queued native password edit when sharing returns after a hidden grant settled", async () => {
    const { default: Renderer, act } = await import("react-test-renderer");
    const { TextInput } = await import("react-native");
    const screen = (mode: "hidden" | "visible") =>
      <React.Activity mode={mode}><TherapistShareScreen navigation={nav} /></React.Activity>;
    let release!: (value: Awaited<ReturnType<typeof api.grantConsent>>) => void;
    let entered!: () => void;
    const admitted = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<Awaited<ReturnType<typeof api.grantConsent>>>(resolve => { release = resolve; });
    vi.mocked(api.grantConsent).mockImplementationOnce(() => { entered(); return held; });
    let root!: import("react-test-renderer").ReactTestRenderer;
    let finished: Promise<void> | undefined;
    await act(async () => { root = Renderer.create(screen("visible")); });
    try {
      await driveToPasswordCard(root);
      await typeInto(root, "password", "correct horse");
      const field = () => root.root.findAllByType(TextInput).find(input => input.props.placeholder === "password")!;
      const queuedEdit = field().props.onChangeText;
      await act(async () => { finished = touchableByLabel(root, "Confirm with password").props.onPress(); });
      await Promise.race([admitted, finished]);
      expect(api.grantConsent).toHaveBeenCalledOnce();
      await act(async () => root.update(screen("hidden")));
      await act(async () => { release(undefined as never); await finished; });
      // A text change already queued by the editable native input can be
      // dispatched after the grant acknowledgment while the route is hidden.
      await act(async () => queuedEdit("old hidden password text"));
      await act(async () => root.update(screen("visible")));
      expect(field().props.value).toBe("");
      expect(api.grantConsent).toHaveBeenCalledOnce();
    } finally {
      release(undefined as never);
      await finished;
      await act(async () => root.unmount());
    }
  });

  it("C-7: a fingerprint mismatch never opens the grant path", async () => {
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await typeInto(root, "e.g. 7X2KQM4N", "7X2KQM4N");
    await pressLabel(root, "Find my therapist");
    await flush();
    await pressLabel(root, "Share with Dr. Real");
    await flush();
    const fingerprint = nodeCrypto.createHash("sha256").update(Buffer.from(THERAPIST_PUB, "base64"))
      .digest("hex").slice(0, 32).toUpperCase().match(/.{4}/g)!.join(" ");
    expect(lastAlert()[1]).toBe([t("share.grantBody"), t("share.fingerprintNote", { fingerprint })].join("\n\n"));
    await pressAlertButton("They don’t match");
    await flush();
    // Guidance, not the password card: the grant cannot proceed.
    expect(lastAlert()[0]).toBe("Do not continue");
    expect(textOf(root)).not.toContain("Confirm with password");
    expect(vi.mocked(api.grantConsent)).not.toHaveBeenCalled();
  });

  it("wraps the vault data key and grants after password re-auth", async () => {
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await driveToPasswordCard(root);
    await reauth(root);

    expect(vi.mocked(api.grantConsent)).toHaveBeenCalledTimes(1);
    const [code, ephemeralPubB64, wrappedKeyB64, verifierB64] = vi.mocked(api.grantConsent).mock
      .calls[0] as [string, string, string, string];
    expect(code).toBe("7X2KQM4N");
    expect(verifierB64).toBe(authKeyB64());
    expect(ephemeralPubB64).toHaveLength(124);
    // The whole point of the feature: the shipped envelope carries the
    // vault's data key, recoverable only with the therapist's private key.
    expect(unwrapGrant(wrappedKeyB64, ephemeralPubB64).equals(dataKey)).toBe(true);
    expect(lastAlert()[0]).toBe("Sharing started");
    expect(vi.mocked(api.listConsents)).toHaveBeenCalledTimes(2); // mount + refresh
  });

  it("a wrong password keeps the card up for retry", async () => {
    verifyPasswordForVault.mockImplementation(async () => ({ ok: false as const, reason: "wrong-password" }));
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await driveToPasswordCard(root);
    await reauth(root, "wrong");
    expect(lastAlert()[0]).toBe("Could not verify");
    expect(vi.mocked(api.grantConsent)).not.toHaveBeenCalled();
    expect(textOf(root)).toContain("Enter your password to share with Dr. Real");
    const field = root.root.findAllByType(TextInput).find(node => node.props.secureTextEntry)!;
    expect(field.props.value).toBe("");
    expect(touchableByLabel(root, "Confirm with password").props.disabled).toBe(true);
  });

  it("a server-side verifier rejection (403) stays retryable", async () => {
    vi.mocked(api.grantConsent).mockRejectedValue(
      new RealApiError(403, "invalid credentials", "verification_failed"),
    );
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await driveToPasswordCard(root);
    await reauth(root);
    expect(lastAlert()[0]).toBe("That password didn't match");
    expect(textOf(root)).toContain("Enter your password to share with Dr. Real");
    const field = root.root.findAllByType(TextInput).find(node => node.props.secureTextEntry)!;
    expect(field.props.value).toBe("");
    expect(touchableByLabel(root, "Confirm with password").props.disabled).toBe(true);
  });

  it("an ordinary failure ends the flow honestly", async () => {
    vi.mocked(api.grantConsent).mockRejectedValue(new ApiError(0, "server unreachable"));
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await driveToPasswordCard(root);
    await reauth(root);
    expect(lastAlert()[0]).toBe("Could not complete");
    expect(textOf(root)).not.toContain("Enter your password to share");
  });

  it("refuses to wrap without a saved account", async () => {
    vi.mocked(api.getUserId).mockResolvedValue(null);
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await driveToPasswordCard(root);
    await reauth(root);
    expect(lastAlert().slice(0, 2)).toEqual(["Could not complete", "Something went wrong — try again."]);
    expect(vi.mocked(api.grantConsent)).not.toHaveBeenCalled();
  });
});

describe("revoke", () => {
  it("stops sharing after password re-auth", async () => {
    vi.mocked(api.listConsents).mockResolvedValue([activeConsent] as never);
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await pressLabel(root, "Stop sharing");
    await flush();
    expect(lastAlert()[0]).toBe("Stop sharing with Dr. Active?");
    await pressAlertButton("Stop sharing");
    await flush();
    expect(textOf(root)).toContain("Enter your password to stop sharing");
    await reauth(root);
    expect(vi.mocked(api.revokeConsent)).toHaveBeenCalledWith(activeConsent.id, authKeyB64());
    expect(lastAlert()[0]).toBe("Sharing stopped");
    expect(vi.mocked(api.listConsents)).toHaveBeenCalledTimes(2);
  });

  it("an expired session during revoke says so", async () => {
    vi.mocked(api.listConsents).mockResolvedValue([activeConsent] as never);
    vi.mocked(api.revokeConsent).mockRejectedValue(new RealApiError(401, "invalid token"));
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await pressLabel(root, "Stop sharing");
    await flush();
    await pressAlertButton("Stop sharing");
    await flush();
    await reauth(root);
    expect(lastAlert()[0]).toBe("Session expired");
  });
});

describe("guard rails", () => {
  it("an empty code cannot start a lookup", async () => {
    const { firePress } = await import("../helpers/rtr");
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await firePress(root, "Find my therapist"); // disabled: empty code
    expect(vi.mocked(api.pairingLookup)).not.toHaveBeenCalled();
  });

  it("a second lookup press while one is in flight is ignored", async () => {
    let resolveLookup!: (v: unknown) => void;
    vi.mocked(api.pairingLookup).mockImplementation(
      () => new Promise((resolve) => (resolveLookup = resolve)),
    );
    const { firePress } = await import("../helpers/rtr");
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await typeInto(root, "e.g. 7X2KQM4N", "7X2KQM4N");
    await firePress(root, "Find my therapist");
    await firePress(root, "Looking up…"); // busy: the guard arm
    expect(vi.mocked(api.pairingLookup)).toHaveBeenCalledTimes(1);
    const { act } = await import("../helpers/rtr");
    await act(async () => {
      resolveLookup?.({ therapist_id: THERAPIST_ID, display_name: "Dr. Real", wrap_pub_key: THERAPIST_PUB });
    });
    await flush();
  });

  it("an empty password cannot start the re-auth action", async () => {
    const { firePress } = await import("../helpers/rtr");
    vi.mocked(api.listConsents).mockResolvedValue([activeConsent] as never);
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await pressLabel(root, "Stop sharing");
    await flush();
    await pressAlertButton("Stop sharing");
    await flush();
    await firePress(root, "Confirm with password"); // disabled: no password
    expect(verifyPasswordForVault).not.toHaveBeenCalled();
  });

  it("a second confirm press while verifying is ignored, and revoke is blocked while busy", async () => {
    let resolveGrant!: (v: unknown) => void;
    vi.mocked(api.grantConsent).mockImplementation(
      () => new Promise((resolve) => (resolveGrant = resolve)),
    );
    const { firePress, act } = await import("../helpers/rtr");
    vi.mocked(api.listConsents).mockResolvedValue([activeConsent] as never);
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await typeInto(root, "e.g. 7X2KQM4N", "7X2KQM4N");
    await pressLabel(root, "Find my therapist");
    await flush();
    await pressLabel(root, "Share with Dr. Real");
    await flush();
    await pressAlertButton("Fingerprints match — continue");
    await flush();
    await typeInto(root, "password", "correct horse");
    await firePress(root, "Confirm with password");
    await firePress(root, "Verifying…"); // busy: the confirm guard arm
    await firePress(root, "Stop sharing"); // busy: the revoke guard arm
    expect(vi.mocked(api.grantConsent)).toHaveBeenCalledTimes(1);
    expect(lastAlert()[0]).not.toBe("Stop sharing with Dr. Active?");
    await act(async () => {
      resolveGrant?.({ id: "a".repeat(32) });
    });
    await flush();
  });

  it("a revoked consent without a timestamp renders an honest stopped line", async () => {
    vi.mocked(api.listConsents).mockResolvedValue([
      { ...revokedConsent, revoked_at: null },
    ] as never);
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    expect(textOf(root)).toContain("Stopped ");
    // touchableByLabel throws when absent — absence is exactly the claim.
    expect(() => touchableByLabel(root, "Stop sharing")).toThrow(/no Text node/);
  });
});

describe("availability gate copy", () => {
  it("explains honestly when the server cannot be reached (nothing sent)", async () => {
    vi.mocked(api.meta).mockRejectedValue(new Error("offline"));
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    expect(textOf(root)).toContain("Can’t reach the server");
    expect(textOf(root)).toContain("No pairing code or journal data is sent until it is");
    expect(textOf(root)).not.toContain("has not enabled verified clinician sharing");
    expect(vi.mocked(api.pairingLookup)).not.toHaveBeenCalled();
  });

  it("keeps the distinct, authoritative message for a server that disabled sharing", async () => {
    vi.mocked(api.meta).mockResolvedValue({ sharing_available: false } as never);
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    expect(textOf(root)).toContain("This server has not enabled verified clinician sharing");
    expect(textOf(root)).not.toContain("Can’t reach the server");
  });
});

describe("cancel paths", () => {
  it("cancelling the confirm dialog shares nothing", async () => {
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await typeInto(root, "e.g. 7X2KQM4N", "7X2KQM4N");
    await pressLabel(root, "Find my therapist");
    await flush();
    await pressLabel(root, "Share with Dr. Real");
    await flush();
    await pressAlertButton("Cancel");
    await flush();
    expect(vi.mocked(api.grantConsent)).not.toHaveBeenCalled();
    expect(textOf(root)).toContain("Dr. Real"); // still on the lookup card
  });

  it("the password card can be cancelled", async () => {
    vi.mocked(api.listConsents).mockResolvedValue([activeConsent] as never);
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await pressLabel(root, "Stop sharing");
    await flush();
    await pressAlertButton("Stop sharing");
    await flush();
    await pressLabel(root, "Cancel");
    await flush();
    expect(vi.mocked(api.revokeConsent)).not.toHaveBeenCalled();
  });

  it("crisis help stays one tap away", async () => {
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await pressLabel(root, "Need help now? Crisis resources");
    expect(nav.navigate).toHaveBeenCalledWith("Crisis");
  });
});

describe("M-25: sharing-disclosure version gate (v4)", () => {
  /** Same drive as the grant describe's helper: code → lookup → confirm →
   *  the password card. */
  async function drive(root: Awaited<ReturnType<typeof render>>): Promise<void> {
    await typeInto(root, "e.g. 7X2KQM4N", "7X2KQM4N");
    await pressLabel(root, "Find my therapist");
    await flush();
    await pressLabel(root, "Share with Dr. Real");
    await flush();
    await pressAlertButton("Fingerprints match — continue");
    await flush();
  }

  it("a matching v4 server offers the normal grant flow", async () => {
    vi.mocked(api.meta).mockResolvedValue({
      sharing_available: true,
      sharing_disclosure_version: "v4",
    } as never);
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    expect(textOf(root)).toContain("Add your therapist");
    expect(textOf(root)).not.toContain("Sharing terms updated");
    // The current disclosure names the full measure scope explicitly.
    expect(textOf(root)).not.toContain("wellbeing measures"); // not on this screen yet (lookup card)
  });

  it.each(["v1", "v3"])("an older server disclosure (%s) displays the terms-updated state", async (version) => {
    vi.mocked(api.meta).mockResolvedValue({
      sharing_available: true,
      sharing_disclosure_version: version,
    } as never);
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    const text = textOf(root);
    expect(text).toContain("Sharing terms updated");
    expect(text).toContain("PHQ-9, GAD-7 and PHQ-2 wellbeing questionnaires");
    expect(text).not.toContain("Add your therapist");
    expect(text).not.toContain("e.g. 7X2KQM4N");
  });

  it("a NEWER server disclosure (v5) shows the same calm state", async () => {
    vi.mocked(api.meta).mockResolvedValue({
      sharing_available: true,
      sharing_disclosure_version: "v5",
    } as never);
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    expect(textOf(root)).toContain("Sharing terms updated");
    expect(textOf(root)).not.toContain("Add your therapist");
  });

  it("the stale state keeps existing sharing visible and revocable", async () => {
    vi.mocked(api.meta).mockResolvedValue({
      sharing_available: true,
      sharing_disclosure_version: "v1",
    } as never);
    vi.mocked(api.listConsents).mockResolvedValue([{ ...activeConsent, disclosure: "v3" }] as never);
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    expect(textOf(root)).toContain("Dr. Active");
    expect(textOf(root)).toContain(t("share.reviewGrant"));
    // The granted-at timestamp renders through the locale date format (en-US long form), not a raw
    // ISO slice.
    expect(textOf(root)).toContain("Sharing since September 1, 2026");
    expect(touchableByLabel(root, "Stop sharing")).toBeTruthy();
  });

  it("keeps new grants unavailable when the server omits its disclosure version", async () => {
    vi.mocked(api.meta).mockResolvedValue({ sharing_available: true } as never);
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    expect(textOf(root)).not.toContain("Add your therapist");
    expect(textOf(root)).toContain("Sharing terms updated");
  });

  it("a 409 disclosure_outdated rejection gets the dedicated calm copy (nothing was shared)", async () => {
    vi.mocked(api.grantConsent).mockRejectedValue(
      new RealApiError(409, "sharing disclosure is outdated; refresh and review it again"),
    );
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await drive(root);
    await reauth(root);
    expect(lastAlert()[0]).toBe("Sharing terms updated");
    expect(lastAlert()[1]).toContain("nothing was shared");
    expect(lastAlert()[1]).toContain("PHQ-9");
    // Not the generic paths:
    expect(lastAlert()[0]).not.toBe("Could not complete");
    expect(lastAlert()[0]).not.toBe("That password didn't match");
  });

  it("the same 409 with the machine code (once the client allowlist carries it) also matches", async () => {
    const coded = Object.assign(new RealApiError(409, "conflict"), {
      code: "disclosure_outdated",
    });
    vi.mocked(api.grantConsent).mockRejectedValue(coded);
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await drive(root);
    await reauth(root);
    expect(lastAlert()[0]).toBe("Sharing terms updated");
  });

  it("an ORDINARY 409 conflict on grant is not mislabeled as the disclosure gate", async () => {
    vi.mocked(api.grantConsent).mockRejectedValue(
      new RealApiError(409, "pairing code already consumed", "conflict"),
    );
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await drive(root);
    await reauth(root);
    expect(lastAlert()[0]).not.toBe("Sharing terms updated");
    expect(lastAlert()[0]).toBe("Could not complete");
  });
});

describe("L-66: a failed consents load is unknown status, not 'not sharing'", () => {
  it("renders the honest could-not-load note — never the verified empty state", async () => {
    vi.mocked(api.listConsents).mockRejectedValue(new ApiError(0, "server unreachable"));
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    const text = textOf(root);
    expect(text).toContain("Couldn’t load who you are sharing with");
    expect(text).not.toContain("You are not sharing with anyone");
  });

  it("a recovery load that succeeds returns to the verified empty state", async () => {
    vi.mocked(api.listConsents).mockRejectedValueOnce(new ApiError(0, "server unreachable"));
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    expect(textOf(root)).toContain("Couldn’t load who you are sharing with");
    // A later refresh (e.g. returning to the screen) succeeds empty.
    const root2 = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    expect(textOf(root2)).toContain("You are not sharing with anyone");
  });
});

// SAS
//
// The pairing-lookup answer now carries the server-computed match code ("123 456") and the wrap-key
// fingerprint. The match code renders beside the pairing flow with compare-out-of-band copy;
// malformed or absent values NEVER render (an older server predates the fields).
describe("SAS display (out-of-band pairing verification)", () => {

  it("renders the SAS and the compare-out-of-band copy beside the pairing-code input", async () => {
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    // The expectation rides with the code input, BEFORE any lookup.
    expect(textOf(root)).toContain("this app shows a match code and a key fingerprint");
  });

  it("shows the server's match code on the lookup card and in the grant confirmation", async () => {
    vi.mocked(api.pairingLookup).mockResolvedValue({
      therapist_id: THERAPIST_ID,
      display_name: "Dr. Real",
      wrap_pub_key: THERAPIST_PUB,
      sas: "123 456",
      wrap_key_fingerprint: honestServerFingerprint(),
    } as never);
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await typeInto(root, "e.g. 7X2KQM4N", "7X2KQM4N");
    await pressLabel(root, "Find my therapist");
    await flush();
    expect(textOf(root)).toContain("Match code: 123 456");
    expect(textOf(root)).toContain("Read it back to your therapist");

    await pressLabel(root, "Share with Dr. Real");
    await flush();
    expect(lastAlert()[1]).toContain("Match code: 123 456");
    expect(lastAlert()[1]).toContain("Key fingerprint:");
  });

  it("an absent SAS (older server) hides the line instead of guessing", async () => {
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await typeInto(root, "e.g. 7X2KQM4N", "7X2KQM4N");
    await pressLabel(root, "Find my therapist");
    await flush();
    expect(textOf(root)).toContain("Dr. Real");
    expect(textOf(root)).not.toContain("Match code:");
  });

  it("a malformed SAS or fingerprint never renders (server-controlled text on a security screen)", async () => {
    vi.mocked(api.pairingLookup).mockResolvedValue({
      therapist_id: THERAPIST_ID,
      display_name: "Dr. Real",
      wrap_pub_key: THERAPIST_PUB,
      sas: "<script>12 345</script>",
      wrap_key_fingerprint: "not-hex-at-all-32chars",
    } as never);
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await typeInto(root, "e.g. 7X2KQM4N", "7X2KQM4N");
    await pressLabel(root, "Find my therapist");
    await flush();
    expect(textOf(root)).not.toContain("Match code:");
    expect(textOf(root)).not.toContain("not-hex-at-all");
  });

  it("a server fingerprint that DISAGREES with the key it served is surfaced, never ignored", async () => {
    vi.mocked(api.pairingLookup).mockResolvedValue({
      therapist_id: THERAPIST_ID,
      display_name: "Dr. Real",
      wrap_pub_key: THERAPIST_PUB,
      sas: "123 456",
      wrap_key_fingerprint: "ffffffffffffffff", // 16 hex — valid shape, wrong key
    } as never);
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await typeInto(root, "e.g. 7X2KQM4N", "7X2KQM4N");
    await pressLabel(root, "Find my therapist");
    await flush();
    expect(textOf(root)).toContain(t("share.mismatchBody"));
    const share = touchableByLabel(root, "Share with Dr. Real");
    expect(share.props.disabled).toBe(true);
    const alertsBefore = vi.mocked(Alert.alert).mock.calls.length;
    share.props.onPress();
    expect(Alert.alert).toHaveBeenCalledTimes(alertsBefore);
    expect(api.grantConsent).not.toHaveBeenCalled();
  });

  // The cross-check must actually pass on an honest server. The old inline compare held the
  // server's 16-lowercase hex value against therapistKeyFingerprint's 32-uppercase space-grouped
  // format — they could NEVER be equal, so the mismatch alert fired on every honest pairing and
  // trained users to ignore it.

  /** The server-format fingerprint of the test keypair: exactly what the
   *  backend computes — sha256(der).hexdigest()[:16], lowercase. */
  const honestServerFingerprint = (): string =>
    nodeCrypto.createHash("sha256").update(Buffer.from(THERAPIST_PUB, "base64")).digest("hex").slice(0, 16);

  it("an HONEST server fingerprint (derived from the real key) renders NO mismatch alert", async () => {
    vi.mocked(api.pairingLookup).mockResolvedValue({
      therapist_id: THERAPIST_ID,
      display_name: "Dr. Real",
      wrap_pub_key: THERAPIST_PUB,
      sas: "123 456",
      wrap_key_fingerprint: honestServerFingerprint(),
    } as never);
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await typeInto(root, "e.g. 7X2KQM4N", "7X2KQM4N");
    await pressLabel(root, "Find my therapist");
    await flush();
    expect(textOf(root)).toContain("Dr. Real");
    expect(textOf(root)).toContain("Match code: 123 456");
    // The mismatch alert's distinctive body copy is absent (the SAS note's
    // generic "Do not continue." instruction is always present and is not
    // the alert).
    expect(touchableByLabel(root, "Share with Dr. Real").props.disabled).toBe(false);
    expect(textOf(root)).not.toContain("the pairing may have been intercepted");
  });

  it("a tampered fingerprint (valid shape, wrong key) keeps firing the tripwire", async () => {
    const honest = honestServerFingerprint();
    const tampered = (honest.slice(0, 15) + (honest[15] === "0" ? "1" : "0"));
    vi.mocked(api.pairingLookup).mockResolvedValue({
      therapist_id: THERAPIST_ID,
      display_name: "Dr. Real",
      wrap_pub_key: THERAPIST_PUB,
      sas: "123 456",
      wrap_key_fingerprint: tampered,
    } as never);
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await typeInto(root, "e.g. 7X2KQM4N", "7X2KQM4N");
    await pressLabel(root, "Find my therapist");
    await flush();
    expect(textOf(root)).toContain("Do not continue");
    expect(textOf(root)).toContain("the pairing may have been intercepted");
  });

  it("a MALFORMED server value is treated as absent — no alert (an older server predates the field)", async () => {
    vi.mocked(api.pairingLookup).mockResolvedValue({
      therapist_id: THERAPIST_ID,
      display_name: "Dr. Real",
      wrap_pub_key: THERAPIST_PUB,
      sas: "123 456",
      wrap_key_fingerprint: "0123456789ABCDEF", // uppercase: wrong shape, not a mismatch claim
    } as never);
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    await typeInto(root, "e.g. 7X2KQM4N", "7X2KQM4N");
    await pressLabel(root, "Find my therapist");
    await flush();
    expect(textOf(root)).toContain("Dr. Real");
    expect(textOf(root)).not.toContain("the pairing may have been intercepted");
  });
});

// Unit pins for the crypto-side cross-check.
const { serverFingerprintMatches, therapistKeyFingerprint } = await import("../../src/crypto/sharing");
describe("serverFingerprintMatches (crypto/sharing)", () => {
  const honest = nodeCrypto
    .createHash("sha256")
    .update(Buffer.from(THERAPIST_PUB, "base64"))
    .digest("hex")
    .slice(0, 16);

  it("true for the server-format digest of the same DER bytes", () => {
    expect(honest).toMatch(/^[0-9a-f]{16}$/); // the honest value really is the contract shape
    expect(serverFingerprintMatches(THERAPIST_PUB, honest)).toBe(true);
  });

  it("false for a valid-shaped but different value", () => {
    const other = (honest.slice(0, 15) + (honest[15] === "f" ? "0" : "f"));
    expect(serverFingerprintMatches(THERAPIST_PUB, other)).toBe(false);
  });

  it("null (absent) for malformed values — never a mismatch claim", () => {
    expect(serverFingerprintMatches(THERAPIST_PUB, "")).toBeNull();
    expect(serverFingerprintMatches(THERAPIST_PUB, "not-hex-at-all")).toBeNull();
    expect(serverFingerprintMatches(THERAPIST_PUB, honest.toUpperCase())).toBeNull();
    expect(serverFingerprintMatches(THERAPIST_PUB, honest.slice(0, 15))).toBeNull();
    expect(serverFingerprintMatches(THERAPIST_PUB, honest + "ab")).toBeNull();
  });

  it("compares against the server format, not the display format (the old never-equal bug)", () => {
    // The spaced/uppercase DISPLAY fingerprint must not be mistaken for the
    // server value; only the lowercase short digest matches.
    expect(serverFingerprintMatches(THERAPIST_PUB, therapistKeyFingerprint(THERAPIST_PUB))).toBeNull();
  });
});

describe("share-voice toggle (VOICE_PLAN 2026-09-29, audit C5)", () => {
  it("an active grant offers the voice switch, verifier-gated through the password card", async () => {
    // The list answers with a MUTABLE row: the screen refreshes after a
    // successful toggle, and the server's next list would carry the new
    // share_voice — the mock must too, or the refresh reverts the row.
    const row = { ...activeConsent, share_voice: false };
    vi.mocked(api.listConsents).mockImplementation(async () => [{ ...row }]);
    const root = await render(<TherapistShareScreen navigation={nav} />);
    await flush();
    const { Switch } = await import("react-native");
    const { act } = await import("../helpers/rtr");
    const sw = root.root.findAllByType(Switch).find((n) => n.props.accessibilityLabel === "Let Dr. Active hear my recordings");
    expect(sw).toBeDefined();
    // Absent on older backends reads as OFF — never guessed as on.
    expect(sw!.props.value).toBe(false);
    expect(textOf(root)).toContain("Therapist cannot hear my recordings");

    await act(async () => {
      (sw!.props as { onValueChange?: (v: boolean) => unknown }).onValueChange?.(true);
    });
    await flush();
    // The disclosure explains the scope change before any password is spent.
    expect(lastAlert()[0]).toBe("Let your therapist hear your recordings");
    await pressAlertButton("Continue");
    await flush();
    expect(textOf(root)).toContain("Enter your password to change what Dr. Active can hear");
    expect(api.setShareVoice).not.toHaveBeenCalled();
    row.share_voice = true; // the server's truth from here on
    await reauth(root);
    expect(api.setShareVoice).toHaveBeenCalledWith("a".repeat(32), true, authKeyB64());
    await flush();
    // The row flips only on the server's own answer.
    expect(textOf(root)).toContain("Therapist can hear my recordings");
    expect(textOf(root)).toContain("tone can carry what text does not");
  });
});

describe("sharing native dialog and response boundaries", () => {
  async function grantCard(root: Awaited<ReturnType<typeof render>>, code = "7X2KQM4N") {
    await typeInto(root, "e.g. 7X2KQM4N", code); await pressLabel(root, "Find my therapist"); await flush(); await pressLabel(root, "Share with Dr. Real");
  }
  it.each(["prefix 123 456", "123 456 suffix", 123456, null])("rejects the invalid server match code %j through the rendered pairing consumer", async sas => {
    vi.mocked(api.pairingLookup).mockResolvedValue({ therapist_id: THERAPIST_ID, display_name: "Dr. Real", wrap_pub_key: THERAPIST_PUB, sas } as never);
    const root = await render(<TherapistShareScreen navigation={nav} />); await flush(); await grantCard(root);
    expect(textOf(root)).not.toContain("Match code:"); expect(lastAlert()[1]).not.toContain("Match code:");
    await (await import("../helpers/rtr")).act(async () => root.unmount());
  });
  it("passes only the trimmed pairing code through lookup and the reauthenticated grant", async () => {
    const root = await render(<TherapistShareScreen navigation={nav} />); await flush(); await grantCard(root, " 7X2KQM4N ");
    expect(api.pairingLookup).toHaveBeenCalledWith("7X2KQM4N"); await pressAlertButton("Fingerprints match — continue"); await reauth(root);
    expect(api.grantConsent.mock.calls.at(-1)![0]).toBe("7X2KQM4N"); expect(unwrapGrant(api.grantConsent.mock.calls.at(-1)![2], api.grantConsent.mock.calls.at(-1)![1]).equals(dataKey)).toBe(true);
    expect(lastAlert().slice(0,2)).toEqual(["Sharing started", "Dr. Real can now read your journal entries, patterns, questionnaire results and the summary on their patient list. Sharing voice recordings is a separate choice."]);
    await (await import("../helpers/rtr")).act(async () => root.unmount());
  });
  it("native grant and revocation dialogs preserve their cancellation and destructive roles", async () => {
    vi.mocked(api.listConsents).mockResolvedValue([activeConsent] as never); const root = await render(<TherapistShareScreen navigation={nav} />); await flush(); await grantCard(root);
    expect(lastAlert()[2].map(({ text, style }: {text:string;style?:string})=>({text,style}))).toEqual([{text:"Cancel",style:"cancel"},{text:"They don’t match",style:"destructive"},{text:"Fingerprints match — continue",style:undefined}]);
    await pressAlertButton("They don’t match"); expect(lastAlert().slice(0,2)).toEqual(["Do not continue", "If the fingerprints do not match, the pairing may have been intercepted. Contact your therapist on a channel you already trust before sharing anything."]);
    await pressLabel(root,"Stop sharing"); expect(lastAlert()[0]).toBe("Stop sharing with Dr. Active?");
    expect(lastAlert()[2].map(({ text, style }: {text:string;style?:string})=>({text,style}))).toEqual([{text:"Cancel",style:"cancel"},{text:"Stop sharing",style:"destructive"}]);
    await (await import("../helpers/rtr")).act(async () => root.unmount());
  });
  it.each([null, undefined])("missing native metadata %j renders the authoritative unavailable state", async meta => {
    vi.mocked(api.meta).mockResolvedValue(meta as never); const back=vi.fn(); const root=await render(<TherapistShareScreen navigation={{...nav,goBack:back}} />); await flush();
    expect(textOf(root)).toContain("Therapist sharing unavailable"); await pressLabel(root,"Back"); expect(back).toHaveBeenCalledOnce();
    await (await import("../helpers/rtr")).act(async () => root.unmount());
  });
  it("an unavailable native server offers a working back action", async () => {
    vi.mocked(api.meta).mockRejectedValueOnce(new Error("Native connection lost")); const back=vi.fn(); const root=await render(<TherapistShareScreen navigation={{...nav,goBack:back}} />); await flush(); await pressLabel(root,"Back"); expect(back).toHaveBeenCalledOnce();
    await (await import("../helpers/rtr")).act(async () => root.unmount());
  });
  it("renders a malformed server consent date through the documented raw-date fallback", async () => {
    vi.mocked(api.listConsents).mockResolvedValue([{...activeConsent,granted_at:"unavailable native date"},{...revokedConsent,revoked_at:null}] as never); const root=await render(<TherapistShareScreen navigation={nav} />); await flush();
    expect(textOf(root)).toContain("Sharing since unavailable native date"); expect(textOf(root)).toContain("Stopped"); expect(textOf(root)).not.toContain("Stopped null");
    await (await import("../helpers/rtr")).act(async () => root.unmount());
  });
  it.each([new RealApiError(400,"disclosure_outdated","disclosure_outdated"),new Error("disclosure_outdated")])("a non-disclosure-gate failure remains an ordinary completion failure: %j", async error => {
    vi.mocked(api.grantConsent).mockRejectedValueOnce(error); const root=await render(<TherapistShareScreen navigation={nav} />); await flush(); await grantCard(root); await pressAlertButton("Fingerprints match — continue"); await reauth(root);
    expect(lastAlert()[0]).toBe("Could not complete"); expect(textOf(root)).not.toContain("Confirm with password"); await (await import("../helpers/rtr")).act(async () => root.unmount());
  });
  it.each([new RealApiError(503,"Native server unavailable"),new Error("Native server unavailable")])("an ordinary native lookup failure never claims the code is wrong: %j", async error => {
    vi.mocked(api.pairingLookup).mockRejectedValueOnce(error); const root=await render(<TherapistShareScreen navigation={nav} />); await flush(); await typeInto(root,"e.g. 7X2KQM4N","7X2KQM4N"); await pressLabel(root,"Find my therapist"); await flush();
    expect(lastAlert().slice(0,2)).toEqual(["Couldn’t look up the code",error instanceof RealApiError ? "The server hit a problem — try again in a moment." : "Something went wrong — try again."]); await (await import("../helpers/rtr")).act(async () => root.unmount());
  });
});


it("a pairing lookup settled while hidden permits a fresh lookup after reveal", async () => {
  const { default: Renderer, act } = await import("react-test-renderer");
  const { TextInput, TouchableOpacity } = await import("react-native");
  let resolveLookup!: (value: any) => void;
  const gate = new Promise<any>(resolve => { resolveLookup = resolve; });
  const lookupMock = vi.mocked(api.pairingLookup);
  lookupMock.mockReturnValueOnce(gate).mockResolvedValueOnce({ therapist_id: THERAPIST_ID, display_name: "Dr. Fresh", wrap_pub_key: THERAPIST_PUB });
  const pending: Promise<void>[] = [];
  const errors: unknown[] = [];
  const host = (mode: "visible" | "hidden") => <React.Activity mode={mode}><TherapistShareScreen navigation={nav} /></React.Activity>;
  let root!: import("react-test-renderer").ReactTestRenderer;
  const tick = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
  try {
    await act(async () => { root = Renderer.create(host("visible")); });
    await tick();
    const input = root.root.findAllByType(TextInput).find(node => node.props.placeholder === "e.g. 7X2KQM4N");
    if (!input) throw new Error("SetupError: pairing code input missing");
    await act(async () => { input.props.onChangeText("7X2KQM4N"); });
    const findButton = () => root.root.findAllByType(TouchableOpacity).find(node => node.props.accessibilityLabel === "Find my therapist");
    const start = async () => { const button = findButton(); if (!button) throw new Error("SetupError: Find button missing"); await act(async () => { pending.push(Promise.resolve(button.props.onPress()).then(() => {}, error => { errors.push(error); })); }); };
    await start();
    expect(lookupMock).toHaveBeenCalledTimes(1);
    await act(async () => { root.update(host("hidden")); });
    await act(async () => { resolveLookup({ therapist_id: THERAPIST_ID, display_name: "Dr. Retired", wrap_pub_key: THERAPIST_PUB }); await pending[0]; });
    await act(async () => { root.update(host("visible")); });
    await tick();
    expect(findButton(), "the lookup action is available after the hidden request settles").toBeTruthy();
    expect(findButton()?.props.disabled).not.toBe(true);
    await start();
    expect(lookupMock).toHaveBeenCalledTimes(2);
    await act(async () => { await pending[1]; });
    expect(errors).toEqual([]);
  } finally {
    if (root) await act(async () => { root.unmount(); });
    resolveLookup({ therapist_id: THERAPIST_ID, display_name: "Dr. Retired", wrap_pub_key: THERAPIST_PUB });
    await act(async () => { await Promise.all(pending); });
  }
}, 30_000);


it("a retired pairing lookup cannot publish after the screen is revealed", async () => {
  const { default: Renderer, act } = await import("react-test-renderer");
  const { TextInput, TouchableOpacity } = await import("react-native");
  let resolveLookup!: (value: any) => void;
  const gate = new Promise<any>(resolve => { resolveLookup = resolve; });
  const lookupMock = vi.mocked(api.pairingLookup);
  lookupMock.mockReturnValueOnce(gate).mockResolvedValueOnce({ therapist_id: THERAPIST_ID, display_name: "Dr. Fresh", wrap_pub_key: THERAPIST_PUB });
  const pending: Promise<void>[] = [];
  const errors: unknown[] = [];
  const host = (mode: "visible" | "hidden") => <React.Activity mode={mode}><TherapistShareScreen navigation={nav} /></React.Activity>;
  let root!: import("react-test-renderer").ReactTestRenderer;
  const tick = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
  try {
    await act(async () => { root = Renderer.create(host("visible")); });
    await tick();
    const input = root.root.findAllByType(TextInput).find(node => node.props.placeholder === "e.g. 7X2KQM4N");
    if (!input) throw new Error("SetupError: pairing code input missing");
    await act(async () => { input.props.onChangeText("7X2KQM4N"); });
    const findButton = () => root.root.findAllByType(TouchableOpacity).find(node => node.props.accessibilityLabel === "Find my therapist");
    const start = async () => { const button = findButton(); if (!button) throw new Error("SetupError: Find button missing"); await act(async () => { pending.push(Promise.resolve(button.props.onPress()).then(() => {}, error => { errors.push(error); })); }); };
    await start();
    expect(lookupMock).toHaveBeenCalledTimes(1);
    await act(async () => { root.update(host("hidden")); });
    await act(async () => { root.update(host("visible")); });
    await tick();
    expect(lookupMock).toHaveBeenCalledTimes(1);
    await act(async () => { resolveLookup({ therapist_id: THERAPIST_ID, display_name: "Dr. Retired", wrap_pub_key: THERAPIST_PUB }); await pending[0]; });
    await tick();
    expect(JSON.stringify(root.toJSON()), "retired lookup must not publish after reveal").not.toContain("Dr. Retired");
    expect(findButton()).toBeTruthy();
    expect(findButton()?.props.disabled).not.toBe(true);
    await start();
    expect(lookupMock).toHaveBeenCalledTimes(2);
    await act(async () => { await pending[1]; });
    expect(JSON.stringify(root.toJSON())).toContain("Dr. Fresh");
    expect(errors).toEqual([]);
  } finally {
    if (root) await act(async () => { root.unmount(); });
    resolveLookup({ therapist_id: THERAPIST_ID, display_name: "Dr. Retired", wrap_pub_key: THERAPIST_PUB });
    await act(async () => { await Promise.all(pending); });
  }
}, 30_000);


it("a retired password confirmation cannot grant after the screen is revealed", async () => {
  const { default: Renderer, act } = await import("react-test-renderer");
  const { TextInput, TouchableOpacity } = await import("react-native");
  let resolveVerification!: (value: any) => void;
  const gate = new Promise<any>(resolve => { resolveVerification = resolve; });
  verifyPasswordForVault.mockReturnValueOnce(gate);
  const pending: Promise<void>[] = [];
  const errors: unknown[] = [];
  const host = (mode: "visible" | "hidden") => <React.Activity mode={mode}><TherapistShareScreen navigation={nav} /></React.Activity>;
  let root!: import("react-test-renderer").ReactTestRenderer;
  const tick = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
  const button = (label: string) => { const node = root.root.findAllByType(TouchableOpacity).find(x => x.props.accessibilityLabel === label); if (!node) throw new Error("SetupError: missing button " + label); return node; };
  const input = (placeholder: string) => { const node = root.root.findAllByType(TextInput).find(x => x.props.placeholder === placeholder); if (!node) throw new Error("SetupError: missing input " + placeholder); return node; };
  try {
    await act(async () => { root = Renderer.create(host("visible")); });
    await tick();
    await act(async () => { input("e.g. 7X2KQM4N").props.onChangeText("7X2KQM4N"); });
    await act(async () => { await button("Find my therapist").props.onPress(); });
    await tick();
    await act(async () => { button("Share with Dr. Real").props.onPress(); });
    const options = vi.mocked(Alert.alert).mock.calls.at(-1)?.[2];
    const match = options?.find(x => x.text === "Fingerprints match — continue");
    if (!match?.onPress) throw new Error("SetupError: fingerprint confirmation missing");
    await act(async () => { match.onPress!(); });
    await act(async () => { input("password").props.onChangeText("correct horse"); });
    await act(async () => { pending.push(Promise.resolve(button("Confirm with password").props.onPress()).then(() => {}, error => { errors.push(error); })); });
    expect(verifyPasswordForVault).toHaveBeenCalledTimes(1);
    await act(async () => { root.update(host("hidden")); });
    await act(async () => { root.update(host("visible")); });
    await act(async () => { resolveVerification({ ok: true, verifierB64: authKeyB64() }); await pending[0]; });
    expect(vi.mocked(api.grantConsent), "retired confirmation must not send a grant").not.toHaveBeenCalled();
    await tick();
    await act(async () => { input("password").props.onChangeText("correct horse"); });
    await act(async () => { pending.push(Promise.resolve(button("Confirm with password").props.onPress()).then(() => {}, error => { errors.push(error); })); await pending[1]; });
    expect(verifyPasswordForVault).toHaveBeenCalledTimes(2);
    expect(vi.mocked(api.grantConsent)).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([]);
  } finally {
    if (root) await act(async () => { root.unmount(); });
    resolveVerification({ ok: true, verifierB64: authKeyB64() });
    await act(async () => { await Promise.all(pending); });
  }
}, 30_000);


it("a confirmation settled while hidden clears the password before retry", async () => {
  const { default: Renderer, act } = await import("react-test-renderer");
  const { TextInput, TouchableOpacity } = await import("react-native");
  let resolveVerification!: (value: any) => void;
  const gate = new Promise<any>(resolve => { resolveVerification = resolve; });
  verifyPasswordForVault.mockReturnValueOnce(gate);
  const pending: Promise<void>[] = [];
  const errors: unknown[] = [];
  const host = (mode: "visible" | "hidden") => <React.Activity mode={mode}><TherapistShareScreen navigation={nav} /></React.Activity>;
  let root!: import("react-test-renderer").ReactTestRenderer;
  const tick = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
  const button = (label: string) => { const node = root.root.findAllByType(TouchableOpacity).find(x => x.props.accessibilityLabel === label); if (!node) throw new Error("SetupError: missing button " + label); return node; };
  const input = (placeholder: string) => { const node = root.root.findAllByType(TextInput).find(x => x.props.placeholder === placeholder); if (!node) throw new Error("SetupError: missing input " + placeholder); return node; };
  try {
    await act(async () => { root = Renderer.create(host("visible")); });
    await tick();
    await act(async () => { input("e.g. 7X2KQM4N").props.onChangeText("7X2KQM4N"); });
    await act(async () => { await button("Find my therapist").props.onPress(); });
    await tick();
    await act(async () => { button("Share with Dr. Real").props.onPress(); });
    const options = vi.mocked(Alert.alert).mock.calls.at(-1)?.[2];
    const match = options?.find(x => x.text === "Fingerprints match — continue");
    if (!match?.onPress) throw new Error("SetupError: fingerprint confirmation missing");
    await act(async () => { match.onPress!(); });
    await act(async () => { input("password").props.onChangeText("correct horse"); });
    await act(async () => { pending.push(Promise.resolve(button("Confirm with password").props.onPress()).then(() => {}, error => { errors.push(error); })); });
    expect(verifyPasswordForVault).toHaveBeenCalledTimes(1);
    await act(async () => { root.update(host("hidden")); });
    await act(async () => { resolveVerification({ ok: true, verifierB64: authKeyB64() }); await pending[0]; });
    await act(async () => { root.update(host("visible")); });
    await tick();
    expect(input("password").props.value, "retired password is cleared after reveal").toBe("");
    expect(vi.mocked(api.grantConsent)).not.toHaveBeenCalled();
    await act(async () => { input("password").props.onChangeText("correct horse"); });
    await act(async () => { pending.push(Promise.resolve(button("Confirm with password").props.onPress()).then(() => {}, error => { errors.push(error); })); await pending[1]; });
    expect(verifyPasswordForVault).toHaveBeenCalledTimes(2);
    expect(vi.mocked(api.grantConsent)).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([]);
  } finally {
    if (root) await act(async () => { root.unmount(); });
    resolveVerification({ ok: true, verifierB64: authKeyB64() });
    await act(async () => { await Promise.all(pending); });
  }
}, 30_000);


it("a retired metadata response cannot re-enable sharing after a newer disabled response", async () => {
  const { default: Renderer, act } = await import("react-test-renderer");
  let resolveOld!: (value: any) => void;
  let resolveNew!: (value: any) => void;
  const oldMeta = new Promise<any>(resolve => { resolveOld = resolve; });
  const newMeta = new Promise<any>(resolve => { resolveNew = resolve; });
  const metaMock = vi.mocked(api.meta);
  metaMock.mockReturnValueOnce(oldMeta).mockReturnValueOnce(newMeta);
  const host = (mode: "visible" | "hidden") => <React.Activity mode={mode}><TherapistShareScreen navigation={nav} /></React.Activity>;
  let root!: import("react-test-renderer").ReactTestRenderer;
  const tick = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
  try {
    await act(async () => { root = Renderer.create(host("visible")); });
    expect(metaMock).toHaveBeenCalledTimes(1);
    await act(async () => { root.update(host("hidden")); });
    await act(async () => { root.update(host("visible")); });
    expect(metaMock).toHaveBeenCalledTimes(2);
    await act(async () => { resolveNew({ sharing_available: false }); await newMeta; });
    await tick();
    expect(JSON.stringify(root.toJSON())).toContain("Therapist sharing unavailable");
    await act(async () => { resolveOld({ sharing_available: true, sharing_disclosure_version: "v4" }); await oldMeta; });
    await tick();
    expect(JSON.stringify(root.toJSON()), "newer disabled sharing must survive retired metadata").toContain("Therapist sharing unavailable");
    expect(JSON.stringify(root.toJSON())).not.toContain("Add your therapist");
    expect(vi.mocked(api.listConsents)).not.toHaveBeenCalled();
  } finally {
    if (root) await act(async () => { root.unmount(); });
    resolveOld({ sharing_available: true, sharing_disclosure_version: "v4" }); resolveNew({ sharing_available: false });
    await act(async () => { await Promise.all([oldMeta, newMeta]); });
  }
}, 30_000);


it("a retired consent list cannot replace the newer view list", async () => {
  const { default: Renderer, act } = await import("react-test-renderer");
  let resolveOld!: (value: any) => void;
  let resolveNew!: (value: any) => void;
  const oldList = new Promise<any>(resolve => { resolveOld = resolve; });
  const newList = new Promise<any>(resolve => { resolveNew = resolve; });
  const listMock = vi.mocked(api.listConsents);
  listMock.mockReturnValueOnce(oldList).mockReturnValueOnce(newList);
  vi.mocked(api.meta).mockResolvedValue({ sharing_available: true, sharing_disclosure_version: "v4" } as never);
  const host = (mode: "visible" | "hidden") => <React.Activity mode={mode}><TherapistShareScreen navigation={nav} /></React.Activity>;
  let root!: import("react-test-renderer").ReactTestRenderer;
  const tick = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
  try {
    await act(async () => { root = Renderer.create(host("visible")); });
    await tick();
    expect(listMock).toHaveBeenCalledTimes(1);
    await act(async () => { root.update(host("hidden")); });
    await act(async () => { root.update(host("visible")); });
    await tick();
    expect(listMock).toHaveBeenCalledTimes(2);
    await act(async () => { resolveNew([{ ...activeConsent, display_name: "Dr. New" }]); await newList; });
    await tick();
    expect(JSON.stringify(root.toJSON())).toContain("Dr. New");
    await act(async () => { resolveOld([{ ...activeConsent, display_name: "Dr. Old" }]); await oldList; });
    await tick();
    expect(JSON.stringify(root.toJSON()), "newer consent list must survive retired list").toContain("Dr. New");
    expect(JSON.stringify(root.toJSON())).not.toContain("Dr. Old");
  } finally {
    if (root) await act(async () => { root.unmount(); });
    resolveOld([]); resolveNew([]);
    await act(async () => { await Promise.all([oldList, newList]); });
  }
}, 30_000);


it("a retired metadata completion cannot end a newer loading check", async () => {
  const { default: Renderer, act } = await import("react-test-renderer");
  let resolveOld!: (value: any) => void;
  let resolveNew!: (value: any) => void;
  const oldMeta = new Promise<any>(resolve => { resolveOld = resolve; });
  const newMeta = new Promise<any>(resolve => { resolveNew = resolve; });
  const metaMock = vi.mocked(api.meta);
  metaMock.mockReturnValueOnce(oldMeta).mockReturnValueOnce(newMeta);
  const host = (mode: "visible" | "hidden") => <React.Activity mode={mode}><TherapistShareScreen navigation={nav} /></React.Activity>;
  let root!: import("react-test-renderer").ReactTestRenderer;
  const tick = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
  try {
    await act(async () => { root = Renderer.create(host("visible")); });
    expect(metaMock).toHaveBeenCalledTimes(1);
    await act(async () => { root.update(host("hidden")); });
    await act(async () => { root.update(host("visible")); });
    expect(metaMock).toHaveBeenCalledTimes(2);
    await act(async () => { resolveOld({ sharing_available: false }); await oldMeta; });
    await tick();
    expect(JSON.stringify(root.toJSON()).includes("Can’t reach the server") || JSON.stringify(root.toJSON()).includes("Therapist sharing unavailable"), "older completion must not end new loading").toBe(false);
    await act(async () => { resolveNew({ sharing_available: true, sharing_disclosure_version: "v4" }); await newMeta; });
    await tick();
    expect(JSON.stringify(root.toJSON())).toContain("Add your therapist");
  } finally {
    if (root) await act(async () => { root.unmount(); });
    resolveOld({ sharing_available: false }); resolveNew({ sharing_available: true, sharing_disclosure_version: "v4" });
    await act(async () => { await Promise.all([oldMeta, newMeta]); });
  }
}, 30_000);


it("a retired metadata rejection cannot erase a newer disabled response", async () => {
  const { default: Renderer, act } = await import("react-test-renderer");
  let rejectOld!: (value: any) => void;
  let resolveNew!: (value: any) => void;
  const oldMeta = new Promise<any>((_resolve, reject) => { rejectOld = reject; });
  const newMeta = new Promise<any>(resolve => { resolveNew = resolve; });
  const metaMock = vi.mocked(api.meta);
  metaMock.mockReturnValueOnce(oldMeta).mockReturnValueOnce(newMeta);
  const host = (mode: "visible" | "hidden") => <React.Activity mode={mode}><TherapistShareScreen navigation={nav} /></React.Activity>;
  let root!: import("react-test-renderer").ReactTestRenderer;
  const tick = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
  try {
    await act(async () => { root = Renderer.create(host("visible")); });
    expect(metaMock).toHaveBeenCalledTimes(1);
    await act(async () => { root.update(host("hidden")); });
    await act(async () => { root.update(host("visible")); });
    expect(metaMock).toHaveBeenCalledTimes(2);
    await act(async () => { resolveNew({ sharing_available: false }); await newMeta; });
    await tick();
    expect(JSON.stringify(root.toJSON())).toContain("Therapist sharing unavailable");
    await act(async () => { rejectOld(new Error("controlled retired meta failure")); await oldMeta.catch(() => {}); });
    await tick();
    expect(JSON.stringify(root.toJSON()), "newer disabled sharing must survive retired metadata rejection").toContain("Therapist sharing unavailable");
    expect(JSON.stringify(root.toJSON())).not.toContain("Add your therapist");
    expect(vi.mocked(api.listConsents)).not.toHaveBeenCalled();
  } finally {
    if (root) await act(async () => { root.unmount(); });
    rejectOld(new Error("controlled cleanup")); resolveNew({ sharing_available: false });
    await act(async () => { await Promise.allSettled([oldMeta, newMeta]); });
  }
}, 30_000);


it("a retired consent rejection cannot erase the newer view list", async () => {
  const { default: Renderer, act } = await import("react-test-renderer");
  let rejectOld!: (value: any) => void;
  let resolveNew!: (value: any) => void;
  const oldList = new Promise<any>((_resolve, reject) => { rejectOld = reject; });
  const newList = new Promise<any>(resolve => { resolveNew = resolve; });
  const listMock = vi.mocked(api.listConsents);
  listMock.mockReturnValueOnce(oldList).mockReturnValueOnce(newList);
  vi.mocked(api.meta).mockResolvedValue({ sharing_available: true, sharing_disclosure_version: "v4" } as never);
  const host = (mode: "visible" | "hidden") => <React.Activity mode={mode}><TherapistShareScreen navigation={nav} /></React.Activity>;
  let root!: import("react-test-renderer").ReactTestRenderer;
  const tick = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
  try {
    await act(async () => { root = Renderer.create(host("visible")); });
    await tick();
    expect(listMock).toHaveBeenCalledTimes(1);
    await act(async () => { root.update(host("hidden")); });
    await act(async () => { root.update(host("visible")); });
    await tick();
    expect(listMock).toHaveBeenCalledTimes(2);
    await act(async () => { resolveNew([{ ...activeConsent, display_name: "Dr. New" }]); await newList; });
    await tick();
    expect(JSON.stringify(root.toJSON())).toContain("Dr. New");
    await act(async () => { rejectOld(new Error("controlled retired list failure")); await oldList.catch(() => {}); });
    await tick();
    expect(JSON.stringify(root.toJSON()), "newer consent list must survive retired rejection").toContain("Dr. New");
    expect(JSON.stringify(root.toJSON())).not.toContain("Dr. Old");
  } finally {
    if (root) await act(async () => { root.unmount(); });
    rejectOld(new Error("controlled cleanup")); resolveNew([]);
    await act(async () => { await Promise.allSettled([oldList, newList]); });
  }
}, 30_000);


async function exercisePendingProofAfterVaultChange(kind: "owner" | "key"): Promise<void> {
  const TestRenderer = await import("react-test-renderer");
  const { localWriteScopeEpoch } = await import("../../src/localWriteGuard");
  const proof = { ok: true as const, verifierB64: authKeyB64() };
  let release!: (value: typeof proof) => void;
  const delayed = new Promise<typeof proof>(resolve => { release = resolve; });
  verifyPasswordForVault.mockImplementationOnce(() => delayed);
  vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 2), dataKey: Buffer.alloc(32, 7) }, "user-1");
  let root!: Awaited<ReturnType<typeof render>>;
  let pending: Promise<unknown> | undefined;
  const settle = async () => { for (let i = 0; i < 3; i++) await TestRenderer.act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
  const type = async (placeholder: string, value: string) => { const field = inputByPlaceholder(root, placeholder); await TestRenderer.act(async () => { field.props.onChangeText(value); }); };
  const press = async (label: string) => { const button = touchableByLabel(root, label); await TestRenderer.act(async () => { await button.props.onPress?.({ nativeEvent: { timestamp: Date.now() }, currentTarget: 1, target: 1 }); }); await settle(); };
  try {
    await TestRenderer.act(async () => { root = TestRenderer.create(<TherapistShareScreen navigation={nav} />); });
    await settle();
    await type("e.g. 7X2KQM4N", "7X2KQM4N");
    await press("Find my therapist");
    await press("Share with Dr. Real");
    const buttons = lastAlert()[2] ?? [];
    const accept = buttons.find(button => button.text === "Fingerprints match — continue");
    expect(accept?.onPress).toBeTypeOf("function");
    await TestRenderer.act(async () => { accept!.onPress!(); });
    await settle();
    await type("password", "correct horse");
    const confirm = touchableByLabel(root, "Confirm with password");
    await TestRenderer.act(async () => { pending = confirm.props.onPress?.() as Promise<unknown>; });
    expect(verifyPasswordForVault).toHaveBeenCalledTimes(1);
    expect(pending).toBeInstanceOf(Promise);
    const epoch = localWriteScopeEpoch();
    const oldKey = vault.get().dataKey;
    await TestRenderer.act(async () => {
      const nextKey = kind === "owner" ? oldKey : Buffer.alloc(32, 9);
      vault.unlock({ masterKey: Buffer.alloc(32), authKey: Buffer.alloc(32, 2), dataKey: nextKey }, kind === "owner" ? "user-2" : "user-1");
    });
    expect(localWriteScopeEpoch()).toBe(epoch);
    expect(vault.ownerUserId()).toBe(kind === "owner" ? "user-2" : "user-1");
    if (kind === "owner") expect(vault.get().dataKey).toBe(oldKey);
    else expect(vault.get().dataKey).not.toBe(oldKey);
    await TestRenderer.act(async () => { release(proof); await pending; });
    expect(api.grantConsent).not.toHaveBeenCalled();
  } finally {
    release(proof);
    await TestRenderer.act(async () => { if (pending) await Promise.allSettled([pending]); if (root) root.unmount(); });
    vault.lock();
  }
}
it("retired proof cannot grant after the vault owner changes", async () => { await exercisePendingProofAfterVaultChange("owner"); });
it("retired proof cannot grant after the same-owner data key changes", async () => { await exercisePendingProofAfterVaultChange("key"); });

it("keeps sharing status unknown when a hidden consent read settles before the current read", async () => {
  const { default: Renderer, act } = await import("react-test-renderer");
  type Consents = Awaited<ReturnType<typeof api.listConsents>>;
  let finishOld!: (value: Consents) => void;
  let finishCurrent!: (value: Consents) => void;
  const old = new Promise<Consents>(resolve => { finishOld = resolve; });
  const current = new Promise<Consents>(resolve => { finishCurrent = resolve; });
  vi.mocked(api.listConsents).mockReturnValueOnce(old).mockReturnValueOnce(current);
  const screen = (mode: "hidden" | "visible") =>
    <React.Activity mode={mode}><TherapistShareScreen navigation={nav} /></React.Activity>;
  let root!: import("react-test-renderer").ReactTestRenderer;
  await act(async () => { root = Renderer.create(screen("visible")); });
  try {
    expect(api.listConsents).toHaveBeenCalledTimes(1);
    await act(async () => root.update(screen("hidden")));
    await act(async () => root.update(screen("visible")));
    expect(api.listConsents).toHaveBeenCalledTimes(2);
    await act(async () => finishOld([]));
    expect(textOf(root)).not.toContain("You are not sharing with anyone");
    await act(async () => finishCurrent([activeConsent] as Consents));
    expect(textOf(root)).toContain("Dr. Active");
    expect(textOf(root)).not.toContain("You are not sharing with anyone");
  } finally {
    finishOld([]);
    finishCurrent([]);
    await act(async () => root.unmount());
  }
});
