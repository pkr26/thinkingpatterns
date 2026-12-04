const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { projectFixture } = require('./native-release.cjs');
const { write } = require('./fixture.cjs');

const healthGate = 'iOS Health usage strings';
const bridgeGate = 'iOS State-of-Mind bridge';
const plist = 'ios/MindPattern/Info.plist';
const project = 'ios/MindPattern.xcodeproj/project.pbxproj';
const bridge = 'ios/MindPattern/HealthBridge/RCTAppleHealthKit+MindPatternStateOfMind.m';
const delegate = 'ios/MindPattern/AppDelegate.swift';
const gradle = 'android/app/build.gradle';
const engine = 'src/crypto/engine.native.ts';
const main = 'android/app/src/main/java/com/mindpattern/MainActivity.kt';

function changed(dir, name, update) {
  const file = path.join(dir, name);
  const before = fs.readFileSync(file, 'utf8');
  const after = update(before);
  assert.notEqual(after, before, name);
  fs.writeFileSync(file, after);
}

function issue(trial, gate) {
  assert.equal(trial.result.status, 1);
  assert.ok(trial.failed.includes(gate), trial.result.stderr);
  return trial.result.stderr.split('\n').find(line => line.startsWith('Native release preflight: FAIL ' + gate + ' —'));
}

exports.healthSources = {
  'requires Health usage declarations when App.tsx or index.js directly imports the mirror'(root) {
    projectFixture(root, (dir, run) => {
      fs.unlinkSync(path.join(dir, 'src/views/nested/example.tsx'));
      changed(dir, plist, src => src.replace('NSHealthShareUsageDescription', 'UnusedUsageDescription'));
      for (const name of ['App.tsx', 'index.js']) {
        const file = path.join(dir, name);
        const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        write(dir, name, "import { writeMood } from   './src/healthkit';\n" + before);
        try { issue(run(), healthGate); } finally { if (before) write(dir, name, before); else fs.unlinkSync(file); }
      }
    });
  },
  'excludes developer markdown with TypeScript examples when deciding whether the app imports the mirror'(root) {
    projectFixture(root, (dir, run) => {
      fs.unlinkSync(path.join(dir, 'src/views/nested/example.tsx'));
      changed(dir, plist, src => src.replace('NSHealthShareUsageDescription', 'UnusedUsageDescription'));
      write(dir, 'src/views/screens.ts.md', "Example:\n```typescript\nimport { writeMood } from '../healthkit';\n```\n");
      const result = run();
      assert.equal(result.result.status, 0, result.result.stderr);
      assert.ok(result.passed.includes(healthGate));
    });
  },
  'identifies an absent iOS project separately from a missing usage string'(root) {
    projectFixture(root, (dir, run) => {
      fs.rmSync(path.join(dir, 'ios'), { recursive: true });
      assert.match(issue(run(), healthGate), /ios\/ is missing/);
    });
  },
};

exports.operatorDiagnostics = {
  'distinguishes a complete bridge missing from Sources from individual missing bridge exports'(root) {
    projectFixture(root, (dir, run) => {
      const target = path.join(dir, project);
      const original = fs.readFileSync(target);
      changed(dir, project, s => s.replace(
        'path = "MindPattern/HealthBridge/RCTAppleHealthKit+MindPatternStateOfMind.m"',
        'path = "MindPattern/HealthBridge/Unrelated.m"',
      ));
      const projectIssue = issue(run(), bridgeGate);
      assert.match(projectIssue, /bridge present/);
      assert.match(projectIssue, /NOT in the app target/);
      fs.writeFileSync(target, original);
      changed(dir, bridge, s => s.replace('RCT_EXPORT_METHOD(requestAuthorization', 'RCT_EXPORT_METHOD(unregisteredA')
        .replace('RCT_EXPORT_METHOD(getAuthorizationStatus', 'RCT_EXPORT_METHOD(unregisteredB'));
      const missing = issue(run(), bridgeGate);
      assert.match(missing, /\brequestAuthorization\b/);
      assert.match(missing, /\bgetAuthorizationStatus\b/);
    });
  },
  'identifies each missing app-switcher notification and each restricted tracked filename'(root) {
    projectFixture(root, (dir, run) => {
      changed(dir, delegate, s => s.replaceAll('willResignActiveNotification', 'someOtherNotification')
        .replaceAll('didBecomeActiveNotification', 'anotherNotification'));
      const trial = run({ TRACKED: 'distribution.jks\narchive.pfx' });
      const notifications = issue(trial, 'iOS snapshot shield');
      assert.match(notifications, /\bwillResignActiveNotification\b/);
      assert.match(notifications, /\bdidBecomeActiveNotification\b/);
      const files = issue(trial, 'git keystore hygiene');
      assert.match(files, /\bdistribution\.jks\b/);
      assert.match(files, /\barchive\.pfx\b/);
    });
  },
  'identifies both required Health usage strings in a release preparation diagnostic'(root) {
    projectFixture(root, (dir, run) => {
      changed(dir, plist, s => s.replaceAll('NSHealthShareUsageDescription','UnusedReadDescription').replaceAll('NSHealthUpdateUsageDescription','UnusedWriteDescription'));
      const failure = issue(run(), healthGate);
      assert.match(failure, /\bNSHealthShareUsageDescription\b/);
      assert.match(failure, /\bNSHealthUpdateUsageDescription\b/);
    });
  },
};

