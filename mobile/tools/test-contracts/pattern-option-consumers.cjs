const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const path = require('node:path');
const { validOperation } = require('./assert-valid.cjs');

const load = (root) => createRequire(path.join(root, 'package.json'))('braces');
exports.braces = {
  'retains literal filenames with quoted empty segments, ellipses and mixed range-like suffixes'(
    root,
  ) {
    const b = load(root);
    for (const [pattern, names] of [
      ["draft{''}-final", ['draft-final']],
      ['pkg/{1...3}', ['pkg/{1...3}']],
      ['pkg/{alpha...charlie}', ['pkg/{alpha...charlie}']],
      ['pkg/{1..2..3..4,old}', ['pkg/{1..2..3..4,old}']],
      ['pkg/{alpha..bravo..charlie..delta}', ['pkg/{alpha..bravo..charlie..delta}']],
    ]) {
      assert.deepEqual(
        validOperation('expand these literal filename parts', () => b.expand(pattern)),
        names,
        pattern,
      );
    }
    // An editor can rename the remaining literal suffix independently of an invalid range.
    const ast = b.parse('pkg/{alpha..bravo..charlie..delta}');
    const group = ast.nodes.find((n) => n.type === 'brace');
    assert.equal(group.invalid, true, 'the malformed range should be offered as literal text');
    const suffix = group.nodes.find((n) => n.type === 'text' && n.value === '..delta');
    assert.ok(
      suffix,
      'the remaining suffix must be addressable as a single piece of filename text',
    );
    suffix.value = '..final';
    assert.equal(b.stringify(ast), 'pkg/{alpha..bravo..charlie..final}');
  },
  'distinguishes a filename ellipsis from a real range when editing a release manifest'(root) {
    const b = load(root),
      ast = b.parse('pkg/{v1...stable}/{01..03}');
    const groups = ast.nodes.filter((node) => node.type === 'brace');
    const rangePatterns = groups
      .filter((group) => !group.invalid && group.ranges > 0)
      .map((group) => b.stringify(group));
    assert.deepEqual(rangePatterns, ['{01..03}'], 'only the numeric span is an expansion range');
    const literal = groups[0].nodes.find(
      (node) => node.type === 'text' && node.value === 'v1...stable',
    );
    assert.ok(literal, 'the three literal dots belong to the release label');
    literal.value = 'archived';
    assert.equal(b.stringify(ast), 'pkg/{archived}/{01..03}');
  },
  'recognizes alternatives under default regexp compilation even when AST delimiters carry editor diagnostics'(
    root,
  ) {
    const b = load(root),
      ast = b.parse('theme/{warm,cool}');
    const group = ast.nodes.find((n) => n.type === 'brace');
    for (const token of group.nodes)
      if (token.type === 'open' || token.type === 'close') token.invalid = true;
    const matcher = validOperation(
      'compile a lint-annotated naming pattern with default options',
      () => new RegExp('^(?:' + b.compile(ast) + ')$'),
    );
    assert.deepEqual(
      ['theme/warm', 'theme/cool', 'theme/hot', 'theme/{warm'].filter((n) => matcher.test(n)),
      ['theme/warm', 'theme/cool'],
    );
  },
  'supports a second manifest visitor after expanding a parsed range with a documented transform'(
    root,
  ) {
    const b = load(root),
      ast = b.parse('bundle/{1..3}/report');
    const expanded = validOperation('apply a filename transform to each range item', () =>
      b.expand(ast, { transform: (n) => 'revision-' + n }),
    );
    assert.deepEqual(expanded, [
      'bundle/revision-1/report',
      'bundle/revision-2/report',
      'bundle/revision-3/report',
    ]);
    const remaining = [];
    function collect(token) {
      assert.ok(
        token && typeof token === 'object' && typeof token.type === 'string',
        'each remaining syntax-tree child must be a typed token',
      );
      if (token.type === 'text') remaining.push(token.value);
      for (const child of token.nodes || []) collect(child);
    }
    collect(ast);
    assert.deepEqual(
      remaining,
      ['bundle/', '/report'],
      'a subsequent visitor can still index the outer path segments',
    );
  },
  'reports the proper public subgroup depth before expanding a forbidden level'(root) {
    const b = load(root),
      ast = b.parse('data/{a,{b,c}}'),
      group = ast.nodes.find((n) => n.type === 'brace');
    assert.throws(
      () => b.expand(group, { maxDepth: 1 }),
      (e) => e instanceof RangeError && /depth \(2\).*depth \(1\)/i.test(e.message),
      'the depth includes the selected brace itself',
    );
  },
};
