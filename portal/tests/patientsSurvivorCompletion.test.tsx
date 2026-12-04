import { enrolledSession } from "./helpers/enrolledSession";
// @vitest-environment jsdom
import { webcrypto } from "node:crypto";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, ApiError, auth, type InsightsSummary, type Patient } from "../src/api";
import * as crypto from "../src/crypto";
import { PatientsView, resetScanConfirmation } from "../src/views/PatientsView";
import type { PortalSession } from "../src/views/PatientView";

function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  return { promise, resolve, reject };
}
const patients: Patient[] = ["First", "Second"].map((username, i) => ({
  username,
  user_id: String(i + 1).repeat(32),
  status: "active",
  granted_at: "2026-11-29",
  revoked_at: null,
  ephemeral_pub: null,
  wrapped_key: null,
}));
const noPatterns: InsightsSummary = {
  phase: "warming",
  state_seq: 0,
  blob: null,
  active_days: 0,
  streak: 0,
  days_remaining: 3,
};
let host: HTMLDivElement;
let view: Root;
let session: PortalSession;

beforeEach(async () => {
  resetScanConfirmation();
  host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  const pair = await webcrypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ]);
  session = {
    username: "reader",
    userId: "a".repeat(32),
    noteKey: new Uint8Array(32),
    noteKeyV2: new Uint8Array(32),
    privateKey: pair.privateKey as unknown as CryptoKey,
    publicKeyB64: Buffer.from(await webcrypto.subtle.exportKey("spki", pair.publicKey)).toString(
      "base64",
    ),
  };
  vi.spyOn(crypto, "keyFingerprint").mockResolvedValue("fixture fingerprint");
});
afterEach(async () => {
  await act(async () => view.unmount());
  host.remove();
  vi.restoreAllMocks();
  resetScanConfirmation();
});
async function mount() {
  await act(async () =>
    view.render(
      <PatientsView
        session={session}
        displayName="Dr. Reader"
        onOpen={() => {}}
        onSignOut={() => {}}
      />,
    ),
  );
}
function enabled(label: string): HTMLButtonElement {
  const button = Array.from(host.querySelectorAll("button")).find((e) => e.textContent === label);
  if (!button || !button.isConnected || button.disabled)
    throw new Error("SetupError: expected an enabled live button " + label);
  return button;
}
async function click(label: string) {
  await act(async () => enabled(label).click());
}
async function queuedClicks(label: string) {
  await act(async () => {
    // Two native click events are delivered in the same task, before React
    // commits the queued render. Each must still target a connected, enabled control.
    enabled(label).click();
    enabled(label).click();
  });
}

it("jumps from the caseload to setup without changing the route or creating a pairing code", async () => {
  vi.spyOn(api, "patients").mockResolvedValue(patients);
  const pairing = vi.spyOn(api, "newPairingCode");
  await mount();
  const route = window.location.href;
  await click("Connect a patient");
  expect(document.activeElement).toBe(host.querySelector("#pairing-heading"));
  expect(window.location.href).toBe(route);
  expect(pairing).not.toHaveBeenCalled();
});

it("coalesces queued scan confirmations into one audited read per patient", async () => {
  vi.spyOn(api, "patients").mockResolvedValue(patients);
  const first = pending<InsightsSummary>();
  const insights = vi
    .spyOn(api, "patientInsights")
    .mockImplementation((id) =>
      id === patients[0]!.user_id ? first.promise : Promise.resolve(noPatterns),
    );
  await mount();
  await click("Scan caseload for triage");
  await queuedClicks("Start the triage scan");
  const pendingReads = insights.mock.calls.map(([id]) => id);
  await act(async () => first.resolve(noPatterns));
  expect(pendingReads).toEqual([patients[0]!.user_id]);
  expect(insights.mock.calls.map(([id]) => id)).toEqual(patients.map((p) => p.user_id));
  expect(host.textContent?.match(/0 patterns \(scanned just now\)/g)).toHaveLength(2);
});

