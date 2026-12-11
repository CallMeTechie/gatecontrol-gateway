#!/usr/bin/env bash
#
# GateControl Gateway — Proxmox VE LXC Installer
#
# Run on the Proxmox host shell:
#
#   bash -c "$(curl -fsSL https://dl.activ8.dev/callmetechie/gatecontrol-gateway/latest/install-pve.sh)"
#
# Downloads come from ACTIV.8, the vendor's delivery service: the newest
# version from <DELIVERY_URL>/stable/latest.json, the bundle from
# <DELIVERY_URL>/<version>/gateway-bundle.tar.gz (a 302 to the release
# storage, so curl needs -L). This script itself is a release file, too.
#
# Subcommands:
#   install (default)        Create + provision a new LXC
#   update <ctid>            Bring Node.js up to date (NodeSource 24.x), then
#                            pull latest release into existing LXC + restart
#   remove <ctid>            Stop and destroy the LXC
#
# Layout inside the container:
#   /opt/gatecontrol-gateway/         Source tree (npm-installed)
#   /opt/gatecontrol-gateway.previous Backup of last version (created by update)
#   /etc/gatecontrol-gateway/gateway.env  Env file (pairing code or downloaded gateway.env)
#   /etc/systemd/system/gatecontrol-gateway.service  systemd unit
#
# The gateway runs natively in the container (systemd, no Docker). Everything
# that needs a second container is therefore not part of this installation:
# the edge container (edge plugins) and the MQTT broker. GateControl says so
# on the gateway's page; who needs them installs the gateway with Docker in a
# VM instead (GateControl → Gateways → "Add gateway" → "Other Linux machine").
#

set -euo pipefail

readonly DELIVERY_URL="https://dl.activ8.dev/callmetechie/gatecontrol-gateway"
readonly DEFAULT_HOSTNAME="gatecontrol-gateway"
readonly DEFAULT_RAM=512
readonly DEFAULT_CORES=1
readonly DEFAULT_DISK=4
readonly DEFAULT_BRIDGE="vmbr0"

# ── Output helpers ────────────────────────────────────────────────────
_c_reset='\033[0m'
_c_blue='\033[1;34m'
_c_green='\033[1;32m'
_c_yellow='\033[1;33m'
_c_red='\033[1;31m'

# All status helpers write to stderr so functions that legitimately
# echo their result on stdout (e.g. redeem_pairing_token returning a
# tmp-file path captured via "$(...)") don't leak the [INFO]/[OK] lines
# into the caller's variable. Reported in the wild: ENV_FILE captured
# the entire "[INFO] Redeeming…\n[OK] materialised at …\n/tmp/…"
# multi-line string and the next [ -f "$ENV_FILE" ] failed.
msg_info() { printf '%b[INFO]%b %s\n' "$_c_blue"   "$_c_reset" "$*" >&2; }
msg_ok()   { printf '%b[OK]%b   %s\n' "$_c_green"  "$_c_reset" "$*" >&2; }
msg_warn() { printf '%b[WARN]%b %s\n' "$_c_yellow" "$_c_reset" "$*" >&2; }
msg_err()  { printf '%b[ERR]%b  %s\n' "$_c_red"    "$_c_reset" "$*" >&2; }
die()      { msg_err "$*"; exit 1; }

# ── Pre-flight checks (PVE-only) ──────────────────────────────────────

