#!/bin/bash
# init.sh — Setup wizard for your Claude agent
set -euo pipefail

echo "🤖 Claude Agent Setup"
echo "====================="
echo ""

read -p "What's your name? " NAME
read -p "What should your agent be called? (press enter for 'Agent') " AGENT_NAME
AGENT_NAME="${AGENT_NAME:-Agent}"

echo ""

# Create journal directory
mkdir -p journal

# Update AGENTS.md with name
if [ -f AGENTS.md ]; then
  sed -i '' "s/(choose a name)/$AGENT_NAME/" AGENTS.md
  sed -i '' "s/(your name)/$NAME/" AGENTS.md
  echo "Updated AGENTS.md with your names"
fi

# Create MCP config
if [ ! -f .mcp.json ]; then
  cp .mcp.json.example .mcp.json
  echo "Created .mcp.json"
fi

# Install WhatsApp channel dependencies
echo "Installing dependencies..."
(cd channels/whatsapp && bun install --silent 2>/dev/null) || echo "Run 'cd channels/whatsapp && bun install' manually"

# Make scripts executable
chmod +x start.sh scripts/*.sh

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
