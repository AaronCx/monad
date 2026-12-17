#!/bin/bash
# gallery.sh OUT: draws the gallery (Monad/Gallery) into PNG files, on an iPhone simulator. Needs `make build` first.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="${1:?usage: gallery.sh <folder>}"
APP=build/DerivedData/Build/Products/Debug-iphonesimulator/Monad.app
ID=com.aaroncx.monad
UDID=$(scripts/sim.sh "${SIM:-iPhone Duo}")
xcrun simctl boot "$UDID" 2>/dev/null || true
xcrun simctl bootstatus "$UDID" -b | tail -1
xcrun simctl install "$UDID" "$APP"
DATA=$(xcrun simctl get_app_container "$UDID" "$ID" data)
rm -rf "$DATA/Documents/gallery"
xcrun simctl launch "$UDID" "$ID" -gallery export
for _ in $(seq 1 900); do
  [[ -f "$DATA/Documents/gallery/done" ]] && break
  sleep 1
done
[[ -f "$DATA/Documents/gallery/done" ]] || { echo "the gallery did not finish; the last picture: $(cat "$DATA/Documents/gallery/progress" 2>/dev/null || echo none)" >&2; mkdir -p "$OUT"; cp "$DATA"/Documents/gallery/*.png "$OUT"/ 2>/dev/null; exit 1; }
echo "$(cat "$DATA/Documents/gallery/done") pictures"
mkdir -p "$OUT"
cp "$DATA"/Documents/gallery/*.png "$OUT"/
