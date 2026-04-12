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
 */

import * as path from 'path';
import * as fs from 'fs';
import { execSync } from 'child_process';
import { SheetsClient } from './clients/sheets.js';
import { GitHubClient } from './clients/github.js';
import { PreviewClient } from './clients/preview.js';
import { parseTaskTable, findTask, ParsedTask } from './parser/task-table.js';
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
      const [key, value] = arg.slice(2).split('=');
      if (value !== undefined) {
        flags[key] = value;
      } else if (args[i + 1] && !args[i + 1].startsWith('-')) {
        flags[key] = args[++i];
      } else {
        flags[key] = true;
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

    // Filter by stage
    const includeAll = flags.all || flags.a;
    if (!includeAll) {
      tasks = tasks.filter(t => {
        const stage = t.stage.toLowerCase();
        return !['done', 'completed', 'finished', 'closed', 'skip', 'skipped'].includes(stage);
      });
    }

    // Calculate priority scores
    const prioritizedTasks: PrioritizedTask[] = tasks.map(task => ({
      ...task,
      urgencyBonus: calculateUrgencyBonus(task.dueDate),
      priorityScore: calculatePriorityScore(task),
    }));

    prioritizedTasks.sort((a, b) => b.priorityScore - a.priorityScore);

    if (flags.json || flags.j) {
      return {
        success: true,
        data: prioritizedTasks.map(t => ({
          id: t.id,
          task: t.task,
          stage: t.stage,
          priority: t.priority,
          priorityScore: t.priorityScore,
          due: t.due,
          lead: t.lead,
          tags: t.tags,
          notes: t.notes,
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

    let output = `Found ${prioritizedTasks.length} tasks\n\n`;

    if (inProgress.length > 0) {
      output += `IN PROGRESS (${inProgress.length}):\n`;
      inProgress.forEach(t => {
        output += `  ${t.id}  ${t.task}\n`;
        output += `    Lead: ${t.lead || 'Unassigned'}\n`;
      });
      output += '\n';
    }

    if (testing.length > 0) {
      output += `TEST (${testing.length}):\n`;
      testing.forEach(t => {
        output += `  ${t.id}  ${t.task}\n`;
        output += `    Lead: ${t.lead || 'Unassigned'}\n`;
      });
      output += '\n';
    }

    if (stuck.length > 0) {
      output += `STUCK (${stuck.length}):\n`;
      stuck.forEach(t => {
        output += `  ${t.id}  ${t.task}\n`;
        output += `    Lead: ${t.lead || 'Unassigned'}\n`;
      });
      output += '\n';
    }

    if (todo.length > 0) {
      output += `TODO (by priority):\n`;
      todo.forEach((t, i) => {
        output += `  ${i + 1}. [${t.id}] ${t.task} (score: ${t.priorityScore})\n`;
        if (t.priority) output += `     Priority: ${t.priority}\n`;
        if (t.due) output += `     Due: ${t.due}\n`;
      });
    }

    return { success: true, data: output };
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

    const tagsString = typeof flags.tags === 'string' ? flags.tags : '';
    const result = await sheetsClient.appendTaskRow({
      taskId,
      task: taskDescription,
      stage: '',
      priority: typeof flags.priority === 'string' ? flags.priority : '',
      due: typeof flags.due === 'string' ? flags.due : '',
      notes: typeof flags.notes === 'string' ? flags.notes : '',
      tags: tagsString,
    });

    return {
      success: true,
      data: {
        id: result.taskId,
        task: taskDescription,
        row: result.rowNumber,
        message: `Created task: ${result.taskId}`,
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

  if (!stage && !notes) {
    return { success: false, error: 'Provide --stage or --notes to update.' };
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

    if (stage) {
      const normalizedStage = normalizeStage(stage);
      await sheetsClient.updateTaskStage(rowIndex, normalizedStage);
      updates.push(`stage: ${task.stage} -> ${normalizedStage}`);
    }

    if (notes) {
      await sheetsClient.appendTaskNotes(rowIndex, notes);
      updates.push(`notes: added "${notes.substring(0, 30)}${notes.length > 30 ? '...' : ''}"`);
    }

    return {
      success: true,
      data: {
        id: task.id,
        task: task.task,
        updates,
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
        message: `Merged PR #${prNumber} and marked task done.`,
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

  create <task>            Create a new task
    --priority <p>         Set priority (P1, P2, High, etc.)
    --due <date>           Set due date
    --tags <tags>          Comma-separated tags
    --notes <notes>        Add notes

  update <id>              Update a task
    --stage <stage>        Set stage (To Do, Doing, Stuck, Test, Done, Skip)
    --notes <notes>        Append notes

  start <id>               Claim task and create feature branch
    --member-id <id>       Your member ID for tracking

  claim <id>               Full task pickup: mark Doing + create worktree + copy plan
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
  sheets-claude create "Add user authentication" --priority P1
  sheets-claude update pepperoni-42069 --stage doing
  sheets-claude start pepperoni-42069
  sheets-claude claim pepperoni-42069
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
