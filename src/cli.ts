#!/usr/bin/env node
/**
 * CLI interface for sheets-claude
 *
 * Commands:
 *   tasks [--all] [--json]           List tasks from project sheet
 *   create <task> [options]          Create a new task
 *   update <id> [options]            Update task stage/notes
 *   start <id> [--member-id]         Claim task and create branch
 *   claim <id> [--member-id]         Full task pickup: Doing + worktree + plan
 *   done <id> [options]              Complete task, create PR
 *   merge <id> <pr> [--method]       Merge PR and mark done
 *   status [--json] [--no-write]     Print project status report
 */

import * as fs from 'fs';
import * as path from 'path';
import { execSync } from 'child_process';
import { SheetsClient } from './clients/sheets.js';
import { GitHubClient } from './clients/github.js';
import { PreviewClient } from './clients/preview.js';
import { runTests, type TestRunResult } from './clients/test-runner.js';
import { parseTaskTable, findTask, ParsedTask, isTaskBlocked, getActiveBlockers, getUnknownBlockers, detectCycles, findNewlyUnblockedTasks } from './parser/task-table.js';
import { loadProjectConfig, getEffectiveConfig } from './config.js';
import { normalizeStage } from './parser/stages.js';
import { validatePlanFile, formatSingleResult, formatAggregateResult } from './validators/plan.js';
import { buildConflictReport, ConflictReport } from './validators/plan-conflicts.js';
import { cmdStatus } from './commands/status.js';
import { cmdAgentStart, cmdHeartbeat, cmdAgentStop, cmdAgents, cmdCheckStale } from './commands/heartbeat.js';
import { buildMergeMetric, captureAndPersistMetric, type CaptureMetricResult } from './metrics.js';
import { cmdMetrics } from './commands/metrics.js';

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
    if (!result.success) process.exit(1);
    return;
  }
  if (result.success) {
    if (typeof result.data === 'string') console.log(result.data);
    else console.log(JSON.stringify(result.data, null, 2));
    return;
  }
  console.error(`Error: ${result.error}`);
  process.exit(1);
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

interface PlanArchiveResult {
  moved: string[];
  alreadyArchived: string[];
  skipped: boolean;
  warning?: string;
}

