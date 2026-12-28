# Selbsttest „Was dieses Gateway kann“

Das Gateway prüft beim Start (also auch nach jedem Update) und auf „Erneut
prüfen“ im Portal, welche Bausteine der späteren Heimnetz-Schritte auf seiner
Plattform möglich sind – Weiterleiten mit NAT, eine schwebende Router-Adresse
(VRRP), ein DHCP-Server – und wer im Heimnetz heute Adressen vergibt. Es meldet
das im Heartbeat. **Der Selbsttest ändert nichts dauerhaft** und schaltet
nichts ein.

Vertrag (Telemetrie, Gründe, Hinweise, Admin-API, Portal): Server-Repo
`docs/feature-platform-check.md`. Anleitung für Admins: Handbuch des Servers,
Kapitel 8 „Was mein Gateway kann (Selbsttest)“. Prüfung von Hand: Server-Repo
`docs/testprotokoll-notleitung.md`, Schritte 9–13.

Baut auf dem Selbsttest der Notleitung auf (`src/uplink/platform.js`,
[uplink-failover.md](uplink-failover.md) „Selbsttest und Fähigkeit“): derselbe
Eintrag `telemetry.platformCheck`, dazu `routing`, `vip`, `dhcp`,
`dhcpServers`, (seit Schritt 3, [dhcp.md](dhcp.md)) `address` – hat dieses
Gateway eine feste Adresse im Heimnetz? – und (seit Schritt 4) `dhcpHa` – kann
dieses Gateway Partner im Ausfallschutz der Adressvergabe sein?

Code: `src/platform/` – `selftest.js` (Ablauf, „Erneut prüfen“, Telemetrie),
`guard.js` (Absicherung jeder Probe), `probes.js` (die Proben), `sys.js`
(liest Rechte, `/proc`, `/sys`), `dhcpWire.js` (DHCPINFORM bauen, Antworten
lesen).

## Telemetrie und Fähigkeit

```js
telemetry.capabilities: [..., 'platform-check']
telemetry.platformCheck = {
  failoverUplink: { ok, reason, counter },                               // Schritt 1
  routing: { ok, reason, hints, backend, forward, policy },
  vip:     { ok, reason, hints, keepalived, multicast },
  dhcp:    { ok, reason, hints, port67, kea },
  dhcpServers: { ok, reason, hints, method: 'inform', servers: [{ router, vendor }], count },
  address: { ok, reason: null|'dhcp'|'dhcp_client'|'no_lan', hints, mode, evidence },   // Schritt 3
  dhcpHa:  { ok, reason: null|'no_lan'|'no_hook'|'no_kea'|'service_update'|'hook_broken'|'port_busy'|'clock_skew'|'partner_unreachable'|'partner_tls',
             hints, hook, port: 'free'|'busy'|'own'|null, partner: 'none'|'ok'|'unreachable'|'tls'|'unknown',
             clock: 'ok'|'skew'|'unknown', clockSkewS, clockSource: 'partner'|'internet'|'cert_error'|null, detail },   // Schritt 4
}
telemetry.platformCheckRun = { at, durationMs, trigger: 'start'|'manual', handled, running, skipped }
```

`ok`: `true` geht, `false` geht nicht, `null` nicht prüfbar (bzw. bei
`dhcpServers`: `true` = geprüft). **Nie eine Adresse.**

Die Fähigkeiten `routing`, `vip`, `dhcp` meldet das Gateway erst in den
Schritten, die die Funktion auch ausführen – `dhcp` seit Schritt 3,
`dhcp-ha` seit Schritt 4 ([dhcp.md](dhcp.md)), `house-failover` seit
Schritt 5 ([house-failover.md](house-failover.md)): das Haus-Failover läuft
nur, wenn `routing` **und** `vip` bestanden sind. `house-lb` seit Schritt 6:
das Gateway kennt die Lastverteilung mit zwei Router-Adressen (gleiche
Voraussetzungen, keine weitere Prüfung). `platform-check` heißt nur: die
Einträge oben und „Erneut prüfen“ gibt es.

## Schalter (Config-Pull)

```js
features.platform_check = { run: 1765400000000 }   // neue Kennung = sofort alles neu prüfen (auch die Notleitung)
```

Fehlt es (älterer Server, nie gedrückt), läuft der Selbsttest nur beim Start.
Die zuletzt angenommene Kennung steht in `/state/platform-check.json`. Eine
Anfrage während eines Laufs startet danach einen weiteren.

## Ablauf

15 s nach dem Start, dann nur auf Anfrage:

