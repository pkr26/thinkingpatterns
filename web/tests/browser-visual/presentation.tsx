import { createRoot } from "react-dom/client";
import { useState } from "react";
import {
  Button,
  Card,
  Dialog,
  Note,
  ProgressTrack,
  ToastHost,
  SegmentedControl,
  NavTabs,
  MoreMenu,
  Checkbox,
  Toggle,
  Avatar,
  Logo,
  Icon,
  PillNote,
} from "../../src/ui";
import { LoginView } from "../../src/views/LoginView";
import { Onboarding } from "../../src/views/Onboarding";
import "./gallery";

function Presentation() {
  const [show, setShow] = useState(false);
  const [progress, setProgress] = useState(0.2);
  const [saved, setSaved] = useState(false);
  return (
    <section id="presentation-contracts" aria-label="Additional presentation states">
      <div id="font-availability" style={{ background: "white", color: "black", width: 280 }}>
        {[600, 700, 800].map((weight) => (
          <div
            key={weight}
            data-weight={weight}
            style={{
              fontFamily: "Nunito, sans-serif",
              fontWeight: weight,
              fontSize: 24,
              lineHeight: "32px",
            }}
          >
            Private journal
          </div>
        ))}
      </div>
      <div id="translated-actions" style={{ width: 245 }}>
        <SegmentedControl
          a11yLabel="Long translated labels"
          activeId="month"
          onSelect={() => undefined}
          options={[
            { id: "week", label: "Previous seven days" },
            { id: "month", label: "Previous four weeks" },
            { id: "year", label: "Previous twelve months" },
          ]}
        />
        <NavTabs
          activeId="today"
          onSelect={() => undefined}
          items={[
            { id: "today", label: "Today's assessment", icon: "home" },
            { id: "history", label: "Previous check-ins", icon: "book" },
            { id: "insights", label: "Observation summaries", icon: "sparkles" },
          ]}
        />
        <Checkbox checked={false} onChange={() => undefined}>
          I consent to sharing this selected summary with my paired clinician for the next session.
        </Checkbox>
        <div id="command-menu">
          <MoreMenu
            label="More actions"
            onSelect={() => undefined}
            activeIds={["profile"]}
            items={[
              { id: "profile", label: "Profile settings", icon: "sliders" },
              { id: "history", label: "History and reports", icon: "book" },
              { id: "exit", label: "Sign out of this device", danger: true },
            ]}
          />
        </div>
        <div className="entry-card__head" id="long-entry">
          <h3 className="entry-card__date">Wednesday, 2 December 2026</h3>
          <span className="mood-badge">
            <span className="mood-dot" />
            Moderately positive
          </span>
        </div>
      </div>
      <div id="card-tones">
        <Card title="Account">
          <p>Account settings</p>
        </Card>
        <Card title="Safety plan" tone="sensitive">
          <p>Review your private plan</p>
        </Card>
        <Card title="Delete account" tone="danger">
          <p>This action permanently deletes local data.</p>
        </Card>
      </div>
      <p id="session-time">
        Session started <span className="mono">2026-12-02 09:31</span>
      </p>
      <div id="recording-display">
        <span className="note note--lead" style={{ fontSize: "var(--text-2xl)", fontWeight: 800 }}>
          00:42
        </span>
      </div>
      <div id="journal-lines">
        <Note>{"First observation\nSecond observation"}</Note>
      </div>
      <div id="block-action" style={{ width: 260 }}>
        <Button label="Save this entry" block onPress={() => undefined} />
      </div>
      <div id="progress-contract">
        <ProgressTrack progress={progress} label="Assessment completion" />
        <button onClick={() => setProgress(0.8)}>Answer another question</button>
      </div>
      <div className="timeline" id="session-timeline">
        {["09:31", "09:45"].map((time) => (
          <div className="timeline__row" key={time}>
            <span className="mono">{time}</span>
            <span>Recorded activity</span>
          </div>
        ))}
      </div>
      <button id="save-notice" onClick={() => setSaved(true)}>
        Save for this session
      </button>
      <div id="live-notices">
        <ToastHost
          items={[
            { id: 1, message: "Saved locally", tone: "ok" },
            { id: 2, message: "Waiting for connection", tone: "warn" },
            ...(saved ? [{ id: 3, message: "Saved for this session", tone: "ok" as const }] : []),
          ]}
        />
      </div>
      <div id="actual-login" style={{ width: 300 }}>
        <LoginView onSuccess={() => undefined} />
      </div>
      <div id="actual-onboarding">
        <Onboarding onDone={() => undefined} />
      </div>
      <div style={{ width: 170 }}>
        <article className="entry-card" id="armed-history-entry">
          <div className="row">
            <Button label="Edit" small variant="ghost" onPress={() => undefined} />
            <Button label="Delete permanently" small danger onPress={() => undefined} />
            <Button label="Cancel" small variant="ghost" onPress={() => undefined} />
          </div>
        </article>
        <span className="cal-legend" id="full-month-legend" style={{ maxWidth: 95 }}>
          <span className="cal-legend__swatch" aria-hidden="true" /> A lighter day
          <span className="cal-legend__swatch" aria-hidden="true" /> A heavier day
        </span>
        <div className="row" id="reminder-width">
          <Toggle checked={false} label="Notify me tomorrow" onChange={() => undefined} />
          <span>Personal reminder preferences</span>
        </div>
        <div className="row" id="patient-avatar-width">
          <Avatar name="Journal reader" />
          <span>Personal reflection preferences</span>
        </div>
        <PillNote icon="check" tone="ok">
          Journal backup acknowledgment
        </PillNote>
      </div>
      <details className="disclosure" id="evidence-disclosure">
        <summary>
          <Icon name="chevron-down" size={14} />
          <span>Why am I seeing this?</span>
        </summary>
        <p>Evidence behind this observation</p>
      </details>
      <div id="brand-color-reference">
        <Logo size={32} />
      </div>
      <button id="open-long-dialog" onClick={() => setShow(true)}>
        Review privacy information
      </button>
      {show && (
        <Dialog title="Privacy information" onClose={() => setShow(false)}>
          {Array.from({ length: 25 }, (_, i) => (
            <p key={i}>
              Private data remains on your device. You can review each item in settings.
            </p>
          ))}
          <div className="dialog__actions">
            <Button label="Continue with my privacy settings" onPress={() => setShow(false)} />
            <Button label="Return to my previous settings" onPress={() => setShow(false)} />
          </div>
        </Dialog>
      )}
    </section>
  );
}
createRoot(document.getElementById("contract-root")!).render(<Presentation />);
