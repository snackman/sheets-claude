import { z } from 'zod';
import { TelegramBot } from '../telegram/bot.js';
import { SheetsClient } from '../clients/sheets.js';
import { parseTaskTable, findTask } from '../parser/task-table.js';
import { loadProjectConfig } from '../config.js';

// Tool definition for MCP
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

// Input schema for validation
const InputSchema = z.object({
  task_id: z.string(),
  questions: z.array(z.string()).optional(),
  timeout_seconds: z.number().default(300),
});

/**
 * Generate default clarifying questions based on task description
 */
function generateDefaultQuestions(taskDescription: string): string[] {
  const questions: string[] = [];

  // Check for common patterns that need clarification
  const lower = taskDescription.toLowerCase();

  // Authentication/login related
  if (lower.includes('auth') || lower.includes('login') || lower.includes('sign')) {
    questions.push('Should authentication use OAuth (Google/GitHub) or email/password?');
  }

  // Form/input related
  if (lower.includes('form') || lower.includes('input')) {
    questions.push('What validation rules should apply to the form fields?');
  }

  // Add/create something new
  if (lower.includes('add') || lower.includes('create') || lower.includes('implement')) {
    questions.push('Are there any existing patterns in the codebase I should follow?');
  }

  // Error handling
  if (lower.includes('error') || lower.includes('fail')) {
    questions.push('How should error states be displayed to the user?');
  }

  // API/backend
  if (lower.includes('api') || lower.includes('endpoint') || lower.includes('fetch')) {
    questions.push('Should this handle rate limiting or retry logic?');
  }

  // Always ask about scope
  questions.push('Is this the complete scope, or are there related features to consider as follow-ups?');

  // Limit to 4 questions
  return questions.slice(0, 4);
}

/**
 * Handle ask_clarifying_questions tool call
 */
export async function handleAskClarifyingQuestions(
  args: unknown,
  telegramBot: TelegramBot | null
): Promise<{ content: Array<{ type: 'text'; text: string }> }> {
  const input = InputSchema.parse(args || {});

  // Check if Telegram is configured
  if (!telegramBot) {
    return {
      content: [
        {
          type: 'text',
          text: 'Error: Telegram bot not configured. Run "sheets-claude setup-telegram" to configure.',
        },
      ],
    };
  }

  try {
    // Get task from sheet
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

    // Set current task in state
    telegramBot.setCurrentTask(task.id, task.task);

    // Use provided questions or generate defaults
    const questions = input.questions || generateDefaultQuestions(task.task);

    if (questions.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: 'No clarifying questions needed. Task description is clear.',
          },
        ],
      };
    }

    // Send questions to Telegram and wait for answers
    const timeoutMs = input.timeout_seconds * 1000;
    const answers = await telegramBot.askQuestions(task.task, questions, timeoutMs);

    // Format response
    let output = `# Clarification Results\n\n`;
    output += `**Task:** ${task.task}\n\n`;

    if (answers.size === 0) {
      output += `No answers received (timeout or cancelled).\n`;
      output += `\nYou can proceed with reasonable defaults or ask the user directly.\n`;
    } else {
      output += `## Answers Received\n\n`;

      questions.forEach((q, i) => {
        const answer = answers.get(q);
        output += `**Q${i + 1}:** ${q}\n`;
        if (answer) {
          if (answer === '[SKIPPED - use default]') {
            output += `**A:** _(Skipped - use default)_\n\n`;
          } else {
            output += `**A:** ${answer}\n\n`;
          }
        } else {
          output += `**A:** _(No answer)_\n\n`;
        }
      });

      const answeredCount = Array.from(answers.values()).filter(
        a => a && a !== '[SKIPPED - use default]'
      ).length;

      output += `---\n\n`;
      output += `**Summary:** ${answeredCount}/${questions.length} questions answered.\n`;

      if (answeredCount === questions.length) {
        output += `\n**Ready to start:** All questions have been answered. You can proceed with implementation.\n`;
      }
    }

    // Include JSON for programmatic use
    output += `\n## JSON Data\n\n`;
    output += '```json\n';
    output += JSON.stringify(
      {
        task_id: task.id,
        task_description: task.task,
        questions: questions.map((q, i) => ({
          question: q,
          answer: answers.get(q) || null,
        })),
        all_answered: answers.size === questions.length,
        ready_to_start: answers.size === questions.length,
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
