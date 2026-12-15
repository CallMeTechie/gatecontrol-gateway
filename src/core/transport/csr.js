'use strict';

// Zertifikatsanforderung (PKCS#10, RFC 2986) für den Modus direct
// (docs/feature-con10er-integration.md, 6.2): Das Gateway erzeugt seinen
// Schlüssel selbst (ECDSA P-256), schickt nur die CSR an GateControl und
// bekommt ein Server-Zertifikat der Gateway-CA. Der Schlüssel verlässt das
// Gateway nie.

const crypto = require('node:crypto');
const { seq, derSet, derInt, bitString, tlv, oid, sanExtension, cnName, pem, ECDSA_SHA256 } = require('./der');

// Namen, unter denen GateControl das Gateway per SNI anspricht (6.2)
const DIRECT_SNI_NAMES = Object.freeze(['http.gw.internal', 'api.gw.internal', '*.gw.internal']);

function generateKey() {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return privateKey.export({ type: 'pkcs8', format: 'pem' });
}

/**
 * CSR als PEM. `keyPem`: privater Schlüssel (PEM), `commonName`, `dnsNames`.
 */
function buildCsr({ keyPem, commonName = 'gatecontrol-gateway', dnsNames = DIRECT_SNI_NAMES }) {
  const privateKey = crypto.createPrivateKey(keyPem);
  const spki = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  const attrs = dnsNames.length
    // extensionRequest (1.2.840.113549.1.9.14) mit subjectAltName
    ? tlv(0xa0, seq(oid('1.2.840.113549.1.9.14'), derSet(seq(sanExtension(dnsNames.map((dns) => ({ dns })))))))
    : tlv(0xa0, Buffer.alloc(0));
  const info = seq(derInt(Buffer.from([0x00])), cnName(commonName), spki, attrs);
  const der = seq(info, ECDSA_SHA256, bitString(crypto.sign('sha256', info, privateKey)));
  return pem('CERTIFICATE REQUEST', der);
}

module.exports = { generateKey, buildCsr, DIRECT_SNI_NAMES };
