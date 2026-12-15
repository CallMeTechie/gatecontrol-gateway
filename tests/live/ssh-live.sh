#!/bin/bash
# Fernwartung per SSH gegen einen ECHTEN sshd (CI-Job ssh-live, docs/deployment/raspberry-pi.md „Fernwartung per SSH“):
# gatecontrol-ssh schreibt authorized_keys und die sshd-Einstellungen, ein echter sshd liest sie, ein echter
# ssh-Client meldet sich an. Läuft in einem eigenen Netz- und Mount-Namensraum:
#
#   sudo unshare -nm bash tests/live/ssh-live.sh
#
# Adressen (nur auf lo im Namensraum): 192.0.2.5 = VPN-Adresse des Gateways, 192.0.2.1 = Hub (erlaubter
# Absender), 192.0.2.9 = ein anderer Absender. Geprüft wird:
#   * mit GateControls Schlüssel klappt die Anmeldung nur vom Hub (from=),
#   * sshd lauscht nur auf der VPN-Adresse, solange kein eigener Schlüssel da ist,
#   * Port-Weiterleitung ist aus, Passwort-Anmeldung gibt es nicht,
#   * ein eigener Schlüssel (gatecontrol-settings) gilt auch im LAN, GateControls Zeile bleibt auf den Hub beschränkt,
#   * Ausschalten nimmt GateControls Zeile wieder heraus.
# Der Host-Key wird immer geprüft (StrictHostKeyChecking=yes mit der passenden known_hosts-Datei).
# Legt den Benutzer gcadmin an (wie auf dem Pi) und entfernt ihn am Ende wieder, wenn er vorher fehlte.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOTFS="$HERE/../../rpi/rootfs"
SSHD="$(command -v sshd || echo /usr/sbin/sshd)"
[ "$(id -u)" = 0 ] || { echo "braucht root (sudo unshare -nm …)" >&2; exit 1; }
[ -x "$SSHD" ] && command -v ssh >/dev/null && command -v ssh-keygen >/dev/null || { echo "openssh-server/-client fehlen" >&2; exit 1; }
# eigener Netz-Namensraum? (nur lo, sonst würde der Test das Netz des Rechners ändern)
[ "$(ip -o link show | awk -F': ' '{ print $2 }')" = lo ] || { echo "bitte in einem leeren Netz-Namensraum starten: sudo unshare -nm bash $0" >&2; exit 1; }

HUB=192.0.2.1
VPN=192.0.2.5
OTHER=192.0.2.9
ip link set lo up
for a in $HUB $VPN $OTHER; do ip addr add "$a/32" dev lo; done

pass=0
failed=0
ok()   { echo "  ok    $*"; pass=$((pass + 1)); }
bad()  { echo "  FEHLER $*"; failed=$((failed + 1)); }
expect() { local desc="$1"; shift; if "$@"; then ok "$desc"; else bad "$desc"; fi; }
not() { ! "$@"; }

T="$(mktemp -d)"
created_user=0
getent passwd gcadmin >/dev/null || created_user=1
cleanup() {
  [ -f "$T/sshd.pid" ] && kill "$(cat "$T/sshd.pid")" 2>/dev/null || true
  if [ "$created_user" = 1 ]; then userdel -r gcadmin >/dev/null 2>&1 || true; fi
  rm -rf "$T"
}
trap cleanup EXIT

