'use strict';

// Nachweis „ich bin zu Hause und sitze an diesem Gerät“ (docs/home-proof.md, Fähigkeit home-proof).
//
// Der Server kennt eine Person ohne VPN nur an ihrem Zugang, nicht ihr Gerät im Heimnetz. Er nennt dem
// Gateway deshalb den SHA-256 einer einmaligen Zufallszahl (open). Erst dann und höchstens 60 s lang
// lauscht ein HTTPS-Empfänger auf den LAN-Adressen. Die App schickt die Zahl dorthin; die MAC dazu liest
// das Gateway selbst aus der Nachbartabelle und meldet sie durch den Tunnel. Was das Gerät über sich sagt,
// zählt nicht. Wem es gehört und was das erlaubt, entscheidet allein der Server.

const crypto = require('node:crypto');
const https = require('node:https');
const path = require('node:path');
const logger = require('../logger');
const { loadOrCreate } = require('../cache/selfsigned');
const { freshMacs, plainIp } = require('../dns/neighbors');
const { lanListenAddresses } = require('../dns/server');

const REPORT_PATH = '/api/v1/gateway/home-proof';
const PROOF_PATH = '/home-proof';
const HEADER = 'x-gatecontrol-proof';
const PORTS = Object.freeze([8444, 8445, 8446]);
const LIMITS = Object.freeze({ ttlMs: 60_000, open: 32, body: 256, connections: 32, connectionsPerAddress: 4, perAddress: 10, windowMs: 60_000, requestMs: 5_000, addresses: 256 });
const HASH_RE = /^[0-9a-f]{64}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{43}$/; // 32 Byte, base64url

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

class HomeProof {
  constructor({
    reporter, stateDir, tunnelIp = null, routerIp = () => null, reservedPort = () => null, ports = PORTS,
    addresses = null, macsOf = freshMacs, tls = null, mono = () => performance.now(), ttlMs = LIMITS.ttlMs,
  }) {
    Object.assign(this, { reporter, stateDir, routerIp, reservedPort, ports, macsOf, mono, ttlMs });
    this.tlsOverride = tls;
    this.tls = null;
    const exclude = tunnelIp ? [tunnelIp] : [];
    this.addresses = addresses || (() => lanListenAddresses({ exclude, linkLocal: false }));
    this.pending = new Map();  // sha256 der Zahl → Ende (monotone Uhr)
    this.tries = new Map();    // Adresse → { n, until }
    this.servers = new Map();  // Adresse → https.Server
    this.sockets = new Map();  // Adresse des Geräts → offene Verbindungen
    this.port = null;
    this.timer = null;
    this.opening = null;
    this.stopped = false;
  }

  _tls() {
    if (!this.tls) this.tls = this.tlsOverride || loadOrCreate(path.join(this.stateDir, 'home-proof-tls'), { commonName: 'GateControl Gateway' });
    return this.tls;
  }

  /**
   * Der Server erwartet gleich eine Zahl mit diesem SHA-256. `drop`: eine frühere desselben Zugangs, die nicht mehr gilt.
   * → { urls, tlsSha256, seconds } | { error: 'invalid' | 'busy' | 'no_address' | 'port_busy' }
   */
  async open(hash, drop = null) {
    if (typeof hash !== 'string' || !HASH_RE.test(hash)) return { error: 'invalid' };
    this._prune();
    if (typeof drop === 'string') this.pending.delete(drop);
    if (!this.pending.has(hash) && this.pending.size >= LIMITS.open) return { error: 'busy' };
    this.pending.set(hash, this.mono() + this.ttlMs);
    this._arm();
    // ein zweiter Auftrag wartet, bis der erste lauscht, statt selbst zu binden
    const run = (this.opening || Promise.resolve()).then(() => this._listen());
    this.opening = run.catch(() => {});
    let state;
    try { state = await run; } catch (err) {
      logger.warn({ err: err.code || err.message }, 'home proof: receiver');
      state = 'port_busy';
    }
    if (state !== 'ok') {
      this.pending.delete(hash);
      this._arm();
      return { error: state };
    }
    const urls = [...this.servers.keys()].sort((a, b) => Number(a.includes(':')) - Number(b.includes(':')))
      .map((a) => `https://${a.includes(':') ? `[${a}]` : a}:${this.port}${PROOF_PATH}`);
    return { urls, tlsSha256: this._tls().sha256, seconds: this.ttlMs / 1000 };
  }

