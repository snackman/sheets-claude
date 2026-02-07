import { z } from 'zod';
import { SheetsClient } from '../clients/sheets.js';
import { parseTaskTable, findTask } from '../parser/task-table.js';
import { loadProjectConfig } from '../config.js';

// Canonical stage values matching Google Sheets dropdown options
export const CANONICAL_STAGES = ['To Do', 'Doing', 'Stuck', 'Test', 'Done', 'Skip'] as const;

// Standard stage values (maps input variations to canonical form)
export const STAGE_MAPPINGS: Record<string, string> = {
  // To Do variations
  'to do': 'To Do',
  'todo': 'To Do',
  'to-do': 'To Do',
  'pending': 'To Do',
  // Doing variations
  'doing': 'Doing',
  'in progress': 'Doing',
  'in-progress': 'Doing',
  'wip': 'Doing',
  'working': 'Doing',
  // Stuck variations
  'stuck': 'Stuck',
  'blocked': 'Stuck',
  'waiting': 'Stuck',
  'on hold': 'Stuck',
  // Test variations
  'test': 'Test',
  'testing': 'Test',
  'review': 'Test',
  'qa': 'Test',
  // Done variations
  'done': 'Done',
  'complete': 'Done',
  'completed': 'Done',
  'finished': 'Done',
  // Skip variations
  'skip': 'Skip',
  'skipped': 'Skip',
  'wont do': 'Skip',
  "won't do": 'Skip',
  'cancelled': 'Skip',
  'canceled': 'Skip',
};

/**
 * Normalize stage value to match Google Sheets dropdown options
 */
export function normalizeStage(stage: string): string {
  const lower = stage.toLowerCase().trim();
  return STAGE_MAPPINGS[lower] || stage; // Return original if no mapping found
}

// Tool definition for MCP
export const updateTaskStatusTool = {
  name: 'update_task_status',
  description: `Manually update a task's status in the Google Sheet.

Use this to:
- Update a task's stage (To Do, Doing, Stuck, Test, Done, Skip)
- Add notes to a task

Stage values are auto-normalized (e.g., "done" → "Done", "todo" → "To Do", "blocked" → "Stuck")`,
  inputSchema: {
    type: 'object' as const,
    properties: {
      task_id: {
        type: 'string',
        description: 'The TaskID (UUID) to update',
      },
      stage: {
        type: 'string',
        description: 'New stage: To Do, Doing, Stuck, Test, Done, or Skip (auto-normalized)',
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

    const updates: string[] = [];
    let finalStage = task.stage;

    // Update stage if provided
    if (input.stage) {
      finalStage = normalizeStage(input.stage);
      await sheetsClient.updateTaskStage(rowIndex, finalStage);
      updates.push(`Stage: ${task.stage} → ${finalStage}`);
    }

    // Append notes if provided
    if (input.notes) {
      await sheetsClient.appendTaskNotes(rowIndex, input.notes);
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
        task: task.task,
        stage: finalStage,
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
