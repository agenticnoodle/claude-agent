#!/bin/bash
# whatsapp-daemon.sh — Manage the standalone WhatsApp daemon.
#
# The daemon (channels/whatsapp/daemon.ts) holds the Baileys WhatsApp Web
# socket and exposes a Unix-socket RPC API. The MCP server spawned by
# claude (channels/whatsapp/server.ts) is a thin shim that forwards
# requests and notifications between claude and the daemon. This means
# code changes to channels/whatsapp/daemon.ts only need a daemon restart
# (no claude session reboot).
#
# Usage: ./scripts/whatsapp-daemon.sh <start|stop|restart|status|ensure|logs>

set -uo pipefail
cd "$(dirname "$0")/.."

STATE_DIR="${WHATSAPP_STATE_DIR:-$HOME/.claude/channels/whatsapp}"
PID_FILE="$STATE_DIR/daemon.pid"
LOG_FILE="$STATE_DIR/daemon.log"
SOCK_FILE="$STATE_DIR/daemon.sock"
DAEMON_CWD="$(pwd)/channels/whatsapp"
DAEMON_ENTRY="daemon.ts"
BUN="${BUN:-$(command -v bun || echo "$HOME/.bun/bin/bun")}"

mkdir -p "$STATE_DIR"

is_running() {
  [ -f "$PID_FILE" ] || return 1
  local pid
  pid="$(cat "$PID_FILE" 2>/dev/null)"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null
}

cmd_status() {
  if is_running; then
    local pid
    pid="$(cat "$PID_FILE")"
    echo "running (pid $pid)"
    [ -S "$SOCK_FILE" ] && echo "socket: $SOCK_FILE" || echo "socket: MISSING ($SOCK_FILE)"
    return 0
  fi
  echo "stopped"
  return 1
}

cmd_start() {
  if is_running; then
    echo "already running (pid $(cat "$PID_FILE"))"
    return 0
  fi

  if [ ! -x "$BUN" ]; then
    echo "bun not found at $BUN" >&2
    return 1
  fi

  # Stale socket from a previous unclean exit blocks bind.
  [ -S "$SOCK_FILE" ] && rm -f "$SOCK_FILE"

  echo "starting whatsapp daemon..."
  (
    cd "$DAEMON_CWD"
    nohup "$BUN" "$DAEMON_ENTRY" >> "$LOG_FILE" 2>&1 &
    echo $! > "$PID_FILE"
  )

  # Give it a moment to bind the socket
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    sleep 0.3
    [ -S "$SOCK_FILE" ] && break
  done

  if is_running; then
    echo "started (pid $(cat "$PID_FILE"))"
    return 0
  fi
  echo "failed to start — see $LOG_FILE" >&2
  rm -f "$PID_FILE"
  return 1
}

cmd_stop() {
  if ! is_running; then
    echo "not running"
    rm -f "$PID_FILE"
    return 0
  fi
  local pid
  pid="$(cat "$PID_FILE")"
  echo "stopping pid $pid..."
  kill "$pid" 2>/dev/null
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    sleep 0.3
    kill -0 "$pid" 2>/dev/null || break
  done
  if kill -0 "$pid" 2>/dev/null; then
    echo "still alive — sending SIGKILL"
    kill -9 "$pid" 2>/dev/null
    sleep 0.3
  fi
  rm -f "$PID_FILE" "$SOCK_FILE"
  echo "stopped"
}

cmd_restart() {
  cmd_stop
  cmd_start
}

cmd_ensure() {
  if is_running; then return 0; fi
  cmd_start
}

cmd_logs() {
  [ -f "$LOG_FILE" ] || { echo "no log yet at $LOG_FILE"; return 1; }
  tail -n "${1:-50}" "$LOG_FILE"
}

case "${1:-}" in
  start)   cmd_start ;;
  stop)    cmd_stop ;;
  restart) cmd_restart ;;
  status)  cmd_status ;;
  ensure)  cmd_ensure ;;
  logs)    cmd_logs "${2:-50}" ;;
  *)
    echo "usage: $0 <start|stop|restart|status|ensure|logs [N]>" >&2
    exit 2
    ;;
esac
