const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { validOperation } = require('./assert-valid.cjs');

const installed = (root) => createRequire(path.join(root, 'package.json'))('braces');
function visit(node, callback) {
  callback(node);
  for (const child of node.nodes || []) visit(child, callback);
}
function renameLabels(braces, pattern, names, options) {
  const ast = braces.parse(pattern, options);
  visit(ast, (node) => {
    if (node.type === 'text' && names.has(node.value)) node.value = names.get(node.value);
  });
  return braces.stringify(ast);
}

exports.braces = {
  'renames complete literal filename alternatives through the public syntax tree'(root) {
    const b = installed(root);
    for (const [pattern, from, to, result] of [
      ['cfg/{.sample,.local}', '.sample', '.defaults', 'cfg/{.defaults,.local}'],
      ['cfg/{.,x}', '.', 'here', 'cfg/{.,x}'], // A single dot is a token before this brace's first comma.
      ['cfg/{v1...stable,v2}', 'v1...stable', 'released', 'cfg/{released,v2}'],
      ['cfg/{v1..v2,latest}', 'v1..v2', 'archive', 'cfg/{archive,latest}'],
      [String.raw`old\{draft`, 'old{draft', 'archived', 'archived'],
      ['old]draft', 'old\\]draft', 'archived', 'archived'],
      ['old)draft', 'old)draft', 'archived', 'archived'],
      ['old}draft', 'old}draft', 'archived', 'archived'],
    ]) {
      const value = validOperation('rename literal assets in ' + pattern, () =>
        renameLabels(b, pattern, new Map([[from, to]])),
      );
      assert.equal(value, result, 'literal rename in ' + pattern);
    }
  },
  'expands nested release names, parenthesized suffixes and literal braces into an actual file manifest'(
    root,
  ) {
    const b = installed(root);
    const examples = [
      ['v/{a,b}/(x{1,2})', ['v/a/(x1)', 'v/a/(x2)', 'v/b/(x1)', 'v/b/(x2)']],
      ['{stem(x,y),alt}', ['stem(x,y)', 'alt']],
      ['v{left{a,b}right}', ['v{leftaright}', 'v{leftbright}']],
      ['{a{b,c}}', ['{ab}', '{ac}']],
      ['lib/{v1...stable,v2..3}', ['lib/v1...stable', 'lib/v2..3']],
      ['{.,.env}', ['.', '.env']],
      ['x{,a,{b,c},}y', ['xy', 'xay', 'xby', 'xcy', 'xy']],
    ];
    for (const [pattern, files] of examples) {
      assert.deepEqual(
        validOperation('expand manifest ' + pattern, () => b.expand(pattern)),
        files,
        pattern,
      );
      assert.deepEqual(
        validOperation('deduplicate manifest ' + pattern, () =>
          b(pattern, { expand: true, nodupes: true }),
        ),
        [...new Set(files)],
        pattern,
      );
    }
  },
  'keeps user-specified length and nesting boundaries inclusive across adjacent path segments'(
    root,
  ) {
    const b = installed(root);
    for (const text of ['file(x)(y)', 'file{a,b}{c,d}', 'file{a,b}(c)']) {
      assert.equal(
        validOperation('parse single-level segments in ' + text, () =>
          b.stringify(b.parse(text, { maxDepth: 1, maxLength: text.length })),
        ),
        text,
      );
    }
    for (const text of ['file(x(y))', 'file{a,{b,c}}'])
      assert.throws(
        () => b.parse(text, { maxDepth: 1 }),
        (e) => e instanceof SyntaxError && /depth \(2\).*depth \(1\)/i.test(e.message),
        'report the attempted depth and configured maximum',
      );
  },
  'lets editors identify still-open literal delimiters and escape them only on request'(root) {
    const b = installed(root);
    const ast = validOperation('parse an unfinished filename group', () =>
      b.parse('draft{revision'),
    );
    const open = ast.nodes.find((n) => n.value === '{' && n.isOpen);
    assert.ok(open, 'the editor needs the unmatched opening token');
    assert.equal(open.parent.open, true);
    assert.equal(open.parent.close, false, 'the unfinished group should be reported as open');
    assert.equal(b.compile(ast), 'draft{revision');
    assert.equal(b.compile(ast, { escapeInvalid: true }), 'draft\\{revision');
    const grouped = b.parse('bundle-{left,right}');
    const branch = grouped.nodes.find((n) => n.type === 'brace');
    assert.deepEqual(
      branch.nodes.filter((x) => x.type === 'text').map((x) => x.value),
      ['left', 'right'],
    );
    assert.equal(b.stringify(branch), '{left,right}');
  },
  'preserves the literal empty brace when a consuming syntax-tree editor clears validation flags'(
    root,
  ) {
    const b = installed(root),
      ast = b.parse('files/{}');
    visit(ast, (n) => {
      if (n.type === 'brace') n.invalid = false;
    });
    assert.deepEqual(
      validOperation('expand a validated empty group', () => b.expand(ast)),
      ['files/{}'],
    );
  },
};
