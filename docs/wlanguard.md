# WLAN-Wächter (Hausalarm): Stufe 1 Ausfall-Wächter, Stufe 2 Funk-Sensor

Das Gateway merkt, wenn WLAN-Geräte wie Kameras vom Netz getrennt werden –
durch einen Deauth-Angriff, einen Störsender oder einen Stromausfall – und
meldet das dem Server. Der Server korreliert, speichert das Ereignisprotokoll
und schickt die Mitteilung im Thema „Hausalarm“. Vertrag (Felder, Stufen,
Push an die App): Server-Repo `docs/feature-wlan-guard.md`.

Läuft im Gateway-Prozess (`src/wlanguard/`), auf dem Pi-Image ebenso wie auf
der Synology oder einem anderen Docker-Host. **Keine neuen Container-Rechte**:
Nachbartabelle (`ip -j -4 neigh`) und die Unicast-ARP-Prüfung über eine
mDNS-Anfrage wie Anwesenheit und Netzwerk-Wächter, Ping über das `ping` des
Images mit dem vorhandenen `NET_RAW` (sonst TCP-Connect wie die
Internetqualität). Stufe 2 (Funk-Sensor `wlanwache` mit USB-WLAN-Stick) ist
ein eigener Dienst, siehe unten.

## Schalter

Der Server schickt im Config-Pull `features.wlanguard` – nur, solange der
Wächter auf diesem Gateway an ist (genau ein Gateway je Heimnetz):

```js
wlanguard: {
  enabled: true,
  watch: {
    devices: [{ mac: 'aa:bb:cc:00:00:11', tolerance: 'auto' | 'normal' | 'long', learnUntil: <epoch ms> }],  // ≤ 16
    minDown: 2,              // 1 … Zahl der Geräte
    intervalSec: 15,         // 10 … 60
    sensorGateway: null | { mac: 'aa:bb:cc:00:00:20' },   // Wächter auf der NAS: den Pi mit dem Sensor mitprüfen
  },
  sensor: { enabled, iface, bssids, channel, sensitivity, stations, scan, restart },  // Stufe 2, siehe unten
}
```

Fehlt es (älterer Server oder aus), ist der Wächter aus. Alle Werte werden
geprüft und begrenzt (`src/wlanguard/config.js`). Capability: `wlanguard`.

## Ablauf je Prüfung (alle `intervalSec`)

1. Eintrag der MAC in der Nachbartabelle **REACHABLE** → da.
2. Sonst die bekannte Adresse gezielt prüfen (Unicast-mDNS → der Kernel prüft
   per Unicast-ARP nach).
3. Sonst ein Ping (`-c 1`).
4. Der Router (Default-Gateway) wird jedes Mal mitgeprüft – Bezug für die
   Ursache („Router oder Strom“ / „Funkstörung oder Access Point“).

| Regel | Wert |
|---|---|
| Gerät „weg“ | 3 Prüfungen ohne Antwort (≈ 45 s), lange Toleranz 6 (≈ 90 s) |
| lange Toleranz | `tolerance: 'long'`, oder `auto` mit ≥ 2 Aussetzern in der Lernphase |
| Lernphase | bis `learnUntil` (7 Tage ab dem ersten Überwachen, vom Server) |
| Aussetzer | ≥ 1 Prüfung ohne Antwort, danach wieder da (zählt nur in der Lernphase; übersteht Neustarts) |
| Ausfall | ≥ `minDown` Geräte innerhalb von 60 s weg |
| Entwarnung | nach einem Ausfall alle Geräte 60 s lang wieder da |
| Sensor-Pi | 3 Prüfungen ohne Antwort → `sensor_down`, zurück → `sensor_up` |

## Bericht

`POST /api/v1/gateway/wlanguard` mit `{ events: [...] }` (≤ 100 je Anfrage),
Gateway-Token als Bearer. Ereignisse: `device_down`, `device_up`, `outage`
(beim Beginn und bei jeder Änderung der Liste), `clear`, `sensor_down`,
`sensor_up`, jeweils mit `id` (`<Start-ID>-<laufende Nummer>`) und `at`
(Epoch ms). Ein einzelnes Gerät geht als `device_down` an den Server, der es
nur ins Protokoll schreibt.

Kommt der Bericht nicht an (Internet weg), bleiben die Ereignisse im Puffer
`/state/wlanguard.json` (bis 500, übersteht den Neustart) und gehen später mit
derselben `id` – der Server wertet jede `id` nur einmal. Lehnt der Server die
Form ab (400), verwirft das Gateway sie. Fällt das Internet zu Hause aus, kann
das Gateway nicht warnen; dann meldet der Server nach Ablauf des Heartbeats
„Gateway offline“.

## Zustand (Heartbeat)

`telemetry.features.wlanguard`:

```js
{ enabled, running, lastRunAt, lastOkAt, lastError, intervalSec, watched, down, pending,
  router: { up },
  devices: [{ mac, state: 'up' | 'down' | 'unknown', since, misses, dropouts, learning, tolerance: 'normal' | 'long' }],
  sensorGateway: { mac, state } | null,
  sensor: { … } | null }   // Stufe 2, siehe unten
```

