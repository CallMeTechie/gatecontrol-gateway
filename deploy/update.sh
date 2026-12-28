#!/usr/bin/env bash
# GateControl Gateway self-update. Triggered by the pending-update flag.
# Pulls + recreates the gateway container detached, health-gates, and on
# failure rolls back to the previously-running image (digest-pinned override,
# because compose pins :latest). Records the result in /state/last-pull,
# echoing the request_id so the server can match it skew-proof. After a good
# update the containers with an image of their own — office (:office,
# docs/print.md) and umwandeln (:umwandeln, docs/transcode.md) — are renewed
# as well, each only if it is in the compose file and in use on this host.
# The radio sensor wlanwache (docs/wlanguard.md) runs the gateway image like
# edge: if its container exists here it follows the update and the rollback.
# Raspberry-Pi-Image: after a good update gatecontrol-host-update.service is started
# (it runs once this script has finished) and renews the host parts — systemd units,
# scripts, this update.sh, the compose file — from the new image (docs/deployment/raspberry-pi.md).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]:-$0}")")" && pwd)"
COMPOSE_DIR="${GC_GW_COMPOSE_DIR:-$SCRIPT_DIR}"
STATE_DIR="${GATEWAY_STATE_DIR:-/state}"
SERVICE="${GC_GW_SERVICE:-gateway}"
HEALTH_CEILING="${GC_GW_HEALTH_CEILING:-300}"
LOG="${GC_GW_UPDATE_LOG:-$STATE_DIR/update.log}"
LOCK="$COMPOSE_DIR/.update.lock"
FLAG="$STATE_DIR/pending-update"
LASTPULL="$STATE_DIR/last-pull"
OVERRIDE="$COMPOSE_DIR/docker-compose.rollback.yml"

OFFICE_SERVICE="${GC_GW_OFFICE_SERVICE:-office}"
UMW_SERVICE="${GC_GW_UMW_SERVICE:-umwandeln}"
WLAN_SERVICE="${GC_GW_WLAN_SERVICE:-wlanwache}"

log() { echo "[$(date -Iseconds)] $*" >>"$LOG"; }
dc() { docker compose -f "$COMPOSE_DIR/docker-compose.yml" "$@"; }
# Dienste mit eigenem Image (office, umwandeln): in docker-compose.example.yml stehen sie in einem
# Profil mit ihrem Namen – mit dem Profil sieht compose sie in jeder Fassung der Datei (ohne Profil:
# Datei aus GateControl, Pi-Image).
dcp() { local profile="$1"; shift; docker compose --profile "$profile" -f "$COMPOSE_DIR/docker-compose.yml" "$@"; }

