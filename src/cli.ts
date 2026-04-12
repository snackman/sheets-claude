#!/usr/bin/env node
/**
 * CLI interface for sheets-claude
 *
 * Commands:
 *   tasks [--all] [--json]           List tasks from project sheet
 *   create <task> [options]          Create a new task
 *   update <id> [options]            Update task stage/notes
 *   start <id> [--member-id]         Claim task and create branch
 *   done <id> [options]              Complete task, create PR
 *   merge <id> <pr> [--method]       Merge PR and mark done
 */

import { SheetsClient } from './clients/sheets.js';
import { GitHubClient } from './clients/github.js';
import { PreviewClient } from './clients/preview.js';
import {
  parseTaskTable,
  findTask,
  ParsedTask,
  isTaskBlocked,
  getActiveBlockers,
  getUnknownBlockers,
  detectCycles,
  findNewlyUnblockedTasks,
} from './parser/task-table.js';
import { loadProjectConfig, getEffectiveConfig } from './config.js';
import { normalizeStage } from './tools/update-status.js';

// ============================================================================
// Types
// ============================================================================

interface CLIResult {
  success: boolean;
  data?: any;
  error?: string;
}

interface PrioritizedTask extends ParsedTask {
  priorityScore: number;
  urgencyBonus: number;
}

// ============================================================================
// Helpers
// ============================================================================

function output(result: CLIResult, json: boolean = false): void {
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.success) {
    if (typeof result.data === 'string') {
      console.log(result.data);
    } else {
      console.log(JSON.stringify(result.data, null, 2));
    }
  } else {
    console.error(`Error: ${result.error}`);
    process.exit(1);
  }
}

function parseArgs(args: string[]): { command: string; positional: string[]; flags: Record<string, string | boolean> } {
  const command = args[0] || 'help';
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        // --key=value (including --key= for empty string)
        const key = arg.slice(2, eqIdx);
        const value = arg.slice(eqIdx + 1);
        flags[key] = value;
      } else {
        const key = arg.slice(2);
        if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
          flags[key] = args[++i];
        } else if (i + 1 < args.length && args[i + 1] === '') {
          // Handle explicit empty string argument (e.g., --blocked-by "")
          flags[key] = args[++i];
        } else {
          flags[key] = true;
        }
      }
    } else if (arg.startsWith('-')) {
      flags[arg.slice(1)] = true;
    } else {
      positional.push(arg);
    }
  }

  return { command, positional, flags };
}

