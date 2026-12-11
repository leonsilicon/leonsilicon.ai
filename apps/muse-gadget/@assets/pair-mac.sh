#!/usr/bin/env bash
# Pairs the Paperclip Muse Gadget from a Mac, since the Paperclip host has no Bluetooth. See "Pair again" in
# ../README.md. Subcommands: prepare, check, pair, install [--force], clean.
#
# Work directory: ${MUSE_PAIR_HOME:-$HOME/.local/share/muse-pair}. It holds the clones, the helper app, the
# venv, state/ (the server's identity.json and sdk_token) and out/ (the new pairing.json). Run `clean` when done.
# Server access (prepare, install): PAPERCLIP_SSH=user@host, PAPERCLIP_CONTAINER=<container>, and optionally
# PAPERCLIP_SSH_OPTS, as in the watchdog's deploy script. `pair` stops before a Muse session on purpose: a
# session rotates the device tokens, and only the pairing.json handed to the server may be the live one.
# It does not stop VRCode Desktop or restart rapportd; do that by hand (README).
set -euo pipefail
umask 077

SDK_URL=https://github.com/facebookincubator/muse-gadget-sdk.git
SDK_SHA=fbfe3b0f717f7f468d0a94aa370ea0ca1a94ebfe
MAC_URL=https://github.com/rjohnt/muse-gadget-macos.git
MAC_SHA=098532c00fe530933a92fe7266b9c83d420aa8aa
BRIDGE_URL=https://github.com/finik/pi-muse-bridge.git
BRIDGE_SHA=7ca06a183b6315f322d449a4342434bc214ebea6 # reviewed only; none of its code runs
PINS=(cryptography==51.0.1 cffi==2.1.1 pycparser==3.12 websockets==17.4 certifi==2026.11.20)
STATE_REMOTE=/paperclip/muse-gadget/state

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
home=${MUSE_PAIR_HOME:-$HOME/.local/share/muse-pair}
app="$home/app/Muse Mac Gadget.app"

die() { printf '%s\n' "$*" >&2; exit 1; }

server_env() {
  : "${PAPERCLIP_SSH:?Set PAPERCLIP_SSH to user@host of the Paperclip VPS}"
  : "${PAPERCLIP_CONTAINER:?Set PAPERCLIP_CONTAINER to the Paperclip container on it}"
  read -r -a ssh_opts <<<"${PAPERCLIP_SSH_OPTS:-}"
}
vps() { ssh -o ConnectTimeout=20 ${ssh_opts[@]+"${ssh_opts[@]}"} "$PAPERCLIP_SSH" "$@"; }

ensure_source() { # name url sha
  local dir="$home/src/$1"
  if [[ -d $dir ]]; then
    [[ "$(git -C "$dir" rev-parse HEAD)" == "$3" ]] || die "$dir is not at $3; remove it and run prepare again"
    return
  fi
  mkdir -p "$home/src"
  local staging
  staging=$(mktemp -d "$home/src/.$1.XXXXXX")
  git -C "$staging" init -q
  git -C "$staging" fetch -q --depth 1 "$2" "$3"
  git -C "$staging" checkout -q --detach FETCH_HEAD
  [[ "$(git -C "$staging" rev-parse HEAD)" == "$3" ]]
  mv "$staging" "$dir"
}

fetch_state() { # file: read-only copy from the server, never printed
  local file=$1 tmp
  tmp=$(mktemp "$home/state/.$file.XXXXXX")
  if vps "docker exec $PAPERCLIP_CONTAINER cat $STATE_REMOTE/$file" >"$tmp" && [[ -s $tmp ]]; then
    chmod 600 "$tmp"
    mv "$tmp" "$home/state/$file"
  else
    rm -f "$tmp"
    die "could not read $file from the server"
  fi
}

prepare() {
  server_env
  command -v uv >/dev/null || die "uv is required"
  xcrun --find swiftc >/dev/null || die "Xcode command-line tools are required (xcode-select --install)"
  mkdir -p -m 700 "$home" "$home/state" "$home/out" "$home/bin"
  chmod 700 "$home" "$home/state" "$home/out"
  ensure_source muse-gadget-sdk "$SDK_URL" "$SDK_SHA"
  ensure_source muse-gadget-macos "$MAC_URL" "$MAC_SHA"
  ensure_source pi-muse-bridge "$BRIDGE_URL" "$BRIDGE_SHA"
  local contents="$app/Contents"
  mkdir -p "$contents/MacOS"
  cp "$home/src/muse-gadget-macos/native/Info.plist" "$contents/Info.plist"
  xcrun swiftc "$home/src/muse-gadget-macos/native/Peripheral.swift" -o "$contents/MacOS/MuseMacPeripheral" \
    -framework AppKit -framework CoreBluetooth
  codesign --force --sign - "$app"
  [[ -x $home/venv/bin/python ]] || uv venv --python 3.12 "$home/venv"
  uv pip install --python "$home/venv/bin/python" "${PINS[@]}"
  uv pip install --python "$home/venv/bin/python" --no-deps "$home/src/muse-gadget-sdk/linux"
  install -m 700 "$here/pair_mac.py" "$home/bin/pair_mac.py"
  fetch_state identity.json
  fetch_state sdk_token
  "$home/venv/bin/python" -I - "$home/state/identity.json" <<'PY'
import json, sys
keys = sorted(json.load(open(sys.argv[1])))
print("identity.json keys:", keys)
PY
  printf 'prepared in %s\n' "$home"
}

run_pair() { "$home/venv/bin/python" -I "$home/bin/pair_mac.py" "$home" "$@"; }

check() { [[ -d $home/state ]] || die "run prepare first"; run_pair --check; }

pair() { [[ -d $home/state ]] || die "run prepare first"; run_pair; }

install_pairing() {
  server_env
  local force=0
  [[ ${1:-} == --force ]] && force=1
  local file="$home/out/pairing.json"
  [[ -s $file ]] || die "no $file; run pair first"
  # One remote command: refuse if a pairing.json exists (unless --force), else write a temp file as the
  # container's node user (uid 1000), set mode 600 and mv it into place. One line in single quotes, with
  # --force passed as $1, so it means the same to whatever shell the host logs in with.
  local script="d=$STATE_REMOTE; umask 077; "'if [ -e "$d/pairing.json" ] && [ "$1" != 1 ]; then exit 3; fi; t="$d/.pairing.json.$$"; cat > "$t" && chmod 600 "$t" && mv -f "$t" "$d/pairing.json"'
  local status=0
  vps "docker exec -i -u node $PAPERCLIP_CONTAINER sh -c '$script' sh $force" <"$file" || status=$?
  if ((status == 3)); then die "the server already has a pairing.json; nothing was written (use install --force to replace it)"; fi
  ((status == 0)) || die "install failed (exit $status)"
  printf 'pairing.json installed; the launcher takes it up within 30 seconds\n'
}

clean() {
  rm -rf "$home/state" "$home/out"
  printf 'removed %s/state and %s/out\n' "$home" "$home"
}

case ${1:-} in
  prepare) prepare ;;
  check) check ;;
  pair) pair ;;
  install) shift; install_pairing "$@" ;;
  clean) clean ;;
  *) die "usage: pair-mac.sh prepare | check | pair | install [--force] | clean" ;;
esac
