const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, write, command } = require('./fixture.cjs');

const params = { algorithm: 'pbkdf2-sha256', version: 1, iterations: 100000 };
function run(dir, root, data, extra = {}) {
  const file = write(
    dir,
    extra.name || 'export.json',
    typeof data === 'string' ? data : JSON.stringify(data),
  );
  const prefix = extra.out;
  return command(
    dir,
    path.join(root, 'tools/decrypt_export.mjs'),
    ['--bundle', file, ...(prefix ? ['--out', prefix] : [])],
    { MINDPATTERN_PASSWORD: extra.secret || 'local fixture', ...extra.env },
  );
}
const base = {
  version: 1,
  user_id: 'local',
  salt: Buffer.from('abcdefghijklmnop').toString('base64'),
  kdf_params: params,
};
function seal(key, payload, aad) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(JSON.stringify(aad)));
  return Buffer.concat([iv, cipher.update(payload), cipher.final(), cipher.getAuthTag()]).toString(
    'base64',
  );
}
exports.wire = {
  'publishes boundary-length valid identifiers and password, zero-byte audio and dates omitted by old clients'(
    root,
  ) {
    fixture((dir) => {
      const user = 'u'.repeat(64),
        identifier = 'i'.repeat(64);
      const secret = 's'.repeat(4096),
        salt = Buffer.alloc(64, 19);
      const master = crypto.pbkdf2Sync(secret, salt, params.iterations, 32, 'sha256');
      const key = crypto.hkdfSync('sha256', master, Buffer.alloc(32), 'mindpattern/data/v1', 32);
      const data = {
        ...base,
        user_id: user,
        salt: salt.toString('base64'),
        entries: [
          {
            client_entry_id: identifier,
            content_version: 1,
            blob: seal(key, Buffer.from('{}'), ['entry', user, identifier, '1']),
          },
        ],
        measures: [
          {
            client_measure_id: identifier,
            blob: seal(key, Buffer.from('{"score":0}'), ['measure', user, identifier]),
          },
        ],
        audio: [
          {
            client_entry_id: identifier,
            mime_type: 'audio/ogg',
            blob: seal(key, Buffer.alloc(0), ['audio', user, identifier, '1']),
          },
        ],
      };
      const filename = 'daily.json.backup',
        prefix = path.join(dir, filename + '-decrypted');
      const result = run(dir, root, data, { name: filename, secret });
      assert.equal(result.status, 0, result.stderr);
      assert.ok(
        fs.existsSync(prefix + '.json'),
        'default export prefix preserves a non-terminal .json segment',
      );
      const decoded = JSON.parse(fs.readFileSync(prefix + '.json', 'utf8'));
      assert.deepEqual(decoded.entries[0].decrypted, {});
      assert.equal(decoded.audio[0].plaintext_bytes, 0);
      assert.deepEqual(fs.readFileSync(decoded.audio[0].file), Buffer.alloc(0));
      assert.equal(
        fs.readFileSync(prefix + '.md', 'utf8'),
        [
          '# MindPattern journal — ' + user,
          '',
          '## ',
          '',
          '',
          '',
          '## Wellbeing measures',
          '',
          '- : questionnaire score 0',
        ].join('\n'),
      );
    });
  },
  'reports which public export field is malformed and preserves the destination'(root) {
    fixture((dir) => {
      const output = path.join(dir, 'result');
      for (const [fields, expected] of [
        [{ salt: '?' }, /salt: invalid or oversized base64/],
        [{ salt: Buffer.alloc(129).toString('base64') }, /salt: invalid or oversized base64/],
        [
          { key_scheme: 'v2', username: 'fixture', wrapped_data_key: '?' },
          /wrapped_data_key: invalid or oversized base64/,
        ],
        [{ kdf_params: { ...params, algorithm: 'different' } }, /unsupported or unsafe kdf_params/],
        [{ audio: [{ client_entry_id: 'a', blob: '?' }] }, /audio: invalid or oversized base64/],
        [
          { entries: [{ client_entry_id: 'a', blob: '?' }] },
          /ciphertext: invalid or oversized base64/,
        ],
      ]) {
        const result = run(dir, root, { ...base, ...fields }, { out: output });
        assert.equal(result.status, 1);
        assert.match(result.stderr, expected);
        assert.equal(fs.existsSync(output + '.json'), false);
      }
    });
  },
  'parses valid whitespace around empty containers, array elements and object separators'(root) {
    fixture((dir) => {
      const doc =
        JSON.stringify(base).slice(0, -1) +
        ', "extension" : [  ], "nested" : [ 2 , {   }, { "a":2 }  ] }';
      const out = path.join(dir, 'plain');
      const result = run(dir, root, doc, { out });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(fs.readFileSync(out + '.json', 'utf8')), {
        user_id: 'local',
        entries: [],
        insights: [],
        measures: [],
        audio: [],
      });
    });
  },
};
exports.publication = {
  'preserves each independently created destination if another writer publishes after preflight'(
    root,
  ) {
    fixture((dir) => {
      const preload = write(
        dir,
        'other-writer.cjs',
        `
        const fs=require('node:fs'),raw=fs.writeFileSync;
        fs.writeFileSync=function(file,...rest) {
          if(file===process.env.WINNER_FILE && !fs.existsSync(file)) raw.call(fs,file,'existing private export',{flag:'wx'});
          return Reflect.apply(raw,fs,[file,...rest]);
        };
        require('node:module').syncBuiltinESMExports();
      `,
      );
      const master = crypto.pbkdf2Sync(
        'local fixture',
        Buffer.from(base.salt, 'base64'),
        params.iterations,
        32,
        'sha256',
      );
      const key = crypto.hkdfSync('sha256', master, Buffer.alloc(32), 'mindpattern/data/v1', 32);
      const data = {
        ...base,
        audio: [
          {
            client_entry_id: 'a',
            mime_type: 'audio/ogg',
            blob: seal(key, Buffer.from('small clip'), ['audio', 'local', 'a', '1']),
          },
        ],
      };
      for (const [idx, suffix] of ['.json', '.md', '.audio/000001.ogg'].entries()) {
        const out = path.join(dir, 'result-' + idx),
          winner = out + suffix;
        const result = run(dir, root, data, {
          out,
          env: {
            WINNER_FILE: winner,
            NODE_OPTIONS: (process.env.NODE_OPTIONS || '') + ' --require=' + preload,
          },
        });
        assert.equal(result.status, 1, 'another writer already owns ' + suffix);
        assert.equal(fs.readFileSync(winner, 'utf8'), 'existing private export');
      }
    });
  },
};
exports.payloads = {
  'requires decrypted row payloads to be JSON objects and admits valid empty objects'(root) {
    fixture((dir) => {
      const master = crypto.pbkdf2Sync(
        'local fixture',
        Buffer.from(base.salt, 'base64'),
        params.iterations,
        32,
        'sha256',
      );
      const key = crypto.hkdfSync('sha256', master, Buffer.alloc(32), 'mindpattern/data/v1', 32);
      for (const [index, value] of [null, 0, 1, 'text', [], {}].entries()) {
        const out = path.join(dir, 'case-' + index);
        const blob = seal(key, Buffer.from(JSON.stringify(value)), ['entry', 'local', 'record']);
        const result = run(
          dir,
          root,
          { ...base, entries: [{ client_entry_id: 'record', blob }] },
          { out },
        );
        if (index === 5) {
          assert.equal(result.status, 0, result.stderr);
          assert.deepEqual(JSON.parse(fs.readFileSync(out + '.json')).entries[0].decrypted, {});
        } else {
          assert.equal(result.status, 1);
          assert.match(result.stderr, /invalid encrypted JSON payload/);
          assert.equal(fs.existsSync(out + '.json'), false);
        }
      }
    });
  },
  'clears the temporary plaintext row buffer after the human-readable document is published'(root) {
    fixture((dir) => {
      const marker = '{"text":"fixture buffer lifecycle"}',
        state = path.join(dir, 'lifecycle.json');
      const preload = write(
        dir,
        'observe-plaintext.cjs',
        `
        const fs=require('node:fs'),concat=Buffer.concat;
        const buffers=[];
        Buffer.concat=function(...args) {
          const output=Reflect.apply(concat,Buffer,args);
          if(output.byteLength===Buffer.byteLength(process.env.FIXTURE_TEXT) && output.toString('utf8')===process.env.FIXTURE_TEXT) buffers.push(output);
          return output;
        };
        process.once('exit',()=>fs.writeFileSync(process.env.WITNESS_STATE,JSON.stringify(buffers.map(b=>b.every(value=>value===0)))));
      `,
      );
      const master = crypto.pbkdf2Sync(
        'local fixture',
        Buffer.from(base.salt, 'base64'),
        params.iterations,
        32,
        'sha256',
      );
      const key = crypto.hkdfSync('sha256', master, Buffer.alloc(32), 'mindpattern/data/v1', 32);
      const blob = seal(key, Buffer.from(marker), ['entry', 'local', 'record']);
      const out = path.join(dir, 'record');
      const result = run(
        dir,
        root,
        { ...base, entries: [{ client_entry_id: 'record', blob }] },
        {
          out,
          env: {
            NODE_OPTIONS: (process.env.NODE_OPTIONS || '') + ' --require=' + preload,
            FIXTURE_TEXT: marker,
            WITNESS_STATE: state,
          },
        },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(
        JSON.parse(fs.readFileSync(out + '.json', 'utf8')).entries[0].decrypted,
        JSON.parse(marker),
      );
      assert.deepEqual(JSON.parse(fs.readFileSync(state, 'utf8')), [true]);
    });
  },
};
