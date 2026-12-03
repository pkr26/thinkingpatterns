const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { createRequire } = require('node:module');
const { validOperation, validAsyncOperation, expectProviderError } = require('./assert-valid.cjs');
const local = (root, name) => createRequire(path.join(root, 'package.json'))(name);

function callbackOperation(start) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new Error('Key-generation provider did not complete its callback');
      error.code = 'ETIMEDOUT';
      reject(error);
    }, 1800);
    try {
      start((err, result) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(result);
      });
    } catch (error) {
      clearTimeout(timer);
      reject(error);
    }
  });
}

function assertPair(forge, pair, bits, exponent) {
  assert.ok(pair && pair.publicKey && pair.privateKey);
  const privateKey = crypto.createPrivateKey(forge.pki.privateKeyToPem(pair.privateKey));
  const publicKey = crypto.createPublicKey(forge.pki.publicKeyToPem(pair.publicKey));
  assert.equal(publicKey.asymmetricKeyDetails.modulusLength, bits);
  assert.equal(publicKey.asymmetricKeyDetails.publicExponent, BigInt(exponent));
  const digest = forge.md.sha256.create().update('independent key pair');
  const signature = validOperation('the generated private key can sign', () =>
    pair.privateKey.sign(digest),
  );
  assert.equal(
    crypto.verify(
      'sha256',
      Buffer.from('independent key pair'),
      publicKey,
      Buffer.from(signature, 'binary'),
    ),
    true,
  );
  const fromPrivate = crypto.createPublicKey(privateKey);
  assert.deepEqual(fromPrivate.export({ format: 'jwk' }), publicKey.export({ format: 'jwk' }));
}
exports.forge = {
  async 'generates and exports signing keys through the WebCrypto provider when Node APIs are unavailable'(
    root,
  ) {
    const f = local(root, 'node-forge'),
      originalScope = f.util.globalScope,
      isNode = f.util.isNodejs;
    try {
      const calls = [];
      const subtle = {
        async generateKey(parameters, extractable, usages) {
          calls.push([
            'generateKey',
            parameters.name,
            parameters.modulusLength,
            Array.from(parameters.publicExponent),
            parameters.hash.name,
            extractable,
            usages,
          ]);
          return crypto.webcrypto.subtle.generateKey(parameters, extractable, usages);
        },
        async exportKey(format, key) {
          calls.push(['exportKey', format, key.type]);
          return crypto.webcrypto.subtle.exportKey(format, key);
        },
      };
      f.util.isNodejs = false;
      f.util.globalScope = { crypto: { subtle } };
      const pair = await validAsyncOperation('WebCrypto generates a usable signing pair', () =>
        callbackOperation((done) => f.pki.rsa.generateKeyPair({ bits: 1024, e: 65537 }, done)),
      );
      assertPair(f, pair, 1024, 65537);
      assert.deepEqual(calls, [
        ['generateKey', 'RSASSA-PKCS1-v1_5', 1024, [1, 0, 1], 'SHA-256', true, ['sign', 'verify']],
        ['exportKey', 'pkcs8', 'private'],
      ]);
      const failure = new Error('test provider unavailable');
      for (const phase of ['generateKey', 'exportKey']) {
        const original = subtle[phase];
        subtle[phase] = async () => {
          throw failure;
        };
        try {
          await expectProviderError(
            () => callbackOperation((done) => f.pki.rsa.generateKeyPair(1024, done)),
            failure,
          );
        } finally {
          subtle[phase] = original;
        }
      }
    } finally {
      f.util.globalScope = originalScope;
      f.util.isNodejs = isNode;
    }
  },
  async 'generates valid keys with an application RNG, custom exponent, worker options and both callback forms'(
    root,
  ) {
    const f = local(root, 'node-forge'),
      rsa = f.pki.rsa,
      old = f.options.usePureJavaScript,
      prime = f.prime.generateProbablePrime;
    let supplied = 0;
    const prng = {
      getBytesSync(n) {
        supplied += n;
        return crypto.randomBytes(n).toString('binary');
      },
    };
    const calls = [];
    const options = {
      bits: 512,
      e: 17,
      workers: 1,
      workLoad: 12,
      workerScript: 'consumer-worker.js',
      prng,
    };
    try {
      f.options.usePureJavaScript = true;
      f.prime.generateProbablePrime = function (bits, config, done) {
        calls.push({ bits, algorithm: config.algorithm, prng: config.prng });
        return prime.call(this, bits, config, done);
      };
      assertPair(
        f,
        await validAsyncOperation(
          'the options-only callback accepts a working random provider',
          () => callbackOperation((done) => rsa.generateKeyPair(options, done)),
        ),
        512,
        17,
      );
      assertPair(
        f,
        await validAsyncOperation('the positional callback accepts the supplied options', () =>
          callbackOperation((done) => rsa.generateKeyPair(512, options, done)),
        ),
        512,
        17,
      );
      assert.ok(supplied > 0);
      assert.ok(calls.length >= 4);
      for (const call of calls) {
        assert.equal(call.bits, 256);
        assert.equal(call.prng, prng);
        assert.deepEqual(call.algorithm, {
          name: 'PRIMEINC',
          options: { workers: 1, workLoad: 12, workerScript: 'consumer-worker.js' },
        });
      }
      const failure = new Error('random provider unavailable');
      f.prime.generateProbablePrime = (_bits, _cfg, done) => done(failure);
      await expectProviderError(
        () => callbackOperation((done) => rsa.generateKeyPair(options, done)),
        failure,
      );
      f.prime.generateProbablePrime = prime;
      for (const getPair of [
        () => rsa.generateKeyPair(512, 17),
        () => rsa.generateKeyPair(512, { e: 17 }),
        () => rsa.generateKeyPair(512, 17, { prng }),
      ])
        assertPair(
          f,
          validOperation(
            'the pure JavaScript generator returns a usable 512-bit test key',
            getPair,
          ),
          512,
          17,
        );
    } finally {
      f.prime.generateProbablePrime = prime;
      f.options.usePureJavaScript = old;
    }
  },
  'supports public encoding aliases, custom encryption schemes and standard signatures across digest algorithms'(
    root,
  ) {
    const f = local(root, 'node-forge');
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
    const priv = f.pki.privateKeyFromPem(keys.privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const pub = f.pki.publicKeyFromPem(keys.publicKey.export({ type: 'spki', format: 'pem' }));
    const payload = Buffer.alloc(128);
    payload.write('test-vector', 105);
    const plain = payload.toString('binary');
    const expected = crypto
      .publicEncrypt({ key: keys.publicKey, padding: crypto.constants.RSA_NO_PADDING }, payload)
      .toString('binary');
    for (const scheme of ['RAW', 'none', 'null', null]) {
      assert.equal(
        validOperation('the public key supports raw mode ' + scheme, () =>
          pub.encrypt(plain, scheme),
        ),
        expected,
      );
      assert.equal(
        validOperation('the private key supports raw mode ' + scheme, () =>
          priv.decrypt(expected, scheme),
        ),
        plain,
      );
    }
    const records = [];
    const encoded = pub.encrypt('message', {
      encode(input, key, publicSide) {
        records.push([input, key === pub, publicSide]);
        return plain;
      },
    });
    assert.deepEqual(records, [['message', true, true]]);
    assert.equal(encoded, expected);
    for (const scheme of ['NONE', 'NULL', null]) {
      const signature = validOperation(
        'the private key accepts the supplied digest in ' + scheme + ' mode',
        () => priv.sign('small message digest', scheme),
      );
      assert.equal(
        validOperation('the public verifier accepts a matching digest in ' + scheme + ' mode', () =>
          pub.verify('small message digest', signature, scheme),
        ),
        true,
      );
      assert.equal(pub.verify('different digest', signature, scheme), false);
    }
    for (const name of ['sha1', 'sha256', 'sha384', 'sha512']) {
      const bytes = Buffer.from('routine package compatibility');
      const signature = crypto.sign(name, bytes, keys.privateKey);
      const digest = crypto.createHash(name).update(bytes).digest('binary');
      assert.equal(
        validOperation('the public verifier accepts a standard ' + name + ' signature', () =>
          pub.verify(digest, signature.toString('binary'), 'rsassa-pkcs1-v1_5', {}),
        ),
        true,
      );
      assert.equal(
        pub.verify('different digest', signature.toString('binary'), 'RSASSA-PKCS1-V1_5'),
        false,
      );
    }
    const oaep = { md: f.md.sha256.create(), label: 'public application label' };
    const encrypted = pub.encrypt('labelled document', 'RSAES-OAEP', oaep);
    assert.deepEqual(
      crypto.privateDecrypt(
        { key: keys.privateKey, oaepHash: 'sha256', oaepLabel: Buffer.from(oaep.label) },
        Buffer.from(encrypted, 'binary'),
      ),
      Buffer.from('labelled document'),
    );
  },
  'returns the original public key fields and identifies incompatible document types on import'(
    root,
  ) {
    const f = local(root, 'node-forge'),
      pki = f.pki;
    const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
    const privateKey = pki.privateKeyFromPem(
      pair.privateKey.export({ type: 'pkcs1', format: 'pem' }),
    );
    const expected = pair.privateKey.export({ format: 'jwk' });
    for (const [forgeKey, jwk] of [
      ['n', 'n'],
      ['e', 'e'],
      ['d', 'd'],
      ['p', 'p'],
      ['q', 'q'],
      ['dP', 'dp'],
      ['dQ', 'dq'],
      ['qInv', 'qi'],
    ]) {
      const integer = BigInt('0x' + Buffer.from(expected[jwk], 'base64url').toString('hex'));
      assert.equal(privateKey[forgeKey].toString(10), integer.toString());
    }
    const A = f.asn1,
      value = A.create(A.Class.UNIVERSAL, A.Type.UTF8, false, 'ordinary text');
    assert.throws(() => pki.publicKeyFromAsn1(value), /RSAPublicKey/);
    assert.throws(() => pki.privateKeyFromAsn1(value), /RSAPrivateKey/);
    for (const n of [7, 8, 127, 128, 255, 256, 32767, 32768, 65537]) {
      const B = f.jsbn.BigInteger,
        number = new B(String(n), 10);
      const publicKey = pki.setRsaPublicKey(number, new B('3', 10));
      const integer = pki.publicKeyToRSAPublicKey(publicKey).value[0].value;
      let hex = n.toString(16);
      if (hex.length % 2) hex = '0' + hex;
      const first = Number.parseInt(hex.slice(0, 2), 16);
      assert.equal(
        Buffer.from(integer, 'binary').toString('hex'),
        (first >= 128 ? '00' : '') + hex,
      );
    }
  },
};

function product(parts) {
  return parts.reduce(
    (left, right) => left.flatMap((prefix) => right.map((suffix) => prefix + suffix)),
    [''],
  );
}
exports.braces = {
  'expands Cartesian choices and ranges independently across adjacent, nested and empty alternatives'(
    root,
  ) {
    const b = local(root, 'braces');
    const alternatives = [
      ['{a,b}', ['a', 'b']],
      ['{,c}', ['', 'c']],
      ['{02..04}', ['02', '03', '04']],
      ['{d..a..2}', ['d', 'b']],
      ['{x,{y,z}}', ['x', 'y', 'z']],
      ['{{a,b}}', ['{a}', '{b}']],
    ];
    for (const [one, left] of alternatives)
      for (const [two, right] of alternatives) {
        const expression = 'src/' + one + '/' + two;
        assert.deepEqual(b.expand(expression), product([['src/'], left, ['/'], right]), expression);
      }
    for (const [expression, output] of [
      ['a/(b{a,c})', ['a/(ba)', 'a/(bc)']],
      ['(x(y{1,2}))', ['(x(y1))', '(x(y2))']],
      ['${bad,{a,b}}', ['${bad,{a,b}}']],
      ['{a..b,c}', ['a..b', 'c']],
      ['{a,,,b}', ['a', '', '', 'b']],
      ['{a...b}', ['{a...b}']],
    ])
      assert.deepEqual(b.expand(expression), output, expression);
    for (const [input, expected] of [
      ['{a,,b}', '(a|b)'],
      ['x\\{a,b\\}', 'x{a,b}'],
      ['{a...b}', '{a...b}'],
    ])
      assert.equal(b.compile(input), expected);
  },
  'returns parse metadata and safe lexical boundaries for quoted, bracketed, partial and grouped patterns'(
    root,
  ) {
    const b = local(root, 'braces');
    const parsed = b.parse('one{a,{b,c}}two');
    const outer = parsed.nodes.find((n) => n.type === 'brace');
    assert.ok(outer, 'the parsed pattern contains its outer choice');
    const inner = outer.nodes.find((n) => n.type === 'brace');
    assert.ok(inner, 'the nested choice is retained');
    assert.equal(parsed.input, 'one{a,{b,c}}two');
    assert.equal(outer.depth, 1);
    assert.equal(inner.depth, 2);
    assert.equal(outer.open, true);
    assert.equal(inner.close, true);
    assert.equal(outer.commas, 1);
    assert.equal(inner.parent, outer);
    assert.equal(outer.prev.value, 'one');
    const dollars = b.parse('${x,{a,b}}').nodes.find((n) => n.type === 'brace');
    assert.ok(dollars);
    assert.equal(dollars.dollar, true);
    const nestedDollar = dollars.nodes.find((n) => n.type === 'brace');
    assert.ok(nestedDollar);
    assert.equal(nestedDollar.dollar, true);
    assert.throws(() => b.parse(72), /string/);
    assert.throws(() => b.parse('test', { maxLength: 3 }), /max characters/);
    assert.equal(b.parse('test', { maxLength: 4 }).input, 'test');
    for (const c of ['"', "'", '`']) {
      const input = 'x' + c + 'a,b' + c + 'y';
      assert.equal(b.stringify(b.parse(input)), 'xa,by');
      assert.equal(b.stringify(b.parse(input, { keepQuotes: true })), input);
    }
    for (const input of [
      'q[a[b]c]d',
      '(one(two))',
      'a[b\\]c]d',
      'outside),text',
      'pre{a...b}',
      '{a..b,c}',
      'x{opened',
    ]) {
      assert.equal(b.stringify(b.parse(input)), input, input);
    }
    const open = b.parse('x{partial').nodes.find((n) => n.isOpen);
    assert.ok(open, 'an unbalanced opening brace is represented in the public AST');
    assert.equal(open.invalid, true);
    assert.equal(open.type, 'text');
    assert.equal(open.value, '{');
    assert.equal(b.compile('x{partial', { escapeInvalid: true }), 'x\\{partial');
    const only = b.parse('x{a,b}').nodes.find((n) => n.type === 'brace');
    for (const method of ['compile', 'stringify'])
      assert.throws(() => b[method](only, { maxDepth: 0 }), /max depth/);
  },
};
