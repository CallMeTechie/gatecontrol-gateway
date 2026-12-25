# Funk: Zigbee, Bluetooth, Thread (Phase 3c, Schritt 2)

Der Server schaltet pro Gateway über `features.radio` im Config-Pull – in
GateControl unter Gateway › Funk:

```json
{ "zigbee": true | false | null, "stack": "deconz" | "zigbee2mqtt", "ble": true | false,
  "thread": true | false, "bleKeys": "<Stand der Sensor-Schlüssel>" | null,
  "sticks": [{ "id": "<feste Kennung>", "use": "zigbee" | "thread" | "none" }] }
```

`zigbee: null` (Standard) heißt automatisch: an, sobald ein deCONZ-Funkmodul
erkannt ist (wie bisher im Raspberry-Pi-Image) – „automatisch“ gilt nur für
deCONZ; mit `stack: "zigbee2mqtt"` läuft zigbee2mqtt, außer `zigbee` ist
`false`. Fehlt `features.radio` (älterer Server) oder ein Feld, gilt deCONZ
automatisch, Bluetooth und Thread aus. Capability `radio` (zigbee2mqtt, Thread
und Sensor-Schlüssel zusätzlich `radio-stacks`, Sticks von Hand festlegen
`radio-stick-assign`), Zustand in `telemetry.features.radio` (`stack`,
`sticks[].use`, `sticks[].choice`, `missing`, `zigbee` (mit `firmwareUpdate`), `zigbee2mqtt`, `ble`, `thread`, `touchlink`).
Touchlink und das Firmware-Update des Funkmoduls: Capabilities `radio-touchlink` und
`radio-firmware`; Zigbee-Diagnose, Kanalwechsel und Netzwerkkarte: `radio-diag`,
`radio-channel`, `radio-netmap` (Abschnitte unten).

**Ein Stick bedient genau einen Funk.** Ohne Wahl von Hand (Standard
„Automatisch“) bekommt zuerst Zigbee (der gewählte Dienst) einen Stick, dann
Thread einen anderen. zigbee2mqtt nimmt zuerst Sticks,
die deCONZ nicht spricht (reine Zigbee-Sticks vor Multi-Sticks), ConBee/RaspBee
erst zuletzt. Passt nur ein Stick, meldet Thread `stick_busy`. Welcher Stick
welchem Dienst dient, steht in `sticks[].use` (`deconz` | `zigbee2mqtt` |
`thread` | `null`). Welcher Dienst zu einem Stick passt, sagt die Erkennung
(`sticks[].deconz`, `sticks[].z2m` = Adapter `ember`/`zstack`/`deconz`,
`sticks[].thread` = kann mit RCP-Firmware Thread). Ob die Firmware des Sticks
zum Dienst passt (Zigbee-NCP oder OpenThread-RCP), sieht das Gateway nicht am
USB – GateControl zeigt dazu einen Hinweis.

### Sticks von Hand festlegen

In GateControl (Gateway › Funk › Funksticks) lässt sich je Stick wählen:
„Automatisch (Standard)“, „Zigbee“, „Thread“ oder „nicht verwenden“. Der Server
schickt nur die Sticks mit einer Wahl als `features.radio.sticks` (≤ 16, je
Kennung der erste Eintrag; `auto` steht nie darin). Ohne SSH: Das Gateway
schreibt Gerät und `major:minor` des gewählten Sticks in die Steuerdatei des
Dienstes (`zigbee.env`, `z2m.env`, `thread.env`), der Wächter legt genau diesen
Knoten an – an der Compose-Datei ändert sich nichts.

* **Feste Kennung** (`sticks[].id`, `sticks[].idKind`), nie die ttyACM-Nummer:
  Stick mit Seriennummer → sein Name in `/dev/serial/by-id`
  (`usb-<Hersteller>_<Produkt>_<Seriennummer>-if00`, bei usb-serial-Treibern
  `…-if00-port0`; sieht der Container `/dev/serial/by-id` nicht, baut das Gateway
  denselben Namen aus sysfs wie udev: Leerraum und unzulässige Zeichen → `_`),
  `idKind: serial`. Ohne brauchbare Seriennummer (keine, `0001`, nur ein Zeichen
  wiederholt, zwei Sticks mit derselben) → die USB-Buchse `port:1-1.2:1.0`
  (`idKind: port` – die Wahl gilt dann für die Buchse). RaspBee → `uart:ttyAMA0`.
  Kommt ein Stick nach dem Umstecken als `ttyACM3` wieder, folgt die
  Steuerdatei ihm.
* **Die Wahl von Hand geht vor.** „Automatisch“ verteilt nur Sticks ohne Wahl und
  nur an einen Funk, für den kein Stick von Hand festgelegt ist. Fehlt der von
  Hand gewählte Stick, wartet der Funk auf ihn (Zustand `stick_missing`, Liste
  `missing: [{ id, use }]`) und nimmt keinen anderen – zigbee2mqtt würde sonst
  ein neues Netz auf einem fremden Stick aufmachen. Mehrere Sticks für denselben
  Funk: der zuerst festgelegte, der eingesteckt ist (Reihenfolge der Einstellung).
* **„nicht verwenden“:** kein Dienst nimmt den Stick, auch deCONZ „automatisch“ nicht.
* **Hinweise statt Sperren** (`sticks[].note`): `second` (ein anderer Stick ist
  schon für diesen Funk festgelegt – dieser bleibt frei), `radio_off` (der
  gewählte Funk ist aus), `fit` (laut Erkennung passt der Stick nicht zum Dienst,
  z. B. deCONZ an einem Nicht-ConBee oder Thread an einem Stick, den die Erkennung
  nicht als RCP-fähig kennt – das Gateway nimmt ihn trotzdem, z. B. nach dem
  Umflashen), `no_adapter` (zigbee2mqtt kennt keinen Adapter für den Stick –
  Zustand `unsupported`, der Stick bleibt frei). Ob die Firmware passt, sieht das
  Gateway nicht; beendet sich der Dienst immer wieder, meldet er `error` wie bisher.
* `sticks[].choice` (`auto` | `zigbee` | `thread` | `none`) und `sticks[].use`
  (`deconz` | `zigbee2mqtt` | `thread` | `null`) sagen GateControl, was gewählt ist
  und was der Stick wirklich bedient.
* Ältere Gateways (ohne `radio-stick-assign`) übergehen `sticks` und teilen
  weiter automatisch zu; GateControl zeigt dann die Auswahl gesperrt mit einem
  Hinweis auf die Version.

