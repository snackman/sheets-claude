/**
 * Merge metrics — types, computation, persistence, and query helpers.
 *
 * Metrics are local-only sidecar files stored alongside archived plans
 * in `plans/done/`. The source of truth is `_index.json`; the markdown
 * `_index.md` is regenerated on every write.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { PullRequestWithStats } from './clients/github.js';

// ============================================================================
// Constants & Types
// ============================================================================

export const METRICS_SCHEMA_VERSION = 1;

export interface MergeMetric {
  schemaVersion: number;
  taskId: string;
  taskTitle: string;
  prNumber: number;
  prUrl: string;
  mergedAt: string;            // ISO-8601 UTC
  mergedBy: string | null;
  mergeCommitSha: string | null;

  // Cycle time
  doingStartedAt: string | null;
  doingDurationMs: number | null;
  doingDurationHuman: string | null;

  // Size of work
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;

  // Review info
  reviewers: string[];
  reviewCount: number;

  // Stretch
  checksPassedFirstTry: boolean | null;

  branch: string | null;
  notes: string;
}

export interface MetricsIndex {
  schemaVersion: number;
  updatedAt: string;
  metrics: MergeMetric[];      // ordered oldest -> newest
}

export interface CaptureMetricResult {
  metric: MergeMetric | null;
  warnings: string[];
  jsonPath: string;
  mdPath: string;
  written: boolean;
}

// ============================================================================
// Pure helpers
// ============================================================================

/**
 * Format milliseconds as a human-friendly duration string.
 *
 * Examples: `0s`, `59s`, `2m 5s`, `1h 5m`, `3d 4h`, `1d`
 */
export function humanDuration(ms: number): string {
  if (ms < 0 || !Number.isFinite(ms)) return '0s';
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) {
    const remSec = sec % 60;
    return remSec ? `${min}m ${remSec}s` : `${min}m`;
  }
  const hr = Math.floor(min / 60);
  if (hr < 24) {
    const remMin = min % 60;
    return remMin ? `${hr}h ${remMin}m` : `${hr}h`;
  }
  const day = Math.floor(hr / 24);
  const remHr = hr % 24;
  return remHr ? `${day}d ${remHr}h` : `${day}d`;
}

/**
 * Extract the "Started work" timestamp from task notes.
 *
 * Notes are appended via SheetsClient.appendTaskNotes() prefixed with date:
 *   "2026-04-09: Started work on branch: ricotta-31311-metrics"
 *
 * Returns the FIRST "Started work" line as ISO-8601 UTC midnight, or null.
 * Day-level precision is acceptable for v1.
 */
export function extractDoingTimestamp(notes: string): string | null {
  if (!notes) return null;
  const lines = notes.split(/\r?\n/);
  const re = /^(\d{4}-\d{2}-\d{2})\s*:\s*Started\s+work/i;
  for (const raw of lines) {
    const m = raw.trim().match(re);
    if (m) {
      const d = new Date(`${m[1]}T00:00:00Z`);
      if (!isNaN(d.getTime())) return d.toISOString();
    }
  }
  return null;
}

// ============================================================================
// Metric construction
// ============================================================================

export function buildMergeMetric(args: {
  taskId: string;
  taskTitle: string;
  pr: PullRequestWithStats;
  notes: string;
  extraNotes?: string;
}): MergeMetric {
  const { taskId, taskTitle, pr, notes } = args;
  const mergedAt = pr.mergedAt || new Date().toISOString();
  const doingStartedAt = extractDoingTimestamp(notes);

  let doingDurationMs: number | null = null;
  let doingDurationHuman: string | null = null;
  if (doingStartedAt) {
    const start = new Date(doingStartedAt).getTime();
    const end = new Date(mergedAt).getTime();
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
      doingDurationMs = end - start;
      doingDurationHuman = humanDuration(doingDurationMs);
    }
  }

  return {
    schemaVersion: METRICS_SCHEMA_VERSION,
    taskId,
    taskTitle,
    prNumber: pr.number,
    prUrl: pr.url,
    mergedAt,
    mergedBy: pr.mergedBy,
    mergeCommitSha: pr.mergeCommitSha,
    doingStartedAt,
    doingDurationMs,
    doingDurationHuman,
    additions: pr.additions,
    deletions: pr.deletions,
    changedFiles: pr.changedFiles,
    reviewers: pr.reviewers,
    reviewCount: pr.reviewCount,
    checksPassedFirstTry: null,
    branch: pr.headBranch ?? null,
    notes: args.extraNotes ?? '',
  };
}

// ============================================================================
// Persistence
// ============================================================================

/**
 * Read the metrics index from `dir/_index.json`.
 * Returns a fresh empty index if the file doesn't exist or is corrupt.
 */
