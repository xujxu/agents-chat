#!/usr/bin/env bash
# failover.sh enable-auto / disable-auto on Linux: the root steps (update.sh, the systemd service) between the
# phases in failover/cli.mjs. See failover/rollout.mjs for the order and the checks, and docs/deploy-linux.md
# "Automatic failover". Same flow as failover/rollout.ps1 on Windows. Run it through scripts/failover.sh.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=common.sh
source "$here/common.sh"

command=${1:-}
shift || true
case "$command" in enable-auto|disable-auto) ;; *) echo "Usage: failover.sh enable-auto|disable-auto [--project-dir <dir>] [--force] [--skip-update]"; exit 2 ;; esac
project_dir="${AGENTS_CHAT_PROJECT_DIR:-}"
force=0
skip_update=0
while (($#)); do
  case "$1" in
    --force) force=1 ;;
    --skip-update) skip_update=1 ;;
    --project-dir) project_dir="${2:-}"; shift ;;
    --project-dir=*) project_dir="${1#--project-dir=}" ;;
    *) echo "Unknown option: $1"; exit 2 ;;
  esac
  shift
done

if (( EUID != 0 )); then echo "failover.sh $command must run as root (sudo)."; exit 2; fi
if [[ ! -f $UNIT_FILE ]]; then
  echo "$UNIT_FILE not found. Deploy this server first (docs/deploy-linux.md)."
  exit 2
fi
workdir=$(unit_value WorkingDirectory)
if [[ -z $workdir ]]; then echo "Can't find WorkingDirectory in $UNIT_FILE."; exit 2; fi
# The deployment root comes from the installed service unless given, so running this from a git checkout
# can't change the checkout's .env.local by mistake.
if [[ -z $project_dir ]]; then project_dir=$(unit_root); fi
project_dir=$(cd "$project_dir" 2>/dev/null && pwd) || { echo "Deployment root not found."; exit 2; }
node=$(find_node "$project_dir") || exit 2
cli="$here/cli.mjs"
check_readable "$cli" || exit 2
ensure_failover_dir "$project_dir"

REPLY_JSON=
# Runs one phase as the service's user. Shows its messages, and keeps its last line (JSON). Exits on failure.
run_phase() {
  local phase=$1 as=${2:-} out code
  local args=("$cli" "$command" --phase "$phase" --project-dir "$project_dir")
  [[ -n $as ]] && args+=(--as "$as")
  (( force )) && args+=(--force)
  (( skip_update )) && args+=(--skip-update)
  out=$(mktemp)
  as_service_user "$node" "${args[@]}" | while IFS= read -r line; do
    if [[ $line == '{'* ]]; then printf '%s\n' "$line" >"$out"; else printf '%s\n' "$line"; fi
  done
  code=${PIPESTATUS[0]}
  REPLY_JSON=$(<"$out")
  rm -f "$out"
  if (( code != 0 )); then exit "$code"; fi
}

reply() {
  "$node" -e 'const v = JSON.parse(process.argv[1] || "{}")[process.argv[2]]; process.stdout.write(v == null ? "" : String(v));' \
    "$REPLY_JSON" "$1"
}

# Runs after a failed update when the service must stay stopped.
on_fail=
update_server() {
  local if_failed=$1 code
  (( skip_update )) && return 0
  echo "Updating this server first (update.sh --project-dir $project_dir)..."
  "$here/../update.sh" --project-dir "$project_dir"
  code=$?
  if (( code != 0 )); then
    [[ -n $on_fail ]] && $on_fail
    echo "update.sh failed (exit code $code). $if_failed"
    exit 1
  fi
}

# The service must run service-supervisor.mjs for automatic failover (releases from before Linux support don't).
require_supervisor() {
  [[ -f $project_dir/current/scripts/service-supervisor.mjs ]] && return 0
  [[ -n ${1:-} ]] && $1
  echo "The release in $project_dir/current has no automatic failover for Linux. Run enable-auto without --skip-update."
  exit 2
}

supervisor_running() {
  local pid
  pid=$(systemctl show -p MainPID --value "$SERVICE_NAME" 2>/dev/null)
  [[ -n $pid && $pid != 0 && -r /proc/$pid/cmdline ]] || return 1
  tr '\0' ' ' <"/proc/$pid/cmdline" | grep -q 'service-supervisor\.mjs'
}

