const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, write, command } = require('./fixture.cjs');

const salt = Buffer.from('independent salt'),
  password = 'local export reader';
const parameters = { algorithm: 'pbkdf2-sha256', version: 1, iterations: 100000 };
function base() {
  return {
    version: 1,
    user_id: 'local-reader',
    salt: salt.toString('base64'),
    kdf_params: parameters,
  };
}
function invoke(root, dir, raw, tag, env = { MINDPATTERN_PASSWORD: password }, input) {
  const bundle = write(dir, tag + '.export.json', raw);
  const prefix = path.join(dir, tag + '.public');
  const response = command(
    dir,
    path.join(root, 'tools/decrypt_export.mjs'),
    ['--bundle', bundle, '--out', prefix],
    env,
    input,
  );
  return { response, prefix };
}
function checkEmpty(root, dir, source, tag, env, input) {
  const { response, prefix } = invoke(root, dir, source, tag, env, input);
  assert.equal(response.status, 0, response.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(prefix + '.json', 'utf8')), {
    user_id: 'local-reader',
    entries: [],
    insights: [],
    measures: [],
    audio: [],
  });
  assert.equal(fs.readFileSync(prefix + '.md', 'utf8'), '# MindPattern journal — local-reader\n');
  return response;
}
function v2(username) {
  const master = crypto.pbkdf2Sync(password, salt, parameters.iterations, 32, 'sha256');
  const wrappingKey = crypto.hkdfSync(
    'sha256',
    master,
    salt,
    Buffer.from('mindpattern/envelope/v2'),
    32,
  );
  const iv = crypto.randomBytes(12),
    cipher = crypto.createCipheriv('aes-256-gcm', wrappingKey, iv);
  cipher.setAAD(
    Buffer.from(JSON.stringify({ context: 'envelope', kdf_params: parameters, username })),
  );
  const encrypted = Buffer.concat([
    iv,
    cipher.update(crypto.randomBytes(32)),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return {
    ...base(),
    version: 2,
    key_scheme: 'v2',
    username,
    wrapped_data_key: encrypted.toString('base64'),
  };
}

exports.export = {
  'opens an authenticated envelope belonging to a 64-character canonical username'(root) {
    fixture((dir) => checkEmpty(root, dir, JSON.stringify(v2('a'.repeat(64))), 'long-username'));
  },
  'accepts JSON whitespace and empty arrays exactly at the supported structural depth'(root) {
    fixture((dir) => {
      const field = JSON.stringify(base()).slice(0, -1) + ',"metadata":';
      const boundary = field + '['.repeat(64) + ' \n\t' + ']'.repeat(64) + '}';
      checkEmpty(root, dir, boundary, 'boundary');
      const rejected = invoke(
        root,
        dir,
        field + '['.repeat(65) + ' \n\t' + ']'.repeat(65) + '}',
        'too-deep',
      );
      assert.equal(rejected.response.status, 1);
      assert.match(rejected.response.stderr, /JSON nesting exceeds limit/);
      assert.equal(fs.existsSync(rejected.prefix + '.json'), false);
      const object = '{"item":';
      const overObjects = invoke(
        root,
        dir,
        field + object.repeat(64) + 'null' + '}'.repeat(64) + '}',
        'nested-objects',
      );
      assert.equal(overObjects.response.status, 1);
      assert.match(overObjects.response.stderr, /JSON nesting exceeds limit/);
    });
  },
  'consumes a piped password without printing the interactive terminal prompt'(root) {
    fixture((dir) => {
      const result = checkEmpty(
        root,
        dir,
        JSON.stringify(base()),
        'piped',
        { MINDPATTERN_PASSWORD: '' },
        password + '\n',
      );
      assert.equal(result.stderr, '', 'a noninteractive pipe should not request terminal input');
      assert.equal((result.stderr + result.stdout).includes(password), false);
    });
  },
  'identifies invalid export identities, salts and encrypted-row identifiers before writing output'(
    root,
  ) {
    fixture((dir) => {
      const cases = [
        ['null-document', null, /invalid export identity\/version/],
        ['missing-salt', { ...base(), salt: null }, /salt: invalid or oversized base64/],
        [
          'nonstring-user-id',
          { ...base(), user_id: ['enrolled-user'] },
          /invalid export identity\/version/,
        ],
        [
          'nonstring-name',
          { ...v2('alice'), username: ['alice'] },
          /v2 export requires canonical username/,
        ],
        [
          'nonstring-name-empty',
          { ...v2('alice'), username: [] },
          /v2 export requires canonical username/,
        ],
        [
          'entry-id-object',
          { ...base(), entries: [{ client_entry_id: { length: 3 }, blob: null }] },
          /missing or invalid AAD identifier/,
        ],
        [
          'nonstring-question-date',
          { ...base(), insights: [{ kind: 'question', for_date: ['2026-03-07'], blob: null }] },
          /missing question AAD date/,
        ],
        [
          'incomplete-recording',
          {
            ...base(),
            audio: [{ client_entry_id: 'recorded', blob: Buffer.from('short').toString('base64') }],
          },
          /ciphertext is too short/,
        ],
      ];
      for (const [name, value, explanation] of cases) {
        const { response, prefix } = invoke(root, dir, JSON.stringify(value), name);
        assert.equal(response.status, 1);
        assert.match(response.stderr, explanation, name);
        assert.equal(
          fs.existsSync(prefix + '.md') ||
            fs.existsSync(prefix + '.json') ||
            fs.existsSync(prefix + '.audio'),
          false,
        );
      }
    });
  },
};