# Eigenes Image eines Dienstes mit erneuern (ghcr.io/…:office „Office-Dateien drucken“,
# ghcr.io/…:umwandeln „Videos umwandeln“): nur wenn der Dienst in der Compose-Datei steht UND sein
# Container auf diesem Host angelegt ist (sonst lüde jedes Update einige hundert MB für eine
# Funktion, die hier niemand eingeschaltet hat). Läuft nach last-pull – das Ergebnis des
# Gateway-Updates wartet nicht auf den Download. Fehler hier ändern es nicht.
# Ein laufender Dienst umwandeln wird dabei neu angelegt: ein Auftrag mitten im Umwandeln beginnt
# danach von vorn (die Zwischendatei räumt der Wächter weg, das Original bleibt unberührt).
update_side() {
  local svc="$1" services cid old_img new_img running
  services="$(dcp "$svc" config --services 2>/dev/null || true)"
  grep -qx "$svc" <<<"$services" || return 0
  cid="$(dcp "$svc" ps -a -q "$svc" 2>/dev/null | head -1)"
  [ -n "$cid" ] || { log "$svc: in compose, no container on this host — image left alone"; return 0; }
  old_img="$(docker inspect --format '{{.Image}}' "$cid" 2>/dev/null || true)"
  running="$(docker inspect --format '{{.State.Running}}' "$cid" 2>/dev/null || echo false)"
  log "$svc: renewing image (container=$cid running=$running)"
  if ! dcp "$svc" pull "$svc" >>"$LOG" 2>&1; then log "$svc: pull failed — keeping the current image"; return 0; fi
  # nur ein laufender Dienst wird neu angelegt; ein gestoppter nimmt das neue Image beim nächsten Start
  if [ "$running" = true ]; then
    dcp "$svc" up -d --no-deps "$svc" >>"$LOG" 2>&1 || { log "$svc: recreate failed"; return 0; }
    cid="$(dcp "$svc" ps -a -q "$svc" 2>/dev/null | head -1)"
    new_img="$(docker inspect --format '{{.Image}}' "$cid" 2>/dev/null || true)"
    # das alte Image freigeben – ohne -f: bleibt, solange es noch jemand benutzt
    if [ -n "$old_img" ] && [ -n "$new_img" ] && [ "$old_img" != "$new_img" ]; then
      docker image rm "$old_img" >>"$LOG" 2>&1 || log "$svc: old image kept (still in use)"
    fi
  fi
  log "$svc: done"
}
# has_service <Dienst> [docker-compose-Aufruf]: steht der Dienst in der Compose-Datei? Erst alles lesen, dann
# suchen: `… | grep -q` beendet compose mit SIGPIPE, und mit pipefail hieße das ab und zu „nein“.
has_service() {
  local svc="$1" services; shift
  services="$("$@" config --services 2>/dev/null || true)"
  grep -qx "$svc" <<<"$services"
}
running_cid() { dc ps -q "$SERVICE" 2>/dev/null | head -1; }
# Resolve a container's image RepoDigest (repo@sha256:…). RepoDigests lives on the IMAGE,
# not the container, so resolve the container's image id first, then inspect the image.
repo_digest() {
  img=$(docker inspect --format '{{.Image}}' "$1" 2>/dev/null) || return 0
  [ -n "$img" ] || return 0
  docker inspect --format '{{if .RepoDigests}}{{index .RepoDigests 0}}{{end}}' "$img" 2>/dev/null || true
}

[ -f "$COMPOSE_DIR/docker-compose.yml" ] || { echo "no docker-compose.yml in $COMPOSE_DIR" >&2; exit 2; }

exec 9>"$LOCK"
if ! flock -n 9; then log "another update running, exit"; exit 0; fi

# Nothing to do unless a flag is present. DSM polls this script on a timer, so
# without this guard every poll would pull+recreate the container.
if [ ! -f "$FLAG" ]; then exit 0; fi
REQUEST_ID="$(grep -o '"request_id":"[^"]*"' "$FLAG" | head -1 | cut -d'"' -f4 || true)"
rm -f "$FLAG"   # consume-on-lock: a later trigger writes a fresh flag
log "update start request_id=${REQUEST_ID:-none}"

CID="$(running_cid)"
OLD_DIGEST=""
[ -n "$CID" ] && OLD_DIGEST="$(repo_digest "$CID")"
log "container=$CID old_digest=${OLD_DIGEST:-none}"

# Edge-Container im Stack? (gleiches Image, wird nach dem Gateway mitgezogen)
EDGE=""
if has_service "${GC_GW_EDGE_SERVICE:-edge}" dc; then EDGE="${GC_GW_EDGE_SERVICE:-edge}"; fi

# Funk-Sensor wlanwache (gleiches Image, docs/wlanguard.md; im Beispiel im Profil wlanwache): nur wenn
# sein Container auf diesem Host angelegt ist (Pi mit USB-WLAN-Stick)
WLAN=""
if has_service "$WLAN_SERVICE" dcp "$WLAN_SERVICE" \
  && [ -n "$(dcp "$WLAN_SERVICE" ps -a -q "$WLAN_SERVICE" 2>/dev/null | head -1)" ]; then
  WLAN="$WLAN_SERVICE"
fi

dc pull "$SERVICE" >>"$LOG" 2>&1 || log "pull reported error (continuing)"
# Guard against set -e: if recreate fails we must still reach the rollback +
# last-pull steps below (don't let a non-zero exit abort the script).
up_ok=true
dc up -d --force-recreate "$SERVICE" >>"$LOG" 2>&1 || { log "compose up failed"; up_ok=false; }

ok=false
deadline=$(( $(date +%s) + HEALTH_CEILING ))
while [ "$up_ok" = true ] && [ "$(date +%s)" -lt "$deadline" ]; do
  NCID="$(running_cid)"
  if [ -n "$NCID" ]; then
    hs="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$NCID" 2>/dev/null || echo starting)"
    case "$hs" in
      healthy|none) ok=true; break ;;
      unhealthy)    ok=false; break ;;
      *)            : ;;  # starting → keep waiting through start-period
    esac
  fi
  sleep 5
