import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "./browser-cdp.mjs";

const sha = (data) => createHash("sha256").update(data).digest("hex");

function measure(pkg) {
  const q = (sel, from = document) => {
    const el = from.querySelector(sel);
    if (!el) throw new Error("Missing mounted component: " + sel);
    return el;
  };
  const all = (sel, from = document) => Array.from(from.querySelectorAll(sel));
  const rect = (el) => el.getBoundingClientRect();
  const lines = (el) => {
    const r = document.createRange();
    r.selectNodeContents(el);
    return Array.from(r.getClientRects()).filter((x) => x.width && x.height);
  };
  const centerX = (r) => r.left + r.width / 2;
  const centerY = (r) => r.top + r.height / 2;
  const name = (el) => el.getAttribute("aria-label") || el.textContent.trim();
  if (pkg === "web") {
    const route = new URL(location.href).searchParams.get("route");
    if (route === "login") {
      const hero = q("#login .login-hero"),
        logo = rect(q("svg", hero)),
        tagline = q(".login-hero__tagline", hero);
      return {
        tagline: tagline.textContent,
        lineOffsets: lines(tagline).map((r) => centerX(r) - centerX(logo)),
      };
    }
    if (route === "navigation") {
      const nav = rect(q(".bottom-nav")).height
        ? q(".bottom-nav")
        : q(".nav-row");
      const items = all(".more__item", nav);
      const labels = items.map((el) => {
        const word = [...el.childNodes].find(
          (node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim(),
        );
        const range = document.createRange();
        range.selectNodeContents(word);
        const starts = Array.from(range.getClientRects())
          .filter((r) => r.width)
          .map((r) => r.left - rect(el).left);
        const icon = rect(q("svg", el));
        return {
          label: el.textContent,
          starts,
          aspect: icon.width / icon.height,
        };
      });
      let bottomHits = [];
      if (nav.matches(".bottom-nav")) {
        const tabs = all(".bottom-nav__item,.more > button", nav);
        const commonY = Math.max(...tabs.map((el) => rect(el).bottom)) - 1;
        bottomHits = tabs.map((el) => {
          const x = centerX(rect(el));
          return {
            name: name(el),
            visible: x >= 0 && x < document.documentElement.clientWidth,
            hit: el.contains(document.elementFromPoint(x, commonY)),
          };
        });
      }
      return {
        items: labels,
        bottomHits,
        visibleTriggers: all(".more >button")
          .filter((el) => rect(el).height > 0)
          .map(name),
      };
    }
    if (route === "measures") {
      const chart = q("#measures svg.chart");
      return {
        chartWidth: rect(chart).width,
        availableWidth: rect(chart.parentElement).width,
        labels: all("title", chart).map((e) => e.textContent),
        singleStat: q("#measures .chart-stat").textContent,
        downloadedFont: document.fonts.check("16px Nunito"),
        scaleLabelPositions: all("#measures .chart-stat").map((el) => {
          const text = el.firstChild;
          const m = /:\s*([18])(?=\s)/u.exec(text.textContent);
          if (!m)
            throw Error(
              "Missing expected single-digit score in: " + text.textContent,
            );
          const r = document.createRange(),
            index = m.index + m[0].length;
          r.setStart(text, index);
          r.setEnd(text, index + 1);
          return {
            text: text.textContent,
            afterScore: r.getBoundingClientRect().left - rect(el).left,
          };
        }),
      };
    }
    if (route === "entry") {
      const energy = all("#entry .bar-item");
      return {
        names: energy.map(name),
        widths: energy.map((e) => rect(e).width),
        heights: energy.map((e) => rect(e).height),
      };
    }
    const grid = q(".cal-grid"),
      bounds = rect(grid),
      arrows = all(".cal-toolbar button"),
      month = q(".cal-month");
    const days = all(".cal-day"),
      lastDay = days.at(-1),
      entry = q(".entry-card__head"),
      date = rect(q(".row", entry)),
      badge = rect(q(".mood-badge", entry));
    const gridItems = all(":scope > *", grid);
    const lastColumn = gridItems
      .filter((e, i) => i % 7 === 6 && e.matches("button"))
      .at(-1);
    const prior = grid.scrollLeft;
    grid.scrollLeft = 0;
    const unscrolledRight = Math.max(...gridItems.map((x) => rect(x).right));
    grid.scrollLeft = grid.scrollWidth;
    const x = rect(lastColumn);
    const accessibleRight =
      x.right <= bounds.right + 0.5 &&
      x.left >= bounds.left - 0.5 &&
      x.right <= innerWidth + 0.5;
    grid.scrollLeft = prior;
    const actualViewport = document.documentElement.clientWidth;
    return {
      label: month.textContent,
      dayCount: days.length,
      viewport: actualViewport,
      gridWidth: grid.clientWidth,
      scrollWidth: grid.scrollWidth,
      scrollMax: grid.scrollWidth - grid.clientWidth,
      gridOverflow: Math.max(0, unscrolledRight - bounds.right),
      rightmostDayBeyondViewport: Math.max(0, unscrolledRight - actualViewport),
      lastColumnAccessibleWithinLocalGrid: accessibleRight,
      calendarMinTabSize: Math.min(
        ...days.map((e) => Math.min(rect(e).width, rect(e).height)),
      ),
      weekdayOverlap: Math.max(
        0,
        ...all(".cal-weekday", grid)
          .slice(0, 6)
          .map(
            (e, i) =>
              lines(e)[0].right -
              lines(all(".cal-weekday", grid)[i + 1])[0].left,
          ),
      ),
      shortKey: document.activeElement?.tagName,
      dayExample: lastDay.textContent,
      calendarGaps: [
        rect(month).left - rect(arrows[0]).right,
        rect(arrows[1]).left - rect(month).right,
      ],
      arrowCenterOffsets: arrows.map(
        (el) => centerY(rect(q("svg", el))) - centerY(rect(el)),
      ),
      dayWrapped: badge.top >= date.bottom,
      dayGapBetweenRows: badge.top - date.bottom,
      moodMarkerAspect:
        rect(q(".mood-dot", entry)).width / rect(q(".mood-dot", entry)).height,
    };
  }
  if (new URL(location.href).searchParams.get("route") === "chart") {
    const chart = q("svg.trend"),
      path = q("path", chart),
      box = path.getBBox(),
      matrix = path.getScreenCTM();
    const midpoint = new DOMPoint(
      box.x + box.width / 2,
      box.y + box.height / 2,
    ).matrixTransform(matrix);
    const container = rect(chart.parentElement);
    return {
      label: name(chart),
      plotWidth: rect(path).width,
      centerOffset: midpoint.x - centerX(container),
      availableWidth: container.width,
    };
  }
  const rows = all(".row-between").map((el) => {
    const label = q("strong", el),
      btn = q("button", el);
    return {
      name: label.textContent,
      gap: rect(btn).left - rect(label).right,
      labelLines: lines(label).length,
      buttonLines: lines(btn).length,
      buttonViewportOverflow: Math.max(
        0,
        rect(btn).right - document.documentElement.clientWidth,
      ),
      inkViewportOverflow: Math.max(
        0,
        ...lines(label).map(
          (r) => r.right - document.documentElement.clientWidth,
        ),
      ),
      sourceTextLength: label.textContent.length,
      overflow: Math.max(0, rect(btn).right - rect(el).right),
    };
  });
  const toolbar = q(".toolbar"),
    scan = q("button", toolbar),
    search = q(".toolbar__search", toolbar),
    sort = q(".toolbar__sort", toolbar);
  const pw = q("#password-entry .field__row"),
    pwBtn = q("button", pw);
  return {
    viewport: innerWidth,
    rows,
    password: {
      buttonEnd: rect(pwBtn).right - rowRight(pw),
      inputEnd: rect(q("input", pw)).right,
      buttonStart: rect(pwBtn).left,
    },
    toolbar: {
      scanCenter: centerY(rect(scan)),
      searchCenter: centerY(rect(q("input", search))),
      sortCenter: centerY(rect(q("select", sort))),
      scanLines: lines(scan).length,
      searchOverflow: rect(q("input", search)).right - rowRight(toolbar),
      sortOverflow: rect(q("select", sort)).right - rowRight(toolbar),
    },
  };
  function rowRight(el) {
    return rect(el).right;
  }
}

export async function responsiveBrowser(packagePath) {
  const pkg = basename(packagePath),
    req = createRequire(join(packagePath, "package.json"));
  const entry = join(
    packagePath,
    "tests/browser-visual/responsive-contexts.tsx",
  );
  const result = await req("esbuild").build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: "browser",
    format: "iife",
    jsx: "automatic",
    define: {
      "import.meta.env": JSON.stringify({
        MODE: "test",
        DEV: false,
        PROD: false,
      }),
      "process.env.NODE_ENV": '"production"',
    },
  });
  const js = result.outputFiles[0].contents,
    name = pkg === "web" ? "app.css" : "portal.css";
  const original = await readFile(join(packagePath, "public", name), "utf8");
  const shell =
    '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style id="subject">' +
    original +
    '</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>';
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      if (url.pathname === "/") {
        res.setHeader("content-type", "text/html;charset=utf-8");
        res.end(shell);
        return;
      }
      if (url.pathname === "/fixture.js") {
        res.setHeader("content-type", "text/javascript");
        res.end(js);
        return;
      }
      const pub = join(packagePath, "public"),
        f = resolve(pub, decodeURIComponent(url.pathname.slice(1)));
      assert(f.startsWith(pub + sep));
      res.end(await readFile(f));
    } catch {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise((ok, bad) => {
    server.once("error", bad);
    server.listen(0, "127.0.0.1", ok);
  });
  let browser,
    tab,
    preferences,
    idx = 0;
  const close = async () => {
    try {
      await browser?.close();
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  };
  try {
    browser = await launchBrowser();
    preferences = await browser.page();
    await preferences.navigate("chrome://settings/fonts");
    await preferences.waitFor("!!globalThis.chrome?.settingsPrivate");
    tab = await browser.page();
    await tab.send("Network.setCacheDisabled", { cacheDisabled: true });
    let systemFont = false;
    const readyFonts = () =>
      tab.evaluate(
        "document.body.offsetHeight;Promise.all([400,600,700,800].map(n=>document.fonts.load(n+' 16px Nunito')" +
          (systemFont ? ".catch(()=>[])" : "") +
          ")).then(()=>document.fonts.ready).then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true)))))",
      );
    const navigate = async ({
      language = "en",
      width = 360,
      font = 0,
      route = "history",
      offlineFonts = false,
    }) => {
      systemFont = offlineFonts;
      await tab.send("Network.setBlockedURLs", {
        urls: systemFont ? ["*nunito*.woff2*"] : [],
      });
      await tab.viewport(width, 850);
      const minimumPref = "webkit.webprefs.minimum_font_size";
      const confirmed = await preferences.evaluate(
        "new Promise(resolve=>chrome.settingsPrivate.setPref(" +
          JSON.stringify(minimumPref) +
          "," +
          font +
          ",'',()=>chrome.settingsPrivate.getPref(" +
          JSON.stringify(minimumPref) +
          ",p=>resolve(p.value))))",
      );
      assert.equal(confirmed, font);
      const url =
        "http://127.0.0.1:" +
        server.address().port +
        "/?language=" +
        language +
        "&route=" +
        route +
        "&i=" +
        ++idx;
      await tab.navigate(url);
      try {
        const ready = {
          history: ".entry-card__head",
          navigation: ".entry-card__head",
          entry: ".bar-item",
          measures: "#measures svg.chart",
          login: ".login-hero",
        };
        await tab.waitFor(
          pkg === "web"
            ? "!!document.querySelector(" + JSON.stringify(ready[route]) + ")"
            : route === "chart"
              ? "!!document.querySelector('svg.trend path')"
              : "document.querySelectorAll('.row-between').length===3",
          5000,
        );
      } catch (e) {
        throw new Error(
          String(e) +
            " " +
            JSON.stringify(
              await tab.evaluate(
                "({log:document.body.dataset.fixtureError,text:document.body.innerText.slice(0,3000)})",
              ),
            ),
        );
      }
      if (pkg === "web" && route === "history") {
        for (let i = 0; i < 13; i++) {
          const matched = await tab.evaluate(
            "document.querySelector('.cal-month').textContent.toLowerCase().includes('sept')",
          );
          if (matched) break;
          await tab.evaluate(
            "document.querySelectorAll('.cal-arrow')[new Date().getMonth()+1<9?1:0].click();new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))",
          );
        }
        assert.equal(
          await tab.evaluate(
            "document.querySelector('.cal-month').textContent.toLowerCase().includes('sept')",
          ),
          true,
        );
      }
      if (route === "navigation") {
        await tab.evaluate(
          "(document.querySelector('.bottom-nav').getBoundingClientRect().height ? document.querySelector('.bottom-nav') : document.querySelector('.nav-row')).querySelector('.more > button').click()",
        );
        await tab.waitFor("!!document.querySelector('[role=menuitem]')");
      }
      await readyFonts();
    };
    const observe = async (css = original) => {
      const active = await tab.evaluate(
        "(()=>{const s=document.getElementById('subject');s.textContent=" +
          JSON.stringify(css) +
          ";return s.textContent})()",
      );
      assert.equal(sha(active), sha(css));
      await readyFonts();
      const metrics = await tab.evaluate(
        "(" + measure.toString() + ")(" + JSON.stringify(pkg) + ")",
      );
      return { sourceSha256: sha(active), metrics };
    };
    const activateCalendar = async () => {
      const start = await tab.evaluate(`(()=>{
      const grid=document.querySelector('.cal-grid'),day=grid.querySelector('.cal-day--entry');
      grid.scrollIntoView({block:'center'});window.scrollTo({left:0});grid.scrollLeft=0;
      grid.focus({preventScroll:true});return {focused:document.activeElement===grid,scrollLeft:grid.scrollLeft,
        windowX:scrollX,range:grid.scrollWidth-grid.clientWidth,label:day.getAttribute('aria-label')};
    })()`);
      for (let n = 0; n < 10; n++) {
        await tab.send("Input.dispatchKeyEvent", {
          type: "keyDown",
          key: "ArrowRight",
          code: "ArrowRight",
          windowsVirtualKeyCode: 39,
        });
        await tab.send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "ArrowRight",
          code: "ArrowRight",
          windowsVirtualKeyCode: 39,
        });
        await tab.evaluate("new Promise(r=>setTimeout(r,90))");
        const canSelect = await tab.evaluate(
          "(()=>{const g=document.querySelector('.cal-grid'),b=g.querySelector('.cal-day--entry').getBoundingClientRect(),r=g.getBoundingClientRect();return b.right<=Math.min(r.right,document.documentElement.clientWidth)+0.5 && b.left>=Math.max(r.left,0)-0.5;})()",
        );
        if (canSelect) break;
      }
      await tab.evaluate("new Promise(r=>setTimeout(r,250))");
      const target = await tab.evaluate(`(()=>{
      const grid=document.querySelector('.cal-grid'),day=grid.querySelector('.cal-day--entry'),r=day.getBoundingClientRect();
      const x=r.left+r.width/2,y=r.top+r.height/2;
      return {x,y,hit:document.elementFromPoint(x,y)===day,localScroll:grid.scrollLeft,windowX:scrollX};
    })()`);
      if (target.hit) {
        const at = { x: target.x, y: target.y, button: "left", clickCount: 1 };
        await tab.send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          ...at,
        });
        await tab.send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          ...at,
        });
      }
      const selected = await tab.evaluate(
        "!!document.querySelector('.cal-day--entry.cal-day--selected')",
      );
      return { start, target, selected };
    };
    const focusBoundary = async () => {
      await tab.send("DOM.enable");
      await tab.send("CSS.enable");
      const { root } = await tab.send("DOM.getDocument");
      const { nodeIds } = await tab.send("DOM.querySelectorAll", {
        nodeId: root.nodeId,
        selector: ".cal-day--entry",
      });
      assert(
        nodeIds.length >= 2,
        "The Sunday and final-row saved dates must both be present",
      );
      const read = [];
      for (const [index, nodeId] of nodeIds.entries()) {
        try {
          await tab.send("CSS.forcePseudoState", {
            nodeId,
            forcedPseudoClasses: ["hover", "focus", "focus-visible", "active"],
          });
          await tab.evaluate("new Promise(r=>setTimeout(r,250))");
          read.push(
            await tab.evaluate(`(()=>{
            const e=document.querySelectorAll('.cal-day--entry')[${index}],g=document.querySelector('.cal-grid');
            const box=e.getBoundingClientRect(),boundary=g.getBoundingClientRect(),style=getComputedStyle(e);
            const scale=new DOMMatrixReadOnly(style.transform==='none'?undefined:style.transform).a;
            const outlineExtent=(parseFloat(style.outlineWidth)+parseFloat(style.outlineOffset))*scale;
            const edge=[box.left-boundary.left,boundary.left+g.clientWidth-box.right,box.top-boundary.top,boundary.top+g.clientHeight-box.bottom];
            return {day:e.textContent,outline:style.outlineStyle,scale,outlineExtent,smallestPaintClearance:Math.min(...edge)-outlineExtent};
          })()`),
          );
        } finally {
          await tab.send("CSS.forcePseudoState", {
            nodeId,
            forcedPseudoClasses: [],
          });
        }
      }
      return read;
    };
    const activatePatient = async () => {
      const start = await tab.evaluate(`(()=>{
      const row=[...document.querySelectorAll('.row-between')].find(e=>e.querySelector('strong')?.textContent==='mariana_garcia_de_la_vega');
      const btn=row.querySelector('button');row.scrollIntoView({block:'center'});window.scrollTo({left:0});const r=btn.getBoundingClientRect();
      const x=r.left+r.width/2,y=r.top+r.height/2;return {x,y,hit:document.elementFromPoint(x,y)===btn,inViewport:r.left>=0&&r.right<=document.documentElement.clientWidth+0.5,
        horizontalWindowOffset:scrollX,expected:row.querySelector('strong').textContent};
    })()`);
      if (start.hit) {
        const at = { x: start.x, y: start.y, button: "left", clickCount: 1 };
        await tab.send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          ...at,
        });
        await tab.send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          ...at,
        });
      }
      const opened = await tab.evaluate(
        "document.body.dataset.openedPatient ?? null",
      );
      return { start, opened };
    };
    return {
      close,
      navigate,
      observe,
      activateCalendar,
      focusBoundary,
      activatePatient,
      original,
      browser: browser.version.product,
      bundleSha256: sha(js),
      fixtureSha256: sha(await readFile(entry)),
    };
  } catch (e) {
    await close();
    throw e;
  }
}

