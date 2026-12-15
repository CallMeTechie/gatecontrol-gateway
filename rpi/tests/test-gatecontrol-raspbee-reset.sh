#!/bin/bash
# Tests für rpi/rootfs/usr/local/sbin/gatecontrol-raspbee-reset (Reset des RaspBee II über GPIO17
# beim Firmware-Update, docs/radio.md). gpiodetect, gpioinfo und gpioset sind Stubs; alle Pfade
# liegen in einem Temp-Verzeichnis.
#
# Braucht root (das Skript prüft es), in CI daher mit sudo aufrufen (rpi/check-config.sh).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOTFS="$HERE/../rootfs"
SCRIPT="$ROOTFS/usr/local/sbin/gatecontrol-raspbee-reset"

pass=0
failed=0
ok()   { echo "  ok    $*"; pass=$((pass + 1)); }
bad()  { echo "  FEHLER $*"; failed=$((failed + 1)); }
expect() { local desc="$1"; shift; if "$@"; then ok "$desc"; else bad "$desc"; fi; }
not() { ! "$@"; }
has()  { grep -qF -- "$2" "$1"; }

setup() {
  T="$(mktemp -d)"
  mkdir -p "$T/bin" "$T/gw/gateway-state" "$T/run"
  : >"$T/calls.log"
  # Pi 4: Leiste auf gpiochip0; ein zweiter Chip ohne pinctrl- davor
  printf 'gpiochip1 [raspberrypi-exp-gpio] (8 lines)\ngpiochip0 [pinctrl-bcm2711] (58 lines)\n' >"$T/chips"
  printf 'gpiochip0 17\t"GPIO17"\tinput\n' >"$T/line"
  cat >"$T/bin/gpiodetect" <<EOS
#!/bin/sh
cat "$T/chips"
EOS
  cat >"$T/bin/gpioinfo" <<EOS
#!/bin/sh
echo "gpioinfo \$*" >>"$T/calls.log"
cat "$T/line"
EOS
  cat >"$T/bin/gpioset" <<EOS
#!/bin/sh
echo "gpioset \$*" >>"$T/calls.log"
EOS
  chmod +x "$T/bin/"*
  echo 'GC_ZIGBEE_DEVICE=/dev/ttyAMA0' >"$T/run/zigbee.env"
}
run() { PATH="$T/bin:$PATH" GC_DIR="$T/gw" GC_RUN="$T/run" GC_LIB="$ROOTFS/usr/local/lib/gatecontrol" bash "$SCRIPT" >/dev/null 2>&1; }
done_has() { has "$T/gw/gateway-state/raspbee-reset.done" "$1"; }

echo "== ohne Wunsch des Gateways: nichts"
setup
run
expect "kein gpioset" not has "$T/calls.log" gpioset
expect "kein Ergebnis" test ! -e "$T/gw/gateway-state/raspbee-reset.done"
rm -rf "$T"

echo "== RaspBee erkannt: genau ein Puls auf GPIO17 des pinctrl-Chips"
setup
echo '{}' >"$T/gw/gateway-state/raspbee-reset"
run
expect "Wunsch verbraucht" test ! -e "$T/gw/gateway-state/raspbee-reset"
expect "Leitung geprüft" has "$T/calls.log" "gpioinfo -c gpiochip0 17"
expect "Puls 200 ms low auf Leitung 17" has "$T/calls.log" "gpioset -c gpiochip0 -t 200ms,0 17=0"
expect "Ergebnis ok" done_has '"ok":true'
rm -rf "$T"

echo "== Pi 5 (pinctrl-rp1 auf gpiochip4)"
setup
printf 'gpiochip0 [gpio-brcmstb@107d508500] (32 lines)\ngpiochip4 [pinctrl-rp1] (54 lines)\n' >"$T/chips"
echo '{}' >"$T/gw/gateway-state/raspbee-reset"
run
expect "Puls auf gpiochip4" has "$T/calls.log" "gpioset -c gpiochip4 -t 200ms,0 17=0"
rm -rf "$T"

echo "== kein RaspBee (ConBee am USB): nichts an der GPIO-Leiste"
setup
echo 'GC_ZIGBEE_DEVICE=/dev/serial/by-id/usb-dresden_elektronik_ConBee_II-if00' >"$T/run/zigbee.env"
echo '{}' >"$T/gw/gateway-state/raspbee-reset"
run
expect "kein gpioset" not has "$T/calls.log" gpioset
expect "Ergebnis no_raspbee" done_has '"reason":"no_raspbee"'
rm -rf "$T"

echo "== Leitung 17 heißt anders: nichts"
setup
printf 'gpiochip0 17\t"ID_SDA"\tinput\n' >"$T/line"
echo '{}' >"$T/gw/gateway-state/raspbee-reset"
run
expect "kein gpioset" not has "$T/calls.log" gpioset
expect "Ergebnis wrong_line" done_has '"reason":"wrong_line"'
rm -rf "$T"

echo "== keine GPIO-Leiste"
setup
printf 'gpiochip1 [raspberrypi-exp-gpio] (8 lines)\n' >"$T/chips"
echo '{}' >"$T/gw/gateway-state/raspbee-reset"
run
expect "Ergebnis no_chip" done_has '"reason":"no_chip"'
rm -rf "$T"

echo
echo "$pass ok, $failed Fehler"
[ "$failed" = 0 ]
