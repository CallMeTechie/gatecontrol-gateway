#!/bin/bash -e
# GateControl-Gateway-Dateien ins Image kopieren und Dienste aktivieren.

# shellcheck source-path=SCRIPTDIR source=../../versions.env
. "${GC_REPO_DIR}/rpi/versions.env"
SRC="${GC_REPO_DIR}/rpi/rootfs"
GW="${ROOTFS_DIR}/opt/gatecontrol-gateway"

# Dateien 1:1 übernehmen (Eigentümer root; Rechte aus dem Repo).
rsync -rlptD --chown=root:root --exclude __pycache__ "${SRC}/" "${ROOTFS_DIR}/"

# deCONZ-, Ollama- und Kamera-Image (Tag + Digest) in die Compose-Datei eintragen.
sed -i -e "s|@DECONZ_IMAGE@|${DECONZ_IMAGE}|" -e "s|@OLLAMA_IMAGE@|${OLLAMA_IMAGE}|" -e "s|@KAMERAS_IMAGE@|${KAMERAS_IMAGE}|" \
  -e "s|@Z2M_IMAGE@|${Z2M_IMAGE}|" -e "s|@OTBR_IMAGE@|${OTBR_IMAGE}|" "${GW}/docker-compose.yml"
if grep -q '@[A-Z_]*@' "${GW}/docker-compose.yml"; then
	echo "Platzhalter in docker-compose.yml nicht ersetzt" >&2
	exit 1
fi

# Auto-Update: dasselbe update.sh wie auf dem NAS (deploy/update.sh).
install -m 0755 "${GC_REPO_DIR}/deploy/update.sh" "${GW}/update.sh"

install -d -m 0700 "${GW}/config"
install -d -m 0755 "${GW}/gateway-state" "${GW}/deconz"
install -d -m 0755 "${ROOTFS_DIR}/etc/gatecontrol"
printf '%s\n' "${GC_IMAGE_VERSION}" >"${ROOTFS_DIR}/etc/gatecontrol/image-release"
# Stand der Host-Teile (gatecontrol-host-update): dieses Image bringt die Fassung ${GC_IMAGE_VERSION} mit;
# spätere Fassungen kommen mit dem Gateway-Update (docs/deployment/raspberry-pi.md).
install -d -m 0700 "${ROOTFS_DIR}/var/lib/gatecontrol"
printf '{\n "schema": 1,\n "installed": {"version": "%s", "sha256": null, "image": null, "at": null, "source": "image"},\n "last": null\n}\n' \
	"${GC_IMAGE_VERSION}" >"${ROOTFS_DIR}/var/lib/gatecontrol/host-bundle.json"

on_chroot <<CHROOT
systemctl enable gatecontrol-settings.service gatecontrol-hwdetect.service gatecontrol-gateway.service \
	gatecontrol-gateway-update.path gatecontrol-gateway-update.timer gatecontrol-radio.path gatecontrol-ai.path gatecontrol-cameras.path gatecontrol-office.path gatecontrol-wlan.path gatecontrol-dhcp.path gatecontrol-setup.path gatecontrol-ssh.path gatecontrol-raspbee-reset.path \
	unattended-upgrades.service apt-daily.timer apt-daily-upgrade.timer
CHROOT