# Install Debian packages on the host if any are missing. Used for the
# small handful of helpers (jq, whiptail) that PVE doesn't always ship
# with — auto-install is friendlier than aborting with a manual
# 'apt install' instruction.
ensure_host_pkgs() {
  local missing=()
  local entry pkg cmd
  for entry in "$@"; do
    pkg="${entry%%:*}"
    cmd="${entry#*:}"
    command -v "$cmd" >/dev/null 2>&1 || missing+=("$pkg")
  done
  [ ${#missing[@]} -eq 0 ] && return 0

  # Detect a held APT lock up front so users don't sit on a frozen
  # install — a Proxmox host can have unattended-upgrades or its own
  # apt sweep running in the background.
  if command -v fuser >/dev/null 2>&1 \
     && fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1; then
    msg_warn "APT lock is held by another process — likely unattended-upgrades or pve-daily-update."
    msg_warn "Wait for it to finish, or run:  ps aux | grep -E 'apt|dpkg'"
    die "Cannot install ${missing[*]} while APT is locked"
  fi

  msg_info "Installing missing host packages: ${missing[*]}"
  msg_info "(running 'apt-get update + install' — output below)"
  # Don't silence apt: a network-stalled enterprise repo or a 401 against
  # pve-enterprise looks identical to a hang from the user's side. Show
  # everything; a 30 s update is normal, 5 min means something's wrong
  # and the user should see why.
  if ! DEBIAN_FRONTEND=noninteractive apt-get update; then
    die "apt-get update failed — fix sources (e.g. disable pve-enterprise repo without subscription) and retry"
  fi
  if ! DEBIAN_FRONTEND=noninteractive apt-get install -y "${missing[@]}"; then
    die "apt-get install failed for: ${missing[*]}"
  fi
  msg_ok "Host packages installed"
}

preflight() {
  [ "$EUID" -eq 0 ] || die "Must run as root on the Proxmox host"
  command -v pveversion >/dev/null 2>&1 || die "pveversion missing — not a Proxmox host?"
  command -v pct        >/dev/null 2>&1 || die "pct command missing — Proxmox required"
  # Auto-install jq / whiptail on bare PVE installs that don't include them.
  ensure_host_pkgs whiptail:whiptail jq:jq
}

# ── Storage / template / network detection ────────────────────────────

# Pick the first active storage that supports rootdir (LXC root volumes)
detect_storage() {
  local sto
  sto=$(pvesm status -content rootdir 2>/dev/null \
        | awk 'NR>1 && $3=="active" {print $1; exit}')
  [ -n "$sto" ] || die "No active rootdir storage found — configure one in Datacenter → Storage"
  echo "$sto"
}

# Find or download the Debian 12 standard template
ensure_template() {
  local tpl
  tpl=$(pveam list local 2>/dev/null \
        | awk -F'/' '/debian-12-standard/ {print $NF}' \
        | awk '{print $1}' \
        | head -1)
  if [ -z "$tpl" ]; then
    msg_info "Debian 12 template not present — refreshing pveam index..."
    pveam update >/dev/null
    tpl=$(pveam available --section system 2>/dev/null \
          | awk '/debian-12-standard/ {print $2}' \
          | head -1)
    [ -n "$tpl" ] || die "No debian-12-standard template available in pveam"
    msg_info "Downloading template: $tpl"
    pveam download local "$tpl" >/dev/null || die "Template download failed"
  fi
  msg_ok "Template ready: $tpl"
  TEMPLATE_VOLID="local:vztmpl/$tpl"
}

# ── Env-file handling ─────────────────────────────────────────────────

# Trade a pairing token (XXXX-XXXX-XXXX-XXXX@host) for the gateway.env
# content via the server's POST /api/v1/gateway/pair endpoint. Writes to
# a tmp file and echoes the path. Caller validates as usual.
redeem_pairing_token() {
  local token="$1"
  local code="${token%@*}"
  local host="${token##*@}"
  if [ -z "$code" ] || [ -z "$host" ] || [ "$code" = "$token" ]; then
    die "Invalid pairing token format — expected XXXX-XXXX-XXXX-XXXX@hostname"
  fi
  if ! [[ "$code" =~ ^[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}$ ]]; then
    die "Invalid pairing code segment — expected 4 groups of 4 hex chars"
  fi

  local tmp
  tmp=$(mktemp /tmp/gateway.env.XXXXXX)
  chmod 600 "$tmp"

  msg_info "Redeeming pairing token at https://${host}/api/v1/gateway/pair ..."
  local body_file
  body_file=$(mktemp)
  local http_code
  http_code=$(curl -fsS --max-time 30 \
    -o "$body_file" -w "%{http_code}" \
    -X POST "https://${host}/api/v1/gateway/pair" \
    -H "Content-Type: application/json" \
    -d "{\"code\":\"${code^^}\"}" 2>/dev/null) || http_code=000

  if [ "$http_code" != "200" ]; then
    local err
    err=$(jq -r '.error // "unknown"' <"$body_file" 2>/dev/null || echo "unknown")
    rm -f "$body_file" "$tmp"
    case "$http_code" in
      400) die "Pairing failed: ${err} (code already used, expired, or never existed). Generate a new one in GateControl (Gateways → Add gateway → Proxmox)." ;;
      429) die "Pairing rate-limited: too many attempts from this IP — wait a few minutes and retry." ;;
      000) die "Pairing failed: could not reach https://${host} (DNS / connectivity / TLS — verify the hostname)." ;;
      *)   die "Pairing failed with HTTP $http_code: $err" ;;
    esac
  fi

  # Server returns { "ok": true, "envContent": "GC_SERVER_URL=...\n..." }.
  jq -r '.envContent' <"$body_file" >"$tmp"
  rm -f "$body_file"

  if [ ! -s "$tmp" ]; then
    rm -f "$tmp"
    die "Pairing succeeded but envContent was empty — server bug, please report"
  fi
  msg_ok "Pairing token redeemed; gateway.env materialised at $tmp"
  echo "$tmp"
}

