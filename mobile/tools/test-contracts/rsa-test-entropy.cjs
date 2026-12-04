const { createHmac } = require('node:crypto');

// Deterministic entropy for synthetic local test keys only.
exports.specimenEntropy = function specimenEntropy(label) {
  let counter = 0;
  return {
    get draws() { return counter; },
    getBytesSync(size) {
      const data = Buffer.alloc(size);
      for (let offset = 0; offset < size; offset += 32) {
        const round = Buffer.alloc(4);
        round.writeUInt32BE(counter++);
        createHmac('sha256', label).update(round).digest().copy(data, offset);
      }
      return data.toString('latin1');
    },
  };
};
