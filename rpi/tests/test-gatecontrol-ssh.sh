#!/bin/bash
# Tests für rpi/rootfs/usr/local/sbin/gatecontrol-ssh (Fernwartung per SSH mit dem GateControl-Schlüssel)
# und das Zusammenspiel mit gatecontrol-settings (eigener Schlüssel). systemctl, useradd/usermod/getent und
# ip sind Stubs; alle Pfade liegen in einem Temp-Verzeichnis. Echt benutzt werden ssh-keygen (Schlüssel
# werden zur Laufzeit erzeugt) und, falls vorhanden, visudo.
#
# Braucht root (install -o / chown), in CI daher mit sudo aufrufen (rpi/check-config.sh).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOTFS="$HERE/../rootfs"
SSH_SCRIPT="$ROOTFS/usr/local/sbin/gatecontrol-ssh"
SETTINGS="$ROOTFS/usr/local/sbin/gatecontrol-settings"

pass=0
failed=0
ok()   { echo "  ok    $*"; pass=$((pass + 1)); }
bad()  { echo "  FEHLER $*"; failed=$((failed + 1)); }
expect() { local desc="$1"; shift; if "$@"; then ok "$desc"; else bad "$desc"; fi; }
not() { ! "$@"; }
has()  { grep -qF -- "$2" "$1"; }
hasx() { grep -qxF -- "$2" "$1"; }

command -v ssh-keygen >/dev/null || { echo "ssh-keygen fehlt (openssh-client)" >&2; exit 1; }

HUB=192.0.2.1
VPN=192.0.2.5

setup() {
  T="$(mktemp -d)"
  mkdir -p "$T/bin" "$T/boot/gatecontrol" "$T/run" "$T/etc/ssh" "$T/issue" "$T/home" "$T/state" "$T/var/lib" "$T/zoneinfo"
  : >"$T/calls.log"
  : >"$T/passwd"
  echo inactive >"$T/sshd.state"
  echo "$VPN" >"$T/addrs"
  printf '#!/bin/sh\necho "usermod $*" >>"%s/calls.log"\n' "$T" >"$T/bin/usermod"
  # systemctl: merkt sich, ob ssh läuft (is-active), protokolliert alles
  cat >"$T/bin/systemctl" <<EOF
#!/bin/sh
echo "systemctl \$*" >>"$T/calls.log"
case "\$1" in
  is-active) [ "\$(cat "$T/sshd.state")" = active ] && exit 0; exit 3 ;;
  start|restart) echo active >"$T/sshd.state" ;;
  disable) [ "\$2" = --now ] && echo inactive >"$T/sshd.state" ;;
esac
exit 0
EOF
  cat >"$T/bin/useradd" <<EOF
#!/bin/sh
echo "useradd \$*" >>"$T/calls.log"
for last; do :; done
echo "\$last:x:1001:1001:GateControl Admin:$T/home/\$last:/bin/bash" >>"$T/passwd"
mkdir -p "$T/home/\$last"
EOF
  cat >"$T/bin/getent" <<EOF
#!/bin/sh
[ "\$1" = passwd ] || exit 0
grep "^\$2:" "$T/passwd"
EOF
  # ip -4 -o addr show: die Adressen aus $T/addrs
  cat >"$T/bin/ip" <<EOF
#!/bin/sh
n=1
while read -r a; do echo "\$n: wg0    inet \$a/32 scope global wg0"; n=\$((n + 1)); done <"$T/addrs"
EOF
  echo gc-test >"$T/hostname"
  printf '#!/bin/sh\ncat "%s/hostname"\n' "$T" >"$T/bin/hostname"
  chmod +x "$T/bin/"*
}

