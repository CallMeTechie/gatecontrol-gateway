"""Tests für rpi/rootfs/usr/local/sbin/gatecontrol-hwdetect.

Ein Pseudo-Terminal spielt das Funkmodul: es beantwortet den VERSION-Request
des deCONZ-Serial-Protokolls (oder schweigt, wie ein freier UART).

    python3 -m unittest discover -s rpi/tests -p 'test_*.py'
"""

import importlib.machinery
import importlib.util
import os
import pty
import threading
import tty
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "..", "rootfs", "usr", "local", "sbin", "gatecontrol-hwdetect")

_loader = importlib.machinery.SourceFileLoader("gc_hwdetect", SCRIPT)
_spec = importlib.util.spec_from_loader("gc_hwdetect", _loader)
hw = importlib.util.module_from_spec(_spec)
_loader.exec_module(hw)


def version_response(seq, version):
    body = bytes([hw.CMD_VERSION, seq, 0x00, 0x09, 0x00]) + version.to_bytes(4, "little")
    crc = hw._crc(body)
    frame = body + bytes([crc & 0xFF, crc >> 8])
    out = bytearray([hw.SLIP_END])
    for b in frame:
        if b == hw.SLIP_END:
            out += bytes([hw.SLIP_ESC, hw.SLIP_ESC_END])
        elif b == hw.SLIP_ESC:
            out += bytes([hw.SLIP_ESC, hw.SLIP_ESC_ESC])
        else:
            out.append(b)
    out.append(hw.SLIP_END)
    return bytes(out)


class FakeModule:
    """Antwortet auf einen VERSION-Request (version=None: bleibt stumm)."""

    def __init__(self, version, noise=b""):
        self.master, slave = pty.openpty()
        tty.setraw(slave)
        self.device = os.ttyname(slave)
        self._slave = slave
        self.version = version
        self.noise = noise
        self.requests = []
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def _run(self):
        buf = bytearray()
        while True:
            try:
                chunk = os.read(self.master, 64)
            except OSError:
                return
            buf += chunk
            frames = list(hw.slip_frames(buf))
            if frames:
                buf.clear()
            for frame in frames:
                self.requests.append(frame)
                if self.version is not None and frame[0] == hw.CMD_VERSION:
                    os.write(self.master, self.noise + version_response(frame[1], self.version))

    def close(self):
        os.close(self.master)
        os.close(self._slave)


class ProtocolTest(unittest.TestCase):
    def test_request_frame(self):
        req = hw.build_version_request(seq=1)
        self.assertEqual(req[0], hw.SLIP_END)
        self.assertEqual(req[-1], hw.SLIP_END)
        frame = next(hw.slip_frames(req))
        self.assertEqual(frame[:5], bytes([0x0D, 0x01, 0x00, 0x09, 0x00]))
        self.assertEqual(hw._crc(frame[:-2]), frame[-2] | (frame[-1] << 8))

    def test_parse_valid_and_escaped(self):
        # 0x26C0DB07: enthält END und ESC → SLIP-Escaping wird geprüft
        ver = 0x26C0DB07
        frame = next(hw.slip_frames(version_response(3, ver)))
        self.assertEqual(hw.parse_version_response(frame), ver)

    def test_parse_rejects_bad_crc_and_other_commands(self):
        frame = bytearray(next(hw.slip_frames(version_response(1, 0x26780700))))
        frame[-1] ^= 0xFF
        self.assertIsNone(hw.parse_version_response(bytes(frame)))
        self.assertIsNone(hw.parse_version_response(bytes([0x0E, 1, 0, 7, 0, 0x22, 0, 0, 0])))

    def test_platform_names(self):
        self.assertEqual(hw.platform_name(0x26780700), "raspbee2-conbee2")
        self.assertEqual(hw.platform_name(0x26400500), "raspbee-conbee-1")
        self.assertEqual(hw.platform_name(0x26720900), "conbee3")


