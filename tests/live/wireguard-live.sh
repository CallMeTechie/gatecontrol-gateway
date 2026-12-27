#!/usr/bin/env bash
# WireGuard im Image gegen echte Tunnel: zwei Container nur mit NET_ADMIN und /dev/net/tun, die Gegenstelle
# („Hub“) mit wg-quick, das Gateway mit seinem eigenen Code (src/core/wireguard.js).
#
#  1. Fassungen: wireguard-tools mindestens $MIN_TOOLS, wireguard-go nennt eine Version, telemetry-Format
#  2. hochfahren mit PSK → Handshake, Ping, getStatus()
#  3. MTU = kleinste MTU auf dem Weg zum Endpunkt − 80 (1500 → 1420; Leitung mit 1492, z. B. PPPoE → 1412),
#     große Pakete kommen durch
#  4. Uplink-Wechsel (src/uplink/uplink.js _rebindWg): `wg set … listen-port`, der Tunnel hält
#  5. Schlüsselwechsel (Rekey): herunterfahren, neue Schlüssel und neuer PSK, wieder hoch
#  6. herunterfahren: Schnittstelle und wireguard-go sind weg
#
# Aufruf: IMAGE=<Image des Gateways oder Container-Gateways> tests/live/wireguard-live.sh
# Räumt alles wieder ab (Präfix gcwgl-).
set -u
IMAGE="${IMAGE:-gatecontrol-gateway-container:local}"
MIN_TOOLS="${MIN_TOOLS:-1.0.20260223}"
P=gcwgl
IF=gatecontrol0
pass=0; fail=0
ok()  { echo "  OK    $*"; pass=$((pass + 1)); }
bad() { echo "  FEHLT $*"; fail=$((fail + 1)); }
# is <text> <befehl…>: Befehl muss gelingen
is()  { local t=$1; shift; if "$@" >/dev/null 2>&1; then ok "$t"; else bad "$t"; fi; }
eq()  { if [ "$2" = "$3" ]; then ok "$1 ($2)"; else bad "$1: erwartet $3, ist ${2:-leer}"; fi; }

cleanup() {
  docker rm -f "$P-hub" "$P-gw" >/dev/null 2>&1
  docker network rm "$P-net" >/dev/null 2>&1
}
trap cleanup EXIT

hub() { docker exec "$P-hub" "$@"; }
gw()  { docker exec "$P-gw" "$@"; }

start() { # MTU der Leitung
  cleanup
  docker network create -o "com.docker.network.driver.mtu=$1" "$P-net" >/dev/null || exit 1
  for n in hub gw; do
    docker run -d --name "$P-$n" --network "$P-net" --user 0:0 --read-only --tmpfs /run --tmpfs /etc/wireguard --tmpfs /tmp \
      --security-opt no-new-privileges --cap-drop ALL --cap-add NET_ADMIN --cap-add NET_RAW --device /dev/net/tun \
      -e GC_WG_CONFIG_DIR=/run/wireguard -e WG_QUICK_USERSPACE_IMPLEMENTATION=wireguard-go \
      --entrypoint /sbin/tini "$IMAGE" -- sleep 3600 >/dev/null || exit 1
  done
  HUB_IP=$(docker inspect -f "{{(index .NetworkSettings.Networks \"$P-net\").IPAddress}}" "$P-hub")
  HK=$(hub wg genkey); HP=$(echo "$HK" | docker exec -i "$P-hub" wg pubkey)
  printf '[Interface]\nPrivateKey = %s\nAddress = 10.99.0.1/24\nListenPort = 51820\n' "$HK" \
    | docker exec -i "$P-hub" sh -c "umask 077; cat > /etc/wireguard/$IF.conf"
  is "Hub: wg-quick up" hub wg-quick up "/etc/wireguard/$IF.conf"
}

