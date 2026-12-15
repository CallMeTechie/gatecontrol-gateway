'use strict';

// Werkspasswort von Phoscon (Statusseite im Heimnetz, docs/setup-page.md „Dienste auf diesem Gateway“):
// deCONZ-Client prüft und räumt den Probeschlüssel weg, zigbee.js prüft nur in der Abfrage und
// speichert das Ergebnis zwischen.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createDeconzClient, DEFAULT_AUTH } = require('../src/radio/deconz');
const { Zigbee } = require('../src/radio/zigbee');

// eigener Schlüssel und Probeschlüssel zur Laufzeit erzeugt (kein festes schlüsselartiges Literal im Repo)
const KEY = crypto.randomBytes(6).toString('hex').toUpperCase();
const probeKey = (n) => `P${n}` + crypto.createHash('sha256').update(`${KEY}:${n}`).digest('hex').slice(0, 10).toUpperCase();

/** deCONZ zum Nachstellen: Passwort, entsperrt, Liste der Aufrufe. */
function fakeSend({ password = 'delight', unlocked = false } = {}) {
  const calls = [];
  let n = 0;
  const send = async ({ method, path: p, headers }) => {
    calls.push({ method, path: p, auth: headers && headers.Authorization });
    if (method === 'POST' && p === '/api') {
      const auth = headers && headers.Authorization;
      const good = auth === 'Basic ' + Buffer.from('delight:' + password).toString('base64');
      if (good || unlocked) { n += 1; return { status: 200, json: [{ success: { username: probeKey(n) } }] }; }
      return { status: 403, json: [{ error: { type: 101, address: '/', description: 'link button not pressed' } }] };
    }
    if (method === 'DELETE') return { status: 200, json: [{ success: p }] };
    return { status: 404, json: [] };
  };
  return { send, calls };
}

describe('deCONZ client: factory password of Phoscon', () => {
  it('factory password still valid → true, the probe key is deleted again', async () => {
    const f = fakeSend();
    const c = createDeconzClient({ send: f.send });
    assert.equal(await c.factoryPassword(KEY), true);
    const posts = f.calls.filter((x) => x.method === 'POST');
    assert.equal(posts[0].auth, DEFAULT_AUTH);
    assert.notEqual(posts[1].auth, DEFAULT_AUTH, 'second request with a wrong password');
    const del = f.calls.filter((x) => x.method === 'DELETE');
    assert.deepEqual(del.map((x) => x.path), [`/api/${KEY}/config/whitelist/${probeKey(1)}`]);
  });

  it('own password set → false, nothing created, nothing to delete', async () => {
    const f = fakeSend({ password: 'mein-eigenes' });
    const c = createDeconzClient({ send: f.send });
    assert.equal(await c.factoryPassword(KEY), false);
    assert.equal(f.calls.filter((x) => x.method === 'DELETE').length, 0);
    assert.equal(f.calls.length, 1);
  });

  it('deCONZ unlocked (accepts any password) → null, both probe keys deleted', async () => {
    const f = fakeSend({ password: 'mein-eigenes', unlocked: true });
    const c = createDeconzClient({ send: f.send });
    assert.equal(await c.factoryPassword(KEY), null);
    assert.equal(f.calls.filter((x) => x.method === 'DELETE').length, 2);
  });

  it('deCONZ not reachable → error (zigbee.js keeps the last result)', async () => {
    const c = createDeconzClient({ send: async () => { throw Object.assign(new Error('x'), { code: 'unreachable' }); } });
    await assert.rejects(c.factoryPassword(KEY), (e) => e.code === 'unreachable');
  });
});

describe('zigbee: Phoscon password state is cached, never checked per page view', () => {
  let ctl; let state; let clock;
  beforeEach(() => {
    ctl = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-ctl-'));
    state = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-st-'));
    clock = 1_800_000_000_000;
  });
  afterEach(() => { fs.rmSync(ctl, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true }); });

  function client(over = {}) {
    const st = { factory: true, checks: 0, refuse: false, ...over };
    return {
      st,
      probe: async () => ({}),
      createKey: async () => { if (st.refuse) throw Object.assign(new Error('no'), { code: 'key_needed' }); return KEY; },
      config: async () => ({ zigbeechannel: 25, fwversion: '0x26780700', devicename: 'RaspBee II', permitjoin: 0, rfconnected: true }),
      lights: async () => ({}),
      sensors: async () => ({}),
      unlock: async () => {},
      factoryPassword: async () => { st.checks += 1; if (st.fail) throw Object.assign(new Error('x'), { code: 'unreachable' }); return st.factory; },
    };
  }
  const make = (c) => new Zigbee({ client: c, stateDir: state, ctlDir: ctl, now: () => clock });

  it('checks on the first poll, then only every 5 minutes while the factory password holds', async () => {
    const c = client();
    const z = make(c);
    assert.equal(z.phosconFactoryPassword(), null, 'unknown before the first poll');
    await z.tick();
    assert.equal(z.phosconFactoryPassword(), true);
    assert.equal(c.st.checks, 1);
    // viele Seitenaufrufe = viele Lesezugriffe, keine Prüfung
    for (let i = 0; i < 20; i++) z.phosconFactoryPassword();
    clock += 60_000; await z.tick();
    assert.equal(c.st.checks, 1);
    // eigenes Passwort gesetzt: spätestens nach 5 Minuten verschwindet der Hinweis
    c.st.factory = false;
    clock += 4 * 60_000; await z.tick();
    assert.equal(c.st.checks, 2);
    assert.equal(z.phosconFactoryPassword(), false);
    // danach nur noch alle 6 Stunden
    clock += 60 * 60_000; await z.tick();
    assert.equal(c.st.checks, 2);
    clock += 6 * 60 * 60_000; await z.tick();
    assert.equal(c.st.checks, 3);
  });

  it('a failed check keeps the last answer', async () => {
    const c = client();
    const z = make(c);
    await z.tick();
    c.st.fail = true;
    clock += 5 * 60_000; await z.tick();
    assert.equal(c.st.checks, 2);
    assert.equal(z.phosconFactoryPassword(), true);
  });

  it('deCONZ refused the factory password for our own key → own password, no extra check', async () => {
    const c = client({ refuse: true });
    const z = make(c);
    await z.tick();
    assert.equal(z.phosconFactoryPassword(), false);
    assert.equal(c.st.checks, 0);
  });

  it('no check while we unlocked deCONZ ourselves (it would accept any password)', async () => {
    const c = client();
    const z = make(c);
    await z.tick();
    clock += 5 * 60_000 - 10_000;
    await z.unlock();
    clock += 10_000; // fällig, aber noch im Fenster des Entsperrens
    await z.tick();
    assert.equal(c.st.checks, 1);
    clock += 60_000; await z.tick();
    assert.equal(c.st.checks, 2);
  });

  it('deCONZ not reachable → unknown, no hint', async () => {
    const c = client();
    const z = make(c);
    await z.tick();
    c.probe = async () => { throw Object.assign(new Error('down'), { code: 'unreachable' }); };
    await z.tick();
    assert.equal(z.phosconFactoryPassword(), null);
  });

  it('an older client without factoryPassword: nothing checked, unknown', async () => {
    const c = client();
    delete c.factoryPassword;
    const z = make(c);
    await z.tick();
    assert.equal(z.phosconFactoryPassword(), null);
  });
});