prompt_env_file() {
  local default_path="/root/gateway.env"

  # Plain-text explanation BEFORE any whiptail call — some terminals
  # (especially bash -c "$(curl ...)" invocations under SSH) render the
  # first msgbox invisibly and the user has to press ESC blind to
  # advance. Plain text always shows.
  cat >&2 <<'EOF'

Two ways to provision this gateway:

  Option A (one-shot, recommended): in GateControl open Gateways →
    "Add gateway" → Proxmox and paste the command shown there — it
    includes the pairing code via --token and skips all prompts.

  Option B: copy a gateway.env of this gateway to this host (e.g. via
    scp) and provide its path below.

EOF

  local path
  path=$(whiptail --title "Path to gateway.env" --inputbox \
    "Absolute path to gateway.env on this host:" 10 70 "$default_path" 3>&1 1>&2 2>&3) \
    || die "Cancelled by user"
  echo "$path"
}

validate_env_file() {
  local f="$1"
  local missing=()
  for key in GC_SERVER_URL GC_API_TOKEN GC_GATEWAY_TOKEN GC_TUNNEL_IP \
             WG_PRIVATE_KEY WG_PUBLIC_KEY WG_ENDPOINT WG_SERVER_PUBLIC_KEY WG_ADDRESS; do
    grep -qE "^${key}=" "$f" || missing+=("$key")
  done
  [ ${#missing[@]} -eq 0 ] || die "gateway.env is missing required keys: ${missing[*]}"
}

# ── LXC creation ──────────────────────────────────────────────────────

create_lxc() {
  local ctid="$1" hostname="$2" storage="$3" bridge="$4" ram="$5" cores="$6" disk="$7"

  msg_info "Creating LXC $ctid (hostname=$hostname)..."
  pct create "$ctid" "$TEMPLATE_VOLID" \
    --hostname "$hostname" \
    --memory "$ram" \
    --cores "$cores" \
    --rootfs "$storage:$disk" \
    --net0 "name=eth0,bridge=$bridge,ip=dhcp,firewall=0" \
    --features "nesting=1,keyctl=1" \
    --unprivileged 1 \
    --onboot 1 \
    --start 0 \
    --description "GateControl Home Gateway — managed by install-pve.sh" \
    >/dev/null
  msg_ok "LXC $ctid created"
}

# Append TUN device passthrough to /etc/pve/lxc/<id>.conf so wireguard-tools
# can open /dev/net/tun. Without this an unprivileged LXC has no access.
patch_lxc_conf_for_wg() {
  local ctid="$1"
  local conf="/etc/pve/lxc/${ctid}.conf"
  [ -f "$conf" ] || die "LXC config file missing: $conf"

  if ! grep -q '/dev/net/tun' "$conf"; then
    cat >>"$conf" <<'EOF'

# WireGuard TUN device passthrough (added by gatecontrol-gateway installer)
lxc.cgroup2.devices.allow: c 10:200 rwm
lxc.mount.entry: /dev/net/tun dev/net/tun none bind,create=file
EOF
    msg_ok "Patched $conf for WireGuard TUN passthrough"
  else
    msg_info "TUN passthrough already configured in $conf"
  fi
}

wait_for_network() {
  local ctid="$1"
  msg_info "Waiting for container network..."
  local attempt=0
  while [ "$attempt" -lt 30 ]; do
    if pct exec "$ctid" -- sh -c 'getent hosts dl.activ8.dev >/dev/null 2>&1'; then
      msg_ok "Network ready"
      return 0
    fi
    sleep 1
    attempt=$((attempt + 1))
  done
  die "Container network did not come up within 30s"
}

# ── In-container provisioning ─────────────────────────────────────────

# Node.js inside the container. The gateway needs Node >= 22.20 (package.json
# "engines") and Node 24 for post-quantum TLS when pairing (OpenSSL 3.5,
# hybrid X25519MLKEM768). Containers created before that still run Node 20
# from NodeSource — so the same script is used by a fresh install and by
# 'update': it moves the NodeSource repo to the target line (setup_<N>.x,
# which rewrites keyring + apt source) and upgrades the nodejs package.
#
#   bash gatecontrol-node.sh check    exit 0 = up to date, 3 = needs upgrade
#   bash gatecontrol-node.sh ensure   upgrade if needed (no-op otherwise),
#                                     verify 'node -v' afterwards
#
# Target per architecture, like the Docker image (Dockerfile NODE_VERSION /
# NODE_VERSION_ARMV7): armhf → Node 22 (>= 22.20, no Node 24 for armv7),
# everything else → Node 24.
readonly NODE_SCRIPT_IN_CT="/root/gatecontrol-node.sh"

build_node_script() {
  local out="$1"
  cat >"$out" <<'SCRIPT'
#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C LANG=C
unset LC_CTYPE LC_MESSAGES LANGUAGE
export DEBIAN_FRONTEND=noninteractive

mode="${1:-ensure}"

arch=$(dpkg --print-architecture 2>/dev/null || uname -m)
case "$arch" in
  armhf|armel|armv7l|armv6l) want_major=22; want_minor=20 ;;
  *)                         want_major=24; want_minor=0 ;;
esac

# "v24.11.1" → ok if major > want, or major == want and minor >= want_minor
node_ok() {
  local v="${1#v}" ma mi
  ma="${v%%.*}"; mi="${v#*.}"; mi="${mi%%.*}"
  [[ "$ma" =~ ^[0-9]+$ && "$mi" =~ ^[0-9]+$ ]] || return 1
  [ "$ma" -gt "$want_major" ] || { [ "$ma" -eq "$want_major" ] && [ "$mi" -ge "$want_minor" ]; }
}

current_node() { command -v node >/dev/null 2>&1 && node -v 2>/dev/null || true; }

current=$(current_node)
target="${want_major}.x"
[ "$want_minor" -gt 0 ] && target=">= ${want_major}.${want_minor}"

case "$mode" in
  check)
    echo "Node.js in container: ${current:-not installed} (arch ${arch}, needed: ${target})"
    node_ok "$current" && exit 0
    exit 3
    ;;
  ensure) ;;
  *) echo "usage: $0 check|ensure" >&2; exit 2 ;;
