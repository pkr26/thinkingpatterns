const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { projectFixture } = require('./native-release.cjs');
exports.privacy = {
  'validates the linked, nontracking and functionality declaration within each individual collected data category'(
    root,
  ) {
    projectFixture(root, (dir, invoke) => {
      const name = 'ios/MindPattern/PrivacyInfo.xcprivacy',
        file = path.join(dir, name),
        source = fs.readFileSync(file, 'utf8');
      const types = [
        'UserID',
        'Health',
        'OtherUserContent',
        'AudioData',
        'ProductInteraction',
        'OtherDataTypes',
      ];
      for (const type of types) {
        const marker = 'NSPrivacyCollectedDataType' + type,
          at = source.indexOf('<string>' + marker + '</string>');
        assert.ok(at >= 0);
        const begin = source.lastIndexOf('<dict>', at),
          end = source.indexOf('</dict>', at);
        const dict = source.slice(begin, end);
        for (const [key, expr, replacement] of [
          ['linked', /(<key>NSPrivacyCollectedDataTypeLinked<\/key>\s*)<true\/>/, '$1<false/>'],
          ['tracking', /(<key>NSPrivacyCollectedDataTypeTracking<\/key>\s*)<false\/>/, '$1<true/>'],
          [
            'purpose',
            /NSPrivacyCollectedDataTypePurposeAppFunctionality/,
            'NSPrivacyCollectedDataTypePurposeAnalytics',
          ],
        ]) {
          const changed = dict.replace(expr, replacement);
          assert.notEqual(changed, dict, key);
          fs.writeFileSync(file, source.slice(0, begin) + changed + source.slice(end));
          const result = invoke();
          assert.equal(result.result.status, 1, marker + ' ' + key);
          assert.deepEqual(result.failed, ['iOS collected-data privacy declarations']);
          assert.match(
            result.result.stderr,
            new RegExp('incorrectly scoped: ' + marker + '(?:\\n|$)'),
          );
        }
      }
    });
  },
};
exports.engine = {
  'admits only a static native backend without a Node fallback, and checks each launcher against the actual JS registration'(
    root,
  ) {
    projectFixture(root, (dir, invoke) => {
      const file = path.join(dir, 'src/crypto/engine.native.ts'),
        native = fs.readFileSync(file);
      for (const text of [
        "import QuickCrypto from 'react-native-quick-crypto';\nrequire('compat');",
        "import QuickCrypto from 'react-native-quick-crypto';\nimport * as crypto from 'node:crypto';",
        "const engine = import('react-native-quick-crypto');",
      ]) {
        fs.writeFileSync(file, text);
        const result = invoke();
        assert.equal(result.result.status, 1);
        assert.deepEqual(result.failed, ['Metro static native crypto resolution']);
      }
      fs.writeFileSync(file, native);
      for (const [name, original, altered] of [
        ['index.js', /registerComponent\(["']MindPattern["']/, 'registerComponent("OtherRoot"'],
        [
          'ios/MindPattern/AppDelegate.swift',
          /withModuleName:\s*"MindPattern"/,
          'withModuleName: "OtherRoot"',
        ],
        [
          'android/app/src/main/java/com/mindpattern/MainActivity.kt',
          /getMainComponentName\(\): String = "MindPattern"/,
          'getMainComponentName(): String = "OtherRoot"',
        ],
      ]) {
        const loc = path.join(dir, name),
          before = fs.readFileSync(loc, 'utf8'),
          after = before.replace(original, altered);
        assert.notEqual(before, after);
        fs.writeFileSync(loc, after);
        try {
          const result = invoke();
          assert.equal(result.result.status, 1);
          assert.deepEqual(result.failed, ['native/JS launcher registration']);
        } finally {
          fs.writeFileSync(loc, before);
        }
      }
    });
  },
};
