import { getStateManager } from './state.js';
import { TelegramClient } from '../clients/telegram.js';
import { loadGlobalConfig } from '../config.js';

/**
 * Permission check result for Claude Code hooks
 */
export interface PermissionResult {
  decision: 'approve' | 'block';
  reason?: string;
}

/**
 * Run permission check - called by Claude Code hook
 *
 * This is invoked when Claude Code attempts an action that may need approval.
 * It reads the hook input from stdin, checks if approval is needed,
 * and returns the decision to stdout.
 */
export async function runPermissionCheck(): Promise<void> {
  try {
    // Read hook input from stdin
    const input = await readStdin();
    const hookData = JSON.parse(input);

    const { tool, input: toolInput } = hookData;

    // Determine if this tool needs permission
    const needsPermission = shouldRequirePermission(tool, toolInput);

    if (!needsPermission) {
      // Auto-approve
      const result: PermissionResult = { decision: 'approve' };
      console.log(JSON.stringify(result));
      process.exit(0);
    }

    // Check if we have Telegram configured
    const config = loadGlobalConfig();
    if (!config.telegram?.botToken || !config.telegram?.chatId) {
      // No Telegram, auto-approve with warning
      console.error('Warning: Telegram not configured, auto-approving');
      const result: PermissionResult = { decision: 'approve' };
      console.log(JSON.stringify(result));
      process.exit(0);
    }

    // Send permission request to Telegram
    const telegram = new TelegramClient(
      config.telegram.botToken,
      config.telegram.chatId
    );

    const state = getStateManager();
    const description = formatToolDescription(tool, toolInput);

    const permissionId = state.addPermission(
      tool,
      { description, ...toolInput },
      process.cwd(),
      state.getCurrentTask()?.taskId
    );

    // Send message to Telegram
    await telegram.sendPermissionRequest(
      tool,
      description,
      process.cwd(),
      state.getCurrentTask()?.taskId
    );

    // Poll for response
    const decision = await pollForDecision(permissionId, 300000); // 5 minute timeout

    const result: PermissionResult = {
      decision: decision === 'approved' ? 'approve' : 'block',
      reason: decision === 'denied' ? 'Denied by user via Telegram' : undefined,
    };

    console.log(JSON.stringify(result));
    process.exit(decision === 'approved' ? 0 : 1);
  } catch (error) {
    console.error('Permission check error:', error);
    // On error, default to asking for permission (block)
    const result: PermissionResult = {
      decision: 'block',
      reason: error instanceof Error ? error.message : 'Unknown error',
    };
    console.log(JSON.stringify(result));
    process.exit(1);
  }
}

/**
 * Read all input from stdin
 */
async function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';

    process.stdin.setEncoding('utf8');

    process.stdin.on('data', (chunk) => {
      data += chunk;
    });

    process.stdin.on('end', () => {
      resolve(data);
    });

    process.stdin.on('error', reject);

    // Set a timeout in case nothing is received
    setTimeout(() => {
      if (data === '') {
        resolve('{}');
      }
    }, 1000);
  });
}

/**
 * Determine if a tool action should require explicit permission
 */
function shouldRequirePermission(tool: string, input: Record<string, unknown>): boolean {
  // Tools that always need permission
  const alwaysAsk = [
    'Bash', // All bash commands
    'Write', // Writing files
    'Edit', // Editing files
  ];

  if (alwaysAsk.includes(tool)) {
    // Check for specific safe patterns
    if (tool === 'Bash') {
      const command = String(input.command || '');

      // Safe read-only commands
      const safePatterns = [
        /^git\s+(status|log|diff|branch|show)/,
        /^ls\s/,
        /^cat\s/,
        /^head\s/,
        /^tail\s/,
        /^grep\s/,
        /^find\s/,
        /^npm\s+(list|ls|outdated|view)/,
        /^node\s+-v/,
        /^npm\s+-v/,
      ];

      if (safePatterns.some(p => p.test(command))) {
        return false;
      }

      // Dangerous commands always need permission
      const dangerousPatterns = [
        /rm\s+-rf/,
        /git\s+push/,
        /git\s+reset/,
        /git\s+checkout\s+\./,
        /npm\s+(install|i)\s/,
        /npm\s+publish/,
        /curl\s.*\|\s*(sh|bash)/,
      ];

      if (dangerousPatterns.some(p => p.test(command))) {
        return true;
      }
    }

    // For Write/Edit, check if it's a sensitive file
    if (tool === 'Write' || tool === 'Edit') {
      const filePath = String(input.file_path || input.path || '');
      const sensitivePatterns = [
        /\.env/,
        /config\.(json|js|ts)$/,
        /package\.json$/,
        /package-lock\.json$/,
        /credentials/,
        /secret/,
        /password/,
      ];

      if (sensitivePatterns.some(p => p.test(filePath))) {
        return true;
      }
    }

    return true; // Default to requiring permission for these tools
  }

  return false;
}

/**
 * Format a tool description for display
 */
function formatToolDescription(tool: string, input: Record<string, unknown>): string {
  switch (tool) {
    case 'Bash':
      return String(input.command || 'Unknown command');
    case 'Write':
      return `Write to: ${input.file_path || input.path || 'unknown file'}`;
    case 'Edit':
      return `Edit: ${input.file_path || input.path || 'unknown file'}`;
    default:
      return `${tool}: ${JSON.stringify(input).substring(0, 100)}`;
  }
}

/**
 * Poll for permission decision
 */
async function pollForDecision(
  permissionId: string,
  timeoutMs: number
): Promise<'approved' | 'denied' | 'timeout'> {
  const state = getStateManager();
  const startTime = Date.now();
  const pollInterval = 2000; // 2 seconds

  while (Date.now() - startTime < timeoutMs) {
    state.refresh();
    const permission = state.getPermission(permissionId);

    if (!permission) {
      return 'denied'; // Permission was cleared
    }

    if (permission.status === 'approved') {
      return 'approved';
    }

    if (permission.status === 'denied') {
      return 'denied';
    }

    // Wait before next poll
    await new Promise(resolve => setTimeout(resolve, pollInterval));
  }

  return 'timeout';
}

/**
 * Send a permission request without waiting (for async workflows)
 */
export async function requestPermissionAsync(
  tool: string,
  input: Record<string, unknown>
): Promise<string> {
  const config = loadGlobalConfig();
  if (!config.telegram?.botToken || !config.telegram?.chatId) {
    throw new Error('Telegram not configured');
  }

  const telegram = new TelegramClient(
    config.telegram.botToken,
    config.telegram.chatId
  );

  const state = getStateManager();
  const description = formatToolDescription(tool, input);

  const permissionId = state.addPermission(
    tool,
    { description, ...input },
    process.cwd(),
    state.getCurrentTask()?.taskId
  );

  await telegram.sendPermissionRequest(
    tool,
    description,
    process.cwd(),
    state.getCurrentTask()?.taskId
  );

  return permissionId;
}

/**
 * Check if a permission has been decided
 */
export function checkPermissionStatus(
  permissionId: string
): 'pending' | 'approved' | 'denied' {
  const state = getStateManager();
  state.refresh();
  const permission = state.getPermission(permissionId);
  return permission?.status || 'denied';
}