run_ssh() {
  PATH="$T/bin:$PATH" GC_LIB="$ROOTFS/usr/local/lib/gatecontrol" GC_DIR="$T" GC_SSH_STATE_DIR="$T/state" GC_RUN="$T/run" \
    GC_ETC="$T/etc" GC_ISSUE_DIR="$T/issue" GC_VARLIB="$T/var/lib" GC_SSH_PLATFORM="${PLATFORM:-rpi}" \
    bash "$SSH_SCRIPT" >"$T/out.log" 2>&1
}
run_settings() {
  PATH="$T/bin:$PATH" GC_LIB="$ROOTFS/usr/local/lib/gatecontrol" GC_BOOT="$T/boot" GC_RUN="$T/run" \
    GC_ETC="$T/etc" GC_ISSUE_DIR="$T/issue" GC_VARLIB="$T/var/lib" GC_ZONEINFO="$T/zoneinfo" \
    GC_PROC_CMDLINE=/dev/null bash "$SETTINGS" >"$T/out-settings.log" 2>&1
}

AK() { echo "$T/home/gcadmin/.ssh/authorized_keys"; }
LISTEN() { echo "$T/etc/ssh/sshd_config.d/02-gatecontrol-listen.conf"; }
DROPIN() { echo "$T/etc/ssh/sshd_config.d/01-gatecontrol.conf"; }
ST() { echo "$T/state/ssh-status"; }
newkey() {  # newkey TYP [BITS] [KOMMENTAR] → Public-Key-Zeile
  local f="$T/key-$RANDOM$RANDOM"
  ssh-keygen -q -t "$1" ${2:+-b "$2"} -N '' -C "${3:-admin@pc}" -f "$f"
  cat "$f.pub"
}
blob() { echo "$1" | cut -d' ' -f2; }
fp() { printf '%s\n' "$1" | ssh-keygen -l -E sha256 -f - | awk '{ print $2 }'; }
want() {  # want ENABLED [KEYZEILE…] → ssh.want + Flag
  local en="$1"; shift
  { echo v=1; echo "enabled=$en"; echo "from=$HUB"; echo "listen=$VPN"; for k in "$@"; do echo "key=$k"; done; } >"$T/state/ssh.want"
  : >"$T/state/ssh-apply"
}
gc_line() { echo "from=\"$HUB\",no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-user-rc ssh-ed25519 $(blob "$1") gatecontrol:server"; }

echo "== Einschalten: nur GateControls Schlüssel"
setup
GK="$(newkey ed25519 '' gatecontrol:server)"
want 1 "ssh-ed25519 $(blob "$GK")"
expect "Exit 0" run_ssh
expect "Flag verbraucht" test ! -e "$T/state/ssh-apply"
expect "gcadmin angelegt (sudo)" grep -q 'useradd .*--groups sudo gcadmin' "$T/calls.log"
expect "Passwort gesperrt" hasx "$T/calls.log" "usermod --password * gcadmin"
expect "authorized_keys: genau GateControls Zeile mit festen Optionen" test "$(cat "$(AK)")" = "$(gc_line "$GK")"
expect "authorized_keys 0600, gcadmin" test "$(stat -c '%a %u' "$(AK)")" = "600 1001"
expect "from= nur die Hub-Adresse" grep -q "^from=\"$HUB\"," "$(AK)"
expect "keine Port-/Agent-/X11-Weiterleitung, kein rc" grep -q 'no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-user-rc ' "$(AK)"
expect "sshd: nur Schlüssel, kein root" hasx "$(DROPIN)" "PasswordAuthentication no"
expect "sshd: AuthenticationMethods publickey" hasx "$(DROPIN)" "AuthenticationMethods publickey"
expect "sshd: PermitRootLogin no" hasx "$(DROPIN)" "PermitRootLogin no"
expect "sshd lauscht nur auf der VPN-Adresse" hasx "$(LISTEN)" "ListenAddress $VPN"
expect "ListenAddress genau einmal" test "$(grep -c '^ListenAddress' "$(LISTEN)")" = 1
expect "Hostschlüssel erzeugt" test -s "$T/etc/ssh/ssh_host_ed25519_key"
expect "ssh.service aktiviert und gestartet" grep -q 'systemctl enable --no-reload ssh.service' "$T/calls.log"
expect "sshd läuft" test "$(cat "$T/sshd.state")" = active
expect "Status: an, vpn, Schlüssel angewendet" grep -qx "applied=$(fp "$GK")" "$(ST)"
expect "Status: listen=vpn" hasx "$(ST)" "listen=vpn"
expect "Status: Host-Key-Fingerprint" grep -qx "host_ed25519=$(ssh-keygen -l -E sha256 -f "$T/etc/ssh/ssh_host_ed25519_key.pub" | awk '{ print $2 }')" "$(ST)"
expect "Status lesbar für den Container (0644)" test "$(stat -c %a "$(ST)")" = 644
expect "Status ohne Schlüsseldaten" not grep -qF "$(blob "$GK")" "$(ST)"
expect "kein Fehler" hasx "$(ST)" "error="

