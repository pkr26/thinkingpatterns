const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');
const path = require('node:path');
const { validOperation, validAsyncOperation } = require('./assert-valid.cjs');
const { specimenEntropy } = require('./rsa-test-entropy.cjs');

// This checks RSA behavior and completion. Allow for a busy test runner.
const generationBudgetMs = 5_000;

function confirmPair(forge, pair, bits, e) {
  assert.ok(pair?.publicKey && pair?.privateKey, 'the finished generation returns a public and private key');
  const imported = validOperation('OpenSSL reads the resulting public key', () =>
    crypto.createPublicKey(forge.pki.publicKeyToPem(pair.publicKey)));
  assert.equal(imported.asymmetricKeyDetails.modulusLength, bits);
  assert.equal(imported.asymmetricKeyDetails.publicExponent, BigInt(e));
  const p = BigInt('0x' + pair.privateKey.p.toString(16));
  const q = BigInt('0x' + pair.privateKey.q.toString(16));
  const d = BigInt('0x' + pair.privateKey.d.toString(16));
  const n = BigInt('0x' + pair.publicKey.n.toString(16));
  assert.notEqual(p, q, 'independent prime factors');
  assert.equal(p * q, n, 'the factors multiply to the published modulus');
  for (const prime of [p, q]) {
    assert.ok(crypto.checkPrimeSync(prime, { checks: 16 }), 'OpenSSL independently checks the generated factors');
    assert.equal(d * BigInt(e) % (prime - 1n), 1n, 'the private exponent inverts e for each factor');
  }
  const data = Buffer.from('public generation contract, synthetic');
  const signature = validOperation('the generated private key signs an ordinary message', () =>
    pair.privateKey.sign(forge.md.sha256.create().update(data.toString('latin1'))));
  assert.ok(crypto.verify('sha256', data, imported, Buffer.from(signature, 'latin1')));
}

function unmet(message) {
  const error = new Error(message);
  error.code = 'ETIMEDOUT';
  return error;
}
exports.stepped = {
  'completes incremental seeded generation and returns a key independently usable by Node'(root) {
    const forge = createRequire(path.join(root, 'package.json'))('node-forge');
    for (const [bits, e, label] of [[1025, 3, 'odd and low exponent'], [1024, 17, 'independent specimen']]) {
      const entropy = specimenEntropy(label);
      const state = forge.pki.rsa.createKeyPairGenerationState(bits, e, { prng: entropy });
      let done = false;
      const clock = performance.now();
      while (performance.now() - clock < generationBudgetMs) {
        done = validOperation('a valid incremental control can resume generation', () =>
          forge.pki.rsa.stepKeyPairGenerationState(state, 3));
        assert.equal(done, state.keys !== null, 'positive completion publishes keys before returning');
        if (done) break;
      }
      if (!done) throw unmet('The current key-generation control reached its observation limit.');
      assert.ok(entropy.draws > 0, 'the supplied entropy provider was used');
      confirmPair(forge, state.keys, bits, e);
    }
  },
};
exports.seededCallback = {
  async 'honors supplied entropy and exponent in the asynchronous generation API'(root) {
    const forge = createRequire(path.join(root, 'package.json'))('node-forge');
    for (const [bits, e, label] of [[1025, 3, 'async odd exponent'], [1024, 17, 'async second specimen']]) {
      const entropy = specimenEntropy(label);
      let timer;
      try {
        const resolved = await validAsyncOperation('the valid asynchronous generation returns a usable key pair', () =>
          new Promise((resolve, reject) => {
            timer = setTimeout(() => reject(unmet('The valid public key callback was not observed in the bounded trial.')), generationBudgetMs);
            forge.pki.rsa.generateKeyPair({ bits, e, prng: entropy }, (error, pair) => error ? reject(error) : resolve(pair));
          }));
        assert.ok(entropy.draws > 0, 'a caller-supplied generator supplies the entropy for this operation');
        confirmPair(forge, resolved, bits, e);
      } finally {
        clearTimeout(timer);
      }
    }
  },
};
exports.overloads = {
  'accepts the documented synchronous options, numeric modulus, and explicit exponent forms'(root) {
    const forge = createRequire(path.join(root, 'package.json'))('node-forge');
    const rsa = forge.pki.rsa;
    const seeded = specimenEntropy('sync injected source');
    for (const [bits, exponent, generate] of [
      [1024, 65537, () => rsa.generateKeyPair(1024)],
      [1024, 3, () => rsa.generateKeyPair(1024, 3)],
      [1025, 17, () => rsa.generateKeyPair({ bits: 1025, e: 17, prng: seeded })],
      [1024, 17, () => rsa.generateKeyPair(1024, { e: 17, prng: seeded })],
      [1024, 3, () => rsa.generateKeyPair(1024, 3, { prng: seeded })],
    ]) confirmPair(forge, validOperation('the documented synchronous overload provides its keypair', generate), bits, exponent);
    assert.ok(seeded.draws > 0);
  },
};

exports.signingEntropy = {
  'resamples out-of-range and zero entropy before completing a valid local signature'(root) {
    const forge = createRequire(path.join(root, 'package.json'))('node-forge');
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const signer = forge.pki.privateKeyFromPem(privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const data = Buffer.from('synthetic signing entropy contract');
    const originalGetBytes = forge.random.getBytes;

    try {
      for (const invalidFill of [255, 0]) {
        let draws = 0;
        forge.random.getBytes = size => {
          draws += 1;
          if (draws === 1) return Buffer.alloc(size, invalidFill).toString('latin1');
          assert.equal(draws, 2, 'the next eligible draw completes signing');
          const eligible = Buffer.alloc(size);
          eligible.writeUInt8(1, size - 1);
          return eligible.toString('latin1');
        };

        const digest = forge.md.sha256.create().update(data.toString('latin1'));
        const signature = signer.sign(digest);
        assert.equal(draws, 2, 'signing discards the first draw and resamples');
        assert.ok(crypto.verify('sha256', data, publicKey, Buffer.from(signature, 'latin1')));
      }
    } finally {
      forge.random.getBytes = originalGetBytes;
    }
  },
};
