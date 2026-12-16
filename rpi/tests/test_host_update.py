"""Tests für rpi/make-host-bundle.sh und rpi/rootfs/usr/local/sbin/gatecontrol-host-update.

Ein Fake-Root spielt einen Pi mit altem Image (ohne Host-Updater, alte update.sh,
ohne gatecontrol-raspbee-reset.*, mit Nutzerdaten); docker, systemctl, dpkg-query,
apt-get und udevadm sind Skripte, die ihre Aufrufe mitschreiben. Das Bundle ist das
echte Ergebnis von rpi/make-host-bundle.sh (nur gatecontrol-hwdetect ist durch einen
Stub ersetzt, der nichts außerhalb des Fake-Roots anfasst).

    python3 -m unittest discover -s rpi/tests -p 'test_*.py'
"""

import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", ".."))
ROOTFS = os.path.join(REPO, "rpi", "rootfs")
INSTALLER = os.path.join(ROOTFS, "usr", "local", "sbin", "gatecontrol-host-update")
MAKE = os.path.join(REPO, "rpi", "make-host-bundle.sh")
DOC = os.path.join(REPO, "docs", "deployment", "raspberry-pi.md")

IMAGE_ID = "sha256:" + "ab" * 32
GOOD_DIGEST = "ghcr.io/callmetechie/gatecontrol-gateway@sha256:" + "cd" * 32

FAKE_DOCKER = r"""#!/bin/bash
echo "docker $*" >>"$FAKE/calls"
case "$*" in
  "compose "*" ps -q gateway") [ -f "$FAKE/no_gateway" ] || echo 0123456789ab ;;
  "compose "*" config -q")
    f="$(printf '%s\n' "$@" | grep -A1 -x -- -f | tail -n1)"
    if grep -q KAPUTT "$f"; then echo "yaml: kaputt" >&2; exit 15; fi ;;
  "inspect --format {{.Image}} 0123456789ab") cat "$FAKE/image_id" ;;
  "image inspect --format {{json .RepoDigests}} "*) cat "$FAKE/repodigests" ;;
  "create --network none "*) echo "fresh container" >&2; echo fedcba987654 ;;
  "cp fedcba987654:/opt/rpi-host-bundle "*)
    if [ ! -d "$FAKE/bundle" ]; then echo "Error: Could not find the file /opt/rpi-host-bundle in container fedcba987654" >&2; exit 1; fi
    cp -a "$FAKE/bundle" "$3" ;;
  "rm -f -v fedcba987654") : ;;
  "inspect --format {{if .State.Health}}"*) cat "$FAKE/health" ;;
  "inspect -f {{.Image}} gatecontrol-gateway-gateway-1") [ -f "$FAKE/no_gateway" ] || cat "$FAKE/image_id" ;;
  "run --rm --pull never --network none --entrypoint cat $(cat "$FAKE/image_id") /opt/rpi-host-bundle/nachruesten")
    [ -f "$FAKE/bundle/nachruesten" ] || { echo "cat: can't open '/opt/rpi-host-bundle/nachruesten': No such file or directory" >&2; exit 1; }
    cat "$FAKE/bundle/nachruesten" ;;
  *) echo "unerwarteter Aufruf: docker $*" >&2; exit 99 ;;
esac
"""

FAKE_SYSTEMCTL = r"""#!/bin/bash
echo "systemctl $*" >>"$FAKE/calls"
case "$1" in
  is-enabled) if grep -qx "$2" "$FAKE/enabled"; then echo enabled; else echo disabled; exit 1; fi ;;
  enable) echo "$2" >>"$FAKE/enabled" ;;
  disable) grep -vx "$2" "$FAKE/enabled" >"$FAKE/enabled.new" || true; mv "$FAKE/enabled.new" "$FAKE/enabled" ;;
  restart) if [ "$2" = gatecontrol-gateway.service ] && [ -f "$FAKE/stack_fails" ]; then exit 1; fi ;;
esac
exit 0
"""

FAKE_DPKG = r"""#!/bin/bash
echo "dpkg-query $*" >>"$FAKE/calls"
p="${*: -1}"
if grep -qx "$p" "$FAKE/installed_pkgs"; then printf 'install ok installed'; else exit 1; fi
"""