gw_up() { # neue Schlüssel, Peer am Hub eintragen, Tunnel mit dem Code des Gateways hochfahren
  GK=$(gw wg genkey); GP=$(echo "$GK" | docker exec -i "$P-gw" wg pubkey); PSK=$(gw wg genpsk)
  echo "$PSK" | docker exec -i "$P-hub" wg set "$IF" peer "$GP" preshared-key /dev/stdin allowed-ips 10.99.0.2/32
  is "Gateway: Tunnel hoch (writeConfAndBringUp)" docker exec \
    -e T_KEY="$GK" -e T_PUB="$HP" -e T_PSK="$PSK" -e T_EP="$HUB_IP:51820" "$P-gw" node -e '
      const e = process.env;
      require("/app/src/core/wireguard").writeConfAndBringUp({ wg: { privateKey: e.T_KEY, address: "10.99.0.2/24",
        serverPublicKey: e.T_PUB, presharedKey: e.T_PSK, endpoint: e.T_EP, allowedIps: "10.99.0.0/24" } })
        .then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });'
}
gw_down() { gw node -e 'require("/app/src/core/wireguard").bringDown().then(() => process.exit(0))'; }
mtu() { gw cat "/sys/class/net/$IF/mtu"; }

echo "== Leitung mit MTU 1500"
start 1500
tools=$(gw wg --version | sed -n 's/^wireguard-tools v\([0-9.]*\).*/\1/p')
if [ "$(printf '%s\n%s\n' "$MIN_TOOLS" "$tools" | sort -V | head -n1)" = "$MIN_TOOLS" ]; then ok "wireguard-tools $tools"; else bad "wireguard-tools ${tools:-?} < $MIN_TOOLS"; fi
goversion=$(gw wireguard-go --version | head -n1)
if [[ "$goversion" =~ ^wireguard-go\ v[0-9]+\.[0-9]+\.[0-9]+ ]]; then ok "$goversion"; else bad "wireguard-go ohne Version: '$goversion'"; fi
gw_up
is "Ping durch den Tunnel" gw ping -c 3 -W 2 10.99.0.1
is "getStatus(): Handshake frisch, PSK gesetzt, Keepalive 25" gw node -e '
  require("/app/src/core/wireguard").getStatus().then((s) => {
    const p = s.peers[0];
    process.exit(s.peers.length === 1 && p.handshakeAgeS !== null && p.handshakeAgeS < 60 && p.presharedKey && p.persistentKeepalive === 25 ? 0 : 1);
  }, () => process.exit(1));'
eq "MTU" "$(mtu)" 1420
is "großer Ping (1392 + 28 = 1420 Bytes)" gw ping -c 2 -W 2 -s 1392 10.99.0.1

echo "== Uplink-Wechsel: neu binden (gleicher Port)"
port=$(gw wg show "$IF" listen-port)
if [ "$port" = 0 ] && ! gw test -e /proc/net/if_inet6; then
  # Kernel ganz ohne IPv6: wireguard-go meldet Port 0, obwohl es lauscht (conn/bind_std.go, auch in 0.0.20250522)
  echo "  Hinweis: Kernel ohne IPv6, wireguard-go meldet Port 0 – Neubinden mit festem Port"
  is "wg set listen-port 45820" gw wg set "$IF" listen-port 45820
else
  if [ "${port:-0}" -gt 0 ]; then ok "Port $port"; else bad "kein Port gemeldet"; fi
  is "wg set listen-port $port" gw wg set "$IF" listen-port "$port"
  eq "Port unverändert" "$(gw wg show "$IF" listen-port)" "$port"
fi
is "Ping nach dem Neubinden" gw ping -c 3 -W 2 10.99.0.1

echo "== Schlüsselwechsel"
old=$GP
is "Tunnel herunter" gw_down
hub wg set "$IF" peer "$old" remove
gw_up
is "Ping mit neuen Schlüsseln" gw ping -c 3 -W 2 10.99.0.1

echo "== Herunterfahren"
gw_down
if gw test -e "/sys/class/net/$IF"; then bad "$IF ist noch da"; else ok "$IF weg"; fi
sleep 1
if gw sh -c 'grep -lx wireguard-go /proc/[0-9]*/comm' >/dev/null 2>&1; then bad "wireguard-go läuft noch"; else ok "wireguard-go beendet"; fi

echo "== Leitung mit MTU 1492"
start 1492
gw_up
eq "MTU" "$(mtu)" 1412
is "großer Ping (1384 + 28 = 1412 Bytes)" gw ping -c 2 -W 2 -s 1384 10.99.0.1

echo "== Ergebnis: $pass OK, $fail FEHLT"
[ "$fail" -eq 0 ]