it("keeps freshly scanned rows when the last read from a superseded roster fails", async () => {
  const firstList = pending<Patient[]>();
  const refreshedList = pending<Patient[]>();
  vi.spyOn(api, "patients")
    .mockRejectedValueOnce(new Error("temporarily unavailable"))
    .mockImplementationOnce(() => firstList.promise)
    .mockImplementationOnce(() => refreshedList.promise);
  const retiredLastRead = pending<InsightsSummary>();
  const reads = vi
    .spyOn(api, "patientInsights")
    .mockResolvedValueOnce(noPatterns)
    .mockImplementationOnce(() => retiredLastRead.promise)
    .mockResolvedValue(noPatterns);
  await mount();
  await queuedClicks("Retry loading patients");
  await act(async () => firstList.resolve(patients));
  await click("Scan caseload for triage");
  await click("Start the triage scan");
  expect(reads).toHaveBeenCalledTimes(2);
  await act(async () => refreshedList.resolve(patients.map((p) => ({ ...p }))));
  await click("Scan caseload for triage");
  await click("Start the triage scan");
  expect(reads).toHaveBeenCalledTimes(4);
  const rows = () => (host.textContent ?? "").match(/0 patterns \(scanned just now\)/g) ?? [];
  expect(rows()).toHaveLength(2);
  await act(async () => retiredLastRead.reject(new Error("the retired read ended")));
  expect(rows(), "the stale failure must preserve both newer scan results").toHaveLength(2);
});

it("keeps the real pairing control disabled until the original pairing request returns", async () => {
  vi.spyOn(api, "patients").mockResolvedValue([]);
  const outstanding = pending<Awaited<ReturnType<typeof api.newPairingCode>>>();
  const calls = vi.spyOn(api, "newPairingCode").mockImplementation(() => outstanding.promise);
  await mount();
  await click("Generate pairing code");
  const generating = Array.from(host.querySelectorAll("button")).find(
    (e) => e.textContent === "Generating…",
  );
  expect(generating?.isConnected).toBe(true);
  expect(generating?.disabled).toBe(true);
  await act(async () => generating!.click());
  expect(calls).toHaveBeenCalledOnce();
  await act(async () => outstanding.resolve({ code: "AB23CD45", expires_in: 900 }));
  expect(host.textContent).toContain("AB23CD45");
});

it("coalesces queued pairing activations and allows a new code after completion", async () => {
  vi.spyOn(api, "patients").mockResolvedValue([]);
  const held = pending<Awaited<ReturnType<typeof api.newPairingCode>>>();
  const generate = vi.spyOn(api, "newPairingCode").mockImplementation(() => held.promise);
  await mount();
  await queuedClicks("Generate pairing code");
  const concurrentRequests = generate.mock.calls.length;
  await act(async () => held.resolve({ code: "FIRSTCODE", expires_in: 900 }));
  expect(host.querySelector(".pairing-code")?.textContent).toBe("FIRSTCODE");
  expect(concurrentRequests, "queued activations share one issuance").toBe(1);

  generate.mockResolvedValue({ code: "NEXTCODE", expires_in: 900 });
  await click("Generate pairing code");
  expect(generate).toHaveBeenCalledTimes(2);
  expect(host.querySelector(".pairing-code")?.textContent).toBe("NEXTCODE");
});

it("allows a clinician to generate a pairing code after a failed attempt", async () => {
  vi.spyOn(api, "patients").mockResolvedValue([]);
  const generate = vi.spyOn(api, "newPairingCode")
    .mockRejectedValueOnce(new ApiError(400, "fixture rejection"))
    .mockResolvedValue({ code: "RETRYCODE", expires_in: 900 });
  await mount();
  await click("Generate pairing code");
  expect(host.textContent).toContain("could not create a pairing code");
  await click("Generate pairing code");
  expect(generate).toHaveBeenCalledTimes(2);
  expect(host.querySelector(".pairing-code")?.textContent).toBe("RETRYCODE");
});

it("keeps pairing requests owned by their clinician across a session handoff", async () => {
  vi.spyOn(api, "patients").mockResolvedValue([]);
  const previous = pending<Awaited<ReturnType<typeof api.newPairingCode>>>();
  const current = pending<Awaited<ReturnType<typeof api.newPairingCode>>>();
  const generate = vi.spyOn(api, "newPairingCode")
    .mockImplementationOnce(() => previous.promise)
    .mockImplementationOnce(() => current.promise);
  await mount();
  await click("Generate pairing code");
  session = { ...session, userId: "b".repeat(32), username: "replacement" };
  await mount();
  await click("Generate pairing code");
  expect(generate).toHaveBeenCalledTimes(2);
  await act(async () => previous.resolve({ code: "RETIRED", expires_in: 900 }));
  expect(host.textContent).not.toContain("RETIRED");
  const generating = Array.from(host.querySelectorAll("button")).find(
    (button) => button.textContent === "Generating…",
  );
  expect(generating?.disabled).toBe(true);
  await act(async () => current.resolve({ code: "CURRENT", expires_in: 900 }));
  expect(host.querySelector(".pairing-code")?.textContent).toBe("CURRENT");
});

