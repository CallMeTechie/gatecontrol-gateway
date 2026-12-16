'use strict';

// MQTT (docs/edge.md "MQTT"): läuft im Gateway-Container (neue Compose-Datei,
// Edge ohne Netz: Dateien nach /gc-mqtt-conf, Edge-Teile rufen gc.mqtt.* per
// RPC, bridge.js) oder – alte Compose-Datei mit Netzgrenze – im Edge-Host.
// Schreibt die Broker-Dateien aus
// dem Sollzustand, hält das interne Konto `gc-edge` am lokalen Broker,
// verteilt Nachrichten an die Edge-Teile (gc.mqtt.*) und kündigt den Broker
// per mDNS als _mqtt._tcp an. Das interne Konto darf nur die pluginTopics;
// jedes Plugin zusätzlich nur seine genehmigten mqtt.topics.
//
// TLS (state.mqtt.tls, Standard aus): zusätzlich Port 8883 an den LAN-Adressen,
// mit einem selbst erzeugten Zertifikat (src/cache/selfsigned.js). Es liegt in
// `tlsDir` (Gateway: /state/mqtt-tls) und bleibt über Neustarts gleich; sein
// Fingerabdruck (SHA-256) geht mit dem Status an den Server, damit man ihn in
// Geräten hinterlegen kann. Port 1883 bleibt daneben offen.
//
// Gerätezertifikat (features.mqtt_tls.vpn_cert, Standard aus; docs/vpn-cert.md
// „MQTT mit dem Gerätezertifikat“): statt des selbst erzeugten nimmt Port 8883
// das weitergegebene Wildcard *.geraete.<zone> (src/vpncert/vpnCert.js), dazu
// lauscht 8883 auch an der Tunnel-Adresse. Name `<vpn_name>.<Bereich>`
// (vom Server: mqtt-<gateway>, eine Ebene unter dem Bereich, damit das Wildcard
// ihn deckt). Nur mit gültigem Zertifikat – fehlt es, ist es abgelaufen oder
// der Schalter aus, gilt wieder das selbst erzeugte. Eine Erneuerung ändert nur
// die Dateien (SIGHUP, broker.js); Clients bleiben verbunden.
//
// Zweiter Port für Geräte mit Fingerabdruck (features.mqtt_tls.fingerprint_port,
// Standard aus, nur zusammen mit dem Gerätezertifikat): solange Port 8883 das
// Gerätezertifikat hat, lauscht zusätzlich Port 8884 mit dem selbst erzeugten
// Zertifikat (derselbe Fingerabdruck wie bisher auf 8883) – an denselben Adressen
// wie 8883 (am Tunnel nur, wenn dort 8884 frei ist). Fällt 8883 auf das selbst
// erzeugte zurück, entfällt 8884. Eine Erneuerung des Gerätezertifikats berührt
// die Dateien von 8884 nicht (eigener Ordner tls-self/), Verbindungen bleiben.
//
// Verbundene Clients (Status `clients`, `clientList`, `untracked`, `accounts`):
// alles aus EINER Quelle, den Verbindungsmeldungen des Brokers ($SYS/broker/log/N):
// je Client-ID eine Sitzung { Konto, Adresse, seit, Protokoll, TLS }. Zähler,
// Liste und „Konto verbunden“ passen dadurch immer zueinander. Früher kam der
// Zähler aus $SYS/broker/clients/connected – den veröffentlicht Mosquitto nur
// alle sys_interval (10 s) und nur bei Änderung, und er löste keine Statusmeldung
// aus: zum Server ging bei jedem Verbinden/Trennen der Zähler von VORHER (Konto
// „verbunden“, aber „0 Clients“ – und umgekehrt).
// Übernahme (gleiche Client-ID verbindet neu): Mosquitto meldet erst „Client X
// [alte Adresse] disconnected: session taken over.“, dann die neue Verbindung.
// Eine Trennmeldung mit ANDERER Adresse als die bekannte Sitzung (abgelehnter
// Anmeldeversuch mit falschem Passwort, alte Verbindung nach der neuen) lässt die
// Sitzung stehen. $SYS/broker/clients/connected dient nur noch dazu, Clients zu
// erkennen, die schon vor dem Abo der Meldungen verbunden waren (Neustart des
// Gateway-Dienstes bei laufendem Broker): `untracked` – ohne Einzelheiten.
//
// Themenprüfung (Status `accounts[].topics`): Mosquitto meldet abgelehnte
// Nachrichten („Denied PUBLISH from …“, 2.1.2: handle_publish.c) nur auf
// Log-Stufe debug – und die geht nie nach $SYS/broker/log/* (logging.c lässt
// debug für log_dest topic aus); debug auf stdout würde jede Nachricht ins
// Container-Log schreiben. Stattdessen: das interne Konto LIEST die Themen,
// auf die Gerätekonten schreiben dürfen (Konten, deren Schreibthema den
// Kontonamen als Ebene hat: devices/<konto>/#, tasmota/<konto>/#,
// shellies/<konto>/# …), über eine zweite Verbindung (`gc-edge-watch-…` –
// Mosquitto liefert überlappende Abos doppelt, die Edge-Teile sollen nichts
// doppelt bekommen). Ein Gerät, das seit SILENT_MS verbunden ist und in der
// Zeit nichts auf seine erlaubten Themen geschickt hat, sendet auf gesperrte
// (Tasmota mit Full Topic %prefix%/%topic%/, falsches Topic, Shelly mit
// Standard-Präfix): `topics: 'silent'`. Ein Gerät meldet sich beim Verbinden
// sofort (Tasmota LWT, Shelly online) – mit richtigen Themen also `ok`.
// „Korrigieren“ (fix.js, POST /api/mqtt/fix) setzt die Themen dann im Gerät.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { BrokerFiles, hashPassword, INTERNAL_USER, PORT, TLS_PORT, TLS_FP_PORT } = require('./broker');
const { loadOrCreate } = require('../../cache/selfsigned');
const { MqttClient } = require('./client');
const topics = require('../topics');
const { LIMITS } = require('../constants');
const { isPhysicalLan } = require('../../discovery/lanInterfaces');

