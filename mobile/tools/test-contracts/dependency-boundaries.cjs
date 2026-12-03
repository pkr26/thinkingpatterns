const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, command, write } = require('./fixture.cjs');
const hash = (data) => require('node:crypto').createHash('sha256').update(data).digest('hex');
exports.apply = {
  'upgrades the reviewed earlier Expo integrator and leaves unfamiliar installations intact'(root) {
    fixture((dir) => {
      const updater = write(dir, 'tools/apply_dependency_patches.mjs',
        fs.readFileSync(path.join(root, 'tools/apply_dependency_patches.mjs')));
      const packageName = 'expo-modules-autolinking';
      const relative = 'scripts/ios/project_integrator.rb';
      const previous = 'reviewed earlier installer source';
      const replacement = 'current installer source';
      const file = { path: relative, before: hash('upstream source'),
        previous: [hash('first reviewed installer source'), hash(previous)], after: hash(replacement) };
      const pkg = { name: packageName, version: '1.1.0' };
      write(dir, 'tools/dependency-patches/manifest.json',
        JSON.stringify({packages: [{...pkg, files: [file]}]}));
      write(dir, 'tools/dependency-patches/' + packageName + '/' + relative, replacement);
      write(dir, 'package-lock.json', JSON.stringify({packages: {['node_modules/' + packageName]: {}}}));
      write(dir, 'node_modules/' + packageName + '/package.json', JSON.stringify({version: pkg.version}));
      const target = 'node_modules/' + packageName + '/' + relative;
      write(dir, target, previous + '# local edit');
      const rejected = command(dir, updater);
      assert.equal(rejected.status, 1);
      assert.match(rejected.stderr, /Unexpected upstream source/);
      assert.equal(fs.readFileSync(path.join(dir, target), 'utf8'), previous + '# local edit');
      write(dir, target, previous);
      const applied = command(dir, updater);
      assert.equal(applied.status, 0, applied.stderr);
      assert.equal(fs.readFileSync(path.join(dir, target), 'utf8'), replacement);
      assert.match(command(dir, updater).stdout, /0 source files applied/);
    });
  },
  'requires the exact installed version, intact reviewed replacement and complete declared file set'(
    root,
  ) {
    fixture((dir) => {
      const updater = write(
        dir,
        'tools/apply_dependency_patches.mjs',
        fs.readFileSync(path.join(root, 'tools/apply_dependency_patches.mjs')),
      );
      const manifest = {
        packages: [
          {
            name: 'fixture',
            version: '1.1.0',
            files: [{ path: 'index.js', before: hash('before'), after: hash('after') }],
          },
        ],
      };
      write(dir, 'tools/dependency-patches/manifest.json', JSON.stringify(manifest));
      write(dir, 'tools/dependency-patches/fixture/index.js', 'after');
      write(dir, 'node_modules/fixture/package.json', '{"version":"1.0.0"}');
      write(dir, 'node_modules/fixture/index.js', 'before');
      write(dir, 'package-lock.json', '{"packages":{"node_modules/fixture":{}}}');
      let child = command(dir, updater);
      assert.equal(child.status, 1);
      assert.match(child.stderr, /fixture@1.0.0/);
      write(dir, 'node_modules/fixture/package.json', '{"version":"1.1.0"}');
      write(dir, 'tools/dependency-patches/fixture/index.js', 'different');
      child = command(dir, updater);
      assert.equal(child.status, 1);
      assert.match(child.stderr, /Damaged patch artifact: fixture\/index.js/);
      write(dir, 'package-lock.json', '{"packages":{"node_modules/unrelated":{}}}');
      child = command(dir, updater);
      assert.equal(child.status, 1);
      assert.match(child.stderr, /Missing locked backport dependency: fixture/);
      assert.equal(
        fs.readFileSync(path.join(dir, 'node_modules/fixture/index.js'), 'utf8'),
        'before',
      );
    });
  },
};

