import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';

const require = createRequire(import.meta.url);
const mobile = fileURLToPath(new URL('../', import.meta.url));
const suites = {
  ...require('../tools/test-contracts/rsa-seeded-public.cjs'),
  ...require('../tools/test-contracts/rsa-valid-formats.cjs'),
  ...require('../tools/test-contracts/rsa-callback-forms.cjs'),
  ...require('../tools/test-contracts/rsa-provider-completion.cjs'),
} as Record<
  string, Record<string, (root: string) => void | Promise<void>>
>;

for (const [provider, cases] of Object.entries(suites)) {
  describe('installed Forge ' + provider, () => {
    for (const [name, run] of Object.entries(cases)) it(name, { timeout: 12_000 }, () => run(mobile));
  });
}
