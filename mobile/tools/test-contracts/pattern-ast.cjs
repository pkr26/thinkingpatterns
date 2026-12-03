const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const path = require('node:path');
const { validOperation } = require('./assert-valid.cjs');
exports.braces = {
  'preserves independently editable public AST tokens, literal delimiters and adjacent grouping scope'(
    root,
  ) {
    const b = createRequire(path.join(root, 'package.json'))('braces');
    const ast = b.parse('one(x){a,b}');
    assert.deepEqual(
      ast.nodes.map((x) => x.type),
      ['bos', 'text', 'paren', 'brace', 'eos'],
    );
    assert.deepEqual(
      ast.nodes[2].nodes.map((x) => [x.type, x.value]),
      [['text', '(x)']],
    );
    assert.deepEqual(
      b.parse('(x)(y)').nodes.map((x) => x.type),
      ['bos', 'paren', 'paren', 'eos'],
    );
    for (const [type, extra, escapedText, escapedRegex] of [
      ['delimiters', { invalid: true }, '\\{x\\}', '\\{x\\}'],
      ['marked text', { isOpen: true, isClose: true }, '{x}', '\\{x\\}'],
      ['literal text', { open: true, close: true, invalid: true }, '\\{x\\}', '{x}'],
    ]) {
      const nodes =
        type === 'delimiters'
          ? [
              { type: 'open', value: '{', ...extra },
              { type: 'text', value: 'x' },
              { type: 'close', value: '}', ...extra },
            ]
          : [
              {
                type: 'text',
                value: '{',
                ...Object.fromEntries(
                  Object.entries(extra).filter(([k]) => k !== 'isClose' && k !== 'close'),
                ),
              },
              { type: 'text', value: 'x' },
              {
                type: 'text',
                value: '}',
                ...Object.fromEntries(
                  Object.entries(extra).filter(([k]) => k !== 'isOpen' && k !== 'open'),
                ),
              },
            ];
      const group = { type: 'root', nodes };
      assert.equal(
        validOperation('a transformed AST can be rendered with literal marked delimiters', () =>
          b.stringify(group, { escapeInvalid: true }),
        ),
        escapedText,
      );
      assert.equal(
        validOperation('a transformed AST compiles with literal marked delimiters', () =>
          b.compile(group, { escapeInvalid: true }),
        ),
        escapedRegex,
      );
      assert.equal(b.stringify(group), '{x}');
    }
  },
  'compiles and expands singleton ranges without adding capture groups'(root) {
    const b = createRequire(path.join(root, 'package.json'))('braces');
    for (const [input, value] of [
      ['{1..1}', '1'],
      ['{a..a}', 'a'],
      ['{1..3..3}', '1'],
    ]) {
      assert.equal(b.compile(input), value);
      assert.deepEqual(b.expand(input), [value]);
      assert.equal(new RegExp('^' + b.compile(input) + '$').exec(value).length, 1);
    }
  },
};
