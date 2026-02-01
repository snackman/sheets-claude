import * as readline from 'readline';
import * as fs from 'fs';
import * as path from 'path';
import {
  loadGlobalConfig,
  saveGlobalConfig,
  ensureConfigDir,
  getConfigDir,
  GlobalConfig,
} from './config.js';

/**
 * Create readline interface for interactive input
 */
function createReadline(): readline.Interface {
  return readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
}

/**
 * Ask a question and get user input
 */
function ask(rl: readline.Interface, question: string): Promise<string> {
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      resolve(answer.trim());
    });
  });
}

/**
 * Print a section header
 */
function printHeader(title: string): void {
  console.log('\n' + '='.repeat(50));
  console.log(`  ${title}`);
  console.log('='.repeat(50) + '\n');
}

/**
 * Print step instructions
 */
function printStep(step: number, instruction: string): void {
  console.log(`\n[Step ${step}] ${instruction}\n`);
}

/**
 * Run Telegram setup
 */
async function setupTelegram(rl: readline.Interface, config: GlobalConfig): Promise<GlobalConfig> {
  printHeader('Telegram Bot Setup');

  console.log('To use Telegram for Q&A and notifications, you need to create a bot.\n');

  printStep(1, 'Create a Telegram bot with BotFather');
  console.log('  1. Open Telegram and search for @BotFather');
  console.log('  2. Send /newbot and follow the prompts');
  console.log('  3. Copy the HTTP API token (looks like: 123456789:ABCdefGHIjklMNOpqrsTUVwxyz)\n');

  const botToken = await ask(rl, 'Paste your bot token: ');

  if (!botToken) {
    console.log('No token provided. Skipping Telegram setup.');
    return config;
  }

  // Validate token format
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(botToken)) {
    console.log('Warning: Token format looks incorrect. Make sure you copied the full token.');
  }

  printStep(2, 'Get your Chat ID');
  console.log('  1. Open Telegram and search for your new bot');
  console.log('  2. Send any message to the bot (e.g., "hello")');
  console.log('  3. Visit this URL in your browser:');
  console.log(`     https://api.telegram.org/bot${botToken}/getUpdates`);
  console.log('  4. Find your chat ID in the response (looks like: "chat":{"id":123456789})\n');

  const chatId = await ask(rl, 'Paste your chat ID: ');

  if (!chatId) {
    console.log('No chat ID provided. Skipping Telegram setup.');
    return config;
  }

  // Test the bot
  console.log('\nTesting bot connection...');

  try {
    const response = await fetch(
      `https://api.telegram.org/bot${botToken}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: '✅ Sheets-Claude bot is connected!\n\nYou will receive task questions and notifications here.',
          parse_mode: 'Markdown',
        }),
      }
    );

    const result = await response.json() as { ok: boolean; description?: string };

    if (result.ok) {
      console.log('✅ Bot connected successfully! Check your Telegram.\n');
      config.telegram = { botToken, chatId };
    } else {
      console.log(`❌ Failed to send test message: ${result.description}`);
      console.log('Please check your token and chat ID.\n');
    }
  } catch (error) {
    console.log(`❌ Error testing bot: ${error instanceof Error ? error.message : String(error)}`);
  }

  return config;
}

/**
 * Run Google Sheets setup
 */
async function setupGoogle(rl: readline.Interface, config: GlobalConfig): Promise<GlobalConfig> {
  printHeader('Google Sheets Setup');

  console.log('To access Google Sheets, you need a service account.\n');

  printStep(1, 'Create a Google Cloud service account');
  console.log('  1. Go to: https://console.cloud.google.com/iam-admin/serviceaccounts');
  console.log('  2. Create a project (or select existing)');
  console.log('  3. Click "Create Service Account"');
  console.log('  4. Give it a name (e.g., "sheets-claude")');
  console.log('  5. Click "Create and Continue", then "Done"');
  console.log('  6. Click on the service account, go to "Keys" tab');
  console.log('  7. Add Key → Create new key → JSON');
  console.log('  8. Download the JSON file\n');

  printStep(2, 'Enable Google Sheets API');
  console.log('  1. Go to: https://console.cloud.google.com/apis/library/sheets.googleapis.com');
  console.log('  2. Click "Enable"\n');

  printStep(3, 'Share your sheets with the service account');
  console.log('  The service account email looks like: name@project.iam.gserviceaccount.com');
  console.log('  Share your Google Sheet with this email (Viewer access is sufficient)\n');

  const keyPath = await ask(rl, 'Path to your service account JSON file (or paste JSON directly): ');

  if (!keyPath) {
    console.log('No credentials provided. Skipping Google setup.');
    return config;
  }

  try {
    let serviceAccountKey: Record<string, unknown>;

    if (keyPath.startsWith('{')) {
      // User pasted JSON directly
      serviceAccountKey = JSON.parse(keyPath);
    } else {
      // User provided file path
      const fullPath = path.resolve(keyPath);
      const content = fs.readFileSync(fullPath, 'utf-8');
      serviceAccountKey = JSON.parse(content);
    }

    // Validate it looks like a service account key
    if (!serviceAccountKey.type || serviceAccountKey.type !== 'service_account') {
      console.log('Warning: This does not appear to be a service account key.');
    }

    config.google = { serviceAccountKey };
    console.log('✅ Google credentials saved.\n');

    if (serviceAccountKey.client_email) {
      console.log(`📧 Service account email: ${serviceAccountKey.client_email}`);
      console.log('   Make sure to share your Google Sheets with this email!\n');
    }
  } catch (error) {
    console.log(`❌ Error reading credentials: ${error instanceof Error ? error.message : String(error)}`);
  }

  return config;
}

/**
 * Run Member ID setup
 */
async function setupMemberId(rl: readline.Interface, config: GlobalConfig): Promise<GlobalConfig> {
  printHeader('Member ID Setup');

  console.log('Your member ID is used to claim tasks in Google Sheets.\n');
  console.log('This should match the ID column in your task sheets.\n');

  const memberId = await ask(rl, 'Enter your member ID: ');

  if (memberId) {
    config.memberId = memberId;
    console.log('✅ Member ID saved.\n');
  }

  return config;
}

/**
 * Show current configuration
 */
function showConfig(config: GlobalConfig): void {
  printHeader('Current Configuration');

  console.log('Telegram:');
  if (config.telegram) {
    console.log(`  ✅ Bot configured (chat ID: ${config.telegram.chatId})`);
  } else {
    console.log('  ❌ Not configured');
  }

  console.log('\nGoogle:');
  if (config.google) {
    const email = (config.google.serviceAccountKey as any).client_email;
    console.log(`  ✅ Service account: ${email || 'configured'}`);
  } else {
    console.log('  ❌ Not configured');
  }

  console.log('\nMember ID:');
  if (config.memberId) {
    console.log(`  ✅ ${config.memberId}`);
  } else {
    console.log('  ❌ Not set');
  }

  console.log(`\nConfig location: ${getConfigDir()}/config.json\n`);
}

/**
 * Show Claude Code hook instructions
 */
function showHookInstructions(): void {
  printHeader('Claude Code Hook Setup');

  console.log('To enable remote permission approval via Telegram, add this to your');
  console.log('~/.claude/settings.json:\n');

  const hookConfig = {
    hooks: {
      PreToolUse: [
        {
          matcher: '',
          hooks: [
            {
              type: 'command',
              command: 'sheets-claude permission-check',
            },
          ],
        },
      ],
    },
  };

  console.log(JSON.stringify(hookConfig, null, 2));

  console.log('\nThis hook will:');
  console.log('  - Intercept commands that need permission');
  console.log('  - Send approval requests to your Telegram');
  console.log('  - Wait for your /approve or /deny response\n');
}

/**
 * Run the full setup wizard
 */
export async function runSetup(mode?: 'telegram' | 'google' | 'member'): Promise<void> {
  const rl = createReadline();

  try {
    ensureConfigDir();
    let config = loadGlobalConfig();

    printHeader('Sheets-Claude Setup');

    if (mode) {
      // Single-mode setup
      switch (mode) {
        case 'telegram':
          config = await setupTelegram(rl, config);
          break;
        case 'google':
          config = await setupGoogle(rl, config);
          break;
        case 'member':
          config = await setupMemberId(rl, config);
          break;
      }
    } else {
      // Full setup wizard
      console.log('This wizard will help you configure sheets-claude.\n');
      console.log('You can run specific setups later with:');
      console.log('  sheets-claude setup-telegram');
      console.log('  sheets-claude setup-google');
      console.log('  sheets-claude setup-member\n');

      // Telegram setup
      const doTelegram = await ask(rl, 'Set up Telegram bot? (y/n): ');
      if (doTelegram.toLowerCase() === 'y') {
        config = await setupTelegram(rl, config);
      }

      // Google setup
      const doGoogle = await ask(rl, 'Set up Google Sheets? (y/n): ');
      if (doGoogle.toLowerCase() === 'y') {
        config = await setupGoogle(rl, config);
      }

      // Member ID setup
      const doMember = await ask(rl, 'Set up Member ID? (y/n): ');
      if (doMember.toLowerCase() === 'y') {
        config = await setupMemberId(rl, config);
      }
    }

    // Save configuration
    saveGlobalConfig(config);

    // Show summary
    showConfig(config);

    // Show hook instructions
    if (config.telegram) {
      showHookInstructions();
    }

    printHeader('Setup Complete');

    console.log('Next steps:');
    console.log('  1. Create .sheets-claude.json in your project with sheet_url');
    console.log('  2. Add sheets-claude to your Claude Code config (~/.claude.json)');
    console.log('  3. Start using the MCP tools!\n');

    console.log('Example .sheets-claude.json:');
    console.log(
      JSON.stringify(
        {
          sheet_url: 'https://docs.google.com/spreadsheets/d/YOUR_SHEET_ID/edit',
          branch_prefix: 'task/',
        },
        null,
        2
      )
    );

    console.log('\nExample ~/.claude.json:');
    console.log(
      JSON.stringify(
        {
          mcpServers: {
            'sheets-claude': {
              command: 'sheets-claude',
              env: {
                GITHUB_TOKEN: 'ghp_...',
              },
            },
          },
        },
        null,
        2
      )
    );
  } finally {
    rl.close();
  }
}
