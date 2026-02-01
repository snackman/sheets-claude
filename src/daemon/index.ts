import { Bot, GrammyError, BotError } from 'grammy';
import { Daemon } from './runner.js';
import { setupDaemonCommands, registerDaemonCommands, DaemonControls } from './telegram-handler.js';
import { loadGlobalConfig, loadProjectConfig } from '../config.js';

// Helper to wait for a specified duration
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export async function runDaemon(projectPath: string): Promise<void> {
  console.log('🤖 Starting sheets-claude daemon...');
  console.log(`📁 Project: ${projectPath}`);

  // Check required config
  const globalConfig = loadGlobalConfig();
  if (!globalConfig.telegram?.botToken || !globalConfig.telegram?.chatId) {
    console.error('❌ Telegram not configured. Run: sheets-claude setup');
    process.exit(1);
  }

  // Store telegram config (TypeScript needs this to know they're defined)
  const botToken = globalConfig.telegram.botToken;
  const chatId = globalConfig.telegram.chatId;

  const projectConfig = loadProjectConfig(projectPath);
  if (!projectConfig?.sheet_url) {
    console.error('❌ No .sheets-claude.json found in project directory');
    console.error('   Create one with: { "sheet_url": "https://docs.google.com/spreadsheets/d/..." }');
    process.exit(1);
  }

  // Note: No longer need ANTHROPIC_API_KEY - using Claude Code CLI instead

  if (!process.env.GITHUB_TOKEN && !globalConfig.githubToken) {
    console.error('❌ GITHUB_TOKEN not set (env var or ~/.sheets-claude/config.json)');
    process.exit(1);
  }

  // Set env vars from config if not already set (for clients that read from env)
  if (!process.env.GITHUB_TOKEN && globalConfig.githubToken) {
    process.env.GITHUB_TOKEN = globalConfig.githubToken;
  }

  // Create daemon
  const daemon = new Daemon({
    projectPath,
    pollIntervalMs: 30000, // Check for tasks every 30 seconds
    questionTimeoutMs: 300000, // 5 minute timeout for questions
    approvalTimeoutMs: 600000, // 10 minute timeout for approvals
  });

  // Set up controls that the Telegram handler can use
  const controls: DaemonControls = {
    pause: () => daemon.pause(),
    resume: () => daemon.resume(),
    stop: () => daemon.stop(),
    isPaused: () => daemon.isPaused(),
    isRunning: () => daemon.isRunning(),
  };

  // Bot management with auto-restart on 409 errors
  let bot: Bot | null = null;
  let botStartPromise: Promise<void> | null = null;
  let shouldStop = false;

  async function startBot(attempt = 1, maxRetries = 10): Promise<void> {
    if (shouldStop) return;

    // Create fresh bot instance
    bot = new Bot(botToken);

    // Set up command handlers
    setupDaemonCommands(bot, chatId, controls, projectPath);

    // Register commands with Telegram
    await registerDaemonCommands(bot);

    // Set up error handler for update processing errors
    bot.catch((err: BotError) => {
      console.error('Telegram update error:', err.message);
    });

    // Start polling (non-blocking)
    botStartPromise = bot.start({
      drop_pending_updates: true, // Ignore stale updates from crashed sessions
      onStart: () => {
        console.log('✅ Telegram bot connected');
      },
    });

    // Handle errors from the polling loop
    botStartPromise.catch(async (err) => {
      if (shouldStop) return;

      const is409 = err instanceof GrammyError && err.error_code === 409;
      const is409InMessage = err instanceof Error && err.message.includes('409');

      if (is409 || is409InMessage) {
        if (attempt < maxRetries) {
          const waitTime = Math.min(5000 * Math.pow(2, attempt - 1), 60000);
          console.log(`⚠️  Bot conflict detected (attempt ${attempt}/${maxRetries}). Waiting ${waitTime / 1000}s before retry...`);

          // Stop the current bot instance
          try {
            await bot?.stop();
          } catch {
            // Ignore stop errors
          }

          await sleep(waitTime);

          // Restart with incremented attempt counter
          await startBot(attempt + 1, maxRetries);
        } else {
          console.error(`❌ Failed to start Telegram bot after ${maxRetries} attempts. Exiting.`);
          shouldStop = true;
          await daemon.stop();
          process.exit(1);
        }
      } else {
        console.error('Telegram bot fatal error:', err);
        shouldStop = true;
        await daemon.stop();
        process.exit(1);
      }
    });
  }

  // Handle graceful shutdown
  process.on('SIGINT', async () => {
    console.log('\n🛑 Shutting down...');
    shouldStop = true;
    await daemon.stop();
    if (bot) await bot.stop();
    process.exit(0);
  });

  process.on('SIGTERM', async () => {
    shouldStop = true;
    await daemon.stop();
    if (bot) await bot.stop();
    process.exit(0);
  });

  // Start the bot
  await startBot();

  // Start daemon
  console.log('🚀 Daemon started! Control via Telegram.');
  await daemon.start();
}
