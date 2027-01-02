#!/bin/sh
# What monad does on a server that is to be a relay (decision record 0023, "A server by one command"). monad relay install me@server
# sends this text there over ssh and runs it, and monad relay install --show prints it. It is for Debian and Ubuntu with systemd.
# monad relay install --paste packs the same text into a start script for a server that is still to be ordered.
#
#   look PORT...             changes nothing, and says in lines of key=value what is there. Needs no root, and sees more with it
#   install PORT NAME...     puts the relay there or renews it, for the computers named and for those that it has already
#   start PORT... NAME...    the same on a server that has just been made: with the first port that is free, and with nobody there to ask
#   allow NAME               lets one more computer have its line there
#   uninstall NAME           takes that computer away, and with the last one all of it. With "all" in place of a name, all of it at once
#
# What it makes and changes is this and nothing else:
#
#   /opt/monad-relay                             Bun, which runs the relay, and the relay
#   /etc/systemd/system/monad-relay.service      the service
#   one rule of the firewall ufw                 where ufw is on and has none for the port yet. Its comment is "monad relay"
#   curl, by apt                                 with start alone, and only where neither curl nor wget is there
#
# Everything is written beside its place first and then put there in one step. A run that breaks off takes back what it did, and one
# that could not even do that, as when the server loses its power, is mended by the next one.
set -eu
umask 022
export LC_ALL=C PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

folder=/opt/monad-relay
unit=/etc/systemd/system/monad-relay.service
service=monad-relay.service
# The link by which systemd starts the service with the server.
wanted=/etc/systemd/system/multi-user.target.wants/$service
# The first line of the service's file. Without it the file is somebody else's, and stays as it is.
mark="# Made by monad relay install, and made anew with each run of it."
# The file that says so of the folder. It is also what one run holds while it works, so that no other one begins.
made=made-by-monad
# The comment of the rule in ufw. One without it is somebody else's, and stays as it is.
ufw_mark="monad relay"
bun_version=1.3.14
# So often a step is tried that needs the network, or apt. Once, where somebody watches and can try again himself.
tries_most=1

say() {
  printf '%s\n' "$*"
}

fail() {
  printf 'monad: %s\n' "$*" >&2
  exit 1
}

# ---------------------------------------------------------------- what is there

# Each only reads, and none of them runs what it reads: a file of the server's is text here, never a part of this script.

os() {
  sed -n "s/^$1=//p" /etc/os-release 2>/dev/null | head -n 1 | tr -d "\"'"
}

# Bun's package at npm for this processor, and the SHA-256 that it must have.
package() {
  case "$(dpkg --print-architecture 2>/dev/null)" in
    amd64)
      if grep -qsw avx2 /proc/cpuinfo; then
        echo bun-linux-x64 e3ee6722a9e2dbb691dd8877658e24012aab0b1a712028c1587d8e32ac726109
      else
        # Without AVX2 the other one ends with "Illegal instruction".
        echo bun-linux-x64-baseline 1d58ab332bf81a31ef3d59d0ddaf2d60e8889b7da9e6a41762492bf5675a2be5
      fi
      ;;
    arm64)
      echo bun-linux-aarch64 97631ecfb616c248a4662599c555a59e2a18140a2ec1c0038a89bff08b815169
      ;;
  esac
}

# Whether a program listens on this port, as the system writes it down. No tool has to be there for that.
taken() {
  grep -Eqs "^ *[0-9]+: [0-9A-F]+:$(printf %04X "$1") [0-9A-F]+:0000 0A " /proc/net/tcp /proc/net/tcp6
}

# The port for a relay that may have one of these: the one that it has already, or else the first that no other program uses.
port_for() {
  before=$(port_there)
  for each in $before "$@"; do
    if [ "$each" = "$before" ] || ! taken "$each"; then
      echo "$each"
      return 0
    fi
  done
}

has_fetcher() {
  command -v curl >/dev/null || command -v wget >/dev/null
}

# Whether the Bun that is there came out of the package with this SHA-256.
has_bun() {
  [ -x "$folder/bun" ] && [ "$(cat "$folder/bun.sha256" 2>/dev/null)" = "$1" ]
}

