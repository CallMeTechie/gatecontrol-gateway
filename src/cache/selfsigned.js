'use strict';

// Selbstsigniertes Zertifikat (EC P-256, ECDSA-SHA256) nur mit node:crypto –
// Node kann Schlüssel und Signatur, die X.509-Hülle ist schlichtes DER. Für
// den LAN-Endpunkt des Zwischenspeichers: Clients prüfen den Fingerabdruck
// (Pinning, Telemetrie `cache.tlsSha256`), nicht Name oder Aussteller.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { tlv, seq, derSet, derInt, bitString, octetString, utf8, time, oid, ipBytes, ECDSA_SHA256 } = require('../core/transport/der');

/**
 * → { cert (PEM), key (PEM), sha256 (hex, klein, über DER) }
 * altNames: [{ dns }|{ ip }] (optional; Tests, Diagnose)
 * clientAuth: zusätzlich „TLS-Client“ (extKeyUsage clientAuth) – für gegenseitiges TLS, z. B. den
 * Lease-Abgleich der DHCP-Partner (src/dhcp/ha.js): jeder Partner vertraut genau den Zertifikaten der anderen.
 */
function makeSelfSigned({ commonName = 'GateControl Gateway', days = 3650, altNames = [], clientAuth = false } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const name = seq(derSet(seq(oid('2.5.4.3'), utf8(commonName))));
  const notBefore = new Date(Date.now() - 86_400_000);
  const notAfter = new Date(Date.now() + days * 86_400_000);
  const exts = [
    seq(oid('2.5.29.19'), octetString(seq())), // basicConstraints: kein CA
    seq(oid('2.5.29.15'), tlv(0x01, Buffer.from([0xff])), octetString(tlv(0x03, Buffer.from([0x07, 0x80])))), // keyUsage digitalSignature (kritisch)
    // extKeyUsage serverAuth (+ clientAuth)
    seq(oid('2.5.29.37'), octetString(seq(oid('1.3.6.1.5.5.7.3.1'), ...(clientAuth ? [oid('1.3.6.1.5.5.7.3.2')] : [])))),
  ];
  if (altNames.length) {
    const gn = altNames.map((a) => (a.ip ? tlv(0x87, ipBytes(a.ip)) : tlv(0x82, Buffer.from(a.dns, 'ascii'))));
    exts.push(seq(oid('2.5.29.17'), octetString(seq(...gn))));
  }
  const tbs = seq(
    tlv(0xa0, derInt(Buffer.from([0x02]))),
    derInt(Buffer.concat([Buffer.from([crypto.randomBytes(1)[0] & 0x7f | 0x01]), crypto.randomBytes(15)])),
    ECDSA_SHA256,
    name,
    seq(time(notBefore), time(notAfter)),
    name,
    spki,
    tlv(0xa3, seq(...exts)),
  );
  const der = seq(tbs, ECDSA_SHA256, bitString(crypto.sign('sha256', tbs, privateKey)));
  const cert = '-----BEGIN CERTIFICATE-----\n' + der.toString('base64').match(/.{1,64}/g).join('\n') + '\n-----END CERTIFICATE-----\n';
  return {
    cert,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    sha256: crypto.createHash('sha256').update(der).digest('hex'),
  };
}

/** Zertifikat aus `dir` laden oder einmal erzeugen und behalten (0600). */
function loadOrCreate(dir, opts = {}) {
  const certFile = path.join(dir, 'cert.pem');
  const keyFile = path.join(dir, 'key.pem');
  try {
    const cert = fs.readFileSync(certFile, 'utf8');
    const key = fs.readFileSync(keyFile, 'utf8');
    const x = new crypto.X509Certificate(cert);
    if (new Date(x.validTo).getTime() > Date.now() + 30 * 86_400_000 && x.checkPrivateKey(crypto.createPrivateKey(key))) {
      return { cert, key, sha256: crypto.createHash('sha256').update(x.raw).digest('hex'), created: false };
    }
  } catch (_e) { /* fehlt oder kaputt → neu */ }
  const c = makeSelfSigned(opts);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(keyFile, c.key, { mode: 0o600 });
  fs.writeFileSync(certFile, c.cert, { mode: 0o600 });
  return { ...c, created: true };
}

module.exports = { makeSelfSigned, loadOrCreate };
