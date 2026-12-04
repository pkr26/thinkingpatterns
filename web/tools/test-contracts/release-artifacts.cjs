const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

function packaged(root, names, test) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-policy-'));
  try {
    fs.mkdirSync(path.join(dir, 'tools'));
    fs.mkdirSync(path.join(dir, 'dist'));
    for (const name of names)
      fs.copyFileSync(path.join(root, 'tools', name), path.join(dir, 'tools', name));
    test(dir, (name, env = {}) => {
      const child = spawnSync(process.execPath, [path.join(dir, 'tools', name)], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, ...env },
        timeout: 1600,
      });
      if (child.error) throw child.error;
      if (child.signal) throw new Error('Generator terminated by ' + child.signal);
      return child;
    });
  } finally {
    fs.rmSync(dir, { force: true, recursive: true });
  }
}
exports.sri = {
  'reports a missing build once and retains all relation names in external-resource diagnostics'(
    root,
  ) {
    packaged(path.resolve(root, '..'), ['add-sri.mjs'], (dir, invoke) => {
      const missing = invoke('add-sri.mjs');
      assert.equal(missing.status, 1);
      assert.deepEqual(missing.stderr.trim().split('\n'), [
        'add-sri: dist/index.html not found — run `vite build` first.',
      ]);
      fs.writeFileSync(path.join(dir, 'dist/local.js'), 'content');
      fs.writeFileSync(
        path.join(dir, 'dist/index.html'),
        '<script src="/local.js"></script><link rel="alternate stylesheet" href="https://assets.fathom.health/st.css">',
      );
      const generated = invoke('add-sri.mjs');
      assert.equal(generated.status, 0, generated.stderr);
      assert.match(generated.stderr, /rel="alternate stylesheet"/);
    });
  },
};
exports.contact = {
  async 'accepts the last valid expiry instant and reports exact public contact and release metadata'(
    root,
  ) {
    const { renderSecurityTxt } = await import(
      pathToFileURL(path.join(root, 'tools/securityTxt.mjs')).href
    );
    const now = new Date('2026-01-01T00:00:00.000Z'),
      end = new Date(now.valueOf() + 366 * 24 * 60 * 60 * 1000);
    const spec = {
      contact: 'mailto:team@api.123.fathom.health',
      canonical: 'https://api.123.fathom.health/.well-known/security.txt',
      expires: end.toISOString(),
    };
    let output;
    assert.doesNotThrow(
      () => {
        output = renderSecurityTxt(spec, now);
      },
      /SECURITY_TXT_|security\.txt input/,
      'valid public domain and last eligible expiry',
    );
    assert.match(
      output,
      /^# Generated for this release; source configuration is held by the deployer\./,
    );
    assert.throws(
      () => renderSecurityTxt({ ...spec, contact: 'mailto:team@straße.health' }, now),
      /real, non-reserved deployment domain/,
    );
    for (const key of Object.keys(spec))
      assert.throws(
        () => renderSecurityTxt({ ...spec, [key]: '' }, now),
        new RegExp('SECURITY_TXT_' + key.toUpperCase() + ' must be a non-empty single-line value'),
      );
  },
};
exports.securityFile = {
  'creates a public read-only-for-others security file even when the build shell has a permissive umask'(
    root,
  ) {
    packaged(root, ['generate-security-txt.mjs', 'securityTxt.mjs'], (dir, invoke) => {
      const probe = path.join(dir, 'test-umask.cjs');
      fs.writeFileSync(probe, 'process.umask(0);');
      const child = invoke('generate-security-txt.mjs', {
        NODE_OPTIONS: (process.env.NODE_OPTIONS || '') + ' --require=' + probe,
        SECURITY_TXT_CONTACT: 'mailto:team@fathom.health',
        SECURITY_TXT_CANONICAL: 'https://fathom.health/.well-known/security.txt',
        SECURITY_TXT_EXPIRES: new Date(Date.now() + 86400000).toISOString(),
      });
      assert.equal(child.status, 0, child.stderr);
      assert.equal(
        fs.statSync(path.join(dir, 'dist/.well-known/security.txt')).mode & 0o777,
        0o644,
      );
    });
  },
};
