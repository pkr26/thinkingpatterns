import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';

type Cases = Record<string, Record<string, (root: string) => void | Promise<void>>>;
const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);

for (const contract of ['release', 'release-boundaries', 'release-artifacts', 'served-sri']) {
  const suites = require(`../../web/tools/test-contracts/${contract}.cjs`) as Cases;
  for (const [group, cases] of Object.entries(suites)) {
    if (!['sri', 'vite', 'networkReferences', 'servedSri'].includes(group)) continue;
    describe(group, () => {
      for (const [title, check] of Object.entries(cases)) it(title, () => check(root));
    });
  }
}
