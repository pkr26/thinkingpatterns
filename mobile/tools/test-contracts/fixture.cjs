const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

exports.fixture = function fixture(run) {
  const directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'mindpattern-tool-contract-')),
  );
  try {
    return run(directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
};

exports.write = function write(directory, name, contents) {
  const target = path.join(directory, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
  return target;
};

exports.command = function command(directory, script, args = [], env = {}, input) {
  const child = spawnSync(process.execPath, [script, ...args], {
    cwd: directory,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    input,
    timeout: 3500,
    maxBuffer: 2 * 1024 * 1024,
  });
  if (child.error) throw child.error;
  if (child.signal) throw new Error('Tool process terminated by ' + child.signal);
  return child;
};
