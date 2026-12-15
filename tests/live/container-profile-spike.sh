#!/usr/bin/env bash
# Spike zum Container-Profil (docs/feature-con10er-integration.md, Abschnitte 5.2 und 6.1).
#
#  1. Docker-DNS: Welche Namen löst der eingebaute Resolver (127.0.0.11) auf, wenn
#     ein Container an mehreren Netzen hängt und es in zwei Projekten denselben
#     Dienstnamen gibt? Geprüft: <service>, <service>.<netz>, <container>,
#     <container>.<netz> und der PTR-Eintrag der eigenen Adressen (Netznamen).
#  2. wireguard-go im Bridge-Netz: zwei Container nur mit NET_ADMIN und
#     /dev/net/tun (cap_drop ALL, read_only, no-new-privileges) bauen einen
#     Tunnel auf und pingen sich; ohne NET_ADMIN muss es scheitern.
#
# Aufruf: IMAGE=<image mit wireguard-go, wireguard-tools, iproute2> tests/live/container-profile-spike.sh
# Standard-Image: gatecontrol-gateway-container:local. Räumt alles wieder ab (Präfix gcspk-).
set -u
IMAGE="${IMAGE:-gatecontrol-gateway-container:local}"
P=gcspk
pass=0; fail=0
ok()  { echo "  OK    $*"; pass=$((pass + 1)); }
bad() { echo "  FEHLT $*"; fail=$((fail + 1)); }

cleanup() {
  docker rm -f "$P-a-web-1" "$P-b-web-1" "$P-gw" "$P-wg1" "$P-wg2" "$P-wg3" >/dev/null 2>&1
  docker network rm "$P-a_default" "$P-b_default" "$P-wg" >/dev/null 2>&1
}
trap cleanup EXIT
cleanup

run_sleep() { # name, network, alias...
  local name=$1 net=$2; shift 2
  local args=()
  for a in "$@"; do args+=(--network-alias "$a"); done
  docker run -d --name "$name" --network "$net" "${args[@]}" --entrypoint sleep "$IMAGE" 3600 >/dev/null
}

resolve() { # container, name → erste IPv4 oder leer
  docker exec "$1" sh -c "nslookup -type=a '$2' 127.0.0.11 2>/dev/null | awk '/^Address/ && !/127\.0\.0\.11/ {print \$2}' | head -n1"
}

echo "== 1. Docker-DNS mit zwei Projektnetzen"
docker network create "$P-a_default" >/dev/null
docker network create "$P-b_default" >/dev/null
# wie Compose: Alias = Dienstname, Containername <projekt>-<dienst>-<n>
run_sleep "$P-a-web-1" "$P-a_default" web
run_sleep "$P-b-web-1" "$P-b_default" web
run_sleep "$P-gw" "$P-a_default"
docker network connect "$P-b_default" "$P-gw"
ipa=$(docker inspect -f "{{(index .NetworkSettings.Networks \"$P-a_default\").IPAddress}}" "$P-a-web-1")
ipb=$(docker inspect -f "{{(index .NetworkSettings.Networks \"$P-b_default\").IPAddress}}" "$P-b-web-1")
echo "  $P-a-web-1=$ipa  $P-b-web-1=$ipb"
for n in web "web.$P-a_default" "web.$P-b_default" "$P-a-web-1" "$P-b-web-1" "$P-a-web-1.$P-a_default" "$P-b-web-1.$P-b_default"; do
  r=$(resolve "$P-gw" "$n")
  echo "  $n -> ${r:-(nicht aufgelöst)}"
done
[ "$(resolve "$P-gw" "$P-a-web-1")" = "$ipa" ] && ok "Containername eindeutig (Projekt a)" || bad "Containername Projekt a"
[ "$(resolve "$P-gw" "$P-b-web-1")" = "$ipb" ] && ok "Containername eindeutig (Projekt b)" || bad "Containername Projekt b"
[ "$(resolve "$P-gw" "web.$P-a_default")" = "$ipa" ] && ok "<service>.<netz> (a)" || bad "<service>.<netz> (a) nicht aufgelöst"
[ "$(resolve "$P-gw" "web.$P-b_default")" = "$ipb" ] && ok "<service>.<netz> (b)" || bad "<service>.<netz> (b) nicht aufgelöst"
w=$(docker exec "$P-gw" sh -c "nslookup -type=a web 127.0.0.11 2>/dev/null | awk '/^Address/ && !/127\.0\.0\.11/ {print \$2}' | sort | tr '\n' ' '")
echo "  bloßes 'web' -> $w (nur EINE Adresse, still das zuerst angehängte Netz – mehrdeutig)"
echo "  PTR der eigenen Adressen (Netznamen ohne Docker-Socket):"
for ip in $(docker exec "$P-gw" sh -c "ip -4 -o addr show scope global | awk '{print \$4}' | cut -d/ -f1"); do
  ptr=$(docker exec "$P-gw" sh -c "nslookup $ip 127.0.0.11 2>/dev/null | awk -F'name = ' '/name =/ {print \$2}' | head -n1")
  echo "    $ip -> ${ptr:-(kein PTR)}"
  case "$ptr" in *."$P-a_default"*|*."$P-b_default"*) ok "PTR nennt das Netz ($ip)";; *) bad "PTR ohne Netzname ($ip)";; esac
