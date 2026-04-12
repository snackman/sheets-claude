/**
 * Plan file validator
 *
 * Validates plan markdown files against the canonical template structure.
 * Checks for required sections, metadata, and optionally verifies
 * that listed file paths exist on disk.
 */

import * as fs from 'fs';
import * as path from 'path';

// ============================================================================
// Types
// ============================================================================

export interface ValidationIssue {
  level: 'error' | 'warn';
  message: string;
  line?: number;
}

export interface ValidationResult {
  path: string;
  ok: boolean;
  missingRequired: string[];
  missingOptional: string[];
  issues: ValidationIssue[];
  fileChecks?: { listed: string[]; missing: string[] };
}

// ============================================================================
// Constants
// ============================================================================

const REQUIRED_SECTIONS = ['Problem', 'Files Modified', 'Implementation Steps', 'Verification'];
const OPTIONAL_SECTIONS = ['Root Cause', 'Edge Cases'];

/**
 * Map of normalized heading keywords to their canonical section name.
 * "Files Modified" should also match "Files to Modify" and "Files to Create/Modify".
 */
const HEADING_ALIASES: Record<string, string[]> = {
  'Problem': ['problem'],
  'Files Modified': ['files modified', 'files to modify', 'files to create/modify', 'files to create or modify'],
  'Implementation Steps': ['implementation steps', 'implementation'],
  'Verification': ['verification', 'verify'],
  'Root Cause': ['root cause'],
  'Edge Cases': ['edge cases', 'edge case'],
};

// Regex to extract H2 headings: lines starting with "## " with optional trailing colon
const HEADING_REGEX = /^##\s+([^\n]+?)\s*:?\s*$/gm;

// ============================================================================
// Core validator
// ============================================================================

/**
 * Validate a plan file against the canonical template.
 *
 * @param filePath - Path to the plan markdown file
 * @param opts.strict - If true, verify that file paths listed in "Files Modified" exist on disk
 * @param opts.repoRoot - Root directory for resolving file paths (default: cwd)
 * @returns ValidationResult
 */
export function validatePlanFile(
  filePath: string,
  opts: { strict?: boolean; repoRoot?: string } = {}
): ValidationResult {
  const result: ValidationResult = {
    path: filePath,
    ok: true,
    missingRequired: [],
    missingOptional: [],
    issues: [],
  };

  // Read file
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf-8');
  } catch (err) {
    result.ok = false;
    result.issues.push({
      level: 'error',
      message: `Cannot read file: ${err instanceof Error ? err.message : String(err)}`,
    });
    result.missingRequired = [...REQUIRED_SECTIONS];
    return result;
  }

  // Extract all H2 headings
  const foundHeadings: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = HEADING_REGEX.exec(content)) !== null) {
    foundHeadings.push(match[1].trim());
  }

  // Normalize headings for matching
  const normalizedFound = foundHeadings.map(h => h.toLowerCase());

  // Check each required section
  for (const section of REQUIRED_SECTIONS) {
    const aliases = HEADING_ALIASES[section] || [section.toLowerCase()];
    const present = aliases.some(alias => normalizedFound.some(h => h === alias));
    if (!present) {
      result.missingRequired.push(section);
      result.issues.push({
        level: 'error',
        message: `Missing required section: ${section}`,
      });
    }
  }

  // Check each optional section
  for (const section of OPTIONAL_SECTIONS) {
    const aliases = HEADING_ALIASES[section] || [section.toLowerCase()];
    const present = aliases.some(alias => normalizedFound.some(h => h === alias));
    if (!present) {
      result.missingOptional.push(section);
      result.issues.push({
        level: 'warn',
        message: `Optional section "${section}" not present`,
      });
    }
  }

  // Check for **Task ID:** metadata line
  const taskIdRegex = /\*\*Task ID:\*\*/i;
  if (!taskIdRegex.test(content)) {
    result.issues.push({
      level: 'error',
      message: 'Missing **Task ID:** metadata line',
    });
  }

  // Strict mode: verify file paths in "Files Modified" section
  if (opts.strict) {
    const repoRoot = opts.repoRoot || process.cwd();
    const fileChecks = extractAndCheckFiles(content, foundHeadings, normalizedFound, repoRoot);
    result.fileChecks = fileChecks;
    for (const missing of fileChecks.missing) {
      result.issues.push({
        level: 'error',
        message: `Files Modified path does not exist: ${missing}`,
      });
    }
  }

  // Determine ok status: only errors make it fail, not warnings
  result.ok = !result.issues.some(i => i.level === 'error');

  return result;
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Extract file paths from the "Files Modified" (or equivalent) section
 * and check if they exist on disk.
 */
