const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

function fixture(root, files, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mindpattern-release-boundary-'));
  try {
    fs.mkdirSync(path.join(dir, 'tools'));
    for (const file of files)
      fs.copyFileSync(path.join(root, 'tools', file), path.join(dir, 'tools', file));
    run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
function command(dir, name, env = {}) {
  const child = spawnSync(process.execPath, [path.join(dir, 'tools', name)], {
    cwd: dir,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 1500,
  });
  if (child.error) throw child.error;
  if (child.signal) throw new Error('Release tool terminated by ' + child.signal);
  return child;
}
exports.sri = {
  'prints accurate stamp totals, identifies each skipped address and reports the missing local input'(
    root,
  ) {
    fixture(path.resolve(root, '..'), ['add-sri.mjs'], (dir) => {
      const dist = path.join(dir, 'dist');
      fs.mkdirSync(dist);
      const file = path.join(dist, 'index.html'),
        missing = command(dir, 'add-sri.mjs');
      assert.equal(missing.status, 1);
      assert.match(missing.stderr, /dist\/index.html not found/);
      fs.writeFileSync(path.join(dist, 'main.js'), 'test output');
      const original = [
        '<script    integrity="outdated" src="/main.js"></script>',
        '<link rel="modulepreload"    integrity="outdated" href="/main.js">',
        '<link rel="preload" as="style">',
        '<link rel="stylesheet" href="external.css">',
      ];
      fs.writeFileSync(file, original.join('\n'));
      const result = command(dir, 'add-sri.mjs');
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /stamped 2 subresource integrity attribute/);
      assert.match(result.stderr, /href="\(none\)" \(rel="preload"\)/);
      assert.match(result.stderr, /href="external\.css" \(rel="stylesheet"\)/);
      const [script, link] = fs.readFileSync(file, 'utf8').split('\n');
      assert.match(script, /^<script integrity="[^"]+" src=/);
      assert.match(link, /rel="modulepreload" href=/);
      fs.writeFileSync(file, '<script src="/missing-file.js"></script>');
      const missingAsset = command(dir, 'add-sri.mjs');
      assert.equal(missingAsset.status, 1);
      assert.match(
        missingAsset.stderr,
        /\/missing-file\.js referenced by index.html is missing from dist/,
      );
    });
  },
};
exports.contact = {
  async 'accepts deployable short and internationalized domains and reports the precise invalid deployment field'(
    root,
  ) {
    const { renderSecurityTxt } = await import(
      pathToFileURL(path.join(root, 'tools/securityTxt.mjs')).href
    );
    const now = new Date('2026-01-01T00:00:00.000Z');
    const values = {
      contact: 'https://a.health/report',
      canonical: 'https://a.health/product/.well-known/security.txt',
      expires: '2026-06-01T00:00:00.000Z',
    };
    const render = (override) => renderSecurityTxt({ ...values, ...override }, now);
    for (const contact of [
      values.contact,
      'mailto:admin@a.health',
      'mailto:admin@FATHOM.HEALTH.',
      'mailto:admin@fathom.xn--p1ai',
    ]) {
      let output;
      assert.doesNotThrow(
        () => {
          output = render({ contact });
        },
        /SECURITY_TXT_/,
        'valid contact ' + contact,
      );
      assert.ok(output.includes('Contact: ' + contact));
    }
    for (const [field, value, reason] of [
      ['contact', 'not a URL', 'must be a mailto: or https: URL'],
      ['contact', 'ftp://operator.health/report', 'must be a mailto: or https: URL'],
      ['contact', 'https://id@operator.health', 'must not contain credentials'],
      ['contact', 'mailto:x%ZZ@operator.health', 'must contain one complete address'],
      ['contact', 'https://127.0.0.1/report', 'must use the operator'],
      ['contact', 'mailto:s@operator.1ab', 'must use the operator'],
      ['contact', 'mailto:s@operator.ab1', 'must use the operator'],
      ['contact', 'mailto:security@example.com', 'must use the operator'],
      ['canonical', 'not a URL', 'must be an HTTPS URL'],
      ['canonical', 'https://a.health/.well-known/security.txt/extra', 'must be an HTTPS URL'],
      ['canonical', 'https://localhost/.well-known/security.txt', 'must use the operator'],
      ['contact', 'https://example.net/\ninside', 'must be a non-empty single-line'],
      ['expires', null, 'must be a non-empty single-line'],
    ]) {
      assert.throws(
        () => render({ [field]: value }),
        (error) =>
          error.message.startsWith('SECURITY_TXT_' + field.toUpperCase()) &&
          error.message.includes(reason),
        String(value),
      );
    }
    assert.throws(
      () => render({ contact: 'https://legit.health/help/security@example.com' }),
      /placeholder marker.*security@example.com/,
    );
  },
};
