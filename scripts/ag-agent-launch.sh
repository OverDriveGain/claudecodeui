#!/bin/bash
# ag-agent-launch.sh — launch a Google Antigravity CLI agent so MyMu can
# live-attach to it.
#
# Starts scripts/antigravity-agent-broker.mjs, which holds `agy acp` (the
# Agent Client Protocol server of the Antigravity CLI) and drops a registration
# file into the registry dir MyMu reads (AG_REGISTRY_DIR, default
# ~/.cloudcli/antigravity-agents). The agent then shows in the roster under
# <name>, with session ids `ags_<name>_<conversation>`.
#
# Before the first launch, as the Linux user the agent runs as:
#   curl -fsSL https://antigravity.google/cli/install.sh | bash   # → ~/.local/bin/agy
#   ~/.local/bin/agy login --no-browser                           # Google sign-in, once
#   ~/.local/bin/agy login --status                               # exit 0 = signed in
#
# Usage:  ag-agent-launch.sh <name> <cwd> [mode] [port]
#   name  registration name (the agent's title in MyMu): letters, digits, . _ -
#   cwd   the agent's working directory
#   mode  permission posture: default (every risky step asks; MyMu shows
#         Allow / Deny) | accept-edits | auto | plan.  Default: default
#   port  optional fixed loopback port; default: any free one
#
# Env:    AG_REGISTRY_DIR  override the registry directory
#         AGY_BIN          override the agy binary (default: ~/.local/bin/agy, then PATH)
#         NODE_BIN         override node (default: node on PATH; needs node 18+)
set -euo pipefail

USAGE="usage: ag-agent-launch.sh <name> <cwd> [default|accept-edits|auto|plan] [port]"
NAME="${1:?$USAGE}"
CWD="${2:?$USAGE}"
MODE="${3:-default}"
PORT="${4:-0}"
REG_DIR="${AG_REGISTRY_DIR:-$HOME/.cloudcli/antigravity-agents}"
NODE="${NODE_BIN:-node}"
BROKER="$(cd "$(dirname "$0")" && pwd)/antigravity-agent-broker.mjs"

AGY="${AGY_BIN:-}"
if [ -z "$AGY" ]; then
  if [ -x "$HOME/.local/bin/agy" ]; then AGY="$HOME/.local/bin/agy"
  elif command -v agy >/dev/null 2>&1; then AGY="$(command -v agy)"
  fi
fi
[ -n "$AGY" ] || { echo "agy not found: install the Antigravity CLI first (set AGY_BIN to override)" >&2; exit 1; }
[ -d "$CWD" ] || { echo "cwd not found: $CWD" >&2; exit 1; }
[ -f "$BROKER" ] || { echo "broker not found: $BROKER" >&2; exit 1; }
CWD="$(cd "$CWD" && pwd)"

# A signed-out agent still registers (MyMu lists it and says why it cannot
# answer), but say so here too: this is the one thing a person must do.
if ! "$AGY" login --status >/dev/null 2>&1; then
  echo "note: $(id -un) is not signed in to Antigravity; run: $AGY login --no-browser" >&2
fi

if [ -f "$REG_DIR/$NAME.json" ]; then
  OLD_PID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("pid",""))' "$REG_DIR/$NAME.json" 2>/dev/null || true)"
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    echo "agent \"$NAME\" is already running (broker pid $OLD_PID); stop it first: kill $OLD_PID" >&2
    exit 1
  fi
fi

LOG_DIR="$HOME/.cloudcli/logs"
mkdir -p "$LOG_DIR"
nohup setsid "$NODE" "$BROKER" --name "$NAME" --cwd "$CWD" --registry "$REG_DIR" \
  --agy "$AGY" --mode "$MODE" --port "$PORT" \
  >"$LOG_DIR/antigravity-$NAME.log" 2>&1 < /dev/null &
PID=$!

for _ in $(seq 1 40); do
  [ -f "$REG_DIR/$NAME.json" ] && break
  kill -0 "$PID" 2>/dev/null || break
  sleep 0.25
done
[ -f "$REG_DIR/$NAME.json" ] || {
  echo "the broker did not come up (see $LOG_DIR/antigravity-$NAME.log)" >&2
  exit 1
}
echo "antigravity agent \"$NAME\" registered (broker pid $PID, mode $MODE, cwd $CWD)"
echo "log: $LOG_DIR/antigravity-$NAME.log   stop: kill $PID"
