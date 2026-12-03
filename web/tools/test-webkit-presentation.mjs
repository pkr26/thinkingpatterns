/** Test the production stylesheet on a disposable iPhone simulator using the real History view. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { build } from 'esbuild';

const exec = promisify(execFile);
const web = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = join(web, 'tests/browser-visual');
const bundleIdentifier = 'dev.fathom.tests.webkit-reading-scale';

async function run(bin, args, options = {}) {
  const { stdout } = await exec(bin, args, { encoding: 'utf8', timeout: 120_000, maxBuffer: 4_000_000, ...options });
  return stdout.trim();
}
const simctl = (args, options) => run('xcrun', ['simctl', ...args], options);

async function fixtureServer() {
  const js = await build({
    entryPoints: [join(fixtures, 'responsive-contexts.tsx')], bundle: true, write: false,
    platform: 'browser', format: 'iife', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': JSON.stringify({ MODE: 'test', DEV: false, PROD: false }) },
  });
  const css = await readFile(join(web, 'public/app.css'));
  const html = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>';
  const server = createServer(async (request, response) => {
    try {
      const { pathname } = new URL(request.url, 'http://127.0.0.1');
      let body, type;
      if (pathname === '/') { body = html; type = 'text/html;charset=utf-8'; }
      else if (pathname === '/app.css') { body = css; type = 'text/css'; }
      else if (pathname === '/fixture.js') { body = js.outputFiles[0].contents; type = 'text/javascript'; }
      else if (/^\/fonts\/[\w.-]+\.woff2$/.test(pathname)) {
        body = await readFile(join(web, 'public', pathname)); type = 'font/woff2';
      } else { response.writeHead(404).end(); return; }
      response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }).end(body);
    } catch { response.writeHead(500).end(); }
  });
  await new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  return server;
}

function assertReadingScale(measurements) {
  assert.deepEqual(measurements.map(m => m.orientation), ['portrait', 'landscape', 'portrait']);
  const ratios = measurements.map(({ excerpt, disclosure, width, height, zoom, orientation }) => {
    assert(Number.isFinite(excerpt) && Number.isFinite(disclosure) && excerpt > 0 && disclosure > 0, 'Readable journal text and disclosure label are required');
    assert.equal(zoom, 1, 'The reader did not zoom');
    assert.equal(width > height, orientation === 'landscape', 'The web content must actually rotate');
    return excerpt / disclosure;
  });
  assert(Math.max(...ratios) / Math.min(...ratios) <= 1.1,
    'Rotating the phone at unchanged zoom should preserve the relative type size of the journal excerpt and its disclosure label. ' +
    JSON.stringify(measurements));
}

async function readReport(path, signal) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    try { return JSON.parse(await readFile(path, 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    await delay(200, undefined, { signal });
  }
  throw new Error('The iOS WebKit reading test did not return a result within 60 seconds');
}

async function main() {
  assert.equal(process.platform, 'darwin', 'The iOS WebKit test requires a Mac with Xcode and an iOS Simulator runtime');
  const hostArch = await run('uname', ['-m']);
  assert(['arm64', 'x86_64'].includes(hostArch), 'Unsupported iOS Simulator host architecture: ' + hostArch);
  const { runtimes } = JSON.parse(await simctl(['list', 'runtimes', '--json']));
  const runtime = runtimes.filter(r => r.isAvailable && r.platform === 'iOS' && parseInt(r.version, 10) >= 16 &&
     (!r.supportedArchitectures || r.supportedArchitectures.includes(hostArch)) &&
     r.supportedDeviceTypes?.some(d => d.productFamily === 'iPhone'))
    .sort((a, b) => b.version.localeCompare(a.version, 'en', { numeric: true }))[0];
  assert(runtime, 'Install a compatible iOS 16 or newer simulator runtime with an iPhone device type');
  const device = runtime.supportedDeviceTypes.find(d => d.productFamily === 'iPhone');
  const sdk = await run('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-path']);
  const scratch = await mkdtemp(join(tmpdir(), 'fathom-webkit-'));
  const app = join(scratch, 'ReadingScale.app');
  const controller = new AbortController();
  const handlers = new Map(['SIGTERM', 'SIGINT'].map(sig => [sig, () => controller.abort(new Error('Interrupted by ' + sig))]));
  for (const [sig, handler] of handlers) process.on(sig, handler);
  let server, udid, booted = false;
  try {
    await mkdir(app);
    await copyFile(join(fixtures, 'webkit/Info.plist'), join(app, 'Info.plist'));
    const { signal } = controller;
    await run('xcrun', ['--sdk', 'iphonesimulator', 'swiftc', '-parse-as-library', '-module-name', 'ReadingScale',
      '-sdk', sdk, '-target', hostArch + '-apple-ios16.0-simulator',
      join(fixtures, 'webkit/ReadingScale.swift'), '-o', join(app, 'ReadingScale')], { signal });
    await run('codesign', ['--force', '--sign', '-', app], { signal });
    server = await fixtureServer();
    signal.throwIfAborted();
    // Let create finish even on interruption so finally can delete the specific new device.
    udid = await simctl(['create', 'Fathom WebKit ' + process.pid, device.identifier, runtime.identifier]);
    assert.match(udid, /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i);
    console.log('Testing History with WKWebView on ' + runtime.name + ', ' + device.name + ' (' + udid + ')');
    signal.throwIfAborted();
    await simctl(['boot', udid]); booted = true;
    await simctl(['bootstatus', udid, '-b'], { timeout: 180_000, signal });
    await simctl(['install', udid, app], { signal });
    await simctl(['launch', udid, bundleIdentifier], { signal, env: {
      ...process.env, SIMCTL_CHILD_FATHOM_WEBKIT_ORIGIN: 'http://127.0.0.1:' + server.address().port,
    } });
    const container = await simctl(['get_app_container', udid, bundleIdentifier, 'data'], { signal });
    const report = await readReport(join(container, 'Documents/reading-scale.json'), signal);
    if (report.error) throw new Error(report.error);
    assertReadingScale(report.measurements);
    console.log('Reading-scale check passed: ' + JSON.stringify(report));
  } finally {
    try {
      if (udid) {
        try { if (booted) await simctl(['shutdown', udid]); }
        finally { await simctl(['delete', udid]); }
      }
    } finally {
      if (server) { server.closeAllConnections(); await new Promise(done => server.close(done)); }
      await rm(scratch, { recursive: true, force: true });
      for (const [sig, handler] of handlers) process.off(sig, handler);
    }
  }
}

await main();