function calculateUrgencyBonus(dueDate: Date | null): number {
  if (!dueDate) return 0;
  const now = new Date();
  const diffDays = Math.ceil((dueDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
  if (diffDays < 0) return 15;
  if (diffDays <= 3) return 10;
  if (diffDays <= 7) return 5;
  return 0;
}

function calculatePriorityScore(task: ParsedTask): number {
  const importance = task.priorityValue;
  const ease = 5;
  const urgencyBonus = calculateUrgencyBonus(task.dueDate);
  return Math.round((importance * 0.4 + ease * 0.4 + urgencyBonus * 0.2) * 10) / 10;
}

function createBranchSlug(taskName: string): string {
  return taskName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .substring(0, 40);
}

// ============================================================================
// Commands
// ============================================================================

async function cmdTasks(flags: Record<string, string | boolean>): Promise<CLIResult> {
  const projectConfig = loadProjectConfig();
  if (!projectConfig?.sheet_url) {
    return { success: false, error: 'No sheet URL configured. Create .sheets-claude.json with sheet_url.' };
  }

  try {
    const sheetsClient = new SheetsClient(projectConfig.sheet_url);

    // Auto-populate missing TaskIDs
    try {
      await sheetsClient.populateMissingTaskIds();
    } catch (e) {
      // Non-fatal
    }

    const table = await sheetsClient.fetchViaGViz();
    let tasks = parseTaskTable(table);

    // Keep a reference to all tasks for dependency resolution (before stage filtering)
    const allTasks = [...tasks];

    // Filter by stage
    const includeAll = flags.all || flags.a;
    if (!includeAll) {
      tasks = tasks.filter(t => {
        const stage = t.stage.toLowerCase();
        return !['done', 'completed', 'finished', 'closed', 'skip', 'skipped'].includes(stage);
      });
    }

    // Separate blocked tasks unless --include-blocked
    const includeBlocked = flags['include-blocked'];
    let blockedTasks: PrioritizedTask[] = [];

    // Calculate priority scores
    let prioritizedTasks: PrioritizedTask[] = tasks.map(task => ({
      ...task,
      urgencyBonus: calculateUrgencyBonus(task.dueDate),
      priorityScore: calculatePriorityScore(task),
    }));

    if (!includeBlocked) {
      blockedTasks = prioritizedTasks.filter(t => isTaskBlocked(t, allTasks));
      prioritizedTasks = prioritizedTasks.filter(t => !isTaskBlocked(t, allTasks));
    }

    prioritizedTasks.sort((a, b) => b.priorityScore - a.priorityScore);

    // Detect cycles for warning banner
    const cycles = detectCycles(allTasks);

    if (flags.json || flags.j) {
      return {
        success: true,
        data: prioritizedTasks.concat(blockedTasks).map(t => ({
          id: t.id,
          task: t.task,
          stage: t.stage,
          priority: t.priority,
          priorityScore: t.priorityScore,
          due: t.due,
          lead: t.lead,
          tags: t.tags,
          notes: t.notes,
          blockedBy: t.blockedBy,
          blocked: isTaskBlocked(t, allTasks),
          activeBlockers: getActiveBlockers(t, allTasks),
        })),
      };
    }

    // Human-readable output
    const inProgress = prioritizedTasks.filter(t =>
      ['doing', 'in progress', 'in-progress', 'wip'].includes(t.stage.toLowerCase())
    );
    const testing = prioritizedTasks.filter(t =>
      ['test', 'testing', 'review', 'qa'].includes(t.stage.toLowerCase())
    );
    const stuck = prioritizedTasks.filter(t =>
      ['stuck', 'blocked', 'waiting', 'on hold'].includes(t.stage.toLowerCase())
    );
    const todo = prioritizedTasks.filter(t => {
      const stage = t.stage.toLowerCase();
      return !['doing', 'in progress', 'in-progress', 'wip',
               'test', 'testing', 'review', 'qa',
               'stuck', 'blocked', 'waiting', 'on hold'].includes(stage);
    });

    const totalCount = prioritizedTasks.length + blockedTasks.length;
    let out = `Found ${totalCount} tasks`;
    if (blockedTasks.length > 0 && !includeBlocked) {
      out += ` (${blockedTasks.length} blocked, hidden)`;
    }
    out += '\n\n';

    // Cycle warning banner
    if (cycles.length > 0) {
      out += `WARNING: ${cycles.length} dependency cycle(s) detected:\n`;
      for (const cycle of cycles) {
        out += `  ${cycle.join(' -> ')}\n`;
      }
      out += '\n';
    }

    if (inProgress.length > 0) {
      out += `IN PROGRESS (${inProgress.length}):\n`;
      inProgress.forEach(t => {
        let line = `  ${t.id}  ${t.task}`;
        if (includeBlocked && t.blockedBy.length > 0) {
          const active = getActiveBlockers(t, allTasks);
          if (active.length > 0) {
            line += `  [blocked by ${active.join(', ')}]`;
          }
        }
        out += line + '\n';
        out += `    Lead: ${t.lead || 'Unassigned'}\n`;
      });
      out += '\n';
    }

    if (testing.length > 0) {
      out += `TEST (${testing.length}):\n`;
      testing.forEach(t => {
        out += `  ${t.id}  ${t.task}\n`;
        out += `    Lead: ${t.lead || 'Unassigned'}\n`;
      });
      out += '\n';
    }

    if (stuck.length > 0) {
      out += `STUCK (${stuck.length}):\n`;
      stuck.forEach(t => {
        out += `  ${t.id}  ${t.task}\n`;
        out += `    Lead: ${t.lead || 'Unassigned'}\n`;
      });
      out += '\n';
    }

    if (todo.length > 0) {
      out += `TODO (by priority):\n`;
      todo.forEach((t, i) => {
        let line = `  ${i + 1}. [${t.id}] ${t.task} (score: ${t.priorityScore})`;
        if (includeBlocked && t.blockedBy.length > 0) {
          const active = getActiveBlockers(t, allTasks);
          if (active.length > 0) {
            line += `  [blocked by ${active.join(', ')}]`;
          }
        }
        out += line + '\n';
        if (t.priority) out += `     Priority: ${t.priority}\n`;
        if (t.due) out += `     Due: ${t.due}\n`;
      });
      out += '\n';
    }

    // Show blocked tasks section when --include-blocked is set
    if (includeBlocked && blockedTasks.length > 0) {
      out += `BLOCKED (${blockedTasks.length}):\n`;
      blockedTasks.forEach(t => {
        const active = getActiveBlockers(t, allTasks);
        out += `  ${t.id}  ${t.task}  [blocked by ${active.join(', ')}]\n`;
      });
      out += '\n';
    }

    return { success: true, data: out };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function cmdCreate(positional: string[], flags: Record<string, string | boolean>): Promise<CLIResult> {
  const taskDescription = positional.join(' ');
  if (!taskDescription) {
    return { success: false, error: 'Task description required. Usage: sheets-claude create "Task description"' };
  }

  const projectConfig = loadProjectConfig();
  if (!projectConfig?.sheet_url) {
    return { success: false, error: 'No sheet URL configured.' };
  }

  try {
    const sheetsClient = new SheetsClient(projectConfig.sheet_url);
    const taskId = sheetsClient.createTaskId();

    // Handle --blocked-by flag
    const blockedByRaw = typeof flags['blocked-by'] === 'string' ? flags['blocked-by'] : '';
    const blockedByIds = blockedByRaw
      ? blockedByRaw.split(/[,;]/).map(s => s.trim()).filter(s => s.length > 0)
      : [];

    // Validate blocker IDs if provided
    if (blockedByIds.length > 0) {
      const table = await sheetsClient.fetchViaGViz();
      const existingTasks = parseTaskTable(table);
      const unknowns = blockedByIds.filter(id => !existingTasks.find(t => t.id === id));
      if (unknowns.length > 0) {
        console.error(`Warning: Unknown blocker ID(s): ${unknowns.join(', ')}`);
      }

      // Ensure the Blocked By column exists in the sheet
      await sheetsClient.ensureBlockedByColumn();
    }

    const tagsString = typeof flags.tags === 'string' ? flags.tags : '';
    const result = await sheetsClient.appendTaskRow({
      taskId,
      task: taskDescription,
      stage: '',
      priority: typeof flags.priority === 'string' ? flags.priority : '',
      due: typeof flags.due === 'string' ? flags.due : '',
      notes: typeof flags.notes === 'string' ? flags.notes : '',
      tags: tagsString,
      blockedBy: blockedByIds.join(', '),
    });

    return {
      success: true,
      data: {
        id: result.taskId,
        task: taskDescription,
        row: result.rowNumber,
        blockedBy: blockedByIds.length > 0 ? blockedByIds : undefined,
        message: `Created task: ${result.taskId}${blockedByIds.length > 0 ? ` (blocked by ${blockedByIds.join(', ')})` : ''}`,
      },
    };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function cmdUpdate(positional: string[], flags: Record<string, string | boolean>): Promise<CLIResult> {
  const taskId = positional[0];
  if (!taskId) {
    return { success: false, error: 'Task ID required. Usage: sheets-claude update <id> --stage doing' };
  }

  const stage = typeof flags.stage === 'string' ? flags.stage : undefined;
  const notes = typeof flags.notes === 'string' ? flags.notes : undefined;
  const blockedByFlag = flags['blocked-by'];
  const hasBlockedBy = blockedByFlag !== undefined;
  const blockedByValue = typeof blockedByFlag === 'string' ? blockedByFlag : undefined;
  const forceFlag = flags.force;

  if (!stage && !notes && !hasBlockedBy) {
    return { success: false, error: 'Provide --stage, --notes, or --blocked-by to update.' };
  }

  const projectConfig = loadProjectConfig();
  if (!projectConfig?.sheet_url) {
    return { success: false, error: 'No sheet URL configured.' };
  }

  try {
    const sheetsClient = new SheetsClient(projectConfig.sheet_url);
    const table = await sheetsClient.fetchViaGViz();
    const tasks = parseTaskTable(table);
    const task = findTask(tasks, taskId);

    if (!task) {
      return { success: false, error: `Task "${taskId}" not found.` };
    }

    const rowIndex = await sheetsClient.findRowByTaskId(task.id);
    if (!rowIndex) {
      return { success: false, error: `Could not find row for TaskID "${task.id}".` };
    }

    const updates: string[] = [];

    // Handle --blocked-by update
    if (hasBlockedBy) {
      const newBlockedByIds = blockedByValue !== undefined
        ? blockedByValue.split(/[,;]/).map(s => s.trim()).filter(s => s.length > 0)
        : [];

      // Validate blocker IDs
      if (newBlockedByIds.length > 0) {
        const unknowns = newBlockedByIds.filter(id => !tasks.find(t => t.id === id));
        if (unknowns.length > 0) {
          console.error(`Warning: Unknown blocker ID(s): ${unknowns.join(', ')}`);
        }

        // Cycle detection: clone tasks with proposed update, run detectCycles
        const proposedTasks = tasks.map(t =>
          t.id === task.id
            ? { ...t, blockedBy: newBlockedByIds }
            : t
        );
        const cycles = detectCycles(proposedTasks);
        const taskInCycle = cycles.some(cycle => cycle.includes(task.id));

        if (taskInCycle && !forceFlag) {
          const relevantCycles = cycles.filter(cycle => cycle.includes(task.id));
          return {
            success: false,
            error: `Dependency cycle detected: ${relevantCycles.map(c => c.join(' -> ')).join('; ')}. Use --force to override.`,
          };
        }

        if (taskInCycle && forceFlag) {
          console.error(`Warning: Creating dependency cycle. Cycle(s): ${cycles.filter(c => c.includes(task.id)).map(c => c.join(' -> ')).join('; ')}`);
        }
      }

      // Ensure the Blocked By column exists
      await sheetsClient.ensureBlockedByColumn();
      await sheetsClient.updateTaskBlockedBy(rowIndex, newBlockedByIds.join(', '));

      if (newBlockedByIds.length === 0) {
        updates.push(`blocked-by: cleared`);
      } else {
        updates.push(`blocked-by: ${task.blockedBy.join(', ') || '(none)'} -> ${newBlockedByIds.join(', ')}`);
      }
    }

    // Handle --stage update
    let normalizedStage: string | undefined;
    if (stage) {
      normalizedStage = normalizeStage(stage);
      await sheetsClient.updateTaskStage(rowIndex, normalizedStage);
      updates.push(`stage: ${task.stage} -> ${normalizedStage}`);
    }

    if (notes) {
      await sheetsClient.appendTaskNotes(rowIndex, notes);
      updates.push(`notes: added "${notes.substring(0, 30)}${notes.length > 30 ? '...' : ''}"`);
    }

    // Unblock reporting: when task transitions to Done/Skip
    let unblockedTaskIds: string[] = [];
    const doneStages = ['done', 'completed', 'finished', 'closed', 'skip', 'skipped'];
    if (normalizedStage && doneStages.includes(normalizedStage.toLowerCase())) {
      // Re-fetch tasks to get current state after update
      const freshTable = await sheetsClient.fetchViaGViz();
      const freshTasks = parseTaskTable(freshTable);
      // Override the just-updated task's stage in the fresh data
      const updatedFreshTasks = freshTasks.map(t =>
        t.id === task.id ? { ...t, stage: normalizedStage! } : t
      );
      unblockedTaskIds = findNewlyUnblockedTasks(task.id, updatedFreshTasks);
      if (unblockedTaskIds.length > 0) {
        console.error(`Unblocked ${unblockedTaskIds.length} task(s): ${unblockedTaskIds.join(', ')}`);
      }
    }

    return {
      success: true,
      data: {
        id: task.id,
        task: task.task,
        updates,
        unblocked: unblockedTaskIds.length > 0 ? unblockedTaskIds : undefined,
        message: `Updated task: ${task.id}`,
      },
    };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function cmdStart(positional: string[], flags: Record<string, string | boolean>): Promise<CLIResult> {
  const taskId = positional[0];
  if (!taskId) {
    return { success: false, error: 'Task ID required. Usage: sheets-claude start <id>' };
  }

  try {
    const { project, memberId: configMemberId } = getEffectiveConfig();
    const memberId = typeof flags['member-id'] === 'string' ? flags['member-id'] : configMemberId;

    if (!project?.sheet_url) {
      return { success: false, error: 'No sheet URL configured.' };
    }

    const sheetsClient = new SheetsClient(project.sheet_url);
    const table = await sheetsClient.fetchViaGViz();
    const tasks = parseTaskTable(table);
    const task = findTask(tasks, taskId);

    if (!task) {
      return { success: false, error: `Task "${taskId}" not found.` };
    }

    if (['doing', 'in progress', 'in-progress', 'wip'].includes(task.stage.toLowerCase())) {
      return { success: false, error: `Task "${task.task}" is already in progress.` };
    }

    // Create branch
    const branchPrefix = project.branch_prefix || 'task/';
    const slug = createBranchSlug(task.task);
    const branchName = `${branchPrefix}${task.id}-${slug}`.substring(0, 100);

    const github = new GitHubClient();

    if (github.hasUncommittedChanges()) {
      return { success: false, error: 'You have uncommitted changes. Commit or stash them first.' };
    }

    github.fetchRemote();

    try {
      await github.createBranch(branchName);
      github.fetchRemote();
      github.checkoutBranch(branchName);
    } catch {
      try {
        github.checkoutBranch(branchName, true);
      } catch (e) {
        return { success: false, error: `Error creating branch: ${e}` };
      }
    }

    const rowIndex = await sheetsClient.findRowByTaskId(task.id);
    if (!rowIndex) {
      return { success: false, error: `Could not find row for TaskID "${task.id}".` };
    }

    await sheetsClient.updateTaskStage(rowIndex, 'Doing');
    if (memberId) {
      await sheetsClient.updateTaskLeadId(rowIndex, memberId);
    }
    await sheetsClient.appendTaskNotes(rowIndex, `Started work on branch: ${branchName}`);

    return {
      success: true,
      data: {
        id: task.id,
        task: task.task,
        branch: branchName,
        stage: 'Doing',
        message: `Started task: ${task.id} on branch ${branchName}`,
      },
    };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function cmdDone(positional: string[], flags: Record<string, string | boolean>): Promise<CLIResult> {
  const taskId = positional[0];
  const commitMessage = typeof flags.message === 'string' ? flags.message : typeof flags.m === 'string' ? flags.m : undefined;

  if (!taskId) {
    return { success: false, error: 'Task ID required. Usage: sheets-claude done <id> --message "Commit message"' };
  }

  if (!commitMessage) {
    return { success: false, error: 'Commit message required. Use --message "Your message"' };
  }

  const projectConfig = loadProjectConfig();
  if (!projectConfig?.sheet_url) {
    return { success: false, error: 'No sheet URL configured.' };
  }

  try {
    const sheetsClient = new SheetsClient(projectConfig.sheet_url);
    const table = await sheetsClient.fetchViaGViz();
    const tasks = parseTaskTable(table);
    const task = findTask(tasks, taskId);

    if (!task) {
      return { success: false, error: `Task "${taskId}" not found.` };
    }

    const rowIndex = await sheetsClient.findRowByTaskId(task.id);
    if (!rowIndex) {
      return { success: false, error: `Could not find row for TaskID "${task.id}".` };
    }

    const github = new GitHubClient();
    const preview = new PreviewClient();

    if (!github.hasUncommittedChanges()) {
      return { success: false, error: 'No uncommitted changes to commit.' };
    }

    const branchName = github.getCurrentBranch();
    github.stageAll();
    const commitSha = github.commit(commitMessage);
    github.push(branchName, true);

    const prTitle = typeof flags.title === 'string' ? flags.title : commitMessage;
    const prBody = typeof flags.body === 'string'
      ? flags.body
      : `## Task\n\n${task.task}\n\n## Changes\n\n${commitMessage}\n\n---\n_Task ID: ${task.id}_`;

    const pr = await github.createPullRequest(prTitle, prBody, branchName);

    // Wait for preview
    let previewUrl: string | null = null;
    if (!flags['no-preview']) {
      const timeout = typeof flags.timeout === 'string' ? parseInt(flags.timeout) * 1000 : 300000;
      const deployment = await preview.waitForPreview(branchName, timeout);
      previewUrl = deployment?.url || preview.generateVercelPreviewUrl(branchName);
    }

    await sheetsClient.appendTaskNotes(
      rowIndex,
      `PR created: #${pr.number}${previewUrl ? ` | Preview: ${previewUrl}` : ''}`
    );

    return {
      success: true,
      data: {
        id: task.id,
        task: task.task,
        branch: branchName,
        commit: commitSha.substring(0, 7),
        pr: {
          number: pr.number,
          url: pr.url,
        },
        preview: previewUrl,
        message: `Created PR #${pr.number}${previewUrl ? ` - Preview: ${previewUrl}` : ''}`,
      },
    };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function cmdMerge(positional: string[], flags: Record<string, string | boolean>): Promise<CLIResult> {
  const taskId = positional[0];
  const prNumber = positional[1] ? parseInt(positional[1]) : undefined;

  if (!taskId || !prNumber) {
    return { success: false, error: 'Task ID and PR number required. Usage: sheets-claude merge <id> <pr-number>' };
  }

  const projectConfig = loadProjectConfig();
  if (!projectConfig?.sheet_url) {
    return { success: false, error: 'No sheet URL configured.' };
  }

  try {
    const sheetsClient = new SheetsClient(projectConfig.sheet_url);
    const table = await sheetsClient.fetchViaGViz();
    const tasks = parseTaskTable(table);
    const task = findTask(tasks, taskId);

    if (!task) {
      return { success: false, error: `Task "${taskId}" not found.` };
    }

    const rowIndex = await sheetsClient.findRowByTaskId(task.id);
    if (!rowIndex) {
      return { success: false, error: `Could not find row for TaskID "${task.id}".` };
    }

    const github = new GitHubClient();
    const pr = await github.getPullRequest(prNumber);

    if (pr.state !== 'open') {
      return { success: false, error: `PR #${prNumber} is not open (state: ${pr.state}).` };
    }

    const mergeMethod = typeof flags.method === 'string'
      ? flags.method as 'merge' | 'squash' | 'rebase'
      : 'squash';

    await github.mergePullRequest(prNumber, mergeMethod);
    await sheetsClient.updateTaskStage(rowIndex, 'Done');
    await sheetsClient.appendTaskNotes(rowIndex, `Completed. PR #${prNumber} merged.`);

    // Unblock reporting: check what tasks are now unblocked
    let unblockedTaskIds: string[] = [];
    try {
      const freshTable = await sheetsClient.fetchViaGViz();
      const freshTasks = parseTaskTable(freshTable);
      // Override the just-completed task's stage
      const updatedFreshTasks = freshTasks.map(t =>
        t.id === task.id ? { ...t, stage: 'Done' } : t
      );
      unblockedTaskIds = findNewlyUnblockedTasks(task.id, updatedFreshTasks);
      if (unblockedTaskIds.length > 0) {
        console.error(`Unblocked ${unblockedTaskIds.length} task(s): ${unblockedTaskIds.join(', ')}`);
      }
    } catch {
      // Non-fatal - don't fail merge if unblock detection fails
    }

    // Switch back to main
    try {
      const defaultBranch = await github.getDefaultBranch();
      github.fetchRemote();
      github.checkoutBranch(defaultBranch);
    } catch {
      // Non-fatal
    }

    return {
      success: true,
      data: {
        id: task.id,
        task: task.task,
        pr: prNumber,
        stage: 'Done',
        unblocked: unblockedTaskIds.length > 0 ? unblockedTaskIds : undefined,
        message: `Merged PR #${prNumber} and marked task done.${unblockedTaskIds.length > 0 ? ` Unblocked: ${unblockedTaskIds.join(', ')}` : ''}`,
      },
    };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function showHelp(): void {
  console.log(`
sheets-claude - Task management via Google Sheets

USAGE:
  sheets-claude <command> [options]

COMMANDS:
  tasks                    List tasks from project sheet
    --all, -a              Include completed tasks
    --json, -j             Output as JSON
    --include-blocked      Include blocked tasks (hidden by default)

  create <task>            Create a new task
    --priority <p>         Set priority (P1, P2, High, etc.)
    --due <date>           Set due date
    --tags <tags>          Comma-separated tags
    --notes <notes>        Add notes
    --blocked-by <ids>     Comma-separated TaskIDs this task depends on

  update <id>              Update a task
    --stage <stage>        Set stage (To Do, Doing, Stuck, Test, Done, Skip)
    --notes <notes>        Append notes
    --blocked-by <ids>     Set blocker TaskIDs (comma-separated; "" to clear)
    --force                Override cycle detection for --blocked-by

  start <id>               Claim task and create feature branch
    --member-id <id>       Your member ID for tracking

  done <id>                Complete task, push changes, create PR
    --message, -m <msg>    Commit message (required)
    --title <title>        PR title (defaults to commit message)
    --body <body>          PR body
    --no-preview           Don't wait for preview URL
    --timeout <seconds>    Preview timeout (default: 300)

  merge <id> <pr-number>   Merge PR and mark task done
    --method <method>      Merge method: merge, squash, rebase (default: squash)

  help                     Show this help

CONFIGURATION:
  Project config: .sheets-claude.json (in project root)
    { "sheet_url": "https://docs.google.com/spreadsheets/d/..." }

  Global config: ~/.sheets-claude/config.json
    { "member_id": "your-id", "google": { ... } }

EXAMPLES:
  sheets-claude tasks
  sheets-claude tasks --json
  sheets-claude tasks --include-blocked
  sheets-claude create "Add user authentication" --priority P1
  sheets-claude create "Dependent task" --blocked-by pepperoni-42069
  sheets-claude update pepperoni-42069 --stage doing
  sheets-claude update pepperoni-42069 --blocked-by "mozzarella-13579,burrata-71044"
  sheets-claude update pepperoni-42069 --blocked-by ""
  sheets-claude start pepperoni-42069
  sheets-claude done pepperoni-42069 --message "Implement auth flow"
  sheets-claude merge pepperoni-42069 123
`);
}

// ============================================================================
// Main
// ============================================================================

export async function runCLI(args: string[]): Promise<void> {
  const { command, positional, flags } = parseArgs(args);

  let result: CLIResult;

  switch (command) {
    case 'tasks':
    case 'list':
    case 'ls':
      result = await cmdTasks(flags);
      break;

    case 'create':
    case 'add':
    case 'new':
      result = await cmdCreate(positional, flags);
      break;

    case 'update':
    case 'set':
    case 'status':
      result = await cmdUpdate(positional, flags);
      break;

    case 'start':
    case 'claim':
    case 'begin':
      result = await cmdStart(positional, flags);
      break;

    case 'done':
    case 'complete':
    case 'finish':
      result = await cmdDone(positional, flags);
      break;

    case 'merge':
    case 'close':
      result = await cmdMerge(positional, flags);
      break;

    case 'help':
    case '--help':
    case '-h':
      showHelp();
      return;

    default:
      console.error(`Unknown command: ${command}`);
      showHelp();
      process.exit(1);
  }

  output(result, !!(flags.json || flags.j));
}
