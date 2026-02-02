import { z } from 'zod';
import { SheetsClient } from '../clients/sheets.js';
import { loadProjectConfig } from '../config.js';

// Tool definition for MCP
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

// Input schema for validation
const InputSchema = z.object({
  task: z.string().min(1, 'Task description is required'),
  priority: z.string().optional(),
  tags: z.array(z.string()).optional(),
  notes: z.string().optional(),
  due: z.string().optional(),
});

/**
 * Handle create_task tool call
 */
export async function handleCreateTask(
  args: unknown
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

    // Initialize sheets client
    const sheetsClient = new SheetsClient(projectConfig.sheet_url);

    // Generate a new TaskID
    const taskId = sheetsClient.createTaskId();

    // Format tags as comma-separated string
    const tagsString = input.tags?.join(', ') || '';

    // Append the new task row
    const result = await sheetsClient.appendTaskRow({
      taskId,
      task: input.task,
      stage: '', // Empty stage defaults to "To Do" behavior
      priority: input.priority || '',
      due: input.due || '',
      notes: input.notes || '',
      tags: tagsString,
    });

    // Format response
    let output = `# Task Created\n\n`;
    output += `**Task:** ${input.task}\n`;
    output += `**ID:** ${result.taskId}\n`;
    output += `**Row:** ${result.rowNumber}\n`;

    if (input.priority) {
      output += `**Priority:** ${input.priority}\n`;
    }
    if (input.due) {
      output += `**Due:** ${input.due}\n`;
    }
    if (input.tags && input.tags.length > 0) {
      output += `**Tags:** ${input.tags.join(', ')}\n`;
    }
    if (input.notes) {
      output += `**Notes:** ${input.notes}\n`;
    }

    output += `\n**Stage:** To Do (default)\n`;

    // Include JSON for programmatic use
    output += `\n---\n\n`;
    output += `## JSON Data\n\n`;
    output += '```json\n';
    output += JSON.stringify(
      {
        id: result.taskId,
        task: input.task,
        stage: 'To Do',
        priority: input.priority || null,
        due: input.due || null,
        tags: input.tags || [],
        notes: input.notes || null,
        row_number: result.rowNumber,
        created_at: new Date().toISOString(),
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
      content: [{ type: 'text', text: `Error creating task: ${errorMsg}` }],
    };
  }
}
