import { TelegramClient } from '../clients/telegram.js';
import { ParsedTask } from '../parser/task-table.js';
import { getDaemonState, DaemonState } from './state.js';
import { AgentStateStore } from '../state/agent-state.js';
import * as fs from 'fs';
import * as path from 'path';
import { spawn, ChildProcessWithoutNullStreams } from 'child_process';

// Sensitive environment variable patterns to remove before running Claude
const SENSITIVE_ENV_PATTERNS = [
  /^AWS_/i,
  /^AZURE_/i,
  /^GCP_/i,
  /^GOOGLE_/i,
  /^SSH_/i,
  /^GPG_/i,
  /^STRIPE_/i,
  /^TWILIO_/i,
  /^SENDGRID_/i,
  /^MAILGUN_/i,
  /^DATABASE_/i,
  /^DB_/i,
  /^MONGO/i,
  /^POSTGRES/i,
  /^MYSQL/i,
  /^REDIS_/i,
  /^SECRET/i,
  /^PRIVATE/i,
  /^API_KEY/i,
  /^APIKEY/i,
  /^AUTH_/i,
  /^TOKEN/i,  // But we'll whitelist GITHUB_TOKEN below
  /^PASSWORD/i,
  /^CREDENTIAL/i,
  /^NPM_TOKEN/i,
  /^NUGET_/i,
  /^PYPI_/i,
  /^DOCKERHUB_/i,
  /^SLACK_/i,
  /^DISCORD_/i,
  /^TELEGRAM_/i,
  /^OPENAI_/i,
  /^ANTHROPIC_/i,
  /^COHERE_/i,
  /^HUGGING/i,
];

// Env vars to explicitly keep (needed for Claude/git to work)
const SAFE_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'USERNAME',
  'USERPROFILE',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'TERM',
  'SHELL',
  'EDITOR',
  'VISUAL',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'GITHUB_TOKEN',  // Needed for PR creation
  'SystemRoot',    // Windows
  'COMSPEC',       // Windows
  'PATHEXT',       // Windows
  'OS',            // Windows
  'APPDATA',       // Windows
  'LOCALAPPDATA',  // Windows
  'ProgramFiles',  // Windows
  'ProgramFiles(x86)', // Windows
  'CommonProgramFiles', // Windows
  'windir',        // Windows
  'NUMBER_OF_PROCESSORS', // Windows
  'PROCESSOR_ARCHITECTURE', // Windows
];

/**
 * Create a sanitized environment for Claude Code
 * Removes sensitive credentials while keeping what's needed to function
 */
function createSanitizedEnv(): Record<string, string> {
  const sanitized: Record<string, string> = {};

  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;

    // Always allow safe vars
    if (SAFE_ENV_ALLOWLIST.includes(key)) {
      sanitized[key] = value;
      continue;
    }

    // Check if it matches a sensitive pattern
    const isSensitive = SENSITIVE_ENV_PATTERNS.some(pattern => pattern.test(key));
    if (isSensitive) {
      console.log(`[Security] Stripped env var: ${key}`);
      continue;
    }

    // Allow other vars that don't match sensitive patterns
    sanitized[key] = value;
  }

  return sanitized;
}

export interface WorkResult {
  success: boolean;
  commitMessage?: string;
  error?: string;
  filesChanged?: string[];
}

/**
 * Patterns that indicate Claude is asking a question and waiting for input
 */
const QUESTION_PATTERNS = [
  // Claude's AskUserQuestion tool output format
  /\?[\s]*$/m,                           // Ends with question mark
  /\[1\].*\[2\]/s,                        // Numbered options
  /Option \d+:/i,                         // "Option 1:", "Option 2:"
  /Please (choose|select|pick|specify)/i, // Prompt to choose
  /Which (one|option|approach)/i,         // Which question
  /Do you want to/i,                      // Confirmation
  /Should I/i,                            // Asking for direction
  /Enter.*:/i,                            // "Enter X:"
  /Type.*:/i,                             // "Type X:"
];

/**
 * Patterns that indicate Claude is asking for permission (auto-approve these)
 */
const PERMISSION_PATTERNS = [
  /I need permission to/i,
  /May I (edit|modify|create|delete|write)/i,
  /Can I (edit|modify|create|delete|write)/i,
  /permission to (edit|modify|create|delete|write)/i,
  /I'm ready to make.*changes/i,
];

/**
 * Check if output looks like Claude is asking a question
 */
function detectQuestion(output: string): boolean {
  return QUESTION_PATTERNS.some(pattern => pattern.test(output));
}

/**
 * Check if Claude is asking for permission to edit files
 */
function detectPermissionRequest(output: string): boolean {
  return PERMISSION_PATTERNS.some(pattern => pattern.test(output));
}