const verifierFiles = [
  'android/build.gradle',
  'android/gradle/wrapper/gradle-wrapper.properties',
  'node_modules/expo-modules-autolinking/android/expo-gradle-plugin/build.gradle.kts',
  'node_modules/expo-modules-core/expo-module-gradle-plugin/build.gradle.kts',
  'node_modules/expo-modules-core/expo-module-gradle-plugin/src/main/kotlin/expo/modules/plugin/android/AndroidLibraryExtension.kt',
  'node_modules/expo-modules-core/android/cmake/main.cmake',
];
function verifier(root, run) {
  fixture((dir) => {
    for (const file of verifierFiles) write(dir, file, fs.readFileSync(path.join(root, file)));
    for (const file of ['verify_dependency_patches.mjs', 'apply_dependency_patches.mjs'])
      write(dir, 'tools/' + file, fs.readFileSync(path.join(root, 'tools', file)));
    write(dir, 'tools/dependency-patches/manifest.json', '{"packages":[]}');
    write(dir, 'package-lock.json', '{"packages":{}}');
    for (const name of ['node-forge', 'braces'])
      fs.symlinkSync(
        path.join(root, 'node_modules', name),
        path.join(dir, 'node_modules', name),
        'dir',
      );
    run(dir, path.join(dir, 'tools/verify_dependency_patches.mjs'));
  });
}

exports.verify = {
  'checks each independent Android plugin input and accepts normal Gradle assignment formatting'(
    root,
  ) {
    verifier(root, (dir, verify) => {
      const [build, , autolink, core, extension, cmake] = verifierFiles;
      const cases = [
        [autolink, 'kotlin("jvm") version "1.8.22"'],
        [core, 'kotlin("jvm") version "1.8.22"'],
        [extension, 'this@defaultConfig.targetSdk=29'],
        [extension, 'this@defaultConfig.minSdk = minSdk\nthis@defaultConfig.targetSdk    = 29'],
        [cmake, 'set(RN_SOURCE "unknown")'],
      ];
      for (const [file, bad] of cases) {
        const current = fs.readFileSync(path.join(dir, file));
        write(dir, file, bad);
        try {
          const result = command(dir, verify);
          assert.equal(result.status, 1);
          assert.match(result.stderr, /AssertionError/);
        } finally {
          write(dir, file, current);
        }
      }
      for (const declaration of ['kotlinVersion="2.2.21"', 'kotlinVersion    =   "2.2.21"']) {
        write(dir, build, declaration);
        const result = command(dir, verify);
        assert.equal(result.status, 0, result.stderr);
      }
    });
  },
  'refuses incorrect results returned by an installed collaborator for ordinary brace requests or a valid signature'(
    root,
  ) {
    verifier(root, (dir, verify) => {
      const prelude = write(
        dir,
        'test-collaborator.cjs',
        `
        const Module=require('node:module');
        const original=Module._load;
        Module._load=function(name,...rest){
          const result=original.call(this,name,...rest);
          if(name==='braces' && process.env.CHECK_KIND==='patterns'){
            return new Proxy(result,{get(target,property){
              if(property==='expand')return (input,options)=>input==='src/{a,b}/**/*.{ts,tsx}' ? ['incorrect result'] : target.expand(input,options);
              return Reflect.get(target,property);
            }});
          }
          if(name==='node-forge' && process.env.CHECK_KIND==='valid-signature'){
            const pki=result.pki, load=pki.publicKeyFromPem;
            pki.publicKeyFromPem=function(pem){const key=load.call(this,pem);key.verify=()=>false;return key;};
          }
          return result;
        };
      `,
      );
      for (const kind of ['patterns', 'valid-signature']) {
        const result = command(dir, verify, [], {
          NODE_OPTIONS: (process.env.NODE_OPTIONS || '') + ' --require=' + prelude,
          CHECK_KIND: kind,
        });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /AssertionError/);
        assert.ok(!result.stdout.includes('Dependency regressions passed'));
      }
    });
  },
};

Object.defineProperty(exports, 'verifierFixture', { value: verifier });
