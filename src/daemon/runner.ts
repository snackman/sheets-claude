import { SheetsClient } from '../clients/sheets.js';
import { GitHubClient } from '../clients/github.js';
import { PreviewClient } from '../clients/preview.js';
import { TelegramClient } from '../clients/telegram.js';
import { parseTaskTable, getTodoTasks, ParsedTask } from '../parser/task-table.js';
import { loadGlobalConfig, loadProjectConfig, getConfigDir } from '../config.js';
import { Worker } from './worker.js';
import { DaemonState, getDaemonState } from './state.js';
import { AgentStateStore, generateAgentId } from '../state/agent-state.js';
import * as fs from 'fs';
import * as path from 'path';
import { execSync } from 'child_process';

export interface DaemonConfig {
  projectPath: string;
  pollIntervalMs: number;
  questionTimeoutMs: number;
  approvalTimeoutMs: number;
}

export class Daemon {
  private config: DaemonConfig;
  private telegram: TelegramClient;
  private sheets: SheetsClient;
  private github: GitHubClient;
  private preview: PreviewClient;
  private worker: Worker;
  private state: DaemonState;
  private agentStore: AgentStateStore;
  private running: boolean = false;
  private paused: boolean = false;

  constructor(config: DaemonConfig) {
    this.config = config;
    this.state = getDaemonState();

    // Initialize clients
    const globalConfig = loadGlobalConfig();
    if (!globalConfig.telegram?.botToken || !globalConfig.telegram?.chatId) {
      throw new Error('Telegram not configured. Run "sheets-claude setup"');
    }

    this.telegram = new TelegramClient(
      globalConfig.telegram.botToken,
      globalConfig.telegram.chatId
    );

    const projectConfig = loadProjectConfig(config.projectPath);
    if (!projectConfig?.sheet_url) {
      throw new Error('No sheet_url in project config');
    }

    this.sheets = new SheetsClient(projectConfig.sheet_url);
    this.github = new GitHubClient(config.projectPath);
    this.preview = new PreviewClient(config.projectPath);
    this.worker = new Worker(config.projectPath, this.telegram);
    this.agentStore = new AgentStateStore({ scope: 'project', projectRoot: config.projectPath });
  }

  async start(): Promise<void> {
    this.running = true;
    this.paused = false;

    await this.telegram.sendMessage(
      `🤖 *Daemon started*\n\n` +
      `Watching for tasks in: ${this.config.projectPath}\n\n` +
      `Commands:\n` +
      `/pause - Stop picking new tasks\n` +
      `/resume - Continue working\n` +
      `/skip - Skip current task\n` +
      `/status - What am I doing?\n` +
      `/stop - Shut down daemon`
    );

    await this.runLoop();
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.telegram.sendMessage('🛑 Daemon stopped');
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
  }

  isPaused(): boolean {
    return this.paused;
  }

  isRunning(): boolean {
    return this.running;
  }

  private async runLoop(): Promise<void> {
    while (this.running) {
      try {
        if (this.paused) {
          await this.sleep(5000);
          continue;
        }

        // Get next task
        const task = await this.getNextTask();
        if (!task) {
          await this.sleep(this.config.pollIntervalMs);
          continue;
        }

        // Process the task
        await this.processTask(task);

      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error('Daemon error:', msg);
        await this.telegram.sendMessage(`❌ Error: ${msg}`);
        await this.sleep(10000); // Wait before retrying
      }
    }
  }

  private async getNextTask(): Promise<ParsedTask | null> {
    const table = await this.sheets.fetchViaGViz();
    const tasks = parseTaskTable(table);
    const todoTasks = getTodoTasks(tasks);

    if (todoTasks.length === 0) {
      return null;
    }

    // Sort by priority and return highest
    todoTasks.sort((a, b) => b.priorityValue - a.priorityValue);
    return todoTasks[0];
  }

