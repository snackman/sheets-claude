import {
  loadPendingState,
  savePendingState,
  PendingState,
} from '../config.js';

export interface PendingQuestion {
  id: string;
  taskId: string;
  question: string;
  answer?: string;
  timestamp: number;
}

export interface PendingPermission {
  id: string;
  tool: string;
  input: Record<string, unknown>;
  project?: string;
  taskId?: string;
  status: 'pending' | 'approved' | 'denied';
  timestamp: number;
}

export interface CurrentTask {
  taskId: string;
  description: string;
  branch?: string;
  prNumber?: number;
}

/**
 * State manager for pending questions and permissions
 */
export class StateManager {
  private state: PendingState;

  constructor() {
    this.state = loadPendingState();
  }

  // Refresh state from disk
  refresh(): void {
    this.state = loadPendingState();
  }

  // Save state to disk
  save(): void {
    savePendingState(this.state);
  }

  // Questions
  addQuestion(taskId: string, question: string): string {
    const id = `q_${Date.now()}_${Math.random().toString(36).substring(7)}`;
    this.state.questions.push({
      id,
      taskId,
      question,
      timestamp: Date.now(),
    });
    this.save();
    return id;
  }

  answerQuestion(questionId: string, answer: string): boolean {
    const question = this.state.questions.find(q => q.id === questionId);
    if (!question) return false;
    question.answer = answer;
    this.save();
    return true;
  }

  answerQuestionByIndex(index: number, answer: string): boolean {
    // Get unanswered questions
    const unanswered = this.state.questions.filter(q => !q.answer);
    if (index < 0 || index >= unanswered.length) return false;
    unanswered[index].answer = answer;
    this.save();
    return true;
  }

  getPendingQuestions(): PendingQuestion[] {
    return this.state.questions.filter(q => !q.answer);
  }

  getAnsweredQuestions(taskId?: string): PendingQuestion[] {
    return this.state.questions.filter(q => {
      if (!q.answer) return false;
      if (taskId && q.taskId !== taskId) return false;
      return true;
    });
  }

  clearQuestions(taskId?: string): void {
    if (taskId) {
      this.state.questions = this.state.questions.filter(q => q.taskId !== taskId);
    } else {
      this.state.questions = [];
    }
    this.save();
  }

  // Permissions
  addPermission(
    tool: string,
    input: Record<string, unknown>,
    project?: string,
    taskId?: string
  ): string {
    const id = `perm_${Date.now()}_${Math.random().toString(36).substring(7)}`;
    this.state.permissions.push({
      id,
      tool,
      input,
      project,
      taskId,
      status: 'pending',
      timestamp: Date.now(),
    });
    this.save();
    return id;
  }

  approvePermission(permissionId?: string): PendingPermission | null {
    // If no ID, approve the most recent pending permission
    const pending = permissionId
      ? this.state.permissions.find(p => p.id === permissionId && p.status === 'pending')
      : this.state.permissions.find(p => p.status === 'pending');

    if (!pending) return null;
    pending.status = 'approved';
    this.save();
    return pending;
  }

  denyPermission(permissionId?: string): PendingPermission | null {
    const pending = permissionId
      ? this.state.permissions.find(p => p.id === permissionId && p.status === 'pending')
      : this.state.permissions.find(p => p.status === 'pending');

    if (!pending) return null;
    pending.status = 'denied';
    this.save();
    return pending;
  }

  getPendingPermissions(): PendingPermission[] {
    return this.state.permissions.filter(p => p.status === 'pending');
  }

  getPermission(permissionId: string): PendingPermission | undefined {
    return this.state.permissions.find(p => p.id === permissionId);
  }

  clearPermissions(): void {
    this.state.permissions = [];
    this.save();
  }

  // Cleanup old entries (older than 24 hours)
  cleanupOld(): void {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    this.state.questions = this.state.questions.filter(q => q.timestamp > cutoff);
    this.state.permissions = this.state.permissions.filter(p => p.timestamp > cutoff);
    this.save();
  }

  // Current task
  setCurrentTask(task: CurrentTask | undefined): void {
    this.state.currentTask = task;
    this.save();
  }

  getCurrentTask(): CurrentTask | undefined {
    return this.state.currentTask;
  }

  updateCurrentTask(updates: Partial<CurrentTask>): void {
    if (this.state.currentTask) {
      this.state.currentTask = { ...this.state.currentTask, ...updates };
      this.save();
    }
  }

  clearCurrentTask(): void {
    this.state.currentTask = undefined;
    this.save();
  }
}

// Singleton instance
let stateManager: StateManager | null = null;

export function getStateManager(): StateManager {
  if (!stateManager) {
    stateManager = new StateManager();
  }
  return stateManager;
}
