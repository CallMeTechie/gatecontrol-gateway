#!/usr/bin/env bash
# Startet das Home-Gateway so, wie es auf dem Raspberry Pi läuft, und prüft, ob es gesund wird:
# Compose-Datei des Pi-Images (cap_drop, read_only, tmpfs, Volumes), gateway.env wie der Server sie
# schreibt (mit WG_DNS), echter Tunnel und ein Server, der viele Funktionen einschaltet.
# Statt des Host-Netzes bekommt es das Netz eines eigenen Containers („Pi“) in einem Docker-Netz.
#
#  1. Start: gesund ohne Neustart, Tunnel mit Handshake, Server und alle Programme erreichbar
#  2. Neustart des Containers: wieder gesund; Beenden: Tunnel und seine Dateien sind weg
#  3. Update mit deploy/update.sh aus einer lokalen Registry: erst auf eine Fassung, die beim Start abstürzt
#     (Rollback, Grund und Protokoll kommen beim Server an), dann auf die richtige, danach wieder Neustart
#  4. ohne read_only (eigene Compose-Datei): WG_DNS wirkt, beim Beenden kommt die alte resolv.conf zurück
#
# Aufruf als root: IMAGE=<Home-Image> [OLD_IMAGE=<Fassung vor dem Update>] tests/live/home-start.sh
# Auf dem Pi gehört alles root und update.sh läuft als root. Dateien eines anderen Benutzers kann das Gateway
# nicht lesen (cap_drop ALL, ohne DAC_OVERRIDE) – es zeigt dann nur seine Einrichtungsseite und gilt als gesund.
# Räumt alles wieder ab (Präfix gchome).
set -u
[ "$(id -u)" = 0 ] || { echo "Bitte als root ausführen (sudo)" >&2; exit 2; }
IMAGE="${IMAGE:-gatecontrol-gateway:local}"
P=gchome
LAN=192.168.77
REG=127.0.0.1:5077
REF="$REG/gatecontrol-gateway"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DIR="$(mktemp -d)"
export COMPOSE_PROJECT_NAME=$P
pass=0; fail=0
ok()  { echo "  OK    $*"; pass=$((pass + 1)); }
bad() { echo "  FEHLT $*"; fail=$((fail + 1)); }
is()  { local t=$1; shift; if "$@" >/dev/null 2>&1; then ok "$t"; else bad "$t"; fi; }
not() { ! "$@"; }

cleanup() {
  [ -f "$DIR/docker-compose.yml" ] && docker compose -f "$DIR/docker-compose.yml" down -v -t 5 >/dev/null 2>&1
  docker rm -f -v "$P-rw" "$P-pi" "$P-hub" "$P-reg" >/dev/null 2>&1
  docker network rm "$P-lan" >/dev/null 2>&1
  docker image rm "$REF:latest" "$P-next" "$P-kaputt" gatecontrol-gateway:rollback >/dev/null 2>&1
  docker run --rm -v "$DIR:/d" --entrypoint sh "$IMAGE" -c 'rm -rf /d/* /d/.[!.]*' >/dev/null 2>&1
  rm -rf "$DIR"
}
trap cleanup EXIT