  private async processTask(task: ParsedTask): Promise<void> {
    const state = this.state;
    state.setCurrentTask({
      taskId: task.id,
      description: task.task,
      status: 'awaiting_start_approval',
    });

    // SECURITY: Require approval before starting ANY task
    await this.telegram.sendMessage(
      `⚠️ *New task requires approval*\n\n` +
      `**${task.task}**\n\n` +
      `Priority: ${task.priority || 'none'}\n` +
      `ID: ${task.id}\n\n` +
      `⚡ Reply /approve to start working\n` +
      `⏭️ Reply /skip to skip this task`
    );

    // Wait for start approval
    const startApproved = await this.waitForApproval();
    if (!startApproved) {
      await this.telegram.sendMessage(`⏭️ Task skipped: ${task.task.substring(0, 50)}...`);
      state.clearCurrentTask();
      return;
    }

    state.updateCurrentTask({ status: 'starting' });
    const agentId = generateAgentId();
    await this.agentStore.start(task.id, agentId, { status: 'starting' });
    await this.telegram.sendMessage(`🚀 Starting approved task...`);

    // Look up the actual row number by TaskID
    const rowIndex = await this.sheets.findRowByTaskId(task.id);
    if (!rowIndex) {
      await this.telegram.sendMessage(`❌ Could not find row for TaskID "${task.id}". The task may need a TaskID assigned.`);
      state.clearCurrentTask();
      return;
    }

    const branchName = this.createBranchName(task);
    const worktreePath = this.getWorktreePath(branchName);
    let worktreeCreated = false;

    try {
      state.updateCurrentTask({ branch: branchName, status: 'branching' });
      await this.telegram.sendMessage(`🌿 Creating branch: \`${branchName}\``);

      // Update sheet to "Doing"
      await this.sheets.updateTaskStage(rowIndex, 'Doing');

      const globalConfig = loadGlobalConfig();
      if (globalConfig.memberId) {
        try {
          await this.sheets.updateTaskLeadId(rowIndex, globalConfig.memberId);
        } catch (e) {
          // Lead ID column might not exist - log but continue
          console.warn(`[Daemon] Could not update Lead ID: ${e instanceof Error ? e.message : e}`);
        }
      }

      // Create worktree with new branch
      this.createWorktree(branchName, worktreePath);
      worktreeCreated = true;

      // Update agent state with branch/worktree info
      await this.agentStore.heartbeat(task.id, {
        branch: branchName,
        worktreePath,
        status: 'working',
      });

      // Set worker to use the worktree path
      this.worker.setWorkingPath(worktreePath);

      // Do the work
      state.updateCurrentTask({ status: 'working' });
      this.worker.setAgentTracking(this.agentStore, task.id);
      await this.telegram.sendMessage(`💻 Claude is working on the task...\n\n_I'll send questions here if Claude needs input._`);
      const workResult = await this.worker.doTask(task);

      if (!workResult.success) {
        throw new Error(workResult.error || 'Task failed');
      }

      // Commit and push (in worktree)
      state.updateCurrentTask({ status: 'pushing' });
      const hasChanges = this.hasUncommittedChangesIn(worktreePath);

      if (!hasChanges) {
        // No changes made - ask Claude what clarification is needed
        await this.telegram.sendMessage(
          `⚠️ *No changes made*\n\n` +
          `Asking Claude what clarification is needed...`
        );

        // Get clarification questions from Claude
        const clarification = await this.worker.getClarificationQuestions(task);

        await this.telegram.sendMessage(
          `❓ *Clarification needed for task:*\n\n` +
          `${task.task.substring(0, 100)}...\n\n` +
          `**Questions:**\n${clarification.substring(0, 500)}\n\n` +
          `Reply /stuck to mark as Stuck, or /skip to leave as To Do`
        );

        // Wait for decision on whether to mark as Stuck
        const markAsStuck = await this.waitForStuckDecision();

        if (markAsStuck) {
          await this.sheets.updateTaskStage(rowIndex, 'Stuck');
          await this.sheets.appendTaskNotes(
            rowIndex,
            `[Auto] Clarification needed:\n${clarification}`
          );
          await this.telegram.sendMessage(`📌 Task marked as Stuck with questions in Notes.`);
        } else {
          await this.telegram.sendMessage(`⏭️ Task left as To Do. Will retry later.`);
        }
        return;
      }

      // Stage, commit, and push
      await this.telegram.sendMessage(`📤 Pushing changes...`);
      this.stageAllIn(worktreePath);
      this.commitIn(worktreePath, workResult.commitMessage || `feat: ${task.task}`);
      this.pushIn(worktreePath, branchName);

      // Create PR
      state.updateCurrentTask({ status: 'pr' });
      await this.agentStore.heartbeat(task.id, { status: 'pr' });
      await this.telegram.sendMessage(`📝 Creating pull request...`);
      const pr = await this.github.createPullRequest(
        task.task,
        `## Task\n${task.task}\n\n## Notes\n${task.notes || 'None'}\n\n---\n_Automated by sheets-claude_`,
        branchName
      );
      state.updateCurrentTask({ prNumber: pr.number });
      await this.agentStore.heartbeat(task.id, { prNumber: pr.number });

      // Wait for preview
      state.updateCurrentTask({ status: 'preview' });
      await this.agentStore.heartbeat(task.id, { status: 'review' });
      await this.telegram.sendMessage(`👀 Waiting for preview deployment...`);
      const deployment = await this.preview.waitForPreview(branchName, 120000);
      const previewUrl = deployment?.url || this.preview.generateVercelPreviewUrl(branchName);

      // Update sheet to "Review" stage
      await this.sheets.updateTaskStage(rowIndex, 'Review');

      // Notify - but DON'T wait for approval (move to next task immediately)
      await this.telegram.sendMessage(
        `✅ *PR Ready for Review*\n\n` +
        `**${task.task}**\n\n` +
        `🔗 Preview: ${previewUrl}\n` +
        `🔗 PR: ${pr.url}\n\n` +
        `Use /merge ${pr.number} to merge\n` +
        `Use /close ${pr.number} to close without merging\n\n` +
        `_Moving to next task..._`
      );

    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await this.telegram.sendMessage(`❌ Task failed: ${msg}`);
      await this.sheets.updateTaskStage(rowIndex, 'todo');
      await this.sheets.appendTaskNotes(rowIndex, `Failed: ${msg}`);
    } finally {
      // Clean up agent tracking
      await this.agentStore.stop(task.id).catch(() => {});
      this.worker.clearAgentTracking();
      // Clean up worktree
      if (worktreeCreated) {
        this.removeWorktree(worktreePath);
      }
      // Reset worker path
      this.worker.setWorkingPath(this.config.projectPath);
      state.clearCurrentTask();
    }
  }

