#!/usr/bin/env bash
# Zwei Home-Gateways im selben Heimnetz, so gestartet wie auf dem Raspberry Pi (Compose-Datei des Pi-Images, echter
# Tunnel, Server mit Haus-Failover und Freigabe): Übernahme der schwebenden Adressen und ihrer iptables-Regeln.
#
#   IPT1, IPT2   nft     = Kernel ohne x_tables wie auf dem Pi ab 6.18 (die Socket-Optionen von iptables-legacy lehnt
#                          seccomp ab, tests/live/kein-legacy.json); das Gateway muss die nf_tables-Fassung selbst finden
#                legacy  = wie auf einer Synology (GC_IPTABLES=legacy)
#
#  1. genau ein Gateway hält die Router-Adresse (.240), genau eines die Adresse der Freigabe (.250); ein Gerät geht
#     über die Router-Adresse, die Freigabe antwortet auf Port 445 durch den Tunnel
#  2. Halter ordentlich beendet → der Partner übernimmt beides; der Beendete gibt die Adressen ab
#  3. er kommt zurück → weiter genau ein Halter
#  4. Prozess des Halters hart beendet (Absturz) → Docker startet ihn neu, genau ein Halter, alles geht
#  5. Halter ohne Netz (Kabel, Strom) → der Partner übernimmt; er kommt zurück → genau ein Halter
#  6. Tunnel des Halters weg, sein Heimnetz geht noch → der Partner übernimmt die Freigabe
#
# Aufruf als root: IMAGE=<Home-Image> [IPT1=nft IPT2=nft] tests/live/home-pair.sh     Räumt alles ab (Präfix gcpair).
set -u
[ "$(id -u)" = 0 ] || { echo "Bitte als root ausführen (sudo)" >&2; exit 2; }
IMAGE="${IMAGE:-gatecontrol-gateway:local}"; IPT1="${IPT1:-nft}"; IPT2="${IPT2:-nft}"
P=gcpair; LAN=192.168.79
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DIR="$(mktemp -d)"
pass=0; fail=0; PEER=()
ok()  { echo "  OK    $*"; pass=$((pass + 1)); }
bad() { echo "  FEHLT $*"; fail=$((fail + 1)); }
is()  { local t=$1; shift; if "$@" >/dev/null 2>&1; then ok "$t"; else bad "$t"; fi; }
dc()  { local n=$1; shift; COMPOSE_PROJECT_NAME="$P$n" docker compose -f "$DIR/$n/docker-compose.yml" -f "$DIR/$n/override.yml" "$@"; }
gwc() { dc "$1" ps -a -q gateway | head -1; }
hub() { docker exec "$P-hub" "$@"; }
pi()  { local n=$1; shift; docker exec --privileged "$P-pi$n" "$@"; }
logs() { docker logs --tail "$2" "$1" 2>&1 | sed -E -e 's#[A-Za-z0-9+/]{42,43}=#***#g' -e 's#(gc_gw_)?[a-f0-9]{64}#***#g' | cut -c1-600; }
cleanup() {
  for n in 1 2; do [ -f "$DIR/$n/override.yml" ] && dc "$n" down -v -t 3 >/dev/null 2>&1; done
  docker rm -f -v "$P-pi1" "$P-pi2" "$P-hub" "$P-dev" >/dev/null 2>&1
  docker network rm "$P-lan" >/dev/null 2>&1
  rm -rf "$DIR"
}
[ -n "${KEEP:-}" ] || trap cleanup EXIT
# until_ok <Sekunden> <Befehl…>
until_ok() { local t=$(($(date +%s) + $1)); shift; until "$@" >/dev/null 2>&1; do [ "$(date +%s)" -lt "$t" ] || return 1; sleep 1; done; }

