import * as fs from 'fs';
import * as path from 'path';
import { AgentState } from './agent-state.js';

export const BEGIN_MARKER = '<!-- BEGIN ACTIVE_AGENTS -->';
export const END_MARKER = '<!-- END ACTIVE_AGENTS -->';

/**
 * Render a markdown table of active agents.
 */
export function renderActiveAgentsTable(agents: AgentState[]): string {
  if (agents.length === 0) return `## Active Agents\n\n_No active agents._\n`;

  let md = `## Active Agents\n\n`;
  md += `| Task | Status | Branch | PR | Last Heartbeat | Age |\n`;
  md += `|------|--------|--------|----|----------------|-----|\n`;

  const now = Date.now();
  for (const a of agents) {
    const lastMs = Date.parse(a.lastHeartbeat);
    const ageSec = Math.max(0, Math.floor((now - lastMs) / 1000));
    const age = ageSec < 60
      ? `${ageSec}s`
      : ageSec < 3600
        ? `${Math.floor(ageSec / 60)}m`
        : `${Math.floor(ageSec / 3600)}h${Math.floor((ageSec % 3600) / 60)}m`;
    const branch = a.branch ? `\`${a.branch}\`` : '-';
    const pr = a.prNumber ? `#${a.prNumber}` : '-';
    md += `| ${a.taskId} | ${a.status} | ${branch} | ${pr} | ${a.lastHeartbeat.slice(11, 19)} | ${age} |\n`;
  }

  return md;
}

/**
 * Update (or create) the ACTIVE_AGENTS section in status.md.
 *
 * If the file exists and contains marker comments, replace the region between them.
 * If the file exists but has no markers, append the block at the end.
 * If the file doesn't exist, create it with a heading and the block.
 */
export function updateStatusMd(
  projectRoot: string,
  sectionMd: string,
): { written: boolean; created: boolean } {
  const filePath = path.join(projectRoot, 'status.md');
  const block = `${BEGIN_MARKER}\n${sectionMd}${END_MARKER}\n`;

  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, `# Project Status\n\n${block}`, 'utf-8');
    return { written: true, created: true };
  }

  const content = fs.readFileSync(filePath, 'utf-8');

  if (content.includes(BEGIN_MARKER) && content.includes(END_MARKER)) {
    const re = new RegExp(`${escapeRegex(BEGIN_MARKER)}[\\s\\S]*?${escapeRegex(END_MARKER)}\\n?`);
    const next = content.replace(re, block);
    if (next !== content) {
      fs.writeFileSync(filePath, next, 'utf-8');
    }
    return { written: next !== content, created: false };
  }

  // No markers found — append at end
  const sep = content.endsWith('\n') ? '' : '\n';
  fs.writeFileSync(filePath, `${content}${sep}\n${block}`, 'utf-8');
  return { written: true, created: false };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
