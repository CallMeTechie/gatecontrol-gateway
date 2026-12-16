'use strict';

const express = require('express');
const logger = require('../../logger');

// Management-Aufruf des Servers (über den Tunnel, X-Gateway-Token), Reiter „MQTT“:
//   POST /api/mqtt/fix  { user, password?, httpUser? }  – „Korrigieren“: ein verbundenes Gerät sendet nicht
//        auf die Themen seines Kontos (Status accounts[].topics: 'silent') → Topic/Full Topic (Tasmota) bzw.
//        Präfix (Shelly) im Gerät setzen (src/edge/mqtt/fix.js). Ziel ist nur die Adresse einer aktuellen
//        Sitzung des Kontos. Das Gerätepasswort gilt nur für diese Anfrage – nie gespeichert, nie geloggt.
//   → 200 { ok, family, topic } | 4xx/5xx { error: not_enabled | not_found | not_connected | bad_request |
//        unreachable | auth_required | auth_failed | unsupported | unsupported_topic | device_error | mqtt_unavailable }
const STATUS = {
  bad_request: 400, not_found: 404, not_connected: 409, not_enabled: 409, auth_required: 401, auth_failed: 401,
  unsupported: 422, unsupported_topic: 422, unreachable: 502, device_error: 502,
};

function createMqttRouter({ getMqtt }) {
  const router = express.Router();
  router.post('/mqtt/fix', async (req, res) => {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const mqtt = typeof getMqtt === 'function' ? getMqtt() : null;
    if (!mqtt || typeof mqtt.fixAccount !== 'function' || !mqtt.available()) return res.status(503).json({ error: 'mqtt_unavailable' });
    if (typeof b.user !== 'string' || !b.user || b.user.length > 64) return res.status(400).json({ error: 'bad_request' });
    if (b.password != null && (typeof b.password !== 'string' || b.password.length > 128)) return res.status(400).json({ error: 'bad_request' });
    if (b.httpUser != null && (typeof b.httpUser !== 'string' || b.httpUser.length > 64)) return res.status(400).json({ error: 'bad_request' });
    try {
      const r = await mqtt.fixAccount(b.user, { password: b.password || null, httpUser: b.httpUser || null });
      logger.info({ user: b.user, family: r.family }, 'mqtt: device topics corrected');
      res.json({ ok: true, family: r.family, topic: r.topic });
    } catch (e) {
      const code = e && typeof e.code === 'string' && STATUS[e.code] ? e.code : null;
      if (!code) logger.warn({ err: e && e.message }, 'mqtt: device topics not corrected');
      res.status(code ? STATUS[code] : 500).json({ error: code || 'internal' });
    }
  });
  return router;
}

module.exports = { createMqttRouter };