class MqttError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** Eigene IPv4-Adressen der LAN-Schnittstellen (RFC 1918) – dort lauscht der Broker. */
function lanAddresses(ifaces = os.networkInterfaces()) {
  const out = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!isPhysicalLan(name)) continue;
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const [x, y] = a.address.split('.').map(Number);
      if (x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168)) out.push(a.address);
    }
  }
  return [...new Set(out)].sort();
}

// Mosquitto 2.1: "Client <id> [<ip>:<port>] disconnected[: <Grund>]." (ältere ohne Adresse,
// "closed its connection", "has exceeded timeout", "Socket error on client <id>, disconnecting.")
const DISCONNECT_RE = /Client (\S+)(?: \[([^\]]*)\])? (?:disconnected|closed its connection|has exceeded timeout)/;
const SOCKET_ERROR_RE = /Socket error on client (\S+), disconnecting/;
// "New client connected from <ip>:<port> as <id> (p<Protokoll>, c<clean>, k<keepalive>[, u'<Konto>'])."
const CONNECT_RE = /New client connected from (\S+):(\d+) as (\S+) \(p(\d+), c\d+, k\d+(?:, u'(.*)')?\)\.?\s*$/;
// direkt nach der Verbindung, nur mit TLS: "Client <id> negotiated <Version> cipher <Name>"
const TLS_RE = /Client (\S+) negotiated \S+ cipher /;
// Mosquitto: p3 = MQTT 3.1, p4 = 3.1.1, p5 = 5.0
const PROTOCOLS = { 3: '3.1', 4: '3.1.1', 5: '5.0' };
const MAX_SESSIONS = 1024;
const WATCH_MAX = 256;         // gelesene Themen der Themenprüfung
const SILENT_MS = 90 * 1000;   // so lange verbunden ohne Nachricht auf erlaubte Themen → silent
const CHECK_MS = 15 * 1000;    // Themenprüfung: Abos nachziehen, Ergebnis neu bewerten   // gemerkte Sitzungen (nur angemeldete Clients erscheinen in den Meldungen)
const MAX_CLIENT_LIST = 128; // in der Statusmeldung (ein WebSocket-Frame: 64 KB)
const ID_MAX = 64;

const HOST_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Ist `ip` eine eigene IPv4-Adresse (die Tunnel-Adresse ist erst da, wenn WireGuard läuft)? */
function hasLocalAddress(ip, ifaces = os.networkInterfaces()) {
  if (!ip) return false;
  return Object.values(ifaces).some((list) => (list || []).some((a) => a.family === 'IPv4' && a.address === ip));
}

/**
 * Gerätekonten der Themenprüfung: Konto → Themen, auf die es schreiben darf – nur Konten, bei denen
 * ein Schreibthema den Kontonamen als eigene Ebene hat (Vorlagen devices/<konto>/#, tasmota/<konto>/# …).
 * Konten für Programme (Home Assistant mit tasmota/#, nur lesend) prüft niemand.
 */
function watchedAccounts(accounts) {
  const out = new Map();
  for (const a of accounts || []) {
    if (!a || typeof a.user !== 'string' || !Array.isArray(a.acl)) continue;
    const writes = a.acl.filter((r) => r && r.access !== 'read' && topics.validFilter(r.topic) && !r.topic.startsWith('$')).map((r) => r.topic);
    if (writes.some((t) => t.split('/').includes(a.user))) out.set(a.user, [...new Set(writes)]);
  }
  return out;
}

/** Fingerabdruck (SHA-256 über DER, hex) des ersten Zertifikats und Ablauf; prüft, ob der Schlüssel passt. */
function inspectPair(certPem, keyPem) {
  const x = new crypto.X509Certificate(certPem);
  if (!x.checkPrivateKey(crypto.createPrivateKey(keyPem))) return null;
  return { sha256: crypto.createHash('sha256').update(x.raw).digest('hex'), notAfter: new Date(x.validTo).getTime() };
}