mkdir -p "$T/bin" "$T/etc/ssh/sshd_config.d" "$T/state" "$T/var/lib" "$T/run" /run/sshd
chmod 0755 /run/sshd
ssh-keygen -q -t ed25519 -N '' -f "$T/etc/ssh/ssh_host_ed25519_key"
cat >"$T/etc/ssh/sshd_config" <<EOF
Include $T/etc/ssh/sshd_config.d/*.conf
HostKey $T/etc/ssh/ssh_host_ed25519_key
PidFile $T/sshd.pid
AuthorizedKeysFile .ssh/authorized_keys
UsePAM no
LogLevel VERBOSE
EOF
getent group sudo >/dev/null || groupadd sudo

# systemctl: startet den echten sshd mit dieser Konfiguration (wie ssh.service)
cat >"$T/bin/systemctl" <<EOF
#!/bin/bash
running() { [ -f "$T/sshd.pid" ] && kill -0 "\$(cat "$T/sshd.pid")" 2>/dev/null; }
stop() { if running; then kill "\$(cat "$T/sshd.pid")"; for _ in \$(seq 50); do running || break; sleep 0.1; done; fi; rm -f "$T/sshd.pid"; }
start() { "$SSHD" -f "$T/etc/ssh/sshd_config" -E "$T/sshd.log" && for _ in \$(seq 50); do running && break; sleep 0.1; done; }
case "\$1" in
  is-active) [ "\$2" = --quiet ] && shift; running ;;
  start) running || start ;;
  restart|reload-or-restart) stop; start ;;
  disable) [ "\$2" = --now ] && stop; exit 0 ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$T/bin/systemctl"

run_ssh_script() {
  PATH="$T/bin:$PATH" GC_LIB="$ROOTFS/usr/local/lib/gatecontrol" GC_DIR="$T" GC_SSH_STATE_DIR="$T/state" GC_RUN="$T/run" \
    GC_ETC="$T/etc" GC_ISSUE_DIR="$T/run" GC_VARLIB="$T/var/lib" bash "$ROOTFS/usr/local/sbin/gatecontrol-ssh" >>"$T/script.log" 2>&1
}
want() {
  local en="$1"; shift
  { echo v=1; echo "enabled=$en"; echo "from=$HUB"; echo "listen=$VPN"; for k in "$@"; do echo "key=$k"; done; } >"$T/state/ssh.want"
}

ssh-keygen -q -t ed25519 -N '' -C gatecontrol:server -f "$T/gc"
ssh-keygen -q -t ed25519 -N '' -C admin@pc -f "$T/own"
GCPUB="$(cut -d' ' -f1,2 "$T/gc.pub")"
printf '%s %s\n' "$VPN" "$(cut -d' ' -f1,2 "$T/etc/ssh/ssh_host_ed25519_key.pub")" >"$T/known_hosts"
printf '%s %s\n' "$OTHER" "$(cut -d' ' -f1,2 "$T/etc/ssh/ssh_host_ed25519_key.pub")" >>"$T/known_hosts"

# login KEY VON ZIEL [ARGS…] — echte Anmeldung, Host-Key geprüft; Ausgabe von `echo angemeldet`
login() {
  local key="$1" from="$2" to="$3"; shift 3
  timeout 20 ssh -F /dev/null -i "$key" -o IdentitiesOnly=yes -o BatchMode=yes -o PasswordAuthentication=no \
    -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$T/known_hosts" -o ConnectTimeout=5 \
    -o BindAddress="$from" "$@" "gcadmin@$to" 'echo angemeldet' 2>>"$T/ssh.err"
}
can() { [ "$(login "$@")" = angemeldet ]; }

echo "== GateControl-Schlüssel an (nur VPN-Adresse, nur vom Hub)"
want 1 "$GCPUB"
run_ssh_script
expect "sshd läuft" "$T/bin/systemctl" is-active --quiet ssh.service
expect "Anmeldung vom Hub über die VPN-Adresse" can "$T/gc" "$HUB" "$VPN"
expect "andere Absender abgewiesen (from=)" not can "$T/gc" "$OTHER" "$VPN"
expect "sshd lauscht nicht im LAN/auf anderen Adressen" not can "$T/gc" "$HUB" "$OTHER"
expect "Port-Weiterleitung verweigert (no-port-forwarding)" not can "$T/gc" "$HUB" "$VPN" -o ExitOnForwardFailure=yes -R 127.0.0.1:2222:127.0.0.1:22
expect "ohne Weiterleitung klappt dieselbe Anmeldung" can "$T/gc" "$HUB" "$VPN"
expect "fremder Schlüssel abgewiesen" not can "$T/own" "$HUB" "$VPN"
expect "ohne Schlüssel kein Passwort-Rückfall" not grep -q 'Accepted password' "$T/sshd.log"
expect "Host-Key-Fingerprint im Status wie der echte" grep -qx "host_ed25519=$(ssh-keygen -l -E sha256 -f "$T/etc/ssh/ssh_host_ed25519_key.pub" | awk '{ print $2 }')" "$T/state/ssh-status"
expect "Status: listen=vpn" grep -qx listen=vpn "$T/state/ssh-status"

echo "== eigener Schlüssel (gatecontrol-settings): sshd auch im LAN, GateControls Zeile bleibt beim Hub"
mkdir -p "$T/boot/gatecontrol"
printf 'SSH_AUTHORIZED_KEY=%s\n' "$(cat "$T/own.pub")" >"$T/boot/gatecontrol/settings.txt"
PATH="$T/bin:$PATH" GC_LIB="$ROOTFS/usr/local/lib/gatecontrol" GC_BOOT="$T/boot" GC_RUN="$T/run" GC_ETC="$T/etc" \
  GC_ISSUE_DIR="$T/run" GC_VARLIB="$T/var/lib" GC_PROC_CMDLINE=/dev/null bash "$ROOTFS/usr/local/sbin/gatecontrol-settings" >>"$T/script.log" 2>&1
expect "eigener Schlüssel auch von anderen Absendern im LAN" can "$T/own" "$OTHER" "$OTHER"
expect "GateControl-Schlüssel weiter nur vom Hub" not can "$T/gc" "$OTHER" "$OTHER"
expect "GateControl-Schlüssel vom Hub" can "$T/gc" "$HUB" "$VPN"

echo "== aus: GateControls Zeile weg, eigener Zugang bleibt"
want 0
run_ssh_script
expect "GateControl-Schlüssel abgewiesen" not can "$T/gc" "$HUB" "$VPN"
expect "eigener Schlüssel geht weiter" can "$T/own" "$OTHER" "$OTHER"

echo
echo "Ergebnis: $pass ok, $failed Fehler"
if [ "$failed" != 0 ]; then
  echo "--- script.log"; cat "$T/script.log"; echo "--- sshd.log"; tail -n 40 "$T/sshd.log" || true; echo "--- ssh.err"; tail -n 20 "$T/ssh.err" || true
  exit 1
fi
