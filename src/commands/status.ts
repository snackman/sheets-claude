/**
 * `sheets-claude status` command
 *
 * Generates a comprehensive project status report covering:
 * - Open PRs with Vercel preview URLs and deployment status
 * - Open plan files (from plans/ directory)
 * - Top tasks by priority from the project sheet
 *
 * Outputs Markdown to stdout and optionally writes status.md.
 */

import * as fs from 'fs';
import * as path from 'path';
import { execSync } from 'child_process';
import { SheetsClient } from '../clients/sheets.js';
import { parseTaskTable, ParsedTask } from '../parser/task-table.js';
import { loadProjectConfig } from '../config.js';

// ============================================================================
// Types
// ============================================================================

interface CLIResult {
  success: boolean;
  data?: any;
  error?: string;
}

interface StatusPR {
  number: number;
  title: string;
  headRefName: string;
  url: string;
  taskId: string | null;
  previewUrl: string | null;
  deploymentState: 'SUCCESS' | 'FAILURE' | 'ERROR' | 'PENDING' | 'UNKNOWN';
  deploymentError?: string;
}

interface StatusPlan {
  file: string;
  title: string;
  taskId: string | null;
}

interface StatusTopTask {
  id: string;
  task: string;
  priority: string;
  priorityScore: number;
}

interface StatusReport {
  timestamp: string;
  prs: StatusPR[];
  failedPrs: StatusPR[];
  plans: StatusPlan[];
  topTasks: StatusTopTask[];
  sheetError?: string;
  ghError?: string;
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Extract a task ID from a branch name.
 * Matches pizza-themed IDs (e.g. pepperoni-42069) or UUID-style IDs.
 */
function extractTaskIdFromBranch(branch: string): string | null {
  // Pizza-themed: lowercase letters/dashes followed by 5-digit number
  const pizza = branch.match(/([a-z][a-z]+-\d{5})/);
  if (pizza) return pizza[1];
  // UUID-style
  const uuid = branch.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/);
  if (uuid) return uuid[1];
  return null;
}

/** Truncate a string to n characters, adding ellipsis if needed. */
function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + '\u2026';
}

/** Priority scoring - duplicated from cli.ts to avoid circular dependency. */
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

// ============================================================================
// Data gathering
// ============================================================================

/**
 * Fetch open PRs and their Vercel deployment status via the `gh` CLI.
 */
