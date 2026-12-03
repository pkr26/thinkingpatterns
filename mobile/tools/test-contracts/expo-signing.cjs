const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { createRequire } = require('node:module');
const { validOperation } = require('./assert-valid.cjs');

exports.forge = {
  'runs the installed Expo certificate authoring consumer and verifies its local output independently'(
    root,
  ) {
    const req = createRequire(path.join(root, 'package.json'));
    const expo = req('@expo/code-signing-certificates');
    const pair = validOperation('Expo generates a normal authoring key pair', () =>
      expo.generateKeyPair(),
    );
    const pem = validOperation('Expo exports both keys as PEM', () =>
      expo.convertKeyPairToPEM(pair),
    );
    const native = validOperation('Node imports the Expo-generated public key', () =>
      crypto.createPublicKey(pem.publicKeyPEM),
    );
    assert.equal(native.asymmetricKeyDetails.modulusLength, 2048);
    assert.equal(native.asymmetricKeyDetails.publicExponent, 65537n);
    const imported = validOperation('Expo reads its own public/private PEM pair', () =>
      expo.convertKeyPairPEMToKeyPair(pem),
    );
    const now = Date.now(),
      commonName = 'Local regression only';
    const certificate = validOperation('Expo creates a self-signed local certificate', () =>
      expo.generateSelfSignedCodeSigningCertificate({
        keyPair: imported,
        commonName,
        validityNotBefore: new Date(now - 86400000),
        validityNotAfter: new Date(now + 86400000),
      }),
    );
    const document = validOperation('Expo exports the signed X.509 document', () =>
      expo.convertCertificateToCertificatePEM(certificate),
    );
    const nodeCert = validOperation(
      'Node reads the certificate',
      () => new crypto.X509Certificate(document),
    );
    assert.equal(nodeCert.subject, 'CN=' + commonName);
    assert.equal(nodeCert.verify(native), true);
    const parsed = validOperation('Expo imports the rendered X.509 certificate', () =>
      expo.convertCertificatePEMToCertificate(document),
    );
    validOperation('the original authoring key validates against the local certificate', () =>
      expo.validateSelfSignedCertificate(parsed, imported),
    );
    const payload = Buffer.from('benign, offline test payload');
    const signature = validOperation(
      'Expo signs and verifies its local synthetic update manifest',
      () => expo.signBufferRSASHA256AndVerify(imported.privateKey, parsed, payload),
    );
    assert.equal(
      crypto.verify('sha256', payload, nodeCert.publicKey, Buffer.from(signature, 'base64')),
      true,
    );
    const csr = validOperation('Expo signs the local certificate request', () =>
      expo.generateCSR(imported, commonName),
    );
    const csrPem = validOperation('Expo exports the request', () => expo.convertCSRToCSRPEM(csr));
    const opened = validOperation('Expo parses the signed request', () =>
      expo.convertCSRPEMToCSR(csrPem),
    );
    assert.equal(opened.subject.getField('CN').value, commonName);
    assert.equal(
      validOperation('the request is signed by the corresponding key', () => opened.verify()),
      true,
    );
  },
};
