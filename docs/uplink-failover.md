# Notleitung: Ersatz-Internet über einen LTE-/5G-Router

Fällt das Festnetz aus, hält das Gateway seine Verbindung zum Server über einen
beliebigen LTE- oder 5G-Router im Heimnetz (Ersatzrouter). Tunnel, Heartbeat,
Alarme und Config-Pull laufen weiter; das übrige Heimnetz bleibt unberührt.
Kommt das Festnetz zurück (3 Min. stabil), schaltet das Gateway zurück.

Vertrag (Felder, Ereignisse, Meldungen, Hausalarm, Portal): Server-Repo
`docs/feature-uplink-failover.md`. Anleitung für Admins: Handbuch des Servers,
Kapitel 8 „Notleitung“ (`docs/handbuch/08-notleitung.md`, englisch
`docs/guide/08-backup-line.md`). Vorab-Prüfung für Synology und Proxmox:
Server-Repo `docs/testprotokoll-notleitung.md`.

Code: `src/uplink/` – `config.js` (Eingabe prüfen), `net.js` (Argumente für
`ip`/`iptables`), `machine.js` (Zustandsautomat), `volume.js` (Datenzähler),
`platform.js` (Selbsttest), `probes.js` (Prüfungen mit fester Absenderadresse),
`pin.js` (gemerkte Server-Adressen, Notbetrieb), `uplink.js` (Manager).

## Standardmäßig aus, keine neuen Rechte

* Ohne `features.uplink` im Config-Pull (älterer Server oder ausgeschaltet)
  ändert das Gateway **nichts** am Netz: keine Adresse, keine Regel, kein Zähler.
* Es braucht nur `NET_ADMIN`, das der Tunnel ohnehin hat. Compose-Datei,
  Pi-Image (`rpi/`) und nativer Installer bleiben unverändert.
* Einzige Änderung beim Start: der **Selbsttest** (siehe unten) legt eine
  Prüfregel und eine Prüfroute an und löscht sie sofort wieder.

## Schalter (Config-Pull)

```js
features.uplink = {
  enabled: true,
  router: '192.0.2.1',      // Ersatzrouter (Admin-Eingabe)
  address: '192.0.2.254',   // eigene zweite Adresse (vom Server vergeben)
  prefix: 24,               // 16 … 30
  testIntervalMin: 30,      // 5 … 1440
  limitMb: 500,             // Monat, 0 = ohne Limit
  test: 0,                  // neue Kennung = „Jetzt testen“
}
```

Unpassende Werte (Adresse nicht im Netz des Routers, gleich, Netz- oder
Broadcast-Adresse) → aus, `telemetry.uplink.problem = 'bad_address'`.

## Was das Gateway einrichtet

| Was | Wann |
|---|---|
| zweite Adresse `<address>/<prefix>` auf der Schnittstelle des Heimnetzes | eingeschaltet |
| Tabelle 7302: Netz des Ersatzrouters + Default über ihn, Quelle `<address>` | eingeschaltet |
| Regel `from <address> lookup 7302` (Priorität 7302) – Testläufe | eingeschaltet |
| Regeln `to <Server-Adresse>` und `to <WireGuard-Endpunkt>` `lookup 7302` (7301) | nur im Notbetrieb |
| Regel `from <LAN-Adresse> to <Server> lookup main` (7300) – Festnetz-Prüfung | nur im Notbetrieb |
| WireGuard neu binden (`wg set gatecontrol0 listen-port 0 …`, siehe unten) | bei jedem Wechsel genau einmal, dazu bei neuer Config oder Neustart im Notbetrieb |
| Zähler-Ketten `GC_UPLINK_IN`/`GC_UPLINK_OUT` (iptables, filter) | eingeschaltet, wenn iptables geht |

Tabelle und Prioritäten: `GC_UPLINK_TABLE` (Standard 7302),
`GC_UPLINK_RULE_PRIO` (Standard 7300 → 7300/7301/7302). Die Main-Tabelle und
die Default-Route bleiben unberührt. Die zweite Adresse zählt **nicht** als LAN
(`discovery/lanInterfaces.excludeAddresses`): kein Scan, nicht in `lan_ip` /
`lan_subnets`.

