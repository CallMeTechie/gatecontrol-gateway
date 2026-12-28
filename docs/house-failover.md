# Haus-Failover: schwebende Router-Adresse für ausgewählte Geräte

Ausgewählte Geräte im Heimnetz (Kamera, Türgong, Smart-Home-Zentrale) bekommen
per DHCP nicht den Heimrouter als Router, sondern eine **schwebende
Router-Adresse** (VIP) der Gateways. Das Gateway, das sie gerade hält,
reicht ihren Verkehr normal an den Heimrouter weiter. Ist das Festnetz weg
(Notleitung dieses Gateways aktiv), leitet es ihn über den Ersatzrouter
(LTE/5G) mit NAT. Fällt das Gateway selbst aus, übernimmt ein anderes die
Adresse per VRRP in wenigen Sekunden.

Schritt 5 des Entwurfs „Notleitung, DHCP und Haus-Failover“. Baut auf der
Notleitung (Schritt 1, [uplink-failover.md](uplink-failover.md)), dem
Selbsttest (Schritt 2, [platform-check.md](platform-check.md)) und der
DHCP-Rolle (Schritte 3/4, [dhcp.md](dhcp.md)) auf.

Vertrag (Felder, Ereignisse, Meldungen, Portal): Server-Repo
`docs/feature-house-failover.md`. Anleitung für Admins: Handbuch des
Servers, Kapitel 10 „Haus-Failover“ (`docs/handbuch/10-haus-failover.md`,
englisch `docs/guide/10-house-failover.md`). Prüfung von Hand: Server-Repo
`docs/testprotokoll-notleitung.md`, Teil 5.

