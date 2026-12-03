const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');
const { setImmediate: nextTurn } = require('node:timers/promises');
const path = require('node:path');
const { validOperation, validAsyncOperation } = require('./assert-valid.cjs');

function checkNativePair(forge, pair, bits, exponent) {
  assert.ok(pair?.publicKey && pair.privateKey, 'The public generation API must supply a complete key pair.');
  const native = validOperation('a separate provider imports the generated public key', () =>
    crypto.createPublicKey(forge.pki.publicKeyToPem(pair.publicKey)));
  assert.equal(native.asymmetricKeyDetails.modulusLength, bits);
  assert.equal(native.asymmetricKeyDetails.publicExponent, BigInt(exponent));
  const text = Buffer.from('synthetic offline authoring key');
  const signature = validOperation('a generated private key signs the application message', () =>
    pair.privateKey.sign(forge.md.sha256.create().update(text.toString('binary'))));
  assert.equal(crypto.verify('sha256', text, native, Buffer.from(signature, 'binary')), true);
}

exports.incremental = {
  async 'yields to the caller after a slow entropy read consumes its incremental generation slice'(root) {
    const forge = createRequire(path.join(root, 'package.json'))('node-forge');
    let requests = 0;
    const waitCell = new Int32Array(new SharedArrayBuffer(4));
    const state = forge.pki.rsa.createKeyPairGenerationState(512, 17, {
      prng: {
        getBytesSync(size) {
          requests++;
          // A valid synchronous entropy source may itself consume the slice.
          if (requests === 1) Atomics.wait(waitCell, 0, 0, 12);
          return crypto.randomBytes(size).toString('binary');
        },
      },
    });
    const first = validOperation('the incremental API can run a bounded unit of work', () =>
      forge.pki.rsa.stepKeyPairGenerationState(state, 1));
    assert.ok(requests > 0, 'An initial positive slice must ask the configured entropy source for bytes.');
    assert.equal(first, false, 'A slice exhausted fetching the first candidate must return before generating the whole key.');
    assert.equal(state.keys, null, 'No complete keys are available after that first entropy read.');
    await nextTurn();
    for (let slice = 0; slice < 256; slice++) {
      const complete = validOperation('a positive generation slice resumes from its prior state', () =>
        forge.pki.rsa.stepKeyPairGenerationState(state, 6));
      if (complete) {
        checkNativePair(forge, state.keys, 512, 17);
        return;
      }
      await nextTurn();
    }
    const error = new Error('Key generation did not finish within the bounded observation.');
    error.code = 'ETIMEDOUT';
    throw error;
  },
};

exports.callback = {
  async 'delivers asynchronous generation to the supplied callback without returning private material synchronously'(root) {
    const forge = createRequire(path.join(root, 'package.json'))('node-forge');
    const rsa = forge.pki.rsa;
    for (const [bits, exponent, start] of [
      [2048, 65537, done => rsa.generateKeyPair(done)],
      [1024, 65537, done => rsa.generateKeyPair(1024, done)],
      [1024, 3, done => rsa.generateKeyPair({ bits: 1024, e: 3 }, done)],
      [1024, 3, done => rsa.generateKeyPair(1024, { e: 3 }, done)],
      [1024, 3, done => rsa.generateKeyPair(1024, 3, done)],
      [1024, 3, done => rsa.generateKeyPair(1024, 3, {}, done)],
    ]) {
      let accept, reject;
      const delivery = new Promise((resolve, refuse) => { accept = resolve; reject = refuse; });
      // Attach the observer before invoking a possibly immediate error callback.
      void delivery.catch(() => undefined);
      const returned = validOperation('the callback overload accepts its documented arguments', () =>
        start((error, pair) => error ? reject(error) : accept(pair)));
      assert.ok(!returned?.privateKey && !returned?.publicKey,
        'Callback-based authoring must not run synchronous key creation and return private key material to its caller.');
      let timer;
      try {
        const pair = await validAsyncOperation('the callback receives the requested key pair', () =>
          Promise.race([delivery, new Promise((_, refuse) => {
            timer = setTimeout(() => {
              const err = new Error('Key callback did not complete within the bounded observation.');
              err.code = 'ETIMEDOUT';
              refuse(err);
            }, 3500);
          })]));
        checkNativePair(forge, pair, bits, exponent);
      } finally {
        clearTimeout(timer);
      }
    }
  },
};
