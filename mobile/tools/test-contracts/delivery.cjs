const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { validOperation } = require('./assert-valid.cjs');
const { fixture, command, write } = require('./fixture.cjs');

const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
function script(root, name) {
  return path.join(root, 'tools', name + '.mjs');
}
function fakeProgram(directory, name, text) {
  const target = write(directory, 'bin/' + name, '#!' + process.execPath + '\n' + text);
  fs.chmodSync(target, 0o700);
  return { PATH: path.dirname(target) + path.delimiter + process.env.PATH };
}

const bracesAdvisory = { name: 'braces', url: 'https://github.com/advisories/GHSA-vfj7-8cjw-p6xm' };
const forgeAdvisory = {
  name: 'node-forge',
  url: 'https://github.com/advisories/GHSA-86w9-cpqp-85rv',
};
const report = (vulnerabilities) => ({ auditReportVersion: 2, vulnerabilities });

exports.audit = {
  'resolves the current approved report root and rejects unreviewed or disconnected nodes'(root) {
    return fixture((directory) => {
      const subject = write(
        directory,
        'subject.mjs',
        fs.readFileSync(script(root, 'audit_dependencies')),
      );
      const entry = write(
        directory,
        'check.mjs',
        `
        import assert from 'node:assert/strict';
        import { validateAuditGraph, validateAuditResult } from './subject.mjs';
        const [a,b] = JSON.parse(process.env.ROOTS);
        const report = vulnerabilities => ({auditReportVersion: 2, vulnerabilities});
        const make = via => ({via});
        const realistic = report({ client: make(['transit']), transit: make(['client','pattern']), pattern: make([a]) });
        assert.deepEqual([...validateAuditResult(realistic,1)], [[a.url,a.name]]);
        assert.throws(() => validateAuditResult(report({ crypto: make([b]) }), 1), /Unreviewed npm advisory/);
        assert.deepEqual([...validateAuditResult(report({}),0)],[]);
        for(const broken of [null,[],{}, {error:'offline'}, {auditReportVersion:1,vulnerabilities:{}}, report([]), report({a:null}), report({a:{name:'other',via:[a]}}),report({a:make([])}), report({a:make([[]])}), report({a:make(['absent'])}), report({a:make(['b']),b:make(['a'])}), report({a:make([a,{...a,url:b.url}])}), report({a:make([a,{name:'any'}])})]) assert.throws(()=>validateAuditGraph(broken));
        assert.throws(()=>validateAuditResult(realistic,0), /still reported/);
        assert.throws(()=>validateAuditResult(report({}),1), /no reviewable/);
        assert.throws(()=>validateAuditResult(realistic,2), /operationally/);
      `,
      );
      const bin = fakeProgram(
        directory,
        'npm',
        "process.stderr.write('unexpected CLI entry');process.exitCode=2",
      );
      // Preserve the audited name in the actual module path.
      fs.renameSync(subject, path.join(directory, 'audit_dependencies.mjs'));
      fs.writeFileSync(
        entry,
        fs.readFileSync(entry, 'utf8').replace('./subject.mjs', './audit_dependencies.mjs'),
      );
      const result = command(directory, entry, [], {
        ...bin,
        ROOTS: JSON.stringify([bracesAdvisory, forgeAdvisory]),
      });
      assert.equal(result.status, 0, result.stderr);
    });
  },
  'reports audit exit, parsed counts and exact approved names from the offline npm child'(root) {
    fixture((directory) => {
      const subject = write(
        directory,
        'tools/audit_dependencies.mjs',
        fs.readFileSync(script(root, 'audit_dependencies')),
      );
      const bin = fakeProgram(
        directory,
        'npm',
        "require('node:fs').writeFileSync('invocation.json',JSON.stringify(process.argv.slice(2)));process.stdout.write(process.env.AUDIT_OUTPUT);process.stderr.write('registry fixture stderr');process.exitCode=Number(process.env.AUDIT_STATUS)",
      );
      function run(body, status) {
        const result = command(directory, subject, [], {
          ...bin,
          AUDIT_OUTPUT: typeof body === 'string' ? body : JSON.stringify(body),
          AUDIT_STATUS: String(status),
        });
        assert.ok(
          fs.existsSync(path.join(directory, 'invocation.json')),
          'the registry command actually ran from the package root',
        );
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'invocation.json'))), [
          'audit',
          '--json',
          '--audit-level=moderate',
        ]);
        return result;
      }
      const clean = run(report({}), 0);
      assert.equal(clean.status, 0, clean.stderr);
      assert.match(clean.stdout, /audit clean/);
      const body = {
        ...report({ parent: { via: ['braces'] }, braces: { via: [bracesAdvisory] } }),
        metadata: { vulnerabilities: { moderate: 2, high: 3, critical: 4 } },
      };
      const allowed = run(body, 1);
      assert.equal(allowed.status, 0, allowed.stderr);
      assert.match(
        allowed.stdout,
        /2 affected dependency nodes \(2 moderate, 3 high, 4 critical\)/,
      );
      assert.equal(allowed.stdout.trim().split('\n').at(-1), '- ' + bracesAdvisory.name + ': ' + bracesAdvisory.url);
      for (const [bad, status, message] of [
        [report({}), 2, 'operationally'],
        ['invalid', 1, 'did not return JSON'],
        [report({ unknown: { via: ['missing'] } }), 1, 'missing node'],
      ]) {
        const fail = run(bad, status);
        assert.equal(fail.status, 1);
        assert.ok(fail.stderr.includes(message));
        assert.match(fail.stderr, /registry fixture stderr/);
      }
    });
  },
};
exports.babel = {
  'evaluates version and origin reads while preserving keys and ordinary property access'(root) {
    const req = createRequire(path.join(root, 'package.json'));
    const babel = req('@babel/core'),
      config = req('./babel.config.cjs');
    const version = req('./package.json').version;
    const previous = process.env.MINDPATTERN_API_ORIGIN;
    const compile = (source) =>
      babel.transformSync(source, { configFile: false, babelrc: false, plugins: config.plugins })
        .code;
    try {
      process.env.MINDPATTERN_API_ORIGIN = 'https://consumer.fathom.health:8443';
      const code = compile(
        `const object = {__APP_VERSION__: 'key', __API_ORIGIN__: 'origin key'}; JSON.stringify([__APP_VERSION__,__API_ORIGIN__,object.__APP_VERSION__,object.__API_ORIGIN__,{value: __APP_VERSION__},object[__APP_VERSION__]])`,
      );
      assert.deepEqual(
        JSON.parse(
          validOperation(
            'both application constants are readable in the generated JavaScript',
            () => vm.runInNewContext(code),
          ),
        ),
        [
          version,
          process.env.MINDPATTERN_API_ORIGIN,
          'key',
          'origin key',
          { value: version },
          null,
        ],
      );
      delete process.env.MINDPATTERN_API_ORIGIN;
      assert.equal(vm.runInNewContext(compile('__API_ORIGIN__')), null);
      for (const origin of [
        'http://deploy.health',
        'https://user@deploy.health',
        'https://deploy.health/base',
        'https://deploy.health/?q=1',
        'https://deploy.health/#fragment',
        'https://dev.example',
        'https://a.invalid.net',
      ]) {
        process.env.MINDPATTERN_API_ORIGIN = origin;
        assert.throws(() => compile('__API_ORIGIN__'), /real HTTPS origin/);
      }
    } finally {
      if (previous === undefined) delete process.env.MINDPATTERN_API_ORIGIN;
      else process.env.MINDPATTERN_API_ORIGIN = previous;
    }
  },
};

