const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { command } = require('./fixture.cjs');
const { verifierFixture } = require('./dependency-boundaries.cjs');

exports.minSdk = {
  'rejects a library plugin that silently keeps its default minimum SDK instead of receiving the build minimum'(root) {
    verifierFixture(root, (dir, verify) => {
      const file = path.join(dir, 'node_modules/expo-modules-core/expo-module-gradle-plugin/src/main/kotlin/expo/modules/plugin/android/AndroidLibraryExtension.kt');
      const before = fs.readFileSync(file, 'utf8');
      const candidate = before.replace('this@defaultConfig.minSdk = minSdk', '// No minimum forwarded by this installed plugin');
      assert.notEqual(candidate, before);
      fs.writeFileSync(file, candidate);
      const trial = command(dir, verify);
      assert.equal(trial.status, 1);
      assert.match(trial.stderr, /AssertionError/);
      assert.doesNotMatch(trial.stdout, /Dependency regressions passed/);
    });
  },
};

exports.publicForms = {
  'refuses installed pattern backends lacking the documented options or direct syntax-tree interface'(root) {
    verifierFixture(root, (dir, verify) => {
      const dependency = path.join(dir, 'node_modules/braces');
      const original = fs.realpathSync(dependency);
      fs.unlinkSync(dependency);
      fs.mkdirSync(dependency);
      fs.writeFileSync(path.join(dependency, 'index.js'), `
        const installed = require(${JSON.stringify(original)});
        module.exports = new Proxy(installed, { get(target, name) {
          const fn = Reflect.get(target, name);
          if (!['compile', 'expand', 'parse', 'stringify'].includes(name)) return fn;
          return (input, options) => {
            if (process.env.UNSUPPORTED_FORM === 'options' && options && Object.hasOwn(options, 'maxDepth'))
              throw new TypeError('This adapter does not implement the supplied depth option');
            if (process.env.UNSUPPORTED_FORM === 'tree' && typeof input === 'object')
              throw new TypeError('This adapter has a string-only interface');
            return fn.call(target, input, options);
          };
        } });
      `);
      for (const form of ['options', 'tree']) {
        const trial = command(dir, verify, [], { UNSUPPORTED_FORM: form });
        assert.equal(trial.status, 1, form + ' must be checked before reporting an interoperable dependency');
        assert.match(trial.stderr, /AssertionError/);
        assert.doesNotMatch(trial.stdout, /Dependency regressions passed/);
      }
    });
  },
};

exports.signatureCapability = {
  'refuses verifiers limited to empty messages or to explicit SHA-256 parameters'(root) {
    verifierFixture(root, (dir, verify) => {
      const dependency = path.join(dir, 'node_modules/node-forge');
      const original = fs.realpathSync(dependency);
      fs.unlinkSync(dependency);
      fs.mkdirSync(dependency);
      fs.writeFileSync(path.join(dependency, 'index.js'), `
        const crypto = require('node:crypto');
        const installed = require(${JSON.stringify(original)});
        const empty = crypto.createHash('sha256').update('').digest('latin1');
        module.exports = { ...installed, pki: { ...installed.pki, publicKeyFromPem(pem) {
          const key = installed.pki.publicKeyFromPem(pem);
          const supported = key.verify.bind(key);
          key.verify = (digest, signature, ...rest) => {
            // Only restrict already-verified, valid signatures. Every rejection from the
            // actual installed library keeps its original result or exception.
            if (!supported(digest, signature, ...rest)) return false;
            if (process.env.VERIFIER_CAPABILITY === 'empty-message') return digest === empty;
            const info = crypto.publicDecrypt({ key: pem, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(signature, 'latin1'));
            const parsed = installed.asn1.fromDer(info.toString('latin1'));
            return parsed.value[0].value.length === 2;
          };
          return key;
        } } };
      `);
      for (const capability of ['empty-message', 'explicit-parameters']) {
        const trial = command(dir, verify, [], { VERIFIER_CAPABILITY: capability });
        assert.equal(trial.status, 1, capability + ' cannot establish all required valid signing forms');
        assert.match(trial.stderr, /AssertionError/);
        assert.doesNotMatch(trial.stdout, /Dependency regressions passed/);
      }
    });
  },
};
