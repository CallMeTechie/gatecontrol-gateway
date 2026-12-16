'use strict';

// Dateien des lokalen Mosquitto-Brokers (Dienst `mqtt`, eclipse-mosquitto),
// geschrieben vom Edge-Host in das gemeinsame Volume /gc-mqtt:
//   mosquitto.conf   Listener nur an LAN-Adressen (+ 127.0.0.1 für den Edge-Host),
//                    allow_anonymous false, password_file, acl_file
//   passwd           Konten aus dem state (Hash im mosquitto_passwd-Format) + internes Konto
//   acl              je Konto die Themen aus dem state; internes Konto nur pluginTopics
//                    (lesen dazu: die Schreibthemen der Gerätekonten – Themenprüfung, manager.js)
//   reload           Zähler – ändert er sich, schickt der Wächter im mqtt-Container SIGHUP
//   enabled          vorhanden = Broker soll laufen
//   tls/server.crt   nur mit TLS (state.mqtt.tls): das selbst erzeugte Zertifikat des
//   tls/server.key   Gateways (manager.js, src/cache/selfsigned.js) oder – Schalter
//                    features.mqtt_tls.vpn_cert – das Gerätezertifikat (*.geraete.<zone>,
//                    src/vpncert/vpnCert.js). certfile/keyfile zeigen hierher; der
//                    Wächter der aktuellen Compose-Datei kopiert tls/ und tls-self/
//                    in sein tmpfs /run/gc-mqtt-tls (0600) und biegt die Pfade in seiner
//                    Kopie der mosquitto.conf dorthin um, alte lesen direkt von hier
//   tls-self/server.crt  nur mit Gerätezertifikat und Unterschalter
//   tls-self/server.key  features.mqtt_tls.fingerprint_port: das selbst erzeugte Zertifikat
//                    für den zweiten TLS-Listener (Port 8884, fester Fingerabdruck) –
//                    getrennt von tls/, damit eine Erneuerung des Gerätezertifikats es
//                    nie berührt
// Der Wächter im mqtt-Container startet Mosquitto neu, wenn sich mosquitto.conf
// ändert (Listener lassen sich per SIGHUP nicht ändern), sonst SIGHUP. Ein neues
// Zertifikat unter denselben Pfaden (Erneuerung des Gerätezertifikats) ändert nur
// `reload`: Mosquitto liest certfile/keyfile bei SIGHUP neu, bestehende
// Verbindungen bleiben.
//
// Neue Compose-Datei (Edge-Container ohne Netz): diese Dateien schreibt der
// Gateway-Container nach /gc-mqtt-conf (tmpfs, gid 61001) – der Edge-Container
// hat darauf keinen Zugriff, kann also weder Bridges noch Plugins in die
// Broker-Konfiguration schreiben. Der Wächter kopiert sie nach /gc-mqtt
// (`brokerDir`, eigenes Volume des Brokers); dorthin zeigen auch die Pfade in
// mosquitto.conf. Ohne `brokerDir` gilt der alte Weg (eine Ablage für beides).

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');

const INTERNAL_USER = 'gc-edge';
const PORT = 1883;
const TLS_PORT = 8883;
// zweiter TLS-Listener neben dem Gerätezertifikat: das selbst erzeugte Zertifikat (fester
// Fingerabdruck) für Geräte, die nur den Fingerabdruck prüfen (features.mqtt_tls.fingerprint_port)
const TLS_FP_PORT = 8884;
const ITERATIONS = 1000; // wie mosquitto_passwd -H sha512-pbkdf2 (2.1)

/** Hash im mosquitto_passwd-Format: $7$<iterationen>$<salz b64>$<pbkdf2-sha512 b64>. */
function hashPassword(password, { iterations = ITERATIONS, salt = crypto.randomBytes(64) } = {}) {
  const h = crypto.pbkdf2Sync(String(password), salt, iterations, 64, 'sha512');
  return `$7$${iterations}$${salt.toString('base64')}$${h.toString('base64')}`;
}

