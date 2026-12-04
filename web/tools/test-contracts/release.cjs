const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');

function fixture(root, scripts, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fathom-release-test-'));
  try {
    fs.mkdirSync(path.join(dir, 'tools'));
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
    for (const script of scripts)
      fs.copyFileSync(path.join(root, 'tools', script), path.join(dir, 'tools', script));
    return run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
function invoke(dir, script, env = {}) {
  const result = spawnSync(process.execPath, [path.join(dir, 'tools', script)], {
    cwd: dir,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 1800,
  });
  if (result.error) throw result.error;
  if (result.signal) throw new Error('Node terminated by ' + result.signal);
  return result;
}
const hash = (algo, value) => createHash(algo).update(value).digest('base64');
const date = new Date('2026-01-01T00:00:00.000Z');
const valid = {
  contact: 'mailto:operations@fathom.health',
  canonical: 'https://portal.fathom.health/.well-known/security.txt',
  expires: '2026-08-01T00:00:00.000Z',
};
const security = (root) => import(pathToFileURL(path.join(root, 'tools/securityTxt.mjs')).href);
exports.contact = {
  async 'validates reserved domains and single-mailbox contacts on each input field'(root) {
    const { renderSecurityTxt: render } = await security(root);
    for (const host of [
      'example.org',
      'x.example.net',
      'example.net',
      'x.example.com',
      'x.example',
      'x.invalid',
      'x.test',
      'x.local',
      'x.localhost',
      'xn',
      '-a.health',
      'a-.health',
      'a..health',
      'a.1',
      '127.0.0.1',
    ]) {
      assert.throws(() => render({ ...valid, contact: 'mailto:s@' + host }, date), undefined, host);
      assert.throws(
        () =>
          render({ ...valid, canonical: 'https://' + host + '/.well-known/security.txt' }, date),
        undefined,
        host,
      );
    }
    for (const address of [
      '@fathom.health',
      'a@@fathom.health',
      'a@',
      'a%20b@fathom.health',
      'a%7Fb@fathom.health',
      'a%ZZ@fathom.health',
      'two,a@fathom.health',
      'x@fathom.health#frag',
      'x@fathom.health?body=ok',
    ]) {
      assert.throws(
        () => render({ ...valid, contact: 'mailto:' + address }, date),
        undefined,
        address,
      );
    }
    for (const key of Object.keys(valid)) {
      for (const value of ['', ' ' + valid[key], valid[key] + '\n', null])
        assert.throws(() => render({ ...valid, [key]: value }, date));
    }
    assert.match(render(valid, date), /^Contact: mailto:operations@fathom.health$/m);
  },
  async 'retains each deployment value and checks both expiry boundaries'(root) {
    const { renderSecurityTxt: render, securityTxtPlaceholderFindings: find } =
      await security(root);
    const end = new Date(date.valueOf() + 366 * 24 * 60 * 60 * 1000);
    for (const expires of [
      date.toISOString(),
      new Date(end.valueOf() + 1).toISOString(),
      '2026-08-01',
    ])
      assert.throws(() => render({ ...valid, expires }, date));
    for (const expires of [new Date(date.valueOf() + 1).toISOString(), end.toISOString()]) {
      const lines = render({ ...valid, expires }, date)
        .split('\n')
        .filter((s) => !s.startsWith('#') && s !== '');
      assert.deepEqual(lines, [
        'Contact: ' + valid.contact,
        'Expires: ' + expires,
        'Preferred-Languages: en, es',
        'Canonical: ' + valid.canonical,
      ]);
    }
    assert.deepEqual(find('security@example.com app.example.com'), [
      'security@example.com',
      'app.example.com',
    ]);
    assert.deepEqual(find('operator contact'), []);
    for (const canonical of [
      'https://fathom.health/.well-known/security.txt?query=1',
      'https://fathom.health/.well-known/security.txt#fragment',
      'https://user@fathom.health/.well-known/security.txt',
      'http://fathom.health/.well-known/security.txt',
      'https://fathom.health/security.txt',
    ])
      assert.throws(() => render({ ...valid, canonical }, date));
  },
};
exports.sri = {
  'stamps exactly the eligible resources and refreshes stale or repeated generation'(root) {
    fixture(path.resolve(root, '..'), ['add-sri.mjs'], (dir) => {
      const dist = path.join(dir, 'dist');
      fs.mkdirSync(dist);
      const js = Buffer.from([0, 2, 255]),
        css = Buffer.from('body{}');
      fs.writeFileSync(path.join(dist, 'app.js'), js);
      fs.writeFileSync(path.join(dist, 'app.css'), css);
      const refs = [
        ['<script integrity="old" src="/app.js"></script>', js],
        ['<link href="/app.css" rel="stylesheet">', css],
        ['<link rel="alternate  stylesheet" href="/app.css">', css],
        ['<link href="/app.js" rel="modulepreload">', js],
        ['<link href="/app.js" as="script" rel="preload">', js],
        ['<link as="style" rel="preload" href="/app.css">', css],
        ['<link rel="preload" as="image" href="/image.png">', null],
        ['<link rel="icon">', null],
        ['<link href="/app.css">', null],
        ['<link rel="stylesheet">', null],
        ['<script src="https://static.fathom.health/app.js"></script>', null],
      ];
      const file = path.join(dist, 'index.html');
      fs.writeFileSync(file, refs.map(([tag]) => tag).join('\n'));
      for (let attempt = 0; attempt < 2; attempt++) {
        const op = invoke(dir, 'add-sri.mjs');
        assert.equal(op.status, 0, op.stderr);
        const tags = fs.readFileSync(file, 'utf8').split('\n');
        assert.equal(tags.length, refs.length);
        refs.forEach(([tag, bytes], i) => {
          if (!bytes) {
            assert.equal(tags[i], tag);
            return;
          }
          assert.deepEqual(
            [...tags[i].matchAll(/\bintegrity="([^"]*)"/g)].map((m) => m[1]),
            ['sha384-' + hash('sha384', bytes)],
          );
          assert.equal(
            tags[i].replace(/ integrity="[^"]*"/g, ''),
            tag.replace(/ integrity="[^"]*"/g, ''),
          );
        });
      }
    });
  },
  'rejects absent output and missing local files without publishing a partially stamped shell'(
    root,
  ) {
    fixture(path.resolve(root, '..'), ['add-sri.mjs'], (dir) => {
      const dist = path.join(dir, 'dist');
      fs.mkdirSync(dist);
      assert.equal(invoke(dir, 'add-sri.mjs').status, 1);
      fs.writeFileSync(path.join(dist, 'ok.js'), 'ready');
      const file = path.join(dist, 'index.html');
      for (const html of [
        '<script src="/ok.js"></script><link rel="stylesheet" href="/missing.css">',
        '<script src="https://static.fathom.health/app.js"></script>',
      ]) {
        fs.writeFileSync(file, html);
        assert.equal(invoke(dir, 'add-sri.mjs').status, 1);
        assert.equal(fs.readFileSync(file, 'utf8'), html);
      }
    });
  },
};
exports.securityFile = {
  'creates the missing well-known directory and publishes the operator contact and canonical fields'(
    root,
  ) {
    fixture(root, ['generate-security-txt.mjs', 'securityTxt.mjs'], (dir) => {
      const expires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
      const env = {
        SECURITY_TXT_CONTACT: valid.contact,
        SECURITY_TXT_CANONICAL: valid.canonical,
        SECURITY_TXT_EXPIRES: expires,
      };
      const result = invoke(dir, 'generate-security-txt.mjs', env);
      assert.equal(result.status, 0, result.stderr);
      const file = path.join(dir, 'dist/.well-known/security.txt');
      const text = fs.readFileSync(file, 'utf8');
      assert.equal(
        text.split('\n').find((l) => l.startsWith('Expires:')),
        'Expires: ' + expires,
      );
      assert.equal(
        text.split('\n').find((l) => l.startsWith('Canonical:')),
        'Canonical: ' + valid.canonical,
      );
      assert.equal(
        text.split('\n').find((l) => l.startsWith('Contact:')),
        'Contact: ' + valid.contact,
      );
    });
  },
};
exports.catalogs = {
  'loads the generated preauthentication module and compares both exported dictionaries'(root) {
    fixture(root, ['make-preauth-catalogs.mjs'], (dir) => {
      const locales = path.join(dir, 'src/locales');
      fs.mkdirSync(locales, { recursive: true });
      const publicKeys = [
        'login.signIn',
        'common.ok',
        'app.title',
        'nav.back',
        'crisis.help',
        'settings.working',
      ];
      const expected = {};
      for (const lang of ['en', 'es']) {
        expected[lang] = Object.fromEntries(publicKeys.map((k) => [k, lang + ' / ' + k]));
        const full = {
          ...expected[lang],
          'history.private': 'post-login only',
          'loginExtra.key': 'exclude prefix lookalike',
          'settings.workingLong': 'exclude unrelated setting',
        };
        fs.writeFileSync(
          path.join(locales, lang + '.ts'),
          'export const ' + lang + ' = ' + JSON.stringify(full) + ';',
        );
      }
      const result = invoke(dir, 'make-preauth-catalogs.mjs');
      assert.equal(result.status, 0, result.stderr);
      const esbuild = createRequire(path.join(root, 'package.json'))('esbuild');
      const compiled = esbuild.transformSync(
        fs.readFileSync(path.join(locales, 'preauth.ts'), 'utf8'),
        { loader: 'ts', format: 'cjs' },
      ).code;
      const mod = { exports: {} };
      new Function('module', 'exports', compiled)(mod, mod.exports);
      assert.deepEqual(Object.keys(mod.exports).sort(), ['en', 'es']);
      for (const lang of ['en', 'es']) assert.deepEqual(mod.exports[lang], expected[lang]);
    });
  },
};
exports.vite = {
  async 'exposes the hash transform only in serve mode and hashes actual inline module content'(
    root,
  ) {
    const { default: config } = await import(pathToFileURL(path.join(root, 'vite.config.ts')).href);
    const plugin = config.plugins.flat(Infinity).find((x) => x.name === 'dev-inline-script-hashes');
    assert.ok(plugin);
    assert.equal(plugin.apply, 'serve');
    const transform = plugin.transformIndexHtml.handler,
      body = 'import "/src/main.ts";';
    const external = '<script type="module" src="/asset.js">/* fallback */</script>';
    const inline = '<script type="module">' + body + '</script>';
    const empty = '<script type="module">  </script>';
    const missing = inline + external;
    assert.equal(transform(missing), missing);
    const shell = '<meta content="script-src \'self\';">' + external + inline + inline + empty;
    assert.equal(
      transform(shell),
      shell.replace("script-src 'self'", "script-src 'self' 'sha256-" + hash('sha256', body) + "'"),
    );
  },
};

exports.networkReferences = {
  'leaves network-path references external and stamps the neighboring local resource'(root) {
    fixture(path.resolve(root, '..'), ['add-sri.mjs'], (dir) => {
      const dist = path.join(dir, 'dist');
      fs.mkdirSync(dist);
      const local = Buffer.from('local content');
      fs.writeFileSync(path.join(dist, 'app.js'), local);
      const external = [
        '<script src="//static.fathom.health/app.js"></script>',
        '<link rel="stylesheet" href="//static.fathom.health/theme.css">',
      ];
      const file = path.join(dist, 'index.html');
      fs.writeFileSync(file, [...external, '<script src="/app.js"></script>'].join('\n'));
      const result = invoke(dir, 'add-sri.mjs');
      assert.equal(result.status, 0, result.stderr);
      const tags = fs.readFileSync(file, 'utf8').split('\n');
      assert.deepEqual(tags.slice(0, 2), external);
      assert.equal(
        tags[2],
        '<script integrity="sha384-' + hash('sha384', local) + '" src="/app.js"></script>',
      );
      for (const tag of ['script src=', 'link href='])
        assert.ok(result.stderr.includes(tag + '"//static.fathom.health/'));
    });
  },
};
