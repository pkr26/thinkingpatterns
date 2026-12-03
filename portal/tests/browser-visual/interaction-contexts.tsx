import { createRoot } from "react-dom/client";
import { setSession } from "../../src/api";
import { LoginView } from "../../src/views/LoginView";
import { PatientView } from "../../src/views/PatientView";
import { encrypt, toBase64 } from "../../../web/src/crypto/core";
import { buildAad } from "../../../web/src/crypto/aad";
import { wrapDataKeyForTherapist } from "../../../web/src/crypto/sharing";

async function showTranslatedEvidence() {
  const clinicianId = crypto.randomUUID();
  const patientId = crypto.randomUUID();
  const entryId = crypto.randomUUID();
  const date = "2026-11-01";
  const pair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const publicKeyB64 = toBase64(
    new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)),
  );
  const key = crypto.getRandomValues(new Uint8Array(32));
  const grant = await wrapDataKeyForTherapist(
    key,
    publicKeyB64,
    patientId,
    clinicianId,
  );
  const encode = async (value: unknown, ...parts: string[]) =>
    toBase64(
      await encrypt(
        key,
        new TextEncoder().encode(JSON.stringify(value)),
        buildAad(...parts),
      ),
    );
  const pattern = {
    kind: "temporal",
    label: "work",
    occurrences: 5,
    confidence: 0.7,
    detail: { pattern_pid: "temporal:work", evidence_dates: [date] },
  };
  const summary = {
    phase: "insight",
    state_seq: 7,
    active_days: 45,
    days_remaining: 0,
    streak: 2,
    blob: await encode(
      {
        v: 2,
        state_seq: 7,
        stats: { total_entries: 6, active_days: 6, patterns: [pattern] },
      },
      "insights",
      patientId,
      "patterns",
    ),
  };
  const entry = {
    id: entryId,
    client_entry_id: entryId,
    entry_date: date,
    content_version: 1,
    blob: await encode(
      {
        v: 3,
        text: "Una pausa en el trabajo",
        english_text: "A break at work",
        transcript_lang: "es",
        input_mode: "voice",
        sentiment: 0.3,
        created_at: date + "T12:00:00Z",
      },
      "entry",
      patientId,
      entryId,
      "1",
    ),
  };
  const normalFetch = window.fetch.bind(window);
  window.fetch = async (resource, options) => {
    const url = new URL(
      resource instanceof Request ? resource.url : resource.toString(),
      location.href,
    );
    if (url.origin !== location.origin || !url.pathname.startsWith("/api/v1/"))
      return normalFetch(resource, options);
    if (url.pathname.endsWith("/insights")) return Response.json(summary);
    if (url.pathname.endsWith("/entries")) return Response.json([entry]);
    return Response.json([]);
  };
  setSession("synthetic-clinician", location.origin);
  createRoot(document.getElementById("root")!).render(
    <PatientView
      patient={{
        user_id: patientId,
        username: "local-patient",
        status: "active",
        granted_at: date + "T00:00:00Z",
        revoked_at: null,
        share_voice: false,
        ephemeral_pub: grant.ephemeralPubB64,
        wrapped_key: grant.wrappedKeyB64,
      }}
      session={{
        userId: clinicianId,
        username: "local-clinician",
        publicKeyB64,
        privateKey: pair.privateKey,
        noteKey: crypto.getRandomValues(new Uint8Array(32)),
        noteKeyV2: crypto.getRandomValues(new Uint8Array(32)),
      }}
      onBack={() => undefined}
    />,
  );
}
if (new URL(location.href).searchParams.get("route") === "evidence") {
  void showTranslatedEvidence().catch((error: unknown) => {
    document.body.dataset.fixtureError = String(error);
  });
} else if (new URL(location.href).searchParams.get("route") === "login") {
  createRoot(document.getElementById("root")!).render(
    <LoginView onReady={() => undefined} />,
  );
} else {
  void import("./responsive-contexts");
}
