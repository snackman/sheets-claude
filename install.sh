#!/bin/bash
#
# sheets-claude installation script
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/YOUR_REPO/sheets-claude/main/install.sh | bash
#

set -e

echo "Installing sheets-claude..."

# Check for Node.js
if ! command -v node &> /dev/null; then
    echo "Error: Node.js is required but not installed."
    echo "Please install Node.js 18+ from https://nodejs.org"
    exit 1
fi

# Check Node version
NODE_VERSION=$(node -v | cut -d'v' -f2 | cut -d'.' -f1)
if [ "$NODE_VERSION" -lt 18 ]; then
    echo "Error: Node.js 18+ is required. Current version: $(node -v)"
    exit 1
fi

# Install globally
npm install -g sheets-claude

echo ""
echo "✅ sheets-claude installed successfully!"
echo ""
echo "Next steps:"
echo "  1. Run 'sheets-claude setup' to configure Telegram and Google Sheets"
echo "  2. Create .sheets-claude.json in your project with sheet_url"
echo "  3. Add sheets-claude to your Claude Code config (~/.claude.json)"
echo ""
echo "Example ~/.claude.json:"
cat << 'EOF'
{
  "mcpServers": {
    "sheets-claude": {
      "command": "sheets-claude",
      "env": {
        "GITHUB_TOKEN": "ghp_..."
      }
    }
  }
}
EOF
echo ""
