const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { projectFixture } = require('./native-release.cjs');

function missingFile(dir, name, run) {
  const subject = path.join(dir, name),
    saved = subject + '.saved-release-input';
  fs.renameSync(subject, saved);
  try {
    run();
  } finally {
    fs.renameSync(saved, subject);
  }
}
exports.prerequisites = {
  'identifies the specific unavailable project resource for each supported deployment check'(root) {
    projectFixture(root, (dir, invoke) => {
      for (const [file, gate] of [
        ['android/app/src/main/AndroidManifest.xml', 'Android allowBackup'],
        ['ios/MindPattern/MindPattern.entitlements', 'iOS HealthKit entitlement'],
        [
          'ios/MindPattern/HealthBridge/RCTAppleHealthKit+MindPatternStateOfMind.m',
          'iOS State-of-Mind bridge',
        ],
        ['ios/MindPattern/AppDelegate.swift', 'iOS snapshot shield'],
        [
          'android/app/src/main/res/xml/network_security_config.xml',
          'Android network security config',
        ],
      ]) {
        missingFile(dir, file, () => {
          const trial = invoke();
          assert.equal(trial.result.status, 1);
          assert.ok(trial.failed.includes(gate));
          const line = trial.result.stderr
            .split('\n')
            .find((line) => line.startsWith('Native release preflight: FAIL ' + gate + ' —'));
          assert.ok(line.includes(path.basename(file)), 'identify the missing input for ' + gate);
        });
      }
      missingFile(dir, 'ios', () =>
        missingFile(dir, 'android', () => {
          const trial = invoke();
          assert.equal(trial.result.status, 1);
          assert.match(trial.result.stderr, /missing ios and android projects\./);
          for (const [platform, gate] of [
            ['ios', 'iOS HealthKit entitlement'],
            ['ios', 'iOS State-of-Mind bridge'],
            ['ios', 'iOS snapshot shield'],
            ['android', 'Android allowBackup'],
            ['android', 'Android FLAG_SECURE/adjustResize'],
            ['android', 'Android release signing'],
            ['android', 'Android network security config'],
          ]) {
            const lines = trial.result.stderr.split('\n');
            assert.ok(
              lines.some(
                (l) =>
                  l.startsWith('Native release preflight: FAIL ' + gate + ' —') &&
                  l.includes(platform + '/ is missing'),
              ),
              'unavailable ' + platform + ' project must be identified for ' + gate,
            );
          }
        }),
      );
    });
  },
  'requires every declared app icon to be present and the release catalog to be nonempty'(root) {
    projectFixture(root, (dir, invoke) => {
      const file = path.join(
        dir,
        'ios/MindPattern/Images.xcassets/AppIcon.appiconset/Contents.json',
      );
      const ok = JSON.parse(fs.readFileSync(file, 'utf8')).images.find((image) => image.filename);
      for (const images of [[], [ok, { filename: 'absent.png' }]]) {
        fs.writeFileSync(file, JSON.stringify({ images }));
        const result = invoke();
        assert.equal(result.result.status, 1);
        assert.deepEqual(result.failed, ['iOS populated app icons']);
      }
    });
  },
};
exports.inputs = {
  'fails the named dependent check when the signing project, Android input, or package manifest cannot be read'(
    root,
  ) {
    projectFixture(root, (dir, invoke) => {
      fs.writeFileSync(path.join(dir, 'tools/package.json'), '{"type":"module"}');
      for (const [file, expected] of [
        [
          'ios/MindPattern.xcodeproj/project.pbxproj',
          ['iOS HealthKit entitlement', 'iOS State-of-Mind bridge'],
        ],
        ['android/app/src/main/java/com/mindpattern/MainActivity.kt', ['Android FLAG_SECURE']],
        [
          'android/app/src/main/AndroidManifest.xml',
          ['Android adjustResize', 'Android network security config'],
        ],
        ['android/app/proguard-rules.pro', ['Android R8 minification']],
        ['package.json', ['react-native-keychain is a direct dependency']],
      ]) {
        missingFile(dir, file, () => {
          const result = invoke();
          assert.equal(result.result.status, 1);
          for (const gate of expected)
            assert.ok(result.failed.includes(gate), 'the missing ' + file + ' prevents ' + gate);
        });
      }
    });
  },
};
