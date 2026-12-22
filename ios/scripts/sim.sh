#!/bin/bash
# sim.sh [DEVICE_TYPE_NAME]: print the UDID of a simulator named "Monad <device>
# (<iOS>)", creating it if needed. Runner images ship runtimes without a
# matching named device, so destinations by name alone are not reliable.
#
# The runtime is the newest one that has this device and is not newer than the
# SDK of the selected Xcode: an image can carry a newer one for another Xcode,
# and a device cannot be made on it ("Incompatible device").
set -euo pipefail
DEVICE="${1:-iPhone Duo}"
SDK=$(xcrun --sdk iphonesimulator --show-sdk-version)
RUNTIMES=$(xcrun simctl list runtimes -j)
if ! CHOSEN=$(python3 -I -c '
import json, sys
device, sdk = sys.argv[1], [int(x) for x in sys.argv[2].split(".")][:2]
version = lambda r: [int(x) for x in r["version"].split(".")]
found = []
for r in json.load(sys.stdin)["runtimes"]:
    if r.get("platform") != "iOS" or not r.get("isAvailable") or version(r)[:2] > sdk:
        continue
    found += [(version(r), r, t) for t in r.get("supportedDeviceTypes", []) if t["name"] == device]
if not found:
    sys.exit(f"no iOS runtime up to {sys.argv[2]} that has {device!r}")
_, r, t = max(found, key=lambda f: f[0])
print(r["identifier"], r["version"], t["identifier"])
' "$DEVICE" "$SDK" <<< "$RUNTIMES"); then
  xcrun simctl list runtimes >&2
  exit 1
fi
read -r RUNTIME VERSION TYPE <<< "$CHOSEN"
NAME="Monad $DEVICE ($VERSION)"
echo "simulator: $NAME, $RUNTIME, SDK $SDK" >&2
UDID=$(xcrun simctl list devices -j | python3 -I -c '
import json, sys
for d in json.load(sys.stdin)["devices"].get(sys.argv[2], []):
    if d["name"] == sys.argv[1] and d.get("isAvailable"):
        print(d["udid"]); break
' "$NAME" "$RUNTIME")
if [[ -z "$UDID" ]] && ! UDID=$(xcrun simctl create "$NAME" "$TYPE" "$RUNTIME"); then
  xcrun simctl list runtimes >&2
  exit 1
fi
echo "$UDID"
