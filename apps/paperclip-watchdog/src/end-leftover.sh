#!/bin/sh
# Ends what a stopped daemon left running in the Paperclip container, before the daemon starts again.
#
# systemd starts each daemon through `docker exec`, which does not carry a signal to the process it
# started: stopping the unit ends the `docker exec` client and leaves the process. A process that
# hangs also ignores a polite SIGTERM. Either way its port stays taken and every new start fails
# (tried 2026-12-07: a frozen muse-gadget survived the restart, and its unit failed every 5 s on
# "address already in use"). So this asks first, waits, and kills what is still there.
#
#   end-leftover <seconds to wait> <pattern>...
#
# A pattern matches the full command line as the host sees it (pkill -f), and starts with ^ so it
# matches neither this script nor the `docker exec` client. It always exits 0: a unit whose leftover
# could not be ended should still try to start.
wait=${1:-5}
[ $# -gt 0 ] && shift
[ $# -gt 0 ] || exit 0

alive() {
  for pattern in "$@"; do
    pgrep -f -- "$pattern" >/dev/null 2>&1 && return 0
  done
  return 1
}

for pattern in "$@"; do pkill -TERM -f -- "$pattern" >/dev/null 2>&1; done
tries=$((wait * 5))
while [ "$tries" -gt 0 ]; do
  alive "$@" || exit 0
  sleep 0.2
  tries=$((tries - 1))
done
for pattern in "$@"; do pkill -KILL -f -- "$pattern" >/dev/null 2>&1; done
# The kernel frees the port when the process is gone, which takes a moment after SIGKILL.
tries=10
while [ "$tries" -gt 0 ]; do
  alive "$@" || exit 0
  sleep 0.2
  tries=$((tries - 1))
done
exit 0
