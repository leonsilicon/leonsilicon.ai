#!/usr/bin/env bash
# Deploys kvm-pilot's MCP server (src/serve.py) to the Paperclip host: copies it into the Paperclip
# container's /paperclip/kvm-pilot, syncs its venv to uv.lock and restarts it. With --start it also
# writes its settings (`vpx _env-file kvm-pilot-host`, values from Infisical) and its systemd unit. The
# kvm-pilot Worker reaches it through tunnel "paperclip-host", whose unit apps/cronometer's deploy
# script installs.
#
#   PAPERCLIP_SSH=root@<host> PAPERCLIP_CONTAINER=<container> apps/kvm-pilot/_deploy-kvm-pilot-host.sh [--start]
#
# PAPERCLIP_SSH_OPTS adds ssh options (e.g. "-J mini" on a network that blocks SSH).
set -euo pipefail

: "${PAPERCLIP_SSH:?Set PAPERCLIP_SSH to user@host of the Paperclip VPS}"
: "${PAPERCLIP_CONTAINER:?Set PAPERCLIP_CONTAINER to the Paperclip container on it}"
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
read -r -a ssh_opts <<<"${PAPERCLIP_SSH_OPTS:-}"
start=""
while [ $# -gt 0 ]; do
  case "$1" in
    --start) start=1 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

c=$PAPERCLIP_CONTAINER
app=/paperclip/kvm-pilot
uv=${PAPERCLIP_UV:-/paperclip/.local/bin/uv}
# An empty list is an unbound variable to the bash a Mac ships (3.2) under `set -u`.
vps() { ssh ${ssh_opts[@]+"${ssh_opts[@]}"} "$PAPERCLIP_SSH" "$@"; }
# Runs a shell command in the container as node (Paperclip's user). Reads stdin.
in_container() { vps "docker exec -i -u node $c sh -c $(printf '%q' "$1")"; }

echo "code → $app"
tar -C "$here" -czf - pyproject.toml uv.lock src/serve.py |
  in_container "umask 077 && mkdir -p $app && tar -xzf - -C $app"

echo "venv ← uv.lock"
in_container "cd $app && UV_CACHE_DIR=/paperclip/.cache/uv UV_PROJECT_ENVIRONMENT=$app/.venv $uv sync --frozen --no-install-project --python /usr/bin/python3 -q"

if [ -n "$start" ]; then
  echo "settings → $app/env"
  node "$root/packages/ai/leonsilicon/configs/env-file/_env-file.ts" kvm-pilot-host |
    in_container "umask 077 && cat > $app/env"

  # A `docker exec` process outlives its client, so the unit stops its process by PID, and only when
  # that PID is still the same program. (systemd reads `$$` as a literal `$`.)
  stop() { echo "/usr/bin/docker exec $c sh -c 'p=\$\$(cat $1 2>/dev/null) && grep -q $2 /proc/\$\$p/cmdline 2>/dev/null && kill \$\$p; true'"; }
  vps "cat > /etc/systemd/system/kvm-pilot.service" <<EOF
[Unit]
Description=kvm-pilot MCP server for kvm-pilot.leonsilicon.ai (container 127.0.0.1:7902, src/serve.py)
After=docker.service network-online.target orca-device.service
Requires=docker.service

[Service]
Type=simple
ExecStartPre=-$(stop $app/serve.pid serve.py)
ExecStart=/usr/bin/docker exec -u node -w $app $c $app/.venv/bin/python $app/src/serve.py
ExecStop=$(stop $app/serve.pid serve.py)
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
  vps "systemctl daemon-reload && systemctl enable -q kvm-pilot.service"
fi

echo "restart"
vps "systemctl restart kvm-pilot.service && sleep 3 && systemctl is-active kvm-pilot.service paperclip-tunnel.service"
in_container "for i in 1 2 3 4 5 6 7 8 9 10; do python3 -c 'import urllib.request; print(urllib.request.urlopen(\"http://127.0.0.1:7902/healthz\", timeout=3).read().decode())' 2>/dev/null && exit 0; sleep 1; done; echo 'serve.py did not answer' >&2; exit 1"