exports.apply = {
  'patches exactly top-level and nested locked copies and rejects drift before publishing any writes'(
    root,
  ) {
    fixture((directory) => {
      const subject = write(
        directory,
        'tools/apply_dependency_patches.mjs',
        fs.readFileSync(script(root, 'apply_dependency_patches')),
      );
      const locations = ['node_modules/fixture', 'node_modules/client/node_modules/fixture'];
      const files = ['index.js', 'lib/helper.js'];
      for (const dest of locations) {
        write(directory, dest + '/package.json', JSON.stringify({ version: '1.0.0' }));
        for (const name of files) write(directory, dest + '/' + name, 'original ' + name);
      }
      const manifest = {
        packages: [
          {
            name: 'fixture',
            version: '1.0.0',
            files: files.map((name) => ({
              path: name,
              before: hash('original ' + name),
              after: hash('patched ' + name),
            })),
          },
        ],
      };
      for (const name of files)
        write(directory, 'tools/dependency-patches/fixture/' + name, 'patched ' + name);
      write(directory, 'tools/dependency-patches/manifest.json', JSON.stringify(manifest));
      write(
        directory,
        'package-lock.json',
        JSON.stringify({ packages: Object.fromEntries(locations.map((dir) => [dir, {}])) }),
      );
      const last = locations[1] + '/' + files[1];
      write(directory, last, 'unreviewed');
      const rejected = command(directory, subject);
      assert.equal(rejected.status, 1);
      assert.match(rejected.stderr, /Unexpected upstream source/);
      for (const dest of locations)
        for (const name of files)
          assert.equal(
            fs.readFileSync(path.join(directory, dest, name), 'utf8'),
            dest + '/' + name === last ? 'unreviewed' : 'original ' + name,
          );
      write(directory, last, 'original ' + files[1]);
      for (const expected of [4, 0]) {
        const applied = command(directory, subject);
        assert.equal(applied.status, 0, applied.stderr);
        assert.ok(applied.stdout.includes(expected + ' source files applied'));
        for (const dest of locations)
          for (const name of files)
            assert.equal(
              fs.readFileSync(path.join(directory, dest, name), 'utf8'),
              'patched ' + name,
            );
        assert.deepEqual(fs.readdirSync(directory).sort(), [
          'node_modules',
          'package-lock.json',
          'tools',
        ]);
      }
    });
  },
};

