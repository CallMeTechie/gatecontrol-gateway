'use strict';

// „Dienste auf diesem Gateway“ für die Statusseite im Heimnetz (docs/setup-page.md).
//
// Die Seite ist im Heimnetz ohne Anmeldung offen. Deshalb geht von hier nur
// hinaus, was eingeschaltet ist, je Dienst eine feste Kennung, ein grober
// Zustand und kleine Zahlen – nie Gerätenamen, MAC- oder IP-Adressen anderer
// Geräte, Schlüssel, Pfade, Listen oder Fehlertexte. Nur Anzahlen, die nichts
// über die Bewohner sagen (keine „wer ist zu Hause“-Zahl, keine Kamerazahl).

const STATES = Object.freeze(['running', 'starting', 'problem', 'on']);
const RUNNING = new Set(['running', 'ready', 'listening', 'ok', 'managed']);
const STARTING = new Set(['starting', 'fetching', 'updating', 'pulling']);
const MODELS = /^[A-Za-z0-9][A-Za-z0-9 ._+()-]{0,31}$/;
const ORDER = ['zigbee', 'thread', 'ble', 'wlanguard', 'netwatch', 'presence', 'inetq', 'ups', 'dns', 'cache', 'print', 'ai', 'cameras', 'transcode'];

/** Zustand eines Dienstes → running | starting | problem | on (unbekannt, aber eingeschaltet). */
function stateOf(s) {
  if (s === null || s === undefined || s === '') return 'on';
  const v = String(s);
  if (RUNNING.has(v)) return 'running';
  if (STARTING.has(v)) return 'starting';
  return 'problem';
}

/** Dienste mit dem gemeinsamen Zustandsbaustein (features/status.js): Fehler seit dem letzten Erfolg → problem. */
function loopState(t) {
  if (!t || typeof t !== 'object') return 'on';
  if (t.lastError && !(t.lastOkAt && t.lastError.at && t.lastOkAt > t.lastError.at)) return 'problem';
  return t.lastOkAt || t.running ? 'running' : 'starting';
}

const count = (n) => (Number.isSafeInteger(n) && n >= 0 && n <= 100_000 ? n : null);
const model = (m) => (typeof m === 'string' && MODELS.test(m.trim()) ? m.trim() : null);

function safe(fn, fallback = null) {
  try { return fn(); } catch { return fallback; }
}

/**
 * Eingeschaltete Dienste aus dem FeatureManager (src/features/manager.js).
 * @returns {Array<{ id: string, state: string }>} feste Reihenfolge (ORDER)
 */
function collectServices(fm) {
  if (!fm || typeof fm !== 'object') return [];
  const f = fm.features || {};
  const on = (k) => !!(f[k] && f[k].enabled);
  const out = [];

  // ── Funk ──
  const radioCfg = f.radio || {};
  const radio = safe(() => fm.radio.featureTelemetry(), null) || {};
  if (radioCfg.stack === 'zigbee2mqtt') {
    const z = radio.zigbee2mqtt;
    if (z && z.want) {
      out.push({ id: 'zigbee', stack: 'zigbee2mqtt', state: stateOf(z.state), model: model(z.model), channel: chan(z.channel), devices: count(z.devices) });
    }
  } else {
    const z = radio.zigbee;
    if (z && z.want) {
      const svc = { id: 'zigbee', stack: 'deconz', state: stateOf(z.state), model: model(z.model), channel: chan(z.channel), devices: count(z.devices) };
      // Werkspasswort in Phoscon: nur wenn sicher bekannt (zigbee.js prüft es selbst, zwischengespeichert)
      const factory = z.state === 'running' ? safe(() => fm.radio.zigbee.phosconFactoryPassword(), null) : null;
      // Port von Phoscon: 8090, mit „Für Amazon Alexa freigeben“ 80 (radio.js)
      svc.phoscon = { factoryPassword: factory === true ? true : factory === false ? false : null, port: z.webPort === 80 ? 80 : 8090 };
      svc.alexa = !!(z.alexa && z.alexa.enabled === true && z.webPort === 80);
      out.push(svc);
    }
  }
  if (radioCfg.thread && radio.thread) out.push({ id: 'thread', state: stateOf(radio.thread.state) });
  if (radioCfg.ble && radio.ble) out.push({ id: 'ble', state: stateOf(radio.ble.state), sensors: count(radio.ble.sensors) });

  // ── Netz ──
  if (on('wlanguard')) {
    const w = safe(() => fm.wlanguard.telemetry(), null);
    out.push({ id: 'wlanguard', state: loopState(w), watched: count(w && w.watched) });
  }
  if (on('netwatch')) out.push({ id: 'netwatch', state: loopState(safe(() => fm.netwatch.telemetry(), null)) });
  if (on('presence')) out.push({ id: 'presence', state: loopState(safe(() => fm.presence.telemetry(), null)) });
  if (on('inetq')) {
    const q = safe(() => fm.inetq.telemetry(), null);
    out.push({ id: 'inetq', state: q && q.outage ? 'problem' : loopState(q) });
  }
  if (on('ups')) out.push({ id: 'ups', state: loopState(safe(() => fm.ups.featureTelemetry(), null)) });
  if (on('dns')) out.push({ id: 'dns', state: stateOf(safe(() => fm.dns.featureTelemetry().state, null)) });
  if (on('cache')) out.push({ id: 'cache', state: stateOf(safe(() => fm.cache.featureTelemetry().state, null)) });

  // ── Weitere ──
  if (on('print')) {
    const p = safe(() => fm.print.featureTelemetry(), null);
    out.push({ id: 'print', state: 'running', printers: count(p && p.printers), scanners: count(p && p.scanners) });
  }
  if (on('ai')) out.push({ id: 'ai', state: stateOf(safe(() => fm.ai.featureTelemetry().state, null)) });
  if (on('cameras')) out.push({ id: 'cameras', state: stateOf(safe(() => fm.cameras.featureTelemetry().state, null)) });
  if (on('transcode')) out.push({ id: 'transcode', state: stateOf(safe(() => fm.transcode.featureTelemetry().state, null)) });

  return out.sort((a, b) => ORDER.indexOf(a.id) - ORDER.indexOf(b.id));
}

function chan(c) { return Number.isInteger(c) && c >= 11 && c <= 26 ? c : null; }

module.exports = { collectServices, stateOf, STATES, ORDER };