1. **Reste wegräumen** (auch von einem Absturz mitten in einer Probe): Regel
   und Route der Prüftabelle, Prüfadresse, nft-Tabelle `gc_probe`, Prüfkette
   `GC_PROBE_NAT` (nur bei vorhandener nat-Tabelle), Prüfregel/-route der
   Notleitung.
2. Bei „Erneut prüfen“: Selbsttest der Notleitung.
3. Nacheinander `routing`, `vip`, `dhcp`, `dhcpServers`, `address` – jede in
   `runGuarded()` mit 20 s Zeitgrenze. Abgeschaltete (`GC_SELFTEST_SKIP`)
   → `{ ok: null, reason: 'skipped' }`.
4. Logzeile `platform check: done` mit dem Ergebnis je Baustein.

Prüfwerte: Tabelle/Priorität `7399` (`GC_PROBE_TABLE`, `GC_PROBE_RULE_PRIO`),
Adressen aus RFC 5737: Quelle `192.0.2.253/32`, Ziel `198.51.100.253/32`,
Prüfadresse `192.0.2.252/32`.

| Probe | Was sie tut | Was sie ändert (und sofort zurücknimmt) |
|---|---|---|
| `routing` | `ip_forward` lesen (+ `access(W_OK)`); `ip rule add from 192.0.2.253/32 lookup 7399`; `ip route add unreachable 198.51.100.253/32 table 7399`; `iptables -V`; MASQUERADE in der Prüfkette `GC_PROBE_NAT` der vorhandenen nat-Tabelle, sonst in der eigenen nft-Tabelle `gc_probe` (Kette ohne Hook); FORWARD-Policy lesen | Regel, Route, Kette bzw. nft-Tabelle |
| `vip` | `keepalived --version`; `CapEff` (`NET_RAW`); `ip addr add 192.0.2.252/32 dev <if> scope host` + anzeigen; Flag `MULTICAST`; VRRP-Gruppe `224.0.0.18` beitreten und verlassen; LXC/VM erkennen | Prüfadresse, Gruppenmitgliedschaft |
| `dhcp` | `kea-dhcp4 -V` (Kea ist seit Schritt 3 im Image); läuft die DHCP-Rolle schon, hält der eigene Kea Port 67 → `ok`, Hinweis `own_kea`, kein Binden; sonst `/proc/net/udp(6)` auf Port 67 lesen; UDP `0.0.0.0:67` binden, `SO_BROADCAST`, schließen; Flag `BROADCAST`; `NET_RAW` | offener Port für Millisekunden (keine Antwort an Geräte) |
| `address` | `ip -4 -o addr show dev <if>` (Flag `dynamic`, `valid_lft`), Port 68 in `/proc/net/udp` (zweimal im Abstand von 5 s), nativ die Netzwerk-Konfiguration (`/etc/network/interfaces`, systemd-networkd, NetworkManager, dhcpcd) | nichts (nur lesen) |
| `dhcpHa` | Dienst `dhcp` zu alt (`service_update`, nach dem Update nicht neu erstellt) bzw. ohne Hook; Hook-Ordner mit `libdhcp_ha.so` und `libdhcp_lease_cmds.so` (`/usr/lib/kea/hooks`, Debian-Pfade, `GC_KEA_HOOKS_DIR`); `kea-dhcp4 -V`; **`kea-dhcp4 -t`** mit einer Wegwerf-Konfiguration (HA-Hook, Wegwerf-Zertifikat im Temp-Ordner, Partner 192.0.2.254, keine Leases) – lädt die Bibliotheken; TCP `<LAN-Adresse>:8647` kurz binden; läuft der Ausfallschutz schon: kein `-t`, Port gehört dem eigenen Kea, **Partner** und **Uhrzeit** aus dem Herzschlag des Dienstes `dhcp` (`ha-heartbeat` über TLS); sonst Uhrzeit gegen den `Date`-Kopf einer Zeitquelle (wie die Einrichtungsseite), Grenze 10 s | Temp-Ordner (gelöscht), offener TCP-Port für Millisekunden |
| `dhcpServers` | Port 68 frei? Sonst nicht prüfbar. UDP `:68` binden, **ein DHCPINFORM** an die Broadcast-Adresse des Heimnetzes, 3 s auf Antworten warten; Server-Kennung = Default-Gateway? Hersteller aus `/proc/net/arp` + OUI-Liste | offener Port für 3 s; vergibt keine Adresse |

### Absicherung (`guard.js`)

* Änderungen nur über `ctx.change(bin, args, undoBin, undoArgs)`: der Rückbau
  wird **vor** dem Befehl gemerkt.
* Danach – fertig, Fehler, Zeitüberschreitung oder Abbruch – immer: abbrechen
  (`ctx.check()` wirft, keine neuen Befehle), laufende Befehle abwarten,
  Sockets schließen, Rückbau rückwärts. Fehler beim Rückbau („gibt es nicht
  mehr“) zählen nicht.