exports.projectSyntax = {
  'accepts ordinary Kotlin, Swift, ES import and Gradle formatting for the same linked product'(root) {
    projectFixture(root, (dir, run) => {
      changed(dir, main, s => s.replace('String = "MindPattern"', 'String =  "MindPattern"'));
      changed(dir, delegate, s => s.replace('withModuleName: "MindPattern"', 'withModuleName:  "MindPattern"'));
      changed(dir, engine, s => s.replace('import QuickCrypto from "react-native-quick-crypto";', 'import  QuickCrypto  from  "react-native-quick-crypto";\nconst requiredBackend = () => QuickCrypto;\nrequiredBackend();'));
      changed(dir, gradle, s => s.replace('buildTypes {', 'buildTypes{').replace(/(buildTypes\{[\s\S]*?)release \{/, '$1release{'));
      const trial = run();
      assert.equal(trial.result.status, 0, trial.result.stderr);
      for (const gate of ['native/JS launcher registration', 'Metro static native crypto resolution', 'Android release signing']) assert.ok(trial.passed.includes(gate), gate);
    });
  },
  'requires the release build type itself to select the private signing configuration'(root) {
    projectFixture(root, (dir, run) => {
      changed(dir, gradle, s => s.replace('signingConfig signingConfigs.release', '// Release has no explicit signing assignment') +
        '\nandroid.buildTypes.create("internalPreview") { signingConfig signingConfigs.release }\n');
      issue(run(), 'Android release signing');
    });
  },
};

exports.releasePolicy = {
  'accepts tracked signing documentation and applies the restricted extension policy in normally hidden directories'(root) {
    projectFixture(root, (_dir, run) => {
      const docs = run({ TRACKED: 'docs/key-storage.p12.md\nandroid/app/debug.keystore' });
      assert.equal(docs.result.status, 0, docs.result.stderr);
      const material = run({ TRACKED: '.examples/distribution.p12' });
      assert.match(issue(material, 'git keystore hygiene'), /\.examples\/distribution\.p12/);
    });
  },
  'confines the release cleartext exception to the three specifically declared loopback names'(root) {
    projectFixture(root, (dir, run) => {
      const name = 'android/app/src/main/res/xml/network_security_config.xml';
      changed(dir, name, s => s.replace('</domain-config>', '<domain includeSubdomains="false">127.0.0.2</domain>\n    </domain-config>'));
      issue(run(), 'Android network security config');
    });
  },
  'names every missing collected-data category independently in the privacy failure'(root) {
    projectFixture(root, (dir, run) => {
      changed(dir, 'ios/MindPattern/PrivacyInfo.xcprivacy', s => s.replace('NSPrivacyCollectedDataTypeHealth</string>', 'UnregisteredHealth</string>').replace('NSPrivacyCollectedDataTypeUserID</string>', 'UnregisteredId</string>'));
      const error = issue(run(), 'iOS collected-data privacy declarations');
      assert.match(error, /\bNSPrivacyCollectedDataTypeUserID\b/);
      assert.match(error, /\bNSPrivacyCollectedDataTypeHealth\b/);
    });
  },
};

exports.privacyDocument = {
  'accepts the same XML privacy property list with compact markup and reordered dictionary keys'(root) {
    const plist = require('node:module').createRequire(path.join(root, 'package.json'))('plist');
    projectFixture(root, (dir, run) => {
      const file = path.join(dir, 'ios/MindPattern/PrivacyInfo.xcprivacy');
      const before = plist.parse(fs.readFileSync(file, 'utf8'));
      for (const item of before.NSPrivacyCollectedDataTypes) {
        const purpose = item.NSPrivacyCollectedDataTypePurposes;
        delete item.NSPrivacyCollectedDataTypePurposes;
        item.NSPrivacyCollectedDataTypePurposes = purpose;
      }
      const compact = plist.build(before).replace(/>\s+</g, '><');
      assert.deepEqual(plist.parse(compact), before);
      fs.writeFileSync(file, compact);
      const verdict = run();
      assert.equal(verdict.result.status, 0, verdict.result.stderr);
      assert.ok(verdict.passed.includes('iOS collected-data privacy declarations'));
    });
  },
  'requires Boolean flags and a purposes array on each declared type, even when another entry is valid'(root) {
    const plist = require('node:module').createRequire(path.join(root, 'package.json'))('plist');
    projectFixture(root, (dir, run) => {
      const file = path.join(dir, 'ios/MindPattern/PrivacyInfo.xcprivacy');
      const original = fs.readFileSync(file, 'utf8');
      for (const transform of [
        entry => { entry.NSPrivacyCollectedDataTypeLinked = 'true'; },
        entry => { entry.NSPrivacyCollectedDataTypeTracking = true; },
        entry => { entry.NSPrivacyCollectedDataTypePurposes = 'NSPrivacyCollectedDataTypePurposeAppFunctionality'; },
        entry => { delete entry.NSPrivacyCollectedDataTypePurposes; },
        entry => { entry.NSPrivacyCollectedDataTypePurposes = ['NSPrivacyCollectedDataTypePurposeAnalytics']; },
        (entry, all) => { all.push({ ...entry, NSPrivacyCollectedDataTypeTracking: true }); },
      ]) {
        const parsed = plist.parse(original);
        const all = parsed.NSPrivacyCollectedDataTypes;
        const health = all.find(item => item.NSPrivacyCollectedDataType === 'NSPrivacyCollectedDataTypeHealth');
        transform(health, all);
        fs.writeFileSync(file, plist.build(parsed));
        const trial = run();
        assert.deepEqual(trial.failed, ['iOS collected-data privacy declarations']);
        assert.match(issue(trial, 'iOS collected-data privacy declarations'), /incorrectly scoped: NSPrivacyCollectedDataTypeHealth$/);
      }
    });
  },
};
