const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { fixture, command, write } = require('./fixture.cjs');
exports.audit = {
  async 'describes unsupported report envelopes, bad nodes and incomplete advisory identities to the caller'(
    root,
  ) {
    const { validateAuditGraph: validate } = await import(
      pathToFileURL(path.join(root, 'tools/audit_dependencies.mjs')).href
    );
    for (const data of [
      null,
      [],
      {},
      { auditReportVersion: 2, vulnerabilities: null },
      { error: { detail: 'offline' } },
    ]) {
      const detail = JSON.stringify(data?.error ?? data);
      assert.throws(
        () => validate(data),
        (error) =>
          error.message === 'npm audit failed before producing a supported report: ' + detail,
      );
    }
    for (const bad of [
      [{ a: null }, /node "a" is not an object/],
      [{ a: [] }, /node "a" is not an object/],
      [{ a: { via: [false] } }, /node "a" has an invalid via edge/],
      [{ a: { via: [null] } }, /node "a" has an invalid via edge/],
      [{ a: { via: [{}] } }, /Unreviewed npm advisory: unknown missing URL/],
      [{ a: { via: [{ name: 'other' }] } }, /Unreviewed npm advisory: other missing URL/],
      [
        { a: { via: [{ url: 'https:\/\/registry.invalid\/new' }] } },
        /Unreviewed npm advisory: unknown https:\/\/registry.invalid\/new/,
      ],
    ]) {
      assert.throws(() => validate({ auditReportVersion: 2, vulnerabilities: bad[0] }), bad[1]);
    }
  },
  'audits the manifest directory from an unrelated cwd, orders fallback counts and distinguishes a missing npm binary'(
    root,
  ) {
    fixture((dir) => {
      const subject = write(
        dir,
        'package/tools/audit_dependencies.mjs',
        fs.readFileSync(path.join(root, 'tools/audit_dependencies.mjs')),
      );
      const shim = write(
        dir,
        'bin/npm',
        '#!' +
          process.execPath +
          "\nrequire('fs').writeFileSync('where.txt',process.cwd());process.stdout.write(process.env.REPORT);process.exitCode=1;",
      );
      fs.chmodSync(shim, 0o700);
      const working = path.join(dir, 'other');
      fs.mkdirSync(working);
      const a = { name: 'braces', url: 'https://github.com/advisories/GHSA-vfj7-8cjw-p6xm' },
        b = { name: 'node-forge', url: 'https://github.com/advisories/GHSA-86w9-cpqp-85rv' };
      const report = {
        auditReportVersion: 2,
        vulnerabilities: { first: { via: [a] }, second: { via: [b] } },
      };
      const result = command(working, subject, [], {
        PATH: path.dirname(shim),
        REPORT: JSON.stringify(report),
      });
      assert.equal(result.status, 0, result.stderr);
      const place = path.join(dir, 'package/where.txt');
      assert.ok(fs.existsSync(place), 'the registry client ran in the package directory');
      assert.equal(fs.readFileSync(place, 'utf8'), path.dirname(place));
      assert.match(result.stdout, /0 moderate, 0 high, 0 critical/);
      assert.deepEqual(
        result.stdout.trim().split('\n').slice(-2),
        [b, a].map((x) => '- ' + x.name + ': ' + x.url),
      );
      const missing = command(working, subject, [], { PATH: working });
      assert.equal(missing.status, 1);
      assert.match(missing.stderr, /spawnSync npm ENOENT/);
    });
  },
};
exports.malformedOutput = {
  'preserves the registry client’s original non-JSON stdout when stderr is empty'(root) {
    fixture((dir) => {
      const script = write(
        dir,
        'package/tools/audit_dependencies.mjs',
        fs.readFileSync(path.join(root, 'tools/audit_dependencies.mjs')),
      );
      const message =
        'The registry returned an ordinary maintenance page. Retry after the published maintenance window.\n';
      const npm = write(
        dir,
        'bin/npm',
        '#!' +
          process.execPath +
          '\nprocess.stdout.write(' +
          JSON.stringify(message) +
          ');process.exitCode=1;',
      );
      fs.chmodSync(npm, 0o700);
      const trial = command(dir, script, [], { PATH: path.dirname(npm) });
      assert.equal(trial.status, 1);
      assert.ok(
        trial.stderr.startsWith(message),
        'the original registry message precedes the parse diagnostic',
      );
      assert.match(trial.stderr, /npm audit did not return JSON/);
    });
  },
};
