# shellcheck shell=bash
# GateControl Gateway — gemeinsame Helfer für SSH (gatecontrol-settings und gatecontrol-ssh).
#
# authorized_keys von gcadmin wird zeilenweise verwaltet:
#   * GateControls Zeile(n) enden mit dem Kommentar "gatecontrol:server" und werden NUR von
#     gatecontrol-ssh geschrieben (Optionen setzt das Skript selbst, docs/deployment/raspberry-pi.md
#     „Fernwartung per SSH“);
#   * alle anderen Zeilen sind eigene Schlüssel (SSH_AUTHORIZED_KEY in settings.txt) – gatecontrol-ssh
#     lässt sie unverändert, gatecontrol-settings ersetzt sie und lässt GateControls Zeile stehen.
# Wird nach common.sh eingebunden (GC_ETC).

GC_SSH_COMMENT="gatecontrol:server"
# shellcheck disable=SC2034  # benutzt von gatecontrol-ssh
GC_SSH_DROPIN="$GC_ETC/ssh/sshd_config.d/01-gatecontrol.conf"
# sshd nur auf der VPN-Adresse, solange kein eigener Schlüssel da ist (gatecontrol-ssh)
# shellcheck disable=SC2034  # benutzt von gatecontrol-settings und gatecontrol-ssh
GC_SSH_LISTEN_DROPIN="$GC_ETC/ssh/sshd_config.d/02-gatecontrol-listen.conf"

# gc_ssh_is_gc_line LINE — gehört die Zeile GateControl (letztes Feld = Kommentar)?
gc_ssh_is_gc_line() {
  local line="$1" last
  line="${line%$'\r'}"
  last="${line##*[[:space:]]}"
  [ "$last" = "$GC_SSH_COMMENT" ]
}

# gc_ssh_gc_lines FILE — nur GateControls Zeilen (Reihenfolge bleibt)
gc_ssh_gc_lines() {
  local f="$1" line
  [ -r "$f" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    gc_ssh_is_gc_line "$line" && printf '%s\n' "$line"
  done <"$f"
  return 0
}

# gc_ssh_own_lines FILE — alle anderen Zeilen, unverändert (auch Kommentare und Leerzeilen)
gc_ssh_own_lines() {
  local f="$1" line
  [ -r "$f" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    gc_ssh_is_gc_line "$line" || printf '%s\n' "$line"
  done <"$f"
  return 0
}

# gc_ssh_own_count FILE — Zahl der eigenen Schlüsselzeilen (ohne Kommentare und Leerzeilen)
gc_ssh_own_count() {
  local n=0 line probe
  [ -r "$1" ] || { echo 0; return 0; }
  while IFS= read -r line || [ -n "$line" ]; do
    probe="${line#"${line%%[![:space:]]*}"}"
    [ -z "$probe" ] && continue
    [[ "$probe" == \#* ]] && continue
    gc_ssh_is_gc_line "$line" && continue
    n=$((n + 1))
  done <"$1"
  echo "$n"
}

# gc_ssh_sshd_dropin — die sshd-Grundeinstellungen von GateControl (nur Schlüssel, kein root)
gc_ssh_sshd_dropin() {
  cat <<'EOF'
# GateControl (gatecontrol-settings): SSH nur mit Schlüssel, kein root-Login.
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
AuthenticationMethods publickey
EOF
}
