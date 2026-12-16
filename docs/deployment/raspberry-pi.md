# Deployment: Raspberry Pi (fertiges Image)

> **Schritt-für-Schritt-Anleitung für Einsteiger:** das [GateControl-Handbuch](https://github.com/CallMeTechie/gatecontrol/tree/master/docs/handbuch) (Kapitel 3.3 „Raspberry Pi“, FAQ) · English: [user guide](https://github.com/CallMeTechie/gatecontrol/tree/master/docs/guide). Diese Seite ist die technische Ergänzung dazu.

Für den Raspberry Pi gibt es ein fertiges SD-Karten-Image: **Raspberry Pi OS
Lite (64 bit, Debian 13 „trixie“)** mit Docker, dem GateControl Home Gateway,
Auto-Update und – optional, automatisch erkannt – **deCONZ/Phoscon für das
Zigbee-Modul RaspBee II** (oder einen ConBee-USB-Stick).

Ein Gateway läuft **am LAN-Kabel**. Ablauf in Kurzform – je nach Modell:

**Pi mit LAN-Anschluss (Pi 5, 4, 3 B+)** – ohne Einrichtungsdatei:

1. Image mit dem Raspberry Pi Imager auf eine microSD-Karte schreiben.
2. Pi mit LAN-Kabel starten, im Heimnetz **`http://gatecontrol.local`** öffnen
   (sonst `http://<Adresse des Pi>:8642`) und **Serveradresse** und **Einrichtungscode**
   aus GateControl eingeben ([Einrichtungsseite](#ohne-gatewayenv-einrichtungsseite)).
3. Nach einigen Minuten ist das Gateway in GateControl „online“. Gerätename, Zeitzone,
   SSH-Schlüssel und „Zigbee aus“ aus dem Assistenten kommen mit der Kopplung
   ([Einstellungen aus GateControl](#einstellungen-aus-gatecontrol-ohne-einrichtungsdatei)).

**Pi Zero 2 W (WLAN)** – er hat keinen LAN-Anschluss:

1. Image schreiben.
2. `gatecontrol-setup.zip` aus GateControl (mit WLAN-Name und -Passwort) direkt auf die
   SD-Karte entpacken (Laufwerk `bootfs`).
3. Pi starten. Mit einem USB-LAN-Adapter geht auch der Weg ohne Datei.

Das **eingebaute WLAN** ist aus, solange es keine Verbindung trägt
([Eingebautes WLAN](#eingebautes-wlan)). Zeitzone und SSH-Zugang lassen sich außerdem
über [`settings.txt`](#settingstxt-wlan-zeitzone-ssh) festlegen.

Manuelle Installation auf einem vorhandenen Raspberry Pi OS: siehe
[Linux / Docker](linux-docker.md) und die [Tipps am Ende dieser Seite](#tipps-für-eigene-installationen).

---

## Hardware

| | Empfehlung |
|---|---|
| Modell | Raspberry Pi 3 B+, 4, 5, Zero 2 W (64-bit-fähig). Pi 1/2/Zero (32 bit) werden nicht unterstützt. |
| Speicher | gute **A1/A2-microSD-Karte** („Application Performance Class“, 16 GB oder mehr). Alternativ USB-SSD (siehe unten). |
| Netzwerk | **LAN-Kabel.** Nur der Pi Zero 2 W (kein LAN-Anschluss) läuft per WLAN – oder mit einem USB-LAN-Adapter (RTL8152/RTL8153, AX88179 u. a.; die Treiber `r8152`, `ax88179_178a`, `asix`, `cdc_ether` bringt der Raspberry-Pi-Kernel mit, NetworkManager holt die Adresse per DHCP). Das Gateway muss im selben L2-Netz wie die Zielgeräte hängen (Wake-on-LAN). |
| Zigbee | RaspBee II auf der GPIO-Leiste oder ConBee II/III am USB – optional. |

### Raspberry Pi 3 B+ (1 GB RAM)

Der 3 B+ reicht für Gateway + deCONZ, hat aber Grenzen:

- **RAM:** Gateway (Node.js) ≈ 60–90 MB, deCONZ ≈ 80–150 MB, Docker + System
  ≈ 150–200 MB, Edge-Container (untätig) ≈ 50 MB, MQTT-Broker ≈ 5–10 MB –
  zusammen rund 400–500 MB von 1 GB. Jeder laufende Edge-Teil eines Plugins
  kommt mit ≈ 30–50 MB dazu (Obergrenze je Teil: `memoryMb` aus dem Manifest,
  Standard 48 MB; der Edge-Container ist auf 512 MB, der Broker auf 128 MB
  begrenzt). Wer Edge nicht nutzt, spart die ≈ 55 MB mit `EDGE=off` in
  `settings.txt`. Das Image nutzt **zram**
  (komprimierter RAM-Swap) statt einer Swap-Datei auf der SD-Karte.
- **Ethernet** hängt beim 3 B+ am **USB-2-Bus**: realistisch **200–300 Mbit/s**
  Durchsatz. Für Fernzugriff auf Weboberflächen, RDP und Smart Home reicht das;
  große Dateiübertragungen sind langsamer als mit einem Pi 4/5 oder NAS.
- **USB-Boot:** Der 3 B+ startet ab Werk auch von USB-Massenspeichern. Das Image
  lässt sich genauso auf einen **USB-SSD-Stick** schreiben – dann ohne SD-Karte
  booten. Das schont die SD-Karte und ist deutlich schneller.
- Spätere Zusatzfunktionen des Gateways laufen grundsätzlich auch hier; bei
  schwacher Hardware gibt es einen Hinweis, aber kein Verbot.
- **Kameras** ([docs/cameras.md](../cameras.md)): ein Pi 3 B+ schafft eine Kamera mit
  Bewegungserkennung und Clips (Stream-Kopie, kein Umkodieren); GateControl zeigt das
  als Hinweis. Für mehrere Kameras besser ein Pi 4/5 oder die NAS.
- **Lokale KI** ([docs/local-ai.md](../local-ai.md)): mit 1 GB RAM passt kein Modell
  sinnvoll – GateControl zeigt das als Hinweis und empfiehlt einen vorhandenen
  KI-Server im Heimnetz (z. B. Ollama oder LM Studio auf einem PC), den der Pi
  nur weiterleitet. Auf einem Pi 4/5 mit 4–8 GB geht ein kleines Modell
  (Llama 3.2 1B/3B), langsam (wenige Wörter je Sekunde).

---

## 1. Image schreiben

Jedes Gateway-Release enthält – zum Herunterladen über ACTIV.8, den
Auslieferungsdienst des Herstellers, unter
`https://dl.activ8.dev/callmetechie/gatecontrol-gateway/<version>/<datei>`
(`latest` statt `<version>` = neueste Version; Liste aller Dateien in
[`stable/latest.json`](https://dl.activ8.dev/callmetechie/gatecontrol-gateway/stable/latest.json)):

| Datei | Inhalt |
|---|---|
| `gatecontrol-gateway-<version>-rpi-arm64.img.xz` | das Image (komprimiert) |
| `gatecontrol-gateway-<version>-rpi-arm64.img.xz.sha256` | Prüfsumme |
| `gatecontrol-gateway-<version>-rpi-arm64.img.xz.info` | Paketliste |
| `gatecontrol-rpi-imager.json` | Eintrag für den Raspberry Pi Imager (Variante A) |

> Das Image wird nach dem Docker-Release gebaut (rund eine Stunde). Fehlt es beim
> allerneuesten Release noch, das vorherige nehmen – das Gateway aktualisiert sich
> danach ohnehin selbst.

### Variante A (empfohlen): Imager mit GateControl-Liste – mit Benutzer, WLAN und SSH

Nur so lassen sich im Raspberry Pi Imager **Benutzer, Passwort, WLAN, SSH,
Zeitzone und Hostname** einstellen. Für eine einfach ausgewählte Image-Datei
(Variante B) bietet der Imager diese Einstellungen nicht an.

1. [Raspberry Pi Imager](https://www.raspberrypi.com/software/) 2.x starten.
2. **App-Optionen** (Zahnrad) → **Content Repository** → **Use custom URL**:
   ```
   https://dl.activ8.dev/callmetechie/gatecontrol-gateway/latest/gatecontrol-rpi-imager.json
   ```
   → **Apply & Restart**. Auch das Image selbst lädt der Imager über ACTIV.8
   (`…/gatecontrol-gateway/<version>/gatecontrol-gateway-<version>-rpi-arm64.img.xz`,
   eine Weiterleitung auf die Release-Datei).
3. Gerät wählen (z. B. Raspberry Pi 3), Betriebssystem **GateControl Gateway <version>**,
   Speicherkarte wählen.
4. In den Einstellungen mindestens einen **Benutzer mit Passwort** anlegen. Für
   Fernwartung **SSH aktivieren** (am besten mit öffentlichem Schlüssel), bei Bedarf
   WLAN eintragen.
5. Schreiben. Danach im Imager wieder das Standard-Repository einstellen, wenn du
   normale Raspberry-Pi-Images brauchst.

### Variante B: „Eigenes Image“

Imager → Betriebssystem → **Eigenes Image** → die `.img.xz` auswählen (oder ein
anderes Schreibprogramm). Dann gibt es **keine** Imager-Einstellungen:

- Das Gateway läuft trotzdem – per LAN-Kabel (Pi Zero 2 W: per WLAN über
  `WIFI_SSID`/`WIFI_PSK` in [`settings.txt`](#settingstxt-wlan-zeitzone-ssh)).
- **SSH ist aus**, es gibt **kein Standard-Passwort**. SSH-Zugang mit Schlüssel:
  `SSH_AUTHORIZED_KEY` in `settings.txt` (Benutzer `gcadmin`). Ein Benutzer mit Passwort
  wird sonst beim ersten Start am angeschlossenen Bildschirm mit Tastatur angelegt.
- Ohne Bildschirm: vor dem ersten Start auf der Boot-Partition die Datei
  `user-data` (cloud-init) anpassen – Beispiele stehen in der Datei.

---

## 2. Einrichtungsdateien auf die SD-Karte (Pi Zero 2 W, von Hand)

Ein Pi mit LAN-Anschluss braucht keine Datei: Er verbindet sich über die
[Einrichtungsseite](#ohne-gatewayenv-einrichtungsseite). Die Datei ist der Weg für den
Pi Zero 2 W (WLAN) und für die Einrichtung von Hand.

1. Die SD-Karte nach dem Schreiben am PC (neu) einstecken. Es erscheint das Laufwerk
   **`bootfs`** mit dem Ordner **`gatecontrol`**.
2. **Mit dem Einrichtungsassistenten** in GateControl: `gatecontrol-setup.zip` herunterladen
   und den Inhalt **direkt auf `bootfs`** entpacken (vorhandene Dateien ersetzen). Die ZIP
   enthält `gatecontrol/gateway.env` und `gatecontrol/settings.txt` (WLAN, Zeitzone, SSH …).
   WLAN-Passwort und SSH-Schlüssel erzeugt der Browser in die ZIP – sie gehen nicht an
   den Server.
3. **Von Hand:** das Gateway anlegen (GateControl → Gateways → „Gateway hinzufügen“ →
   „Raspberry Pi“), aus der `gatecontrol-setup.zip` nur die `gateway.env` nehmen (oder eine
   `gateway-<id>.env` aus dem bisherigen Token-Dialog) und in den Ordner
   **`bootfs/gatecontrol/`** kopieren. Der Name darf `gateway-<id>.env` bleiben oder
   `gateway.env` heißen. (Direkt nach `bootfs/` geht auch.) Optional
   `bootfs/gatecontrol/settings.txt` anpassen (siehe nächster Abschnitt).
4. Karte auswerfen, in den Pi stecken, Strom (Pi mit LAN-Anschluss: LAN-Kabel).

**Häufigster Fehler:** die ZIP in einen Unterordner entpackt (etwa
`bootfs/gatecontrol-setup/gatecontrol/gateway.env`). Dann findet der Pi nichts und zeigt
die Einrichtungsseite. Richtig ist `bootfs/gatecontrol/gateway.env` (oder direkt
`bootfs/gateway.env`).

**Datei und Code:** Jede neue `gateway.env` und jedes Einlösen eines Einrichtungscodes
erzeugt neue Zugangsschlüssel. Ein Code macht also eine vorher heruntergeladene Datei
ungültig; liegt sie danach noch auf der Karte, übernimmt der Pi beim nächsten Start den
alten Schlüssel. Das Herunterladen einer Datei lässt einen offenen Code gültig.

`gateway.env`, WLAN-Passwort und SSH-Schlüssel werden beim Start übernommen und sofort
von der SD-Karte gelöscht; bis dahin die Karte nicht herumliegen lassen.

### Ohne `gateway.env`: Einrichtungsseite

Der Standardweg für einen Pi mit LAN-Anschluss. Startet der Pi ohne `gateway.env`
(ganz ohne Dateien am LAN-Kabel, oder die Datei lag an der falschen Stelle), startet nur der Dienst `gateway` und zeigt seine
[Einrichtungsseite](../setup-page.md): im Browser im Heimnetz
**`http://gatecontrol.local`** öffnen (bzw. `http://<ip-des-pi>` oder Port 8642) und
**Serveradresse** und **Einrichtungscode** aus GateControl eingeben
(Gateways › Gateway hinzufügen). Der Pi heißt dafür `gatecontrol`, solange im Imager
oder in `settings.txt` kein anderer Name gesetzt ist – sonst gilt
`http://<name>.local`. Nach dem Verbinden starten die übrigen Dienste von selbst
(`gatecontrol-setup.path`); seinen Namen `gc-<Name des Gateways>` bekommt der Pi beim
nächsten Start. Die Adresse steht auch in `STATUS.txt` und am Bildschirm.

---

## settings.txt (WLAN, Zeitzone, SSH)

`bootfs/gatecontrol/settings.txt` – eine Zeile je Einstellung, `NAME=WERT` **ohne
Anführungszeichen**, `#` = Kommentar. UTF-8; Windows-Zeilenenden (CRLF) und BOM sind in
Ordnung. Gelesen bei jedem Start.

| Schlüssel | Werte | Wirkung |
|---|---|---|
| `HOSTNAME` | Buchstaben, Ziffern, `-` (max. 63) | Gerätename im Netz (siehe [Erster Start](#3-erster-start)) |
| `ZIGBEE` | `auto` \| `on` \| `off` | deCONZ-Erkennung (siehe [RaspBee II](#5-raspbee-ii-zigbee)) |
| `EDGE` | `on` \| `off`, Standard `on` | Edge-Container für Plugin-Teile im Heimnetz + lokaler MQTT-Broker ([docs/edge.md](../edge.md)); untätig, bis GateControl Edge/MQTT einschaltet |
| `TIMEZONE` | IANA-Name, z. B. `Europe/Berlin` | Zeitzone des Pi (und von deCONZ). Ohne Eintrag: `Europe/Berlin` bzw. Imager |
| `WIFI_SSID` | WLAN-Name, beliebige Zeichen (UTF-8, max. 32 Byte) | WLAN einrichten |
| `WIFI_PSK` | 8–63 Zeichen (ASCII) oder 64 Hex-Zeichen; leer = offenes Netz | WLAN-Passwort (WPA2-PSK; WPA2/WPA3-Mischbetrieb geht) |
| `WIFI_COUNTRY` | ISO-3166-Ländercode, Standard `DE` | Funk-Regulierung (Kanäle, Sendeleistung) |
| `WIFI_HIDDEN` | `0` \| `1` | `1` = verstecktes Netz (SSID wird nicht ausgestrahlt) |
| `SSH_AUTHORIZED_KEY` | eine Zeile aus `~/.ssh/id_ed25519.pub` (ed25519, ecdsa, RSA ≥ 3072 Bit) | SSH nur mit diesem Schlüssel, Benutzer `gcadmin` |
| `CACHE_DIR` | Ordner auf einem per `/etc/fstab` eingehängten Datenträger (z. B. USB-Platte) | Ordner des Zwischenspeichers ([docs/dns-cache.md](../dns-cache.md)); nur übernommen, wenn er beim Start existiert, sonst `/opt/gatecontrol-gateway/gateway-cache` |

Ungültige Werte (z. B. zu kurzes Passwort, unbekannte Zeitzone, falscher Schlüsseltyp)
werden in **`bootfs/gatecontrol/STATUS.txt`** und im Journal benannt (Status
„EINSTELLUNGEN MIT FEHLERN“); alles andere wird trotzdem übernommen, das Gateway startet.
Werte werden nie als Shell-Code ausgewertet.

### Einstellungen aus GateControl (ohne Einrichtungsdatei)

Was der Gateway-Assistent in Schritt 2 für einen Pi mit LAN-Anschluss wählt, speichert
GateControl und schreibt es in die `gateway.env`, die der Pi beim Einlösen des Codes
bekommt:

| Zeile der `gateway.env` | wird zu | Hinweis |
|---|---|---|
| `GC_HOSTNAME` | Hostname | wie bisher, nur ein eigener Name |
| `GC_PI_TIMEZONE` | `TIMEZONE` | |
| `GC_PI_ZIGBEE` | `ZIGBEE` | nur `off`; GateControl › Funk hat weiter Vorrang |
| `GC_PI_SSH_AUTHORIZED_KEY` | `SSH_AUTHORIZED_KEY` | Typ und Schlüssel, ohne Kommentar |

`gatecontrol-start` hängt sie an `bootfs/gatecontrol/settings.txt` an (Kommentar
„Aus GateControl …“) und ruft `gatecontrol-settings` und `gatecontrol-hwdetect` auf – sie
werden also genauso geprüft, in `STATUS.txt` gemeldet und (der SSH-Schlüssel) danach von
der Karte gelöscht wie von Hand eingetragene Werte. Ein Eintrag, den `settings.txt` schon
hat, bleibt (`ZIGBEE=auto` der Vorlage gilt als nicht gesetzt). Jeder Wert wird nur
einmal übernommen (Prüfsumme in `/var/lib/gatecontrol/env-settings.sha256`). Ältere
Images kennen nur `GC_HOSTNAME`.

### Eingebautes WLAN

Ein Gateway läuft am LAN-Kabel. Das eingebaute WLAN (der SDIO-Chip auf der Platine) ist
deshalb **aus, solange es keine Verbindung trägt**: `gatecontrol-settings` (früh im
Boot) und `gatecontrol-start` sperren es per rfkill (soft) und merken das für
`systemd-rfkill`. Bewusst kein `dtoverlay=disable-wifi`: Das bräuchte einen Neustart
und eine Änderung an `config.txt`, und ein späteres WLAN ließe sich nicht ohne Weiteres
wieder einschalten.

- **Nur das eingebaute WLAN:** Gesperrt wird jedes WLAN-Gerät, das nicht am USB hängt.
  USB-WLAN-Sticks (Funk-Sensor des [WLAN-Wächters](../wlanguard.md)) und Bluetooth
  (eigenes rfkill-Gerät, Anwesenheit und Funk) bleiben unberührt.
- **Bleibt an**, wenn das WLAN eine Verbindung trägt oder tragen soll: `WIFI_SSID` in
  `settings.txt` (Pi Zero 2 W), eine WLAN-Verbindung des NetworkManagers
  (`gatecontrol-wifi`, „preconfigured“ aus dem Imager) oder WLAN in netplan
  (cloud-init). Ein Pi, der heute per WLAN läuft, bleibt so nach einem Update online.
- **Bestand:** Meldet ein Pi mit LAN-Anschluss, dass er das Heimnetz über WLAN erreicht
  (Telemetrie `lan_wifi`), zeigt GateControl „WLAN-Betrieb wird nicht mehr unterstützt –
  bitte auf LAN umstellen“. Beim Pi Zero 2 W ist WLAN normal.

**Geheimnisse:** `WIFI_PSK` und `SSH_AUTHORIZED_KEY` werden nach dem Übernehmen aus
`settings.txt` auf der SD-Karte entfernt (die Zeile wird durch einen Hinweis-Kommentar
ersetzt, alles andere bleibt, damit `HOSTNAME`, `ZIGBEE` usw. weiter gelten). Auf dem Pi
liegt das WLAN-Passwort nur in der NetworkManager-Verbindung (`0600`, root).

### WLAN (Pi Zero 2 W; bei anderen Modellen nur Bestand)

WLAN ist der Weg des Pi Zero 2 W. Ein Pi mit LAN-Anschluss wird nicht mehr per WLAN
eingerichtet; ein bestehendes WLAN läuft weiter (siehe [Eingebautes WLAN](#eingebautes-wlan)).

- `gatecontrol-settings` legt die NetworkManager-Verbindung **`gatecontrol-wifi`** an
  (`/etc/NetworkManager/system-connections/gatecontrol-wifi.nmconnection`, `0600` root) und
  setzt das Funkland (`raspi-config nonint do_wifi_country`, entsperrt WLAN per rfkill).
- Das passiert **früh im Boot, vor NetworkManager** (`gatecontrol-settings.service`, vor
  `network-pre.target`). NetworkManager verbindet sich deshalb schon beim allerersten Start
  mit dem WLAN, und `gatecontrol-gateway` (wartet auf `network-online.target`, höchstens
  ca. 60 s) startet über WLAN – auch ohne Kabel.
- **LAN hat Vorrang:** Die WLAN-Verbindung hat Routen-Metrik 600, Ethernet 100. Steckt ein
  Kabel, läuft der Verkehr darüber; WLAN bleibt als Ersatz verbunden.
- **Neu einrichten:** eine neue `settings.txt` mit `WIFI_SSID` + `WIFI_PSK` ersetzt die
  Verbindung beim nächsten Start. Ohne `WIFI_PSK` (bei späteren Starts, nachdem es entfernt
  wurde) bleibt eine vorhandene Verbindung für dieselbe SSID unverändert; eine *neue* SSID
  ohne `WIFI_PSK`-Zeile gilt als offenes Netz.
- **WLAN entfernen:** `WIFI_SSID` aus `settings.txt` löschen und
  `sudo nmcli connection delete gatecontrol-wifi` (sonst bleibt die Verbindung bestehen).
- Reine WPA3-Netze (nur SAE, ohne WPA2-Mischbetrieb) und WPA-Enterprise werden über
  `settings.txt` nicht unterstützt – dafür den Imager (Variante A) oder `nmcli` nehmen.
- Im Imager eingetragenes WLAN funktioniert weiterhin; beide Verbindungen können
  nebeneinander bestehen.

### SSH

Mit `SSH_AUTHORIZED_KEY` (und nur dann) richtet `gatecontrol-settings` ein:

- Benutzer **`gcadmin`** (Gruppe `sudo`, `sudo` ohne Passwort über
  `/etc/sudoers.d/010_gatecontrol-gcadmin`), **ohne Passwort** (Passwort-Feld `*`, eine
  Passwort-Anmeldung ist unmöglich).
- `~gcadmin/.ssh/authorized_keys` = genau dieser Schlüssel (eine neue `settings.txt`
  ersetzt ihn). Eine Zeile mit dem Kommentar `gatecontrol:server` (GateControls Schlüssel,
  [Fernwartung per SSH](#fernwartung-per-ssh-gatecontrol-schlüssel)) bleibt dabei stehen.
- `sshd` nur mit Schlüssel: `/etc/ssh/sshd_config.d/01-gatecontrol.conf` mit
  `PubkeyAuthentication yes`, `PasswordAuthentication no`, `KbdInteractiveAuthentication no`,
  `PermitRootLogin no`, `AuthenticationMethods publickey`. Die Datei wird vor
  `50-cloud-init.conf` gelesen und gilt damit auch gegenüber Imager-Einstellungen – ein im
  Imager gesetztes **Passwort-Login per SSH ist danach aus**.
- `ssh.service` wird aktiviert und gestartet (Hostschlüssel werden bei Bedarf erzeugt).

Geprüft wird der Schlüssel streng: genau eine Zeile, Typ `ssh-ed25519`,
`ecdsa-sha2-nistp256/384/521` oder `ssh-rsa` mit mindestens 3072 Bit, keine Optionen
davor (`command=`, `from=` …), Typ und Schlüsseldaten müssen zusammenpassen
(`ssh-keygen -l`). In `STATUS.txt` steht danach nur der Fingerprint.

Anmelden: `ssh gcadmin@<hostname>.local` (bzw. die IP). Ohne `SSH_AUTHORIZED_KEY` bleibt
SSH aus wie bisher (oder wie im Imager eingestellt).

Von Hand wiederholen (z. B. nach dem Kopieren einer neuen `settings.txt` per SSH):
`sudo gatecontrol-settings`.

### Fernwartung per SSH (GateControl-Schlüssel)

Statt eines eigenen Schlüssels kann der Pi auch **GateControls SSH-Schlüssel** bekommen. Dann meldet
sich ein Administrator aus dem Portal an („Terminal öffnen“ auf der Gateway-Seite), immer durch den
WireGuard-Tunnel. Nichts davon liegt auf der SD-Karte: der Server schickt nur den **öffentlichen**
Schlüssel per Config-Pull (`features.ssh`, Teil des Config-Hash). Der private Schlüssel bleibt
verschlüsselt im Tresor des Servers. Eingeschaltet wird es im Portal: global unter
Einstellungen › Fernwartung, je Gateway im Tab „Funktionen“ (oder im Pi-Assistenten, Schritt 2 ›
Erweitert › „GateControl-Schlüssel verwenden“). Standardmäßig ist alles aus.

Ablauf auf dem Pi:

1. Der Gateway-Container (nicht root, read-only) schreibt den Wunsch nach
   `gateway-state/ssh.want` (KEY=VALUE: `enabled`, `from` = Hub-Adresse im VPN, `listen` = eigene
   VPN-Adresse, `key` = höchstens zwei `ssh-ed25519`-Zeilen) und legt `gateway-state/ssh-apply` an –
   nach jedem Start einmal (sshd lauscht auf der VPN-Adresse, die gibt es erst mit dem Tunnel),
   danach nur bei Änderung.
2. `gatecontrol-ssh.path` startet `gatecontrol-ssh.service` → Root-Skript
   **`/usr/local/sbin/gatecontrol-ssh`**. Es liest den Wunsch nie als Shell-Code, prüft jeden
   Schlüssel wie `SSH_AUTHORIZED_KEY` (hier nur `ssh-ed25519`, ohne Optionen) und die beiden
   IPv4-Adressen streng und schreibt **nur GateControls Zeile** in `~gcadmin/.ssh/authorized_keys` –
   mit festen Optionen, die das Skript selbst setzt:

   ```
   from="192.0.2.1",no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-user-rc ssh-ed25519 AAAA…BEISPIEL… gatecontrol:server
   ```

   Eigene Zeilen bleiben unverändert (verwaltet wird zeilenweise über den Kommentar).
3. `sshd` nur mit Schlüssel (`01-gatecontrol.conf` wie oben). Ist **kein eigener Schlüssel**
   eingetragen, lauscht sshd **nur auf der VPN-Adresse**
   (`/etc/ssh/sshd_config.d/02-gatecontrol-listen.conf`, `ListenAddress`). Kommt ein eigener
   Schlüssel dazu (`SSH_AUTHORIZED_KEY`), entfernt `gatecontrol-settings` diese Beschränkung wieder.
4. Ergebnis in `gateway-state/ssh-status` (ohne Geheimnisse): Host-Key-Fingerprint (ed25519),
   angewendete Schlüssel-Fingerprints, `sshd` an/aus, `listen` (`vpn`/`all`), Zahl der eigenen
   Schlüssel, Fehlercode. Das Gateway meldet das im Heartbeat
   (`telemetry.features.ssh`, Fähigkeit `ssh-remote`); der Server **pinnt den Host-Key** daraus.

Ausschalten (Gateway-Seite oder global) nimmt GateControls Zeile beim nächsten Config-Pull wieder
heraus; ohne eigenen Schlüssel schaltet das Skript sshd dann aus. War SSH schon vor GateControl an
(z. B. über den Imager), bleibt es an und ohne `ListenAddress`-Beschränkung.

Erneuern: Während einer Schlüssel-Erneuerung stehen kurz **zwei** GateControl-Zeilen in
`authorized_keys` (alt und neu). Sobald jedes eingeschaltete Gateway den neuen Fingerprint meldet,
löscht der Server den alten – der nächste Pull nimmt die alte Zeile heraus.

Von Hand prüfen:

```bash
sudo cat /opt/gatecontrol-gateway/gateway-state/ssh-status
journalctl -u gatecontrol-ssh -b
sudo cat ~gcadmin/.ssh/authorized_keys
```

| Fehlercode im Status | Bedeutung |
|---|---|
| `listen_missing` | Die VPN-Adresse liegt (noch) auf keiner Schnittstelle – Tunnel prüfen; der nächste Start wendet es erneut an |
| `key_invalid`, `want_invalid`, `from_invalid`, `listen_invalid` | Der Wunsch war ungültig – SSH über GateControl bleibt aus |
| `sshd_missing` | `openssh-server` fehlt (Proxmox-LXC: `apt-get install openssh-server`) |
| `sshd_config_failed` | `sshd -t` meldet einen Fehler – Konfiguration am Bildschirm prüfen |

**Proxmox-LXC (nativ):** Der Gateway-Dienst läuft dort als root und ruft dasselbe Skript direkt auf
(ohne Path-Unit). Es gilt **nur für den LXC**, nie für den Proxmox-Host. Lief SSH im LXC schon vorher,
ändert GateControl dessen globale Einstellungen nicht (gcadmin hat ohnehin kein Passwort).
**Docker und Synology:** Der Container darf den SSH-Zugang des Rechners nicht ändern – dort trägt man
GateControls öffentliche Zeile selbst ein (das Portal bietet „Zeile kopieren“ bzw. einmalig per
Passwort), die Fähigkeit `ssh-remote` wird nicht gemeldet.

---

## 3. Erster Start

Beim Start laufen drei Dienste:

| Dienst | Aufgabe |
|---|---|
| `gatecontrol-settings` | früh, vor NetworkManager: `settings.txt` – Zeitzone, WLAN, SSH; eingebautes WLAN aus, wenn es keine Verbindung trägt; Passwort/Schlüssel von der Karte entfernen |
| `gatecontrol-hwdetect` | vor Docker: Funkmodule erkennen (RaspBee II/ConBee), Hardware-Profil schreiben |
| `gatecontrol-gateway` | `gateway.env` übernehmen, Hostname setzen, Docker-Images laden, Stack starten |

Ablauf (bei jedem weiteren Start genauso, nur ohne Download):

1. Raspberry Pi OS richtet sich ein (Partition vergrößern, Imager-Einstellungen;
   1–2 automatische Neustarts sind normal).
2. Die `gateway.env` wird geprüft, nach `/opt/gatecontrol-gateway/config/gateway.env`
   übernommen (Rechte `0600`, root) und **von der FAT-Partition gelöscht** – ältere
   Kopien ebenso.
3. Einstellungen aus GateControl (`GC_PI_*` der env, siehe oben) nach `settings.txt`.
   Hostname: `HOSTNAME` aus `settings.txt` → `GC_HOSTNAME` aus der env → ein im
   Imager gesetzter Name bleibt → sonst `gc-<Name des Gateways>` (z. B. `gc-keller-pi`).
4. `ghcr.io/callmetechie/gatecontrol-gateway:latest` wird geladen und gestartet (auf
   einem 3 B+ dauert der erste Download einige Minuten). Ohne Netz versucht der
   Dienst es alle 30 s erneut.
5. Mit erkanntem RaspBee II/ConBee startet zusätzlich deCONZ (siehe unten).

Nach ca. 2–5 Minuten erscheint das Gateway in GateControl als „online“.

**Ohne `gateway.env`** startet nichts. Der Hinweis steht dann im Journal, auf der
Konsole/am Login-Prompt, beim SSH-Login und in **`bootfs/gatecontrol/STATUS.txt`**
(am PC lesbar). Ist die Datei ungültig (z. B. falsche Datei erwischt), wird sie nicht
verwendet, als `config/gateway.env.rejected` abgelegt, und der Status lautet „FEHLER“.

**Neu einrichten / anderes Gateway:** wieder eine `gateway.env` nach
`bootfs/gatecontrol/` kopieren und den Pi starten – die neue Datei ersetzt die alte,
der Gateway-Container wird neu erstellt. Per SSH geht es auch ohne Neustart:

```bash
sudo cp gateway-42.env /boot/firmware/gatecontrol/
sudo gatecontrol-start
```

---

## 4. Updates

| Was | Wie |
|---|---|
| **Gateway** | wie auf dem NAS: in GateControl beim Gateway **Update** klicken. Der Container schreibt das Flag `gateway-state/pending-update`; `gatecontrol-gateway-update.path` (sofort) bzw. `gatecontrol-gateway-update.timer` (alle 5 min als Sicherheitsnetz) starten `/opt/gatecontrol-gateway/update.sh` – Pull, Health-Check, bei Fehler Rollback auf das vorige Image. Details: [Auto-Update](../auto-update.md). Die Einrichtung aus der GateControl-Karte „Auto-Update einrichten“ ist im Image schon erledigt. |
| **Sicherheitsupdates OS** | `unattended-upgrades` spielt täglich die Debian-Sicherheitsupdates und neue Docker-Engine-Versionen ein. Docker läuft mit `live-restore`, die Container laufen dabei weiter. Kein automatischer Neustart. |
| **Kernel/Firmware** (Raspberry-Pi-Archiv) | nicht automatisch: gelegentlich `sudo apt update && sudo apt full-upgrade && sudo reboot`. Automatisch: in `/etc/apt/apt.conf.d/52gatecontrol-unattended-upgrades` die Zeile `"origin=Raspberry Pi Foundation,codename=${distro_codename},label=Raspberry Pi Foundation";` ergänzen. |
| **Host-Teile** (systemd-Units, `/usr/local/sbin/gatecontrol-*`, `update.sh`, `docker-compose.yml`) | kommen mit dem Gateway-Update: nach einem gelungenen Update holt `gatecontrol-host-update` sie aus dem neuen Gateway-Image (siehe [unten](#host-teile-mit-dem-update)). Pis mit einem Image vor 1.64.0 brauchen dafür **einmal** den [Nachrüst-Befehl](#nachrüsten-pi-mit-älterem-image). |
| **deCONZ** | Version steht fest in `docker-compose.yml` (Tag + Digest) und kommt mit den Host-Teilen. Von Hand geändert (`image:`-Zeile, dann `sudo gatecontrol-start`) gilt sie nur bis zum nächsten Update – die Compose-Datei gehört zu den Host-Teilen (die alte Fassung liegt danach in `/var/lib/gatecontrol/host-backup/`). |
| **Lokale KI (Ollama)** | wie deCONZ: Version fest im Image (Dienst `ki`). Der Dienst wird nur angelegt, wenn die lokale KI in GateControl eingeschaltet ist ([docs/local-ai.md](../local-ai.md)); die Modelle lädt GateControl. |
| **Kameras (ffmpeg)** | wie deCONZ: Version fest im Image (Dienst `kameras`), nur angelegt, wenn Kameras in GateControl eingeschaltet sind ([docs/cameras.md](../cameras.md)). Clips im Volume `cam-recordings` auf der SD-Karte. |
| **neues Image** | nicht nötig – ein laufender Pi bleibt über die Wege oben aktuell (ältere Images: einmal nachrüsten). |

### Host-Teile mit dem Update

Das Auto-Update tauscht nur Container. Was auf dem Pi selbst liegt, gehört zum Image:
systemd-Units (`/etc/systemd/system/gatecontrol-*`), die Skripte `/usr/local/sbin/gatecontrol-*`
und `/usr/local/lib/gatecontrol/*.sh`, `update.sh`, die Compose-Datei, die udev-Regel
des WLAN-Wächters, MOTD und Journal-Einstellung. Damit neue Funktionen mit Teilen auf
dem Pi (z. B. Fernwartung per SSH, Firmware-Update des RaspBee II) ohne neues Image
ankommen, liegen diese Teile ab 1.64.0 als **Host-Bundle** im Gateway-Image
(`/opt/rpi-host-bundle`: `manifest.json` mit Fassung, SHA-256 und Rechten je Datei,
Units, Paketliste).

Ablauf nach einem gelungenen Update (`update.sh` → `gatecontrol-host-update.service`,
läuft erst, wenn `update.sh` fertig ist):

1. Image = das des laufenden Containers `gateway`, per Image-ID; es muss aus
   `ghcr.io/callmetechie/gatecontrol-gateway` gezogen sein.
2. Das Bundle wird aus einem frisch angelegten, nie gestarteten Container dieses
   Images kopiert – also aus den unveränderlichen Image-Schichten. Der laufende
   Container kann nichts unterschieben.
3. Jede Datei muss auf der festen Liste von `gatecontrol-host-update` stehen, ihre
   Prüfsumme muss passen, symbolische Links sind verboten; eine neue Compose-Datei
   muss `docker compose config` bestehen. Sonst bleibt alles, wie es ist.
4. Nur geänderte Dateien werden gesichert (`/var/lib/gatecontrol/host-backup/`, die
   letzten drei) und atomar ersetzt; danach `systemctl daemon-reload`, neue Units
   wie im Image einschalten (bewusst ausgeschaltete bleiben aus), geänderte
   `.path`/`.timer` neu starten. Hat sich am Stack etwas geändert, startet
   `gatecontrol-gateway.service` neu – wie beim Booten – und der Container `gateway`
   muss gesund werden. Bei jedem Fehler kommt die alte Fassung vollständig zurück.
5. Fehlende Pakete aus der Paketliste installiert `apt-get` aus den eingerichteten
   Quellen; klappt das nicht (kein Netz), wird es beim nächsten Update wieder versucht.
6. Stand in `/var/lib/gatecontrol/host-bundle.json`; `gatecontrol-hwdetect --refresh`
   meldet ihn als `hardware.host_bundle` an GateControl (die serielle Schnittstelle
   bleibt dabei in Ruhe).

Nie angefasst: `settings.txt` und alles auf der Boot-Partition, `config/gateway.env`,
`gateway-state/`, `deconz/` (Zigbee-Kopplungen), Volumes, `/etc/docker`, apt-Quellen.
Von Hand: `sudo gatecontrol-host-update` (dasselbe, ohne neues Update).
Protokoll: `journalctl -u gatecontrol-host-update`.

### Nachrüsten: Pi mit älterem Image

Ein Pi mit einem Image vor 1.64.0 kennt den Host-Updater noch nicht. Statt neu zu
flashen genügt **einmal** dieser Befehl – an der Tastatur des Pi oder per SSH im
Heimnetz, als Benutzer mit `sudo`. Das Gateway muss vorher auf 1.64.0 oder neuer
aktualisiert sein (normales Update in GateControl):

<!-- nachruesten-befehl -->
```sh
sudo docker run --rm --pull never --network none --entrypoint cat "$(sudo docker inspect -f '{{.Image}}' gatecontrol-gateway-gateway-1)" /opt/rpi-host-bundle/nachruesten > ~/gc-nachruesten && sudo python3 -I ~/gc-nachruesten --nachruesten; rm -f ~/gc-nachruesten
```

Der Befehl lädt nichts aus dem Internet: er liest den Installer aus genau dem Image des
laufenden Gateway-Containers (per Image-ID, `--pull never`, ohne Netz). Der Installer prüft dann selbst
das Image des laufenden Gateways (Herkunft `ghcr.io/callmetechie/gatecontrol-gateway`),
liest das Bundle daraus und spielt es ein wie oben – mit Sicherung und Rollback.
deCONZ-Daten, Zigbee-Kopplungen und Einstellungen bleiben; ist die Compose-Datei neu,
startet der Stack einmal neu (wie beim Booten, ≈ 1 Minute). Ausgabe am Ende:
„Fertig: Host-Teile … installiert“. Den Befehl noch einmal auszuführen schadet nicht.
Danach kommen die Host-Teile mit jedem Gateway-Update von selbst; GateControl zeigt
statt „Neues Pi-Image nötig“ den Stand der Host-Teile.

Meldet er `no_bundle`: das laufende Gateway ist älter als 1.64.0 – erst aktualisieren.
Läuft die Sitzung über die Fernwartung per SSH aus GateControl, kann sie beim Neustart des
Stacks abreißen (der Tunnel läuft im Container `gateway`); der Installer arbeitet dann
trotzdem zu Ende. Ergebnis: `sudo cat /var/lib/gatecontrol/host-bundle.json` oder die
Anzeige in GateControl nach dem nächsten Herzschlag.

---

## 5. RaspBee II (Zigbee)

Das Image ist für den RaspBee II vorbereitet:

- `config.txt`: `enable_uart=1`, `dtoverlay=miniuart-bt,krnbt=on` (Pi 3/4/Zero 2 W:
  Bluetooth wechselt auf den Mini-UART, damit `/dev/ttyAMA0` an GPIO 14/15 frei ist und
  Bluetooth trotzdem läuft; dazu fester Kerntakt `core_freq`/`core_freq_min`), auf dem
  Pi 5 `dtparam=uart0=on`. Images bis 1.24 hatten `disable-bt` (Bluetooth aus).
- Keine serielle Login-Konsole (aus `cmdline.txt` entfernt, `serial-getty@ttyAMA0` maskiert).

**Erkennung:** Bei jedem Start spricht `gatecontrol-hwdetect` – bevor Docker startet –
das deCONZ-Protokoll (Anfrage `VERSION`) auf `/dev/ttyAMA0` und auf ConBee-Sticks
unter `/dev/serial/by-id`. Antwortet ein Modul, startet der Dienst `deconz`
(`deconzcommunity/deconz`, Version gepinnt). **Ein- und ausgeschaltet wird in
GateControl** (Gateway › Funk, [docs/radio.md](../radio.md)) – ohne Neustart und ohne
`settings.txt`: das Gateway schreibt die Steuerdatei, der Wächter im Dienst startet oder
beendet deCONZ. Wird Zigbee eingeschaltet, während der Dienst fehlt (beim Start war kein
Modul da), legt `gatecontrol-radio.path` ihn an. Ist Zigbee in GateControl aus, wird der
Container beim nächsten Start entfernt (die Daten bleiben erhalten). Anlernen: in
GateControl „Anlernen starten“.

Die Werte in `settings.txt` gelten nur, solange in GateControl „automatisch“ eingestellt ist:

| Einstellung in `bootfs/gatecontrol/settings.txt` | Wirkung |
|---|---|
| `ZIGBEE=auto` (Standard) | deCONZ nur, wenn ein Modul antwortet |
| `ZIGBEE=on` | deCONZ immer starten (falls die Erkennung versagt, z. B. Firmware-Problem) |
| `ZIGBEE=off` | deCONZ nie starten |
| `ZIGBEE_DEVICE=/dev/ttyAMA0` | Gerät erzwingen |

**Ports** (deCONZ läuft wie das Gateway im Host-Netz):

| Port | Dienst |
|---|---|
| **8090** | deCONZ REST-API + Phoscon-Weboberfläche: `http://<ip-des-pi>:8090` bzw. `http://gc-<name>.local:8090` |
| **8091** | deCONZ WebSocket (Ereignisse) |
| **80** | Einrichtungs-/Statusseite (`http://gc-<name>.local`) – mit „Für Amazon Alexa freigeben“ stattdessen deCONZ/Phoscon (dann nicht mehr auf 8090) |
| **8642** | Einrichtungs-/Statusseite (immer, auch mit Alexa) |
| 1900/udp | deCONZ SSDP/UPnP (Phoscon-App und Alexa finden das Gateway) |
| 8080 / 9876 | Gateway (Companion-Proxy / Management-API, nur auf der Tunnel-IP) |

8090/8091 (mit Alexa 80/8091) nicht als Listen-Port für L4-Routen *dieses* Gateways
verwenden (der Listener würde mit `EADDRINUSE` übersprungen).

**Amazon Alexa:** Alexa findet Zigbee-Geräte nur, wenn Phoscon auf Port 80 läuft
(Hue-Bridge-Emulation von deCONZ). Dafür in GateControl › Gateways › dieser Pi ›
Funk **„Für Amazon Alexa freigeben“** einschalten (nur mit RaspBee/ConBee, nicht mit
zigbee2mqtt). Die Gateway-Seite ist dann nur noch unter `http://<ip-des-pi>:8642`
erreichbar, Phoscon unter `http://<ip-des-pi>`; Routen auf deCONZ stellt GateControl
selbst um. Danach: Phoscon-Passwort gesetzt? In der Alexa-App die Geräte eines alten
Gateways löschen, in GateControl „Alexa koppeln (60 s)“ (oder Phoscon › Gateway › Erweitert ›
„App authentifizieren“) und innerhalb von 60 s in der Alexa-App „Geräte suchen“.
Braucht die Compose-Datei ab dem Host-Update 1.64.0 (sonst zeigt GateControl
„Pi-Update nötig“). Details: `docs/radio.md` „Für Amazon Alexa freigeben“.

**Wichtig nach dem ersten Start:** Phoscon unter `http://<ip-des-pi>:8090` öffnen und
sofort das **Phoscon-Passwort** setzen – bis dahin kann jeder im LAN das Zigbee-Gateway
übernehmen.

Daten (Zigbee-Netz, Geräte, Backups) liegen in `/opt/gatecontrol-gateway/deconz/`.
Umzug von einem anderen deCONZ: dort in Phoscon ein Backup erstellen und hier einspielen.

**Bluetooth** läuft über den Mini-UART und wird in GateControl (Gateway › Funk)
eingeschaltet: das Gateway hört dann Bluetooth-Sensoren passiv mit (BTHome, Xiaomi mit
ATC/pvvx-Firmware). Wer Bluetooth gar nicht will, ersetzt in `config.txt`
`dtoverlay=miniuart-bt,krnbt=on` durch `dtoverlay=disable-bt`.

---

## 6. deCONZ im Smart-Home-Plugin einbinden

**Einfacher:** Der Gateway-Assistent bietet in Schritt 4 „Im Smart Home einbinden“ an –
das legt die interne Route an und weist sie dem Plugin zu (Schritte 1 und 2 unten).
Danach nur noch Schritt 3.

Das Smart-Home-Plugin spricht deCONZ per HTTP über eine GateControl-Route an. Da deCONZ
auf demselben Pi läuft wie das Gateway, zeigt die Route auf das Gateway selbst:

1. **Route anlegen** (Routen → Neu): HTTP-Route, am besten nur intern erreichbar,
   Ziel-Typ **Home Gateway (LAN)**, Gateway = dieser Pi, **LAN-Host `127.0.0.1`**,
   **LAN-Port `8090`** (mit „Für Amazon Alexa freigeben“ `80` – GateControl stellt
   bestehende Routen beim Umschalten selbst um).
   `127.0.0.1` ist hier richtig: Übernimmt in einem Gateway-Pool ein anderes Gateway die
   Route, schreibt GateControl das Ziel automatisch auf die LAN-IP dieses Pi um
   (GateControl-Doku „Gateway Loopback Failover“, `docs/gateway-loopback-failover.md`).
2. **Zugriffsziel zuweisen:** Einstellungen → Plugins → Smart Home → Einstellungen →
   **Zugriffsziele** → „Phoscon/deCONZ-Gateway“ = die Route aus Schritt 1.
3. **Gateway verbinden:** in Phoscon (`http://<ip-des-pi>:8090`) → Einstellungen →
   Gateway → Erweitert → **App authentifizieren**, dann innerhalb von 60 s im Plugin
   **„Phoscon-Gateway verbinden“** (API-Key leer lassen – GateControl holt ihn).

---

## 7. Fehlersuche

| Problem | Prüfen |
|---|---|
| Gateway erscheint nicht | `bootfs/gatecontrol/STATUS.txt` am PC lesen, oder per SSH `journalctl -u gatecontrol-gateway -b` |
| „EINSTELLUNGEN MIT FEHLERN“ | in `STATUS.txt` steht, welcher Wert in `settings.txt` ungültig war; korrigieren (Passwort/Schlüssel neu eintragen) und neu starten. `journalctl -u gatecontrol-settings -b` |
| WLAN verbindet nicht | SSID/Passwort richtig? Land (`WIFI_COUNTRY`) passend? 5-GHz-Netz mit DFS-Kanal → 2,4 GHz testen. `nmcli device status`, `nmcli connection show gatecontrol-wifi`, `journalctl -u NetworkManager -b` |
| SSH-Login abgelehnt | Benutzer ist `gcadmin`, nur mit dem Schlüssel aus `settings.txt`; `STATUS.txt` zeigt dessen Fingerprint (`ssh-keygen -lf ~/.ssh/id_ed25519.pub` zum Vergleich) |
| „WARTET AUF EINRICHTUNG“ | keine `gateway.env` gefunden – Datei nach `bootfs/gatecontrol/` kopieren, Pi neu starten |
| „FEHLER: … ungültig“ | falsche Datei (z. B. `docker-compose.yml`) oder beschädigt – in GateControl neu herunterladen |
| Container-Status | `sudo docker compose --project-directory /opt/gatecontrol-gateway ps` bzw. `… logs -f gateway` |
| Image-Download hängt | Netz/DNS prüfen (`ping -c3 ghcr.io`); der Dienst wiederholt alle 30 s |
| Uhrzeit falsch (TLS-Fehler) | `timedatectl` – der Pi hat keine Echtzeituhr, NTP muss erreichbar sein |
| RaspBee wird nicht erkannt | `journalctl -u gatecontrol-hwdetect -b`; Modul richtig auf Pin 1–12 gesteckt? Testweise `ZIGBEE=on` setzen und in Phoscon nachsehen (ggf. Firmware-Update) |
| deCONZ läuft, Phoscon leer | `sudo docker compose --project-directory /opt/gatecontrol-gateway logs deconz` |
| Update-Knopf ohne Wirkung | `systemctl status gatecontrol-gateway-update.path`, `cat /opt/gatecontrol-gateway/gateway-state/update.log` |
| Speicher knapp | `free -h`, `zramctl`, `docker stats --no-stream` |

Erkanntes Hardware-Profil (wird auch an GateControl gemeldet):
`cat /opt/gatecontrol-gateway/gateway-state/hardware.json`

Das Journal liegt im RAM (`Storage=volatile`, max. 32 MB) und ist nach einem Neustart
weg – das schont die SD-Karte. Für dauerhafte Logs in
`/etc/systemd/journald.conf.d/40-gatecontrol.conf` `Storage=persistent` setzen.

---

## Aufbau des Images

| Pfad | Inhalt |
|---|---|
| `/opt/gatecontrol-gateway/docker-compose.yml` | Gateway (gleiche Sicherheits-Optionen wie `docker-compose.example.yml`) + Profil `zigbee` (deCONZ) |
| `/opt/gatecontrol-gateway/config/` | `gateway.env` (0600) |
| `/opt/gatecontrol-gateway/gateway-state/` | Auto-Update-Flag, `last-pull`, `update.log`, `hardware.json` |
| `/opt/gatecontrol-gateway/deconz/` | deCONZ-Daten |
| `/opt/gatecontrol-gateway/update.sh` | = `deploy/update.sh` |
| `/usr/local/sbin/gatecontrol-host-update` + `gatecontrol-host-update.service` | Host-Teile aus dem Gateway-Image nachziehen ([oben](#host-teile-mit-dem-update)) |
| `/usr/local/sbin/gatecontrol-start`, `gatecontrol-hwdetect`, `gatecontrol-settings` | Start/Einrichtung, Funkmodul-Erkennung, `settings.txt` (WLAN, Zeitzone, SSH) |
| `/usr/local/sbin/gatecontrol-ssh` + `gatecontrol-ssh.path` | Fernwartung per SSH mit GateControls Schlüssel (`gateway-state/ssh.want` → `ssh-status`) |
| `/var/lib/gatecontrol/` | Stand von `gatecontrol-settings` (WLAN-SSID als Hash, SSH-Fingerprint – keine Geheimnisse), `host-bundle.json` (Stand der Host-Teile), `host-backup/` |
| `/boot/firmware/gatecontrol/` | `LIESMICH.txt`, `settings.txt`, `STATUS.txt`; hierher kommt die `gateway.env` |

System: Docker Engine + Compose-Plugin aus dem offiziellen Docker-Repository
(Signaturschlüssel per Fingerprint gepinnt), Log-Rotation für alle Container
(`json-file`, 3 × 10 MB), zram-Swap, Journal im RAM, `unattended-upgrades`, cloud-init
für die Imager-Einstellungen. Kein Standard-Passwort; SSH nur über den Imager,
`SSH_AUTHORIZED_KEY` oder die Fernwartung per SSH aus dem Portal (dann nur mit Schlüssel).

Gebaut wird mit dem offiziellen [pi-gen](https://github.com/RPi-Distro/pi-gen)
(Commit gepinnt in `rpi/versions.env`) auf einem nativen arm64-Runner – siehe `rpi/`
und `.github/workflows/rpi-image.yml`. Selbst bauen auf einem arm64-Debian:
`sudo rpi/build-image.sh 0.0.0-test`.

---

## Tipps für eigene Installationen

Für ein selbst installiertes Raspberry Pi OS mit Docker (das Image erledigt das schon):

- **Log-Rotation:** `logging: json-file, max-size 10m, max-file 3` (steht in
  `docker-compose.example.yml`).
- **NTP:** Ein Pi ohne RTC muss bei jedem Boot synchronisieren – `timedatectl status`
  sollte „System clock synchronized: yes“ zeigen.
- **Docker-Daten auf SSD** statt SD-Karte:

  ```bash
  sudo systemctl stop docker
  sudo mv /var/lib/docker /mnt/ssd/docker
  sudo ln -s /mnt/ssd/docker /var/lib/docker
  sudo systemctl start docker
  ```