hub() { docker exec "$P-hub" "$@"; }
pi()  { docker exec "$P-pi" "$@"; }
dc()  { docker compose -f "$DIR/docker-compose.yml" "$@"; }
gwc() { dc ps -a -q gateway | head -1; }
# Protokoll ohne Schlüssel und Tokens
logs() { docker logs --tail "$2" "$1" 2>&1 | sed -E -e 's#[A-Za-z0-9+/]{42,43}=#***#g' -e 's#(gc_gw_)?[a-f0-9]{64}#***#g' | cut -c1-1500; }
# healthy <Container>: gesund werden, ohne abzustürzen (höchstens 150 s) – und gekoppelt: die Verwaltungs-API
# lauscht nur an der Tunnel-Adresse. Im Einrichtungsmodus wäre der Healthcheck auch grün.
healthy() {
  local s i
  for ((i = 0; i < 50; i++)); do
    s="$(docker inspect -f '{{.State.Health.Status}} {{.RestartCount}}' "$1")"
    case "$s" in "healthy 0") docker exec "$1" wget -qO- -T 5 http://10.8.0.5:9876/api/health >/dev/null 2>&1 && return 0; s="$s, nicht gekoppelt"; break ;; *" 0") ;; *) break ;; esac
    sleep 3
  done
  echo "  Zustand: $s"; logs "$1" 25
  return 1
}
check() { if healthy "$2"; then ok "$1"; else bad "$1"; fi; }
handshake() {
  local i
  for ((i = 0; i < 20; i++)); do [ "$(hub wg show gatecontrol0 latest-handshakes | awk '{print $2}')" -gt "$1" ] && return 0; sleep 1; done
  return 1
}
iface() { pi test -e /sys/class/net/gatecontrol0; }

# Module für iptables-legacy kann nur der Host laden. NO_LEGACY=1: ohne sie, wie auf dem Raspberry Pi ab Kernel 6.18
if [ "${NO_LEGACY:-}" = 1 ]; then
  if grep -q '^iptable_' /proc/modules; then echo "NO_LEGACY=1, aber die Module sind geladen" >&2; exit 2; fi
else modprobe -a ip_tables iptable_filter iptable_nat iptable_mangle >/dev/null 2>&1; fi

echo "== Aufbau"
docker network create --subnet "$LAN.0/24" "$P-lan" >/dev/null || exit 1
docker run -d --name "$P-reg" -p "$REG:5000" registry:2 >/dev/null || exit 1
docker run -d --name "$P-pi" --network "$P-lan" --ip "$LAN.20" --sysctl net.ipv4.ip_forward=1 --entrypoint sleep "$IMAGE" infinity >/dev/null || exit 1
docker run -d --name "$P-hub" --network "$P-lan" --ip "$LAN.10" --cap-add NET_ADMIN --device /dev/net/tun --user 0:0 \
  -e "T_LAN=$LAN" -v "$ROOT/tests/live/home-server.js:/home-server.js:ro" --entrypoint sleep "$IMAGE" infinity >/dev/null || exit 1
HK=$(hub wg genkey); HP=$(echo "$HK" | docker exec -i "$P-hub" wg pubkey)
GK=$(hub wg genkey); GP=$(echo "$GK" | docker exec -i "$P-hub" wg pubkey); PSK=$(hub wg genpsk)
printf '[Interface]\nPrivateKey = %s\nAddress = 10.8.0.1/24\nListenPort = 51820\n[Peer]\nPublicKey = %s\nPresharedKey = %s\nAllowedIPs = 10.8.0.5/32\n' "$HK" "$GP" "$PSK" \
  | docker exec -i "$P-hub" sh -c 'umask 077; cat > /etc/wireguard/gatecontrol0.conf'
is "Server: Tunnel" hub wg-quick up gatecontrol0
docker exec -d "$P-hub" node /home-server.js
is "Server: Konfiguration" sh -c "for i in 1 2 3 4 5 6 7 8 9 10; do docker exec $P-hub test -e /run/server-up && exit 0; sleep 1; done; exit 1"