class ProbeTest(unittest.TestCase):
    def test_raspbee_answers(self):
        mod = FakeModule(0x26780700, noise=b"\x00\xc0\x0e\x01\x00")
        try:
            self.assertEqual(hw.probe_deconz(mod.device, bauds=(38400,), timeout=1.0), 0x26780700)
        finally:
            mod.close()

    def test_silent_uart(self):
        mod = FakeModule(None)
        try:
            self.assertIsNone(hw.probe_deconz(mod.device, bauds=(38400,), timeout=0.3))
            self.assertGreaterEqual(len(mod.requests), 1)
        finally:
            mod.close()

    def test_missing_device(self):
        self.assertIsNone(hw.probe_deconz("/dev/does-not-exist", bauds=(38400,), timeout=0.1))


class DetectTest(unittest.TestCase):
    def setUp(self):
        self._usb = hw.usb_candidates
        hw.usb_candidates = lambda: []

    def tearDown(self):
        hw.usb_candidates = self._usb

    def test_off(self):
        r = hw.detect_zigbee({"ZIGBEE": "off"})
        self.assertFalse(r["enabled"])
        self.assertIsNone(r["device"])

    def test_forced_device_detected(self):
        mod = FakeModule(0x26780700)
        try:
            r = hw.detect_zigbee({"ZIGBEE": "auto", "ZIGBEE_DEVICE": mod.device})
        finally:
            mod.close()
        self.assertTrue(r["detected"])
        self.assertTrue(r["enabled"])
        self.assertEqual(r["type"], "raspbee2-conbee2")
        self.assertEqual(r["firmware"], "0x26780700")

    def test_on_without_answer_still_enabled(self):
        mod = FakeModule(None)
        try:
            r = hw.detect_zigbee({"ZIGBEE": "on", "ZIGBEE_DEVICE": mod.device})
        finally:
            mod.close()
        self.assertFalse(r["detected"])
        self.assertTrue(r["enabled"])
        self.assertEqual(r["type"], "forced")

    def test_invalid_forced_path_ignored(self):
        r = hw.detect_zigbee({"ZIGBEE": "on", "ZIGBEE_DEVICE": "/dev/x;rm -rf /"})
        self.assertNotIn(";", r["device"] or "")

    def test_settings_parser(self):
        import tempfile
        with tempfile.NamedTemporaryFile("w", delete=False, encoding="utf-8-sig") as fh:
            fh.write('# Kommentar\r\nzigbee = "off"\r\nHOSTNAME=x\r\n')
        try:
            self.assertEqual(hw.read_settings(fh.name), {"ZIGBEE": "off", "HOSTNAME": "x"})
        finally:
            os.unlink(fh.name)

    def test_hardware_profile_shape(self):
        p = hw.hardware_profile({"kind": "zigbee", "device": "/dev/ttyAMA0", "type": "raspbee2-conbee2",
                                 "firmware": "0x26780700", "detected": True, "enabled": True, "mode": "auto"})
        self.assertEqual(p["schema"], 1)
        self.assertEqual(p["source"], "rpi-image")
        self.assertEqual(len(p["radios"]), 1)
        self.assertIs(p["radio_start"], True)
        self.assertIs(p["ai_start"], True)
        self.assertIs(p["cameras_start"], True)
        self.assertIs(p["office_start"], True)
        self.assertIs(p["ssh_start"], True)
        self.assertIs(p["raspbee_reset"], True)
        self.assertIsInstance(p["cpu_cores"], int)
        # ZIGBEE=off: ohne Gerät trotzdem gemeldet (das Gateway soll es wissen), ohne Modul und auto: nichts
        off = hw.hardware_profile({"kind": "zigbee", "device": None, "detected": False, "enabled": False, "mode": "off"})
        self.assertEqual(off["radios"][0]["mode"], "off")
        none = hw.hardware_profile({"kind": "zigbee", "device": None, "detected": False, "enabled": False, "mode": "auto"})
        self.assertEqual(none["radios"], [])

        self.assertIsInstance(p["disks"], list)

    def test_disks(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            sysb = os.path.join(d, "sys")
            for dev, rem in (("sda", "0"), ("sdb", "1"), ("mmcblk0", "1")):
                os.makedirs(os.path.join(sysb, dev))
                with open(os.path.join(sysb, dev, "removable"), "w", encoding="ascii") as fh:
                    fh.write(rem + "\n")
            usb = os.path.join(d, "devices", "usb1", "sdc")
            os.makedirs(usb)
            os.symlink(usb, os.path.join(sysb, "sdc"))
            mnt = os.path.join(d, "mnt usb")
            os.makedirs(mnt)
            mounts = os.path.join(d, "mounts")
            esc = mnt.replace(" ", "\\040")
            with open(mounts, "w", encoding="utf-8") as fh:
                fh.write("/dev/mmcblk0p2 / ext4 rw 0 0\n"
                         "proc /proc proc rw 0 0\n"
                         "/dev/mmcblk0p1 /boot/firmware vfat rw 0 0\n"
                         f"/dev/sdb1 {esc} exfat rw 0 0\n"
                         f"/dev/sda1 {d} ext4 rw 0 0\n"
                         f"/dev/sdc1 {d}/devices ext4 rw 0 0\n"
                         "tmpfs /tmp tmpfs rw 0 0\n")
            got = {x["mount"]: x["removable"] for x in hw.disks(mounts, sysb)}
            self.assertEqual(got, {"/": False, mnt: True, d: False, d + "/devices": True})
            self.assertTrue(all(x["sizeBytes"] > 0 for x in hw.disks(mounts, sysb)))
        self.assertEqual(hw._base_device("/dev/nvme0n1p1"), "nvme0n1")


IW_MT7601U = """Wiphy phy1
\tSupported interface modes:
\t\t * IBSS
\t\t * managed
\t\t * monitor
\tBand 1:
\t\tFrequencies:
\t\t\t* 2412.0 MHz [1] (20.0 dBm)
\t\t\t* 2437.0 MHz [6] (20.0 dBm)
\t\t\t* 2484.0 MHz [14] (disabled)
\tSupported commands:
\t\t * new_interface
"""


class WlanTest(unittest.TestCase):
    """USB-WLAN-Sticks für den Funk-Sensor des WLAN-Wächters (erfundenes sysfs)."""

    def _sysfs(self, d):
        usb_dev = os.path.join(d, "devices", "platform", "usb1", "1-1", "1-1.3")
        intf = os.path.join(usb_dev, "1-1.3:1.0")
        os.makedirs(os.path.join(intf, "net", "wlan1"))
        with open(os.path.join(usb_dev, "idVendor"), "w", encoding="ascii") as fh:
            fh.write("148f\n")
        with open(os.path.join(usb_dev, "idProduct"), "w", encoding="ascii") as fh:
            fh.write("7601\n")
        drv = os.path.join(d, "bus", "usb", "drivers", "mt7601u")
        os.makedirs(drv)
        os.symlink(drv, os.path.join(intf, "driver"))
        sdio = os.path.join(d, "devices", "platform", "mmc1", "mmc1:0001")
        os.makedirs(os.path.join(sdio, "net", "wlan0"))
        for phy, target in (("phy0", sdio), ("phy1", intf)):
            os.makedirs(os.path.join(d, "class", "ieee80211", phy))
            os.symlink(target, os.path.join(d, "class", "ieee80211", phy, "device"))

    def test_iw_parse(self):
        self.assertEqual(hw.parse_iw_phy(IW_MT7601U), (True, "2.4"))
        self.assertEqual(hw.parse_iw_phy(IW_MT7601U.replace("\t\t * monitor\n", "")), (False, "2.4"))
        self.assertEqual(hw.parse_iw_phy(""), (False, None))

    def test_detect_only_usb(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            self._sysfs(d)
            got = hw.detect_wlan(d, iw=lambda phy: IW_MT7601U)
            self.assertEqual(got, [{"phy": "phy1", "iface": "wlan1", "chip": "MT7601U", "usb_id": "148f:7601",
                                    "driver": "mt7601u", "external": False, "monitor": True, "bands": "2.4"}])
            self.assertEqual(hw.detect_wlan(os.path.join(d, "fehlt")), [])
            # ohne iw: Monitor-Modus unbekannt
            self.assertIsNone(hw.detect_wlan(d, iw=lambda phy: None)[0]["monitor"])

    def test_profile_and_wlan_only_mode(self):
        import json
        import tempfile
        p = hw.hardware_profile({"kind": "zigbee", "device": None, "mode": "auto"}, [])
        self.assertIs(p["wlan_stick"], False)
        self.assertIs(p["wlan_start"], True)
        with tempfile.TemporaryDirectory() as d:
            self._sysfs(d)
            state = os.path.join(d, "state")
            os.makedirs(state)
            with open(os.path.join(state, "hardware.json"), "w", encoding="utf-8") as fh:
                json.dump({"schema": 1, "radios": [{"kind": "zigbee"}], "model": "Pi"}, fh)
            self.assertEqual(hw.main_wlan(state, d, iw=lambda phy: IW_MT7601U), 0)
            with open(os.path.join(state, "hardware.json"), encoding="utf-8") as fh:
                got = json.load(fh)
            self.assertEqual(got["radios"], [{"kind": "zigbee"}], "Zigbee-Erkennung bleibt")
            self.assertIs(got["wlan_stick"], True)
            self.assertEqual(got["wlan"][0]["chip"], "MT7601U")



class HostBundleTest(unittest.TestCase):
    def test_host_bundle_part(self):
        import json
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            upd = os.path.join(d, "gatecontrol-host-update")
            st = os.path.join(d, "host-bundle.json")
            # altes Image: kein Host-Updater, kein Stand
            self.assertEqual(hw.host_bundle_part(upd, st),
                             {"updater": False, "version": None, "ok": None, "at": None, "error": None})
            open(upd, "w").close()
            with open(st, "w", encoding="utf-8") as fh:
                json.dump({"installed": {"version": "1.64.0"}, "last": {"ok": False, "at": 17, "error": "x" * 400}}, fh)
            self.assertEqual(hw.host_bundle_part(upd, st),
                             {"updater": True, "version": "1.64.0", "ok": False, "at": 17, "error": "x" * 160})
            with open(st, "w", encoding="utf-8") as fh:
                json.dump({"installed": {"version": "1.64"}, "last": {"ok": "ja", "at": True}}, fh)
            self.assertEqual(hw.host_bundle_part(upd, st),
                             {"updater": True, "version": None, "ok": None, "at": None, "error": None})
            with open(st, "w", encoding="utf-8") as fh:
                fh.write("kaputt")
            self.assertTrue(hw.host_bundle_part(upd, st)["updater"])
        p = hw.hardware_profile({"kind": "zigbee", "device": None, "mode": "auto"}, [])
        self.assertIn("host_bundle", p)

    def test_refresh_keeps_radios_and_skips_serial(self):
        import json
        import tempfile
        orig = hw.probe_deconz
        hw.probe_deconz = lambda *a, **k: self.fail("--refresh darf die serielle Schnittstelle nicht anfassen")
        try:
            with tempfile.TemporaryDirectory() as d:
                state = os.path.join(d, "state")
                os.makedirs(state)
                radio = {"kind": "zigbee", "type": "raspbee2-conbee2", "device": "/dev/ttyAMA0",
                         "firmware": "0x26780700", "detected": True, "enabled": True, "mode": "auto"}
                with open(os.path.join(state, "hardware.json"), "w", encoding="utf-8") as fh:
                    json.dump({"schema": 1, "radios": [radio], "image_version": "1.59.0"}, fh)
                self.assertEqual(hw.main_refresh(state, os.path.join(d, "sys"), iw=lambda phy: None), 0)
                with open(os.path.join(state, "hardware.json"), encoding="utf-8") as fh:
                    got = json.load(fh)
                self.assertEqual(got["radios"], [radio])
                self.assertIn("host_bundle", got)
                self.assertIs(got["raspbee_reset"], True)
                # ohne hardware.json: trotzdem ein Profil
                os.unlink(os.path.join(state, "hardware.json"))
                self.assertEqual(hw.main_refresh(state, os.path.join(d, "sys"), iw=lambda phy: None), 0)
                with open(os.path.join(state, "hardware.json"), encoding="utf-8") as fh:
                    self.assertEqual(json.load(fh)["radios"], [])
        finally:
            hw.probe_deconz = orig


if __name__ == "__main__":
    unittest.main()
