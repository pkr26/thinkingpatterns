import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  componentBrowserSession,
  runInteractionContracts,
} from "../../tools/component-browser-session.mjs";
const root = fileURLToPath(new URL("../", import.meta.url));
const first = {
  route: "first-run",
  width: 320,
  ready: "!!document.querySelector('.onboard-wrap .note--lead')",
};
const history = {
  route: "history",
  width: 390,
  ready: "!!document.querySelector('.cal-month')",
};
const entry = {
  route: "entry",
  width: 390,
  ready: "!!document.querySelector('.bar-item')",
};
const cases = {
  "instruction-size": {
    ...first,
    check(m) {
      assert(
        m.text.length > 20 && m.firstGlyphHeight > m.stepGlyphHeight,
        "The first-run instruction must read larger than its secondary step counter",
      );
    },
  },
  "instruction-rhythm": {
    ...first,
    check(m) {
      assert(
        m.lines >= 2 &&
          m.pitch > m.firstGlyphHeight &&
          m.pitch / m.fontSize < m.stepLineHeight / m.stepSize - 0.01,
        "The multiline lead must have tighter proportional leading than the secondary note",
      );
    },
  },
  "instruction-ink": {
    ...first,
    check(m) {
      assert(
        m.inkPixels > 0,
        "The introductory instruction must paint legible primary heading ink",
      );
    },
  },
  "calendar-heading-ink": {
    ...history,
    check(m) {
      assert(
        m.inkPixels > 0,
        "The month heading must paint primary heading ink",
      );
    },
  },
  "step-change": {
    ...first,
    check(m) {
      assert(
        m.startLabel !== m.endLabel &&
          m.initial < m.midpoint &&
          m.midpoint < m.final,
        "Advancing onboarding must smoothly lengthen the newly active step indicator",
      );
    },
  },
  "energy-hover": {
    ...entry,
    check(m) {
      assert(
        m.hovered && new Set([m.initial, m.midpoint, m.final]).size === 3,
        "Hovering a selectable energy level must interpolate its background",
      );
    },
  },
  "disabled-discard": {
    ...entry,
    ready: "!!document.querySelector('#entry .btn:disabled')",
    check(m) {
      assert(
        m.disabled && m.overTarget && m.cursor === "default",
        "Pointing at an unavailable journal command must show the ordinary arrow",
      );
    },
  },
  "access-timestamp": {
    route: "access-log",
    width: 390,
    ready: "!!document.querySelector('.timeline__row .mono')",
    check(m) {
      assert(
        m.timestamp === "2026-12-02 09:31:14" &&
          Math.max(...m.widths) - Math.min(...m.widths) < 0.1,
        "Every character in the access-history timestamp must occupy one column",
      );
    },
  },
  "skip-navigation": {
    ...first,
    check(m) {
      assert(
        m.hiddenBefore &&
          m.focused &&
          m.shown &&
          m.destination === "app-content" && m.routePreserved,
        "The keyboard skip action must appear and navigate to the actual main region",
      );
    },
  },
  "calendar-key": {
    ...history,
    check(m) {
      assert(
        m.length === 2 &&
          m.every(
            (a) =>
              Math.abs(a.width - 14) < 0.02 &&
              Math.abs(a.height - 14) < 0.02 &&
              a.color !== "rgba(0, 0, 0, 0)",
          ) &&
          m[0].color !== m[1].color,
        "The calendar key must show two distinct equal-sized swatches",
      );
    },
  },
  "date-filter-icon": {
    ...history,
    width: 320,
    minimumFont: 32,
    check(m) {
      assert(
        m.filter &&
          m.cleared &&
          m.width >= 14.5 &&
          Math.abs(m.width - m.height) < 0.25,
        "The selected-day clear icon must stay square beside the enlarged filter label",
      );
    },
  },
};
function evaluate(tab, fn, ...args) {
  return tab.evaluate(
    "(" +
      fn.toString() +
      ")(" +
      args.map((v) => JSON.stringify(v)).join(",") +
      ")",
  );
}
async function glyphInk(tab, selector) {
  const line = await evaluate(
    tab,
    async (selector) => {
      const el = document.querySelector(selector);
      el.scrollIntoView({ block: "center", behavior: "instant" });
      await Promise.all(
        document
          .getAnimations()
          .filter((a) => a.animationName === "viewIn")
          .map((a) => a.finished),
      );
      await new Promise((r) =>
        requestAnimationFrame(() => requestAnimationFrame(r)),
      );
      const range = document.createRange();
      range.selectNodeContents(el);
      const b = range.getClientRects()[0];
      const c = document.createElement("canvas").getContext("2d");
      c.fillStyle = getComputedStyle(el).getPropertyValue("--text");
      c.fillRect(0, 0, 1, 1);
      return {
        x: Math.max(0, Math.floor(b.left)),
        y: Math.max(0, Math.floor(b.top)),
        width: Math.ceil(b.width),
        height: Math.ceil(b.height),
        expected: [...c.getImageData(0, 0, 1, 1).data].slice(0, 3),
        text: el.textContent,
      };
    },
    selector,
  );
  const { data } = await tab.send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: false,
  });
  const inkPixels = await evaluate(
    tab,
    async (png, line) => {
      const im = await createImageBitmap(
        await (await fetch("data:image/png;base64," + png)).blob(),
      );
      const c = new OffscreenCanvas(im.width, im.height).getContext("2d");
      c.drawImage(im, 0, 0);
      const a = c.getImageData(line.x, line.y, line.width, line.height).data;
      let count = 0;
      for (let i = 0; i < a.length; i += 4)
        if (line.expected.every((v, j) => a[i + j] === v)) count++;
      return count;
    },
    data,
    line,
  );
  return { ...line, inkPixels };
}
async function action(tab, name) {
  if (name.endsWith("-ink"))
    return glyphInk(
      tab,
      name === "instruction-ink" ? ".note--lead" : ".cal-month",
    );
  if (name === "instruction-size" || name === "instruction-rhythm")
    return evaluate(tab, () => {
      const lead = document.querySelector(".note--lead"),
        step = document.querySelector(".onboard-wrap .note--muted");
      const rects = (e) => {
        const r = document.createRange();
        r.selectNodeContents(e);
        return [...r.getClientRects()];
      };
      const l = rects(lead),
        s = rects(step);
      // Bidirectional punctuation may produce several rectangles on one visual line.
      const baselines = [...new Set(l.map((box) => box.top))].sort(
        (a, b) => a - b,
      );
      return {
        text: lead.textContent,
        lines: baselines.length,
        firstGlyphHeight: l[0].height,
        stepGlyphHeight: s[0].height,
        pitch: (baselines.at(-1) - baselines[0]) / (baselines.length - 1),
        fontSize: parseFloat(getComputedStyle(lead).fontSize),
        stepSize: parseFloat(getComputedStyle(step).fontSize),
        stepLineHeight: parseFloat(getComputedStyle(step).lineHeight),
      };
    });
  if (name === "step-change")
    return evaluate(tab, async () => {
      const e = document.querySelectorAll(".dots__dot")[1],
        dots = e.parentElement,
        initial = e.getBoundingClientRect().width,
        startLabel = dots.getAttribute("aria-label");
      document.querySelector(".onboard-wrap .btn").click();
      await new Promise((r) =>
        requestAnimationFrame(() => requestAnimationFrame(r)),
      );
      const a = e.getAnimations().find((a) => a.transitionProperty === "width");
      if (a) {
        a.pause();
        await a.ready;
        a.currentTime = a.effect.getTiming().duration / 2;
      }
      const midpoint = e.getBoundingClientRect().width;
      a?.finish();
      return {
        initial,
        midpoint,
        final: e.getBoundingClientRect().width,
        startLabel,
        endLabel: dots.getAttribute("aria-label"),
      };
    });
  if (name === "energy-hover" || name === "disabled-discard") {
    const selector =
      name === "energy-hover" ? ".bar-item" : "#entry .btn:disabled";
    await tab.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: 0,
      y: 0,
    });
    const p = await evaluate(
      tab,
      async (s) => {
        const e = document.querySelector(s);
        e.scrollIntoView({ block: "center", behavior: "instant" });
        await Promise.all(
          document
            .getAnimations()
            .filter((a) => a.animationName === "viewIn")
            .map((a) => a.finished),
        );
        const b = e.getBoundingClientRect();
        return {
          x: b.x + b.width / 2,
          y: b.y + b.height / 2,
          initial: getComputedStyle(e).backgroundColor,
        };
      },
      selector,
    );
    await tab.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: p.x,
      y: p.y,
    });
    return evaluate(
      tab,
      async (s, p) => {
        const e = document.querySelector(s);
        await new Promise((r) => requestAnimationFrame(r));
        const a = e
          .getAnimations()
          .find((a) => a.transitionProperty === "background-color");
        if (a) {
          a.pause();
          await a.ready;
          a.currentTime = a.effect.getTiming().duration / 2;
        }
        const midpoint = getComputedStyle(e).backgroundColor;
        a?.finish();
        return {
          ...p,
          hovered: e.matches(":hover"),
          midpoint,
          final: getComputedStyle(e).backgroundColor,
          cursor: getComputedStyle(e).cursor,
          disabled: e.disabled,
          overTarget: e.contains(document.elementFromPoint(p.x, p.y)),
          label: e.textContent,
        };
      },
      selector,
      p,
    );
  }
  if (name === "access-timestamp")
    return evaluate(tab, () => {
      const e = document.querySelector(".timeline__row .mono").firstChild,
        r = document.createRange();
      return {
        timestamp: e.textContent,
        widths: Array.from(e.textContent, (_, i) => {
          r.setStart(e, i);
          r.setEnd(e, i + 1);
          return r.getBoundingClientRect().width;
        }),
      };
    });
  if (name === "calendar-key")
    return evaluate(tab, () =>
      [...document.querySelectorAll(".cal-legend__swatch")].map((e) => {
        const b = e.getBoundingClientRect();
        return {
          width: b.width,
          height: b.height,
          color: getComputedStyle(e).backgroundColor,
          display: getComputedStyle(e).display,
        };
      }),
    );
  if (name === "skip-navigation") {
    const route = await tab.evaluate("location.hash");
    const hiddenBefore = await tab.evaluate(
      "document.querySelector('.skip-link').getBoundingClientRect().right<0",
    );
    for (const [key, n, code] of [
      ["Tab", 9, "Tab"],
      ["Enter", 13, "Enter"],
    ]) {
      for (const type of ["keyDown", "keyUp"])
        await tab.send("Input.dispatchKeyEvent", {
          type,
          key,
          code,
          windowsVirtualKeyCode: n,
          nativeVirtualKeyCode: n,
        });
      if (key === "Tab")
        await tab.evaluate(
          "window.__skipShown={focused:document.activeElement.matches('.skip-link:focus-visible'),shown:document.querySelector('.skip-link').getBoundingClientRect().top>=0 && document.querySelector('.skip-link').getBoundingClientRect().left>=0}",
        );
    }
    await tab.waitFor("document.activeElement.matches('main#app-content')");
    return {
      ...(await tab.evaluate("window.__skipShown")),
      hiddenBefore,
      destination: await tab.evaluate("document.activeElement.id"),
      routePreserved: (await tab.evaluate("location.hash")) === route,
    };
  }
  // The fixture entries are in September of the current year. Reach one through the real month controls.
  for (
    let i = 0;
    i < 12 &&
    !(await tab.evaluate("!!document.querySelector('.cal-day--entry')"));
    i++
  ) {
    await tab.evaluate(
      "document.querySelectorAll('.cal-arrow')[new Date().getMonth()>=8?0:1].click()",
    );
    await tab.evaluate("new Promise(r=>requestAnimationFrame(()=>r(true)))");
  }
  await tab.waitFor("!!document.querySelector('.cal-day--entry')");
  await tab.evaluate("document.querySelector('.cal-day--entry').click()");
  await tab.waitFor(
    "!!document.querySelector('.chip[aria-pressed=true] > svg')",
  );
  return evaluate(tab, async () => {
    const icon = document.querySelector(".chip[aria-pressed=true] > svg"),
      e = icon.parentElement,
      b = icon.getBoundingClientRect(),
      filter = e.textContent;
    e.click();
    await new Promise((r) => requestAnimationFrame(r));
    return {
      filter,
      width: b.width,
      height: b.height,
      cleared: !document.querySelector(".chip[aria-pressed=true] > svg"),
    };
  });
}
export const firstRunSession = () =>
  componentBrowserSession(
    root,
    "tests/browser-visual/first-run-contexts.tsx",
    "app.css",
    cases,
    action,
  );
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await runInteractionContracts(firstRunSession);
