import { loadProjectConfig } from '../config.js';
import { GitHubClient } from './github.js';

export interface PreviewDeployment {
  url: string;
  status: 'pending' | 'building' | 'ready' | 'error';
  environment: string;
}

export interface PreviewHttpCheck {
  ok: boolean;
  status: number | null;
  url: string;
  error?: string;
  attempts: number;
}

export class PreviewClient {
  private projectConfig;
  private githubClient: GitHubClient;

  constructor(projectPath?: string) {
    this.projectConfig = loadProjectConfig(projectPath);
    this.githubClient = new GitHubClient(projectPath);
  }

  // Get preview deployment type from config
  private getDeploymentType(): 'vercel' | 'github-pages' | 'auto' {
    return this.projectConfig?.preview_deployment?.type || 'auto';
  }

  // Wait for preview deployment to be ready
  async waitForPreview(
    branchName: string,
    maxWaitMs: number = 300000, // 5 minutes
    pollIntervalMs: number = 10000 // 10 seconds
  ): Promise<PreviewDeployment | null> {
    const deploymentType = this.getDeploymentType();
    const startTime = Date.now();

    while (Date.now() - startTime < maxWaitMs) {
      let deployment: PreviewDeployment | null = null;

      switch (deploymentType) {
        case 'vercel':
          deployment = await this.checkVercelDeployment(branchName);
          break;
        case 'github-pages':
          deployment = await this.checkGitHubPagesDeployment(branchName);
          break;
        case 'auto':
          // Try Vercel first, then GitHub deployments
          deployment = await this.checkVercelDeployment(branchName);
          if (!deployment) {
            deployment = await this.checkGitHubDeployments(branchName);
          }
          break;
      }

      if (deployment?.status === 'ready') {
        return deployment;
      }

      // Wait before next poll
      await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
    }

    return null;
  }

  // Check Vercel deployment status
  private async checkVercelDeployment(branchName: string): Promise<PreviewDeployment | null> {
    const vercelToken = process.env.VERCEL_TOKEN;
    const projectId = this.projectConfig?.preview_deployment?.project_id;

    if (!vercelToken) {
      return null;
    }

    try {
      // Get deployments for the project
      const url = projectId
        ? `https://api.vercel.com/v6/deployments?projectId=${projectId}&limit=5`
        : `https://api.vercel.com/v6/deployments?limit=10`;

      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${vercelToken}`,
        },
      });

      if (!response.ok) {
        return null;
      }

      const data = await response.json() as {
        deployments: Array<{
          meta?: { githubCommitRef?: string };
          url: string;
          state: string;
          target?: string;
        }>;
      };

      // Find deployment for our branch
      const deployment = data.deployments.find((d) => {
        const gitBranch = d.meta?.githubCommitRef;
        return gitBranch === branchName;
      });

      if (!deployment) {
        return null;
      }

      const statusMap: Record<string, PreviewDeployment['status']> = {
        BUILDING: 'building',
        INITIALIZING: 'pending',
        QUEUED: 'pending',
        READY: 'ready',
        ERROR: 'error',
        CANCELED: 'error',
      };

      return {
        url: `https://${deployment.url}`,
        status: statusMap[deployment.state] || 'pending',
        environment: deployment.target || 'preview',
      };
    } catch {
      return null;
    }
  }

  // Check GitHub Pages deployment
  private async checkGitHubPagesDeployment(branchName: string): Promise<PreviewDeployment | null> {
    // GitHub Pages typically doesn't have preview deployments for branches
    // unless using a custom workflow. Check for deployment status via GitHub API.
    return this.checkGitHubDeployments(branchName);
  }

  // Check GitHub deployments (works with various CI/CD integrations)
  private async checkGitHubDeployments(branchName: string): Promise<PreviewDeployment | null> {
    try {
      const deployments = await this.githubClient.getDeployments(branchName);

      if (deployments.length === 0) {
        return null;
      }

      // Return the first deployment (most recent)
      return {
        url: deployments[0].url,
        status: 'ready',
        environment: deployments[0].environment,
      };
    } catch {
      return null;
    }
  }

  // Generate expected Vercel preview URL (for when we can't poll)
  generateVercelPreviewUrl(branchName: string): string {
    const { owner, repo } = this.githubClient.getRepoDetails();
    // Vercel format: {project}-{branch}-{owner}.vercel.app
    // Branch names are slugified
    const slugifiedBranch = branchName
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');

    return `https://${repo}-${slugifiedBranch}-${owner}.vercel.app`;
  }

  // Generate expected Netlify preview URL
  generateNetlifyPreviewUrl(branchName: string, siteId?: string): string {
    const site = siteId || this.githubClient.getRepoDetails().repo;
    const slugifiedBranch = branchName
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');

    return `https://${slugifiedBranch}--${site}.netlify.app`;
  }

  // Verify that a preview URL actually returns a successful HTTP response
  async verifyPreviewHttp(
    url: string,
    opts: { maxAttempts?: number; delayMs?: number; timeoutMs?: number } = {}
  ): Promise<PreviewHttpCheck> {
    const maxAttempts = opts.maxAttempts ?? 5;
    const delayMs = opts.delayMs ?? 5000;
    const timeoutMs = opts.timeoutMs ?? 15000;

    let lastError: string | undefined;
    let lastStatus: number | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(url, {
          method: 'GET',
          redirect: 'follow',
          signal: controller.signal,
          headers: { 'User-Agent': 'sheets-claude/1.0 (preview-verify)' },
        });
        clearTimeout(timer);
        lastStatus = res.status;
        if (res.ok) return { ok: true, status: res.status, url, attempts: attempt };
        lastError = `HTTP ${res.status} ${res.statusText}`;
      } catch (e: any) {
        clearTimeout(timer);
        lastError = e?.name === 'AbortError' ? `timeout after ${timeoutMs}ms` : (e?.message ?? String(e));
      }
      if (attempt < maxAttempts) await new Promise(r => setTimeout(r, delayMs));
    }

    return { ok: false, status: lastStatus, url, error: lastError, attempts: maxAttempts };
  }
}
