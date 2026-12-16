'use strict';

// Statusseite im Heimnetz, Abschnitt „Dienste auf diesem Gateway“ (docs/setup-page.md):
// src/setup/ui/setup.js läuft mit einem kleinen nachgebauten DOM (ohne Browser) und zeichnet
// den Zustand von /api/state. Geprüft wird, was auf der Seite steht und wohin die Links führen.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CODE = fs.readFileSync(path.join(__dirname, '..', 'src', 'setup', 'ui', 'setup.js'), 'utf8');

class El {
  constructor(tag) { this.tagName = String(tag).toUpperCase(); this.children = []; this.attrs = {}; this.text = ''; this.parentNode = null; }
  appendChild(c) { c.parentNode = this; this.children.push(c); return c; }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener() {}
  focus() {}
  get classList() { return { add() {}, remove() {} }; }
  set className(v) { this.attrs.class = v; }
  get className() { return this.attrs.class || ''; }
  set textContent(v) { this.children = []; this.text = String(v); }
  get textContent() { return this.text + this.children.map((c) => c.textContent).join(''); }
}
class Txt { constructor(s) { this.textContent = String(s); this.children = []; this.attrs = {}; } }

function all(node, pred, out = []) {
  if (node instanceof El && pred(node)) out.push(node);
  for (const c of node.children || []) all(c, pred, out);
  return out;
}

/** setup.js mit dem Zustand `state` zeichnen (Seite unter `href`). */
async function render(state, { href = 'http://192.168.0.20:8642/', lang = 'de' } = {}) {
  const app = new El('main');
  app.attrs.id = 'app';
  const document = {
    documentElement: {}, title: '', hidden: false, activeElement: null,
    createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t), createTextNode: (s) => new Txt(s),
    getElementById: (id) => (id === 'app' ? app : all(app, (n) => n.attrs.id === id)[0] || null),
    addEventListener() {},
  };
  const ctx = {
    document,
    window: { location: { href } },
    location: { href, reload() {} },
    navigator: { language: lang },
    localStorage: { getItem: () => lang, setItem() {} },
    fetch: async () => ({ ok: true, status: 200, json: async () => state }),
    setTimeout: () => 0, clearTimeout() {},
    URL,
  };
  vm.runInNewContext(CODE, ctx, { filename: 'setup.js' });
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  return app;
}

const BASE = {
  mode: 'connected', device: 'Raspberry Pi', platform: 'raspberry-pi', version: '1.62.0', lanIp: '192.168.0.20',
  name: 'Raspberry Pi', server: 'gate.example.de', lastContactS: 12, tunnelUp: true, tunnelSinceS: 360,
  openUrl: 'https://gate.example.de/gateways', vpnCert: null,
};
const ZB = { id: 'zigbee', stack: 'deconz', state: 'running', model: 'RaspBee II', channel: 25, devices: 0, phoscon: { factoryPassword: true } };
const SERVICES = [ZB, { id: 'ble', state: 'running', sensors: 3 }, { id: 'wlanguard', state: 'running', watched: 3 }, { id: 'dns', state: 'running' }];
const URL_SH = 'https://gate.example.de/gateways#gw/42/radio/smarthome';

const section = (app) => all(app, (n) => n.tagName === 'SECTION' && n.attrs.class === 'card svc')[0] || null;
const rows = (app) => all(app, (n) => n.attrs['data-service'] !== undefined);
const byAttr = (app, a) => all(app, (n) => n.attrs[a] !== undefined);

