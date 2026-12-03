/** Run the hosted native tests on an isolated simulator and delete it afterwards. */
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const configuration = process.env.IOS_TEST_CONFIGURATION || 'Debug';
assert(['Debug', 'Release'].includes(configuration), 'IOS_TEST_CONFIGURATION must be Debug or Release.');
const ios = resolve(dirname(fileURLToPath(import.meta.url)), '../ios');
const simctl = (...args) => execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8' }).trim();
const available = JSON.parse(simctl('list', 'runtimes', '-j')).runtimes
  .filter(runtime => runtime.isAvailable && (runtime.platform === 'iOS' || runtime.identifier.includes('.iOS-')));
const version = value => value.split('.').map(Number);
const compare = (a, b) => {
  const left = version(a.version), right = version(b.version);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (right[index] || 0) - (left[index] || 0);
    if (difference) return difference;
  }
  return 0;
};
const requested = process.env.IOS_TEST_RUNTIME_VERSION;
const runtime = available.filter(item => !requested || item.version === requested).sort(compare)[0];
assert(runtime, requested ? `Install the iOS ${requested} simulator runtime before running native tests.` : 'Install an iOS simulator runtime before running native tests.');
const template = (JSON.parse(simctl('list', 'devices', 'available', '-j')).devices[runtime.identifier] || [])
  .find(item => item.isAvailable && item.name.startsWith('iPhone') && item.deviceTypeIdentifier);
const device = runtime.supportedDeviceTypes?.find(item => item.productFamily === 'iPhone')
  || (template && { identifier: template.deviceTypeIdentifier, name: template.name });
assert(device, `No supported iPhone simulator is available for ${runtime.name}.`);
const scratch = await mkdtemp(join(tmpdir(), 'fathom-native-tests-'));
const derivedData = process.env.IOS_TEST_DERIVED_DATA
  ? resolve(process.env.IOS_TEST_DERIVED_DATA) : join(scratch, 'DerivedData');
let simulator, child;
const signals = new Map(['SIGINT', 'SIGTERM'].map(signal => [signal, () => child?.kill(signal)]));
try {
  simulator = simctl('create', `Fathom native tests ${process.pid}`, device.identifier, runtime.identifier);
  const args = ['-workspace', 'MindPattern.xcworkspace', '-scheme', 'MindPatternNativeTests',
    '-configuration', configuration, '-destination', `id=${simulator}`, '-destination-timeout', '120',
    '-derivedDataPath', derivedData, '-parallel-testing-enabled', 'NO', '-jobs', '2',
    ...(process.env.IOS_TEST_RESULTS ? ['-resultBundlePath', resolve(process.env.IOS_TEST_RESULTS)] : []),
    ...(configuration === 'Release' ? ['ENABLE_TESTABILITY=YES'] : []),
    'CODE_SIGNING_ALLOWED=NO', 'test'];
  console.log(`Running ${configuration} hosted native tests on ${runtime.name}, ${device.name}.`);
  for (const [signal, handler] of signals) process.on(signal, handler);
  const exitCode = await new Promise((resolveExit, reject) => {
    child = spawn('xcodebuild', args, { cwd: ios, stdio: 'inherit', env: { ...process.env,
      NODE_BINARY: process.execPath, RCT_NO_LAUNCH_PACKAGER: '1', CI: 'true' } });
    child.once('error', reject);
    child.once('exit', (code, signal) => resolveExit(code ?? (signal === 'SIGINT' ? 130 : 1)));
  });
  process.exitCode = exitCode;
} finally {
  for (const [signal, handler] of signals) process.removeListener(signal, handler);
  if (simulator) {
    try { simctl('shutdown', simulator); } catch { /* A build failure may precede boot. */ }
    try { simctl('delete', simulator); } catch (error) { console.error(`Could not remove owned simulator ${simulator}: ${error.message}`); process.exitCode ||= 1; }
  }
  await rm(scratch, { recursive: true, force: true });
}
