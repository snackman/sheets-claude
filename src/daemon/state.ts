import * as fs from 'fs';
import * as path from 'path';
import { getConfigDir, ensureConfigDir } from '../config.js';

export interface CurrentTask {
  taskId: string;
  description: string;
  status: 'awaiting_start_approval' | 'starting' | 'branching' | 'working' | 'pushing' | 'pr' | 'preview' | 'awaiting_approval' | 'merging';
  branch?: string;
  prNumber?: number;
}

export interface DaemonStateData {
  currentTask?: CurrentTask;
  awaitingApproval: boolean;
  approvalDecision: boolean | null;
  pendingQuestions: Array<{
    id: string;
    question: string;
    answer?: string;
  }>;
  skipRequested: boolean;
}

const STATE_FILE = 'daemon-state.json';

export class DaemonState {
  private state: DaemonStateData;
  private statePath: string;

  constructor() {
    ensureConfigDir();
    this.statePath = path.join(getConfigDir(), STATE_FILE);
    this.state = this.load();
  }

  private load(): DaemonStateData {
    try {
      if (fs.existsSync(this.statePath)) {
        const raw = fs.readFileSync(this.statePath, 'utf-8');
        return JSON.parse(raw);
      }
    } catch {}
    return {
      awaitingApproval: false,
      approvalDecision: null,
      pendingQuestions: [],
      skipRequested: false,
    };
  }

  private save(): void {
    fs.writeFileSync(this.statePath, JSON.stringify(this.state, null, 2));
  }

  refresh(): void {
    this.state = this.load();
  }

  // Current task
  setCurrentTask(task: CurrentTask): void {
    this.state.currentTask = task;
    this.save();
  }

  updateCurrentTask(updates: Partial<CurrentTask>): void {
    if (this.state.currentTask) {
      this.state.currentTask = { ...this.state.currentTask, ...updates };
      this.save();
    }
  }

  getCurrentTask(): CurrentTask | undefined {
    return this.state.currentTask;
  }

  clearCurrentTask(): void {
    this.state.currentTask = undefined;
    this.state.skipRequested = false;
    this.save();
  }

  // Approval
  setAwaitingApproval(awaiting: boolean): void {
    this.state.awaitingApproval = awaiting;
    if (awaiting) {
      this.state.approvalDecision = null;
    }
    this.save();
  }

  isAwaitingApproval(): boolean {
    this.refresh();
    return this.state.awaitingApproval;
  }

  setApprovalDecision(approved: boolean): void {
    this.state.approvalDecision = approved;
    this.save();
  }

  getApprovalDecision(): boolean | null {
    this.refresh();
    return this.state.approvalDecision;
  }

  clearApprovalDecision(): void {
    this.state.approvalDecision = null;
    this.save();
  }

  // Questions
  addQuestion(question: string): string {
    const id = `q_${Date.now()}`;
    this.state.pendingQuestions.push({ id, question });
    this.save();
    return id;
  }

  answerQuestion(index: number, answer: string): boolean {
    const unanswered = this.state.pendingQuestions.filter(q => !q.answer);
    if (index >= 0 && index < unanswered.length) {
      unanswered[index].answer = answer;
      this.save();
      return true;
    }
    return false;
  }

  getPendingQuestions(): Array<{ id: string; question: string }> {
    this.refresh();
    return this.state.pendingQuestions.filter(q => !q.answer);
  }

  getAnsweredQuestions(): Array<{ id: string; question: string; answer: string }> {
    return this.state.pendingQuestions
      .filter(q => q.answer)
      .map(q => ({ id: q.id, question: q.question, answer: q.answer! }));
  }

  clearQuestions(): void {
    this.state.pendingQuestions = [];
    this.save();
  }

  // Skip
  requestSkip(): void {
    this.state.skipRequested = true;
    this.save();
  }

  isSkipRequested(): boolean {
    this.refresh();
    return this.state.skipRequested;
  }

  clearSkipRequest(): void {
    this.state.skipRequested = false;
    this.save();
  }

  // Status description
  getStatusDescription(): string {
    const task = this.state.currentTask;
    if (!task) {
      return 'Idle - waiting for tasks';
    }

    const statusMessages: Record<string, string> = {
      awaiting_start_approval: '⚠️ Waiting for your approval to START',
      starting: '🚀 Starting task',
      branching: '🌿 Creating branch',
      working: '💻 Implementing',
      pushing: '📤 Pushing changes',
      pr: '📝 Creating PR',
      preview: '👀 Waiting for preview',
      awaiting_approval: '⏳ Waiting for your approval to MERGE',
      merging: '🔀 Merging',
    };

    let status = `**${task.description}**\n\n`;
    status += `Status: ${statusMessages[task.status] || task.status}\n`;
    if (task.branch) status += `Branch: \`${task.branch}\`\n`;
    if (task.prNumber) status += `PR: #${task.prNumber}\n`;

    return status;
  }
}

// Singleton
let daemonState: DaemonState | null = null;

export function getDaemonState(): DaemonState {
  if (!daemonState) {
    daemonState = new DaemonState();
  }
  return daemonState;
}
