#!/bin/bash
# signal-daemon.sh — Manage the standalone Signal daemon.
#
# The daemon (channels/signal/src/signal-daemon.ts) holds the signal-cli
# java subprocess + TCP connection and exposes a Unix-socket RPC API. The
# MCP server spawned by claude (channels/signal/src/signal.ts) is a thin
# shim that forwards requests and notifications between claude and the
# daemon. This means code changes to channels/signal/src/signal-daemon.ts
# only need a daemon restart (no claude session reboot).
#
# Usage: ./scripts/signal-daemon.sh <start|stop|restart|status|ensure|logs>

set -uo pipefail
cd "$(dirname "$0")/.."

STATE_DIR="${SIGNAL_STATE_DIR:-$HOME/.claude/channels/signal}"
# NB: signal-daemon.pid is the long-running parent (this daemon).
# daemon.pid (without prefix) is the signal-cli java child — managed by
# channels/signal/src/daemon.ts (DaemonManager). We deliberately use a
# distinct name so the two don't collide.
PID_FILE="$STATE_DIR/signal-daemon.pid"
LOG_FILE="$STATE_DIR/daemon.log"
SOCK_FILE="$STATE_DIR/daemon.sock"
DAEMON_CWD="$(pwd)/channels/signal"
DAEMON_ENTRY="src/signal-daemon.ts"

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

  # Stale socket from a previous unclean exit blocks bind.
  [ -S "$SOCK_FILE" ] && rm -f "$SOCK_FILE"

  # Stale PID file from a crashed previous run can block startup if the
  # PID has been reused by an unrelated process. Drop any stale file
  # before spawn — the daemon writes its own PID after passing the
  # single-instance check.
  if [ -f "$PID_FILE" ]; then
    local stale_pid
    stale_pid="$(cat "$PID_FILE" 2>/dev/null)"
    if [ -z "$stale_pid" ] || ! kill -0 "$stale_pid" 2>/dev/null; then
      rm -f "$PID_FILE"
    fi
  fi

  echo "starting signal daemon..."
  # NB: do NOT echo $! into PID_FILE here. With `npx tsx`, $! is the
  # `npx` wrapper PID; the actual daemon runs as a grandchild. The
  # daemon writes its own real PID via writePidFile() once it starts.
  (
    cd "$DAEMON_CWD"
    nohup npx tsx "$DAEMON_ENTRY" >> "$LOG_FILE" 2>&1 &
    disown
  )

  # Wait for the daemon to bind its socket AND write its PID file.
  for _ in $(seq 1 30); do
    sleep 0.3
    [ -S "$SOCK_FILE" ] && [ -f "$PID_FILE" ] && break
  done

  if is_running && [ -S "$SOCK_FILE" ]; then
    echo "started (pid $(cat "$PID_FILE"))"
    return 0
  fi
  echo "failed to start — see $LOG_FILE" >&2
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
