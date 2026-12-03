const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { createRequire } = require('node:module');
const { validOperation, validAsyncOperation, expectProviderError } = require('./assert-valid.cjs');

function collect(start) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error('key callback deadline');
      err.code = 'ETIMEDOUT';
      reject(err);
    }, 2500);
    try {
      start((error, value) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(value);
      });
    } catch (error) {
      clearTimeout(timer);
      reject(error);
    }
  });
}
function verifyPair(f, pair, bits, e) {
  assert.ok(pair && pair.publicKey && pair.privateKey);
  const publicPem = validOperation('a generated public key serializes', () =>
    f.pki.publicKeyToPem(pair.publicKey),
  );
  const parsed = validOperation(
    'the independently usable public key has the requested parameters',
    () => crypto.createPublicKey(publicPem),
  );
  assert.equal(parsed.asymmetricKeyDetails.modulusLength, bits);
  assert.equal(parsed.asymmetricKeyDetails.publicExponent, BigInt(e));
  const plain = Buffer.from('consumer key proof'),
    digest = f.md.sha256.create().update(plain.toString());
  const sig = validOperation('a generated private key signs its public test message', () =>
    pair.privateKey.sign(digest),
  );
  assert.equal(crypto.verify('sha256', plain, parsed, Buffer.from(sig, 'binary')), true);
}
exports.forge = {
  async 'accepts public default and positional options on real synchronous and callback-based providers'(
    root,
  ) {
    const f = createRequire(path.join(root, 'package.json'))('node-forge'),
      rsa = f.pki.rsa;
    for (const [bits, e, call] of [
      [1024, 65537, () => rsa.generateKeyPair(1024)],
      [1024, 3, () => rsa.generateKeyPair(1024, { e: 3 })],
      [512, 3, () => rsa.generateKeyPair(512, 3, {})],
    ]) {
      const pair = validOperation('the requested synchronous API returns a key pair', call);
      verifyPair(f, pair, bits, e);
    }
    for (const [bits, e, call] of [
      [2048, 65537, (done) => rsa.generateKeyPair(done)],
      [1024, 65537, (done) => rsa.generateKeyPair(1024, done)],
      [1024, 3, (done) => rsa.generateKeyPair(1024, { e: 3 }, done)],
      [1024, 3, (done) => rsa.generateKeyPair(1024, 3, {}, done)],
    ]) {
      const pair = await validAsyncOperation(
        'the requested asynchronous API returns a key pair',
        () => collect(call),
      );
      verifyPair(f, pair, bits, e);
    }
  },
  async 'delivers real key material and provider errors using the legacy completion-event adapter'(
    root,
  ) {
    const f = createRequire(path.join(root, 'package.json'))('node-forge');
    const wasNode = f.util.isNodejs,
      scope = f.util.globalScope;
    // The adapter exposes the historical event shape. All cryptographic work uses real WebCrypto.
    const subtle = crypto.webcrypto.subtle;
    const calls = [];
    const fail = new Error('test provider declined the operation');
    let failureAt;
    function event(kind, task) {
      const operation = {};
      Promise.resolve()
        .then(() => {
          if (kind === failureAt) throw fail;
          return task();
        })
        .then(
          (result) => operation.oncomplete?.({ target: { result } }),
          (error) => operation.onerror?.(error),
        );
      return operation;
    }
    const adapter = {
      generateKey(params, extractable, usages) {
        calls.push([
          params.modulusLength,
          ...params.publicExponent,
          params.hash.name,
          extractable,
          ...usages,
        ]);
        return event('generate', () => subtle.generateKey(params, extractable, usages));
      },
      exportKey(format, key) {
        calls.push([format, key.type]);
        return event('export', () => subtle.exportKey(format, key));
      },
    };
    try {
      f.util.isNodejs = false;
      f.util.globalScope = { msCrypto: { subtle: adapter } };
      const invoke = () =>
        collect((done) => f.pki.rsa.generateKeyPair({ bits: 1024, e: 65537 }, done));
      const pair = await validAsyncOperation(
        'completed provider events deliver a usable key pair',
        invoke,
      );
      verifyPair(f, pair, 1024, 65537);
      assert.deepEqual(calls, [
        [1024, 1, 0, 1, 'SHA-256', true, 'sign', 'verify'],
        ['pkcs8', 'private'],
      ]);
      for (failureAt of ['generate', 'export']) await expectProviderError(invoke, fail);
    } finally {
      f.util.isNodejs = wasNode;
      f.util.globalScope = scope;
    }
  },
};