class MqttManager {
  /**
   * @param {string} [o.tlsDir]  wo das Zertifikat des TLS-Listeners bleibt (übersteht Neustarts);
   *                             ohne Angabe ein Ordner in `dir` (alte Compose-Datei: eigenes Volume)
   */
  constructor({ dir, brokerDir, tlsDir, logger, mdns = null, hostname = os.hostname(), getLanAddrs = lanAddresses, clientFactory, retryMs = 5000, now = Date.now, onChange = () => {},
    loadCert = loadOrCreate } = {}) {
    this.onChange = onChange;
    this.files = new BrokerFiles(dir, { brokerDir: brokerDir || dir });
    this.tlsDir = tlsDir || (dir ? path.join(dir, 'tls-own') : null);
    this.loadCert = loadCert;
    this.cert = null; // { cert, key, sha256 } – erst erzeugt, wenn TLS eingeschaltet wird
    this.logger = logger || { info() {}, warn() {}, debug() {} };
    this.mdns = mdns;
    this.hostname = hostname.split('.')[0] || 'gatecontrol';
    this.getLanAddrs = getLanAddrs;
    this.clientFactory = clientFactory || ((o) => new MqttClient(o));
    this.retryMs = retryMs;
    this.now = now;
    this.password = crypto.randomBytes(24).toString('base64url');
    this.internalHash = hashPassword(this.password);
    this.cfg = { enabled: false, tls: false, accounts: [], pluginTopics: {} };
    this.client = null;
    this.retryTimer = null;
    this.subs = new Map();     // `${plugin}#${id}` → { plugin, id, filter, toChild }
    this.filterRefs = new Map(); // filter → Anzahl
    this.nextId = 0;
    this.sysClients = 0;          // $SYS/broker/clients/connected (alle Sockets, auch das interne Konto)
    this.sessions = new Map();    // clientId → { user, ip, addr, since, proto, tls } aus den Verbindungsmeldungen
    this.untracked = 0;           // verbunden, aber ohne Meldung gesehen (vor dem Abo verbunden)
    this.lastSeen = new Map();    // user → ISO-Zeit der letzten Verbindung/Trennung
    // Themenprüfung: eigene Verbindung, die die Schreibthemen der Gerätekonten liest
    this.watch = null;            // MqttClient (gc-edge-watch-<pid>)
    this.watched = new Map();     // user → [Themen, auf die das Konto schreiben darf]
    this.watchSubs = new Map();   // Thema → ms, seit dem das Abo steht
    this.lastPub = new Map();     // user → ms der letzten (nicht gespeicherten) Nachricht auf seine Themen
    this.checkTimer = null;
    this.silentKey = '';
    this.tls = 'off';
    this.lastAddrs = [];
    // Konten und Themen des Gateways selbst (Funk: zigbee2mqtt, src/radio/z2m.js) – kommen
    // nicht vom Server; ein gleichnamiges Konto aus dem state wird übergangen
    this.local = { accounts: [], topics: [] };
    this.localParts = new Map(); // Teil (radio, contacts) → { accounts, topics } – this.local ist ihre Vereinigung
    this.localSubs = new Map(); // filter → Set(handler)
    // Gerätezertifikat (attachVpnCert/applyVpnCert): nur im Gateway-Container, der es abholt
    this.vpn = null;            // { vpnCert, tunnelIp, hasAddr, portTaken, readFile }
    this.vpnWant = { enabled: false, name: null, fpPort: false };
    this.vpnLoaded = null;      // { cert, key, sha256, notAfter, wildcard, host } – zuletzt gelesen und geprüft
    this.vpnState = 'off';      // off | no_name | no_cert | active
    this.vpnTunnel = null;      // listening | no_address | port_in_use (nur mit active)
    this.tlsSource = null;      // self | vpn-cert (das Zertifikat, das Port 8883 gerade hat)
    this.active = null;         // { sha256, cert?, host? } des Listeners
    this.fpActive = null;       // { sha256, cert } von Port 8884 (nur neben dem Gerätezertifikat)
    this.fpTunnel = null;       // listening | no_address | port_in_use (nur mit fpActive)
    this.lastFpExtra = [];
  }

  /**
   * Gerätezertifikat anbinden (bootstrap.js; nur der Gateway-Container holt es ab).
   * `portTaken(port)`: hält eine TCP-Route Port 8883 an der Tunnel-Adresse?
   */
  attachVpnCert({ vpnCert, tunnelIp, hasAddr = hasLocalAddress, portTaken = () => false, readFile = (f) => fs.readFileSync(f, 'utf8') } = {}) {
    this.vpn = vpnCert ? { vpnCert, tunnelIp: tunnelIp || null, hasAddr, portTaken, readFile } : null;
  }

  /** Kann dieses Gateway Port 8883 mit dem Gerätezertifikat betreiben? (Capability mqtt-vpn-cert) */
  vpnCertSupported() { return !!(this.vpn && this.available()); }

  /**
   * Config-Pull: `features.mqtt_tls` ({ vpn_cert: true, vpn_name, fingerprint_port? }) – fehlt es,
   * ist der Schalter aus. `fingerprint_port: true` (nur mit vpn_cert) öffnet Port 8884 mit dem
   * selbst erzeugten Zertifikat; fehlt es, bleibt es wie bisher (nur 8883).
   */
  applyVpnCert(f) {
    const on = !!(f && typeof f === 'object' && f.vpn_cert === true);
    const raw = on && typeof f.vpn_name === 'string' ? f.vpn_name.trim().toLowerCase() : '';
    const name = raw && DNS_LABEL_RE.test(raw) ? raw : null;
    const fpPort = on && f.fingerprint_port === true;
    if (on === this.vpnWant.enabled && name === this.vpnWant.name && fpPort === this.vpnWant.fpPort) return;
    this.vpnWant = { enabled: on, name, fpPort };
    this.logger.info({ enabled: on, name, fingerprintPort: fpPort }, 'edge: MQTT TLS with the device certificate switched by the server');
    this.refresh();
    this.onChange();
  }

  /**
   * Das Gerätezertifikat für Port 8883 oder null (dann gilt das selbst erzeugte). Setzt vpnState.
   * Gelesen wird nur bei neuem Fingerabdruck; passt das Gelesene nicht (Abruf schreibt gerade),
   * bleibt das zuletzt geprüfte, solange es gilt.
   */
  vpnMaterial() {
    if (!this.vpnWant.enabled || !this.vpn) { this.vpnState = 'off'; this.vpnLoaded = null; return null; }
    if (!this.vpnWant.name) { this.vpnState = 'no_name'; this.vpnLoaded = null; return null; }
    const t = this.now();
    const st = (() => { try { return this.vpn.vpnCert.status(); } catch { return null; } })();
    const files = (() => { try { return this.vpn.vpnCert.files(); } catch { return null; } })();
    const wc = st && typeof st.wildcard === 'string' ? st.wildcard.toLowerCase() : '';
    const area = wc.startsWith('*.') ? wc.slice(2) : '';
    const okArea = area.includes('.') && area.length <= 190 && area.split('.').every((l) => DNS_LABEL_RE.test(l));
    if (!st || !files || !st.fingerprint || !okArea || !(Date.parse(st.notAfter) > t)) {
      this.vpnState = 'no_cert';
      this.vpnLoaded = null;
      return null;
    }
    const host = `${this.vpnWant.name}.${area}`;
    const prev = this.vpnLoaded && this.vpnLoaded.notAfter > t ? this.vpnLoaded : null;
    if (!prev || prev.sha256 !== st.fingerprint) {
      try {
        const cert = this.vpn.readFile(files.cert);
        const key = this.vpn.readFile(files.key);
        const info = inspectPair(cert, key);
        if (!info || info.sha256 !== st.fingerprint || !(info.notAfter > t)) throw new Error('certificate and key do not match the stored fingerprint');
        this.vpnLoaded = { cert, key, sha256: info.sha256, notAfter: info.notAfter, wildcard: wc, host };
        this.logger.info({ fingerprint: info.sha256, host }, 'edge: device certificate for the MQTT TLS listener loaded');
      } catch (e) {
        this.logger.warn({ err: e.message }, 'edge: device certificate for the MQTT TLS listener not readable');
        if (!prev) { this.vpnState = 'no_cert'; this.vpnLoaded = null; return null; }
        this.vpnLoaded = prev;
      }
    }
    this.vpnLoaded.host = host;
    this.vpnState = 'active';
    const m = this.vpnLoaded;
    return { cert: m.cert, key: m.key, sha256: m.sha256, source: 'vpn-cert', wildcard: m.wildcard, host: m.host };
  }

