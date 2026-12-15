# Zigbee-Firmware und Touchlink auf echter Hardware prüfen

Die Abläufe sind mit Attrappen getestet (`tests/radio_firmware.test.js`,
`tests/radio_touchlink.test.js`, `tests/radio_deconz_watcher.test.js`,
`rpi/tests/test-gatecontrol-raspbee-reset.sh`). Was nur echte Hardware zeigen kann,
steht hier. Bitte jeden Punkt einmal durchgehen, bevor GateControl die Knöpfe für alle
zeigt, und das Ergebnis im PR bzw. Issue festhalten.

Vorher: eine Sicherung in Phoscon anlegen und herunterladen (Einstellungen → Gateway →
Sicherungsoptionen). Testen mit einem Netz, auf das man notfalls verzichten kann.

## Benötigt

* Raspberry Pi 4 oder 5 mit dem GateControl-Image und **RaspBee II**
* ein **ConBee II** am USB (Pi-Image oder Linux/Synology mit neuer Compose-Datei)
* wenn möglich ein **ConBee III**
* eine Touchlink-fähige Lampe (Philips Hue, IKEA TRÅDFRI, Ledvance), die an einem anderen
  Netz hängt, und ein zigbee2mqtt-Stick (z. B. Sonoff ZBDongle-E)
* eine **ältere Firmware** auf dem Modul, damit ein Update angeboten wird – z. B. mit
  GCFFlasher von Hand `deCONZ_RaspBeeII_0x26720700.bin.GCF` bzw.
  `deCONZ_ConBeeII_0x26720700.bin.GCF` vom Hersteller schreiben (Anleitung von
  dresden elektronik), Version danach in Phoscon prüfen

## 1. Der Wächter kennt Firmware-Aufträge

Nach dem Update des Gateways (neue Compose-Datei bzw. neues Pi-Image):

```sh
docker exec gatecontrol-gateway-deconz-1 cat /gc-radio/deconz.caps    # fw1 + flasher
docker exec gatecontrol-gateway-deconz-1 /usr/bin/GCFFlasher_internal -l
```

`-l` muss das Modul zeigen (RaspBee: `/dev/ttyAMA0`, ConBee II: `/dev/ttyACM0`). In
GateControl steht in der Zigbee-Karte „Firmware-Update verfügbar“ mit der installierten
und der neuen Version (`firmwareUpdate.available: true`, `reason: null`).

## 2. Firmware-Update RaspBee II (Pi-Image)

1. In GateControl „Firmware aktualisieren …“ → „Jetzt aktualisieren“.
2. Beobachten: `docker logs -f gatecontrol-gateway-gateway-1` (Schritte backup → download →
   flash → check) und `docker exec … cat /gc-radio/fwjob.log` (GCFFlasher-Ausgabe).
3. Erwartet:
   * `fwjob.log` enthält `command UART reset done` (bzw. `query bootloader id V3`),
     `bootloader version 0x…`, Fortschritt bis 100 % und `firmware successful written`.
     **Kein GPIO nötig** – der Reset läuft über die serielle Schnittstelle. Steht dort
     `RaspBee reset failed`, ist das in Ordnung, solange es danach weitergeht.
   * deCONZ läuft danach von selbst wieder, Phoscon zeigt die neue Version, Kanal und
     Netz sind gleich, Lampen schalten wieder (Batteriegeräte nach einigen Minuten).
   * `firmwareUpdate.job.state: done`, `result.sameChannel/sameNetwork: true`.
   * Unter `/opt/gatecontrol-gateway/gateway-state/radio-backups/` liegt eine Sicherung
     (0600); „Sicherung herunterladen“ liefert dieselbe Datei, sie lässt sich in Phoscon
     einspielen (nur auf einem Test-Gateway ausprobieren).
4. Dauer notieren (Entwurf: ≈ 2 Min.).

## 3. Reset über GPIO17 (nur RaspBee II, Pi-Image)

Nur prüfen, ob der Host-Puls wirkt – nicht während eines Updates:

```sh
gpiodetect                       # Chip mit [pinctrl-…] muss dabei sein
gpioinfo -c gpiochip0 17         # Pi 4: "GPIO17"; Pi 5 je nach Kernel gpiochip0 oder gpiochip4
echo '{}' | sudo tee /opt/gatecontrol-gateway/gateway-state/raspbee-reset
journalctl -u gatecontrol-raspbee-reset -n 5
cat /opt/gatecontrol-gateway/gateway-state/raspbee-reset.done   # {"ok":true,…}
```

Erwartet: deCONZ verliert kurz die Verbindung zum Modul und verbindet sich nach einigen
Sekunden von selbst wieder (Phoscon: Gateway kurz „nicht verbunden“). Danach mit
`gpioinfo -c <chip> 17` prüfen, dass die Leitung frei ist (kein Verbraucher mehr).
Auf einem Pi 5 bitte zusätzlich festhalten, welcher Chip gewählt wurde.

## 4. Firmware-Update ConBee II (USB)

Wie 2. Zusätzlich prüfen, weil der ConBee II nach dem Reset neu am USB erscheint:

* `fwjob.log`: nach `command UART reset done` findet GCFFlasher den Bootloader wieder auf
  demselben `/dev/ttyACM0`. Erscheint der Stick als `ttyACM1` (z. B. weil noch etwas
  anderes `ttyACM0` belegt), schlägt der erste Versuch fehl – dann muss der zweite
  Versuch (nach der nächsten Erkennung) klappen. Bitte festhalten, was passiert.
* Am Ende `job.state: done`, deCONZ läuft mit der neuen Version.

## 5. Firmware-Update ConBee III

Wie 4. (FTDI, `/dev/ttyUSB0`, kein neues Erscheinen am USB). Festhalten, ob GCFFlasher den
Stick ohne GPIO in den Bootloader bekommt.

## 6. Fehlerfälle

* **Abbruch mitten im Schreiben:** während `fwjob.log` Fortschritt zeigt, den Pi hart
  ausschalten (Strom ziehen), wieder einschalten. Erwartet: das Gateway erkennt den
  unterbrochenen Auftrag (`radio: zigbee firmware update resumed after a restart`),
  GCFFlasher findet den Bootloader und schreibt noch einmal, am Ende `done`. Klappt das
  nicht: `module_not_responding` – dann von Hand mit GCFFlasher retten (Anleitung von
  dresden elektronik) und das Ergebnis melden.
* **Ohne Internet** (Router-Regel): `download_failed`, deCONZ läuft weiter.
* **deCONZ-Netz aus** (Phoscon: Netzwerk aus): `backup_failed`, nichts geschrieben.

## 7. Touchlink

Mit deCONZ und mit zigbee2mqtt jeweils:

1. Lampe aus dem anderen Netz höchstens 50 cm neben das Gateway/den Stick, einschalten.
2. „Lampe zurücksetzen (Touchlink) …“ → „Suchen“: die Lampe erscheint (deCONZ mit
   Signalstärke), Lampen dieses Gateways erscheinen nicht.
3. „Blinken lassen“: die richtige Lampe blinkt.
4. „Zurücksetzen“: die Lampe blinkt/geht aus und an; das Anlernen läuft schon
   (`permitUntil` ≈ 60 s), die Lampe erscheint danach in Smart Home.
5. deCONZ: Nach Suchen/Blinken/Zurücksetzen arbeitet das eigene Netz normal weiter
   (deCONZ verlässt es dafür kurz). Festhalten, ob die 8 s Wartezeit nach
   Blinken/Zurücksetzen reichen und ob das Anlernen beim ersten Versuch aufgeht
   (sonst steht im Log `pairing after touchlink not yet possible`).
