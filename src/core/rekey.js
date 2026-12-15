'use strict';

// „Schlüssel erneuern“, automatischer Weg (docs/key-rotation.md): legt der
// Server für dieses Gateway neue WireGuard-Schlüssel bereit, meldet er das mit
// `rekey: true` (Config-Pull, Config-Check, Heartbeat-Antwort; beim Bereitlegen
// zusätzlich der config-changed-Push). Das Gateway holt sie mit
//
//   POST /api/v1/gateway/rekey   Authorization: Bearer <GC_API_TOKEN>   {}
//
// ab, ersetzt config/gateway.env atomar durch die gelieferte Datei und startet
// neu. Mit der Antwort 200 ist der Server sofort umgestellt und das bisherige
// Token ungültig – ab da gibt es kein Zurück. Deshalb:
//
//   - vorher: Schreibprobe im Ordner config (sonst gar nicht erst abholen),
//   - nachher: envContent prüfen (alle Pflichtfelder, Schlüssel base64 32 Byte),
//     und klappt das Schreiben nicht, die Datei im Speicher halten und immer
//     wieder versuchen (laut im Log),
//   - nur ein Abruf gleichzeitig; weitere Signale währenddessen sind wirkungslos.
//
// Schlüssel, Tokens und envContent verlassen dieses Modul nie ins Log.
// Der Rückfallweg (Einrichtungscode, Zustand F der Einrichtungsseite) bleibt
// unberührt: geht etwas nach 200 schief, lehnt der Server das alte Token ab und
// die Einrichtungsseite fragt wie bisher nach einem Code.

const fs = require('node:fs');
const path = require('node:path');
const { parseConfig, parseEnvFile } = require('./config');
const pairing = require('../setup/pairing');
const { checkConfigWritable } = require('../setup/checks');

const REKEY_PATH = '/api/v1/gateway/rekey';
const REKEY_TIMEOUT_MS = 15_000;
// Mit 200 neu vom Server, müssen vorhanden sein
const REQUIRED_FIELDS = ['GC_API_TOKEN', 'GC_GATEWAY_TOKEN', 'WG_PRIVATE_KEY', 'WG_PUBLIC_KEY', 'WG_PRESHARED_KEY'];
const WG_KEY_FIELDS = ['WG_PRIVATE_KEY', 'WG_PUBLIC_KEY', 'WG_PRESHARED_KEY'];
const ENV_KEY_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const WG_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;

class RekeyError extends Error {
  /**
   * @param {'no_rekey_pending'|'wg_write_failed'|'rekey_failed'|'rejected'|'server_error'|'unreachable'|'insecure_server'|'bad_response'} code
   * @param {{ status?: number|null, detail?: string|null, switched?: boolean }} [info]
   *   `switched`: der Server hat mit 200 geantwortet – er ist umgestellt.
   */
  constructor(code, { status = null, detail = null, switched = false } = {}) {
    super(code);
    this.code = code;
    this.status = status;
    this.detail = detail;
    this.switched = switched;
  }
}

/** WireGuard-Schlüssel: base64, genau 32 Byte. */
function isWgKey(v) {
  return typeof v === 'string' && WG_KEY_RE.test(v) && Buffer.from(v, 'base64').length === 32;
}

/**
 * envContent aus /rekey prüfen. Wirft mit einer Meldung, die nur Feldnamen
 * nennt (nie Werte); liefert die übersetzte Konfiguration.
 */
function validateRekeyEnv(envContent) {
  if (typeof envContent !== 'string' || !envContent.trim()) throw new Error('envContent empty');
  const kv = parseEnvFile(envContent);
  const missing = REQUIRED_FIELDS.filter((k) => !kv[k]);
  if (missing.length) throw new Error(`missing: ${missing.join(',')}`);
  const badKeys = WG_KEY_FIELDS.filter((k) => !isWgKey(kv[k]));
  if (badKeys.length) throw new Error(`not a WireGuard key: ${badKeys.join(',')}`);
  try {
    return parseConfig(envContent);
  } catch (err) {
    const fields = Array.isArray(err && err.issues) ? err.issues.map((i) => (i.path || []).join('.')).filter(Boolean) : [];
    throw new Error(fields.length ? `invalid: ${fields.join(',')}` : 'invalid gateway.env');
  }
}