echo "== Zweiter Lauf mit gleichem Wunsch: nichts doppelt"
want 1 "ssh-ed25519 $(blob "$GK")"
run_ssh
expect "Zeile genau einmal" test "$(grep -c 'gatecontrol:server' "$(AK)")" = 1

echo "== Eigener Schlüssel über settings.txt: GateControls Zeile bleibt, sshd wieder im LAN"
OWN="$(newkey ed25519)"
printf 'SSH_AUTHORIZED_KEY=%s\n' "$OWN" >"$T/boot/gatecontrol/settings.txt"
expect "gatecontrol-settings Exit 0" run_settings
expect "eigene Zeile drin" grep -qF "$(blob "$OWN")" "$(AK)"
expect "GateControls Zeile unverändert" grep -qxF "$(gc_line "$GK")" "$(AK)"
expect "Listen-Beschränkung entfernt" test ! -e "$(LISTEN)"
want 1 "ssh-ed25519 $(blob "$GK")"
run_ssh
expect "mit eigenem Schlüssel: keine Listen-Beschränkung" test ! -e "$(LISTEN)"
expect "Status: listen=all, own_keys=1" grep -qx "listen=all" "$(ST)"
expect "Status: own_keys=1" hasx "$(ST)" "own_keys=1"
expect "eigene Zeile unangetastet" grep -qxF "$OWN" "$(AK)"

echo "== Rotation: alter und neuer Schlüssel, dann nur der neue"
NK="$(newkey ed25519)"
want 1 "ssh-ed25519 $(blob "$GK")" "ssh-ed25519 $(blob "$NK")"
run_ssh
expect "zwei GateControl-Zeilen" test "$(grep -c 'gatecontrol:server' "$(AK)")" = 2
expect "Status: beide angewendet" hasx "$(ST)" "applied=$(fp "$GK"),$(fp "$NK")"
want 1 "ssh-ed25519 $(blob "$NK")"
run_ssh
expect "alte Zeile weg" not grep -qF "$(blob "$GK")" "$(AK)"
expect "neue Zeile da" grep -qxF "$(gc_line "$NK")" "$(AK)"
expect "eigene Zeile weiter da" grep -qxF "$OWN" "$(AK)"

echo "== Ausschalten mit eigenem Schlüssel: Zeile weg, sshd läuft weiter"
want 0
run_ssh
expect "keine GateControl-Zeile" not grep -q 'gatecontrol:server' "$(AK)"
expect "eigene Zeile bleibt" grep -qxF "$OWN" "$(AK)"
expect "sshd nicht ausgeschaltet" test "$(cat "$T/sshd.state")" = active
expect "Status: enabled=0, nichts angewendet" grep -qx "applied=" "$(ST)"
rm -rf "$T"

echo "== Ausschalten ohne eigenen Schlüssel: sshd aus"
setup
GK="$(newkey ed25519)"
want 1 "ssh-ed25519 $(blob "$GK")"
run_ssh
want 0
run_ssh
expect "Zeile weg" not grep -q 'gatecontrol:server' "$(AK)"
expect "Listen-Datei weg" test ! -e "$(LISTEN)"
expect "ssh.service ausgeschaltet" grep -q 'systemctl disable --now ssh.service' "$T/calls.log"
expect "sshd aus" test "$(cat "$T/sshd.state")" = inactive
rm -rf "$T"

echo "== SSH lief schon vorher (z. B. Imager): nie ausschalten, keine Listen-Beschränkung"
setup
echo active >"$T/sshd.state"
GK="$(newkey ed25519)"
want 1 "ssh-ed25519 $(blob "$GK")"
run_ssh
expect "keine Listen-Beschränkung" test ! -e "$(LISTEN)"
want 0
run_ssh
expect "sshd nicht ausgeschaltet" not grep -q 'disable --now' "$T/calls.log"
rm -rf "$T"

