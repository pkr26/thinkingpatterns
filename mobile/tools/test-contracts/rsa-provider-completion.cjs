const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { createRequire } = require('node:module');
const { validAsyncOperation } = require('./assert-valid.cjs');

exports.nodeProviderOutcome = {
  async 'forwards a provider refusal exactly once without throwing back into the Node completion callback'(root) {
    const forge = createRequire(path.join(root, 'package.json'))('node-forge');
    const refusal = new Error('The local authoring key provider is unavailable.');
    const previous = crypto.generateKeyPair;
    let providerRunnable, delivered = [];
    try {
      crypto.generateKeyPair = (_type, _options, completed) => {
        providerRunnable = () => completed(refusal);
      };
      forge.pki.rsa.generateKeyPair(1024, 65537, (error, pair) => delivered.push([error, pair]));
      assert.equal(typeof providerRunnable, 'function');
      await new Promise(resolve => setImmediate(resolve));
      assert.doesNotThrow(providerRunnable, 'the provider can finish its refusal normally');
      assert.deepEqual(delivered, [[refusal, undefined]]);
    } finally {
      crypto.generateKeyPair = previous;
    }
  },
};

exports.webProviderOutcome = {
  async 'delivers exactly one usable key or provider error before the WebCrypto adapter settles'(root) {
    const forge = createRequire(path.join(root, 'package.json'))('node-forge');
    const wasNode = forge.util.isNodejs;
    const subtle = crypto.webcrypto.subtle;
    const original = Object.getOwnPropertyDescriptor(subtle, 'exportKey');
    const refusal = new Error('The local host denied private key export.');
    try {
      forge.util.isNodejs = false;
      for (const denyExport of [false, true]) {
        if (denyExport) {
          Object.defineProperty(subtle, 'exportKey', { configurable: true, value: () => Promise.reject(refusal) });
        }
        const calls = [];
        const pending = forge.pki.rsa.generateKeyPair(1024, 65537, (error, pair) => calls.push([error, pair]));
        await validAsyncOperation('the adapter completes after forwarding the provider result', () => pending);
        assert.equal(calls.length, 1, 'the public callback must receive the settled provider outcome exactly once');
        const [[error, pair]] = calls;
        if (denyExport) {
          assert.equal(error, refusal);
          assert.equal(pair, undefined);
        } else {
          assert.ifError(error);
          const key = crypto.createPublicKey(forge.pki.publicKeyToPem(pair.publicKey));
          assert.equal(key.asymmetricKeyDetails.modulusLength, 1024);
          assert.equal(key.asymmetricKeyDetails.publicExponent, 65537n);
        }
      }
    } finally {
      if (original) Object.defineProperty(subtle, 'exportKey', original);
      else delete subtle.exportKey;
      forge.util.isNodejs = wasNode;
    }
  },
};
