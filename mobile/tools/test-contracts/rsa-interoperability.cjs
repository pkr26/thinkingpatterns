const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const path = require('node:path');
const crypto = require('node:crypto');
const { validOperation } = require('./assert-valid.cjs');

function pairFor(root) {
  const forge = createRequire(path.join(root, 'package.json'))('node-forge');
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 1024, publicExponent: 65537 });
  return {
    forge, pair,
    publicKey: forge.pki.publicKeyFromPem(pair.publicKey.export({ type: 'spki', format: 'pem' })),
    privateKey: forge.pki.privateKeyFromPem(pair.privateKey.export({ type: 'pkcs8', format: 'pem' })),
  };
}

const message = Buffer.from('Offline signature interoperability — synthetic manifest', 'utf8');

exports.signing = {
  'signs with the public and private exponents when optional CRT factors are unavailable'(root) {
    const { forge, pair, privateKey } = pairFor(root);
    const minimal = forge.pki.rsa.setPrivateKey(privateKey.n, privateKey.e, privateKey.d);
    const digest = forge.md.sha256.create().update(message.toString('binary'));
    const signature = validOperation('a private exponent is sufficient to sign an ordinary message', () =>
      minimal.sign(digest));
    assert.ok(crypto.verify('sha256', message, pair.publicKey, Buffer.from(signature, 'binary')));
  },
  'signs with explicitly named PKCS#1 schemes that a separate provider verifies'(root) {
    const { forge, pair, privateKey } = pairFor(root);
    for (const name of ['RSASSA-PKCS1-V1_5', 'rsassa-pkcs1-v1_5']) {
      const digest = forge.md.sha256.create().update(message.toString('binary'));
      const signature = validOperation('the named PKCS#1 signer accepts a genuine SHA-256 digest', () =>
        privateKey.sign(digest, name));
      assert.ok(crypto.verify('sha256', message, pair.publicKey, Buffer.from(signature, 'binary')),
        'Node must verify the signature produced by the explicitly selected PKCS#1 scheme.');
    }
  },
  'interoperates with native RSA-PSS signing and verification in both directions'(root) {
    const { forge, pair, privateKey, publicKey } = pairFor(root);
    for (const saltLength of [8, 32]) {
      const scheme = () => forge.pss.create({
        md: forge.md.sha256.create(),
        mgf: forge.mgf.mgf1.create(forge.md.sha256.create()),
        saltLength,
      });
      const digest = () => forge.md.sha256.create().update(message.toString('binary'));
      const signature = validOperation('the documented PSS object signs a real message digest', () =>
        privateKey.sign(digest(), scheme()));
      assert.ok(crypto.verify('sha256', message, {
        key: pair.publicKey, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength,
      }, Buffer.from(signature, 'binary')), 'Native verifier must accept the requested salt length.');
      const native = crypto.sign('sha256', message, {
        key: pair.privateKey, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength,
      });
      assert.equal(validOperation('the documented PSS verifier accepts a native signature', () =>
        publicKey.verify(digest().digest().getBytes(), native.toString('binary'), scheme())), true);
    }
  },
};

