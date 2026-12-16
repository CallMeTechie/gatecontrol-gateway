'use strict';

// „Korrigieren“ im Reiter MQTT des Servers (POST /api/mqtt/fix, manager.fixAccount): ein Gerät ist mit seinem
// Konto verbunden, sendet aber nicht auf dessen Themen (Themenprüfung, manager.js). Das Gateway stellt die
// Themen im Gerät per HTTP um – nur an der Adresse einer aktuellen Sitzung des Kontos, nur im privaten LAN:
//
//   Tasmota        Backlog Topic <konto>; FullTopic <wurzel>/%topic%/%prefix%/  (cm, Tasmota verbindet neu)
//   Shelly Gen2+   MQTT.SetConfig { topic_prefix: <wurzel>/<konto> }, dann Shelly.Reboot (JSON-RPC, Digest)
//   Shelly Gen1    /settings mqtt_id=<konto> (Thema shellies/<mqtt_id>, nur mit Wurzel shellies), dann /reboot
//
// <wurzel>: aus dem Konto – das Schreibthema <wurzel>/<konto>/# (tasmota, shellies, devices …; die
// Gerätevorlage zuerst). Gerätepasswort (`password`, Benutzer `httpUser`, Standard admin; Gen2+ kennt nur
// admin): nur für diese eine Anfrage, nie gespeichert oder geloggt – Fehler tragen feste Texte ohne es.
//
//   fixDevice({ ip, user, acl, password?, httpUser?, request? }) → { ok: true, family, topic }
//   Fehler (code): bad_request | unreachable | auth_required | auth_failed | unsupported | unsupported_topic | device_error

const crypto = require('node:crypto');
const http = require('node:http');

const TIMEOUT_MS = 5000;
const BODY_MAX = 64 * 1024;
const IP_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const USER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/;
// eslint-disable-next-line no-control-regex
const HTTP_USER_RE = /^[^\0-\x1f\x7f:"\\]{1,64}$/;

class FixError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function privateIp(ip) {
  const m = IP_RE.exec(String(ip || ''));
  if (!m || m.slice(1).some((x) => Number(x) > 255)) return false;
  const [a, b] = m.slice(1).map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** Eine HTTP-Anfrage an das Gerät → { status, headers, text } (Transportfehler → unreachable, ohne URL/Body). */
function httpRequest({ ip, method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: ip, port: 80, method, path, headers: { ...headers, ...(body != null ? { 'Content-Length': Buffer.byteLength(body) } : {}) }, timeout: TIMEOUT_MS }, (res) => {
      const chunks = [];
      let n = 0;
      res.on('data', (c) => { n += c.length; if (n <= BODY_MAX) chunks.push(c); else res.destroy(); });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', () => reject(new FixError('unreachable', 'the device did not answer')));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => reject(new FixError('unreachable', 'the device did not answer')));
    if (body != null) req.write(body);
    req.end();
  });
}

function jsonOf(res) {
  try { const v = JSON.parse(res.text); return v && typeof v === 'object' ? v : null; } catch { return null; }
}

function form(fields) {
  return Object.entries(fields).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&');
}

/** Die Wurzel der Themen des Kontos: <wurzel>/<konto>/# mit Schreibrecht, `prefer` zuerst. */
function rootOf(user, acl, prefer) {
  const roots = [];
  for (const r of Array.isArray(acl) ? acl : []) {
    if (!r || r.access === 'read' || typeof r.topic !== 'string') continue;
    const p = r.topic.split('/');
    if (p.length === 3 && p[1] === user && p[2] === '#' && /^[A-Za-z0-9_-]{1,32}$/.test(p[0])) roots.push(p[0]);
  }
  for (const want of prefer) if (roots.includes(want)) return want;
  return roots[0] || null;
}

// ─── HTTP Digest (Shelly Gen2+: SHA-256, qop=auth) ───

function parseChallenge(h) {
  if (!/^\s*digest\s/i.test(h || '')) return null;
  const out = {};
  const re = /([a-z0-9_-]+)\s*=\s*(?:"([^"]*)"|([^\s,]+))/gi;
  let m;
  while ((m = re.exec(h))) out[m[1].toLowerCase()] = m[2] != null ? m[2] : m[3];
  return out.nonce && out.realm != null ? out : null;
}

function digestHeader(ch, { method, uri, user, password }) {
  const algo = /sha-?256/i.test(ch.algorithm || '') ? 'sha256' : 'md5';
  const H = (s) => crypto.createHash(algo).update(s).digest('hex');
  const cnonce = crypto.randomBytes(8).toString('hex');
  const nc = '00000001';
  const ha1 = H(`${user}:${ch.realm}:${password}`);
  const ha2 = H(`${method}:${uri}`);
  const response = ch.qop ? H(`${ha1}:${ch.nonce}:${nc}:${cnonce}:auth:${ha2}`) : H(`${ha1}:${ch.nonce}:${ha2}`);
  const parts = [`username="${user}"`, `realm="${ch.realm}"`, `nonce="${ch.nonce}"`, `uri="${uri}"`, `response="${response}"`, `algorithm=${algo === 'sha256' ? 'SHA-256' : 'MD5'}`];
  if (ch.qop) parts.push('qop=auth', `nc=${nc}`, `cnonce="${cnonce}"`);
  if (ch.opaque) parts.push(`opaque="${ch.opaque}"`);
  return 'Digest ' + parts.join(', ');
}