function gatherOpenPRs(): { prs: StatusPR[]; error?: string } {
  try {
    const listJson = execSync(
      'gh pr list --state open --json number,title,headRefName,url',
      { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const rawPrs: Array<{ number: number; title: string; headRefName: string; url: string }> =
      JSON.parse(listJson);

    const prs: StatusPR[] = rawPrs.map(pr => {
      let previewUrl: string | null = null;
      let deploymentState: StatusPR['deploymentState'] = 'UNKNOWN';
      let deploymentError: string | undefined;

      try {
        const checksJson = execSync(
          `gh pr view ${pr.number} --json statusCheckRollup`,
          { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] },
        );
        const parsed = JSON.parse(checksJson);
        const checks: any[] = parsed.statusCheckRollup || [];
        const vercelCheck = checks.find((c: any) => {
          const ctx = (c.context || c.name || '').toLowerCase();
          return ctx.includes('vercel');
        });
        if (vercelCheck) {
          previewUrl = vercelCheck.targetUrl || vercelCheck.detailsUrl || null;
          const state = (vercelCheck.state || vercelCheck.conclusion || '').toUpperCase();
          if (state === 'SUCCESS') {
            deploymentState = 'SUCCESS';
          } else if (state === 'FAILURE' || state === 'ERROR') {
            deploymentState = state as 'FAILURE' | 'ERROR';
            deploymentError = `Vercel deployment ${state.toLowerCase()}`;
          } else if (['PENDING', 'IN_PROGRESS', 'QUEUED'].includes(state)) {
            deploymentState = 'PENDING';
          }
        }
      } catch {
        // Per-PR check failure is non-fatal
      }

      return {
        number: pr.number,
        title: pr.title,
        headRefName: pr.headRefName,
        url: pr.url,
        taskId: extractTaskIdFromBranch(pr.headRefName),
        previewUrl,
        deploymentState,
        deploymentError,
      };
    });

    return { prs };
  } catch (e) {
    return { prs: [], error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Scan the plans/ directory (excluding plans/done/) for open plan files.
 */
function gatherOpenPlans(projectRoot: string): StatusPlan[] {
  const plansDir = path.join(projectRoot, 'plans');
  if (!fs.existsSync(plansDir)) return [];

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(plansDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const plans: StatusPlan[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) continue;
    if (!entry.name.endsWith('.md')) continue;

    const filePath = path.join(plansDir, entry.name);
    let title = entry.name.replace(/\.md$/, '');
    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (trimmed.startsWith('#')) {
          title = trimmed.replace(/^#+\s*/, '');
          break;
        }
      }
    } catch {
      // If we can't read the file, use the filename as title
    }

    plans.push({
      file: `plans/${entry.name}`,
      title,
      taskId: extractTaskIdFromBranch(entry.name),
    });
  }

  return plans.sort((a, b) => a.file.localeCompare(b.file));
}

/**
 * Fetch the top N tasks from the project sheet, sorted by priority score.
 */
async function gatherTopTasks(limit: number): Promise<{ tasks: StatusTopTask[]; error?: string }> {
  const projectConfig = loadProjectConfig();
  if (!projectConfig?.sheet_url) {
    return { tasks: [], error: 'No sheet URL configured.' };
  }

  try {
    const sheetsClient = new SheetsClient(projectConfig.sheet_url);
    const table = await sheetsClient.fetchViaGViz();
    const tasks = parseTaskTable(table)
      .filter(t => !['done', 'completed', 'finished', 'closed', 'skip', 'skipped'].includes(t.stage.toLowerCase()));

    const scored = tasks
      .map(t => ({ ...t, priorityScore: calculatePriorityScore(t) }))
      .sort((a, b) => b.priorityScore - a.priorityScore)
      .slice(0, limit)
      .map(t => ({ id: t.id, task: t.task, priority: t.priority, priorityScore: t.priorityScore }));

    return { tasks: scored };
  } catch (e) {
    return { tasks: [], error: e instanceof Error ? e.message : String(e) };
  }
}

// ============================================================================
// Formatting
// ============================================================================

function formatReportAsMarkdown(report: StatusReport): string {
  let md = `# Project Status\n*Last updated: ${report.timestamp}*\n\n`;

  // Open PRs
  md += `## Open PRs\n`;
  if (report.prs.length === 0) {
    md += `_No open PRs._\n\n`;
  } else {
    md += `| PR | Task | Preview | Status | Updates |\n|----|------|---------|--------|---------|\n`;
    for (const pr of report.prs) {
      const taskCol = pr.taskId
        ? `${pr.taskId}: ${truncate(pr.title, 50)}`
        : truncate(pr.title, 60);
      const preview = pr.previewUrl || '-';
      let status = '...';
      if (pr.deploymentState === 'SUCCESS') status = 'OK';
      else if (pr.deploymentState === 'FAILURE' || pr.deploymentState === 'ERROR') status = 'FAIL';
      else if (pr.deploymentState === 'PENDING') status = 'Building...';
      md += `| #${pr.number} | ${taskCol} | ${preview} | ${status} | |\n`;
    }
    md += '\n';
  }

  // Deployment errors
  if (report.failedPrs.length > 0) {
    md += `## Deployment Errors\n`;
    for (const pr of report.failedPrs) {
      md += `**#${pr.number} ${pr.taskId || ''}**: ${pr.deploymentError || 'Build failed'}\n\n`;
    }
  }

  // Open plans
  md += `## Open Plans\n`;
  if (report.plans.length === 0) {
    md += `_No open plans._\n\n`;
  } else {
    for (const plan of report.plans) {
      md += `- \`${plan.file}\` - ${plan.title}\n`;
    }
    md += '\n';
  }

  // Top tasks
  md += `## Top Tasks\n`;
  if (report.topTasks.length === 0) {
    md += `_No top tasks._\n\n`;
  } else {
    md += `| ID | Task | Priority |\n|----|------|----------|\n`;
    for (const t of report.topTasks) {
      md += `| ${t.id} | ${truncate(t.task, 60)} | ${t.priority} |\n`;
    }
    md += `\n*Run \`sheets-claude tasks\` for full list*\n`;
  }

  // Errors
  if (report.ghError) md += `\n> gh CLI error: ${report.ghError}\n`;
  if (report.sheetError) md += `\n> Sheet error: ${report.sheetError}\n`;

  return md;
}

// ============================================================================
// Main command
// ============================================================================

export async function cmdStatus(flags: Record<string, string | boolean>): Promise<CLIResult> {
  const projectRoot = process.cwd();

  // Gather data in parallel where possible
  const [prResult, tasksResult] = await Promise.all([
    Promise.resolve(gatherOpenPRs()),
    gatherTopTasks(5),
  ]);
  const plans = gatherOpenPlans(projectRoot);

  const report: StatusReport = {
    timestamp: new Date().toISOString().replace('T', ' ').substring(0, 16),
    prs: prResult.prs,
    failedPrs: prResult.prs.filter(p => p.deploymentState === 'FAILURE' || p.deploymentState === 'ERROR'),
    plans,
    topTasks: tasksResult.tasks,
    sheetError: tasksResult.error,
    ghError: prResult.error,
  };

  const markdown = formatReportAsMarkdown(report);

  // Write status.md unless --no-write flag is set
  if (!flags['no-write']) {
    try {
      fs.writeFileSync(path.join(projectRoot, 'status.md'), markdown, 'utf-8');
    } catch (e) {
      console.error(`Warning: could not write status.md: ${e}`);
    }
  }

  if (flags.json || flags.j) {
    return { success: true, data: report as any };
  }

  return { success: true, data: markdown };
}
