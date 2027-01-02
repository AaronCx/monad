#!/bin/bash
# real-computer.sh <command ...>: runs the command while a made-up computer listens on loopback, for UITests/RealComputerTests.swift.
# It is a real monadd in test mode with every agent, and model servers that do what the test says. Nothing of it is this person's:
# it has a home folder of its own, which goes at the end. Ports: 47331 for the test, 47332 for the app, 47333 for its relay, 47334 for its door at home.
# REACH=<host> leads them to the loopback of another Mac over SSH, where the simulator runs.
set -uo pipefail
[ $# -ge 1 ] || { sed -n 2,5p "$0"; exit 64; }
cd "$(dirname "$0")/../.." || exit 1
TEMP=$(mktemp -d) || exit 1
COMMAND="" COMPUTER="" WAY=""
# end <process> <its group, or itself>: waits until that is gone. After half a minute without mercy, and then all of the group.
end() {
  [ -n "$1" ] && kill -- "$2" 2>/dev/null || return 0
  for _ in $(seq 1 60); do kill -0 -- "$2" 2>/dev/null || return 0; sleep 0.5; done
  kill -9 -- "-$1" 2>/dev/null
  echo "ended the hard way; look for programs and for a folder monad-opencode-* in ${TMPDIR:-/tmp}" >&2
}
finish() {
  trap '' HUP INT TERM
  end "$COMMAND" "-$COMMAND"
  end "$COMPUTER" "$COMPUTER" # It ends all that it started, and then itself.
  [ -z "$WAY" ] || kill "$WAY" 2>/dev/null
  rm -r "$TEMP"
}
trap finish EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
# With `set -m` a program gets a group of its own. Only for the two starts: a Ctrl-C would else end only the `sleep` of a loop here.
set -m
bun apps/daemon/test/fixtures/whole-computer.ts 47331 47332 47333 47334 > "$TEMP/ports" 2> "$TEMP/errors" &
COMPUTER=$!
set +m
for _ in $(seq 1 120); do [ -s "$TEMP/ports" ] && break; kill -0 "$COMPUTER" 2>/dev/null || break; sleep 0.5; done
[ -s "$TEMP/ports" ] || { echo "the computer did not start:" >&2; cat "$TEMP/errors" >&2; exit 1; }
if [ -n "${REACH:-}" ]; then
  ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
    -R 127.0.0.1:47331:127.0.0.1:47331 -R 127.0.0.1:47332:127.0.0.1:47332 \
    -R 127.0.0.1:47333:127.0.0.1:47333 -R 127.0.0.1:47334:127.0.0.1:47334 "$REACH" &
  WAY=$!
  for _ in $(seq 1 40); do ssh -o BatchMode=yes "$REACH" 'nc -z 127.0.0.1 47331' 2>/dev/null && break; kill -0 "$WAY" 2>/dev/null || { echo "no way to $REACH" >&2; exit 1; }; sleep 0.5; done
fi
set -m
"$@" &
COMMAND=$!
set +m
wait "$COMMAND"
CODE=$?
COMMAND=""
exit "$CODE"