export function readMetricsIndex(dir: string, onWarn?: (msg: string) => void): MetricsIndex {
  const filePath = path.join(dir, '_index.json');
  if (!fs.existsSync(filePath)) {
    return { schemaVersion: METRICS_SCHEMA_VERSION, updatedAt: new Date().toISOString(), metrics: [] };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as MetricsIndex;
    if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as any).metrics)) {
      throw new Error('Index is not valid');
    }
    return parsed;
  } catch (e) {
    onWarn?.(`Could not read ${filePath}: ${e instanceof Error ? e.message : String(e)}. Backing up and starting fresh.`);
    try {
      fs.renameSync(filePath, `${filePath}.corrupt-${Date.now()}.bak`);
    } catch { /* best effort */ }
    return { schemaVersion: METRICS_SCHEMA_VERSION, updatedAt: new Date().toISOString(), metrics: [] };
  }
}

/**
 * Render the metrics index as a Markdown table.
 * The MD file always carries a banner that `_index.json` is the source of truth.
 */
export function renderMetricsMarkdown(index: MetricsIndex): string {
  let md = `# Merged Task Metrics\n`;
  md += `_Generated by sheets-claude. Source of truth: \`_index.json\`. Schema v${index.schemaVersion}._\n`;
  md += `_Last updated: ${index.updatedAt}_\n\n`;
  md += `| Task ID | Task | PR | Merged | Cycle | +/- | Files | Reviewers |\n`;
  md += `|---------|------|----|--------|-------|-----|-------|-----------|\n`;
  const rows = [...index.metrics].sort((a, b) => b.mergedAt.localeCompare(a.mergedAt));
  for (const m of rows) {
    const task = m.taskTitle.replace(/\|/g, '\\|').slice(0, 60);
    const pr = `[#${m.prNumber}](${m.prUrl})`;
    const merged = m.mergedAt.slice(0, 10);
    const cycle = m.doingDurationHuman ?? '-';
    const plusMinus = (m.additions != null && m.deletions != null) ? `+${m.additions}/-${m.deletions}` : '-';
    const files = m.changedFiles != null ? String(m.changedFiles) : '-';
    const reviewers = m.reviewers.length > 0 ? m.reviewers.join(', ') : '-';
    md += `| ${m.taskId} | ${task} | ${pr} | ${merged} | ${cycle} | ${plusMinus} | ${files} | ${reviewers} |\n`;
  }
  return md;
}

/**
 * Persist a metric to `_index.json` and regenerate `_index.md`.
 *
 * - Atomic via temp-file + rename.
 * - Idempotent: replaces existing entry by `prNumber`.
 * - Never throws; returns warnings instead.
 */
export function captureAndPersistMetric(
  metric: MergeMetric,
  opts: { dir?: string; cwd?: string } = {}
): CaptureMetricResult {
  const cwd = opts.cwd ?? process.cwd();
  const dir = opts.dir ?? path.join(cwd, 'plans', 'done');
  const jsonPath = path.join(dir, '_index.json');
  const mdPath = path.join(dir, '_index.md');
  const warnings: string[] = [];

  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const index = readMetricsIndex(dir, w => warnings.push(w));

    // Idempotent upsert by prNumber
    const existingIdx = index.metrics.findIndex(m => m.prNumber === metric.prNumber);
    if (existingIdx >= 0) index.metrics[existingIdx] = metric;
    else index.metrics.push(metric);
    index.updatedAt = new Date().toISOString();
    index.schemaVersion = METRICS_SCHEMA_VERSION;

    // Atomic JSON write
    const tmpJson = `${jsonPath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpJson, JSON.stringify(index, null, 2), 'utf-8');
    fs.renameSync(tmpJson, jsonPath);

    // Always-overwritten Markdown sidecar
    const md = renderMetricsMarkdown(index);
    const tmpMd = `${mdPath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpMd, md, 'utf-8');
    fs.renameSync(tmpMd, mdPath);

    return { metric, warnings, jsonPath, mdPath, written: true };
  } catch (e) {
    warnings.push(`Failed to persist metric: ${e instanceof Error ? e.message : String(e)}`);
    return { metric, warnings, jsonPath, mdPath, written: false };
  }
}

// ============================================================================
// Query helpers
// ============================================================================

/**
 * Return the last N metrics, sorted newest-first.
 */
export function getLastMetrics(n: number, dir: string): MergeMetric[] {
  const index = readMetricsIndex(dir);
  return [...index.metrics]
    .sort((a, b) => b.mergedAt.localeCompare(a.mergedAt))
    .slice(0, n);
}

/**
 * Find a metric by task ID. Returns the most recent if there are duplicates.
 */
export function findMetricByTaskId(taskId: string, dir: string): MergeMetric | null {
  const index = readMetricsIndex(dir);
  const matches = index.metrics
    .filter(m => m.taskId === taskId)
    .sort((a, b) => b.mergedAt.localeCompare(a.mergedAt));
  return matches[0] ?? null;
}