| Teil | Wie | Zustand in `/state` |
|---|---|---|
| Erkennung | alle 30 s aus sysfs (im Container lesbar, keine Compose-Änderung nötig): `/sys/class/tty/tty{ACM,USB}*` → USB-Gerät (idVendor, idProduct, manufacturer, product), `/sys/class/bluetooth/hci*`; RaspBee auf der GPIO-Leiste aus `hardware.json` (Pi-Image, `gatecontrol-hwdetect`) | – |
| Zigbee an/aus | Steuerdatei `/gc-radio/zigbee.env` (`DEVICE=ttyACM0`, `DEV=166:0`, `BAUD=115200`, mit Alexa `WEB_PORT=80`) im tmpfs-Volume `radio-ctl`; der Wächter im Dienst `deconz` startet/beendet deCONZ und meldet sich in `/gc-radio/deconz.state` | `radio.json` (Wunsch für den nächsten Start des Pi), `radio-start` (Pi: Host soll den Container anlegen) |
| deCONZ | REST `http://127.0.0.1:8090` (mit Alexa Port 80): eigener Schlüssel (`POST /api`, zuerst mit der Werkseinstellung `delight`/`delight`, sonst nur wenn entsperrt), Status alle 60 s (Kanal, Firmware, Geräte je MAC), Anlernen `PUT /config {permitjoin}`, Entsperren `PUT /config {unlock: 60}` | `radio-deconz.json` (0600) |
| zigbee2mqtt | Steuerdatei `/gc-radio/z2m.env` (`DEVICE`, `DEV`, `ADAPTER`, `BAUD`, `MQTT_USER`, `MQTT_PASS`; 0600) – nur wenn der MQTT-Broker des Gateways läuft; Wächter im Dienst `zigbee2mqtt` → `/gc-radio/z2m.state`. Eigenes Konto `gc-zigbee2mqtt` am Broker (nur `zigbee2mqtt/#`), das Gateway liest `zigbee2mqtt/bridge/*` und die Gerätezustände | `radio-z2m.json` (Passwort + Hash, 0600) |
| Thread | Steuerdatei `/gc-radio/thread.env` (`DEVICE`, `DEV`, `BAUD`, `INFRA` = LAN-Schnittstelle); Wächter im Dienst `otbr` → `/gc-radio/otbr.state`; REST des Border Routers `http://127.0.0.1:8081` | – |
| Bluetooth | `gc-blescan` (statisches C-Programm im Image): HCI-Raw-Socket, **passiver** Scan, nur Werbepakete mit 16-bit-Service-Daten; Formate BTHome v2 (auch verschlüsselt), ATC1441, pvvx, MiBeacon (Klartext; v4/v5 verschlüsselt mit Bindkey). Bericht `POST /api/v1/gateway/radio/ble` (≤ 64 Sensoren, je Sensor `keyState`) bei Änderung höchstens alle 30 s, sonst alle 5 Min. | `radio-ble-keys.bin` (Schlüssel, verschlüsselt, 0600) |

Management-API (über den Tunnel, `X-Gateway-Token`):

| Route | Antwort |
|---|---|
| `POST /api/radio/status {}` | 200 `{ radio }` – frisch, mit bis zu 24 Bluetooth-Sensoren |
| `POST /api/radio/zigbee/pair { seconds? }` | 202; 400 (`seconds` 60…254); 409 `not_running` \| `key_needed`; 503 |
| `POST /api/radio/zigbee/unlock {}` | 202 – deCONZ nimmt 60 s lang neue Schlüssel an (Smart-Home-Plugin) |
| `POST /api/radio/zigbee/retry {}` | 202 – Schlüssel neu holen |
| `POST /api/radio/zigbee/remove { ieee }` | zigbee2mqtt: 202; 400; 404 `not_found`; 409 `not_running` – Gerät abmelden (`bridge/request/device/remove`) |
| `POST /api/radio/zigbee/set { ieee, set }` | zigbee2mqtt: 202; 400 (`invalid_request`: Gerät kann das nicht); 404; 409 – `set` `{ on, bri 0…100, ct, xy, hue 0…65535, sat 0…254, cover, pos }` → `zigbee2mqtt/<Name>/set`; ein Kanal `{ on, channel }` (→ `state_<Kanal>`), ein Thermostat `{ setpoint, mode, preset, boost, boost_time, window_detection, window_open }`; `{ ota: check \| update }` → `zigbee2mqtt/bridge/request/device/ota_update/…` |
| `POST /api/radio/zigbee/touchlink/scan {}` | 202; 409 `not_running` \| `key_needed` \| `busy` \| `firmware_update`; 503 – Touchlink-Suche (≈ 15 s, zigbee2mqtt bis 2 Min.), siehe „Touchlink“ |
| `POST /api/radio/zigbee/touchlink/result {}` | 200 `{ touchlink: { state, scannedAt, results[], last, error } }` |
| `POST /api/radio/zigbee/touchlink/identify { ieee }` | 202; 400; 404 `not_found` (nicht in der letzten Suche); 409 wie `scan` – Lampe blinken lassen |
| `POST /api/radio/zigbee/touchlink/reset { ieee }` | 202; 400; 404; 409 – Lampe auf Werkseinstellung, danach Anlernen 60 s von selbst |
| `POST /api/radio/zigbee/firmware/status { check? }` | 200 `{ firmware }` (wie `telemetry.features.radio.zigbee.firmwareUpdate`, dazu `backupList`) |
| `POST /api/radio/zigbee/firmware/update { version }` | 202; 400 (`version` nicht `0x` + 8 Hex); 409 `busy` \| `no_update` \| `not_running` \| `key_needed` \| `service_outdated` \| `no_flasher` \| `unknown_module` \| `not_deconz`; 503 – siehe „Firmware des Funkmoduls“ |
| `POST /api/radio/zigbee/backup/download { id }` | 200 `application/gzip` (`Cache-Control: no-store`); 400; 404 – Sicherung des Zigbee-Netzes (enthält den Netzschlüssel) |
| `POST /api/radio/thread/form { name? }` | 202; 409 `not_running` \| `has_network` – neues Thread-Netz (Rest zufällig) |
| `POST /api/radio/thread/join { dataset }` | 202; 400; 409 – aktiver Datensatz eines anderen Border Routers (TLV-Hex), nie im Log |
| `POST /api/radio/thread/dataset {}` | 200 `{ dataset }` (TLV-Hex, `Cache-Control: no-store`); 409 `not_running` \| `no_network` – für Matter-Controller, nie in der Telemetrie |

Mit `stack: "zigbee2mqtt"` antwortet `pair` über `zigbee2mqtt/bridge/request/permit_join`
(`{ time }`), `unlock` mit 409 (es gibt keinen deCONZ-Schlüssel). Während eines
Firmware-Updates sagen `pair`, `unlock` und Touchlink mit 409 `firmware_update` ab.

## Touchlink

Capability `radio-touchlink`. Holt eine Lampe aus einem anderen Zigbee-Netz (Hue-Bridge,
IKEA-Gateway …) ohne fünfmal Aus- und Einschalten: suchen → blinken lassen →
zurücksetzen → das Gateway öffnet das eigene Netz von selbst 60 s (`permitUntil` in
`zigbee` bzw. `zigbee2mqtt` wie bei „Anlernen“). Touchlink hat absichtlich eine sehr
kurze Reichweite (≈ 50 cm); es läuft immer nur eine Aktion.

| Stack | Suchen | Blinken / Zurücksetzen |
|---|---|---|
| deCONZ | `POST /api/<key>/touchlink/scan`, dann `GET …/touchlink/scan` bis `scanstate: idle` (deCONZ verlässt dafür kurz das eigene Netz) | `POST …/touchlink/<id>/identify` bzw. `…/reset` (`<id>` aus der Suche, nach außen nur die IEEE-Adresse); danach 8 s warten, dann Anlernen (bis zu 3 Versuche) |
| zigbee2mqtt | `bridge/request/touchlink/scan` (Antwort `data.found[{ ieee_address, channel }]`, Feld `transaction`) | `bridge/request/touchlink/identify` bzw. `…/factory_reset` mit `{ ieee_address, channel }` |

* **Treffer** (`results`, höchstens 16, stärkstes Signal zuerst, 30 Min. gültig):
  `{ ieee (aa:bb:…), channel, rssi, signal: strong|medium|weak|null, panId, factoryNew,
  own, manufacturer, model, name }`. RSSI/PAN-ID/factoryNew liefert nur deCONZ.
  `own: true` = die Lampe gehört schon zu diesem Gateway (in der Geräteliste oder gleiche
  PAN-ID) – GateControl blendet sie aus. Hersteller/Modell nur, wenn die Lampe im eigenen
  Netz bekannt ist, sonst Hersteller nur bei sicherer Adresse (Philips, OSRAM, LEDVANCE).
* **Zustand** `telemetry.features.radio.touchlink`: `{ state: idle|scanning|identifying|
  resetting, found, foreign, scannedAt, last: { action, ieee, ok, at, error? }, error:
  { code, at } }`; die Treffer selbst nur in `…/touchlink/result` und `POST /api/radio/status`
  (`touchlinkResult`). Fehlercodes: `busy` (deCONZ sucht schon), `timeout`, `z2m_error`,
  `reset_failed`, `pair_failed` (zurückgesetzt, aber Anlernen ging nicht auf).

