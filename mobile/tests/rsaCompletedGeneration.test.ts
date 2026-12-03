import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { it } from 'vitest';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const { completedGeneration } = require('../tools/test-contracts/rsa-completed-generation.cjs') as {
  completedGeneration: Record<string, (project: string) => void>;
};

for (const [name, check] of Object.entries(completedGeneration)) {
  it(name, { timeout: 12_000 }, () => check(root));
}
