"""Browser test of the device pages (settings, studio, device) on the PC build of the engine.

    OCLED_BIN=/tmp/ocled-host python3 test/test_ui.py      (needs Playwright + Chromium)
"""
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
BIN = os.environ.get("OCLED_BIN", "/tmp/ocled-host")
PORT, SINK = 18081, 21396
SHOTS = os.environ.get("SHOTS", "")
fails = 0


def check(name, ok):
    global fails
    print(("PASS " if ok else "FAIL ") + name)
    if not ok:
        fails += 1


def main():
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print("SKIP: playwright not installed")
        return 0
    tmp = tempfile.mkdtemp()
    root, data = os.path.join(tmp, "root"), os.path.join(tmp, "data")
    os.makedirs(os.path.join(root, "effects"))
    os.makedirs(data)
    shutil.copytree(os.path.join(ROOT, "web"), os.path.join(root, "web"))
    shutil.copytree(os.path.join(ROOT, "effects"), os.path.join(root, "effects", "builtin"))
    with open(os.path.join(data, "config.json"), "w") as f:
        json.dump({"version": 1, "enabled": True, "moonraker_hosts": "127.0.0.9", "wled": {"led_count": 65},
                   "states": {"printing": {"segments_enabled": True}}}, f)
    sink = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sink.bind(("127.0.0.1", SINK))
    proc = subprocess.Popen([BIN, data, root, str(PORT)], env=dict(os.environ, OCLED_SINK_PORT=str(SINK), OCLED_MOON_PORT="17199"),
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(0.8)
    base = "http://127.0.0.1:%d" % PORT
    try:
        with sync_playwright() as p:
            b = p.chromium.launch()
            pg = b.new_page(viewport={"width": 1300, "height": 1000})
            errors = []
            pg.on("pageerror", lambda e: errors.append(str(e)))
            pg.on("dialog", lambda d: d.accept())

            # settings
            pg.goto(base + "/")
            pg.wait_for_selector("#f-wled-pin", timeout=8000)
            check("settings: pin field", pg.input_value("#f-wled-pin") == "16")
            check("settings: colour order", pg.input_value("#f-wled-order") == "grb")
            check("settings: no WLED host field", pg.locator("#f-wled-host").count() == 0)
            check("settings: Moonraker hosts field", pg.locator("#f-moonraker_hosts").count() == 1)
            pg.wait_for_timeout(1200)
            check("settings: printer pill shows the followed host", "127.0.0.9" in pg.inner_text("#pill-printer") or
                  "unreachable" in pg.inner_text("#pill-printer").lower())
            pg.fill("#f-wled-pin", "18")
            pg.click("#save")
            pg.wait_for_timeout(600)
            cfg = json.loads(pg.evaluate("fetch('/api/config').then(r => r.text())"))["config"]
            check("settings: pin saved", cfg["wled"]["pin"] == 18)
            if SHOTS:
                pg.screenshot(path=os.path.join(SHOTS, "settings.png"))

            # studio
            pg.goto(base + "/studio")
            pg.wait_for_selector("#link.ok", timeout=8000)
            check("studio: connected to the device", "65 LEDs" in pg.inner_text("#link"))
            check("studio: starter steps", pg.locator(".step").count() == 4)
            pg.fill("#name", "Esp Seq")
            pg.click("#test")
            pg.wait_for_timeout(500)
            st = json.loads(pg.evaluate("fetch('/api/status').then(r => r.text())"))
            check("studio: test plays on the strip", st["testing"] is True)
            pg.click("#stop")
            pg.click("#save")
            pg.wait_for_function("document.getElementById('effectId').textContent.includes('u:esp-seq')", timeout=5000)
            check("studio: saved as an effect", True)
            pg.select_option("#state", "paused")
            pg.click("#assign")
            pg.wait_for_function("document.getElementById('assigned').textContent.includes('Paused')", timeout=5000)
            cfg = json.loads(pg.evaluate("fetch('/api/config').then(r => r.text())"))["config"]
            check("studio: assigned to Paused, pin kept", cfg["states"]["paused"]["custom"] == "u:esp-seq" and cfg["wled"]["pin"] == 18)
            pg.click("#saveLocal")
            pg.wait_for_timeout(500)
            pr = json.loads(pg.evaluate("fetch('/api/projects').then(r => r.text())"))
            check("studio: project stored on the device", pr["projects"] and pr["projects"][0]["file"] == "esp-seq")
            pg.click("#new")
            pg.select_option("#projects", "esp-seq")
            pg.click("#load")
            pg.wait_for_timeout(400)
            check("studio: project reopened", pg.input_value("#name") == "Esp Seq")
            pg.select_option("#fromCreator", "b:aurora")
            pg.click("#loadCreator")
            pg.wait_for_timeout(400)
            check("studio: built-in effect loaded", pg.input_value("#name") == "Aurora")
            if SHOTS:
                pg.screenshot(path=os.path.join(SHOTS, "studio-esp.png"), full_page=True)

            # firmware update on /update (port 80): a real image is accepted, anything else refused
            img = os.environ.get("OCLED_IMAGE", os.path.join(ROOT, ".pio", "build", "lolin_s2_mini", "firmware.bin"))
            if os.path.isfile(img):
                pg.goto(base + "/update")
                pg.set_input_files("#file", img)
                pg.click("#go")
                pg.wait_for_function("document.getElementById('msg').textContent.startsWith('Updated') || document.getElementById('msg').textContent.startsWith('Update failed')", timeout=20000)
                check("update: firmware accepted on /update", pg.inner_text("#msg").startswith("Updated"))
                bad = os.path.join(tmp, "bad.bin")
                with open(bad, "wb") as f:
                    f.write(b"\x00" * 4096)
                pg.goto(base + "/update")
                pg.set_input_files("#file", bad)
                pg.click("#go")
                pg.wait_for_function("document.getElementById('msg').textContent.startsWith('Update failed')", timeout=20000)
                check("update: not a firmware refused", "not an ESP32 firmware" in pg.inner_text("#msg"))
                st = json.loads(pg.evaluate("fetch('/api/status').then(r => r.text())"))
                check("update: server still fine after", "version" in st)
            else:
                print("SKIP update test: no firmware image at", img)

            # device
            pg.goto(base + "/device.html")
            pg.wait_for_timeout(800)
            check("device: info table", "PC test build" in pg.inner_text("#info"))
            check("device: followed hosts", "127.0.0.9" in pg.inner_text("#hosts"))
            pg.click("#restart")
            pg.wait_for_timeout(300)
            check("device: restart answered", "Restarting" in pg.inner_text("#msg"))
            if SHOTS:
                pg.screenshot(path=os.path.join(SHOTS, "device.png"))
            check("no page errors", not errors)
            if errors:
                print("  ", errors)
            b.close()
    finally:
        proc.kill()
        shutil.rmtree(tmp, ignore_errors=True)
    print("ALL OK" if not fails else "FAILED")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
