import { z } from 'zod';
import { SheetsClient } from '../clients/sheets.js';
import { parseTaskTable, findTask } from '../parser/task-table.js';
import { loadProjectConfig } from '../config.js';

// Tool definition for MCP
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

// Input schema for validation
const InputSchema = z.object({
  task_id: z.string(),
  stage: z.string().optional(),
  notes: z.string().optional(),
});

/**
 * Handle update_task_status tool call
 */
export async function handleUpdateTaskStatus(
  args: unknown
): Promise<{ content: Array<{ type: 'text'; text: string }> }> {
  const input = InputSchema.parse(args || {});

  // Validate that at least one update is requested
  if (!input.stage && !input.notes) {
    return {
      content: [
        {
          type: 'text',
          text: 'Error: Please provide either stage or notes to update.',
        },
      ],
    };
  }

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

    const updates: string[] = [];

    // Update stage if provided
    if (input.stage) {
      await sheetsClient.updateTaskStage(task.rowIndex, input.stage);
      updates.push(`Stage: ${task.stage} → ${input.stage}`);
    }

    // Append notes if provided
    if (input.notes) {
      await sheetsClient.appendTaskNotes(task.rowIndex, input.notes);
      updates.push(`Notes: Added "${input.notes.substring(0, 50)}${input.notes.length > 50 ? '...' : ''}"`);
    }

    // Format response
    let output = `# Task Updated\n\n`;
    output += `**Task:** ${task.task}\n`;
    output += `**ID:** ${task.id}\n\n`;

    output += `## Changes\n\n`;
    updates.forEach(u => {
      output += `- ${u}\n`;
    });

    // Include JSON for programmatic use
    output += `\n---\n\n`;
    output += `## JSON Data\n\n`;
    output += '```json\n';
    output += JSON.stringify(
      {
        task_id: task.id,
        row_index: task.rowIndex,
        task: task.task,
        stage: input.stage || task.stage,
        notes_added: input.notes || null,
        updated_at: new Date().toISOString(),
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
