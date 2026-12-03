const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { projectFixture } = require('./native-release.cjs');

const purposes = [
  ['NSHealthShareUsageDescription', 'iOS Health usage strings'],
  ['NSHealthUpdateUsageDescription', 'iOS Health usage strings'],
  ['NSFaceIDUsageDescription', 'Face ID usage declaration'],
];

exports.appPurpose = {
  'rejects purpose keys appearing only in comments or in a nested app dictionary'(root) {
    projectFixture(root, (dir, invoke) => {
      const plist = createRequire(path.join(dir, 'package.json'))('plist');
      const file = path.join(dir, 'ios/MindPattern/Info.plist');
      const original = plist.parse(fs.readFileSync(file, 'utf8'));

      for (const [key, gate] of purposes) {
        const document = { ...original };
        delete document[key];
        const comment = '<!-- Example: <key>' + key + '</key> -->';
        const withComment = plist.build(document).replace('</plist>', comment + '</plist>');
        for (const [kind, xml] of [
          ['comment', withComment],
          ['nested declaration', plist.build({ ...document, Examples: { [key]: original[key] } })],
        ]) {
          fs.writeFileSync(file, xml);
          const trial = invoke();
          assert.equal(trial.result.status, 1, key + ' ' + kind + ' must fail release preflight');
          assert.ok(trial.failed.includes(gate), key + ' ' + kind);
        }
      }
    });
  },
  'requires a nonblank text purpose for HealthKit and Face ID'(root) {
    projectFixture(root, (dir, invoke) => {
      const plist = createRequire(path.join(dir, 'package.json'))('plist');
      const file = path.join(dir, 'ios/MindPattern/Info.plist');
      const original = plist.parse(fs.readFileSync(file, 'utf8'));
      for (const [key, gate] of purposes) {
        for (const value of [true, '', '  \n\t']) {
          fs.writeFileSync(file, plist.build({ ...original, [key]: value }));
          const trial = invoke();
          assert.equal(trial.result.status, 1, key + ' requires an informative string');
          assert.ok(trial.failed.includes(gate), key);
        }
      }
      const declared = { ...original, NSHealthShareUsageDescription: '  Allow sharing your check-in. ',
        NSHealthUpdateUsageDescription: 'Save your selected check-in.', NSFaceIDUsageDescription: ' Unlock your journal. ' };
      fs.writeFileSync(file, plist.build(declared));
      const valid = invoke();
      assert.equal(valid.result.status, 0, valid.result.stderr);
      for (const [, gate] of purposes) assert.ok(valid.passed.includes(gate), gate);
    });
  },
};