esac

if node_ok "$current"; then
  echo "Node.js ${current} already up to date (needed: ${target}) — nothing to do"
else
  echo "Node.js ${current:-not installed} → ${want_major}.x (NodeSource, arch ${arch})"
  curl -fsSL "https://deb.nodesource.com/setup_${want_major}.x" | bash -
  apt-get install -y -q nodejs
  hash -r
  current=$(current_node)
  if ! node_ok "$current"; then
    echo "node -v reports '${current:-nothing}' after the install, needed: ${target}" >&2
    exit 1
  fi
fi

ssl=$(node -p process.versions.openssl 2>/dev/null || echo unknown)
echo "Node.js $(node -v), OpenSSL ${ssl}"
ssl_ma="${ssl%%.*}"; ssl_mi="${ssl#*.}"; ssl_mi="${ssl_mi%%.*}"
if ! [[ "$ssl_ma" =~ ^[0-9]+$ && "$ssl_mi" =~ ^[0-9]+$ ]] \
   || [ "$ssl_ma" -lt 3 ] || { [ "$ssl_ma" -eq 3 ] && [ "$ssl_mi" -lt 5 ]; }; then
  echo "WARNING: OpenSSL ${ssl} < 3.5 — TLS when pairing without X25519MLKEM768" >&2
fi
SCRIPT
}

push_node_script() {
  local ctid="$1" tmp
  tmp=$(mktemp)
  build_node_script "$tmp"
  pct push "$ctid" "$tmp" "$NODE_SCRIPT_IN_CT" --perms 0755
  rm -f "$tmp"
}