is_ours() {
  [ "$(head -n 1 "$unit" 2>/dev/null)" = "$mark" ]
}

# A folder of this name that somebody else made, or something else in its place. An empty one can be what is left of a run that ended there.
folder_is_foreign() {
  [ -e "$folder" ] && [ ! -e "$folder/$made" ] && [ -n "$(ls -A "$folder" 2>&1)" ]
}

# The port and the computers of the relay that is there.
port_there() {
  if is_ours; then
    sed -n 's/^ExecStart=.* --port \([0-9]\{1,5\}\) .*/\1/p' "$unit"
  fi
}

names_there() {
  if is_ours; then
    sed -n '/^ExecStart=/p' "$unit" | grep -Eo 'm-[0-9a-f]{32}' || true
  fi
}

ufw_is_on() {
  grep -qsx 'ENABLED=yes' /etc/ufw/ufw.conf
}

# The rule that ufw has for everybody at the port $1, in the words that ufw takes. It has one for each port, and a new one would take its place.
rule_for() {
  ufw show added | grep -E "^ufw (allow|limit|deny|reject)( log| log-all)? $1(/tcp)?( comment .*)?\$" | head -n 1
}

# The ports that were opened here.
opened_here() {
  ufw show added | sed -n "s|^ufw allow \([0-9]\{1,5\}\)/tcp comment '$ufw_mark'\$|\1|p"
}

# Whether another firewall than ufw may turn somebody away. $1 is what gives the rights to ask. At the entrance everything counts but a plain
# yes: what a chain of somebody's own does with the port is not to be seen from here.
other_firewall() {
  {
    $1 iptables -S INPUT 2>/dev/null || true
    $1 nft list ruleset 2>/dev/null || true
  } | awk '
    /^-P INPUT/ && $3 != "ACCEPT" { found = 1 }
    /^-A INPUT/ && / -[jg] / && !/ -j ACCEPT/ { found = 1 }
    /^[ \t]*chain / { entrance = 0 }
    /hook input/ { entrance = 1 }
    entrance && /drop|reject|jump|goto|queue/ { found = 1 }
    END { exit !found }
  '
}

systemd_version() {
  if [ -d /run/systemd/system ]; then
    systemctl --version | sed -n '1s/^systemd \([0-9]*\).*/\1/p'
  fi
}

look() {
  echo "system=$(uname -s)"
  echo "processor=$(uname -m)"
  echo "id=$(os ID)"
  echo "name=$(os PRETTY_NAME)"
  echo "systemd=$(systemd_version)"
  rights=none
  if [ "$(id -u)" = 0 ]; then
    rights=
    echo root=yes
  elif ! command -v sudo >/dev/null; then
    echo root=no
  elif sudo -n true 2>/dev/null; then
    rights="sudo -n"
    echo root=sudo
  else
    echo root=password
  fi
  found=$(package)
  echo "bun=${found%% *}"
  for tool in curl wget; do
    if command -v "$tool" >/dev/null; then
      echo "fetches=$tool"
      break
    fi
  done
  there=/opt
  [ -d "$there" ] || there=/
  echo "free_mb=$(df -Pk "$there" | awk 'NR == 2 { print int($4 / 1024) }')"
  for each in "$@"; do
    if taken "$each"; then
      echo "taken=$each"
    fi
  done
  echo "use=$(port_for "$@")"
  if ufw_is_on; then
    echo firewall=ufw
  elif [ "$rights" = none ]; then
    echo firewall=unknown
  elif other_firewall "$rights"; then
    echo firewall=other
  else
    echo firewall=none
  fi
  if [ -e "$unit" ] && ! is_ours; then
    echo relay=foreign
  elif folder_is_foreign; then
    echo relay=foreign-folder
  elif [ -e "$unit" ] || [ -e "$folder" ]; then
    echo relay=ours
    echo "port=$(port_there)"
    for each in $(names_there); do
      echo "computer=$each"
    done
    echo "state=$(systemctl is-active "$service" 2>/dev/null || true)"
    echo "text=$(sha256sum "$folder/relay.js" 2>/dev/null | cut -d ' ' -f 1)"
    if has_bun "${found#* }"; then
      echo has_bun=yes
    fi
  fi
  echo end=yes
}

