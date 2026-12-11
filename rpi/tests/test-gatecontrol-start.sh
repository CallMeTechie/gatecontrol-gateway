#!/bin/bash
# Tests für rpi/rootfs/usr/local/sbin/gatecontrol-start (Erststart-Logik).
# docker, hostnamectl, hostname, systemctl und agetty werden durch Stubs
# ersetzt; alle Pfade liegen in einem Temp-Verzeichnis. Braucht root
# (install -o root / chown), in CI daher mit sudo aufrufen.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOTFS="$HERE/../rootfs"
START="$ROOTFS/usr/local/sbin/gatecontrol-start"

pass=0
failed=0
ok()   { echo "  ok    $*"; pass=$((pass + 1)); }
bad()  { echo "  FEHLER $*"; failed=$((failed + 1)); }
expect() { local desc="$1"; shift; if "$@"; then ok "$desc"; else bad "$desc"; fi; }
not() { ! "$@"; }

TOKEN_API="gc_gw_$(printf 'a%.0s' {1..64})"
TOKEN_GW="$(printf 'b%.0s' {1..64})"
# Schlüssel zur Laufzeit erzeugen (keine schlüsselähnlichen Literale im Repo)
WG_DUMMY_PRIV="$(head -c 32 /dev/urandom | base64)"
WG_DUMMY_PUB="$(head -c 32 /dev/urandom | base64)"
valid_env() {
  cat <<EOF
# GateControl Home Gateway — Pairing Config
# Generated: 2026-11-04T10:00:00.000Z
# Peer: Keller Pi 3 (ID: 42)

GC_SERVER_URL=https://gc.example.com
GC_API_TOKEN=$TOKEN_API
GC_GATEWAY_TOKEN=$TOKEN_GW
GC_TUNNEL_IP=10.8.0.42
GC_PROXY_PORT=8080
GC_API_PORT=9876
WG_PRIVATE_KEY=$WG_DUMMY_PRIV
WG_PUBLIC_KEY=$WG_DUMMY_PUB
WG_ENDPOINT=gc.example.com:51820
WG_SERVER_PUBLIC_KEY=$WG_DUMMY_PUB
WG_ADDRESS=10.8.0.42/32
EOF
}

