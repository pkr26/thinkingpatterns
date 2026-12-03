import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  componentBrowserSession,
  runInteractionContracts,
} from "../../tools/component-browser-session.mjs";
const root = fileURLToPath(new URL("../", import.meta.url));
const cases = {
  "grant-status-icon": {
    route: "grant",
    width: 320,
    ready: "!!document.querySelector('.pill-note[role=status] svg')",
    check(m) {
      assert(
        m.text.includes("Ana Ruiz"),
        "The status must identify the clinician who received access",
      );
      assert(
        m.width >= 13.5 && Math.abs(m.width - m.height) < 0.5,
        "The confirmation symbol must remain square and readable beside a wrapped grant message",
      );
    },
  },
  "menu-stacking": {
    route: "history",
    width: 390,
    height: 350,
    ready: "!!document.querySelector('.bottom-nav .more>button')",
    check(m) {
      assert(
        m.overlapsHeader,
        "The test viewport must place an available More choice over the sticky header",
      );
      assert(
        m.menuItemReceivedTrustedClick,
        "The physically hit More action must receive the click when it overlaps the header",
      );
    },
  },
  "menu-ink": {
    route: "history",
    width: 390,
    ready: "!!document.querySelector('.bottom-nav .more>button')",
    check(m) {
      assert(
        m.glyphPixelsInExpectedInk > 0,
        "An inactive More action must paint its label using the theme body ink",
      );
    },
  },
  "disclosure-ink": {
    route: "history",
    width: 390,
    ready: "!!document.querySelector('.disclosure:not([open])>summary')",
    check(m) {
      assert(
        m.glyphPixelsInExpectedInk > 0,
        "The collapsed evidence summary must paint its secondary ink",
      );
    },
  },
  "progress-corners": {
    route: "measures",
    width: 390,
    ready:
      "!!document.querySelector('.progress-track') && !!document.querySelector('#measures svg.chart')",
    check(m) {
      assert.equal(m.before, "0");
      assert.equal(m.after, "11");
      assert(
        m.earlyWidth > 0 && m.earlyWidth < 4 && m.finishedWidth > 8,
        "Inspect the actual first-answer width transition",
      );
      assert(
        m.maximumCornerChange <= 12,
        "The narrow first answer must remain inside the rounded track corner",
      );
    },
  },
};
async function run(tab, name) {
  const page = (f, ...args) =>
    tab.evaluate(
      "(" +
        f.toString() +
        ")(" +
        args.map((a) => JSON.stringify(a)).join(",") +
        ")",
    );
  const settle = (ms) =>
    page((delay) => new Promise((r) => setTimeout(r, delay)), ms);
  async function screenshot(clip) {
    return (
      await tab.send("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: true,
        clip,
      })
    ).data;
  }
  async function pixels(png, desired) {
    return page(
      async (b64, color) => {
        const im = await createImageBitmap(
            await (await fetch("data:image/png;base64," + b64)).blob(),
          ),
          can = document.createElement("canvas");
        can.width = im.width;
        can.height = im.height;
        const c = can.getContext("2d");
        c.drawImage(im, 0, 0);
        const a = c.getImageData(0, 0, im.width, im.height).data;
        let count = 0;
        for (let i = 0; i < a.length; i += 4)
          if (
            a[i] === color[0] &&
            a[i + 1] === color[1] &&
            a[i + 2] === color[2]
          )
            count++;
        return { count, first: [a[0], a[1], a[2]] };
      },
      png,
      desired,
    );
  }
  async function click(x, y) {
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"])
      await tab.send("Input.dispatchMouseEvent", {
        type,
        x,
        y,
        button: type === "mouseMoved" ? "none" : "left",
        buttons: type === "mousePressed" ? 1 : 0,
        clickCount: type === "mouseMoved" ? 0 : 1,
      });
  }
  if (name === "grant-status-icon")
    return page(() => {
      const status = document.querySelector(".pill-note[role=status]"),
        icon = status.querySelector("svg").getBoundingClientRect();
      return {
        text: status.textContent,
        width: icon.width,
        height: icon.height,
      };
    });
  if (name.startsWith("menu-")) {
    const p = await page(() => {
      const b = document
        .querySelector(".bottom-nav .more>button")
        .getBoundingClientRect();
      return [b.x + b.width / 2, b.y + b.height / 2];
    });
    await click(...p);
    await tab.waitFor("!!document.querySelector('.bottom-nav .more__item')");
  }
  if (name === "menu-stacking") {
    const point = await page(() => {
      const h = document.querySelector(".app-header").getBoundingClientRect();
      const items = [...document.querySelectorAll(".bottom-nav .more__item")];
      for (const e of items) {
        const b = e.getBoundingClientRect(),
          x = b.x + b.width / 2,
          y = b.y + b.height / 2;
        if (y <= 0 || y >= h.bottom) continue;
        const label = e.textContent;
        window.__clickedMenuAction = false;
        e.addEventListener(
          "click",
          (ev) => {
            window.__clickedMenuAction = ev.isTrusted;
          },
          { once: true },
        );
        return { x, y, label, overlapsHeader: true };
      }
      return null;
    });
    assert(
      point,
      "An enabled action must overlap the header on the compact viewport",
    );
    await click(point.x, point.y);
    return {
      ...point,
      menuItemReceivedTrustedClick: await tab.evaluate(
        "window.__clickedMenuAction",
      ),
    };
  }
  if (name.endsWith("-ink")) {
    const selector =
        name === "menu-ink"
          ? ".bottom-nav .more__item:not([aria-current]):not(.more__item--danger)"
          : ".disclosure:not([open])>summary",
      token = name === "menu-ink" ? "--body" : "--muted";
    await tab.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: 1,
      y: 1,
    });
    await settle(300);
    const value = await page(
      (sel, t) => {
        const e = document.querySelector(sel);
        e.scrollIntoView({ block: "center", behavior: "instant" });
        const n = [...e.childNodes].find(
            (n) => n.nodeType === 3 && n.textContent.trim(),
          ),
          r = document.createRange();
        r.selectNodeContents(n || e);
        const b = r.getBoundingClientRect();
        const canvas = document.createElement("canvas"),
          c = canvas.getContext("2d");
        c.fillStyle = getComputedStyle(e).getPropertyValue(t).trim();
        c.fillRect(0, 0, 1, 1);
        return {
          label: e.textContent,
          expected: [...c.getImageData(0, 0, 1, 1).data].slice(0, 3),
          clip: {
            x: Math.floor(b.x + scrollX),
            y: Math.floor(b.y + scrollY),
            width: Math.ceil(b.width),
            height: Math.ceil(b.height),
            scale: 1,
          },
        };
      },
      selector,
      token,
    );
    const painted = await pixels(await screenshot(value.clip), value.expected);
    return {
      label: value.label,
      expectedInk: value.expected,
      glyphPixelsInExpectedInk: painted.count,
    };
  }
  await page(() => {
    document
      .querySelector(".progress-track")
      .scrollIntoView({ block: "center", behavior: "instant" });
  });
  // Let the route's entrance animation finish before using document coordinates.
  await tab.evaluate(
    "Promise.all(document.getAnimations().filter(a=>a.animationName==='viewIn').map(a=>a.finished))",
  );
  await settle(200);
  const data = await page(async () => {
    const e = document.querySelector(".progress-track"),
      f = e.firstElementChild,
      b = e.getBoundingClientRect();
    const before = e.getAttribute("aria-valuenow");
    [...document.querySelectorAll("#measures .chip")]
      .find((el) => el.textContent === "Not at all")
      .click();
    await new Promise((r) =>
      requestAnimationFrame(() => requestAnimationFrame(r)),
    );
    const a = f.getAnimations().find((x) => x.transitionProperty === "width");
    if (!a) throw Error("The first answer did not start a width transition");
    a.pause();
    await a.ready;
    window.__answerTransition = a;
    return {
      before,
      after: e.getAttribute("aria-valuenow"),
      clip: {
        x: Math.floor(b.x + scrollX) + 1,
        y: Math.floor(b.y + scrollY) + 1,
        width: 1,
        height: 1,
        scale: 1,
      },
    };
  });
  const samples = [];
  for (const ms of [5, 400]) {
    const width = await page((time) => {
      window.__answerTransition.currentTime = time;
      return document.querySelector(".progress-fill").getBoundingClientRect()
        .width;
    }, ms);
    const color = (await pixels(await screenshot(data.clip), [])).first;
    samples.push({ width, color });
  }
  const [early, finished] = samples;
  return {
    ...data,
    earlyWidth: early.width,
    finishedWidth: finished.width,
    earlyCorner: early.color,
    finishedCorner: finished.color,
    maximumCornerChange: Math.max(
      ...early.color.map((v, i) => Math.abs(v - finished.color[i])),
    ),
  };
}
export const webInteractionSession = () =>
  componentBrowserSession(
    root,
    "tests/browser-visual/interaction-contexts.tsx",
    "app.css",
    cases,
    run,
  );
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await runInteractionContracts(webInteractionSession);
