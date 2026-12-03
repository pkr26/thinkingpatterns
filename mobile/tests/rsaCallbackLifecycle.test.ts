import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { it } from 'vitest';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const { observe, assertCompleted } = require('../tools/test-contracts/rsa-callback-lifecycle.cjs') as {
  observe(project: string): { callbacks: number; validSignature: boolean };
  assertCompleted(outcome: { callbacks: number; validSignature: boolean }): void;
};

it('publishes one usable RSA key pair before the standalone generation client becomes idle', { timeout: 12_000 }, () => {
  assertCompleted(observe(root));
});
