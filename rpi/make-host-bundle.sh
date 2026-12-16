#!/bin/bash
# Host-Bundle für das Gateway-Image bauen (Dockerfile, Stage rpi-host-bundle; Tests in rpi/check-config.sh).
#
#   rpi/make-host-bundle.sh <ausgabe-ordner>     (aus dem Wurzelordner des Repos)
#
# Ergebnis (im Image unter /opt/rpi-host-bundle):
#   manifest.json   schema 1, version (package.json), files[] mit path/sha256/mode, enable[] (Units mit
#                   [Install] – dieselben, die das Image einschaltet), packages[] (wie im Image-Bau)
#   files/<pfad>    die Host-Teile: systemd-Units und Skripte aus rpi/rootfs (nur die, die
#                   gatecontrol-host-update schreiben darf), deploy/update.sh als
#                   /opt/gatecontrol-gateway/update.sh, die Compose-Datei mit den Images aus
#                   rpi/versions.env (wie rpi/stage-gatecontrol/01-gateway/01-run.sh)
#   nachruesten     Kopie von gatecontrol-host-update für den einmaligen Nachrüst-Befehl
#                   (docs/deployment/raspberry-pi.md)
#
# Nie im Bundle: Boot-Partition (settings.txt), /etc/docker, apt, swap – und alles unter
# /opt/gatecontrol-gateway außer update.sh und docker-compose.yml.
set -euo pipefail

OUT="${1:?Ausgabe-Ordner fehlt}"
cd "$(dirname "$0")/.."
R=rpi/rootfs
# shellcheck source=versions.env
. rpi/versions.env

VERSION="$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([0-9]*\.[0-9]*\.[0-9]*\)".*/\1/p' package.json | head -n1)"
[[ "$VERSION" =~ ^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$ ]] || { echo "Version aus package.json nicht lesbar" >&2; exit 1; }

[ ! -e "$OUT" ] || [ -z "$(ls -A "$OUT")" ] || { echo "$OUT ist nicht leer" >&2; exit 1; }
mkdir -p "$OUT/files"
F="$OUT/files"

add() {  # add <quelle> <zielpfad> <mode>
  install -D -m "$3" "$1" "$F$2"
}

shopt -s nullglob
for u in "$R"/etc/systemd/system/gatecontrol-*.service "$R"/etc/systemd/system/gatecontrol-*.path "$R"/etc/systemd/system/gatecontrol-*.timer; do
  add "$u" "/etc/systemd/system/$(basename "$u")" 0644
done
for s in "$R"/usr/local/sbin/gatecontrol-*; do
  add "$s" "/usr/local/sbin/$(basename "$s")" 0755
done
for l in "$R"/usr/local/lib/gatecontrol/*.sh; do
  add "$l" "/usr/local/lib/gatecontrol/$(basename "$l")" 0644
done
for r in "$R"/etc/udev/rules.d/90-gatecontrol-*.rules; do
  add "$r" "/etc/udev/rules.d/$(basename "$r")" 0644
done
add "$R/etc/update-motd.d/60-gatecontrol" /etc/update-motd.d/60-gatecontrol 0755
add "$R/etc/systemd/journald.conf.d/40-gatecontrol.conf" /etc/systemd/journald.conf.d/40-gatecontrol.conf 0644
add deploy/update.sh /opt/gatecontrol-gateway/update.sh 0755

# Compose-Datei: Platzhalter wie im Image-Bau ersetzen
C="$F/opt/gatecontrol-gateway/docker-compose.yml"
install -d "$(dirname "$C")"
sed -e "s|@DECONZ_IMAGE@|${DECONZ_IMAGE}|" -e "s|@OLLAMA_IMAGE@|${OLLAMA_IMAGE}|" -e "s|@KAMERAS_IMAGE@|${KAMERAS_IMAGE}|" \
  -e "s|@Z2M_IMAGE@|${Z2M_IMAGE}|" -e "s|@OTBR_IMAGE@|${OTBR_IMAGE}|" "$R/opt/gatecontrol-gateway/docker-compose.yml" >"$C"
chmod 0644 "$C"
if grep -q '@[A-Z_]*@' "$C"; then
  echo "Platzhalter in docker-compose.yml nicht ersetzt" >&2
  exit 1
fi

install -m 0755 "$R/usr/local/sbin/gatecontrol-host-update" "$OUT/nachruesten"

# manifest.json (Pfade bestehen nur aus [a-z0-9/._-], kein Escaping nötig)
{
  printf '{\n "schema": 1,\n "version": "%s",\n "files": [\n' "$VERSION"
  first=1
  while IFS= read -r f; do
    p="/${f#"$F"/}"
    [[ "$p" =~ ^/[a-z0-9/._-]+$ ]] || { echo "unerwarteter Pfad $p" >&2; exit 1; }
    mode="$(stat -c %a "$f")"
    sum="$(sha256sum "$f" | cut -d' ' -f1)"
    [ "$first" = 1 ] || printf ',\n'
    first=0
    printf '  {"path": "%s", "sha256": "%s", "mode": "0%s"}' "$p" "$sum" "$mode"
  done < <(find "$F" -type f | LC_ALL=C sort)
  printf '\n ],\n "enable": ['
  first=1
  for u in "$F"/etc/systemd/system/gatecontrol-*; do
    grep -q '^\[Install\]' "$u" || continue
    [ "$first" = 1 ] || printf ', '
    first=0
    printf '"%s"' "$(basename "$u")"
  done
  printf '],\n "packages": ['
  first=1
  for p in $(grep -v '^[[:space:]]*#' rpi/stage-gatecontrol/01-gateway/00-packages-nr); do
    [ "$first" = 1 ] || printf ', '
    first=0
    printf '"%s"' "$p"
  done
  printf ']\n}\n'
} >"$OUT/manifest.json"

echo "Host-Bundle $VERSION: $(find "$F" -type f | wc -l) Dateien → $OUT"
