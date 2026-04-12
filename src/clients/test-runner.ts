import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export interface TestRunResult {
  ran: boolean;
  passed: boolean;
  command: string | null;
  output: string;
  skipped: boolean;
  reason?: string;
}

export interface TestRunnerOptions {
  cwd: string;
  skip?: boolean;
  timeoutMs?: number;
  verbose?: boolean;
}

export function detectTestCommand(cwd: string): string | null {
  const pkgPath = path.join(cwd, 'package.json');
  if (!fs.existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
    const scripts: Record<string, string> = pkg.scripts || {};
    const script = scripts.test;
    if (!script) return null;
    if (/no test specified/i.test(script)) return null;
    return 'npm test';
  } catch {
    return null;
  }
}

export function runTests(opts: TestRunnerOptions): TestRunResult {
  if (opts.skip) {
    return { ran: false, passed: true, command: null, output: '', skipped: true, reason: 'User passed --skip-tests' };
  }
  const cmd = detectTestCommand(opts.cwd);
  if (!cmd) {
    return { ran: false, passed: true, command: null, output: '', skipped: false, reason: 'No test script found in package.json' };
  }
  console.error(`[sheets-claude] Running tests: ${cmd}`);
  try {
    const output = execSync(cmd, {
      cwd: opts.cwd,
      encoding: 'utf-8',
      stdio: opts.verbose !== false ? 'inherit' : 'pipe',
      timeout: opts.timeoutMs ?? 10 * 60 * 1000,
      env: { ...process.env, CI: '1' },
    });
    return { ran: true, passed: true, command: cmd, output: typeof output === 'string' ? output : '', skipped: false };
  } catch (err: any) {
    const stdout = err?.stdout?.toString?.() ?? '';
    const stderr = err?.stderr?.toString?.() ?? '';
    const tail = (stdout + '\n' + stderr).split('\n').slice(-40).join('\n');
    return { ran: true, passed: false, command: cmd, output: tail, skipped: false, reason: err?.message || 'Test command exited non-zero' };
  }
}
