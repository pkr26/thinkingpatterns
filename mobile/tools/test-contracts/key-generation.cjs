const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { createRequire } = require('node:module');

function source(seed) {
  let index = 0;
  return {
    getBytesSync(size) {
      const blocks = [];
      while (blocks.length * 32 < size)
        blocks.push(
          crypto
            .createHash('sha256')
            .update(seed + String(index++))
            .digest(),
        );
      return Buffer.concat(blocks).subarray(0, size).toString('binary');
    },
  };
}

exports.forge = {
  'requests the documented minimum primality confidence for the incremental key size'(root) {
    const f = createRequire(path.join(root, 'package.json'))('node-forge');
    // Intercept only the primality delegate. No very large key is calculated or retained.
    const proto = f.jsbn.BigInteger.prototype,
      original = proto.isProbablePrime;
    const stop = Symbol('candidate observed');
    const minimums = [
      [100, 27],
      [150, 18],
      [200, 15],
      [250, 12],
      [300, 9],
      [350, 8],
      [400, 7],
      [500, 6],
      [600, 5],
      [800, 4],
      [1250, 3],
      [Infinity, 2],
    ];
    try {
      for (const bits of [
        99, 100, 101, 149, 150, 151, 199, 200, 201, 249, 250, 251, 299, 300, 301, 349, 350, 351,
        399, 400, 401, 499, 500, 501, 599, 600, 601, 799, 800, 801, 1249, 1250, 1251,
      ]) {
        let observed;
        proto.isProbablePrime = function (rounds) {
          observed = { bits: this.bitLength(), rounds };
          throw stop;
        };
        const state = f.pki.rsa.createKeyPairGenerationState(bits * 2, 65537, {
          prng: source('primality-contract'),
        });
        try {
          f.pki.rsa.stepKeyPairGenerationState(state, 0);
        } catch (error) {
          if (error !== stop) throw error;
        }
        assert.ok(observed, 'key generation submits a candidate to its primality delegate');
        assert.equal(observed.bits, bits);
        const minimum = minimums.find(([limit]) => bits <= limit)[1];
        assert.ok(
          observed.rounds >= minimum,
          'the ' + bits + '-bit candidate requires at least ' + minimum + ' tests',
        );
      }
    } finally {
      proto.isProbablePrime = original;
    }
  },
  'exposes factors and exponents consistent with a completed reproducible incremental key'(root) {
    const f = createRequire(path.join(root, 'package.json'))('node-forge');
    // Fixed test-only entropy; no resulting key leaves this local mathematical check.
    for (const [bits, exponent] of [
      [512, 3],
      [513, 17],
      [512, 65537],
    ]) {
      const s = f.pki.rsa.createKeyPairGenerationState(bits, exponent, {
        prng: source('public test fixture ' + bits + '/' + exponent),
      });
      let completed = f.pki.rsa.stepKeyPairGenerationState(s, 1);
      if (!completed) completed = f.pki.rsa.stepKeyPairGenerationState(s, 0);
      assert.equal(completed, true);
      assert.ok(s.keys?.privateKey && s.keys.publicKey);
      const key = s.keys.privateKey;
      const n = BigInt(key.n.toString(10)),
        p = BigInt(key.p.toString(10)),
        q = BigInt(key.q.toString(10));
      const e = BigInt(exponent),
        d = BigInt(key.d.toString(10));
      assert.equal(key.n.bitLength(), bits);
      assert.equal(n, p * q);
      assert.ok(p >= q);
      assert.notEqual(p, q);
      assert.equal(crypto.checkPrimeSync(p), true);
      assert.equal(crypto.checkPrimeSync(q), true);
      assert.equal((e * d) % (p - 1n), 1n);
      assert.equal((e * d) % (q - 1n), 1n);
      assert.equal(BigInt(key.dP.toString(10)), d % (p - 1n));
      assert.equal(BigInt(key.dQ.toString(10)), d % (q - 1n));
      assert.equal((q * BigInt(key.qInv.toString(10))) % p, 1n);
    }
  },
};
