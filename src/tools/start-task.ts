import { z } from 'zod';
import { TelegramBot } from '../telegram/bot.js';
import { SheetsClient } from '../clients/sheets.js';
import { GitHubClient } from '../clients/github.js';
import { parseTaskTable, findTask } from '../parser/task-table.js';
import { loadProjectConfig, getEffectiveConfig } from '../config.js';

// Tool definition for MCP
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

// Input schema for validation
const InputSchema = z.object({
  task_id: z.string(),
  member_id: z.string().optional(),
  branch_prefix: z.string().default('task/'),
});

/**
 * Create a branch-safe slug from task name
 */
function createBranchSlug(taskName: string): string {
  return taskName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .substring(0, 40);
}

/**
 * Handle start_task tool call
 */
export async function handleStartTask(
  args: unknown,
  telegramBot: TelegramBot | null
): Promise<{ content: Array<{ type: 'text'; text: string }> }> {
  const input = InputSchema.parse(args || {});

  try {
    // Get configuration
    const { global, project, memberId: configMemberId } = getEffectiveConfig();
    const memberId = input.member_id || configMemberId;

    if (!project?.sheet_url) {
      return {
        content: [
          {
            type: 'text',
            text: 'Error: No sheet URL configured. Create .sheets-claude.json with sheet_url.',
          },
        ],
      };
    }

    // Get task from sheet
    const sheetsClient = new SheetsClient(project.sheet_url);
    const table = await sheetsClient.fetchViaGViz();
    const tasks = parseTaskTable(table);
    const task = findTask(tasks, input.task_id);

    if (!task) {
      return {
        content: [
          {
            type: 'text',
            text: `Error: Task "${input.task_id}" not found in the sheet.`,
          },
        ],
      };
    }

    // Check if task is already in progress
    if (['doing', 'in progress', 'in-progress', 'wip'].includes(task.stage.toLowerCase())) {
      return {
        content: [
          {
            type: 'text',
            text: `Warning: Task "${task.task}" is already in progress (stage: ${task.stage}).`,
          },
        ],
      };
    }

    // Create branch name
    const branchPrefix = project.branch_prefix || input.branch_prefix;
    const slug = createBranchSlug(task.task);
    const branchName = `${branchPrefix}${task.id}-${slug}`.substring(0, 100);

    // Initialize GitHub client
    const github = new GitHubClient();

    // Check for uncommitted changes
    if (github.hasUncommittedChanges()) {
      return {
        content: [
          {
            type: 'text',
            text: 'Error: You have uncommitted changes. Please commit or stash them before starting a new task.',
          },
        ],
      };
    }

    // Create and checkout branch
    github.fetchRemote();

    try {
      // Try to create branch on remote
      await github.createBranch(branchName);
      github.fetchRemote();
      github.checkoutBranch(branchName);
    } catch (error) {
      // Branch might already exist locally, try checkout
      try {
        github.checkoutBranch(branchName, true);
      } catch {
        return {
          content: [
            {
              type: 'text',
              text: `Error creating branch: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        };
      }
    }

    // Look up the actual row number by TaskID
    const rowIndex = await sheetsClient.findRowByTaskId(task.id);
    if (!rowIndex) {
      return {
        content: [
          {
            type: 'text',
            text: `Error: Could not find row for TaskID "${task.id}". The task may need a TaskID assigned.`,
          },
        ],
      };
    }

    // Update sheet: set stage to "doing" and lead ID if provided
    await sheetsClient.updateTaskStage(rowIndex, 'doing');

    if (memberId) {
      await sheetsClient.updateTaskLeadId(rowIndex, memberId);
    }

    // Add note about starting
    await sheetsClient.appendTaskNotes(rowIndex, `Started work on branch: ${branchName}`);

    // Update Telegram state if available
    if (telegramBot) {
      telegramBot.setCurrentTask(task.id, task.task);
      telegramBot.updateCurrentTaskBranch(branchName);

      await telegramBot.sendMessage(
        `🚀 *Task Started*\n\n` +
        `**Task:** ${task.task}\n` +
        `**Branch:** \`${branchName}\`\n` +
        `**ID:** ${task.id}`
      );
    }

    // Format response
    let output = `# Task Started\n\n`;
    output += `**Task:** ${task.task}\n`;
    output += `**ID:** ${task.id}\n`;
    output += `**Branch:** \`${branchName}\`\n`;
    output += `**Stage:** doing\n`;

    if (memberId) {
      output += `**Assigned to:** ${memberId}\n`;
    }

    output += `\n## Next Steps\n\n`;
    output += `1. Implement the task\n`;
    output += `2. Commit your changes\n`;
    output += `3. Use \`complete_task\` to create a PR and get a preview URL\n`;

    output += `\n## Task Details\n\n`;
    if (task.notes) {
      output += `**Notes:** ${task.notes}\n`;
    }
    if (task.tags.length > 0) {
      output += `**Tags:** ${task.tags.join(', ')}\n`;
    }
    if (task.due) {
      output += `**Due:** ${task.due}\n`;
    }
    if (task.priority) {
      output += `**Priority:** ${task.priority}\n`;
    }

    // Include JSON for programmatic use
    output += `\n---\n\n`;
    output += `## JSON Data\n\n`;
    output += '```json\n';
    output += JSON.stringify(
      {
        task_id: task.id,
        task: task.task,
        branch: branchName,
        stage: 'doing',
        member_id: memberId || null,
      },
      null,
      2
    );
    output += '\n```';

    return {
      content: [{ type: 'text', text: output }],
    };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    return {
      content: [{ type: 'text', text: `Error: ${errorMsg}` }],
    };
  }
}