/**
 * Parse batch questions from Claude output (numbered list format)
 */
function parseQuestions(output: string): string[] {
  const lines = output.split('\n');
  const questions: string[] = [];

  // Look for numbered questions: "1. Question?" or "1) Question?"
  const numberedPattern = /^\s*(\d+)[.)]\s*(.+\?)\s*$/;

  for (const line of lines) {
    const match = line.match(numberedPattern);
    if (match) {
      questions.push(match[2].trim());
    }
  }

  // If no numbered questions found, treat the whole thing as one question
  if (questions.length === 0 && output.trim().endsWith('?')) {
    questions.push(output.trim());
  }

  return questions;
}

export class Worker {
  private projectPath: string;
  private telegram: TelegramClient;
  private workingPath: string;
  private lastProgressUpdate = 0;
  private progressUpdateThrottleMs = 5000; // Min 5 seconds between updates
  private agentStore: AgentStateStore | null = null;
  private agentTaskId: string | null = null;
  private lastHeartbeatTime = 0;
  private heartbeatThrottleMs = 10000; // Min 10 seconds between heartbeats

  constructor(projectPath: string, telegram: TelegramClient) {
    this.projectPath = projectPath;
    this.workingPath = projectPath;
    this.telegram = telegram;
  }

  /**
   * Enable agent heartbeat tracking for the current task.
   */
  setAgentTracking(store: AgentStateStore, taskId: string): void {
    this.agentStore = store;
    this.agentTaskId = taskId;
    this.lastHeartbeatTime = 0;
  }

  /**
   * Disable agent heartbeat tracking.
   */
  clearAgentTracking(): void {
    this.agentStore = null;
    this.agentTaskId = null;
    this.lastHeartbeatTime = 0;
  }

  /**
   * Fire-and-forget heartbeat, throttled to once per 10 seconds.
   */
  private tickHeartbeat(): void {
    if (!this.agentStore || !this.agentTaskId) return;
    const now = Date.now();
    if (now - this.lastHeartbeatTime < this.heartbeatThrottleMs) return;
    this.lastHeartbeatTime = now;
    this.agentStore.heartbeat(this.agentTaskId).catch(() => {});
  }

  setWorkingPath(workingPath: string): void {
    this.workingPath = workingPath;
  }