# ---------------------------------------------------------------- changing it, as root

# What to do with a run that does not come to its end: nothing, go back to what was there before, or take everything away.
undo=nothing
# Whether this one did nothing because another one is at work, which says by itself how it ends.
other_run=no

ending() {
  code=$?
  trap '' HUP INT TERM PIPE
  trap - EXIT
  set +e
  case "$undo" in
    back)
      say "This was not finished, so the relay that was there before is put back."
      for each in bun bun.sha256 relay.js; do
        # One that was not replaced yet is there by both names, and mv takes that for a mistake.
        if [ -e "$folder/before/$each" ] && [ ! "$folder/before/$each" -ef "$folder/$each" ]; then
          mv -f "$folder/before/$each" "$folder/$each"
        fi
      done
      cp "$folder/before/unit" "$unit.new" && mv -f "$unit.new" "$unit"
      systemctl daemon-reload
      systemctl restart "$service"
      keep_only_port "$(port_there)"
      ;;
    away)
      say "This was not finished, so everything that was put on this server is taken away again."
      take_away
      ;;
  esac
  rm -rf /opt/monad-relay/new.* /opt/monad-relay/before
  last_words "$code"
  exit "$code"
}

# A server that starts by itself has a log and nobody who sees it fail. So its last line says what to do, to whoever looks there later. That
# is not always to order another one: the relay from before can go on, and somebody can have run this again on a server that has more on it.
last_words() {
  if [ "$1" -eq 0 ] || [ "$tries_most" -eq 1 ] || [ "$other_run" = yes ]; then
    return 0
  fi
  if is_whole && systemctl --quiet is-active "$service"; then
    say "monad: this did not work, and the lines above say why. The relay that was here before goes on. To try again, run as root: sh $0"
  else
    say "monad: this did not work, and the lines above say why. If this server is new and nothing else is on it, delete it at the provider, and order one with Ubuntu and the same script. Or sign in here, mend it, and run as root: sh $0"
  fi
}

# Runs a command until it works, $tries_most times at most and ten seconds apart. What it said is shown when it did not work.
insist() {
  tries=1
  until said=$("$@" 2>&1); do
    if [ "$tries" -ge "$tries_most" ]; then
      say "$said" >&2
      return 1
    fi
    if [ "$tries" -eq 1 ]; then
      say "$said"
      say "A server that has just started can need a while for that. It is tried again every ten seconds, $tries_most times at most."
    fi
    tries=$((tries + 1))
    sleep 10
  done
}

# What has to be true before anything is changed.
begin() {
  [ "$(id -u)" = 0 ] || fail "this changes the server, and needs root for it."
  case "$(os ID)" in
    debian | ubuntu) ;;
    *) fail "this is for Debian and Ubuntu only." ;;
  esac
  version=$(systemd_version)
  [ "${version:-0}" -ge 239 ] || fail "this needs systemd 239 or later."
  if [ -e "$unit" ] && ! is_ours; then
    fail "$unit is there, and monad did not make it. It stays as it is."
  fi
  if folder_is_foreign; then
    fail "$folder is there, and monad did not make it. It stays as it is."
  fi
}

# The folder $1 is root's, and nobody else can write into it. Rules of its own (ACL, a plus behind the rights) can say otherwise than the
# rights do, and go on to everything that is made in it.
is_roots_alone() {
  case "$(ls -ld "$1")" in
    d?????????+*) return 1 ;;
    d????-??-*) [ -O "$1" ] ;;
    *) return 1 ;;
  esac
}

# Who can write into /opt can put another folder in the place of the one that is made there. No usual server has it so.
look_at_opt() {
  if [ -e /opt ] && ! is_roots_alone /opt/.; then
    fail "others than root can write into /opt, or it has rules of its own (ACL) for who can. Root would start a program out of it, so nothing is put there."
  fi
}

