# syntax=docker/dockerfile:1.7
# Node 24 (OpenSSL 3.5): TLS bietet hybrides X25519MLKEM768 an – wichtig beim
# Koppeln (src/setup/pairing.js holt die gateway.env mit WG-Schlüsseln per HTTPS).
ARG NODE_VERSION=24
# Für linux/arm/v7 gibt es kein offizielles node:24-alpine – dort Node 22
# (ab 22.20 ebenfalls OpenSSL 3.5 mit X25519MLKEM768). Auswahl über TARGETARCH
# (automatisches BuildKit-ARG, NICHT global neu deklarieren – das leert es) in den
# Stages node-base-* unten; CI prüft alle drei Plattformen (test.yml, node-base).
ARG NODE_VERSION_ARMV7=22
# Alpine 3.24: wireguard-tools 1.0.20260223 (3.22 und 3.23 bleiben bei 1.0.20250521) und Kea 3.0
# (docs/dhcp.md). Gilt für ALLE Alpine-Stages – keine Paketquellen verschiedener Fassungen mischen.
ARG ALPINE_VERSION=3.24
# Dienst umwandeln (docs/transcode.md): woher ffmpeg kommt – die EINE Stelle zum Umschalten.
#   debian   = Debian 13 + ffmpeg und intel-media-va-driver-non-free aus Debian (ohne libfdk-aac) – Standard
#   jellyfin = Debian 12 + offizielles Paket jellyfin-ffmpeg8 (gepinnt, siehe Stage umwandeln-jellyfin; enthält libfdk-aac)
ARG UMW_FFMPEG=debian

# --- Stage 1: build wireguard-go from source (pinned via WG_GO_COMMIT) ---
# Voller Commit statt Tag: das letzte Tag 0.0.20250522 enthält drei Korrekturen von master nicht –
# ecfc5a8 (tun: virtioNetHdr nach ungültiger Prüfsumme), 2631ce9 (noise: Antwort auf einen überholten
# Handshake verwerfen), b3bc704 (uint16-Überlauf bei der Länge). Gibt es wieder ein Tag, dessen Commit eintragen.
# WG_GO_VERSION (= `git describe --tags` des Commits) zeigt `wireguard-go --version`: der flache Abruf
# kennt keine Tags, `make` würde dort eine leere Version eintragen – deshalb direkt `go build`.
# Go: eine Fassung mit Sicherheitsupdates nehmen (nur die zwei neuesten Hauptversionen bekommen welche).
FROM golang:1.27-alpine${ALPINE_VERSION} AS wg-build
ARG WG_GO_COMMIT=b3bc704ef0ee21a36298601a9e1e5ff90377ac52
ARG WG_GO_VERSION=0.0.20250522-3-gb3bc704
# hadolint ignore=DL3018
RUN apk add --no-cache git
WORKDIR /src
RUN git init -q . && \
    git fetch -q --depth 1 https://git.zx2c4.com/wireguard-go "${WG_GO_COMMIT}" && \
    git checkout -q --detach FETCH_HEAD && \
    test "$(git rev-parse HEAD)" = "${WG_GO_COMMIT}" && \
    printf 'package main\n\nconst Version = "%s"\n' "${WG_GO_VERSION}" > version.go && \
    CGO_ENABLED=0 go build -v -o /wireguard-go . && \
    /wireguard-go --version

# --- Node-Basis je Zielarchitektur (BuildKit baut nur die benötigte) ---
FROM node:${NODE_VERSION}-alpine${ALPINE_VERSION} AS node-base-amd64
FROM node:${NODE_VERSION}-alpine${ALPINE_VERSION} AS node-base-arm64
FROM node:${NODE_VERSION_ARMV7}-alpine${ALPINE_VERSION} AS node-base-arm
# hadolint ignore=DL3006
FROM node-base-${TARGETARCH} AS node-base

# --- Stage 2: npm install ---
FROM node-base AS node-build
WORKDIR /build
COPY package.json package-lock.json .npmrc ./
# Default empty — fails explicitly if private packages are actually required
# but not provided. Local builds without private deps work fine.
ARG GH_PACKAGES_TOKEN=""
# Inline on the RUN line — NOT an ENV layer (would leak token via docker history).
RUN NODE_AUTH_TOKEN=${GH_PACKAGES_TOKEN} npm ci --omit=dev --ignore-scripts
COPY src ./src

