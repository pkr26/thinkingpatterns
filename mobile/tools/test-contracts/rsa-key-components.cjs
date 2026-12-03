const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { createRequire } = require('node:module');
const { validOperation } = require('./assert-valid.cjs');

exports.components = {
  'uses the private exponent when the exported key setter receives incomplete CRT components'(root) {
    const forge = createRequire(path.join(root, 'package.json'))('node-forge');
    const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
    const full = forge.pki.privateKeyFromPem(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const message = Buffer.from('local private exponent fallback');
    // This is the exported Forge component setter, not a partially populated JWK.
    // Its full n/e/d key can sign with or without a complete CRT acceleration tuple.
    for (const [p, q] of [[full.p, undefined], [undefined, full.q]]) {
      const key = forge.pki.rsa.setPrivateKey(full.n, full.e, full.d, p, q);
      const signature = validOperation('a complete private exponent can sign without two prime factors', () =>
        key.sign(forge.md.sha256.create().update(message.toString('binary'))));
      assert.equal(crypto.verify('sha256', message, pair.publicKey, Buffer.from(signature, 'binary')), true);
    }
  },
};

const { spawnSync } = require('node:child_process');

// A normal standalone CLI writes its public artifact from the completion
// callback. A clean exit without PEM is observable without an arbitrary wait
// for a callback. A child that actually times out remains an execution error.
const authorPublicKey = `
  const forge = require('node-forge');
  const done = (error, pair) => {
    if (error) throw error;
    process.stdout.write(forge.pki.publicKeyToPem(pair.publicKey));
  };
  switch (process.argv[1]) {
    case 'options': forge.pki.rsa.generateKeyPair({bits: 1024, e: 3}, done); break;
    case 'positional': forge.pki.rsa.generateKeyPair(1024, 3, done); break;
    case 'optionsWithSize': forge.pki.rsa.generateKeyPair(1024, {e: 3}, done); break;
    case 'positionalWithOptions': forge.pki.rsa.generateKeyPair(1024, 3, {}, done); break;
    case 'default': forge.pki.rsa.generateKeyPair(done); break;
    default: throw Error('unrecognized invocation');
  }
`;

function authorWithCallback(root, shape) {
  const child = spawnSync(process.execPath, ['-e', authorPublicKey, shape], {
    cwd: root, encoding: 'utf8', timeout: 4500,
  });
  if (child.error) throw child.error;
  if (child.signal || child.status !== 0) {
    throw new Error('Public-key authoring process did not exit cleanly: ' + (child.signal ?? child.status) + ' ' + child.stderr);
  }
  assert.match(child.stdout, /^-----BEGIN PUBLIC KEY-----/,
    'A cleanly exited callback-based authoring CLI must emit its public PEM before the event loop drains.');
  const key = validOperation('Node imports the public PEM emitted by the callback', () => crypto.createPublicKey(child.stdout));
  const defaults = shape === 'default';
  assert.equal(key.asymmetricKeyDetails.publicExponent, defaults ? 65537n : 3n);
  assert.equal(key.asymmetricKeyDetails.modulusLength, defaults ? 2048 : 1024);
}

exports.authoring = Object.fromEntries(
  ['options', 'positional', 'optionsWithSize', 'positionalWithOptions', 'default'].map(shape => [
    'publishes a public key before normal CLI exit with the ' + shape + ' callback form',
    (root) => authorWithCallback(root, shape),
  ]),
);
