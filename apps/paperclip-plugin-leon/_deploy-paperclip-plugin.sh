#!/usr/bin/env bash
# Deploys the Paperclip plugin to the Paperclip host: builds dist/, uploads it next to the plugin's
# data, and has plugin-install.ts swap it in. The swap waits for running agents, disables the plugin,
# replaces dist/, enables it, checks the Slack gateway is healthy and puts the previous bundle back
# when it is not.
#
# Never copy files into /paperclip/custom-plugins/paperclip-plugin-leon by hand. Paperclip restarts
# the worker when a file there changes, and after that restart it refuses every agent message until
# the plugin is disabled and enabled again (the 2026-12-07 outage).
#
#   PAPERCLIP_SSH=root@<host> PAPERCLIP_CONTAINER=<container> \
#     apps/paperclip-plugin-leon/_deploy-paperclip-plugin.sh [--force] [--rollback] [--no-build]
#
# --force     do not wait for running agents (their plugin tool calls fail during the swap)
# --rollback  put back the bundle that ran before the last install, without building or uploading
# --no-build  upload dist/ as it is
# PAPERCLIP_SSH_OPTS adds ssh options (e.g. "-J mini" on a network that blocks SSH).
set -euo pipefail

: "${PAPERCLIP_SSH:?Set PAPERCLIP_SSH to user@host of the Paperclip VPS}"
: "${PAPERCLIP_CONTAINER:?Set PAPERCLIP_CONTAINER to the Paperclip container on it}"
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
read -r -a ssh_opts <<<"${PAPERCLIP_SSH_OPTS:-}"
force=""
rollback=""
build=1
while [ $# -gt 0 ]; do
  case "$1" in
    --force) force=1 ;;
    --rollback) rollback=1 ;;
    --no-build) build="" ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

c=$PAPERCLIP_CONTAINER
data=/paperclip/leon-plugin
incoming=$data/plugin-installs/incoming
# macOS's bash 3.2 calls an empty array unset: expand it only when it has options.
vps() { ssh ${ssh_opts[@]+"${ssh_opts[@]}"} "$PAPERCLIP_SSH" "$@"; }
# Runs a shell command in the container as node (Paperclip's user). Reads stdin.
in_container() { vps "docker exec -i -u node $c sh -c $(printf '%q' "$1")"; }

echo "installer → $data/plugin-install.ts"
in_container "umask 077 && cat > $data/plugin-install.ts" <"$here/plugin-install.ts"

if [ -n "$rollback" ]; then
  in_container "INSTALL_ROLLBACK=1 INSTALL_FORCE=${force:-0} node $data/plugin-install.ts" </dev/null
  exit
fi

if [ -n "$build" ]; then
  (cd "$root" && vpr -w build:paperclip-plugin)
fi
for file in manifest.js worker.js; do
  [ -f "$here/dist/$file" ] || { echo "dist/$file is missing; build first" >&2; exit 1; }
done
label=$(git -C "$root" rev-parse --short HEAD)
if [ -n "$(git -C "$root" status --porcelain -- apps/paperclip-plugin-leon packages)" ]; then
  label="$label-dirty"
fi

# The Muse app client the plugin runs with the Muse Gadget's Python, and its method table. Each is
# written next to the old one and moved into place, so a running call keeps the file it started with.
for file in museweb.py muse-routes.json; do
  echo "$file → $data/$file"
  in_container "umask 022 && cat > $data/.$file.new && mv $data/.$file.new $data/$file" <"$here/@assets/$file"
done

echo "bundle ($label) → $incoming"
tar -C "$here/dist" -czf - . |
  in_container "umask 077 && rm -rf $incoming && mkdir -p $incoming && tar -xzf - -C $incoming"

in_container "INSTALL_INCOMING=$incoming INSTALL_LABEL=$label INSTALL_FORCE=${force:-0} node $data/plugin-install.ts; code=\$?; rm -rf $incoming; exit \$code" </dev/null