## Firmware des Funkmoduls

Capability `radio-firmware`. Aktualisiert die Firmware von **RaspBee II, ConBee II und
ConBee III** (nur mit deCONZ). Andere Sticks (zigbee2mqtt): GateControl zeigt nur die
Version, die zigbee2mqtt meldet (`reason: not_deconz`).

* **Nur auf Knopfdruck.** Einmal am Tag (und wenn sich die Version ändert) vergleicht das
  Gateway die laufende Version (deCONZ `/config` `fwversion`) mit der neuesten geprüften
  aus `src/radio/zigbee-firmware.json` → `available: true`. Geschrieben wird nie von selbst.
* **Geprüfte Liste** `src/radio/zigbee-firmware.json`, wird mit den Releases gepflegt:
  je Modul Version, Datei, Download beim Hersteller (`https://deconz.dresden-elektronik.de/
  deconz-firmware/…`, nur HTTPS, nur dieser Host), Größe und SHA-256. Das Gateway lädt erst
  beim Update und schreibt nur eine Datei mit genau dieser Prüfsumme; nie eine ältere
  Version. Modul, Gerät und Plattform-Byte der Version müssen zusammenpassen (RaspBee II nur
  an ttyAMA, ConBee II an ttyACM, ConBee III an ttyUSB; Byte 0x07 bzw. 0x09) – sonst
  `unknown_module`.
* **Ablauf** (Auftrag auf dem Gateway, Stand in `/state/radio-firmware.json`, 0600):
  1. `backup`: `POST /config/export` → deCONZ schreibt `deCONZ.tar.gz` (Netzkonfiguration
     mit Netzschlüssel, `zll.db`); der Wächter reicht sie über `/gc-radio` durch, das
     Gateway legt sie in `/state/radio-backups/` ab (0600, die letzten 3, abrufbar über
     `…/backup/download`). Ohne Sicherung kein Update.
  2. `download`: Datei laden, Größe und SHA-256 prüfen (`/state/radio-fw/`).
  3. `stop` / `flash` / `start`: Auftrag `/gc-radio/fwjob.env` (`JOB`, `ACTION=flash`,
     `FILE`, `SHA256`) an den Wächter im Dienst `deconz`. Der prüft die Prüfsumme noch
     einmal, hält deCONZ an und schreibt mit **GCFFlasher** (`/usr/bin/GCFFlasher_internal`
     aus dem gepinnten deCONZ-Image, 4.12.1 in 2.33.2) auf genau das Gerät, das deCONZ
     benutzt (`-t 60 -d /dev/<tty> -f …`, nach 10 Min. abgebrochen); Ausgabe in
     `fwjob.log` (Fortschritt), Ergebnis in `fwjob.state`. Danach startet er deCONZ wieder.
  4. `check`: deCONZ wieder da, Version = Ziel, Kanal und PAN-ID unverändert, wie viele
     Geräte sind zurück (bis 2 Min. warten; Batteriegeräte melden sich oft später).
* **Fehler** (`job.error = { code, hint }`): `backup_failed`, `download_failed`,
  `checksum_mismatch`, `interrupted` (Neustart vor dem Schreiben – nichts verändert),
  `service_stopped`, `timeout`, `flash_failed` (deCONZ läuft mit der alten Firmware weiter,
  Hinweis `old_firmware_running`), `version_mismatch`, `network_changed` (Hinweis
  `restore_backup`), `module_not_responding` (Hinweis `power_cycle_then_retry`: Pi bzw.
  Stick 10 s stromlos, dann erneut aktualisieren – der Bootloader des Moduls bleibt aktiv,
  solange keine gültige Firmware drauf ist, GCFFlasher findet ihn dann wieder).
  Schlägt das Schreiben fehl, versucht es das Gateway **einmal** von selbst noch einmal;
  beim RaspBee II im Pi-Image vorher mit einem Reset über GPIO17 (siehe unten).
* **Neustart mitten im Auftrag:** vor dem Schreiben → `interrupted`; ab dem Schreiben
  prüft das Gateway nach dem Start, welche Version läuft, und schreibt bei Bedarf noch
  einmal (höchstens 2 Versuche insgesamt). Eine Firmware, die nicht mehr in der Liste des
  laufenden Releases steht, setzt es nie fort.
* **Sperren:** Während des Updates meldet `zigbee.state` `updating`; Anlernen, Entsperren
  und Touchlink antworten 409 `firmware_update`, ein zweites Update 409 `busy`. Die Sperre
  bei scharfem Hausalarm macht der Server.
* **Telemetrie** `telemetry.features.radio.zigbee.firmwareUpdate`: `{ module, installed,
  latest, available, checkedAt, canUpdate, reason, job: { id, state: running|done|failed,
  step: backup|download|stop|flash|start|check, progress (0–100 beim Schreiben), attempt,
  module, from, to, startedAt, finishedAt, backup, error: { code, hint }, result: { version,
  channel, sameChannel, sameNetwork, devicesBack, devicesTotal, durationS } }, backups,
  lastBackupAt }`. `reason` (warum gerade nicht): `not_running`, `key_needed`,
  `service_outdated` (Wächter ohne Firmware-Aufträge: Compose-Datei bzw. Pi-Image zu alt),
  `no_flasher`, `unknown_module`, `not_deconz`.
* **Wächter:** meldet seine Fähigkeiten in `/gc-radio/deconz.caps` (`fw1`, `flasher`);
  während des Schreibens steht `flash <tty>` in `deconz.state` (Healthcheck: gesund).
  Am Dienst ändert sich sonst nichts: dieselben drei tty-Majors, kein `privileged`, keine
  GPIO-Rechte.
* **RaspBee II, Reset über GPIO17 (nur Pi-Image):** GCFFlasher bringt ein Modul, das
  antwortet, über die serielle Schnittstelle in den Bootloader; den Reset-Pin braucht es
  nur, wenn die Firmware hängt. Der Container bekommt dafür keine Rechte (die
  GCFFlasher-Version im deCONZ-Image bräuchte libgpiod 1.x, das das Image nicht hat, und
  `/dev/gpiochip*` hat eine dynamische Major-Nummer). Stattdessen legt das Gateway vor dem
  zweiten Versuch `gateway-state/raspbee-reset` an → `gatecontrol-raspbee-reset.path` → der
  Host gibt mit `gpioset` (Paket `gpiod`) genau einen Puls auf Leitung 17 des Chips
  `pinctrl-*` (200 ms low) – nur wenn `gatecontrol-hwdetect` beim Start einen RaspBee auf
  `/dev/ttyAMA0` erkannt hat und die Leitung `GPIO17` heißt. Ergebnis in
  `gateway-state/raspbee-reset.done`. `hardware.json` meldet `raspbee_reset: true`.
* Auf echter Hardware prüfen: [radio-firmware-test.md](radio-firmware-test.md).

## Zigbee-Diagnose

Capabilities `radio-diag` (Note, Befunde, Geräte, Pi, WLAN, Zeitleiste), `radio-channel`
(Kanalvorschlag, geführter Kanalwechsel – nur deCONZ) und `radio-netmap` (Netzwerkkarte –
nur zigbee2mqtt). Gerechnet wird auf dem Gateway (`src/radio/diag/`); der Server zeigt es im
Reiter „Funk“ und macht daraus die Mitteilungen „Zigbee-Funk“.

**Was deCONZ nicht hergibt:** Signal je Gerät (LQI/RSSI), Nachbar-/Routingtabellen,
Energy-Scan der Zigbee-Kanäle, Sendeleistung, Wiederholungen. Die Diagnose arbeitet darum
mit dem, was die REST-Schnittstelle und der WebSocket liefern, und mit dem Pi selbst.

