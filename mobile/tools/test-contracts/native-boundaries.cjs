const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { projectFixture } = require('./native-release.cjs');

const project = 'ios/MindPattern.xcodeproj/project.pbxproj';
const health = 'ios/MindPattern/HealthBridge/RCTAppleHealthKit+MindPatternStateOfMind.m';
const android = 'android/app/build.gradle';
const network = 'android/app/src/main/res/xml/network_security_config.xml';
const activity = 'android/app/src/main/java/com/mindpattern/MainActivity.kt';
const plist = 'ios/MindPattern/Info.plist';
const ios = 'ios/MindPattern/AppDelegate.swift';
const security = 'android/app/src/main/AndroidManifest.xml';
const bridgeGate = 'iOS State-of-Mind bridge';

function oneInputAtATime(root, changes) {
  projectFixture(root, (dir, invoke) => {
    for (const [file, original, replacement, required] of changes) {
      const location = path.join(dir, file);
      const text = fs.readFileSync(location, 'utf8');
      const changed =
        typeof original === 'string'
          ? text.replaceAll(original, replacement)
          : text.replace(original, replacement);
      assert.notEqual(changed, text, 'release fixture includes ' + original + ' in ' + file);
      fs.writeFileSync(location, changed);
      try {
        const result = invoke();
        assert.equal(result.result.status, 1, required.join(', ') + ' after changing ' + original);
        for (const gate of required)
          assert.ok(result.failed.includes(gate), gate + ' must fail after changing ' + file);
      } finally {
        fs.writeFileSync(location, text);
      }
    }
  });
}
const tokenCases = (file, tokens, gate) =>
  tokens.map((token) => [file, token, 'unconfigured', [gate]]);