done
log "health ok=$ok"

if [ "$ok" != true ]; then
  if [ -n "$OLD_DIGEST" ]; then
    log "rolling back to $OLD_DIGEST"
    cat >"$OVERRIDE" <<YAML
services:
  $SERVICE:
    image: $OLD_DIGEST
YAML
    # Edge-Container nutzt dasselbe Image → auf denselben Stand zurück
    if [ -n "$EDGE" ]; then
      printf '  %s:\n    image: %s\n' "$EDGE" "$OLD_DIGEST" >>"$OVERRIDE"
    fi
    # ebenso der Funk-Sensor wlanwache
    if [ -n "$WLAN" ]; then
      printf '  %s:\n    image: %s\n' "$WLAN" "$OLD_DIGEST" >>"$OVERRIDE"
    fi
    docker compose ${WLAN:+--profile "$WLAN"} -f "$COMPOSE_DIR/docker-compose.yml" -f "$OVERRIDE" up -d --force-recreate "$SERVICE" $EDGE $WLAN >>"$LOG" 2>&1 || log "rollback up failed"
  else
    log "no old digest captured — cannot roll back (locally-built image?)"
  fi
else
  rm -f "$OVERRIDE"   # clear any stale rollback pin after a good update
  # Edge-Container (gleiches Image, docs/edge.md) auf das neue Image heben
  if [ -n "$EDGE" ]; then
    dc up -d --no-deps "$EDGE" >>"$LOG" 2>&1 || log "edge recreate failed"
  fi
  # Funk-Sensor wlanwache (gleiches Image) ebenso
  if [ -n "$WLAN" ]; then
    dcp "$WLAN" up -d --no-deps "$WLAN" >>"$LOG" 2>&1 || log "$WLAN recreate failed"
  fi
fi

RUN_DIGEST="$(repo_digest "$(running_cid)")"
PULLED_AT=$(( $(date +%s) * 1000 ))
printf '{"request_id":"%s","pulled_at":%s,"image_digest":"%s","ok":%s}\n' \
  "$REQUEST_ID" "$PULLED_AT" "$RUN_DIGEST" "$ok" >"$LASTPULL"
log "wrote last-pull ok=$ok digest=${RUN_DIGEST:-none}"

# erst jetzt, nach einem gelungenen Update: die Images der Dienste office und umwandeln nachziehen
# (nach einem Rollback nicht)
if [ "$ok" = true ]; then
  update_side "$OFFICE_SERVICE" || log "$OFFICE_SERVICE: update step failed"
  update_side "$UMW_SERVICE" || log "$UMW_SERVICE: update step failed"
fi

# Raspberry-Pi-Image: Host-Teile aus dem neuen Image nachziehen. Eigener Dienst, der erst nach diesem
# Skript läuft (After=gatecontrol-gateway-update.service) und das Bundle selbst aus dem Image liest;
# ohne gatecontrol-host-update (Synology, Linux, Pi ohne Nachrüstung) passiert hier nichts.
HOST_UPDATER="${GC_GW_HOST_UPDATER:-/usr/local/sbin/gatecontrol-host-update}"
if [ "$ok" = true ] && [ -x "$HOST_UPDATER" ] && command -v systemctl >/dev/null 2>&1; then
  if systemctl start --no-block "${GC_GW_HOST_UPDATE_UNIT:-gatecontrol-host-update.service}" >>"$LOG" 2>&1; then
    log "host parts: gatecontrol-host-update queued"
  else
    log "host parts: could not start gatecontrol-host-update"
  fi
fi