export const responsiveProfiles = {
  web: [
    { route: "history", width: 320, font: 0, language: "en" },
    { route: "history", width: 390, font: 0, language: "en", checkFocus: true },
    { route: "history", width: 900, font: 0, language: "en", checkFocus: true },
    { route: "history", width: 320, font: 22, language: "en" },
    { route: "history", width: 240, font: 22, language: "es" },
    { route: "history", width: 390, font: 22, language: "es" },
    { route: "entry", width: 320, font: 0, language: "en" },
    { route: "login", width: 320, font: 28, language: "es" },
    { route: "measures", width: 390, font: 22, language: "es" },
    { route: "measures", width: 992, font: 0, language: "en" },
    { route: "entry", width: 360, font: 0, language: "es" },
    { route: "navigation", width: 800, font: 28, language: "es" },
    { route: "navigation", width: 760, font: 28, language: "en" },
    {
      route: "measures",
      width: 390,
      font: 22,
      language: "es",
      offlineFonts: true,
    },
  ],
  portal: [
    { route: "patients", width: 320, font: 0 },
    { route: "patients", width: 390, font: 22 },
    { route: "patients", width: 320, font: 28 },
    { route: "chart", width: 730, font: 0 },
  ],
};

export function responsiveAssertions(pkg, profile, metrics, action) {
  const checks = [];
  const check = (name, passed, observed) =>
    checks.push({ name, passed, observed });
  if (pkg === "portal" && profile.route === "chart") {
    check(
      "A shared measure trend is visually centered in the clinician’s tablet-width chart",
      metrics.plotWidth > 0 &&
        metrics.label.includes("PHQ-2") &&
        Math.abs(metrics.centerOffset) <= 3,
      metrics,
    );
  } else if (pkg === "portal") {
    check(
      "Patient names leave visible separation from their chart actions",
      metrics.rows.every((row) => row.gap >= 3),
      metrics.rows.map((row) => [row.name, row.gap]),
    );
    check(
      "Long usernames and chart actions stay within their own cards and the viewport",
      metrics.rows.every(
        (row) =>
          row.overflow <= 0.5 &&
          row.buttonViewportOverflow <= 0.5 &&
          row.inkViewportOverflow <= 0.5,
      ),
      metrics.rows,
    );
    if (action)
      check(
        "Clicking the visible chart action opens the matching patient without moving the page sideways",
        action.start.inViewport &&
          action.start.hit &&
          action.start.horizontalWindowOffset === 0 &&
          action.opened === action.start.expected,
        action,
      );
  } else if (profile.route === "history") {
    check(
      "Calendar arrow glyphs sit at the vertical centers of their circular hit targets",
      metrics.arrowCenterOffsets.every((offset) => Math.abs(offset) <= 2),
      metrics.arrowCenterOffsets,
    );
    check(
      "The month label has clearance from both month-navigation hit targets",
      metrics.calendarGaps.every((gap) => gap >= 3),
      { text: metrics.label, gaps: metrics.calendarGaps },
    );
    check(
      "A mood marker remains round next to the saved date",
      Math.abs(metrics.moodMarkerAspect - 1) <= 0.05,
      metrics.moodMarkerAspect,
    );
    check(
      "When the mood label wraps below the date, the two rows have visible separation",
      !metrics.dayWrapped || metrics.dayGapBetweenRows >= 3,
      { wrapped: metrics.dayWrapped, gap: metrics.dayGapBetweenRows },
    );
    check(
      "Weekday labels remain distinct and the last calendar column is reachable within the card",
      metrics.weekdayOverlap <= 0.5 &&
        metrics.calendarMinTabSize >= 24 &&
        metrics.lastColumnAccessibleWithinLocalGrid,
      metrics,
    );
    if (profile.width === 320 && profile.font === 0)
      check(
        "At standard text size, the seven days fit a 320-pixel phone",
        metrics.scrollMax <= 1,
        metrics.scrollMax,
      );
    if (action) {
      check(
        "Keyboard navigation scrolls an enlarged calendar locally",
        action.start.range <= 1 ||
          (action.start.focused &&
            action.target.localScroll > 0 &&
            action.target.windowX === 0),
        action,
      );
      check(
        "A saved day in the last column can be selected without horizontally panning the document",
        action.target.windowX === 0 && action.target.hit && action.selected,
        action,
      );
    }
  } else if (profile.route === "navigation") {
    check(
      "Only the current navigation presents its More action",
      metrics.visibleTriggers.length === 1,
      metrics.visibleTriggers,
    );
    check(
      "Wrapped overflow-menu labels use a consistent reading edge",
      metrics.items.length > 0 &&
        metrics.items.every(
          (el) => Math.max(...el.starts) - Math.min(...el.starts) <= 1,
        ),
      metrics.items,
    );
    check(
      "Overflow-menu symbols retain their square pictogram area beside enlarged labels",
      metrics.items.every((el) => Math.abs(el.aspect - 1) < 0.08),
      metrics.items,
    );
    if (metrics.bottomHits.length)
      check(
        "The bottom edge of every visible navigation tab activates that tab",
        metrics.bottomHits.filter((r) => r.visible).every((r) => r.hit),
        metrics.bottomHits,
      );
  } else if (profile.route === "entry") {
    check(
      "Each energy option offers a full finger-width target independently of its short label",
      metrics.widths.length === 3 &&
        metrics.widths.every((w, i) => w >= 44 && metrics.heights[i] >= 44),
      metrics,
    );
  } else if (profile.route === "login") {
    check(
      "Every wrapped line of the localized sign-in tagline is centered under the logo",
      metrics.lineOffsets.length >= 2 &&
        metrics.lineOffsets.every((offset) => Math.abs(offset) <= 2),
      metrics,
    );
  } else if (profile.route === "measures") {
    if (profile.offlineFonts)
      check(
        "The text after equal-length measure scores stays aligned when the downloaded typeface is unavailable",
        !metrics.downloadedFont &&
          metrics.scaleLabelPositions.length === 2 &&
          Math.abs(
            metrics.scaleLabelPositions[0].afterScore -
              metrics.scaleLabelPositions[1].afterScore,
          ) < 0.5,
        metrics.scaleLabelPositions,
      );
    check(
      "A two-measure plot uses the available chart area without dropping either data label",
      metrics.chartWidth >= Math.min(metrics.availableWidth, 500) - 1 &&
        metrics.chartWidth <= metrics.availableWidth + 1 &&
        metrics.labels.length === 2 &&
        metrics.singleStat.length > 0,
      metrics,
    );
  }
  return checks;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const root = resolve(process.argv[2] || "web"),
    pkg = basename(root),
    session = await responsiveBrowser(root);
  try {
    for (const profile of responsiveProfiles[pkg]) {
      await session.navigate(profile);
      const { metrics } = await session.observe();
      const action =
        profile.route === "patients"
          ? await session.activatePatient()
          : profile.route === "history"
            ? await session.activateCalendar()
            : null;
      const checks = responsiveAssertions(pkg, profile, metrics, action);
      if (profile.checkFocus) {
        const edges = await session.focusBoundary();
        checks.push({
          name: "The active edge dates’ focus rings fit entirely within the scrollable calendar",
          passed: edges.every(
            (e) =>
              e.outline !== "none" &&
              e.outlineExtent >= 2 &&
              e.smallestPaintClearance >= -0.2,
          ),
          observed: edges,
        });
      }
      const failures = checks.filter((check) => !check.passed);
      assert(
        checks.length && !failures.length,
        JSON.stringify({ profile, failures }),
      );
      console.log(
        pkg,
        profile.route,
        profile.width,
        profile.font,
        checks.length,
        "responsive checks passed",
      );
    }
  } finally {
    await session.close();
  }
}