# Generate the bootstrap script that runs INSIDE the new LXC. Kept as a
# heredoc into a temp file so we can `pct push` it and execute — pct exec
# with multi-line stdin via -- bash -c '<huge string>' is fragile.
build_setup_script() {
  local out="$1"
  cat >"$out" <<'SCRIPT'
#!/usr/bin/env bash
set -euo pipefail

# Suppress the inherited locale that pct exec brings from the PVE host
# (typically en_US.UTF-8) but isn't generated in the fresh LXC. Setup
# tools (apt, perl, locale, …) don't need anything beyond the C locale,
# which is always available, and forcing it shuts up the cascade of
# "Cannot set LC_*: No such file or directory" warnings.
export LC_ALL=C LANG=C
unset LC_CTYPE LC_MESSAGES LANGUAGE
export DEBIAN_FRONTEND=noninteractive

DELIVERY_URL="https://dl.activ8.dev/callmetechie/gatecontrol-gateway"
LATEST_TAG="${LATEST_TAG:-}"

step() { printf '\n\033[1;34m[setup %s]\033[0m %s\n' "$1" "$2"; }

step '1/4' 'apt update + base packages (~30 s)'
# Use -q (one q): suppresses progress bars but still prints package
# names and counts so the user can see the install is alive.
# openresolv supplies /usr/sbin/resolvconf which wg-quick invokes when
# WG_DNS is set. Without it wg-quick aborts with "resolvconf: command
# not found" (exit 127) before the WG link is up. Debian 12 standard
# LXC template doesn't ship it.
# keepalived + conntrack: Haus-Failover (docs/house-failover.md) – schwebende Router-Adresse (VRRP) und das
# Vergessen der Verbindungen beim Wegwechsel. Beide laufen nur, wenn der Server es einschaltet.
apt-get update -q
apt-get install -y -q \
  curl ca-certificates gnupg jq tar \
  wireguard-tools iproute2 iptables \
  openresolv keepalived conntrack
# das Paket keepalived bringt einen eigenen Dienst mit – das Gateway startet seinen keepalived selbst
systemctl disable --now keepalived >/dev/null 2>&1 || true
# „Fernwartung per SSH“ (docs/deployment/raspberry-pi.md): das Gateway schaltet sshd nur auf Wunsch aus dem
# Portal ein (nur in diesem LXC, nie auf dem Proxmox-Host). Fehlt openssh-server, kommt es dazu und bleibt aus;
# ein schon eingerichteter SSH-Zugang des LXC bleibt, wie er ist.
if ! dpkg -s openssh-server >/dev/null 2>&1; then
  apt-get install -y -q openssh-server
  systemctl disable --now ssh >/dev/null 2>&1 || true
fi

step '2/4' 'installing Node.js 24 (~60 s)'
# gatecontrol-node.sh: pushed by the host script (build_node_script) —
# the same code 'update' runs to move old containers off Node 20.
bash /root/gatecontrol-node.sh ensure

if [ -z "$LATEST_TAG" ]; then
  LATEST_VERSION=$(curl -fsSL "${DELIVERY_URL}/stable/latest.json" | jq -r .version) || LATEST_VERSION=""
  LATEST_TAG="v${LATEST_VERSION}"
fi
# The tag ends up in a URL and in .installed_version: vX.Y.Z[-suffix] only.
[[ "$LATEST_TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || {
  echo "[setup] FAILED to resolve the latest version from ${DELIVERY_URL}/stable/latest.json" >&2
  exit 1
}

step '3/4' "downloading gateway bundle ${LATEST_TAG} (~30 MB)"
# Download the pre-built bundle (source + production node_modules). The
# bundle is built by the release workflow with NODE_AUTH_TOKEN so it can
# pull the private @callmetechie/gatecontrol-config-hash package — the
# LXC has no such token, so npm ci on a bare source tarball would fail
# at the auth step.
mkdir -p /opt/gatecontrol-gateway
BUNDLE_URL="${DELIVERY_URL}/${LATEST_TAG#v}/gateway-bundle.tar.gz"
if ! curl -fSL --progress-bar "$BUNDLE_URL" -o /tmp/gateway-bundle.tar.gz; then
  echo "[setup] FAILED to download gateway-bundle.tar.gz from $BUNDLE_URL" >&2
  echo "[setup] If this is a brand-new release, the bundle may not yet be uploaded — wait 2 min for the release workflow to finish and re-run." >&2
  exit 1
fi
tar xzf /tmp/gateway-bundle.tar.gz -C /opt/gatecontrol-gateway
rm -f /tmp/gateway-bundle.tar.gz
echo "$LATEST_TAG" > /opt/gatecontrol-gateway/.installed_version

step '4/4' 'configuring systemd service'

# Place env file (was pushed to /tmp/gateway.env by the host script)
mkdir -p /etc/gatecontrol-gateway
mv /tmp/gateway.env /etc/gatecontrol-gateway/gateway.env
chmod 600 /etc/gatecontrol-gateway/gateway.env
chown root:root /etc/gatecontrol-gateway/gateway.env

# systemd unit
cat >/etc/systemd/system/gatecontrol-gateway.service <<'UNIT'
[Unit]
Description=GateControl Home Gateway
Documentation=https://github.com/CallMeTechie/gatecontrol-gateway
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
Environment=GATEWAY_ENV_PATH=/etc/gatecontrol-gateway/gateway.env
WorkingDirectory=/opt/gatecontrol-gateway
ExecStart=/usr/bin/node /opt/gatecontrol-gateway/src/index.js
Restart=on-failure
RestartSec=5
User=root
# WG needs CAP_NET_ADMIN (always present for root); systemd doesn't strip it
# unless we ask. No further sandboxing here — gateway needs raw access to
# manage the wg interface and bind low ports for L4 routes.
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable gatecontrol-gateway.service >/dev/null 2>&1
systemctl restart gatecontrol-gateway.service

echo
echo "[setup] done — service started, awaiting WG handshake."
SCRIPT
}

install_inside_lxc() {
  local ctid="$1" env_file="$2"

  # Push gateway.env (will be moved into /etc by the setup script)
  pct push "$ctid" "$env_file" /tmp/gateway.env --perms 0600

  # Build + push setup script. Avoid `trap '… "$setup_tmp"' RETURN` —
  # the local goes out of scope before the trap fires, which under set -u
  # surfaces as "setup_tmp: unbound variable" after a successful install.
  local setup_tmp
  setup_tmp=$(mktemp)
  build_setup_script "$setup_tmp"
  pct push "$ctid" "$setup_tmp" /root/gatecontrol-setup.sh --perms 0755
  rm -f "$setup_tmp"
  push_node_script "$ctid"

  msg_info "Provisioning inside container (this can take 1–2 min)..."
  pct exec "$ctid" -- bash /root/gatecontrol-setup.sh
  pct exec "$ctid" -- rm -f /root/gatecontrol-setup.sh "$NODE_SCRIPT_IN_CT"
}

# Wait for the gateway service to report active. The proxy/api ports bind
# only to the WG-tunnel IP (config.tunnelIp), so we don't probe ports —
# we trust systemd's Active state plus a journal sanity check.
service_health_check() {
  local ctid="$1"
  msg_info "Waiting for gatecontrol-gateway service to come up..."
  local state
  local attempt=0
  while [ "$attempt" -lt 30 ]; do
    state=$(pct exec "$ctid" -- systemctl is-active gatecontrol-gateway.service 2>/dev/null || echo unknown)
    if [ "$state" = "active" ]; then
      msg_ok "Service active"
      return 0
    fi
    sleep 2
    attempt=$((attempt + 1))
  done
  msg_warn "Service did not reach 'active' within 60s — check 'journalctl -u gatecontrol-gateway' inside the container"
  return 1
}

# ── Summary ───────────────────────────────────────────────────────────

print_summary() {
  local ctid="$1"
  local ip
  ip=$(pct exec "$ctid" -- ip -4 -o addr show dev eth0 2>/dev/null \
       | awk '{print $4}' | cut -d/ -f1 | head -1)
  local version
  version=$(pct exec "$ctid" -- cat /opt/gatecontrol-gateway/.installed_version 2>/dev/null || echo unknown)

  # When the script ran via bash -c "$(curl …)" the positional $0 is
  # 'bash' (or empty) and realpath/basename throw "missing operand" if
  # we hand them the raw value. Print the canonical curl-pipe-bash
  # invocation back to the user so they can copy-paste it directly.
  local self_invocation="bash -c \"\$(curl -fsSL ${DELIVERY_URL}/latest/install-pve.sh)\""

  cat <<EOF

──────────────────────────────────────────────────────────
  GateControl Gateway installed in LXC $ctid
──────────────────────────────────────────────────────────
  Version:       $version
  Container IP:  ${ip:-<dhcp pending>}
  Hostname:      $(pct exec "$ctid" -- hostname 2>/dev/null || echo "?")

  Next steps:
    1. Open GateControl → Gateways → your gateway and confirm it
       shows 'online' within ~30s.
    2. Logs:    pct exec $ctid -- journalctl -u gatecontrol-gateway -f
    3. Update:  $self_invocation -- update $ctid
    4. Remove:  $self_invocation -- remove $ctid

  Note: this gateway runs without Docker — edge plugins and the
  MQTT broker (edge container) are not available here. For those,
  install the gateway with Docker in a VM ("Other Linux machine").
──────────────────────────────────────────────────────────
EOF
}

# ── Subcommands ───────────────────────────────────────────────────────

cmd_install() {
  preflight

  # Argument parsing
  local CTID="" HOSTNAME_="$DEFAULT_HOSTNAME" ENV_FILE="" PAIRING_TOKEN=""
  local BRIDGE="$DEFAULT_BRIDGE" STORAGE="" RAM="$DEFAULT_RAM"
  local CORES="$DEFAULT_CORES" DISK="$DEFAULT_DISK"
  local ASSUME_YES=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --ctid)     CTID="$2"; shift 2 ;;
      --hostname) HOSTNAME_="$2"; shift 2 ;;
      --env-file) ENV_FILE="$2"; shift 2 ;;
      --token)    PAIRING_TOKEN="$2"; shift 2 ;;
      --bridge)   BRIDGE="$2"; shift 2 ;;
      --storage)  STORAGE="$2"; shift 2 ;;
      --ram)      RAM="$2"; shift 2 ;;
      --cores)    CORES="$2"; shift 2 ;;
      --disk)     DISK="$2"; shift 2 ;;
      -y|--yes)   ASSUME_YES=1; shift ;;
      *) die "Unknown option: $1 (use --help for usage)" ;;
    esac
  done

  [ -n "$CTID" ]    || CTID=$(pvesh get /cluster/nextid)
  [ -n "$STORAGE" ] || STORAGE=$(detect_storage)

  # --token wins over --env-file; --env-file wins over the prompt.
  if [ -n "$PAIRING_TOKEN" ] && [ -n "$ENV_FILE" ]; then
    die "Use either --token or --env-file, not both"
  fi
  if [ -n "$PAIRING_TOKEN" ]; then
    ENV_FILE=$(redeem_pairing_token "$PAIRING_TOKEN")
  elif [ -z "$ENV_FILE" ]; then
    ENV_FILE=$(prompt_env_file)
  fi
  [ -f "$ENV_FILE" ] || die "gateway.env not found at: $ENV_FILE"
  validate_env_file "$ENV_FILE"

  # Refuse to clobber an existing CTID
  if pct status "$CTID" >/dev/null 2>&1; then
    die "LXC $CTID already exists — pick another --ctid or 'remove' the existing one first"
  fi

  # Confirm — print plain summary first so it's always visible, then yesno
  cat >&2 <<EOF