function extractAndCheckFiles(
  content: string,
  foundHeadings: string[],
  normalizedFound: string[],
  repoRoot: string
): { listed: string[]; missing: string[] } {
  const aliases = HEADING_ALIASES['Files Modified']!;

  // Find the index of the Files Modified heading
  const headingIndex = normalizedFound.findIndex(h => aliases.includes(h));
  if (headingIndex === -1) {
    return { listed: [], missing: [] };
  }

  const headingText = foundHeadings[headingIndex];

  // Find the section content between this heading and the next H2 (or end of file)
  const headingPattern = new RegExp(
    `^##\\s+${escapeRegex(headingText)}\\s*:?\\s*$`,
    'gm'
  );
  const headingMatch = headingPattern.exec(content);
  if (!headingMatch) {
    return { listed: [], missing: [] };
  }

  const sectionStart = headingMatch.index + headingMatch[0].length;
  const nextHeadingMatch = /^##\s+/m.exec(content.slice(sectionStart));
  const sectionEnd = nextHeadingMatch
    ? sectionStart + nextHeadingMatch.index
    : content.length;
  const sectionContent = content.slice(sectionStart, sectionEnd);

  // Extract bullet items: lines starting with "- " or "* "
  const bulletRegex = /^[\s]*[-*]\s+(.+)$/gm;
  const listed: string[] = [];
  const missing: string[] = [];

  let bulletMatch: RegExpExecArray | null;
  while ((bulletMatch = bulletRegex.exec(sectionContent)) !== null) {
    let entry = bulletMatch[1].trim();

    // Split on em-dash or double-hyphen to separate path from description
    entry = entry.split(/\s*[—–]\s*/)[0].trim();
    entry = entry.split(/\s*--\s*/)[0].trim();

    // Strip backticks
    entry = entry.replace(/`/g, '');

    // Skip empty entries or section sub-headers (### New, ### Modified)
    if (!entry || entry.startsWith('#')) continue;

    // Normalize path separators
    entry = entry.replace(/\\/g, '/');

    listed.push(entry);

    // Resolve and check existence
    const resolved = path.resolve(repoRoot, entry);
    if (!fs.existsSync(resolved)) {
      missing.push(entry);
    }
  }

  return { listed, missing };
}

/**
 * Escape special regex characters in a string.
 */
function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ============================================================================
// Formatting helpers (used by CLI)
// ============================================================================

/**
 * Format a single ValidationResult as human-readable text.
 */
export function formatSingleResult(result: ValidationResult): string {
  const lines: string[] = [];
  lines.push(`Plan: ${result.path}`);
  lines.push(`  ${result.ok ? 'ok' : 'FAIL'}`);
  lines.push(`  Required:   ${REQUIRED_SECTIONS.join(', ')}`);

  if (result.missingRequired.length > 0) {
    lines.push(`  Missing:    ${result.missingRequired.join(', ')}`);
  }

  if (result.missingOptional.length > 0) {
    lines.push(`  Optional:   ${result.missingOptional.join(' (warning), ')} (warning)`);
  }

  if (result.issues.length > 0) {
    lines.push(`  Issues:`);
    for (const issue of result.issues) {
      lines.push(`    ${issue.level.padEnd(5)}  ${issue.message}`);
    }
  }

  if (result.fileChecks) {
    if (result.fileChecks.listed.length > 0) {
      lines.push(`  Files listed: ${result.fileChecks.listed.length}`);
    }
    if (result.fileChecks.missing.length > 0) {
      lines.push(`  Files missing: ${result.fileChecks.missing.join(', ')}`);
    }
  }

  return lines.join('\n');
}

/**
 * Format aggregate validation results as human-readable text.
 */
export function formatAggregateResult(results: ValidationResult[]): string {
  const lines: string[] = [];
  lines.push(`Validating ${results.length} plan file${results.length === 1 ? '' : 's'}...\n`);

  for (const r of results) {
    if (r.ok) {
      lines.push(`  ok    ${r.path}`);
    } else {
      lines.push(`  FAIL  ${r.path}`);
      for (const issue of r.issues.filter(i => i.level === 'error')) {
        lines.push(`        - ${issue.message}`);
      }
    }
  }

  const okCount = results.filter(r => r.ok).length;
  const failCount = results.length - okCount;
  lines.push(`\n${okCount} ok, ${failCount} failed`);

  return lines.join('\n');
}
