#!/usr/bin/env bash
# Reference RC_LOCAL_COMMAND_HOOK for agents running under dtach.
#
# The relay can't make a live agent's CLI treat a message as the human
# speaking: messages the server posts arrive as peer messages (wrapped as
# "Another Claude session sent a message…", slash commands not run). So the
# server types into the agent's own terminal through this hook. Contract:
#
#   local-command-dtach.sh <agent-name> <agent-cwd> <command>   # /clear|/new|/reset
#   local-command-dtach.sh <agent-name> <agent-cwd> --send      # prompt on stdin
#   env: RC_SESSION_ID = the relay session id (cse_...)
#
#   exit 0 delivered
#        2 input rejected (bad name, command not allowed, empty/oversized prompt)
#        3 no live terminal for this agent on this host -> server relays instead
#        4 delivery failed (stale socket, dtach error/timeout) -> server reports it
#   On non-zero exit, the last stderr line is shown to the user.
#
# --send: the server has already stripped control/invisible characters and
# defused a leading "/" or "!"; the hook strips control bytes again anyway so a
# stray ESC can never end the bracketed paste early. Delivery (one dtach -p):
#   1. clear whatever is half-typed in the composer: (Ctrl-U, Backspace) x8,
#      paced — a burst of control bytes is read as pasted text while the agent
#      is busy, which blocks the submit;
#   2. the prompt as one bracketed paste (ESC[200~ ... ESC[201~): newlines stay
#      inside the message, nothing submits early, no key bindings fire;
#   3. a pause scaled to the size, then CR (Enter). While the agent is working
#      the CLI queues it and runs it next, exactly like typing at the keyboard.
#
# Socket lookup: DTACH_SOCKET_TEMPLATE with "{name}" replaced by the agent name
# (default: $XDG_RUNTIME_DIR/{name}.sock). Example:
#   DTACH_SOCKET_TEMPLATE='/run/user/1000/agents-{name}.sock'
#
# Tenant agents (same host, another linux user): env RC_AGENT_LINUX_USER is the
# linux user the REQUESTING account maps to (set by the server; unset for owners).
# When our own socket is missing and that user matches ^[a-z_][a-z0-9_-]{0,31}$,
# is not us, and is a member of DTACH_TENANT_GROUP (e.g. mymu-users), ONLY
# /run/user/<their uid>/<name>.sock is checked and delivery runs as them
# (`sudo -n -u <user> dtach -p`). Never a scan of other tenants: a user whose own
# agent is down must not reach another tenant's same-named terminal. Anything
# else -> own socket only, else exit 3. Requires sudoers:
#   <service-user> ALL=(%<group>) NOPASSWD: ALL
set -euo pipefail

MAX_PROMPT_BYTES=$((64 * 1024))

name="${1:-}"
cwd="${2:-}"
command="${3:-}"

if [[ $# -ne 3 || -z "$name" || -z "$command" ]]; then
  echo "usage: $0 <agent-name> <agent-cwd> <command|--send>" >&2
  exit 2
fi
# Agent names become a path component; refuse anything that could escape it.
if [[ ! "$name" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$ ]]; then
  echo "refusing agent name with unsafe characters: $name" >&2
  exit 2
fi

prompt=""
if [[ "$command" == "--send" ]]; then
  # Read all of stdin; strip control bytes except TAB/LF (CR -> LF first).
  prompt="$(LC_ALL=C tr '\r' '\n' | LC_ALL=C tr -d '\000-\010\013-\037\177'; printf x)"
  prompt="${prompt%x}"
  if [[ -z "${prompt//[$' \t\n']/}" ]]; then
    echo "empty prompt" >&2
    exit 2
  fi
  if (( $(printf '%s' "$prompt" | wc -c) > MAX_PROMPT_BYTES )); then
    echo "prompt larger than $MAX_PROMPT_BYTES bytes" >&2
    exit 2
  fi
elif [[ ! "$command" =~ ^/(clear|new|reset)$ ]]; then
  echo "command not allowed: $command" >&2
  exit 2
fi

runtime_dir="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
template="${DTACH_SOCKET_TEMPLATE:-$runtime_dir/{name\}.sock}"
socket="${template//\{name\}/$name}"

if ! command -v dtach >/dev/null 2>&1; then
  echo "dtach is not installed on this host" >&2
  exit 3
fi

as_user=()   # empty = our own socket; else (sudo -n -u <owner>)
if [[ ! -S "$socket" || ! -O "$socket" ]]; then
  owner="${RC_AGENT_LINUX_USER:-}"
  group="${DTACH_TENANT_GROUP:-}"
  if [[ -n "$owner" && -n "$group" && "$owner" =~ ^[a-z_][a-z0-9_-]{0,31}$ \
        && "$owner" != "$(id -un)" ]] \
     && getent group "$group" | cut -d: -f4 | tr ',' '\n' | grep -qxF -- "$owner" \
     && owner_uid="$(id -u -- "$owner" 2>/dev/null)"; then
    candidate="/run/user/$owner_uid/$name.sock"
    if ! sudo -n -u "$owner" test -S "$candidate" -a -O "$candidate" 2>/dev/null; then
      echo "no dtach socket for $name at $socket or $candidate" >&2
      exit 3
    fi
    as_user=(sudo -n -u "$owner")
    socket="$candidate"
  else
    echo "no dtach socket for $name at $socket" >&2
    exit 3
  fi
fi

keystrokes() {
  if [[ "$command" != "--send" ]]; then
    printf '%s\r' "$command"
    return
  fi
  local i
  for i in 1 2 3 4 5 6 7 8; do
    printf '\025'; sleep 0.02
    printf '\177'; sleep 0.02
  done
  sleep 0.2
  printf '\033[200~%s\033[201~' "$prompt"
  # Give the TUI time to ingest the paste before Enter: 0.4s + 0.1s per 8 KiB.
  sleep "$(awk -v n="${#prompt}" 'BEGIN { printf "%.2f", 0.4 + n / 81920 }')"
  printf '\r'
}

# -p pushes stdin to the session and exits on EOF; timeout guards a wedged master.
if ! keystrokes | timeout 15 "${as_user[@]}" dtach -p "$socket"; then
  echo "dtach push to $socket failed (stale socket or no master)" >&2
  exit 4
fi
echo "typed ${command} into $name${as_user:+ as ${as_user[3]}} (${cwd:-unknown cwd}, session ${RC_SESSION_ID:-?})"
