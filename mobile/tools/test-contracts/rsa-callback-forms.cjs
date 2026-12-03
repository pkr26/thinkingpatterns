const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');
const path = require('node:path');
const { validOperation } = require('./assert-valid.cjs');

async function checkCallback(root, start, expectedExponent) {
  const forge = createRequire(path.join(root, 'package.json'))('node-forge');
  let accept, refuse, timer;
  const delivered = new Promise((resolve, reject) => { accept = resolve; refuse = reject; });
  // The native provider can call back while the invocation result is being checked.
  void delivered.catch(() => undefined);
  try {
    const returned = validOperation('the RSA generation callback overload starts', () =>
      start(forge.pki.rsa, (error, keyPair) => error ? refuse(error) : accept(keyPair)));
    assert.ok(!returned?.privateKey, 'callback generation must not return private key material as a synchronous result');
    const keyPair = await Promise.race([delivered, new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error('The public generation callback did not complete within the observation window.');
        error.code = 'ETIMEDOUT';
        reject(error);
      }, 2500);
    })]);
    const pem = forge.pki.publicKeyToPem(keyPair.publicKey);
    const native = crypto.createPublicKey(pem);
    assert.equal(native.asymmetricKeyDetails.modulusLength, 1024);
    assert.equal(native.asymmetricKeyDetails.publicExponent, expectedExponent);
  } finally {
    clearTimeout(timer);
  }
}

exports.explicitCallback = {
  'delivers an explicit exponent and callback through the three-argument public API'(root) {
    return checkCallback(root, (rsa, done) => rsa.generateKeyPair(1024, 3, done), 3n);
  },
};
exports.customSourceCallback = {
  'delivers a key from a supplied entropy source through the options callback API'(root) {
    const prng = { getBytesSync: size => crypto.randomBytes(size).toString('latin1') };
    return checkCallback(root, (rsa, done) => rsa.generateKeyPair({ bits: 1024, e: 17, prng }, done), 17n);
  },
};