# beide bereit: das Haus-Failover ist eingerichtet (nach einem Start erst, wenn der Selbsttest durch ist)
ready() {
  hub node -e "
    const fs = require('fs');
    for (const k of ['a', 'c']) {
      const f = '/run/hb-' + k + '.json'; const h = JSON.parse(fs.readFileSync(f, 'utf8')).telemetry.house;
      if (Date.now() - fs.statSync(f).mtimeMs > 8000 || h.state !== 'active' || !['master', 'backup'].includes(h.role)) process.exit(1);
    }"
}
holds()  { pi "$1" ip -4 -o addr show dev eth0 | grep -q " $LAN\.$2/"; }
# holder <240|250>: Nummer des einzigen Gateways mit der Adresse (sonst Fehler)
holder() { local h=""; for n in 1 2; do if holds "$n" "$1"; then h="$h$n"; fi; done; [ ${#h} = 1 ] && echo "$h"; }
stable() { local v; for v in 240 250; do holder "$v" >/dev/null || return 1; done; }
fwd()    { docker exec "$(gwc "$1")" iptables -w -nvxL GC_HOUSE_FWD | awk '$3 == "ACCEPT" { print $1; exit }'; }
# Gerät → Router-Adresse → Weiterleitung im Halter (Zähler seiner Regel steigt)
house_ok() {
  local h a b; h="$(holder 240)" || return 1
  a="$(fwd "$h")"; docker exec "$P-dev" ping -c 3 -W 1 172.17.0.1 >/dev/null || return 1
  b="$(fwd "$h")"; [ "${b:-0}" -gt "${a:-0}" ]
}
share_ok() { docker exec "$P-dev" wget -qO- -T 4 "http://$LAN.250:445/freigabe" | grep -q '"ok":true'; }
paired() { docker exec "$(gwc "$1")" wget -qO- -T 4 "http://10.8.0.$((4 + $1)):9876/api/health"; }
all_ok() { # Text
  if until_ok "${2:-45}" stable; then ok "$1: genau ein Halter je Adresse (Router-Adresse $(holder 240), Freigabe $(holder 250))"; else bad "$1: Halter"; fi
  is "$1: Gerät geht über die Router-Adresse" until_ok 20 house_ok
  is "$1: Freigabe antwortet auf Port 445" until_ok 30 share_ok
}

[[ "$IPT1$IPT2" != *legacy* ]] || modprobe -a ip_tables iptable_filter iptable_nat >/dev/null 2>&1

echo "== Aufbau (Gateway 1: $IPT1, Gateway 2: $IPT2)"
docker network create --subnet "$LAN.0/24" "$P-lan" >/dev/null || exit 1
docker run -d --name "$P-hub" --network "$P-lan" --ip "$LAN.10" --cap-add NET_ADMIN --device /dev/net/tun --user 0:0 -e "T_LAN=$LAN" -e T_PAIR=1 \
  -v "$ROOT/tests/live/home-server.js:/home-server.js:ro" --entrypoint sleep "$IMAGE" infinity >/dev/null || exit 1
docker run -d --name "$P-dev" --network "$P-lan" --ip "$LAN.99" --cap-add NET_ADMIN --user 0:0 --entrypoint sleep "$IMAGE" infinity >/dev/null || exit 1
docker exec "$P-dev" ip route replace default via "$LAN.240"
HK=$(hub wg genkey); HP=$(echo "$HK" | docker exec -i "$P-hub" wg pubkey)
hubconf="$(printf '[Interface]\nPrivateKey = %s\nAddress = 10.8.0.1/24\nListenPort = 51820\n' "$HK")"
for n in 1 2; do
  docker run -d --name "$P-pi$n" --network "$P-lan" --ip "$LAN.$((19 + n))" --sysctl net.ipv4.ip_forward=1 --entrypoint sleep "$IMAGE" infinity >/dev/null || exit 1
  mkdir -p "$DIR/$n/config" "$DIR/$n/gateway-state" "$DIR/$n/gateway-cache" "$DIR/$n/deconz"
  GK=$(hub wg genkey); GP=$(echo "$GK" | docker exec -i "$P-hub" wg pubkey)
  hubconf+="$(printf '\n[Peer]\nPublicKey = %s\nAllowedIPs = 10.8.0.%s/32' "$GP" "$((4 + n))")"
  PEER[n]=$GP
  t=a; [ "$n" = 2 ] && t=c
  (umask 077; cat >"$DIR/$n/config/gateway.env" <<ENV
GC_SERVER_URL=http://$LAN.10:3000
GC_API_TOKEN=gc_gw_$(printf "$t%.0s" {1..64})
GC_GATEWAY_TOKEN=$(printf 'b%.0s' {1..64})
GC_TUNNEL_IP=10.8.0.$((4 + n))
GC_HEARTBEAT_INTERVAL_S=5
WG_PRIVATE_KEY=$GK
WG_PUBLIC_KEY=$GP
WG_ENDPOINT=$LAN.10:51820
WG_SERVER_PUBLIC_KEY=$HP
WG_ADDRESS=10.8.0.$((4 + n))/32
WG_ALLOWED_IPS=10.8.0.1/32
WG_DNS=10.8.0.1
ENV
)
  sed -E -e "s#ghcr\.io/callmetechie/gatecontrol-gateway:latest#$IMAGE#" -e "s#@[A-Z0-9]+_IMAGE@#busybox#" \
    -e "s#network_mode: host.*#network_mode: \"container:$P-pi$n\"#" "$ROOT/rpi/rootfs/opt/gatecontrol-gateway/docker-compose.yml" >"$DIR/$n/docker-compose.yml"
  v=IPT$n
  if [ "${!v}" = legacy ]; then printf 'services:\n  gateway:\n    environment: ["GC_IPTABLES=legacy"]\n' >"$DIR/$n/override.yml"
  else printf 'services:\n  gateway:\n    security_opt: ["seccomp=%s"]\n' "$ROOT/tests/live/kein-legacy.json" >"$DIR/$n/override.yml"; fi
done
echo "$hubconf" | docker exec -i "$P-hub" sh -c 'umask 077; cat > /etc/wireguard/gatecontrol0.conf'
is "Server: Tunnel" hub wg-quick up gatecontrol0
docker exec -d "$P-hub" node /home-server.js
is "Server: Konfiguration" until_ok 10 hub test -e /run/server-up

# wie mit Docker auf dem Host: FORWARD verwirft alles, was keine Regel erlaubt – in der Fassung dieses Hosts
for n in 1 2; do
  v=IPT$n; b=/usr/sbin/xtables-nft-multi; [ "${!v}" = legacy ] && b=/usr/local/bin/xtables-legacy-multi
  is "Host $n: FORWARD DROP" sh -c "docker exec --privileged --user 0:0 $P-pi$n $b iptables -N DOCKER && docker exec --privileged --user 0:0 $P-pi$n $b iptables -P FORWARD DROP"
done
for n in 1 2; do dc "$n" up -d --pull never gateway >/dev/null 2>&1 || bad "compose up $n"; done
for n in 1 2; do
  is "Gateway $n gekoppelt" until_ok 60 paired "$n"
  v=IPT$n; want="${!v}"; [ "$want" = nft ] && want=nf_tables
  is "Gateway $n nimmt $want" sh -c "docker exec $(gwc "$n") iptables -V | grep -q '$want'"
done

echo "== 1. Normalbetrieb"
all_ok "Start" 90
for n in 1 2; do
  t=a; [ "$n" = 2 ] && t=c
  is "Gateway $n: Selbsttest routing und vip, Haus-Failover aktiv, Umleitung gesetzt" until_ok 60 hub node -e "
    const t = JSON.parse(require('fs').readFileSync('/run/hb-$t.json', 'utf8')).telemetry;
    process.exit(t.platformCheck.routing.ok && t.platformCheck.vip.ok && t.house.state === 'active' && !t.house.problem && t.scan_egress_near.redirect === true && t.uplink.counter === 'iptables' ? 0 : 1);"
done

for v in 240 250; do
  name="Router-Adresse"; [ "$v" = 250 ] && name="Freigabe"
  echo "== 2./3. Halter ($name) ordentlich beendet, dann zurück"
  h="$(holder "$v")" || { bad "kein Halter"; continue; }
  docker stop -t 15 "$(gwc "$h")" >/dev/null; t0=$(date +%s)
  is "Partner übernimmt $name" until_ok 20 holds "$((3 - h))" "$v"
  echo "        nach $(($(date +%s) - t0)) s"
  for x in 240 250; do if holds "$h" "$x"; then bad "Beendeter gibt .$x ab"; else ok "Beendeter gibt .$x ab"; fi; done
  all_ok "nach der Übernahme"
  docker start "$(gwc "$h")" >/dev/null
  is "Gateway $h wieder gekoppelt" until_ok 60 paired "$h"
  sleep 6; is "beide bereit" until_ok 90 ready
  all_ok "zurück"
done

for v in 240 250; do
  echo "== 4. Halter von .$v stürzt ab (Prozess hart beendet)"
  h="$(holder "$v")" || { bad "kein Halter"; continue; }
  kill -9 "$(docker inspect -f '{{.State.Pid}}' "$(gwc "$h")")"
  if until_ok 60 paired "$h"; then ok "Docker hat Gateway $h neu gestartet"
  else bad "Docker hat Gateway $h neu gestartet"; logs "$(gwc "$h")" 200 | grep '"level":60' | tail -n 1; fi
  sleep 6; is "beide bereit" until_ok 90 ready
  all_ok "nach dem Absturz"
done

echo "== 5. Halter ohne Netz, dann zurück"
h="$(holder 240)" || { bad "kein Halter"; h=1; }
pi "$h" ip link set eth0 down; t0=$(date +%s)
is "Partner übernimmt die Router-Adresse" until_ok 10 holds "$((3 - h))" 240
echo "        nach $(($(date +%s) - t0)) s"
is "Partner hält die Freigabe" until_ok 10 holds "$((3 - h))" 250
is "Gerät geht über den Partner" until_ok 20 docker exec "$P-dev" ping -c 2 -W 1 172.17.0.1
is "Freigabe über den Partner" until_ok 30 share_ok
pi "$h" ip link set eth0 up; pi "$h" ip route replace default via "$LAN.1"
sleep 15
all_ok "Netz zurück" 60

echo "== 6. Tunnel des Halters weg, dann zurück"
is "beide bereit" until_ok 90 ready
h="$(holder 250)" || { bad "kein Halter"; h=1; }
hub wg set gatecontrol0 peer "${PEER[h]}" remove
is "Partner übernimmt die Freigabe" until_ok 40 holds "$((3 - h))" 250
is "Freigabe über den Partner" until_ok 30 share_ok
hub wg set gatecontrol0 peer "${PEER[h]}" allowed-ips "10.8.0.$((4 + h))/32"
sleep 15
all_ok "Tunnel zurück" 60

echo "== 7. Beendet: keine Adresse bleibt"
for n in 1 2; do docker stop -t 15 "$(gwc "$n")" >/dev/null; done
for n in 1 2; do for x in 240 250; do if holds "$n" "$x"; then bad "Gateway $n: .$x noch da"; else ok "Gateway $n: .$x weg"; fi; done; done

if [ "$fail" -gt 0 ]; then for n in 1 2; do echo "== Protokoll Gateway $n"; logs "$(gwc "$n")" 80; done; fi
echo "== Ergebnis: $pass OK, $fail FEHLT"
[ "$fail" -eq 0 ]