  // Worktree helpers
  private getWorktreePath(branchName: string): string {
    const worktreesDir = path.join(this.config.projectPath, '.worktrees');
    if (!fs.existsSync(worktreesDir)) {
      fs.mkdirSync(worktreesDir, { recursive: true });
    }
    return path.join(worktreesDir, branchName);
  }

  private createWorktree(branchName: string, worktreePath: string): void {
    // Remove existing worktree if present
    if (fs.existsSync(worktreePath)) {
      this.removeWorktree(worktreePath);
    }

    // Check if branch already exists
    let branchExists = false;
    try {
      execSync(`git rev-parse --verify "${branchName}"`, {
        cwd: this.config.projectPath,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      branchExists = true;
    } catch {
      branchExists = false;
    }

    if (branchExists) {
      // Delete the existing branch first
      try {
        execSync(`git branch -D "${branchName}"`, {
          cwd: this.config.projectPath,
          encoding: 'utf-8',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch {
        // Branch might be checked out elsewhere, force delete
        console.warn(`[Daemon] Could not delete existing branch ${branchName}, will try to reuse`);
      }
    }

    // Create new worktree with new branch
    try {
      execSync(`git worktree add "${worktreePath}" -b "${branchName}"`, {
        cwd: this.config.projectPath,
        encoding: 'utf-8',
      });
    } catch (e) {
      // If branch still exists, try creating worktree without -b flag
      execSync(`git worktree add "${worktreePath}" "${branchName}"`, {
        cwd: this.config.projectPath,
        encoding: 'utf-8',
      });
    }
  }

  private removeWorktree(worktreePath: string): void {
    try {
      execSync(`git worktree remove "${worktreePath}" --force`, {
        cwd: this.config.projectPath,
        encoding: 'utf-8',
      });
    } catch {
      // Force cleanup if git command fails
      if (fs.existsSync(worktreePath)) {
        fs.rmSync(worktreePath, { recursive: true, force: true });
      }
      // Prune worktree list
      try {
        execSync('git worktree prune', {
          cwd: this.config.projectPath,
          encoding: 'utf-8',
        });
      } catch {}
    }
  }

  private hasUncommittedChangesIn(worktreePath: string): boolean {
    const status = execSync('git status --porcelain', {
      cwd: worktreePath,
      encoding: 'utf-8',
    }).trim();
    return status.length > 0;
  }

  private stageAllIn(worktreePath: string): void {
    execSync('git add -A', {
      cwd: worktreePath,
      encoding: 'utf-8',
    });
  }

  private commitIn(worktreePath: string, message: string): void {
    execSync(`git commit -m "${message.replace(/"/g, '\\"')}"`, {
      cwd: worktreePath,
      encoding: 'utf-8',
    });
  }

  private pushIn(worktreePath: string, branchName: string): void {
    execSync(`git push -u origin "${branchName}"`, {
      cwd: worktreePath,
      encoding: 'utf-8',
    });
  }

  private createBranchName(task: ParsedTask): string {
    const projectConfig = loadProjectConfig(this.config.projectPath);
    const prefix = projectConfig?.branch_prefix || 'task/';
    const slug = task.task
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .substring(0, 40);
    return `${prefix}${task.id}-${slug}`;
  }

  private async waitForApproval(): Promise<boolean> {
    const state = this.state;
    state.setAwaitingApproval(true);

    const startTime = Date.now();
    while (Date.now() - startTime < this.config.approvalTimeoutMs) {
      const decision = state.getApprovalDecision();
      if (decision !== null) {
        state.setAwaitingApproval(false);
        state.clearApprovalDecision();
        return decision;
      }
      await this.sleep(2000);
    }

    // Timeout - default to deny
    state.setAwaitingApproval(false);
    await this.telegram.sendMessage('⏰ Approval timed out. Skipping task.');
    return false;
  }

  private async waitForStuckDecision(): Promise<boolean> {
    // Reuse the approval mechanism: /stuck = true, /skip = false
    const state = this.state;
    state.setAwaitingApproval(true);

    const startTime = Date.now();
    const timeout = 300000; // 5 minute timeout for stuck decision

    while (Date.now() - startTime < timeout) {
      const decision = state.getApprovalDecision();
      if (decision !== null) {
        state.setAwaitingApproval(false);
        state.clearApprovalDecision();
        return decision;
      }
      await this.sleep(2000);
    }

    // Timeout - default to not marking as stuck
    state.setAwaitingApproval(false);
    await this.telegram.sendMessage('⏰ Decision timed out. Leaving task as To Do.');
    return false;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}