exports.healthSetup = {
  'distinguishes each missing usage string, native privacy flag and declared entitlement'(root) {
    oneInputAtATime(root, [
      ...tokenCases(
        plist,
        ['NSHealthShareUsageDescription', 'NSHealthUpdateUsageDescription'],
        'iOS Health usage strings',
      ),
      ...tokenCases(security, ['android:allowBackup="false"'], 'Android allowBackup'),
      ...tokenCases(activity, ['FLAG_SECURE'], 'Android FLAG_SECURE'),
      ...tokenCases(
        security,
        ['android:windowSoftInputMode="adjustResize"'],
        'Android adjustResize',
      ),
      ...tokenCases(
        'ios/MindPattern/MindPattern.entitlements',
        ['com.apple.developer.healthkit'],
        'iOS HealthKit entitlement',
      ),
      ...tokenCases(
        project,
        [/CODE_SIGN_ENTITLEMENTS = MindPattern\/MindPattern\.entitlements;/],
        'iOS HealthKit entitlement',
      ),
    ]);
  },
};
exports.healthBridge = {
  'requires the full bridge contract and its membership in the application Sources build phase'(
    root,
  ) {
    oneInputAtATime(root, [
      ...tokenCases(
        health,
        [
          'RCT_EXPORT_METHOD(requestAuthorization',
          'RCT_EXPORT_METHOD(getAuthorizationStatus',
          'RCT_EXPORT_METHOD(saveStateOfMind',
          /RCTPromiseResolveBlock/g,
          /@available\(iOS 18\.0, \*\)/g,
          'stateOfMindWithDate:date',
          'HKStateOfMindKindDailyMood',
          /\[HKObjectType stateOfMindType\]/g,
          'saveObject:stateOfMind',
          /readTypes:nil/g,
        ],
        bridgeGate,
      ),
      [
        project,
        /(isa\s*=\s*PBXSourcesBuildPhase;[^{}]*?\bfiles\s*=\s*)\([^)]*\);/g,
        '$1();',
        [bridgeGate],
      ],
    ]);
  },
};
exports.androidRelease = {
  'distinguishes release signing, shrinker and network prerequisites when each one alone is missing'(
    root,
  ) {
    oneInputAtATime(root, [
      ...tokenCases(
        android,
        [
          /keystore\.properties/g,
          /taskGraph\.whenReady/g,
          /GradleException/g,
          'signingConfig signingConfigs.release',
        ],
        'Android release signing',
      ),
      ...tokenCases(
        android,
        ['def enableProguardInReleaseBuilds = true', 'minifyEnabled enableProguardInReleaseBuilds'],
        'Android R8 minification',
      ),
      ...tokenCases(
        'android/app/proguard-rules.pro',
        [
          '-dontobfuscate',
          'androidx.work.impl.WorkDatabase_Impl',
          'app.notifee.core.database.NotifeeCoreDatabase_Impl',
          'public <init>();',
        ],
        'Android R8 minification',
      ),
      ...tokenCases(
        security,
        ['android:networkSecurityConfig='],
        'Android network security config',
      ),
      ...tokenCases(
        network,
        [
          '<base-config cleartextTrafficPermitted="false">',
          '<certificates src="system" />',
          '<debug-overrides>',
          '>localhost</domain>',
          '>127.0.0.1</domain>',
          '>::1</domain>',
        ],
        'Android network security config',
      ),
    ]);
  },
};
exports.packageSurfaces = {
  'detects missing snapshot, launcher, crypto, icon, target and privacy declaration inputs independently'(
    root,
  ) {
    oneInputAtATime(root, [
      ...tokenCases(
        ios,
        [
          /willResignActiveNotification/g,
          /didBecomeActiveNotification/g,
          /addObserver/g,
          /removeObserver/g,
          /snapshotShield/g,
        ],
        'iOS snapshot shield',
      ),
      ...tokenCases('index.js', ['registerComponent'], 'native/JS launcher registration'),
      ...tokenCases(
        'src/crypto/engine.native.ts',
        ['react-native-quick-crypto'],
        'Metro static native crypto resolution',
      ),
      ...tokenCases(plist, ['NSFaceIDUsageDescription'], 'Face ID usage declaration'),
      [
        project,
        /(isa\s*=\s*PBXResourcesBuildPhase;[^{}]*?\bfiles\s*=\s*)\([^)]*\);/g,
        '$1();',
        ['iOS bundled privacy manifest'],
      ],
      ...tokenCases(
        'ios/MindPattern/PrivacyInfo.xcprivacy',
        [
          'NSPrivacyCollectedDataTypeUserID',
          'NSPrivacyCollectedDataTypeHealth',
          'NSPrivacyCollectedDataTypeOtherUserContent',
          'NSPrivacyCollectedDataTypeAudioData',
          'NSPrivacyCollectedDataTypeProductInteraction',
          'NSPrivacyCollectedDataTypeOtherDataTypes',
          'NSPrivacyCollectedDataTypePurposeAppFunctionality',
        ],
        'iOS collected-data privacy declarations',
      ),
    ]);
  },
};
exports.pins = {
  'checks tool versions, independent dependency locks and all native sample prerequisites'(root) {
    oneInputAtATime(root, [
      ...tokenCases(
        'android/gradle/wrapper/gradle-wrapper.properties',
        ['gradle-9.4.1-bin.zip', 'distributionSha256Sum='],
        'Gradle wrapper checksum pin',
      ),
      ...tokenCases(
        'android/app/gradle.lockfile',
        ['This file is expected to be part of source control'],
        'Android dependency locks and strict checksum verification',
      ),
      ...tokenCases(
        'android/settings-gradle.lockfile',
        ['This file is expected to be part of source control'],
        'Android dependency locks and strict checksum verification',
      ),
      ...tokenCases(
        'android/gradle/verification-metadata.xml',
        [/<sha256 value=/g, '<verify-metadata>true</verify-metadata>'],
        'Android dependency locks and strict checksum verification',
      ),
      ...tokenCases(
        'android/gradle.properties',
        ['org.gradle.dependency.verification=strict'],
        'Android dependency locks and strict checksum verification',
      ),
      ...tokenCases('ios/Gemfile.lock', ['BUNDLED WITH'], 'iOS Ruby and CocoaPods lockfiles'),
      ...tokenCases(
        'ios/Podfile.lock',
        ['COCOAPODS: 1.15.2', 'PODFILE CHECKSUM:'],
        'iOS Ruby and CocoaPods lockfiles',
      ),
      ...tokenCases(
        health,
        ['#import "RCTAppleHealthKit.h"', /associations:nil\s+metadata:nil/g, '!isfinite(valence)'],
        'HealthKit category header/factory/finite valence contract',
      ),
    ]);
  },
};
exports.origin = {
  'rejects each independently disallowed release origin while accepting a real HTTPS deployment'(
    root,
  ) {
    projectFixture(root, (_dir, invoke) => {
      for (const origin of [
        'http://api.fathom.health',
        'https://user@api.fathom.health',
        'https://:password@api.fathom.health',
        'https://api.fathom.health/path',
        'https://api.fathom.health/?q=1',
        'https://api.fathom.health/#fragment',
        'https://api.invalid',
        'https://api.example.net',
        'https://api.test',
        'https://127.0.0.1',
        'https://[::1]',
        '',
      ]) {
        const result = invoke({ MINDPATTERN_API_ORIGIN: origin });
        assert.equal(result.result.status, 1);
        assert.deepEqual(result.failed, ['configured production API origin'], origin);
      }
      const actual = invoke({ MINDPATTERN_API_ORIGIN: 'https://operator.fathom.health' });
      assert.equal(actual.result.status, 0);
    });
  },
};