# Stops the service and keeps it disabled. Exits if it can't be disabled, before anything else changes:
# an enabled service would start the app at the next boot.
stop_service() {
  echo "Stopping and disabling $SERVICE_NAME..."
  if ! systemctl disable --now "$SERVICE_NAME"; then
    echo "Couldn't disable $SERVICE_NAME. Disable it by hand (sudo systemctl disable --now $SERVICE_NAME), then run this again."
    exit 1
  fi
  local state
  state=$(systemctl is-enabled "$SERVICE_NAME" 2>/dev/null)
  if [[ $state != disabled && $state != masked ]]; then
    echo "$SERVICE_NAME is still $state. Disable it by hand (sudo systemctl disable --now $SERVICE_NAME), then run this again."
    exit 1
  fi
  if systemctl is-active --quiet "$SERVICE_NAME"; then
    echo "$SERVICE_NAME is still running. Stop it by hand (sudo systemctl stop $SERVICE_NAME), then run this again."
    exit 1
  fi
}

start_service() {
  systemctl enable "$SERVICE_NAME" >/dev/null 2>&1 || { echo "Couldn't enable $SERVICE_NAME."; exit 1; }
  systemctl restart "$SERVICE_NAME" || { echo "Couldn't start $SERVICE_NAME. See: journalctl -u $SERVICE_NAME -n 100"; exit 1; }
}

run_phase check
plan_as=$(reply as)
plan_root=$(reply root)
if [[ -z $plan_as ]]; then echo "No answer from failover/cli.mjs."; exit 1; fi
if [[ $workdir != "$plan_root"/* ]]; then
  echo "$SERVICE_NAME runs from $workdir, which is not in $plan_root. Pass the deployment root with --project-dir."
  exit 2
fi
[[ $plan_as == none ]] && exit 0
holder=$(reply holder)

if [[ $command == enable-auto && $plan_as == primary ]]; then
  update_server 'Nothing else was changed.'
  require_supervisor
  run_phase apply primary
  # The service reads FAILOVER_ROLE when it starts: restart it once so it runs the failover agent.
  if ! supervisor_running; then
    echo "Restarting $SERVICE_NAME so it runs the failover agent..."
    systemctl restart "$SERVICE_NAME" || { echo "Couldn't restart $SERVICE_NAME. See: journalctl -u $SERVICE_NAME -n 100"; exit 1; }
  fi
  run_phase wait primary
  echo 'Done: automatic failover is on, and this server is the primary.'
  echo 'Next: run "failover.sh enable-auto" (or "failover.ps1 enable-auto" on Windows) on the standby.'
  exit 0
fi

if [[ $command == enable-auto ]]; then
  (( skip_update )) && require_supervisor
  # The role first: with any other role the service would start the app, and two servers would serve.
  run_phase apply standby
  # A failed update rolls back. Deploy leaves the service stopped when the old release ignores auto (it would serve);
  # stopping it here as well covers a rollback onto a release that does support it.
  on_fail=stop_service
  update_server "$SERVICE_NAME is stopped and disabled here. Fix the problem (see the output above and journalctl -u $SERVICE_NAME), then run enable-auto again."
  require_supervisor stop_service
  # Restarted even when running: the service reads FAILOVER_ROLE when it starts.
  start_service
  run_phase wait standby
  echo "Done: automatic failover is on, and this server is the standby for $holder."
  echo "To test it, run \"failover.sh handover\" on $holder (\"failover.ps1 handover\" if it runs Windows)."
  exit 0
fi

if [[ $plan_as == standby ]]; then
  # Stopped first: with FAILOVER_ROLE=off a running service would serve.
  stop_service
  run_phase apply standby
  echo "Done: automatic failover is off here, and $SERVICE_NAME stays disabled."
  [[ -n $holder ]] && echo "Next: run \"failover.sh disable-auto\" on $holder (\"failover.ps1 disable-auto\" if it runs Windows)."
  exit 0
fi

run_phase apply primary
run_phase wait primary
echo 'Done: automatic failover is off. This server keeps serving and uploads snapshots (FAILOVER_ROLE=backup).'
exit 0