FAKE_APT = r"""#!/bin/bash
echo "apt-get $*" >>"$FAKE/calls"
[ -f "$FAKE/apt_fails" ] && exit 100
if printf '%s\n' "$@" | grep -qx install; then
  printf '%s\n' "$@" | sed -n '/^install$/,$p' | tail -n +2 >>"$FAKE/installed_pkgs"
fi
exit 0
"""

FAKE_UDEVADM = r"""#!/bin/bash
echo "udevadm $*" >>"$FAKE/calls"
"""

HWDETECT_STUB = """#!/bin/sh
echo "hwdetect $*" >>"$FAKE/calls"
"""

# Nutzerdaten, die der Host-Updater nie anfassen darf
USER_FILES = {
    "boot/firmware/gatecontrol/settings.txt": "ZIGBEE=auto\nTIMEZONE=Europe/Berlin\n",
    "opt/gatecontrol-gateway/config/gateway.env": "GC_SERVER_URL=https://example.invalid\n",
    "opt/gatecontrol-gateway/gateway-state/radio.json": '{"zigbee":true,"want":true}\n',
    "opt/gatecontrol-gateway/gateway-state/hardware.json": '{"schema":1}\n',
    "opt/gatecontrol-gateway/deconz/zll.db": "deCONZ-Datenbank mit Kopplungen\n",
    "opt/gatecontrol-gateway/.env": "TZ=Europe/Berlin\n",
    "etc/docker/daemon.json": '{"log-driver":"journald"}\n',
}

# Units eines alten Images: die, die es dort schon gab, sind eingeschaltet
OLD_ENABLED = ["gatecontrol-settings.service", "gatecontrol-hwdetect.service", "gatecontrol-gateway.service",
               "gatecontrol-gateway-update.path", "gatecontrol-gateway-update.timer", "gatecontrol-radio.path"]


def read_text(path):
    with open(path, encoding="utf-8") as fh:
        return fh.read()


def sha(path):
    with open(path, "rb") as fh:
        return hashlib.sha256(fh.read()).hexdigest()


def tree(root):
    """Alle Dateien unter root mit Prüfsumme, Rechten und mtime (für „nichts verändert“)."""
    out = {}
    for d, _, files in os.walk(root):
        for f in files:
            p = os.path.join(d, f)
            st = os.lstat(p)
            out[os.path.relpath(p, root)] = (sha(p) if not os.path.islink(p) else "link", st.st_mode, st.st_mtime_ns)
    return out


class Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="gc-hu-")
        cls.built = os.path.join(cls.tmp, "built")
        subprocess.run(["bash", MAKE, cls.built], check=True, stdout=subprocess.DEVNULL)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self):
        self.t = tempfile.mkdtemp(prefix="case-", dir=self.tmp)
        self.root = os.path.join(self.t, "root")
        self.fake = os.path.join(self.t, "fake")
        self.bin = os.path.join(self.t, "bin")
        for d in (self.root, self.fake, self.bin):
            os.makedirs(d)
        # Bundle wie im Image, gatecontrol-hwdetect als Stub
        self.bundle = os.path.join(self.fake, "bundle")
        shutil.copytree(self.built, self.bundle, symlinks=True)
        self.replace_in_bundle("/usr/local/sbin/gatecontrol-hwdetect", HWDETECT_STUB)
        for name, text in (("docker", FAKE_DOCKER), ("systemctl", FAKE_SYSTEMCTL), ("dpkg-query", FAKE_DPKG),
                           ("apt-get", FAKE_APT), ("udevadm", FAKE_UDEVADM)):
            p = os.path.join(self.bin, name)
            with open(p, "w", encoding="utf-8") as fh:
                fh.write(text)
            os.chmod(p, 0o755)
        self.write_fake("image_id", IMAGE_ID + "\n")
        self.write_fake("repodigests", json.dumps([GOOD_DIGEST]) + "\n")
        self.write_fake("health", "healthy\n")
        self.write_fake("calls", "")
        self.write_fake("enabled", "\n".join(OLD_ENABLED) + "\n")
        self.write_fake("installed_pkgs", "unattended-upgrades\niw\nfirmware-mediatek\nfirmware-atheros\nfirmware-misc-nonfree\n")
        self.old_image()

    def write_fake(self, name, text):
        with open(os.path.join(self.fake, name), "w", encoding="utf-8") as fh:
            fh.write(text)

    def manifest(self):
        with open(os.path.join(self.bundle, "manifest.json"), encoding="utf-8") as fh:
            return json.load(fh)

    def save_manifest(self, m):
        with open(os.path.join(self.bundle, "manifest.json"), "w", encoding="utf-8") as fh:
            json.dump(m, fh)

    def replace_in_bundle(self, path, text, fix_sum=True):
        p = os.path.join(self.bundle, "files", path.lstrip("/"))
        with open(p, "w", encoding="utf-8") as fh:
            fh.write(text)
        if fix_sum:
            m = self.manifest()
            for f in m["files"]:
                if f["path"] == path:
                    f["sha256"] = sha(p)
            self.save_manifest(m)

    def old_image(self):
        """Pi mit einem alten Image: Host-Teile von früher, ohne Host-Updater und RaspBee-Reset."""
        files = os.path.join(self.bundle, "files")
        for d, _, names in os.walk(files):
            for n in names:
                src = os.path.join(d, n)
                rel = os.path.relpath(src, files)
                if "raspbee-reset" in rel or "host-update" in rel:
                    continue
                dst = os.path.join(self.root, rel)
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                shutil.copy2(src, dst)
        with open(os.path.join(self.root, "opt/gatecontrol-gateway/update.sh"), "w", encoding="utf-8") as fh:
            fh.write("#!/bin/bash\n# alte update.sh\n")
        with open(os.path.join(self.root, "opt/gatecontrol-gateway/docker-compose.yml"), "a", encoding="utf-8") as fh:
            fh.write("# alte Fassung\n")
        os.chmod(os.path.join(self.root, "opt/gatecontrol-gateway/update.sh"), 0o755)
        # Sperre von update.sh (gibt es auf jedem Pi nach dem ersten Update)
        open(os.path.join(self.root, "opt/gatecontrol-gateway/.update.lock"), "w").close()
        for rel, text in USER_FILES.items():
            p = os.path.join(self.root, rel)
            os.makedirs(os.path.dirname(p), exist_ok=True)
            with open(p, "w", encoding="utf-8") as fh:
                fh.write(text)

    def env(self):
        return dict(os.environ, PATH=f"{self.bin}:{os.environ['PATH']}", FAKE=self.fake, GC_HU_ROOT=self.root,
                    GC_HU_HEALTH_TIMEOUT="2", GC_HU_POLL="0.05")

    def run_installer(self, *args):
        return subprocess.run(["python3", "-I", INSTALLER, *args], env=self.env(), capture_output=True,
                              text=True, timeout=120)

    def calls(self):
        with open(os.path.join(self.fake, "calls"), encoding="utf-8") as fh:
            return [line for line in fh.read().splitlines() if line]

    def clear_calls(self):
        self.write_fake("calls", "")

    def state(self):
        with open(os.path.join(self.root, "var/lib/gatecontrol/host-bundle.json"), encoding="utf-8") as fh:
            return json.load(fh)

    def enabled(self):
        with open(os.path.join(self.fake, "enabled"), encoding="utf-8") as fh:
            return set(fh.read().split())

    def host_files(self):
        """Host-Teile im Fake-Root (ohne Status, Sicherungen und Nutzerdaten)."""
        t = tree(self.root)
        return {k: v for k, v in t.items() if not k.startswith("var/lib/gatecontrol") and k not in USER_FILES}

    def assert_user_files_untouched(self):
        for rel, text in USER_FILES.items():
            with open(os.path.join(self.root, rel), encoding="utf-8") as fh:
                self.assertEqual(fh.read(), text, rel)

    def assert_bundle_installed(self):
        for f in self.manifest()["files"]:
            p = os.path.join(self.root, f["path"].lstrip("/"))
            self.assertEqual(sha(p), f["sha256"], f["path"])
            self.assertEqual(oct(os.stat(p).st_mode & 0o7777), oct(int(f["mode"], 8)), f["path"])


