/** Exercise the built patient and therapist entrypoints in a real, isolated browser. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "./browser-cdp.mjs";

const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".svg": "image/svg+xml" };

export async function observeBuiltStartup(browser, component, dist) {
  assert(["web", "portal"].includes(component));
  const requests = [];
  let releaseModules;
  const modules = new Promise(resolveGate => { releaseModules = resolveGate; });
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    const request = { path, referrer: req.headers.referer ?? null };
    requests.push(request);
    try {
      if (path === "/startup-referrer-check") { res.writeHead(204); res.end(); return; }
      if (path.startsWith("/api/")) { res.writeHead(404); res.end(); return; }
      const target = resolve(dist, "." + (path === "/" ? "/index.html" : decodeURIComponent(path)));
      if (!target.startsWith(resolve(dist) + sep)) throw new Error("Outside build");
      const data = await readFile(target);
      if (path.startsWith("/assets/") && path.endsWith(".js")) await modules;
      // Serve without an HTTP charset or policy. This exercises index.html as
      // the fallback declaration on a static host that supplies only MIME types.
      res.writeHead(200, { "Content-Type": types[extname(target)] ?? "application/octet-stream", "Cache-Control": "no-store" });
      res.end(data);
    } catch { res.writeHead(404); res.end(); }
  });
  const page = await browser.page();
  try {
    await new Promise((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok); });
    const origin = 'http://127.0.0.1:' + server.address().port;
    await page.viewport(390, 844, true);
    await page.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
    await page.send("Page.addScriptToEvaluateOnNewDocument", { source:
      'window.__startupErrors = []; window.addEventListener("error", event => { if (event.message) window.__startupErrors.push(event.message); });' });
    await page.send("Page.navigate", { url: origin + "/" });
    await page.waitFor("location.origin === " + JSON.stringify(origin) + " && !!document.body");
    // The deferred application module is still held by the server. Inspect the
    // actual parsed shell before React can repair the theme or mount the form.
    const prepaint = await page.evaluate("({theme: document.documentElement.dataset.theme ?? null, language: document.documentElement.lang})");
    releaseModules();
    await page.waitFor("document.readyState === 'complete'");
    // The load event includes every deferred entry module. Drain the browser's
    // initial rendering and idle work before inspecting React's first commit.
    // Vite can emit a (working) preload polyfill even with no app entrypoint.
    await page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => requestIdleCallback(done))))");
    const starting = await page.evaluate('document.getElementById("root")?.textContent.includes("Starting…") ?? false');
    if (starting) await page.waitFor('window.__startupErrors.length > 0 || !!document.querySelector("#root form input[type=password]")');
    const dom = await page.evaluate(`(async () => {
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      const root = document.getElementById("root");
      const form = root?.querySelector("form");
      const password = form?.querySelector('input[type="password"]');
      const title = document.title;
      const viewportWidth = document.documentElement.clientWidth;
      const styles = Array.from(document.styleSheets).filter(s => s.href).map(s => ({
        path: new URL(s.href).pathname, rules: s.cssRules.length, media: s.media.mediaText,
        active: !s.media.mediaText || matchMedia(s.media.mediaText).matches
      }));
      const probe = document.createElement("span"); probe.id = "startup-policy-check";
      const style = document.createElement("style"); style.textContent = "#startup-policy-check { --startup-inline-applied: yes }";
      const violations = [];
      const onViolation = e => violations.push({directive:e.effectiveDirective, blocked:e.blockedURI});
      document.addEventListener("securitypolicyviolation", onViolation);
      document.body.append(probe); document.head.append(style);
      const inlineApplied = getComputedStyle(probe).getPropertyValue("--startup-inline-applied").trim() === "yes";
      await fetch("/startup-referrer-check", {cache:"no-store"});
      await new Promise(done => setTimeout(done, 0));
      style.remove(); probe.remove(); document.removeEventListener("securitypolicyviolation", onViolation);
      return {title, viewportWidth, charset: document.characterSet, robots: document.querySelector('meta[name="robots"]')?.content ?? null,
        hasMountNode: !!root, hasEntryModule: !!document.querySelector('script[type=module][src]'), errors: window.__startupErrors,
        hasSignInForm: !!password && !!form.querySelector('button[type="submit"]'),
        coarsePointer: matchMedia('(pointer: coarse)').matches,
        passwordFontSize: password ? parseFloat(getComputedStyle(password).fontSize) : null,
        rootText: (root?.textContent ?? "").slice(0,180), styles, inlineApplied, violations };
    })()`);
    const failed = [];
    const require = (ok, name, kind = "browser-behavior") => { if (!ok) failed.push({ name, kind }); };
    require(dom.hasSignInForm, "built application mounts its sign-in form");
    require(dom.title === (component === "web" ? "Fathom" : "Fathom — Therapist Portal"), "browser tab names the application");
    require(prepaint.language === "en", "document exposes its initial reading language", "document-contract");
    require(dom.charset === "UTF-8", "browser decodes the static shell as UTF-8");
    require(dom.viewportWidth === 390, "mobile layout uses the device viewport");
    require(dom.coarsePointer && dom.passwordFontSize >= 16, "touch password fields keep the font large enough to avoid iOS focus zoom");
    require(!dom.inlineApplied && dom.violations.some(v => v.blocked === "inline" && v.directive.startsWith("style-src")), "browser enforces the fallback stylesheet policy");
    require(requests.some(r => r.path === "/startup-referrer-check" && r.referrer === null), "same-origin navigation context withholds the referrer");
    const spellcheck = await page.evaluate(`(() => {
      const editor = document.createElement("textarea");
      document.body.append(editor);
      try { return editor.spellcheck; } finally { editor.remove(); }
    })()`);
    require(spellcheck === false, "text editors inherit disabled spellcheck on the built page");
    const stylesheet = name => dom.styles.find(s => s.path === name && s.rules > 0);
    require(stylesheet(component === "web" ? "/app.css" : "/portal.css")?.active, "primary stylesheet loads and applies on screen");
    if (component === "web") {
      require(prepaint.theme === "dark", "saved system theme applies before the application module");
      require(dom.robots?.split(",").map(s => s.trim()).sort().join(",") === "nofollow,noindex", "document declares its crawler privacy preferences", "document-contract");
      if (dom.hasSignInForm) {
        await page.evaluate(`(() => {
          const root = document.documentElement;
          const help = document.querySelector('.btn--help');
          const observer = new MutationObserver(() => {
            if (root.dataset.theme !== 'light') return;
            window.__themeColorTransitions = help.getAnimations()
              .map(animation => animation.transitionProperty)
              .filter(property => property === 'color' || property === 'background-color');
            observer.disconnect();
          });
          observer.observe(root, {attributeFilter: ['data-theme']});
        })()`);
        await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
        await page.waitFor("Array.isArray(window.__themeColorTransitions)");
        const transitions = await page.evaluate("window.__themeColorTransitions");
        require(transitions.length === 0, "switching themes updates the foreground and background together");
        await page.evaluate("document.querySelector('.btn--help').click()");
        await page.waitFor("!!document.querySelector('[role=dialog]')");
        await page.evaluate("document.querySelector('.dialog__actions button').click()");
        await page.waitFor("!document.querySelector('[role=dialog]')");
        require(await page.evaluate("document.activeElement === document.querySelector('.btn--help')"),
          "closing the crisis dialog restores focus even when activation did not focus its trigger");
      }
    } else {
      const print = stylesheet("/print.css");
      require(!!print, "browser loads the print stylesheet");
      require(!print || (print.media === "print" && !print.active), "print stylesheet is designated for print media", "document-contract");
    }
    // Navigate again with scripting disabled so the browser parses and renders
    // the noscript content exactly as it does under this user preference.
    await page.send("Emulation.setScriptExecutionDisabled", { value: true });
    await page.navigate(origin + "/?scripts=off");
    const instructions = await page.evaluate("document.querySelector('noscript main')?.innerText ?? ''");
    require(instructions.includes("enable JavaScript") && instructions.includes("reload"),
      "startup explains how to open the application with scripting disabled");
    if (component === "web") {
      require(instructions.includes("active JavaScript") && instructions.includes("vuelva a cargar"),
        "patient startup also provides the recovery instructions in Spanish");
    }
    return { component, version: browser.version.product, prepaint, dom, requests, failed };
  } finally {
    releaseModules();
    await page.close();
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const component = process.argv[2];
  const browser = await launchBrowser();
  try {
    const dist = fileURLToPath(new URL(`../${component}/dist/`, import.meta.url));
    const result = await observeBuiltStartup(browser, component, dist);
    assert.deepEqual(result.failed, [], `${component} startup: ${JSON.stringify(result.failed)}`);
    console.log(`${component} startup passed in ${result.version}`);
  } finally { await browser.close(); }
}
