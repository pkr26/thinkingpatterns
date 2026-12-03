import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';

const require = createRequire(import.meta.url);
const mobile = fileURLToPath(new URL('../', import.meta.url));
const suites = {
  ...require('../tools/test-contracts/rsa-interoperability.cjs'),
  ...require('../tools/test-contracts/rsa-generation-interop.cjs'),
  ...require('../tools/test-contracts/rsa-key-components.cjs'),
} as Record<
  string, Record<string, (root: string) => void | Promise<void>>
>;

for (const [suite, cases] of Object.entries(suites)) {
  describe('installed Forge ' + suite, () => {
    for (const [name, run] of Object.entries(cases)) it(name, { timeout: 12_000 }, () => run(mobile));
  });
}