class BundleTest(Base):
    def test_manifest_shape(self):
        m = self.manifest()
        self.assertEqual(m["schema"], 1)
        with open(os.path.join(REPO, "package.json"), encoding="utf-8") as fh:
            self.assertEqual(m["version"], json.load(fh)["version"])
        paths = [f["path"] for f in m["files"]]
        for need in ("/opt/gatecontrol-gateway/update.sh", "/opt/gatecontrol-gateway/docker-compose.yml",
                     "/usr/local/sbin/gatecontrol-host-update", "/etc/systemd/system/gatecontrol-host-update.service",
                     "/usr/local/sbin/gatecontrol-start", "/usr/local/lib/gatecontrol/common.sh",
                     "/etc/systemd/system/gatecontrol-raspbee-reset.path"):
            self.assertIn(need, paths)
        for p in paths:
            self.assertFalse(re.search(r"settings\.txt|gateway\.env|gateway-state|/deconz|/config/|/boot/|/etc/docker|/etc/apt", p), p)
        self.assertIn("gpiod", m["packages"])
        self.assertNotIn("gatecontrol-host-update.service", m["enable"], "läuft nur auf Anstoß von update.sh")

    def test_bundle_sums_and_compose_placeholders(self):
        files = os.path.join(self.built, "files")
        for f in self.manifest()["files"]:
            if f["path"] == "/usr/local/sbin/gatecontrol-hwdetect":
                continue  # im Fall durch den Stub ersetzt; im gebauten Bundle unten geprüft
            self.assertEqual(sha(os.path.join(files, f["path"].lstrip("/"))), f["sha256"], f["path"])
        with open(os.path.join(self.built, "manifest.json"), encoding="utf-8") as fh:
            built = json.load(fh)
        for f in built["files"]:
            self.assertEqual(sha(os.path.join(files, f["path"].lstrip("/"))), f["sha256"], f["path"])
        with open(os.path.join(files, "opt/gatecontrol-gateway/docker-compose.yml"), encoding="utf-8") as fh:
            compose = fh.read()
        self.assertNotRegex(compose, r"@[A-Z_]+@")
        self.assertRegex(compose, r"image: deconzcommunity/deconz:[0-9.]+@sha256:[0-9a-f]{64}")
        with open(os.path.join(REPO, "deploy", "update.sh"), "rb") as a, \
                open(os.path.join(files, "opt/gatecontrol-gateway/update.sh"), "rb") as b:
            self.assertEqual(a.read(), b.read())
        self.assertEqual(sha(os.path.join(self.built, "nachruesten")), sha(INSTALLER))

    def test_enable_list_matches_image_build(self):
        with open(os.path.join(REPO, "rpi/stage-gatecontrol/01-gateway/01-run.sh"), encoding="utf-8") as fh:
            image = set(re.findall(r"gatecontrol-[a-z-]+\.(?:service|path|timer)", fh.read()))
        self.assertEqual(set(self.manifest()["enable"]), image)

    def test_every_allowed_rootfs_file_is_in_the_bundle(self):
        paths = {f["path"] for f in self.manifest()["files"]}
        for d in ("etc/systemd/system", "usr/local/sbin", "usr/local/lib/gatecontrol"):
            for n in os.listdir(os.path.join(ROOTFS, d)):
                if n.startswith("gatecontrol-") or d.endswith("gatecontrol"):
                    self.assertIn(f"/{d}/{n}", paths)


