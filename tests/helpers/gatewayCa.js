'use strict';

// Test-CA für den Modus direct (docs/feature-con10er-integration.md, 6.2): eine
// Gateway-CA wie in GateControl (ECDSA P-256), Client-Zertifikat CN
// `gatecontrol`, Server-Zertifikat aus einer CSR. Nur für Tests.

const crypto = require('node:crypto');
const { tlv, seq, derSet, derInt, bitString, octetString, utf8, time, oid, sanExtension, pem, ECDSA_SHA256 } = require('../../src/core/transport/der');

const name = (cn) => seq(derSet(seq(oid('2.5.4.3'), utf8(cn))));
const serial = () => derInt(Buffer.concat([Buffer.from([0x01]), crypto.randomBytes(15)]));

function sign({ issuerCn, issuerKey, subjectCn, spki, days = 90, notBefore, ca = false, eku = [], dnsNames = [] }) {
  const nb = notBefore || new Date(Date.now() - 60_000);
  const na = new Date(nb.getTime() + days * 86_400_000);
  const exts = [
    seq(oid('2.5.29.19'), tlv(0x01, Buffer.from([0xff])), octetString(ca ? seq(tlv(0x01, Buffer.from([0xff]))) : seq())),
    seq(oid('2.5.29.15'), tlv(0x01, Buffer.from([0xff])), octetString(ca ? tlv(0x03, Buffer.from([0x01, 0x06])) : tlv(0x03, Buffer.from([0x07, 0x80])))),
  ];
  if (eku.length) exts.push(seq(oid('2.5.29.37'), octetString(seq(...eku.map((e) => oid(e === 'server' ? '1.3.6.1.5.5.7.3.1' : '1.3.6.1.5.5.7.3.2'))))));
  if (dnsNames.length) exts.push(sanExtension(dnsNames.map((dns) => ({ dns }))));
  const tbs = seq(tlv(0xa0, derInt(Buffer.from([0x02]))), serial(), ECDSA_SHA256, name(issuerCn), seq(time(nb), time(na)), name(subjectCn), spki, tlv(0xa3, seq(...exts)));
  return pem('CERTIFICATE', seq(tbs, ECDSA_SHA256, bitString(crypto.sign('sha256', tbs, issuerKey))));
}

function makeCa(cn = 'GateControl Gateway CA') {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  return { cn, key: privateKey, cert: sign({ issuerCn: cn, issuerKey: privateKey, subjectCn: cn, spki, days: 3650, ca: true }) };
}

/** Zertifikat mit neuem Schlüssel → { key (PEM), cert (PEM) }. */
function issueWithKey(ca, { cn, eku = ['client'], dnsNames = [], days = 90 }) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const cert = sign({ issuerCn: ca.cn, issuerKey: ca.key, subjectCn: cn, spki: publicKey.export({ type: 'spki', format: 'der' }), eku, dnsNames, days });
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }), cert };
}

// ── Minimaler DER-Leser: SPKI aus einer CSR holen ──────────────────────────
function readTlv(buf, off) {
  const tag = buf[off];
  let len = buf[off + 1];
  let hdr = 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[off + 2 + i];
    hdr = 2 + n;
  }
  return { tag, start: off, contentStart: off + hdr, end: off + hdr + len };
}

function csrSpki(csrPem) {
  const der = Buffer.from(csrPem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');
  const outer = readTlv(der, 0);
  const info = readTlv(der, outer.contentStart);
  const version = readTlv(der, info.contentStart);
  const subject = readTlv(der, version.end);
  const spki = readTlv(der, subject.end);
  return der.subarray(spki.start, spki.end);
}

/** Server-Zertifikat aus der CSR des Gateways (wie POST /api/v1/gateway/cert). */
function signCsr(ca, csrPem, { days = 90, notBefore } = {}) {
  return sign({ issuerCn: ca.cn, issuerKey: ca.key, subjectCn: 'gateway', spki: csrSpki(csrPem), eku: ['server'], dnsNames: ['http.gw.internal', 'api.gw.internal', '*.gw.internal'], days, notBefore });
}

module.exports = { makeCa, issueWithKey, signCsr, csrSpki };
