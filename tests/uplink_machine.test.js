'use strict';
// Notleitung (docs/uplink-failover.md): Zustandsautomat – Umschalten nach 3 Fehlschlägen mit
// Gegenprobe, kein Umschalten bei Server-Ausfall, Hysterese 3 Min., höchstens 4 Wechsel je Stunde
// („Leitung instabil“), Ersatzleitung im Notbetrieb, Neustart im Notbetrieb.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { UplinkMachine, FAIL_COUNT, STABLE_MS, HOUR_MS, MAX_SWITCHES_PER_HOUR } = require('../src/uplink/machine');

const S = 10_000;

function run() {
  let t = 1_800_000_000_000;
  const m = new UplinkMachine({ now: t });
  const step = (primaryOk, backupOk = null, cause = null) => { t += S; return m.step({ now: t, primaryOk, backupOk, cause }); };
  return { m, step, now: () => t, advance: (ms) => { t += ms; } };
}

/** Bis zum Umschalten: 3 Fehlschläge, der dritte mit erfolgreicher Gegenprobe. */
function goDown(x, cause = 'isp') {
  x.step(false);
  x.step(false);
  return x.step(false, true, cause);
}

/** 3 Min. Festnetz stabil im Notbetrieb → Ergebnis des letzten Schritts. */
function stable(x) {
  let r = null;
  for (let i = 0; i <= STABLE_MS / S; i++) r = x.step(true, true);
  return r;
}

describe('uplink machine: Umschalten', () => {
  it('bleibt im Normalbetrieb, solange der Festnetz-Weg geht', () => {
    const x = run();
    for (let i = 0; i < 10; i++) assert.deepEqual(x.step(true), { switchTo: null, events: [] });
    assert.equal(x.m.state, 'standby');
  });

  it('schaltet erst beim dritten Fehlschlag (≈ 30 s) und nur mit erfolgreicher Gegenprobe um', () => {
    const x = run();
    assert.equal(FAIL_COUNT, 3);
    assert.equal(x.m.needsBackupProbe(false), false);
    assert.equal(x.step(false).switchTo, null);
    assert.equal(x.m.needsBackupProbe(false), false);
    assert.equal(x.step(false).switchTo, null);
    assert.equal(x.m.needsBackupProbe(false), true);
    const r = x.step(false, true, 'router');
    assert.equal(r.switchTo, 'backup');
    assert.equal(r.events.length, 1);
    assert.equal(r.events[0].kind, 'failover');
    assert.equal(r.events[0].cause, 'router');
    // Beginn = erster Fehlschlag, nicht der Zeitpunkt des Umschaltens
    assert.equal(r.events[0].lostAt, x.now() - 2 * S);
    assert.equal(x.m.state, 'failover');
  });

  it('ein einzelner Aussetzer setzt den Zähler zurück', () => {
    const x = run();
    x.step(false); x.step(false); x.step(true);
    assert.equal(x.step(false).switchTo, null);
    assert.equal(x.step(false).switchTo, null);
    assert.equal(x.step(false, true).switchTo, 'backup');
  });

  it('Server auf beiden Wegen weg: kein Umschalten, einmal both_down', () => {
    const x = run();
    x.step(false); x.step(false);
    const r = x.step(false, false);
    assert.equal(r.switchTo, null);
    assert.deepEqual(r.events.map((e) => e.kind), ['both_down']);
    assert.deepEqual(x.step(false, false).events, []);
    assert.equal(x.m.state, 'standby');
    // jetzt geht die Ersatzleitung wieder: umschalten
    assert.equal(x.step(false, true, 'isp').switchTo, 'backup');
  });
});

describe('uplink machine: Hysterese und Zurückschalten', () => {
  it('schaltet erst nach 3 Min. stabilem Festnetz zurück', () => {
    const x = run();
    goDown(x);
    for (let i = 0; i < STABLE_MS / S; i++) assert.equal(x.step(true, true).switchTo, null);
    const r = x.step(true, true);
    assert.equal(r.switchTo, 'lan');
    assert.equal(r.events[0].kind, 'restored');
    assert.equal(r.events[0].stableSince, x.now() - STABLE_MS);
    assert.ok(r.events[0].durationMs > STABLE_MS);
    assert.equal(x.m.state, 'standby');
  });

  it('ein Aussetzer während der 3 Min. startet die Wartezeit neu', () => {
    const x = run();
    goDown(x);
    for (let i = 0; i < 10; i++) x.step(true, true);
    x.step(false, true);
    for (let i = 0; i < STABLE_MS / S; i++) assert.equal(x.step(true, true).switchTo, null);
    assert.equal(x.step(true, true).switchTo, 'lan');
  });

  it('höchstens 4 Wechsel je Stunde, dann „Leitung instabil“ und auf der Ersatzleitung bleiben', () => {
    const x = run();
    assert.equal(MAX_SWITCHES_PER_HOUR, 4);
    goDown(x); assert.equal(stable(x).switchTo, 'lan');      // 2 Wechsel
    goDown(x); assert.equal(stable(x).switchTo, 'lan');      // 4 Wechsel
    goDown(x);                                               // 5. Wechsel: zur Ersatzleitung geht immer
    const r = stable(x);
    assert.equal(r.switchTo, null);
    const all = [];
    for (let i = 0; i < 5; i++) all.push(...x.step(true, true).events);
    assert.equal(x.m.unstable, true);
    assert.equal(x.m.state, 'failover');
    // genau eine Meldung
    const before = r.events.filter((e) => e.kind === 'unstable').length + all.filter((e) => e.kind === 'unstable').length;
    assert.equal(before, 1);
    // nach Ablauf der Stunde sind wieder Wechsel frei
    x.advance(HOUR_MS);
    const back = x.step(true, true);
    assert.equal(back.switchTo, 'lan');
    assert.equal(back.events[0].unstable, true);
    assert.equal(x.m.unstable, false);
  });
});

describe('uplink machine: Ersatzleitung im Notbetrieb', () => {
  it('3 × weg → backup_down, wieder da → backup_up', () => {
    const x = run();
    goDown(x);
    assert.deepEqual(x.step(false, false).events, []);
    assert.deepEqual(x.step(false, false).events, []);
    assert.deepEqual(x.step(false, false).events.map((e) => e.kind), ['backup_down']);
    assert.deepEqual(x.step(false, false).events, []);
    assert.deepEqual(x.step(false, true).events.map((e) => e.kind), ['backup_up']);
  });

  it('übernimmt nach einem Neustart den Notbetrieb aus dem gespeicherten Zustand', () => {
    const x = run();
    goDown(x, 'router');
    const snap = JSON.parse(JSON.stringify(x.m.snapshot()));
    const m2 = new UplinkMachine({ now: x.now() + S, restore: snap });
    assert.equal(m2.state, 'failover');
    assert.equal(m2.cause, 'router');
    assert.equal(m2.switches.length, 1);
    let t = x.now() + S;
    let r;
    for (let i = 0; i <= STABLE_MS / S; i++) { t += S; r = m2.step({ now: t, primaryOk: true, backupOk: true }); }
    assert.equal(r.switchTo, 'lan');
    assert.equal(r.events[0].kind, 'restored');
  });
});