**Schritt 6 – Lastverteilung** (optional, standardmäßig aus): eine zweite
schwebende Adresse B, normal auf einem anderen Gateway als A. Siehe
[Lastverteilung mit zwei Router-Adressen](#lastverteilung-mit-zwei-router-adressen-schritt-6).

Code: `src/house/` – `config.js` (Eingabe prüfen), `net.js` (Argumente für
`ip`/`iptables`/`conntrack`, keepalived-Dateien), `house.js` (Manager).
Dazu: `src/dhcp/config.js` (Option 3/6 je Reservierung),
`src/dns/dns.js` („nur IPv4“), `src/uplink/uplink.js` (`houseView`,
`pushEvent`), `src/near/nearManager.js` (eigene PID-Datei).

## Standardmäßig aus, keine neuen Rechte

* Ohne `features.house` im Config-Pull (älterer Server, ausgeschaltet) ändert
  das Gateway **nichts** am Netz: kein keepalived, keine Regel, keine Kette.
* Gebraucht werden `NET_ADMIN` (Regeln, Routen, iptables), `NET_RAW` (VRRP,
  gratuitous ARP) und `SETUID`/`SETGID` (keepalived führt seine Skripte als
  root aus) – alle stehen schon in der Compose-Datei (Scan-Egress). **Keine
  neuen Rechte**, keine neuen Ports nach außen.
* Image: zusätzlich `conntrack-tools` (≈ 0,3 MB). Nativer Installer
  (Proxmox-LXC): `keepalived` und `conntrack` (Dienst des Pakets aus).
  Pi-Image: unverändert (nutzt das Image).
* Nur mit bestandenem Selbsttest `routing` **und** `vip`. Sonst
  `telemetry.house.state = 'unsupported'`, `problem = 'no_routing'|'no_vip'`.

## Schalter (Config-Pull)

```js
features.house = {
  enabled: true,
  mode: 'on' | 'drain',         // drain: Rückfall läuft (DHCP gibt schon den Heimrouter), Adresse bleibt noch
  gen: 3,
  vip: '192.0.2.10',            // schwebende Router-Adresse im Heimnetz
  prefix: 24,                   // Präfix des Heimnetzes (muss zum LAN des Gateways passen)
  vrid: 42,                     // VRRP-Kennung 1 … 255 (Server: je Heimnetz, außerhalb 51 … 250 von Scan-Egress)
  priority: 150,                // 150 Hauptgateway, 100 Reserve, 50/25 weitere
  peers: ['192.0.2.21'],        // LAN-Adressen der anderen Gateways (Unicast), leer = allein
  auth: 'Abc12345',             // VRRP-Kennwort, 8 Zeichen, je Heimnetz vom Server
  router: '192.0.2.1',          // Heimrouter
  devices: ['192.0.2.50'],      // feste Adressen der ausgewählten Geräte (≤ 64)
  limitMb: 2048, dayLimitMb: 300, rateKbit: 2048,   // Topf „Geräte“ über LTE (0 = ohne)
  // Schritt 6 (Lastverteilung), nur wenn eingeschaltet:
  b: { vip: '192.0.2.11', vrid: 43, priority: 100, devices: ['192.0.2.51'] },   // Adresse B, Geräte an B
  preemptDelayS: 60,            // 0 = nopreempt (Schritt 5); sonst holt ein zurückkehrendes Gateway „seine“ Adresse zurück
  block: null,                  // 'day'|'month': der gemeinsame Topf „Geräte“ ist voll (Server sieht die Summe)
}
```

Unpassende Werte → aus, `telemetry.house.problem` (`bad_vip`, `bad_router`,
`bad_vrid`, `bad_priority`, `bad_auth`, `bad_prefix`). Passt das Netz nicht
zum LAN des Gateways → `net_mismatch`, alles bleibt aus.

## VRRP (keepalived)

Ein **eigener** keepalived nur für das Haus (`/run/gc-house`), neben dem
keepalived von Scan-Egress (`/run/keepalived`). Getrennte PID-Dateien
(`-p`, `-r`, `-c`); Scan-Egress beendet und lädt nur noch seinen eigenen
(über die PID-Datei, früher `pkill keepalived`).

```
vrrp_script gc_house_ready { script "/bin/sh /run/gc-house/check.sh"; interval 2; fall 2; rise 2 }
vrrp_instance GC_HOUSE {
    state BACKUP              # alle starten als BACKUP …
    nopreempt                 # … und ein zurückkehrendes Gateway nimmt die Adresse nicht zurück
    priority <priority>       # die höhere gewinnt die erste Wahl
    advert_int 1              # Wechsel nach ≈ 3–4 s (3 × advert + Versatz)
    unicast_src_ip <LAN>; unicast_peer { <Partner> }; check_unicast_src   # nur mit Partnern
    authentication { auth_type PASS; auth_pass <8 Zeichen> }
    virtual_ipaddress { <vip>/<prefix> dev <LAN> }
    track_script { gc_house_ready }
    notify "/bin/sh /run/gc-house/notify.sh"
}
```

* **Skripte über die Shell** (`src/platform/shell.js`): Docker hängt `/run` mit `noexec` ein, direkt
  aufgerufen liefen sie nie. Auf Debian und Ubuntu ist es `/usr/bin/sh`.
* **Prüfskript** `check.sh`: das Gateway schreibt alle 5 s `ok` nach
  `/run/gc-house/ready`. Fehlt es, steht `fail` drin (Fehler beim Wegwechsel)
  oder ist es älter als 30 s (Gateway-Prozess hängt), geht die Instanz in
  FAULT und gibt die Adresse ab.
* **Meldeskript** `notify.sh`: schreibt `MASTER|BACKUP|FAULT|STOP <Zeit>`
  nach `/run/gc-house/state`.
* **Rolle** in der Telemetrie: `master`, wenn die Adresse auf der
  Schnittstelle liegt; sonst aus `state` (`backup`, `fault`); keepalived weg
  → `fault` und Neustart im nächsten Takt.
* `keepalived.conf` hat Modus 0600 (Kennwort), die Skripte 0755, der Ordner
  gehört root (enable_script_security).
* Neue Priorität/Partner → Datei neu, `SIGHUP` (Zustand bleibt). Neue
  Adresse, anderes Netz, andere Schnittstelle → erst alles weg, dann neu.
* **Beenden des Gateways** (Update, Neustart, `SIGTERM`): keepalived bekommt
  `SIGTERM`, gibt die Adresse ab und meldet Priorität 0 – der Partner
  übernimmt sofort. Ein hart beendeter keepalived (z. B. Container-Kill)
  hinterlässt die Adresse auf der Schnittstelle des Hosts: der nächste
  Start entfernt sie, bevor er keepalived neu startet.

## Routing-Regeln

| Was | Wann |
|---|---|
| `net.ipv4.ip_forward = 1` (nur wenn es 0 war und schreibbar ist; beim Ausschalten zurück) | eingeschaltet |
| iptables `filter`: Kette `GC_HOUSE_FWD`, Sprung an Platz 1 von `FORWARD` | eingeschaltet |
| `GC_HOUSE_FWD`: `-i <LAN> -o <LAN> -s <Gerät> -j ACCEPT` je Gerät | Weg Heimrouter |
| `GC_HOUSE_FWD`: `-s <Gerät>` und `-d <Gerät>` → `GC_HOUSE_LTE` | Weg LTE |
| `GC_HOUSE_LTE`: [Sperre DROP], Drosselung (hashlimit je Gerät und Richtung), Zähler je Gerät und Richtung, ACCEPT | Weg LTE |
| `GC_HOUSE_OUT` (Platz 1 von `OUTPUT`): `-o <LAN> -p icmp --icmp-type redirect -j DROP` | eingeschaltet |
| iptables `nat`: `GC_HOUSE_NAT` (Platz 1 von `POSTROUTING`): `-s <Gerät> -o <LAN> ! -d <Heimnetz> -j MASQUERADE` | Weg LTE |
| Tabelle `GC_HOUSE_TABLE` (7310): Netz des Ersatzrouters + `default via <Ersatzrouter> src <zweite Adresse>` | Weg LTE |
| Regel 7308: `from <Gerät> iif <LAN> lookup main suppress_prefixlength 0` | Weg LTE |
| Regel 7309: `from <Gerät> iif <LAN> lookup 7310` | Weg LTE |

* **Normaler Weg**: das Gerät schickt an die Router-Adresse, das Gateway
  reicht es **ohne NAT** an den Heimrouter weiter (asymmetrisch: die Antwort
  kommt direkt vom Heimrouter). Portfreigaben im Heimrouter bleiben gültig.
  ICMP-Redirects sind verworfen – das Gerät soll die Router-Adresse
  behalten, sonst ginge es nach einem Redirect direkt zum Heimrouter und bei
  einem Ausfall ins Leere.
* **Weg LTE**: nur, wenn die Notleitung **dieses** Gateways eingerichtet und
  aktiv ist (`uplinkMgr.houseView()`). Regel 7308 hält Ziele mit eigener
  Route (Heimnetz, Tunnel, Docker) dort; alles andere geht über Tabelle 7310
  zum Ersatzrouter, MASQUERADE auf die zweite Adresse der Notleitung.
  Ohne eingerichtete Notleitung bleibt es beim Heimrouter (Hinweis
  `no_uplink`).
* **Wechsel** (in beide Richtungen, höchstens 5 s nach der Notleitung):
  Ketten neu, Regeln dazu bzw. weg, danach `conntrack -D -s/-d <Gerät>` –
  keine alte NAT-Zuordnung bleibt hängen (lange UDP-Ströme brächen sonst
  dauerhaft). Gibt das Gateway die Adresse ab, ebenso.
* Sprünge: jeder Takt prüft sie (`-C`) und setzt fehlende wieder an Platz 1
  (eine Firewall des Hosts kann sie entfernen; Docker setzt `DOCKER-USER`
  davor – das schadet nicht, es kehrt zurück).
* Tabelle/Prioritäten: `GC_HOUSE_TABLE` (7310), `GC_HOUSE_RULE_PRIO` (7308 →
  7308/7309). Die Notleitung nutzt 7300–7302, der Selbsttest 7399.
* Die Router-Adresse zählt **nicht** als LAN (`excludeAddresses(…, 'house')`).

## Zustände

```
            features.house                   Selbsttest ok, Einrichten ok
   off ─────────────────────────▶ (error) ─────────────────────────────▶ active
    ▲   Selbsttest nicht ok → unsupported      ▲  Fehler beim Einrichten:  │
    │                                          │  alles weg, nach 30 s     │
    └───────────── aus / anderer Server ───────┴──── neuer Versuch ◀───────┘

   active: Rolle  starting → backup ⇄ master,  fault (Prüfskript, keepalived weg)
           Weg    lan ⇄ lte   (folgt der Notleitung dieses Gateways)
           Topf   offen → (80 %: warn) → exhausted (Sperre GC_HOUSE_LTE) → neuer Tag/Monat: offen
```

`telemetry.house` (nie Adressen):

```js
{ enabled, mode: 'off'|'on'|'drain', gen, state: 'off'|'unsupported'|'error'|'active',
  role: null|'starting'|'master'|'backup'|'fault', holds, roleSince, path: null|'lan'|'lte', pathSince,
  exhausted, devices, devBytes: [<Bytes heute je Gerät, Reihenfolge wie features.house.devices>],
  bytes: { today, month }, limitBytes, dayLimitBytes, keepalived: { running, restarts },
  hints: ['forward_set'|'no_conntrack'|'no_throttle'|'no_uplink'], problem }
telemetry.uplink.bytes.devToday / devMonth       // Topf „Geräte“ neben gwToday/gwMonth der Notleitung
telemetry.capabilities: [..., 'house-failover']
```

Ereignisse gehen mit dem Bericht der Notleitung (`POST /api/v1/gateway/uplink`,
gleicher Puffer in `/state/uplink.json`, jede `id` wirkt einmal):

| `kind` | Felder | Wann |
|---|---|---|
| `house_role` | `role: master|backup|fault|off`, `was` | Rolle gewechselt; `off` beim Abräumen |
| `house_path` | `path: lan|lte`, `master` | Weg gewechselt |
| `house_volume` | `level: warn|exhausted`, `period: month|day`, `bytes`, `limitBytes` | Topf „Geräte“ 80 % / voll |

## Datenverbrauch und Topf „Geräte“

* Gezählt wird nur der Verkehr der Geräte **über LTE** (Zählregeln in
  `GC_HOUSE_LTE`, beide Richtungen, nach Sperre und Drosselung).
* Zwei Grenzen: Monat (`limitMb`, Standard 2048) und Tag (`dayLimitMb`,
  Standard 300). Ab 80 % einmal `warn`, voll einmal `exhausted` – dann sperrt
  `GC_HOUSE_LTE` **nur die Geräte**. Tunnel, Heartbeat und Alarme der
  Gateways zählen im Topf der Notleitung (`limitMb` aus Schritt 1) und
  werden davon nie gesperrt. Neuer Tag bzw. Monat (Ortszeit) oder ein
  höheres Limit heben die Sperre auf.
* Drosselung je Gerät und Richtung (`rateKbit`, Standard 2048): iptables
  `hashlimit`. Fehlt das Modul, läuft alles ohne Drosselung (Hinweis
  `no_throttle`).

## DHCP (Kea)

`features.dhcp.house = { router, dns, devices: [{ mac, ip }] }` auf **jedem**
Gateway mit DHCP-Rolle (primary, standby, backup – gleiche Konfiguration):

* Ein Gerät mit Reservierung behält deren Adresse; die Reservierung bekommt
  `option-data`: `routers` = Router-Adresse, `domain-name-servers` = die
  DNS-Filter der Gateways mit Router-Adresse. Eine Reservierung schlägt
  Subnetz- und Klassen-Optionen – alle anderen Geräte bekommen weiter den
  Heimrouter.
* Ein Gerät ohne Reservierung bekommt eine mit der Adresse vom Server, wenn
  sie frei ist (sonst bleibt es draußen).
* Die Router-Adresse liegt nie im Pool.
* Ungültiger Haus-Teil → ohne ihn (DHCP läuft wie bisher).

Änderungen wirken bei der nächsten Lease-Verlängerung (spätestens nach der
halben Lease-Zeit) oder wenn das Gerät sich neu verbindet.

## DNS „nur IPv4“

`features.dns.ipv4Only = [<MAC>]`: der DNS-Filter beantwortet AAAA- und
HTTPS-Anfragen dieser Geräte leer (NOERROR, keine Antwort). Sie nutzen
dann IPv4 über die Router-Adresse statt IPv6 direkt über den Heimrouter
(der verteilt IPv6 per RA an alle). Grenzen: feste IPv6-Ziele und eigenes
DoH im Gerät. Kein eigenes RA vom Gateway. `telemetry.dns.ipv4Only =
{ devices, answered }`.

## Sicherheit

* Nur der Verkehr der ausgewählten Geräte wird weitergeleitet (Quell-
  bzw. Zieladresse, nur LAN → LAN-Schnittstelle). Das Gateway wird kein
  allgemeiner Router.
* VRRP: Unicast nur an die bekannten Partner, `check_unicast_src` verwirft
  Anzeigen anderer Absender, Kennwort je Heimnetz vom Server (über den
  Config-Pull, nie in Telemetrie, Logs oder Meldungen; Datei 0600). Das
  Kennwort steht im Klartext im VRRP-Paket – es schützt vor Versehen
  (zweites Heimnetz, alte Geräte), nicht vor jemandem im Heimnetz. Wer im
  Heimnetz Pakete fälschen kann, kann auch dem Heimrouter die Adresse
  streitig machen.
* keepalived läuft mit `enable_script_security`; Skripte und Ordner gehören
  root und sind für andere nicht schreibbar.
* Beim Abschalten, bei einem Fehler mitten im Einrichten und nach einem
  Absturz (Stand in `/state/house.json`) wird alles entfernt, jeder Schritt
  für sich: keepalived, Router-Adresse, Regeln, Tabelle, Sprünge, Ketten,
  Conntrack, `ip_forward`, Dateien in `/run/gc-house`.

## Plattformen

| Plattform | Erwartung | Hinweis |
|---|---|---|
| Pi-Image | ja | `rpi/check-config.sh` unverändert |
| Linux mit Docker (Host-Netz) | ja | Docker setzt die FORWARD-Policy auf DROP – die Kette springt davor |
| Synology DSM 7.2 | wahrscheinlich | Selbsttest „routing geht (iptables legacy)“ und „vip geht“; mit Open vSwitch auf `ovs_eth0`; DSM-Firewall beachten |
| Proxmox LXC (nativ) | ungeprüft | Proxmox-Firewall (MAC/IP-Filter) kann VRRP und die zweite Adresse blocken |
| Docker Desktop | nein | kein Host-Netz |

## Lastverteilung mit zwei Router-Adressen (Schritt 6)

Optional und standardmäßig aus; ohne `features.house.b` ist alles wie in
Schritt 5. Der Nutzen: beide Gateways und beide NAT-Wege sind ständig in
Gebrauch (ein Fehler fällt im Alltag auf, nicht erst beim Ausfall), die Last
des Weiterleitens ist geteilt. Schneller wird das Internet nicht – jedes
Gerät geht weiter über **ein** Gateway und **eine** Leitung.

```
            Adresse A (.10)                 Adresse B (.11)
Gateway 1   Priorität 150  → hält A         Priorität 100  (Reserve für B)
Gateway 2   Priorität 100  (Reserve für A)  Priorität 150  → hält B
weitere     50 / 25 für beide (Reserve)
```

* **Zweite Instanz** `GC_HOUSE_B` im selben keepalived (`/run/gc-house`),
  eigene VRID und Priorität vom Server, gleiches Kennwort, gleiche Partner,
  gleiches Prüfskript (ein Gateway, das nicht bereit ist, gibt beide
  Adressen ab). Das Meldeskript schreibt den Zustand von B nach
  `/run/gc-house/state.b`.
* **Gekreuzte Prioritäten**: normal hält jedes Gateway eine Adresse. Fällt
  eines aus, übernimmt das andere dessen Adresse in ≈ 3–4 s und hält beide.
* **Rückkehr** (`preemptDelayS`, Standard des Servers 60 s): beide Instanzen
  laufen dann mit `preempt_delay` statt `nopreempt`. Ein zurückkehrendes
  Gateway holt „seine“ Adresse (höhere Priorität) erst nach dieser Wartezeit
  zurück – so stellt sich die Verteilung A/B wieder ein, ohne Hin und Her bei
  einem wackelnden Gateway. Der Wechsel trennt im Notbetrieb die laufenden
  Verbindungen der Geräte dieser Adresse einmal (NAT liegt auf dem anderen
  Gateway).
* **Weiterleiten und NAT** gelten je Gerät (Quell-/Zieladresse), also für
  beide Adressen gleich: das Gateway, das ein Gerät gerade bedient, reicht es
  weiter – normal an den Heimrouter, im Notbetrieb über Tabelle 7310 mit
  MASQUERADE auf seine eigene zweite Adresse. Zwei Gateways im Notbetrieb =
  zwei NAT-Zustände; jedes zählt nur, was es selbst weiterleitet.
* **Verbindungen vergessen** (`conntrack -D`) beim Abgeben **je Adresse**:
  gibt das Gateway B ab, nur die Geräte an B (`b.devices`), bei A die übrigen.
* **Tabelle 7310 selbstheilend**: war die LAN-Schnittstelle kurz weg, hat der
  Kernel ihre Routen gelöscht; der Takt prüft im Notbetrieb die Default-Route
  und setzt sie neu. (Wichtig, weil ein zurückkehrendes Gateway seine Adresse
  wieder übernimmt.)
* **Neu, geändert, aus**: eine Änderung an B lädt keepalived nur neu (`SIGHUP`)
  – A bleibt, wo sie ist. Eine abgelöste Adresse B, die keepalived beim
  Neuladen nicht selbst abgibt, entfernt der nächste Takt. Ausschalten,
  Beenden, Absturz und Fehler räumen beide Adressen ab.
* **Gemeinsamer Topf „Geräte“**: jedes Gateway zählt seine eigenen Bytes über
  LTE (wie in Schritt 5). Der Server summiert die Gateways des Heimnetzes und
  schickt bei voller Summe `block: 'day'|'month'` – dann sperrt jedes Gateway
  die Geräte über LTE, ohne eigenes `house_volume`. Neuer Tag/Monat (die
  Zähler beginnen neu) oder eine höhere Grenze heben die Sperre auf.
* **DHCP**: `features.dhcp.house.routerB` und je Gerät `via` (siehe
  [dhcp.md](dhcp.md)). Ändert der Server die Verteilung, wirkt das bei der
  nächsten Lease-Verlängerung; bis dahin halten die Gateways ohnehin beide
  Adressen.
* **Rückfall „Lastverteilung aus“** (vom Server): zuerst nennt DHCP allen
  Geräten Adresse A, B bleibt (`b` weiter im Config-Pull), bis die Geräte von
  B verlängert haben; danach fehlt `b`, keepalived lädt ohne B neu.

Telemetrie zusätzlich (nie Adressen):

```js
telemetry.house.lb      // true, wenn B eingerichtet ist
telemetry.house.vips    // [{ name: 'A', role, holds, since }, { name: 'B', role, holds, since }]
telemetry.house.blocked // 'day'|'month'|null – Sperre des gemeinsamen Topfs vom Server
telemetry.house.problemB // 'bad_b'|'bad_vip_b'|'bad_vrid_b'|'bad_priority_b'|null – B verworfen, A läuft weiter
telemetry.capabilities: [..., 'house-lb']
```

`holds`/`role` oben bleiben Adresse A (Vertrag aus Schritt 5). Ereignisse
`house_role` tragen bei der Lastverteilung `vip: 'A'|'B'`; `house_path.master`
ist `true`, wenn das Gateway A **oder** B hält.

## Tests

* `tests/house_config.test.js`: Eingabe, Argumente für ip/iptables/conntrack,
  keepalived.conf und Skripte, Kea-Optionen je Reservierung (auch mit
  Ausfallschutz), DNS `ipv4Only`.
* `tests/house_manager.test.js`: Ablauf gegen ein nachgebautes Netz –
  Einrichten, Rolle, Wegwechsel, Topf, Abräumen beim Ausschalten, Rollen-
  und Adresswechsel, nach Fehler und nach Absturz; DNS „nur IPv4“.
* `tests/live/house-live.js` (CI-Job `house`): zwei Gateways mit echtem
  keepalived, ein Gerät, Heim- und Ersatzrouter mit NAT, ein Server in
  Netz-Namensräumen – Festnetz weg → über LTE; MASTER weg → BACKUP übernimmt;
  nopreempt; Abbruch und Ausschalten räumen ab. Mit iptables (nf_tables)
  und iptables-legacy.
* Lastverteilung: `tests/house_config.test.js` (zwei Instanzen, gekreuzte
  Prioritäten, `preempt_delay`, Kea-Option 3 je Gerät auch mit
  Ausfallschutz, Rückfall auf A), `tests/house_manager.test.js` (Rolle je
  Adresse, Verbindungen je Adresse vergessen, B aus ohne Neustart, Abräumen,
  Absturz, gemeinsame Sperre, Tabelle neu) und `tests/live/house-lb-live.js`
  (CI-Job `house`): zwei Gateways, zwei Adressen, zwei Geräte – normal A/B
  verteilt; Festnetz weg → zwei NAT-Wege; Gateway 1 weg → Gateway 2 hält
  beide; zurück → nach der Wartezeit wieder A bei 1 und B bei 2;
  Lastverteilung aus; ausschalten.

  ```sh
  sudo unshare -nm node tests/live/house-live.js
  sudo unshare -nm env GC_LIVE_IPTABLES=iptables-legacy node tests/live/house-live.js
  sudo unshare -nm node tests/live/house-lb-live.js
  sudo unshare -nm env GC_LIVE_IPTABLES=iptables-legacy node tests/live/house-lb-live.js
  ```
