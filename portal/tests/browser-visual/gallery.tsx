import { createRoot } from "react-dom/client";
import { useState } from "react";
import { Button, Card, Disclosure, ErrorBanner, Field, InfoBanner, Note, PasswordStrengthMeter } from "../../src/ui";
const noop = () => undefined;
function Gallery() {
  const [value, setValue] = useState("Synthetic clinician");
  return <>
    <header className="portal-head no-print"><h1>Fathom therapist portal</h1><Button label="Sign out" variant="ghost" onPress={noop} /></header>
    <main className="portal-main">
      <div className="no-print">
        <h1>Patient presentation and print privacy</h1>
        <Card title="Actions"><div className="row"><Button label="Save note" onPress={noop} /><Button label="Disabled" disabled /><Button label="Delete" danger onPress={noop} /><Button label="Secondary" variant="ghost" small onPress={noop} /></div></Card>
        <Card title="Account controls" deep>
          <Field label="Clinician" value={value} onChange={setValue} />
          <Field label="Password" type="password" reveal value="strong-example-passphrase" onChange={noop} />
          <Field label="Empty input" value="" placeholder="Readable placeholder" onChange={noop} />
          <label className="field"><span className="field__label">Patient selection</span><span className="select-wrap"><select className="select" defaultValue="first"><option value="first">First synthetic patient</option><option>Second synthetic patient</option></select></span></label>
          <label className="field"><span className="field__label">Private note</span><textarea className="textarea" rows={3} defaultValue={"A synthetic note.\nSecond line stays on the next line."} /></label>
          <label className="checkbox"><input type="checkbox" defaultChecked /> Confirm the patient consent</label>
          {([1, 2, 3, 4] as const).map(strength => <PasswordStrengthMeter key={strength} strength={strength} />)}
        </Card>
        <Card title="Notices"><ErrorBanner message="The request failed; the private note remains available." /><InfoBanner message="Consent is active." /><InfoBanner message="A page-wide informational notice." flush />
          <Note tone="muted">Additional context.</Note><Note tone="ok">Saved securely.</Note><Note tone="warn">Review the current consent.</Note><Note tone="danger">Confirm before removing access.</Note>
          <Disclosure summary="Privacy details">Patient content is excluded from the printable summary.</Disclosure>
        </Card>
        <Card title="Safety context" tone="danger"><p className="measure-flag">A safety-related response needs review.</p></Card>
        <Card title="Caseload presentation">
          <h2 className="section-label section-label--flush">Active patients</h2>
          <div className="toolbar"><label className="toolbar__search">Search<input className="input" placeholder="Patient name" /></label><label className="toolbar__sort">Sort<span className="select-wrap"><select className="select" defaultValue="recent"><option value="recent">Most recent</option></select></span></label></div>
          <div className="row-between"><span className="patient-name">Synthetic patient</span><Button label="Open patient" onPress={noop} /></div>
          <div className="row-between"><span className="patient-name patient-name--sm">Second patient</span><span className="hint">Consent active</span></div>
          <hr className="divider" /><p className="pairing-code">482 619</p><p className="fingerprint">bcfe0231456789abcfe0231456789abcfe0231456789</p>
          <div className="scan-confirm"><label className="confirm-label"><input type="checkbox" defaultChecked />I understand that this scan uses consented data.</label><Button label="Run consented scan" onPress={noop} /></div>
        </Card>
        <Card title="Authenticator setup and recovery">
          <div className="totp-secret"><p className="mono-secret">ABCD EFGH IJKL MNOP QRST UVWX</p><p className="mono-uri">otpauth://totp/Fathom:synthetic-clinician?secret=EXAMPLE-ONLY-ABCDEFGHIJK</p></div>
          <div className="totp-codes"><div className="recovery-codes" tabIndex={0}><p>demo-recovery-one</p><p>demo-recovery-two</p><p>demo-recovery-three</p><p>demo-recovery-four</p></div></div>
          <svg className="totp-qr" viewBox="0 0 200 200" width="200" role="img" aria-label="Synthetic authenticator image"><rect width="200" height="200" fill="white" /><path d="M20 20h50v50H20zM130 20h50v50h-50zM20 130h50v50H20z" fill="black" /></svg>
        </Card>
        <Card title="Consented chart and clinician notes">
          <h2 className="section-label section-label--gap">Evidence and context</h2>
          <dl className="evidence-grid"><div><dt>Observations</dt><dd>12</dd></div><div><dt>Eligible days</dt><dd>8</dd></div></dl>
          <svg className="sparkline" viewBox="0 0 420 48" role="img" aria-label="Synthetic mood trend"><polyline points="0,40 84,24 168,32 252,8 336,20 420,12" fill="none" stroke="currentColor" /></svg>
          <svg className="trend" viewBox="0 0 420 40" role="img" aria-label="Synthetic measure trend"><polyline points="0,32 140,20 280,28 420,8" fill="none" stroke="currentColor" /></svg>
          <article className="entry-row"><strong className="entry-date">2026-12-02</strong><span className="entry-mood">Good</span><p className="entry-text">{"A synthetic evidence excerpt.\nIts original line break remains visible."}</p></article>
          <label className="field"><span className="field__label">Find clinician notes</span><input className="input note-search" placeholder="Search private notes" /></label>
          <div className="tpl-row"><span className="tpl-row__label hint">Templates</span><button className="tpl-chip" type="button">Follow-up</button><button className="tpl-chip" type="button">Session summary</button></div>
          <p className="note-date">2026-12-03</p><p className="note-anchor">Pattern anchor: synthetic-1</p><p className="delete-confirm">Confirm note deletion?</p>
          <div className="history-line"><p>{"An earlier note.\nA second line remains separate."}</p></div>
          <div className="row row--wrap mt-6"><span className="hint">First row</span><span className="hint">Second row</span></div>
          <p className="mt-8 mb-10 mono">A synthetic identifier</p><p className="mb-14 unlocking">Unlocking the consented chart…</p>
        </Card>
        <section className="login-main"><div className="login-wrap"><h2 className="login-title">Therapist sign in</h2><form className="login-form" onSubmit={e => e.preventDefault()}><Field label="Username" value="synthetic-clinician" onChange={noop} /><Field label="Sign-in password" type="password" value="synthetic-password" onChange={noop} /><Button type="submit" label="Sign in" /></form></div></section>
      </div>
      <section className="print-only">
        <h1>Consented patient summary</h1><p className="print-meta">Synthetic patient • 2026-12-03</p>
        <h2 className="print-h2">Check-in summary</h2><p className="print-line">Completed measures: 2</p><p className="print-flag">Safety-related response recorded</p>
        <article className="print-item"><strong>Summary item</strong><p className="print-evidence">Consented summary context only.</p><div className="print-note"><p className="print-note-p">{"Multiline summary\nSecond line"}</p></div><span className="print-edited">Edited</span><div className="print-prior"><p>Earlier summary.</p></div><p className="print-prior-line">Prior version.</p></article>
        <footer className="print-footer">Prepared from consented summary data.</footer>
      </section>
    </main>
  </>;
}
createRoot(document.getElementById("root")!).render(<Gallery />);
