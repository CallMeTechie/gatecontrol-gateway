#!/usr/bin/env bash
# WireGuard im Image gegen echte Tunnel: zwei Container nur mit NET_ADMIN und /dev/net/tun, die Gegenstelle
# („Hub“) mit wg-quick, das Gateway mit seinem eigenen Code (src/core/wireguard.js).
#
#  1. Fassungen: wireguard-tools mindestens $MIN_TOOLS, wireguard-go nennt eine Version, telemetry-Format
#  2. hochfahren mit PSK → Handshake, Ping, getStatus()
#  3. MTU = kleinste MTU auf dem Weg zum Endpunkt − 80 (1500 → 1420; Leitung mit 1492, z. B. PPPoE → 1412),
#     große Pakete kommen durch
#  4. neu binden mit dem Code des Gateways (src/uplink/uplink.js _rebindWg): neuer Port, sonst alles wie vorher
#  5. Schlüsselwechsel (Rekey): herunterfahren, neue Schlüssel und neuer PSK, wieder hoch
#  6. herunterfahren: Schnittstelle und wireguard-go sind weg
#  7. Notleitung mit dem Code des Gateways (src/uplink/uplink.js): umschalten und zurückschalten, der Tunnel
#     geht sofort über den neuen Weg – einmal ohne Verkehr im Tunnel, einmal mit Verkehr in beide Richtungen.
#     Kernel-Treiber und wireguard-go merken sich beide die Absenderadresse. wireguard-go läuft dafür wie auf
#     Kerneln vor 5.12 ohne UDP_GRO (mit UDP_GRO geht die Adresse in splitCoalescedMessages verloren, Stand
#     b3bc704) und zusätzlich ohne IPv6 (es meldet dann Port 0). Beides nachgestellt per seccomp; den
#     Kernel-Treiber berührt seccomp nicht.
#
# Kennt der Kernel WireGuard, nimmt wg-quick ihn statt wireguard-go. WG_IMPL=kernel oder
# WG_IMPL=wireguard-go verlangt genau das (für wireguard-go das Modul vorher entladen und sperren, s.
# test.yml), sonst schlägt der Test fehl.
#
# Aufruf: IMAGE=<Image des Gateways oder Container-Gateways> tests/live/wireguard-live.sh
# Räumt alles wieder ab (Präfix gcwgl-).
set -u
IMAGE="${IMAGE:-gatecontrol-gateway-container:local}"
WG_IMPL="${WG_IMPL:-}"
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
SEC=$(mktemp -d)
trap 'cleanup; rm -rf "$SEC"' EXIT
# UDP_GRO (Ebene 17, Option 104) → ENOPROTOOPT (92) wie auf älteren Kerneln
GRO='{"names":["setsockopt","getsockopt"],"action":"SCMP_ACT_ERRNO","errnoRet":92,"args":[{"index":1,"value":17,"op":"SCMP_CMP_EQ"},{"index":2,"value":104,"op":"SCMP_CMP_EQ"}]}'
# socket(AF_INET6 = 10) → EAFNOSUPPORT (97) wie mit ipv6.disable=1
V6='{"names":["socket"],"action":"SCMP_ACT_ERRNO","errnoRet":97,"args":[{"index":0,"value":10,"op":"SCMP_CMP_EQ"}]}'
echo "{\"defaultAction\":\"SCMP_ACT_ALLOW\",\"syscalls\":[$GRO]}" >"$SEC/alt.json"
echo "{\"defaultAction\":\"SCMP_ACT_ALLOW\",\"syscalls\":[$GRO,$V6]}" >"$SEC/alt-ohne-ipv6.json"

hub() { docker exec "$P-hub" "$@"; }
gw()  { docker exec "$P-gw" "$@"; }

