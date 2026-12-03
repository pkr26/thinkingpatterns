import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
const exec = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const visual = join(root, "tests/browser-visual");
async function testPortalControl(stylesheet, output, width, route) {
  assert.equal(
    process.platform,
    "darwin",
    "The system WebKit mouse test requires macOS and Xcode",
  );
  const built = await build({
    entryPoints: [join(visual, "interaction-contexts.tsx")],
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
  const html =
    '<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><style id="subject">' +
    stylesheet +
    '</style><div id="root"></div><script src="/fixture.js"></script>';
  const scratch = await mkdtemp(join(tmpdir(), "fathom-portal-webkit-button-"));
  const server = createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, "http://127.0.0.1").pathname;
      if (pathname === "/")
        res
          .writeHead(200, { "content-type": "text/html;charset=utf-8" })
          .end(html);
      else if (pathname === "/fixture.js")
        res
          .writeHead(200, { "content-type": "application/javascript" })
          .end(built.outputFiles[0].contents);
      else if (/^\/fonts\/[\w.-]+\.woff2$/.test(pathname))
        res
          .writeHead(200, { "content-type": "font/woff2" })
          .end(await readFile(join(root, "public", pathname)));
      else res.writeHead(404).end();
    } catch {
      res.writeHead(500).end();
    }
  });
  try {
    const binary = join(scratch, "ButtonTarget");
    await exec(
      "xcrun",
      [
        "clang",
        "-fobjc-arc",
        "-framework",
        "Cocoa",
        "-framework",
        "WebKit",
        join(visual, "webkit/LoginButton.m"),
        "-o",
        binary,
      ],
      { timeout: 60000 },
    );
    await new Promise((ok, bad) => {
      server.once("error", bad);
      server.listen(0, "127.0.0.1", ok);
    });
    const report = output ?? join(scratch, "observation");
    await exec(
      binary,
      [
        "http://127.0.0.1:" + server.address().port + "/?route=" + route,
        join(
          visual,
          route === "roster"
            ? "webkit/search-ink.js"
            : "webkit/button-target.js",
        ),
        report,
        String(width),
      ],
      { timeout: 40000 },
    );
    const result = JSON.parse(await readFile(report + ".json", "utf8"));
    assert.equal(
      result.measurement.sourceSha256,
      createHash("sha256").update(stylesheet).digest("hex"),
    );
    if (route !== "roster")
      assert(
        result.measurement.insidePixels > 0 &&
          result.measurement.lines.length > 1,
        "The real, enlarged multiline registration action must paint its label",
      );
    return result;
  } finally {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise((ok) => server.close(ok));
    }
    await rm(scratch, { recursive: true, force: true });
  }
}
export const testLoginButton = (css, output, width = 300) =>
  testPortalControl(css, output, width, "login");
export const testPairingButton = (css, output, width = 288) =>
  testPortalControl(css, output, width, "pairing");
export const testRosterSearch = (css, output, width = 256) =>
  testPortalControl(css, output, width, "roster");
export function assertTypedSearch(result) {
  const m = result.measurement;
  assert.equal(m.visibleValue, "mar");
  assert.equal(
    result.delivery.filter((x) => x.trusted).length,
    3,
    "The native keyboard must deliver three actual input events",
  );
  assert(
    m.originalNames.includes("ana") &&
      !m.visibleNames.includes("ana") &&
      m.visibleNames.includes("mariana_garcia_de_la_vega"),
    "The actual caseload must filter after typing",
  );
  assert(
    m.lane > 0 && m.changedInputGlyphPixels > 0,
    "The entered roster search must be visibly readable",
  );
}
export function assertButtonInk(result) {
  assert(
    result.measurement.sampledInkPixels > 0 &&
      result.measurement.outsideLowContrast === 0,
    "The visible enlarged action label must remain legible where it extends beyond the button face",
  );
  assert(
    result.delivery.some((event) => event.onAction && event.trusted),
    "The actual native WebKit mouse must deliver the painted action click",
  );
}
export function assertRegistrationTarget(result) {
  assertButtonInk(result);
  assert(
    result.registrationOpened,
    "Clicking the visible account-creation label must open registration",
  );
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const css = await readFile(join(root, "public/portal.css"), "utf8");
  for (const width of [256, 300, 320]) {
    const result = await testLoginButton(css, undefined, width);
    assertRegistrationTarget(result);
    assert.equal(
      result.measurement.belowLargeTextContrast,
      0,
      "Every enlarged registration glyph must maintain 3:1 contrast against its rendered backdrop",
    );
  }
  const pairing = await testPairingButton(css);
  assert.equal(pairing.measurement.label, "Generate pairing code");
  assertButtonInk(pairing);
  assert.equal(
    pairing.measurement.belowLargeTextContrast,
    0,
    "Every enlarged pairing glyph must maintain 3:1 contrast against its rendered backdrop",
  );
  assertTypedSearch(await testRosterSearch(css));
  console.log(
    "Passed enlarged WebKit label contrast and native mouse targets for registration and pairing, and visible native keyboard input in caseload search",
  );
}
