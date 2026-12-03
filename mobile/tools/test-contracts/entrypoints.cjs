const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, write, command } = require('./fixture.cjs');
const { projectFixture } = require('./native-release.cjs');
exports.entrypoints = {
  'runs the audit when the Node CLI receives a symlink to the script'(root) {
    fixture((dir) => {
      const script = write(
        dir,
        'tools/audit_dependencies.mjs',
        fs.readFileSync(path.join(root, 'tools/audit_dependencies.mjs')),
      );
      const link = path.join(dir, 'audit-link.mjs');
      fs.symlinkSync(script, link);
      const shim = write(
        dir,
        'bin/npm',
        '#!' +
          process.execPath +
          "\nrequire('node:fs').writeFileSync(process.env.AUDIT_CWD, process.cwd()); process.stdout.write(JSON.stringify({auditReportVersion:2,vulnerabilities:{}}));",
      );
      fs.chmodSync(shim, 0o700);
      const cwdRecord = path.join(dir, 'package-cwd.txt');
      for (const preserve of [false, true]) {
        const result = command(dir, link, [], {
          PATH: path.dirname(shim) + path.delimiter + process.env.PATH,
          AUDIT_CWD: cwdRecord,
          NODE_OPTIONS: [
            process.env.NODE_OPTIONS || '',
            ...(preserve ? ['--preserve-symlinks-main'] : []),
          ].join(' '),
        });
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /npm dependency audit clean/);
        assert.equal(fs.readFileSync(cwdRecord, 'utf8'), dir);
        fs.unlinkSync(cwdRecord);
      }
    });
  },
  'rejects unusable or partial Keychain autolinking despite a matching package name in CLI output'(
    root,
  ) {
    projectFixture(root, (_dir, invoke) => {
      const ios = { podspecPath: '/sample/RNKeychain.podspec' };
      const android = {
        sourceDir: '/sample/android',
        packageInstance: 'new KeychainPackage()',
        packageImportPath: 'import sample.KeychainPackage;',
      };
      for (const entry of [
        null,
        { platforms: { ios, android: null } },
        { platforms: { ios: null, android } },
        { platforms: { ios: {}, android } },
        { platforms: { ios, android: {} } },
        { platforms: { ios: { podspecPath: 42 }, android } },
        { platforms: { ios, android: { sourceDir: ' ' } } },
      ]) {
        const result = invoke({
          LINKED: JSON.stringify({
            description: 'react-native-keychain',
            dependencies: { 'react-native-keychain': entry },
          }),
        });
        assert.equal(result.result.status, 1, result.result.stdout);
        assert.deepEqual(result.failed, ['react-native-keychain autolinking']);
      }
      const wrong = invoke({ LINKED: 'react-native-keychain unavailable' });
      assert.equal(wrong.result.status, 1);
      assert.deepEqual(wrong.failed, ['react-native-keychain autolinking']);
    });
  },

  'requires HealthKit usage keys in the app plist even if a neighboring test target declares them'(
    root,
  ) {
    projectFixture(root, (dir, invoke) => {
      const main = path.join(dir, 'ios/MindPattern/Info.plist');
      const original = fs.readFileSync(main, 'utf8');
      const other = path.join(dir, 'ios/FixtureTests/Info.plist');
      fs.mkdirSync(path.dirname(other), { recursive: true });
      fs.writeFileSync(other, original);
      for (const key of ['NSHealthShareUsageDescription', 'NSHealthUpdateUsageDescription']) {
        fs.writeFileSync(main, original.replace(key, 'UnusedFixtureDescription'));
        const trial = invoke();
        assert.equal(trial.result.status, 1);
        assert.deepEqual(trial.failed, ['iOS Health usage strings']);
      }
    });
  },
};