echo "== Fremder Wunsch wird geprüft"
check_want() {  # check_want BESCHREIBUNG FEHLERCODE — Wunschdatei steht schon in $T/state/ssh.want
  local desc="$1" code="$2"
  : >"$T/calls.log"
  run_ssh
  if hasx "$(ST)" "error=$code" && not grep -q 'gatecontrol:server' "$(AK)" 2>/dev/null && not grep -q 'useradd' "$T/calls.log"; then ok "$desc"; else bad "$desc ($(grep '^error=' "$(ST)"))"; fi
}
setup
GK="$(newkey ed25519)"
w() { printf '%s\n' "$@" >"$T/state/ssh.want"; }
w v=1 enabled=1 "from=$HUB" "listen=$VPN" "key=command=\"/bin/sh\" ssh-ed25519 $(blob "$GK")"
check_want "Optionen vor dem Schlüssel" key_invalid
w v=1 enabled=1 "from=$HUB" "listen=$VPN" "key=$(newkey rsa 3072)"
check_want "nur ed25519" key_invalid
w v=1 enabled=1 "from=$HUB" "listen=$VPN" "key=ssh-ed25519 $(blob "$GK") anderer-kommentar"
check_want "fremder Kommentar" key_invalid
w v=1 enabled=1 "from=$HUB" "listen=$VPN" "key=ssh-ed25519 \$(touch /tmp/x)"
check_want "kein Base64" key_invalid
w v=1 enabled=1 "from=0.0.0.0" "listen=$VPN" "key=ssh-ed25519 $(blob "$GK")"
check_want "from=0.0.0.0" from_invalid
w v=1 enabled=1 "from=192.0.2.0/24" "listen=$VPN" "key=ssh-ed25519 $(blob "$GK")"
check_want "from mit Netzmaske" from_invalid
w v=1 enabled=1 "from=$HUB\",command=\"/bin/sh" "listen=$VPN" "key=ssh-ed25519 $(blob "$GK")"
check_want "from mit eingeschmuggelter Option" from_invalid
w v=1 enabled=1 "from=$HUB" "listen=010.0.0.1" "key=ssh-ed25519 $(blob "$GK")"
check_want "listen mit führender Null" listen_invalid
w v=1 enabled=1 "from=$HUB" "listen=192.0.2.99" "key=ssh-ed25519 $(blob "$GK")"
check_want "listen nicht auf dieser Maschine" listen_missing
w v=1 enabled=1 "from=$HUB" "listen=$VPN"
check_want "ohne Schlüssel" key_missing
w v=2 enabled=1 "from=$HUB" "listen=$VPN" "key=ssh-ed25519 $(blob "$GK")"
check_want "unbekannte Fassung" want_invalid
w v=1 enabled=1 "from=$HUB" "listen=$VPN" "key=ssh-ed25519 $(blob "$GK")" "key=ssh-ed25519 $(blob "$GK")" "key=ssh-ed25519 $(blob "$GK")"
check_want "mehr als zwei Schlüssel" want_invalid
head -c 9000 /dev/zero | tr '\0' 'x' >"$T/state/ssh.want"
check_want "zu groß" want_invalid
expect "nie als Shell-Code ausgeführt" test ! -e /tmp/x
rm -rf "$T"

echo "== Proxmox-LXC: eigener SSH-Zugang des Besitzers bleibt unberührt"
setup
echo active >"$T/sshd.state"
PLATFORM=lxc
GK="$(newkey ed25519)"
want 1 "ssh-ed25519 $(blob "$GK")"
run_ssh
expect "Zeile geschrieben" grep -qxF "$(gc_line "$GK")" "$(AK)"
expect "keine globale sshd-Änderung (PasswordAuthentication)" test ! -e "$(DROPIN)"
expect "keine Listen-Beschränkung" test ! -e "$(LISTEN)"
expect "Status: platform=lxc" hasx "$(ST)" "platform=lxc"
unset PLATFORM
rm -rf "$T"

echo
echo "Ergebnis: $pass ok, $failed Fehler"
[ "$failed" = 0 ]