### Was das Gateway sammelt

* **Geräte** (alle 60 s aus `/lights` und `/sensors`, dazu in Echtzeit aus dem WebSocket):
  je MAC erreichbar (`state.reachable` bzw. `config.reachable`), **Aussetzer** (Wechsel
  erreichbar → nicht erreichbar; die erste Meldung nach dem Start zählt nicht), zuletzt
  gesehen (`lastseen`, `state.lastupdated`, WebSocket), üblicher Meldeabstand (Median der
  letzten 20 Abstände ≥ 30 s), Batterie, **Ausfälle** als Zeitspannen (von der ersten Meldung
  „nicht erreichbar“ bis „erreichbar“): **weg** ist ein Gerät erst ab **10 Minuten am Stück**,
  kürzere Ausfälle zählen als kurze Aussetzer (`short24h`: abgeschlossene Ausfälle unter
  10 Min. in 24 h), **Verlauf 7 Tage stündlich** (`history`: 168 Zeichen, älteste Stunde
  zuerst, `1` erreichbar, `0` in der Stunde weg – ein Ausfall von mindestens 10 Min. am
  Stück berührt sie –, `-` keine Daten). Router = Lampen/Steckdosen (`lights`), Endgerät = Sensoren;
  Batterie, wenn deCONZ eine meldet. Der Koordinator („Configuration tool“) steht als
  `coordinator` in der Liste.
* **WebSocket von deCONZ** (127.0.0.1, Port aus `/config` `websocketport`, Standard 8091 –
  bleibt 8091, auch wenn „Für Amazon Alexa freigeben“ den Webserver auf Port 80 legt). Nur
  lesen; verloren → neu verbinden (5 s bis 60 s). Nur solange deCONZ läuft.
* **Zeitleiste** (Ringpuffer **nur im Arbeitsspeicher**, 48 h, höchstens **5000** Einträge):
  `trigger` (Sensor-Auslöser: `buttonevent`, `presence`, `open`, `vibration`, `water`, `fire`,
  `alarm`, …), `state` (Lampe: `on`, `bri`, `ct`, `colormode`), `reach` (erreichbar ja/nein),
  `rule` (deCONZ-Regel ausgelöst: `lasttriggered` auf die Sekunde, Zähler `timestriggered`;
  nach jedem Auslöser fragt das Gateway die Regeln nach 2 s ab) und `cmd` (Befehle, die das
  Gateway selbst schickt – zigbee2mqtt „set“). Reine Messwerte (Temperatur, Strom …) kommen
  nicht hinein, damit 5000 Einträge für 48 h reichen. Der Server holt sie nur beim Ansehen.
* **deCONZ-Neustarts:** Zustandsdatei des Wächters (`/gc-radio/deconz.state` alle 5 s:
  `exit`, Container weg und wieder da) und der WebSocket (getrennt und wieder verbunden).
  Doppelte Meldungen derselben Sache innerhalb von 2 Min. zählen einmal; Neustarts, die das
  Gateway selbst auslöst (Alexa-Port, `zigbee.env` geändert), zählen nicht. **Funkmodul
  getrennt** (`/config` `rfconnected: false`) wird als `rf_lost` gemerkt.
* **deCONZ neu verbinden:** Ist das Funkmodul länger als **2 Minuten** getrennt, startet das
  Gateway deCONZ neu – neue Zeile `RESTART=<Unix-Sekunden>` in `/gc-radio/zigbee.env`; der
  Wächter startet deCONZ bei jeder Änderung der Datei neu (kein neuer Wächter nötig; die
  Zeile bleibt stehen, damit ein Neustart des Gateways deCONZ nicht erneut neu startet).
  Höchstens **3-mal in 24 h**, nicht während Firmware-Update, Kanalwechsel oder Touchlink;
  danach nur noch der Befund `rf_disconnected`. Ohne Wächter (Image startet deCONZ selbst):
  nur melden.
* **Pi** (nur lesen, keine zusätzlichen Container-Rechte):
  * **USB 3:** `/sys/bus/usb/devices/<port>/speed` ≥ 5000, ohne Hubs → `host.usb3: [{ name }]`
    (Produktname des Geräts); ohne USB im System `null`.
  * **Unterspannung:** `get_throttled` der Pi-Firmware (`/sys/devices/platform/soc/soc:firmware/
    get_throttled`, beim Pi 5 unter einem anderen `…firmware`-Knoten; Bit 0 = jetzt, Bit 16 =
    seit dem Start), sonst hwmon `rpi_volt` (`in0_lcrit_alarm`). Gezählt wird jeder neue
    Beginn (Abfrage alle 60 s, 7 Tage). Fehlt beides (andere Rechner, alte Kernel):
    `host.undervoltage: null` = **nicht messbar**. Ob die Pfade im Container auf jedem Pi
    sichtbar sind, ist am echten Gerät zu prüfen.
  * **Eigenes WLAN:** läuft das Heimnetz des Gateways über WLAN (`host.wifiUsed`), Band und
    Kanal der Verbindung (`iw dev <if> link` → `wifi.own`).
  * **WLAN der Umgebung:** etwa alle **6 h** – je Lauf mit **±60 Min. Zufallsversatz**
    (`wifiNext` in `/state/radio-diag.json`), damit der Scan, der das 2,4-GHz-Band am
    Funkmodul kurz stört, nicht jeden Tag zur selben Uhrzeit läuft – und auf Knopfdruck (höchstens 1-mal pro Minute) mit
    `iw dev <if> scan` (das Gateway hat NET_ADMIN schon); sucht NetworkManager gerade selbst
    („busy“), nimmt es dessen letzte Liste (`scan dump`). Bevorzugt das eingebaute WLAN;
    Schnittstellen im Monitor-Modus (Funk-Sensor `wlanwache`) fasst es nicht an,
    abgeschaltete schaltet es nicht ein (`no_wifi`, `reason: interface_down`). Nur 2,4 GHz,
    nur **Kanal, Breite (20/40) und Stärke** – Netznamen und Adressen stehen in der Ausgabe
    von `iw`, werden aber sofort verworfen, nie gespeichert und nie gemeldet.
* **Sicherung einmal pro Woche** (wie vor dem Firmware-Update: `POST /config/export`, Wächter
  reicht sie durch, `/state/radio-backups/`, 0600) – wenn die neueste älter als 7 Tage ist;
  zusammen mit den Sicherungen vor Firmware-Update und Kanalwechsel bleiben die **letzten 3**.
  Schlägt sie fehl, neuer Versuch nach 6 h. Braucht den Wächter mit Aufträgen (`fw1`).
* **Eigene Ereignisse des Gateways zählen nicht:** WLAN-Scan, Sicherung (wöchentlich und vor
  dem Kanalwechsel), deCONZ-Neustart (auch der gewollte, z. B. Alexa-Port) und die Zeit, in der
  das Funkmodul getrennt ist (`rf_lost` bis zur Wiederverbindung) – jeweils von Beginn bis
  Ende **±2 Min.** Ein Ausfall, der darin beginnt, ist kein Aussetzer (`flaps24h`, `short24h`)
  und macht im Verlauf keine `0`; die Befunde rechnen ohne ihn. Die Zeitleiste zeigt ihn
  trotzdem (`reach`).
* Was einen Neustart überstehen soll (Verlauf, Ausfälle, eigene Ereignisse, Neustarts,
  Unterspannung, letzte WLAN-Messung ohne Namen, nächster WLAN-Scan), liegt in
  `/state/radio-diag.json` (0600, ohne Gerätenamen), alle 15 Min. Ein Zustand einer älteren
  Fassung ohne Ausfälle wird aus Aussetzern und Rückkehr zusammengesetzt.

### Note und Befunde