# --- Stage: statisches legacy iptables (DSM-Kernel = x_tables; nft scheitert) ---
FROM alpine:${ALPINE_VERSION} AS ipt-legacy
# hadolint ignore=DL3018
RUN apk add --no-cache build-base autoconf automake libtool linux-headers \
    bison flex pkgconf libmnl-dev
ARG IPTABLES_VER=1.8.10
# Supply-chain pin: verified SHA-256 of iptables-1.8.10.tar.xz (netfilter published
# .sha256sum, cross-checked against the served tarball). If IPTABLES_VER is bumped,
# this MUST be updated too — a mismatch fails the build loudly.
ARG IPTABLES_SHA256=5cc255c189356e317d070755ce9371eb63a1b783c34498fb8c30264f3cc59c9c
# hadolint ignore=DL3003,DL3047
RUN wget -q -O /tmp/ipt.tar.xz "https://www.netfilter.org/projects/iptables/files/iptables-${IPTABLES_VER}.tar.xz" \
 && printf '%s  /tmp/ipt.tar.xz\n' "${IPTABLES_SHA256}" > /tmp/ipt.sha256 \
 && sha256sum -c /tmp/ipt.sha256 \
 && mkdir -p /tmp/ipt && tar -xJf /tmp/ipt.tar.xz -C /tmp/ipt --strip-components=1 \
 && cd /tmp/ipt \
 && ./configure --enable-static --disable-shared --disable-nftables --prefix=/opt/ipt \
 && make -j"$(nproc)" LDFLAGS="-static" && make install \
 && /opt/ipt/sbin/xtables-legacy-multi iptables --version
# NOTE: --enable-static-iptables is NOT a real iptables-1.8.x flag (ignored). The static
# binary comes from LDFLAGS="-static" (musl static) + --enable-static --disable-shared.

# --- Stage: gc-blescan (passiver Bluetooth-Scan für Funk, docs/radio.md) ---
# Kleines statisches C-Programm ohne Abhängigkeiten (keine BlueZ-Header).
FROM alpine:${ALPINE_VERSION} AS blescan
# hadolint ignore=DL3018
RUN apk add --no-cache build-base linux-headers
COPY native/gc-blescan.c /src/gc-blescan.c
RUN gcc -O2 -Wall -Wextra -static -o /gc-blescan /src/gc-blescan.c && strip /gc-blescan

# --- Stage: gc-wlanwache (Funk-Sensor des WLAN-Wächters, Dienst wlanwache, docs/wlanguard.md) ---
# Kleines statisches C-Programm: liest im Monitor-Modus nur Radiotap- und 802.11-Kopfzeilen und
# zählt je Sekunde (keine Frames, keine Inhalte). Läuft im eigenen Container, nie im Gateway.
FROM alpine:${ALPINE_VERSION} AS wlanwache
# hadolint ignore=DL3018
RUN apk add --no-cache build-base linux-headers
COPY native/gc-wlanwache.c /src/gc-wlanwache.c
RUN gcc -O2 -Wall -Wextra -static -o /gc-wlanwache /src/gc-wlanwache.c && strip /gc-wlanwache