start() { # MTU der Leitung, dann weitere Optionen für docker run
  local mtu=$1; shift
  cleanup
  docker network create -o "com.docker.network.driver.mtu=$mtu" "$P-net" >/dev/null || exit 1
  for n in hub gw; do
    docker run -d --name "$P-$n" --network "$P-net" --user 0:0 --read-only --tmpfs /run --tmpfs /etc/wireguard --tmpfs /tmp \
      --security-opt no-new-privileges --cap-drop ALL --cap-add NET_ADMIN --cap-add NET_RAW --device /dev/net/tun "$@" \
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
# Absenderadresse, unter der der Hub das Gateway gerade kennt
seen() { hub wg show "$IF" endpoints | sed -n 's/.*\t\([0-9.]*\):[0-9]*$/\1/p'; }
path_is() { # Text, Adresse: der Hub kennt das Gateway nach höchstens 3 s unter ihr (misst bis 40 s)
  local t0 ms; t0=$(date +%s%N)
  until [ "$(seen)" = "$2" ]; do
    ms=$((($(date +%s%N) - t0) / 1000000)); [ "$ms" -lt 40000 ] || break
    sleep 0.1
  done
  ms=$((($(date +%s%N) - t0) / 1000000))
  if [ "$ms" -le 3000 ]; then ok "$1 (nach $ms ms)"; else bad "$1: nach $ms ms $(seen)"; fi
}
wait_for() { # Datei im Gateway, höchstens 60 s
  local n=60; until gw test -e "$1"; do n=$((n - 1)); [ "$n" -gt 0 ] || return 1; sleep 1; done
}
# Festnetz = Adresse des Docker-Netzes, Ersatzrouter = zweite Adresse des Hubs, eigene zweite Adresse
# setzt das Gateway selbst. Echte Regeln, echte Prüfungen (Port zu = erreichbar), nur die Uhr läuft vor.
uplink_switch() { # ruhe | last
  local lan_ip
  lan_ip=$(docker inspect -f "{{(index .NetworkSettings.Networks \"$P-net\").IPAddress}}" "$P-gw")
  is "Ping über das Festnetz" gw ping -c 3 -W 2 10.99.0.1
  eq "Hub sieht das Festnetz" "$(seen)" "$lan_ip"
  if [ "$1" = last ]; then
    docker exec -d "$P-hub" ping -i 0.2 10.99.0.2
    docker exec -d "$P-gw" ping -i 0.2 10.99.0.1
  fi
  # der Hub antwortet immer von seiner eigenen Adresse, nicht von der des Ersatzrouters
  hub ip addr add 192.0.2.1/32 dev eth0
  hub ip route add 192.0.2.250/32 dev eth0 src "$HUB_IP"
  # Festnetz weg: Antworten an die Adresse im Festnetz gehen an eine MAC, die es nicht gibt (eine Sperre
  # per Route oder Regel umgeht der Kernel, wenn wireguard-go die Schnittstelle vorgibt)
  hub ip neigh replace "$lan_ip" lladdr 02:00:00:00:00:01 nud permanent dev eth0
  docker exec -d -e T_LAN="$lan_ip" -e T_HUB="$HUB_IP" "$P-gw" sh -c 'exec node -e "$0" >/tmp/uplink.log 2>&1' '
      const fs = require("node:fs"); const { execFile } = require("node:child_process");
      const { UplinkManager } = require("/app/src/uplink/uplink");
      let t = Date.now();
      const m = new UplinkManager({
        config: { serverUrl: `https://${process.env.T_HUB}`, wg: {} }, now: () => t, rand: () => 1,
        io: { exec: (b, a) => new Promise((r) => execFile(b, a, (e, so, se) => r({ ok: !e, stdout: so, stderr: se, code: e && e.code }))) },
        reporter: { post: async () => ({ ok: true, status: 200 }) }, resolve: async () => [],
        lan: () => ({ iface: "eth0", lanIp: process.env.T_LAN }) });
      const until = async (state) => { for (let i = 0; i < 40 && m.machine.state !== state; i++) { t += 10000; await m.tick(); } };
      (async () => {
        await m.apply({ enabled: true, router: "192.0.2.1", address: "192.0.2.250", prefix: 24, testIntervalMin: 1440, limitMb: 0, test: 0 });
        m.loop.stop();
        await until("failover"); fs.writeFileSync("/tmp/failover", "");
        while (!fs.existsSync("/tmp/landline")) await new Promise((r) => setTimeout(r, 200));
        await until("standby"); fs.writeFileSync("/tmp/standby", "");
        process.exit(0);
      })();'
  is "Festnetz weg: umgeschaltet" wait_for /tmp/failover
  # ohne Neubinden käme der Tunnel mit Verkehr erst nach etwa 15 s zurück (WireGuard gibt die alte Adresse
  # dann selbst auf), ohne Verkehr erst nach bis zu gut 2 min (nächster Schlüsselwechsel)
  path_is "Hub sieht die Ersatzleitung" 192.0.2.250
  is "Tunnel über die Ersatzleitung" gw ping -c 4 -W 2 10.99.0.1
  eq "Hub sieht weiter die Ersatzleitung" "$(seen)" 192.0.2.250
  hub ip neigh del "$lan_ip" dev eth0
  gw touch /tmp/landline
  is "Festnetz wieder da: zurückgeschaltet" wait_for /tmp/standby
  # ohne Neubinden bliebe er hier dauerhaft auf der Ersatzleitung: sie geht ja
  path_is "Hub sieht wieder das Festnetz" "$lan_ip"
  is "Tunnel nach dem Zurückschalten" gw ping -c 4 -W 2 10.99.0.1
  eq "Hub sieht weiter das Festnetz" "$(seen)" "$lan_ip"
}
mtu() { gw cat "/sys/class/net/$IF/mtu"; }

echo "== Leitung mit MTU 1500"
start 1500
tools=$(gw wg --version | sed -n 's/^wireguard-tools v\([0-9.]*\).*/\1/p')
if [ "$(printf '%s\n%s\n' "$MIN_TOOLS" "$tools" | sort -V | head -n1)" = "$MIN_TOOLS" ]; then ok "wireguard-tools $tools"; else bad "wireguard-tools ${tools:-?} < $MIN_TOOLS"; fi
goversion=$(gw wireguard-go --version | head -n1)
if [[ "$goversion" =~ ^wireguard-go\ v[0-9]+\.[0-9]+\.[0-9]+ ]]; then ok "$goversion"; else bad "wireguard-go ohne Version: '$goversion'"; fi
gw_up
if gw ip -d link show "$IF" | grep -q '^ *wireguard '; then impl=kernel; else impl=wireguard-go; fi
if [ -n "$WG_IMPL" ]; then eq "Umsetzung" "$impl" "$WG_IMPL"; else echo "  Umsetzung: $impl"; fi
is "Ping durch den Tunnel" gw ping -c 3 -W 2 10.99.0.1
is "getStatus(): Handshake frisch, PSK gesetzt, Keepalive 25" gw node -e '
  require("/app/src/core/wireguard").getStatus().then((s) => {
    const p = s.peers[0];
    process.exit(s.peers.length === 1 && p.handshakeAgeS !== null && p.handshakeAgeS < 60 && p.presharedKey && p.persistentKeepalive === 25 ? 0 : 1);
  }, () => process.exit(1));'
eq "MTU" "$(mtu)" 1420
is "großer Ping (1392 + 28 = 1420 Bytes)" gw ping -c 2 -W 2 -s 1392 10.99.0.1

echo "== Neu binden (Code des Gateways)"
# alles, was gleich bleiben muss: Schlüssel, PSK, Endpunkt, erlaubte Adressen, Keepalive
keep() { gw wg showconf "$IF" | grep -v '^ListenPort'; }
port=$(gw wg show "$IF" listen-port); before=$(keep)
is "_rebindWg" gw node -e '
  const { execFile } = require("node:child_process"); const { UplinkManager } = require("/app/src/uplink/uplink");
  let sets = 0;
  const exec = (b, a) => new Promise((r) => execFile(b, a, (e, so, se) => { if (a[0] === "set") { sets += 1; if (e) { console.error(se); process.exit(1); } } r({ ok: !e, stdout: so, stderr: se }); }));
  const m = new UplinkManager({ config: {}, io: { exec } });
  m._rebindWg().then(() => process.exit(sets === 1 ? 0 : 1));'
after=$(gw wg show "$IF" listen-port)
# Kernel ganz ohne IPv6: wireguard-go meldet immer Port 0, obwohl es lauscht (conn/bind_std.go)
if [ "$after" = 0 ] && ! gw test -e /proc/net/if_inet6; then echo "  Hinweis: Kernel ohne IPv6, wireguard-go meldet Port 0"
elif [ "$after" != "$port" ]; then ok "neuer Port ($port → $after)"; else bad "Port unverändert ($port)"; fi
if [ "$(keep)" = "$before" ]; then ok "sonst unverändert"; else bad "Einstellungen des Tunnels geändert"; fi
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

for traffic in ruhe last; do
  echo "== Notleitung mit IPv6 (falls der Kernel es kann), Verkehr: $traffic"
  start 1500 --security-opt "seccomp=$SEC/alt.json"
  gw_up
  uplink_switch "$traffic"
done

if [ "$impl" = wireguard-go ]; then
  for traffic in ruhe last; do
    echo "== Notleitung ohne IPv6, Verkehr: $traffic"
    start 1500 --security-opt "seccomp=$SEC/alt-ohne-ipv6.json"
    gw_up
    eq "gemeldeter Port" "$(gw wg show "$IF" listen-port)" 0
    uplink_switch "$traffic"
  done
fi

echo "== Ergebnis: $pass OK, $fail FEHLT"
[ "$fail" -eq 0 ]
