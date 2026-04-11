#!/bin/bash
# elapsed.sh — Show seconds since sprint start
# Usage: ./scripts/elapsed.sh
START=$(cat /tmp/sprint-start 2>/dev/null || echo "$(date +%s)")
NOW=$(date +%s)
echo $((NOW - START))