/**
 * Einträge der bisherigen gateway.env, die der Server nicht liefert (z. B.
 * GC_HOSTNAME, GC_LAN_PROBE_TARGET, GC_DISCOVERY_*), bleiben erhalten –
 * angehängt hinter der neuen Datei.
 */
function mergeLocalEntries(oldRaw, newRaw) {
  const fresh = parseEnvFile(newRaw);
  const old = parseEnvFile(String(oldRaw || ''));
  const extra = Object.keys(old).filter((k) => ENV_KEY_RE.test(k) && !Object.prototype.hasOwnProperty.call(fresh, k));
  if (!extra.length) return newRaw;
  const base = newRaw.endsWith('\n') ? newRaw : `${newRaw}\n`;
  // eslint-disable-next-line security/detect-object-injection -- k stammt aus Object.keys(old)
  return `${base}\n# Aus der bisherigen gateway.env übernommen\n${extra.map((k) => `${k}=${old[k]}`).join('\n')}\n`;
}

/**
 * Neue Schlüssel abholen. Liefert { envContent } bei 200, wirft sonst RekeyError.
 * @param {{ serverUrl: string, apiToken: string, tls?: object, timeoutMs?: number, post?: Function }} p
 *   `tls` nur für Tests (eigene CA)
 */
async function requestRekey({ serverUrl, apiToken, tls, timeoutMs = REKEY_TIMEOUT_MS, post = pairing.postJson }) {
  let u;
  try { u = new URL(serverUrl); } catch { throw new RekeyError('insecure_server', { detail: 'bad server url' }); }
  // Das Token und die neuen Schlüssel gehen nur über geprüftes TLS
  if (u.protocol !== 'https:') throw new RekeyError('insecure_server');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const port = Number(u.port) || 443;
  const reqPath = `${u.pathname.replace(/\/+$/, '')}${REKEY_PATH}`;
  let res;
  try {
    res = await post({ host, port, path: reqPath, body: {}, headers: { Authorization: `Bearer ${apiToken}` }, tls, timeoutMs });
  } catch (err) {
    // ob der Server umgestellt hat, ist hier unbekannt – nächster Versuch klärt es (409 oder 403)
    throw new RekeyError('unreachable', { detail: (err && (err.detail || err.code)) || 'request failed' });
  }
  const json = pairing.parseJson(res.text);
  const error = json && typeof json.error === 'string' ? json.error.slice(0, 64) : null;
  if (res.status === 200) {
    if (json && json.ok === true && typeof json.envContent === 'string') return { envContent: json.envContent };
    throw new RekeyError('bad_response', { status: 200, detail: 'no envContent', switched: true });
  }
  if (res.status === 409 && error === 'no_rekey_pending') throw new RekeyError('no_rekey_pending', { status: 409 });
  if (res.status === 500 && (error === 'wg_write_failed' || error === 'rekey_failed')) throw new RekeyError(error, { status: 500 });
  if (res.status === 401 || res.status === 403) throw new RekeyError('rejected', { status: res.status, detail: error });
  throw new RekeyError('server_error', { status: res.status, detail: error });
}

/**
 * Lässt sich gateway.env atomar ersetzen? Schreibprobe im Ordner und: die Datei
 * darf kein eigener Mount sein (einzeln eingebundene Datei → umbenennen scheitert).
 */
function envReplaceable(envPath, { fsImpl = fs, writable = checkConfigWritable } = {}) {
  const dir = path.dirname(envPath);
  if (!writable(dir, { fsImpl })) return false;
  try {
    if (fsImpl.statSync(envPath).dev !== fsImpl.statSync(dir).dev) return false;
  } catch { /* Datei fehlt: beschreibbarer Ordner genügt */ }
  return true;
}

function computeBackoff(fails, baseMs, maxMs) {
  return Math.min(baseMs * Math.pow(2, Math.max(0, fails - 1)), maxMs);
}