Alle **15 Minuten** und auf Knopfdruck (`refresh: true`). Note = 100 − 15 je `bad` − 4 je
`warn` − 1 je `info` (mindestens 0); ab 80 gut, ab 50 mäßig, darunter schlecht. Befunde
`{ id, code, severity, devices?, params?, since? }` (Text und Empfehlung macht der Server):

| Code | Schwere | Wann | params |
|---|---|---|---|
| `router_nightly` | bad | Router an ≥ 4 der letzten 7 Tage zur selben Stunde weg (≥ 10 Min. am Stück) und die Ausfälle dauern **im Mittel ≥ 30 Min.** (Wandschalter?); Router mit demselben Muster (Beginn ≤ 1 h auseinander) = ein Befund | `from`, `to` ('HH:MM', Ortszeit: mittlerer Beginn und mittleres Ende), `days`, `minutes` (mittlere Dauer) |
| `router_flaky_daily` | warn | Router mit Ausfällen, die an ≥ 4 der letzten 7 Tage zur selben Stunde beginnen, aber kürzer sind (im Mittel < 30 Min., auch kurze Aussetzer unter 10 Min.): kurze Aussetzer täglich um …, eher schwache Funkverbindung; gruppiert wie `router_nightly` | `from`, `to`, `days`, `minutes` |
| `device_gone` | bad (Router) / warn (Batterie) | Router: nicht erreichbar und > 1 h nicht gesehen; Batteriegerät: länger als 2× üblicher Meldeabstand, mindestens 25 h. Nicht für Router mit `router_nightly` | `power`, `hours` |
| `flaps` | warn ≥ 3 / bad ≥ 6 | Aussetzer in 24 h (ohne eigene Ereignisse des Gateways) | `count` |
| `battery_flaps` | warn | Batterie ≤ 30 % und Aussetzer → zuerst Batterie tauschen | `battery`, `count` |
| `battery_low` | warn | Batterie ≤ 20 % | `battery` |
| `wifi_overlap` | warn | WLAN ≥ −70 dBm überdeckt den Zigbee-Kanal | `wifi`, `zigbee`, `best`, `signal` |
| `usb3` | warn | USB-3-Gerät eingesteckt | `name` |
| `undervoltage` | bad (jetzt) / warn | Unterspannung | `count`, `now` |
| `restarts` | info 2 / warn ≥ 3 / bad ≥ 5 | deCONZ-Neustarts in 7 Tagen | `count` |
| `rf_disconnected` | bad | Funkmodul gerade getrennt | `minutes` |
| `pi_location` | warn | ≥ 3 Geräte (≥ 30 %) mit Aussetzern, aber keine Störquelle | `count` |
| `channel_missing` | warn | Nachkontrolle nach dem Kanalwechsel: Geräte fehlen noch | `channel`, `count` |

Räume kennt nur das Smart-Home-Plugin: „Raum ohne Router“ (`no_router_room`) und „Kette läuft
am Server“ (`server_chain`) ergänzt der Server. Ebenso prüft der Server bei `router_nightly`, ob
andere Router im selben Raum in denselben Stunden erreichbar waren (`history`) – dann eher eine
schwache Funkverbindung als ein Wandschalter. `backup_restored` kann das Gateway nicht
erkennen (deCONZ sagt nicht, wann eine Sicherung eingespielt wurde) → `host.backupRestored: null`.

### Kanal

Zigbee-Kanal z liegt bei 2405 + 5·(z − 11) MHz (2 MHz breit); ein WLAN mit 20 MHz belegt
±11 MHz um 2407 + 5·Kanal, mit 40 MHz ±21 MHz um die verschobene Mitte. Voll überdeckt
zählt 1, die Flanke (5 MHz daneben) 0,3, gewichtet mit der Stärke (−50 dBm = 1, −90 dBm = 0);
Note je Kanal 0–100 (`why`: `free` | `wifi` | `wifi_strong`). Wählbar nur **11, 15, 20, 25**
(nur diese nimmt deCONZ an). Der aktuelle Kanal bleibt der Vorschlag, solange kein anderer
um ≥ 15 Punkte besser ist. Ohne WLAN-Messung kein Vorschlag (`best: null`). Andere Störer
(Babyphone, Mikrowelle, Funk-Kameras) sieht die Kanal-Ansicht nicht.

**Geführter Kanalwechsel** (nie automatisch; Stand in `/state/radio-channel.json`, 0600):
`at: now` oder `night` (nächstes 03:00 Ortszeit des Gateways).
1. `backup` – Sicherung (ohne Sicherung keine Änderung, `backup_failed`),
2. `announce` – `PUT /config { zigbeechannel }`: deCONZ sagt den Wechsel den Routern an,
3. `switch` – warten, bis deCONZ den neuen Kanal meldet (≤ 5 Min., sonst `not_switched`),
4. `verify` – Funkmodul wieder verbunden (≤ 3 Min., sonst `rf_not_back`),
5. `checking` – Nachkontrolle **24 h**: `followed` (seit dem Wechsel gesehen) / `missing`;
   nach 30 Min. ein Zwischenstand `report30 { at, missing }`; sind nach 30 Min. alle da,
   endet sie früher (`done`).
Rückweg = derselbe Wechsel zurück (auch während der Nachkontrolle). Abgelehnt (409):
`same`, `busy` (läuft schon / geplant / Sicherung / Touchlink), `firmware_update`,
`not_running`, `not_deconz` (zigbee2mqtt: nur Empfehlung), `service_outdated` (Wächter ohne
Aufträge). Während des Wechsels sagt das Gateway Firmware-Update und Touchlink ab. Neustart
des Gateways vor der Ansage → `interrupted` (nichts verändert), danach prüft es weiter.
Die **Hausalarm-Sperre prüft der Server**, bevor er den Auftrag schickt; ein für 03:00
geplanter Wechsel prüft sie nicht noch einmal. Batteriegeräte bekommen die Ansage nicht und
suchen den Kanal selbst – manche müssen neu gekoppelt werden.

### zigbee2mqtt

Signal je Gerät (`lqi` aus `linkquality`) und **Netzwerkkarte** auf Knopfdruck
(`bridge/request/networkmap { type: raw, routes: true }`, Antwort bis 2 Min.; höchstens alle
**10 Minuten**, sonst 409 `too_soon` mit `retryAfter`). Knoten `{ ieee, name, kind }`, Linien
`{ source, target, lqi, relationship, depth }`; `devices[].parent` aus der Karte (Endgerät
→ Router mit `relationship` 1). Kanalwechsel: nur Empfehlung.

### Management-API (über den Tunnel, `X-Gateway-Token`)

| Route | Antwort |
|---|---|
| `POST /api/radio/zigbee/diag { refresh? }` | 200 `{ diag: { at, stack, running, score, findings, devices, host, channel, wifi, wifiError, restarts, rules, channelJob } }` (ohne `refresh` der Stand ≤ 15 Min.), 503 ohne Zigbee |
| `POST /api/radio/zigbee/diag/wifi { rescan? }` | 200 `{ wifi: { at, iface, source, own, perChannel: [{ ch, count, strongest }], networks: [{ ch, width, signal }] } }`, 409 `{ error: no_wifi, reason }` |
| `POST /api/radio/zigbee/events { since?, ieee?, limit? }` | 200 `{ events: [{ t, kind, ieee?, rule?, value }] }` – `ieee` eine MAC/IEEE oder Liste (≤ 32), `limit` 1–2000 (Standard 500, die neuesten), `since` ISO oder ms |
| `POST /api/radio/zigbee/channel/plan {}` | 200 `{ current, best, allowed, why, scores: [{ ch, score, why, wifi }] }` |
| `POST /api/radio/zigbee/channel/change { channel, at? }` | 202 `{ job }`; 409 siehe oben; 400 bei anderem Kanal als 11/15/20/25 |
| `POST /api/radio/zigbee/channel/status {}` | 200 `{ job: { id, state: scheduled\|running\|checking\|done\|failed, step: backup\|announce\|switch\|verify, at, from, to, backup, startedAt, switchedAt, finishedAt, followed, missing, report30, error } \| null }` |
| `POST /api/radio/zigbee/channel/cancel {}` | 200 (nur geplant), sonst 409 `not_scheduled` |
| `POST /api/radio/zigbee/netmap {}` / `…/netmap/result {}` | 202; 409 `too_soon` (`retryAfter` s), `not_z2m`, `not_running`, `busy` / `{ netmap: { state, at, nodes, links, error } }` |

