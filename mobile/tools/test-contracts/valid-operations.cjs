const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { createRequire } = require('node:module');

const { validOperation } = require('./assert-valid.cjs');

exports.forge = {
  'imports locally generated valid PEM keys and exports DER readable by the independent crypto provider'(
    root,
  ) {
    const f = createRequire(path.join(root, 'package.json'))('node-forge');
    const native = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
    const pkcs1 = native.privateKey.export({ format: 'pem', type: 'pkcs1' });
    const pkcs8 = native.privateKey.export({ format: 'pem', type: 'pkcs8' });
    const publicPem = native.publicKey.export({ format: 'pem', type: 'spki' });
    for (const pem of [pkcs1, pkcs8]) {
      const priv = validOperation('Forge imports a valid private RSA key', () =>
        f.pki.privateKeyFromPem(pem),
      );
      const raw = validOperation('Forge returns a DER-encodable PKCS#1 private key', () =>
        f.asn1.toDer(f.pki.privateKeyToRSAPrivateKey(priv)).getBytes(),
      );
      const read = validOperation('Node imports the DER returned by Forge', () =>
        crypto.createPrivateKey({ key: Buffer.from(raw, 'binary'), format: 'der', type: 'pkcs1' }),
      );
      assert.deepEqual(read.export({ format: 'jwk' }), native.privateKey.export({ format: 'jwk' }));
      const encoded = validOperation(
        'Forge returns importable PKCS#8 from an existing RSA private key',
        () => f.asn1.toDer(f.pki.wrapRsaPrivateKey(f.pki.privateKeyToAsn1(priv))).getBytes(),
      );
      const readWrapped = validOperation('Node opens the exported PKCS#8 document', () =>
        crypto.createPrivateKey({
          key: Buffer.from(encoded, 'binary'),
          format: 'der',
          type: 'pkcs8',
        }),
      );
      assert.deepEqual(
        readWrapped.export({ format: 'jwk' }),
        native.privateKey.export({ format: 'jwk' }),
      );
    }
    const pub = validOperation('Forge imports a valid public RSA key', () =>
      f.pki.publicKeyFromPem(publicPem),
    );
    for (const [format, serialize] of [
      ['spki', f.pki.publicKeyToAsn1],
      ['pkcs1', f.pki.publicKeyToRSAPublicKey],
    ]) {
      const der = validOperation('Forge serializes a public RSA key in ' + format, () =>
        f.asn1.toDer(serialize(pub)).getBytes(),
      );
      const nodeKey = validOperation('Node opens the exported ' + format + ' document', () =>
        crypto.createPublicKey({ format: 'der', type: format, key: Buffer.from(der, 'binary') }),
      );
      assert.deepEqual(
        nodeKey.export({ format: 'jwk' }),
        native.publicKey.export({ format: 'jwk' }),
      );
    }
  },
  'accepts standard ciphertext and authentic signatures produced by independent local keys'(root) {
    const f = createRequire(path.join(root, 'package.json'))('node-forge');
    const native = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
    const privatePem = native.privateKey.export({ format: 'pem', type: 'pkcs1' }),
      publicPem = native.publicKey.export({ format: 'pem', type: 'spki' });
    const priv = validOperation('valid private key imports', () =>
      f.pki.privateKeyFromPem(privatePem),
    );
    const pub = validOperation('valid public key imports', () => f.pki.publicKeyFromPem(publicPem));
    const text = 'benign package round trip',
      nativeCipher = crypto.publicEncrypt(
        { key: native.publicKey, oaepHash: 'sha1' },
        Buffer.from(text),
      );
    const actual = validOperation(
      'the RSAES-OAEP consumer accepts independently produced ciphertext',
      () => priv.decrypt(nativeCipher.toString('binary'), 'RSAES-OAEP'),
    );
    assert.equal(actual, text);
    const produced = validOperation('Forge generates a ciphertext from ordinary input', () =>
      pub.encrypt(text, 'rsa-oaep'),
    );
    const opened = validOperation('the independent receiver opens the produced OAEP message', () =>
      crypto.privateDecrypt(
        { key: native.privateKey, oaepHash: 'sha1' },
        Buffer.from(produced, 'binary'),
      ),
    );
    assert.equal(opened.toString(), text);
    const legacy = validOperation('the default encoder accepts its short plaintext', () =>
      pub.encrypt(text),
    );
    assert.equal(
      validOperation('the matching private key opens a default encoded message', () =>
        priv.decrypt(legacy),
      ),
      text,
    );
    const nativeSignature = crypto.sign('sha256', Buffer.from(text), native.privateKey);
    const digest = crypto.createHash('sha256').update(text).digest('binary');
    assert.equal(
      validOperation('the public key verifies a correctly signed original message', () =>
        pub.verify(digest, nativeSignature.toString('binary')),
      ),
      true,
    );
    const signed = validOperation('the private key signs a supported digest', () =>
      priv.sign(f.md.sha256.create().update(text)),
    );
    assert.equal(
      crypto.verify('sha256', Buffer.from(text), native.publicKey, Buffer.from(signed, 'binary')),
      true,
    );
  },
};
exports.braces = {
  'accepts a shallow supported pattern through each public operation'(root) {
    const b = createRequire(path.join(root, 'package.json'))('braces');
    const pattern = 'out/{a,{b,c}}/{01..03}';
    const ast = validOperation('a shallow valid pattern parses', () => b.parse(pattern));
    assert.equal(
      validOperation('the parsed pattern can be stringified', () => b.stringify(ast)),
      pattern,
    );
    const compiled = validOperation('the parsed pattern compiles to ordinary regex source', () =>
      b.compile(ast),
    );
    assert.ok(new RegExp('^(?:' + compiled + ')$').test('out/c/03'));
    const paths = validOperation('a small finite set of choices can be expanded', () =>
      b.expand(pattern),
    );
    assert.deepEqual(
      paths,
      ['a', 'b', 'c'].flatMap((x) => ['01', '02', '03'].map((n) => 'out/' + x + '/' + n)),
    );
  },
};
exports.babel = {
  'compiles and runs static version and origin expressions in a valid application module'(root) {
    const req = createRequire(path.join(root, 'package.json'));
    const compiler = req('@babel/core'),
      version = req('./package.json').version,
      config = req('./babel.config.cjs');
    const original = process.env.MINDPATTERN_API_ORIGIN;
    process.env.MINDPATTERN_API_ORIGIN = 'https://app.fathom.health';
    try {
      const source =
        'const details={ __APP_VERSION__: "key" }; [details.__APP_VERSION__, __APP_VERSION__, __API_ORIGIN__]';
      const code = validOperation(
        'Babel transforms value reads and literal property keys',
        () =>
          compiler.transformSync(source, {
            configFile: false,
            babelrc: false,
            plugins: config.plugins,
          }).code,
      );
      const values = validOperation('the emitted JavaScript resolves both release constants', () =>
        require('node:vm').runInNewContext(code),
      );
      assert.deepEqual(Array.from(values), ['key', version, 'https://app.fathom.health']);
    } finally {
      if (original === undefined) delete process.env.MINDPATTERN_API_ORIGIN;
      else process.env.MINDPATTERN_API_ORIGIN = original;
    }
  },
};