/**
 * @param {{
 *   envPath: string, getConfig: () => { serverUrl: string, apiToken: string }, logger: object,
 *   onRestart: () => void, request?: Function, writeEnv?: Function, replaceable?: Function,
 *   readEnv?: Function, now?: () => number, tls?: object,
 *   backoffBaseMs?: number, backoffMaxMs?: number, writeRetryBaseMs?: number, writeRetryMaxMs?: number,
 *   writableTtlMs?: number,
 * }} opts
 */
function createRekeyManager({
  envPath, getConfig, logger, onRestart,
  request = requestRekey,
  writeEnv = pairing.writeEnvAtomic,
  replaceable = (p) => envReplaceable(p),
  readEnv = (p) => fs.readFileSync(p, 'utf8'),
  now = Date.now,
  tls,
  backoffBaseMs = 30_000, backoffMaxMs = 5 * 60_000,
  writeRetryBaseMs = 5_000, writeRetryMaxMs = 60_000,
  writableTtlMs = 60_000,
}) {
  const s = {
    state: 'idle', // idle | running | writing (200 erhalten, Datei noch nicht geschrieben) | done | failed
    fails: 0,
    nextAttemptAt: 0,
    writeFails: 0,
    lastReason: null,
  };
  let inFlight = null;
  let pending = null; // { content, original } – nach 200, bis die Datei geschrieben ist
  let retryTimer = null;
  let writableCache = { at: -Infinity, value: false };

  function configWritable({ force = false } = {}) {
    const t = now();
    if (force || t - writableCache.at >= writableTtlMs) {
      let v = false;
      try { v = replaceable(envPath) === true; } catch { v = false; }
      writableCache = { at: t, value: v };
    }
    return writableCache.value;
  }

  function httpsServer() {
    try { return new URL(getConfig().serverUrl).protocol === 'https:'; } catch { return false; }
  }

  /** Heartbeat-Telemetrie: config_writable immer, Fähigkeit „rekey“ nur wenn der automatische Weg gehen kann. */
  function telemetry(t) {
    if (!t || typeof t !== 'object') return t;
    const writable = configWritable();
    t.config_writable = writable;
    if (writable && httpsServer() && s.state !== 'failed' && Array.isArray(t.capabilities) && !t.capabilities.includes('rekey')) {
      t.capabilities.push('rekey');
    }
    return t;
  }

  function backoff(reason) {
    s.fails += 1;
    const ms = computeBackoff(s.fails, backoffBaseMs, backoffMaxMs);
    s.nextAttemptAt = now() + ms;
    s.lastReason = reason;
    return ms;
  }

  function schedule(fn, ms) {
    retryTimer = setTimeout(() => { retryTimer = null; fn(); }, ms);
    if (retryTimer.unref) retryTimer.unref();
  }

  /** Nach 200: Datei schreiben; scheitert das, im Speicher halten und erneut versuchen. */
  function writePending() {
    if (!pending) return { ok: false, reason: s.lastReason };
    // Hat inzwischen jemand anderes die gateway.env geschrieben (Einrichtungscode
    // auf der Seite, Datei von Hand), gilt deren Stand – nicht überschreiben.
    let current = null;
    try { current = readEnv(envPath); } catch { current = null; }
    if (current !== null && current !== pending.original && current !== pending.content) {
      pending = null;
      s.state = 'failed';
      s.lastReason = 'env_changed';
      logger.error('Key rotation: gateway.env was replaced meanwhile (setup code or by hand) — the fetched keys are discarded');
      return { ok: false, reason: 'env_changed' };
    }
    try {
      writeEnv(envPath, pending.content);
    } catch (err) {
      s.writeFails += 1;
      const ms = computeBackoff(s.writeFails, writeRetryBaseMs, writeRetryMaxMs);
      s.lastReason = 'write_failed';
      logger.error(
        { err: (err && (err.code || err.message)) || 'unknown', attempt: s.writeFails, retryInMs: ms },
        'KEY ROTATION: the server already uses the new keys, but gateway.env could not be written — the gateway is locked out until this succeeds; keeping the new file in memory and retrying (fallback: setup code on the setup page)',
      );
      schedule(writePending, ms);
      return { ok: false, reason: 'write_failed' };
    }
    pending = null;
    s.state = 'done';
    s.lastReason = null;
    logger.info({ writeAttempts: s.writeFails + 1 }, 'Key rotation: new keys and tokens stored in gateway.env — restarting');
    try { onRestart(); } catch (err) { logger.error({ err: err.message }, 'Key rotation: restart failed'); }
    return { ok: true };
  }

  async function run(source) {
    logger.info({ source }, 'Key rotation: the server has new keys ready — fetching them');
    if (!configWritable({ force: true })) {
      const ms = backoff('config_readonly');
      logger.warn({ retryInMs: ms }, 'Key rotation: folder config is not writable — not fetching (fallback: setup code)');
      return { ok: false, reason: 'config_readonly' };
    }
    let original;
    try { original = readEnv(envPath); } catch (err) {
      const ms = backoff('env_unreadable');
      logger.warn({ err: err.code || err.message, retryInMs: ms }, 'Key rotation: gateway.env not readable — not fetching');
      return { ok: false, reason: 'env_unreadable' };
    }
    const cfg = getConfig();
    let res;
    try {
      res = await request({ serverUrl: cfg.serverUrl, apiToken: cfg.apiToken, tls });
    } catch (err) {
      const code = err instanceof RekeyError ? err.code : 'unreachable';
      if (err instanceof RekeyError && err.switched) {
        s.state = 'failed';
        s.lastReason = code;
        logger.error({ reason: code, status: err.status }, 'KEY ROTATION: the server switched to new keys but its answer is unusable — the gateway needs a setup code (setup page)');
        return { ok: false, reason: code };
      }
      if (code === 'no_rekey_pending') {
        s.fails = 0;
        s.nextAttemptAt = 0;
        s.lastReason = code;
        logger.info('Key rotation: nothing pending on the server (already fetched or expired after 15 min)');
        return { ok: false, reason: code };
      }
      const ms = backoff(code);
      logger.warn({ reason: code, status: err && err.status, detail: err && err.detail, retryInMs: ms }, 'Key rotation: fetching the new keys failed — the old keys stay valid, retrying later');
      return { ok: false, reason: code };
    }
    // 200: der Server ist umgestellt, das bisherige Token gilt nicht mehr.
    let content;
    try {
      validateRekeyEnv(res.envContent);
      content = mergeLocalEntries(original, res.envContent);
      parseConfig(content);
    } catch (err) {
      s.state = 'failed';
      s.lastReason = 'invalid_env';
      logger.error({ reason: 'invalid_env', detail: String(err.message).slice(0, 200) }, 'KEY ROTATION: the server switched to new keys but the new gateway.env is invalid — NOT written; the gateway needs a setup code (setup page)');
      return { ok: false, reason: 'invalid_env' };
    }
    s.state = 'writing';
    s.fails = 0;
    pending = { content, original };
    return writePending();
  }

  /**
   * Signal „Schlüssel warten“ (Config-Pull, Config-Check, Heartbeat, Push).
   * Idempotent: läuft schon ein Abruf, ist er abgeschlossen oder wartet die
   * Pause nach einem Fehler, passiert nichts.
   */
  function signal(source = 'unknown') {
    if (inFlight) return inFlight;
    if (s.state !== 'idle') return Promise.resolve({ ok: false, reason: `state_${s.state}` });
    if (now() < s.nextAttemptAt) return Promise.resolve({ ok: false, reason: 'backoff' });
    s.state = 'running';
    inFlight = run(source)
      .catch((err) => {
        logger.error({ err: err && err.message }, 'Key rotation: unexpected error');
        return { ok: false, reason: 'unexpected' };
      })
      .finally(() => {
        inFlight = null;
        if (s.state === 'running') s.state = 'idle';
      });
    return inFlight;
  }

  /** Beim Beenden: offenen Wiederholungsversuch ein letztes Mal sofort ausführen. */
  function stop() {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (pending) writePending();
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  }

  return {
    signal, telemetry, configWritable, stop,
    state: () => ({ state: s.state, fails: s.fails, nextAttemptAt: s.nextAttemptAt, writeFails: s.writeFails, lastReason: s.lastReason, pending: !!pending }),
  };
}

module.exports = {
  createRekeyManager, requestRekey, validateRekeyEnv, mergeLocalEntries, envReplaceable, isWgKey,
  RekeyError, REKEY_PATH, REQUIRED_FIELDS,
};