**Neu binden:** WireGuard merkt sich die Absenderadresse des letzten Pakets, der
Kernel-Treiber wie wireguard-go, und bliebe sonst auf dem alten Weg. Ein
`wg set` je Wechsel erledigt drei Dinge: neuer freier Port (den gleichen
übergeht der Kernel-Treiber, und Pakete an die alte Adresse gälten dort noch),
Endpunkt wie bisher (vergisst die Absenderadresse), Keepalive aus und wieder an
(schickt sofort ein Paket, damit der Server den neuen Weg kennt). Schlüssel und
Sitzung bleiben, der Tunnel wird nicht neu gestartet. Der **lokale UDP-Port
wechselt dabei**; die Konfiguration des Gateways setzt keinen festen, und keine
Regel des Gateways hängt an ihm. Ein von Hand mit `wg set` gesetzter Port geht
beim ersten Wechsel verloren (wie bei jedem Neustart).

Im Notbetrieb liefert `dns.lookup` für den Namen des Servers die vorher
gemerkten Adressen (der Namensdienst des Heimrouters fällt oft mit aus).
Speedtest, Zwischenspeicher-Abgleich und Druckaufträge pausieren
(`pin.metered()`).

Ausschalten entfernt alles wieder. Die zuletzt gesetzten Werte stehen in
`/state/uplink.json`, damit auch nach einem Neustart aufgeräumt wird.

## Ablauf (Takt 10 s)

1. Prüfung „Festnetz“: TCP zum Server (Port der `serverUrl`) mit der
   LAN-Adresse als Quelle.
2. **3 Fehlschläge in Folge** (≈ 30 s) → Gegenprobe mit der zweiten Adresse.
   Geht sie, **umschalten** (Ereignis `failover` mit Ursache: Heimrouter
   antwortet auf Ping → `isp`, sonst `router`). Geht sie nicht, liegt es am
   Server: kein Umschalten, einmal `both_down`.
3. Im Notbetrieb jede Runde Festnetz und Ersatzleitung prüfen. Ersatzleitung
   3 × weg → `backup_down` (`lost`), wieder da → `backup_up`.
4. Festnetz **3 Min. ohne Unterbrechung** → zurückschalten (`restored` mit
   Dauer und verbrauchten Bytes). Höchstens **4 Wechsel je Stunde**: wäre das
   Zurückschalten der fünfte, bleibt das Gateway auf der Ersatzleitung und meldet
   einmal `unstable`.

Ein Neustart im Notbetrieb übernimmt den Zustand aus `/state/uplink.json`.

**Testlauf** (Normalbetrieb, alle `testIntervalMin`, beim Einschalten versetzt):
Ping zum Ersatzrouter mit der zweiten Adresse als Quelle (`ping -I`, sonst TCP
80/443/53), dann TLS-Abruf `GET /api/v1/gateway/uplink/test` von dieser Adresse.
2 Fehlschläge in Folge → `backup_down` (`router` | `server`), danach Erfolg →
`backup_up`. „Jetzt testen“ meldet das Ergebnis als `test`.

## Datenzähler und Limit

* iptables-Zähler: alles mit der zweiten Adresse als Quelle oder Ziel. Ohne
  iptables zählt das Gateway im Notbetrieb den WireGuard-Verkehr (`wg show
  transfer`) und schätzt einen Test mit 8 KB.
* Tag und Monat nach Ortszeit. Ab 80 % einmal `volume` `warn`, ab 100 % einmal
  `volume` `exhausted`: im Notbetrieb wird WireGuard über die Ersatzleitung
  gesperrt (DROP in `GC_UPLINK_OUT`), **Heartbeat und Alarme laufen weiter**.
  Testläufe ruhen bis zum Monatswechsel. Ein höheres Limit hebt die Sperre auf.

## Ereignisse an den Server