`diag.devices[]`: `{ mac, name, kind: router|end|coordinator, power: mains|battery, lastSeen,
reachable, flaps24h, battery, lqi (nur zigbee2mqtt), parent (nur zigbee2mqtt), interval (s),
history, state: ok|warn|bad, reasons[] }`. `diag.host`: `{ usb3, undervoltage: { now, count,
source } | null, wifiUsed, bluetooth: off|passive, rfConnected, rfSince, firmware,
firmwareCurrent, backupRestored: null, backups: [{ id, at }] }`. `diag.restarts`: `{ count7d,
last, lastReason: exit|rf_lost|auto_reconnect, upSince }` (`count7d` ohne `rf_lost`; `upSince`
seit dem letzten erkannten Neustart bzw. seit das Gateway deCONZ zuerst erreicht hat).
`diag.rules`: `[{ id, name, lastTriggered, count, status }]`.
Telemetrie: `features.radio.zigbee.diag = { score, findings, worst, at } | null`.

**Auf echter Hardware prüfen** (in Tests nur mit Attrappen): Pfad für Unterspannung im
Container (Pi 3/4/5), WLAN-Scan am Pi am Kabel (NetworkManager hält das WLAN an, aber
„disconnected“?), Kanalwechsel mit RaspBee II/ConBee (wie lange `switch` dauert, welche
Geräte folgen), `RESTART=` bei getrenntem Funkmodul, WebSocket-Ereignisse der echten Geräte.

## Für Amazon Alexa freigeben

Amazon Echo findet deCONZ-Geräte nur über die **Hue-Bridge-Emulation** von
deCONZ – und die verlangt den deCONZ-Webserver auf **Port 80** (deCONZ meldet sich
per SSDP/UPnP, UDP 1900, mit `http://<ip>:<port>/description.xml`; Alexa fragt nur
Port 80). Auf dem Pi hat Port 80 sonst die Einrichtungs-/Statusseite
(`GC_SETUP_ALT_PORT=80`). Der Schalter **„Für Amazon Alexa freigeben“** in
GateControl (Gateway › Funk, `features.radio.alexa`, Standard aus) tauscht das:

* **An:** zuerst gibt die Gateway-Seite Port 80 frei (sie bleibt unter
  `http://<ip>:8642` erreichbar und sagt das), dann schreibt das Gateway
  `WEB_PORT=80` in `/gc-radio/zigbee.env` und der Wächter startet deCONZ mit
  `DECONZ_WEB_PORT=80` neu (WebSocket bleibt 8091). Alle Zugriffe des Gateways auf
  deCONZ (Status, Anlernen, Entsperren, Firmware, Touchlink, Healthcheck des Dienstes)
  folgen dem Port in `zigbee.env`; die Telemetrie meldet ihn als
  `features.radio.zigbee.webPort`, GateControl stellt Phoscon-Links und die Route
  „Im Smart Home einbinden“ (LAN-Port 8090 ↔ 80) selbst um.
* **Aus:** deCONZ sofort zurück auf 8090, die Seite nimmt sich Port 80 wieder,
  sobald er frei ist (sie versucht es alle 15 s).
* **Neustart des Gateways:** steht in `zigbee.env` schon `WEB_PORT=80`, bleibt deCONZ
  dabei (kein Zwischenstopp auf 8090); die Seite findet Port 80 belegt und versucht
  es leise weiter, bis GateControl „aus“ sagt.
* **Nur mit deCONZ** (RaspBee/ConBee): mit zigbee2mqtt `reason: stack`, Zigbee aus
  `zigbee_off`. Der Wächter kann Port 80 nur mit `GC_DECONZ_WEB80=1` (Compose-Datei
  des Pi-Images, Fähigkeit `web80` in `deconz.caps`; das deCONZ-Image erlaubt
  Port 80 über `setcap CAP_NET_BIND_SERVICE` auf `/usr/bin/deCONZ`). Ältere
  Compose-Datei → `service_outdated` (kommt mit dem Host-Update ab 1.64.0).
  Docker auf anderen Linux-Rechnern und Proxmox-LXC melden die Capability
  `radio-alexa` nicht – dort gibt es den Schalter nicht (Port 80 gehört dort oft
  einem anderen Dienst; LXC hat keinen deCONZ-Dienst).
* Telemetrie `features.radio.zigbee.alexa`: `{ enabled, available, reason, state }`,
  `state` = `off` | `switching` | `active` | `unavailable`.

**In der Alexa-App:** Phoscon-Passwort muss gesetzt sein. Wer vorher ein anderes
Gateway in Alexa hatte, löscht dessen Geräte in der Alexa-App. Dann in GateControl
**„Alexa koppeln (60 s)“** (entsperrt deCONZ wie `POST /api/radio/zigbee/unlock`) bzw. in
Phoscon Einstellungen › Gateway › Erweitert › „App authentifizieren“ und innerhalb von
60 s in der Alexa-App **„Geräte suchen“**
(Echo legt sich mit `POST /api` einen eigenen Schlüssel an – das geht nur entsperrt).
Echo und Pi müssen im selben Netz (Subnetz, Multicast erlaubt) sein.

## Der deCONZ-Dienst

Ein Container kann keine anderen Container starten (kein Docker-Socket). Darum
läuft im Dienst `deconz` (`deconzcommunity/deconz`, gepinnt) statt deCONZ zuerst
ein kleiner Wächter – wie beim MQTT-Broker:

* Liegt `zigbee.env` vor, prüft er die Werte streng (`tty{ACM,USB,AMA}N`, Major
  166/188/204), legt mit `mknod` **genau diesen einen** Geräteknoten im eigenen
  `/dev` an und startet `/start.sh` des Images (exec deCONZ). Geänderte Datei →
  deCONZ neu, Datei weg → deCONZ aus, abgestürzt → nach 10 s neu.
* `device_cgroup_rules` erlaubt nur ttyACM (ConBee II), ttyUSB (ConBee III /
  ConBee) und ttyAMA (RaspBee). Kein `devices:` (das scheitert ohne Stick) und
  kein `/dev`-Bind – ein später eingesteckter Stick geht ohne neuen Container.
* Ohne `zigbee.env` läuft nur der Wächter (≈ 1 MB). Healthcheck prüft deCONZ nur,
  während es laufen soll.

| Plattform | Ohne SSH |
|---|---|
| Raspberry-Pi-Image (ab dieser Version) | `gatecontrol-start` nimmt `deconz` mit, wenn beim Start ein Modul antwortet oder `radio.json` Zigbee will. Wird Zigbee eingeschaltet, während der Container fehlt, legt das Gateway `radio-start` an → `gatecontrol-radio.path` → `docker compose up -d deconz`. `settings.txt` `ZIGBEE=` zählt nur noch bei „automatisch“. |
| ältere Pi-Images | deCONZ startet wie bisher vom Image (Profil `zigbee`); Anlernen, Status und Erkennung gehen, der Schalter nicht (Telemetrie `service: image`). |
| Synology, Linux | Den Dienst bringt die Compose-Datei aus GateControl mit, sobald das Gateway einen deCONZ-Stick meldet (einmal herunterladen, Projekt neu erstellen). In `docker-compose.example.yml` steht er im Profil `zigbee` (`docker compose --profile zigbee up -d`), damit ohne Stick niemand das ≈ 350-MB-Image lädt. USB-Sticks auf der Synology: kein Treiber nötig für ConBee II (cdc_acm); Bluetooth fehlt der NAS meist. |

