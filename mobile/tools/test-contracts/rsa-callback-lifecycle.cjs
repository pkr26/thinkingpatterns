const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createPublicKey, sign, verify } = require('node:crypto');
const { createRequire } = require('node:module');
const path = require('node:path');

function generateAtIdle(root) {
  const forge = createRequire(path.join(root, 'package.json'))('node-forge');
  forge.options.usePureJavaScript = true;
  const outcome = { callbacks: 0, validSignature: false };
  process.once('beforeExit', () => process.stdout.write(JSON.stringify(outcome) + '\n'));
  forge.pki.rsa.generateKeyPair({ bits: 2048, e: 65537 }, (error, pair) => {
    if (error) throw error;
    outcome.callbacks += 1;
    const publicKey = createPublicKey(forge.pki.publicKeyToPem(pair.publicKey));
    const payload = Buffer.from('ordinary generation completion');
    const signature = sign('sha256', payload, forge.pki.privateKeyToPem(pair.privateKey));
    outcome.validSignature = verify('sha256', payload, publicKey, signature);
  });
}

function observe(root) {
  const child = spawnSync(process.execPath, [__filename, root], { encoding: 'utf8', timeout: 10_000 });
  if (child.error) throw child.error;
  if (child.status !== 0) throw Error('Key generation process exited unsuccessfully: ' + child.stderr);
  return JSON.parse(child.stdout);
}

function assertCompleted(outcome) {
  assert.equal(outcome.callbacks, 1, 'the generation callback publishes its key pair before the client becomes idle');
  assert.equal(outcome.validSignature, true, 'the published key pair signs and verifies the client payload');
}

if (require.main === module) generateAtIdle(process.argv[2]);

module.exports = { observe, assertCompleted };
