import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { componentBrowserSession } from "../../tools/component-browser-session.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const button = label =>
  "[...document.querySelectorAll('button')].find(b => b.textContent.trim() === " + JSON.stringify(label) + ")";

function measureRow(button) {
  const row = button.closest(".row");
  const bounds = row.getBoundingClientRect();
  const controls = Array.from(row.querySelectorAll("button"), control => {
    const box = control.getBoundingClientRect();
    const splitWords = [];
    const walker = document.createTreeWalker(control, NodeFilter.SHOW_TEXT);
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      for (const match of text.textContent.matchAll(/\S+/g)) {
        const range = document.createRange();
        range.setStart(text, match.index);
        range.setEnd(text, match.index + match[0].length);
        if (range.getClientRects().length > 1) splitWords.push(match[0]);
      }
    }
    return {
      label: control.textContent, splitWords,
      contained: box.left >= Math.max(0, bounds.left) - 0.5 && box.right <= Math.min(innerWidth, bounds.right) + 0.5,
    };
  });
  return { controls, viewport: innerWidth, documentWidth: document.documentElement.scrollWidth };
}

async function clickButton(tab, label) {
  const lookup = button(label);
  const point = await tab.evaluate(`(() => {
    const b = ${lookup}; b.scrollIntoView({block:"center", behavior:"instant"});
    const r=b.getBoundingClientRect(), x=r.left+r.width/2, y=r.top+r.height/2;
    return {x,y,hit:b.contains(document.elementFromPoint(x,y))};
  })()`);
  assert(point.hit, "The button must receive pointer input: " + label);
  for (const type of ["mousePressed", "mouseReleased"])
    await tab.send("Input.dispatchMouseEvent", {
      type, x: point.x, y: point.y, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1,
    });
}

export async function runActionRows(stylesheet) {
  const results = [];
  for (const fixture of ["gallery", "note-actions"]) {
    const gallery = fixture === "gallery";
    const cases = {};
    for (const width of gallery ? [320, 390, 768] : [320, 390]) {
      for (const state of gallery ? ["gallery"] : ["saved", "confirm"]) {
        cases[state + "-" + width] = {
          width, route: fixture, ready: "!!(" + button(gallery ? "Secondary" : "View history") + ")",
        };
      }
    }
    const session = await componentBrowserSession(
      root, "tests/browser-visual/" + fixture + ".tsx", "portal.css", cases,
      async (tab, name) => {
        const confirm = name.startsWith("confirm");
        if (confirm) {
          await clickButton(tab, "Delete");
          await tab.waitFor("!!(" + button("Confirm delete") + ")");
        }
        const label = gallery ? "Secondary" : confirm ? "Confirm delete" : "Edit";
        const row = await tab.evaluate("(" + measureRow.toString() + ")(" + button(label) + ")");
        if (!gallery) {
          await clickButton(tab, "Edit");
          await tab.waitFor(`!!document.querySelector('textarea[placeholder="Editing note…"]')`);
        }
        return row;
      },
    );
    try {
      for (const name of session.names) {
        const result = await session.run(name, stylesheet);
        results.push(result);
      }
    } finally { await session.close(); }
  }
  return results;
}

export function checkActionRow({ name, measurement }) {
  assert(measurement.controls.length >= 3, name + " must include its saved actions");
  assert(measurement.documentWidth <= measurement.viewport, name + " must fit without horizontal scrolling");
  for (const action of measurement.controls) {
    assert(action.contained, name + " must keep the action inside its row: " + action.label);
    assert.deepEqual(action.splitWords, [], name + " must wrap between ordinary action words: " + action.label);
  }
}
export function auditActionRowSession() {
  const name = "audit-history-action";
  const label = button("Load access history");
  return componentBrowserSession(
    root, "tests/browser-visual/responsive-contexts.tsx", "portal.css",
    { [name]: {
      route: "roster", width: 320, ready: "!!(" + label + ")",
      check(result) {
        assert.equal(result.controls.length, 1);
        assert.deepEqual(result.controls[0].splitWords, [],
          "The explanatory text must leave ordinary words on the audit history action readable");
        assert(result.controls[0].contained && result.loaded, "The audit action must fit and load its history");
      },
    } },
    async tab => {
      const result = await tab.evaluate("(" + measureRow.toString() + ")(" + label + ")");
      await clickButton(tab, "Load access history");
      await tab.waitFor("document.body.innerText.includes('No recorded actions yet.')");
      return { ...result, loaded: true };
    },
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const audit = await auditActionRowSession();
  try {
    const [name] = audit.names;
    const result = await audit.run(name);
    audit.check(name, result.measurement);
    console.log("passed", name);
  } finally { await audit.close(); }
  for (const result of await runActionRows()) {
    checkActionRow(result);
    console.log("passed", result.name);
  }
}
