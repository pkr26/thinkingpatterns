const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { fixture, command, write } = require('./fixture.cjs');

const secret = 'local test password café',
  user = 'sample-user',
  identity = 'clé';
const params = { algorithm: 'pbkdf2-sha256', version: 1, iterations: 100000 };
const asJson = (object) =>
  JSON.stringify(object).replace(
    /[^\x00-\x7e]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  );
const salt = Buffer.from('sixteen-byte-key');
function bundleData(scheme) {
  const master = crypto.pbkdf2Sync(secret, salt, params.iterations, 32, 'sha256');
  const derive = (salt, info) => Buffer.from(crypto.hkdfSync('sha256', master, salt, info, 32));
  const key =
    scheme === 'v1' ? derive(Buffer.alloc(32), 'mindpattern/data/v1') : crypto.randomBytes(32);
  function seal(key, plain, binding) {
    const iv = crypto.randomBytes(12),
      cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(asJson(binding)));
    return Buffer.concat([iv, cipher.update(plain), cipher.final(), cipher.getAuthTag()]).toString(
      'base64',
    );
  }
  const row = (metadata, value, binding) => ({
    ...metadata,
    blob: seal(key, Buffer.from(JSON.stringify(value)), binding),
  });
  const entries = [
    row(
      { entry_date: 'fallback-date', client_entry_id: identity, content_version: 2 },
      { text: 'one café', created_at: 'actual date' },
      ['entry', user, identity, '2'],
    ),
    row({ entry_date: '2026-04-03', client_entry_id: 'legacy' }, { text: 'two' }, [
      'entry',
      user,
      'legacy',
    ]),
  ];
  const measures = [
    row({ measure_date: '2026-04-02', client_measure_id: 'a' }, { score: 3 }, [
      'measure',
      user,
      'a',
    ]),
    row(
      { client_measure_id: 'b' },
      { completed_at: '2026-04-10', measure: 'questionnaire B', score: 0 },
      ['measure', user, 'b'],
    ),
  ];
  const insights = ['patterns', 'brain', 'question'].map((kind) =>
    kind === 'question'
      ? row({ kind, for_date: '2026-04-09' }, { question: 'What next?' }, [
          'question',
          user,
          '2026-04-09',
        ])
      : row({ kind }, { schema: 1 }, ['insights', user, kind]),
  );
  const extensions = [
    ['audio/webm', 'webm'],
    ['audio/mp4', 'm4a'],
    ['audio/m4a', 'm4a'],
    ['audio/wav', 'wav'],
    ['audio/mpeg', 'mp3'],
    ['audio/ogg', 'ogg'],
    ['audio/aac', 'aac'],
    ['application/octet-stream', 'bin'],
  ];
  const audio = extensions.map(([mime], i) => {
    const bytes = Buffer.from([i, 255, 0, 1]),
      client_entry_id = 'sample-' + i,
      blob = seal(key, bytes, ['audio', user, client_entry_id, '1']);
    return {
      client_entry_id,
      mime_type: mime,
      ...(scheme === 'v2' ? { content_version: 1 } : {}),
      size_bytes: Buffer.from(blob, 'base64').length,
      blob,
    };
  });
  const data = {
    version: scheme === 'v1' ? 1 : 2,
    user_id: user,
    salt: salt.toString('base64'),
    kdf_params: params,
    key_scheme: scheme,
    entries,
    measures,
    insights,
    audio,
  };
  if (scheme === 'v2')
    Object.assign(data, {
      username: identity,
      wrapped_data_key: seal(derive(salt, 'mindpattern/envelope/v2'), key, {
        context: 'envelope',
        kdf_params: params,
        username: identity,
      }),
    });
  return { data, extensions };
}
const omitBlob = ({ blob, ...rest }) => rest;
const mode = (file) => fs.statSync(file).mode & 0o777;
const exportTool = (root) => path.join(root, 'tools/decrypt_export.mjs');
exports.export = {
  'opens authenticated local journal documents, exact Markdown and all original audio files'(root) {
    fixture((dir) => {
      for (const scheme of ['v1', 'v2']) {
        const { data, extensions } = bundleData(scheme),
          input = write(dir, scheme + '.JSON', JSON.stringify(data, null, 2));
        const prefix =
          scheme === 'v1' ? path.join(dir, scheme + '-decrypted') : path.join(dir, 'private', 'v2');
        const args = ['--bundle', input, ...(scheme === 'v1' ? [] : ['--out', prefix])];
        const result = command(
          dir,
          exportTool(root),
          args,
          { MINDPATTERN_PASSWORD: '' },
          secret + '\n',
        );
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /2 entries, 3 insights, 2 measures, 8 recordings/);
        for (const suffix of ['.json', '.md', '.audio']) {
          assert.ok(
            fs.existsSync(prefix + suffix),
            'the CLI publishes the expected ' + suffix + ' output',
          );
        }
        const json = JSON.parse(fs.readFileSync(prefix + '.json', 'utf8'));
        assert.deepEqual(json, {
          user_id: user,
          entries: data.entries.map((r, i) => ({
            ...omitBlob(r),
            decrypted: i === 0 ? { text: 'one café', created_at: 'actual date' } : { text: 'two' },
          })),
          insights: data.insights.map((r) => ({
            ...omitBlob(r),
            decrypted: r.kind === 'question' ? { question: 'What next?' } : { schema: 1 },
          })),
          measures: data.measures.map((r, i) => ({
            ...omitBlob(r),
            decrypted:
              i === 0
                ? { score: 3 }
                : { completed_at: '2026-04-10', measure: 'questionnaire B', score: 0 },
          })),
          audio: data.audio.map((r, i) => ({
            ...omitBlob(r),
            content_version: 1,
            plaintext_bytes: 4,
            file: path.join(
              prefix + '.audio',
              String(i + 1).padStart(6, '0') + '.' + extensions[i][1],
            ),
          })),
        });
        assert.equal(
          fs.readFileSync(prefix + '.md', 'utf8'),
          [
            '# MindPattern journal — ' + user,
            '',
            '## actual date',
            '',
            'one café',
            '',
            '## 2026-04-03',
            '',
            'two',
            '',
            '## Wellbeing measures',
            '',
            '- 2026-04-02: questionnaire score 3',
            '- 2026-04-10: questionnaire B score 0',
          ].join('\n'),
        );
        assert.equal(mode(prefix + '.md'), 0o600);
        assert.equal(mode(prefix + '.json'), 0o600);
        assert.equal(mode(prefix + '.audio'), 0o700);
        json.audio.forEach((r, i) => {
          assert.ok(fs.existsSync(r.file), 'the exported recording exists at its published path');
          assert.deepEqual(fs.readFileSync(r.file), Buffer.from([i, 255, 0, 1]));
          assert.equal(mode(r.file), 0o600);
        });
      }
    });
  },
  'refuses to clobber any pre-existing destination and never publishes unopened rows'(root) {
    fixture((dir) => {
      const { data } = bundleData('v1'),
        input = write(dir, 'opened.json', JSON.stringify(data));
      const prefix = path.join(dir, 'local', 'result'),
        args = ['--out', prefix, '--bundle', input],
        env = { MINDPATTERN_PASSWORD: secret };
      for (const suffix of ['.md', '.json', '.audio']) {
        const sentinel = write(dir, 'local/result' + suffix, 'sentinel');
        const result = command(dir, exportTool(root), args, env);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /output already exists/);
        assert.deepEqual(fs.readdirSync(path.dirname(prefix)), ['result' + suffix]);
        assert.equal(fs.readFileSync(sentinel, 'utf8'), 'sentinel');
        fs.unlinkSync(sentinel);
      }
      data.entries[0].client_entry_id = 'different-entry';
      fs.writeFileSync(input, JSON.stringify(data));
      const damaged = command(dir, exportTool(root), args, env);
      assert.equal(damaged.status, 1);
      assert.match(damaged.stderr, /authentication failed/);
      assert.deepEqual(fs.readdirSync(path.dirname(prefix)), []);
    });
  },
  'validates options, envelope parameters and Unicode byte limits before writing any outputs'(
    root,
  ) {
    fixture((dir) => {
      const base = { version: 1, user_id: 'u', salt: salt.toString('base64'), kdf_params: params };
      const file = write(dir, 'bundle.JSON', '{}'),
        env = { MINDPATTERN_PASSWORD: secret };
      for (const [args, message] of [
        [[], /bundle is required/],
        [['--bundle'], /usage/],
        [['--out', '--bundle'], /usage/],
        [['--bundle', file, '--bundle', file], /duplicate/],
      ]) {
        const result = command(dir, exportTool(root), args, env);
        assert.equal(result.status, 1);
        assert.match(result.stderr, message);
      }
      const broken = [
        [{ user_id: 'u'.repeat(65) }, /identity/],
        [{ version: 3 }, /identity/],
        [{ key_scheme: 'v3' }, /key scheme/],
        [{ salt: Buffer.alloc(7).toString('base64') }, /salt size/],
        [{ salt: Buffer.alloc(65).toString('base64') }, /salt size/],
        [{ salt: 'YmF=' }, /base64/],
        [{ kdf_params: { ...params, extra: 1 } }, /kdf_params/],
        [{ kdf_params: { ...params, iterations: 99999 } }, /kdf_params/],
        [{ entries: {} }, /entries collection/],
        [{ insights: [{ kind: 'unknown' }] }, /insight kind/],
        [{ insights: [{ kind: 'question', for_date: '2026-1-3' }] }, /AAD date/],
        [{ entries: [{ client_entry_id: 'u', content_version: 0 }] }, /content_version/],
        [{ measures: [{ client_measure_id: 42 }] }, /AAD identifier/],
      ];
      for (const [fields, message] of broken) {
        fs.writeFileSync(file, JSON.stringify({ ...base, ...fields }));
        const result = command(dir, exportTool(root), ['--bundle', file], env);
        assert.equal(result.status, 1);
        assert.match(result.stderr, message);
      }
      fs.writeFileSync(file, JSON.stringify(base));
      const tooLong = command(dir, exportTool(root), ['--bundle', file], {
        MINDPATTERN_PASSWORD: 'é'.repeat(2049),
      });
      assert.equal(tooLong.status, 1);
      assert.match(tooLong.stderr, /password is empty or exceeds/);
      const end = command(
        dir,
        exportTool(root),
        ['--bundle', file],
        { MINDPATTERN_PASSWORD: '' },
        '',
      );
      assert.equal(end.status, 1);
      assert.match(end.stderr, /password input ended/);
      assert.deepEqual(fs.readdirSync(dir), ['bundle.JSON']);
    });
  },
};

Object.defineProperty(exports, 'bundleData', { value: bundleData });
