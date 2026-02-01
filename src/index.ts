#!/usr/bin/env node

import { SheetsClaude } from './server.js';
import { runSetup } from './setup.js';
import { runPermissionCheck } from './telegram/permissions.js';
import { runDaemon } from './daemon/index.js';

const args = process.argv.slice(2);
const command = args[0];

async function main(): Promise<void> {
  switch (command) {
    case 'setup':
      await runSetup();
      break;
    case 'setup-telegram':
      await runSetup('telegram');
      break;
    case 'permission-check':
      // Called by Claude Code hook to check permissions via Telegram
      await runPermissionCheck();
      break;
    case 'daemon':
    case 'start':
    case 'run':
      // Run autonomous daemon mode
      const projectPath = args[1] || process.cwd();
      await runDaemon(projectPath);
      break;
    case 'help':
    case '--help':
    case '-h':
      console.log(`
sheets-claude - Autonomous task management from Google Sheets

Commands:
  daemon [path]    Run autonomous daemon (default: current directory)
  setup            Interactive setup wizard
  setup-telegram   Set up Telegram bot only
  help             Show this help

Daemon mode:
  The daemon automatically picks tasks from your Google Sheet,
  implements them, and asks for approval via Telegram before merging.

  Control via Telegram:
    /status   - See current task
    /tasks    - See task queue
    /pause    - Stop picking tasks
    /resume   - Continue working
    /skip     - Skip current task
    /approve  - Approve PR for merge
    /deny     - Reject PR
    /stop     - Shut down daemon

Environment variables:
  ANTHROPIC_API_KEY  - Required for daemon mode
  GITHUB_TOKEN       - Required for git operations
`);
      break;
    default:
      // Default: run as MCP server (for Claude Code integration)
      const server = new SheetsClaude();

      // Handle graceful shutdown
      process.on('SIGINT', async () => {
        await server.stop();
        process.exit(0);
      });

      process.on('SIGTERM', async () => {
        await server.stop();
        process.exit(0);
      });

      await server.start();
      break;
  }
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