describe('setup page UI: services on this gateway', () => {
  it('renders the section with only the switched-on services, name and short state', async () => {
    const app = await render({ ...BASE, services: SERVICES, smarthomeUrl: URL_SH });
    const sec = section(app);
    assert.ok(sec, 'section present');
    assert.match(sec.textContent, /Dienste auf diesem Gateway · 4 eingeschaltet/);
    assert.deepEqual(rows(app).map((r) => r.attrs['data-service']), ['zigbee', 'ble', 'wlanguard', 'dns']);
    const text = rows(app).map((r) => r.textContent);
    assert.match(text[0], /Zigbee · Phoscon/);
    assert.match(text[0], /RaspBee II · deCONZ · Kanal 25 · 0 Geräte/);
    assert.match(text[0], /läuft/);
    assert.match(text[1], /Bluetooth.*3 Sensoren · hört nur zu/);
    assert.match(text[2], /WLAN-Wächter.*wacht über 3 Geräte/);
    assert.match(text[3], /DNS-Filter.*für dieses Heimnetz/);
    // der obere Teil bleibt
    assert.match(app.textContent, /Verbunden mit gate\.example\.de/);
    assert.ok(all(app, (n) => n.tagName === 'A' && n.attrs.href === 'https://gate.example.de/gateways').length === 1);
  });

  it('Phoscon link: same address as the page, port 8090, new tab', async () => {
    const app = await render({ ...BASE, services: SERVICES });
    const [a] = byAttr(app, 'data-phoscon');
    assert.equal(a.attrs.href, 'http://192.168.0.20:8090/');
    assert.equal(a.attrs.target, '_blank');
    assert.equal(a.attrs.rel, 'noopener noreferrer');
    assert.match(a.textContent, /Phoscon öffnen/);
    const named = await render({ ...BASE, services: SERVICES }, { href: 'http://gatecontrol.local/' });
    assert.equal(byAttr(named, 'data-phoscon')[0].attrs.href, 'http://gatecontrol.local:8090/');
  });

  it('Shared with Alexa: Phoscon link on port 80, hint that this page stays on port 8642 (DE/EN)', async () => {
    const zb = { ...ZB, phoscon: { factoryPassword: false, port: 80 }, alexa: true };
    const app = await render({ ...BASE, services: [zb] });
    assert.equal(byAttr(app, 'data-phoscon')[0].attrs.href, 'http://192.168.0.20/');
    const [note] = byAttr(app, 'data-alexa');
    assert.ok(note, 'hint shown');
    assert.equal(note.attrs.class, 'note help');
    assert.match(note.textContent, /Für Amazon Alexa freigegeben\./);
    assert.match(note.textContent, /Port 8642/);
    const en = await render({ ...BASE, services: [zb] }, { lang: 'en' });
    assert.match(byAttr(en, 'data-alexa')[0].textContent, /Shared with Amazon Alexa\..*port 8642/);
    // ohne Alexa: kein Hinweis, Port 8090
    const off = await render({ ...BASE, services: [{ ...ZB, phoscon: { factoryPassword: false, port: 8090 } }] });
    assert.equal(byAttr(off, 'data-alexa').length, 0);
    assert.equal(byAttr(off, 'data-phoscon')[0].attrs.href, 'http://192.168.0.20:8090/');
  });

  it('password hint on while the factory password holds, off otherwise', async () => {
    const on = await render({ ...BASE, services: SERVICES });
    const [warn] = byAttr(on, 'data-phoscon-warn');
    assert.ok(warn, 'hint shown');
    assert.equal(warn.attrs.class, 'note warn');
    assert.match(warn.textContent, /Phoscon hat noch kein eigenes Passwort\./);
    assert.match(warn.textContent, /lege beim ersten Mal ein Passwort an/);
    for (const factoryPassword of [false, null]) {
      const off = await render({ ...BASE, services: [{ ...ZB, phoscon: { factoryPassword } }] });
      assert.equal(byAttr(off, 'data-phoscon-warn').length, 0, String(factoryPassword));
      assert.equal(byAttr(off, 'data-phoscon').length, 1, 'link stays');
    }
  });

  it('link and hint only with deCONZ: zigbee2mqtt stands there without a link', async () => {
    const app = await render({ ...BASE, services: [{ id: 'zigbee', stack: 'zigbee2mqtt', state: 'running', model: 'Sonoff ZBDongle-E', channel: 15, devices: 7, phoscon: { factoryPassword: true } }], smarthomeUrl: URL_SH });
    assert.match(rows(app)[0].textContent, /^Zigbee.*zigbee2mqtt · Kanal 15 · 7 Geräte/);
    assert.doesNotMatch(app.textContent, /Phoscon/);
    assert.equal(byAttr(app, 'data-phoscon').length, 0);
    assert.equal(byAttr(app, 'data-phoscon-warn').length, 0);
    assert.equal(byAttr(app, 'data-smarthome').length, 0);
  });

  it('no link while deCONZ is not running', async () => {
    const app = await render({ ...BASE, services: [{ ...ZB, state: 'starting', phoscon: { factoryPassword: null } }], smarthomeUrl: URL_SH });
    assert.match(rows(app)[0].textContent, /startet/);
    assert.equal(byAttr(app, 'data-phoscon').length, 0);
    assert.equal(byAttr(app, 'data-smarthome').length, 0);
  });

  it('„Im Smart Home einbinden“ only leads into GateControl – and only when the gateway offers it', async () => {
    const without = await render({ ...BASE, services: SERVICES, smarthomeUrl: null });
    assert.equal(byAttr(without, 'data-smarthome').length, 0);
    const app = await render({ ...BASE, services: SERVICES, smarthomeUrl: URL_SH });
    const [a] = byAttr(app, 'data-smarthome');
    assert.equal(a.tagName, 'A', 'a link, not a button that does something here');
    assert.equal(a.attrs.href, URL_SH);
    assert.equal(a.attrs.target, '_blank');
    assert.match(a.textContent, /Im Smart Home einbinden/);
    // nur https-Ziele
    const bad = await render({ ...BASE, services: SERVICES, smarthomeUrl: 'javascript:alert(1)' });
    assert.equal(byAttr(bad, 'data-smarthome').length, 0);
  });

  it('from the VPN: no Phoscon link (LAN address), a hint instead', async () => {
    const app = await render({ ...BASE, services: SERVICES, smarthomeUrl: URL_SH, via: 'vpn', readOnly: true }, { href: 'https://gw-keller.geraete.example.de:8643/' });
    assert.equal(byAttr(app, 'data-phoscon').length, 0);
    assert.match(section(app).textContent, /Port 8090/);
    assert.equal(byAttr(app, 'data-smarthome').length, 1);
  });

  it('no section without services; unknown services and states are not shown as such', async () => {
    const none = await render({ ...BASE, services: [] });
    assert.equal(section(none), null);
    const old = await render({ ...BASE }); // älteres Gateway-Backend ohne services
    assert.equal(section(old), null);
    const odd = await render({ ...BASE, services: [{ id: 'evil<script>', state: 'running' }, { id: 'dns', state: '<b>x</b>' }] });
    assert.deepEqual(rows(odd).map((r) => r.attrs['data-service']), ['dns']);
    assert.match(rows(odd)[0].textContent, /eingeschaltet/);
    assert.doesNotMatch(odd.textContent, /<b>|evil/);
  });

  it('English', async () => {
    const app = await render({ ...BASE, services: SERVICES, smarthomeUrl: URL_SH }, { lang: 'en' });
    const sec = section(app);
    assert.match(sec.textContent, /Services on this gateway · 4 switched on/);
    assert.match(sec.textContent, /Phoscon has no password of its own yet\./);
    assert.match(sec.textContent, /Open Phoscon/);
    assert.match(sec.textContent, /Add to Smart Home/);
    assert.match(sec.textContent, /channel 25 · 0 devices/);
  });

  it('a problem shows only „gestört“ with a pointer to GateControl, no details', async () => {
    const app = await render({ ...BASE, services: [{ id: 'cameras', state: 'problem' }] });
    assert.match(rows(app)[0].textContent, /Kameras.*Einzelheiten in GateControl.*gestört/);
  });
});