function archivePlanFiles(taskId: string): PlanArchiveResult {
  const result: PlanArchiveResult = { moved: [], alreadyArchived: [], skipped: false };
  const cwd = process.cwd();
  const plansDir = path.join(cwd, 'plans');
  const doneDir = path.join(plansDir, 'done');

  if (!fs.existsSync(plansDir)) {
    result.skipped = true;
    return result;
  }

  let activeMatches: string[] = [];
  try {
    activeMatches = fs.readdirSync(plansDir).filter((name) => {
      if (!name.endsWith('.md')) return false;
      return name === `${taskId}.md` || name.startsWith(`${taskId}-`);
    });
  } catch (e) {
    result.warning = `Could not read plans/ directory: ${e instanceof Error ? e.message : String(e)}`;
    return result;
  }

  let archivedMatches: string[] = [];
  if (fs.existsSync(doneDir)) {
    try {
      archivedMatches = fs.readdirSync(doneDir).filter((name) => {
        if (!name.endsWith('.md')) return false;
        return name === `${taskId}.md` || name.startsWith(`${taskId}-`);
      });
    } catch { /* non-fatal */ }
  }

  if (activeMatches.length === 0) {
    if (archivedMatches.length > 0) {
      result.alreadyArchived = archivedMatches.map((n) => path.posix.join('plans', 'done', n));
      return result;
    }
    result.warning = `No plan file found for task ${taskId} (looked for plans/${taskId}-*.md).`;
    return result;
  }

  if (!fs.existsSync(doneDir)) {
    try {
      fs.mkdirSync(doneDir, { recursive: true });
    } catch (e) {
      result.warning = `Could not create plans/done/: ${e instanceof Error ? e.message : String(e)}`;
      return result;
    }
  }

  for (const fileName of activeMatches) {
    const src = path.posix.join('plans', fileName);
    const dest = path.posix.join('plans', 'done', fileName);

    try {
      execSync(`git mv -f "${src}" "${dest}"`, {
        cwd,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      result.moved.push(dest);
    } catch {
      try {
        fs.renameSync(path.join(cwd, src), path.join(cwd, dest));
        result.moved.push(dest);
      } catch (e2) {
        const msg = e2 instanceof Error ? e2.message : String(e2);
        result.warning = (result.warning ? result.warning + '; ' : '') + `Failed to move ${src}: ${msg}`;
      }
    }
  }

  return result;
}

function buildMergeMessage(prNumber: number, archive?: PlanArchiveResult, metric?: CaptureMetricResult | null): string {
  let msg = `Merged PR #${prNumber} and marked task done.`;
  if (archive?.moved.length) {
    msg += ` Archived ${archive.moved.length} plan file${archive.moved.length > 1 ? 's' : ''}.`;
  } else if (archive?.alreadyArchived.length) {
    msg += ` Plan already archived.`;
  } else if (archive?.warning) {
    msg += ` (Plan archive warning: ${archive.warning})`;
  }
  if (metric?.written && metric.metric) {
    const m = metric.metric;
    const cycle = m.doingDurationHuman ? ` cycle ${m.doingDurationHuman},` : '';
    msg += ` Metrics:${cycle} +${m.additions ?? 0}/-${m.deletions ?? 0} across ${m.changedFiles ?? 0} files.`;
  }
  return msg;
}

// ============================================================================
// Claim helpers
// ============================================================================

function findPlanFile(projectPath: string, taskId: string): string | null {
  const plansDir = path.join(projectPath, 'plans');
  if (!fs.existsSync(plansDir)) return null;
  const entries = fs.readdirSync(plansDir);
  const prefixed = entries.find(f => f.toLowerCase().startsWith(`${taskId.toLowerCase()}-`) && f.endsWith('.md'));
  if (prefixed) return path.join(plansDir, prefixed);
  const exact = entries.find(f => f.toLowerCase() === `${taskId.toLowerCase()}.md`);
  if (exact) return path.join(plansDir, exact);
  return null;
}

function derivePlanSlug(planPath: string, taskId: string): string | null {
  const base = path.basename(planPath, '.md').toLowerCase();
  const prefix = `${taskId.toLowerCase()}-`;
  if (!base.startsWith(prefix)) return null;
  return base.slice(prefix.length);
}

function getWorktreePath(projectPath: string, taskId: string): string {
  const basename = path.basename(path.resolve(projectPath));
  return path.resolve(projectPath, '..', `${basename}-${taskId}`);
}

function runGit(args: string, cwd: string): string {
  return execSync(`git ${args}`, { cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).toString().trim();
}

function isGitRepo(projectPath: string): boolean {
  try { runGit('rev-parse --is-inside-work-tree', projectPath); return true; } catch { return false; }
}

function listWorktrees(projectPath: string): Array<{ path: string; branch?: string }> {
  try {
    const out = runGit('worktree list --porcelain', projectPath);
    const entries: Array<{ path: string; branch?: string }> = [];
    let current: { path?: string; branch?: string } = {};
    for (const line of out.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        if (current.path) entries.push({ path: current.path, branch: current.branch });
        current = { path: line.slice('worktree '.length) };
      } else if (line.startsWith('branch ')) {
        current.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
      } else if (line === '') {
        if (current.path) entries.push({ path: current.path, branch: current.branch });
        current = {};
      }
    }
    if (current.path) entries.push({ path: current.path, branch: current.branch });
    return entries;
  } catch { return []; }
}

function findExistingWorktree(projectPath: string, worktreePath: string) {
  const target = path.resolve(worktreePath).toLowerCase();
  return listWorktrees(projectPath).find(w => path.resolve(w.path).toLowerCase() === target) || null;
}

function branchExists(projectPath: string, branchName: string): boolean {
  try { runGit(`show-ref --verify --quiet refs/heads/${branchName}`, projectPath); return true; } catch { return false; }
}

function createWorktreeWithBranch(projectPath: string, worktreePath: string, branchName: string): void {
  try { runGit('fetch origin', projectPath); } catch {}
  if (branchExists(projectPath, branchName)) {
    runGit(`worktree add "${worktreePath}" "${branchName}"`, projectPath);
  } else {
    runGit(`worktree add "${worktreePath}" -b "${branchName}"`, projectPath);
  }
}

function copyPlanFile(planSrc: string, worktreePath: string): string | null {
  try {
    const destDir = path.join(worktreePath, 'plans');
    if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
    const dest = path.join(destDir, path.basename(planSrc));
    if (!fs.existsSync(dest)) fs.copyFileSync(planSrc, dest);
    return dest;
  } catch { return null; }
}

// ============================================================================
// Shared Helpers
// ============================================================================

/**
 * Start a task on a new branch. Shared by cmdStart and cmdQuickfix.
 * Returns the branch name on success, or throws on failure.
 */
async function startTaskOnBranch(
  sheetsClient: SheetsClient,
  github: GitHubClient,
  project: { branch_prefix?: string },
  task: ParsedTask,
  memberId?: string
): Promise<{ branchName: string }> {
  const branchPrefix = project.branch_prefix || 'task/';
  const slug = createBranchSlug(task.task);
  const branchName = `${branchPrefix}${task.id}-${slug}`.substring(0, 100);

  if (github.hasUncommittedChanges()) {
    throw new Error('You have uncommitted changes. Commit or stash them first.');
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
      throw new Error(`Error creating branch: ${e}`);
    }
  }

  const rowIndex = await sheetsClient.findRowByTaskId(task.id);
  if (!rowIndex) {
    throw new Error(`Could not find row for TaskID "${task.id}".`);
  }

  await sheetsClient.updateTaskStage(rowIndex, 'Doing');
  if (memberId) {
    await sheetsClient.updateTaskLeadId(rowIndex, memberId);
  }
  await sheetsClient.appendTaskNotes(rowIndex, `Started work on branch: ${branchName}`);

  return { branchName };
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

    const github = new GitHubClient();
    const { branchName } = await startTaskOnBranch(sheetsClient, github, project, task, memberId);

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

async function cmdClaim(positional: string[], flags: Record<string, string | boolean>): Promise<CLIResult> {
  const taskId = positional[0];
  if (!taskId) return { success: false, error: 'Task ID required. Usage: sheets-claude claim <id>' };

  const projectPath = process.cwd();
  if (!isGitRepo(projectPath)) return { success: false, error: 'Not inside a git repository.' };

  const { project, memberId: configMemberId } = getEffectiveConfig();
  const memberId = typeof flags['member-id'] === 'string' ? flags['member-id'] : configMemberId;
  if (!project?.sheet_url) return { success: false, error: 'No sheet URL configured.' };

  try {
    const sheetsClient = new SheetsClient(project.sheet_url);
    const table = await sheetsClient.fetchViaGViz();
    const tasks = parseTaskTable(table);
    const task = findTask(tasks, taskId);
    if (!task) return { success: false, error: `Task "${taskId}" not found.` };

    const rowIndex = await sheetsClient.findRowByTaskId(task.id);
    if (!rowIndex) return { success: false, error: `Could not find row for TaskID "${task.id}".` };

    const alreadyDoing = ['doing', 'in progress', 'in-progress', 'wip'].includes(task.stage.toLowerCase());
    if (!alreadyDoing) await sheetsClient.updateTaskStage(rowIndex, 'Doing');
    if (memberId) await sheetsClient.updateTaskLeadId(rowIndex, memberId);

    const planPath = findPlanFile(projectPath, task.id);
    const slugFromPlan = planPath ? derivePlanSlug(planPath, task.id) : null;
    const slug = (slugFromPlan || createBranchSlug(task.task) || 'task').substring(0, 40);
    const branchName = `${task.id}-${slug}`.substring(0, 100);

    const worktreePath = getWorktreePath(projectPath, task.id);
    const existing = findExistingWorktree(projectPath, worktreePath);
    let worktreeStatus: 'created' | 'reused';

    if (existing) {
      worktreeStatus = 'reused';
    } else if (fs.existsSync(worktreePath)) {
      return { success: false, error: `Directory ${worktreePath} exists but is not a git worktree. Remove it manually.` };
    } else {
      try {
        createWorktreeWithBranch(projectPath, worktreePath, branchName);
        worktreeStatus = 'created';
      } catch (e) {
        return { success: false, error: `Failed to create worktree: ${e instanceof Error ? e.message : String(e)}` };
      }
    }

    let copiedPlan: string | null = null;
    let planWarning: string | null = null;
    if (planPath) {
      copiedPlan = copyPlanFile(planPath, worktreePath);
      if (!copiedPlan) planWarning = `Could not copy plan file from ${planPath}`;
    } else {
      planWarning = `No plan file found at plans/${task.id}-*.md (continuing anyway)`;
    }

    if (!alreadyDoing) {
      await sheetsClient.appendTaskNotes(rowIndex, `Claimed on branch ${branchName} at ${worktreePath}`);
    }

    const humanOutput = [
      `Claimed task: ${task.id}`,
      `  Task:     ${task.task}`,
      `  Branch:   ${branchName}`,
      `  Worktree: ${worktreePath} (${worktreeStatus})`,
      `  Plan:     ${copiedPlan || '(none)'}`,
      planWarning ? `  Warning:  ${planWarning}` : '',
      '',
      'Next steps:',
      `  cd "${worktreePath}"`,
      `  # Review plan: ${copiedPlan || '(no plan found)'}`,
      `  # When done: sheets-claude done ${task.id} -m "Commit message"`,
    ].filter(Boolean).join('\n');

    return {
      success: true,
      data: {
        id: task.id,
        task: task.task,
        branch: branchName,
        worktreePath,
        worktreeStatus,
        planSource: planPath,
        planCopied: copiedPlan,
        planWarning,
        stage: 'Doing',
        message: humanOutput,
      },
    };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function cmdDone(positional: string[], flags: Record<string, string | boolean>): Promise<CLIResult> {
  const taskId = positional[0];
  const commitMessage = typeof flags.message === 'string' ? flags.message : typeof flags.m === 'string' ? flags.m : undefined;
  const skipTests = !!(flags['skip-tests']);
  const skipHttpCheck = !!(flags['no-http-check']);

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

    // Detect quickfix tasks
    const isQuickfix = task.tags?.includes('quickfix') || false;

    if (isQuickfix && (flags['skip-tests'] === true)) {
      return { success: false, error: 'Cannot --skip-tests on a quickfix task. Tests must pass.' };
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

    // --- Test gate: run tests BEFORE pushing ---
    const testResult: TestRunResult = runTests({ cwd: process.cwd(), skip: skipTests });
    if (testResult.ran && !testResult.passed) {
      return {
        success: false,
        error: `Tests failed (${testResult.command}). Aborting before push.\n\n` +
          `--- Output tail ---\n${testResult.output}\n\n` +
          `Fix the failures and re-run, or pass --skip-tests to bypass.`,
      };
    }
    if (!testResult.ran) {
      console.error(`[sheets-claude] Skipping test gate: ${testResult.reason}`);
    }

    // --- Stage, commit, push ---
    const branchName = github.getCurrentBranch();
    github.stageAll();
    const commitSha = github.commit(commitMessage);
    github.push(branchName, true);

    // Build PR title and body, with quickfix modifications
    let prTitle = typeof flags.title === 'string' ? flags.title : commitMessage;
    let prBody = typeof flags.body === 'string'
      ? flags.body
      : `## Task\n\n${task.task}\n\n## Changes\n\n${commitMessage}\n\n---\n_Task ID: ${task.id}_`;
    const draftFlag = isQuickfix;

    if (isQuickfix) {
      if (!prTitle.toLowerCase().startsWith('quickfix:')) {
        prTitle = `quickfix: ${prTitle}`;
      }
      prBody = `> **Quickfix** - Trivial change, plan phase skipped per sheets-claude quickfix workflow.\n> Safety: worktree + draft PR + Vercel preview + test gate still enforced.\n\n${prBody}`;
    }

    const pr = await github.createPullRequest(prTitle, prBody, branchName, undefined, draftFlag);

    // --- Wait for preview ---
    let previewUrl: string | null = null;
    if (!flags['no-preview']) {
      const timeout = typeof flags.timeout === 'string' ? parseInt(flags.timeout) * 1000 : 300000;
      const deployment = await preview.waitForPreview(branchName, timeout);
      previewUrl = deployment?.url || preview.generateVercelPreviewUrl(branchName);
    }

    // --- HTTP-verify preview URL ---
    let httpCheck: Awaited<ReturnType<PreviewClient['verifyPreviewHttp']>> | null = null;
    if (previewUrl && !skipHttpCheck) {
      console.error(`[sheets-claude] Verifying preview URL: ${previewUrl}`);
      httpCheck = await preview.verifyPreviewHttp(previewUrl);
      if (httpCheck.ok) {
        console.error(`[sheets-claude] Preview OK: ${httpCheck.status}`);
      } else {
        console.error(`[sheets-claude] Preview FAILED after ${httpCheck.attempts} attempts: ${httpCheck.error || httpCheck.status}`);
      }
    }

    // --- Update notes with full status ---
    const noteParts = [`PR created: #${pr.number}`];
    if (previewUrl) noteParts.push(`Preview: ${previewUrl}`);
    if (httpCheck) noteParts.push(httpCheck.ok ? `HTTP OK (${httpCheck.status})` : `HTTP FAIL (${httpCheck.error || httpCheck.status})`);
    if (testResult.ran) noteParts.push(`Tests: ${testResult.passed ? 'passed' : 'failed'}`);
    if (testResult.skipped) noteParts.push('Tests: skipped (--skip-tests)');
    await sheetsClient.appendTaskNotes(rowIndex, noteParts.join(' | '));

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
          draft: draftFlag,
        },
        preview: previewUrl,
        httpCheck: httpCheck ? { ok: httpCheck.ok, status: httpCheck.status, attempts: httpCheck.attempts } : null,
        tests: testResult.ran ? { passed: testResult.passed, command: testResult.command } : (testResult.skipped ? { skipped: true } : null),
        message: `Created PR #${pr.number}${previewUrl ? ` - Preview: ${previewUrl}` : ''}`,
      },
    };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function cmdQuickfix(positional: string[], flags: Record<string, string | boolean>): Promise<CLIResult> {
  const description = positional.join(' ').trim();
  if (!description) {
    return { success: false, error: 'Description required. Usage: sheets-claude quickfix "Fix typo in hero copy"' };
  }

  try {
    const { project, memberId: configMemberId } = getEffectiveConfig();
    const memberId = typeof flags['member-id'] === 'string' ? flags['member-id'] : configMemberId;

    if (!project?.sheet_url) {
      return { success: false, error: 'No sheet URL configured.' };
    }

    const sheetsClient = new SheetsClient(project.sheet_url);
    const taskId = sheetsClient.createTaskId();

    const userTags = typeof flags.tags === 'string'
      ? flags.tags.split(',').map(t => t.trim()).filter(t => t.length > 0)
      : [];
    if (!userTags.some(t => t.toLowerCase() === 'quickfix')) {
      userTags.push('quickfix');
    }
    const tags = userTags.join(',');

    const priority = typeof flags.priority === 'string' ? flags.priority : 'P3';

    await sheetsClient.appendTaskRow({
      taskId,
      task: description,
      stage: '',
      priority,
      tags,
    });

    const table = await sheetsClient.fetchViaGViz();
    const tasks = parseTaskTable(table);
    const task = findTask(tasks, taskId);

    if (!task) {
      return { success: false, error: `Task was created but could not be found. TaskID: ${taskId}` };
    }

    const github = new GitHubClient();
    const { branchName } = await startTaskOnBranch(sheetsClient, github, project, task, memberId);

    const rowIndex = await sheetsClient.findRowByTaskId(taskId);
    if (rowIndex) {
      await sheetsClient.appendTaskNotes(rowIndex, 'Quickfix started - plan phase skipped.');
    }

    return {
      success: true,
      data: {
        id: taskId,
        task: description,
        branch: branchName,
        message: [
          `Quickfix task created: ${taskId}`,
          `Branch: ${branchName}`,
          '',
          'Next steps:',
          '  1. Make your trivial change',
          '  2. Run tests locally',
          `  3. sheets-claude done ${taskId} -m "..."`,
          '',
          'The PR will be opened as DRAFT with quickfix: prefix.',
          '',
          'When is quickfix INAPPROPRIATE?',
          '  - Multiple files (>3)',
          '  - Business logic / state management',
          '  - Security-related changes',
          '  - DB migrations',
          '  - >10 lines of code',
        ].join('\n'),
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

    // --- BEGIN metrics capture (non-fatal) ---
    let metricResult: CaptureMetricResult | null = null;
    try {
      const prWithStats = await github.getPullRequestWithStats(prNumber);
      const metric = buildMergeMetric({
        taskId: task.id,
        taskTitle: task.task,
        pr: prWithStats,
        notes: task.notes,
      });
      metricResult = captureAndPersistMetric(metric, { cwd: process.cwd() });
    } catch (e) {
      metricResult = {
        metric: null,
        warnings: [`Metric capture failed: ${e instanceof Error ? e.message : String(e)}`],
        jsonPath: '', mdPath: '', written: false,
      };
    }
    // --- END metrics capture ---

    // Archive plan files
    let archiveInfo: PlanArchiveResult | undefined;
    try {
      archiveInfo = archivePlanFiles(task.id);
    } catch (e) {
      archiveInfo = {
        moved: [],
        alreadyArchived: [],
        skipped: false,
        warning: `Plan archival failed: ${e instanceof Error ? e.message : String(e)}`,
      };
    }

    // Switch back to main
    try {
      const defaultBranch = await github.getDefaultBranch();
      github.fetchRemote();
      github.checkoutBranch(defaultBranch);
    } catch {
      // Non-fatal
    }

    const message = buildMergeMessage(prNumber, archiveInfo, metricResult);

    // Surface metric warnings (non-fatal)
    if (metricResult?.warnings.length) {
      for (const w of metricResult.warnings) {
        console.error(`[metrics warning] ${w}`);
      }
    }

    return {
      success: true,
      data: {
        id: task.id,
        task: task.task,
        pr: prNumber,
        stage: 'Done',
        archivedPlans: archiveInfo?.moved || [],
        alreadyArchivedPlans: archiveInfo?.alreadyArchived || [],
        planWarning: archiveInfo?.warning,
        message: buildMergeMessage(prNumber, archiveInfo),
      },
    };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function cmdValidatePlan(positional: string[], flags: Record<string, string | boolean>): Promise<CLIResult> {
  const planPath = positional[0];
  if (!planPath) {
    return { success: false, error: 'Plan path required. Usage: sheets-claude validate-plan <path>' };
  }

  try {
    const result = validatePlanFile(planPath, {
      strict: !!flags.strict,
      repoRoot: process.cwd(),
    });

    if (flags.json || flags.j) {
      return { success: result.ok, data: result, error: result.ok ? undefined : 'Plan validation failed' };
    }

    return {
      success: result.ok,
      data: formatSingleResult(result),
      error: result.ok ? undefined : 'Plan validation failed',
    };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function cmdValidatePlans(flags: Record<string, string | boolean>): Promise<CLIResult> {
  const dir = typeof flags.dir === 'string' ? flags.dir : 'plans';

  if (!fs.existsSync(dir)) {
    return { success: false, error: `Directory "${dir}" does not exist.` };
  }

  const entries = fs.readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isFile() && e.name.endsWith('.md') && e.name !== '_template.md')
    .map(e => path.join(dir, e.name));

  if (entries.length === 0) {
    return { success: true, data: `No plan files found in ${dir}/` };
  }

  const results = entries.map(p =>
    validatePlanFile(p, { strict: !!flags.strict, repoRoot: process.cwd() })
  );

  const okCount = results.filter(r => r.ok).length;
  const failCount = results.length - okCount;
  const hasErrors = failCount > 0;

  if (flags.json || flags.j) {
    return {
      success: !hasErrors,
      data: {
        results,
        summary: { total: results.length, ok: okCount, failed: failCount },
      },
      error: hasErrors ? 'One or more plans failed validation' : undefined,
    };
  }

  return {
    success: !hasErrors,
    data: formatAggregateResult(results),
    error: hasErrors ? 'One or more plans failed validation' : undefined,
  };
}

async function cmdCheckConflicts(flags: Record<string, string | boolean>): Promise<CLIResult> {
  const dirFlag = typeof flags.dir === 'string' ? flags.dir : 'plans';
  const plansDir = path.isAbsolute(dirFlag) ? dirFlag : path.join(process.cwd(), dirFlag);

  if (!fs.existsSync(plansDir)) {
    return { success: false, error: `Plans directory not found: ${plansDir}` };
  }

  let report: ConflictReport;
  try {
    report = buildConflictReport(plansDir);
  } catch (e) {
    return { success: false, error: `Failed to scan plans: ${e instanceof Error ? e.message : String(e)}` };
  }

  if (flags.json || flags.j) {
    return {
      success: report.ok,
      data: report,
      error: report.ok ? undefined : `${report.conflicts.length} file conflict(s) found across ${report.scannedPlanCount} plans`,
    };
  }

  // Human-readable
  let out = `Scanned ${report.scannedPlanCount} plan file(s) in ${path.relative(process.cwd(), plansDir) || '.'}\n\n`;

  if (report.plansWithoutFileSection.length > 0) {
    out += `WARNING: ${report.plansWithoutFileSection.length} plan(s) without parseable "Files to Modify" section:\n`;
    for (const p of report.plansWithoutFileSection) out += `  - ${p}\n`;
    out += '\n';
  }

  if (report.conflicts.length === 0) {
    out += 'No cross-plan conflicts detected. Safe to dispatch in parallel.\n';
    return { success: true, data: out };
  }

  out += `CONFLICTS (${report.conflicts.length} file${report.conflicts.length === 1 ? '' : 's'}):\n\n`;
  for (const c of report.conflicts) {
    out += `  ${c.file}\n`;
    for (const p of c.plans) out += `    - ${p.taskId ?? '(unknown task)'}  ${p.planFile}\n`;
    out += '\n';
  }
  out += `Recommendation: sequence these plans rather than dispatching them in parallel.\n`;
  return { success: false, error: out };
}

async function cmdRevert(positional: string[], flags: Record<string, string | boolean>): Promise<CLIResult> {
  const taskId = positional[0];
  if (!taskId) {
    return { success: false, error: 'Task ID required. Usage: sheets-claude revert <id> [--pr <number>]' };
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

    // Resolve PR number: --pr flag > notes extraction > GitHub search
    let prNumber: number | undefined;

    if (typeof flags.pr === 'string') {
      prNumber = parseInt(flags.pr, 10);
    }

    if (!prNumber && task.notes) {
      const prMatches = task.notes.match(/#(\d+)/g);
      if (prMatches && prMatches.length > 0) {
        const lastMatch = prMatches[prMatches.length - 1];
        prNumber = parseInt(lastMatch.slice(1), 10);
      }
    }

    if (!prNumber) {
      const foundPr = await github.findPullRequestForTask(task.id);
      if (foundPr) {
        prNumber = foundPr.number;
      }
    }

    if (!prNumber) {
      return { success: false, error: `Could not determine PR for task "${task.id}". Use --pr <number> to specify.` };
    }

    const mergeSha = await github.getMergeCommitSha(prNumber);
    if (!mergeSha) {
      return { success: false, error: `PR #${prNumber} is not merged or has no merge commit SHA.` };
    }

    if (github.hasUncommittedChanges()) {
      return { success: false, error: 'You have uncommitted changes. Commit or stash them first.' };
    }

    const revertBranch = `revert-${task.id}`;
    const defaultBranch = await github.getDefaultBranch();

    try {
      await github.createBranch(revertBranch);
    } catch (e) {
      return { success: false, error: `Could not create branch "${revertBranch}". It may already exist. Error: ${e instanceof Error ? e.message : String(e)}` };
    }

    github.fetchRemote();
    github.checkoutBranch(revertBranch);

    const result = github.revertCommit(mergeSha, 1);

    if (!result.success) {
      if (result.conflict) {
        github.abortRevert();
      }
      try { github.checkoutBranch(defaultBranch); } catch { /* ignore */ }
      github.deleteLocalBranch(revertBranch);
      try { await github.deleteRemoteBranch(revertBranch); } catch { /* ignore */ }

      if (result.conflict) {
        return {
          success: false,
          error: `Revert has conflicts. Resolve manually:\n  git checkout -b ${revertBranch} origin/${defaultBranch} && git revert ${mergeSha} --no-edit -m 1`,
        };
      }
      return { success: false, error: `git revert failed: ${result.error}` };
    }

    github.push(revertBranch, true);

    const revertPr = await github.createPullRequest(
      `Revert: ${task.id}`,
      `Reverts #${prNumber} (merge commit \`${mergeSha}\`).\n\n## Original Task\n\n${task.task}\n\n---\n_Task ID: ${task.id}_`,
      revertBranch,
      undefined,
      true
    );

    await sheetsClient.updateTaskStage(rowIndex, 'Doing');
    await sheetsClient.appendTaskNotes(
      rowIndex,
      `Reverted via PR #${revertPr.number}. Original PR #${prNumber} (merge ${mergeSha.slice(0, 7)}) rolled back.`
    );

    return {
      success: true,
      data: {
        id: task.id,
        task: task.task,
        originalPr: prNumber,
        mergeCommit: mergeSha.slice(0, 7),
        revertPr: {
          number: revertPr.number,
          url: revertPr.url,
        },
        message: `Revert PR #${revertPr.number} created. Task "${task.id}" reopened as Doing.`,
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

  claim <id>               Full task pickup: mark Doing + create worktree + copy plan
    --member-id <id>       Your member ID for tracking

  done <id>                Complete task, push changes, create PR
    --message, -m <msg>    Commit message (required)
    --title <title>        PR title (defaults to commit message)
    --body <body>          PR body
    --no-preview           Don't wait for preview URL
    --no-http-check        Skip HTTP verification of preview URL
    --skip-tests           Skip the test gate (dangerous)
    --timeout <seconds>    Preview timeout (default: 300)

  merge <id> <pr-number>   Merge PR and mark task done
    --method <method>      Merge method: merge, squash, rebase (default: squash)

  status                   Print project status report
    --json, -j             Output as JSON
    --no-write             Don't write to status.md

  validate-plan <path>     Validate a plan file against the template
    --strict               Also check Files Modified paths exist
    --json                 Output as JSON

  validate-plans           Validate all plans in plans/ directory
    --dir <path>           Directory to scan (default: plans)
    --strict               Also check Files Modified paths exist
    --json                 Output as JSON

  revert <id>              Revert a merged PR and reopen the task
    --pr <number>          PR number (auto-detected from notes/GitHub if omitted)

  check-conflicts          Detect overlapping "Files to Modify" across plans
    --dir <path>           Plans directory (default: plans)
    --json, -j             Output as JSON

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
  sheets-claude claim pepperoni-42069
  sheets-claude done pepperoni-42069 --message "Implement auth flow"
  sheets-claude merge pepperoni-42069 123
  sheets-claude revert pepperoni-42069
  sheets-claude revert pepperoni-42069 --pr 123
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
      result = await cmdUpdate(positional, flags);
      break;

    case 'status':
    case 'report':
      result = await cmdStatus(flags);
      break;

    case 'start':
    case 'begin':
      result = await cmdStart(positional, flags);
      break;

    case 'claim':
      result = await cmdClaim(positional, flags);
      break;

    case 'done':
    case 'complete':
    case 'finish':
      result = await cmdDone(positional, flags);
      break;

    case 'quickfix':
    case 'qf':
      result = await cmdQuickfix(positional, flags);
      break;

    case 'merge':
    case 'close':
      result = await cmdMerge(positional, flags);
      break;

    case 'revert':
    case 'rollback':
      result = await cmdRevert(positional, flags);
      break;

    case 'validate-plan':
      result = await cmdValidatePlan(positional, flags);
      break;

    case 'validate-plans':
      result = await cmdValidatePlans(flags);
      break;

    case 'check-conflicts':
    case 'conflicts':
    case 'cc':
      result = await cmdCheckConflicts(flags);
      break;

    case 'metrics':
    case 'stats':
      result = await cmdMetrics(positional, flags);
      break;

    case 'agent-start':
      result = await cmdAgentStart(positional, flags);
      break;

    case 'heartbeat':
      result = await cmdHeartbeat(positional, flags);
      break;

    case 'agent-stop':
      result = await cmdAgentStop(positional, flags);
      break;

    case 'agents':
      result = await cmdAgents(positional, flags);
      break;

    case 'check-stale':
      result = await cmdCheckStale(positional, flags);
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