function verifyPassword(password, hash) {
  const m = /^\$7\$(\d+)\$([A-Za-z0-9+/=]+)\$([A-Za-z0-9+/=]+)$/.exec(hash);
  if (!m) return false;
  const want = Buffer.from(m[3], 'base64');
  const got = crypto.pbkdf2Sync(String(password), Buffer.from(m[2], 'base64'), Number(m[1]), want.length, 'sha512');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

function buildConf({ dir, listenAddrs, tls, fp = null }) {
  const lines = [
    '# Automatisch erzeugt vom GateControl-Edge-Host (docs/edge.md) – Änderungen gehen verloren.',
    'allow_anonymous false',
    `password_file ${dir}/passwd`,
    `acl_file ${dir}/acl`,
    'persistence true',
    `persistence_location ${dir}/data/`,
    'autosave_interval 300',
    'log_dest stdout',
    'log_dest topic',
    'log_type error',
    'log_type warning',
    'log_type notice',
    'connection_messages true',
    'max_packet_size 4194304', // bridge/devices von zigbee2mqtt (Funk) – Edge-Teile senden weiter höchstens 256 KB
    'max_queued_messages 1000',
    '',
    `listener ${PORT} 127.0.0.1`,
  ];
  for (const ip of listenAddrs) {
    if (!net.isIPv4(ip)) continue;
    lines.push(`listener ${PORT} ${ip}`);
  }
  if (tls && tls.certfile && tls.keyfile) {
    if (tls.source === 'vpn-cert') {
      // Gerätezertifikat: wechselt alle 60–90 Tage – kein Fingerabdruck hier, die Erneuerung geht per SIGHUP
      lines.push('', tls.wildcard ? `# TLS: Gerätezertifikat ${tls.wildcard} – Erneuerung per SIGHUP` : '# TLS: Gerätezertifikat – Erneuerung per SIGHUP');
    } else if (tls.sha256) {
      // der Fingerabdruck steht in der Datei, damit ein neues Zertifikat sie ändert → der Wächter startet Mosquitto neu
      lines.push('', `# TLS: Zertifikat des Gateways, SHA-256 ${tls.sha256}`);
    }
    // zusätzliche Adressen nur für TLS (Gerätezertifikat: die Tunnel-Adresse, Name mqtt-<gateway>.<Bereich>)
    const tlsAddrs = [...new Set([...listenAddrs, ...(tls.extraAddrs || [])])];
    for (const ip of tlsAddrs) {
      if (!net.isIPv4(ip)) continue;
      lines.push(`listener ${TLS_PORT} ${ip}`, `certfile ${tls.certfile}`, `keyfile ${tls.keyfile}`);
    }
    // Port 8884: nur neben dem Gerätezertifikat, mit dem selbst erzeugten (eigene Dateien). Der
    // Fingerabdruck steht drin: ein anderes selbst erzeugtes Zertifikat startet Mosquitto neu.
    if (tls.source === 'vpn-cert' && fp && fp.certfile && fp.keyfile) {
      lines.push('', fp.sha256 ? `# TLS ${TLS_FP_PORT}: Zertifikat des Gateways (fester Fingerabdruck), SHA-256 ${fp.sha256}` : `# TLS ${TLS_FP_PORT}: Zertifikat des Gateways (fester Fingerabdruck)`);
      for (const ip of [...new Set([...listenAddrs, ...(fp.extraAddrs || [])])]) {
        if (!net.isIPv4(ip)) continue;
        lines.push(`listener ${TLS_FP_PORT} ${ip}`, `certfile ${fp.certfile}`, `keyfile ${fp.keyfile}`);
      }
    }
  }
  return lines.join('\n') + '\n';
}

function buildPasswd(accounts, internalHash) {
  return [`${INTERNAL_USER}:${internalHash}`, ...accounts.map((a) => `${a.user}:${a.hash}`)].join('\n') + '\n';
}

/**
 * `watchTopics`: Themen, auf die Gerätekonten schreiben dürfen – das interne Konto liest sie nur
 * (Themenprüfung im Manager: sendet ein verbundenes Gerät überhaupt auf seine erlaubten Themen?).
 */
function buildAcl(accounts, internalTopics, watchTopics = []) {
  const out = ['# Automatisch erzeugt vom GateControl-Edge-Host – Änderungen gehen verloren.', '',
    `user ${INTERNAL_USER}`, 'topic read $SYS/broker/clients/connected', 'topic read $SYS/broker/log/N'];
  for (const t of internalTopics) out.push(`topic readwrite ${t}`);
  for (const t of watchTopics) if (!internalTopics.includes(t)) out.push(`topic read ${t}`);
  for (const a of accounts) {
    out.push('', `user ${a.user}`);
    for (const r of a.acl) out.push(`topic ${r.access} ${r.topic}`);
  }
  return out.join('\n') + '\n';
}

function writeIfChanged(file, body, mode = 0o600) {
  try { if (fs.readFileSync(file, 'utf8') === body) return false; } catch { /* neu */ }
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, body, { mode });
  fs.renameSync(tmp, file);
  return true;
}

