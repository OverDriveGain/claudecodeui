#!/usr/bin/env bash
# Example RC_LOCAL_COMMAND_HOOK for agents running under dtach.
#
# The server runs this to deliver a slash command (today only "/clear") to a
# live agent by typing it into the agent's own terminal — the relay can't run
# slash commands for remote clients. Contract:
#
#   local-command-dtach.sh <agent-name> <agent-cwd> <command>
#   env: RC_SESSION_ID = the relay session id (cse_...)
#   exit 0 = delivered; non-zero = failed, last stderr line is shown to the user.
#
# The server only calls this when the agent is connected and idle, and then
# waits for the relay to confirm the new conversation itself.
#
# Socket lookup: DTACH_SOCKET_TEMPLATE with "{name}" replaced by the agent name
# (default: $XDG_RUNTIME_DIR/{name}.sock). Example:
#   DTACH_SOCKET_TEMPLATE='/run/user/1000/agents-{name}.sock'
set -euo pipefail

name="${1:-}"
cwd="${2:-}"
command="${3:-}"

if [[ -z "$name" || -z "$command" ]]; then
  echo "usage: $0 <agent-name> <agent-cwd> <command>" >&2
  exit 64
fi
# Agent names become a path component; refuse anything that could escape it.
if [[ ! "$name" =~ ^[A-Za-z0-9._:@-]+$ ]]; then
  echo "refusing agent name with unsafe characters: $name" >&2
  exit 64
fi
# Only single-line slash commands are typed — never free text.
if [[ ! "$command" =~ ^/[A-Za-z][A-Za-z0-9_:-]*$ ]]; then
  echo "refusing to type a non-slash command" >&2
  exit 64
fi

runtime_dir="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
template="${DTACH_SOCKET_TEMPLATE:-$runtime_dir/{name\}.sock}"
socket="${template//\{name\}/$name}"

if [[ ! -S "$socket" ]]; then
  echo "no dtach socket for $name at $socket" >&2
  exit 2
fi
if ! command -v dtach >/dev/null 2>&1; then
  echo "dtach is not installed on this host" >&2
  exit 3
fi

# Carriage return = Enter in the agent's TUI.
printf '%s\r' "$command" | dtach -p "$socket"
echo "typed $command into $name (${cwd:-unknown cwd}, session ${RC_SESSION_ID:-?})"
