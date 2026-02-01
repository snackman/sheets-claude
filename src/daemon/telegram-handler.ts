import { Bot } from 'grammy';
import { getDaemonState } from './state.js';
import { SheetsClient } from '../clients/sheets.js';
import { GitHubClient } from '../clients/github.js';
import { parseTaskTable, getTodoTasks, getInProgressTasks } from '../parser/task-table.js';
import { loadProjectConfig } from '../config.js';

export interface DaemonControls {
  pause: () => void;
  resume: () => void;
  stop: () => Promise<void>;
  isPaused: () => boolean;
  isRunning: () => boolean;
}

/**
 * Set up Telegram bot commands for daemon mode
 */
export function setupDaemonCommands(
  bot: Bot,
  authorizedChatId: string,
  controls: DaemonControls,
  projectPath: string
): void {
  const state = getDaemonState();

  // Middleware to verify chat ID and log incoming messages
  bot.use(async (ctx, next) => {
    if (ctx.chat?.id.toString() !== authorizedChatId) {
      return;
    }
    // Log incoming message
    const text = ctx.message?.text || ctx.callbackQuery?.data || '[non-text]';
    console.log(`[TG ←] ${text}`);
    await next();
  });

  // /start - Welcome
  bot.command('start', async (ctx) => {
    await ctx.reply(
      `🤖 *Sheets-Claude Daemon*\n\n` +
      `I'm automatically working through your task list.\n\n` +
      `*Commands:*\n` +
      `/status - What am I doing?\n` +
      `/tasks - See task queue\n` +
      `/pause - Stop picking new tasks\n` +
      `/resume - Continue working\n` +
      `/skip - Skip current task\n` +
      `/approve - Approve current PR\n` +
      `/deny - Deny current PR\n` +
      `/stop - Shut down daemon`,
      { parse_mode: 'Markdown' }
    );
  });

  // /status - Current status
  bot.command('status', async (ctx) => {
    const statusDesc = state.getStatusDescription();
    const pausedStatus = controls.isPaused() ? '⏸️ PAUSED\n\n' : '';
    await ctx.reply(
      `📊 *Status*\n\n${pausedStatus}${statusDesc}`,
      { parse_mode: 'Markdown' }
    );
  });

  // /tasks - List tasks
  bot.command('tasks', async (ctx) => {
    try {
      const projectConfig = loadProjectConfig(projectPath);
      if (!projectConfig?.sheet_url) {
        await ctx.reply('No sheet configured.');
        return;
      }

      const sheets = new SheetsClient(projectConfig.sheet_url);
      const table = await sheets.fetchViaGViz();
      const tasks = parseTaskTable(table);

      const todo = getTodoTasks(tasks);
      const inProgress = getInProgressTasks(tasks);

      let message = '📋 *Task Queue*\n\n';

      if (inProgress.length > 0) {
        message += '*In Progress:*\n';
        inProgress.forEach(t => {
          message += `• ${t.task}\n`;
        });
        message += '\n';
      }

      if (todo.length > 0) {
        message += '*Up Next:*\n';
        todo
          .sort((a, b) => b.priorityValue - a.priorityValue)
          .slice(0, 5)
          .forEach((t, i) => {
            message += `${i + 1}. ${t.task} (${t.priority || '-'})\n`;
          });

        if (todo.length > 5) {
          message += `\n_...and ${todo.length - 5} more_`;
        }
      }

      if (todo.length === 0 && inProgress.length === 0) {
        message += '🎉 No pending tasks!';
      }

      await ctx.reply(message, { parse_mode: 'Markdown' });
    } catch (error) {
      await ctx.reply(`Error: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  // /pause - Pause daemon
  bot.command('pause', async (ctx) => {
    if (controls.isPaused()) {
      await ctx.reply('Already paused.');
      return;
    }
    controls.pause();
    await ctx.reply('⏸️ Paused. I won\'t pick up new tasks until you /resume.');
  });

  // /resume - Resume daemon
  bot.command('resume', async (ctx) => {
    if (!controls.isPaused()) {
      await ctx.reply('Already running.');
      return;
    }
    controls.resume();
    await ctx.reply('▶️ Resumed! Looking for tasks...');
  });

  // /skip - Skip current task
  bot.command('skip', async (ctx) => {
    const currentTask = state.getCurrentTask();
    if (!currentTask) {
      await ctx.reply('No task currently being worked on.');
      return;
    }
    state.requestSkip();
    await ctx.reply(`⏭️ Will skip: ${currentTask.description}`);
  });

  // /approve - Approve (context-aware: start task or merge PR)
  bot.command('approve', async (ctx) => {
    if (!state.isAwaitingApproval()) {
      await ctx.reply('Nothing waiting for approval.');
      return;
    }

    const currentTask = state.getCurrentTask();
    const isStartApproval = currentTask?.status === 'awaiting_start_approval';

    state.setApprovalDecision(true);

    if (isStartApproval) {
      await ctx.reply('✅ Approved! Starting task...');
    } else {
      await ctx.reply('✅ Approved! Merging...');
    }
  });

  // /deny - Deny (skip task)
  bot.command('deny', async (ctx) => {
    if (!state.isAwaitingApproval()) {
      await ctx.reply('Nothing waiting for approval.');
      return;
    }
    state.setApprovalDecision(false);
    await ctx.reply('⏭️ Skipped. Moving on...');
  });

  // /stop - Stop daemon
  bot.command('stop', async (ctx) => {
    await ctx.reply('🛑 Shutting down...');
    await controls.stop();
    process.exit(0);
  });

  // /stuck - Mark task as Stuck (when clarification is needed)
  bot.command('stuck', async (ctx) => {
    if (!state.isAwaitingApproval()) {
      await ctx.reply('No task waiting for stuck decision.');
      return;
    }
    state.setApprovalDecision(true); // true = mark as stuck
    await ctx.reply('📌 Marking task as Stuck...');
  });

  // /merge <PR number> - Merge a PR
  bot.command('merge', async (ctx) => {
    const prNumber = parseInt(ctx.message?.text?.replace('/merge', '').trim() || '');
    if (!prNumber) {
      await ctx.reply('Usage: /merge <PR number>');
      return;
    }

    try {
      const github = new GitHubClient(projectPath);
      await github.mergePullRequest(prNumber, 'squash');
      await ctx.reply(`✅ PR #${prNumber} merged!`);
    } catch (error) {
      await ctx.reply(`❌ Failed to merge: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  // /close <PR number> - Close a PR without merging
  bot.command('close', async (ctx) => {
    const prNumber = parseInt(ctx.message?.text?.replace('/close', '').trim() || '');
    if (!prNumber) {
      await ctx.reply('Usage: /close <PR number>');
      return;
    }

    try {
      const github = new GitHubClient(projectPath);
      await github.closePullRequest(prNumber);
      await ctx.reply(`🚫 PR #${prNumber} closed.`);
    } catch (error) {
      await ctx.reply(`❌ Failed to close: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  // Handle numbered answers for questions (/1, /2, etc.)
  for (let i = 1; i <= 10; i++) {
    bot.command(String(i), async (ctx) => {
      const answer = ctx.message?.text?.replace(`/${i}`, '').trim();
      if (!answer) {
        await ctx.reply(`Reply: /${i} your answer`);
        return;
      }

      const success = state.answerQuestion(i - 1, answer);
      if (success) {
        await ctx.reply(`✅ Got it!`);
      } else {
        await ctx.reply('No question waiting for that number.');
      }
    });
  }

  // Handle plain text messages
  bot.on('message:text', async (ctx) => {
    const text = ctx.message.text;
    if (text.startsWith('/')) return;

    // If awaiting approval/stuck decision, treat any text as wanting to continue
    if (state.isAwaitingApproval()) {
      // Store the user's message as context, then approve
      await ctx.reply(`📝 Got your input. Use /approve to start task, /skip to skip, or /stuck if blocked.`);
      return;
    }

    const pending = state.getPendingQuestions();
    if (pending.length > 0) {
      state.answerQuestion(0, text);
      await ctx.reply('✅ Got it!');
    }
  });
}

/**
 * Register bot commands with Telegram
 */
export async function registerDaemonCommands(bot: Bot): Promise<void> {
  await bot.api.setMyCommands([
    { command: 'status', description: 'What am I working on?' },
    { command: 'tasks', description: 'See task queue' },
    { command: 'pause', description: 'Stop picking new tasks' },
    { command: 'resume', description: 'Continue working' },
    { command: 'skip', description: 'Skip current task' },
    { command: 'approve', description: 'Approve task to start' },
    { command: 'deny', description: 'Skip current task' },
    { command: 'stuck', description: 'Mark task as Stuck' },
    { command: 'merge', description: 'Merge a PR: /merge <number>' },
    { command: 'close', description: 'Close a PR: /close <number>' },
    { command: 'stop', description: 'Shut down daemon' },
  ]);
}