setup() {
  T="$(mktemp -d)"
  mkdir -p "$T/bin" "$T/opt" "$T/boot/gatecontrol" "$T/run" "$T/etc/cloud/cloud.cfg.d" "$T/issue"
  cp "$ROOTFS/opt/gatecontrol-gateway/docker-compose.yml" "$T/opt/docker-compose.yml"
  cp "$ROOTFS/boot/firmware/gatecontrol/settings.txt" "$T/boot/gatecontrol/settings.txt"
  printf '127.0.0.1\tlocalhost\n127.0.1.1\traspberrypi\n' >"$T/etc/hosts"
  echo raspberrypi >"$T/hostname"
  cat >"$T/bin/docker" <<EOF
#!/bin/bash
echo "docker \$*" >>"$T/docker.log"
EOF
  cat >"$T/bin/hostname" <<EOF
#!/bin/bash
if [ \$# -gt 0 ]; then echo "\$1" >"$T/hostname"; fi
cat "$T/hostname"
EOF
  cat >"$T/bin/hostnamectl" <<EOF
#!/bin/bash
[ "\$1" = set-hostname ] && echo "\$2" >"$T/hostname"
EOF
  printf '#!/bin/sh\nexit 0\n' >"$T/bin/systemctl"
  printf '#!/bin/sh\nexit 0\n' >"$T/bin/agetty"
  printf '#!/bin/sh\necho Europe/Berlin\n' >"$T/bin/timedatectl"
  chmod +x "$T/bin/"*
  : >"$T/docker.log"
  # nie das echte /sys, /var/lib oder /usr/local/sbin des Testrechners
  mkdir -p "$T/sys" "$T/var/lib/systemd/rfkill" "$T/sbin"
  for c in gatecontrol-settings gatecontrol-hwdetect; do
    printf '#!/bin/sh\necho %s >>"%s/sbin.log"\n' "$c" "$T" >"$T/sbin/$c"
    chmod +x "$T/sbin/$c"
  done
  : >"$T/sbin.log"
  export GC_SYS="$T/sys" GC_VARLIB="$T/var/lib" GC_NM_RUN="$T/nmrun" GC_STATE="$T/state" GC_SBIN="$T/sbin"
}

run_start() {
  PATH="$T/bin:$PATH" GC_LIB="$ROOTFS/usr/local/lib/gatecontrol" GC_DIR="$T/opt" GC_BOOT="$T/boot" \
    GC_RUN="$T/run" GC_ETC="$T/etc" GC_ISSUE_DIR="$T/issue" bash "$START" >"$T/out.log" 2>&1
}

echo "== ohne gateway.env"
setup
expect "Exit 0" run_start
expect "Status WARTET" grep -q '^WARTET AUF EINRICHTUNG' "$T/run/status"
# Einrichtungsseite (docs/setup-page.md): nur der Dienst gateway startet und wartet auf den Code
expect "nur der Dienst gateway gestartet" test "$(grep -c . "$T/docker.log")" = 1
expect "docker compose up -d gateway" grep -qx 'docker compose -f docker-compose.yml up -d gateway' "$T/docker.log"
expect "Hostname gatecontrol (für http://gatecontrol.local)" grep -qx 'gatecontrol' "$T/hostname"
expect "Status nennt die Einrichtungsseite" grep -q 'http://gatecontrol.local' "$T/run/status"
expect "STATUS.txt auf der Boot-Partition" grep -q 'WARTET' "$T/boot/gatecontrol/STATUS.txt"
expect "Login-Hinweis (issue.d)" grep -q 'gateway.env' "$T/issue/50-gatecontrol.issue"
expect ".env geschrieben (der Container wird später nicht neu erstellt)" grep -q '^TZ=Europe/Berlin$' "$T/opt/.env"

echo "== über die Einrichtungsseite verbunden (gatecontrol-setup.service, GC_SETUP_RUN=1)"
install -d -m 0700 "$T/opt/config"
valid_env >"$T/opt/config/gateway.env"
: >"$T/opt/gateway-state/setup-done"
: >"$T/docker.log"
expect "Exit 0" env GC_SETUP_RUN=1 PATH="$T/bin:$PATH" GC_LIB="$ROOTFS/usr/local/lib/gatecontrol" GC_DIR="$T/opt" GC_BOOT="$T/boot" \
  GC_RUN="$T/run" GC_ETC="$T/etc" GC_ISSUE_DIR="$T/issue" bash "$START"
expect "Status OK" grep -q '^OK' "$T/run/status"
expect "Flag setup-done verbraucht (sonst startete gatecontrol-setup.path in einer Schleife)" test ! -e "$T/opt/gateway-state/setup-done"
expect "Hostname bleibt gatecontrol (Seite ist noch offen)" grep -qx 'gatecontrol' "$T/hostname"
expect "Gateway + Edge + MQTT gestartet" grep -q 'compose -f docker-compose.yml up -d --remove-orphans gateway edge mqtt$' "$T/docker.log"
expect "Gateway nicht neu erstellt" not grep -q 'force-recreate' "$T/docker.log"
expect "nächster Start: Exit 0" run_start
expect "nächster Start: Hostname gc-keller-pi-3" grep -qx 'gc-keller-pi-3' "$T/hostname"
rm -rf "$T"

echo "== Einstellungen aus der Kopplung (GC_PI_* in der gateway.env, Pi ohne Einrichtungsdatei)"
setup
SSHKEY="ssh-ed25519 $(head -c 51 /dev/urandom | base64 -w0 | tr -d '\n' | cut -c1-68)"
install -d -m 0700 "$T/opt/config"
{ valid_env; printf '%s\n' "GC_HOSTNAME=gc-flur" "GC_PI_TIMEZONE=Europe/Vienna" "GC_PI_ZIGBEE=off" "GC_PI_SSH_AUTHORIZED_KEY=$SSHKEY"; } >"$T/opt/config/gateway.env"
expect "Exit 0" run_start
SET="$T/boot/gatecontrol/settings.txt"
expect "TIMEZONE in settings.txt" grep -qx 'TIMEZONE=Europe/Vienna' "$SET"
expect "ZIGBEE=off nach der Vorlage (auto zählt als nicht gesetzt)" test "$(grep '^ZIGBEE=' "$SET" | tail -n1)" = "ZIGBEE=off"
expect "SSH-Schlüssel in settings.txt" grep -qxF "SSH_AUTHORIZED_KEY=$SSHKEY" "$SET"
expect "gatecontrol-settings und -hwdetect gelaufen" test "$(cat "$T/sbin.log")" = $'gatecontrol-settings\ngatecontrol-hwdetect'
expect "Hostname aus GC_HOSTNAME" grep -qx 'gc-flur' "$T/hostname"
# gatecontrol-settings löscht den Schlüssel von der Karte – er kommt nicht zurück
grep -v '^SSH_AUTHORIZED_KEY=' "$SET" >"$SET.x" && mv "$SET.x" "$SET"
: >"$T/sbin.log"
n="$(wc -l <"$SET")"
expect "nächster Start: Exit 0" run_start
expect "nächster Start: nichts angehängt" test "$(wc -l <"$SET")" = "$n"
expect "nächster Start: kein erneuter Lauf" test ! -s "$T/sbin.log"
rm -rf "$T"

echo "== Einstellungen aus der Kopplung: settings.txt hat Vorrang, ungültige Werte bleiben draußen"
setup
install -d -m 0700 "$T/opt/config"
printf 'ZIGBEE=on\nTIMEZONE=Europe/Berlin\n' >"$T/boot/gatecontrol/settings.txt"
# shellcheck disable=SC2016  # absichtlich unausgewertet
{ valid_env; printf '%s\n' "GC_PI_TIMEZONE=Europe/Vienna" "GC_PI_ZIGBEE=off" 'GC_PI_SSH_AUTHORIZED_KEY=ssh-ed25519 $(touch x)'; } >"$T/opt/config/gateway.env"
expect "Exit 0" run_start
expect "settings.txt unverändert" test "$(cat "$T/boot/gatecontrol/settings.txt")" = $'ZIGBEE=on\nTIMEZONE=Europe/Berlin'
expect "kein Lauf von gatecontrol-settings" test ! -s "$T/sbin.log"
rm -rf "$T"

echo "== eingebautes WLAN beim Start aus (der Chip kann nach gatecontrol-settings erscheinen)"
setup
mmc="$T/sys/devices/platform/soc/fe300000.mmcnr/mmc_host/mmc1/mmc1:0001/mmc1:0001:1"
mkdir -p "$mmc/ieee80211/phy0" "$T/sys/class/rfkill/rfkill0"
ln -s "$mmc" "$mmc/ieee80211/phy0/device"
ln -s "$mmc/ieee80211/phy0" "$T/sys/class/rfkill/rfkill0/device"
echo wlan >"$T/sys/class/rfkill/rfkill0/type"; echo 0 >"$T/sys/class/rfkill/rfkill0/soft"
expect "Exit 0" run_start
expect "eingebautes WLAN gesperrt" test "$(cat "$T/sys/class/rfkill/rfkill0/soft")" = 1
rm -rf "$T"

echo "== ohne gateway.env, Hostname aus dem Imager bleibt"
setup
echo mein-pi >"$T/hostname"
expect "Exit 0" run_start
expect "Hostname bleibt" grep -qx 'mein-pi' "$T/hostname"
expect "Status nennt http://mein-pi.local" grep -q 'http://mein-pi.local' "$T/run/status"
rm -rf "$T"

echo "== Erststart mit gateway-42.env (Windows-Zeilenenden, BOM)"
setup
{ printf '\xEF\xBB\xBF'; valid_env | sed 's/$/\r/'; } >"$T/boot/gatecontrol/gateway-42.env"
expect "Exit 0" run_start
expect "env übernommen" grep -q '^GC_TUNNEL_IP=10.8.0.42$' "$T/opt/config/gateway.env"
expect "env ohne CR" not grep -q $'\r' "$T/opt/config/gateway.env"
expect "env ohne BOM" test "$(head -c1 "$T/opt/config/gateway.env")" = "#"
expect "env 0600" test "$(stat -c %a "$T/opt/config/gateway.env")" = 600
expect "config/ 0700" test "$(stat -c %a "$T/opt/config")" = 700
expect "env von der Boot-Partition gelöscht" test ! -e "$T/boot/gatecontrol/gateway-42.env"
expect "Hostname gc-keller-pi-3" grep -qx 'gc-keller-pi-3' "$T/hostname"
expect "/etc/hosts angepasst" grep -q $'^127.0.1.1\tgc-keller-pi-3$' "$T/etc/hosts"
expect "cloud-init preserve_hostname" grep -q 'preserve_hostname: true' "$T/etc/cloud/cloud.cfg.d/99-gatecontrol-hostname.cfg"
expect "Gateway + Edge + MQTT gestartet (ohne deCONZ)" grep -q 'compose -f docker-compose.yml up -d --remove-orphans gateway edge mqtt$' "$T/docker.log"
expect "deCONZ entfernt" grep -q 'compose -f docker-compose.yml rm -s -f deconz' "$T/docker.log"
expect "Gateway nach neuer env neu erstellt" grep -q 'up -d --force-recreate gateway' "$T/docker.log"
expect ".env ohne Zigbee-Profil" not grep -q COMPOSE_PROFILES "$T/opt/.env"
expect "Status OK" grep -q '^OK' "$T/run/status"

echo "== Neustart ohne neue env (keine Neuerstellung)"
: >"$T/docker.log"
expect "Exit 0" run_start
expect "kein force-recreate" not grep -q force-recreate "$T/docker.log"

echo "== Neu-Einrichtung: neue env in den Boot-Ordner + ältere Kopie im Wurzelverzeichnis"
valid_env | sed 's/10.8.0.42/10.8.0.43/' >"$T/boot/gatecontrol/gateway.env"
valid_env >"$T/boot/gateway-7.env"
touch -d '2020-01-01' "$T/boot/gateway-7.env"
: >"$T/docker.log"
expect "Exit 0" run_start
expect "neueste env gewinnt" grep -q '^GC_TUNNEL_IP=10.8.0.43$' "$T/opt/config/gateway.env"
expect "alle Kopien gelöscht" test ! -e "$T/boot/gatecontrol/gateway.env" -a ! -e "$T/boot/gateway-7.env"
expect "Hostname bleibt (bereits gesetzt)" grep -qx 'gc-keller-pi-3' "$T/hostname"
expect "force-recreate" grep -q 'up -d --force-recreate gateway' "$T/docker.log"

echo "== ungültige env bei laufendem Gateway"
echo "GC_SERVER_URL=kaputt" >"$T/boot/gatecontrol/gateway.env"
expect "Exit 0" run_start
expect "alte env bleibt" grep -q '^GC_TUNNEL_IP=10.8.0.43$' "$T/opt/config/gateway.env"
expect "abgelegt als .rejected (0600)" test "$(stat -c %a "$T/opt/config/gateway.env.rejected")" = 600
expect "von der Boot-Partition gelöscht" test ! -e "$T/boot/gatecontrol/gateway.env"
expect "Status mit Warnung" grep -q 'ungültig' "$T/run/status"
rm -rf "$T"

echo "== ungültige env beim Erststart"
setup
echo "irgendwas" >"$T/boot/gateway.env"
expect "Exit 0" run_start
expect "Status FEHLER" grep -q '^FEHLER' "$T/run/status"
expect "Einrichtungsseite als Ausweg: nur der Dienst gateway gestartet" grep -qx 'docker compose -f docker-compose.yml up -d gateway' "$T/docker.log"
expect "Status nennt die Einrichtungsseite" grep -q 'http://gatecontrol.local' "$T/run/status"
rm -rf "$T"

echo "== RaspBee erkannt + Hostname aus settings.txt"
setup
valid_env >"$T/boot/gatecontrol/gateway.env"
printf 'GC_ZIGBEE_DEVICE=/dev/ttyAMA0\nGC_ZIGBEE_TYPE=raspbee2-conbee2\n' >"$T/run/zigbee.env"
printf 'ZIGBEE=auto\r\nHOSTNAME="Mein-GW"\r\n' >"$T/boot/gatecontrol/settings.txt"
expect "Exit 0" run_start
expect ".env: kein Profil, kein Gerät (bestimmt das Gateway über radio-ctl)" not grep -q 'COMPOSE_PROFILES\|GC_ZIGBEE_DEVICE' "$T/opt/.env"
expect ".env: Zeitzone des Pi für deCONZ" grep -qx 'TZ=Europe/Berlin' "$T/opt/.env"
expect "kompletter Stack gestartet" grep -q 'compose -f docker-compose.yml up -d --remove-orphans gateway edge mqtt deconz$' "$T/docker.log"
expect "Hostname aus settings.txt" grep -qx 'mein-gw' "$T/hostname"
expect "Status nennt Port 8090" grep -q '8090' "$T/run/status"

echo "== Zigbee in GateControl aus (radio.json), obwohl ein RaspBee steckt"
mkdir -p "$T/opt/gateway-state"
printf '{"zigbee":false,"want":false}\n' >"$T/opt/gateway-state/radio.json"
: >"$T/docker.log"
expect "Exit 0" run_start
expect "ohne deCONZ gestartet" grep -q 'compose -f docker-compose.yml up -d --remove-orphans gateway edge mqtt$' "$T/docker.log"
expect "deCONZ entfernt" grep -q 'compose -f docker-compose.yml rm -s -f deconz' "$T/docker.log"

echo "== Zigbee in GateControl an (radio.json), ohne Funkmodul beim Start"
printf '{"zigbee":true,"want":true}\n' >"$T/opt/gateway-state/radio.json"
: >"$T/run/zigbee.env"
: >"$T/docker.log"
expect "Exit 0" run_start
expect "deCONZ-Dienst trotzdem gestartet (wartet auf das Modul)" grep -q 'compose -f docker-compose.yml up -d --remove-orphans gateway edge mqtt deconz$' "$T/docker.log"
printf 'GC_ZIGBEE_DEVICE=/dev/ttyAMA0\nGC_ZIGBEE_TYPE=raspbee2-conbee2\n' >"$T/run/zigbee.env"
rm -f "$T/opt/gateway-state/radio.json"

echo "== zigbee2mqtt und Thread in GateControl an (radio.json), deCONZ aus"
printf '{"zigbee":null,"want":false,"stack":"zigbee2mqtt","z2m":true,"thread":true}\n' >"$T/opt/gateway-state/radio.json"
: >"$T/docker.log"
expect "Exit 0" run_start
expect "zigbee2mqtt und otbr gestartet, kein deconz" grep -q 'compose -f docker-compose.yml up -d --remove-orphans gateway edge mqtt zigbee2mqtt otbr$' "$T/docker.log"
expect "deCONZ entfernt" grep -q 'compose -f docker-compose.yml rm -s -f deconz' "$T/docker.log"
printf '{"zigbee":null,"want":true,"stack":"deconz","z2m":false,"thread":false}\n' >"$T/opt/gateway-state/radio.json"
: >"$T/docker.log"
expect "Exit 0" run_start
expect "zigbee2mqtt entfernt" grep -q 'compose -f docker-compose.yml rm -s -f zigbee2mqtt' "$T/docker.log"
expect "otbr entfernt" grep -q 'compose -f docker-compose.yml rm -s -f otbr' "$T/docker.log"
rm -f "$T/opt/gateway-state/radio.json"

echo "== Lokale KI in GateControl an (ai.json)"
printf '{"want":true}\n' >"$T/opt/gateway-state/ai.json"
: >"$T/docker.log"
expect "Exit 0" run_start
expect "ki gestartet" grep -q 'compose -f docker-compose.yml up -d --remove-orphans gateway edge mqtt deconz ki$' "$T/docker.log"
printf '{"want":false}\n' >"$T/opt/gateway-state/ai.json"
: >"$T/docker.log"
expect "Exit 0" run_start
expect "ohne ki gestartet" grep -q 'compose -f docker-compose.yml up -d --remove-orphans gateway edge mqtt deconz$' "$T/docker.log"
expect "ki entfernt" grep -q 'compose -f docker-compose.yml rm -s -f ki' "$T/docker.log"
rm -f "$T/opt/gateway-state/ai.json"

echo "== Kameras in GateControl an (cameras.json)"
printf '{"want":true}\n' >"$T/opt/gateway-state/cameras.json"
: >"$T/docker.log"
expect "Exit 0" run_start
expect "kameras gestartet" grep -q 'compose -f docker-compose.yml up -d --remove-orphans gateway edge mqtt deconz kameras$' "$T/docker.log"
printf '{"want":false}\n' >"$T/opt/gateway-state/cameras.json"
: >"$T/docker.log"
expect "Exit 0" run_start
expect "kameras entfernt" grep -q 'compose -f docker-compose.yml rm -s -f kameras' "$T/docker.log"
rm -f "$T/opt/gateway-state/cameras.json"

echo "== Office-Dateien drucken in GateControl an (office.json)"
printf '{"want":true}\n' >"$T/opt/gateway-state/office.json"
: >"$T/docker.log"
expect "Exit 0" run_start
expect "office gestartet" grep -q 'compose -f docker-compose.yml up -d --remove-orphans gateway edge mqtt deconz office$' "$T/docker.log"
printf '{"want":false}\n' >"$T/opt/gateway-state/office.json"
: >"$T/docker.log"
expect "Exit 0" run_start
expect "office entfernt" grep -q 'compose -f docker-compose.yml rm -s -f office' "$T/docker.log"
rm -f "$T/opt/gateway-state/office.json"

echo "== settings.txt mit BOM in Zeile 1 + Ergebnis von gatecontrol-settings in STATUS.txt"
printf '\xEF\xBB\xBFHOSTNAME=bom-gw\r\nZIGBEE=auto\r\n' >"$T/boot/gatecontrol/settings.txt"
printf 'WLAN: "Netz" (Land DE, offenes Netz; LAN-Kabel hat Vorrang)\n' >"$T/run/settings.status"
expect "Exit 0" run_start
expect "Hostname trotz BOM" grep -qx 'bom-gw' "$T/hostname"
expect "STATUS.txt: Abschnitt Einstellungen" grep -q '^Einstellungen (settings.txt):' "$T/boot/gatecontrol/STATUS.txt"
expect "STATUS.txt: WLAN-Zeile" grep -q '^  - WLAN: "Netz"' "$T/boot/gatecontrol/STATUS.txt"
rm -f "$T/run/settings.status"

echo "== EDGE=off in settings.txt"
printf 'EDGE=Off\r\n' >"$T/boot/gatecontrol/settings.txt"
: >"$T/docker.log"
expect "Exit 0" run_start
expect "Edge + MQTT entfernt" grep -q 'compose -f docker-compose.yml rm -s -f edge mqtt$' "$T/docker.log"
expect "ohne Edge gestartet" grep -q 'compose -f docker-compose.yml up -d --remove-orphans gateway deconz$' "$T/docker.log"

echo "== CACHE_DIR in settings.txt"
mkdir -p "$T/usb disk" "$T/usb"
printf 'CACHE_DIR=%s\n' "$T/usb" >"$T/boot/gatecontrol/settings.txt"
expect "Exit 0" run_start
expect ".env: GC_CACHE_DIR" grep -qx "GC_CACHE_DIR=$T/usb" "$T/opt/.env"
expect "gateway-cache angelegt" test -d "$T/opt/gateway-cache"
for bad in "$T/fehlt" "$T/usb disk" "relativ/pfad" "$T/usb/../etc"; do
  printf 'CACHE_DIR=%s\n' "$bad" >"$T/boot/gatecontrol/settings.txt"
  expect "Exit 0 ($bad)" run_start
  expect "ungültiges CACHE_DIR verworfen ($bad)" not grep -q GC_CACHE_DIR "$T/opt/.env"
done
rm -f "$T/boot/gatecontrol/settings.txt"

echo "== Rollback-Override von update.sh bleibt aktiv"
echo 'services: {gateway: {image: x@sha256:00}}' >"$T/opt/docker-compose.rollback.yml"
printf 'GC_ZIGBEE_DEVICE=/dev/evil;rm -rf /\n' >"$T/run/zigbee.env"
: >"$T/docker.log"
expect "Exit 0" run_start
expect "Override mitgegeben" grep -q -- '-f docker-compose.yml -f docker-compose.rollback.yml up' "$T/docker.log"
expect "ungültiger Gerätepfad verworfen" not grep -q evil "$T/opt/.env"
rm -rf "$T"

echo "== gatecontrol-radio: deCONZ-Dienst auf Wunsch des Gateways"
RADIO="$ROOTFS/usr/local/sbin/gatecontrol-radio"
run_radio() {
  PATH="$T/bin:$PATH" GC_LIB="$ROOTFS/usr/local/lib/gatecontrol" GC_DIR="$T/opt" GC_BOOT="$T/boot" GC_RUN="$T/run" \
    bash "$RADIO" >"$T/out.log" 2>&1
}
setup
expect "ohne Flag: nichts" run_radio
expect "ohne Flag: kein docker-Aufruf" test ! -s "$T/docker.log"
mkdir -p "$T/opt/gateway-state" "$T/opt/config"
echo '{"zigbee":true}' >"$T/opt/gateway-state/radio-start"
expect "ohne gateway.env: Exit 0" run_radio
expect "ohne gateway.env: Flag verbraucht, kein docker-Aufruf" test ! -e "$T/opt/gateway-state/radio-start" -a ! -s "$T/docker.log"
valid_env >"$T/opt/config/gateway.env"
echo '{"zigbee":true}' >"$T/opt/gateway-state/radio-start"
expect "Exit 0" run_radio
expect "Flag verbraucht" test ! -e "$T/opt/gateway-state/radio-start"
expect "deCONZ angelegt" grep -q 'compose -f docker-compose.yml up -d --no-deps deconz$' "$T/docker.log"
expect "deconz/ angelegt" test -d "$T/opt/deconz"
: >"$T/docker.log"
echo '{"zigbee":true,"services":["otbr","zigbee2mqtt","evil;reboot"]}' >"$T/opt/gateway-state/radio-start"
expect "Exit 0 (Dienste aus dem Flag)" run_radio
expect "zigbee2mqtt und otbr angelegt, nichts anderes" grep -q 'compose -f docker-compose.yml up -d --no-deps zigbee2mqtt otbr$' "$T/docker.log"
rm -rf "$T"

echo "== gatecontrol-ai: Dienst ki auf Wunsch des Gateways"
AI="$ROOTFS/usr/local/sbin/gatecontrol-ai"
run_ai() {
  PATH="$T/bin:$PATH" GC_LIB="$ROOTFS/usr/local/lib/gatecontrol" GC_DIR="$T/opt" GC_BOOT="$T/boot" GC_RUN="$T/run" \
    bash "$AI" >"$T/out.log" 2>&1
}
setup
expect "ohne Flag: nichts" run_ai
expect "ohne Flag: kein docker-Aufruf" test ! -s "$T/docker.log"
mkdir -p "$T/opt/gateway-state" "$T/opt/config"
echo '{"ai":true}' >"$T/opt/gateway-state/ai-start"
expect "ohne gateway.env: Exit 0" run_ai
expect "ohne gateway.env: Flag verbraucht, kein docker-Aufruf" test ! -e "$T/opt/gateway-state/ai-start" -a ! -s "$T/docker.log"
valid_env >"$T/opt/config/gateway.env"
echo '{"ai":true}' >"$T/opt/gateway-state/ai-start"
expect "Exit 0" run_ai
expect "Flag verbraucht" test ! -e "$T/opt/gateway-state/ai-start"
expect "ki angelegt" grep -q 'compose -f docker-compose.yml up -d --no-deps ki$' "$T/docker.log"
rm -rf "$T"

echo "== gatecontrol-dhcp: Dienst dhcp (DHCP-Rolle) auf Wunsch des Gateways"
DHCPS="$ROOTFS/usr/local/sbin/gatecontrol-dhcp"
run_dhcp() {
  PATH="$T/bin:$PATH" GC_LIB="$ROOTFS/usr/local/lib/gatecontrol" GC_DIR="$T/opt" GC_BOOT="$T/boot" GC_RUN="$T/run" \
    bash "$DHCPS" >"$T/out.log" 2>&1
}
setup
expect "ohne Flag: nichts" run_dhcp
expect "ohne Flag: kein docker-Aufruf" test ! -s "$T/docker.log"
mkdir -p "$T/opt/gateway-state" "$T/opt/config"
echo 1 >"$T/opt/gateway-state/dhcp-start"
expect "ohne gateway.env: Exit 0" run_dhcp
expect "ohne gateway.env: Flag verbraucht, kein docker-Aufruf" test ! -e "$T/opt/gateway-state/dhcp-start" -a ! -s "$T/docker.log"
valid_env >"$T/opt/config/gateway.env"
echo 1 >"$T/opt/gateway-state/dhcp-start"
expect "Exit 0" run_dhcp
expect "Flag verbraucht" test ! -e "$T/opt/gateway-state/dhcp-start"
expect "dhcp angelegt" grep -q 'compose -f docker-compose.yml up -d --no-deps dhcp$' "$T/docker.log"
rm -rf "$T"

echo "== gatecontrol-wlan: USB-WLAN-Stick (udev) bzw. Funk-Sensor auf Wunsch des Gateways"
WLAN="$ROOTFS/usr/local/sbin/gatecontrol-wlan"
run_wlan() {
  PATH="$T/bin:$PATH" GC_LIB="$ROOTFS/usr/local/lib/gatecontrol" GC_DIR="$T/opt" GC_BOOT="$T/boot" GC_RUN="$T/run" \
    GC_HWDETECT="$T/bin/hwdetect" bash "$WLAN" >"$T/out.log" 2>&1
}
setup
mkdir -p "$T/opt/gateway-state" "$T/opt/config"
printf '#!/bin/sh\necho "hwdetect $*" >>"%s/docker.log"\n' "$T" >"$T/bin/hwdetect"
chmod +x "$T/bin/hwdetect"
expect "ohne Stick und ohne Wunsch: Exit 0" run_wlan
expect "nur die WLAN-Erkennung" test "$(cat "$T/docker.log")" = "hwdetect --wlan"
valid_env >"$T/opt/config/gateway.env"
: >"$T/docker.log"
expect "mit gateway.env, ohne Stick: Exit 0" run_wlan
expect "kein Dienst ohne Stick" not grep -q 'wlanwache' "$T/docker.log"
printf '{\n "schema": 1,\n "wlan_stick": true\n}\n' >"$T/opt/gateway-state/hardware.json"
echo '{"wlanwache":true}' >"$T/opt/gateway-state/wlan-start"
: >"$T/docker.log"
expect "Stick erkannt: Exit 0" run_wlan
expect "Flag verbraucht" test ! -e "$T/opt/gateway-state/wlan-start"
expect "wlanwache angelegt" grep -q 'compose -f docker-compose.yml up -d --no-deps wlanwache$' "$T/docker.log"
echo "== gatecontrol-start: wlanwache mit Stick oder Wunsch, sonst entfernt"
: >"$T/docker.log"
expect "Exit 0" run_start
expect "wlanwache gestartet" grep -q 'up -d --remove-orphans gateway edge mqtt.* wlanwache$' "$T/docker.log"
rm -f "$T/opt/gateway-state/hardware.json"
printf '{"want":true}\n' >"$T/opt/gateway-state/wlan.json"
: >"$T/docker.log"
expect "Exit 0" run_start
expect "ohne Stick, aber gewünscht: gestartet (Watchdog meldet den fehlenden Stick)" grep -q 'wlanwache$' "$T/docker.log"
printf '{"want":false}\n' >"$T/opt/gateway-state/wlan.json"
: >"$T/docker.log"
expect "Exit 0" run_start
expect "wlanwache entfernt" grep -q 'compose -f docker-compose.yml rm -s -f wlanwache' "$T/docker.log"
rm -rf "$T"

echo "== gatecontrol-cameras: Dienst kameras auf Wunsch des Gateways"
CAMS="$ROOTFS/usr/local/sbin/gatecontrol-cameras"
run_cams() {
  PATH="$T/bin:$PATH" GC_LIB="$ROOTFS/usr/local/lib/gatecontrol" GC_DIR="$T/opt" GC_BOOT="$T/boot" GC_RUN="$T/run" \
    bash "$CAMS" >"$T/out.log" 2>&1
}
setup
expect "ohne Flag: nichts" run_cams
expect "ohne Flag: kein docker-Aufruf" test ! -s "$T/docker.log"
mkdir -p "$T/opt/gateway-state" "$T/opt/config"
echo '{"cameras":true}' >"$T/opt/gateway-state/cameras-start"
expect "ohne gateway.env: Exit 0" run_cams
expect "ohne gateway.env: Flag verbraucht, kein docker-Aufruf" test ! -e "$T/opt/gateway-state/cameras-start" -a ! -s "$T/docker.log"
valid_env >"$T/opt/config/gateway.env"
echo '{"cameras":true}' >"$T/opt/gateway-state/cameras-start"
expect "Exit 0" run_cams
expect "Flag verbraucht" test ! -e "$T/opt/gateway-state/cameras-start"
expect "kameras angelegt" grep -q 'compose -f docker-compose.yml up -d --no-deps kameras$' "$T/docker.log"
rm -rf "$T"

echo "== gatecontrol-office: Dienst office auf Wunsch des Gateways"
OFFICE="$ROOTFS/usr/local/sbin/gatecontrol-office"
run_office() {
  PATH="$T/bin:$PATH" GC_LIB="$ROOTFS/usr/local/lib/gatecontrol" GC_DIR="$T/opt" GC_BOOT="$T/boot" GC_RUN="$T/run" \
    bash "$OFFICE" >"$T/out.log" 2>&1
}
setup
expect "ohne Flag: nichts" run_office
expect "ohne Flag: kein docker-Aufruf" test ! -s "$T/docker.log"
mkdir -p "$T/opt/gateway-state" "$T/opt/config"
echo '{"office":true}' >"$T/opt/gateway-state/office-start"
expect "ohne gateway.env: Exit 0" run_office
expect "ohne gateway.env: Flag verbraucht, kein docker-Aufruf" test ! -e "$T/opt/gateway-state/office-start" -a ! -s "$T/docker.log"
valid_env >"$T/opt/config/gateway.env"
echo '{"office":true}' >"$T/opt/gateway-state/office-start"
expect "Exit 0" run_office
expect "Flag verbraucht" test ! -e "$T/opt/gateway-state/office-start"
expect "office angelegt" grep -q 'compose -f docker-compose.yml up -d --no-deps office$' "$T/docker.log"
rm -rf "$T"

echo
echo "$pass ok, $failed Fehler"
[ "$failed" = 0 ]
