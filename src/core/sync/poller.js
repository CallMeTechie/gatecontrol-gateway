'use strict';

const logger = require('../logger');

function computeBackoff(fails, { baseMs = 5000, maxMs = 300000 } = {}) {
  const delay = baseMs * Math.pow(2, fails);
  return Math.min(delay, maxMs);
}

class Poller {
  constructor({ intervalMs = 300000, fetcher, debounceMs = 500, baseMs = 5000, maxMs = 300000 }) {
    this.intervalMs = intervalMs;
    this.fetcher = fetcher;
    this.debounceMs = debounceMs;
    this.baseMs = baseMs;
    this.maxMs = maxMs;
    this.consecutiveFails = 0;
    this._timer = null;
    this._debounceTimer = null;
    this._running = false;
  }

  start() {
    this._scheduleNext(this.intervalMs);
  }

  stop() {
    if (this._timer) clearTimeout(this._timer);
    if (this._debounceTimer) clearTimeout(this._debounceTimer);
    this._timer = null;
    this._debounceTimer = null;
  }

  /** Trigger an immediate poll (debounced). */
  triggerImmediate() {
    if (this._debounceTimer) clearTimeout(this._debounceTimer);
    this._debounceTimer = setTimeout(() => {
      this._debounceTimer = null;
      this._runOnce();
    }, this.debounceMs);
  }

  async _runOnce() {
    if (this._running) return; // prevent concurrent
    this._running = true;
    try {
      await this.fetcher();
      this.consecutiveFails = 0;
      this._scheduleNext(this.intervalMs);
    } catch (err) {
      this.consecutiveFails++;
      const backoff = computeBackoff(this.consecutiveFails, { baseMs: this.baseMs, maxMs: this.maxMs });
      logger.warn({ err: err.message, fails: this.consecutiveFails, backoffMs: backoff }, 'Poll failed, backing off');
      this._scheduleNext(backoff);
    } finally {
      this._running = false;
    }
  }

  _scheduleNext(delayMs) {
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(() => this._runOnce(), delayMs);
  }
}

/**
 * Abruf der Konfiguration für den Poller: erst Config-Check (Hash), nur bei
 * Änderung der volle Pull. Beide Antworten können `rekey: true` tragen
 * (Schlüssel warten, docs/key-rotation.md) – dann `onRekey(source)`; das Feld
 * gehört nicht zur Konfiguration und nicht in den Hash.
 *
 * @param {{ store: object, getConfig: () => { serverUrl: string, apiToken: string },
 *   checkHash: Function, fetchConfig: Function, computeHash: (body: object) => string,
 *   onRekey?: (source: string) => unknown }} deps
 */
function createConfigFetcher({ store, getConfig, checkHash, fetchConfig, computeHash, onRekey = null }) {
  const rekeySignal = (source) => {
    if (!onRekey) return;
    try {
      Promise.resolve(onRekey(source)).catch((err) => logger.warn({ err: err?.message }, 'Key rotation signal failed'));
    } catch (err) {
      logger.warn({ err: err?.message }, 'Key rotation signal failed');
    }
  };
  return async () => {
    const { serverUrl, apiToken } = getConfig();
    if (store.currentHash) {
      const hc = await checkHash({ serverUrl, apiToken, hash: store.currentHash });
      if (hc.rekey) rekeySignal('config_check');
      if (!hc.changed) return { changed: false };
    }
    const data = await fetchConfig({ serverUrl, apiToken });
    const { config_hash, rekey, ...cfgBody } = data || {};
    if (rekey === true) rekeySignal('config');
    const recomputed = computeHash(cfgBody);
    if (config_hash && config_hash !== recomputed) {
      logger.warn({ server_hash: config_hash, our_hash: recomputed }, 'Hash mismatch — this should not happen if shared library is correct');
    }
    store.replaceConfig(cfgBody, config_hash || recomputed);
    return { changed: true };
  };
}

module.exports = { Poller, computeBackoff, createConfigFetcher };
