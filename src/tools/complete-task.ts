import { z } from 'zod';
import { TelegramBot } from '../telegram/bot.js';
import { SheetsClient } from '../clients/sheets.js';
import { GitHubClient } from '../clients/github.js';
import { PreviewClient } from '../clients/preview.js';
import { parseTaskTable, findTask } from '../parser/task-table.js';
import { loadProjectConfig } from '../config.js';
import { getStateManager } from '../telegram/state.js';

// Tool definition for MCP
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

// Input schema for validation
const InputSchema = z.object({
  task_id: z.string(),
  commit_message: z.string(),
  pr_title: z.string().optional(),
  pr_body: z.string().optional(),
  wait_for_preview: z.boolean().default(true),
  preview_timeout_seconds: z.number().default(300),
});

/**
 * Handle complete_task tool call
 */
export async function handleCompleteTask(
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

    // Initialize clients
    const github = new GitHubClient();
    const preview = new PreviewClient();

    // Check if there are changes to commit
    if (!github.hasUncommittedChanges()) {
      return {
        content: [
          {
            type: 'text',
            text: 'No uncommitted changes to commit. Make sure you have changes staged.',
          },
        ],
      };
    }

    // Get current branch
    const branchName = github.getCurrentBranch();

    // Verify we're on a task branch
    const branchPrefix = projectConfig.branch_prefix || 'task/';
    if (!branchName.startsWith(branchPrefix)) {
      return {
        content: [
          {
            type: 'text',
            text: `Warning: Current branch "${branchName}" doesn't appear to be a task branch (expected prefix: ${branchPrefix}).`,
          },
        ],
      };
    }

    // Stage and commit changes
    github.stageAll();
    const commitSha = github.commit(input.commit_message);

    // Push to remote
    github.push(branchName, true);

    // Create pull request
    const prTitle = input.pr_title || input.commit_message;
    const prBody =
      input.pr_body ||
      `## Task\n\n${task.task}\n\n## Changes\n\n${input.commit_message}\n\n---\n_Task ID: ${task.id}_`;

    const pr = await github.createPullRequest(prTitle, prBody, branchName);

    // Update state
    const state = getStateManager();
    state.updateCurrentTask({ prNumber: pr.number });

    if (telegramBot) {
      telegramBot.updateCurrentTaskPR(pr.number);
    }

    // Wait for preview if requested
    let previewUrl: string | null = null;

    if (input.wait_for_preview) {
      const deployment = await preview.waitForPreview(
        branchName,
        input.preview_timeout_seconds * 1000
      );

      if (deployment) {
        previewUrl = deployment.url;
      } else {
        // Try to generate expected URL
        previewUrl = preview.generateVercelPreviewUrl(branchName);
      }
    }

    // Add note to sheet
    await sheetsClient.appendTaskNotes(
      rowIndex,
      `PR created: #${pr.number}${previewUrl ? ` | Preview: ${previewUrl}` : ''}`
    );

    // Notify via Telegram
    if (telegramBot) {
      let message = `✅ *Task Complete - Ready for Review*\n\n`;
      message += `**Task:** ${task.task}\n`;
      message += `**PR:** [#${pr.number}](${pr.url})\n`;

      if (previewUrl) {
        message += `**Preview:** [View Preview](${previewUrl})\n`;
      }

      message += `\nReply to confirm merge or request changes.`;

      await telegramBot.sendMessage(message);
    }

    // Format response
    let output = `# Task Completed - PR Created\n\n`;
    output += `**Task:** ${task.task}\n`;
    output += `**ID:** ${task.id}\n`;
    output += `**Branch:** \`${branchName}\`\n`;
    output += `**Commit:** \`${commitSha.substring(0, 7)}\`\n\n`;

    output += `## Pull Request\n\n`;
    output += `**Number:** #${pr.number}\n`;
    output += `**Title:** ${pr.title}\n`;
    output += `**URL:** ${pr.url}\n`;
    output += `**Base:** ${pr.baseBranch} ← ${pr.headBranch}\n\n`;

    if (previewUrl) {
      output += `## Preview Deployment\n\n`;
      output += `**URL:** ${previewUrl}\n\n`;
    } else if (input.wait_for_preview) {
      output += `## Preview Deployment\n\n`;
      output += `_Preview deployment not ready yet. Check the PR for deployment status._\n\n`;
    }

    output += `## Next Steps\n\n`;
    output += `1. Review the preview deployment\n`;
    output += `2. Test the changes\n`;
    output += `3. Use \`confirm_and_merge\` to merge the PR and mark task as done\n`;

    // Include JSON for programmatic use
    output += `\n---\n\n`;
    output += `## JSON Data\n\n`;
    output += '```json\n';
    output += JSON.stringify(
      {
        task_id: task.id,
        task: task.task,
        branch: branchName,
        commit: commitSha,
        pr: {
          number: pr.number,
          title: pr.title,
          url: pr.url,
          state: pr.state,
        },
        preview_url: previewUrl,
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
