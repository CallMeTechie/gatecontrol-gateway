'use strict';

// Zuhörer am WebSocket von deCONZ (127.0.0.1, Port aus /config „websocketport“, Standard 8091 –
// bleibt 8091, auch wenn „Für Amazon Alexa freigeben“ den Webserver auf Port 80 legt).
// deCONZ schickt jede Änderung als JSON: { t: 'event', e: 'changed', r: 'lights'|'sensors'|…,
// id, uniqueid?, state?, config?, attr? }. Nur lesen, nie senden. Verbindung verloren →
// neu verbinden (5 s, dann länger bis 60 s).

const WebSocket = require('ws');
const logger = require('../../logger');

const MAX_MSG = 64 * 1024;
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 60_000;

class DeconzSocket {
  /**
   * @param {object} o
   * @param {() => number} o.port         aktueller WebSocket-Port
   * @param {(msg: object) => void} o.onEvent
   * @param {(up: boolean) => void} [o.onState]  verbunden / getrennt
   * @param {Function} [o.connect]        (url) => WebSocket-ähnliches Objekt (Tests)
   */
  constructor({ host = '127.0.0.1', port, onEvent, onState = () => {}, connect = (url) => new WebSocket(url, { maxPayload: MAX_MSG, handshakeTimeout: 5_000 }) }) {
    Object.assign(this, { host, port, onEvent, onState, connect });
    this.sock = null;
    this.want = false;
    this.up = false;
    this.retryMs = RETRY_MIN_MS;
    this.timer = null;
    this.connectedAt = null;
  }

  start() {
    if (this.want) return;
    this.want = true;
    this._open();
  }

  stop() {
    this.want = false;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const s = this.sock;
    this.sock = null;
    if (s) {
      try {
        if (s.removeAllListeners) s.removeAllListeners();
        s.on('error', () => {});   // terminate() vor dem Verbindungsaufbau meldet noch einen Fehler
        if (s.terminate) s.terminate(); else s.close();
      } catch { /* weg */ }
    }
    if (this.up) { this.up = false; this.onState(false); }
  }

  _open() {
    if (!this.want || this.sock) return;
    const port = Number(this.port());
    if (!Number.isInteger(port) || port < 1 || port > 65535) { this._retry(); return; }
    let s;
    try { s = this.connect(`ws://${this.host}:${port}`); } catch { this._retry(); return; }
    this.sock = s;
    s.on('open', () => {
      if (this.sock !== s) return;
      this.up = true;
      this.connectedAt = Date.now();
      this.retryMs = RETRY_MIN_MS;
      this.onState(true);
    });
    s.on('message', (data) => {
      if (this.sock !== s) return;
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
      if (text.length > MAX_MSG) return;
      let j;
      try { j = JSON.parse(text); } catch { return; }
      if (!j || typeof j !== 'object' || j.t !== 'event') return;
      try { this.onEvent(j); } catch (e) { logger.debug({ err: e.message }, 'radio: deCONZ event not handled'); }
    });
    const gone = () => {
      if (this.sock !== s) return;
      this.sock = null;
      if (this.up) { this.up = false; this.onState(false); }
      this._retry();
    };
    s.on('close', gone);
    s.on('error', gone);
  }

  _retry() {
    if (!this.want || this.timer) return;
    const ms = this.retryMs;
    this.retryMs = Math.min(RETRY_MAX_MS, this.retryMs * 2);
    this.timer = setTimeout(() => { this.timer = null; this._open(); }, ms);
    if (this.timer.unref) this.timer.unref();
  }
}

module.exports = { DeconzSocket, RETRY_MIN_MS, RETRY_MAX_MS };
