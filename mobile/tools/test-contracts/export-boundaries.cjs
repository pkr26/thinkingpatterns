const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { fixture, command, write } = require('./fixture.cjs');
const { bundleData } = require('./export.cjs');
const secret = 'local test password café';
exports.export = {
  'publishes the complete private output set for an empty valid journal and reports concrete JSON input errors'(
    root,
  ) {
    fixture((dir) => {
      const tool = path.join(root, 'tools/decrypt_export.mjs'),
        input = write(dir, 'example.json', '{}'),
        out = path.join(dir, 'result');
      const args = ['--bundle', input, '--out', out],
        env = { MINDPATTERN_PASSWORD: secret };
      const base = {
        user_id: 'u',
        salt: Buffer.from('12345678').toString('base64'),
        kdf_params: { algorithm: 'pbkdf2-sha256', version: 1, iterations: 100000 },
      };
      const run = (value, source) => {
        fs.writeFileSync(input, source ?? JSON.stringify(value));
        return command(dir, tool, args, env);
      };
      const ok = run({
        ...base,
        entries: null,
        measures: [],
        audio: null,
        metadata: { quote: 'literal " and \\ bracket', arrays: [{}, [[]], true, null, 3] },
      });
      assert.equal(ok.status, 0, ok.stderr);
      for (const name of ['.json', '.md'])
        assert.ok(fs.existsSync(out + name), 'CLI publishes ' + name + ' on success');
      assert.deepEqual(JSON.parse(fs.readFileSync(out + '.json', 'utf8')), {
        user_id: 'u',
        entries: [],
        measures: [],
        insights: [],
        audio: [],
      });
      assert.equal(fs.readFileSync(out + '.md', 'utf8'), '# MindPattern journal — u\n');
      assert.equal(fs.existsSync(out + '.audio'), false);
      fs.unlinkSync(out + '.json');
      fs.unlinkSync(out + '.md');
      const cases = [
        [{ ...base, user_id: 24 }, /export identity/],
        [{ ...base, user_id: '' }, /export identity/],
        [
          { ...base, key_scheme: 'v2', username: 'a', wrapped_data_key: null },
          /requires canonical username/,
        ],
        [
          { ...base, key_scheme: 'v2', username: 'a'.repeat(65), wrapped_data_key: 'unused' },
          /requires canonical username/,
        ],
        [
          { ...base, key_scheme: 'v2', username: 'x', wrapped_data_key: 'c2FtcGxl' },
          /wrapped data key size/,
        ],
        [{ ...base, kdf_params: [] }, /kdf_params/],
        [{ ...base, kdf_params: { ...base.kdf_params, version: 2 } }, /kdf_params/],
        [{ ...base, salt: '' }, /base64/],
        [{ ...base, salt: 42 }, /base64/],
        [{ ...base, salt: 'IW==', entries: [] }, /base64/],
        [{ ...base, salt: 'YWJj$' }, /base64/],
        [{ ...base, entries: [{ client_entry_id: '', blob: 'YWJj' }] }, /identifier/],
        [{ ...base, entries: [{ client_entry_id: 'i'.repeat(65) }] }, /identifier/],
        [{ ...base, entries: [{ client_entry_id: 'i', content_version: 1.5 }] }, /content_version/],
        [{ ...base, insights: [{ kind: 'question', for_date: 'date 2026-03-04' }] }, /AAD date/],
        [{ ...base, insights: [{ kind: 'question', for_date: '2026-03-04x' }] }, /AAD date/],
        [
          { ...base, version: 2, audio: [{ client_entry_id: 'a', blob: 'YWJj' }] },
          /audio content_version/,
        ],
        [
          { ...base, audio: [{ client_entry_id: 'a', content_version: 0 }] },
          /audio content_version/,
        ],
        [
          { ...base, audio: [{ client_entry_id: 'a', size_bytes: 55, blob: 'YWJj' }] },
          /ciphertext size mismatch/,
        ],
      ];
      for (const [body, pattern] of cases) {
        const result = run(body);
        assert.equal(result.status, 1);
        assert.match(result.stderr, pattern);
        assert.equal(fs.existsSync(out + '.json'), false);
      }
      for (const collection of ['entries', 'insights', 'measures', 'audio']) {
        const result = run({ ...base, [collection]: 'not an array' });
        assert.equal(result.status, 1);
        assert.match(result.stderr, new RegExp('invalid ' + collection + ' collection'));
      }
      for (const extra of ['"x":{"q":1,"q":2}', '"x":[{"q":1,"q":2}]']) {
        const result = run(null, JSON.stringify(base).slice(0, -1) + ',' + extra + '}');
        assert.equal(result.status, 1);
        assert.match(result.stderr, /duplicate JSON key/);
      }
    });
  },
  'clears working key and password-derivation buffers retained by the local crypto provider after verified export'(
    root,
  ) {
    fixture((dir) => {
      const subject = path.join(root, 'tools/decrypt_export.mjs');
      const preload = write(
        dir,
        'observe-working-keys.cjs',
        `
        const crypto=require('node:crypto'),fs=require('node:fs'),{syncBuiltinESMExports}=require('node:module');
        const refs=[];
        for(const method of ['pbkdf2Sync','createDecipheriv']){
          const fn=crypto[method];
          crypto[method]=function(...args){
            const value=Reflect.apply(fn,this,args);
            if(method==='pbkdf2Sync')refs.push(['salt',args[1]],['master',value]);
            else refs.push(['cipher key',args[1]]);
            return value;
          };
        }
        syncBuiltinESMExports();
        process.on('exit',()=>fs.writeFileSync(process.env.ZERO_STATE,JSON.stringify(refs.map(([role,buffer])=>({role,length:buffer.length,cleared:buffer.every(byte=>byte===0)})))));
      `,
      );
      const data = bundleData('v2').data;
      const input = write(dir, 'bundle.json', JSON.stringify(data)),
        out = path.join(dir, 'opened'),
        record = path.join(dir, 'state.json');
      const result = command(dir, subject, ['--bundle', input, '--out', out], {
        MINDPATTERN_PASSWORD: secret,
        ZERO_STATE: record,
        NODE_OPTIONS: (process.env.NODE_OPTIONS || '') + ' --require=' + preload,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.ok(fs.existsSync(out + '.json'));
      const keys = JSON.parse(fs.readFileSync(record));
      assert.deepEqual(new Set(keys.map((x) => x.role)), new Set(['salt', 'master', 'cipher key']));
      for (const x of keys) {
        assert.ok(x.length >= 8);
        assert.equal(x.cleared, true, x.role + ' is erased on completion');
      }
    });
  },
};
