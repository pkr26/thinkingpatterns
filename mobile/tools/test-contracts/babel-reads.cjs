const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { validOperation } = require('./assert-valid.cjs');

function withReleaseConstants(root, run) {
  const req = createRequire(path.join(root, 'package.json'));
  const babel = req('@babel/core'),
    config = req('./babel.config.cjs'),
    version = req('./package.json').version;
  const original = process.env.MINDPATTERN_API_ORIGIN,
    origin = 'https://consumer.fathom.health';
  process.env.MINDPATTERN_API_ORIGIN = origin;
  try {
    const evaluate = (source) => {
      const code = validOperation(
        'Babel accepts a valid consumer expression',
        () =>
          babel.transformSync(source, {
            configFile: false,
            babelrc: false,
            plugins: config.plugins,
          }).code,
      );
      return validOperation('the emitted release constants execute in value position', () =>
        vm.runInNewContext(code),
      );
    };
    run(evaluate, version, origin);
  } finally {
    if (original === undefined) delete process.env.MINDPATTERN_API_ORIGIN;
    else process.env.MINDPATTERN_API_ORIGIN = original;
  }
}
exports.babel = {
  'inlines a version used as the object of a property read, keeping the ordinary property name'(
    root,
  ) {
    withReleaseConstants(root, (evaluate, version, origin) => {
      assert.equal(evaluate('__APP_VERSION__.length'), version.length);
      assert.equal(evaluate('__API_ORIGIN__.toUpperCase()'), origin.toUpperCase());
      assert.equal(evaluate("({__APP_VERSION__:'property'}).__APP_VERSION__"), 'property');
    });
  },
};
exports.computed = {
  'evaluates computed keys and shorthand reads while retaining literal object and method names'(
    root,
  ) {
    withReleaseConstants(root, (evaluate, version, origin) => {
      const result = evaluate(`const lookup={ [__APP_VERSION__]:7, [__API_ORIGIN__]:9 };
        const methods={ __APP_VERSION__(){return 'method'} };
        JSON.stringify([lookup,methods.__APP_VERSION__(),{__APP_VERSION__}]);`);
      assert.deepEqual(JSON.parse(result), [
        { [version]: 7, [origin]: 9 },
        'method',
        { __APP_VERSION__: version },
      ]);
    });
  },
};
