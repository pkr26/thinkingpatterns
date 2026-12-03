import { createRoot } from "react-dom/client";
import { Button, Card, Field } from "../../src/ui";
import "./gallery";

function Presentation() {
  const token = "MZXW6YTBOI".repeat(9);
  return (
    <div id="presentation-contracts">
      <div className="no-print" id="compact-portal" style={{ width: 220 }}>
        <div className="portal-main" id="new-caseload">
          <header className="portal-head">
            <h1>Patients ready for review</h1>
            <Button label="Change account settings" onPress={() => undefined} />
          </header>
          <p>New patients appear here.</p>
        </div>
        <div className="login-wrap" id="compact-login">
          <h2 className="login-title">Clinician sign in</h2>
          <Field label="Account" value="demo" onChange={() => undefined} />
        </div>
        <svg
          id="compact-qr"
          className="totp-qr"
          viewBox="0 0 240 240"
          width="240"
          height="240"
          role="img"
          aria-label="Test authenticator image"
        >
          <rect width="240" height="240" fill="white" />
          <path d="M10 10h40v40H10z" />
        </svg>
        <div className="section-label">Paired patients</div>
      </div>
      <div className="no-print" style={{ width: 220 }}>
        <div id="narrow-password">
          <Field
            label="Private password"
            type="password"
            value="synthetic"
            onChange={() => undefined}
            reveal
          />
        </div>
        <Card title="Authenticator setup">
          <div className="totp-secret" id="auth-secret">
            <p className="mono-secret">{token}</p>
            <p className="mono-uri">{"otpauth://totp/Fathom:long-operator-name?secret=" + token}</p>
          </div>
          <div className="totp-codes" id="recover-actions">
            <div className="recovery-codes" tabIndex={0}>
              <p>sample-code-one</p>
              <p>sample-code-two</p>
            </div>
            <Button label="I saved my recovery codes" onPress={() => undefined} />
          </div>
        </Card>
        <div className="stack" id="patient-actions">
          <Button label="Session chart" onPress={() => undefined} />
          <Button label="Review consent" onPress={() => undefined} />
        </div>
        <p className="note" id="portal-annotation">
          {"First observation\nSecond observation"}
        </p>
        <label className="confirm-label" id="pending-consent">
          <input type="checkbox" />
          Confirm that the patient approved each of the observations listed in the private chart.
        </label>
      </div>
      <main>
        <div className="no-print" id="clinical-charts" style={{ width: "min(380px, 100%)" }}>
          {/* Match the SVG coordinate systems used by MoodSparkline and MeasureTrend. */}
          {[
            { name: "sparkline", height: 48, label: "Mood over three check-ins" },
            { name: "trend", height: 40, label: "Measure scores over three readings" },
          ].map(({ name, height, label }) => (
            <svg
              key={name}
              className={name}
              viewBox={`0 0 320 ${height}`}
              role="img"
              aria-label={label}
            >
              <line x1="0" y1={height / 2} x2="320" y2={height / 2} stroke="currentColor" />
              <path d="M0 20 L160 12 L320 30" fill="none" stroke="currentColor" />
            </svg>
          ))}
        </div>
        <section className="print-only" id="prior-version">
          <div className="print-prior">
            <p>{"First version\nSecond observation"}</p>
          </div>
        </section>
      </main>
    </div>
  );
}
createRoot(document.getElementById("contract-root")!).render(<Presentation />);