## zigbee2mqtt

Für Sticks, die deCONZ nicht spricht: Sonoff ZBDongle-E (EFR32, Adapter
`ember`), ZBDongle-P und andere CC2652 (`zstack`), Home Assistant
SkyConnect/ZBT-1/ZBT-2 und SMLIGHT SLZB-07 (`ember`); ConBee/RaspBee gehen
auch (`deconz`). Dienst `zigbee2mqtt` (`koenkk/zigbee2mqtt`, gepinnt) mit
Wächter wie bei deCONZ: Er legt genau den einen Geräteknoten an, schreibt beim
ersten Start eine kleine `configuration.yaml` (ohne Weboberfläche, ohne Home
Assistant, Netzschlüssel `GENERATE`) ins Volume `z2m-data` und übergibt Gerät,
Adapter und MQTT-Zugang über Umgebungsvariablen (`ZIGBEE2MQTT_CONFIG_*`).

* **MQTT:** zigbee2mqtt spricht nur mit dem Broker des Gateways (127.0.0.1:1883).
  Der läuft, wenn in GateControl Edge und MQTT an sind; sonst meldet das Gateway
  `mqtt_off` (bzw. `mqtt_missing` ohne das Volume `edge-mqtt-conf`) und schreibt
  keine `z2m.env`. Das Konto `gc-zigbee2mqtt` legt das Gateway selbst an (ein
  gleichnamiges Konto vom Server wird übergangen); sein internes Konto liest
  `zigbee2mqtt/#`. `max_packet_size` des Brokers ist 4 MB (die Geräteliste
  `bridge/devices` ist mit vielen Geräten einige 100 KB), Edge-Teile senden weiter
  höchstens 256 KB.
* **Geräte:** aus `zigbee2mqtt/bridge/devices` (≤ 128, ohne Koordinator), Art
  (`light`, `plug`, `cover`, `sensor`, `remote`, `other`) und Fähigkeiten
  (`bri`, `ct`, `color: xy|hs`, `position`, `power`, `battery`) aus
  `definition.exposes`; Zustände aus `zigbee2mqtt/<Name>`
  mit denselben Wertnamen wie die Bluetooth-Sensoren (`temperature`, `humidity`,
  `opening` = `!contact`, `motion`, `moisture_wet` …) plus `on`, `bri` (0–100),
  `ct`, `pos`. Neu angelernte Geräte aus `bridge/event` (`device_joined`,
  `device_interview`) als `recent`.
* **Mehrere Kanäle** (2-/3-fach-Schalter: `exposes` vom Typ `switch`/`light`
  mit `endpoint` und `state_<endpoint>`): ab zwei Kanälen `caps.channels`
  (`["l1","l2"]`, höchstens 8, Namen `[a-z0-9_]{1,8}`) und `values.ch`
  (`{ l1: true, l2: false }`); `on` bleibt der erste Kanal. Geschaltet wird ein
  Kanal mit `set { on, channel }`; Helligkeit und Farbe nur für den ersten.
* **Thermostate** (`exposes` vom Typ `climate` mit
  `occupied_heating_setpoint` oder `current_heating_setpoint`): Art `climate`,
  `caps.setpoint { min, max, step }` (ohne Angabe 5–30 °C in 0,5-Schritten),
  `caps.modes` (aus `system_mode`: `off`, `heat`, `auto`, `cool`, `fan_only`,
  `dry`); Werte `temperature` (`local_temperature`), `setpoint`, `mode`,
  `heating` (`running_state`, sonst `pi_heating_demand > 0`), `valve`.
  `set { setpoint, mode }` – das Soll wird auf Grenzen und Schrittweite gebracht.
* **Preset, Boost, Fenster** (Capability `z2m-thermostat-ext`, im Heartbeat
  und im `hello` unter `gw.features`): nur, was das `exposes` des Thermostats
  nennt, sonst fehlen die Felder. Setzbar (Zugriffs-Bit 2) steht in `caps`:
  `presets` (Werte des Enums `preset`, `[a-z0-9_]{1,24}`, höchstens 16),
  `boost` (binär `boost_heating`, sonst `boost`), `boostTime { min, max, step,
  unit? }` (numerisch `boost_time`, nur mit Obergrenze), `windowDetection`
  (binär `window_detection`), `windowOpen` (binär `window_open`, z. B. Bosch
  BTH-RA für einen externen Kontakt). Werte (auch nur lesbare Felder):
  `preset`, `boost`, `boost_time`, `window_detection`, `window_open` (binär →
  `true`/`false` nach `value_on`/`value_off` des Geräts). Gesetzt mit
  `set { preset }`, `{ boost: true|false }`, `{ boost_time }` (auf Grenzen und
  Schritt gebracht), `{ window_detection: true|false }`, `{ window_open:
  true|false }` – auch zusammen mit `setpoint`/`mode`; was das Gerät nicht
  setzen kann, gibt 400 `invalid_request`.
* **OTA-Updates:** `caps.ota`, wenn die Definition `supports_ota` hat;
  `values.ota { state: idle|available|updating|scheduled, progress (ganze %),
  installed, latest, checked, error: check_failed|update_failed }` aus dem
  Feld `update` des Geräts (älter: `update_available`). `set { ota: "check" }`
  bzw. `"update"` geht an `bridge/request/device/ota_update/check|update`
  (`{ id: <IEEE> }`); die Antwort (`bridge/response/…`) setzt `checked` bzw.
  `error`. Während eines Updates geht ein Bericht je ganzem Prozent raus.
* **Bericht** `POST /api/v1/gateway/radio/zigbee { stack, reportedAt, devices }`
  bei Änderung höchstens alle 5 s, sonst alle 5 Min. Das Smart-Home-Plugin
  schaltet über den Server (`/api/radio/zigbee/set`).
* **Nicht dabei:** die Weboberfläche von zigbee2mqtt, Gruppen, Bindungen,
  Helligkeit/Farbe je Kanal eines mehrkanaligen Geräts, Zeitpläne von
  Thermostaten, geplante OTA-Updates
  (`ota_update/schedule`).

## Fensterkontakte für Edge-Teile

Capability `radio-contacts` (Heartbeat und `hello` unter `gw.features`). Damit ein
Edge-Teil – die Heizung des Smart-Home-Plugins – ein offenes Fenster auch ohne
Server erkennt, legt das Gateway den Zustand der Tür-/Fensterkontakte, die es
selbst hört, als gehaltene (retained) Nachrichten an seinen MQTT-Broker
(`src/radio/contacts.js`):

| Topic | Inhalt |
|---|---|
| `gatecontrol/contacts` | `{ v: 1, feature: "radio-contacts", sources: ["ble", "z2m"] }` – das Gateway liefert |
| `gatecontrol/contacts/ble-<MAC>` | Bluetooth (BTHome `window`/`door`/`opening`, z. B. Shelly BLU Door/Window): `{ open, since, seen }` |
| `gatecontrol/contacts/z2m-<IEEE>` | zigbee2mqtt (`contact`): `{ open, since, seen, online? }` |

`<MAC>` sind die zwölf Hex-Zeichen klein ohne Doppelpunkte, `<IEEE>` die 16 ohne
`0x` – wie die Kennungen `ble:<MAC>` / `z2m:<IEEE>` im Server. `open: true` heißt
offen, `since` seit wann (ms) dieser Zustand gilt, `seen` die letzte Meldung des
Kontakts (ms), `online` die availability von zigbee2mqtt (nur wenn sie gemeldet
wird). Bluetooth nur, solange Bluetooth an ist, zigbee2mqtt nur mit diesem Stack.

