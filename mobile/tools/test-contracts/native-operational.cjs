const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { projectFixture } = require('./native-release.cjs');

exports.flows = {
  'distinguishes missing directories, unusable dependency declarations and failed autolinking commands'(
    root,
  ) {
    projectFixture(root, (dir, invoke) => {
      const pkg = path.join(dir, 'package.json'),
        original = fs.readFileSync(pkg);
      fs.writeFileSync(path.join(dir, 'tools/package.json'), JSON.stringify({ type: 'module' }));
      for (const contents of [
        '{}',
        '{"dependencies":{}}',
        '{"dependencies":{"react-native-keychain":true}}',
      ]) {
        fs.writeFileSync(pkg, contents);
        const trial = invoke();
        assert.equal(trial.result.status, 1);
        assert.deepEqual(trial.failed, ['react-native-keychain is a direct dependency']);
      }
      fs.writeFileSync(pkg, original);
      const command = path.join(dir, 'node_modules/react-native/cli.js'),
        active = fs.readFileSync(command);
      fs.writeFileSync(
        command,
        'console.log(process.env.LINKED);process.exitCode=1;',
      );
      const failed = invoke();
      assert.deepEqual(failed.failed, ['react-native-keychain autolinking']);
      assert.equal(failed.result.status, 1);
      fs.unlinkSync(command);
      assert.deepEqual(invoke().failed, ['react-native-keychain autolinking']);
      fs.writeFileSync(command, active);
      for (const name of ['ios', 'android']) {
        const actual = path.join(dir, name),
          saved = actual + '.test-fixture';
        fs.renameSync(actual, saved);
        try {
          const trial = invoke();
          assert.equal(trial.result.status, 1);
          assert.ok(trial.failed.includes('native projects exist'));
          assert.ok(trial.failed.includes('react-native-keychain autolinking'));
          assert.match(trial.result.stderr, new RegExp('missing ' + name + ' project\\.'));
        } finally {
          fs.renameSync(saved, actual);
        }
      }
    });
  },
};
exports.git = {
  'retains the debug exception and accurately reports each tracked release signing filename'(root) {
    projectFixture(root, (dir, invoke) => {
      const debug = 'android/app/debug.keystore',
        examples = ['android/keystore.properties.example', 'not-a-secret.txt', 'docs/readme.md'];
      const materials = [
        'release-signing.jks',
        'prod.P12',
        'other.pfx',
        'distribution/Autorización móvil.p12',
        'private.mobileprovision',
        'local.keystore',
        'android/keystore.properties',
      ];
      let result = invoke({ TRACKED: [debug, ...examples].join('\n') });
      assert.equal(result.result.status, 0, result.result.stderr);
      for (const file of materials) {
        result = invoke({ TRACKED: [debug, ...examples, file, file].join('\n') });
        assert.equal(result.result.status, 1);
        assert.deepEqual(result.failed, ['git keystore hygiene']);
        const error = result.result.stderr
          .split('\n')
          .find((line) => line.startsWith('Native release preflight: FAIL git keystore hygiene'));
        assert.ok(error.endsWith(': ' + file), error);
      }
      const git = path.join(dir, 'bin/git');
      fs.writeFileSync(
        git,
        '#!' + process.execPath + "\nconsole.log('README.md');process.exitCode=2;",
      );
      const unavailable = invoke();
      assert.equal(unavailable.result.status, 1);
      assert.deepEqual(unavailable.failed, ['git keystore hygiene']);
      assert.match(unavailable.result.stderr, /git ls-files` could not run/);
    });
  },
};
