import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
for (const contract of [
  'pattern-public-consumers',
  'pattern-option-consumers',
  'pattern-default-limits',
  'export-public-consumers',
]) {
  const suites = require(`../tools/test-contracts/${contract}.cjs`) as Record<
    string,
    Record<string, (packageRoot: string) => void>
  >;
  for (const [suite, cases] of Object.entries(suites)) {
    describe(suite, () => {
      for (const [name, check] of Object.entries(cases)) it(name, () => check(root));
    });
  }
}
