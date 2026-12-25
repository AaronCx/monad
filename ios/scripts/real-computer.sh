#!/bin/bash
# real-computer.sh <command ...>: runs the command while a made-up computer listens on loopback, for UITests/RealComputerTests.swift.
# It is a real monadd in test mode with every agent, and model servers that do what the test says. Nothing of it is this person's:
# it has a home folder of its own, which goes at the end. Ports: 47331 for the test, 47332 for the app.
# REACH=<host> leads both to the loopback of another Mac over SSH, where the simulator runs.
# EXPOSE=1 has the app come through Tailscale instead, on port 7443 as `monad device expose` sets it up. Only where nothing is exposed.
set -uo pipefail
[ $# -ge 1 ] || { sed -n 2,7p "$0"; exit 64; }
cd "$(dirname "$0")/../.." || exit 1
TEMP=$(mktemp -d) || exit 1
bun apps/daemon/test/fixtures/whole-computer.ts 47331 47332 ${EXPOSE:+exposed} > "$TEMP/ports" 2> "$TEMP/errors" &
COMPUTER=$!
WAY=""
finish() {
  [ -z "$WAY" ] || kill "$WAY" 2>/dev/null
  kill "$COMPUTER" 2>/dev/null # It ends all that it started, and then itself.
  wait "$COMPUTER"
  rm -r "$TEMP"
}
trap finish EXIT
for _ in $(seq 1 120); do [ -s "$TEMP/ports" ] && break; kill -0 "$COMPUTER" 2>/dev/null || break; sleep 0.5; done
[ -s "$TEMP/ports" ] || { echo "the computer did not start:" >&2; cat "$TEMP/errors" >&2; exit 1; }
if [ -n "${REACH:-}" ]; then
  ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
    -R 127.0.0.1:47331:127.0.0.1:47331 -R 127.0.0.1:47332:127.0.0.1:47332 "$REACH" &
  WAY=$!
  for _ in $(seq 1 40); do ssh -o BatchMode=yes "$REACH" 'nc -z 127.0.0.1 47331' 2>/dev/null && break; kill -0 "$WAY" 2>/dev/null || { echo "no way to $REACH" >&2; exit 1; }; sleep 0.5; done
fi
"$@"
