const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, command, write } = require('./fixture.cjs');

const bridge = 'ios/MindPattern/HealthBridge/RCTAppleHealthKit+MindPatternStateOfMind.m';
const plist = 'ios/MindPattern/Info.plist';
const project = 'ios/MindPattern.xcodeproj/project.pbxproj';
const icons = 'ios/MindPattern/Images.xcassets/AppIcon.appiconset';
const main = 'android/app/src/main/java/com/mindpattern/MainActivity.kt';
const manifest = 'android/app/src/main/AndroidManifest.xml';
const gateNames = [
  'native projects exist',
  'react-native-keychain is a direct dependency',
  'react-native-keychain autolinking',
  'iOS Health usage strings',
  'Android allowBackup',
  'Android FLAG_SECURE',
  'Android adjustResize',
  'iOS HealthKit entitlement',
  'iOS State-of-Mind bridge',
  'Android release signing',
  'Android R8 minification',
  'Android network security config',
  'iOS snapshot shield',
  'git keystore hygiene',
  'native/JS launcher registration',
  'Metro static native crypto resolution',
  'Face ID usage declaration',
  'iOS bundled privacy manifest',
  'iOS collected-data privacy declarations',
  'iOS populated app icons',
  'iOS product bundle identity',
  'Gradle wrapper checksum pin',
  'Android dependency locks and strict checksum verification',
  'iOS Ruby and CocoaPods lockfiles',
  'HealthKit category header/factory/finite valence contract',
  'configured production API origin',
];
const sourceFiles = [
  'index.js',
  'package.json',
  'src/crypto/engine.native.ts',
  'ios/Gemfile.lock',
  'ios/Podfile.lock',
  bridge,
  plist,
  project,
  'ios/MindPattern/PrivacyInfo.xcprivacy',
  'ios/MindPattern/MindPattern.entitlements',
  'ios/MindPattern/AppDelegate.swift',
  'android/app/build.gradle',
  'android/app/proguard-rules.pro',
  main,
  manifest,
  'android/app/src/main/res/xml/network_security_config.xml',
  'android/app/src/main/res/xml/data_extraction_rules.xml',
  'android/gradle/wrapper/gradle-wrapper.properties',
  'android/app/gradle.lockfile',
  'android/settings-gradle.lockfile',
  'android/gradle/verification-metadata.xml',
  'android/gradle.properties',
];

function projectFixture(root, run) {
  fixture((dir) => {
    for (const file of sourceFiles) write(dir, file, fs.readFileSync(path.join(root, file)));
    fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
    for (const name of ['plist', 'xcode']) {
      fs.symlinkSync(path.join(root, 'node_modules', name), path.join(dir, 'node_modules', name), 'dir');
    }
    const iconFiles = JSON.parse(fs.readFileSync(path.join(root, icons, 'Contents.json'))).images;
    write(dir, icons + '/Contents.json', JSON.stringify({ images: iconFiles }));
    for (const icon of iconFiles)
      if (icon.filename) write(dir, icons + '/' + icon.filename, Buffer.from([137, 80, 78, 71]));
    write(dir, 'src/views/nested/example.tsx', "import {mirror} from '../../healthkit';");
    write(dir, 'tools/xcodeBuildPhases.mjs', fs.readFileSync(path.join(root, 'tools/xcodeBuildPhases.mjs')));
    const subject = write(
      dir,
      'tools/verify_native_release.mjs',
      fs.readFileSync(path.join(root, 'tools/verify_native_release.mjs')),
    );
    // These fixtures represent release inputs obtainable without native toolchains or registry access.
    write(dir, 'bin/package.json', JSON.stringify({ type: 'commonjs' }));
    const shim = (name, body) => {
      const file = write(dir, 'bin/' + name, '#!' + process.execPath + '\n' + body);
      fs.chmodSync(file, 0o700);
    };
    write(dir, 'node_modules/react-native/package.json', JSON.stringify({ name: 'react-native', type: 'commonjs' }));
    write(
      dir,
      'node_modules/react-native/cli.js',
      "require('node:assert/strict').deepEqual(process.argv.slice(2),['config']);console.log(process.env.LINKED || '{}')",
    );
    shim(
      'git',
      "require('node:assert/strict').deepEqual(process.argv.slice(2),['ls-files','-z']);process.stdout.write((process.env.TRACKED || '').split('\\n').join('\\0') + '\\0')",
    );
    const env = {
      PATH: path.join(dir, 'bin') + path.delimiter + process.env.PATH,
      LINKED: JSON.stringify({
        dependencies: {
          'react-native-keychain': {
            platforms: {
              ios: { podspecPath: '/fixture/RNKeychain.podspec' },
              android: {
                sourceDir: '/fixture/android',
                packageImportPath: 'import com.oblador.keychain.KeychainPackage;',
                packageInstance: 'new KeychainPackage()',
              },
            },
          },
        },
      }),
      TRACKED: 'android/app/debug.keystore\nandroid/keystore.properties.example',
      MINDPATTERN_API_ORIGIN: 'https://production.fathom.health',
    };
    function invoke(overrides = {}, args = ['--release']) {
      const result = command(dir, subject, args, { ...env, ...overrides });
      const names = (text, kind) =>
        text
          .split('\n')
          .filter((line) => line.startsWith('Native release preflight: ' + kind + ' '))
          .map((line) =>
            line.split(' — ')[0].slice(('Native release preflight: ' + kind + ' ').length),
          );
      return { result, passed: names(result.stdout, 'PASS'), failed: names(result.stderr, 'FAIL') };
    }
    run(dir, invoke);
  });
}

