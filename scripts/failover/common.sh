# Shared by scripts/failover.sh and scripts/failover/rollout.sh (sourced, bash). Reads the systemd unit that
# scripts/deploy.sh installed, and runs failover/cli.mjs as the service's user so the files it writes stay theirs.
SERVICE_NAME=agents-chat
UNIT_FILE="/etc/systemd/system/$SERVICE_NAME.service"

unit_value() {
  [[ -r $UNIT_FILE ]] || return 0
  sed -n "s/^$1=//p" "$UNIT_FILE" | tail -n1 | sed 's/[[:space:]]*$//'
}

# The deployment root: <root>/current is the unit's working directory.
unit_root() {
  local wd
  wd=$(unit_value WorkingDirectory)
  [[ -n $wd ]] || return 0
  if [[ $(basename "$wd") == current ]]; then dirname "$wd"; else printf '%s\n' "$wd"; fi
}

service_user() {
  local u
  u=$(unit_value User)
  printf '%s\n' "${u:-root}"
}

# The Node.js the release runs with, else the one on PATH (under sudo, also nvm, fnm and volta installs).
find_node() {
  local root=$1 n dir home_dir
  if [[ -n $root && -r $root/current/node-path.txt ]]; then
    n=$(<"$root/current/node-path.txt")
    if [[ -x $n ]]; then printf '%s\n' "$n"; return 0; fi
  fi
  if n=$(command -v node 2>/dev/null); then printf '%s\n' "$n"; return 0; fi
  home_dir="${SUDO_USER:+$(getent passwd "$SUDO_USER" | cut -d: -f6)}"
  home_dir="${home_dir:-$HOME}"
  for dir in \
    "$(ls -d "$home_dir"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -n1)" \
    "$(ls -d "$home_dir"/.local/share/fnm/node-versions/*/installation/bin 2>/dev/null | sort -V | tail -n1)" \
    "$home_dir/.volta/bin"; do
    if [[ -n $dir && -x $dir/node ]]; then printf '%s\n' "$dir/node"; return 0; fi
  done
  echo "Node.js 24 was not found on PATH." >&2
  return 2
}

# Runs a command as the service's user when this runs as root, with that user's HOME (for its "az login").
as_service_user() {
  local user home_dir
  user=$(service_user)
  if (( EUID != 0 )) || [[ $user == root ]]; then
    "$@"
    return
  fi
  home_dir=$(getent passwd "$user" | cut -d: -f6)
  runuser -u "$user" -- env HOME="$home_dir" USER="$user" LOGNAME="$user" "$@"
}

# The service's user runs this checkout's failover/cli.mjs, so it must be able to read it.
check_readable() {
  as_service_user test -r "$1" && return 0
  echo "The service user ($(service_user)) can't read $1. Run this from a checkout that user can read." >&2
  return 1
}

# <root>/failover holds the agent's state and the restore backups; the service's user must own it.
ensure_failover_dir() {
  local root=$1 user
  (( EUID == 0 )) || return 0
  [[ -d $root/shared ]] || return 0
  user=$(service_user)
  mkdir -p "$root/failover"
  if [[ $user != root ]]; then chown -R "$user:$(id -gn "$user")" "$root/failover"; fi
}
