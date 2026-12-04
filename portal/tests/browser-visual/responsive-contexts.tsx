import { createRoot } from "react-dom/client";
import { setSession } from "../../src/api";
import { PatientsView } from "../../src/views/PatientsView";
import { Field } from "../../src/ui";
import { PatientView } from "../../src/views/PatientView";
import { encrypt, toBase64 } from "../../../web/src/crypto/core";
import { buildAad } from "../../../web/src/crypto/aad";
import { wrapDataKeyForTherapist } from "../../../web/src/crypto/sharing";

const names = [
  "ana",
  "mariana_garcia_de_la_vega",
  "aria_morgan_long_patient_name",
];
const records = names.map((username, i) => ({
  user_id: crypto.randomUUID(),
  username,
  granted_at: "2026-11-03T10:00:00Z",
  status: i === 2 ? "revoked" : "active",
  revoked_at: i === 2 ? "2026-11-04T10:00:00Z" : null,
  share_voice: false,
}));
setSession("visual-clinician", location.origin);
const measures: {
  id: string;
  client_measure_id: string;
  measure_date: string;
  received_at: string;
  blob: string;
}[] = [];
const fetchOriginal = window.fetch.bind(window);
window.fetch = async (resource, options) => {
  const url = new URL(
    resource instanceof Request ? resource.url : resource.toString(),
    location.href,
  );
  if (url.origin === location.origin && url.pathname.startsWith("/api/v1/")) {
    if (url.pathname.endsWith("/therapist/patients"))
      return Response.json(records);
    if (url.pathname.endsWith("/measures")) return Response.json(measures);
    if (url.pathname.endsWith("/insights"))
      return Response.json({
        phase: "insight",
        blob: null,
        days_remaining: 0,
        active_days: 1,
        streak: 1,
        state_seq: 0,
      });
    return Response.json([]);
  }
  return fetchOriginal(resource, options);
};
const noop = () => undefined;
const root = createRoot(document.getElementById("root")!);
async function showChart() {
  const therapistId = crypto.randomUUID();
  const pair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const publicKeyB64 = toBase64(
    new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)),
  );
  const session = {
    userId: therapistId,
    username: "clinician",
    publicKeyB64,
    privateKey: pair.privateKey,
    noteKey: crypto.getRandomValues(new Uint8Array(32)),
    noteKeyV2: crypto.getRandomValues(new Uint8Array(32)),
  };
  const row = records[0]!;
  const dataKey = crypto.getRandomValues(new Uint8Array(32));
  const grant = await wrapDataKeyForTherapist(
    dataKey,
    publicKeyB64,
    row.user_id,
    therapistId,
  );
  const patient = {
    ...row,
    ephemeral_pub: grant.ephemeralPubB64,
    wrapped_key: grant.wrappedKeyB64,
  };
  for (const [index, score] of [1, 3].entries()) {
    const id = crypto.randomUUID(),
      date = "2026-11-0" + (index + 1);
    const bytes = new TextEncoder().encode(
      JSON.stringify({ v: 1, measure: "phq2", score, completed_at: date }),
    );
    measures.push({
      id,
      client_measure_id: id,
      measure_date: date,
      received_at: date,
      blob: toBase64(
        await encrypt(dataKey, bytes, buildAad("measure", patient.user_id, id)),
      ),
    });
  }
  root.render(
    <PatientView patient={patient} session={session} onBack={noop} />,
  );
}
if (new URL(location.href).searchParams.get("route") === "chart") {
  void showChart().catch((error: unknown) => {
    document.body.dataset.fixtureError = String(error);
  });
} else
  root.render(
    <>
      <PatientsView
        onOpen={(patient) => {
          document.body.dataset.openedPatient = patient.username;
        }}
        onSignOut={noop}
        displayName="Synthetic clinician"
      />
      <main className="portal-main" id="password-entry">
        <Field
          label="Password"
          type="password"
          value="synthetic"
          onChange={noop}
          reveal
        />
      </main>
    </>,
  );