──── About to create LXC $CTID ────
  Hostname:  $HOSTNAME_
  Storage:   $STORAGE
  Bridge:    $BRIDGE
  Resources: ${RAM} MB RAM / ${CORES} core(s) / ${DISK} GB disk
  Env file:  $ENV_FILE
─────────────────────────────────

EOF
  if [ "$ASSUME_YES" -eq 0 ]; then
    whiptail --title "Confirm" --yesno "Proceed with these settings?" 8 60 \
      || die "Aborted by user"
  fi

  ensure_template
  create_lxc "$CTID" "$HOSTNAME_" "$STORAGE" "$BRIDGE" "$RAM" "$CORES" "$DISK"
  patch_lxc_conf_for_wg "$CTID"
  msg_info "Starting LXC $CTID..."
  pct start "$CTID"
  wait_for_network "$CTID"
  install_inside_lxc "$CTID" "$ENV_FILE"
  service_health_check "$CTID" || true
  print_summary "$CTID"
}

# Newest stable version at ACTIV.8 as a tag (vX.Y.Z), the format of
# .installed_version. Only digits, dots and a plain suffix pass: the value
# goes into a URL and into the bash -c string of the update.
latest_tag() {
  local v
  v=$(curl -fsSL "${DELIVERY_URL}/stable/latest.json" | jq -r .version) || return 1
  [[ "$v" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || return 1
  printf 'v%s\n' "$v"
}

cmd_update() {
  preflight
  local CTID="${1:-}"
  [ -n "$CTID" ] || die "Usage: $(basename "$0") update <ctid>"
  pct status "$CTID" >/dev/null 2>&1 || die "LXC $CTID not found"

  local current latest
  current=$(pct exec "$CTID" -- cat /opt/gatecontrol-gateway/.installed_version 2>/dev/null || echo "unknown")
  latest=$(latest_tag) || die "Could not resolve the latest version from ${DELIVERY_URL}/stable/latest.json"

  msg_info "Current: $current   Latest: $latest"

  # Node.js first: since v1.50.2 the gateway needs Node >= 22.20 (Node 24
  # for post-quantum TLS). Containers from older installs still run Node 20
  # — checked on every run, also when the gateway itself is already current.
  push_node_script "$CTID"
  local node_rc=0
  pct exec "$CTID" -- bash "$NODE_SCRIPT_IN_CT" check || node_rc=$?
  case "$node_rc" in
    0) ;;
    3) msg_warn "Node.js in LXC $CTID is too old for the gateway — it will be upgraded first" ;;
    *) pct exec "$CTID" -- rm -f "$NODE_SCRIPT_IN_CT" || true
       die "Could not check the Node.js version in LXC $CTID (exit $node_rc) — nothing changed" ;;
  esac

  if [ "$current" = "$latest" ] && [ "$node_rc" -eq 0 ]; then
    pct exec "$CTID" -- rm -f "$NODE_SCRIPT_IN_CT" || true
    msg_ok "Already at latest"
    return 0
  fi

  local node_note=""
  [ "$node_rc" -eq 3 ] && node_note="