# The folder is root's alone, so nobody can put a file into it or a link in its place. One run at a time.
own_folder() {
  mkdir -p "$folder"
  is_roots_alone "$folder" || fail "$folder can be written to by others than root, or is no folder of root's."
  exec 9>"$folder/$made"
  flock -n 9 || {
    other_run=yes
    fail "another run of this is going on here. Wait until it is done."
  }
  rm -rf /opt/monad-relay/new.* /opt/monad-relay/before
  trap ending EXIT
  trap 'exit 1' HUP INT TERM PIPE
}

is_whole() {
  is_ours && [ -x "$folder/bun" ] && [ -e "$folder/relay.js" ]
}

keep_before() {
  if ! is_whole; then
    undo=away
    return 0
  fi
  mkdir "$folder/before"
  # A second name for each: a new file takes the place of the first name, and does not touch this one.
  for each in bun bun.sha256 relay.js; do
    if [ -e "$folder/$each" ]; then
      ln "$folder/$each" "$folder/before/$each"
    fi
  done
  cp "$unit" "$folder/before/unit"
  undo=back
}

# Gets what is at the address $1 into the file $2.
fetch() {
  if command -v curl >/dev/null; then
    curl --fail --silent --show-error --proto =https --connect-timeout 20 --max-time 900 --output "$2" "$1"
  else
    wget --no-verbose --max-redirect=0 --tries=2 --timeout=20 --output-document="$2" "$1"
  fi
}

put_bun() {
  found=$(package)
  [ -n "$found" ] || fail "there is no Bun for the processor of this server."
  name=${found%% *}
  sum=${found#* }
  if has_bun "$sum"; then
    return 0
  fi
  new=$(mktemp -d "$folder/new.XXXXXX")
  url=https://registry.npmjs.org/@oven/$name/-/$name-$bun_version.tgz
  say "Fetching Bun $bun_version, 37 MB: $url"
  has_fetcher || fail "neither curl nor wget is here. Run: apt-get update && apt-get install -y curl"
  insist fetch "$url" "$new/bun.tgz" || fail "Bun could not be fetched."
  # Before anything of it is unpacked.
  [ "$(sha256sum "$new/bun.tgz" | cut -d ' ' -f 1)" = "$sum" ] || fail "what came is not the Bun that monad knows, so it is not used."
  tar -xzf "$new/bun.tgz" -C "$new" --no-same-owner package/bin/bun
  chmod 755 "$new/package/bin/bun"
  [ "$("$new/package/bin/bun" --version)" = "$bun_version" ] || fail "Bun does not run on this server."
  rm -f "$folder/bun.sha256"
  mv -f "$new/package/bin/bun" "$folder/bun"
  echo "$sum" >"$new/sum"
  mv -f "$new/sum" "$folder/bun.sha256"
}

put_relay() {
  new=$(mktemp -d "$folder/new.XXXXXX")
  relay_text >"$new/relay.js"
  chmod 644 "$new/relay.js"
  mv -f "$new/relay.js" "$folder/relay.js"
}

# The service, for the port $1 and the computers behind it. It is the unit that stands in the README, with limits that CI has tried.
unit_text() {
  port=$1
  shift
  allow=
  for each in "$@"; do
    allow="$allow --allow $each"
  done
  # A port below 1024 is root's. This is the one right that the relay gets for it.
  right=
  if [ "$port" -lt 1024 ]; then
    right=CAP_NET_BIND_SERVICE
  fi
  cat <<END
$mark
[Unit]
Description=monad relay, where phones meet the computers that they are paired with
Wants=network-online.target
After=network-online.target

[Service]
ExecStart=$folder/bun --no-install --no-env-file $folder/relay.js --port $port$allow
WorkingDirectory=/
Restart=always
RestartSec=5
# A user of its own that exists only while it runs, and that can write nowhere but to a folder for temporary files.
DynamicUser=yes
ProtectHome=yes
CapabilityBoundingSet=$right
AmbientCapabilities=$right
# It asks the system for its addresses before it listens, and Linux answers that over AF_NETLINK.
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
MemoryMax=256M

[Install]
WantedBy=multi-user.target
END
}

# Starts the service for the port $1 and the computers behind it, and waits until it listens.
put_service() {
  new=$(mktemp -d "$folder/new.XXXXXX")
  unit_text "$@" >"$new/unit"
  cp "$new/unit" "$unit.new"
  mv -f "$unit.new" "$unit"
  systemctl daemon-reload
  systemctl --quiet enable "$service"
  systemctl restart "$service"
  tries=0
  until taken "$1"; do
    tries=$((tries + 1))
    if [ "$tries" -gt 30 ]; then
      journalctl --no-pager --output=cat --lines=15 --unit="$service" || true
      fail "the relay did not begin to listen on port $1. Above is what it said."
    fi
    sleep 1
  done
  # One that ends at once is started again and again, and could just be between two starts.
  sleep 2
  if ! systemctl --quiet is-active "$service" || ! taken "$1"; then
    journalctl --no-pager --output=cat --lines=15 --unit="$service" || true
    fail "the relay does not stay. Above is what it said."
  fi
}

# A rule that turns people away from the port was made by somebody who had a reason. He is told before anything is changed.
look_at_rule() {
  if ufw_is_on; then
    rule=$(rule_for "$1")
    case "$rule" in
      '' | "ufw allow "*) ;;
      *) fail "the firewall of this server (ufw) has a rule for port $1 that turns people away: ${rule%% comment *}. It stays as it is. Take it away first, or choose another port with --port." ;;
    esac
  fi
}

