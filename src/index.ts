#!/usr/bin/env node

import { runSetup } from './setup.js';
import { runPermissionCheck } from './telegram/permissions.js';
import { runDaemon } from './daemon/index.js';
import { runCLI } from './cli.js';

const args = process.argv.slice(2);
const command = args[0];

async function main(): Promise<void> {
  // Handle special commands that aren't part of the CLI
  switch (command) {
    case 'setup':
      await runSetup();
      return;
    case 'setup-telegram':
      await runSetup('telegram');
      return;
    case 'permission-check':
      // Called by Claude Code hook to check permissions via Telegram
      await runPermissionCheck();
      return;
    case 'daemon':
      // Run autonomous daemon mode
      const projectPath = args[1] || process.cwd();
      await runDaemon(projectPath);
      return;
  }

  // All other commands go through the CLI
  await runCLI(args);
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
