# OpenCreator LED for ESP32

The printer-state LED strip of the Creator 5 on a small ESP32 board, with **nothing running on the printer**.

It is the engine of the **oc-wled** plugin (heating gradient, carriage glow, pause / complete / cooldown /
error effects, custom layer effects, X1 / Y / X2 segments) plus the **Studio** sequence editor, built into one
firmware. The board drives the strip directly (no WLED), follows the printer through Moonraker, and serves its
own pages:

| page | address |
| --- | --- |
| Settings and effects editor | `http://opencreatorled.local/` |
| Studio (sequences, simulation of the C-shaped strip) | `http://opencreatorled.local/studio` |
| Device (Wi-Fi, name, followed printers) | `http://opencreatorled.local/device.html` |
| Firmware update (OTA) | `http://opencreatorled.local/update` |

Builds for 19 boards (every one needs 4 MB of flash or more); the default data pin is the first one listed:

| chip | PlatformIO environments (default pin) |
| --- | --- |
| ESP32-S2 | `lolin_s2_mini` (16, default env), `lolin_s2_pico` (16), `esp32-s2-saola` (16) |
| ESP32-S3 | `lolin_s3_mini` (16), `esp32-s3` (16), `esp32-s3-n16r8` (16), `xiao_esp32s3` (2) |
| ESP32-C3 | `lolin_c3_mini` (4), `esp32c3_super_mini` (4), `esp32-c3` (4), `xiao_esp32c3` (4) |
| ESP32-C6 | `esp32-c6` (4), `esp32c6_super_mini` (4), `xiao_esp32c6` (4) |
| ESP32-C5 | `esp32-c5` (4) |
| ESP32 | `esp32dev` (16), `wemos_d1_mini32` (16), `lolin_d32` (16), `esp32-wrover` (4: 16/17 are PSRAM) |

The pin can be changed later on the Settings page.

## Which printer it follows (SoC or tunneled)

The board asks `/printer/info` of every host in *Settings → Advanced → Moonraker hosts*
(default `opencreatorsoc.local,opencreatorsbc.local`) and follows the one whose **Klipper is ready**:

- **SoC mode**: the Creator's Klipper is ready. Klipper and Moonraker also run on the SBC, but its Klipper is
  not connected to the printer (`startup` / `error`), so the SBC is ignored.
- **Tunneled mode**: the Creator's Moonraker is off, the SBC's Klipper is ready: the board follows the SBC.
- **No Klipper ready** (printer in error, shutdown, restarting): it stays on the last one, so the *error* effect
  shows on the right printer, and keeps looking every few seconds.

When the followed Klipper stops being ready the board looks again and switches by itself. The Settings page shows
the followed host next to *Printer*; the Device page lists every host with its Klipper state.
*Fixed Moonraker* (Advanced) overrides all this with one address.

Moonraker must accept the board without a password: its address is in the LAN, which the OpenCreator
Moonraker configs already trust (`trusted_clients`).

## Wiring

```
 5 V supply ──┬──────────── strip +5V
              │
 S2 mini 5V/VBUS (or USB)
 S2 mini GND ─┴──────────── strip GND   (common ground!)
 S2 mini GPIO16 ─ 330 Ω ─── strip DIN
```

- WS2812B / SK6812 RGB (and compatible) strips. Colour order is a setting (WS2812B = GRB).
- The data pin is a setting (default GPIO 16 on the S2 mini).
- Power the strip from a 5 V supply sized for it, not from the board. Most strips accept the 3.3 V data
  signal; for long wires use a 74AHCT125 level shifter.

## Build and flash (VS Code + PlatformIO)

1. Open the folder in VS Code with the PlatformIO extension.
2. Pick the environment of your board in the status bar (`lolin_s2_mini` is the default) and press **Upload**.
   To build every board at once: `sh scripts/build-all.sh` (images in `release/`), or one: `pio run -e esp32-c3`.
   The S2 mini: hold **0**, press **RST**, release **0** to enter download mode the first time.
3. Or flash a ready image with esptool: `esptool.py write_flash 0x0 oc-led-<board>.factory.bin`.

The pages and built-in effects are packed into the firmware (`scripts/embed.py`): no separate filesystem
upload. Later updates: `http://opencreatorled.local/update` (or Device page → **Update firmware…**): upload the plain `.bin` of your board, or USB again.

## First start

Without a known Wi-Fi the board opens its own **open** network **OC-LED-xxxx** (no password, like Tasmota).
Join it, the setup page opens by itself (or go to `http://192.168.4.1`), choose your network and a name (default `opencreatorled`). The board
restarts and answers at `http://opencreatorled.local`. If your network disappears, the setup network comes back after
30 seconds and the board retries every 3 minutes.

## Settings

Everything from oc-wled is here: per-state effects and colours, carriage calibration (max travel, offsets),
X1 / Y / X2 virtual segments, static tests, custom layer effects with import / export. The *LED strip* card
replaces the WLED connection: data pin, colour order, LED count, first LED, reverse.

## Studio

The sequence editor: steps (solid, gradient, rainbow, breathe, flash, chase, sparkle, fill, wait) on X1, Y, X2
or the whole strip, with duration, fade and "with previous" to stack them, a timeline, and a live simulation
of the C-shaped strip that uses your LED counts. **Test** plays it on the strip, **Save** adds it to the effects,
**Assign** makes a printer state play it. Projects are stored on the board.

Sequences are saved as `oc-wled-effect/1` effects with time windows (`from_s`, `to_s`, `fade_s`): the same
files work in the oc-wled plugin 0.5.0 and later.

## Project layout

```
src/main.cpp            ESP32 platform: Wi-Fi + setup AP, mDNS, LittleFS, RMT strip output, firmware update (/update)
src/engine/             the oc-wled engine, plain C (OCLED / OCLED_ESP32 sections)
web/                    settings page, studio, device page (embedded at build time)
effects/                built-in effects
test/                   PC build of the engine + tests (fake Moonrakers, captured frames, browser tests)
partitions.csv          4 MB: two 1.6 MB app slots (web update) + 640 kB LittleFS
```

## Tests (on a PC)

```sh
gcc -DOCLED -Isrc/engine -o /tmp/ocled-host test/host_main.c src/engine/{wled,json,util}.c -lpthread -lm
OCLED_BIN=/tmp/ocled-host python3 test/test_engine.py   # host picking SoC / tunneled / error, strip frames
OCLED_BIN=/tmp/ocled-host python3 test/test_ui.py       # pages (Playwright)
```