## Stufe 2: Funk-Sensor `wlanwache`

Nur Pi-Image (bzw. Linux mit passendem Stick und Treiber auf dem Host), nicht auf der Synology: DSM
hat keine WLAN-Treiber. Ein USB-WLAN-Stick lauscht **passiv** im Monitor-Modus auf **einem** Kanal –
dem des eigenen Access Points – und zählt Deauthentication- (12) und Disassociation-Frames (10), deren
BSSID (Adresse 3) eines der eigenen Netze ist. Zum Vergleich liest er die Beacons dieser BSSIDs
(normale Signalstärke des APs). **Gespeichert werden keine Frames und keine Inhalte**, nur Zähler,
Kanal und Signalstärke.

### Hardware

| Stick | Bänder | Treiber | |
|---|---|---|---|
| MediaTek **MT7601U** (USB-ID `148f:7601`) | 2,4 GHz | `mt7601u` im Kernel, Firmware `mt7601u.bin` (Paket `firmware-mediatek`) | Standard |
| MT7610U / MT7612U | 2,4 + 5 GHz | `mt76x0u` / `mt76x2u`, Firmware unter `mediatek/` | geht |
| RT5370, AR9271 | 2,4 GHz | `rt2800usb` (`rt2870.bin`, `firmware-misc-nonfree`), `ath9k_htc` (`htc_9271.fw`, `firmware-atheros`) | geht |
| Realtek außerhalb des Kernels (RTL8812AU …) | | | meiden – meist ohne Monitor-Modus |

Erkannt wird **jeder** USB-Stick, der laut `iw phy … info` Monitor-Modus kann; das eingebaute WLAN des
Pi (SDIO) zählt nie. Kein nexmon, kein gepinnter Kernel. Der Pi muss per **Ethernet** angebunden sein.

### Aufbau

```
 udev (Einstecken) ─► gatecontrol-wlan.service ─► gatecontrol-hwdetect --wlan ─► hardware.json (wlan, wlan_stick)
                                               └► docker compose up -d --no-deps wlanwache
 Gateway (Node) ── /gc-wlan/sensor.json ──► wlanwache (Node, Container) ── iw / ip link ──► Stick: Monitor, Kanal
               ◄── /gc-wlan/state.json ────                            ── gc-wlanwache (C) ◄── AF_PACKET
               ◄── /gc-wlan/events/*.json ─            (Zähler je Sekunde: B/D/S/T-Zeilen)
 Gateway ── POST /api/v1/gateway/wlanguard (deauth, channel, sensor_down, sensor_up) ──► Server
```

* **Dienst `wlanwache`** (`src/wlanwache/`): gleiches Image wie das Gateway, eigener Container, Befehl
  `node src/wlanwache/main.js`. Rechte: `cap_drop: ALL`, nur **`NET_ADMIN`** (Monitor-Modus und Kanal
  per nl80211: `iw`, `ip link`) und **`NET_RAW`** (AF_PACKET, nur lesen), `network_mode: host` (der
  Stick ist eine Schnittstelle des Hosts, kein Gerät unter `/dev`), `read_only`, `no-new-privileges`,
  keine `devices`, nicht privilegiert, `mem_limit 96m`, `pids_limit 32`. `rpi/check-config.sh` prüft
  das. Im Gateway-Prozess werden keine fremden Funkdaten gelesen.
* **`gc-wlanwache`** (`native/gc-wlanwache.c`, statisch im Dockerfile gebaut): liest Radiotap- und
  802.11-Kopfzeilen und gibt je Sekunde aus – `B` (Beacons je BSSID: Kanal, Anzahl, Signal, Netzname),
  `D` (Deauth/Disassoc je BSSID: Anzahl, davon an Broadcast, Signal, Grund), `S` (nur im Suchlauf, nur
  für die überwachten Geräte: „Gerät hängt an BSSID“), `T` (Ende der Sekunde). Frames mit falscher
  Prüfsumme fallen weg. Mit `-r datei.pcap` liest es eine Aufzeichnung (Tests).
* **Volume `wlan-ctl`** (tmpfs, `0700 root`): `sensor.json` vom Gateway, `state.json` und `events/`
  vom Dienst. Das Gateway holt die Ereignisse ab, puffert sie in `/state/wlansensor.json` (bis 500,
  übersteht den Neustart) und meldet sie mit fester `id` – der Server wertet jede `id` nur einmal.
* **Host**: `/etc/udev/rules.d/90-gatecontrol-wlanwache.rules` setzt USB-WLAN-Sticks im NetworkManager
  auf **unmanaged** (`NM_UNMANAGED=1`) und startet beim Einstecken `gatecontrol-wlan.service`.
  `gatecontrol-start` nimmt den Dienst mit, wenn ein Stick erkannt ist oder der Sensor in GateControl
  an ist (`gateway-state/wlan.json`); `gatecontrol-wlan.path` legt ihn auf Wunsch des Gateways an
  (`gateway-state/wlan-start`). `deploy/update.sh` zieht ihn mit dem Gateway-Image mit (auch beim
  Rollback). Firmware und `iw` sind im Image (`firmware-mediatek`, `firmware-atheros`,
  `firmware-misc-nonfree`, `iw`; `rpi/verify-image.sh` prüft `mt7601u.bin`).

