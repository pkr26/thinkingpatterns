const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { createRequire } = require('node:module');

function installed(root, name) {
  return createRequire(path.join(root, 'package.json'))(name);
}

function exampleKeys(root) {
  const forge = installed(root, 'node-forge');
  const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 1024, publicExponent: 65537 });
  const priv = forge.pki.privateKeyFromPem(
    keys.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  );
  const pub = forge.pki.publicKeyFromPem(keys.publicKey.export({ type: 'spki', format: 'pem' }));
  return { forge, keys, priv, pub };
}

function publicComponents(key) {
  const { n, e } = key.export({ format: 'jwk' });
  return { n, e };
}

function checkGenerated(forge, pair, bits, exponent) {
  assert.ok(
    pair?.publicKey && pair?.privateKey,
    'generating a key returns both public and private material',
  );
  const priv = crypto.createPrivateKey(forge.pki.privateKeyToPem(pair.privateKey));
  const pub = crypto.createPublicKey(forge.pki.publicKeyToPem(pair.publicKey));
  assert.deepEqual(publicComponents(crypto.createPublicKey(priv)), publicComponents(pub));
  assert.equal(pub.asymmetricKeyDetails.modulusLength, bits);
  assert.equal(pub.asymmetricKeyDetails.publicExponent, BigInt(exponent));
}

