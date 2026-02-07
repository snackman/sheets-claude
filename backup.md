# MCP Implementation Backup

This file contains the original MCP server implementation before the CLI refactor.
Created: 2024-02-04

## Architecture Overview

The original implementation used MCP (Model Context Protocol) with stdio transport:
- `src/server.ts` - MCP server setup with StdioServerTransport
- `src/tools/*.ts` - Tool handlers returning MCP format `{ content: [{ type: 'text', text: ... }] }`
- Entry via `src/index.ts` default case (no command = run as MCP server)

## MCP Server (src/server.ts)

```typescript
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
```

## MCP Tool Format

Each tool handler returned MCP-format responses:

```typescript
export async function handleSomeTool(
  args: unknown
): Promise<{ content: Array<{ type: 'text'; text: string }> }> {
  // ... logic ...
  return {
    content: [{ type: 'text', text: output }],
  };
}
```

## Tool Definitions

### get_project_tasks
```typescript
export const getProjectTasksTool = {
  name: 'get_project_tasks',
  description: `Reads and prioritizes all tasks from the project's Google Sheet.

Returns a prioritized task list with computed scores based on:
- Importance (from priority column): P1=10, P2=7, P3=4, P4=1
- Urgency: +10 for due within 3 days, +5 for within 7 days

Each task includes: id, task, stage, priority, due, lead, notes, tags, priority_score`,
  inputSchema: {
    type: 'object' as const,
    properties: {
      sheet_url: {
        type: 'string',
        description: 'Override sheet URL; otherwise reads from project config',
      },
      include_done: {
        type: 'boolean',
        description: 'Include completed tasks (default: false)',
        default: false,
      },
      include_in_progress: {
        type: 'boolean',
        description: 'Include in-progress tasks (default: true)',
        default: true,
      },
    },
    required: [],
  },
};
```

### start_task
```typescript
export const startTaskTool = {
  name: 'start_task',
  description: `Claims a task and creates a feature branch.

Actions performed:
1. Updates the Google Sheet: sets Lead ID, changes Stage to "doing"
2. Creates a git branch: task/{task-id}-{slug}
3. Checks out the new branch locally

Returns the branch name and task context.`,
  inputSchema: {
    type: 'object' as const,
    properties: {
      task_id: {
        type: 'string',
        description: 'The task ID or row index to start',
      },
      member_id: {
        type: 'string',
        description: 'Your member ID for sheet tracking (optional if configured globally)',
      },
      branch_prefix: {
        type: 'string',
        description: 'Branch prefix (default: "task/")',
        default: 'task/',
      },
    },
    required: ['task_id'],
  },
};
```

### complete_task
```typescript
export const completeTaskTool = {
  name: 'complete_task',
  description: `Pushes changes and creates a preview deployment.

Actions performed:
1. Commits and pushes changes to the feature branch
2. Creates a Pull Request targeting main
3. Waits for preview deployment URL (Vercel/GitHub Pages)
4. Returns the preview URL for review

The task will remain in "doing" stage until confirmed and merged.`,
  inputSchema: {
    type: 'object' as const,
    properties: {
      task_id: {
        type: 'string',
        description: 'The task ID being completed',
      },
      commit_message: {
        type: 'string',
        description: 'Commit message for the changes',
      },
      pr_title: {
        type: 'string',
        description: 'Pull request title (optional, defaults to commit message)',
      },
      pr_body: {
        type: 'string',
        description: 'Pull request body/description',
      },
      wait_for_preview: {
        type: 'boolean',
        description: 'Whether to wait for preview deployment (default: true)',
        default: true,
      },
      preview_timeout_seconds: {
        type: 'number',
        description: 'How long to wait for preview (default: 300 = 5 minutes)',
        default: 300,
      },
    },
    required: ['task_id', 'commit_message'],
  },
};
```

### confirm_and_merge
```typescript
export const mergeTaskTool = {
  name: 'confirm_and_merge',
  description: `Merges the PR after user confirms the preview looks good.

Actions performed:
1. Merges the Pull Request to main
2. Updates the Google Sheet: changes Stage to "done"
3. Cleans up the task state

