#!/bin/sh
# Builds every board in platformio.ini and copies the images to release/:
#   release/oc-led-<board>.factory.bin  (first flash, at 0x0)
#   release/oc-led-<board>.bin          (update from the Device page)
# Usage: sh scripts/build-all.sh [board ...]
set -e
cd "$(dirname "$0")/.."
ENVS="$*"
[ -n "$ENVS" ] || ENVS=$(sed -n 's/^\[env:\(.*\)\]$/\1/p' platformio.ini)
mkdir -p release
ok=""; bad=""
for e in $ENVS; do
    if pio run -e "$e"; then
        cp ".pio/build/$e/firmware.factory.bin" "release/oc-led-$e.factory.bin"
        cp ".pio/build/$e/firmware.bin" "release/oc-led-$e.bin"
        ok="$ok $e"
    else
        bad="$bad $e"
    fi
done
echo
echo "built:$ok"
[ -z "$bad" ] || { echo "FAILED:$bad"; exit 1; }
