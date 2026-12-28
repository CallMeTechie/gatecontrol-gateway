#!/usr/bin/env bash
# Kurzer Test des Home-Images für eine Plattform, auch unter QEMU (Release, arm/v7 in der CI): die Programme laufen,
# und das Gateway wählt eine iptables-Fassung, ohne abzustürzen – auch wenn der Kernel (bzw. QEMU) keine kann.
#
# Aufruf: IMAGE=<Home-Image> [PLATFORM=linux/arm/v7] tests/live/image-smoke.sh
set -euo pipefail
IMAGE="${IMAGE:?IMAGE fehlt}"
run() { docker run --rm ${PLATFORM:+--platform "$PLATFORM"} --user 0:0 --cap-drop ALL --cap-add NET_ADMIN --read-only --tmpfs /run "$@"; }
run --entrypoint sh "$IMAGE" -c 'uname -m; node -v; wg --version; wireguard-go --version | head -n 1; keepalived --version 2>&1 | head -n 1; iptables --version'
run --entrypoint node "$IMAGE" -e '
  const { chooseIptables } = require("/app/src/platform/iptables");
  const { execFileSync } = require("node:child_process");
  chooseIptables().then((r) => {
    const v = execFileSync("iptables", ["--version"], { encoding: "utf8" }).trim();
    console.log(process.arch, JSON.stringify(r), v);
    if (!r.managed || typeof r.ok !== "boolean") throw new Error("keine Wahl getroffen");
    if (r.ok !== (r.backend !== null)) throw new Error("Ergebnis widersprüchlich");
    // geht keine, bleibt legacy eingestellt
    if (!v.includes(r.backend === "nft" ? "nf_tables" : "legacy")) throw new Error("Wrapper nimmt eine andere Fassung");
    process.exit(0);
  }).catch((e) => { console.error(e); process.exit(1); });'