class BrokerFiles {
  /** @param {string} dir Ablage, in die geschrieben wird; @param {{brokerDir?:string}} [o] Pfad aus Sicht von Mosquitto */
  constructor(dir, { brokerDir = dir } = {}) {
    this.dir = dir;
    this.brokerDir = brokerDir;
    // eigene Ablage: 0600 (Besitzer = Broker); Gateway-Ablage: 0640 (Gruppe 61001 über setgid, der Wächter liest)
    this.fileMode = brokerDir === dir ? 0o600 : 0o640;
    this.reloadSeq = 0;
  }

  available() {
    try { fs.accessSync(this.dir, fs.constants.W_OK); return true; } catch { return false; }
  }

  tlsFiles(sub = 'tls') {
    const certfile = path.join(this.dir, sub, 'server.crt');
    const keyfile = path.join(this.dir, sub, 'server.key');
    return fs.existsSync(certfile) && fs.existsSync(keyfile) ? { certfile, keyfile } : null;
  }

  /**
   * Zertifikat und Schlüssel (PEM) ablegen – `tls/` (Port 8883) oder `tls-self/` (Port 8884);
   * → true, wenn sich etwas geändert hat.
   */
  writeTls({ cert, key }, sub = 'tls') {
    // Gateway-Ablage: Ordner 0750, die Gruppe 61001 kommt über setgid der Ablage (der Broker liest)
    fs.mkdirSync(path.join(this.dir, sub), { recursive: true, mode: this.fileMode === 0o600 ? 0o700 : 0o750 });
    const a = writeIfChanged(path.join(this.dir, sub, 'server.crt'), cert, this.fileMode);
    const b = writeIfChanged(path.join(this.dir, sub, 'server.key'), key, this.fileMode);
    return a || b;
  }

  /** Port 8884 aus: das selbst erzeugte Zertifikat samt Schlüssel verlässt die Ablage des Brokers. */
  removeFpTls() {
    try { fs.rmSync(path.join(this.dir, 'tls-self'), { recursive: true, force: true }); } catch { /* weg */ }
  }

  /** TLS aus: der Schlüssel bleibt nicht in der Ablage des Brokers liegen (auch nicht der für 8884). */
  removeTls() {
    try { fs.rmSync(path.join(this.dir, 'tls'), { recursive: true, force: true }); } catch { /* weg */ }
    this.removeFpTls();
  }

