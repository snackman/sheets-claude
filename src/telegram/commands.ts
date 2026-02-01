import { Bot, Context } from 'grammy';
import { getStateManager } from './state.js';
import { SheetsClient } from '../clients/sheets.js';
import { parseTaskTable, getTodoTasks, getInProgressTasks } from '../parser/task-table.js';
import { loadProjectConfig } from '../config.js';

/**
 * Set up Telegram bot commands
 */
export function setupCommands(bot: Bot, authorizedChatId: string): void {
  const state = getStateManager();

  // Middleware to verify chat ID
  bot.use(async (ctx, next) => {
    if (ctx.chat?.id.toString() !== authorizedChatId) {
      await ctx.reply('Unauthorized. This bot is configured for a specific user.');
      return;
    }
    await next();
  });

  // /start - Welcome message
  bot.command('start', async (ctx) => {
    await ctx.reply(
      `👋 Welcome to Sheets-Claude!\n\n` +
      `I help manage your project tasks from Google Sheets.\n\n` +
      `Commands:\n` +
      `/tasks - List current tasks\n` +
      `/status - Show active task\n` +
      `/skip - Skip current question\n` +
      `/cancel - Cancel current workflow\n` +
      `/approve - Approve permission request\n` +
      `/deny - Deny permission request\n\n` +
      `You'll receive questions here when Claude needs clarification.`
    );
  });

  // /tasks - List tasks from the sheet
  bot.command('tasks', async (ctx) => {
    try {
      const projectConfig = loadProjectConfig();
      if (!projectConfig?.sheet_url) {
        await ctx.reply('No sheet configured. Set up .sheets-claude.json in your project.');
        return;
      }

      const sheets = new SheetsClient(projectConfig.sheet_url);
      const table = await sheets.fetchViaGViz();
      const tasks = parseTaskTable(table);

      const todo = getTodoTasks(tasks);
      const inProgress = getInProgressTasks(tasks);

      let message = '📋 *Current Tasks*\n\n';

      if (inProgress.length > 0) {
        message += '*🔄 In Progress:*\n';
        inProgress.forEach(t => {
          message += `• ${t.task}\n`;
        });
        message += '\n';
      }

      if (todo.length > 0) {
        message += '*📝 Todo (by priority):*\n';
        todo
          .sort((a, b) => b.priorityValue - a.priorityValue)
          .slice(0, 10)
          .forEach((t, i) => {
            const pri = t.priority || '-';
            message += `${i + 1}. ${t.task} (${pri})\n`;
          });

        if (todo.length > 10) {
          message += `\n_...and ${todo.length - 10} more_`;
        }
      }

      if (todo.length === 0 && inProgress.length === 0) {
        message += 'No pending tasks! 🎉';
      }

      await ctx.reply(message, { parse_mode: 'Markdown' });
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      await ctx.reply(`Error fetching tasks: ${errorMsg}`);
    }
  });

  // /status - Show current task status
  bot.command('status', async (ctx) => {
    const currentTask = state.getCurrentTask();
    const pendingQuestions = state.getPendingQuestions();
    const pendingPermissions = state.getPendingPermissions();

    let message = '📊 *Status*\n\n';

    if (currentTask) {
      message += `*Current Task:* ${currentTask.description}\n`;
      message += `*ID:* ${currentTask.taskId}\n`;
      if (currentTask.branch) {
        message += `*Branch:* \`${currentTask.branch}\`\n`;
      }
      if (currentTask.prNumber) {
        message += `*PR:* #${currentTask.prNumber}\n`;
      }
      message += '\n';
    } else {
      message += 'No task currently being worked on.\n\n';
    }

    if (pendingQuestions.length > 0) {
      message += `*Pending Questions:* ${pendingQuestions.length}\n`;
      pendingQuestions.forEach((q, i) => {
        message += `  ${i + 1}. ${q.question.substring(0, 50)}...\n`;
      });
      message += '\n';
    }

    if (pendingPermissions.length > 0) {
      message += `*Pending Permissions:* ${pendingPermissions.length}\n`;
      pendingPermissions.forEach(p => {
        const desc = (p.input.description as string) || p.tool;
        message += `  • ${desc.substring(0, 50)}...\n`;
      });
    }

    await ctx.reply(message, { parse_mode: 'Markdown' });
  });

  // /skip - Skip current question(s) with defaults
  bot.command('skip', async (ctx) => {
    const pendingQuestions = state.getPendingQuestions();

    if (pendingQuestions.length === 0) {
      await ctx.reply('No pending questions to skip.');
      return;
    }

    // Mark all pending questions with "skipped" answer
    pendingQuestions.forEach(q => {
      state.answerQuestion(q.id, '[SKIPPED - use default]');
    });

    await ctx.reply(
      `Skipped ${pendingQuestions.length} question(s). ` +
      `Claude will proceed with defaults.`
    );
  });

  // /cancel - Cancel current workflow
  bot.command('cancel', async (ctx) => {
    const currentTask = state.getCurrentTask();

    if (!currentTask) {
      await ctx.reply('No active task to cancel.');
      return;
    }

    // Clear all state
    state.clearQuestions(currentTask.taskId);
    state.clearPermissions();
    state.clearCurrentTask();

    await ctx.reply(
      `Cancelled task: ${currentTask.description}\n\n` +
      `All pending questions and permissions have been cleared.`
    );
  });

  // /approve - Approve pending permission
  bot.command('approve', async (ctx) => {
    const approved = state.approvePermission();

    if (!approved) {
      await ctx.reply('No pending permission requests to approve.');
      return;
    }

    const desc = (approved.input.description as string) || approved.tool;
    await ctx.reply(`✅ Approved: ${desc}`);
  });

  // /deny - Deny pending permission
  bot.command('deny', async (ctx) => {
    const denied = state.denyPermission();

    if (!denied) {
      await ctx.reply('No pending permission requests to deny.');
      return;
    }

    const desc = (denied.input.description as string) || denied.tool;
    await ctx.reply(`❌ Denied: ${desc}`);
  });

  // Handle numbered replies for questions (e.g., /1 answer here)
  for (let i = 1; i <= 10; i++) {
    bot.command(String(i), async (ctx) => {
      const answer = ctx.message?.text?.replace(`/${i}`, '').trim();

      if (!answer) {
        await ctx.reply(`Please provide an answer: /${i} your answer here`);
        return;
      }

      const success = state.answerQuestionByIndex(i - 1, answer);

      if (success) {
        await ctx.reply(`✅ Answer recorded for question ${i}`);

        // Check if all questions are answered
        const pending = state.getPendingQuestions();
        if (pending.length === 0) {
          await ctx.reply('All questions answered! Claude will continue.');
        } else {
          await ctx.reply(`${pending.length} question(s) remaining.`);
        }
      } else {
        await ctx.reply(`No question ${i} found or already answered.`);
      }
    });
  }

  // Handle plain text replies (answer to most recent question)
  bot.on('message:text', async (ctx) => {
    const text = ctx.message.text;

    // Skip if it's a command
    if (text.startsWith('/')) return;

    const pendingQuestions = state.getPendingQuestions();

    if (pendingQuestions.length === 0) {
      await ctx.reply(
        "No pending questions. Use /tasks to see your task list " +
        "or /status to check current status."
      );
      return;
    }

    // Answer the first pending question
    const question = pendingQuestions[0];
    state.answerQuestion(question.id, text);

    await ctx.reply(`✅ Answer recorded: "${text.substring(0, 50)}${text.length > 50 ? '...' : ''}"`);

    const remaining = state.getPendingQuestions();
    if (remaining.length === 0) {
      await ctx.reply('All questions answered! Claude will continue.');
    } else {
      await ctx.reply(`${remaining.length} question(s) remaining.`);
    }
  });
}

/**
 * Register bot commands with Telegram
 */
export async function registerCommands(bot: Bot): Promise<void> {
  await bot.api.setMyCommands([
    { command: 'tasks', description: 'List current tasks' },
    { command: 'status', description: 'Show active task status' },
    { command: 'skip', description: 'Skip current question (use default)' },
    { command: 'cancel', description: 'Cancel current task workflow' },
    { command: 'approve', description: 'Approve pending permission' },
    { command: 'deny', description: 'Deny pending permission' },
  ]);
}
