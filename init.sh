#!/bin/bash
# init.sh — Setup wizard for your Claude agent
set -euo pipefail

# If anything below fails, keep the terminal open long enough for the user to
# read the error instead of the window slamming shut.
trap 'echo; echo "Setup hit a problem. Error is above this line."; echo "Press enter to close..."; read -r' ERR

echo "🤖 Claude Agent Setup"
echo "====================="
echo ""

read -p "What's your name? " NAME
read -p "What should your agent be called? (press enter for 'Agent') " AGENT_NAME
AGENT_NAME="${AGENT_NAME:-Agent}"

echo ""

# Create journal directory
mkdir -p journal

# Cross-platform sed -i: macOS requires `sed -i ''`, GNU sed uses `sed -i`.
# Use a temp-file approach instead so it works identically everywhere.
replace_in_file() {
  local pattern="$1" file="$2"
  sed "$pattern" "$file" > "$file.tmp" && mv "$file.tmp" "$file"
}

# Update AGENTS.md with name
if [ -f AGENTS.md ]; then
  replace_in_file "s/(choose a name)/$AGENT_NAME/" AGENTS.md
  replace_in_file "s/(your name)/$NAME/" AGENTS.md
  echo "Updated AGENTS.md with your names"
fi

# Create MCP config
if [ ! -f .mcp.json ] && [ -f .mcp.json.example ]; then
  cp .mcp.json.example .mcp.json
  echo "Created .mcp.json"
fi

# Install WhatsApp channel dependencies (Bun)
if [ -d channels/whatsapp ]; then
  if command -v bun >/dev/null 2>&1; then
    echo "Installing WhatsApp channel dependencies..."
    (cd channels/whatsapp && bun install --silent 2>/dev/null) \
      || echo "bun install failed — you can retry with 'cd channels/whatsapp && bun install'"
  else
    echo "bun not found — skipping WhatsApp dependency install."
    echo "Install bun from https://bun.sh then run: cd channels/whatsapp && bun install"
  fi
fi

# Install Signal channel dependencies (npm)
if [ -d channels/signal ]; then
  if command -v npm >/dev/null 2>&1; then
    echo "Installing Signal channel dependencies..."
    (cd channels/signal && npm install --silent 2>/dev/null) \
      || echo "npm install failed — you can retry with 'cd channels/signal && npm install'"
  else
    echo "npm not found — skipping Signal dependency install."
    echo "Install Node.js then run: cd channels/signal && npm install"
  fi
fi

# Make scripts executable (compgen-safe, doesn't fail if no scripts/ directory)
chmod +x start.sh 2>/dev/null || true
if [ -d scripts ]; then
  chmod +x scripts/*.sh 2>/dev/null || true
fi

echo ""
echo "====================="
echo "✅ Setup complete!"
echo ""
echo "Next steps:"
echo "  1. Run ./start.sh"
echo "  2. Scan the WhatsApp QR code with your phone"
echo "  3. Message your agent — it'll reply!"
echo ""
echo "$AGENT_NAME is ready. Say hi."
