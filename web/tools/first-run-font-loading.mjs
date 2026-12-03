import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "../../tools/browser-cdp.mjs";
const root = fileURLToPath(new URL("../", import.meta.url)),
  assets = join(root, "public");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
export async function firstRunFontSession() {
  const require = createRequire(join(root, "package.json"));
  const result = await require("esbuild").build({
    entryPoints: [join(root, "tests/browser-visual/first-run-contexts.tsx")],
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
    original = await readFile(join(assets, "app.css"), "utf8");
  let subject = original,
    gate,
    release,
    requestSeen = false,
    trial = 0,
    browser;
  const fontPath = "/fonts/nunito-latin-400.woff2";
  const server = createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, "http://127.0.0.1").pathname;
      res.setHeader("Cache-Control", "no-store");
      if (pathname === "/") {
        res.setHeader("Content-Type", "text/html;charset=utf-8");
        return res.end(
          '<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><style id="subject">' +
            subject +
            '</style><div id="root"></div><script src="/fixture.js"></script>',
        );
      }
      if (pathname === "/fixture.js") {
        res.setHeader("Content-Type", "application/javascript");
        return res.end(bundle);
      }
      const file = resolve(assets, decodeURIComponent(pathname.slice(1)));
      assert(file.startsWith(assets + sep));
      if (pathname === fontPath) {
        requestSeen = true;
        await gate;
      }
      res.end(await readFile(file));
    } catch {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise((ok, bad) => {
    server.once("error", bad);
    server.listen(0, "127.0.0.1", ok);
  });
  async function close() {
    release?.();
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
    await tab.viewport(390, 850);
    await tab.send("Network.setCacheDisabled", { cacheDisabled: true });
    async function visibleInk() {
      const { x, y, width, height } = await tab.evaluate(
        "(()=>{const n=document.querySelector('.note--lead').firstChild,r=document.createRange();r.selectNodeContents(n);const b=r.getClientRects()[0];return {x:Math.floor(b.left),y:Math.floor(b.top),width:Math.ceil(b.width),height:Math.ceil(b.height)}})()",
      );
      const { data } = await tab.send("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: false,
      });
      return tab.evaluate(
        "(async()=>{const im=await createImageBitmap(await(await fetch(" +
          JSON.stringify("data:image/png;base64," + data) +
          ")).blob()),c=new OffscreenCanvas(im.width,im.height).getContext('2d');c.drawImage(im,0,0);const a=c.getImageData(" +
          [x, y, width, height].join(",") +
          ").data;let ink=0;for(let i=0;i<a.length;i+=4)if(a[i+3]>225 && Math.max(a[i],a[i+1],a[i+2])<140)ink++;return ink;})()",
      );
    }
    async function run(css = original) {
      subject = css;
      requestSeen = false;
      gate = new Promise((r) => (release = r));
      try {
        const url =
          "http://127.0.0.1:" +
          server.address().port +
          "/?route=first-run&n=" +
          ++trial;
        await tab.send("Page.navigate", { url });
        await tab.waitFor(
          "location.href===" +
            JSON.stringify(url) +
            " && document.fonts.status==='loading' && !!document.querySelector('.note--lead')",
        );
        assert.equal(
          hash(
            await tab.evaluate(
              "document.getElementById('subject').textContent",
            ),
          ),
          hash(css),
        );
        await tab.evaluate(
          "document.querySelector('.note--lead').scrollIntoView({block:'center',behavior:'instant'});new Promise(r=>setTimeout(r,240))",
        );
        assert(
          requestSeen,
          "The browser must request the actual regular font from the fixture origin",
        );
        const fontSelected = await tab.evaluate(
          "getComputedStyle(document.querySelector('.note--lead')).fontWeight",
        );
        const pending = await tab.evaluate(
          "!document.fonts.check('400 17px Nunito')",
        );
        assert(
          pending && fontSelected === "400",
          "The genuine regular face must still be in flight",
        );
        const fallbackInk = await visibleInk();
        release();
        await tab.evaluate("document.fonts.ready.then(()=>true)");
        const loaded = await tab.evaluate(
          "document.fonts.check('400 17px Nunito')",
        );
        const loadedInk = await visibleInk();
        assert(
          loaded && loadedInk > 20,
          "The actual regular font must load and paint the instruction after the response",
        );
        return {
          activeCssSha256: hash(css),
          pending,
          fontSelected,
          fallbackInk,
          loaded,
          loadedInk,
          passed: fallbackInk > 20,
        };
      } finally {
        release?.();
      }
    }
    return {
      original,
      run,
      close,
      bundleSha256: hash(bundle),
      browser: browser.version.product,
      fontSha256: hash(await readFile(join(assets, fontPath.slice(1)))),
    };
  } catch (error) {
    await close();
    throw error;
  }
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const s = await firstRunFontSession();
  try {
    assert(
      (await s.run()).passed,
      "The first-run instructions must be readable before the regular Nunito face arrives",
    );
    console.log("passed first-run fallback text");
  } finally {
    await s.close();
  }
}
