'use strict';

// Notleitung: die Prüfungen. Jede Prüfung legt die Absenderadresse fest – so wählt der Kernel
// über die Regeln den Weg (eigene zweite Adresse → Ersatzrouter, LAN-Adresse → Festnetz) und
// keine Prüfung hängt vom gerade aktiven Weg ab. Wirft nie.
//
//   tcpFrom(src, host, port)          TCP-Verbindung → { ok, ms }   (Ablehnung = erreichbar)
//   pingFrom(src, dst)                ein Ping mit fester Quelle (iputils, NET_RAW), sonst TCP → { ok, ms }
//   httpsTestFrom(src, url, token)    GET /api/v1/gateway/uplink/test über TLS → { ok, ms, status, bytes }

const net = require('node:net');
const https = require('node:https');
const http = require('node:http');
const { execFile } = require('node:child_process');

function ms(t0) { return Math.round(Number(process.hrtime.bigint() - t0) / 1e6); }

function tcpFrom(src, host, port, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint();
    let done = false;
    let sock;
    const finish = (ok) => { if (done) return; done = true; try { sock.destroy(); } catch (_e) { /* zu */ } resolve({ ok, ms: ok ? ms(t0) : null }); };
    try {
      sock = net.createConnection({ host, port, localAddress: src || undefined, timeout: timeoutMs, family: 4 });
    } catch (_e) { resolve({ ok: false, ms: null }); return; }
    sock.once('connect', () => finish(true));
    sock.once('error', (err) => finish(!!(err && err.code === 'ECONNREFUSED')));
    sock.once('timeout', () => finish(false));
  });
}

function pingFrom(src, dst, { exec = execFile, tcp = tcpFrom } = {}) {
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint();
    const args = ['-n', '-q', '-c', '1', '-W', '2'];
    if (src) args.push('-I', src);
    args.push(dst);
    exec('ping', args, { timeout: 5000 }, (err, stdout) => {
      const m = /(\d+) packets transmitted, (\d+) (?:packets )?received/.exec(String(stdout || ''));
      if (m) return resolve({ ok: Number(m[2]) > 0, ms: Number(m[2]) > 0 ? ms(t0) : null });
      // kein ping / keine Berechtigung: TCP auf übliche Ports des Routers
      (async () => {
        for (const p of [80, 443, 53]) {
          const r = await tcp(src, dst, p, 2000);
          if (r.ok) return resolve(r);
        }
        resolve({ ok: false, ms: null, noPing: !!err });
      })();
    });
  });
}

function httpsTestFrom(src, serverUrl, apiToken, { timeoutMs = 10000 } = {}) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL('/api/v1/gateway/uplink/test', serverUrl); } catch (_e) { resolve({ ok: false, ms: null, status: null, bytes: 0 }); return; }
    const mod = u.protocol === 'http:' ? http : https;
    const t0 = process.hrtime.bigint();
    let bytes = 0;
    const req = mod.request(u, {
      method: 'GET', localAddress: src || undefined, family: 4, timeout: timeoutMs, agent: false,
      headers: { Authorization: `Bearer ${apiToken}`, Accept: 'application/json' },
    }, (res) => {
      res.on('data', (c) => { bytes += c.length; if (bytes > 4096) req.destroy(); });
      res.on('end', () => resolve({ ok: res.statusCode === 200, ms: ms(t0), status: res.statusCode, bytes }));
      res.on('error', () => resolve({ ok: false, ms: null, status: res.statusCode, bytes }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve({ ok: false, ms: null, status: null, bytes }));
    req.end();
  });
}

module.exports = { tcpFrom, pingFrom, httpsTestFrom };
