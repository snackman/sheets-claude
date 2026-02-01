import { Bot } from 'grammy';
import { setupCommands, registerCommands } from './commands.js';
import { getStateManager } from './state.js';
import { TelegramClient } from '../clients/telegram.js';

export class TelegramBot {
  private bot: Bot;
  private client: TelegramClient;
  private chatId: string;
  private isRunning: boolean = false;

  constructor(token: string, chatId: string) {
    this.bot = new Bot(token);
    this.client = new TelegramClient(token, chatId);
    this.chatId = chatId;

    // Set up command handlers
    setupCommands(this.bot, chatId);
  }

  async start(): Promise<void> {
    if (this.isRunning) return;

    try {
      // Register commands with Telegram
      await registerCommands(this.bot);

      // Start bot in background (non-blocking)
      this.bot.start({
        onStart: () => {
          this.isRunning = true;
        },
      });

      // Clean up old state
      const state = getStateManager();
      state.cleanupOld();
    } catch (error) {
      console.error('Failed to start Telegram bot:', error);
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (!this.isRunning) return;

    await this.bot.stop();
    this.isRunning = false;
  }

  // Send a message to the user
  async sendMessage(text: string): Promise<void> {
    await this.client.sendMessage(text);
  }

  // Send clarifying questions and wait for answers
  async askQuestions(
    taskDescription: string,
    questions: string[],
    timeoutMs: number = 300000 // 5 minutes
  ): Promise<Map<string, string>> {
    const state = getStateManager();

    // Clear any old questions for this task
    state.clearQuestions(taskDescription);

    // Add questions to state
    const questionIds: string[] = [];
    for (const q of questions) {
      const id = state.addQuestion(taskDescription, q);
      questionIds.push(id);
    }

    // Send questions via Telegram
    let message = `📋 *Task:* ${taskDescription}\n\n`;
    message += `I have some questions before starting:\n\n`;

    questions.forEach((q, i) => {
      message += `${i + 1}️⃣ ${q}\n   Reply: /${i + 1} your answer\n\n`;
    });

    message += `Type /skip to use defaults, /cancel to abort`;

    await this.client.sendMessage(message);

    // Poll for answers
    const startTime = Date.now();
    const pollInterval = 2000; // 2 seconds

    while (Date.now() - startTime < timeoutMs) {
      state.refresh();

      // Check if all questions are answered
      const pending = state.getPendingQuestions();
      if (pending.length === 0) {
        // All answered
        const answers = new Map<string, string>();
        for (let i = 0; i < questions.length; i++) {
          const answered = state.getAnsweredQuestions().find(
            q => q.id === questionIds[i]
          );
          if (answered?.answer) {
            answers.set(questions[i], answered.answer);
          }
        }
        return answers;
      }

      // Wait before next poll
      await new Promise(resolve => setTimeout(resolve, pollInterval));
    }

    // Timeout - return whatever we have
    const answers = new Map<string, string>();
    for (let i = 0; i < questions.length; i++) {
      const answered = state.getAnsweredQuestions().find(
        q => q.id === questionIds[i]
      );
      if (answered?.answer) {
        answers.set(questions[i], answered.answer);
      }
    }

    return answers;
  }

  // Request permission and wait for response
  async requestPermission(
    tool: string,
    description: string,
    timeoutMs: number = 300000 // 5 minutes
  ): Promise<boolean> {
    const state = getStateManager();
    const currentTask = state.getCurrentTask();

    const permissionId = state.addPermission(
      tool,
      { description },
      process.cwd(),
      currentTask?.taskId
    );

    // Send permission request
    let message = `⚠️ *Permission Request*\n\n`;
    message += `Claude wants to run:\n\`${description}\`\n\n`;

    if (currentTask) {
      message += `📋 Task: ${currentTask.description}\n`;
    }

    message += `\nReply /approve or /deny`;

    await this.client.sendMessage(message);

    // Poll for response
    const startTime = Date.now();
    const pollInterval = 2000;

    while (Date.now() - startTime < timeoutMs) {
      state.refresh();
      const permission = state.getPermission(permissionId);

      if (!permission || permission.status === 'denied') {
        return false;
      }

      if (permission.status === 'approved') {
        return true;
      }

      await new Promise(resolve => setTimeout(resolve, pollInterval));
    }

    // Timeout - deny by default
    return false;
  }

  // Send task list
  async sendTaskList(
    tasks: Array<{
      task: string;
      priority: string;
      stage: string;
      priorityScore: number;
    }>
  ): Promise<void> {
    await this.client.sendTaskList(tasks);
  }

  // Send current status
  async sendStatus(): Promise<void> {
    const state = getStateManager();
    await this.client.sendStatus(state.getCurrentTask());
  }

  // Set current task
  setCurrentTask(taskId: string, description: string): void {
    const state = getStateManager();
    state.setCurrentTask({ taskId, description });
  }

  // Update current task with branch
  updateCurrentTaskBranch(branch: string): void {
    const state = getStateManager();
    state.updateCurrentTask({ branch });
  }

  // Update current task with PR number
  updateCurrentTaskPR(prNumber: number): void {
    const state = getStateManager();
    state.updateCurrentTask({ prNumber });
  }

  // Clear current task
  clearCurrentTask(): void {
    const state = getStateManager();
    state.clearCurrentTask();
  }

  // Get the underlying client for direct messaging
  getClient(): TelegramClient {
    return this.client;
  }
}
