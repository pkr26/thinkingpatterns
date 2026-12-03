import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  componentBrowserSession,
  runInteractionContracts,
} from "../../tools/component-browser-session.mjs";
import { runPortalInteraction } from "../tests/browser-visual/interaction-actions.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const cases = {
  resize: {
    route: "chart",
    width: 768,
    check(result) {
      assert(
        result.handleHit && result.heightChanged > 20,
        "The clinician can grow the notes field vertically",
      );
      assert.equal(
        result.widthChanged,
        0,
        "Resizing a note must preserve the clinical form width",
      );
    },
  },
  "select-cursor": {
    route: "roster",
    width: 320,
    check(result) {
      assert(
        result.type === "SELECT" && result.hover,
        "The pointer must hit the actual patient sort control",
      );
      assert.equal(
        result.cursor,
        "pointer",
        "The sortable patient list must advertise the pointer action",
      );
    },
  },
  "summary-select": {
    route: "chart",
    width: 768,
    check(result) {
      assert.match(result.label, /clinician notes/);
      assert.equal(
        result.selected,
        "",
        "Dragging the disclosure handle must not select its label",
      );
    },
  },
  templates: {
    route: "chart",
    width: 320,
    check(result) {
      assert(
        result.lastTemplateFullyVisible && result.centerHit && result.filled,
        "The last note template must be reachable and insert its text without horizontal scrolling",
      );
    },
  },
  "wrap-actions": {
    route: "chart",
    width: 320,
    check(result) {
      assert.deepEqual(result.labels, [
        "Print session summary",
        "Back to patients",
      ]);
      assert(
        result.buttonsOnDifferentRows &&
          result.buttonLabelLineCount.every((x) => x === 1),
        "Narrow chart headers must wrap the actions before splitting their labels",
      );
    },
  },
  "translation-font": {
    route: "evidence",
    width: 320,
    check(result) {
      assert.equal(result.before.displayed, "A break at work");
      assert.equal(result.after.displayed, "Una pausa en el trabajo");
      assert(
        result.before.height >= 24 &&
          result.before.font === result.before.contextFont,
        "The translation control must retain the chart text size and a 24px target",
      );
    },
  },
  "translation-ink": {
    route: "evidence",
    width: 320,
    check(result) {
      assert.equal(result.after.text, "show translation");
      assert.equal(result.after.displayed, "Una pausa en el trabajo");
      assert.equal(
        result.before.color,
        result.before.contextColor,
        "The original-language toggle must share its evidence text ink",
      );
    },
  },
};

for (const [width, minimumFont] of [
  [320, 28],
  [320, 48],
  [256, 32],
]) {
  cases["login-password-" + width + "-" + minimumFont] = {
    route: "login",
    width,
    minimumFont,
    check(m) {
      assert(
        m.typed && m.revealed,
        "A password must accept ordinary input and reveal the same text",
      );
      assert(
        m.hiddenLane >= m.characterWidth && m.revealedLane >= m.characterWidth,
        "Password entry and revealed text need room for at least one visible full-size character",
      );
      assert(m.toggleFits, "The reveal control must remain inside the form");
    },
  };
}
cases["chart-caption"] = {
  route: "chart",
  width: 320,
  check(m) {
    assert(
      m.caption.includes("2026-11-01") && m.caption.includes("2026-11-02"),
      "The companion text must give the plotted values",
    );
    assert(
      Math.abs(m.gap - m.graphMargin - m.captionMargin) < 1,
      "The trend and its exact score caption must respect their intended block spacing",
    );
  },
};
cases["toolbar-centering"] = {
  route: "roster",
  width: 768,
  check(m) {
    assert(
      m.oneLine && Math.abs(m.centerDelta) < 1,
      "The scan and sort controls must be vertically centered on their shared row",
    );
    assert(
      Math.abs(m.buttonHeight - m.naturalHeight) < 1,
      "Centering the single-line scan action must preserve its natural button height",
    );
  },
};
const ready = {
  login: "!!document.querySelector('.field__row input[type=password]')",
  chart:
    "!!document.querySelector('svg.trend path') && !document.querySelector('textarea.textarea').disabled",
  roster: "document.querySelectorAll('.row-between').length===3",
  evidence:
    "[...document.querySelectorAll('button')].some(e=>e.textContent==='See the evidence')",
};
for (const item of Object.values(cases)) item.ready = ready[item.route];
export const portalInteractionSession = () =>
  componentBrowserSession(
    root,
    "tests/browser-visual/interaction-contexts.tsx",
    "portal.css",
    cases,
    async (tab, name) => {
      if (cases[name].route === "evidence") {
        await tab.evaluate(
          "[...document.querySelectorAll('button')].find(e=>e.textContent==='See the evidence').click()",
        );
        await tab.waitFor("!!document.querySelector('button.link-button')");
      }
      return runPortalInteraction(tab, name);
    },
  );
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await runInteractionContracts(portalInteractionSession);
