import * as fs from 'fs';
import * as path from 'path';

// ============================================================================
// Types
// ============================================================================

export interface ParsedPlan {
  /** Path to the plan file relative to the plans directory, e.g. "crust-97038-conflict-detection.md" */
  planFile: string;
  /** Absolute path to the plan file */
  planPath: string;
  /** Task ID extracted from filename ("crust-97038") or null if it doesn't match the pattern */
  taskId: string | null;
  /** File paths discovered under "Files to Modify" / "Files Modified" / "Files to Create/Modify" */
  modifiedFiles: string[];
  /** Non-fatal warnings (e.g. "Files to Modify section not found") */
  warnings: string[];
}

export interface ConflictEntry {
  /** Normalized file path (forward slashes, no leading ./, no backticks) */
  file: string;
  /** Plans that all claim to modify this file (length >= 2) */
  plans: Array<{
    taskId: string | null;
    planFile: string;
  }>;
}

export interface ConflictReport {
  /** Plans directory that was scanned (relative to cwd) */
  plansDir: string;
  /** Total plan files scanned (excluding _template.md and plans/done/) */
  scannedPlanCount: number;
  /** Plans that had no parseable Files Modified section */
  plansWithoutFileSection: string[];
  /** All parsed plans, in scan order */
  parsedPlans: ParsedPlan[];
  /** Conflicts: files touched by 2+ plans */
  conflicts: ConflictEntry[];
  /** True if there are zero conflicts */
  ok: boolean;
}

// ============================================================================
// Constants
// ============================================================================

const HEADING_REGEX =
  /^(#{1,6})\s+(Files\s+(?:to\s+)?(?:Create\s*\/\s*Modify|Modified|to\s+Modify))\s*:?\s*$/i;

// ============================================================================
// Parsing helpers
// ============================================================================

export function extractTaskIdFromFilename(fileName: string): string | null {
  const base = fileName.replace(/\.md$/i, '');
  const m = base.match(/^([a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)*-\d{3,})/i);
  return m ? m[1].toLowerCase() : null;
}

export function normalizeFilePathBullet(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;

  // Strip bullet markers
  s = s.replace(/^[-*+]\s+/, '').replace(/^\d+\.\s+/, '');

  // Strip bold/italic emphasis
  s = s.replace(/^\*\*(.+)\*\*$/, '$1').replace(/^\*(.+)\*$/, '$1');

  // Take only the part before any em/en/dash separator that introduces a description
  const dashSplit = s.split(/\s+[—–-]\s+/);
  s = dashSplit[0].trim();

  // Strip backticks
  s = s.replace(/^`+|`+$/g, '').trim();

  // Strip trailing punctuation
  s = s.replace(/[,;:]+$/, '').trim();

  // Strip leading "./" or ".\"
  s = s.replace(/^\.[\\/]/, '');

  // Normalize separators
  s = s.replace(/\\/g, '/');

  if (!s) return null;
  const looksLikePath = s.includes('/') || /\.[a-z0-9]+$/i.test(s);
  if (!looksLikePath) return null;
  if (/\s/.test(s)) return null; // any remaining whitespace = not a clean path
  return s;
}

// ============================================================================
// Plan file parser
// ============================================================================

export function parsePlanFile(planPath: string): ParsedPlan {
  const planFile = path.basename(planPath);
  const taskId = extractTaskIdFromFilename(planFile);
  const result: ParsedPlan = {
    planFile,
    planPath,
    taskId,
    modifiedFiles: [],
    warnings: [],
  };

  let raw: string;
  try {
    raw = fs.readFileSync(planPath, 'utf-8');
  } catch (e) {
    result.warnings.push(`Could not read plan: ${e instanceof Error ? e.message : String(e)}`);
    return result;
  }

  const lines = raw.split(/\r?\n/);

  // Find the heading
  let headingIdx = -1;
  let headingLevel = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(HEADING_REGEX);
    if (m) {
      headingIdx = i;
      headingLevel = m[1].length;
      break;
    }
  }

  if (headingIdx === -1) {
    result.warnings.push('No "Files to Modify" / "Files Modified" / "Files to Create/Modify" section found');
    return result;
  }

  const seen = new Set<string>();
  for (let i = headingIdx + 1; i < lines.length; i++) {
    const line = lines[i];

    const headingMatch = line.match(/^(#{1,6})\s+/);
    if (headingMatch && headingMatch[1].length <= headingLevel) {
      break;
    }

    // Sub-heading: try to normalize as a path
    if (headingMatch && headingMatch[1].length > headingLevel) {
      const subTitle = line.replace(/^#{1,6}\s+/, '').trim();
      const norm = normalizeFilePathBullet(subTitle);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        result.modifiedFiles.push(norm);
      }
      continue;
    }

    // Bullet item
    const bulletMatch = line.match(/^\s*(?:[-*+]|\d+\.)\s+(.*)$/);
    if (!bulletMatch) continue;

    const norm = normalizeFilePathBullet(bulletMatch[1]);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      result.modifiedFiles.push(norm);
    }
  }

  if (result.modifiedFiles.length === 0) {
    result.warnings.push('Heading found but no file paths could be extracted');
  }

  return result;
}

// ============================================================================
// Directory scanner
// ============================================================================

export function scanPlansDirectory(plansDir: string): ParsedPlan[] {
  if (!fs.existsSync(plansDir)) return [];
  const entries = fs.readdirSync(plansDir, { withFileTypes: true });
  const plans: ParsedPlan[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name.startsWith('.')) continue;
    if (!entry.name.toLowerCase().endsWith('.md')) continue;
    if (entry.name.toLowerCase() === '_template.md') continue;
    plans.push(parsePlanFile(path.join(plansDir, entry.name)));
  }
  return plans;
}

// ============================================================================
// Conflict report builder
// ============================================================================

export function buildConflictReport(plansDir: string): ConflictReport {
  const parsedPlans = scanPlansDirectory(plansDir);
  const fileMap = new Map<string, Array<{ taskId: string | null; planFile: string }>>();
  const plansWithoutFileSection: string[] = [];

  for (const plan of parsedPlans) {
    if (plan.modifiedFiles.length === 0) {
      plansWithoutFileSection.push(plan.planFile);
      continue;
    }
    for (const file of plan.modifiedFiles) {
      const arr = fileMap.get(file) ?? [];
      if (!arr.some((p) => p.planFile === plan.planFile)) {
        arr.push({ taskId: plan.taskId, planFile: plan.planFile });
      }
      fileMap.set(file, arr);
    }
  }

  const conflicts: ConflictEntry[] = [];
  for (const [file, plans] of fileMap.entries()) {
    if (plans.length >= 2) {
      conflicts.push({ file, plans });
    }
  }

  conflicts.sort((a, b) => {
    if (b.plans.length !== a.plans.length) return b.plans.length - a.plans.length;
    return a.file.localeCompare(b.file);
  });

  return {
    plansDir,
    scannedPlanCount: parsedPlans.length,
    plansWithoutFileSection,
    parsedPlans,
    conflicts,
    ok: conflicts.length === 0,
  };
}