async function enter(label: string, text: string) {
  const field = Array.from(host.querySelectorAll("label")).find((e) => e.textContent === label);
  const input = field?.control;
  if (!(input instanceof HTMLInputElement)) throw new Error("SetupError: missing input " + label);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it.each(["setup", "enable", "disable"] as const)(
  "keeps a replacement clinician’s security panel independent of a late %s response",
  async (subject) => {
    const profile = {
      username: "reader",
      display_name: "Dr. Reader",
      wrap_pub_key: session.publicKeyB64,
      wrap_key_blob: "unused",
      totp_enabled: subject === "disable",
    };
    const enrollment = {
      secret_base32: "JBSWY3DPEHPK3PXP",
      otpauth_uri: "otpauth://totp/Fathom:test?secret=JBSWY3DPEHPK3PXP",
    };
    const setup = pending<typeof enrollment>();
    const enable = pending<{ session: typeof enrolledSession; backup_codes: string[] }>();
    const disable = pending<null>();
    vi.spyOn(api, "patients").mockResolvedValue([]);
    vi.spyOn(api, "me")
      .mockResolvedValueOnce(profile)
      .mockResolvedValue({ ...profile, username: "second", totp_enabled: false });
    vi.spyOn(auth, "saltFor").mockResolvedValue({ salt: "QUJDREVGR0hJSktMTU5PUA==" });
    vi.spyOn(crypto, "deriveMasterKey").mockImplementation(async () => new Uint8Array(32));
    vi.spyOn(crypto, "derivePortalKeys").mockImplementation(async () => ({
      authKey: new Uint8Array(32),
      noteKey: new Uint8Array(32),
      wrapKek: new Uint8Array(32),
    }));
    const started = vi
      .spyOn(api, "totpSetup")
      .mockImplementation(() =>
        subject === "setup" ? setup.promise : Promise.resolve(enrollment),
      );
    const enabledRequest = vi.spyOn(api, "totpEnable").mockImplementation(() => enable.promise);
    const disabledRequest = vi.spyOn(api, "totpDisable").mockImplementation(() => disable.promise);
    await mount();
    await click("Show account security");
    if (subject === "disable") {
      await enter("Current password (to disable two-factor)", "first session");
      await enter("6-digit code (to disable two-factor)", "123456");
      await click("Disable two-factor");
      expect(disabledRequest).toHaveBeenCalledOnce();
    } else {
      await enter("Current password (to authorize setup)", "first session");
      await click("Set up authenticator");
      expect(started).toHaveBeenCalledOnce();
      if (subject === "enable") {
        await enter("Current password (to authorize setup)", "first session");
        await enter("6-digit code from the app", "123456");
        await click("Enable two-factor");
        expect(enabledRequest).toHaveBeenCalledOnce();
      }
    }
    await act(async () =>
      view.render(
        <PatientsView
          session={{ ...session, userId: "b".repeat(32), username: "second" }}
          displayName="Second clinician"
          onOpen={() => {}}
          onSignOut={() => {}}
        />,
      ),
    );
    await click("Show account security");
    const before = host.textContent;
    expect(
      Array.from(host.querySelectorAll("button")).some(
        (button) => button.textContent === "Set up authenticator",
      ),
    ).toBe(true);
    await act(async () => {
      setup.resolve(enrollment);
      enable.resolve({ session: enrolledSession, backup_codes: ["FIRST-ACCOUNT-CODE"] });
      disable.resolve(null);
    });
    expect(host.textContent, "a retired operation cannot alter the new clinician’s panel").toBe(
      before,
    );
    expect(host.textContent).not.toContain("FIRST-ACCOUNT-CODE");
    expect(host.textContent).not.toContain(enrollment.secret_base32);
  },
);
