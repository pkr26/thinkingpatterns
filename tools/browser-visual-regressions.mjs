/** Real-browser presentation checks; fixtures import the shipped React components. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const hash = value => createHash("sha256").update(value).digest("hex");
export const visualHarnessSha256 = hash(await readFile(fileURLToPath(import.meta.url)));
const pause = ms => new Promise(r => setTimeout(r, ms));
export const browserModes = packageName => packageName === "web" ? [
  { name: "desktop-light", width: 1440, theme: "light" },
  { name: "mobile-light", width: 390, theme: "light" },
  { name: "desktop-dark", width: 1440, theme: "dark" },
  { name: "mobile-dark", width: 390, theme: "dark" },
  { name: "keyboard-and-pointer", width: 900, theme: "light", interactive: true },
  { name: "mobile-keyboard-and-pointer", width: 390, theme: "dark", interactive: true },
  { name: "dialog-desktop", width: 900, theme: "light", dialog: true },
  { name: "dialog-mobile", width: 390, theme: "dark", dialog: true },
  { name: "motion-start", width: 900, theme: "light", animationTime: 0 },
  { name: "reduced-motion", width: 390, theme: "light", reduced: true },
] : [
  { name: "desktop", width: 1440, theme: "dark" },
  { name: "mobile", width: 390, theme: "dark" },
  { name: "keyboard-and-pointer", width: 900, theme: "dark", interactive: true },
  { name: "paper-summary", width: 850, theme: "light", print: true },
  { name: "reduced-motion", width: 390, theme: "dark", reduced: true },
];

export async function createVisualSession(packageRoot) {
  packageRoot = resolve(packageRoot);
  const packageName = packageRoot.split(sep).at(-1);
  assert(["web", "portal"].includes(packageName));
  const require = createRequire(join(packageRoot, "package.json"));
  const { build } = require("esbuild");
  const bundle = await build({ entryPoints: [join(packageRoot, "tests/browser-visual/gallery.tsx")],
    bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic",
    define: { "import.meta.env": JSON.stringify({ MODE: "test", DEV: false, PROD: false }), "process.env.NODE_ENV": '"production"' },
  });
  const script = bundle.outputFiles[0].contents;
  const cssNames = packageName === "web" ? ["app.css"] : ["portal.css", "print.css"];
  const styles = Object.fromEntries(await Promise.all(cssNames.map(async name => [name, await readFile(join(packageRoot, "public", name), "utf8")])));
  const html = (number = "", theme = "light", override = {}) => `<!doctype html><html lang="en" data-visual-document="${number}" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${cssNames.map(name => `<style data-subject="${name}">${override[name] ?? styles[name]}</style>`).join("")}</head><body><div id="root"></div><script src="/gallery.js"></script></body></html>`;
  let activeHtml = html();
  const server = createServer(async (req, res) => {
    try {
      if (new URL(req.url, "http://localhost").pathname === "/") { res.setHeader("Content-Type", "text/html; charset=utf-8"); res.end(activeHtml); return; }
      if (req.url === "/gallery.js") { res.setHeader("Content-Type", "text/javascript"); res.end(script); return; }
      const relative = decodeURIComponent(new URL(req.url, "http://localhost").pathname).slice(1);
      const target = resolve(packageRoot, "public", relative);
      assert(target.startsWith(resolve(packageRoot, "public") + sep));
      res.setHeader("Content-Type", extname(target) === ".woff2" ? "font/woff2" : "application/octet-stream");
      res.end(await readFile(target));
    } catch { res.statusCode = 404; res.end(); }
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const profile = await mkdtemp(join(tmpdir(), "fathom-presentation-"));
  const chrome = process.env.CHROME_BIN || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const processHandle = spawn(chrome, ["--headless=new", "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--disable-extensions", "--disable-sync", "--disable-component-update",
    "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
  let socket;
  const pending = new Map();
  let sequence = 0;
  const call = (method, params = {}, sessionId) => new Promise((resolveCall, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timed out: ${method}`)); }, 20000);
    pending.set(id, { resolve: resolveCall, reject, timer });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const close = async () => {
    try { if (socket?.readyState === WebSocket.OPEN) await call("Browser.close"); } catch { /* owned process fallback below */ }
    socket?.close();
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error("Browser closed")); }
    pending.clear();
    if (processHandle.exitCode === null) processHandle.kill("SIGTERM");
    await new Promise(r => server.close(r));
    for (let i = 0; i < 50 && processHandle.exitCode === null; i++) await pause(100);
    if (processHandle.exitCode === null) { processHandle.kill("SIGKILL"); await pause(200); }
    await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  };
  try {
    let endpoint;
    for (let i = 0; i < 200; i++) {
      try { endpoint = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).trim().split("\n"); break; } catch { await pause(100); }
      assert(processHandle.exitCode === null, "Chrome exited before its private debugging endpoint was ready");
    }
    assert(endpoint, "Private Chrome did not start");
    socket = new WebSocket(`ws://127.0.0.1:${endpoint[0]}${endpoint[1]}`);
    socket.addEventListener("message", event => {
      const response = JSON.parse(event.data);
      const request = pending.get(response.id);
      if (!request) return;
      pending.delete(response.id); clearTimeout(request.timer);
      if (response.error) request.reject(new Error(JSON.stringify(response.error))); else request.resolve(response.result);
    });
    await new Promise((r, reject) => { socket.addEventListener("open", r, { once: true }); socket.addEventListener("error", reject, { once: true }); });
    const version = await call("Browser.getVersion");
    const { targetId } = await call("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true });
    const command = (method, params) => call(method, params, sessionId);
    await command("Page.enable"); await command("DOM.enable"); await command("CSS.enable");
    const evaluate = async expression => {
      const value = await command("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      assert(!value.exceptionDetails, JSON.stringify(value.exceptionDetails));
      return value.result.value;
    };
    await command("Page.navigate", { url: `http://127.0.0.1:${server.address().port}/` });
    for (let i = 0; i < 200; i++) { if (await evaluate("!!document.querySelector('main button')")) break; await pause(50); }
    assert(await evaluate("!!document.querySelector('main button')"), "Actual React gallery must mount");
    await evaluate("document.fonts.ready.then(() => true)");
    let documentNumber = 0;
    const capture = async (mode, override = {}) => {
      await command("Emulation.setDeviceMetricsOverride", { width: mode.width, height: 900, deviceScaleFactor: 1, mobile: false });
      await command("Emulation.setEmulatedMedia", { media: mode.print ? "print" : "screen", features: [{ name: "prefers-reduced-motion", value: mode.reduced ? "reduce" : "no-preference" }] });
      {
        // Each media/theme starts a fresh app document. This prevents a paused
        // animation from an earlier scenario leaking into the reduced-motion one.
        const number = String(++documentNumber);
        activeHtml = html(number, mode.theme, override);
        await command("Page.navigate", { url: `http://127.0.0.1:${server.address().port}/?document=${number}` });
        let mounted = false;
        for (let i = 0; i < 200; i++) {
          try { mounted = await evaluate(`document.documentElement.dataset.visualDocument===${JSON.stringify(number)} && document.readyState==='complete' && !!document.querySelector('main button')`); }
          catch { /* navigation can briefly replace its default JS context */ }
          if (mounted) break;
          await pause(25);
        }
        assert(mounted, "The fresh real-component document must mount");
      }
      await evaluate(`document.documentElement.dataset.theme=${JSON.stringify(mode.theme)};window.dispatchEvent(new Event('visual-theme'));true`);
      for (const name of cssNames) {
        const text = override[name] ?? styles[name];
        await evaluate(`document.querySelector('style[data-subject=${JSON.stringify(name)}]').textContent=${JSON.stringify(text)};true`);
        assert.equal(await evaluate(`document.querySelector('style[data-subject=${JSON.stringify(name)}]').textContent`), text, "The browser must consume the intended stylesheet");
      }
      if (packageName === "portal") {
        await evaluate(`document.querySelectorAll('details').forEach(e=>e.open=${Boolean(mode.interactive)});true`);
      }
      if (packageName === "web" && mode.interactive) {
        await evaluate("Array.from(document.querySelectorAll('.more > button')).filter(e=>e.getClientRects().length).forEach(e=>e.click());true");
        await evaluate("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))");
      }
      if (packageName === "web" && mode.dialog) {
        await evaluate("Array.from(document.querySelectorAll('button')).find(e=>e.textContent==='Open dialog').click();true");
        await evaluate("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))");
        assert(await evaluate("!!document.querySelector('[role=dialog]')"), "The real dialog must open");
      }
      const doc = await command("DOM.getDocument", { depth: -1 });
      const { nodeIds } = await command("DOM.querySelectorAll", { nodeId: doc.root.nodeId, selector: "button,a,input,textarea,summary,select" });
      await Promise.all(nodeIds.map(nodeId => command("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: mode.interactive ? ["hover", "focus", "focus-visible", "active"] : [] })));
      await evaluate("document.fonts.ready.then(() => new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))");
      if (mode.animationTime === 0) {
        await evaluate("document.querySelectorAll('.view-enter').forEach(e=>{e.classList.remove('view-enter');void e.offsetWidth;e.classList.add('view-enter')});true");
      }
      await evaluate(`Promise.all(document.getAnimations().map(a=>{a.pause();a.currentTime=${mode.animationTime ?? 500};return a.ready})).then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))`);
      await evaluate("window.scrollTo(0,0);true");
      if (mode.animationTime === 0) {
        const motion = await evaluate(`(async()=>{
          const e=document.querySelector('.view-enter'), animations=e.getAnimations();
          const initial=getComputedStyle(e), opacity=Number(initial.opacity), transform=new DOMMatrix(initial.transform);
          await Promise.all(animations.map(a=>{a.currentTime=Number(a.effect.getTiming().duration)||0;return a.ready}));
          await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
          const final=getComputedStyle(e), endTransform=new DOMMatrix(final.transform);
          return {animations:animations.length,fromOpacity:opacity,toOpacity:Number(final.opacity),fromOffset:Math.hypot(transform.m41,transform.m42),toOffset:Math.hypot(endTransform.m41,endTransform.m42)};
        })()`);
        assert(motion.animations > 0 && motion.fromOpacity === 1 && motion.toOpacity === 1 && motion.fromOffset > 0 && motion.toOffset === 0, `Normal view transitions must keep content legible and settle without leaving it offset: ${JSON.stringify(motion)}`);
        return { name: mode.name, semanticOnly: true, semanticEvidence: motion, width: mode.width, height: 900, sha256: hash(JSON.stringify(motion)) };
      }
      const nonInteractiveActions = await evaluate("Array.from(document.querySelectorAll('.btn:not(:disabled),.chip:not(:disabled),.tpl-chip')).filter(e=>getComputedStyle(e).cursor!=='pointer').map(e=>e.textContent)");
      assert.deepEqual(nonInteractiveActions, [], "Enabled actions must communicate their click affordance");
      if (mode.reduced) {
        const motion = await evaluate("Array.from(document.querySelectorAll('button,.skeleton,.view-enter')).map(e=>({name:e.className,duration:getComputedStyle(e).animationDuration,transition:getComputedStyle(e).transitionDuration})).filter(x=>[x.duration,x.transition].some(v=>v.split(',').some(t=>parseFloat(t)>.01)))");
        assert.equal(motion.length, 0, "Reduced-motion preference must suppress decorative animation and transitions");
      }
      if (packageName === "portal" && mode.print) {
        const visible = await evaluate("({privateDisplay:getComputedStyle(document.querySelector('.no-print')).display,summaryDisplay:getComputedStyle(document.querySelector('.print-only')).display,background:getComputedStyle(document.body).backgroundColor})");
        assert.equal(visible.privateDisplay, "none", "Print must exclude private interactive content");
        assert.equal(visible.summaryDisplay, "block", "Print must include the consented summary");
        assert.equal(visible.background, "rgb(255, 255, 255)", "Paper output needs a white background");
      }
      const metrics = await command("Page.getLayoutMetrics");
      const height = Math.ceil(metrics.cssContentSize.height);
      assert(height < 16384, "Gallery must fit a complete screenshot");
      const { data } = await command("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width: mode.width, height, scale: 1 } });
      const png = Buffer.from(data, "base64");
      return { name: mode.name, sha256: hash(png), width: mode.width, height, png };
    };
    return { capture, close, version, styles, bundleSha256: hash(script), bundleSource: script, packageName };
  } catch (error) { await close(); throw error; }
}

export async function runVisualChecks(packageRoot, { update = false, output } = {}) {
  const gallery = await createVisualSession(packageRoot);
  const goldenRoot = join(packageRoot, "tests/browser-visual/goldens");
  const results = [];
  try {
    await mkdir(goldenRoot, { recursive: true });
    const manifestPath = join(goldenRoot, "manifest.json");
    if (!update) {
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      assert.equal(manifest.platform, process.platform, "Use the reviewed browser/OS combination for visual goldens");
      assert.equal(manifest.architecture, process.arch, "Use the reviewed browser architecture for visual goldens");
      assert.equal(manifest.browser, gallery.version.product, "Review and update goldens when changing the browser version");
    }
    for (const mode of browserModes(gallery.packageName)) {
      const actual = await gallery.capture(mode);
      const name = join(goldenRoot, mode.name + ".png");
      if (update && !actual.semanticOnly) await writeFile(name, actual.png);
      await assertVisualGolden(packageRoot, actual);
      results.push({ name: `${gallery.packageName}/${mode.name}/${actual.semanticOnly ? "animation-lifecycle" : "rendered-presentation"}`, result: "passed", sha256: actual.sha256, width: actual.width, height: actual.height, ...(actual.semanticOnly ? { semanticEvidence: actual.semanticEvidence } : {}) });
    }
    const report = { browser: gallery.version, bundleSha256: gallery.bundleSha256, updated: update, cases: results };
    if (update) await writeFile(manifestPath, JSON.stringify({ platform: process.platform, architecture: process.arch, browser: gallery.version.product, cases: results, scope: "Actual React component presentation, print privacy, control affordances and reduced-motion preference. PNGs require this reviewed browser/OS combination." }, null, 2) + "\n");
    if (output) { await mkdir(dirname(resolve(output)), { recursive: true }); await writeFile(output, JSON.stringify(report, null, 2) + "\n"); }
    return report;
  } finally { await gallery.close(); }
}

export async function assertVisualGolden(packageRoot, actual) {
  if (actual.semanticOnly) return;
  const goldenRoot = join(packageRoot, "tests/browser-visual/goldens");
  const expected = await readFile(join(goldenRoot, actual.name + ".png"));
  if (actual.sha256 === hash(expected)) return;
  const manifest = JSON.parse(await readFile(join(goldenRoot, "manifest.json"), "utf8"));
  for (const variant of manifest.rasterVariants?.[actual.name] || []) {
    const reference = await readFile(join(goldenRoot, variant.file));
    assert.equal(hash(reference), variant.sha256, "Reviewed raster reference integrity");
    if (actual.sha256 === variant.sha256) return;
  }
  assert.equal(actual.sha256, hash(expected), `${packageRoot.split(sep).filter(Boolean).at(-1)}: ${actual.name} rendered presentation changed; inspect the screenshot before updating its reviewed golden`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const packageRoot = resolve(process.argv[2] || "web");
  const outputIndex = process.argv.indexOf("--output");
  runVisualChecks(packageRoot, { update: process.argv.includes("--update"), output: outputIndex < 0 ? undefined : process.argv[outputIndex + 1] })
    .then(report => console.log(JSON.stringify(report))).catch(error => { console.error(error.stack); process.exitCode = 1; });
}
