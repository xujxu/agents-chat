#!/bin/sh
# Starts a staged release with the Node.js binary it was built with.
# With FAILOVER_ROLE=auto or backup in .env.local (the same file the failover scripts read and change),
# service-supervisor.mjs runs the app and the failover agent or scheduled snapshots; otherwise server.js runs directly.
set -e
cd "$(dirname "$0")/.."
# A deployment always has .env.local (deploy checks it), so a missing or unreadable file is a passing problem, such
# as the file being replaced. Starting server.js then could serve on a standby, so wait, and then let systemd retry.
tries=0
until [ -r .env.local ]; do
  tries=$((tries + 1))
  if [ "$tries" -gt 10 ]; then
    echo "run-release.sh: cannot read $(pwd)/.env.local; not starting." >&2
    exit 1
  fi
  sleep 1
done
role=$(sed -n 's/^[[:space:]]*FAILOVER_ROLE[[:space:]]*=//p' .env.local | tail -n 1 | tr -d "[:space:]\"'" | tr '[:upper:]' '[:lower:]')
case "$role" in
  auto|backup) exec "$(cat node-path.txt)" scripts/service-supervisor.mjs ;;
esac
exec "$(cat node-path.txt)" server.js