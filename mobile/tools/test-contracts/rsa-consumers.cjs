const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { createRequire } = require('node:module');
const { validOperation, validAsyncOperation } = require('./assert-valid.cjs');

function actualKeys(f) {
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
  const priv = validOperation('locally generated PKCS#8 imports', () =>
    f.pki.privateKeyFromPem(pair.privateKey.export({ type: 'pkcs8', format: 'pem' })),
  );
  const pub = validOperation('locally generated SPKI imports', () =>
    f.pki.publicKeyFromPem(pair.publicKey.export({ type: 'spki', format: 'pem' })),
  );
  return { pair, priv, pub };
}
exports.forge = {
  'recovers missing optional CRT parameters and signs the same message as the native private key'(
    root,
  ) {
    const f = createRequire(path.join(root, 'package.json'))('node-forge'),
      { pair, priv } = actualKeys(f);
    const plain = Buffer.from('reconstruct optional parameters');
    const expected = crypto.sign('sha256', plain, pair.privateKey);
    for (const omit of [['dP'], ['dQ'], ['qInv'], ['dP', 'dQ', 'qInv']]) {
      const args = ['n', 'e', 'd', 'p', 'q', 'dP', 'dQ', 'qInv'].map((k) =>
        omit.includes(k) ? undefined : priv[k],
      );
      const partial = f.pki.rsa.setPrivateKey(...args);
      const signed = validOperation(
        'an RSA key with supplied prime factors signs without the optional cached values',
        () => partial.sign(f.md.sha256.create().update(plain.toString())),
      );
      assert.deepEqual(Buffer.from(signed, 'binary'), expected);
      for (const field of omit) {
        assert.ok(partial[field], 'the reconstructed key exposes ' + field);
        assert.equal(partial[field].toString(16), priv[field].toString(16));
      }
    }
  },
  'accepts empty through maximum-length legitimate encryption messages and identifies an oversized application message'(
    root,
  ) {
    const f = createRequire(path.join(root, 'package.json'))('node-forge'),
      { pair, priv, pub } = actualKeys(f);
    for (const size of [0, 1, 9, 116, 117]) {
      const input = Buffer.alloc(size, 73),
        native = crypto.publicEncrypt(
          { key: pair.publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
          input,
        );
      const opened = validOperation(
        'the receiver opens the native ' + size + ' byte test message',
        () => priv.decrypt(native.toString('binary')),
      );
      assert.deepEqual(Buffer.from(opened, 'binary'), input);
      const c = validOperation('the sender encodes the ' + size + ' byte message', () =>
        pub.encrypt(input.toString('binary'), 'RSAES-PKCS1-V1_5'),
      );
      assert.equal(c.length, 128);
      assert.equal(
        validOperation('the matching private key recovers the encoded message', () =>
          priv.decrypt(c),
        ),
        input.toString('binary'),
      );
    }
    assert.throws(
      () => pub.encrypt('z'.repeat(118)),
      (e) => e.length === 118 && e.max === 117,
    );
  },
  'reads standard signed digests and exports positive ASN.1 integers in minimal DER form'(root) {
    const f = createRequire(path.join(root, 'package.json'))('node-forge'),
      { pair, pub } = actualKeys(f);
    for (const name of [
      'sha224',
      'sha256',
      'sha384',
      'sha512',
      'sha512-224',
      'sha512-256',
      'md5',
    ]) {
      if (!crypto.getHashes().includes(name)) continue;
      const text = Buffer.from('archived synthetic message'),
        md = crypto.createHash(name).update(text).digest('binary');
      const sig = crypto.sign(name, text, pair.privateKey);
      const verified = validOperation(
        'the public verifier reads an authentic native ' + name + ' signature',
        () => pub.verify(md, sig.toString('binary')),
      );
      assert.equal(verified, true, name);
    }
    const ec = crypto
      .generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      .publicKey.export({ type: 'spki', format: 'der' });
    const ecAsn = f.asn1.fromDer(ec.toString('binary'));
    assert.throws(
      () => f.pki.publicKeyFromAsn1(ecAsn),
      (e) => e.oid === '1.2.840.10045.2.1',
    );
    for (const hex of [
      '00',
      '01',
      '07',
      '08',
      '7f',
      '80',
      'ff',
      '0100',
      '07ff',
      '0800',
      '0fff',
      '1000',
      '7fff',
      '8000',
      'ffff',
      '010000',
      '07ffff',
      '080000',
      '0fffff',
    ]) {
      const big = new f.jsbn.BigInteger(hex, 16),
        e = new f.jsbn.BigInteger('3', 10);
      const ast = f.pki.publicKeyToRSAPublicKey(f.pki.rsa.setPublicKey(big, e));
      const unsigned = Buffer.from(hex, 'hex'),
        expected = unsigned[0] >= 128 ? Buffer.concat([Buffer.from([0]), unsigned]) : unsigned;
      assert.deepEqual(Buffer.from(ast.value[0].value, 'binary'), expected, hex);
    }
  },
  async 'falls back cleanly when a host exposes only part of a cryptographic provider'(root) {
    const f = createRequire(path.join(root, 'package.json'))('node-forge'),
      wasNode = f.util.isNodejs,
      original = f.util.globalScope;
    const unsupported = () => {
      throw new Error('partial provider should not be used');
    };
    try {
      f.util.isNodejs = false;
      for (const scope of [
        {},
        { crypto: {} },
        { crypto: { subtle: {} } },
        { crypto: { subtle: { generateKey: unsupported } } },
        { crypto: { subtle: { exportKey: unsupported } } },
        { msCrypto: {} },
        { msCrypto: { subtle: { generateKey: unsupported } } },
        { msCrypto: { subtle: { exportKey: unsupported } } },
      ]) {
        f.util.globalScope = scope;
        const pair = await validAsyncOperation(
          'an incomplete host provider falls back to key generation',
          () =>
            new Promise((resolve, reject) => {
              const timer = setTimeout(() => {
                const error = new Error('key callback deadline');
                error.code = 'ETIMEDOUT';
                reject(error);
              }, 1800);
              try {
                f.pki.rsa.generateKeyPair(512, 65537, (err, result) => {
                  clearTimeout(timer);
                  if (err) reject(err);
                  else resolve(result);
                });
              } catch (err) {
                clearTimeout(timer);
                reject(err);
              }
            }),
        );
        assert.ok(pair?.publicKey && pair?.privateKey);
        assert.equal(pair.publicKey.n.bitLength(), 512);
        const signed = validOperation('the generated fallback private key is usable', () =>
          pair.privateKey.sign(f.md.sha256.create().update('fallback')),
        );
        assert.equal(
          crypto.verify(
            'sha256',
            Buffer.from('fallback'),
            f.pki.publicKeyToPem(pair.publicKey),
            Buffer.from(signed, 'binary'),
          ),
          true,
        );
      }
    } finally {
      f.util.isNodejs = wasNode;
      f.util.globalScope = original;
    }
  },
};
