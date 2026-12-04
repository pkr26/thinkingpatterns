const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');
exports.servedSri = {
  async 'stamps the actual response bytes served for same-origin versioned asset URLs'(root) {
    const req = createRequire(path.join(root, 'package.json'));
    const { preview } = await import(pathToFileURL(req.resolve('vite')).href);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sri-preview-'));
    let server;
    try {
      fs.mkdirSync(path.join(dir, 'tools'));
      fs.mkdirSync(path.join(dir, 'dist/assets'), { recursive: true });
      const subject = path.join(dir, 'tools/add-sri.mjs');
      fs.copyFileSync(path.join(root, 'tools/add-sri.mjs'), subject);
      const inputs = [
        ['/assets/build/../entry.js?rev=7#module', 'entry.js', Buffer.from('export default 42;')],
        [
          '/assets/./screen%20theme.css?theme=dark',
          'screen theme.css',
          Buffer.from('body { color: navy }'),
        ],
      ];
      for (const [, name, bytes] of inputs)
        fs.writeFileSync(path.join(dir, 'dist/assets', name), bytes);
      fs.writeFileSync(
        path.join(dir, 'dist/index.html'),
        '<script src="' +
          inputs[0][0] +
          '"></script>\n<link rel="stylesheet" href="' +
          inputs[1][0] +
          '">',
      );
      server = await preview({
        root: dir,
        configFile: false,
        logLevel: 'silent',
        build: { outDir: 'dist' },
        preview: { host: '127.0.0.1', port: 0, open: false },
      });
      const address = server.httpServer.address();
      assert.ok(address && typeof address === 'object');
      const expected = [];
      for (const [url, , fixture] of inputs) {
        const response = await fetch(new URL(url, 'http://127.0.0.1:' + address.port));
        assert.equal(response.status, 200);
        const bytes = Buffer.from(await response.arrayBuffer());
        assert.deepEqual(bytes, fixture);
        expected.push('sha384-' + crypto.createHash('sha384').update(bytes).digest('base64'));
      }
      const build = spawnSync(process.execPath, [subject], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 1800,
      });
      if (build.error) throw build.error;
      if (build.signal) throw new Error('SRI build terminated by ' + build.signal);
      assert.equal(build.status, 0, build.stderr);
      const html = fs.readFileSync(path.join(dir, 'dist/index.html'), 'utf8');
      assert.deepEqual(
        [...html.matchAll(/\bintegrity="([^"]+)"/g)].map((m) => m[1]),
        expected,
      );
      for (const [url] of inputs) assert.ok(html.includes('"' + url + '"'));
      fs.writeFileSync(path.join(dir, 'dist/assets/lazy.mjs'), 'export default 7;');
      const uncovered = spawnSync(process.execPath, [subject], { cwd: dir, encoding: 'utf8' });
      assert.equal(uncovered.status, 1);
      assert.match(uncovered.stderr, /executable asset has no integrity-checked script entry: assets[/\\]lazy.mjs/);
      assert.equal(fs.readFileSync(path.join(dir, 'dist/index.html'), 'utf8'), html);
    } finally {
      if (server) {
        server.httpServer.closeAllConnections?.();
        await server.close();
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
};