done

echo "== 2. wireguard-go im Bridge-Netz, nur NET_ADMIN"
docker network create "$P-wg" >/dev/null
k1=$(docker run --rm --entrypoint wg "$IMAGE" genkey); p1=$(echo "$k1" | docker run --rm -i --entrypoint wg "$IMAGE" pubkey)
k2=$(docker run --rm --entrypoint wg "$IMAGE" genkey); p2=$(echo "$k2" | docker run --rm -i --entrypoint wg "$IMAGE" pubkey)
wgrun() { # name, extra args...
  local name=$1; shift
  docker run -d --name "$name" --network "$P-wg" --user 0:0 --read-only --tmpfs /run --tmpfs /etc/wireguard \
    --security-opt no-new-privileges --cap-drop ALL "$@" \
    -e WG_QUICK_USERSPACE_IMPLEMENTATION=wireguard-go --entrypoint sleep "$IMAGE" 3600 >/dev/null
}
wgrun "$P-wg1" --cap-add NET_ADMIN --device /dev/net/tun
wgrun "$P-wg2" --cap-add NET_ADMIN --device /dev/net/tun
wgrun "$P-wg3" --device /dev/net/tun
ip1=$(docker inspect -f "{{(index .NetworkSettings.Networks \"$P-wg\").IPAddress}}" "$P-wg1")
conf() { # privkey, addr, peerpub, endpoint?
  printf '[Interface]\nPrivateKey = %s\nAddress = %s\nListenPort = 51820\n\n[Peer]\nPublicKey = %s\nAllowedIPs = 10.99.0.0/24\nPersistentKeepalive = 5\n' "$1" "$2" "$3"
  [ -n "${4:-}" ] && printf 'Endpoint = %s\n' "$4"
  return 0
}
conf "$k1" 10.99.0.1/24 "$p2" | docker exec -i "$P-wg1" sh -c 'cat > /etc/wireguard/gc0.conf; chmod 600 /etc/wireguard/gc0.conf'
conf "$k2" 10.99.0.2/24 "$p1" "$ip1:51820" | docker exec -i "$P-wg2" sh -c 'cat > /etc/wireguard/gc0.conf; chmod 600 /etc/wireguard/gc0.conf'
conf "$k2" 10.99.0.3/24 "$p1" "$ip1:51820" | docker exec -i "$P-wg3" sh -c 'cat > /etc/wireguard/gc0.conf; chmod 600 /etc/wireguard/gc0.conf'
docker exec "$P-wg1" wg-quick up /etc/wireguard/gc0.conf >/dev/null 2>&1 && ok "wg-quick up (wg1, NET_ADMIN)" || bad "wg-quick up wg1"
docker exec "$P-wg2" wg-quick up /etc/wireguard/gc0.conf >/dev/null 2>&1 && ok "wg-quick up (wg2, NET_ADMIN)" || bad "wg-quick up wg2"
if docker exec "$P-wg2" ping -c 2 -W 2 10.99.0.1 >/dev/null 2>&1; then ok "Ping durch den Tunnel wg2 -> wg1"; else bad "Ping durch den Tunnel"; fi
hs=$(docker exec "$P-wg1" wg show gc0 latest-handshakes | awk '{print $2}')
[ "${hs:-0}" -gt 0 ] && ok "Handshake gesehen" || bad "kein Handshake"
echo "  Capabilities wg1: $(docker exec "$P-wg1" sh -c 'grep CapEff /proc/1/status')"
if docker exec "$P-wg3" wg-quick up /etc/wireguard/gc0.conf >/dev/null 2>&1; then bad "ohne NET_ADMIN ging es trotzdem"; else ok "ohne NET_ADMIN scheitert wg-quick (erwartet)"; fi

echo "== Ergebnis: $pass OK, $fail FEHLT"
