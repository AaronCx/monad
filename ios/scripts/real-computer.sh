#!/bin/bash
# real-computer.sh <command ...>: runs the command while a made-up computer listens on loopback, for UITests/RealComputerTests.swift.
# It is a real monadd in test mode with every agent, and model servers that do what the test says. Nothing of it is this person's:
# it has a home folder of its own, which goes at the end. Ports: 47331 for the test, 47332 for the app.
# REACH=<host> leads both to the loopback of another Mac over SSH, where the simulator runs.
set -uo pipefail
set -m # Each program below gets a group of its own, and is ended with all that it started. Ctrl-C reaches only this script.
[ $# -ge 1 ] || { sed -n 2,5p "$0"; exit 64; }
cd "$(dirname "$0")/../.." || exit 1
TEMP=$(mktemp -d) || exit 1
COMMAND="" COMPUTER="" WAY=""
finish() {
  trap '' HUP INT TERM
  [ -z "$COMMAND" ] || { kill -- "-$COMMAND" && wait "$COMMAND"; } 2>/dev/null
  [ -z "$WAY" ] || kill "$WAY" 2>/dev/null
  [ -z "$COMPUTER" ] || { kill "$COMPUTER" && wait "$COMPUTER"; } 2>/dev/null # It ends all that it started, and then itself.
  rm -r "$TEMP"
}
trap finish EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
bun apps/daemon/test/fixtures/whole-computer.ts 47331 47332 > "$TEMP/ports" 2> "$TEMP/errors" &
COMPUTER=$!
for _ in $(seq 1 120); do [ -s "$TEMP/ports" ] && break; kill -0 "$COMPUTER" 2>/dev/null || break; sleep 0.5; done
[ -s "$TEMP/ports" ] || { echo "the computer did not start:" >&2; cat "$TEMP/errors" >&2; exit 1; }
if [ -n "${REACH:-}" ]; then
  ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
    -R 127.0.0.1:47331:127.0.0.1:47331 -R 127.0.0.1:47332:127.0.0.1:47332 "$REACH" &
  WAY=$!
  for _ in $(seq 1 40); do ssh -o BatchMode=yes "$REACH" 'nc -z 127.0.0.1 47331' 2>/dev/null && break; kill -0 "$WAY" 2>/dev/null || { echo "no way to $REACH" >&2; exit 1; }; sleep 0.5; done
fi
"$@" &
COMMAND=$!
wait "$COMMAND"
CODE=$?
COMMAND=""
exit "$CODE"
