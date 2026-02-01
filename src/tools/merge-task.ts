import { z } from 'zod';
import { TelegramBot } from '../telegram/bot.js';
import { SheetsClient } from '../clients/sheets.js';
import { GitHubClient } from '../clients/github.js';
import { parseTaskTable, findTask } from '../parser/task-table.js';
import { loadProjectConfig } from '../config.js';
import { getStateManager } from '../telegram/state.js';

// Tool definition for MCP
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

// Input schema for validation
const InputSchema = z.object({
  task_id: z.string(),
  pr_number: z.number(),
  merge_method: z.enum(['merge', 'squash', 'rebase']).default('squash'),
});

/**
 * Handle confirm_and_merge tool call
 */
export async function handleMergeTask(
  args: unknown,
  telegramBot: TelegramBot | null
): Promise<{ content: Array<{ type: 'text'; text: string }> }> {
  const input = InputSchema.parse(args || {});

  try {
    // Get configuration
    const projectConfig = loadProjectConfig();

    if (!projectConfig?.sheet_url) {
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
    const sheetsClient = new SheetsClient(projectConfig.sheet_url);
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

    // Initialize GitHub client
    const github = new GitHubClient();

    // Get PR details to verify
    const pr = await github.getPullRequest(input.pr_number);

    if (pr.state !== 'open') {
      return {
        content: [
          {
            type: 'text',
            text: `Error: PR #${input.pr_number} is not open (state: ${pr.state}).`,
          },
        ],
      };
    }

    // Merge the PR
    await github.mergePullRequest(input.pr_number, input.merge_method);

    // Update sheet: set stage to "done"
    await sheetsClient.updateTaskStage(rowIndex, 'done');

    // Add completion note
    await sheetsClient.appendTaskNotes(
      rowIndex,
      `Completed. PR #${input.pr_number} merged.`
    );

    // Clear state
    const state = getStateManager();
    state.clearCurrentTask();
    state.clearQuestions(task.id);

    // Notify via Telegram
    if (telegramBot) {
      telegramBot.clearCurrentTask();

      await telegramBot.sendMessage(
        `🎉 *Task Completed!*\n\n` +
        `**Task:** ${task.task}\n` +
        `**PR:** #${input.pr_number} merged\n` +
        `**Status:** Done\n\n` +
        `Great work! The task has been marked as complete.`
      );
    }

    // Switch back to main branch
    try {
      const defaultBranch = await github.getDefaultBranch();
      github.fetchRemote();
      github.checkoutBranch(defaultBranch);
    } catch {
      // Non-fatal if we can't switch branches
    }

    // Format response
    let output = `# Task Merged and Completed\n\n`;
    output += `**Task:** ${task.task}\n`;
    output += `**ID:** ${task.id}\n`;
    output += `**PR:** #${input.pr_number}\n`;
    output += `**Merge Method:** ${input.merge_method}\n`;
    output += `**Status:** Done ✅\n\n`;

    output += `## Summary\n\n`;
    output += `- ✅ PR merged to ${pr.baseBranch}\n`;
    output += `- ✅ Sheet updated to "done"\n`;
    output += `- ✅ Task state cleared\n`;

    output += `\n## Next Task\n\n`;
    output += `Use \`get_project_tasks\` to see the next prioritized task.\n`;

    // Include JSON for programmatic use
    output += `\n---\n\n`;
    output += `## JSON Data\n\n`;
    output += '```json\n';
    output += JSON.stringify(
      {
        task_id: task.id,
        task: task.task,
        pr_number: input.pr_number,
        merge_method: input.merge_method,
        stage: 'done',
        completed_at: new Date().toISOString(),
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
