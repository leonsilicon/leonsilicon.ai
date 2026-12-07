#!/usr/bin/env bash
# Installs the Paperclip watchdog (src/watchdog.py) on the Paperclip host and runs it every minute:
# /opt/paperclip-watchdog/watchdog.py with the systemd units paperclip-watchdog.service and .timer.
# Beside it goes the daily offsite backup (src/backup.py, paperclip-backup.service and .timer), which
# sends its files to the outside monitor.
# With --start it also creates the watchdog's Paperclip API key when the host has none: a board key
# of the instance admin, named "paperclip-host-watchdog", kept in /etc/paperclip-watchdog/token
# (mode 600) and never printed. And it writes /etc/paperclip-watchdog/env (`vpx _env-file
# paperclip-watchdog-host`, values from Infisical): where the outside monitor is, and its token. That
# needs Infisical access in the root .env. The outside monitor itself is this app's Worker, which CI
# deploys (`vpr -w deploy:paperclip-watchdog`). And it turns on Debian's security updates, which the
# host's image leaves out (README, "Security updates").
#
#   PAPERCLIP_SSH=root@<host> PAPERCLIP_CONTAINER=<container> apps/paperclip-watchdog/_deploy-paperclip-watchdog.sh [--start]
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
app=/opt/paperclip-watchdog
etc=/etc/paperclip-watchdog
vps() { ssh "${ssh_opts[@]}" "$PAPERCLIP_SSH" "$@"; }

echo "code → $app"
for file in watchdog.py backup.py; do
  vps "umask 022 && mkdir -p $app && cat > $app/$file.new && python3 -m py_compile $app/$file.new && mv $app/$file.new $app/$file && rm -rf $app/__pycache__" <"$here/src/$file"
done

if [ -n "$start" ]; then
  echo "settings → $etc"
  vps "umask 077 && mkdir -p $etc /var/lib/paperclip-watchdog && [ -f $etc/config.json ] || printf '{\n  \"container\": \"%s\"\n}\n' $c > $etc/config.json"

  # The key is made in the container, where Paperclip's database is, and goes straight into the
  # host's file.
  if ! vps "[ -s $etc/token ]"; then
    echo "API key → $etc/token"
    vps "docker exec -i -u node $c node --input-type=module - > $etc/token.new && [ -s $etc/token.new ] && mv $etc/token.new $etc/token && chmod 600 $etc/token" <<'MINT'
import { readFileSync } from 'node:fs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
const postgres = createRequire('/app/packages/db/')('postgres');
const port = Number(readFileSync('/paperclip/instances/default/db/postmaster.pid', 'utf8').split('\n')[3]);
const sql = postgres({ host: '127.0.0.1', port, user: 'paperclip', password: 'paperclip', database: 'paperclip', max: 1, onnotice() {} });
const [admin] = await sql`select user_id from instance_user_roles where role = 'instance_admin' limit 1`;
if (!admin) throw new Error('Paperclip has no instance admin');
await sql`update board_api_keys set revoked_at = now() where name = 'paperclip-host-watchdog' and revoked_at is null`;
const token = 'pcp_board_' + randomBytes(32).toString('hex');
await sql`insert into board_api_keys (id, user_id, name, key_hash, expires_at, created_at)
  values (${randomUUID()}, ${admin.user_id}, 'paperclip-host-watchdog', ${createHash('sha256').update(token).digest('hex')}, null, now())`;
await sql.end();
process.stdout.write(token);
MINT
  fi

  # Piped over SSH, so the token is never written to disk here. An empty result leaves the old file.
  echo "outside monitor → $etc/env"
  node "$root/packages/ai/leonsilicon/configs/env-file/_env-file.ts" paperclip-watchdog-host |
    vps "umask 077 && cat > $etc/env.new && [ -s $etc/env.new ] && mv $etc/env.new $etc/env"

  vps "cat > /etc/systemd/system/paperclip-watchdog.service" <<UNIT
[Unit]
Description=Paperclip watchdog: one check of the container, the Leon plugin and the host daemons
After=docker.service

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 $app/watchdog.py
TimeoutStartSec=300
# It prints only when it repairs or reports something. The start and finish of each run are not kept.
SyslogLevel=notice
LogLevelMax=notice
UNIT
  vps "cat > /etc/systemd/system/paperclip-watchdog.timer" <<'UNIT'
[Unit]
Description=Paperclip watchdog, every minute

[Timer]
OnCalendar=*:*:30
AccuracySec=1s

[Install]
WantedBy=timers.target
UNIT
  # Low priority: the host has one CPU, and the agent's work comes first.
  vps "cat > /etc/systemd/system/paperclip-backup.service" <<UNIT
[Unit]
Description=Paperclip offsite backup: the database dump, the volume and the host's files, to the outside monitor
After=docker.service network-online.target

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 $app/backup.py
TimeoutStartSec=3600
Nice=15
IOSchedulingClass=idle
UNIT
  # Twelve minutes after Paperclip writes its hourly dump. Persistent: a run missed while the host
  # was down happens when it is back.
  vps "cat > /etc/systemd/system/paperclip-backup.timer" <<'UNIT'
[Unit]
Description=Paperclip offsite backup, every day

[Timer]
OnCalendar=*-*-* 09:20:00 UTC
Persistent=true

[Install]
WantedBy=timers.target
UNIT
  vps "systemctl daemon-reload && systemctl enable -q --now paperclip-watchdog.timer paperclip-backup.timer"

  # The image has Debian's main archive only, so the host got no security fix until 2026-12-07.
  # Docker's packages are left to a person: updating them restarts the Paperclip container.
  # needrestart only lists the services that still run an old library, and restarts none.
  echo "security updates"
  vps "bash -s" <<'APT'
set -euo pipefail
. /etc/os-release
printf 'deb http://security.debian.org/debian-security %s-security main\n' "$VERSION_CODENAME" \
  > /etc/apt/sources.list.d/debian-security.list
cat > /etc/apt/apt.conf.d/52paperclip-security-updates <<'CONF'
// Written by _deploy-paperclip-watchdog.sh: Debian's security updates and nothing else, daily.
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
#clear Unattended-Upgrade::Origins-Pattern;
Unattended-Upgrade::Origins-Pattern {
  "origin=Debian,codename=${distro_codename}-security,label=Debian-Security";
};
// Updating these restarts the Paperclip container: `apt-get install` them when the agent is idle.
Unattended-Upgrade::Package-Blacklist {
  "docker\.io$";
  "containerd$";
  "runc$";
};
Unattended-Upgrade::Automatic-Reboot "false";
CONF
mkdir -p /etc/needrestart/conf.d
printf "# Written by _deploy-paperclip-watchdog.sh: list what runs an old library, restart nothing.\n\$nrconf{restart} = 'l';\n" \
  > /etc/needrestart/conf.d/paperclip.conf
export DEBIAN_FRONTEND=noninteractive
if ! dpkg -s unattended-upgrades >/dev/null 2>&1; then
  apt-get -qq update
  apt-get -qq install -y --no-install-recommends unattended-upgrades >/dev/null
fi
systemctl enable -q --now apt-daily.timer apt-daily-upgrade.timer
APT
fi

echo "check"
vps "python3 $app/watchdog.py --status && systemctl is-active paperclip-watchdog.timer paperclip-backup.timer"