class InstallTest(Base):
    def test_retrofit_old_image(self):
        r = self.run_installer("--nachruesten")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("Fertig: Host-Teile", r.stdout)
        self.assert_bundle_installed()
        self.assert_user_files_untouched()
        calls = self.calls()
        # Bundle aus einem frischen Container des geprüften Images, nicht aus dem laufenden
        self.assertIn(f"docker create --network none {IMAGE_ID}", calls)
        self.assertIn("docker rm -f -v fedcba987654", calls)
        self.assertFalse(any(c.startswith("docker cp 0123456789ab") for c in calls))
        self.assertIn("systemctl daemon-reload", calls)
        # neue Units eingeschaltet (wie im Image), .path auch gestartet; Dienst-Units nicht gestartet
        self.assertIn("systemctl enable gatecontrol-raspbee-reset.path", calls)
        self.assertIn("systemctl start gatecontrol-raspbee-reset.path", calls)
        self.assertFalse(any(c.startswith("systemctl start gatecontrol-raspbee-reset.service") for c in calls))
        self.assertNotIn("systemctl enable gatecontrol-host-update.service", calls)
        # Compose-Datei war alt: Stack wie beim Booten neu, vorher geprüft
        self.assertTrue(any(c.startswith("docker compose") and c.endswith("config -q") for c in calls))
        self.assertIn("systemctl restart gatecontrol-gateway.service", calls)
        self.assertIn("apt-get -y -q --no-install-recommends -o Dpkg::Options::=--force-confold "
                      "-o DPkg::Lock::Timeout=300 install gpiod", calls)
        self.assertIn("hwdetect --refresh", calls)
        st = self.state()
        self.assertTrue(st["last"]["ok"])
        self.assertEqual(st["last"]["reason"], "nachruesten")
        self.assertEqual(st["installed"]["version"], self.manifest()["version"])
        self.assertEqual(st["installed"]["image"], GOOD_DIGEST)
        self.assertEqual(st["last"]["packages_missing"], [])
        # Sicherung der alten Fassung
        bdir = os.path.join(self.root, "var/lib/gatecontrol/host-backup")
        (b,) = os.listdir(bdir)
        with open(os.path.join(bdir, b, "opt/gatecontrol-gateway/update.sh"), encoding="utf-8") as fh:
            self.assertIn("alte update.sh", fh.read())
        # keine Reste der Zwischendateien
        self.assertFalse([k for k in tree(self.root) if k.endswith((".gc-new", ".gc-old"))])
        self.assertEqual(os.listdir(os.path.join(self.root, "var/lib/gatecontrol/host-update")), [])

    def test_idempotent(self):
        self.assertEqual(self.run_installer().returncode, 0)
        before = self.host_files()
        self.clear_calls()
        r = self.run_installer()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.host_files(), before)
        calls = self.calls()
        for c in calls:
            self.assertFalse(c.startswith(("systemctl daemon-reload", "systemctl restart", "systemctl enable", "apt-get")), c)
        self.assertIn("hwdetect --refresh", calls)
        self.assertTrue(self.state()["last"]["ok"])
        self.assertEqual(self.state()["last"]["changed"], 0)

    def test_documented_retrofit_command(self):
        """Der Befehl aus docs/deployment/raspberry-pi.md, mit sudo, gegen den Fake-Root – zweimal."""
        with open(DOC, encoding="utf-8") as fh:
            m = re.search(r"<!-- nachruesten-befehl -->\s*```sh\n(.+?)\n```", fh.read(), re.S)
        self.assertIsNotNone(m, "Nachrüst-Befehl in der Doku nicht gefunden")
        cmd = m.group(1).strip()
        self.assertNotIn("curl", cmd)
        self.assertNotIn("wget", cmd)
        sudo = os.path.join(self.bin, "sudo")
        with open(sudo, "w", encoding="utf-8") as fh:
            fh.write('#!/bin/sh\nexec "$@"\n')
        os.chmod(sudo, 0o755)
        env = dict(self.env(), HOME=self.t)
        for _ in range(2):
            r = subprocess.run(["bash", "-c", cmd], env=env, capture_output=True, text=True, timeout=120)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            self.assertIn("Fertig: Host-Teile", r.stdout)
        self.assert_bundle_installed()
        self.assert_user_files_untouched()
        self.assertFalse(os.path.exists(os.path.join(self.t, "gc-nachruesten")), "Hilfsdatei aufgeräumt")

    def test_documented_command_fails_cleanly_without_bundle(self):
        with open(DOC, encoding="utf-8") as fh:
            cmd = re.search(r"<!-- nachruesten-befehl -->\s*```sh\n(.+?)\n```", fh.read(), re.S).group(1).strip()
        sudo = os.path.join(self.bin, "sudo")
        with open(sudo, "w", encoding="utf-8") as fh:
            fh.write('#!/bin/sh\nexec "$@"\n')
        os.chmod(sudo, 0o755)
        shutil.rmtree(self.bundle)
        before = tree(self.root)
        r = subprocess.run(["bash", "-c", cmd], env=dict(self.env(), HOME=self.t), capture_output=True, text=True, timeout=60)
        self.assertNotIn("Fertig", r.stdout)
        self.assertIn("No such file", r.stderr)
        self.assertEqual(tree(self.root), before)
        self.assertFalse(os.path.exists(os.path.join(self.t, "gc-nachruesten")))

    def test_installer_on_image_without_bundle(self):
        shutil.rmtree(self.bundle)
        before = tree(self.root)
        r = self.run_installer("--nachruesten")
        self.assertEqual(r.returncode, 1)
        self.assertIn("no_bundle", r.stderr)
        self.assertEqual({k: v for k, v in tree(self.root).items() if not k.startswith("var/")},
                         {k: v for k, v in before.items() if not k.startswith("var/")})

    def assert_nothing_changed(self, before, code):
        after = {k: v for k, v in tree(self.root).items() if not k.startswith("var/lib/gatecontrol")}
        before = {k: v for k, v in before.items() if not k.startswith("var/lib/gatecontrol")}
        self.assertEqual(after, before)
        st = self.state()
        self.assertFalse(st["last"]["ok"])
        self.assertTrue(st["last"]["error"].startswith(code + ":"), st["last"]["error"])
        self.assertNotIn("installed", st)

    def test_checksum_mismatch_changes_nothing(self):
        self.replace_in_bundle("/usr/local/sbin/gatecontrol-start", "#!/bin/sh\necho untergeschoben\n", fix_sum=False)
        before = tree(self.root)
        self.assertEqual(self.run_installer().returncode, 1)
        self.assert_nothing_changed(before, "checksum")
        self.assertFalse(any(c.startswith("systemctl") for c in self.calls()))

    def test_user_file_in_manifest_refused(self):
        for bad in ("/opt/gatecontrol-gateway/config/gateway.env", "/boot/firmware/gatecontrol/settings.txt",
                    "/opt/gatecontrol-gateway/gateway-state/radio.json", "/usr/local/sbin/../../../etc/shadow",
                    "/etc/systemd/system/sshd.service", "/usr/local/sbin/gatecontrol-x/../../bin/sh"):
            with self.subTest(bad=bad):
                p = os.path.join(self.bundle, "files", bad.lstrip("/"))
                os.makedirs(os.path.dirname(p), exist_ok=True)
                with open(p, "w", encoding="utf-8") as fh:
                    fh.write("x")
                m = self.manifest()
                m["files"].append({"path": bad, "sha256": sha(p), "mode": "0644"})
                self.save_manifest(m)
                before = tree(self.root)
                self.assertEqual(self.run_installer().returncode, 1)
                self.assert_nothing_changed(before, "path_not_allowed")
                m["files"].pop()
                self.save_manifest(m)

    def test_symlink_in_bundle_refused(self):
        p = os.path.join(self.bundle, "files/usr/local/sbin/gatecontrol-start")
        os.unlink(p)
        os.symlink("/etc/shadow", p)
        before = tree(self.root)
        self.assertEqual(self.run_installer().returncode, 1)
        self.assert_nothing_changed(before, "checksum")

    def test_file_outside_manifest_ignored(self):
        p = os.path.join(self.bundle, "files/usr/local/sbin/gatecontrol-extra")
        with open(p, "w", encoding="utf-8") as fh:
            fh.write("#!/bin/sh\n")
        self.assertEqual(self.run_installer().returncode, 0)
        self.assertFalse(os.path.exists(os.path.join(self.root, "usr/local/sbin/gatecontrol-extra")))

    def test_image_not_from_registry_refused(self):
        for digests in ([], ["evil.example/gatecontrol-gateway@sha256:" + "cd" * 32],
                        ["ghcr.io/callmetechie/gatecontrol-gateway-x@sha256:" + "cd" * 32], None):
            with self.subTest(digests=digests):
                self.write_fake("repodigests", json.dumps(digests) + "\n")
                self.clear_calls()
                before = tree(self.root)
                self.assertEqual(self.run_installer().returncode, 1)
                self.assert_nothing_changed(before, "image_unverified")
                self.assertFalse(any(c.startswith("docker create") for c in self.calls()))

    def test_no_running_gateway(self):
        self.write_fake("no_gateway", "")
        before = tree(self.root)
        self.assertEqual(self.run_installer().returncode, 1)
        self.assert_nothing_changed(before, "no_gateway")

    def test_invalid_compose_changes_nothing(self):
        p = os.path.join(self.bundle, "files/opt/gatecontrol-gateway/docker-compose.yml")
        with open(p, "a", encoding="utf-8") as fh:
            fh.write("# KAPUTT\n")
        self.replace_in_bundle("/opt/gatecontrol-gateway/docker-compose.yml", read_text(p))
        before = tree(self.root)
        self.assertEqual(self.run_installer().returncode, 1)
        self.assert_nothing_changed(before, "compose_invalid")

    def test_stack_failure_rolls_back_everything(self):
        self.write_fake("health", "unhealthy\n")
        before = tree(self.root)
        enabled_before = self.enabled()
        r = self.run_installer("--nachruesten")
        self.assertEqual(r.returncode, 1)
        self.assertIn("alte Fassung wiederhergestellt", r.stderr)
        after = {k: v[:2] for k, v in tree(self.root).items() if not k.startswith("var/lib/gatecontrol")}
        self.assertEqual(after, {k: v[:2] for k, v in before.items() if not k.startswith("var/lib/gatecontrol")})
        self.assertFalse(os.path.exists(os.path.join(self.root, "usr/local/sbin/gatecontrol-host-update")))
        self.assertEqual(self.enabled(), enabled_before, "neu eingeschaltete Units wieder aus")
        calls = self.calls()
        self.assertEqual(calls.count("systemctl restart gatecontrol-gateway.service"), 2, "Stack mit der alten Fassung neu")
        self.assertIn("systemctl stop gatecontrol-raspbee-reset.path", calls)
        self.assertEqual(calls.count("systemctl daemon-reload"), 2)
        self.assertFalse(any(c.startswith("apt-get") for c in calls), "keine Pakete nach einem Fehler")
        st = self.state()
        self.assertFalse(st["last"]["ok"])
        self.assertTrue(st["last"]["error"].startswith("stack_failed"))
        self.assertNotIn("installed", st)
        self.assert_user_files_untouched()
        self.assertEqual(calls[-1], "hwdetect --refresh")

    def test_stack_failure_keeps_previous_installed_version(self):
        self.assertEqual(self.run_installer().returncode, 0)
        first = self.state()["installed"]
        self.replace_in_bundle("/usr/local/sbin/gatecontrol-start", "#!/bin/bash\n# neue Fassung\n")
        m = self.manifest()
        m["version"] = "999.0.0"
        self.save_manifest(m)
        self.write_fake("health", "unhealthy\n")
        self.assertEqual(self.run_installer().returncode, 1)
        st = self.state()
        self.assertEqual(st["installed"], first)
        self.assertEqual(st["last"]["version"], "999.0.0")
        with open(os.path.join(self.root, "usr/local/sbin/gatecontrol-start"), encoding="utf-8") as fh:
            self.assertNotIn("neue Fassung", fh.read())

    def test_disabled_unit_stays_disabled(self):
        # jemand hat gatecontrol-ssh.path auf dem Pi bewusst ausgeschaltet; die Datei ändert sich
        self.replace_in_bundle("/etc/systemd/system/gatecontrol-ssh.path",
                               read_text(os.path.join(ROOTFS, "etc/systemd/system/gatecontrol-ssh.path")) + "# neu\n")
        self.assertEqual(self.run_installer().returncode, 0)
        calls = self.calls()
        self.assertNotIn("systemctl enable gatecontrol-ssh.path", calls)
        self.assertNotIn("systemctl restart gatecontrol-ssh.path", calls)
        self.assertNotIn("gatecontrol-ssh.path", self.enabled())

    def test_changed_path_unit_restarted(self):
        self.assertEqual(self.run_installer().returncode, 0)
        self.replace_in_bundle("/etc/systemd/system/gatecontrol-radio.path",
                               read_text(os.path.join(ROOTFS, "etc/systemd/system/gatecontrol-radio.path")) + "# neu\n")
        self.clear_calls()
        self.assertEqual(self.run_installer().returncode, 0)
        calls = self.calls()
        self.assertIn("systemctl daemon-reload", calls)
        self.assertIn("systemctl restart gatecontrol-radio.path", calls)
        self.assertNotIn("systemctl restart gatecontrol-gateway.service", calls, "Stack unverändert")

    def test_packages_failure_is_tolerated(self):
        self.write_fake("apt_fails", "")
        r = self.run_installer()
        self.assertEqual(r.returncode, 0, r.stderr)
        st = self.state()
        self.assertTrue(st["last"]["ok"])
        self.assertEqual(st["last"]["packages_missing"], ["gpiod"])
        self.assertTrue(any(c.endswith(" update") for c in self.calls() if c.startswith("apt-get")))
        self.assert_bundle_installed()

    def test_udev_rules_reload(self):
        self.assertEqual(self.run_installer().returncode, 0)
        p = "/etc/udev/rules.d/90-gatecontrol-wlanwache.rules"
        self.replace_in_bundle(p, read_text(os.path.join(ROOTFS, p.lstrip("/"))) + "# neu\n")
        self.clear_calls()
        self.assertEqual(self.run_installer().returncode, 0)
        self.assertIn("udevadm control --reload", self.calls())

    def test_backups_are_pruned(self):
        bdir = os.path.join(self.root, "var/lib/gatecontrol/host-backup")
        for i in range(5):
            self.replace_in_bundle("/etc/update-motd.d/60-gatecontrol", f"#!/bin/sh\necho {i}\n")
            self.assertEqual(self.run_installer().returncode, 0)
        self.assertEqual(len(os.listdir(bdir)), 3)
        for n in os.listdir(bdir):
            with open(os.path.join(bdir, n, "index.json"), encoding="utf-8") as fh:
                self.assertTrue(json.load(fh)["files"])

    def test_retrofit_survives_a_dropped_session(self):
        """Fernwartung per SSH: der Neustart des Stacks reißt die Sitzung ab (SIGHUP, Ausgabe ins Leere)."""
        script = (
            "import os, signal, subprocess, sys\n"
            "r, w = os.pipe()\n"
            "p = subprocess.Popen([sys.executable, '-I', sys.argv[1], '--nachruesten'], stdout=w, stderr=w)\n"
            "os.close(w); os.close(r)\n"  # Leser weg: jede Ausgabe läuft ins Leere
            # warten, bis der Installer läuft (SIGHUP ignoriert, /proc/<pid>/status SigIgn Bit 0) – wie im echten Fall
            "import time\n"
            "for _ in range(400):\n"
            "    try:\n"
            "        ign = [l for l in open(f'/proc/{p.pid}/status') if l.startswith('SigIgn:')][0].split()[1]\n"
            "    except (OSError, IndexError):\n"
            "        ign = '0'\n"
            "    if int(ign, 16) & 1 or p.poll() is not None:\n"
            "        break\n"
            "    time.sleep(0.01)\n"
            "p.send_signal(signal.SIGHUP)\n"
            "sys.exit(p.wait())\n"
        )
        r = subprocess.run(["python3", "-I", "-c", script, INSTALLER], env=self.env(), capture_output=True, text=True, timeout=120)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assert_bundle_installed()
        self.assertTrue(self.state()["last"]["ok"])

    def test_not_a_pi_image(self):
        os.unlink(os.path.join(self.root, "opt/gatecontrol-gateway/docker-compose.yml"))
        r = self.run_installer("--nachruesten")
        self.assertEqual(r.returncode, 1)
        self.assertIn("kein GateControl-Raspberry-Pi-Image", r.stderr)
        self.assertEqual(self.calls(), [])


if __name__ == "__main__":
    unittest.main()
