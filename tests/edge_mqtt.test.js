'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const EventEmitter = require('node:events');
const broker = require('../src/edge/mqtt/broker');
const { MqttClient, Parser, encodeLength, T } = require('../src/edge/mqtt/client');
const { MqttManager, lanAddresses } = require('../src/edge/mqtt/manager');
const { parseState } = require('../src/edge/protocol');

// Ausgabe von `mosquitto_passwd -H sha512-pbkdf2` (Mosquitto 2.1.2) für das Passwort "beispiel"
const ITER = '1000';
const SALT_B64 = '5o7XcQTaAEHaTWgV6JFg4eFGRDOlGO6U9qifkb/a3GdjW0xQmMMQgag5NIFrxcfEcIT0WknrC78kPvkoqzmB3g==';
const DIGEST_B64 = 'ev1j+wCcSrqNsDxC2r/CJMJGBz3trZ44IilaKwXZtMU2wm4XxLQe7vX2kWFygfPRHazH7pHsbfThfZn1maNouA==';

test('Hash-Format wie mosquitto_passwd ($7$, PBKDF2-SHA512)', () => {
  const fromTool = ['', '7', ITER, SALT_B64, DIGEST_B64].join('$');
  assert.ok(broker.verifyPassword('beispiel', fromTool), 'Hash von mosquitto_passwd wird erkannt');
  assert.ok(!broker.verifyPassword('anders', fromTool));
  const own = broker.hashPassword('beispiel', { salt: Buffer.from(SALT_B64, 'base64') });
  assert.strictEqual(own, fromTool, 'gleiches Ergebnis bei gleichem Salz');
  const h = broker.hashPassword('x');
  assert.match(h, /^\$7\$1000\$[A-Za-z0-9+/]{86}==\$[A-Za-z0-9+/]{86}==$/);
  // vom Server gelieferte Hashes dieses Formats passieren die state-Prüfung
  assert.doesNotThrow(() => parseState({ t: 'state', mqtt: { enabled: true, accounts: [{ user: 'shelly', hash: fromTool, acl: [] }] } }));
});

test('mosquitto.conf: nur LAN-Adressen + 127.0.0.1, ohne anonyme Anmeldung; ACL internes Konto nur pluginTopics', () => {
  const conf = broker.buildConf({ dir: '/gc-mqtt', listenAddrs: ['192.168.1.10', 'fe80::1', 'x'], tls: null });
  assert.match(conf, /^allow_anonymous false$/m);
  assert.match(conf, /^password_file \/gc-mqtt\/passwd$/m);
  assert.match(conf, /^acl_file \/gc-mqtt\/acl$/m);
  assert.deepStrictEqual(conf.match(/^listener .*$/gm), ['listener 1883 127.0.0.1', 'listener 1883 192.168.1.10']);
  assert.ok(!/0\.0\.0\.0/.test(conf));
  const tls = broker.buildConf({ dir: '/gc-mqtt', listenAddrs: ['192.168.1.10'], tls: { certfile: '/c', keyfile: '/k' } });
  assert.match(tls, /^listener 8883 192\.168\.1\.10\ncertfile \/c\nkeyfile \/k$/m);
  const accounts = [{ user: 'shelly', hash: '$7$1$a$b', acl: [{ access: 'readwrite', topic: 'shellies/#' }, { access: 'read', topic: 'zigbee/+' }] }];
  assert.strictEqual(broker.buildPasswd(accounts, '$7$1$i$j'), 'gc-edge:$7$1$i$j\nshelly:$7$1$a$b\n');
  const acl = broker.buildAcl(accounts, ['shellies/#']);
  const block = (u) => acl.split('\n\n').find((b) => b.startsWith(`user ${u}`)).split('\n');
  assert.deepStrictEqual(block('gc-edge'), ['user gc-edge', 'topic read $SYS/broker/clients/connected', 'topic read $SYS/broker/log/N', 'topic readwrite shellies/#']);
  assert.deepStrictEqual(block('shelly'), ['user shelly', 'topic readwrite shellies/#', 'topic read zigbee/+', '']);
});