Node.js is upgraded first (NodeSource repository → current line).
"
  local confirm_text="Update LXC $CTID from $current to $latest?
$node_note
The current install will be moved to /opt/gatecontrol-gateway.previous
so you can roll back manually if needed."
  [ "$current" = "$latest" ] && confirm_text="LXC $CTID is at $latest, but its Node.js is too old.

Upgrade Node.js (NodeSource repository → current line) and restart
the gateway?"

  whiptail --title "Confirm update" --yesno "$confirm_text" 14 70 \
    || { pct exec "$CTID" -- rm -f "$NODE_SCRIPT_IN_CT" || true; die "Aborted by user"; }

  if [ "$node_rc" -eq 3 ]; then
    msg_info "Upgrading Node.js in LXC $CTID (this can take 1–2 min)..."
    if ! pct exec "$CTID" -- bash "$NODE_SCRIPT_IN_CT" ensure; then
      pct exec "$CTID" -- rm -f "$NODE_SCRIPT_IN_CT" || true
      msg_err "Node.js upgrade in LXC $CTID failed — the gateway update was NOT applied."
      msg_err "The installed gateway ($current) is unchanged and keeps running."
      msg_err "Check the apt output above (network, apt lock, NodeSource repository) and run 'update' again."
      die "Update aborted"
    fi
    msg_ok "Node.js upgraded"
  fi
  pct exec "$CTID" -- rm -f "$NODE_SCRIPT_IN_CT" || true

  if [ "$current" = "$latest" ]; then
    msg_info "Restarting gateway on the new Node.js..."
    pct exec "$CTID" -- systemctl restart gatecontrol-gateway.service
    service_health_check "$CTID" || msg_warn "Service did not become active — check 'journalctl -u gatecontrol-gateway' inside the container"
    msg_ok "Node.js upgraded, gateway $latest restarted"
    return 0
  fi

  msg_info "Backing up current install..."
  pct exec "$CTID" -- bash -c '
    set -e
    rm -rf /opt/gatecontrol-gateway.previous
    mv /opt/gatecontrol-gateway /opt/gatecontrol-gateway.previous
  '

  msg_info "Installing $latest..."
  pct exec "$CTID" -- bash -c "
    set -e
    mkdir -p /opt/gatecontrol-gateway
    curl -fsSL '${DELIVERY_URL}/${latest#v}/gateway-bundle.tar.gz' \
      | tar xz -C /opt/gatecontrol-gateway
    echo '${latest}' > /opt/gatecontrol-gateway/.installed_version
    systemctl restart gatecontrol-gateway.service
  "

  service_health_check "$CTID" || msg_warn "Service did not become active — consider rolling back: pct exec $CTID -- bash -c 'rm -rf /opt/gatecontrol-gateway && mv /opt/gatecontrol-gateway.previous /opt/gatecontrol-gateway && systemctl restart gatecontrol-gateway'"
  msg_ok "Updated to $latest. Previous version preserved at /opt/gatecontrol-gateway.previous"
}

