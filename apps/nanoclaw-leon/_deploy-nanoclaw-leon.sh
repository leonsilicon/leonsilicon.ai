#!/usr/bin/env bash
# Deploys the leon host module and plugin to NanoClaw on the exe.dev VM: builds dist/leon-host.js,
# copies it to ~/nanoclaw/leon/, copies the plugin's public files into ~/nanoclaw/templates/leon
# (beside the private persona, skills and tasks only the VM holds), copies the Muse app client into
# the module's data directory and its Python environment beside it, installs the daily log rotation,
# restamps the agent group from the plugin and restarts NanoClaw.
# When the module does not answer its status route after the restart, the previous bundle is put
# back and NanoClaw restarted again.
#
#   apps/nanoclaw-leon/_deploy-nanoclaw-leon.sh [--no-build] [--no-restamp] [--rollback]
#
# --no-build    copy dist/ as it is
# --no-restamp  leave the agent group's plugin as it is (a change to the host module only)
# --rollback    put back the bundle that ran before the last deploy and restart
# NANOCLAW_SSH (default nanoclaw.exe.xyz) and NANOCLAW_SSH_OPTS choose the VM.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
vm=${NANOCLAW_SSH:-nanoclaw.exe.xyz}
read -r -a ssh_opts <<<"${NANOCLAW_SSH_OPTS:-}"
build=1
restamp=1
rollback=""
while [ $# -gt 0 ]; do
  case "$1" in
    --no-build) build="" ;;
    --no-restamp) restamp="" ;;
    --rollback) rollback=1 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

remote() { ssh ${ssh_opts[@]+"${ssh_opts[@]}"} "$vm" "$@"; }

# The NanoClaw service, its status route and the agent group, as the VM has them.
remote_env='
set -euo pipefail
export PATH=$HOME/.local/bin:$PATH
cd ~/nanoclaw
unit=$(systemctl --user list-unit-files "nanoclaw*" --no-legend | awk "{print \$1}" | head -1)
port=$(grep -E "^WEBHOOK_PORT=" .env | cut -d= -f2 || true)
status_url="http://127.0.0.1:${port:-3000}/webhook/leon-status"
group=$(grep -E "^LEON_AGENT_GROUP=" ~/leon/data/env 2>/dev/null | cut -d= -f2 || true)
group=${group:-leon}
healthy() {
  for _ in $(seq 1 30); do
    if curl -fsS --max-time 5 "$status_url" >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  return 1
}
'

if [ -n "$rollback" ]; then
  remote "$remote_env"'
    test -f leon/leon-host.prev.js || { echo "no previous bundle" >&2; exit 1; }
    mv leon/leon-host.prev.js leon/leon-host.js
    systemctl --user restart "$unit"
    healthy && echo "rolled back; leon answers" || { echo "rolled back; leon does not answer" >&2; exit 1; }
  '
  exit 0
fi

if [ -n "$build" ]; then
  (cd "$root" && vp -C apps/nanoclaw-leon pack)
fi

remote 'mkdir -p ~/nanoclaw/leon ~/nanoclaw/templates/leon ~/leon/data'
scp ${ssh_opts[@]+"${ssh_opts[@]}"} -q "$here/dist/leon-host.js" "$vm:nanoclaw/leon/leon-host.next.js"
scp ${ssh_opts[@]+"${ssh_opts[@]}"} -q "$here/plugin/leon/plugin.json" "$here/plugin/leon/mcp.json" \
  "$here/plugin/leon/server.ts" "$vm:nanoclaw/templates/leon/"
scp ${ssh_opts[@]+"${ssh_opts[@]}"} -q "$here/@assets/museweb.py" "$here/@assets/muse-routes.json" \
  "$here/@assets/leon-logrotate.conf" "$vm:leon/data/"
remote 'mkdir -p ~/leon/museweb'
scp ${ssh_opts[@]+"${ssh_opts[@]}"} -q "$here/@assets/museweb-requirements.txt" "$vm:leon/museweb/requirements.txt"
# The Muse app client's own Python environment, exactly as pinned, and proof that it has all it
# imports. One that fails is said, and does not hold back the rest of the module.
remote 'cd ~/leon/museweb && export PATH=$HOME/.local/bin:/usr/local/bin:$PATH &&
  { [ -x .venv/bin/python3 ] || uv venv --quiet --python 3.13 .venv; } &&
  uv pip sync --quiet --require-hashes --python .venv/bin/python3 requirements.txt &&
  .venv/bin/python3 -c "import cryptography, httpx, websockets.sync.client"' ||
  echo "the Muse app client's Python environment is not right: its tools and schedules will not work" >&2
remote 'mkdir -p ~/.config/systemd/user'
scp ${ssh_opts[@]+"${ssh_opts[@]}"} -q "$here/@assets/leon-logrotate.service" \
  "$here/@assets/leon-logrotate.timer" "$vm:.config/systemd/user/"
# logrotate takes no file others could write.
remote 'chmod 644 ~/leon/data/leon-logrotate.conf && systemctl --user daemon-reload &&
  systemctl --user enable --now --quiet leon-logrotate.timer'

remote "$remote_env"'
  if [ -f leon/leon-host.js ]; then cp leon/leon-host.js leon/leon-host.prev.js; fi
  mv leon/leon-host.next.js leon/leon-host.js
  if [ '"${restamp:-0}"' = 1 ]; then
    if ncl groups list 2>/dev/null | grep -qw -- "$group"; then
      ncl groups create --template leon --yes
    else
      echo "no agent group $group yet: stamp it with: ncl groups create --template leon" >&2
    fi
  fi
  systemctl --user restart "$unit"
  if healthy; then
    echo "deployed; leon answers at $status_url"
  else
    echo "leon does not answer after the restart; putting back the previous bundle" >&2
    if [ -f leon/leon-host.prev.js ]; then
      mv leon/leon-host.prev.js leon/leon-host.js
      systemctl --user restart "$unit"
      healthy && echo "previous bundle back; leon answers" >&2
    fi
    exit 1
  fi
'