test('Dateien: 0600, reload nur bei geänderten Konten, enabled/disable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-mqtt-'));
  try {
    const f = new broker.BrokerFiles(dir);
    const base = { accounts: [], internalHash: '$7$1$i$j', internalTopics: [], listenAddrs: ['192.168.1.10'], tls: false };
    assert.deepStrictEqual(f.write(base), { confChanged: true, authChanged: true, tlsChanged: false, tls: 'off', fp: 'off' });
    for (const n of ['mosquitto.conf', 'passwd', 'acl']) assert.strictEqual(fs.statSync(path.join(dir, n)).mode & 0o777, 0o600, n);
    const r1 = fs.readFileSync(path.join(dir, 'reload'), 'utf8');
    assert.deepStrictEqual(f.write(base), { confChanged: false, authChanged: false, tlsChanged: false, tls: 'off', fp: 'off' });
    assert.strictEqual(fs.readFileSync(path.join(dir, 'reload'), 'utf8'), r1, 'kein unnötiges SIGHUP');
    const r = f.write({ ...base, accounts: [{ user: 'a', hash: '$7$1$a$b', acl: [] }] });
    assert.deepStrictEqual(r, { confChanged: false, authChanged: true, tlsChanged: false, tls: 'off', fp: 'off' });
    assert.notStrictEqual(fs.readFileSync(path.join(dir, 'reload'), 'utf8'), r1);
    assert.strictEqual(f.write({ ...base, listenAddrs: ['192.168.1.11'] }).confChanged, true);
    assert.strictEqual(f.write({ ...base, tls: true }).tls, 'missing_cert');
    assert.ok(fs.existsSync(path.join(dir, 'enabled')));
    f.disable();
    assert.ok(!fs.existsSync(path.join(dir, 'enabled')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('LAN-Adressen des Brokers: nur physische Schnittstellen, nur RFC 1918', () => {
  const ifaces = {
    eth0: [{ family: 'IPv4', address: '192.168.1.10', internal: false }, { family: 'IPv6', address: 'fe80::1', internal: false }],
    gatecontrol0: [{ family: 'IPv4', address: '10.8.0.5', internal: false }],
    docker0: [{ family: 'IPv4', address: '172.17.0.1', internal: false }],
    wan0: [{ family: 'IPv4', address: '203.0.113.5', internal: false }],
    lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
  };
  assert.deepStrictEqual(lanAddresses(ifaces), ['192.168.1.10']);
});

class FakeClient extends EventEmitter {
  constructor() { super(); this.connected = false; this.subs = []; this.unsubs = []; this.pubs = []; }
  async connect() { this.connected = true; }
  async subscribe(f) { this.subs.push(f); return 1; }
  async unsubscribe(f) { this.unsubs.push(f); }
  async publish(t, p, o) { this.pubs.push([t, p.toString(), o]); }
  end() { this.connected = false; }
}

test('gc.mqtt.*: nur genehmigte Themen (Manifest ∩ pluginTopics), Abos mit Referenzzähler, Verteilung', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-mqtt-'));
  const fake = new FakeClient();
  const m = new MqttManager({ dir, getLanAddrs: () => ['192.168.1.10'], clientFactory: () => fake });
  try {
    await m.apply({ enabled: true, tls: false, accounts: [], pluginTopics: { p1: ['shellies/#'] } });
    await new Promise((r) => setImmediate(r));
    assert.ok(fake.connected);
    assert.deepStrictEqual(fake.subs, ['$SYS/broker/clients/connected', '$SYS/broker/log/N']);
    const caps = () => ({ mqtt: { topics: ['shellies/#', 'other/#'] } });
    const got = [];
    const toChild = (msg) => got.push(msg);
    const a = await m.pluginCall('p1', caps, 'mqtt.subscribe', { topic: 'shellies/+/relay/#' }, toChild);
    const b = await m.pluginCall('p1', caps, 'mqtt.subscribe', { topic: 'shellies/+/relay/#' }, toChild);
    assert.deepStrictEqual(fake.subs.slice(2), ['shellies/+/relay/#'], 'Broker-Abo nur einmal');
    await assert.rejects(m.pluginCall('p1', caps, 'mqtt.subscribe', { topic: 'other/x' }, toChild), (e) => e.code === 'denied', 'nicht in pluginTopics');
    await assert.rejects(m.pluginCall('p1', caps, 'mqtt.subscribe', { topic: '#' }, toChild), (e) => e.code === 'denied');
    await assert.rejects(m.pluginCall('p2', caps, 'mqtt.subscribe', { topic: 'shellies/#' }, toChild), (e) => e.code === 'denied', 'anderes Plugin');
    fake.emit('message', 'shellies/s1/relay/0', Buffer.from('on'), { qos: 0, retain: true });
    fake.emit('message', 'zigbee/x', Buffer.from('no'), { qos: 0, retain: false });
    assert.strictEqual(got.length, 2);
    assert.deepStrictEqual(got[0], { t: 'mqtt', id: a.id, topic: 'shellies/s1/relay/0', b64: Buffer.from('on').toString('base64'), retain: true, qos: 0 });
    await m.pluginCall('p1', caps, 'mqtt.publish', { topic: 'shellies/s1/relay/0/command', b64: Buffer.from('off').toString('base64'), qos: 1, retain: false }, toChild);
    assert.deepStrictEqual(fake.pubs, [['shellies/s1/relay/0/command', 'off', { qos: 1, retain: false }]]);
    await assert.rejects(m.pluginCall('p1', caps, 'mqtt.publish', { topic: 'shellies/#', b64: '' }, toChild), (e) => e.code === 'denied');
    await assert.rejects(m.pluginCall('p1', caps, 'mqtt.publish', { topic: 'other/x', b64: '' }, toChild), (e) => e.code === 'denied');
    await assert.rejects(m.pluginCall('p1', caps, 'mqtt.publish', { topic: 'shellies/x', b64: Buffer.alloc(300 * 1024).toString('base64') }, toChild), (e) => e.code === 'too_large');
    await m.pluginCall('p1', caps, 'mqtt.unsubscribe', { id: a.id }, toChild);
    assert.deepStrictEqual(fake.unsubs, []);
    m.dropPlugin('p1');
    assert.deepStrictEqual(fake.unsubs, ['shellies/+/relay/#'], 'letztes Abo weg → Broker-Abo weg');
    assert.ok(b.id);
    // Konten + Clients: Sitzungen aus den Verbindungsmeldungen, $SYS nur für vorher verbundene
    m.cfg.accounts = [{ user: 'shelly', hash: 'x', acl: [] }];
    fake.emit('message', '$SYS/broker/clients/connected', Buffer.from('3'), {});
    assert.strictEqual(m.status().untracked, 2, 'zwei Clients waren schon vor dem Abo verbunden (ohne das interne Konto)');
    fake.emit('message', '$SYS/broker/log/N', Buffer.from("1: New client connected from 192.168.1.20:5000 as shelly1 (p4, c1, k60, u'shelly')."), {});
    let st = m.status();
    assert.strictEqual(st.clients, 2, 'ohne das interne Konto; der neue Socket stand schon im Zähler');
    assert.strictEqual(st.accounts[0].connected, true);
    fake.emit('message', '$SYS/broker/log/N', Buffer.from('2: Client shelly1 [192.168.1.20:5000] disconnected.'), {});
    st = m.status();
    assert.strictEqual(st.accounts[0].connected, false);
    assert.ok(st.accounts[0].lastSeen);
    // ausgeschaltet → not_enabled, Datei enabled weg
    await m.apply({ enabled: false, tls: false, accounts: [], pluginTopics: {} });
    await assert.rejects(m.pluginCall('p1', caps, 'mqtt.publish', { topic: 'shellies/x', b64: '' }, toChild), (e) => e.code === 'not_enabled');
    assert.ok(!fs.existsSync(path.join(dir, 'enabled')));
  } finally {
    await m.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gc.mqtt.*: entzogene Fähigkeiten beenden laufende Abos (recheckSubs, auch bei apply)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-mqtt-'));
  const fake = new FakeClient();
  const m = new MqttManager({ dir, getLanAddrs: () => ['192.168.1.10'], clientFactory: () => fake });
  try {
    const pluginTopics = { p1: ['shellies/#', 'zigbee2mqtt/#'] };
    await m.apply({ enabled: true, tls: false, accounts: [], pluginTopics });
    await new Promise((r) => setImmediate(r));
    let caps = { mqtt: { topics: ['shellies/#', 'zigbee2mqtt/#'] } }; // inkl. bestätigtem optionalem Topic
    const getCaps = () => caps;
    const got = [];
    await m.pluginCall('p1', getCaps, 'mqtt.subscribe', { topic: 'zigbee2mqtt/#' }, (msg) => got.push(msg));
    await m.pluginCall('p1', getCaps, 'mqtt.subscribe', { topic: 'shellies/#' }, (msg) => got.push(msg));
    // nur die Fähigkeiten entzogen (pluginTopics noch gleich) → Abo weg, sobald neu geprüft wird
    caps = { mqtt: { topics: ['shellies/#'] } };
    m.recheckSubs();
    assert.deepStrictEqual(fake.unsubs, ['zigbee2mqtt/#']);
    fake.emit('message', 'zigbee2mqtt/lampe', Buffer.from('x'), { qos: 0, retain: false });
    assert.strictEqual(got.length, 0, 'keine Nachrichten mehr für das entzogene Topic');
    await assert.rejects(m.pluginCall('p1', getCaps, 'mqtt.publish', { topic: 'zigbee2mqtt/lampe/set', b64: '' }, () => {}), (e) => e.code === 'denied');
    // apply mit neuen pluginTopics prüft gegen die aktuellen Fähigkeiten
    caps = { mqtt: { topics: ['shellies/#', 'zigbee2mqtt/#'] } };
    await m.pluginCall('p1', getCaps, 'mqtt.subscribe', { topic: 'zigbee2mqtt/#' }, () => {});
    await m.apply({ enabled: true, tls: false, accounts: [], pluginTopics: { p1: ['shellies/#'] } });
    assert.deepStrictEqual(fake.unsubs, ['zigbee2mqtt/#', 'zigbee2mqtt/#']);
    fake.emit('message', 'shellies/s1', Buffer.from('on'), { qos: 0, retain: false });
    assert.strictEqual(got.length, 1, 'das Pflicht-Topic läuft weiter');
  } finally {
    await m.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MQTT-Client gegen einen Fake-Broker: CONNECT, SUBSCRIBE, PUBLISH QoS 1 in beide Richtungen', async () => {
  assert.deepStrictEqual([...encodeLength(321)], [0xc1, 0x02]);
  const seen = [];
  const srv = net.createServer((s) => {
    const p = new Parser();
    s.on('data', (d) => {
      for (const pk of p.push(d)) {
        seen.push(pk.type);
        if (pk.type === T.CONNECT) {
          const user = pk.body.toString('utf8');
          s.write(Buffer.from([0x20, 2, 0, user.includes('gc-edge') ? 0 : 5]));
        } else if (pk.type === T.SUBSCRIBE) {
          s.write(Buffer.from([0x90, 3, pk.body[0], pk.body[1], 1]));
          // eingehende Nachricht QoS 1, Paket-ID 7
          const topic = Buffer.from('a/b');
          s.write(Buffer.concat([Buffer.from([0x32, 2 + topic.length + 2 + 2, 0, topic.length]), topic, Buffer.from([0, 7]), Buffer.from('hi')]));
        } else if (pk.type === T.PUBLISH) {
          s.write(Buffer.from([0x40, 2, pk.body[pk.body.readUInt16BE(0) + 2], pk.body[pk.body.readUInt16BE(0) + 3]]));
        } else if (pk.type === T.PUBACK) {
          seen.push(`puback:${pk.body.readUInt16BE(0)}`);
        }
      }
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const bad = new MqttClient({ port, clientId: 'x', username: 'wrong', password: 'p' });
    await assert.rejects(bad.connect(), (e) => e.code === 'auth');
    const c = new MqttClient({ port, clientId: 'x', username: 'gc-edge', password: 'p' });
    await c.connect();
    const msg = new Promise((r) => c.once('message', (t, p, meta) => r([t, p.toString(), meta])));
    assert.strictEqual(await c.subscribe('a/#', 1), 1);
    assert.deepStrictEqual(await msg, ['a/b', 'hi', { qos: 1, retain: false }]);
    await c.publish('a/c', Buffer.from('x'), { qos: 1 });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(seen.includes('puback:7'), 'eingehendes QoS 1 bestätigt');
    c.end();
  } finally {
    srv.close();
  }
});

test('mDNS: _mqtt._tcp wird angekündigt und auf Fragen beantwortet; browse liefert Funde', () => {
  const { MdnsService } = require('../src/edge/mdnsService');
  const sent = [];
  let opts = null;
  const fake = Object.assign(new EventEmitter(), { respond: (r) => sent.push(['respond', r]), query: (q) => sent.push(['query', q]), destroy() {} });
  const s = new MdnsService({ factory: (o) => { opts = o; return fake; }, getInterface: () => '192.168.1.10' });
  s.announce({ instance: 'GateControl MQTT gw', service: '_mqtt._tcp', host: 'gw', port: 1883, addresses: ['192.168.1.10'] });
  assert.deepStrictEqual({ bind: opts.bind, interface: opts.interface }, { bind: '0.0.0.0', interface: '192.168.1.10' });
  assert.strictEqual(sent[0][0], 'respond');
  fake.emit('query', { questions: [{ name: '_mqtt._tcp.local', type: 'PTR' }] });
  fake.emit('query', { questions: [{ name: '_http._tcp.local', type: 'PTR' }] });
  assert.strictEqual(sent.filter((x) => x[0] === 'respond').length, 2);
  const srv = sent[1][1].additionals.find((r) => r.type === 'SRV');
  assert.deepStrictEqual(srv.data, { port: 1883, weight: 0, priority: 0, target: 'gw.local' });
  const found = [];
  s.browse('_shelly._tcp', (f) => found.push(f));
  fake.emit('response', { answers: [{ type: 'SRV', name: 'plug._shelly._tcp.local', data: { port: 80, target: 'plug.local' } }],
    additionals: [{ type: 'A', name: 'plug.local', data: '192.168.1.50' }, { type: 'TXT', name: 'plug._shelly._tcp.local', data: [Buffer.from('gen=2')] }] });
  fake.emit('response', { answers: [{ type: 'SRV', name: 'plug._shelly._tcp.local', data: { port: 80, target: 'plug.local' } }], additionals: [{ type: 'A', name: 'plug.local', data: '192.168.1.50' }] });
  assert.deepStrictEqual(found, [{ host: 'plug.local', ip: '192.168.1.50', port: 80, service: '_shelly._tcp', txt: ['gen=2'] }], 'einmal je Gerät');
  s.announce(null);
  s.close();
});

/** Manager mit Fake-Client und einem Konto, Statusmeldungen mitgezählt. */
async function sessionManager() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-mqtt-'));
  const fake = new FakeClient();
  let t = Date.parse('2026-01-01T10:00:00Z');
  const m = new MqttManager({ dir, getLanAddrs: () => ['192.168.1.10'], clientFactory: () => fake, now: () => t });
  await m.apply({ enabled: true, tls: false, accounts: [{ user: 'konto1', hash: 'x', acl: [] }], pluginTopics: {} });
  await new Promise((r) => setImmediate(r));
  const changes = [];
  m.onChange = () => changes.push(m.status());
  const log = (line) => fake.emit('message', '$SYS/broker/log/N', Buffer.from(`1700000000: ${line}`), {});
  const sys = (n) => fake.emit('message', '$SYS/broker/clients/connected', Buffer.from(String(n)), {});
  const tick = (ms) => { t += ms; };
  const done = async () => { await m.stop(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { m, fake, changes, log, sys, tick, done };
}

test('MQTT-Clients: Zähler, Liste und Kontostatus kommen zusammen und sofort (kein Zähler von vorher)', async () => {
  const { m, changes, log, sys, tick, done } = await sessionManager();
  try {
    sys(1); // nur das interne Konto
    assert.strictEqual(m.status().clients, 0);
    // Tasmota verbindet: die Statusmeldung trägt sofort 1 Client UND „verbunden“
    log("New client connected from 192.168.1.50:51000 as tasmota_ABC123 (p4, c1, k30, u'konto1').");
    let st = changes.at(-1);
    assert.strictEqual(st.clients, 1, 'Zähler in derselben Meldung wie der Kontostatus');
    assert.strictEqual(st.accounts[0].connected, true);
    assert.deepStrictEqual(st.clientList, [{ id: 'tasmota_ABC123', user: 'konto1', ip: '192.168.1.50', since: '2026-01-01T10:00:00.000Z', protocol: '3.1.1', tls: false }]);
    // der Zähler des Brokers folgt bis zu 10 s später – ändert nichts mehr
    const n = changes.length;
    sys(2);
    assert.strictEqual(changes.length, n, 'keine neue Meldung, nichts verändert');
    assert.strictEqual(m.status().clients, 1);
    // Trennen: sofort 0 Clients und „nicht verbunden“ – nicht umgekehrt
    tick(60000);
    log('Client tasmota_ABC123 [192.168.1.50:51000] disconnected.');
    st = changes.at(-1);
    assert.strictEqual(st.clients, 0);
    assert.strictEqual(st.accounts[0].connected, false);
    assert.strictEqual(st.accounts[0].lastSeen, '2026-01-01T10:01:00.000Z');
    assert.deepStrictEqual(st.clientList, []);
    sys(1);
    assert.strictEqual(m.status().clients, 0);
  } finally { await done(); }
});

test('MQTT-Clients: Neuverbinden mit gleicher Client-ID (Übernahme) und Passwortwechsel', async () => {
  const { m, changes, log, sys, tick, done } = await sessionManager();
  try {
    sys(1);
    log("New client connected from 192.168.1.50:51000 as tasmota_ABC123 (p4, c1, k30, u'konto1').");
    sys(2);
    // Übernahme: Mosquitto 2.1 meldet erst die alte Verbindung, dann die neue
    tick(5000);
    log('Client tasmota_ABC123 [192.168.1.50:51000] disconnected: session taken over.');
    log("New client connected from 192.168.1.50:51001 as tasmota_ABC123 (p4, c1, k30, u'konto1').");
    let st = changes.at(-1);
    assert.strictEqual(st.clients, 1);
    assert.strictEqual(st.accounts[0].connected, true);
    assert.strictEqual(st.clientList.length, 1);
    assert.strictEqual(st.clientList[0].since, '2026-01-01T10:00:05.000Z', 'neue Sitzung');
    // alte Verbindung meldet sich NACH der neuen ab → neue Sitzung bleibt
    log('Client tasmota_ABC123 [192.168.1.50:51000] disconnected: connection closed by client.');
    assert.strictEqual(m.status().clients, 1);
    assert.strictEqual(m.status().accounts[0].connected, true);
    // Übernahme ohne Trennmeldung (ältere Broker): weiterhin genau eine Sitzung
    log("New client connected from 192.168.1.50:51002 as tasmota_ABC123 (p4, c1, k30, u'konto1').");
    assert.strictEqual(m.status().clients, 1);
    // Passwort am Gerät geändert: Gerät trennt, neue Versuche werden abgelehnt
    tick(5000);
    log('Client tasmota_ABC123 [192.168.1.50:51002] disconnected.');
    sys(1);
    log('Client tasmota_ABC123 [192.168.1.50:51003] disconnected: bad username or password.');
    log('Client tasmota_ABC123 [192.168.1.50:51004] disconnected: not authorised.');
    st = m.status();
    assert.strictEqual(st.clients, 0, 'abgelehnte Versuche zählen nicht');
    assert.strictEqual(st.accounts[0].connected, false);
    // Passwort passt wieder (in GateControl neu gesetzt): verbunden und 1 Client – zusammen
    tick(5000);
    log("New client connected from 192.168.1.50:51005 as tasmota_ABC123 (p4, c1, k30, u'konto1').");
    st = changes.at(-1);
    assert.strictEqual(st.clients, 1);
    assert.strictEqual(st.accounts[0].connected, true);
    // ein abgelehnter Versuch mit derselben Client-ID trennt die bestehende Sitzung nicht
    log('Client tasmota_ABC123 [192.168.1.77:40000] disconnected: not authorised.');
    assert.strictEqual(m.status().clients, 1);
    assert.strictEqual(m.status().accounts[0].connected, true);
  } finally { await done(); }
});

test('MQTT-Clients: TLS, Protokoll, mehrere Clients eines Kontos, interne und fremde Konten, alte Meldungsformen', async () => {
  const { m, log, done } = await sessionManager();
  try {
    log("New client connected from 192.168.1.60:40000 as plug-1 (p5, c1, k60, u'konto1').");
    log('Client plug-1 negotiated TLSv1.3 cipher TLS_AES_256_GCM_SHA384');
    log("New client connected from 192.168.1.61:40001 as plug-2 (p3, c1, k60, u'konto1').");
    log("New client connected from 127.0.0.1:40002 as gc-edge-host-9 (p4, c1, k30, u'gc-edge').");
    log("New client connected from 127.0.0.1:40003 as zigbee2mqtt_1 (p4, c1, k60, u'gc-zigbee2mqtt').");
    let st = m.status();
    assert.strictEqual(st.clients, 3, 'internes Konto nie mitgezählt');
    assert.deepStrictEqual(st.clientList.map((c) => [c.id, c.protocol, c.tls]), [['plug-1', '5.0', true], ['plug-2', '3.1', false], ['zigbee2mqtt_1', '3.1.1', false]]);
    assert.ok(st.clientList.every((c) => !('password' in c)));
    // ein Konto mit zwei Clients bleibt verbunden, bis der letzte geht
    log('Client plug-1 [192.168.1.60:40000] disconnected: exceeded timeout.');
    assert.strictEqual(m.status().accounts[0].connected, true);
    // ältere Mosquitto-Meldung ohne Adresse
    log('Socket error on client plug-2, disconnecting.');
    st = m.status();
    assert.strictEqual(st.accounts[0].connected, false);
    assert.strictEqual(st.clients, 1);
  } finally { await done(); }
});

test('MQTT-Clients: vor dem Abo verbundene Clients (untracked), Verbindungsverlust leert die Sitzungen', async () => {
  const { m, fake, changes, log, sys, done } = await sessionManager();
  try {
    sys(3); // internes Konto + zwei unbekannte (Gateway-Dienst neu gestartet, Broker lief weiter)
    let st = changes.at(-1);
    assert.strictEqual(st.untracked, 2);
    assert.strictEqual(st.clients, 2);
    assert.deepStrictEqual(st.clientList, []);
    // einer davon verbindet neu → bekannt, Summe bleibt
    log("New client connected from 192.168.1.50:51000 as tasmota_ABC123 (p4, c1, k30, u'konto1').");
    st = changes.at(-1);
    assert.strictEqual(st.clients, 2);
    assert.strictEqual(st.untracked, 1);
    sys(3);
    assert.strictEqual(m.status().untracked, 1);
    // Verbindung zum Broker weg → nichts mehr behauptet
    fake.connected = false;
    fake.emit('close');
    st = m.status();
    assert.strictEqual(st.running, false);
    assert.strictEqual(st.clients, 0);
    assert.deepStrictEqual(st.clientList, []);
    assert.strictEqual(st.accounts[0].connected, false);
  } finally { await done(); }
});

test('MQTT-Clients: Liste begrenzt, Client-ID gekürzt', async () => {
  const { m, log, done } = await sessionManager();
  try {
    for (let i = 0; i < 200; i++) log(`New client connected from 192.168.1.${i % 250}:${10000 + i} as c${i}${'x'.repeat(i === 0 ? 100 : 0)} (p4, c1, k30, u'konto1').`);
    const st = m.status();
    assert.strictEqual(st.clients, 200);
    assert.strictEqual(st.clientList.length, 128);
    assert.strictEqual(st.clientList[0].id.length, 64);
    assert.ok(Buffer.byteLength(JSON.stringify(st), 'utf8') < 32 * 1024, 'passt in einen Frame');
  } finally { await done(); }
});
