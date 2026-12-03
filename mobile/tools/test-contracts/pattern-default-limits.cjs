const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');

const installed = (root) => createRequire(path.join(root, 'package.json'))('braces');

exports.braces = {
  'accepts the documented default pattern length and reports an ordinary overlength literal'(root) {
    const braces = installed(root);
    const literal = 'release-'.padEnd(10_000, 'x');
    assert.equal(braces.stringify(braces.parse(literal)), literal);
    assert.throws(() => braces.parse(literal + 'x'), {
      name: 'SyntaxError',
      message: /exceeds max characters/i,
    });
  },
  'honors the default expansion budget for a sequential page manifest'(root) {
    const braces = installed(root);
    const pages = braces.expand('page-{1..1000}.html');
    assert.equal(pages.length, 1000);
    assert.equal(pages[0], 'page-1.html');
    assert.equal(pages.at(-1), 'page-1000.html');
    assert.throws(() => braces.expand('page-{1..1001}.html'), {
      name: 'RangeError',
      message: /range limit/i,
    });
  },
};