exports.forge = {
  'exports PKCS#1 and wrapped ASN.1 keys that Node imports without changing any RSA components'(
    root,
  ) {
    const { forge: f, keys, pub, priv } = exampleKeys(root);
    const der = (obj) => Buffer.from(f.asn1.toDer(obj).getBytes(), 'binary');
    const pki = f.pki;
    const privateAsn = pki.privateKeyToRSAPrivateKey(priv);
    for (const [type, obj] of [
      ['pkcs1', privateAsn],
      ['pkcs8', pki.wrapRsaPrivateKey(privateAsn)],
    ]) {
      const imported = crypto.createPrivateKey({ format: 'der', type, key: der(obj) });
      assert.deepEqual(
        imported.export({ format: 'jwk' }),
        keys.privateKey.export({ format: 'jwk' }),
      );
      const fromForge = pki.privateKeyFromAsn1(obj);
      assert.deepEqual(
        crypto.createPrivateKey(pki.privateKeyToPem(fromForge)).export({ format: 'jwk' }),
        keys.privateKey.export({ format: 'jwk' }),
      );
    }
    for (const [type, obj] of [
      ['pkcs1', pki.publicKeyToRSAPublicKey(pub)],
      ['spki', pki.publicKeyToSubjectPublicKeyInfo(pub)],
    ]) {
      const imported = crypto.createPublicKey({ format: 'der', type, key: der(obj) });
      assert.deepEqual(publicComponents(imported), publicComponents(keys.publicKey));
      const roundtrip = pki.publicKeyFromAsn1(obj);
      assert.deepEqual(
        publicComponents(crypto.createPublicKey(pki.publicKeyToPem(roundtrip))),
        publicComponents(keys.publicKey),
      );
    }
  },
  'interoperates with Node for OAEP encryption and decryption in both directions'(root) {
    const { keys, priv, pub } = exampleKeys(root);
    const plain = Buffer.from('package interoperability');
    const options = { oaepHash: 'sha1', padding: crypto.constants.RSA_PKCS1_OAEP_PADDING };
    const encrypted = pub.encrypt(plain.toString('binary'), 'rsa-oaep');
    assert.equal(encrypted.length, 128);
    assert.deepEqual(
      crypto.privateDecrypt({ ...options, key: keys.privateKey }, Buffer.from(encrypted, 'binary')),
      plain,
    );
    const nodeCipher = crypto.publicEncrypt({ ...options, key: keys.publicKey }, plain);
    assert.equal(
      priv.decrypt(nodeCipher.toString('binary'), 'RSAES-OAEP'),
      plain.toString('binary'),
    );
    assert.equal(priv.decrypt(pub.encrypt('message')), 'message');
    assert.throws(() => pub.encrypt('message', 'not-a-scheme'), /unsupported/i);
    assert.throws(() => priv.decrypt(encrypted, 'not-a-scheme'), /unsupported/i);
  },
  'verifies SHA-256 signatures with independent Node keys and private keys with no CRT parameters'(
    root,
  ) {
    const { forge, keys, priv, pub } = exampleKeys(root);
    const plain = Buffer.from('package signature interoperability');
    const digest = () => forge.md.sha256.create().update(plain.toString('binary'));
    const signature = crypto.sign('sha256', plain, keys.privateKey);
    assert.equal(pub.verify(digest().digest().getBytes(), signature.toString('binary')), true);
    const minimal = forge.pki.rsa.setPrivateKey(priv.n, priv.e, priv.d);
    for (const key of [priv, minimal]) {
      const bytes = Buffer.from(key.sign(digest()), 'binary');
      assert.equal(bytes.length, 128);
      assert.equal(crypto.verify('sha256', plain, keys.publicKey, bytes), true);
      assert.deepEqual(bytes, signature);
    }
  },
  'honors synchronous and asynchronous RSA generation options'(root) {
    const f = installed(root, 'node-forge');
    checkGenerated(f, f.pki.rsa.generateKeyPair({ bits: 1024, e: 3 }), 1024, 3);
    return new Promise((resolve, reject) => {
      f.pki.rsa.generateKeyPair(1024, 65537, (err, pair) => {
        if (err) return reject(err);
        try {
          checkGenerated(f, pair, 1024, 65537);
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
  },
  'uses the requested incremental key size, exponent and random-byte provider'(root) {
    const f = installed(root, 'node-forge');
    const prng = {
      getBytesSync(size) {
        return Buffer.alloc(size, 178).toString('binary');
      },
    };
    const state = f.pki.rsa.createKeyPairGenerationState('513', 3, { prng });
    assert.equal(state.bits, 513);
    assert.equal(state.e.toString(10), '3');
    assert.equal(state.keys, null);
    assert.equal(state.pBits, 257);
    assert.equal(state.qBits, 256);
    const bytes = [0, 0, 0, 0];
    state.rng.nextBytes(bytes);
    assert.deepEqual(bytes, [178, 178, 178, 178]);
    assert.throws(
      () => f.pki.rsa.createKeyPairGenerationState(512, 3, { algorithm: 'unknown' }),
      /algorithm/i,
    );
    const state2 = f.pki.rsa.createKeyPairGenerationState(512, 65537);
    assert.equal(f.pki.rsa.stepKeyPairGenerationState(state2, 0), true);
    checkGenerated(f, state2.keys, 512, 65537);
  },
};

exports.braces = {
  'expands nested selections, stepped ranges, empty alternatives and literal braces'(root) {
    const b = installed(root, 'braces');
    for (const [pattern, expected] of [
      ['{a,{b,c}}/{d,e}', ['a/d', 'a/e', 'b/d', 'b/e', 'c/d', 'c/e']],
      ['x{01..05..2}y', ['x01y', 'x03y', 'x05y']],
      ['{d..a}', ['d', 'c', 'b', 'a']],
      ['a{,b,}z', ['az', 'abz', 'az']],
      ['x{a}y', ['x{a}y']],
      ['x{}y', ['x{}y']],
      ['{a,b}{1,2}', ['a1', 'a2', 'b1', 'b2']],
      ['${name}', ['${name}']],
    ])
      assert.deepEqual(b.expand(pattern), expected, pattern);
    assert.deepEqual(b.expand('{,a,a}', { noempty: true, nodupes: true }), ['a']);
    assert.throws(() => b.expand('{1..6}', { rangeLimit: 3 }), /range limit/);
    assert.deepEqual(b.expand('{1..3}', { rangeLimit: 3 }), ['1', '2', '3']);
  },
  'compiles public patterns with escaped punctuation, nested alternatives and exact range membership'(
    root,
  ) {
    const b = installed(root, 'braces');
    for (const [input, valid, invalid] of [
      ['file{01..03}.js', ['file01.js', 'file02.js', 'file03.js'], ['file1.js', 'file04.js']],
      ['x{a,{bc,d}}z', ['xaz', 'xbcz', 'xdz'], ['xbz', 'xez']],
      ['v{a..c}', ['va', 'vb', 'vc'], ['v0', 'vd']],
    ]) {
      const compiled = new RegExp('^(?:' + b.compile(input) + ')$');
      for (const text of valid) assert.equal(compiled.test(text), true, input + ' matches ' + text);
      for (const text of invalid)
        assert.equal(compiled.test(text), false, input + ' excludes ' + text);
    }
    assert.equal(b.compile('{a,b}'), '(a|b)');
    assert.equal(b.compile('{a}', { escapeInvalid: true }), '\\{a\\}');
  },
  'preserves quoted, escaped, unbalanced and grouped text through the public AST API'(root) {
    const b = installed(root, 'braces');
    for (const input of [
      'root/(foo)/{a,b}',
      'q[abc]x',
      'pre{open',
      'x{1..3}y',
      'x{foo}z',
      'a{b,c}d',
      '{a,{b,c}}',
      'x]y',
    ]) {
      const ast = b.parse(input);
      assert.equal(ast.type, 'root');
      assert.equal(b.stringify(ast), input === 'x]y' ? 'x\\]y' : input, input);
    }
    assert.equal(b.stringify(b.parse('a\\,b', { keepEscaping: true })), 'a\\,b');
    assert.equal(b.stringify(b.parse('a"b,c"d', { keepQuotes: true })), 'a"b,c"d');
    assert.equal(b.stringify(b.parse('a\uFEFFb\u00A0c')), 'abc');
    const ast = b.parse('{a,b}');
    const brace = ast.nodes.find((node) => node.type === 'brace');
    assert.ok(brace);
    assert.equal(brace.parent, ast);
    assert.deepEqual(
      brace.nodes.map((n) => [n.type, n.value]),
      [
        ['open', '{'],
        ['text', 'a'],
        ['comma', ','],
        ['text', 'b'],
        ['close', '}'],
      ],
    );
    assert.equal(brace.commas, 1);
  },
  'applies the caller depth budget at the boundary for string and parsed inputs'(root) {
    const b = installed(root, 'braces');
    for (const method of ['parse', 'compile', 'expand', 'stringify']) {
      assert.doesNotThrow(() => b[method]('x{a,b}y', { maxDepth: 1 }));
      assert.throws(() => b[method]('x{a,{b,c}}y', { maxDepth: 1 }), /exceeds max depth/);
    }
    for (const method of ['compile', 'expand', 'stringify']) {
      assert.throws(() => b[method](b.parse('x{a,{b,c}}y'), { maxDepth: 1 }), /exceeds max depth/);
    }
  },
};
