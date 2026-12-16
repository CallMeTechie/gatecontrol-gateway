'use strict';

// Netzwerk der Edge-Teile, ausgeführt im Edge-Host (Vertrag Abschnitt 5).
// Der Plugin-Prozess selbst hat keine Netzfunktionen (Sperre im Bootstrap);
// jede gc.lan.*-Anfrage kommt über IPC hierher und wird gegen die wirksamen
// Fähigkeiten und die LAN-Grenzen geprüft – zentral an einer Stelle.

const dgram = require('node:dgram');
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const { LIMITS } = require('./constants');
const { DeniedError, checkPort } = require('./lanGuard');
const { PinnedHttpsAgent, normalizeFingerprint, inspectLeafCertificate, PIN_MISMATCH_CODE } = require('../proxy/tlsPin');
const { parseArp } = require('../discovery/tcpSweep');

const HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'proxy-authorization']);
const TCP_CONNECT_TIMEOUT_MS = 10000;
const TLS_PROBE_TIMEOUT_MS = 10000;
const NEIGHBORS_MAX = 256;

class NetError extends Error {
  /** `data`: zusätzliche Felder, die der Edge-Teil am Fehler sieht (z. B. sha256 bei tls_pin_mismatch). */
  constructor(code, message, data = null) { super(message); this.code = code; if (data) this.data = data; }
}

function decodeB64(b64, max) {
  if (b64 === null || b64 === undefined) return Buffer.alloc(0);
  if (typeof b64 !== 'string') throw new NetError('bad_request', 'payload must be base64');
  const buf = Buffer.from(b64, 'base64');
  if (buf.length > max) throw new NetError('too_large', `payload larger than ${max} bytes`);
  return buf;
}

/** IPv4-Adressen der LAN-Schnittstellen (für Multicast-Beitritte). */
function lanInterfaceAddrs(guard) {
  const out = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) if (a.family === 'IPv4' && !a.internal && guard.allowed(a.address)) out.push(a.address);
  }
  return out;
}

class PluginNet {
  /**
   * @param {object} o
   * @param {string} o.pluginId
   * @param {() => object} o.caps   wirksame Fähigkeiten
   * @param {object} o.guard        makeLanGuard()
   * @param {(msg:object)=>void} o.toChild
   * @param {object} [o.mdns]       MdnsService
   */
  /** `readArp`: Inhalt von /proc/net/arp (für Tests austauschbar). */
  constructor({ pluginId, caps, guard, toChild, mdns, logger, readArp = () => fs.readFileSync('/proc/net/arp', 'utf8') }) {
    this.readArp = readArp;
    this.pluginId = pluginId;
    this.caps = caps;
    this.guard = guard;
    this.toChild = toChild;
    this.mdns = mdns;
    this.logger = logger || { debug() {}, warn() {} };
    this.udp = new Map();
    this.tcp = new Map();
    this.browses = new Map();
    this.ephemeral = null;
    this.ephemeralReady = null;
    this.nextId = 0;
  }

  apis() {
    return {
      'udp.bind': (a) => this.udpBind(a),
      'udp.send': (a) => this.udpSend(a),
      'udp.close': (a) => this.udpClose(a),
      'tcp.connect': (a) => this.tcpConnect(a),
      'tcp.write': (a) => this.tcpWrite(a),
      'tcp.end': (a) => this.tcpEnd(a),
      'tcp.destroy': (a) => this.tcpDestroy(a),
      'http.request': (a) => this.httpRequest(a),
      'tls.fingerprint': (a) => this.tlsFingerprint(a),
      'mdns.browse': (a) => this.mdnsBrowse(a),
      'mdns.stop': (a) => this.mdnsStop(a),
      'serial.open': (a) => this.serialOpen(a),
      'lan.neighbors': (a) => this.lanNeighbors(a),
    };
  }

  need(cond, what) {
    if (!cond) throw new DeniedError(`capability ${what} not approved for this plugin`);
  }

  // ─── UDP ───────────────────────────────────────

