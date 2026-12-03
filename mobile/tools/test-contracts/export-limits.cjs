const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, write, command } = require('./fixture.cjs');

function envWithProbe(probe, extra) {
  return {
    ...extra,
    NODE_OPTIONS: (process.env.NODE_OPTIONS || '') + ' --require=' + probe,
    MINDPATTERN_PASSWORD: 'fixture',
  };
}
const base = {
  user_id: 'local',
  salt: Buffer.from('abcdefgh').toString('base64'),
  kdf_params: { algorithm: 'pbkdf2-sha256', version: 1, iterations: 100000 },
};
exports.export = {
  'rejects an oversized sparse file before any read and admits the exact size to the reader'(root) {
    fixture((dir) => {
      const input = write(dir, 'sparse.json', '');
      const probe = write(
        dir,
        'reader.cjs',
        `
        const fs=require('node:fs'),original=fs.readFileSync;
        fs.readFileSync=function(file,...args){
          if(file===process.env.BOUNDED_INPUT){fs.appendFileSync(process.env.OPERATIONS,'read\\n');throw new Error('bounded reader reached');}
          return original.call(this,file,...args);
        };
        require('node:module').syncBuiltinESMExports();
      `,
      );
      const operations = write(dir, 'operations', ''),
        env = envWithProbe(probe, { BOUNDED_INPUT: input, OPERATIONS: operations });
      const tool = path.join(root, 'tools/decrypt_export.mjs');
      fs.truncateSync(input, 256 * 1024 * 1024 + 1);
      const above = command(dir, tool, ['--bundle', input], env);
      assert.equal(above.status, 1);
      assert.match(above.stderr, /256 MiB file limit/);
      assert.equal(fs.readFileSync(operations, 'utf8'), '');
      fs.truncateSync(input, 256 * 1024 * 1024);
      const boundary = command(dir, tool, ['--bundle', input], env);
      assert.equal(boundary.status, 1);
      assert.match(boundary.stderr, /bounded reader reached/);
      assert.equal(fs.readFileSync(operations, 'utf8'), 'read\n');
    });
  },
  'validates row and derivation limits before admitting expensive work to the crypto provider'(
    root,
  ) {
    fixture((dir) => {
      const input = write(dir, 'rows.json', ''),
        operations = write(dir, 'operations', '');
      const probe = write(
        dir,
        'kdf.cjs',
        `
        const crypto=require('node:crypto'),fs=require('node:fs');
        crypto.pbkdf2Sync=(_password,salt,rounds,n,digest)=>{fs.appendFileSync(process.env.OPERATIONS,JSON.stringify([salt.length,rounds,n,digest])+'\\n');throw new Error('bounded KDF delegate reached');};
        require('node:module').syncBuiltinESMExports();
      `,
      );
      const env = envWithProbe(probe, { OPERATIONS: operations }),
        tool = path.join(root, 'tools/decrypt_export.mjs');
      function run(data) {
        fs.writeFileSync(operations, '');
        fs.writeFileSync(input, JSON.stringify(data));
        const result = command(dir, tool, ['--bundle', input], env);
        assert.equal(result.status, 1);
        return {
          result,
          calls: fs
            .readFileSync(operations, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((x) => JSON.parse(x)),
        };
      }
      for (const rounds of [99999, 100000, 600000, 10000000, 10000001]) {
        const { result, calls } = run({
          ...base,
          kdf_params: { ...base.kdf_params, iterations: rounds },
        });
        if (rounds >= 100000 && rounds <= 10000000) {
          assert.deepEqual(calls, [[8, rounds, 32, 'sha256']]);
          assert.match(result.stderr, /bounded KDF delegate reached/);
        } else {
          assert.deepEqual(calls, []);
          assert.match(result.stderr, /unsafe kdf_params/);
        }
      }
      const noParams = run({ ...base, kdf_params: null });
      assert.deepEqual(noParams.calls, [[8, 600000, 32, 'sha256']]);
      for (const count of [100000, 100001]) {
        const { result, calls } = run({
          ...base,
          entries: Array(50000).fill(null),
          measures: Array(count - 50000).fill(null),
        });
        if (count === 100000) assert.deepEqual(calls, [[8, 100000, 32, 'sha256']]);
        else {
          assert.deepEqual(calls, []);
          assert.match(result.stderr, /row limit/);
        }
      }
    });
  },
};
