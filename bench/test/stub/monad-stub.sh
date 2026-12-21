#!/bin/sh
# Stands in for the compiled monad in bench/smoke.ts. It follows the contract of
# `monad exec` (flags, summary file, last stdout line, exit codes) without a
# model, refuses anything outside it, and solves Harbor's hello-world task.
# MONAD_STUB_MODE picks how the run ends.
set -u

if [ "${1:-}" = "--version" ]; then
  echo "monad 0.0.0-stub"
  exit 0
fi

refuse() {
  echo "monad: $1" >&2
  exit 2
}

[ "${1:-}" = "exec" ] || refuse "unknown command"
shift
backend= policy= timeout= summary= input=
while [ $# -gt 0 ]; do
  case "$1" in
    --backend) backend=$2; shift 2 ;;
    --policy) policy=$2; shift 2 ;;
    --timeout) timeout=$2; shift 2 ;;
    --summary-file) summary=$2; shift 2 ;;
    --max-steps) shift 2 ;;
    -) input=$(cat); shift ;;
    *) refuse "unexpected argument" ;;
  esac
done
case "$backend" in native:openai-compatible/?*@http://*/v1) ;; *) refuse "bad --backend" ;; esac
case "$timeout" in *[!0-9]*s | s | "") refuse "bad --timeout" ;; *s) ;; *) refuse "bad --timeout" ;; esac
[ "$policy" = "sandbox" ] && [ "${MONAD_SANDBOX:-}" = "1" ] || refuse "sandbox refused"
[ -n "$input" ] || refuse "empty instruction"
grep -q contextWindow "$MONAD_HOME/providers.json" || refuse "no model limits"

result() {
  printf '{"status":"%s","steps":%s,"input_tokens":%s,"output_tokens":%s,"cache_tokens":%s,"cost_usd":null,"wall_ms":%s,"scaffold_tokens":700' "$@"
}
write_summary() {
  { result "$@"; printf ',"diagnostics":{"textToolCalls":0,"errorAfterOutput":0,"scaffoldEstimated":false}}\n'; } >"$summary.tmp"
  mv "$summary.tmp" "$summary"
}
finish() {
  code=$1; shift
  [ "$mode" = "no-summary" ] || write_summary "$@"
  [ "$mode" != "half-summary" ] || printf '{"status":"end_turn","ste' >"$summary"
  result "$@"; echo "}"
  exit "$code"
}

mode=${MONAD_STUB_MODE:-ok}
echo "monad exec: sandbox policy: every tool call is allowed without asking (MONAD_SANDBOX=1)" >&2
[ "$mode" = "no-summary" ] || write_summary running 1 1000 50 0 100

case "$mode" in
  hang)
    # A run Harbor has to kill. The beats show how long it really lives.
    i=0
    while :; do
      i=$((i + 1))
      echo "$i" >>/logs/agent/heartbeat.txt
      write_summary running "$((i + 1))" "$((1000 * (i + 1)))" "$((50 * (i + 1)))" 800 "$((1000 * i))"
      sleep 1
    done ;;
  error)
    # Phrases Harbor would read as a network or rate limit failure.
    echo "error: Connection refused; rate limit; API Error"
    finish 1 error 2 2100 90 800 4000 ;;
  *)
    echo "tool: write hello.txt (completed)"
    printf 'Hello, world!\n' >hello.txt
    if [ "$mode" = "limit" ]; then finish 3 max_steps 2 2100 90 800 4000; fi
    finish 0 end_turn 2 2100 90 800 4000 ;;
esac
