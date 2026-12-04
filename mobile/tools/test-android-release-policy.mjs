import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { constants, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const mobile = fileURLToPath(new URL('../', import.meta.url));
const fixture = fileURLToPath(new URL('./android-release-policy.init.gradle', import.meta.url));
const source = join(mobile, 'android');
const dependencies = join(mobile, 'node_modules');
if (!existsSync(join(dependencies, 'react-native', 'package.json'))) {
  throw new Error('Install the mobile package dependencies before running Android release policy tests.');
}
const temporary = mkdtempSync(join(tmpdir(), 'fathom-release-policy-'));
const work = join(temporary, 'mobile');
const android = join(work, 'android');
const config = join(android, 'keystore.properties');
const key = join(temporary, 'local.p12');
const fixturePassword = 'local-signing-test';
let current;
let interrupted = false;

function stop() {
  interrupted = true;
  if (current?.pid) {
    try { process.kill(-current.pid, 'SIGTERM'); } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

function execute(executable, args, cwd, env) {
  if (interrupted) throw new Error('Android release policy check was interrupted');
  return new Promise((accept, reject) => {
    const child = spawn(executable, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    current = child;
    let output = '';
    const collect = (chunk) => { output = (output + chunk.toString()).slice(-512_000); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.once('error', reject);
    child.once('close', (code, signal) => {
      current = undefined;
      if (interrupted || signal) reject(new Error('Android release policy check interrupted'));
      else accept({ code, output });
    });
  });
}

try {
  mkdirSync(android, { recursive: true });
  // Copy project inputs explicitly so a developer's signing properties and keys stay outside the test.
  for (const name of ['gradlew', 'settings.gradle', 'build.gradle', 'gradle.properties', 'settings-gradle.lockfile',
    'gradle', 'app/build.gradle', 'app/gradle.lockfile', 'app/proguard-rules.pro', 'app/src']) {
    const dest = join(android, name);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(source, name), dest, { recursive: true, mode: constants.COPYFILE_FICLONE });
  }
  for (const name of ['package.json', 'package-lock.json']) cpSync(join(mobile, name), join(work, name));
  cpSync(dependencies, join(work, 'node_modules'), {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
    filter(path) {
      const name = basename(path);
      if (['.gradle', '.cxx', '.kotlin'].includes(name)) return false;
      return name !== 'build' || !['build.gradle', 'build.gradle.kts'].some((file) => existsSync(join(dirname(path), file)));
    },
  });

  const keytool = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', 'keytool') : 'keytool';
  const generated = await execute(keytool, ['-genkeypair', '-alias', 'fixture', '-keyalg', 'RSA', '-keysize', '2048',
    '-validity', '2', '-storetype', 'PKCS12', '-dname', 'CN=Local release policy test', '-keystore', key,
    '-storepass', fixturePassword, '-keypass', fixturePassword], temporary, process.env);
  assert.equal(generated.code, 0, generated.output);
  const exported = await execute(keytool, ['-exportcert', '-rfc', '-keystore', key, '-alias', 'fixture', '-storepass', fixturePassword], temporary, process.env);
  assert.equal(exported.code, 0);
  const signer = new X509Certificate(exported.output).fingerprint256;
  const fields = { storeFile: key, storePassword: fixturePassword, keyAlias: 'fixture', keyPassword: fixturePassword };
  const cases = [
    { name: 'valid release signing', properties: fields, required: ['Verified the local release signing challenge'] },
    { name: 'missing signer pin', properties: fields, signer: '', required: ['Set MINDPATTERN_ANDROID_SIGNER_SHA256'] },
    { name: 'different release certificate', properties: fields, signer: '01'.repeat(32), required: ['does not match MINDPATTERN_ANDROID_SIGNER_SHA256'] },
    { name: 'debug certificate selected', properties: fields, signer: 'fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c', required: ['public debug certificate'] },
    { name: 'absent release origin', properties: fields, omitOrigin: true,
      required: ['Release builds require MINDPATTERN_API_ORIGIN for the deployed HTTPS server'] },
    { name: 'absent signing configuration',
      required: ['android/keystore.properties is missing', 'Create it from keystore.properties.example', 'never commit it'] },
    { name: 'incomplete signing configuration', properties: { ...fields, keyAlias: undefined },
      required: ["missing the 'keyAlias' entry", 'See keystore.properties.example for the required shape'] },
    { name: 'missing private key file', properties: { ...fields, storeFile: 'absent-release-key.p12' },
      required: ['storeFile that does not exist', 'absent-release-key.p12'] },
  ];
  for (const test of cases) {
    rmSync(config, { force: true });
    if (test.properties) {
      writeFileSync(config, Object.entries(test.properties).filter(([, value]) => value !== undefined)
        .map(([name, value]) => name + '=' + value).join('\n') + '\n', { mode: 0o600 });
    }
    const env = { ...process.env, MINDPATTERN_ANDROID_SIGNER_SHA256: test.signer ?? signer, MINDPATTERN_API_ORIGIN: 'https://synthetic-release-origin.mindpattern-audit.com' };
    if (test.omitOrigin) delete env.MINDPATTERN_API_ORIGIN;
    const run = await execute(resolve(android, 'gradlew'), [':app:verifyLocalReleaseSigning', '--no-daemon',
      '--max-workers=2', '--console=plain', '-Pkotlin.compiler.execution.strategy=in-process', '--init-script', fixture], android, env);
    assert.equal(run.code === 0, test === cases[0], test.name + '\n' + run.output.slice(-5000));
    for (const expected of test.required) assert.ok(run.output.includes(expected), test.name + '\n' + run.output.slice(-5000));
    console.log('PASS ' + test.name);
  }
} finally {
  process.removeListener('SIGINT', stop);
  process.removeListener('SIGTERM', stop);
  rmSync(temporary, { recursive: true, force: true });
}
