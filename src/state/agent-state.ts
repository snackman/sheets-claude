import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { getConfigDir } from '../config.js';

// ============================================================================
// Types
// ============================================================================

export type AgentStatus = 'starting' | 'working' | 'pushing' | 'pr' | 'review' | 'done' | 'failed';

export interface AgentState {
  taskId: string;
  agentId: string;
  pid?: number;
  hostname?: string;
  worktreePath?: string;
  branch?: string;
  prNumber?: number;
  status: AgentStatus;
  startedAt: string;
  lastHeartbeat: string;
  notes?: string;
}

export interface AgentStateFile {
  version: 1;
  agents: Record<string, AgentState>;  // keyed by taskId
  updatedAt: string;
}

export interface AgentStateStoreOptions {
  scope?: 'project' | 'global' | 'auto';
  projectRoot?: string;
}

export interface StaleAgent extends AgentState {
  staleForMs: number;
  pidAlive?: boolean;
}

// ============================================================================
// Constants
// ============================================================================

const DEFAULT_STALE_THRESHOLD_MS = 30 * 60 * 1000; // 30 minutes
const LOCK_STALE_MS = 2 * 60 * 1000;               // 2 minutes
const LOCK_RETRY_MS = 50;
const LOCK_MAX_WAIT_MS = 5000;

// ============================================================================
// Helpers
// ============================================================================

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    if (e.code === 'EPERM') return true;
    return false;
  }
}

export function generateAgentId(): string {
  return `agent-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
}

// ============================================================================
// AgentStateStore
// ============================================================================

export class AgentStateStore {
  private filePath: string;
  private lockPath: string;
  private dir: string;

  constructor(opts: AgentStateStoreOptions = {}) {
    const scope = opts.scope || 'auto';
    let useProject = false;
    let root = opts.projectRoot;

    if (scope === 'project' || scope === 'auto') {
      root = root || this.findProjectRoot(process.cwd()) || undefined;
      if (root && fs.existsSync(path.join(root, '.sheets-claude.json'))) {
        useProject = true;
      } else if (scope === 'project') {
        throw new Error('Project scope requested but no .sheets-claude.json found');
      }
    }

    if (useProject && root) {
      this.dir = path.join(root, '.sheets-claude');
    } else {
      this.dir = path.join(getConfigDir(), 'state');
    }
    this.filePath = path.join(this.dir, 'agents.json');
    this.lockPath = path.join(this.dir, 'agents.lock');
    if (!fs.existsSync(this.dir)) fs.mkdirSync(this.dir, { recursive: true });
  }

  // --------------------------------------------------------------------------
  // Project root detection
  // --------------------------------------------------------------------------

  private findProjectRoot(start: string): string | null {
    let cur = path.resolve(start);
    while (true) {
      if (fs.existsSync(path.join(cur, '.sheets-claude.json'))) return cur;
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  }

  // --------------------------------------------------------------------------
  // Lock primitives
  // --------------------------------------------------------------------------

  private async acquireLock(): Promise<void> {
    const start = Date.now();
    while (true) {
      try {
        const fd = fs.openSync(this.lockPath, 'wx');
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, host: os.hostname(), at: Date.now() }));
        fs.closeSync(fd);
        return;
      } catch (e: any) {
        if (e.code !== 'EEXIST') throw e;
        // Lock file exists — check if stale
        try {
          const stat = fs.statSync(this.lockPath);
          if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
            try { fs.unlinkSync(this.lockPath); } catch { /* ignore */ }
            continue;
          }
        } catch { /* stat failed, file may have been removed */ }
        // Timeout — proceed without lock as last resort
        if (Date.now() - start > LOCK_MAX_WAIT_MS) {
          console.warn('[AgentStateStore] Lock acquisition timed out, proceeding without lock');
          return;
        }
        await new Promise(r => setTimeout(r, LOCK_RETRY_MS));
      }
    }
  }

  private releaseLock(): void {
    try { fs.unlinkSync(this.lockPath); } catch { /* ignore */ }
  }

  // --------------------------------------------------------------------------
  // File primitives
  // --------------------------------------------------------------------------

  private readFile(): AgentStateFile {
    try {
      if (!fs.existsSync(this.filePath)) {
        return { version: 1, agents: {}, updatedAt: new Date().toISOString() };
      }
      const raw = fs.readFileSync(this.filePath, 'utf-8');
      const parsed = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null || !parsed.agents) {
        return { version: 1, agents: {}, updatedAt: new Date().toISOString() };
      }
      return parsed as AgentStateFile;
    } catch {
      // Corrupted file — back it up and start fresh
      try {
        const backup = `${this.filePath}.corrupt.${Date.now()}`;
        fs.copyFileSync(this.filePath, backup);
        console.warn(`[AgentStateStore] Corrupted agents.json backed up to ${backup}`);
      } catch { /* ignore */ }
      return { version: 1, agents: {}, updatedAt: new Date().toISOString() };
    }
  }

  private writeFileAtomic(state: AgentStateFile): void {
    state.updatedAt = new Date().toISOString();
    const tmp = `${this.filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf-8');
    fs.renameSync(tmp, this.filePath);
  }

  private async mutate(fn: (state: AgentStateFile) => AgentStateFile | void): Promise<AgentStateFile> {
    await this.acquireLock();
    try {
      const cur = this.readFile();
      const next = fn(cur) || cur;
      this.writeFileAtomic(next);
      return next;
    } finally {
      this.releaseLock();
    }
  }

  // --------------------------------------------------------------------------
  // Public API
  // --------------------------------------------------------------------------

  async start(taskId: string, agentId: string, opts: Partial<AgentState> = {}): Promise<AgentState> {
    const now = new Date().toISOString();
    const entry: AgentState = {
      taskId,
      agentId,
      pid: opts.pid ?? process.pid,
      hostname: opts.hostname ?? os.hostname(),
      worktreePath: opts.worktreePath,
      branch: opts.branch,
      prNumber: opts.prNumber,
      status: opts.status ?? 'starting',
      startedAt: now,
      lastHeartbeat: now,
      notes: opts.notes,
    };
    await this.mutate(state => { state.agents[taskId] = entry; });
    return entry;
  }

  async heartbeat(taskId: string, statusUpdate?: Partial<AgentState>): Promise<AgentState | null> {
    let result: AgentState | null = null;
    await this.mutate(state => {
      const cur = state.agents[taskId];
      if (!cur) return;
      const updated: AgentState = { ...cur, ...statusUpdate, lastHeartbeat: new Date().toISOString() };
      state.agents[taskId] = updated;
      result = updated;
    });
    return result;
  }

  async stop(taskId: string): Promise<void> {
    await this.mutate(state => { delete state.agents[taskId]; });
  }

  list(): AgentState[] {
    return Object.values(this.readFile().agents);
  }

  find(taskId: string): AgentState | null {
    return this.readFile().agents[taskId] || null;
  }

  listStale(thresholdMs: number = DEFAULT_STALE_THRESHOLD_MS): StaleAgent[] {
    const now = Date.now();
    return this.list().reduce<StaleAgent[]>((acc, a) => {
      const last = Date.parse(a.lastHeartbeat);
      const staleForMs = now - last;
      if (staleForMs > thresholdMs) {
        acc.push({ ...a, staleForMs, pidAlive: a.pid != null ? isPidAlive(a.pid) : undefined });
      }
      return acc;
    }, []);
  }
}
