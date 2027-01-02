# GateControl Home Gateway

Companion product for [GateControl](https://github.com/CallMeTechie/gatecontrol): an always-on Docker container in your home network that bridges a single WireGuard tunnel to multiple LAN devices via HTTP/TCP/UDP proxies.

## Features

- **HTTP reverse proxy** for L7 routes (NAS UI, Plex, Home Assistant, etc.)
- **TCP port forwarder** for L4 routes (RDP, SSH, databases)
- **UDP-Weiterleitung** für TCP/UDP-Routen mit Protokoll UDP (DNS, Spieleserver, VoIP, NTP): Zuordnung je Absender, Leerlauf 60 s, Obergrenze je Route, Zähler im Heartbeat, Capability `udp-routes`; Broadcast/Multicast bewusst nicht – siehe [docs/udp.md](docs/udp.md)
- **Wake-on-LAN** triggered on backend-down (zero-config from GateControl UI)
- **Auto-sync** with GateControl: no manual re-config when routes change
- **Self-monitoring** with health reporting to server (sliding-window hysteresis, per-route reachability)
- **Netzwerk-Wächter, Internetqualität, Anwesenheit, USV** (vom Server pro Gateway schaltbar): Geräte im Heimnetz mit Hersteller/Namen/offenen Ports, Ping/Verlust/Ausfälle mit Ursache und Speedtest, WLAN-Anwesenheit freigegebener Handys, USV-Zustand per NUT – siehe [docs/netzwerk-internet.md](docs/netzwerk-internet.md)
- **WLAN-Wächter (Hausalarm), Stufe 1** (vom Server je Heimnetz auf einem Gateway schaltbar, Pi oder Synology): prüft gewählte WLAN-Geräte wie Kameras alle 15 s (Nachbartabelle, ARP, Ping) und meldet, wenn mehrere gleichzeitig weg sind, mit dem Router als Bezug für die Ursache; Lernphase für Akku-Kameras, Puffer bei Internetausfall, keine neuen Container-Rechte – siehe [docs/wlanguard.md](docs/wlanguard.md)
- **Notleitung** (vom Server pro Gateway schaltbar, Standard aus): fällt das Festnetz aus, hält das Gateway Tunnel, Heartbeat und Alarme über einen beliebigen LTE-/5G-Router im Heimnetz (zweite Adresse auf der vorhandenen Schnittstelle, eigene Routing-Tabelle nur für den Weg zum Server), schaltet nach 3 Min. stabilem Festnetz zurück (höchstens 4 Wechsel je Stunde), testet die Ersatzleitung regelmäßig, zählt das Datenvolumen mit Limit; Selbsttest und Capability `failover-uplink`, keine neuen Container-Rechte – siehe [docs/uplink-failover.md](docs/uplink-failover.md)
- **Selbsttest „Was dieses Gateway kann“**: prüft beim Start und auf Anfrage aus dem Portal, ob Weiterleiten mit NAT, eine schwebende Router-Adresse (VRRP) und ein DHCP-Server auf dieser Plattform gehen und wer im Heimnetz heute Adressen vergibt (ein DHCPINFORM, vergibt keine Adresse); ändert nichts dauerhaft, jede Probe einzeln abgesichert und abschaltbar (`GC_SELFTEST_SKIP`), Capability `platform-check` – siehe [docs/platform-check.md](docs/platform-check.md)
- **DHCP-Rolle (Adressvergabe im Heimnetz)** (vom Server je Heimnetz an genau ein Gateway vergeben, Standard aus): ISC Kea DHCPv4 im eigenen Dienst `dhcp` (Profil `dhcp`, nur `NET_RAW` + `NET_BIND_SERVICE`), nur mit fester Adresse des Gateways, startet erst, wenn kein anderer DHCP-Server mehr antwortet (Wächter vor jedem Start und alle 30 Min.), Reservierungen, Lease-Zeiten bekannt 3 Tage / neu 12 h, DNS = DNS-Filter; mit zwei oder mehr Gateways optional **Ausfallschutz** (Schritt 4): Kea-HA hot-standby (primary, standby, optional backup), Lease-Abgleich über gegenseitiges TLS auf Port 8647/TCP im Heimnetz, Capability `dhcp-ha` – siehe [docs/dhcp.md](docs/dhcp.md)
- **Haus-Failover** (Schritt 5, vom Server je Heimnetz schaltbar, Standard aus): ausgewählte Geräte bekommen per DHCP eine schwebende Router-Adresse (eigener keepalived, VRRP mit `nopreempt`, Unicast und Kennwort); das Gateway, das sie hält, reicht ihren Verkehr normal ohne NAT an den Heimrouter weiter und bei aktiver Notleitung über den Ersatzrouter mit MASQUERADE (eigene Routing-Tabelle, Conntrack beim Wechsel geleert); Topf „Geräte“ mit Monats-/Tagesgrenze und Drosselung je Gerät, DNS-Filter „nur IPv4“ für diese Geräte; nur mit bestandenem Selbsttest `routing` + `vip`, Capability `house-failover`, keine neuen Container-Rechte – siehe [docs/house-failover.md](docs/house-failover.md)
- **Lastverteilung beim Weiterleiten** (Schritt 6, optional, Standard aus): eine zweite schwebende Router-Adresse B als zweite VRRP-Instanz mit gekreuzten Prioritäten – normal hält jedes von zwei Gateways eine Adresse, fällt eines aus, hält das andere beide, kommt es zurück, holt es „seine“ Adresse nach einer Wartezeit zurück (`preempt_delay`); Kea gibt jedem ausgewählten Gerät laut fester Verteilung A oder B als Router; der Topf „Geräte“ gilt gemeinsam (Sperre vom Server); Capability `house-lb` – siehe [docs/house-failover.md](docs/house-failover.md) „Lastverteilung“
- **DNS-Filter und Zwischenspeicher** (vom Server pro Gateway schaltbar): eigener DNS-Server im Heimnetz mit Profilen je Gerät, Sperrlisten, Zeiten, Pausen, sicherer Suche und DoH-Weiterleitung, dazu die Namen der VPN-Geräte im Heimnetz (durch den Tunnel an den DNS des Servers, nie nach außen); Dateien/Fotos/App-Updates für Apps im Heimnetz per signierter HTTPS-Abgabe – siehe [docs/dns-cache.md](docs/dns-cache.md)
- **Nachweis „zu Hause, an diesem Gerät“**: Auf Anforderung des Servers nimmt das Gateway im Heimnetz höchstens 60 s lang eine einmalige Zahl einer App entgegen und meldet, von welchem Gerät sie kam – siehe [docs/home-proof.md](docs/home-proof.md)
- **Edge-Container** für Plugin-Teile im Heimnetz (UDP/Multicast, mDNS, LAN-TCP/HTTP): eigener Container ohne Rechte und ohne Netz (UID 61001, `network_mode: none` – alles über einen geprüften Socket des Gateways, kein Kernel-Modul nötig), signierte Pakete, Prozess-Isolation – siehe [docs/edge.md](docs/edge.md)
- **Schlüssel erneuern** (in GateControl ausgelöst): das Gateway holt neues WireGuard-Schlüsselpaar, PresharedKey und Tokens selbst ab, ersetzt `gateway.env` atomar und startet neu – nur mit beschreibbarem Ordner `config` (Capability `rekey`, `config_writable` im Heartbeat), sonst Rückfallweg mit Einrichtungscode – siehe [docs/key-rotation.md](docs/key-rotation.md)
- **Zertifikat der VPN-Namen** (wenn GateControl es weitergibt, Standard aus): holt Wildcard-Zertifikat und Schlüssel der VPN-Zone über den Tunnel, prüft den Fingerabdruck und legt beide für eigene Dienste unter `./gateway-state/vpn-cert/` ab (`0600`), löscht sie, wenn die Weitergabe endet – siehe [docs/vpn-cert.md](docs/vpn-cert.md)
- **Videos umwandeln** (vom Server pro Gateway schaltbar, nur amd64): eigener Dienst `umwandeln` ohne Netz und ohne Rechte wandelt Videos, die nicht überall laufen (z. B. H.264 mit 10 Bit), per Intel-Grafik (VAAPI) in H.264 8 Bit um – Ton, Untertitel, Kapitel bleiben; geprüft vor dem Tausch, Original 14 Tage im Papierkorb der Freigabe – siehe [docs/transcode.md](docs/transcode.md)
- **Security-hardened**: non-root container, `cap_drop: ALL` + minimal adds, read-only filesystem

## Architecture

```
Internet -> GateControl (VPS) -WireGuard-> Home Gateway -LAN-> NAS / Desktop / IoT
                                               |
                                               +- HTTP Proxy (Tunnel-IP:8080)
                                               +- TCP Listeners (dynamic L4 ports)
                                               +- UDP Listeners (dynamic L4 ports, docs/udp.md)
                                               +- WoL Endpoint
                                               +- Management API (Tunnel-IP:9876)
```

## Platform Support

**Step by step for beginners:** the [GateControl user guide](https://github.com/CallMeTechie/gatecontrol/tree/master/docs/guide) (Deutsch: [Handbuch](https://github.com/CallMeTechie/gatecontrol/tree/master/docs/handbuch)) – server set-up, gateway assistant, Synology, Raspberry Pi, Linux/Docker, edge plugins, FAQ.

See [Deployment Docs](docs/deployment/) for platform-specific instructions:

- [Linux / Pi / VM](docs/deployment/linux-docker.md) — Tier 1
- [Synology DSM 7.2+](docs/deployment/synology.md) — Tier 1
- [Proxmox VE LXC](#proxmox-ve-lxc-installer) — Tier 1, native (no Docker layer)
- [Raspberry Pi — fertiges Image](docs/deployment/raspberry-pi.md) — Tier 1, SD-Karten-Image (Pi 3 B+/4/5) mit Auto-Update und optional deCONZ für RaspBee II
- [Migration from docker-wireguard-go](docs/deployment/migration-from-dwg.md)

**Unsupported:** VM in NAT-mode (WoL broken). Bridge-mode required.

## Proxmox VE LXC Installer

For Proxmox hosts, an installer script creates an unprivileged Debian 12
LXC container, provisions Node.js 24 + WireGuard, drops in your `gateway.env`
and starts the gateway as a systemd service. **Run on the Proxmox host
shell**, not inside any container.

```bash
# Easiest: GateControl → Gateways → "Add gateway" → Proxmox shows this
# command with a one-time pairing code (no file copying).
# By hand: copy a gateway.env to the Proxmox host (e.g. /root/gateway.env),
# then on the Proxmox shell:

bash -c "$(curl -fsSL https://dl.activ8.dev/callmetechie/gatecontrol-gateway/latest/install-pve.sh)"
```

The script and everything it downloads come from ACTIV.8, the vendor's
delivery service: `install-pve.sh` (with `install-pve.sh.sha256`) is a file of
every release, the newest version is read from
`https://dl.activ8.dev/callmetechie/gatecontrol-gateway/stable/latest.json`, the
bundle is `…/gatecontrol-gateway/<version>/gateway-bundle.tar.gz` (a redirect
to the release file). The container needs to reach `dl.activ8.dev` and the
GitHub release storage it redirects to.

The installer is interactive (whiptail) by default and asks for CT-ID,
hostname, storage, network bridge, and the path to `gateway.env`. All
prompts have sensible defaults.

**Subcommands** (run with the same `bash -c "$(curl ...)"` form, or save
the script and call it locally):

```bash
install-pve.sh update <ctid>     # pull latest release (ACTIV.8), restart
install-pve.sh remove <ctid>     # stop + destroy the LXC
install-pve.sh --help            # full option reference
```

**`update` and Node.js:** since v1.50.2 the gateway needs Node.js >= 22.20
(Node 24 for post-quantum TLS when pairing). Containers set up before that
still run Node 20 from NodeSource. `update` therefore checks the Node.js
version inside the container on every run — also when the gateway itself is
already current — and, if it is below 24, first switches the NodeSource
repository to 24.x (`setup_24.x`, the same as a fresh install; armhf: 22.x),
installs `nodejs` and verifies `node -v` (the OpenSSL version is logged).
If that fails, `update` stops **before** the gateway is backed up or
replaced: the installed gateway keeps running, fix the cause shown (network,
apt lock, repository) and run `update` again. Once Node.js is current, a
second run changes nothing. Because the command loads the script from
`main`, existing containers get this without a new release.

The container is created **unprivileged with TUN passthrough** so the
host's WireGuard kernel module is used directly without giving the LXC
host-root capabilities. See [`scripts/install-pve.sh`](scripts/install-pve.sh)
for the exact `lxc.conf` patches applied.

## Quick Start

1. **GateControl-UI** → Gateways → „Gateway hinzufügen“ → Plattform wählen (Raspberry Pi, Synology NAS, Proxmox, anderer Linux-Rechner)
2. Den Anweisungen des Assistenten folgen; für Linux und Synology: die Compose-Datei (ohne Zugangsdaten) kopieren oder herunterladen
3. Auf deinem Heimnetz-Host den Container starten und die **Einrichtungsseite** öffnen:
   ```bash
   sudo mkdir -p /opt/gatecontrol-gateway && cd /opt/gatecontrol-gateway
   # docker-compose.yml aus dem Assistenten hier ablegen
   sudo docker compose up -d
   ```
   Im Browser im Heimnetz `http://<Adresse des Hosts>:8642` öffnen und Serveradresse und Einrichtungscode aus dem Assistenten eingeben – siehe [Einrichtungsseite](docs/setup-page.md). Der bisherige Weg (`gateway.env` nach `config/` legen) funktioniert weiter.
4. Fertig — Gateway meldet sich beim Server. In der UI kannst du jetzt Routes mit `target_kind=gateway` anlegen.

## Container-Profil (CON10ER)

Neben dem Home-Gateway baut dieselbe Codebasis ein schlankes **Container-Gateway** für [CON10ER](docs/feature-con10er-integration.md): `GC_PROFILE=container` startet nur den Kern (`src/core/`: Config-Pull, HTTP/TCP/UDP-Proxy, Verwaltungs-API, Herzschlag, Selbsttest, Rekey, optional WireGuard), keines der Heimnetz-Module. Standard bleibt `GC_PROFILE=home` (`src/profiles/home.js`, das frühere `bootstrap.js`, unverändert).

- **Image:** `ghcr.io/callmetechie/gatecontrol-gateway-container:<version>` (Dockerfile-Target `container`: node:alpine, wireguard-go, wireguard-tools, Benutzer `node`). CON10ER legt den Container an, pinnt das Image per Digest, hängt ihn an die Projektnetze und schreibt `/config/gateway.env` (aus `POST /api/v1/gateway/pair` mit `profile: "container"`). Self-Update gibt es nicht (`skipped: "managed"`).
- **Ziele** sind Docker-DNS-Namen, am besten `<dienst>.<netz>` (z. B. `web.shop-prod_default`), sonst der Containername. Der **Host-Guard** löst jedes Ziel selbst auf und lässt nur Adressen in den angehängten Netzen zu (Liste höchstens 5 s alt); Loopback, Link-Local, Metadaten-IPs, der Docker-Host, das Gateway selbst und das Netz `con10er-gc` sind gesperrt (502, Log `target_outside_attached_networks`).
- **Pfad-Routen:** `paths` an HTTP-Routen, längster Präfix an der Segmentgrenze, optional `strip_prefix`.
- **Transporte** (`GC_TRANSPORT` in der `gateway.env`):

| Modus | GateControl erreicht das Gateway | Rechte |
|---|---|---|
| `tunnel` | WireGuard (wireguard-go im Bridge-Netz), Tunnel-IP | UID 0, nur `NET_ADMIN` + `/dev/net/tun` |
| `direct` | TLS 1.3 auf `GC_DIRECT_PORT` (8443), Client-Zertifikat der Gateway-CA mit CN `gatecontrol`; SNI `http.gw.internal`, `api.gw.internal`, `l4-<routeId>.gw.internal`. Schlüssel bleibt im Gateway (`/config/direct/`), Zertifikat per CSR an `POST /api/v1/gateway/cert`, Erneuerung ab 30 Tagen Rest | keine Capabilities, UID 1000 |
| `local` | Klartext auf der eigenen Adresse im Netz `con10er-gc` (`local_address`) | keine Capabilities, UID 1000 |

UDP-Routen gibt es nur im Modus `tunnel`. Alle Modi: `read_only`, `no-new-privileges`, `cap_drop: ALL`, kein Docker-Socket, kein Host-Netz – Beispiel: [`docker-compose.container.example.yml`](docker-compose.container.example.yml). Healthcheck: `GET http://127.0.0.1:9876/api/status` → `{"ok":true,"transport":…,"paired":…,"server_reachable":…,"version":…}`.

Lokal bauen (mit Zugriff auf die private Paket-Registry):

```bash
docker build --target container --build-arg GH_PACKAGES_TOKEN=… -t gatecontrol-gateway-container:local .
```

Spike zu Docker-DNS und wireguard-go im Bridge-Netz: `IMAGE=gatecontrol-gateway-container:local tests/live/container-profile-spike.sh`. Tunnel mit dem Code des Gateways (MTU, Schlüsselwechsel, Neubinden, CI-Job `wireguard`): `IMAGE=… tests/live/wireguard-live.sh`.

## Security Hardening

- Einrichtungs-/Statusseite (Port 8642): nur aus dem Heimnetz erreichbar, nie über den Tunnel, zeigt keine Geheimnisse – [docs/setup-page.md](docs/setup-page.md); optional (Standard aus) zusätzlich nur lesend per HTTPS aus dem VPN unter `<name>.<Bereich des Wildcards>:8643` (z. B. `gw-keller.geraete.<zone>`), nur mit Anmeldung über GateControl
- `network_mode: host` bleibt zwingend (dynamische L4-Port-Binding)
- Container läuft als non-root `gateway` User
- `cap_drop: ALL` + nur `NET_ADMIN` (wg-quick) + `NET_BIND_SERVICE` (ports <1024)
- `read_only: true` Root-FS mit tmpfs für `/tmp`, `/run`, `/etc/wireguard`
- `security_opt: no-new-privileges` bewusst NICHT gesetzt (Linux-Inkompatibilität mit non-root + cap_add NET_ADMIN; Compensating Controls: cap_drop ALL + read_only + USER gateway)
- Management-API bindet **ausschließlich** auf Tunnel-IP (Startup-Assertion)
- Edge-Container: gleiches Image, eigener Benutzer 61001, `cap_drop: ALL`, `no-new-privileges`, read-only; Container ohne Netz (`network_mode: none`), Server/LAN/MQTT nur über den Gateway-Socket, dort geprüft (nur LAN, nur genehmigte Fähigkeiten, Token bleibt im Gateway); Plugin-Prozesse mit Node-Permission-Model; startet nichts ohne bestätigte Isolation bzw. – alte Compose-Datei – aktive Netzgrenze ([docs/edge.md](docs/edge.md))

## Development

```bash
# Clone + install (requires GH_PACKAGES_TOKEN with packages:read)
git clone git@github.com:CallMeTechie/gatecontrol-gateway.git
cd gatecontrol-gateway
GH_PACKAGES_TOKEN=<your-token> npm install

# Run tests
npm test

# Run with coverage
npm run test:coverage

# Mutation testing (Stryker, TAP-Runner: ein Mutant läuft nur gegen die Testdateien,
# die ihn erreichen; der Probelauf braucht LibreOffice, tesseract und poppler wie npm test)
npm run test:mutation

# Lint
npm run lint
```

## License

UNLICENSED / private. See main GateControl repo for context.