async function gen2Rpc(request, ip, method, params, password) {
  const body = JSON.stringify({ id: 1, method, params: params || {} });
  const send = (auth) => request({ ip, method: 'POST', path: '/rpc', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) }, body });
  let res = await send(null);
  if (res.status === 401) {
    if (!password) throw new FixError('auth_required', 'the device has a password');
    const ch = parseChallenge(Array.isArray(res.headers['www-authenticate']) ? res.headers['www-authenticate'].join(', ') : res.headers['www-authenticate']);
    if (!ch) throw new FixError('device_error', 'the device asked for an unknown authentication');
    res = await send(digestHeader(ch, { method: 'POST', uri: '/rpc', user: 'admin', password }));
    if (res.status === 401) throw new FixError('auth_failed', 'the device did not accept the password');
  }
  const j = jsonOf(res);
  if (res.status !== 200 || !j || j.error) throw new FixError('device_error', `the device refused ${method}`);
  return j.result;
}

/** Was für ein Gerät? → 'shelly2' | 'shelly1' | 'tasmota' (auch mit Webpasswort) — sonst unsupported. */
async function detect(request, ip) {
  const res = await request({ ip, path: '/shelly' });
  const j = res.status === 200 ? jsonOf(res) : null;
  if (j && Number.isInteger(j.gen) && j.gen >= 2) return 'shelly2';
  if (j && typeof j.type === 'string') return 'shelly1';
  const t = await request({ ip, path: '/cm?cmnd=Status' });
  const s = jsonOf(t);
  if (t.status === 401 || (s && typeof s.WARNING === 'string' && /password/i.test(s.WARNING))) return 'tasmota';
  if (t.status === 200 && s && s.Status && typeof s.Status === 'object') return 'tasmota';
  throw new FixError('unsupported', 'neither a Shelly nor a Tasmota device');
}

async function fixDevice({ ip, user, acl, password = null, httpUser = null, request = httpRequest }) {
  if (!privateIp(ip)) throw new FixError('bad_request', 'not a private LAN address');
  if (typeof user !== 'string' || !USER_RE.test(user)) throw new FixError('bad_request', 'invalid account');
  const pw = typeof password === 'string' && password ? password : null;
  if (pw && pw.length > 128) throw new FixError('bad_request', 'invalid password');
  if (httpUser != null && httpUser !== '' && (typeof httpUser !== 'string' || !HTTP_USER_RE.test(httpUser))) throw new FixError('bad_request', 'invalid device user name');
  const hu = httpUser || 'admin';
  const family = await detect(request, ip);
  if (family === 'tasmota') {
    const root = rootOf(user, acl, ['tasmota', 'devices']);
    if (!root) throw new FixError('unsupported_topic', 'the account has no topic <root>/<account>/#');
    const cmnd = `Backlog Topic ${user}; FullTopic ${root}/%topic%/%prefix%/`;
    const res = await request({ ip, method: 'POST', path: '/cm', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form(pw ? { user: hu, password: pw, cmnd } : { cmnd }) });
    const j = jsonOf(res);
    if (res.status === 401 || (j && typeof j.WARNING === 'string' && /password/i.test(j.WARNING))) {
      throw new FixError(pw ? 'auth_failed' : 'auth_required', pw ? 'the device did not accept the password' : 'the device has a password');
    }
    if (res.status !== 200) throw new FixError('device_error', 'the device refused the settings');
    return { ok: true, family, topic: `${root}/${user}` };
  }
  if (family === 'shelly2') {
    const root = rootOf(user, acl, ['shellies', 'devices']);
    if (!root) throw new FixError('unsupported_topic', 'the account has no topic <root>/<account>/#');
    await gen2Rpc(request, ip, 'MQTT.SetConfig', { config: { topic_prefix: `${root}/${user}` } }, pw);
    await gen2Rpc(request, ip, 'Shelly.Reboot', {}, pw).catch(() => null); // startet neu, während es antwortet
    return { ok: true, family, topic: `${root}/${user}` };
  }
  // Shelly Gen1: Thema immer shellies/<mqtt_id>
  if (rootOf(user, acl, ['shellies']) !== 'shellies') throw new FixError('unsupported_topic', 'a Shelly of the first generation needs the topic shellies/<account>/#');
  const auth = pw ? { Authorization: 'Basic ' + Buffer.from(`${hu}:${pw}`).toString('base64') } : {};
  const res = await request({ ip, method: 'POST', path: '/settings', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...auth }, body: form({ mqtt_id: user }) });
  if (res.status === 401) throw new FixError(pw ? 'auth_failed' : 'auth_required', pw ? 'the device did not accept the password' : 'the device has a password');
  if (res.status !== 200) throw new FixError('device_error', 'the device refused the settings');
  await request({ ip, method: 'POST', path: '/reboot', headers: auth, body: '' }).catch(() => null);
  return { ok: true, family, topic: `shellies/${user}` };
}

module.exports = { fixDevice, rootOf, detect, parseChallenge, digestHeader, privateIp, FixError };
