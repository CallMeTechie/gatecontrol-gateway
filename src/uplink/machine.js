'use strict';

// Notleitung: der Zustandsautomat – rein, ohne Netz und ohne Uhr (für Tests). Der Manager
// (uplink.js) ruft step() alle 10 s mit dem Ergebnis der Prüfungen auf und setzt um, was
// zurückkommt (docs/uplink-failover.md „Zustandsautomat“).
//
//   standby   Festnetz in Gebrauch. Server über den Festnetz-Weg 3 × in Folge (≈ 30 s) nicht
//             erreichbar → Gegenprobe über die Ersatzleitung: erreichbar → failover; auch dort
//             weg → es liegt am Server, kein Umschalten (Ereignis both_down, einmal je Ausfall).
//   failover  Weg zum Server (Tunnel, Heartbeat, Alarme) über den Ersatzrouter. Zurück erst, wenn
//             der Festnetz-Weg 3 Min. ohne Unterbrechung geht (Hysterese). Höchstens 4 Wechsel je
//             Stunde: wäre das Zurückschalten der 5., bleibt das Gateway auf der Ersatzleitung und
//             meldet einmal „Leitung instabil“ (unstable); es schaltet zurück, sobald wieder
//             Wechsel frei sind.
//             Die Ersatzleitung wird im Notbetrieb bei jedem Schritt mitgeprüft: 3 × in Folge weg →
//             backup_down, wieder da → backup_up.

const FAIL_COUNT = 3;
const STABLE_MS = 3 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MAX_SWITCHES_PER_HOUR = 4;
const BACKUP_FAIL_COUNT = 3;

class UplinkMachine {
  constructor({ now = 0, restore = null } = {}) {
    this.state = 'standby';
    this.since = now;
    this.fails = 0;
    this.firstFailAt = null;
    this.bothDown = false;
    this.lostAt = null;
    this.cause = null;
    this.primaryOkSince = null;
    this.unstable = false;
    this.switches = [];
    this.backupFails = 0;
    this.backupDown = false;
    if (restore && typeof restore === 'object') this._restore(restore, now);
  }

  _restore(r, now) {
    if (Array.isArray(r.switches)) this.switches = r.switches.filter((t) => Number.isFinite(t) && now - t < HOUR_MS).slice(-16);
    // Neustart im Notbetrieb: dort weitermachen – das Zurückschalten meldet dann `restored` wie immer
    if (r.state === 'failover' && Number.isFinite(r.since)) {
      this.state = 'failover';
      this.since = r.since;
      this.lostAt = Number.isFinite(r.lostAt) ? r.lostAt : r.since;
      this.cause = typeof r.cause === 'string' ? r.cause : 'unknown';
      this.unstable = r.unstable === true;
    }
  }

  snapshot() {
    return { state: this.state, since: this.since, lostAt: this.lostAt, cause: this.cause, unstable: this.unstable, switches: this.switches.slice() };
  }

  /** Wechsel der letzten Stunde (inklusive `now`). */
  switchesInHour(now) {
    this.switches = this.switches.filter((t) => now - t < HOUR_MS);
    return this.switches.length;
  }

  /** Braucht der nächste Schritt die Gegenprobe über die Ersatzleitung? (standby: ab dem 3. Fehlschlag) */
  needsBackupProbe(primaryOk) {
    if (this.state === 'failover') return true;
    return !primaryOk && this.fails + 1 >= FAIL_COUNT;
  }

  /**
   * Ein Schritt. primaryOk: Server über den Festnetz-Weg erreichbar; backupOk: über die
   * Ersatzleitung (null = nicht geprüft); cause: 'router' | 'isp' | 'unknown' (nur beim Umschalten).
   * → { switchTo: 'backup' | 'lan' | null, events: [{ kind, … }] }
   */
  step({ now, primaryOk, backupOk = null, cause = null }) {
    const events = [];
    let switchTo = null;
    if (this.state === 'standby') {
      if (primaryOk) {
        this.fails = 0;
        this.firstFailAt = null;
        this.bothDown = false;
        return { switchTo, events };
      }
      this.fails += 1;
      if (this.firstFailAt === null) this.firstFailAt = now;
      if (this.fails < FAIL_COUNT) return { switchTo, events };
      if (backupOk === true) {
        this.state = 'failover';
        this.since = now;
        this.lostAt = this.firstFailAt;
        this.cause = cause || 'unknown';
        this.primaryOkSince = null;
        this.backupFails = 0;
        this.backupDown = false;
        this.switchesInHour(now);
        this.switches.push(now);
        switchTo = 'backup';
        events.push({ kind: 'failover', cause: this.cause, lostAt: this.lostAt, at: now });
      } else if (backupOk === false && !this.bothDown) {
        this.bothDown = true;
        events.push({ kind: 'both_down', lostAt: this.firstFailAt, at: now });
      }
      return { switchTo, events };
    }

    // failover
    if (backupOk === false) {
      this.backupFails += 1;
      if (this.backupFails >= BACKUP_FAIL_COUNT && !this.backupDown) {
        this.backupDown = true;
        events.push({ kind: 'backup_down', reason: 'lost', at: now });
      }
    } else if (backupOk === true) {
      if (this.backupDown) events.push({ kind: 'backup_up', at: now });
      this.backupFails = 0;
      this.backupDown = false;
    }
    if (!primaryOk) {
      this.primaryOkSince = null;
      return { switchTo, events };
    }
    if (this.primaryOkSince === null) this.primaryOkSince = now;
    if (now - this.primaryOkSince < STABLE_MS) return { switchTo, events };
    if (this.switchesInHour(now) >= MAX_SWITCHES_PER_HOUR) {
      if (!this.unstable) {
        this.unstable = true;
        events.push({ kind: 'unstable', switches: this.switches.length, at: now });
      }
      return { switchTo, events };
    }
    const started = this.since;
    this.switches.push(now);
    events.push({ kind: 'restored', since: started, lostAt: this.lostAt, stableSince: this.primaryOkSince, durationMs: now - started, unstable: this.unstable, at: now });
    this.state = 'standby';
    this.since = now;
    this.fails = 0;
    this.firstFailAt = null;
    this.bothDown = false;
    this.lostAt = null;
    this.cause = null;
    this.primaryOkSince = null;
    this.unstable = false;
    this.backupFails = 0;
    this.backupDown = false;
    switchTo = 'lan';
    return { switchTo, events };
  }
}

module.exports = { UplinkMachine, FAIL_COUNT, STABLE_MS, HOUR_MS, MAX_SWITCHES_PER_HOUR, BACKUP_FAIL_COUNT };
