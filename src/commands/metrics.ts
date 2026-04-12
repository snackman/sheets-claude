/**
 * `sheets-claude metrics` command.
 *
 * Displays merge metrics for completed tasks.
 *
 * Options:
 *   --last <n>    Show last N merged tasks (default: 10)
 *   --task <id>   Show metrics for one specific task
 *   --json, -j    Output as JSON
 */

import * as path from 'path';
import {
  getLastMetrics,
  findMetricByTaskId,
  readMetricsIndex,
  humanDuration,
  type MergeMetric,
} from '../metrics.js';

interface CLIResult {
  success: boolean;
  data?: any;
  error?: string;
}

function metricsDir(cwd?: string): string {
  return path.join(cwd ?? process.cwd(), 'plans', 'done');
}

function formatSingleMetric(m: MergeMetric): string {
  const lines: string[] = [];
  lines.push(`Task:       ${m.taskId} - ${m.taskTitle}`);
  lines.push(`PR:         #${m.prNumber} (${m.prUrl})`);
  lines.push(`Merged:     ${m.mergedAt.slice(0, 10)} by ${m.mergedBy ?? 'unknown'}`);
  lines.push(`Branch:     ${m.branch ?? '-'}`);
  lines.push(`Commit:     ${m.mergeCommitSha ?? '-'}`);
  lines.push(`Cycle:      ${m.doingDurationHuman ?? '-'}`);
  if (m.doingStartedAt) {
    lines.push(`  Started:  ${m.doingStartedAt.slice(0, 10)}`);
  }
  lines.push(`Size:       +${m.additions ?? 0}/-${m.deletions ?? 0} across ${m.changedFiles ?? 0} files`);
  lines.push(`Reviewers:  ${m.reviewers.length > 0 ? m.reviewers.join(', ') : 'none'} (${m.reviewCount} review(s))`);
  if (m.notes) {
    lines.push(`Notes:      ${m.notes}`);
  }
  return lines.join('\n');
}

function computeAggregate(metrics: MergeMetric[]): {
  count: number;
  totalAdditions: number;
  totalDeletions: number;
  totalChangedFiles: number;
  medianCycleMs: number | null;
  medianCycleHuman: string | null;
} {
  let totalAdditions = 0;
  let totalDeletions = 0;
  let totalChangedFiles = 0;
  const cycleTimes: number[] = [];

  for (const m of metrics) {
    totalAdditions += m.additions ?? 0;
    totalDeletions += m.deletions ?? 0;
    totalChangedFiles += m.changedFiles ?? 0;
    if (m.doingDurationMs != null) {
      cycleTimes.push(m.doingDurationMs);
    }
  }

  let medianCycleMs: number | null = null;
  let medianCycleHuman: string | null = null;

  if (cycleTimes.length > 0) {
    cycleTimes.sort((a, b) => a - b);
    const mid = Math.floor(cycleTimes.length / 2);
    medianCycleMs = cycleTimes.length % 2 === 0
      ? Math.floor((cycleTimes[mid - 1] + cycleTimes[mid]) / 2)
      : cycleTimes[mid];
    medianCycleHuman = humanDuration(medianCycleMs);
  }

  return {
    count: metrics.length,
    totalAdditions,
    totalDeletions,
    totalChangedFiles,
    medianCycleMs,
    medianCycleHuman,
  };
}

export async function cmdMetrics(
  positional: string[],
  flags: Record<string, string | boolean>
): Promise<CLIResult> {
  const dir = metricsDir();
  const isJson = !!(flags.json || flags.j);

  // --task <id>: show single metric
  if (typeof flags.task === 'string') {
    const taskId = flags.task;
    const metric = findMetricByTaskId(taskId, dir);
    if (!metric) {
      return { success: false, error: `No metrics found for task "${taskId}".` };
    }
    if (isJson) {
      return { success: true, data: metric };
    }
    return { success: true, data: formatSingleMetric(metric) };
  }

  // --last <n>: show last N (default 10)
  let n = 10;
  if (typeof flags.last === 'string') {
    const parsed = parseInt(flags.last, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      n = parsed;
    }
  }

  const metrics = getLastMetrics(n, dir);

  if (metrics.length === 0) {
    if (isJson) {
      return { success: true, data: { count: 0, aggregate: null, metrics: [] } };
    }
    return { success: true, data: 'No merge metrics found. Metrics are captured when you run `sheets-claude merge`.' };
  }

  const aggregate = computeAggregate(metrics);

  if (isJson) {
    return {
      success: true,
      data: {
        count: metrics.length,
        aggregate,
        metrics,
      },
    };
  }

  // Human-readable output
  let out = `Last ${metrics.length} merged task(s):\n\n`;

  // Summary
  out += `  Median cycle: ${aggregate.medianCycleHuman ?? '-'}\n`;
  out += `  Total:        +${aggregate.totalAdditions}/-${aggregate.totalDeletions} across ${aggregate.totalChangedFiles} files\n\n`;

  // Table
  out += `  ${'Task ID'.padEnd(22)} ${'Task'.padEnd(40)} ${'Merged'.padEnd(12)} ${'Cycle'.padEnd(10)} ${'Size'.padEnd(14)}\n`;
  out += `  ${''.padEnd(22, '-')} ${''.padEnd(40, '-')} ${''.padEnd(12, '-')} ${''.padEnd(10, '-')} ${''.padEnd(14, '-')}\n`;

  for (const m of metrics) {
    const taskId = m.taskId.padEnd(22);
    const title = m.taskTitle.slice(0, 38).padEnd(40);
    const merged = m.mergedAt.slice(0, 10).padEnd(12);
    const cycle = (m.doingDurationHuman ?? '-').padEnd(10);
    const size = `+${m.additions ?? 0}/-${m.deletions ?? 0}`.padEnd(14);
    out += `  ${taskId} ${title} ${merged} ${cycle} ${size}\n`;
  }

  return { success: true, data: out };
}
