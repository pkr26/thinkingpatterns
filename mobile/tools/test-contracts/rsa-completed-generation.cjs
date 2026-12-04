const assert = require('node:assert/strict');
const { createHash, createPublicKey } = require('node:crypto');
const { createRequire } = require('node:module');
const path = require('node:path');
const { specimenEntropy } = require('./rsa-test-entropy.cjs');

exports.completedGeneration = {
  'keeps the completed key-pair handle when a readiness observer polls the finished generation again'(root) {
    const forge = createRequire(path.join(root, 'package.json'))('node-forge');
    const modulusLength = 1024;
    const state = forge.pki.rsa.createKeyPairGenerationState(modulusLength, 65537, {
      prng: specimenEntropy('completed key-pair handle'),
    });
    const deadline = performance.now() + 10_000;
    while (!forge.pki.rsa.stepKeyPairGenerationState(state, 20)) {
      if (performance.now() > deadline) throw Error('Generation did not complete before the test deadline');
    }
    const pair = state.keys;
    const key = createPublicKey(forge.pki.publicKeyToPem(pair.publicKey));
    assert.equal(key.asymmetricKeyDetails.modulusLength, modulusLength);
    const fingerprint = createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex');
    const keyRecords = new WeakMap([[pair, fingerprint]]);
    assert.equal(forge.pki.rsa.stepKeyPairGenerationState(state, 20), true);
    assert.equal(keyRecords.get(state.keys), fingerprint, 'a repeated completion poll preserves the consumer’s generated-key record');
  },
};
