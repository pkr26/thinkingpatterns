const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, write, command } = require('./fixture.cjs');
const { bundleData } = require('./export.cjs');

exports.export = {
  'hides typed password bytes and restores the caller’s raw-mode setting on success, cancellation and EOF'(
    root,
  ) {
    fixture((dir) => {
      // Use real readline with a tiny terminal adapter so CI does not need a controlling TTY.
      const adapter = write(
        dir,
        'terminal.cjs',
        `
        const fs=require('node:fs');
        Object.defineProperty(process.stdin,'isTTY',{value:true});
        process.stdin.isRaw=process.env.PREVIOUS_RAW==='true';
        process.stdin.setRawMode=function(value){this.isRaw=value;fs.appendFileSync(process.env.RAW_MODES,JSON.stringify(value)+'\\n');return this;};
        process.on('exit',()=>fs.writeFileSync(process.env.FINAL_MODE,JSON.stringify(process.stdin.isRaw)));
      `,
      );
      const bundle = write(dir, 'bundle.json', JSON.stringify(bundleData('v1').data));
      const fake = 'local test password café',
        tool = path.join(root, 'tools/decrypt_export.mjs');
      for (const [name, previous, input, want] of [
        ['success', false, fake + '\n', 0],
        ['cancel', true, '\x03', 1],
        ['end', false, '', 1],
      ]) {
        const modes = write(dir, name + '-modes', ''),
          final = path.join(dir, name + '-final'),
          out = path.join(dir, name);
        const result = command(
          dir,
          tool,
          ['--bundle', bundle, '--out', out],
          {
            MINDPATTERN_PASSWORD: '',
            PREVIOUS_RAW: String(previous),
            RAW_MODES: modes,
            FINAL_MODE: final,
            NODE_OPTIONS: (process.env.NODE_OPTIONS || '') + ' --require=' + adapter,
          },
          input,
        );
        assert.equal(result.status, want, result.stderr);
        assert.ok(result.stderr.startsWith('Password (hidden): '));
        assert.equal(
          (result.stdout + result.stderr).includes(fake),
          false,
          'the synthetic typed password is not echoed',
        );
        assert.equal(
          JSON.parse(fs.readFileSync(final)),
          previous,
          'restore the incoming raw terminal mode',
        );
        if (name === 'success') assert.ok(fs.existsSync(out + '.json'));
        else {
          assert.ok(
            result.stderr.includes(
              name === 'cancel' ? 'password input cancelled' : 'password input ended',
            ),
          );
          assert.equal(fs.existsSync(out + '.json'), false);
        }
      }
    });
  },
};