  /** Adressen nur für Port 8883 mit dem Gerätezertifikat: die Tunnel-Adresse, wenn sie da und der Port frei ist. */
  tunnelAddrs() {
    const r = this.tunnelFor(TLS_PORT);
    this.vpnTunnel = r.state;
    return r.addrs;
  }

  /**
   * Die Tunnel-Adresse für `port`, wenn sie da ist und keine TCP-Route den Port dort hält –
   * sonst bekäme Mosquitto den Port nicht und liefe gar nicht. → { addrs, state }
   */
  tunnelFor(port) {
    const ip = this.vpn && this.vpn.tunnelIp;
    if (!ip || !this.vpn.hasAddr(ip)) return { addrs: [], state: 'no_address' };
    let taken = false;
    try { taken = !!this.vpn.portTaken(port); } catch { taken = false; }
    if (taken) return { addrs: [], state: 'port_in_use' };
    return { addrs: [ip], state: 'listening' };
  }

  available() { return this.files.available(); }

  /** Dieses Gateway erzeugt das Zertifikat für den TLS-Listener selbst (hello: mqtt.tlsCert). */
  tlsCert() { return true; }

  /**
   * Das Zertifikat des TLS-Listeners: aus `tlsDir` geladen oder einmal erzeugt (10 Jahre).
   * Geräte prüfen den Fingerabdruck; Name und Adressen stehen nur für Clients drin, die
   * zusätzlich den Namen prüfen. null, wenn es sich nicht anlegen lässt (→ tls: missing_cert).
   */
  ensureCert(addrs = []) {
    if (this.cert) return this.cert;
    if (!this.tlsDir) return null;
    try {
      const names = HOST_LABEL_RE.test(this.hostname) ? [{ dns: this.hostname }, { dns: `${this.hostname}.local` }] : [];
      const c = this.loadCert(this.tlsDir, { commonName: 'GateControl MQTT', altNames: [...names, ...addrs.map((ip) => ({ ip }))] });
      this.cert = { cert: c.cert, key: c.key, sha256: c.sha256 };
      if (c.created) this.logger.info({ sha256: c.sha256 }, 'edge: certificate for the MQTT TLS listener created');
    } catch (e) {
      this.logger.warn({ err: e.message }, 'edge: certificate for the MQTT TLS listener not available');
      return null;
    }
    return this.cert;
  }

  internalTopics(cfg = this.cfg) {
    return [...new Set(Object.values(cfg.pluginTopics || {}).flat().concat(this.local.topics))];
  }

  /** Themen der Themenprüfung (das interne Konto liest sie nur). */
  watchTopics() {
    return [...new Set([...this.watched.values()].flat())].slice(0, WATCH_MAX);
  }

  /** Konten für die Broker-Dateien: die des Servers, dazu die eigenen des Gateways (gleicher Name: das eigene gilt). */
  allAccounts() {
    const own = new Set(this.local.accounts.map((a) => a.user));
    return (this.cfg.accounts || []).filter((a) => !own.has(a.user)).concat(this.local.accounts);
  }

  // ─── Für das Gateway selbst (Funk: zigbee2mqtt) ──────────────

  /**
   * Eigene Konten ({ user, hash, acl }) und Themen des internen Kontos setzen (schreibt die Broker-Dateien neu).
   * `part`: wer sie setzt (zigbee2mqtt „radio“, die Fensterkontakte „contacts“) – jeder Teil ersetzt nur seine eigenen.
   */
  setLocal({ accounts = [], topics: own = [] } = {}, part = 'radio') {
    this.localParts.set(String(part), { accounts: accounts.slice(0, 4), topics: own.filter((t) => topics.validFilter(t)).slice(0, 8) });
    const parts = [...this.localParts.values()];
    const next = { accounts: parts.flatMap((p) => p.accounts).slice(0, 4), topics: [...new Set(parts.flatMap((p) => p.topics))].slice(0, 8) };
    if (JSON.stringify(next) === JSON.stringify(this.local)) return;
    this.local = next;
    this.refresh();
  }

  /** Läuft der Broker (vom Server eingeschaltet, Volume da)? */
  brokerEnabled() { return !!(this.cfg.enabled && this.available()); }
  /** Ist das interne Konto gerade angemeldet? */
  localReady() { return !!(this.client && this.client.connected); }

