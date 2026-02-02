import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

import { getProjectTasksTool, handleGetProjectTasks } from './tools/get-tasks.js';
import { askClarifyingQuestionsTool, handleAskClarifyingQuestions } from './tools/clarify.js';
import { startTaskTool, handleStartTask } from './tools/start-task.js';
import { completeTaskTool, handleCompleteTask } from './tools/complete-task.js';
import { mergeTaskTool, handleMergeTask } from './tools/merge-task.js';
import { updateTaskStatusTool, handleUpdateTaskStatus } from './tools/update-status.js';
import { createTaskTool, handleCreateTask } from './tools/create-task.js';
import { TelegramBot } from './telegram/bot.js';
import { loadGlobalConfig } from './config.js';

export class SheetsClaude {
  private server: Server;
  private telegramBot: TelegramBot | null = null;

  constructor() {
    this.server = new Server(
      {
        name: 'sheets-claude',
        version: '1.0.0',
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    this.setupHandlers();
  }

  private setupHandlers(): void {
    // List available tools
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: [
          getProjectTasksTool,
          askClarifyingQuestionsTool,
          startTaskTool,
          completeTaskTool,
          mergeTaskTool,
          updateTaskStatusTool,
          createTaskTool,
        ],
      };
    });

    // Handle tool calls
    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      try {
        switch (name) {
          case 'get_project_tasks':
            return await handleGetProjectTasks(args);
          case 'ask_clarifying_questions':
            return await handleAskClarifyingQuestions(args, this.telegramBot);
          case 'start_task':
            return await handleStartTask(args, this.telegramBot);
          case 'complete_task':
            return await handleCompleteTask(args, this.telegramBot);
          case 'confirm_and_merge':
            return await handleMergeTask(args, this.telegramBot);
          case 'update_task_status':
            return await handleUpdateTaskStatus(args);
          case 'create_task':
            return await handleCreateTask(args);
          default:
            return {
              content: [
                {
                  type: 'text',
                  text: `Unknown tool: ${name}`,
                },
              ],
              isError: true,
            };
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        return {
          content: [
            {
              type: 'text',
              text: `Error: ${errorMessage}`,
            },
          ],
          isError: true,
        };
      }
    });
  }

  async start(): Promise<void> {
    // Initialize Telegram bot if configured
    const config = loadGlobalConfig();
    if (config.telegram?.botToken && config.telegram?.chatId) {
      this.telegramBot = new TelegramBot(
        config.telegram.botToken,
        config.telegram.chatId
      );
      await this.telegramBot.start();
    }

    // Start MCP server
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
  }

  async stop(): Promise<void> {
    if (this.telegramBot) {
      await this.telegramBot.stop();
    }
    await this.server.close();
  }
}
