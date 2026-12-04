/**
 * Compare the shipped static-host, nginx, and HTML policies to catch drift between deployment
 * paths.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { nginxTlsServer, stripNginxComments } from "../../tools/tests/nginxConfig";

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// The nginx template is available in a full checkout, including CI.
const nginxPath = resolve(webRoot, "../deploy/nginx/mindpattern.conf.example");

const CSP =
  "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; font-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; frame-src 'none'; upgrade-insecure-requests";

describe("static-host security policy", () => {
  it("ignores inactive nginx directives while preserving quoted and escaped hashes", () => {
    const config = stripNginxComments(String.raw`server {
    listen 443 ssl;
    server_name app.example.com;
    gzip off; # add_header X-Test hidden;
    set $quoted "quoted \"hash#value"; # trailing comment
    set $literal 'single#hash';
    set $escaped escaped\#hash;
}`);
    const host = nginxTlsServer(config, "app.example.com");
    expect(host).not.toContain("add_header");
    expect(host).not.toContain("trailing comment");
    expect(host).toContain(String.raw`"quoted \"hash#value"`);
    expect(host).toContain("'single#hash'");
    expect(host).toContain(String.raw`escaped\#hash`);
    expect(() => nginxTlsServer(config, "portal.example.com")).toThrow("found 0");
    expect(() => nginxTlsServer(config + "\n" + config, "app.example.com")).toThrow("found 2");
  });

  it.skipIf(!existsSync(nginxPath))(
    "ships CSP and privacy headers as a page fallback, static-host config, and an aligned nginx block",
    async () => {
      const [html, headers, nginxSource, viteConfig] = await Promise.all([
        readFile(resolve(webRoot, "index.html"), "utf8"),
        readFile(resolve(webRoot, "public/_headers"), "utf8"),
        readFile(nginxPath, "utf8"),
        readFile(resolve(webRoot, "vite.config.ts"), "utf8"),
      ]);
      const nginx = stripNginxComments(nginxSource);
      const patientBlock = nginxTlsServer(nginx, "app.example.com");

      // Compare policy directives without counting explanations in configuration comments.
      const stripComments = (text: string): string =>
        text
          .replace(/<!--[\s\S]*?-->/g, "")
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/(^|\s)\/\/[^\n]*/g, "$1")
          .replace(/(^|\n)\s*#[^\n]*/g, "$1");
      for (const source of [html, headers, viteConfig, patientBlock]) {
        expect(source).toContain(CSP);
        expect(stripComments(source)).not.toContain("unsafe-inline");
      }

      expect(html).toContain('name="referrer" content="no-referrer"');
      expect(html).toContain('name="robots" content="noindex, nofollow"');
      expect(headers).toContain("Referrer-Policy: no-referrer");
      expect(headers).toContain("X-Content-Type-Options: nosniff");
      expect(headers).toContain("Cache-Control: no-store");
      expect(headers).toContain("Permissions-Policy:");
      // The shipped voice recorder calls getUserMedia, so the app origin must allow its own
      // microphone — and ONLY its own. The full value is pinned in BOTH shipped header sources so
      // neither can drift back to microphone=() (feature-dead voice) nor open any other capability.
      const permissionsPolicy =
        "Permissions-Policy: camera=(), microphone=(self), geolocation=(), payment=(), usb=(), accelerometer=(), gyroscope=(), magnetometer=(), display-capture=(), idle-detection=(), browsing-topics=(), serial=(), bluetooth=()";
      expect(headers).toContain(permissionsPolicy);
      expect(patientBlock).toContain(
        'add_header Permissions-Policy "camera=(), microphone=(self), geolocation=(), payment=(), usb=(), accelerometer=(), gyroscope=(), magnetometer=(), display-capture=(), idle-detection=(), browsing-topics=(), serial=(), bluetooth=()" always;',
      );
      // The PORTAL keeps the mic fully disabled: it records nothing.
      const portalBlock = nginxTlsServer(nginx, "portal.example.com");
      expect(portalBlock).toContain("microphone=()");
      expect(portalBlock).not.toContain("microphone=(self)");
      expect(headers).toContain("Cross-Origin-Opener-Policy: same-origin");
      expect(headers).toContain("Cross-Origin-Resource-Policy: same-origin");

      // Cross-origin isolation: every subresource is same-origin with CORP
      // same-origin set, so require-corp closes the Spectre-adjacent
      // cross-origin embedding surface without breaking anything.
      expect(headers).toContain("Cross-Origin-Embedder-Policy: require-corp");
      expect(patientBlock).toContain('add_header Cross-Origin-Embedder-Policy "require-corp" always;');

      // A mental-health journal must never be indexed or leak via referer.
      expect(headers).toContain("X-Robots-Tag: noindex, nofollow");
      expect(patientBlock).toContain('add_header X-Robots-Tag "noindex, nofollow" always;');

      // `_headers` is the production static-host contract (not Vite's local
      // HTTP dev server), so its HSTS policy must match the TLS nginx
      // template — preload-ready; submitting to hstspreload.org is the
      // operator step (deploy/README.md).
      const hsts = "Strict-Transport-Security: max-age=31536000; includeSubDomains; preload";
      expect(headers).toContain(hsts);
      expect(patientBlock).toContain(
        'add_header Strict-Transport-Security "max-age=31536000; includeSubDomains; preload" always;',
      );
      // Exactly ONE HSTS directive in the patient block: two conflicting
      // add_header lines would both ship.
      expect((patientBlock.match(/Strict-Transport-Security/g) ?? []).length).toBe(1);

      // The shell stylesheet is external and same-origin — that is what
      // lets style-src ship without 'unsafe-inline'. No <style> blocks in
      // the shipped HTML, and the file it links exists.
      expect(html).not.toContain("<style");
      expect(html).toContain('<link rel="stylesheet" href="/app.css" />');
      expect(existsSync(resolve(webRoot, "public/app.css"))).toBe(true);
      const appCss = await readFile(resolve(webRoot, "public/app.css"), "utf8");
      expect(appCss).not.toContain("@import");
      expect(appCss).not.toContain("url(http");

      // The nginx template ships the patient web app's block. It must name
      // the static root, its own subdomain, and carry the SAME CSP literal
      // so the configs cannot drift apart.
      expect(patientBlock).toContain("app.example.com");
      expect(patientBlock).toContain("/srv/mindpattern/web/dist");
      // The patient app's block must also keep the no-store posture.
      expect(patientBlock).toContain('add_header Cache-Control "no-store" always;');

      // A generic build must never copy a plausible-looking placeholder
      // disclosure channel. Tagged releases generate the real RFC 9116 file
      // from validated repository variables after Vite has emptied dist/.
      expect(existsSync(resolve(webRoot, "public/.well-known/security.txt"))).toBe(false);
    },
  );

  it.skipIf(!existsSync(resolve(webRoot, "dist/index.html")))(
    "the built shell carries subresource integrity for every local subresource",
    async () => {
      const distIndex = resolve(webRoot, "dist/index.html");
      const html = await readFile(distIndex, "utf8");
      const stamped = [...html.matchAll(/<(script|link)\b[^>]*>/g)].filter((m) =>
        /\b(src|href)="\/[^"]*"/.test(m[0]),
      );
      expect(stamped.length).toBeGreaterThanOrEqual(2);
      for (const match of stamped) {
        const tag = match[0];
        const integrity = tag.match(/\bintegrity="(sha384-[^"]+)"/)?.[1];
        expect(integrity, `${tag} must carry an SRI hash`).toBeDefined();
        const publicPath = tag.match(/\b(?:src|href)="(\/[^"]+)"/)?.[1];
        const digest = createHash("sha384")
          .update(await readFile(resolve(webRoot, "dist", publicPath!.replace(/^\//, ""))))
          .digest("base64");
        expect(integrity).toBe(`sha384-${digest}`);
      }
    },
  );
});


describe("M12 (2026-10-01): the DEV/preview server ships the same mic policy", () => {
  it("vite.config's Permissions-Policy allows the app's own microphone", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const vite = fs.readFileSync(
      path.resolve(__dirname, "..", "vite.config.ts"),
      "utf8",
    );
    // The dev/preview servers ship server.headers from this exact string —
    // microphone=() there killed the voice feature with misleading
    // permission-denied copy while both PRODUCTION sources passed.
    expect(vite).toContain('"Permissions-Policy": "camera=(), microphone=(self)');
    expect(vite).not.toContain("microphone=(),");
  });
});
