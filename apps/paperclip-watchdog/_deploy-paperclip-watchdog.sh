#!/usr/bin/env bash
# Installs the Paperclip watchdog (src/watchdog.py) on the Paperclip host and runs it every minute:
# /opt/paperclip-watchdog/watchdog.py with the systemd units paperclip-watchdog.service and .timer.
# Beside it go the provider switch (paperclip-failover.mjs, run with Bun; paperclip-provider-failover
# .service and .timer) and the daily offsite backup (src/backup.py, paperclip-backup.service and
# .timer), which sends its files to the outside monitor.
# With --start it also creates the watchdog's Paperclip API key when the host has none: a board key
# of the instance admin, named "paperclip-host-watchdog", kept in /etc/paperclip-watchdog/token
# (mode 600) and never printed. And it writes /etc/paperclip-watchdog/env (`vpx _env-file
# paperclip-watchdog-host`, values from Infisical): where the outside monitor is, and its token. That
# needs Infisical access in the root .env. The outside monitor itself is this app's Worker, which CI
# deploys (`vpr -w deploy:paperclip-watchdog`). And it sets up the host itself, which is Hostinger's
# bare image otherwise (README, "The host"): the daemons' restart rules, the clock, the swap file and
# Debian's security updates.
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
# Written so that an empty list is no error under `set -u` in the bash that macOS ships (3.2).
vps() { ssh ${ssh_opts[@]+"${ssh_opts[@]}"} "$PAPERCLIP_SSH" "$@"; }

echo "code → $app"
for file in watchdog.py backup.py; do
  vps "umask 022 && mkdir -p $app && cat > $app/$file.new && python3 -m py_compile $app/$file.new && mv $app/$file.new $app/$file && rm -rf $app/__pycache__" <"$here/src/$file"
done
# The daemons' units run this before each start (the drop-ins below).
vps "umask 022 && cat > $app/end-leftover.new && sh -n $app/end-leftover.new && chmod 755 $app/end-leftover.new && mv $app/end-leftover.new $app/end-leftover" <"$here/src/end-leftover.sh"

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

  # Each daemon is a process in the container that systemd starts through `docker exec`. Its own
  # deploy script writes its unit. These drop-ins add what every one of them needs: start again
  # whatever the exit, and first end what the last start left in the container, killing it when it
  # does not go (src/end-leftover.sh). A line that starts with `stop:` runs when the unit stops
  # instead. A drop-in takes effect at the daemon's next start or stop: nothing is restarted here.
  echo "daemons → /etc/systemd/system/<unit>.service.d/10-robust.conf"
  robust() {
    local unit=$1
    shift
    {
      printf '# Written by _deploy-paperclip-watchdog.sh.\n[Service]\nRestart=always\nRestartSec=5\n'
      for line in "$@"; do
        case $line in
          stop:*) printf 'ExecStop=-%s\n' "${line#stop:}" ;;
          *) printf 'ExecStartPre=-%s\n' "$line" ;;
        esac
      done
    } | vps "[ ! -f /etc/systemd/system/$unit.service ] || { mkdir -p /etc/systemd/system/$unit.service.d && cat > /etc/systemd/system/$unit.service.d/10-robust.conf; }"
  }
  robust beeperd \
    "/usr/bin/timeout 80 /usr/bin/docker exec -u node -e BEEPERD_HOME=/paperclip/beeperd $c /paperclip/beeperd/bin/beeperd stop" \
    "$app/end-leftover 5 '^/paperclip/beeperd/bin/beeperd daemon'"
  # Longer than the 20 s its launcher gives the link to finish a token refresh: cut off, the
  # refresh loses the pairing with the Muse. Its unit has no stop command of its own, so stopping
  # it left the process to the next start; with this one a stop asks the process and waits for it,
  # which is also what a shutdown of the host does before Docker goes.
  muse="'^/paperclip/muse-gadget/.venv/bin/python3 /paperclip/muse-gadget/serve-cloud.py'"
  robust muse-gadget "$app/end-leftover 25 $muse" "stop:$app/end-leftover 25 $muse"
  # The link first, so it can stop its own Tailscale, then the Tailscale it may have left. A link
  # that the agent's Orca tools started themselves runs under node's full path, so that matches too:
  # left alive, it holds the lock and this unit's own link exits at once, over and over.
  robust orca-device \
    "$app/end-leftover 5 '^[^ ]*node /paperclip/orca-device/app/orca-device.mjs link'" \
    "$app/end-leftover 3 '^/paperclip/orca-device/tailscale/bin/tailscaled '"
  robust cronometer \
    "$app/end-leftover 5 '^/paperclip/cronometer/.venv/bin/python /paperclip/cronometer/src/serve.py'"
  robust kvm-pilot \
    "$app/end-leftover 5 '^/paperclip/kvm-pilot/.venv/bin/python /paperclip/kvm-pilot/src/serve.py'"
  robust paperclip-tunnel \
    "$app/end-leftover 5 '^/paperclip/.local/bin/cloudflared tunnel .*paperclip-host'"
  vps "systemctl daemon-reload"

  # The image has no clock service, and a microVM's clock jumps when the VM is paused or moved: Slack
  # and Cloudflare refuse requests signed with a time that is off. chrony follows the hypervisor's
  # clock beside the NTP pool. And the container has reached its memory limit before: a swap file
  # gives it room, used only under real pressure. fstab is ignored on this microVM, so a unit turns
  # the swap on.
  echo "clock and swap"
  vps "bash -s" <<'HOST'
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
if ! dpkg -s chrony >/dev/null 2>&1; then
  apt-get -qq update
  apt-get -qq install -y --no-install-recommends chrony >/dev/null
