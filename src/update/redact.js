'use strict';

// Protokolle vor dem Senden schwärzen (docs/auto-update.md „Bericht nach einem gescheiterten Update“):
// Schlüssel, Tokens, Kennwörter, die Werte der eigenen gateway.env, dazu Server-Adressen, Domains und
// öffentliche IP-Adressen. Adressen des Heimnetzes, Digests (gekürzt) und ghcr.io bleiben lesbar.

const net = require('node:net');

const MARK = '***';
const KEEP_HOSTS = /^(?:ghcr\.io|(?:registry-1\.|auth\.)?docker\.io|localhost|www\.wireguard\.com)$/i;
const SECRET_NAME = '(?:pass(?:word|wd|phrase)?|secret|token|api_?key|private_?key|preshared_?key|psk|credentials?|authorization)';

const RULES = [
  [/sha256:([0-9a-f]{12})[0-9a-f]{52}/g, 'sha256:$1'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, MARK],
  [/gc_gw_[A-Za-z0-9]+/g, MARK],
  [/[A-Za-z0-9+/]{42,43}=/g, MARK],                         // WireGuard-Schlüssel (32 Byte Base64)
  [/\beyJ[A-Za-z0-9_-]{8,}[A-Za-z0-9_.-]*/g, MARK],          // JWT
  [/\b(bearer|basic) +[A-Za-z0-9._~+/=-]+/gi, `$1 ${MARK}`],
  [new RegExp(`(${SECRET_NAME}\\w*\\\\?["']?\\s*[=:]\\s*\\\\?["']?)(?!(?:bearer|basic) )[^\\s"',;}\\\\]+`, 'gi'), `$1${MARK}`],
  [/\b[0-9a-f]{32,}\b/gi, MARK],
  [/(\w+:\/\/)[^/@\s"']+@/g, `$1${MARK}@`],
];

function publicIp(ip) {
  if (!net.isIPv4(ip)) return false;
  const [a, b] = ip.split('.').map(Number);
  return !(a === 10 || a === 127 || a === 0 || a >= 224 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
    || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127));
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * @param {string} text
 * @param {{ literals?: string[] }} [opts] Werte, die nie nach außen dürfen (Schlüssel, Server-Name …)
 */
function redact(text, { literals = [] } = {}) {
  let out = String(text ?? '');
  // längste zuerst: ein kürzerer Wert darf keinen längeren zerschneiden
  for (const v of [...new Set(literals.filter((x) => typeof x === 'string' && x.length >= 4))].sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp(escapeRe(v), 'gi'), MARK);
  }
  for (const [re, to] of RULES) out = out.replace(re, to);
  out = out.replace(/(\w+:\/\/)([A-Za-z0-9.-]+)/g, (m, scheme, host) => (KEEP_HOSTS.test(host) || net.isIP(host) ? m : scheme + MARK));
  out = out.replace(/(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/g, (m) => (publicIp(m) ? MARK : m));
  out = out.replace(/(?<![\w:])(?:2[0-9a-f]{3}|3[0-9a-f]{3})(?::[0-9a-f]{0,4}){2,7}(?![\w:])/gi, MARK);
  return out;
}

/** Werte der gateway.env, die in keinem Protokoll stehen dürfen. */
function configLiterals(config) {
  if (!config) return [];
  const host = (u) => { try { return new URL(u).hostname; } catch { return null; } };
  const wg = config.wg || {};
  const endpoint = typeof wg.endpoint === 'string' ? wg.endpoint.replace(/:\d+$/, '').replace(/^\[|\]$/g, '') : null;
  return [config.apiToken, config.gatewayToken, wg.privateKey, wg.presharedKey, wg.publicKey, wg.serverPublicKey, host(config.serverUrl), endpoint].filter(Boolean);
}

module.exports = { redact, configLiterals, MARK };
