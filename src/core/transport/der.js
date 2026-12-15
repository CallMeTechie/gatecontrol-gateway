'use strict';

// Kleinste DER-Bausteine für X.509 und PKCS#10 (nur node:crypto, keine
// Abhängigkeit). Node kann Schlüssel und Signaturen, die ASN.1-Hülle ist
// schlichtes DER. Genutzt vom Zertifikat des Modus direct (csr.js) und vom
// selbstsignierten Zertifikat des Zwischenspeichers (src/cache/selfsigned.js).

function derLength(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag, content) => Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
const seq = (...items) => tlv(0x30, Buffer.concat(items));
const derSet = (...items) => tlv(0x31, Buffer.concat(items));
const derInt = (buf) => tlv(0x02, buf);
const bitString = (buf) => tlv(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
const octetString = (buf) => tlv(0x04, buf);
const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'));

function time(d) {
  const p = (n) => String(n).padStart(2, '0');
  const body = `${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  const y = d.getUTCFullYear();
  // RFC 5280: bis 2049 UTCTime, danach GeneralizedTime
  return y < 2050 ? tlv(0x17, Buffer.from(`${p(y % 100)}${body}`, 'ascii')) : tlv(0x18, Buffer.from(`${y}${body}`, 'ascii'));
}

function oid(dotted) {
  const parts = dotted.split('.').map(Number);
  const out = [40 * parts[0] + parts[1]];
  for (const part of parts.slice(2)) {
    const stack = [];
    for (let v = part; ; v = Math.floor(v / 128)) {
      stack.unshift(v % 128);
      if (v < 128) break;
    }
    out.push(...stack.map((b, i) => (i === stack.length - 1 ? b : b | 0x80)));
  }
  return tlv(0x06, Buffer.from(out));
}

const ECDSA_SHA256 = seq(oid('1.2.840.10045.4.3.2'));

function ipBytes(ip) {
  if (ip.includes(':')) {
    const [head, tail = ''] = ip.split('::');
    const h = head ? head.split(':') : [];
    const t = tail ? tail.split(':') : [];
    const groups = ip.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
    return Buffer.from(groups.flatMap((g) => { const v = parseInt(g, 16); return [v >> 8, v & 255]; }));
  }
  return Buffer.from(ip.split('.').map(Number));
}

/** subjectAltName-Erweiterung aus [{ dns }|{ ip }]. */
function sanExtension(altNames) {
  const gn = altNames.map((a) => (a.ip ? tlv(0x87, ipBytes(a.ip)) : tlv(0x82, Buffer.from(a.dns, 'ascii'))));
  return seq(oid('2.5.29.17'), octetString(seq(...gn)));
}

/** Name mit nur einem CN. */
const cnName = (commonName) => seq(derSet(seq(oid('2.5.4.3'), utf8(commonName))));

function pem(label, der) {
  return `-----BEGIN ${label}-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;
}

module.exports = { derLength, tlv, seq, derSet, derInt, bitString, octetString, utf8, time, oid, ipBytes, sanExtension, cnName, pem, ECDSA_SHA256 };
