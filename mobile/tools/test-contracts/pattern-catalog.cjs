const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const patterns = require('./pattern-compatibility.json');
const { validOperation } = require('./assert-valid.cjs');

function publicTree(node) {
  const result = { type: node.type };
  for (const key of [
    'value',
    'open',
    'close',
    'depth',
    'dollar',
    'commas',
    'ranges',
    'invalid',
    'isOpen',
    'isClose',
  ]) {
    if (node[key] !== undefined) result[key] = node[key];
  }
  if (node.nodes) result.nodes = node.nodes.map(publicTree);
  return result;
}

exports.braces = {
  'keeps short consumer patterns compatible with the locked braces 3.0.3 API'(root) {
    const braces = createRequire(path.join(root, 'package.json'))('braces');
    // Expectations were produced by the unmodified locked upstream package.
    // All examples are small, local file patterns with bounded expansions.
    for (const { pattern, options, compiled, expanded, text, tree } of patterns) {
      const evidence = (operation) => 'braces.' + operation + ' accepts ' + pattern;
      assert.equal(
        validOperation(evidence('compile'), () => braces.compile(pattern, options)),
        compiled,
        pattern,
      );
      assert.deepEqual(
        validOperation(evidence('expand'), () => braces.expand(pattern, options)),
        expanded,
        pattern,
      );
      assert.equal(
        validOperation(evidence('stringify'), () => braces.stringify(pattern, options)),
        text,
        pattern,
      );
      if (tree)
        assert.deepEqual(
          publicTree(validOperation(evidence('parse'), () => braces.parse(pattern, options))),
          tree,
          pattern,
        );
    }
  },
};
