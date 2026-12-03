const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { createRequire } = require('node:module');
const { validOperation } = require('./assert-valid.cjs');

function imported(root) {
  const local = createRequire(path.join(root, 'package.json'));
  const forge = validOperation('the installed public Forge module loads', () => local('node-forge'));
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 1024, publicExponent: 65537 });
  const pk = validOperation('Forge reads the genuine native SPKI key', () =>
    forge.pki.publicKeyFromPem(pair.publicKey.export({ type: 'spki', format: 'pem' })));
  const sk = validOperation('Forge reads the genuine native PKCS8 key', () =>
    forge.pki.privateKeyFromPem(pair.privateKey.export({ type: 'pkcs8', format: 'pem' })));
  return { forge, pair, pk, sk };
}

exports.formats = {
  'accepts canonical two-prime PKCS1 and PKCS8 private keys from the operating system'(root) {
    const { forge, pair } = imported(root);
    const expected = pair.privateKey.export({ format: 'jwk' });
    for (const type of ['pkcs1', 'pkcs8']) {
      const native = pair.privateKey.export({ type, format: 'der' });
      const rebuilt = validOperation('a genuine two-prime original from Node imports all RSA fields', () => {
        const original = forge.asn1.fromDer(native.toString('latin1'));
        const key = forge.pki.privateKeyFromAsn1(original);
        return crypto.createPrivateKey(forge.pki.privateKeyToPem(key)).export({ format: 'jwk' });
      });
      for (const field of ['n', 'e', 'd', 'p', 'q', 'dp', 'dq', 'qi']) {
        assert.equal(rebuilt[field], expected[field], 'the independent native key field ' + field + ' round trips');
      }
    }
  },
  'accepts valid native signatures and distinguishes different message digests'(root) {
    const { pk, pair } = imported(root);
    const data = Buffer.from('synthetic supported certificate signature');
    for (const name of ['md5', 'sha1', 'sha224', 'sha256', 'sha384', 'sha512', 'sha512-224', 'sha512-256']) {
      const original = crypto.createHash(name).update(data).digest('latin1');
      const different = crypto.createHash(name).update(data).update('second ordinary file').digest('latin1');
      const signature = crypto.sign(name, data, pair.privateKey).toString('latin1');
      assert.equal(validOperation('verifier accepts an ordinary native ' + name + ' signature', () =>
        pk.verify(original, signature)), true);
      assert.equal(validOperation('verifier compares the supplied ' + name + ' digest to the signed content', () =>
        pk.verify(different, signature, 'RSASSA-PKCS1-V1_5', {})), false);
    }
  },
  'preserves empty, binary and maximum-length application payloads through valid RSAES ciphertexts'(root) {
    const { pk, sk, pair } = imported(root);
    const width = Math.ceil(pair.publicKey.asymmetricKeyDetails.modulusLength / 8);
    for (const plain of [Buffer.alloc(0), Buffer.from([0, 1, 0, 255]), Buffer.alloc(width - 11, 73)]) {
      const ciphertext = crypto.publicEncrypt({ key: pair.publicKey, padding: crypto.constants.RSA_PKCS1_PADDING }, plain);
      assert.deepEqual(Buffer.from(validOperation('valid independently encrypted payload is recoverable', () =>
        sk.decrypt(ciphertext.toString('latin1'), 'RSAES-PKCS1-V1_5')), 'latin1'), plain);
      const produced = validOperation('the supported public encryptor accepts the valid data length', () =>
        pk.encrypt(plain.toString('latin1'), 'RSAES-PKCS1-V1_5'));
      const block = crypto.privateDecrypt({ key: pair.privateKey, padding: crypto.constants.RSA_NO_PADDING }, Buffer.from(produced, 'latin1'));
      assert.deepEqual(block.subarray(0, 2), Buffer.from([0, 2]));
      const separator = block.indexOf(0, 2);
      assert.equal(separator, width - plain.length - 1);
      assert.deepEqual(block.subarray(separator + 1), plain);
    }
  },
  'preserves empty and maximum-length payloads for the documented NONE signature format'(root) {
    const { pk, sk, pair } = imported(root);
    const width = Math.ceil(pair.publicKey.asymmetricKeyDetails.modulusLength / 8);
    for (const plain of [Buffer.alloc(0), Buffer.from('api compatibility'), Buffer.alloc(width - 11, 53)]) {
      const signature = validOperation('the documented NONE scheme signs a supported payload length', () =>
        sk.sign(plain.toString('latin1'), 'NONE'));
      assert.deepEqual(Buffer.from(signature, 'latin1'), crypto.privateEncrypt({ key: pair.privateKey, padding: crypto.constants.RSA_PKCS1_PADDING }, plain));
      assert.equal(validOperation('the public verifier accepts its matching valid NONE signature', () =>
        pk.verify(plain.toString('latin1'), signature, 'NONE')), true);
    }
  },
};

exports.randomizedEncryption = {
  'randomizes successive public-key ciphertexts for the same supported plaintext'(root) {
    const { pk, sk } = imported(root);
    const input = 'repeated synthetic authoring message';
    const ciphertexts = Array.from({ length: 3 }, () => validOperation('ordinary RSAES public encryption', () =>
      pk.encrypt(input, 'RSAES-PKCS1-V1_5')));
    for (const ciphertext of ciphertexts) {
      assert.equal(validOperation('a valid repeatedly encrypted message recovers the original text', () => sk.decrypt(ciphertext)), input);
    }
    assert.equal(new Set(ciphertexts).size, ciphertexts.length, 'each ciphertext uses fresh random padding');
  },
};