  /** Auf allen LAN-Adressen mit demselben Port lauschen; nie auf dem Port des Zwischenspeichers. */
  async _listen() {
    if (this.stopped) return 'no_address';
    const want = this.addresses().map((a) => a.address);
    if (!want.length) { this._close(); return 'no_address'; }
    if (this.servers.size === want.length && want.every((a) => this.servers.has(a))) return 'ok';
    this._close();
    for (const port of this.ports) {
      if (port && port === this.reservedPort()) continue;
      let at = port;
      try {
        for (const a of want) {
          const srv = await this._bind(a, at);
          this.servers.set(a, srv);
          at = srv.address().port; // nur Tests: Port 0
        }
        if (this.stopped) { this._close(); return 'no_address'; }
        this.port = at;
        return 'ok';
      } catch (err) {
        this._close();
        if (err.code !== 'EADDRINUSE') throw err;
      }
    }
    return 'port_busy';
  }

  _bind(address, port) {
    return new Promise((resolve, reject) => {
      const srv = https.createServer({ key: this._tls().key, cert: this._tls().cert, minVersion: 'TLSv1.2', maxHeaderSize: 4096, handshakeTimeout: LIMITS.requestMs }, (req, res) => {
        this._handle(req, res).catch((err) => {
          logger.warn({ err: err.code || err.message }, 'home proof: request');
          if (!res.headersSent) this._answer(res, 500, 'error'); else res.destroy();
        });
      });
      srv.maxConnections = LIMITS.connections;
      srv.headersTimeout = LIMITS.requestMs;
      srv.requestTimeout = LIMITS.requestMs;
      srv.connectionsCheckingInterval = 1_000;
      srv.maxRequestsPerSocket = 1;
      srv.on('connection', (s) => {
        s.on('error', () => {});
        // ein Gerät soll nicht alle Plätze belegen können
        const ip = plainIp(s.remoteAddress);
        const n = (this.sockets.get(ip) || 0) + 1;
        if (n > LIMITS.connectionsPerAddress) { s.destroy(); return; }
        this.sockets.set(ip, n);
        s.once('close', () => { const left = this.sockets.get(ip) - 1; if (left > 0) this.sockets.set(ip, left); else this.sockets.delete(ip); });
        s.setTimeout(20_000, () => s.destroy());
      });
      srv.on('tlsClientError', (_e, s) => s.destroy());
      srv.once('error', reject);
      srv.listen({ host: address, port, exclusive: true }, () => {
        srv.removeListener('error', reject);
        srv.on('error', () => {});
        resolve(srv);
      });
    });
  }

  _answer(res, status, code) {
    const body = JSON.stringify(status === 200 ? { ok: true } : { ok: false, code });
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', Connection: 'close' });
    res.end(body);
  }

  /** Höchstens 10 Versuche je Adresse und Minute. */
  _mayTry(ip) {
    const now = this.mono();
    const t = this.tries.get(ip);
    if (t && t.until > now) { t.n += 1; return t.n <= LIMITS.perAddress; }
    if (this.tries.size >= LIMITS.addresses) for (const [k, v] of this.tries) if (v.until <= now) this.tries.delete(k);
    if (this.tries.size >= LIMITS.addresses) return false;
    this.tries.set(ip, { n: 1, until: now + LIMITS.windowMs });
    return true;
  }

