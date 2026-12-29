#!/bin/sh
# Starts a staged release with the Node.js binary it was built with.
# With FAILOVER_ROLE=auto or backup in .env.local (the same file the failover scripts read and change),
# service-supervisor.mjs runs the app and the failover agent or scheduled snapshots; otherwise server.js runs directly.
set -e
cd "$(dirname "$0")/.."
# A missing .env.local may be an edit in progress (the failover scripts replace it atomically, editors may not).
tries=0
while [ ! -e .env.local ] && [ "$tries" -lt 10 ]; do
  tries=$((tries + 1))
  sleep 1
done
if [ -r .env.local ]; then
  role=$(sed -n 's/^[[:space:]]*FAILOVER_ROLE[[:space:]]*=//p' .env.local | tail -n 1 | tr -d "[:space:]\"'" | tr '[:upper:]' '[:lower:]')
else
  # Still missing, or not readable by the service user: use the role systemd read (as root) from the same
  # EnvironmentFile lines when it started this service. Without one, server.js runs, as before.
  role=$(printf '%s' "${FAILOVER_ROLE:-}" | tr -d "[:space:]\"'" | tr '[:upper:]' '[:lower:]')
fi
case "$role" in
  auto|backup) exec "$(cat node-path.txt)" scripts/service-supervisor.mjs ;;
esac
exec "$(cat node-path.txt)" server.js