exports.verify = {
  'rejects an incompatible Android plugin or wrapper before reporting dependency verification success'(
    root,
  ) {
    fixture((directory) => {
      const subject = write(
        directory,
        'tools/verify_dependency_patches.mjs',
        fs.readFileSync(script(root, 'verify_dependency_patches')),
      );
      write(
        directory,
        'tools/apply_dependency_patches.mjs',
        fs.readFileSync(script(root, 'apply_dependency_patches')),
      );
      write(directory, 'tools/dependency-patches/manifest.json', '{"packages":[]}');
      write(directory, 'package-lock.json', '{"packages":{}}');
      fs.mkdirSync(path.join(directory, 'node_modules'));
      for (const name of [
        'braces',
        'node-forge',
        'expo-modules-autolinking',
        'expo-modules-core',
      ]) {
        fs.symlinkSync(
          path.join(root, 'node_modules', name),
          path.join(directory, 'node_modules', name),
          'dir',
        );
      }
      const build = 'android/build.gradle',
        wrapper = 'android/gradle/wrapper/gradle-wrapper.properties';
      for (const name of [build, wrapper])
        write(directory, name, fs.readFileSync(path.join(root, name)));
      const positive = command(directory, subject);
      assert.equal(positive.status, 0, positive.stderr);
      assert.match(positive.stdout, /Dependency regressions passed/);
      for (const [name, text] of [
        [build, 'kotlinVersion = "1.9.25"'],
        [wrapper, 'distributionUrl=gradle-8.9-bin.zip'],
      ]) {
        const original = fs.readFileSync(path.join(directory, name));
        write(directory, name, text);
        const negative = command(directory, subject);
        assert.equal(negative.status, 1);
        assert.match(negative.stderr, /AssertionError/);
        assert.ok(!negative.stdout.includes('Dependency regressions passed'));
        write(directory, name, original);
      }
    });
  },
};
