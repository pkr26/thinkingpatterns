import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
type Contracts = Record<string, Record<string, (root: string) => void>>;

for (const subject of ['release-gate-completion', 'dependency-gate-completion', 'health-purpose-strings']) {
  const groups = require('../tools/test-contracts/' + subject + '.cjs') as Contracts;
  describe(subject, () => {
    for (const cases of Object.values(groups)) {
      for (const [name, check] of Object.entries(cases)) it(name, () => check(root));
    }
  });
}