fi
mkdir -p /etc/chrony/conf.d
cat > /etc/chrony/conf.d/paperclip.conf <<'CONF'
# KVM host clock as a local reference beside the NTP pool; step whenever the
# clock is more than 1 s off (a paused or migrated VM can jump at any time).
refclock PHC /dev/ptp_kvm poll 2 dpoll -2 offset 0 stratum 2
makestep 1 -1
CONF
systemctl enable -q --now chrony
systemctl is-active -q chrony && chronyc reload sources >/dev/null 2>&1 || true

swap=/var/lib/docker/swapfile
if [ ! -f "$swap" ]; then
  fallocate -l 4G "$swap"
  chmod 600 "$swap"
  mkswap -q "$swap"
fi
cat > /etc/systemd/system/paperclip-swap.service <<UNIT
[Unit]
Description=Swap file for the Paperclip host (the container has hit its memory ceiling; fstab is ignored on this microVM)
After=local-fs.target
ConditionPathExists=$swap

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/sbin/swapon $swap
ExecStop=/sbin/swapoff $swap

[Install]
WantedBy=multi-user.target
UNIT
printf '# Swap only under real memory pressure.\nvm.swappiness = 10\n' > /etc/sysctl.d/90-paperclip-swap.conf
sysctl -q -p /etc/sysctl.d/90-paperclip-swap.conf
systemctl daemon-reload
systemctl enable -q paperclip-swap.service
swapon --show=NAME --noheadings | grep -qx "$swap" || systemctl start paperclip-swap.service
HOST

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

# The provider switch (packages/ai/leonsilicon/services/paperclip-failover; README, "Backup model
# provider"): one file built here and run with Bun, which this installs on the host when it is
# missing (`bun_version`, system-wide in /usr/local/bin). Its service every time, its timer with --start.
bun_version=1.4.5
echo "bun $bun_version"
vps "set -e; if [ \"\$(/usr/local/bin/bun --version 2>/dev/null)\" != $bun_version ]; then
  command -v unzip >/dev/null || { apt-get -qq update && DEBIAN_FRONTEND=noninteractive apt-get -qq install -y unzip >/dev/null; }
  curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash -s bun-v$bun_version >/dev/null
fi
/usr/local/bin/bun --version"
echo "provider switch → $app/paperclip-failover.mjs"
(cd "$root" && vp build --config apps/paperclip-watchdog/failover.vite.config.ts)
vps "umask 022 && cat > $app/paperclip-failover.mjs.new && mv $app/paperclip-failover.mjs.new $app/paperclip-failover.mjs && rm -f $app/provider_failover.py" <"$root/dist/paperclip-failover/paperclip-failover.mjs"
vps "cat > /etc/systemd/system/paperclip-provider-failover.service" <<UNIT
[Unit]
Description=Paperclip provider switch: one check of the ChatGPT allowance, moving the agent to Claude on Leon's Claude subscription and back
After=docker.service

[Service]
Type=oneshot
ExecStart=/usr/local/bin/bun $app/paperclip-failover.mjs
TimeoutStartSec=180
# It prints only when it moves the agent or reports something. The start and finish of each run are not kept.
SyslogLevel=notice
LogLevelMax=notice
UNIT
vps "systemctl daemon-reload"
if [ -n "$start" ]; then
  vps "cat > /etc/systemd/system/paperclip-provider-failover.timer" <<'UNIT'
[Unit]
Description=Paperclip provider switch, every two minutes

[Timer]
OnCalendar=*:0/2:45
AccuracySec=1s

[Install]
WantedBy=timers.target
UNIT
  vps "systemctl daemon-reload && systemctl enable -q --now paperclip-provider-failover.timer"
fi
vps "/usr/local/bin/bun $app/paperclip-failover.mjs --status >/dev/null && systemctl is-active paperclip-provider-failover.timer"

echo "check"
vps "python3 $app/watchdog.py --status && systemctl is-active paperclip-watchdog.timer paperclip-backup.timer"
