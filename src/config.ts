import { z } from 'zod';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

// Global config schema (stored in ~/.sheets-claude/config.json)
export const GlobalConfigSchema = z.object({
  telegram: z.object({
    botToken: z.string(),
    chatId: z.string(),
  }).optional(),
  google: z.object({
    serviceAccountKey: z.record(z.unknown()),
  }).optional(),
  memberId: z.string().optional(),
  anthropicApiKey: z.string().optional(),
  githubToken: z.string().optional(),
});

export type GlobalConfig = z.infer<typeof GlobalConfigSchema>;

// Project config schema (stored in .sheets-claude.json in project root)
export const ProjectConfigSchema = z.object({
  sheet_url: z.string().url(),
  preview_deployment: z.object({
    type: z.enum(['vercel', 'github-pages']),
    project_id: z.string().optional(),
  }).optional(),
  branch_prefix: z.string().default('task/'),
  member_id: z.string().optional(),
});

export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

// Pending state schema (stored in ~/.sheets-claude/pending.json)
export const PendingStateSchema = z.object({
  questions: z.array(z.object({
    id: z.string(),
    taskId: z.string(),
    question: z.string(),
    answer: z.string().optional(),
    timestamp: z.number(),
  })).default([]),
  permissions: z.array(z.object({
    id: z.string(),
    tool: z.string(),
    input: z.record(z.unknown()),
    project: z.string().optional(),
    taskId: z.string().optional(),
    status: z.enum(['pending', 'approved', 'denied']),
    timestamp: z.number(),
  })).default([]),
  currentTask: z.object({
    taskId: z.string(),
    description: z.string(),
    branch: z.string().optional(),
    prNumber: z.number().optional(),
  }).optional(),
});

export type PendingState = z.infer<typeof PendingStateSchema>;

// Get config directory path
export function getConfigDir(): string {
  return path.join(os.homedir(), '.sheets-claude');
}

// Ensure config directory exists
export function ensureConfigDir(): void {
  const configDir = getConfigDir();
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }
}

// Load global config
export function loadGlobalConfig(): GlobalConfig {
  const configPath = path.join(getConfigDir(), 'config.json');
  if (!fs.existsSync(configPath)) {
    return {};
  }
  const raw = fs.readFileSync(configPath, 'utf-8');
  return GlobalConfigSchema.parse(JSON.parse(raw));
}

// Save global config
export function saveGlobalConfig(config: GlobalConfig): void {
  ensureConfigDir();
  const configPath = path.join(getConfigDir(), 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
}

// Load project config from current directory or specified path
export function loadProjectConfig(projectPath?: string): ProjectConfig | null {
  const searchPath = projectPath || process.cwd();
  const configPath = path.join(searchPath, '.sheets-claude.json');
  if (!fs.existsSync(configPath)) {
    return null;
  }
  const raw = fs.readFileSync(configPath, 'utf-8');
  return ProjectConfigSchema.parse(JSON.parse(raw));
}

// Save project config
export function saveProjectConfig(config: ProjectConfig, projectPath?: string): void {
  const searchPath = projectPath || process.cwd();
  const configPath = path.join(searchPath, '.sheets-claude.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
}

// Load pending state
export function loadPendingState(): PendingState {
  const statePath = path.join(getConfigDir(), 'pending.json');
  if (!fs.existsSync(statePath)) {
    return { questions: [], permissions: [] };
  }
  const raw = fs.readFileSync(statePath, 'utf-8');
  return PendingStateSchema.parse(JSON.parse(raw));
}

// Save pending state
export function savePendingState(state: PendingState): void {
  ensureConfigDir();
  const statePath = path.join(getConfigDir(), 'pending.json');
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
}

// Get combined config (project overrides global)
export function getEffectiveConfig(projectPath?: string): {
  global: GlobalConfig;
  project: ProjectConfig | null;
  memberId: string | undefined;
} {
  const global = loadGlobalConfig();
  const project = loadProjectConfig(projectPath);
  return {
    global,
    project,
    memberId: project?.member_id || global.memberId,
  };
}