cmd_remove() {
  preflight
  local CTID="${1:-}"
  [ -n "$CTID" ] || die "Usage: $(basename "$0") remove <ctid>"
  pct status "$CTID" >/dev/null 2>&1 || die "LXC $CTID not found"

  whiptail --title "Confirm removal" --yesno \
"Stop and DESTROY LXC $CTID?

This permanently deletes the container and its filesystem.
The gateway.env on the Proxmox host (if any) is NOT touched." 12 65 \
    || die "Aborted by user"

  msg_info "Stopping LXC $CTID..."
  pct stop "$CTID" 2>/dev/null || true
  msg_info "Destroying LXC $CTID..."
  pct destroy "$CTID" --force 1
  msg_ok "Container $CTID removed"
}

usage() {
  cat <<EOF
GateControl Gateway — Proxmox VE LXC Installer

Usage:
  $(basename "$0")                                   Install (interactive)
  $(basename "$0") install [options]                 Install (non-interactive)
  $(basename "$0") update <ctid>                     Update to latest release
                                                     (upgrades Node.js first if
                                                     the container still runs < 24)
  $(basename "$0") remove <ctid>                     Stop and destroy LXC
  $(basename "$0") --help                            Show this help

Install options:
  --ctid <id>        LXC container ID (default: next free)
  --hostname <h>     Container hostname (default: $DEFAULT_HOSTNAME)
  --token <t>        Pairing code (XXXX-XXXX-XXXX-XXXX@host) — shown by
                     GateControl: Gateways → "Add gateway" → Proxmox
  --env-file <p>     Path to gateway.env on this host (alternative to --token)
  --bridge <b>       Network bridge (default: $DEFAULT_BRIDGE)
  --storage <s>      Storage for rootfs (default: first active rootdir storage)
  --ram <mb>         Memory in MB (default: $DEFAULT_RAM)
  --cores <n>        CPU cores (default: $DEFAULT_CORES)
  --disk <gb>        Rootfs size in GB (default: $DEFAULT_DISK)
  -y, --yes          Skip the final confirmation prompt

Recommended provisioning (one-shot, from GateControl):
  1. In GateControl open Gateways → "Add gateway" and choose "Proxmox".
  2. Copy the command the assistant shows (it carries a one-time pairing
     code, valid for 10 minutes).
  3. Paste it on the Proxmox host shell. Done.

Alternative provisioning (manual env-file transfer):
  1. Copy a gateway.env of this gateway to this Proxmox host
     (e.g. /root/gateway.env).
  2. Run: $(basename "$0") install --env-file /root/gateway.env

The container is unprivileged with TUN passthrough, so WireGuard kernel
module on the host is reused without granting host-root capabilities.

Without Docker: the gateway runs natively (systemd) in the container.
Edge plugins and the MQTT broker need the edge container and are not
available in this installation — GateControl shows a note on the
gateway's page. For those, run the gateway with Docker in a VM
(Gateways → "Add gateway" → "Other Linux machine").
EOF
}

# ── Dispatcher ────────────────────────────────────────────────────────

main() {
  local cmd="${1:-install}"
  case "$cmd" in
    install)         shift || true; cmd_install "$@" ;;
    update)          shift || true; cmd_update  "$@" ;;
    remove|destroy)  shift || true; cmd_remove  "$@" ;;
    -h|--help|help)  usage; exit 0 ;;
    # When the first arg is a flag (--token, --yes, --env-file, …) the
    # caller skipped the subcommand. That's the shape the dashboard
    # generates ("bash -c "$(curl …)" -- --token X --yes") so default
    # to the install subcommand and pass every flag through.
    -*)              cmd_install "$@" ;;
    *) die "Unknown subcommand: $cmd (try --help)" ;;
  esac
}

# GC_INSTALL_PVE_NO_MAIN=1: load the functions only (tests/install_pve_node.test.js).
[ -n "${GC_INSTALL_PVE_NO_MAIN:-}" ] || main "$@"