  /** Eigenes Abo (nur Themen aus setLocal); → Funktion zum Beenden. */
  localSubscribe(filter, fn) {
    if (!topics.validFilter(filter) || !this.local.topics.some((t) => topics.covers(t, filter))) throw new MqttError('denied', 'topic not set up');
    let set = this.localSubs.get(filter);
    if (!set) {
      set = new Set();
      this.localSubs.set(filter, set);
      if (this.client && this.client.connected) this.client.subscribe(filter, 0).catch((e) => this.logger.debug({ err: e.message }, 'radio: MQTT subscribe failed'));
    }
    set.add(fn);
    return () => {
      set.delete(fn);
      if (set.size || this.localSubs.get(filter) !== set) return;
      this.localSubs.delete(filter);
      if (!this.filterRefs.has(filter) && this.client && this.client.connected) this.client.unsubscribe(filter).catch(() => null);
    };
  }

  /** Eigene Nachricht (nur Themen aus setLocal). */
  async localPublish(topic, payload, { qos = 0, retain = false } = {}) {
    if (!topics.validTopic(topic) || !this.local.topics.some((t) => topics.matches(t, topic))) throw new MqttError('denied', 'topic not set up');
    if (!this.client || !this.client.connected) throw new MqttError('not_available', 'local MQTT broker not reachable');
    await this.client.publish(topic, Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload)), { qos, retain });
  }

  /** Sollzustand (state.mqtt, bereits geprüft) anwenden. */
  async apply(cfg) {
    this.cfg = cfg;
    // nur Konten des Servers (die eigenen des Gateways – zigbee2mqtt – prüft niemand)
    this.watched = watchedAccounts(cfg.accounts);
    for (const u of [...this.lastPub.keys()]) if (!this.watched.has(u)) this.lastPub.delete(u);
    if (!cfg.enabled || !this.available()) {
      if (cfg.enabled) this.logger.warn('edge: MQTT wanted, but the mqtt volume is missing');
      this.files.disable();
      this.stopClient();
      if (this.mdns) this.mdns.announce(null);
      this.active = null;
      this.tlsSource = null;
      this.fpActive = null;
      this.fpTunnel = null;
      return;
    }
    this.refresh();
    this.ensureClient();
    this.syncWatch();
    if (!this.checkTimer) {
      this.checkTimer = setInterval(() => this.checkTopics(), CHECK_MS);
      if (this.checkTimer.unref) this.checkTimer.unref();
    }
  }

  /** Dateien neu schreiben (auch bei geänderten LAN-Adressen; vom Tick aufgerufen). */
  refresh() {
    if (!this.cfg.enabled || !this.available()) return;
    const addrs = this.getLanAddrs();
    // Port 8883: das Gerätezertifikat (Schalter, gültig) oder sonst das selbst erzeugte
    const vpn = this.cfg.tls ? this.vpnMaterial() : null;
    if (!vpn) this.vpnTunnel = null;
    const own = this.cfg.tls && !vpn ? this.ensureCert(addrs) : null;
    const cert = vpn || (own ? { ...own, source: 'self' } : null);
    const extra = vpn ? this.tunnelAddrs() : [];
    // Port 8884 (Unterschalter): nur neben dem Gerätezertifikat, mit dem selbst erzeugten Zertifikat
    const fpOwn = vpn && this.vpnWant.fpPort ? this.ensureCert(addrs) : null;
    const fpTun = fpOwn ? this.tunnelFor(TLS_FP_PORT) : null;
    const fpExtra = fpTun ? fpTun.addrs : [];
    const r = this.files.write({ accounts: this.allAccounts(), internalHash: this.internalHash, internalTopics: this.internalTopics(),
      watchTopics: this.watchTopics(), listenAddrs: addrs, tls: this.cfg.tls, cert, tlsExtraAddrs: extra, fpCert: fpOwn, fpExtraAddrs: fpExtra });
    const source = r.tls === 'on' && cert ? cert.source : null;
    const active = r.tls === 'on' && cert ? { sha256: cert.sha256, ...(source === 'self' ? { cert: cert.cert } : { host: cert.host }) } : null;
    const fpActive = r.fp === 'on' && fpOwn ? { sha256: fpOwn.sha256, cert: fpOwn.cert } : null;
    const changed = r.tls !== this.tls || source !== this.tlsSource || (active && active.sha256) !== (this.active && this.active.sha256)
      || (active && active.host) !== (this.active && this.active.host) || extra.join() !== (this.lastExtra || []).join()
      || (fpActive && fpActive.sha256) !== (this.fpActive && this.fpActive.sha256) || fpExtra.join() !== this.lastFpExtra.join()
      || (fpActive ? fpTun.state : null) !== this.fpTunnel;
    this.tls = r.tls;
    this.tlsSource = source;
    this.active = active;
    this.lastExtra = extra;
    this.fpActive = fpActive;
    this.fpTunnel = fpActive ? fpTun.state : null;
    this.lastFpExtra = fpExtra;
    if (r.tlsChanged && source === 'vpn-cert') this.logger.info({ fingerprint: cert.sha256 }, 'edge: MQTT TLS listener uses the device certificate (reload)');
    if (changed) this.onChange();
    if (r.confChanged) this.logger.info({ listen: addrs }, 'edge: MQTT broker configuration written');
    if (this.mdns && (r.confChanged || addrs.join() !== this.lastAddrs.join())) {
      this.mdns.announce(addrs.length ? { instance: `GateControl MQTT ${this.hostname}`, service: '_mqtt._tcp', host: this.hostname, port: PORT, addresses: addrs } : null);
    }
    this.lastAddrs = addrs;
    this.recheckSubs();
  }

  /**
   * Abos neu prüfen: entfernte pluginTopics oder entzogene Fähigkeiten (auch
   * bestätigte optionale Topics, die der nächste `state` nicht mehr nennt) →
   * Abos der Plugins beenden. Geprüft wird gegen die aktuellen Fähigkeiten.
   */
  recheckSubs() {
    for (const [k, s] of this.subs) if (!this.allowedFor(s.plugin, s.getCaps()).some((a) => topics.covers(a, s.filter))) this.removeSub(k);
  }

  ensureClient() {
    if (this.client || this.retryTimer) return;
    const c = this.clientFactory({ host: '127.0.0.1', port: PORT, clientId: `gc-edge-host-${process.pid}`, username: INTERNAL_USER, password: this.password });
    this.client = c;
    c.on('message', (topic, payload, meta) => this.onMessage(topic, payload, meta));
    c.on('close', () => {
      if (this.client !== c) return;
      this.client = null;
      this.resetSessions(); // Broker neu gestartet (seine Clients sind getrennt) – oder Meldungen verpasst
      this.logger.warn('edge: MQTT connection lost');
      this.onChange();
      this.scheduleRetry();
    });
    c.connect().then(async () => {
      this.logger.info('edge: connected to the local MQTT broker');
      this.onChange();
      try {
        await c.subscribe('$SYS/broker/clients/connected', 0);
        await c.subscribe('$SYS/broker/log/N', 0);
      } catch (e) { this.logger.debug({ err: e.message }, 'edge: $SYS subscribe failed'); }
      for (const f of this.filterRefs.keys()) c.subscribe(f, 1).catch((e) => this.logger.warn({ err: e.message, filter: f }, 'edge: MQTT resubscribe failed'));
      for (const f of this.localSubs.keys()) if (!this.filterRefs.has(f)) c.subscribe(f, 0).catch((e) => this.logger.debug({ err: e.message, filter: f }, 'radio: MQTT resubscribe failed'));
    }, (e) => {
      if (this.client === c) this.client = null;
      this.logger.debug({ err: e.message }, 'edge: MQTT broker not reachable yet');
      this.scheduleRetry();
    });
  }

  scheduleRetry() {
    if (!this.cfg.enabled || this.retryTimer) return;
    this.retryTimer = setTimeout(() => { this.retryTimer = null; if (this.cfg.enabled) this.ensureClient(); }, this.retryMs);
    if (this.retryTimer.unref) this.retryTimer.unref();
  }

  stopClient() {
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    clearInterval(this.checkTimer);
    this.checkTimer = null;
    const c = this.client;
    this.client = null;
    if (c) c.end();
    this.stopWatch();
    this.resetSessions();
  }

  // ─── Themenprüfung ────────────────────────────

  stopWatch() {
    const w = this.watch;
    this.watch = null;
    this.watchSubs.clear();
    if (w) w.end();
  }

  /** Zweite Verbindung und ihre Abos auf den Stand der Gerätekonten bringen (Abo abgelehnt: nächster Lauf). */
  syncWatch() {
    const want = this.brokerEnabled() ? this.watchTopics() : [];
    if (!want.length) { this.stopWatch(); return; }
    if (!this.watch) {
      const w = this.clientFactory({ host: '127.0.0.1', port: PORT, clientId: `gc-edge-watch-${process.pid}`, username: INTERNAL_USER, password: this.password });
      this.watch = w;
      w.on('message', (topic, payload, meta) => { if (this.watch === w) this.onWatchMessage(topic, meta); });
      w.on('close', () => { if (this.watch === w) { this.watch = null; this.watchSubs.clear(); } });
      w.connect().then(() => { if (this.watch === w) this.syncWatch(); }, () => { if (this.watch === w) { this.watch = null; this.watchSubs.clear(); } });
      return;
    }
    if (!this.watch.connected) return;
    const w = this.watch;
    for (const f of [...this.watchSubs.keys()]) {
      if (want.includes(f)) continue;
      this.watchSubs.delete(f);
      w.unsubscribe(f).catch(() => null);
    }
    for (const f of want) {
      if (this.watchSubs.has(f)) continue;
      // vor dem SIGHUP mit der neuen ACL lehnt der Broker das Abo ab – der nächste Lauf versucht es wieder
      w.subscribe(f, 0).then(() => { if (this.watch === w && !this.watchSubs.has(f)) this.watchSubs.set(f, this.now()); }, () => null);
    }
  }

  onWatchMessage(topic, meta) {
    // gespeicherte Nachrichten (beim Abo nachgeliefert) sagen nichts über die jetzige Verbindung
    if (meta && meta.retain) return;
    const t = this.now();
    for (const [user, list] of this.watched) if (list.some((f) => topics.matches(f, topic))) this.lastPub.set(user, t);
  }

  /**
   * Themen eines Kontos: 'ok' (sendet auf seine Themen), 'silent' (seit SILENT_MS verbunden, nichts auf
   * seinen Themen – es sendet auf gesperrte), null (kein Gerätekonto, nicht verbunden, Prüfung läuft noch).
   */
  topicState(user, t = this.now()) {
    const list = this.watched.get(user);
    if (!list) return null;
    const sessions = this.externalSessions().filter(([, s]) => s.user === user);
    if (!sessions.length) return null;
    let ready = 0;
    for (const f of list) {
      const at = this.watchSubs.get(f);
      if (!at) return null;
      ready = Math.max(ready, at);
    }
    const since = Math.max(...sessions.map(([, s]) => Date.parse(s.since) || 0));
    const start = Math.max(since, ready);
    if ((this.lastPub.get(user) || 0) >= start) return 'ok';
    return t - start >= SILENT_MS ? 'silent' : null;
  }

  /** Alle CHECK_MS: Abos nachziehen; ändert sich, welche Konten auf gesperrte Themen senden → Statusmeldung. */
  checkTopics() {
    this.syncWatch();
    const t = this.now();
    const key = [...this.watched.keys()].filter((u) => this.topicState(u, t) === 'silent').sort().join(',');
    if (key !== this.silentKey) { this.silentKey = key; this.onChange(); }
  }

  /**
   * „Korrigieren“ (POST /api/mqtt/fix): die Themen im Gerät des Kontos `user` setzen, das gerade verbunden ist
   * (Adresse der jüngsten Sitzung). `password`: Gerätepasswort, nur für diese Anfrage.
   */
  async fixAccount(user, { password = null, httpUser = null, fixer = require('./fix') } = {}) {
    if (!this.brokerEnabled()) throw new MqttError('not_enabled', 'MQTT is not enabled on this gateway');
    const acc = (this.cfg.accounts || []).find((a) => a.user === user);
    if (!acc) throw new MqttError('not_found', 'no such account');
    const sessions = this.externalSessions().filter(([, s]) => s.user === user).sort((a, b) => (a[1].since < b[1].since ? 1 : -1));
    if (!sessions.length) throw new MqttError('not_connected', 'the account is not connected');
    const r = await fixer.fixDevice({ ip: sessions[0][1].ip, user, acl: acc.acl, password, httpUser });
    this.lastPub.delete(user);
    return r;
  }

  resetSessions() {
    this.sessions.clear();
    this.sysClients = 0;
    this.untracked = 0;
  }

  onMessage(topic, payload, meta) {
    if (topic === '$SYS/broker/clients/connected') { this.onSysClients(payload.toString()); return; }
    if (topic === '$SYS/broker/log/N') { this.onLog(payload.toString('utf8')); return; }
    for (const [f, set] of this.localSubs) {
      if (!topics.matches(f, topic)) continue;
      for (const fn of set) { try { fn(topic, payload, meta); } catch (e) { this.logger.debug({ err: e.message }, 'radio: MQTT handler failed'); } }
    }
    for (const s of this.subs.values()) {
      if (!topics.matches(s.filter, topic)) continue;
      s.toChild({ t: 'mqtt', id: s.id, topic, b64: payload.toString('base64'), retain: meta.retain, qos: meta.qos });
    }
  }

  /**
   * Zähler des Brokers (alle 10 s, nur bei Änderung): Sockets, die keine bekannte Sitzung
   * haben → `untracked`. Ohne Einfluss auf Liste und Kontostatus.
   */
  onSysClients(text) {
    const n = Number.parseInt(text, 10);
    this.sysClients = Number.isSafeInteger(n) && n >= 0 ? n : 0;
    const self = (this.client && this.client.connected ? 1 : 0) + (this.watch && this.watch.connected ? 1 : 0);
    const untracked = Math.max(0, this.sysClients - self - this.sessions.size);
    if (untracked !== this.untracked) { this.untracked = untracked; this.onChange(); }
  }

  seen(user) {
    if (user) this.lastSeen.set(user, new Date(this.now()).toISOString());
  }

  onLog(line) {
    let m = CONNECT_RE.exec(line);
    if (m) {
      const [, ip, port, id, proto, user = ''] = m;
      if (!this.sessions.has(id) && this.sessions.size >= MAX_SESSIONS) return;
      const prev = this.sessions.get(id);
      if (prev) this.seen(prev.user); // Übernahme ohne vorherige Trennmeldung
      this.sessions.set(id, { user, ip, addr: `${ip}:${port}`, since: new Date(this.now()).toISOString(), proto: Number(proto), tls: false });
      this.seen(user);
      // der Socket war im Zähler des Brokers schon vor der Anmeldung → nicht doppelt zählen;
      // stimmt das nicht, korrigiert die nächste Zählermeldung (die Zahl ändert sich dann)
      if (!prev && this.untracked > 0) this.untracked--;
      this.onChange();
      return;
    }
    m = TLS_RE.exec(line);
    if (m) {
      const s = this.sessions.get(m[1]);
      if (s && !s.tls) { s.tls = true; this.onChange(); }
      return;
    }
    m = DISCONNECT_RE.exec(line) || SOCKET_ERROR_RE.exec(line);
    if (!m) return;
    const s = this.sessions.get(m[1]);
    if (!s) return;
    // andere Verbindung derselben Client-ID (abgelehnter Versuch, alte Verbindung): Sitzung bleibt
    if (m[2] && m[2] !== s.addr) return;
    this.sessions.delete(m[1]);
    this.seen(s.user);
    this.onChange();
  }

  /** Sitzungen anderer Konten als des internen (die Clients, die man anzeigt). */
  externalSessions() {
    return [...this.sessions.entries()].filter(([, s]) => s.user !== INTERNAL_USER);
  }

  // ─── gc.mqtt.* ────────────────────────────────

  allowedFor(plugin, caps) {
    const own = (caps && caps.mqtt && caps.mqtt.topics) || [];
    const granted = (this.cfg.pluginTopics && this.cfg.pluginTopics[plugin]) || [];
    // genehmigt für das Plugin UND im ACL des internen Kontos
    return own.filter((f) => granted.some((g) => topics.covers(g, f)));
  }

  async pluginCall(plugin, getCaps, api, args, toChild) {
    if (!this.cfg.enabled) throw new MqttError('not_enabled', 'MQTT is not enabled on this gateway');
    const allowed = this.allowedFor(plugin, getCaps());
    switch (api) {
      case 'mqtt.subscribe': {
        const f = args.topic;
        if (!topics.validFilter(f) || !allowed.some((a) => topics.covers(a, f))) throw new MqttError('denied', `topic ${String(f).slice(0, 64)} not approved`);
        const mine = [...this.subs.values()].filter((s) => s.plugin === plugin).length;
        if (mine >= LIMITS.mqttSubscriptionsPerPlugin) throw new MqttError('busy', 'too many subscriptions');
        const id = ++this.nextId;
        this.subs.set(`${plugin}#${id}`, { plugin, id, filter: f, toChild, getCaps });
        const n = (this.filterRefs.get(f) || 0) + 1;
        this.filterRefs.set(f, n);
        if (n === 1 && this.client && this.client.connected) await this.client.subscribe(f, 1);
        return { id };
      }
      case 'mqtt.unsubscribe':
        this.removeSub(`${plugin}#${args.id}`);
        return {};
      case 'mqtt.publish': {
        const t = args.topic;
        if (!topics.validTopic(t) || !allowed.some((a) => topics.matches(a, t))) throw new MqttError('denied', `topic ${String(t).slice(0, 64)} not approved`);
        const payload = Buffer.from(typeof args.b64 === 'string' ? args.b64 : '', 'base64');
        if (payload.length > LIMITS.mqttPayloadBytes) throw new MqttError('too_large', 'payload larger than 256 KB');
        if (!this.client || !this.client.connected) throw new MqttError('not_available', 'local MQTT broker not reachable');
        await this.client.publish(t, payload, { qos: args.qos === 1 ? 1 : 0, retain: args.retain === true });
        return {};
      }
      default:
        throw new MqttError('unknown_api', 'unknown mqtt api');
    }
  }

  removeSub(key) {
    const s = this.subs.get(key);
    if (!s) return;
    this.subs.delete(key);
    const n = (this.filterRefs.get(s.filter) || 1) - 1;
    if (n <= 0) {
      this.filterRefs.delete(s.filter);
      if (!this.localSubs.has(s.filter) && this.client && this.client.connected) this.client.unsubscribe(s.filter).catch(() => null);
    } else this.filterRefs.set(s.filter, n);
  }

  /** Prozess eines Plugins beendet → seine Abos aufräumen. */
  dropPlugin(plugin) {
    for (const [k, s] of this.subs) if (s.plugin === plugin) this.removeSub(k);
  }

  status() {
    const running = !!(this.client && this.client.connected);
    const users = new Set(running ? this.externalSessions().map(([, x]) => x.user) : []);
    return {
      running,
      // ohne das interne Konto; dieselbe Quelle wie clientList und accounts[].connected
      clients: running ? this.externalSessions().length + this.untracked : 0,
      untracked: running ? this.untracked : 0,
      // nie Passwörter: Client-ID, Konto, Adresse (ohne Port), seit, Protokoll, TLS
      clientList: running ? this.externalSessions()
        .sort((a, b) => (a[1].since < b[1].since ? -1 : a[1].since > b[1].since ? 1 : 0))
        .slice(0, MAX_CLIENT_LIST)
        .map(([id, x]) => ({ id: id.slice(0, ID_MAX), user: x.user.slice(0, ID_MAX), ip: x.ip, since: x.since,
          protocol: PROTOCOLS[x.proto] || null, tls: x.tls })) : [],
      tls: this.tls,
      // Fingerabdruck (SHA-256 über DER, hex) und Zertifikat (PEM, öffentlich) des TLS-Listeners;
      // mit dem Gerätezertifikat statt des PEM der Name (tlsHost) – dort prüfen Clients den Namen
      ...(this.tls === 'on' && this.active ? {
        tlsSha256: this.active.sha256, tlsSource: this.tlsSource,
        ...(this.active.cert ? { tlsCert: this.active.cert } : {}), ...(this.active.host ? { tlsHost: this.active.host } : {}),
      } : {}),
      // Port 8884 neben dem Gerätezertifikat: Fingerabdruck und PEM des selbst erzeugten (zum Hinterlegen im Gerät)
      ...(this.tls === 'on' && this.fpActive ? { tlsFp: { port: TLS_FP_PORT, sha256: this.fpActive.sha256, cert: this.fpActive.cert } } : {}),
      // topics: 'ok' | 'silent' (verbunden, sendet nicht auf seine erlaubten Themen) | null – nur Gerätekonten
      accounts: (this.cfg.accounts || []).map((a) => ({ user: a.user, connected: users.has(a.user),
        lastSeen: this.lastSeen.get(a.user) || null, topics: running ? this.topicState(a.user) : null })),
    };
  }

  /**
   * Heartbeat `telemetry.mqtt_tls.vpn_cert`: { enabled, state, host, tunnel } – nie Schlüssel oder Pfad.
   *   state  off | broker_off (MQTT/TLS aus) | no_name | no_cert | active
   *   tunnel listening | no_address | port_in_use (nur mit active)
   */
  vpnTelemetry() {
    const enabled = this.vpnWant.enabled;
    let state = this.vpnState;
    if (!enabled) state = 'off';
    else if (!this.brokerEnabled() || !this.cfg.tls) state = 'broker_off';
    const on = state === 'active' && this.tlsSource === 'vpn-cert';
    return { enabled, state: state === 'active' && !on ? 'no_cert' : state, host: on && this.active ? this.active.host : null, tunnel: on ? this.vpnTunnel : null };
  }

  /**
   * Heartbeat `telemetry.mqtt_tls.fingerprint_port`: { enabled, port, state, tunnel } – nie Schlüssel oder Pfad.
   *   state  off | broker_off (MQTT/TLS aus) | fallback (8883 hat ohnehin das selbst erzeugte) | no_cert | active
   *   tunnel listening | no_address | port_in_use (nur mit active)
   */
  fingerprintPortTelemetry() {
    const enabled = !!(this.vpnWant.enabled && this.vpnWant.fpPort);
    let state;
    if (!enabled) state = 'off';
    else if (!this.brokerEnabled() || !this.cfg.tls) state = 'broker_off';
    else if (this.tlsSource !== 'vpn-cert') state = 'fallback';
    else state = this.fpActive ? 'active' : 'no_cert';
    const on = state === 'active';
    return { enabled, port: TLS_FP_PORT, state, tunnel: on ? this.fpTunnel : null };
  }

  async stop() {
    this.cfg = { ...this.cfg, enabled: false };
    this.stopClient();
  }
}

module.exports = { MqttManager, MqttError, lanAddresses, hasLocalAddress, watchedAccounts, SILENT_MS };
