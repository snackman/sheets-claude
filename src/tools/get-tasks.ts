import { z } from 'zod';
import { SheetsClient } from '../clients/sheets.js';
import { parseTaskTable, getTodoTasks, ParsedTask } from '../parser/task-table.js';
import { loadProjectConfig } from '../config.js';

// Tool definition for MCP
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

// Input schema for validation
const InputSchema = z.object({
  sheet_url: z.string().url().optional(),
  include_done: z.boolean().default(false),
  include_in_progress: z.boolean().default(true),
});

export interface PrioritizedTask extends ParsedTask {
  priorityScore: number;
  urgencyBonus: number;
  difficultyScore?: number;
  difficultyReasoning?: string;
}

/**
 * Calculate urgency bonus based on due date
 */
function calculateUrgencyBonus(dueDate: Date | null): number {
  if (!dueDate) return 0;

  const now = new Date();
  const diffDays = Math.ceil(
    (dueDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)
  );

  if (diffDays < 0) return 15; // Overdue
  if (diffDays <= 3) return 10; // Due within 3 days
  if (diffDays <= 7) return 5; // Due within 7 days
  return 0;
}

/**
 * Calculate overall priority score
 *
 * score = (importance × 0.4) + (ease × 0.4) + (urgency × 0.2)
 *
 * Since we don't have AI difficulty scoring here, we use:
 * - importance: from priority column (1-10)
 * - ease: default to 5 (medium difficulty)
 * - urgency: bonus for upcoming due dates
 */
function calculatePriorityScore(task: ParsedTask): number {
  const importance = task.priorityValue; // 1-10
  const ease = 5; // Default medium ease (would be 10 - difficulty with AI scoring)
  const urgencyBonus = calculateUrgencyBonus(task.dueDate);

  // Weighted score
  const score = importance * 0.4 + ease * 0.4 + urgencyBonus * 0.2;

  return Math.round(score * 10) / 10; // Round to 1 decimal
}

/**
 * Handle get_project_tasks tool call
 */
export async function handleGetProjectTasks(
  args: unknown
): Promise<{ content: Array<{ type: 'text'; text: string }> }> {
  const input = InputSchema.parse(args || {});

  // Get sheet URL from input or project config
  const projectConfig = loadProjectConfig();
  const sheetUrl = input.sheet_url || projectConfig?.sheet_url;

  if (!sheetUrl) {
    return {
      content: [
        {
          type: 'text',
          text: 'Error: No sheet URL configured. Either pass sheet_url or create .sheets-claude.json with sheet_url.',
        },
      ],
    };
  }

  try {
    const sheetsClient = new SheetsClient(sheetUrl);

    // Auto-populate missing TaskIDs before fetching tasks
    // This ensures all tasks have stable identifiers for updates
    // If TaskID column doesn't exist, it will be created automatically
    let taskIdColumnCreated = false;
    try {
      const { added, rows, columnCreated } = await sheetsClient.populateMissingTaskIds();
      taskIdColumnCreated = columnCreated || false;
      if (columnCreated) {
        console.error(`[get_project_tasks] Created TaskID column in sheet`);
      }
      if (added > 0) {
        console.error(`[get_project_tasks] Generated ${added} TaskIDs for rows: ${rows.join(', ')}`);
      }
    } catch (e) {
      // Non-fatal: continue even if we can't populate TaskIDs (might not have write access)
      console.error(`[get_project_tasks] Could not auto-populate TaskIDs: ${e}`);
    }

    const table = await sheetsClient.fetchViaGViz();
    let tasks = parseTaskTable(table);

    // Filter by stage - exclude done and skip by default
    if (!input.include_done) {
      tasks = tasks.filter(t => {
        const stage = t.stage.toLowerCase();
        return !['done', 'completed', 'finished', 'closed', 'skip', 'skipped'].includes(stage);
      });
    }

    if (!input.include_in_progress) {
      tasks = tasks.filter(t => {
        const stage = t.stage.toLowerCase();
        return !['doing', 'in progress', 'in-progress', 'wip'].includes(stage);
      });
    }

    // Calculate priority scores and sort
    const prioritizedTasks: PrioritizedTask[] = tasks.map(task => ({
      ...task,
      urgencyBonus: calculateUrgencyBonus(task.dueDate),
      priorityScore: calculatePriorityScore(task),
    }));

    // Sort by priority score (descending)
    prioritizedTasks.sort((a, b) => b.priorityScore - a.priorityScore);

    // Format output
    const todoTasks = prioritizedTasks.filter(
      t => !['doing', 'in progress', 'in-progress', 'wip'].includes(t.stage.toLowerCase())
    );
    const inProgressTasks = prioritizedTasks.filter(
      t => ['doing', 'in progress', 'in-progress', 'wip'].includes(t.stage.toLowerCase())
    );

    let output = `# Project Tasks\n\n`;
    output += `Found ${prioritizedTasks.length} tasks total.\n\n`;

    if (inProgressTasks.length > 0) {
      output += `## In Progress (${inProgressTasks.length})\n\n`;
      inProgressTasks.forEach(t => {
        output += `- **${t.task}**\n`;
        output += `  - ID: ${t.id}\n`;
        output += `  - Lead: ${t.lead || 'Unassigned'}\n`;
        if (t.notes) output += `  - Notes: ${t.notes}\n`;
        output += `\n`;
      });
    }

    if (todoTasks.length > 0) {
      output += `## Todo (by priority score)\n\n`;
      todoTasks.forEach((t, i) => {
        output += `${i + 1}. **${t.task}** (score: ${t.priorityScore})\n`;
        output += `   - ID: ${t.id}\n`;
        output += `   - Priority: ${t.priority || 'none'}\n`;
        if (t.due) output += `   - Due: ${t.due}\n`;
        if (t.urgencyBonus > 0) output += `   - Urgency bonus: +${t.urgencyBonus}\n`;
        if (t.tags.length > 0) output += `   - Tags: ${t.tags.join(', ')}\n`;
        if (t.notes) output += `   - Notes: ${t.notes}\n`;
        output += `\n`;
      });
    }

    if (prioritizedTasks.length === 0) {
      output += `No pending tasks found.\n`;
    }

    // Include JSON for programmatic use
    output += `\n---\n\n`;
    output += `## JSON Data\n\n`;
    output += '```json\n';
    output += JSON.stringify(
      prioritizedTasks.map(t => ({
        id: t.id,  // TaskID (UUID like "sc-xxx" or "xxx-xxx-xxx")
        task: t.task,
        stage: t.stage,
        priority: t.priority,
        priorityScore: t.priorityScore,
        due: t.due,
        urgencyBonus: t.urgencyBonus,
        lead: t.lead,
        leadId: t.leadId,
        tags: t.tags,
        notes: t.notes,
      })),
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
      content: [{ type: 'text', text: `Error fetching tasks: ${errorMsg}` }],
    };
  }
}
