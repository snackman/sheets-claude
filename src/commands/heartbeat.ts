import { AgentStateStore, generateAgentId, AgentStatus, StaleAgent } from '../state/agent-state.js';
import { renderActiveAgentsTable, updateStatusMd } from '../state/status-md.js';

// ============================================================================
// Helpers
// ============================================================================

/**
 * Parse a human-friendly duration string into milliseconds.
 * Supports: 30m, 2h, 90s, 1h30m, etc.
 */
function parseDuration(input: string): number | null {
  const pattern = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i;
  const match = input.trim().match(pattern);
  if (!match) return null;

  const hours = parseInt(match[1] || '0', 10);
  const minutes = parseInt(match[2] || '0', 10);
  const seconds = parseInt(match[3] || '0', 10);

  const totalMs = (hours * 3600 + minutes * 60 + seconds) * 1000;
  return totalMs > 0 ? totalMs : null;
}

function formatDuration(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const minutes = Math.floor(totalSec / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainMin = minutes % 60;
  return remainMin > 0 ? `${hours}h${remainMin}m` : `${hours}h`;
}

// ============================================================================
// CLI Result type (matches cli.ts convention)
// ============================================================================

interface CLIResult {
  success: boolean;
  data?: any;
  error?: string;
}

// ============================================================================
// Commands
// ============================================================================

/**
 * Register a new agent for a task.
 *
 * Usage: sheets-claude agent-start <taskId> [--branch <name>] [--worktree <path>] [--status <status>] [--notes <text>]
 */
export async function cmdAgentStart(
  positional: string[],
  flags: Record<string, string | boolean>,
): Promise<CLIResult> {
  const taskId = positional[0];
  if (!taskId) {
    return { success: false, error: 'Task ID required. Usage: sheets-claude agent-start <taskId>' };
  }

  try {
    const store = new AgentStateStore();
    const agentId = generateAgentId();
    const entry = await store.start(taskId, agentId, {
      branch: typeof flags.branch === 'string' ? flags.branch : undefined,
      worktreePath: typeof flags.worktree === 'string' ? flags.worktree : undefined,
      status: (typeof flags.status === 'string' ? flags.status : 'starting') as AgentStatus,
      notes: typeof flags.notes === 'string' ? flags.notes : undefined,
    });

    return {
      success: true,
      data: {
        message: `Agent registered: ${agentId} for task ${taskId}`,
        agentId: entry.agentId,
        taskId: entry.taskId,
        status: entry.status,
      },
    };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Send a heartbeat for an active agent.
 *
 * Usage: sheets-claude heartbeat <taskId> [--status <status>] [--notes <text>] [--branch <name>] [--pr <number>] [--auto-start]
 */
export async function cmdHeartbeat(
  positional: string[],
  flags: Record<string, string | boolean>,
): Promise<CLIResult> {
  const taskId = positional[0];
  if (!taskId) {
    return { success: false, error: 'Task ID required. Usage: sheets-claude heartbeat <taskId>' };
  }

  try {
    const store = new AgentStateStore();
    const statusUpdate: Record<string, any> = {};
    if (typeof flags.status === 'string') statusUpdate.status = flags.status;
    if (typeof flags.notes === 'string') statusUpdate.notes = flags.notes;
    if (typeof flags.branch === 'string') statusUpdate.branch = flags.branch;
    if (typeof flags.pr === 'string') statusUpdate.prNumber = parseInt(flags.pr, 10);

    let result = await store.heartbeat(taskId, statusUpdate);

    // Auto-start: if the agent doesn't exist yet, create it
    if (!result && flags['auto-start']) {
      const agentId = generateAgentId();
      result = await store.start(taskId, agentId, {
        status: (typeof flags.status === 'string' ? flags.status : 'working') as AgentStatus,
        branch: typeof flags.branch === 'string' ? flags.branch : undefined,
        notes: typeof flags.notes === 'string' ? flags.notes : undefined,
      });
      return {
        success: true,
        data: {
          message: `Agent auto-started and heartbeat sent for ${taskId}`,
          agentId: result.agentId,
          lastHeartbeat: result.lastHeartbeat,
        },
      };
    }

    if (!result) {
      return { success: false, error: `No active agent for task "${taskId}". Use --auto-start to create one.` };
    }

    return {
      success: true,
      data: {
        message: `Heartbeat sent for ${taskId}`,
        lastHeartbeat: result.lastHeartbeat,
        status: result.status,
      },
    };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Unregister an agent for a task.
 *
 * Usage: sheets-claude agent-stop <taskId>
 */
export async function cmdAgentStop(
  positional: string[],
  _flags: Record<string, string | boolean>,
): Promise<CLIResult> {
  const taskId = positional[0];
  if (!taskId) {
    return { success: false, error: 'Task ID required. Usage: sheets-claude agent-stop <taskId>' };
  }

  try {
    const store = new AgentStateStore();
    await store.stop(taskId);

    return {
      success: true,
      data: { message: `Agent stopped for task ${taskId}` },
    };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * List all active agents.
 *
 * Usage: sheets-claude agents [--json] [--update-status-md]
 */
export async function cmdAgents(
  _positional: string[],
  flags: Record<string, string | boolean>,
): Promise<CLIResult> {
  try {
    const store = new AgentStateStore();
    const agents = store.list();

    // Optionally update status.md
    if (flags['update-status-md']) {
      const table = renderActiveAgentsTable(agents);
      // Find project root by walking up from cwd
      const pathMod = await import('path');
      const fsMod = await import('fs');
      let projectRoot = process.cwd();
      let cur = projectRoot;
      while (true) {
        if (fsMod.existsSync(pathMod.join(cur, '.sheets-claude.json'))) {
          projectRoot = cur;
          break;
        }
        const parent = pathMod.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      const result = updateStatusMd(projectRoot, table);
      if (result.created) {
        console.error('Created status.md with active agents table');
      } else if (result.written) {
        console.error('Updated active agents section in status.md');
      }
    }

    if (flags.json || flags.j) {
      return { success: true, data: agents };
    }

    // Human-readable output
    if (agents.length === 0) {
      return { success: true, data: 'No active agents.' };
    }

    let output = `Active agents (${agents.length}):\n\n`;
    const now = Date.now();
    for (const a of agents) {
      const lastMs = Date.parse(a.lastHeartbeat);
      const ageSec = Math.max(0, Math.floor((now - lastMs) / 1000));
      const age = ageSec < 60
        ? `${ageSec}s ago`
        : ageSec < 3600
          ? `${Math.floor(ageSec / 60)}m ago`
          : `${Math.floor(ageSec / 3600)}h${Math.floor((ageSec % 3600) / 60)}m ago`;

      output += `  ${a.taskId}  [${a.status}]\n`;
      output += `    Agent: ${a.agentId} (pid: ${a.pid ?? 'unknown'})\n`;
      output += `    Branch: ${a.branch || '-'}\n`;
      if (a.prNumber) output += `    PR: #${a.prNumber}\n`;
      output += `    Last heartbeat: ${age}\n`;
      if (a.notes) output += `    Notes: ${a.notes}\n`;
      output += '\n';
    }

    return { success: true, data: output };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Check for stale (stuck) agents.
 *
 * Usage: sheets-claude check-stale [--threshold <duration>] [--cleanup] [--json]
 */
export async function cmdCheckStale(
  _positional: string[],
  flags: Record<string, string | boolean>,
): Promise<CLIResult> {
  try {
    const store = new AgentStateStore();

    // Parse threshold
    let thresholdMs = 30 * 60 * 1000; // default 30m
    if (typeof flags.threshold === 'string') {
      const parsed = parseDuration(flags.threshold);
      if (parsed === null) {
        return {
          success: false,
          error: `Invalid threshold format: "${flags.threshold}". Use format like 30m, 2h, 90s, 1h30m.`,
        };
      }
      thresholdMs = parsed;
    }

    const staleAgents = store.listStale(thresholdMs);

    if (flags.json || flags.j) {
      return { success: true, data: staleAgents };
    }

    if (staleAgents.length === 0) {
      return {
        success: true,
        data: `No stale agents found (threshold: ${formatDuration(thresholdMs)}).`,
      };
    }

    let output = `Stale agents (${staleAgents.length}, threshold: ${formatDuration(thresholdMs)}):\n\n`;
    for (const a of staleAgents) {
      const pidStatus = a.pidAlive === true ? 'ALIVE' : a.pidAlive === false ? 'DEAD' : 'UNKNOWN';
      output += `  ${a.taskId}  [${a.status}]  stale for ${formatDuration(a.staleForMs)}\n`;
      output += `    Agent: ${a.agentId} (pid: ${a.pid ?? 'unknown'}, ${pidStatus})\n`;
      output += `    Branch: ${a.branch || '-'}\n`;
      if (a.prNumber) output += `    PR: #${a.prNumber}\n`;
      if (a.notes) output += `    Notes: ${a.notes}\n`;
      output += '\n';
    }

    // Cleanup suggestions (does NOT execute anything)
    if (flags.cleanup) {
      output += `Suggested cleanup commands:\n\n`;
      for (const a of staleAgents) {
        output += `  sheets-claude agent-stop ${a.taskId}\n`;
        if (a.branch) {
          output += `  # git worktree remove <worktree-path>  (if worktree exists)\n`;
        }
      }
    }

    return { success: true, data: output };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}