* Gesendet bei jeder Änderung von `open`/`online` (geprüft alle 2 s), sonst
  höchstens alle 10 Min. mit neuem `seen`; nach jedem neuen Verbindungsaufbau
  zum Broker alles noch einmal. Ein Kontakt, der 24 h nichts meldet, wird
  gelöscht (leere gehaltene Nachricht) – vorher nicht: ein Bluetooth-Kontakt,
  der nur bei Änderungen sendet, behält seinen letzten Zustand. Wie lange ein
  „offen“ gilt, entscheidet der Leser anhand von `seen`.
* Höchstens 128 Kontakte. Nur mit dem Edge-Volume (neue Compose-Datei), wie
  zigbee2mqtt; ohne Broker merkt sich das Gateway den Zustand und sendet,
  sobald er läuft.
* Lesen darf nur ein Edge-Teil, dem GateControl `gatecontrol/contacts/#`
  genehmigt hat (Pflicht- oder bestätigte optionale Fähigkeit, „Optionale
  Fähigkeiten“ in [edge.md](edge.md)); schreiben nur das Gateway (internes
  Konto, eigener Teil neben zigbee2mqtt).

## Thread (OpenThread Border Router)

Für einen Stick mit **RCP-Firmware** (OpenThread): SkyConnect/ZBT-1, ZBT-2,
ZBDongle-E, nRF52840. Dienst `otbr` (`openthread/otbr`, nur `latest`
veröffentlicht, darum per Digest gepinnt) mit Wächter: legt den Geräteknoten an
und startet den Border Router mit `--radio-url spinel+hdlc+uart:///dev/<tty>?uart-baudrate=<BAUD>`
und `-B <INFRA>` (die LAN-Schnittstelle des Gateways); REST nur an
`127.0.0.1:8081`, Weboberfläche nur an `127.0.0.1:8089`, mDNS (`_meshcop._udp`)
im LAN. Braucht `NET_ADMIN`/`NET_RAW` und `/dev/net/tun`, kein `privileged`.

* **Zustand** `telemetry.features.radio.thread`: `state` (`off`, `no_stick`,
  `stick_busy`, `no_lan`, `service_missing`, `starting`, `no_network`,
  `detached`, `running`, `error`), `role` (`leader`/`router`/`child`/…),
  `network` `{ name, channel, panId, extPanId }` (nie Netzschlüssel oder PSKc),
  `routers`, `forwarding` (IPv6-Weiterleitung am Host aus
  `/proc/sys/net/ipv6/conf/all/forwarding`).
* **Netz anlegen** (`thread/form`): `disable` → `PUT /node/dataset/active
  { networkName }` (Rest zufällig) → `enable`. **Beitreten** (`thread/join`):
  derselbe Weg mit dem TLV-Datensatz eines anderen Border Routers.
* **Matter über Thread:** Das Gateway stellt den Border Router; was fehlt, ist
  ein Matter-Controller (Apple Home, Google Home, Home Assistant mit
  Matter-Server …), der Geräte aufnimmt. Er braucht den Datensatz
  (`thread/dataset`) – GateControl zeigt ihn auf Wunsch. Ohne IPv6-Weiterleitung
  am Host erreichen Controller im LAN die Thread-Geräte nicht (Hinweis in
  GateControl). Eigene Matter-Aufnahme gibt es in GateControl noch nicht.

## Verschlüsselte Bluetooth-Sensoren

* **BTHome v2** (Geräteinfo-Bit 0): AES-128-CCM, Schlüssel 16 Byte (32 Hex),
  4 Byte MIC; Nonce = MAC ‖ `D2 FC` ‖ Geräteinfo ‖ Zähler (4).
* **MiBeacon v4/v5** (Rahmen-Bit 3): AES-128-CCM mit dem Bindkey, AAD `0x11`;
  Nonce = MAC rückwärts ‖ Produkt-ID ‖ Zähler ‖ erweiterter Zähler. Ältere
  Verschlüsselung (v2/v3) → `keyState: unsupported`.
* Den Schlüssel gibt der Admin je Sensor in GateControl ein. Der Server
  speichert ihn verschlüsselt und nennt im Config-Pull nur den Stand
  (`features.radio.bleKeys`); bei geändertem Stand holt das Gateway
  `GET /api/v1/gateway/radio/ble/keys` → `{ rev, keys: { MAC: hex } }` (≤ 64),
  hält sie im Speicher und verschlüsselt in `/state/radio-ble-keys.bin` (0600,
  AES-256-GCM, Schlüssel per HKDF aus dem Gateway-Token – wie die Kamera-Zugänge).
  Nie im Log. Ohne Bluetooth (`ble: false`) werden die Schlüssel verworfen.
* Je Sensor `keyState`: `ok` (entschlüsselt), `no_key`, `wrong_key` (MIC passt
  nicht), `unsupported`. Geprüft mit den veröffentlichten Testvektoren von
  bthome-ble und xiaomi-ble (`tests/radio_stacks.test.js`).

## Raspberry-Pi-Image

`gateway-state/radio.json` enthält zusätzlich `stack`, `z2m`, `thread`;
`gatecontrol-start` nimmt `zigbee2mqtt` bzw. `otbr` mit, wenn `z2m`/`thread`
`true` sind, und entfernt sie sonst. Fehlt ein Container, während er laufen
soll, schreibt das Gateway `gateway-state/radio-start` mit
`{"services": ["zigbee2mqtt", "otbr"]}` (ohne `services`: deCONZ wie bisher);
`gatecontrol-radio` legt nur diese bekannten Dienste an.

## Bluetooth auf dem Raspberry Pi

Das Image legt Bluetooth auf den Mini-UART (`dtoverlay=miniuart-bt,krnbt=on`,
fester Kerntakt `core_freq = core_freq_min` je Modell), damit der RaspBee den
PL011-UART (`/dev/ttyAMA0`) behält **und** Bluetooth läuft. Ältere Images haben
`disable-bt` – dort hilft ein USB-Bluetooth-Stick (geht sofort) oder ein neues
Image. Der Scan braucht `NET_RAW`/`NET_ADMIN` und das Host-Netz – beides hat der
Gateway-Dienst schon; er verbindet sich mit keinem Gerät und sendet keine
Scan-Anfragen. Läuft am Host `bluetoothd` mit eigenem Scan, hört `gc-blescan` mit
(`mode: shared`).

## Regeln

* Nur Funkmodule von dresden elektronik spricht deCONZ. Andere Zigbee-Sticks
  werden erkannt und mit deCONZ als „nicht unterstützt“ gemeldet, „automatisch“ nie
  von deCONZ angesteuert – für sie gibt es zigbee2mqtt. Legt der Admin einen
  solchen Stick von Hand für deCONZ fest, nimmt das Gateway ihn mit dem Hinweis `fit`.
* Ein Stick, ein Dienst (siehe oben); von Hand festgelegt geht vor. Hinweise statt Sperren: Auf einem Pi 3 /
  Zero 2 W (≤ 1 GB) laufen zigbee2mqtt (≈ 120 MB) und der Border Router
  (≈ 60 MB) neben dem Gateway, GateControl weist auf den knappen Speicher hin.
* Der deCONZ-Schlüssel des Gateways bleibt in `/state` (0600); der Server sieht
  ihn nie. Das Smart-Home-Plugin holt seinen eigenen Schlüssel, nachdem der
  Server über `/api/radio/zigbee/unlock` entsperrt hat.
* Bluetooth-Sensoren sind Funk von irgendwem: nur bekannte Formate, Längen
  geprüft, Namen gekürzt, höchstens 64 Sensoren, nach 30 Min. ohne Paket vergessen.
  Welche Sensoren ins Smart Home dürfen, entscheidet der Admin am Server („Übernehmen“).
