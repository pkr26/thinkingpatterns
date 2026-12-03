// Run separately from parallel unit tests. The real CLI processes one 128 MiB export at a time.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createCipheriv, createHash, hkdfSync, pbkdf2Sync, randomBytes } from 'node:crypto';
import {
  closeSync, existsSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../tools/decrypt_export.mjs', import.meta.url));
const password = 'authenticated export test';
const owner = 'local-test-account';
const plaintextLimit = 128 * 1024 * 1024;
const pairs = 4096;
const bytesPerPair = plaintextLimit / pairs;
const iterations = 100000;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function seal(key, plaintext, collection, entryId) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(JSON.stringify([collection, owner, entryId, '1'])));
  return Buffer.concat([iv, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]).toString('base64');
}

function pcmRecording(length, sample) {
  // An even-sized, mono, 8-bit PCM recording with its real RIFF and data lengths.
  const audio = Buffer.alloc(length, sample);
  audio.write('RIFF', 0);
  audio.writeUInt32LE(length - 8, 4);
  audio.write('WAVEfmt ', 8);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(16000, 24);
  audio.writeUInt32LE(16000, 28);
  audio.writeUInt16LE(1, 32);
  audio.writeUInt16LE(8, 34);
  audio.write('data', 36);
  audio.writeUInt32LE(length - 44, 40);
  return audio;
}

function makeBundle(file, extraBytes) {
  const salt = randomBytes(16);
  const master = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const key = hkdfSync('sha256', master, Buffer.alloc(32), 'mindpattern/data/v1', 32);
  const header = {
    version: 1, user_id: owner, salt: salt.toString('base64'),
    kdf_params: { algorithm: 'pbkdf2-sha256', version: 1, iterations },
  };
  const expected = [];
  let total = 0;
  const output = openSync(file, 'wx', 0o600);
  function row(index, value) {
    writeSync(output, (index ? ',' : '') + JSON.stringify(value));
  }
  try {
    writeSync(output, JSON.stringify(header).slice(0, -1) + ',"entries":[');
    for (let index = 0; index < pairs; index++) {
      const id = 'recording-' + index;
      const entry = { v: 1, created_at: '2026-01-01', text: 'Local recording ' + index };
      if (Buffer.byteLength(JSON.stringify(entry)) % 2) entry.text += '.';
      const audioBytes = bytesPerPair - Buffer.byteLength(JSON.stringify(entry));
      if (index === pairs - 1 && extraBytes === 1) entry.text += '!';
      const plain = Buffer.from(JSON.stringify(entry));
      total += plain.length;
      row(index, { client_entry_id: id, content_version: 1, blob: seal(key, plain, 'entry', id) });
      expected.push({ id, entry, audioBytes });
    }
    writeSync(output, '],"audio":[');
    for (const [index, record] of expected.entries()) {
      const audio = pcmRecording(record.audioBytes, 112 + index % 32);
      record.audioSha = digest(audio);
      total += audio.length;
      row(index, {
        client_entry_id: record.id, content_version: 1, mime_type: 'audio/wav',
        size_bytes: audio.length + 28, blob: seal(key, audio, 'audio', record.id),
      });
    }
    writeSync(output, ']}');
  } finally {
    closeSync(output);
  }
  assert.equal(total, plaintextLimit + extraBytes);
  return expected;
}

function openFixture(extraBytes) {
  const directory = mkdtempSync(join(tmpdir(), 'export-plaintext-budget-'));
  try {
    const bundle = join(directory, 'export.json');
    const prefix = join(directory, 'opened');
    const expected = makeBundle(bundle, extraBytes);
    const result = spawnSync(process.execPath, [
      '--max-old-space-size=4096', cli, '--bundle', bundle, '--out', prefix,
    ], {
      env: { ...process.env, MINDPATTERN_PASSWORD: password }, encoding: 'utf8',
      timeout: 120000, maxBuffer: 65536,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    if (extraBytes === 1) {
      assert.equal(result.status, 1, 'the extra authenticated byte must be rejected');
      assert.match(result.stderr, /decrypted data exceeds the 128 MiB output limit/);
      for (const extension of ['.json', '.md', '.audio']) {
        assert.equal(existsSync(prefix + extension), false, 'an over-budget export must publish no files');
      }
      return;
    }
    assert.equal(result.status, 0, 'the exact budget must open: ' + result.stderr);
    const opened = JSON.parse(readFileSync(prefix + '.json', 'utf8'));
    assert.equal(opened.user_id, owner);
    assert.equal(opened.entries.length, pairs);
    assert.equal(opened.audio.length, pairs);
    assert.equal(readdirSync(prefix + '.audio').length, pairs);
    const markdown = ['# MindPattern journal — ' + owner, ''];
    for (const [index, record] of expected.entries()) {
      const entry = opened.entries[index];
      const audio = opened.audio[index];
      const name = String(index + 1).padStart(6, '0') + '.wav';
      assert.equal(entry.client_entry_id, record.id);
      assert.deepEqual(entry.decrypted, record.entry);
      assert.equal(audio.client_entry_id, record.id);
      assert.equal(audio.file, join(prefix + '.audio', name));
      assert.equal(audio.plaintext_bytes, record.audioBytes);
      assert.equal(digest(readFileSync(audio.file)), record.audioSha);
      markdown.push('## ' + record.entry.created_at, '', record.entry.text, '');
    }
    assert.equal(readFileSync(prefix + '.md', 'utf8'), markdown.join('\n'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('publishes all authenticated records at exactly 128 MiB', () => openFixture(0));
test('rejects a mixed authenticated export one byte over 128 MiB without publishing files', () => openFixture(1));