# Lets the port through ufw where that is on. A rule that somebody else made for it is enough, and stays his.
open_port() {
  if ! ufw_is_on || [ -n "$(rule_for "$1")" ]; then
    return 0
  fi
  say "Opening port $1 in the firewall of this server (ufw)."
  ufw allow "$1/tcp" comment "$ufw_mark"
}

# Closes each port that was opened here but the one named, which can be none.
keep_only_port() {
  command -v ufw >/dev/null || return 0
  for each in $(opened_here); do
    if [ "$each" != "$1" ]; then
      say "Closing port $each in the firewall of this server (ufw)."
      ufw delete allow "$each/tcp" || true
      if opened_here | grep -qx "$each"; then
        fail "ufw still lets port $each through. Run: ufw delete allow $each/tcp"
      fi
    fi
  done
}

# The mark of the folder goes last: until then this can be run again.
take_away() {
  # By its name, also where somebody removed the service's file: the relay would go on, and systemd knows it until it ends.
  systemctl stop "$service" 2>/dev/null || true
  if systemctl --quiet is-active "$service"; then
    fail "the relay does not stop. Run: systemctl stop $service"
  fi
  systemctl --quiet disable "$service" 2>/dev/null || true
  rm -f "$unit" "$unit.new" "$wanted"
  systemctl daemon-reload
  systemctl reset-failed "$service" 2>/dev/null || true
  keep_only_port none
  rm -rf /opt/monad-relay/bun /opt/monad-relay/bun.sha256 /opt/monad-relay/relay.js /opt/monad-relay/new.* /opt/monad-relay/before
  rm -rf /opt/monad-relay
}

install() {
  begin
  before=$(port_there)
  if [ "$1" != "$before" ] && taken "$1"; then
    fail "port $1 is in use by another program."
  fi
  look_at_rule "$1"
  look_at_opt
  own_folder
  keep_before
  put_bun
  put_relay
  open_port "$1"
  # shellcheck disable=SC2046 # Names have no spaces. Each once, and those first that were there before.
  put_service "$1" $({ names_there && printf '%s\n' "$@"; } | awk '/^m-/ && !seen[$0]++')
  keep_only_port "$1"
  undo=nothing
  say "The relay runs on port $1."
}

get_curl() {
  apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends curl ca-certificates
}

