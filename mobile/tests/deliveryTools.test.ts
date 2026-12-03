import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';

type Cases = Record<string, Record<string, (root: string) => void | Promise<void>>>;

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
for (const contract of [
  'installed',
  'package-compatibility',
  'pattern-catalog',
  'pattern-ast',
  'valid-operations',
  'key-generation',
  'key-providers',
  'rsa-consumers',
  'expo-signing',
  'delivery',
  'audit-cli',
  'babel-reads',
  'dependency-boundaries',
  'native-release',
  'native-boundaries',
  'native-operational',
  'release-prerequisites',
  'privacy-gates',
  'entrypoints',
  'export',
  'export-boundaries',
  'export-limits',
  'export-readline',
  'export-wire',
]) {
  const suites = require(`../tools/test-contracts/${contract}.cjs`) as Cases;
  for (const [consumer, cases] of Object.entries(suites)) {
    describe(consumer, () => {
      // The privacy matrix runs 18 real release CLI processes plus their dependency checks.
      const options = contract === 'privacy-gates' && consumer === 'privacy' ? { timeout: 20_000 } : {};
      for (const [name, check] of Object.entries(cases)) it(name, options, () => check(root));
    });
  }
}