`POST /api/v1/gateway/uplink { events }` (≤ 50 je Bericht), Puffer bis 300 in
`/state/uplink.json`, jede `id` (`<boot>-<n>`) wirkt beim Server nur einmal.
Arten: `failover`, `restored`, `both_down`, `backup_down`, `backup_up`,
`unstable`, `volume`, `test`. Felder: Server-Repo
`docs/feature-uplink-failover.md` §5. **Nie Adressen.**

## Selbsttest und Fähigkeit

Beim Start: `wg show` (Tunnel da?), Prüfregel `from 192.0.2.254/32 lookup 7302`
und Prüfroute `unreachable 198.51.100.254/32 table 7302` anlegen und sofort
löschen (Dokumentationsbereiche, nie in Gebrauch), Schnittstelle des
Heimnetzes, `iptables -n -L OUTPUT`.

```js
telemetry.capabilities: [..., 'failover-uplink']        // nur bei bestandenem Selbsttest
telemetry.platformCheck.failoverUplink = { ok, reason, counter }
// reason: no_ip_tool | no_permission | no_policy_routing | no_lan | no_tunnel | not_tested
telemetry.uplink = { enabled, state, active, since, lostAt, cause, unstable, switchesHour,
                     backup: { state, reason, lastTestAt, lastTestOk, lastTestMs, nextTestAt },
                     bytes: { gwToday, gwMonth }, limitBytes, exhausted, counter, testIntervalMin,
                     testHandled, pending, problem }      // nie Adressen
```

`platformCheck` ist die gemeinsame Grundlage der späteren Schritte (DHCP,
Router-Adresse, Haus-Failover). Schritt 2 ergänzt `routing`, `vip`, `dhcp`,
`dhcpServers` und „Erneut prüfen“: [platform-check.md](platform-check.md).
Prüfregel und Prüfroute werden in `try/finally` gelöscht, Reste eines
Absturzes räumt der nächste Lauf weg.

## Plattformen

| Plattform | Erwartung | Hinweis |
|---|---|---|
| Pi-Image | ja | `rpi/check-config.sh` unverändert |
| Linux mit Docker (Host-Netz) | ja | wie der Tunnel |
| Synology DSM 7.2 | wahrscheinlich | zweite Adresse erprobt, Policy-Routing per Testprotokoll prüfen; mit Open vSwitch auf `ovs_eth0`; DSM-Firewall beachten |
| Proxmox LXC (nativ) | wahrscheinlich | Proxmox-Firewall „IP-Filter“ kann die zweite Adresse sperren |
| Docker Desktop | nein | kein Host-Netz |

Der Selbsttest entscheidet; das Portal zeigt den Grund.

## Grenzen (Schritt 1)

* Nur Variante „am Heimnetz-Switch“: die zweite Adresse liegt auf der
  vorhandenen Schnittstelle. Ein zweiter Netzwerkanschluss oder USB-Adapter für
  den Ersatzrouter kommt später.
* Nur IPv4.
* Nur der Weg des Gateways zum Server – kein Weiterleiten für andere Geräte,
  kein NAT, kein DHCP (spätere Schritte).
* Dienste des Gateways, die auf allen Adressen lauschen (DNS-Filter, MQTT), sind
  auch unter der zweiten Adresse erreichbar – wie unter der LAN-Adresse.

## Haus-Failover (Schritt 5)

Das Haus-Failover ([house-failover.md](house-failover.md)) folgt dem Weg
dieses Gateways: ist die Notleitung eingerichtet und aktiv
(`houseView()`), leitet das Gateway, das die Router-Adresse hält, die
ausgewählten Geräte über den Ersatzrouter (eigene Tabelle 7310, MASQUERADE
auf die zweite Adresse). Seine Ereignisse (`house_role`, `house_path`,
`house_volume`) gehen mit diesem Bericht (`pushEvent`). Der Topf „Geräte“
steht neben dem der Gateways: `telemetry.uplink.bytes.devToday` /
`devMonth`. Das Limit der Notleitung (`limitMb`) gilt weiter nur für den
eigenen Verkehr der Gateways und sperrt nie Heartbeat oder Alarme; die
Geräte haben ihre eigenen Grenzen.

