'use strict';

// Modus direct (docs/feature-con10er-integration.md, 6.2): ein TLS-1.3-Listener
// auf GC_DIRECT_PORT mit Pflicht-Client-Zertifikat der Gateway-CA (CN
// `gatecontrol`). Er verteilt die Verbindungen nach SNI:
//
//   http.gw.internal          → HTTP-Proxy (Host-Header = Routen-Domain)
//   api.gw.internal           → Verwaltungs-API (config-changed, status, probe)
//   l4-<routeId>.gw.internal  → TCP-Weiterleitung zum Ziel der L4-Route
//
// Alles andere wird geschlossen. Die TLS-Sitzung endet hier; HTTP-Proxy und API
// bekommen die entschlüsselte Verbindung über `emit('connection')`.

const tls = require('node:tls');
const logger = require('../logger');
const { pipeGuarded } = require('../proxy/tcp');

const SNI_HTTP = 'http.gw.internal';
const SNI_API = 'api.gw.internal';
const SNI_L4_RE = /^l4-(\d{1,10})\.gw\.internal$/;
const CLIENT_CN = 'gatecontrol';
// Kennzeichen an Verbindungen, die über diesen Listener kommen: die API darf sie
// nie wie eine lokale (Loopback-)Anfrage behandeln, auch wenn der TCP-Absender
// – etwa hinter dem userland-proxy von Docker – 127.0.0.1 ist.
const DIRECT_SOCKET = Symbol.for('gatecontrol.directSocket');

/** SNI → { kind: 'http'|'api'|'l4', routeId? } oder null. */
function classifySni(servername) {
  const name = String(servername || '').toLowerCase();
  if (name === SNI_HTTP) return { kind: 'http' };
  if (name === SNI_API) return { kind: 'api' };
  const m = SNI_L4_RE.exec(name);
  if (m) return { kind: 'l4', routeId: Number(m[1]) };
  return null;
}

function secureOptions({ key, cert, ca }) {
  return {
    key,
    cert,
    ca,
    requestCert: true,
    rejectUnauthorized: true,
    minVersion: 'TLSv1.3',
    maxVersion: 'TLSv1.3',
  };
}

/**
 * @param {{ creds: { key: string, cert: string, ca: string },
 *   httpServer: import('node:http').Server, apiServer: import('node:http').Server,
 *   l4Route: (routeId: number) => ({ target_lan_host: string, target_lan_port: number }|null),
 *   hostGuard: { check: Function }, clientCn?: string }} opts
 */
function createDirectListener({ creds, httpServer, apiServer, l4Route, hostGuard, clientCn = CLIENT_CN }) {
  const server = tls.createServer(secureOptions(creds));
  const stats = { accepted: 0, rejected: 0 };

  server.on('secureConnection', (socket) => {
    const peer = socket.getPeerCertificate();
    const cn = peer && peer.subject ? peer.subject.CN : null;
    if (!socket.authorized || cn !== clientCn) {
      stats.rejected += 1;
      logger.warn({ cn, remote: socket.remoteAddress, err: socket.authorizationError }, 'direct: client certificate refused');
      socket.destroy();
      return;
    }
    const route = classifySni(socket.servername);
    if (!route) {
      stats.rejected += 1;
      logger.warn({ sni: socket.servername, remote: socket.remoteAddress }, 'direct: unknown SNI — closed');
      socket.destroy();
      return;
    }
    stats.accepted += 1;
    socket[DIRECT_SOCKET] = true;
    if (route.kind === 'http') { httpServer.emit('connection', socket); return; }
    if (route.kind === 'api') { apiServer.emit('connection', socket); return; }
    const r = l4Route(route.routeId);
    if (!r) {
      logger.warn({ routeId: route.routeId }, 'direct: no L4 route with this id — closed');
      socket.destroy();
      return;
    }
    pipeGuarded(socket, r.target_lan_host, r.target_lan_port, hostGuard, { routeId: route.routeId, via: 'sni' });
  });

  server.on('tlsClientError', (err, socket) => {
    stats.rejected += 1;
    logger.debug({ err: err.code || err.message, remote: socket && socket.remoteAddress }, 'direct: TLS handshake refused');
  });

  return {
    server,
    listen(port, host = '0.0.0.0') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => { server.off('error', reject); resolve(server.address()); });
      });
    },
    /** Neues Zertifikat (Erneuerung) ohne Neustart: gilt für neue Verbindungen. */
    updateCreds(next) { server.setSecureContext(secureOptions(next)); },
    close() { return new Promise((r) => server.close(() => r())); },
    stats() { return { ...stats }; },
  };
}

module.exports = { createDirectListener, classifySni, SNI_HTTP, SNI_API, CLIENT_CN, DIRECT_SOCKET };
