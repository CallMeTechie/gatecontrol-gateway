# DHCP-Rolle: Adressvergabe im Heimnetz (Schritt 3 „DHCP einfach“, Schritt 4 „Ausfallschutz“)

Ein Gateway kann die Adressvergabe (DHCP) im Heimnetz vom Heimrouter
übernehmen – mit **ISC Kea DHCPv4**, ohne Hochverfügbarkeit: genau **ein**
Gateway je Heimnetz. Standardmäßig aus. Eingeschaltet wird es nur über den
Assistenten im Portal (Reiter „Notleitung & DHCP“, Karte „DHCP“).

* Vertrag Server ↔ Gateway, Portal, Admin-API: Server-Repo
  `docs/feature-home-dhcp.md`
* Anleitung für Nutzer: Handbuch Kapitel 9 „Adressvergabe (DHCP) durch
  GateControl“ (`docs/handbuch/09-adressvergabe-dhcp.md`, englisch
  `docs/guide/09-address-assignment-dhcp.md`)
* Prüfung von Hand: Server-Repo `docs/testprotokoll-notleitung.md`, Teil
  „DHCP“

Seit Schritt 4 optional mit **Ausfallschutz**: zwei Gateways teilen sich die
Adressvergabe (Kea-HA hot-standby), ein drittes hält als backup eine
Lease-Kopie – siehe [unten](#ausfallschutz-mit-zwei-oder-mehr-gateways-schritt-4).
Noch **nicht** dabei: schwebende Router-Adresse / Haus-Failover,
Lastverteilung, automatisches Einspringen des backup. Ohne Ausfallschutz gilt:
Fällt das DHCP-Gateway länger als die Lease-Zeit aus, verlieren Geräte ihre
Adresse.

## Aufbau

```
Gateway-Container (src/dhcp/manager.js)          Dienst dhcp (src/dhcp/main.js, supervisor.js)
  features.dhcp aus dem Config-Pull                 liest want.json alle 5 s
  → prüfen (config.js), feste Adresse?              → Kea-Konfiguration prüfen (kea-dhcp4 -t)
  → kea-dhcp4.json + want.json  ──── /gc-dhcp ───→  → Wächter (guard.js) → Kea starten/stoppen
  ← state.json, leases.json     ←── Volume ──────   ← Zustand, Ereignisse, Leases
  → POST /api/v1/gateway/dhcp (Ereignisse, Leases)
  → telemetry.dhcp im Heartbeat
```

**Eigener Dienst `dhcp`** (gleiches Image, `node src/dhcp/main.js`):

| Option | Wert | Warum |
|---|---|---|
| `network_mode` | `host` | DHCP-Broadcasts im Heimnetz |
| `cap_add` | `NET_RAW`, `NET_BIND_SERVICE` | Kea antwortet Geräten ohne Adresse über einen Raw-Socket; Ports 67 (Kea) und 68 (Wächter) |
| `cap_drop` | `ALL` | sonst nichts – **kein** `NET_ADMIN` |
| `read_only`, `no-new-privileges` | ja | |
| `tmpfs` | `/tmp`, `/run/kea` | PID-Datei von Kea |
| Volume | `dhcp-data` → `/gc-dhcp` | bleibt erhalten (Leases, letzter Wunsch) |

Im Beispiel (`docker-compose.example.yml`) steht er im Profil `dhcp`
(`docker compose --profile dhcp up -d`). Im Pi-Image steht er ohne Profil;
angelegt wird er, sobald das Gateway `gateway-state/dhcp-start` schreibt
(`gatecontrol-dhcp.path` → `gatecontrol-dhcp`). Der Gateway-Container bekommt
nur das Volume `dhcp-data` dazu – **keine neuen Rechte**.

Warum ein eigener Container: Updates und Neustarts des Gateway-Containers
unterbrechen die Adressvergabe nicht. Deshalb wird der Dienst `dhcp` beim
**automatischen Update nicht neu erstellt** (`deploy/update.sh` bleibt
unverändert); neu erstellen von Hand: `docker compose up -d dhcp` (kurze
Pause der Adressvergabe, Leases bleiben). Nach einem Stromausfall startet er
mit dem letzten Wunsch aus dem Volume – auch ohne Gateway und Server.

Proxmox-LXC (nativ, ohne Docker): in diesem Schritt **ohne** Dienst `dhcp`;
das Gateway meldet `service: 'missing'`, das Portal bietet die Rolle nicht an.

## `features.dhcp` (Config-Pull)

Nur für das Gateway mit der Rolle, nur solange sie vorbereitet oder an ist.

```js
features.dhcp = {
  mode: 'prepare' | 'on',          // fehlt: aus
  gen: 12,                         // Stand der Einstellungen
  subnet: '198.51.100.0/24',       // muss das Heimnetz dieses Gateways sein
  router: '198.51.100.1',          // Option 3 = Heimrouter (muss das Default-Gateway sein)
  self: '198.51.100.20',           // eigene LAN-Adresse (muss gleich geblieben sein)
  range: { start: '198.51.100.100', end: '198.51.100.199' },
  excludes: [{ start: '198.51.100.150', end: '198.51.100.159' }],   // ≤ 16
  leaseKnownS: 259200,             // reservierte Geräte: 3 Tage
  leaseNewS: 43200,                // alle anderen: 12 h
  dns: { mode: 'self' | 'router' | 'list', servers: [] },          // Option 6
  reservations: [{ mac, ip, name }],                               // ≤ 512
}
```

`src/dhcp/config.js` prüft alles (Netz /16 … /29, Adressen im Netz, keine
Netz-/Broadcast-Adresse, Bereich aufsteigend). Eigene Adresse, Router und
DNS-Server liegen **nie** im Pool, Ausnahmen werden herausgeschnitten
(höchstens 32 Teilbereiche). Reservierungen: eine je MAC und je Adresse,
keine Multicast-MAC, nicht die eigene oder die Router-Adresse; Namen werden zu
Hostnamen (`a-z0-9-`, eindeutig).

Probleme (`telemetry.dhcp.problem`): `bad_subnet`, `bad_router`, `bad_self`,
`bad_range`, `bad_dns`, `no_lan`, `net_changed`, `router_changed`,
`no_static`, `no_volume`.

## Feste Adresse (Pflicht)

Ein Gateway, das DHCP-Server ist, darf seine **eigene** Adresse nicht per DHCP
beziehen: Nach einem Neustart fragte es den Heimrouter (dessen DHCP dann aus
ist) oder sich selbst. `src/platform/address.js` liest nur:

1. `ip -4 -o addr show dev <if>`: Flag `dynamic` oder endliche `valid_lft` →
   **DHCP** (NetworkManager, systemd-networkd, dhcpcd setzen das).
2. `/proc/net/udp(6)`: Port 68 dauerhaft belegt (zweimal im Abstand von 5 s,
   damit der kurze Wächter nicht zählt) → **ein DHCP-Client läuft**
   (`dhcp_client`, z. B. Synology DSM mit „Automatisch“).
3. Nur nativ: `/etc/network/interfaces(.d)`, systemd-networkd,
   NetworkManager-Keyfiles, `dhcpcd.conf`.

Ergebnis als Selbsttest-Baustein `platformCheck.address = { ok, reason:
'dhcp'|'dhcp_client'|'no_lan'|null, mode, evidence }` (nie eine Adresse).
Der Gateway-Container schaltet die Rolle **nur** mit `ok: true` ein (sonst
`problem: 'no_static'`, Ereignis `refused`). Läuft Kea schon und die Adresse
wird später dynamisch, läuft Kea weiter (Abschalten wäre schlimmer) – es kommt
das Ereignis `no_static`. Der Wächter braucht Port 68 ohnehin frei: mit einem
DHCP-Client auf dem Rechner startet Kea nie (`guard_unavailable`).

## Kea-Konfiguration (`buildKea`)

* `interfaces-config`: genau `<if>/<eigene Adresse>`, `dhcp-socket-type: raw`
* `lease-database`: memfile `/gc-dhcp/leases/kea-leases4.csv`, LFC stündlich;
  der Dienst setzt `KEA_DHCP_DATA_DIR` (Kea ≥ 2.6.3 lässt Lease-Dateien nur
  dort zu), `KEA_PIDFILE_DIR=/run/kea`, `KEA_LOCKFILE_DIR=none`
* kein Multi-Threading, `match-client-id: false` (Geräte an der MAC erkennen,
  wie die Reservierungen), `authoritative: false`
* Lease-Zeit: Standard `leaseNewS`, Klasse `gc_known` (`member('KNOWN')` =
  reserviert) `leaseKnownS`; T1/T2 rechnet Kea (50 % / 87,5 %)
* Option 3 = Heimrouter, Option 6 = DNS-Filter dieses Gateways (`self`),
  Heimrouter (`router`) oder Liste – nie gemischt
* Logger `output_options` (verstehen Kea 2.4 bis 3.0), Ausgabe ins Protokoll
  des Containers

## Dienst `dhcp`: Zustände

| Zustand | Bedeutung |
|---|---|
| `idle` | kein Wunsch / aus |
| `invalid` | `kea-dhcp4 -t` lehnt die Konfiguration ab (`detail`: Kea-Kennungen) |
| `no_lan` | die Schnittstelle hat die eigene Adresse nicht (mehr) |
| `guard_unavailable` | Wächter nicht möglich (`client_port_busy`, `no_bind_permission`) – Kea startet nicht |
| `prepared` | vorbereitet: Konfiguration geprüft, Wächter alle 20 s (`foreign_seen` = Heimrouter antwortet noch – die Gegenprobe) |
| `waiting_foreign` | an, aber ein anderer DHCP-Server antwortet; noch nie gelaufen (Umstellung) – kein Alarm |
| `blocked_foreign` | an, lief schon einmal, beim (Neu-)Start antwortet ein fremder Server – **Alarm** |
| `starting` → `running` | Kea läuft (nach 3 s ohne Absturz: Ereignis `started`) |
| `failed` | Kea beendet sich; Neustart nach 5 s, 30 s, 2 Min., 10 Min. – jedes Mal erst nach dem Wächter |
| `stopping` | Kea wird beendet |

## Schutz vor einem fremden DHCP-Server (`guard.js`)

Vor **jedem** Start von Kea und im Betrieb alle 30 Min.
(`GC_DHCP_WATCH_MIN`): Port 68 frei? UDP `0.0.0.0:68` binden, ein
**DHCPDISCOVER mit Broadcast-Bit**, ein DHCPINFORM an die Broadcast-Adresse
des Netzes, nach 1,5 s noch ein DISCOVER, 4 s auf Antworten warten.
Antworten des eigenen Kea (Server-Kennung = eigene Adresse) zählen nicht. Es
folgt **nie ein REQUEST** – es entsteht keine Lease.

* Antwortet beim Start ein anderer Server, startet Kea **nicht**
  (`waiting_foreign` bzw. `blocked_foreign`), Prüfung alle 20 s.
* Im Betrieb: Ereignis `foreign` (Alarm), Kea läuft weiter; ist er weg,
  `foreign_clear`.

## Ablauf der Umstellung (Gateway-Sicht)

1. Server: `mode: 'prepare'` → Gateway prüft die feste Adresse, schreibt
   Konfiguration und Wunsch; Dienst: `prepared`, sieht den DHCP des
   Heimrouters (sonst warnt das Portal: der Schutz sieht ihn nicht).
2. Nutzer schaltet DHCP im Heimrouter aus und bestätigt im Assistenten.
3. Server: `mode: 'on'` → Dienst: `waiting_foreign`, bis der Heimrouter
   schweigt, dann `running`.
4. Rückfall: `features.dhcp` fehlt → `want.json` `mode: 'off'` → Kea
   `SIGTERM` (höchstens 5 s, dann `SIGKILL`), Ereignis `stopped`. Die
   Lease-Datei bleibt.

Neuer Stand im Betrieb (andere Lease-Zeit, Reservierung, DNS): erst
`kea-dhcp4 -t`, dann `SIGHUP` – Kea lädt neu, ohne Leases zu verlieren
(Ereignis `reconfigured`).

## Telemetrie und Berichte

```js
telemetry.capabilities += 'dhcp'
telemetry.dhcp = {
  service: 'ready' | 'stale' | 'missing' | 'no_volume',
  mode, gen, applied, problem,
  state, reason, detail, serviceGen, since, startedAt, startedOnce,
  foreign: { seen, alarm, count, at, checkedAt, servers: [{ ip, router }] },
  kea: { version, running },
  leases: { active, sinceStart, at },
  address: { ok, mode, reason, evidence, at },
}
telemetry.platformCheck.address = { ok, reason, mode, evidence, hints }
telemetry.platformCheck.dhcp.hints += 'own_kea'   // Port 67 hält der eigene Kea
```

`POST /api/v1/gateway/dhcp { events: [...≤ 50], leases?: { at, startedAt, list: [{ ip, mac, hostname, expires, cltt }] } }`
– Ereignisse `started`, `stopped`, `reconfigured`, `failed`, `invalid`,
`foreign`, `foreign_clear`, `no_static`, `refused`; jede `id` einmal, gepuffert
in `/state/dhcp.json`. Leases höchstens jede Minute (bei Änderung), sonst alle
15 Min.

## Tests

* `tests/dhcp_config.test.js`: Prüfung von `features.dhcp`, Pools, Kea-JSON,
  Lease-Datei, DHCPDISCOVER.
* `tests/dhcp_role.test.js`: feste Adresse, Wächter, Zustände des Dienstes
  (Warten, Start, Absturz, Blockade, Neuladen, Stopp), Gateway-Seite (nur mit
  fester Adresse, Rückfall, Berichte, Telemetrie).
* `tests/live/dhcp-live.js` (CI-Job `dhcp`): echter Kea (mit `setpriv` nur
  `NET_RAW` + `NET_BIND_SERVICE`), echter DHCP-Client (`udhcpc`) und ein
  „Heimrouter“ mit DHCP in eigenen Netz-Namensräumen – Vorbereiten sieht den
  Heimrouter, „an“ wartet, Start, Reservierung mit 3 Tagen, neues Gerät mit
  12 h, Router/DNS, Leases beim Server, fremder Server im Betrieb, Absturz mit
  Blockade, Neuladen, Rückfall. Lokal auch mit Kea 2.6 (Alpine, schreibgeschützt)
  und im Image mit Kea 3.0.3 (Alpine 3.24) gelaufen.

  ```sh
  sudo unshare -nm node tests/live/dhcp-live.js
  ```

## Ausfallschutz mit zwei oder mehr Gateways (Schritt 4)

Standardmäßig aus. Der Server gibt im Portal (Karte „DHCP“, Abschnitt
„Ausfallschutz“) dem Gateway, das schon vergibt, einen **standby** und
optional einen **backup**. Code: `src/dhcp/ha.js` (Prüfung, Kea-Teile,
Zertifikate, Zustand, Herzschlag), dazu `config.js`, `supervisor.js`,
`manager.js`; Selbsttest-Baustein `dhcpHa` in `src/platform/probes.js`.

| Rolle | Kea-Rolle | Antwortet Geräten | Bekommt Leases | Springt ein |
|---|---|---|---|---|
| primary | `primary` | ja | – | – |
| standby | `standby` | nein (nur im Zustand `partner-down`) | jede, sofort | **von selbst**, 30 s nach dem letzten Lebenszeichen des primary |
| backup | `backup` | nein | jede, sofort | **nie von selbst** – nur über „backup einspringen lassen“ im Portal (Rollentausch) |

### `features.dhcp.ha` (Config-Pull)

Kommt für **jedes** Mitglied (primary, standby, backup) zusammen mit den
gleichen Einstellungen wie in Schritt 3 (Bereich, Reservierungen, Lease-Zeiten,
DNS); `self` ist die Adresse des jeweiligen Gateways.

```js
features.dhcp.ha = {
  role: 'primary' | 'standby' | 'backup',
  port: 8647,                              // Lease-Abgleich, TCP, nur auf der LAN-Adresse
  pending: false,                          // true: der Server wartet noch (z. B. auf den primary)
  peers: [{ name: 'gc-12', ip: '198.51.100.20', role: 'primary', cert: '-----BEGIN CERTIFICATE-----…' | null }, …],   // 2 … 3
}
```

`ha.js normalizeHa` prüft: genau ein primary, genau ein standby, höchstens ein
backup, Namen `a-z0-9-`, Adressen im Heimnetz und verschieden, die eigene
Adresse gehört zur eigenen Rolle, Zertifikate lesbar (je ≤ 4 KB). Sonst
`problem: 'bad_ha'` und die Rolle ist aus.

**Pools gleich auf allen Partnern:** die Adressen aller Partner liegen nie im
Pool, eine Reservierung auf einer Partner-Adresse fällt weg.

### Sicherheit des Lease-Abgleichs

* **Eigenes Schlüsselpaar je Gateway** (`ha.js ensureCert`, EC P-256,
  10 Jahre, IP-Adresse im Zertifikat, Server- und Client-Zweck) in
  `/gc-dhcp/ha/key.pem` und `cert.pem`, Rechte `0600`, Ordner `0700`. Der
  private Schlüssel verlässt das Gateway nie und steht nie im Protokoll.
* Das **öffentliche** Zertifikat geht einmal an den Server (`POST
  /api/v1/gateway/dhcp { ha: { cert } }`, wiederholt, bis der Server es
  bestätigt). Der Server verteilt die Zertifikate der Partner; daraus wird die
  Vertrauensliste `/gc-dhcp/ha/peers.pem`. Der Server entscheidet also, wer
  vertraut wird – geheime Zugangsdaten gibt es keine, die gestohlen werden
  könnten.
* Kea spricht mit den Partnern direkt (HA+MT, `http-dedicated-listener`) über
  **HTTPS mit gegenseitiger Prüfung** (`require-client-certs: true`): nur ein
  Partner mit einem Zertifikat aus der Vertrauensliste kommt durch.
  **`restrict-commands: true`:** auch ein Partner darf nur die Befehle des
  Abgleichs schicken (`ha-heartbeat`, `lease4-update` …), kein `config-get`,
  kein `shutdown`.
* Kea 2.4/2.6 kennt am eigenen Listener **keine Basic-Auth** (nur der
  getrennte Control-Agent, der aber alle Befehle freigibt). Deshalb TLS mit
  Client-Zertifikat statt Passwort.
* Der Listener hängt nur an der LAN-Adresse (`https://<LAN-Adresse>:8647/`),
  nie an `0.0.0.0` oder am Tunnel.
* Neue LAN-Adresse → neues Zertifikat → der Server verteilt es neu; bis dahin
  `pending`.

### Ablauf beim Einschalten (Übergang aus Schritt 3)

1. Das bisherige Einzel-Gateway wird **primary**; es läuft unverändert weiter
   (gleiche Lease-Datei `/gc-dhcp/leases/kea-leases4.csv`).
2. Alle Mitglieder bekommen `ha` mit `pending` (Zertifikate fehlen): der primary
   vergibt weiter allein (ohne Hook), standby und backup halten Kea aus
   (Wunsch `prepare`, Zustand `prepared`). Jedes Gateway erzeugt sein
   Zertifikat und meldet es.
3. Kennt der Server alle Zertifikate, kommt der HA-Hook beim **primary** dazu:
   eine neue HA-Form startet Kea neu (nicht `SIGHUP`, erst nach dem Wächter),
   der primary findet den standby noch nicht und geht in `partner-down` – er
   vergibt allein weiter.
4. Erst wenn der primary mit Hook läuft, gibt der Server dem **standby** und dem
   **backup** ihr fertiges `ha`. Der standby holt alle Leases vom primary
   (`syncing`, der primary pausiert dafür höchstens 60 s), dann beide
   `hot-standby`; der backup geht in `backup`.

Fehlt etwas auf dem Gateway selbst, steht der Grund in
`telemetry.dhcp.ha.why`: `cert_unknown` (Server kennt das aktuelle eigene
Zertifikat noch nicht), `peer_cert`, `no_hook`, `no_volume`, `server`,
`service_update` – der Dienst `dhcp` stammt noch aus einem älteren Image (er
folgt dem automatischen Update nicht) und kennt den Hook nicht: der primary
vergibt dann weiter allein, standby und backup warten; abhelfen mit
`docker compose up -d dhcp`. Der Dienst meldet dazu in `state.json`
`caps: ['ha']` und `hooks`.

### Kea-Konfiguration (`ha.js haKea`)

* `hooks-libraries`: `libdhcp_lease_cmds.so` und `libdhcp_ha.so` aus dem
  Hook-Ordner des Systems (Image: `/usr/lib/kea/hooks`; Kea 2.6.3+ lässt nur
  diesen zu)
* `high-availability`: `mode: hot-standby`, `heartbeat-delay` 10 s,
  **`max-response-delay` 30 s**, **`max-unacked-clients: 0`** (ruhiges
  Heimnetz: nicht auf wartende Geräte warten, sondern nach 30 s Stille
  übernehmen), `max-ack-delay` 5 s, `sync-timeout` 60 s,
  `wait-backup-ack: false` (ein fehlender backup bremst nie),
  `auto-failover` nur für die aktiven
* Multi-Threading (Voraussetzung des Listeners): 2 Threads, Warteschlange 16,
  Listener und Client je 1 Thread
* lokaler Steuer-Socket `/run/kea/ctl/kea4.sock` (Ordner `0750`, das verlangt
  Kea 2.6.3+; `KEA_CONTROL_SOCKET_DIR`) – nur für `status-get` des Dienstes
* Ohne `ha` oder mit `pending`: genau die Konfiguration aus Schritt 3

### Dienst `dhcp`: Wächter, Zustand, Herzschlag

* **Wächter:** Antworten der Partner sind keine fremden Server. Beim **Start**
  ist nur der aktive Partner erwartet (primary ↔ standby; für den backup beide
  aktiven) – ein antwortender backup oder ein Fremder blockiert den Start wie in
  Schritt 3. So startet z. B. ein Gateway mit veraltetem Stand nach einem
  Rollentausch nicht.
* **Zustand** alle 5 s per `status-get` über den Steuer-Socket: eigener
  HA-Zustand, bedient Geräte (`scopes`), Partner (`last-state`, `in-touch`,
  `communication-interrupted`, `age`). Jeder Wechsel ist ein Ereignis
  `ha_state { state, prev, role, partner }`.
* **Herzschlag** alle 30 s: `ha-heartbeat` an den aktiven Partner über
  denselben TLS-Weg wie Kea (`ha.js heartbeat`) → erreichbar, Zustand,
  Zeitabweichung (Mitte der Laufzeit, 0,1 s).
* **Störungen:** `ha_trouble { reason: 'tls' }` (Zertifikat abgelehnt),
  `'clock'` (Abweichung ≥ 30 s; Kea warnt ab 30 s und beendet die HA ab 60 s),
  `'terminated'` (Kea hat die HA beendet, Neustart nötig); `ha_ok` beendet sie.
* **Beide vergeben:** im Zustand `partner-down` prüft der Wächter jede Minute;
  antwortet der aktive Partner trotzdem (Abgleich blockiert, etwa durch eine
  Firewall), kommt `ha_split` (`ha_split_clear` beendet es).
* **Neue HA-Form** (Rolle, Partner, Zertifikate, an/aus) → Kea-Neustart nach
  dem Wächter (Ereignis `reconfigured { restart: true }`); anderer Stand mit
  gleicher Form (Reservierung, Lease-Zeit) → `SIGHUP` wie bisher.

| Kea-Zustand | Bedeutung |
|---|---|
| `waiting` | gerade gestartet, sucht den Partner |
| `syncing` | holt die Leases vom Partner |
| `ready` | Abgleich fertig, wartet auf den Partner |
| `hot-standby` | Normalbetrieb (primary antwortet, standby bekommt jede Lease) |
| `partner-down` | der Partner schweigt seit 30 s – dieses Gateway antwortet allein |
| `backup` | Lease-Kopie, antwortet nie |
| `terminated` | HA beendet (meist Uhrzeit), Neustart nötig |

### Telemetrie

```js
telemetry.capabilities += 'dhcp-ha'
telemetry.dhcp.ha = {
  role, pending, why, hook, certSha256,
  active, state, since, serving,
  partner: { role, state, inTouch, interrupted, age, unackedLeft },
  beat: { reachable, ok, error: null|'tls'|'timeout'|'unreachable'|'refused_conn'|'refused', state, skewS, rttMs, at },
  syncAt, split, trouble: null|'tls'|'clock'|'terminated',
}
```

Nie Zertifikate, Schlüssel oder Adressen. Ereignisse an den Server zusätzlich:
`ha_state`, `ha_trouble`, `ha_ok`, `ha_split`, `ha_split_clear`.

### Ports und Firewall

| Richtung | Port | Wozu |
|---|---|---|
| zwischen allen Partnern, beide Richtungen | **8647/TCP** (nur LAN-Adresse) | Lease-Abgleich und Herzschlag (TLS) |
| Geräte → Gateways | 67/UDP | DHCP wie in Schritt 3 |

Keine neuen Rechte, **keine Änderung der compose-Datei**: der Dienst `dhcp`
läuft im Host-Netz, ein Port über 1024 braucht kein Recht. Im Image kommen die
Pakete `kea-hook-ha` und `kea-hook-lease-cmds` dazu. Der Dienst `dhcp` folgt
dem automatischen Update weiterhin nicht – **nach dem Update einmal
`docker compose up -d dhcp`** auf jedem Partner (kurze Pause, Leases bleiben).
Bis dahin läuft dort noch das Kea des alten Images; verschiedene Fassungen
(2.6 und 3.0) gleichen sich miteinander ab.
`pids_limit: 32` reicht (Kea mit Multi-Threading und Node ≈ 20 Threads,
gemessen im Live-Test).

### Uhrzeit

Kea vergleicht die Uhren der beiden aktiven Partner bei jedem Herzschlag
(Warnung ab 30 s, Ende der HA ab 60 s). NTP auf allen Partnern ist Pflicht
(Synology: Systemsteuerung › Regionale Optionen › NTP; Pi: `systemd-timesyncd`).
Der Selbsttest misst die Abweichung (Grenze 10 s).

### Tests

* `tests/dhcp_ha.test.js`: Prüfung von `ha`, Pools, Kea-Konfiguration,
  Zertifikate, Vertrauensliste, `status-get`, Herzschlag, Wächter mit Partnern,
  Zustände und Ereignisse, Neustart bei neuer Form, Übergang aus Schritt 3,
  Gateway-Seite (pending, Zertifikat melden), Selbsttest `dhcpHa`.
* `tests/live/dhcp-ha-live.js` (CI-Job `dhcp-ha`): drei echte Kea-Instanzen in
  eigenen Netz-Namensräumen (Hilfsprogramm `tests/live/dhcp-ha-node.js` je
  Gateway): Schritt 3 → Ausfallschutz, Lease erhalten und abgeglichen,
  Steuerkanal ohne/mit fremdem Zertifikat abgelehnt und `config-get`
  abgelehnt, primary aus → standby übernimmt und vergibt, primary zurück →
  Abgleich, primary antwortet wieder. Lokal auch mit Kea 2.6.5 (Alpine)
  gelaufen, im Image mit 3.0.3 (Alpine 3.24) – und gemischt (primary, standby
  oder primary und backup noch 2.6.5, der Rest 3.0.3) sowie mit einem Wechsel
  2.6.5 → 3.0.3 und zurück auf derselben Lease-Datei.

  ```sh
  sudo unshare -nm node tests/live/dhcp-ha-live.js
  ```

## Haus-Failover (Schritt 5)

Mit eingeschaltetem Haus-Failover kommt `features.dhcp.house = { router, dns,
devices: [{ mac, ip }] }` dazu – auf jedem Gateway mit DHCP-Rolle gleich
(primary, standby, backup). Die Reservierung der ausgewählten Geräte trägt
Option 3 (`routers` = schwebende Router-Adresse) und Option 6 (die
DNS-Filter der Gateways mit Router-Adresse); ein Gerät ohne Reservierung
bekommt eine mit der Adresse vom Server. Die Router-Adresse liegt nie im
Pool. Alle anderen Geräte bekommen weiter den Heimrouter. Ohne `house`
genau die Konfiguration aus Schritt 3/4. Einzelheiten:
[house-failover.md](house-failover.md) „DHCP (Kea)“.

**Lastverteilung (Schritt 6):** zusätzlich `routerB` und je Gerät `via: 'A'|'B'`
(feste Verteilung vom Server). Option 3 der Reservierung ist dann Adresse A
oder B; beide liegen nie im Pool. Fehlt `routerB` (Lastverteilung aus,
Rückfall läuft) oder ist es ungültig, bekommen alle ausgewählten Geräte
Adresse A. Mit DHCP einfach und mit Ausfallschutz gleich (gleiche
Reservierungen auf allen Partnern). Siehe
[house-failover.md](house-failover.md) „Lastverteilung“.