mkdir -p "$DIR/config" "$DIR/gateway-state" "$DIR/gateway-cache" "$DIR/deconz"
umask 077
# Aufbau wie buildEnvContent() im Server (services/gateways.js); jede gateway.env hat WG_DNS
cat >"$DIR/config/gateway.env" <<ENV
GC_SERVER_URL=http://$LAN.10:3000
GC_API_TOKEN=gc_gw_$(printf 'a%.0s' {1..64})
GC_GATEWAY_TOKEN=$(printf 'b%.0s' {1..64})
GC_TUNNEL_IP=10.8.0.5
GC_PROXY_PORT=8080
GC_API_PORT=9876
GC_HEARTBEAT_INTERVAL_S=5
GC_POLL_INTERVAL_S=300
WG_PRIVATE_KEY=$GK
WG_PUBLIC_KEY=$GP
WG_PRESHARED_KEY=$PSK
WG_ENDPOINT=$LAN.10:51820
WG_SERVER_PUBLIC_KEY=$HP
WG_ADDRESS=10.8.0.5/32
WG_ALLOWED_IPS=10.8.0.1/32
WG_DNS=10.8.0.1
ENV
umask 022
sed -E -e "s#ghcr\.io/callmetechie/gatecontrol-gateway:latest#$REF:latest#" -e "s#@[A-Z0-9]+_IMAGE@#busybox#" \
  -e "s#network_mode: host.*#network_mode: \"container:$P-pi\"#" \
  "$ROOT/rpi/rootfs/opt/gatecontrol-gateway/docker-compose.yml" >"$DIR/docker-compose.yml"

# legacy <iptables-Argumente>: die legacy-Fassung direkt, egal welche das Gateway gewählt hat
legacy() { docker exec "$(gwc)" /usr/local/bin/xtables-legacy-multi iptables -w "$@"; }
old="${OLD_IMAGE:-$IMAGE}"
docker tag "$old" "$REF:latest" && docker push -q "$REF:latest" >/dev/null || exit 1

echo "== Start ($old)"
dc up -d gateway edge >/dev/null 2>&1 || bad "compose up"
check "gesund" "$(gwc)"
is "Handshake" handshake 0
if pi sh -c 'ip -d link show gatecontrol0' | grep -q '^ *wireguard '; then echo "  WireGuard: Kernel"; else echo "  WireGuard: wireguard-go"; fi
is "Verwaltungs-API durch den Tunnel" hub wget -qO- http://10.8.0.5:9876/api/health

rest=0
if legacy -t nat -S >/dev/null 2>&1; then
  # Reste einer Version, die noch legacy benutzt hat (1.67.6): eigene Ketten und die Umleitung der Freigabe – und eine
  # fremde Regel, die bleiben muss
  rest=1
  legacy -N GC_HOUSE_FWD 2>/dev/null; legacy -I FORWARD 1 -j GC_HOUSE_FWD; legacy -A GC_HOUSE_FWD -s "$LAN.98/32" -j ACCEPT
  legacy -t nat -A PREROUTING -d "$LAN.250" -p tcp --dport 445 -j REDIRECT --to-ports 14450
  legacy -A INPUT -s 192.0.2.99/32 -j DROP
  # Docker des Hosts arbeitet mit nf_tables und sperrt dort FORWARD: das Gateway muss dorthin wechseln
  docker run --rm --user 0:0 --cap-add NET_ADMIN --network "container:$P-pi" --entrypoint /usr/sbin/xtables-nft-multi "$IMAGE" iptables -P FORWARD DROP \
    || bad "FORWARD DROP (nf_tables)"
fi

