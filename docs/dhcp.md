# DHCP-Rolle: Adressvergabe im Heimnetz (Schritt 3 „DHCP einfach“)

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

Noch **nicht** dabei: zwei DHCP-Server (Kea-HA), schwebende Router-Adresse /
Haus-Failover, Lastverteilung. Fällt das DHCP-Gateway länger als die
Lease-Zeit aus, verlieren Geräte ihre Adresse (siehe „Ausfall“).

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
* Logger `output_options` (verstehen Kea 2.4 und 2.6), Ausgabe ins Protokoll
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
  gelaufen.

  ```sh
  sudo unshare -nm node tests/live/dhcp-live.js
  ```
