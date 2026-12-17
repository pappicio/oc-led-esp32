"""PC test of the oc-led-esp32 engine: which Moonraker it follows, and the strip frames.

    gcc -DOCLED -Isrc/engine -o /tmp/ocled-host test/host_main.c src/engine/{wled,json,util}.c -lpthread -lm
    OCLED_BIN=/tmp/ocled-host python3 test/test_engine.py

Two fake Moonrakers stand for the Creator (127.0.0.1) and the SBC (127.0.0.2), same port:
in SoC mode both answer but only the Creator's Klipper is "ready"; in tunneled mode only the SBC answers.
"""
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
BIN = os.environ.get("OCLED_BIN", "/tmp/ocled-host")
MOON_PORT, WEB_PORT, SINK = 17126, 18080, 21397
fails = 0


def check(name, ok):
    global fails
    print(("PASS " if ok else "FAIL ") + name)
    if not ok:
        fails += 1


class Fake:
    def __init__(self, ip, klippy, print_state):
        self.klippy, self.print_state, self.ip = klippy, print_state, ip
        fake = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                p = self.path
                if p.startswith("/printer/info"):
                    body = {"result": {"state": fake.klippy, "state_message": ""}}
                elif p.startswith("/printer/objects/list"):
                    body = {"result": {"objects": ["webhooks", "print_stats", "toolhead", "virtual_sdcard",
                                                   "extruder", "heater_bed"]}}
                elif p.startswith("/printer/objects/query"):
                    if fake.klippy not in ("ready", "shutdown", "error"):  # startup: Klippy not connected
                        self.send_response(503)
                        self.end_headers()
                        return
                    body = {"result": {"status": {
                        "webhooks": {"state": fake.klippy}, "print_stats": {"state": fake.print_state},
                        "virtual_sdcard": {"progress": 0.4}, "extruder": {"temperature": 220, "target": 220},
                        "heater_bed": {"temperature": 60, "target": 60},
                        "toolhead": {"homed_axes": "xyz", "position": [100, 100, 5, 0],
                                     "axis_minimum": [0, 0, 0, 0], "axis_maximum": [256, 256, 256, 0]}}}}
                else:
                    body = {}
                data = json.dumps(body).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.srv = ThreadingHTTPServer((ip, MOON_PORT), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def stop(self):
        self.srv.shutdown()
        self.srv.server_close()


def status():
    with urllib.request.urlopen("http://127.0.0.1:%d/api/status" % WEB_PORT, timeout=5) as r:
        return json.loads(r.read())


def active(st):
    for h in st["moonraker"].get("hosts", []):
        if h["active"]:
            return h["host"]
    return None


def wait(pred, secs):
    end = time.time() + secs
    while time.time() < end:
        try:
            st = status()
            if pred(st):
                return st
        except OSError:
            pass
        time.sleep(0.3)
    return status()


def main():
    tmp = tempfile.mkdtemp()
    root = os.path.join(tmp, "root")
    os.makedirs(os.path.join(root, "effects"))
    shutil.copytree(os.path.join(ROOT, "web"), os.path.join(root, "web"))
    shutil.copytree(os.path.join(ROOT, "effects"), os.path.join(root, "effects", "builtin"))
    data = os.path.join(tmp, "data")
    os.makedirs(data)
    with open(os.path.join(data, "config.json"), "w") as f:
        json.dump({"version": 1, "enabled": True, "moonraker_hosts": "127.0.0.1, 127.0.0.2",
                   "wled": {"led_count": 12}}, f)
    soc = Fake("127.0.0.1", "ready", "printing")
    sbc = Fake("127.0.0.2", "startup", "standby")  # SoC mode: Klipper runs on the SBC too, not connected
    sink = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sink.bind(("127.0.0.1", SINK))
    sink.settimeout(0.5)
    proc = subprocess.Popen([BIN, data, root, str(WEB_PORT)], env=dict(os.environ, OCLED_SINK_PORT=str(SINK),
                            OCLED_MOON_PORT=str(MOON_PORT)), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    try:
        st = wait(lambda s: active(s) is not None and s["printer"]["connected"], 15)
        check("SoC mode: follows the Creator (ready), not the SBC (startup)", active(st) == "127.0.0.1")
        st = wait(lambda s: s["state"] != "idle", 5)
        check("printing state from the Creator (%s / %s)" % (st["printer"]["print_state"], st["state"]),
              st["printer"]["print_state"] == "printing" and st["state"] in ("printing", "heating", "ready"))
        hosts = {h["host"]: h["klippy"] for h in st["moonraker"]["hosts"]}
        check("both hosts reported", hosts == {"127.0.0.1": "ready", "127.0.0.2": "startup"})
        try:
            d, _ = sink.recvfrom(4096)
            check("frames sent to the strip", d[0] == 4 and len(d) == 4 + 12 * 3)
        except socket.timeout:
            check("frames sent to the strip", False)
        with urllib.request.urlopen("http://127.0.0.1:%d/" % WEB_PORT, timeout=5) as r:
            check("settings page served", r.status == 200)

        # switch to tunneled: the Creator's Moonraker goes away, the SBC's Klipper becomes ready
        soc.stop()
        sbc.klippy, sbc.print_state = "ready", "paused"
        st = wait(lambda s: active(s) == "127.0.0.2" and s["printer"]["print_state"] == "paused", 20)
        check("tunneled: follows the SBC", active(st) == "127.0.0.2" and st["state"] == "paused")

        # Klipper shut down on the SBC, Creator still off: stays on the SBC and shows the error
        sbc.klippy = "shutdown"
        st = wait(lambda s: s["moonraker"]["hosts"][1]["klippy"] == "shutdown", 20)
        check("no Klipper ready: keeps the last one", active(st) == "127.0.0.2")
        st = wait(lambda s: s["state"] == "error", 10)
        check("error state shown", st["state"] == "error")

        # back to SoC: the Creator's Klipper comes back ready, the SBC's goes to startup again
        soc = Fake("127.0.0.1", "ready", "standby")
        sbc.klippy = "startup"
        st = wait(lambda s: active(s) == "127.0.0.1" and s["printer"]["connected"], 25)
        check("back to SoC: follows the Creator again", active(st) == "127.0.0.1")

        # settings: pin and colour order kept and applied
        cfg = json.loads(urllib.request.urlopen("http://127.0.0.1:%d/api/config" % WEB_PORT).read())["config"]
        cfg["wled"]["pin"] = 33
        cfg["wled"]["order"] = "rgb"
        req = urllib.request.Request("http://127.0.0.1:%d/api/config" % WEB_PORT, data=json.dumps(cfg).encode(),
                                     headers={"Content-Type": "application/json"}, method="POST")
        back = json.loads(urllib.request.urlopen(req).read())["config"]
        check("pin and order saved", back["wled"]["pin"] == 33 and back["wled"]["order"] == "rgb")
        cfg["wled"]["pin"] = 99
        req = urllib.request.Request("http://127.0.0.1:%d/api/config" % WEB_PORT, data=json.dumps(cfg).encode(),
                                     headers={"Content-Type": "application/json"}, method="POST")
        back = json.loads(urllib.request.urlopen(req).read())["config"]
        check("pin clamped", back["wled"]["pin"] == 48)
    finally:
        proc.kill()
        err = proc.stderr.read().decode(errors="replace")
        for f in (soc, sbc):
            try:
                f.stop()
            except Exception:
                pass
        shutil.rmtree(tmp, ignore_errors=True)
    if fails:
        print(err[-2000:])
    print("ALL OK" if not fails else "FAILED")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