  /**
   * Alles schreiben; liefert { confChanged, authChanged, tlsChanged, tls }.
   * `cert` ({ cert, key, sha256, source?, wildcard? }, PEM): das Zertifikat für den TLS-Listener –
   * zuerst abgelegt, dann erst die mosquitto.conf, die darauf zeigt. `source` 'vpn-cert': das
   * Gerätezertifikat (eine Erneuerung ändert nur die Dateien → `reload`, SIGHUP).
   * `tlsExtraAddrs`: Adressen nur für Port 8883 (die Tunnel-Adresse beim Gerätezertifikat).
   * `fpCert` ({ cert, key, sha256 }): nur neben dem Gerätezertifikat – das selbst erzeugte für
   * Port 8884 (`tls-self/`), `fpExtraAddrs` wie `tlsExtraAddrs`. Ohne → `tls-self/` wird entfernt.
   * Liefert zusätzlich `fp` ('on' | 'off').
   */
  write({ accounts, internalHash, internalTopics, watchTopics = [], listenAddrs, tls, cert = null, tlsExtraAddrs = [], fpCert = null, fpExtraAddrs = [] }) {
    // data/ legt im neuen Weg der Wächter im eigenen Volume an
    if (this.brokerDir === this.dir) fs.mkdirSync(path.join(this.dir, 'data'), { recursive: true, mode: 0o700 });
    let tlsChanged = false;
    if (tls && cert) tlsChanged = this.writeTls(cert);
    else if (!tls) this.removeTls();
    const vpnSource = !!(tls && cert && cert.source === 'vpn-cert');
    // Port 8884 nur neben dem Gerätezertifikat; seine Dateien ändern sich bei dessen Erneuerung nie
    let fpChanged = false;
    if (vpnSource && fpCert) fpChanged = this.writeTls(fpCert, 'tls-self');
    else this.removeFpTls();
    const fpFound = vpnSource && fpCert ? this.tlsFiles('tls-self') : null;
    const fp = fpFound ? { ...fpFound, sha256: fpCert.sha256 || null, extraAddrs: fpExtraAddrs } : null;
    const found = tls ? this.tlsFiles() : null;
    const tlsFiles = found ? {
      ...found, sha256: cert ? cert.sha256 : null, source: cert && cert.source === 'vpn-cert' ? 'vpn-cert' : 'self',
      wildcard: cert && cert.source === 'vpn-cert' ? cert.wildcard || null : null,
      extraAddrs: cert && cert.source === 'vpn-cert' ? tlsExtraAddrs : [],
    } : null;
    const confChanged = writeIfChanged(path.join(this.dir, 'mosquitto.conf'), buildConf({ dir: this.brokerDir, listenAddrs, tls: tlsFiles, fp }), this.fileMode);
    const a = writeIfChanged(path.join(this.dir, 'passwd'), buildPasswd(accounts, internalHash), this.fileMode);
    const b = writeIfChanged(path.join(this.dir, 'acl'), buildAcl(accounts, internalTopics, watchTopics), this.fileMode);
    // neues Zertifikat unter denselben Pfaden: SIGHUP reicht (Mosquitto liest certfile/keyfile neu)
    if (a || b || tlsChanged || fpChanged) writeIfChanged(path.join(this.dir, 'reload'), `${Date.now()}-${++this.reloadSeq}\n`, 0o644);
    writeIfChanged(path.join(this.dir, 'enabled'), '1\n', 0o644);
    return { confChanged, authChanged: a || b, tlsChanged, tls: tls ? (tlsFiles ? 'on' : 'missing_cert') : 'off', fp: fp && tlsFiles ? 'on' : 'off' };
  }

  /** Broker aus: auch kein Schlüssel bleibt in der Ablage liegen (beim Einschalten wieder geschrieben). */
  disable() {
    try { fs.rmSync(path.join(this.dir, 'enabled'), { force: true }); } catch { /* weg */ }
    this.removeTls();
  }
}

module.exports = { BrokerFiles, hashPassword, verifyPassword, buildConf, buildPasswd, buildAcl, INTERNAL_USER, PORT, TLS_PORT, TLS_FP_PORT };
