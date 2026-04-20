#!/bin/bash
# start.sh — Launch your Claude Code agent with WhatsApp channel + heartbeat
#
# Usage: ./start.sh
# Stop:  Ctrl+C twice, or: touch /tmp/claude-agent-stop

set -euo pipefail
cd "$(dirname "$0")"

STOP_FILE="/tmp/claude-agent-stop"
rm -f "$STOP_FILE"

# Load credentials if .env exists
if [ -f .env ]; then
  set -a; source .env; set +a
fi

echo "Starting Claude Agent..."
echo "  WhatsApp channel: enabled"
echo "  Heartbeat: every 15 minutes"
echo "  Stop: Ctrl+C twice or 'touch $STOP_FILE'"
echo ""

# Trap double Ctrl+C
trap 'echo ""; echo "Press Ctrl+C again to stop."; trap "echo Stopping...; touch $STOP_FILE; exit 0" INT' INT

while [ ! -f "$STOP_FILE" ]; do
  # Start heartbeat timer in background
  nohup ./scripts/heartbeat.sh 15 > /tmp/heartbeat.log 2>&1 &
  HEARTBEAT_PID=$!

  # Run Claude Code with WhatsApp channel.
  # Note the argument order: --dangerously-load-development-channels takes a
  # variable number of channel entries, so --continue MUST come last so its
  # "session-reboot" message doesn't get slurped into the channels list.
  claude \
    --dangerously-load-development-channels server:whatsapp \
    --continue "session-reboot"

  # Clean up heartbeat on exit
  kill $HEARTBEAT_PID 2>/dev/null || true

  echo ""
  if [ -f "$STOP_FILE" ]; then
    echo "Stop file detected. Exiting."
    break
  fi

  echo "Session ended. Restarting in 5s..."
  sleep 5
done

rm -f "$STOP_FILE"
echo "Agent stopped."