  async doTask(task: ParsedTask): Promise<WorkResult> {
    const state = getDaemonState();

    try {
      // Build the prompt for Claude Code
      const prompt = this.buildPrompt(task);

      await this.telegram.sendMessage(
        `🔧 Working on task with Claude Code...\n\n` +
        `This may take a few minutes.`
      );

      // Run Claude Code CLI
      const result = await this.runClaudeCode(prompt);

      if (!result.success) {
        return { success: false, error: result.error };
      }

      // Check what files were changed
      const filesChanged = this.getChangedFiles();

      // Generate commit message
      const commitMessage = `feat: ${task.task.substring(0, 50)}`;

      return {
        success: true,
        commitMessage,
        filesChanged,
      };

    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, error: msg };
    }
  }

  private buildPrompt(task: ParsedTask): string {
    return `Implement this task from the project's task sheet:

**Task:** ${task.task}
**Notes:** ${task.notes || 'none'}

Instructions:
1. First, explore the codebase to understand the project structure and patterns
2. If the task requirements are unclear, ask clarifying questions (I'll answer via Telegram)
3. Implement the feature following existing code patterns
4. Make sure the code compiles/works before finishing

Take your time to understand the codebase before making changes.`;
  }

  private buildClarificationPrompt(task: ParsedTask): string {
    return `IMPORTANT: You are a code assistant. Do NOT greet me. Do NOT say hello. Just answer the question.

I tried to implement this task but couldn't figure out how:

TASK: "${task.task}"
NOTES: "${task.notes || 'none'}"

I need you to tell me what specific information is missing. List 2-4 specific questions that would help clarify this task. For example:
- What file or component should this be added to?
- What existing code pattern should this follow?
- What specific behavior is expected?

Output ONLY the questions as a numbered list. No greetings, no explanations.`;
  }

  async getClarificationQuestions(task: ParsedTask): Promise<string> {
    return new Promise((resolve) => {
      const sanitizedEnv = createSanitizedEnv();
      const prompt = this.buildClarificationPrompt(task);

      const systemPrompt = `You are a code analysis assistant. Do NOT greet users. Do NOT say hello. Output ONLY a numbered list of clarifying questions. No conversational text.`;

      const claude = spawn('claude', [
        '-p', prompt,
        '--append-system-prompt', systemPrompt,
        '--dangerously-skip-permissions',
        '--max-turns', '5'
      ], {
        cwd: this.workingPath,
        shell: true,
        env: sanitizedEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';

      const timeout = setTimeout(() => {
        claude.kill('SIGTERM');
        resolve('Unable to determine clarification needed.');
      }, 60000); // 1 minute timeout for clarification

      claude.stdout?.on('data', (data) => {
        stdout += data.toString();
      });

      claude.on('close', () => {
        clearTimeout(timeout);
        resolve(stdout.trim() || 'Task attempted but no changes made. Manual review needed.');
      });

      claude.on('error', () => {
        clearTimeout(timeout);
        resolve('Unable to determine clarification needed.');
      });
    });
  }

  private runClaudeCode(prompt: string): Promise<{ success: boolean; output?: string; error?: string }> {
    return new Promise((resolve) => {
      const state = getDaemonState();

      // SECURITY: Use sanitized environment to prevent credential leakage
      const sanitizedEnv = createSanitizedEnv();

      // Interactive system prompt - allow questions via Telegram
      const systemPrompt = `You are a code automation assistant working on tasks from a Google Sheet.

When you need clarification:
- Ask questions in a numbered list format (1. Question? 2. Question?)
- Wait for the user's response before proceeding
- Keep questions specific and actionable

Available tools: Glob, Read, Edit, Write, Bash

Start by analyzing the task, then implement it. Ask questions if the requirements are unclear.`;

      // Log the command being run for debugging
      console.log(`[Worker] Running: claude -p "${prompt.substring(0, 50)}..." (interactive mode with Telegram passthrough)`);

      const claude = spawn('claude', [
        '-p', prompt,
        '--system-prompt', systemPrompt,
        '--permission-mode', 'acceptEdits',
        '--dangerously-skip-permissions',
        '--max-turns', '50'
      ], {
        cwd: this.workingPath,
        shell: true,
        env: sanitizedEnv,
        stdio: ['pipe', 'pipe', 'pipe'], // Enable stdin for Q&A passthrough
      });

      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let outputBuffer = '';
      let questionCheckTimer: NodeJS.Timeout | null = null;

      // 30 minute timeout for complex tasks
      const timeout = setTimeout(() => {
        timedOut = true;
        claude.kill('SIGTERM');
      }, 1800000);

      // Check for questions after output settles (no new output for 2 seconds)
      const scheduleQuestionCheck = () => {
        if (questionCheckTimer) {
          clearTimeout(questionCheckTimer);
        }
        questionCheckTimer = setTimeout(async () => {
          await this.checkForQuestions(outputBuffer, claude, state);
          outputBuffer = ''; // Clear buffer after checking
        }, 2000);
      };

      claude.stdout?.on('data', (data) => {
        const chunk = data.toString();
        stdout += chunk;
        outputBuffer += chunk;

        // Log Claude's output in real-time
        console.log(`[Claude] ${chunk.substring(0, 200).replace(/\n/g, ' ')}`);

        // Send heartbeat (throttled)
        this.tickHeartbeat();

        // Send progress to Telegram (filtered)
        this.sendProgressUpdate(chunk);

        // Schedule question check after output settles
        scheduleQuestionCheck();
      });

      claude.stderr?.on('data', (data) => {
        const chunk = data.toString();
        stderr += chunk;
        console.log(`[Claude stderr] ${chunk.substring(0, 100).replace(/\n/g, ' ')}`);
      });

      claude.on('close', (code) => {
        clearTimeout(timeout);
        if (questionCheckTimer) {
          clearTimeout(questionCheckTimer);
        }

        if (timedOut) {
          resolve({ success: false, error: 'Claude Code timed out after 30 minutes' });
          return;
        }

        if (state.isSkipRequested()) {
          state.clearSkipRequest();
          resolve({ success: false, error: 'Task skipped by user' });
          return;
        }

        if (code === 0) {
          resolve({ success: true, output: stdout });
        } else {
          resolve({
            success: false,
            error: stderr || stdout || `Claude Code exited with code ${code}`
          });
        }
      });

      claude.on('error', (err) => {
        clearTimeout(timeout);
        if (questionCheckTimer) {
          clearTimeout(questionCheckTimer);
        }
        resolve({ success: false, error: `Failed to run Claude Code: ${err.message}` });
      });
    });
  }

  /**
   * Send filtered progress updates to Telegram
   * Only send significant milestones, not every line
   */
  private sendProgressUpdate(chunk: string): void {
    const now = Date.now();

    // Heartbeat on progress (throttled separately)
    this.tickHeartbeat();

    // Throttle updates
    if (now - this.lastProgressUpdate < this.progressUpdateThrottleMs) {
      return;
    }

    // Patterns for file operations (always interesting)
    const filePatterns = [
      /(?:Created|Wrote|Writing)\s+(?:file:?\s*)?[`'"]?([^\s`'"]+\.\w+)/i,
      /(?:Edited|Editing|Modified)\s+(?:file:?\s*)?[`'"]?([^\s`'"]+\.\w+)/i,
      /(?:Read|Reading)\s+(?:file:?\s*)?[`'"]?([^\s`'"]+\.\w+)/i,
    ];

    // Patterns for commands (sometimes interesting)
    const commandPatterns = [
      /Running:?\s+[`'"]?(.+?)[`'"]?\s*$/im,
      /Executing:?\s+[`'"]?(.+?)[`'"]?\s*$/im,
    ];

    // Error patterns (always send)
    const errorPatterns = [
      /Error:/i,
      /Failed:/i,
      /Exception:/i,
    ];

    // Check for file operations
    for (const pattern of filePatterns) {
      const match = chunk.match(pattern);
      if (match) {
        this.lastProgressUpdate = now;
        const filename = match[1].split('/').pop() || match[1];
        this.telegram.sendMessage(`📄 ${filename}`).catch(() => {});
        return;
      }
    }

    // Check for errors
    for (const pattern of errorPatterns) {
      if (pattern.test(chunk)) {
        this.lastProgressUpdate = now;
        const message = chunk.substring(0, 200).trim();
        this.telegram.sendMessage(`⚠️ \`${message}\``).catch(() => {});
        return;
      }
    }

    // Check for commands (less frequently)
    if (now - this.lastProgressUpdate > 15000) { // Only every 15s for commands
      for (const pattern of commandPatterns) {
        const match = chunk.match(pattern);
        if (match) {
          this.lastProgressUpdate = now;
          const cmd = match[1].substring(0, 50);
          this.telegram.sendMessage(`⚡ \`${cmd}\``).catch(() => {});
          return;
        }
      }
    }
  }

  /**
   * Check if Claude is asking questions and handle Q&A via Telegram
   */
  private async checkForQuestions(
    output: string,
    claudeProcess: ChildProcessWithoutNullStreams,
    state: DaemonState
  ): Promise<void> {
    // Auto-approve permission requests
    if (detectPermissionRequest(output)) {
      console.log('[Worker] Detected permission request, auto-approving');
      await this.telegram.sendMessage(`🔓 Auto-approved: Claude wants to edit files`);
      claudeProcess.stdin?.write('yes\n');
      return;
    }

    if (!detectQuestion(output)) {
      return;
    }

    console.log('[Worker] Detected question in Claude output');

    // Parse questions from output
    const questions = parseQuestions(output);
    if (questions.length === 0) {
      return;
    }

    // Clear any previous questions
    state.clearQuestions();

    // Format and send to Telegram
    let message = `❓ *Claude needs input:*\n\n`;
    questions.forEach((q, i) => {
      message += `${i + 1}. ${q}\n`;
      state.addQuestion(q);
    });
    message += `\n_Reply with /${questions.length === 1 ? '1' : '1-' + questions.length} your answer_`;

    await this.telegram.sendMessage(message);

    // Wait for answers (poll state)
    const answers = await this.waitForAnswers(state, questions.length, 300000); // 5 min timeout

    if (answers.length > 0) {
      // Send answers to Claude's stdin
      const response = answers.join('\n') + '\n';
      console.log(`[Worker] Sending answers to Claude: ${response.substring(0, 100)}`);
      claudeProcess.stdin?.write(response);
    } else {
      // Timeout - send a default response
      console.log('[Worker] No answers received, sending skip signal');
      claudeProcess.stdin?.write('skip\n');
    }
  }

  /**
   * Wait for user to answer questions via Telegram
   */
  private async waitForAnswers(
    state: DaemonState,
    expectedCount: number,
    timeoutMs: number
  ): Promise<string[]> {
    const startTime = Date.now();

    while (Date.now() - startTime < timeoutMs) {
      const answered = state.getAnsweredQuestions();
      if (answered.length >= expectedCount) {
        const answers = answered.map(q => q.answer);
        state.clearQuestions();
        return answers;
      }

      // Check if skip requested
      if (state.isSkipRequested()) {
        state.clearQuestions();
        return [];
      }

      // Poll every 2 seconds
      await new Promise(r => setTimeout(r, 2000));
    }

    // Timeout
    await this.telegram.sendMessage('⏰ Question timeout. Proceeding with defaults...');
    state.clearQuestions();
    return [];
  }

  private getChangedFiles(): string[] {
    try {
      const { execSync } = require('child_process');
      const output = execSync('git status --porcelain', {
        cwd: this.workingPath,
        encoding: 'utf-8',
      });

      return output
        .split('\n')
        .filter((line: string) => line.trim())
        .map((line: string) => line.substring(3).trim());
    } catch {
      return [];
    }
  }
}