  async _handle(req, res) {
    const ip = plainIp(req.socket.remoteAddress);
    if (!this._mayTry(ip)) { req.resume(); return this._answer(res, 429, 'too_many'); }
    if (req.url !== PROOF_PATH) { req.resume(); return this._answer(res, 404, 'not_found'); }
    // Die eigene Kopfzeile kann eine fremde Webseite nicht ohne Vorabfrage senden, und die gibt es hier nicht.
    if (req.method !== 'POST' || req.headers[HEADER] !== '1' || req.headers.origin !== undefined) { req.resume(); return this._answer(res, 405, 'not_allowed'); }
    const nonce = await this._body(req);
    if (nonce === null) return this._answer(res, 400, 'invalid');
    const hash = sha256(nonce);
    const until = this.pending.get(hash);
    // gilt einmal: weg, bevor irgendetwas anderes geschieht
    this.pending.delete(hash);
    this._arm();
    if (until === undefined || until <= this.mono()) return this._answer(res, 403, 'unknown');
    // Nur was die Nachbartabelle jetzt und eindeutig sagt: Lässt sie sich nicht lesen oder steht die Adresse mit zwei
    // MACs darin (Kabel und WLAN im selben Netz, ein alter Eintrag), lieber kein Nachweis als einer für das falsche Gerät.
    const router = this.routerIp();
    const table = await this.macsOf(router ? [ip, router] : [ip]);
    const macs = table ? [...table.get(ip)] : null;
    if (!macs || macs.length > 1) return this._answer(res, 409, 'unsure');
    if (!macs.length || (router && (ip === plainIp(router) || table.get(plainIp(router)).has(macs[0])))) return this._answer(res, 409, 'behind_router');
    const mac = macs[0];
    const r = await this.reporter.post(REPORT_PATH, { hash, mac, ip });
    if (r.ok) return this._answer(res, 200);
    return this._answer(res, r.status === 403 || r.status === 404 ? 403 : 502, r.status === 403 || r.status === 404 ? 'unknown' : 'server');
  }

  /** { "nonce": "…" }, höchstens 256 Byte → die Zahl oder null */
  _body(req) {
    return new Promise((resolve) => {
      const parts = [];
      let size = 0;
      let over = false;
      const done = (v) => { if (!over) { over = true; resolve(v); } };
      req.on('data', (c) => {
        size += c.length;
        if (size > LIMITS.body) done(null); else parts.push(c);
      });
      req.on('error', () => done(null));
      req.on('aborted', () => done(null));
      req.on('end', () => {
        let b = null;
        try { b = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch (_e) { /* kein JSON */ }
        done(b && typeof b === 'object' && typeof b.nonce === 'string' && NONCE_RE.test(b.nonce) ? b.nonce : null);
      });
    });
  }

  _prune() {
    const now = this.mono();
    for (const [h, until] of this.pending) if (until <= now) this.pending.delete(h);
  }

  /** Zu, sobald keine Zahl mehr erwartet wird; laufende Antworten gehen noch hinaus. */
  _arm() {
    clearTimeout(this.timer);
    this.timer = null;
    this._prune();
    if (!this.pending.size) {
      if (this.servers.size) this._close();
      return;
    }
    const next = Math.min(...this.pending.values()) - this.mono();
    this.timer = setTimeout(() => this._arm(), Math.max(50, next + 5));
    this.timer.unref();
  }

  _close() {
    for (const srv of this.servers.values()) { srv.close(); srv.closeIdleConnections(); }
    this.servers.clear();
    this.port = null;
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.pending.clear();
    for (const srv of this.servers.values()) srv.closeAllConnections();
    this._close();
  }

  /** Nur der Zustand, nie eine Zahl, Adresse oder MAC. */
  featureTelemetry() { return { enabled: true, open: this.servers.size > 0, port: this.port }; }
}

module.exports = { HomeProof, REPORT_PATH, PROOF_PATH, HEADER, PORTS, LIMITS };
