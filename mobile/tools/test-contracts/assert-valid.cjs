const assert = require('node:assert/strict');

function productFailure(error) {
  const code = String(error?.code || '');
  const message = String(error?.message || '');
  return (
    !/^(?:EACCES|ENOENT|ENOMEM|EAGAIN|EMFILE|ENFILE|ETIMEDOUT|ERR_MODULE|MODULE_NOT_FOUND)/.test(
      code,
    ) &&
    !/maximum call stack|heap out of memory|allocation failed|timed? out|did not complete its callback/i.test(
      message,
    )
  );
}

exports.validOperation = function validOperation(description, operation) {
  let value;
  assert.doesNotThrow(
    () => {
      value = operation();
    },
    productFailure,
    description,
  );
  return value;
};
exports.validAsyncOperation = async function validAsyncOperation(description, operation) {
  let value;
  await assert.doesNotReject(
    async () => {
      value = await operation();
    },
    productFailure,
    description,
  );
  return value;
};

exports.expectProviderError = async function expectProviderError(operation, expected) {
  let actual;
  try {
    await operation();
  } catch (error) {
    if (!productFailure(error)) throw error;
    actual = error;
  }
  assert.equal(actual, expected, 'the provider error is delivered unchanged to its caller');
};
