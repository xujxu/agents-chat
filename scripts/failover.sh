#!/usr/bin/env bash
# Warm-standby snapshots and automatic failover on Linux. See docs/deploy-linux.md "Warm standby and
# automatic failover". Run it with sudo from a checkout of this repo; examples:
#   sudo ./scripts/failover.sh list
#   sudo ./scripts/failover.sh snapshot
#   sudo ./scripts/failover.sh restore --dry-run
#   sudo ./scripts/failover.sh restore                 # stop the service first
# Automatic failover (FAILOVER_ROLE=auto):
#   sudo ./scripts/failover.sh status
#   sudo ./scripts/failover.sh handover                # on the primary: move service to the standby
#   sudo ./scripts/failover.sh takeover                # on the standby, when the primary is down
#   sudo ./scripts/failover.sh enable-auto             # turn it on: the primary first, then the standby
#   sudo ./scripts/failover.sh disable-auto            # turn it off: the standby first, then the primary
# The deployment root is --project-dir, else $AGENTS_CHAT_PROJECT_DIR, else the one the agents-chat service runs.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

case "${1:-}" in
  enable-auto|disable-auto) exec "$here/failover/rollout.sh" "$@" ;;
esac

# shellcheck source=failover/common.sh
source "$here/failover/common.sh"

root=
for ((i = 1; i <= $#; i++)); do
  case "${!i}" in
    --project-dir) j=$((i + 1)); root="${!j:-}" ;;
    --project-dir=*) root="${!i#--project-dir=}" ;;
  esac
done
extra=()
if [[ -z $root ]]; then
  root="${AGENTS_CHAT_PROJECT_DIR:-$(unit_root)}"
  if [[ -n $root && -n ${1:-} && $1 != -* ]]; then extra=(--project-dir "$root"); fi
fi

node=$(find_node "$root") || exit 2
# Prefer the deployed release's cli.mjs: its node_modules (better-sqlite3, for snapshot and restore) match the
# release's Node.js, which find_node returns. A checkout may have no node_modules, or ones built for another Node.js.
cli="$here/failover/cli.mjs"
if [[ -n $root && -f $root/current/scripts/failover/cli.mjs ]]; then cli="$root/current/scripts/failover/cli.mjs"; fi
check_readable "$cli" || exit 2
if [[ -n $root ]]; then ensure_failover_dir "$root"; fi
as_service_user "$node" "$cli" "$@" "${extra[@]}"