  async udpBind({ port, multicast = [] }) {
    const c = this.caps().udp;
    this.need(c && Number.isInteger(port) && c.ports.includes(port), `udp port ${port}`);
    const groups = Array.isArray(multicast) ? multicast : [];
    for (const g of groups) this.need(c.multicast.includes(g), `udp multicast ${g}`);
    if (this.udp.size >= LIMITS.udpSocketsPerPlugin) throw new NetError('busy', 'too many UDP sockets');
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: groups.length > 0 });
    const id = ++this.nextId;
    await new Promise((resolve, reject) => {
      sock.once('error', reject);
      sock.bind(port, () => { sock.off('error', reject); resolve(); });
    }).catch((e) => { try { sock.close(); } catch { /* zu */ } throw new NetError('net_error', `udp bind ${port}: ${e.code || e.message}`); });
    for (const g of groups) {
      const ifs = lanInterfaceAddrs(this.guard);
      if (!ifs.length) { try { sock.addMembership(g); } catch { /* ohne LAN keine Gruppe */ } }
      for (const ip of ifs) { try { sock.addMembership(g, ip); } catch (e) { this.logger.debug({ err: e.message, g, ip }, 'edge: addMembership failed'); } }
    }
    sock.on('message', (msg, rinfo) => {
      // nur Absender aus dem LAN (Antworten auf Multicast kommen von LAN-Geräten)
      if (!this.guard.allowed(rinfo.address)) return;
      this.toChild({ t: 'udp', id, b64: msg.subarray(0, LIMITS.udpDatagramBytes).toString('base64'), address: rinfo.address, port: rinfo.port });
    });
    sock.on('error', (e) => this.logger.debug({ err: e.message, plugin: this.pluginId }, 'edge: udp socket error'));
    this.udp.set(id, sock);
    return { id, port };
  }

  async udpSend({ id, host, port, b64 }) {
    const c = this.caps().udp;
    this.need(!!c, 'udp');
    checkPort(port);
    // Broadcast (255.255.255.255 oder Broadcast-Adresse eines LAN-Subnetzes): nur mit udp.broadcast und nur an
    // die eigenen UDP-Ports; 255.255.255.255 geht an die Broadcast-Adresse jedes privaten LAN-Subnetzes
    const targets = this.guard.broadcastTargets ? this.guard.broadcastTargets(host) : null;
    if (targets) {
      this.need(c.broadcast === true, 'udp.broadcast');
      this.need(c.ports.includes(port), `udp port ${port} (broadcast only to the plugin's UDP ports)`);
      if (!targets.length) throw new DeniedError('no LAN subnet with a broadcast address');
    } else {
      this.guard.check(host, { multicast: c.multicast });
    }
    const buf = decodeB64(b64, LIMITS.udpDatagramBytes);
    let sock;
    if (id !== undefined && id !== null) {
      sock = this.udp.get(id);
      if (!sock) throw new NetError('not_found', 'udp socket closed');
    } else {
      sock = await this.ephemeralSocket();
    }
    const sendTo = (to) => new Promise((resolve, reject) => sock.send(buf, port, to, (e) => (e ? reject(new NetError('net_error', `udp send: ${e.code || e.message}`)) : resolve())));
    if (!targets) { await sendTo(host); return {}; }
    // SO_BROADCAST erst, wenn ein Broadcast erlaubt ist; jedes Senden prüft das Ziel trotzdem oben
    try { sock.setBroadcast(true); } catch (e) { throw new NetError('net_error', `udp broadcast: ${e.code || e.message}`); }
    let sent = 0;
    let last = null;
    for (const to of targets) {
      try { await sendTo(to); sent++; } catch (e) { last = e; }
    }
    if (!sent && last) throw last;
    return { sent };
  }

  /**
   * Der flüchtige Socket für gc.lan.udp.send ohne gebundenen Port – gleich gebunden (Port 0), weil
   * SO_BROADCAST einen gebundenen Socket braucht. Gleichzeitige Aufrufe warten auf dasselbe Binden.
   */
  ephemeralSocket() {
    if (!this.ephemeral) {
      const sock = dgram.createSocket('udp4');
      sock.on('message', (msg, rinfo) => {
        if (!this.guard.allowed(rinfo.address)) return;
        this.toChild({ t: 'udp', id: 0, b64: msg.subarray(0, LIMITS.udpDatagramBytes).toString('base64'), address: rinfo.address, port: rinfo.port });
      });
      this.ephemeral = sock;
      this.ephemeralReady = new Promise((resolve, reject) => {
        sock.once('error', reject);
        sock.bind(0, () => { sock.off('error', reject); sock.on('error', () => {}); resolve(sock); });
      }).catch((e) => {
        if (this.ephemeral === sock) { this.ephemeral = null; this.ephemeralReady = null; }
        try { sock.close(); } catch { /* zu */ }
        throw new NetError('net_error', `udp bind: ${e.code || e.message}`);
      });
    }
    return this.ephemeralReady;
  }

  udpClose({ id }) {
    const s = this.udp.get(id);
    if (s) { this.udp.delete(id); try { s.close(); } catch { /* zu */ } }
    return {};
  }

  // ─── TCP ───────────────────────────────────────

  tcpConnect({ host, port }) {
    const c = this.caps().tcp;
    this.need(c && c.lan === true, 'tcp.lan');
    this.guard.check(host);
    checkPort(port);
    if (this.tcp.size >= LIMITS.tcpSocketsPerPlugin) throw new NetError('busy', `too many TCP connections (at most ${LIMITS.tcpSocketsPerPlugin})`);
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const sock = net.connect({ host, port });
      let open = false;
      const t = setTimeout(() => { sock.destroy(); reject(new NetError('timeout', 'tcp connect timed out')); }, TCP_CONNECT_TIMEOUT_MS);
      sock.once('connect', () => {
        clearTimeout(t);
        open = true;
        this.tcp.set(id, sock);
        resolve({ id, remoteAddress: sock.remoteAddress, remotePort: sock.remotePort });
      });
      sock.on('data', (d) => this.toChild({ t: 'sock', id, ev: 'data', b64: d.toString('base64') }));
      sock.on('end', () => this.toChild({ t: 'sock', id, ev: 'end' }));
      sock.on('error', (e) => {
        clearTimeout(t);
        if (!open) reject(new NetError('net_error', `tcp connect: ${e.code || e.message}`));
        else this.toChild({ t: 'sock', id, ev: 'error', error: e.code || e.message });
      });
      sock.on('close', () => { if (this.tcp.delete(id)) this.toChild({ t: 'sock', id, ev: 'close' }); });
    });
  }

  tcpSocket(id) {
    const s = this.tcp.get(id);
    if (!s) throw new NetError('not_found', 'connection closed');
    return s;
  }

  async tcpWrite({ id, b64 }) {
    const s = this.tcpSocket(id);
    const buf = decodeB64(b64, LIMITS.tcpWriteBufferBytes);
    if (s.writableLength + buf.length > LIMITS.tcpWriteBufferBytes) throw new NetError('busy', 'write buffer full');
    // alle Verbindungen des Edge-Teils zusammen (mit 64 Verbindungen sonst bis 64 MB im Gateway)
    let total = buf.length;
    for (const x of this.tcp.values()) total += x.writableLength;
    if (total > LIMITS.tcpWriteBufferTotalBytes) throw new NetError('busy', 'write buffers of this edge part full');
    await new Promise((resolve, reject) => s.write(buf, (e) => (e ? reject(new NetError('net_error', e.message)) : resolve())));
    return {};
  }

  tcpEnd({ id }) { const s = this.tcp.get(id); if (s) s.end(); return {}; }

  tcpDestroy({ id }) { const s = this.tcp.get(id); if (s) { this.tcp.delete(id); s.destroy(); } return {}; }

  // ─── HTTP ──────────────────────────────────────

  /**
   * TLS-Prüfung einer HTTPS-Anfrage – es gibt keinen Weg ohne Prüfung:
   *  - Standard: volle Prüfung (Kette + Name/IP-SAN), rejectUnauthorized: true;
   *  - `pinSha256`: SHA-256 des Leaf-Zertifikats (wie `backend_tls_fingerprint`
   *    der HTTPS-Routen, src/proxy/tlsPin.js) – dann ersetzt der Pin die
   *    Kettenprüfung, und die Anfrage bekommt den Socket erst nach passendem Pin.
   *    So sprechen Edge-Teile Geräte mit selbstsigniertem Zertifikat an; den
   *    Fingerabdruck liefert beim ersten Kontakt tlsFingerprint().
   */
  tlsOptions(u, port, { pinSha256 }) {
    if (u.protocol !== 'https:') {
      if (pinSha256) throw new NetError('bad_request', 'pinSha256 only for https');
      return {};
    }
    if (pinSha256 !== undefined && pinSha256 !== null) {
      const fp = normalizeFingerprint(pinSha256);
      if (!fp) throw new NetError('bad_request', 'pinSha256 must be the SHA-256 of the certificate (64 hex characters)');
      return { agent: new PinnedHttpsAgent({ host: u.hostname, port, fingerprint: fp }) };
    }
    return { agent: false, rejectUnauthorized: true };
  }

  /**
   * gc.lan.tlsFingerprint({host, port, timeoutMs}): nur der TLS-Handshake
   * (keine Anwendungsdaten, Socket danach geschlossen) → Zusammenfassung des
   * Leaf-Zertifikats `{sha256, subject, issuer, validTo, selfSigned}`, damit
   * ein Plugin den Fingerabdruck beim ersten Kontakt dem Admin zeigen und als
   * `pinSha256` speichern kann (trust on first use). Dieselben Ziele wie
   * gc.lan.http/tcp: Fähigkeit `http.lan` oder `tcp.lan`, nur LAN-Adressen.
   */
  /**
   * gc.lan.neighbors() (Merkmal lan-neighbors): die Nachbarn des Gateways im Heimnetz aus seiner ARP-Tabelle –
   * nur vollständige Einträge mit Adressen, die ein Edge-Teil per HTTP erreichen dürfte (privates LAN, nie
   * Tunnel oder Server), höchstens 256. Fähigkeit http.lan: wer Geräte per HTTP fragen darf, darf wissen,
   * welche Adressen es gibt. Nichts wird gesendet – das Gateway liest nur, was es ohnehin kennt.
   */
  async lanNeighbors() {
    const c = this.caps().http;
    this.need(c && c.lan === true, 'http.lan');
    let map;
    try { map = parseArp(this.readArp()); } catch { map = new Map(); }
    const out = [];
    for (const [ip, mac] of map) {
      if (out.length >= NEIGHBORS_MAX) break;
      if (this.guard.allowed(ip)) out.push({ ip, mac });
    }
    return { neighbors: out };
  }

  async tlsFingerprint({ host, port = 443, timeoutMs } = {}) {
    const c = this.caps();
    this.need((c.http && c.http.lan === true) || (c.tcp && c.tcp.lan === true), 'http.lan or tcp.lan');
    this.guard.check(host);
    checkPort(port);
    const limit = Math.max(1000, Math.min(LIMITS.httpTimeoutMaxMs, Number.isFinite(timeoutMs) ? timeoutMs : TLS_PROBE_TIMEOUT_MS));
    try {
      return await inspectLeafCertificate({ host, port, timeoutMs: limit });
    } catch (e) {
      if (e.code === 'ETIMEDOUT') throw new NetError('timeout', `TLS handshake with ${host}:${port} timed out`);
      if (e.code === 'ERR_TLS_NO_CERTIFICATE') throw new NetError('tls_error', e.message);
      throw new NetError('net_error', `tls: ${e.code || e.message}`);
    }
  }

  async httpRequest({ method = 'GET', url, headers = {}, b64 = null, timeoutMs, pinSha256 = null, insecure }) {
    const c = this.caps().http;
    this.need(c && c.lan === true, 'http.lan');
    // HTTPS ohne Zertifikatsprüfung gibt es nicht (mehr) – nie still mit Prüfung weitermachen
    if (insecure !== undefined && insecure !== null && insecure !== false) {
      throw new DeniedError('insecure HTTPS is not available — pin the certificate with pinSha256 (see gc.lan.tlsFingerprint)');
    }
    let u;
    try { u = new URL(String(url)); } catch { throw new NetError('bad_request', 'invalid url'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new NetError('bad_request', 'only http and https');
    if (u.username || u.password) throw new NetError('bad_request', 'credentials in the url are not allowed (use a header)');
    this.guard.check(u.hostname);
    const port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
    checkPort(port);
    const m = String(method).toUpperCase();
    if (!HTTP_METHODS.has(m)) throw new NetError('bad_request', `method ${m} not allowed`);
    const body = decodeB64(b64, LIMITS.httpRequestBytes);
    const hdrs = {};
    if (headers && typeof headers === 'object') {
      for (const [k, v] of Object.entries(headers)) {
        const key = String(k).toLowerCase();
        if (!/^[a-z0-9!#$%&'*+.^_`|~-]{1,64}$/.test(key) || HOP_HEADERS.has(key)) continue;
        if (typeof v !== 'string' && typeof v !== 'number') continue;
        const val = String(v);
        if (/[\r\n\0]/.test(val) || val.length > 4096) continue;
        hdrs[key] = val;
      }
    }
    if (body.length) hdrs['content-length'] = String(body.length);
    const limit = Math.max(1000, Math.min(LIMITS.httpTimeoutMaxMs, Number.isFinite(timeoutMs) ? timeoutMs : LIMITS.httpTimeoutMaxMs));
    const mod = u.protocol === 'https:' ? https : http;
    const opts = { method: m, headers: hdrs, agent: false, timeout: limit, ...this.tlsOptions(u, port, { pinSha256 }) };
    return new Promise((resolve, reject) => {
      const deadline = setTimeout(() => req.destroy(new NetError('timeout', 'http request timed out')), limit);
      const req = mod.request(u, opts, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (d) => {
          size += d.length;
          if (size > LIMITS.httpResponseBytes) { req.destroy(new NetError('too_large', 'response larger than 5 MB')); return; }
          chunks.push(d);
        });
        res.on('end', () => {
          clearTimeout(deadline);
          const out = {};
          for (const [k, v] of Object.entries(res.headers)) out[k] = Array.isArray(v) ? v.join(', ') : String(v);
          resolve({ status: res.statusCode, headers: out, b64: Buffer.concat(chunks).toString('base64') });
        });
        res.on('error', (e) => { clearTimeout(deadline); reject(e instanceof NetError ? e : new NetError('net_error', e.message)); });
      });
      req.on('timeout', () => req.destroy(new NetError('timeout', 'http request timed out')));
      req.on('error', (e) => {
        clearTimeout(deadline);
        if (e instanceof NetError) return reject(e);
        if (e.code === PIN_MISMATCH_CODE) {
          return reject(new NetError('tls_pin_mismatch', `certificate of ${u.hostname}:${port} does not match pinSha256 (seen ${e.actualFingerprint})`,
            { sha256: e.actualFingerprint, expectedSha256: e.expectedFingerprint, certificate: e.peerCertificate || null }));
        }
        if (/CERT|SELF_SIGNED|UNABLE_TO|ERR_TLS/.test(String(e.code))) return reject(new NetError('tls_error', `${e.code}: certificate not trusted — pin it with pinSha256 (gc.lan.tlsFingerprint)`));
        return reject(new NetError('net_error', `http: ${e.code || e.message}`));
      });
      if (body.length) req.write(body);
      req.end();
    });
  }

  // ─── mDNS ──────────────────────────────────────

  mdnsBrowse({ service }) {
    const c = this.caps().mdns;
    this.need(c && c.services.includes(service), `mdns ${service}`);
    if (!this.mdns) throw new NetError('not_available', 'mDNS not available');
    if (this.browses.size >= LIMITS.mdnsBrowsesPerPlugin) throw new NetError('busy', 'too many mDNS browses');
    const id = ++this.nextId;
    const mid = this.mdns.browse(service, (found) => {
      if (!this.guard.allowed(found.ip)) return;
      this.toChild({ t: 'mdns', id, service: found });
    });
    this.browses.set(id, mid);
    return { id };
  }

  mdnsStop({ id }) {
    const mid = this.browses.get(id);
    if (mid !== undefined) { this.browses.delete(id); this.mdns.stopBrowse(mid); }
    return {};
  }

  // ─── Seriell (v1: Fähigkeit wird geprüft, Gerät noch nicht durchgereicht) ──

  serialOpen({ name }) {
    const s = this.caps().serial;
    this.need(Array.isArray(s) && s.includes(name), `serial ${name}`);
    throw new NetError('not_available', 'serial devices are not passed to the edge container yet');
  }

  closeAll() {
    for (const s of this.udp.values()) { try { s.close(); } catch { /* zu */ } }
    this.udp.clear();
    if (this.ephemeral) { try { this.ephemeral.close(); } catch { /* zu */ } this.ephemeral = null; this.ephemeralReady = null; }
    for (const s of this.tcp.values()) s.destroy();
    this.tcp.clear();
    for (const mid of this.browses.values()) this.mdns.stopBrowse(mid);
    this.browses.clear();
  }
}

module.exports = { PluginNet, NetError };