if [ -z "${OLD_IMAGE:-}" ]; then
  echo "== Update auf eine Fassung, die beim Start abstürzt"
  printf 'FROM %s\nUSER 0:0\nRUN printf "#!/bin/sh\\necho absichtlich kaputt >&2\\nexit 1\\n" > /usr/bin/wg-quick\n' "$IMAGE" | docker build -q -t "$P-kaputt" - >/dev/null || exit 1
  docker tag "$P-kaputt" "$REF:latest" && docker push -q "$REF:latest" >/dev/null || exit 1
  docker tag "$old" "$REF:latest"
  echo '{"request_id":"home-kaputt","target_version":"9.9.9"}' >"$DIR/gateway-state/pending-update"
  before=$(date +%s)
  GC_GW_COMPOSE_DIR="$DIR" GATEWAY_STATE_DIR="$DIR/gateway-state" bash "$ROOT/deploy/update.sh"
  check "zurückgerollt und gesund" "$(gwc)"
  is "Handshake nach dem Rollback" handshake "$before"
  is "Bericht des abgestürzten und des zurückgerollten Gateways beim Server" sh -c "for i in 1 2 3 4 5 6 7 8 9 10 11 12; do docker exec $P-hub node -e '
    const l = require(\"fs\").readFileSync(\"/run/reports.jsonl\", \"utf8\").trim().split(\"\\n\").map(JSON.parse).filter((r) => r.request_id === \"home-kaputt\" && r.reason === \"start_crash\" && /absichtlich kaputt/.test(r.log));
    process.exit(l.some((r) => r.source === \"start\") && l.some((r) => r.source === \"host\" && r.rolled_back === true && r.target_version === \"9.9.9\") ? 0 : 1);' && exit 0; sleep 3; done; exit 1"
  is "keine Schlüssel im Bericht" not docker exec "$P-hub" grep -qF -e "$GK" -e "$PSK" /run/reports.jsonl
fi

echo "== Update auf $IMAGE (deploy/update.sh)"
# eigene Fassung mit neuem Digest, auch wenn alt = neu
printf 'FROM %s\nLABEL gchome=next\n' "$IMAGE" | docker build -q -t "$P-next" - >/dev/null || exit 1
docker tag "$P-next" "$REF:latest" && docker push -q "$REF:latest" >/dev/null || exit 1
docker tag "$old" "$REF:latest" # wie auf dem Gerät: lokal liegt noch die alte Fassung
echo '{"request_id":"home-start","target_version":null}' >"$DIR/gateway-state/pending-update"
before=$(date +%s)
GC_GW_COMPOSE_DIR="$DIR" GATEWAY_STATE_DIR="$DIR/gateway-state" bash "$ROOT/deploy/update.sh"
if grep -q '"request_id":"home-start".*"ok":true' "$DIR/gateway-state/last-pull"; then ok "update.sh: gelungen"; else bad "update.sh"; tail -n 30 "$DIR/gateway-state/update.log"; fi
is "läuft mit der neuen Fassung" test "$(docker inspect -f '{{index .Config.Labels "gchome"}}' "$(gwc)")" = next
is "edge zieht mit" test "$(docker inspect -f '{{index .Config.Labels "gchome"}}' "$(dc ps -a -q edge)")" = next
check "gesund" "$(gwc)"
is "neuer Handshake" handshake "$before"

echo "== Programme mit echter Konfiguration"
gw() { docker exec "$(gwc)" "$@"; }
sleep "${SETTLE:-45}"
is "Heimnetz: DNS-Filter sperrt" sh -c "docker exec $P-hub nslookup -type=a blocked.example.com $LAN.20 2>&1 | grep -q 'Address: 0.0.0.0'"
fassung="$(gw iptables -V)"; echo "  $fassung"
[ "${NO_LEGACY:-}" != 1 ] || is "ohne Module: iptables über nf_tables" grep -q nf_tables <<<"$fassung"
if [ "$rest" = 1 ]; then
  is "wechselt zu nf_tables" grep -q nf_tables <<<"$fassung"
  is "Reste in der legacy-Fassung weg" not sh -c "docker exec $(gwc) /usr/local/bin/xtables-legacy-multi iptables-save | grep -E 'GC_|dport 445'"
  is "fremde legacy-Regel bleibt" legacy -C INPUT -s 192.0.2.99/32 -j DROP
fi
is "keepalived läuft" gw pidof keepalived
is "keepalived: Router-Adresse des Haus-Failovers liegt an" sh -c "docker exec $P-pi ip addr show dev eth0 | grep -q '$LAN.240/'"
is "keepalived: Adresse der Freigabe liegt an" sh -c "docker exec $P-pi ip addr show dev eth0 | grep -q '$LAN.250/'"
is "Umleitung der Freigabe (iptables)" sh -c "docker exec $(gwc) iptables -t nat -S PREROUTING | grep -q '$LAN.250/32.*14450'"
is "L4-Route lauscht" hub nc -z -w 3 10.8.0.5 12222
is "Notleitung und Plattform: Selbsttest wie erwartet" hub node -e '
  const t = JSON.parse(require("fs").readFileSync("/run/hb.json", "utf8")).telemetry;
  console.log(JSON.stringify(t.platformCheck));
  process.exit(["routing", "vip", "dhcp"].every((k) => t.platformCheck[k] && t.platformCheck[k].ok === true) ? 0 : 1);'
dc up -d --no-deps dhcp >/dev/null 2>&1
is "Kea startet und vergibt Adressen" sh -c "for i in \$(seq 60); do docker compose -f '$DIR/docker-compose.yml' logs dhcp 2>&1 | grep -q DHCP4_STARTED && exit 0; sleep 2; done; exit 1"
if [ -n "${KEEP_OUT:-}" ]; then hub cat /run/hb.json >"$KEEP_OUT.hb.json"; docker logs "$(gwc)" >"$KEEP_OUT.log" 2>&1; dc logs edge dhcp >"$KEEP_OUT.side.log" 2>&1; fi

echo "== Absturz (Prozess hart beendet)"
before=$(date +%s); sleep 1; n0="$(docker inspect -f '{{.RestartCount}}' "$(gwc)")"
kill -9 "$(docker inspect -f '{{.State.Pid}}' "$(gwc)")"
is "Docker startet es neu, wieder gekoppelt" sh -c "sleep 3; for i in \$(seq 30); do docker exec $(gwc) wget -qO- -T 3 http://10.8.0.5:9876/api/health && exit 0; sleep 1; done; exit 1"
is "ein Neustart genügt" test "$(docker inspect -f '{{.RestartCount}}' "$(gwc)")" -le $((n0 + 1))
is "neuer Handshake" handshake "$before"

echo "== Neustart und Beenden"
before=$(date +%s); sleep 1
docker restart -t 15 "$(gwc)" >/dev/null
check "nach dem Neustart gesund" "$(gwc)"
is "neuer Handshake" handshake "$before"
docker stop -t 15 "$(gwc)" >/dev/null
is "beendet: Tunnel abgebaut" not iface

echo "== ohne read_only: WG_DNS wirkt"
docker run -d --name "$P-rw" --network "$P-lan" --user 0:0 --cap-drop ALL --cap-add NET_ADMIN --cap-add NET_BIND_SERVICE --cap-add NET_RAW \
  --cap-add SETUID --cap-add SETGID --device /dev/net/tun -v "$DIR/config:/config" "$IMAGE" >/dev/null
resolv="$(docker inspect -f '{{.ResolvConfPath}}' "$P-rw")"
check "gesund" "$P-rw"
is "Namensserver ist 10.8.0.1" docker exec "$P-rw" grep -qx 'nameserver 10.8.0.1' /etc/resolv.conf
is "Neubinden beim Leitungswechsel lässt ihn stehen" sh -c "docker exec $P-rw node -e '
  const { execFile } = require(\"node:child_process\"); const { UplinkManager } = require(\"/app/src/uplink/uplink\");
  const exec = (b, a) => new Promise((r) => execFile(b, a, (e, so, se) => r({ ok: !e, stdout: so, stderr: se })));
  new UplinkManager({ config: {}, io: { exec } })._rebindWg().then(() => process.exit(0));' && docker exec $P-rw grep -qx 'nameserver 10.8.0.1' /etc/resolv.conf"
docker stop -t 15 "$P-rw" >/dev/null
if $(test -r "$resolv" || echo sudo) grep -q 'Docker Engine' "$resolv"; then ok "beendet: resolv.conf wie vorher"; else bad "resolv.conf nicht zurückgestellt"; fi
docker start "$P-rw" >/dev/null
check "zweiter Start gesund" "$P-rw"

if [ "$fail" -gt 0 ]; then echo "== Protokoll des Gateways"; logs "$(gwc)" 60; echo "== ohne read_only"; logs "$P-rw" 40; fi
echo "== Ergebnis: $pass OK, $fail FEHLT"
[ "$fail" -eq 0 ]
