// Observe the actual readline output using public Writable state. Never read the password.
const fs = require('node:fs');
const readline = require('node:readline');
const { syncBuiltinESMExports } = require('node:module');
const { Writable } = require('node:stream');

const createInterface = readline.createInterface;
readline.createInterface = function (...args) {
  const terminal = Reflect.apply(createInterface, this, args);
  const options = args[0];
  if (options?.input === process.stdin && options.terminal && options.output instanceof Writable) {
    const sample = phase => {
      const event = { phase, pending: options.output.writableLength };
      fs.appendFileSync(process.env.EXPORT_PROMPT_TRACE, JSON.stringify(event) + '\n', { mode: 0o600 });
    };
    const afterInput = () => sample('input');
    process.stdin.on('data', afterInput);
    terminal.once('close', () => {
      process.stdin.removeListener('data', afterInput);
      sample('close');
    });
    sample('ready');
  }
  return terminal;
};
syncBuiltinESMExports();