exports.encryption = {
  'passes application-provided RSA encoding through the public-key API'(root) {
    const { pair, publicKey } = pairFor(root);
    const raw = Buffer.alloc(Math.ceil(pair.publicKey.asymmetricKeyDetails.modulusLength / 8));
    raw.write('synthetic application wire block', raw.length - 34);
    let encoded = 0;
    const result = validOperation('an application can supply its supported RSA encoding object', () =>
      publicKey.encrypt('interoperable document', {
        encode(input, key, isPublic) {
          encoded++;
          assert.equal(input, 'interoperable document');
          assert.equal(key, publicKey);
          assert.equal(isPublic, true);
          return raw.toString('binary');
        },
      }));
    assert.equal(encoded, 1);
    const expected = crypto.publicEncrypt({ key: pair.publicKey, padding: crypto.constants.RSA_NO_PADDING }, raw);
    assert.deepEqual(Buffer.from(result, 'binary'), expected);
  },
  'opens standards-compatible labeled ciphertext through both documented OAEP spellings'(root) {
    const { forge, pair, privateKey, publicKey } = pairFor(root);
    const plain = Buffer.from('offline envelope');
    const label = Buffer.from('public application label');
    const options = () => ({ md: forge.md.sha256.create(), label: label.toString('binary') });
    for (const name of ['RSA-OAEP', 'RSAES-OAEP']) {
      const encrypted = validOperation('the public OAEP scheme encrypts the same application bytes', () =>
        publicKey.encrypt(plain.toString('binary'), name, options()));
      assert.deepEqual(crypto.privateDecrypt({
        key: pair.privateKey, oaepHash: 'sha256', oaepLabel: label,
      }, Buffer.from(encrypted, 'binary')), plain);
      const native = crypto.publicEncrypt({ key: pair.publicKey, oaepHash: 'sha256', oaepLabel: label }, plain);
      const opened = validOperation('the private OAEP receiver opens a valid native ciphertext', () =>
        privateKey.decrypt(native.toString('binary'), name, options()));
      assert.deepEqual(Buffer.from(opened, 'binary'), plain);
    }
  },
};

exports.width = {
  'exchanges a modulus-width raw integer block with leading zeros in both directions'(root) {
    // The RSA primitive has a fixed-width wire representation even for small integers.
    // These are independent interoperability vectors, never encryption of application data.
    const { pair, privateKey, publicKey } = pairFor(root);
    const width = Math.ceil(pair.publicKey.asymmetricKeyDetails.modulusLength / 8);
    const one = Buffer.alloc(width);
    one[width - 1] = 1;
    const native = crypto.publicEncrypt({ key: pair.publicKey, padding: crypto.constants.RSA_NO_PADDING }, one);
    const encoded = validOperation('raw RSA emits a complete wire block', () =>
      publicKey.encrypt(one.toString('binary'), 'RAW'));
    assert.deepEqual(Buffer.from(encoded, 'binary'), native, 'Leading zero octets are part of the transmitted block.');
    const decoded = validOperation('raw RSA opens a complete native wire block', () =>
      privateKey.decrypt(native.toString('binary'), 'RAW'));
    assert.deepEqual(Buffer.from(decoded, 'binary'), one, 'The recipient must recover the full-width representation.');
  },
};

// Retained public compatibility entry points. The application-facing code uses
// key.encrypt/key.decrypt, but consumers of the installed package can call both.
exports.legacy = {
  'opens a native ciphertext through the documented legacy private decryption entry point'(root) {
    const { forge, pair, privateKey } = pairFor(root);
    const plain = Buffer.from('legacy API interoperability');
    const ciphertext = crypto.publicEncrypt({ key: pair.publicKey, padding: crypto.constants.RSA_PKCS1_PADDING }, plain);
    const opened = validOperation('legacy private decrypt returns its documented application bytes', () =>
      forge.pki.rsa.decrypt(ciphertext.toString('binary'), privateKey, false));
    assert.deepEqual(Buffer.from(opened, 'binary'), plain);
  },
  'encrypts valid data through the legacy public entry point for an independent native receiver'(root) {
    const { forge, pair, publicKey } = pairFor(root);
    const plain = Buffer.from('local interoperability only');
    const encrypted = validOperation('legacy public encrypt accepts a public key and type 2', () =>
      forge.pki.rsa.encrypt(plain.toString('binary'), publicKey, 2));
    const encoded = crypto.privateDecrypt({
      key: pair.privateKey, padding: crypto.constants.RSA_NO_PADDING,
    }, Buffer.from(encrypted, 'binary'));
    assert.ok(encoded.subarray(0, 2).equals(Buffer.from([0, 2])));
    const delimiter = encoded.indexOf(0, 2);
    assert.ok(delimiter >= 10);
    assert.deepEqual(encoded.subarray(delimiter + 1), plain);
  },
};
