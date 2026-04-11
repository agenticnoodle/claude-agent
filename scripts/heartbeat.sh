#!/bin/bash
# heartbeat.sh — Pokes the Claude session at regular intervals via webhook
# Usage: ./scripts/heartbeat.sh [interval_minutes]

INTERVAL="${1:-15}"
PORT="${WEBHOOK_PORT:-8788}"

echo "Heartbeat: every ${INTERVAL}m → localhost:${PORT}. PID: $$"

while true; do
  sleep $((INTERVAL * 60))
  curl -s -d "heartbeat" "http://localhost:${PORT}" > /dev/null 2>&1
  echo "$(date): heartbeat sent"
done
