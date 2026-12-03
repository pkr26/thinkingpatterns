import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { launchBrowser } from "./browser-cdp.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Each caller supplies the production components, test routes, and the contract to exercise.
export async function componentBrowserSession(
  packageRoot,
  entry,
  stylesheet,
  cases,
  action,
) {
  const require = createRequire(join(packageRoot, "package.json"));
  const result = await require("esbuild").build({
    entryPoints: [join(packageRoot, entry)],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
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
  const bundle = result.outputFiles[0].contents,
    publicRoot = join(packageRoot, "public");
  const original = await readFile(join(publicRoot, stylesheet), "utf8");
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://127.0.0.1");
      if (url.pathname === "/fixture.js") {
        response.setHeader("Content-Type", "application/javascript");
        response.end(bundle);
      } else if (url.pathname === "/") {
        response.setHeader("Content-Type", "text/html;charset=utf-8");
        response.end(
          '<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><style id="subject">' +
            original +
            '</style><div id="root"></div><script src="/fixture.js"></script>',
        );
      } else {
        const file = resolve(
          publicRoot,
          decodeURIComponent(url.pathname.slice(1)),
        );
        assert(file.startsWith(publicRoot + sep));
        response.end(await readFile(file));
      }
    } catch {
      response.statusCode = 404;
      response.end();
    }
  });
  await new Promise((ok, bad) => {
    server.once("error", bad);
    server.listen(0, "127.0.0.1", ok);
  });
  let browser;
  async function close() {
    try {
      await browser?.close();
    } finally {
      server.closeAllConnections();
      await new Promise((ok) => server.close(ok));
    }
  }
  try {
    browser = await launchBrowser();
    const tab = await browser.page();
    let fontPreferences;
    let lastMinimumFont = 0;
    async function setMinimumFont(value) {
      if (value === lastMinimumFont) return;
      if (!fontPreferences) {
        fontPreferences = await browser.page();
        await fontPreferences.navigate("chrome://settings/fonts");
        await fontPreferences.waitFor("!!globalThis.chrome?.settingsPrivate");
      }
      const preference = "webkit.webprefs.minimum_font_size";
      const setting = await fontPreferences.evaluate(
        "new Promise(resolve=>chrome.settingsPrivate.setPref(" +
          JSON.stringify(preference) +
          "," +
          value +
          ",'',()=>chrome.settingsPrivate.getPref(" +
          JSON.stringify(preference) +
          ",p=>resolve(p.value))))",
      );
      assert.equal(setting, value);
      lastMinimumFont = value;
    }
    async function run(name, css = original) {
      const item = cases[name];
      assert(item, "Unknown browser interaction");
      await setMinimumFont(item.minimumFont ?? 0);
      await tab.viewport(item.width, item.height ?? 850);
      await tab.navigate(
        "http://127.0.0.1:" +
          server.address().port +
          "/?language=en&route=" +
          item.route,
      );
      const active = await tab.evaluate(
        '(()=>{const e=document.getElementById("subject");e.textContent=' +
          JSON.stringify(css) +
          ";return e.textContent})()",
      );
      assert.equal(hash(active), hash(css));
      await tab.waitFor(item.ready);
      await tab.send("Page.bringToFront");
      await tab.evaluate(
        "document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true)))))",
      );
      const measurement = await action(tab, name);
      return { name, measurement, activeCssSha256: hash(active) };
    }
    return {
      original,
      run,
      check: (name, m) => cases[name].check(m),
      close,
      names: Object.keys(cases),
      bundleSha256: hash(bundle),
      version: browser.version,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function runInteractionContracts(createSession) {
  const session = await createSession();
  try {
    for (const name of session.names) {
      const r = await session.run(name);
      session.check(name, r.measurement);
      console.log("passed", name);
    }
  } finally {
    await session.close();
  }
}
