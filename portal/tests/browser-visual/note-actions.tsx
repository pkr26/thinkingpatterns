import { createRoot } from "react-dom/client";
import { setSession } from "../../src/api";
import { PatientView } from "../../src/views/PatientView";
import { encrypt, toBase64 } from "../../../web/src/crypto/core";
import { buildAad } from "../../../web/src/crypto/aad";
import { wrapDataKeyForTherapist } from "../../../web/src/crypto/sharing";

async function renderSavedNote() {
  const clinicianId = crypto.randomUUID();
  const patientId = crypto.randomUUID();
  const noteId = crypto.randomUUID();
  const pair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"],
  );
  const publicKeyB64 = toBase64(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)));
  const grant = await wrapDataKeyForTherapist(
    crypto.getRandomValues(new Uint8Array(32)), publicKeyB64, patientId, clinicianId,
  );
  const noteKey = crypto.getRandomValues(new Uint8Array(32));
  const blob = toBase64(await encrypt(
    noteKey, new TextEncoder().encode(JSON.stringify({ v: 1, text: "A synthetic saved note" })),
    buildAad("note", clinicianId, patientId, noteId),
  ));
  const note = {
    id: crypto.randomUUID(), client_note_id: noteId, pattern_pid: null,
    version: 2, created_at: "2026-10-01", updated_at: "2026-10-02", blob,
  };
  const originalFetch = window.fetch.bind(window);
  window.fetch = (resource, options) => {
    const url = new URL(resource instanceof Request ? resource.url : resource.toString(), location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith("/api/v1/"))
      return originalFetch(resource, options);
    if (url.pathname.endsWith("/notes"))
      return Promise.resolve(Response.json([note], { headers: { "X-Notes-Revision": "1" } }));
    if (url.pathname.endsWith("/insights"))
      return Promise.resolve(Response.json({ phase: "insight", blob: null, active_days: 1, days_remaining: 0, streak: 1, state_seq: 0 }));
    return Promise.resolve(Response.json([]));
  };
  setSession("synthetic-clinician", location.origin);
  createRoot(document.getElementById("root")!).render(
    <PatientView
      patient={{
        user_id: patientId, username: "ana", granted_at: "2026-10-01", revoked_at: null,
        status: "active", ephemeral_pub: grant.ephemeralPubB64, wrapped_key: grant.wrappedKeyB64,
      }}
      session={{
        userId: clinicianId, username: "clinician", publicKeyB64, privateKey: pair.privateKey,
        noteKey: crypto.getRandomValues(new Uint8Array(32)), noteKeyV2: noteKey,
      }}
      onBack={() => undefined}
    />,
  );
}
void renderSavedNote().catch(error => { document.body.dataset.fixtureError = String(error); });
