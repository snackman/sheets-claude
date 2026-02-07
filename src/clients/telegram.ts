import { Bot, Context } from 'grammy';
import {
  loadPendingState,
  savePendingState,
  PendingState,
} from '../config.js';

export interface TelegramMessage {
  messageId: number;
  text: string;
  chatId: string;
}

export class TelegramClient {
  private bot: Bot;
  private chatId: string;

  constructor(token: string, chatId: string) {
    this.bot = new Bot(token);
    this.chatId = chatId;
  }

  // Send a message to the configured chat
  async sendMessage(text: string): Promise<TelegramMessage> {
    // Log outgoing message (use stderr to avoid corrupting MCP stdio protocol)
    console.error(`[TG →] ${text.replace(/\n/g, ' ').substring(0, 100)}${text.length > 100 ? '...' : ''}`);

    const message = await this.bot.api.sendMessage(this.chatId, text, {
      parse_mode: 'Markdown',
    });

    return {
      messageId: message.message_id,
      text: message.text || '',
      chatId: String(message.chat.id),
    };
  }

  // Send a message with reply keyboard
  async sendQuestionWithOptions(
    question: string,
    options: string[]
  ): Promise<TelegramMessage> {
    const keyboard = options.map(opt => [{ text: opt }]);

    const message = await this.bot.api.sendMessage(this.chatId, question, {
      parse_mode: 'Markdown',
      reply_markup: {
        keyboard,
        one_time_keyboard: true,
        resize_keyboard: true,
      },
    });

    return {
      messageId: message.message_id,
      text: message.text || '',
      chatId: String(message.chat.id),
    };
  }

  // Send a permission request
  async sendPermissionRequest(
    tool: string,
    description: string,
    project?: string,
    taskId?: string
  ): Promise<string> {
    const state = loadPendingState();
    const permissionId = `perm_${Date.now()}`;

    state.permissions.push({
      id: permissionId,
      tool,
      input: { description },
      project,
      taskId,
      status: 'pending',
      timestamp: Date.now(),
    });
    savePendingState(state);

    let message = `⚠️ *Permission Request*\n\n`;
    message += `Claude wants to run:\n\`${description}\`\n\n`;

    if (project) {
      message += `📁 Project: ${project}\n`;
    }
    if (taskId) {
      message += `📋 Task: ${taskId}\n`;
    }

    message += `\nReply /approve or /deny`;

    await this.sendMessage(message);

    return permissionId;
  }

  // Send clarifying questions
  async sendClarifyingQuestions(
    taskDescription: string,
    questions: string[]
  ): Promise<string[]> {
    const state = loadPendingState();
    const questionIds: string[] = [];

    let message = `📋 *Task:* ${taskDescription}\n\n`;
    message += `I have some questions before starting:\n\n`;

    questions.forEach((q, i) => {
      const qId = `q_${Date.now()}_${i}`;
      questionIds.push(qId);

      state.questions.push({
        id: qId,
        taskId: taskDescription,
        question: q,
        timestamp: Date.now(),
      });

      message += `${i + 1}️⃣ ${q}\n   Reply: /${i + 1} your answer\n\n`;
    });

    message += `Type /skip to use defaults, /cancel to abort`;

    savePendingState(state);
    await this.sendMessage(message);

    return questionIds;
  }

  // Send task list
  async sendTaskList(
    tasks: Array<{ task: string; priority: string; stage: string; priorityScore: number }>
  ): Promise<void> {
    let message = `📋 *Current Tasks*\n\n`;

    const todoTasks = tasks.filter(t => t.stage === 'todo' || t.stage === '');
    const doingTasks = tasks.filter(t => t.stage === 'doing' || t.stage === 'in progress');

    if (doingTasks.length > 0) {
      message += `*🔄 In Progress:*\n`;
      doingTasks.forEach(t => {
        message += `• ${t.task}\n`;
      });
      message += `\n`;
    }

    if (todoTasks.length > 0) {
      message += `*📝 Todo (by priority):*\n`;
      todoTasks
        .sort((a, b) => b.priorityScore - a.priorityScore)
        .slice(0, 10)
        .forEach((t, i) => {
          message += `${i + 1}. ${t.task} (${t.priority || 'no priority'})\n`;
        });
    }

    if (todoTasks.length === 0 && doingTasks.length === 0) {
      message += `No pending tasks! 🎉`;
    }

    await this.sendMessage(message);
  }

  // Send current task status
  async sendStatus(currentTask: PendingState['currentTask']): Promise<void> {
    if (!currentTask) {
      await this.sendMessage(`No task currently being worked on.`);
      return;
    }

    let message = `📊 *Current Status*\n\n`;
    message += `*Task:* ${currentTask.description}\n`;
    message += `*ID:* ${currentTask.taskId}\n`;

    if (currentTask.branch) {
      message += `*Branch:* \`${currentTask.branch}\`\n`;
    }

    if (currentTask.prNumber) {
      message += `*PR:* #${currentTask.prNumber}\n`;
    }

    await this.sendMessage(message);
  }

  // Get the bot instance for command handling
  getBot(): Bot {
    return this.bot;
  }

  // Get chat ID
  getChatId(): string {
    return this.chatId;
  }
}