Use this after the user has reviewed the preview deployment.`,
  inputSchema: {
    type: 'object' as const,
    properties: {
      task_id: {
        type: 'string',
        description: 'The task ID to finalize',
      },
      pr_number: {
        type: 'number',
        description: 'The PR number to merge',
      },
      merge_method: {
        type: 'string',
        enum: ['merge', 'squash', 'rebase'],
        description: 'How to merge the PR (default: squash)',
        default: 'squash',
      },
    },
    required: ['task_id', 'pr_number'],
  },
};
```

### update_task_status
```typescript
export const updateTaskStatusTool = {
  name: 'update_task_status',
  description: `Manually update a task's status in the Google Sheet.

Use this to:
- Update a task's stage (todo, doing, done, etc.)
- Add notes to a task
- Mark a task as blocked or cancelled`,
  inputSchema: {
    type: 'object' as const,
    properties: {
      task_id: {
        type: 'string',
        description: 'The task ID or row index to update',
      },
      stage: {
        type: 'string',
        description: 'New stage value (e.g., "todo", "doing", "done", "blocked")',
      },
      notes: {
        type: 'string',
        description: 'Notes to append to the task',
      },
    },
    required: ['task_id'],
  },
};
```

### create_task
```typescript
export const createTaskTool = {
  name: 'create_task',
  description: `Creates a new task in the Google Sheet.

Adds a new row to the Tasks table with:
- A randomly generated pizza-themed TaskID (e.g., "pepperoni-12345")
- Stage set to empty (defaults to "To Do" behavior)
- Optional priority, tags, and notes

Returns the created task with its generated ID.`,
  inputSchema: {
    type: 'object' as const,
    properties: {
      task: {
        type: 'string',
        description: 'The task description (required)',
      },
      priority: {
        type: 'string',
        description: 'Priority level (e.g., "P1", "P2", "High", "Medium")',
      },
      tags: {
        type: 'array',
        items: { type: 'string' },
        description: 'Tags/labels for the task',
      },
      notes: {
        type: 'string',
        description: 'Additional notes for the task',
      },
      due: {
        type: 'string',
        description: 'Due date for the task (e.g., "2024-12-31")',
      },
    },
    required: ['task'],
  },
};
```

### ask_clarifying_questions
```typescript
export const askClarifyingQuestionsTool = {
  name: 'ask_clarifying_questions',
  description: `Analyzes a task and sends targeted clarifying questions to the user via Telegram.
Waits for the user's replies before continuing.

The tool will:
1. Read the task description from the sheet
2. Generate 2-4 specific questions about ambiguities, missing requirements, or edge cases
3. Send questions to Telegram and wait for replies
4. Return the answers when all questions are answered

Question categories:
- Requirements: "Should X also handle Y case?"
- UX/Design: "How should the error state look?"
- Technical: "Should this use the existing Z pattern or new approach?"
- Scope: "Is feature A in scope or a follow-up?"`,
  inputSchema: {
    type: 'object' as const,
    properties: {
      task_id: {
        type: 'string',
        description: 'The task ID or row index to clarify',
      },
      questions: {
        type: 'array',
        items: { type: 'string' },
        description: 'Specific questions to ask. If not provided, will use task context to generate questions.',
      },
      timeout_seconds: {
        type: 'number',
        description: 'How long to wait for answers (default: 300 = 5 minutes)',
        default: 300,
      },
    },
    required: ['task_id'],
  },
};
```

## MCP Registration

To restore MCP functionality, register with Claude Code:

```bash
claude mcp add sheets-claude -- node C:/path/to/sheets-claude/dist/index.js
```

## Entry Point (src/index.ts) - MCP Mode

```typescript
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
```

## Why We Moved Away from MCP

1. **Single connection limitation** - stdio transport only supports one client at a time
2. **Background agents can't connect** - Task tool spawns separate Claude processes without MCP inheritance
3. **Multi-worktree workflow** - Parallel agents in different directories need independent access
4. **Complexity** - MCP adds overhead for simple CRUD operations

## Restoring MCP

If needed, the MCP implementation can be restored by:
1. Reinstating `src/server.ts`
2. Reverting tool handlers to return MCP format
3. Adding MCP entry point back to `src/index.ts`
4. Running `claude mcp add sheets-claude -- node /path/to/dist/index.js`
