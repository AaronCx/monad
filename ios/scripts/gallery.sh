#!/bin/bash
# gallery.sh OUT [-only START]: draws the gallery (Monad/Gallery) into PNG files, on an iPhone simulator. Needs `make build` first.
# With -only 2 it draws those whose names begin with "2".
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="${1:?usage: gallery.sh <folder> [-only <start of a name>]}"
shift
APP=build/DerivedData/Build/Products/Debug-iphonesimulator/Monad.app
ID=com.aaroncx.monad
UDID=$(scripts/sim.sh "${SIM:-iPhone Duo}")
xcrun simctl boot "$UDID" 2>/dev/null || true
xcrun simctl bootstatus "$UDID" -b | tail -1
xcrun simctl install "$UDID" "$APP"
DATA=$(xcrun simctl get_app_container "$UDID" "$ID" data)
rm -rf "$DATA/Documents/gallery"
xcrun simctl launch "$UDID" "$ID" -gallery export "$@"
# How long all of them take depends on how many there are, so it is given up only when no picture came for three minutes.
last="" still=0
while [[ ! -f "$DATA/Documents/gallery/done" && ! -f "$DATA/Documents/gallery/failed" && $still -lt 180 ]]; do
  sleep 1
  now=$(cat "$DATA/Documents/gallery/progress" 2>/dev/null || true)
  if [[ "$now" == "$last" ]]; then still=$((still + 1)); else last=$now still=0; fi
done
mkdir -p "$OUT"
cp "$DATA"/Documents/gallery/*.png "$OUT"/ 2>/dev/null || true
if [[ ! -f "$DATA/Documents/gallery/done" ]]; then
  echo "the gallery did not finish; the last picture: $(cat "$DATA/Documents/gallery/progress" 2>/dev/null || echo none)" >&2
  cat "$DATA/Documents/gallery/failed" >&2 2>/dev/null || true
  exit 1
fi
said=$(cat "$DATA/Documents/gallery/done")
there=$(find "$DATA/Documents/gallery" -name '*.png' | wc -l | tr -d ' ')
echo "$said pictures"
[[ "$there" -gt 0 && "$said" == "$there" ]] || { echo "$there files are there" >&2; exit 1; }