### Einstellungen (`features.wlanguard.sensor`)

Unabhängig vom Ausfall-Wächter: der Sensor kann am Pi laufen, während der Wächter auf der NAS läuft.

```js
sensor: {
  enabled: true,
  iface: 'auto',                 // oder der Name der Schnittstelle
  bssids: ['aa:bb:cc:00:00:01'], // die eigenen Netze (≤ 16); leer = automatisch (Netze der überwachten Geräte)
  channel: 'follow',             // oder fester Kanal
  sensitivity: 'medium',         // low | medium | high
  stations: ['aa:bb:cc:00:00:11'], // überwachte Geräte, nur für die Suche nach den eigenen Netzen
  scan: 1765400000000,           // neue Kennung = „Neu suchen“
  restart: 0,                    // neue Kennung = „Sensor neu starten“ (ausgefallen: sofort ein neuer Versuch)
}
```

### Ablauf

| | |
|---|---|
| Häufung (10-s-Fenster, je BSSID) | `low` ≥ 50 Frames oder ≥ 20 an Broadcast · `medium` ≥ 20 oder ≥ 5 · `high` ≥ 8 oder ≥ 2 |
| Ereignis `deauth` | beim Beginn; solange die Häufung anhält höchstens alle 60 s mit den stärksten Werten; vorbei nach 30 s unter der Schwelle |
| Fälschung | Signal der Deauths ≥ 15 dB neben dem der Beacons derselben BSSID → `spoofed: true` (Hinweis, löst allein nichts aus) |
| Roaming | einzelne Deauths (Grund 3/8) bleiben unter jeder Schwelle |
| Kanal folgen (`follow`) | 60 s kein eigener Beacon auf dem Kanal → Beacon des APs auf einem Nachbarkanal (DS-Parameter) oder kurzer Suchlauf über alle Kanäle (400 ms je Kanal) → neu einstellen, Ereignis `channel { from, to }` |
| eigene Netze suchen | alle Kanäle nach Beacons, dann je Kanal 5 s die Datenframes der überwachten Geräte → Netze mit diesen Geräten, dazu gleicher Netzname und weitere Netze desselben APs. Fremde Netze werden nicht gemeldet |
| Watchdog | Stick abgezogen, `gc-wlanwache` hängt (15 s keine Sekunden-Zeile) oder endet, 2 min kein Beacon der eigenen BSSIDs → Neustart (Monitor-Modus neu), höchstens 3 Versuche, je 30 s Probe → `sensor_down { source: 'watchdog', reason: unplugged │ driver │ no_beacons │ monitor_failed }`; danach jede Minute ein Versuch; wieder gesund → `sensor_up` |
| Dienst weg | meldet `wlanwache` 2 min keinen Zustand (Container weg), meldet das Gateway selbst `sensor_down` (`reason: service`) |

### Zustand (Heartbeat)

`telemetry.features.wlanguard.sensor` (null ohne Stick und ohne eingeschalteten Sensor), Fähigkeit
`wlanguard-sensor`, solange ein Stick erkannt oder der Sensor eingeschaltet ist:

```js
{ state: 'running' | 'off' | 'unsuitable' | 'down', phase, chip: 'MT7601U', bands: '2.4', monitor: true,
  driver: 'kernel' | 'external', driverName, iface, since, lastSeen, restarts, reason, channel, follow,
  bssids, auto, networks: [{ bssid, ssid, band, channel, rssi, devices, own }], scannedAt, scanning, scan,
  flooding, deauthHour, sensitivity, threshold: { frames, broadcast, windowSec }, pending }
```

Die BSSIDs gehen nur an den Server; das Portal zeigt die Netze nach Name und Band.

### Test am Pi (sobald der Stick da ist)

1. Stick einstecken (am besten mit kurzem USB-Verlängerungskabel). `journalctl -u gatecontrol-wlan`
   zeigt „USB-WLAN-Stick erkannt: MT7601U (…, Monitor-Modus: ja)“, `docker ps` den Container
   `wlanwache`. `nmcli device` führt den Stick als „unmanaged“.
2. GateControl › Gateway › „WLAN-Wächter“: im Bereich „Funk-Sensor“ den Stick prüfen, einschalten,
   „Neu suchen“, Netz wählen (oder automatisch lassen), Empfindlichkeit wählen.
3. `docker logs wlanwache`: `settings`, danach keine Fehler; nach dem Suchlauf läuft der Sensor auf dem
   Kanal des Routers.
4. Watchdog prüfen: Stick abziehen → nach etwa 30–60 s „Funk-Sensor ausgefallen“ im Thema
   „Hausalarm“; wieder einstecken → Entwarnung.
5. Eine echte Deauth-Flut nur gegen das eigene Netz und nur, wenn das rechtlich erlaubt ist – sonst
   genügt der Watchdog-Test.