# --- Stage: Dienst office („Office-Dateien drucken“, docs/print.md) ---
# Eigenes Image-Tag :office (Release-Workflow, target office): nur LibreOffice
# ohne Oberfläche (-nogui) und Schriften (Liberation, Carlito/Caladea für
# Calibri/Cambria, DejaVu), ≈ 500 MB. Geladen wird es nur, wenn „Office-Dateien
# drucken“ für ein Gateway an ist (Compose-Profil office). Die Logik (office.sh)
# legt das Gateway ins Volume office-ctl; der Dienst hat kein Netz und keine Rechte.
FROM debian:12-slim AS office
# hadolint ignore=DL3008
RUN apt-get update && \
    apt-get install -y --no-install-recommends libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui \
      fonts-liberation2 fonts-crosextra-carlito fonts-crosextra-caladea fonts-dejavu-core && \
    rm -rf /var/lib/apt/lists/* /usr/share/doc/* /usr/share/man/* && \
    test -x /usr/lib/libreoffice/program/soffice.bin
# Kein `soffice --version` beim Bauen: unter QEMU (arm64/armv7 im Release) stürzt
# LibreOffice mit SIGSEGV (139) ab. Ausgeführt wird es nativ im Test-Workflow (amd64).
ENTRYPOINT ["/bin/sh", "-c", "while [ ! -s /gc-office/office.sh ]; do sleep 2; done; exec /bin/sh /gc-office/office.sh"]

# --- Stage: jellyfin-ffmpeg-Paket holen und prüfen (für den Dienst umwandeln) ---
# Das offizielle Paket des Jellyfin-Projekts (repo.jellyfin.org), fest auf eine
# Fassung gepinnt: dieselbe ffmpeg-/Treiber-Kombination (iHD, i965, libva, libvpl,
# libmfx), mit der Jellyfin selbst auf Intel-Grafik umwandelt. Die Prüfsumme steht
# in der .changes-Datei daneben. Wird JFF_VERSION angehoben, MUSS JFF_SHA256 mit –
# sonst bricht der Bau hier laut ab. Quelltext zu genau dieser Fassung:
# deploy/umwandeln-NOTICE.txt.
FROM debian:12-slim AS jff-fetch
ARG JFF_VERSION=8.1.3-2
ARG JFF_SHA256=75558a2282c6f6f3ce88dd10e87c4b4d3af4736a1a1c812a57c1c57f849b58f6
# hadolint ignore=DL3008
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates wget && rm -rf /var/lib/apt/lists/*
RUN wget -q -O /jff.deb "https://repo.jellyfin.org/files/ffmpeg/debian/8.x/${JFF_VERSION}/amd64/jellyfin-ffmpeg8_${JFF_VERSION}-bookworm_amd64.deb" \
 && printf '%s  /jff.deb\n' "${JFF_SHA256}" > /jff.sha256 \
 && sha256sum -c /jff.sha256

# --- Stage: Dienst umwandeln, Variante „jellyfin“ (docs/transcode.md § 5) ---
# Debian 12 slim + das unveränderte Paket jellyfin-ffmpeg8 mit seinen
# Abhängigkeiten, Image ≈ 130 MB (gemessen in CI). Kein Node, kein
# eigener Code: die Logik (umwandeln.sh) legt das Gateway ins Volume umw-ctl.
# Der Dienst läuft ohne Netz, ohne Rechte, nicht als root (Compose: user:).
FROM debian:12-slim AS umwandeln-jellyfin
# hadolint ignore=DL3008
RUN --mount=type=bind,from=jff-fetch,source=/jff.deb,target=/tmp/jff.deb \
    apt-get update && \
    apt-get install -y --no-install-recommends /tmp/jff.deb && \
    rm -rf /var/lib/apt/lists/* /usr/share/man/* && \
    ln -s /usr/lib/jellyfin-ffmpeg/ffmpeg /usr/local/bin/ffmpeg && \
    ln -s /usr/lib/jellyfin-ffmpeg/ffprobe /usr/local/bin/ffprobe && \
    ln -s /usr/lib/jellyfin-ffmpeg/vainfo /usr/local/bin/vainfo && \
    ffmpeg -hide_banner -version && ffprobe -hide_banner -version
# Lizenzhinweis und Fundort des Quelltexts (GPL-3.0-or-later); /usr/share/doc bleibt im Image
COPY deploy/umwandeln-NOTICE.txt /usr/share/doc/gatecontrol-umwandeln/NOTICE.txt
USER 65534:65534
ENTRYPOINT ["/bin/sh", "-c", "while [ ! -s /gc-umw/umwandeln.sh ]; do sleep 2; done; exec /bin/sh /gc-umw/umwandeln.sh"]

# --- Stage: Dienst umwandeln, Variante „debian“ (docs/transcode.md § 5) ---
# Debian 13 slim + ffmpeg (GPL-2.0-or-later, ohne libfdk-aac) und der Intel-Treiber
# iHD aus Debian. „non-free“ nur wegen der mitgelieferten Shader ohne Quelltext
# (Lizenz Expat/BSD, frei weitergebbar) – ohne sie kodiert Gen 9 (Apollo Lake)
# nicht mit VAAPI. Sicherheitskorrekturen kommen mit jedem Release-Bau aus Debian.
# Image ≈ 215 MB (gemessen in CI; ffmpeg zieht SDL-, Pulse- und X11-Bibliotheken mit).
FROM debian:13-slim AS umwandeln-debian
# hadolint ignore=DL3008
RUN sed -i 's/^Components: main$/Components: main non-free/' /etc/apt/sources.list.d/debian.sources && \
    grep -q '^Components: main non-free$' /etc/apt/sources.list.d/debian.sources && \
    apt-get update && \
    apt-get install -y --no-install-recommends ffmpeg intel-media-va-driver-non-free vainfo && \
    rm -rf /var/lib/apt/lists/* /usr/share/man/* && \
    ffmpeg -hide_banner -version && ffprobe -hide_banner -version && \
    ffmpeg -hide_banner -buildconf > /tmp/buildconf && \
    ! grep -q -- --enable-libfdk-aac /tmp/buildconf && rm /tmp/buildconf
COPY deploy/umwandeln-debian-NOTICE.txt /usr/share/doc/gatecontrol-umwandeln/NOTICE.txt
USER 65534:65534
ENTRYPOINT ["/bin/sh", "-c", "while [ ! -s /gc-umw/umwandeln.sh ]; do sleep 2; done; exec /bin/sh /gc-umw/umwandeln.sh"]

# --- Stage: Dienst umwandeln („Videos umwandeln“, docs/transcode.md) ---
# Image-Tag :umwandeln (Release-Workflow, target umwandeln, nur amd64) – die
# Variante wählt ARG UMW_FFMPEG oben (oder --build-arg UMW_FFMPEG=debian).
# hadolint ignore=DL3006
FROM umwandeln-${UMW_FFMPEG} AS umwandeln

# --- Stage: Container-Gateway für CON10ER (GC_PROFILE=container) ---
# Image ghcr.io/callmetechie/gatecontrol-gateway-container (Release-Workflow,
# target container; docs/feature-con10er-integration.md, Abschnitt 7). Nur der
# Kern: node:alpine + wireguard-go + wireguard-tools (Modus tunnel); ohne
# iptables, Kea, keepalived, ffmpeg, OCR, Drucken, Edge und Einrichtungsseite.
# Läuft als Benutzer node; nur der Modus tunnel braucht root mit NET_ADMIN
# (docker-compose.container.example.yml). /config gehört node, Gruppe root (0770):
# root ohne CAP_DAC_OVERRIDE (Modus tunnel) kommt über die Gruppe hinein; die
# gateway.env gehört dem Benutzer des Modus (tunnel 0, sonst 1000). Liegt VOR der Laufzeit-Stage, damit
# der Standard-Build (ohne target) unverändert das Home-Gateway baut.
FROM node-base AS container
# hadolint ignore=DL3018
RUN apk add --no-cache wireguard-tools iproute2 tini && \
    install -d -m 0770 -o node -g root /config
COPY --from=wg-build /wireguard-go /usr/local/bin/wireguard-go
COPY --from=node-build /build/node_modules /app/node_modules
COPY --from=node-build /build/src /app/src
COPY package.json /app/package.json
WORKDIR /app
# WireGuard-Konfiguration und Sockets nur im tmpfs /run (Dateisystem read_only)
ENV GC_PROFILE=container \
    GATEWAY_ENV_PATH=/config/gateway.env \
    GATEWAY_STATE_DIR=/config/state \
    GC_WG_CONFIG_DIR=/run/wireguard \
    WG_QUICK_USERSPACE_IMPLEMENTATION=wireguard-go \
    NODE_ENV=production
USER node
VOLUME ["/config"]
# proxy_port, api_port, GC_DIRECT_PORT (nur im Modus direct veröffentlicht)
EXPOSE 8080 9876 8443
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "src/healthcheck.js"]
ENTRYPOINT ["/sbin/tini", "--", "node", "src/index.js"]

# --- Stage: Host-Teile des Raspberry-Pi-Images (rpi/make-host-bundle.sh) ---
# systemd-Units, /usr/local/sbin/gatecontrol-*, update.sh und Compose-Datei des Pi-Images mit
# manifest.json (SHA-256 je Datei). Auf dem Pi liest gatecontrol-host-update sie nach einem
# Gateway-Update aus diesem Image (docs/deployment/raspberry-pi.md „Host-Teile“); auf anderen
# Hosts liegen sie ungenutzt im Image (≈ 0,2 MB).
FROM alpine:${ALPINE_VERSION} AS rpi-host-bundle
# hadolint ignore=DL3018
RUN apk add --no-cache bash coreutils
WORKDIR /src
COPY package.json ./
COPY deploy/update.sh deploy/update.sh
COPY rpi/ rpi/
RUN bash rpi/make-host-bundle.sh /out

# --- Stage 3: runtime ---
FROM node-base
# poppler-utils + font-liberation (≈ 23 MB): „Drucken & Scannen“ wandelt PDF für
# Drucker ohne PDF in PWG-Raster/URF/PCLm/JPEG um (src/print/convert.js, docs/print.md);
# Liberation ersetzt die nicht eingebetteten Standardschriften (Helvetica, Times, Courier).
# tesseract-ocr + deu/eng (≈ 45 MB): Texterkennung für Scans (src/print/ocr.js), nur
# genutzt, wenn „Texterkennung“ für das Gateway an ist.
# iw (≈ 0,2 MB): nur der Dienst wlanwache (Funk-Sensor, docs/wlanguard.md) stellt damit Monitor-Modus und Kanal ein.
# kea-dhcp4 (≈ 15 MB mit Bibliotheken): nur der Dienst dhcp (DHCP-Rolle, docs/dhcp.md) startet ihn – und nur,
# wenn der Server diesem Gateway die Rolle gibt. Der Gateway-Container selbst ruft nur `kea-dhcp4 -V` und `-t` (Selbsttest).
# kea-hook-ha + kea-hook-lease-cmds (≈ 2 MB): Ausfallschutz mit zwei Gateways (docs/dhcp.md „Mit zwei oder mehr
# Gateways“) – Kea lädt sie nur, wenn der Server dem Gateway eine Rolle im Ausfallschutz gibt.
# conntrack-tools (≈ 0,3 MB): Haus-Failover (docs/house-failover.md) – beim Wechsel Heimrouter ↔ LTE vergisst das
# Gateway die Verbindungen der ausgewählten Geräte (`conntrack -D -s <Gerät>`), damit keine alte NAT-Zuordnung hängt.
# iptables (≈ 1,9 MB): die Fassung über nf_tables; neue Kernel (Raspberry Pi OS ab 6.18) haben kein x_tables mehr.
# hadolint ignore=DL3018
RUN apk add --no-cache wireguard-tools iproute2 libcap tini keepalived iputils nftables poppler-utils font-liberation iw \
      tesseract-ocr tesseract-ocr-data-deu tesseract-ocr-data-eng kea-dhcp4 kea-hook-ha kea-hook-lease-cmds conntrack-tools iptables && \
    addgroup -S gateway && adduser -S -G gateway -H -s /sbin/nologin gateway && \
    mkdir -p /config /var/log/gateway && \
    chown -R gateway:gateway /var/log/gateway

# Edge-Container (docs/edge.md): gleiches Image, anderer Befehl
# (node src/edge/main.js), eigener Benutzer mit FESTER UID/GID 61001 – der
# Gateway-Socket (Gruppe 61001), die Volumes und die Netzgrenze alter
# Compose-Dateien (Owner-Match) hängen an dieser Zahl. /state-edge und /gc-mqtt sind Einhängepunkte der Edge-Volumes;
# ein neues benanntes Volume übernimmt Besitzer und Rechte dieser Ordner.
RUN addgroup -g 61001 gcedge && \
    adduser -u 61001 -G gcedge -D -H -h /state-edge -s /sbin/nologin gcedge && \
    install -d -m 0700 -o gcedge -g gcedge /state-edge /gc-mqtt

# DHCP-Rolle (docs/dhcp.md): Einhängepunkt des Volumes dhcp-data (Wunsch des Gateways, Kea-Konfiguration,
# Zustand und Leases des Dienstes dhcp) – nur root (Gateway und Dienst dhcp laufen als root, ohne Rechte)
RUN install -d -m 0700 /gc-dhcp

COPY --from=wg-build /wireguard-go /usr/local/bin/wireguard-go
COPY --from=blescan /gc-blescan /usr/local/bin/gc-blescan
COPY --from=wlanwache /gc-wlanwache /usr/local/bin/gc-wlanwache
COPY --from=node-build /build/node_modules /app/node_modules
COPY --from=node-build /build/src /app/src
COPY --chown=gateway:gateway package.json /app/package.json
# Host-Teile des Raspberry-Pi-Images (gatecontrol-host-update liest sie nur aus dem Image, nie aus dem laufenden Container)
COPY --from=rpi-host-bundle /out /opt/rpi-host-bundle

# iptables in zwei Fassungen: legacy (statisch, x_tables) für Synology DSM und alte Kernel, nf_tables (Paket iptables)
# für neue. Der Aufruf `iptables` geht über native/gc-iptables.sh an die, die das Gateway beim Start gewählt hat
# (src/platform/iptables.js).
COPY --from=ipt-legacy /opt/ipt/sbin/xtables-legacy-multi /usr/local/bin/xtables-legacy-multi
COPY --chmod=0755 native/gc-iptables.sh /usr/local/bin/gc-iptables
# Prüfung im Bau: legacy nennt seine Version. Die nf_tables-Fassung öffnet schon für `--version` die Verbindung zum
# Kernel; QEMU (arm/v7 im Release) kennt sie nicht. „Failed to initialize nft“ zeigt aber, dass Programm und
# Bibliotheken geladen sind – fehlt etwas davon, steht dort ein Ladefehler, und der Bau bricht ab. Dazu die
# Erweiterungen der Regeln, die das Gateway setzt.
RUN for n in iptables iptables-save iptables-restore ip6tables ip6tables-save ip6tables-restore; do ln -sf gc-iptables "/usr/local/bin/$n" || exit 1; done \
 && iptables --version && ip6tables --version \
 && for n in iptables ip6tables; do o="$(GC_IPTABLES_BACKEND=nft $n --version 2>&1)"; echo "$o"; case "$o" in *"(nf_tables)"*|*"Failed to initialize nft"*) ;; *) exit 1 ;; esac; done \
 && for x in libxt_tcp libxt_udp libipt_icmp libxt_hashlimit libxt_owner libxt_MASQUERADE libxt_REDIRECT; do ls "/usr/lib/xtables/$x.so" || exit 1; done
# nftables (apk) ist das bevorzugte Backend der Edge-Netzgrenze (docs/edge.md);
# wo der Kernel kein nf_tables spricht (Synology DSM), greift legacy-iptables
# mit Owner-Match (-m owner --uid-owner 61001, statisch eingebaut).

# Grant NET_ADMIN cap to wireguard-go binary (so we can drop CAP_NET_ADMIN from container)
# Note: Container must still have CAP_NET_ADMIN in cap_add (setcap only works if FS supports it)
RUN setcap cap_net_admin+ep /usr/local/bin/wireguard-go

WORKDIR /app

# Tell wg-quick to use the userspace wireguard-go binary instead of the
# kernel module (which isn't available on Synology DSM, Alpine containers
# without the wireguard kernel module, or VMs without WG kernel support).
ENV WG_QUICK_USERSPACE_IMPLEMENTATION=wireguard-go

# NOTE: Container runs as root (UID 0) because wg-quick is a shell script that
# hard-requires UID 0 (line 85: "exec sudo ... bash" when $UID != 0, and sudo
# is not installed in this minimal image). The security boundary is the
# cap_drop: ALL + minimal-cap-add pattern enforced in docker-compose, NOT the
# user UID. Inside this container root has only CAP_NET_ADMIN + CAP_NET_BIND_SERVICE.
# The 'gateway' user is kept in the image for future non-root operation if
# wg-quick dependency is replaced with a direct wireguard-go+ip wrapper.

HEALTHCHECK --interval=60s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node", "src/healthcheck.js"]

ENTRYPOINT ["/sbin/tini", "--", "node", "src/index.js"]
