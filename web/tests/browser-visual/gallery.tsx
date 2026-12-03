import { createRoot } from "react-dom/client";
import { useState } from "react";
import { notifyPaletteChanged } from "../../src/tokens";
import { MOOD_OPTIONS, SLEEP_OPTIONS, ENERGY_OPTIONS } from "../../src/mood";
import {
  AppFrame, Avatar, BarScale, BottomNav, Button, Card, Checkbox, Chip, Dialog,
  DotScale, ErrorBanner, Field, MoodScale, MoreMenu, NavTabs, Note, PillNote,
  ProgressDots, ProgressTrack, SegmentedControl, Skeleton, TextArea, ToastHost, Toggle,
} from "../../src/ui";

const noop = () => undefined;
window.addEventListener("visual-theme", notifyPaletteChanged);
const navigation = [
  { id: "today", label: "Today", icon: "home" as const },
  { id: "history", label: "History", icon: "book" as const },
  { id: "insights", label: "Insights", icon: "sparkles" as const },
];
function Gallery() {
  const [checked, setChecked] = useState(true);
  const [selected, setSelected] = useState("first");
  const [text, setText] = useState("A private, multiline journal.\nA second line stays visible.");
  const [dialog, setDialog] = useState(false);
  const more = (up = false) => <MoreMenu label="More" up={up} items={[{ id: "settings", label: "Settings", icon: "sliders" }, { id: "signout", label: "Sign out", danger: true }]} activeIds={["settings"]} onSelect={noop} />;
  return <AppFrame title="Presentation regression gallery" onCrisis={noop}>
    <div className="nav-row row row--between"><NavTabs items={navigation} activeId="today" onSelect={noop} />{more()}</div>
    <div className="view-enter"><Card title="Actions and accessible states">
      <div className="row row--wrap">
        <Button label="Save private entry" icon="check" onPress={noop} />
        <Button label="Disabled" disabled onPress={noop} />
        <Button label="Delete" danger icon="trash" onPress={noop} />
        <Button label="Secondary" variant="ghost" onPress={noop} />
        <Button label="Quiet" variant="quiet" small onPress={noop} />
        <Button label="Open dialog" onPress={() => setDialog(true)} />
      </div>
      <Button label="Full width action" block onPress={noop} />
      <div className="row row--wrap"><Chip label="Selected activity" selected icon="heart" onPress={noop} /><Chip label="Unselected activity" onPress={noop} /><Chip label="Disabled activity" disabled onPress={noop} /></div>
      <SegmentedControl a11yLabel="View selection" options={[{ id: "first", label: "First" }, { id: "second", label: "Second" }]} activeId={selected} onSelect={setSelected} />
    </Card></div>
    <Card title="Private journal controls" deep>
      <Field label="Account" value="reader@example.org" onChange={noop} />
      <Field label="Empty input" value="" placeholder="A visible placeholder" onChange={noop} />
      <TextArea label="Journal" value={text} onChange={setText} rows={3} />
      <Checkbox checked={checked} onChange={setChecked}>A readable, wrapping consent label that remains associated with its real checkbox input.</Checkbox>
      <Checkbox checked={false} onChange={noop}>An unchecked consent choice.</Checkbox>
      <Toggle checked={checked} onChange={setChecked} label="Optional reminders" />
      <Toggle checked={false} onChange={noop} disabled label="Unavailable while busy" />
    </Card>
    <Card title="Check-in scales">
      <MoodScale options={MOOD_OPTIONS} value={.5} onChange={noop} />
      <DotScale options={SLEEP_OPTIONS} value={3} onChange={noop} />
      <BarScale groupLabel="Energy" options={ENERGY_OPTIONS} value={0} onChange={noop} />
      <ProgressDots total={5} current={2} label="Step 3 of 5" />
      <ProgressTrack progress={.6} label="Three of five questions answered" />
    </Card>
    <Card title="Notices"><ErrorBanner message="The request could not complete. Your private draft is preserved." />
      <Note tone="muted">Muted context.</Note><Note tone="ok">Saved on this device.</Note><Note tone="warn">A gentle warning.</Note><Note tone="danger">A destructive action requires confirmation.</Note>
      <div className="row row--wrap"><PillNote icon="check" tone="ok">Saved</PillNote><PillNote icon="info">Device only</PillNote><PillNote icon="alert" tone="warn">Queued</PillNote><Avatar name="Alex Reader" /></div>
    </Card>
    <Card title="Loading"><Skeleton title lines={3} /></Card>
    <Card title="Calendar and private history">
      <div className="cal-toolbar"><button className="cal-arrow" type="button" aria-label="Previous month">‹</button><h2 className="cal-month">December 2026</h2><button className="cal-arrow" type="button" aria-label="Next month">›</button></div>
      <div className="cal-grid">{["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map(day => <span className="cal-weekday" key={day}>{day}</span>)}
        {Array.from({ length: 14 }, (_, i) => <button key={i} type="button" className={`cal-day${i % 3 ? " cal-day--entry" : ""}${i === 2 ? " cal-day--today cal-day--selected" : ""}`} disabled={i % 3 === 0} aria-pressed={i === 2}>{i + 1}</button>)}
      </div>
      <div className="cal-legend"><span className="cal-legend__swatch" />2 private entries this month</div>
      <article className="entry-card"><div className="entry-card__head"><h3 className="entry-card__date">December 2</h3><span className="mood-badge"><span className="mood-dot" />Good</span></div><p>A synthetic private entry with a second line.<br />Line breaks are preserved.</p><div className="row"><Button label="Edit entry" small variant="ghost" onPress={noop} /><Button label="Delete entry" small danger onPress={noop} /></div></article>
      <div className="timeline"><div className="timeline__row">Entry created on this device</div><div className="timeline__row">Draft saved securely</div></div>
    </Card>
    <div className="today-grid"><Card title="Daily check-in"><fieldset className="checkin-fields"><div className="checkin-grid"><p className="checkin-label">How does today feel?</p><p className="checkin-optional">Optional: one tap is enough.</p><MoodScale options={MOOD_OPTIONS} value={0} onChange={noop} /></div></fieldset></Card><Card title="Journal alongside the check-in"><TextArea label="Today’s private writing" value="A synthetic journal paragraph." onChange={noop} rows={3} /></Card></div>
    <Card title="Trends"><svg className="chart" viewBox="0 0 400 150" role="img" aria-label="Synthetic activity chart"><path className="chart__baseline" d="M0 120H400" /><rect className="chart__bar" x="20" y="50" width="60" height="70" /><rect className="chart__bar chart__bar--last" x="140" y="20" width="60" height="100" /><text className="chart__axis" x="20" y="140">Earlier</text></svg><p className="chart-stat">One completed check-in</p></Card>
    <section className="login-wrap"><div className="login-hero"><h2 className="login-hero__title">Your private space</h2><p className="login-hero__tagline">Write, reflect, and stay in control.</p></div><Card title="Create a private account"><Field label="Example password" value="synthetic-example" onChange={noop} type="password" />{[1,2,3,4].map(level => <div className="strength" key={level}>{[1,2,3,4].map(segment => <span key={segment} className={`strength__bar${segment <= level ? ` strength__bar--${level}` : ""}`} />)}</div>)}</Card></section>
    <div className="onboard-wrap"><Card title="Start at your own pace"><div className="panel-art"><Avatar name="Synthetic Reader" /></div><Note tone="muted">A calm introduction with no obligation to share.</Note></Card></div>
    <Card title="Account details"><p className="section-label">Device key fingerprint</p><p className="fingerprint">bcfe0231456789abcfe0231456789abcfe0231456789</p><hr className="divider" /><div className="row row--end"><Button label="Done" onPress={noop} /></div></Card>
    <details className="disclosure" open><summary>Privacy details</summary><div className="disclosure__body"><p>Private journal content stays encrypted.</p><p>Sharing is always optional.</p></div></details>
    <BottomNav items={navigation} activeId="today" onSelect={noop} more={more(true)} />
    <ToastHost items={[{ id: 1, message: "Draft saved securely", tone: "ok" }]} />
    {dialog && <Dialog title="Confirm a private action" onClose={() => setDialog(false)}><Note>Review this action before continuing.</Note><div className="dialog__actions"><Button label="Continue" onPress={() => setDialog(false)} /><Button label="Cancel" variant="ghost" onPress={() => setDialog(false)} /></div></Dialog>}
  </AppFrame>;
}
createRoot(document.getElementById("root")!).render(<Gallery />);