exports.native = {
  'checks every release prerequisite and omits only the deployed origin for development builds'(
    root,
  ) {
    projectFixture(root, (_dir, invoke) => {
      const production = invoke();
      assert.equal(production.result.status, 0, production.result.stderr);
      assert.deepEqual(production.passed, gateNames);
      assert.deepEqual(production.failed, []);
      const development = invoke({ MINDPATTERN_API_ORIGIN: 'inapplicable' }, []);
      assert.equal(development.result.status, 0, development.result.stderr);
      assert.deepEqual(development.passed, gateNames.slice(0, -1));
    });
  },
  'identifies each independently disabled release prerequisite in a checkout with both projects present'(
    root,
  ) {
    projectFixture(root, (dir, invoke) => {
      for (const name of sourceFiles) write(dir, name, '');
      write(dir, 'package.json', '{"dependencies":{}}');
      write(dir, icons + '/Contents.json', '{"images":[{"filename":"missing.png"}]}');
      write(dir, project, 'PRODUCT_BUNDLE_IDENTIFIER = org.reactjs.native.example');
      const result = invoke({
        LINKED: '{"dependencies":{}}',
        TRACKED: 'android/app/release-signing.JKS',
        MINDPATTERN_API_ORIGIN: 'https://localhost',
      });
      assert.equal(result.result.status, 1);
      assert.deepEqual(result.passed, ['native projects exist']);
      assert.ok(result.failed.includes('iOS Xcode project'));
      assert.deepEqual(result.failed.filter(name => name !== 'iOS Xcode project'), gateNames.slice(1));
      assert.match(result.result.stderr, /26 of 27 checks/);
    });
  },
  'unverifiable missing projects fail and a checkout without a HealthKit import waives only the usage strings'(
    root,
  ) {
    projectFixture(root, (dir, invoke) => {
      fs.rmSync(path.join(dir, 'ios'), { recursive: true });
      fs.rmSync(path.join(dir, 'android'), { recursive: true });
      const missing = invoke();
      assert.equal(missing.result.status, 1);
      for (const name of [
        'native projects exist',
        'iOS Health usage strings',
        'react-native-keychain autolinking',
        'Android network security config',
        'iOS snapshot shield',
        'extended native launch/resource contracts',
      ])
        assert.ok(missing.failed.includes(name), name);
      fs.unlinkSync(path.join(dir, 'src/views/nested/example.tsx'));
      const noHealth = invoke();
      assert.ok(noHealth.passed.includes('iOS Health usage strings'));
      assert.ok(!noHealth.failed.includes('iOS Health usage strings'));
    });
  },
};

Object.defineProperty(exports, 'projectFixture', { value: projectFixture });