# On a server that has just been ordered nobody is signed in, and nothing may be ready: not the network, not apt, which is often at work
# then. So this waits where install gives up, and does by itself what install tells a person to do. A firewall that it does not change is
# said here at the end, because no look told anybody of it before. It is for $ports and $names.
start() {
  tries_most=30
  trap 'last_words $?' EXIT
  begin
  # shellcheck disable=SC2086
  port=$(port_for $ports)
  [ -n "$port" ] || fail "other programs use all of these ports already:$ports."
  if ! has_fetcher; then
    say "Neither curl nor wget is here to fetch Bun with, so apt installs curl."
    insist get_curl || fail "curl could not be installed."
  fi
  # shellcheck disable=SC2086
  install "$port" $names
  if ! ufw_is_on && other_firewall ''; then
    say "This server has a firewall of its own that is not ufw, and monad does not change that one. If nobody reaches the relay, that can be why. To let port $port in, run here as root, whichever it is:"
    say "  firewalld: firewall-cmd --permanent --add-port=$port/tcp && firewall-cmd --reload"
    say "  iptables: iptables -I INPUT -p tcp --dport $port -j ACCEPT, and then netfilter-persistent save if it has that, so that it stays"
    say "  nftables with rules of its own: let the port in there, above the line that turns away the rest"
  fi
}

allow() {
  begin
  is_whole || fail "no relay that monad relay install made is here, or it is not whole. That command mends it."
  if names_there | grep -qx "$1"; then
    say "That computer may use this relay already."
    return 0
  fi
  own_folder
  keep_before
  # shellcheck disable=SC2046
  put_service "$(port_there)" $(names_there) "$1"
  undo=nothing
  say "The relay lets that computer in now."
}

uninstall() {
  begin
  if [ ! -e "$unit" ] && [ ! -e "$folder" ]; then
    say "There is nothing of monad's relay here."
    return 0
  fi
  own_folder
  rest=
  if [ "$1" != all ]; then
    rest=$(names_there | grep -vx "$1" || true)
  fi
  if [ -n "$rest" ]; then
    is_whole || fail "the relay here is not whole. monad relay install mends it."
    keep_before
    # shellcheck disable=SC2086
    put_service "$(port_there)" $rest
    undo=nothing
    say "That computer has no line here any more. The relay goes on for the others."
    return 0
  fi
  take_away
  say "The relay is gone, and so is everything that was changed for it."
}

# ---------------------------------------------------------------- the relay itself

relay_text() {
  cat <<'END OF THE RELAY'
@@RELAY@@
END OF THE RELAY
}

# ---------------------------------------------------------------- what was asked

# monad looked at these before it sent them. This text looks again, because it runs as root.
is_port() {
  case "$1" in
    '' | *[!0-9]* | ??????* | 0*) return 1 ;;
  esac
  [ "$1" -le 65535 ]
}

is_name() {
  case "$1" in
    m-*[!0-9a-f]*) return 1 ;;
    m-*) [ "${#1}" -eq 34 ] ;;
    *) return 1 ;;
  esac
}

# Puts the ports among these into $ports and the names into $names, each with a space in front. With anything else among them both stay empty.
take_apart() {
  ports=
  names=
  for each in "$@"; do
    if is_port "$each"; then
      ports="$ports $each"
    elif is_name "$each"; then
      names="$names $each"
    else
      ports=
      names=
      return 0
    fi
  done
}

asked=${1:-}
[ "$#" -eq 0 ] || shift
case "$asked" in
  look)
    for each in "$@"; do
      is_port "$each" || fail "look takes ports."
    done
    look "$@"
    ;;
  install)
    take_apart "$@"
    { [ -n "$names" ] && is_port "${ports# }"; } || fail "install takes a port and the name of a computer."
    # shellcheck disable=SC2086 # Neither has a space in it, here and below.
    install "${ports# }" $names
    ;;
  start)
    take_apart "$@"
    { [ -n "$names" ] && [ -n "$ports" ]; } || fail "start takes ports and the names of computers."
    start
    ;;
  allow)
    { [ "$#" -eq 1 ] && is_name "$1"; } || fail "allow takes the name of a computer."
    allow "$1"
    ;;
  uninstall)
    { [ "$#" -eq 1 ] && { [ "$1" = all ] || is_name "$1"; }; } || fail "uninstall takes the name of a computer, or all."
    uninstall "$1"
    ;;
  *) fail "this takes look, install, start, allow or uninstall." ;;
esac