* Beim Beenden (`SIGTERM`, `src/index.js`) bricht `stop()` die laufende Probe ab
  und wartet ihren Rückbau ab (≤ 8 s).

### Was bewusst nicht passiert

* Kein `sysctl` – `ip_forward` wird nur gelesen.
* Keine iptables-nat- oder -filter-Tabelle anlegen (bei legacy blieben sie bis
  zum Neustart); ohne nat-Tabelle prüft eine eigene nft-Tabelle, die samt
  Verbindungsverfolgung wieder verschwindet.
* Kein VRRP-Paket, kein ARP, keepalived wird nicht gestartet.
* Kein DHCPDISCOVER/REQUEST, keine Antwort auf Anfragen, Port 68 nicht, wenn ein
  DHCP-Client des Hosts ihn hält.
* Keine Änderung an compose-Datei, Pi-Image, nativem Installer. Fehlt ein Recht
  (`NET_RAW`, `NET_BIND_SERVICE`, `NET_ADMIN`), ist das der Grund.


## iptables: nf_tables oder legacy

Notleitung (Datenlimit, Zähler), Haus-Failover und die Umleitung der Freigaben (Port 445) setzen ihre Regeln mit
`iptables`. Davon gibt es zwei Fassungen: *legacy* (x_tables) und die über *nf_tables*. Synology DSM und alte Kernel
können nur legacy, Raspberry Pi OS ab Kernel 6.18 und andere neue Kernel nur noch nf_tables. Das Image enthält beide.

Das Gateway wählt einmal beim Start (`src/platform/iptables.js`), bevor es Regeln setzt:

1. Welche Fassung nutzt der Host (Docker, Firewall)? Diese zuerst, denn ein ACCEPT in der einen hebt eine Policy
   DROP in der anderen nicht auf. Ohne Regeln des Hosts zuerst legacy.
2. Probe mit echten Regeln (DROP, ICMP, Zähler, MASQUERADE, REDIRECT) in der eigenen Kette `GC_PROBE_IPT` in `filter`
   und `nat`. Keine Kette springt sie an, sie wird sofort gelöscht. Scheitert die Probe, die andere Fassung.
3. In der anderen Fassung entfernt es nur eigene Ketten (`GC_HOUSE_…`, `GC_UPLINK_…`, `GC_EDGE`, `GC_PROBE_…`) und die
   Sprünge dorthin. Fremde Regeln bleiben.

Die Wahl steht im Protokoll (`iptables: backend chosen`) und in `/run/gc-iptables`. `/usr/local/bin/iptables` reicht
jeden Aufruf an die gewählte Fassung weiter, auch `docker exec … iptables -V`. `GC_IPTABLES=nft` oder `legacy` unter
`environment` in der Compose-Datei erzwingt eine. Leere Tabellen `filter` und `nat` können nach der Probe bestehen
bleiben. Kernel-Module lädt der Container nicht selbst; für nf_tables holt der Kernel sie bei Bedarf.

Geht keine der beiden, meldet `routing` `ok: false` mit `no_nat` bzw. `no_iptables`, und das Haus-Failover bleibt aus.
Nativ installiert (Proxmox-LXC) gilt das `iptables` der Distribution.

## Abschalten

`GC_SELFTEST_SKIP` (Umgebung, z. B. `gateway.env`): `routing`, `vip`, `dhcp`,
`dhcpServers` (auch `dhcp-servers`), `address`, `dhcpHa` (auch `dhcp-ha`), mehrere mit Komma, oder `all`. Der
Selbsttest der Notleitung bleibt.

## Tests

* `tests/platform_check.test.js`: jede Probe mit nachgebauten Befehlen,
  Sockets und Systemdateien; nach jedem Fall ist das nachgebaute Netz leer –
  auch bei Fehler, Zeitüberschreitung und Abbruch.
* `tests/live/platform-check-live.js` (CI-Job `platform-check`): gegen den
  echten Kernel in eigenem Netz- und Mount-Namensraum, mit iptables-nft,
  iptables-legacy und ohne nat-Tabelle, mit einem DHCP-Dienst im Netz und mit
  Abbruch zu verschiedenen Zeitpunkten. Vergleicht Regeln, Routen aller
  Tabellen, Adressen, iptables, nft und die geladenen Tabellen vorher/nachher.

  ```sh
  sudo unshare -nm node tests/live/platform-check-live.js
  sudo unshare -nm env GC_LIVE_IPTABLES=iptables-legacy node tests/live/platform-check-live.js
  sudo unshare -nm env GC_LIVE_NAT=absent node tests/live/platform-check-live.js
  ```
