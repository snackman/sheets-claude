import { Octokit } from 'octokit';
import { execSync } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';

export interface PullRequest {
  number: number;
  title: string;
  url: string;
  state: string;
  headBranch: string;
  baseBranch: string;
}

export interface PullRequestWithStats extends PullRequest {
  additions: number;
  deletions: number;
  changedFiles: number;
  mergeCommitSha: string | null;
  mergedBy: string | null;
  mergedAt: string | null;
  reviewers: string[];
  reviewCount: number;
}

export interface BranchInfo {
  name: string;
  commit: string;
}

export class GitHubClient {
  private octokit: Octokit;
  private owner: string;
  private repo: string;
  private cwd: string;

  constructor(projectPath?: string) {
    const token = process.env.GITHUB_TOKEN;
    if (!token) {
      throw new Error('GITHUB_TOKEN environment variable not set');
    }

    this.cwd = projectPath || process.cwd();
    this.octokit = new Octokit({ auth: token });

    // Get owner/repo from git remote
    const { owner, repo } = this.getRepoInfo();
    this.owner = owner;
    this.repo = repo;
  }

  // Get owner and repo from current git remote
  private getRepoInfo(): { owner: string; repo: string } {
    try {
      const remoteUrl = execSync('git remote get-url origin', {
        cwd: this.cwd,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      }).trim();

      // Handle SSH format: git@github.com:owner/repo.git
      let match = remoteUrl.match(/git@github\.com:([^/]+)\/(.+?)(\.git)?$/);
      if (match) {
        return { owner: match[1], repo: match[2] };
      }

      // Handle HTTPS format: https://github.com/owner/repo.git
      match = remoteUrl.match(/github\.com\/([^/]+)\/(.+?)(\.git)?$/);
      if (match) {
        return { owner: match[1], repo: match[2] };
      }

      throw new Error(`Could not parse GitHub remote: ${remoteUrl}`);
    } catch (error) {
      throw new Error('Not in a git repository with a GitHub remote');
    }
  }

  // Get current branch name
  getCurrentBranch(): string {
    return execSync('git branch --show-current', {
      cwd: this.cwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  }

  // Get default branch (main or master)
  async getDefaultBranch(): Promise<string> {
    const { data } = await this.octokit.rest.repos.get({
      owner: this.owner,
      repo: this.repo,
    });
    return data.default_branch;
  }

  // Create a new branch from the default branch
  async createBranch(branchName: string): Promise<BranchInfo> {
    const defaultBranch = await this.getDefaultBranch();

    // Get the SHA of the default branch
    const { data: ref } = await this.octokit.rest.git.getRef({
      owner: this.owner,
      repo: this.repo,
      ref: `heads/${defaultBranch}`,
    });

    // Create the new branch
    await this.octokit.rest.git.createRef({
      owner: this.owner,
      repo: this.repo,
      ref: `refs/heads/${branchName}`,
      sha: ref.object.sha,
    });

    return {
      name: branchName,
      commit: ref.object.sha,
    };
  }

  // Checkout branch locally
  checkoutBranch(branchName: string, create: boolean = false): void {
    const flag = create ? '-b' : '';
    execSync(`git checkout ${flag} ${branchName}`, {
      cwd: this.cwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  // Fetch remote branches
  fetchRemote(): void {
    execSync('git fetch origin', {
      cwd: this.cwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  // Stage all changes
  stageAll(): void {
    execSync('git add -A', {
      cwd: this.cwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  // Commit changes
  commit(message: string): string {
    execSync(`git commit -m "${message.replace(/"/g, '\\"')}"`, {
      cwd: this.cwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    return execSync('git rev-parse HEAD', {
      cwd: this.cwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  }

  // Push branch to remote
  push(branchName: string, setUpstream: boolean = true): void {
    const upstreamFlag = setUpstream ? '-u origin' : '';
    execSync(`git push ${upstreamFlag} ${branchName}`, {
      cwd: this.cwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  // Create a pull request
  async createPullRequest(
    title: string,
    body: string,
    headBranch: string,
    baseBranch?: string,
    draft: boolean = false
  ): Promise<PullRequest> {
    const base = baseBranch || (await this.getDefaultBranch());

    const { data } = await this.octokit.rest.pulls.create({
      owner: this.owner,
      repo: this.repo,
      title,
      body,
      head: headBranch,
      base,
      draft,
    });

    return {
      number: data.number,
      title: data.title,
      url: data.html_url,
      state: data.state,
      headBranch: data.head.ref,
      baseBranch: data.base.ref,
    };
  }

  // Merge a pull request
  async mergePullRequest(
    prNumber: number,
    mergeMethod: 'merge' | 'squash' | 'rebase' = 'squash'
  ): Promise<void> {
    await this.octokit.rest.pulls.merge({
      owner: this.owner,
      repo: this.repo,
      pull_number: prNumber,
      merge_method: mergeMethod,
    });
  }

  // Close a pull request without merging
  async closePullRequest(prNumber: number): Promise<void> {
    await this.octokit.rest.pulls.update({
      owner: this.owner,
      repo: this.repo,
      pull_number: prNumber,
      state: 'closed',
    });
  }

  // Get pull request details
  async getPullRequest(prNumber: number): Promise<PullRequest> {
    const { data } = await this.octokit.rest.pulls.get({
      owner: this.owner,
      repo: this.repo,
      pull_number: prNumber,
    });

    return {
      number: data.number,
      title: data.title,
      url: data.html_url,
      state: data.state,
      headBranch: data.head.ref,
      baseBranch: data.base.ref,
    };
  }

  // Get pull request with extended stats (additions, deletions, reviewers, etc.)
  async getPullRequestWithStats(prNumber: number): Promise<PullRequestWithStats> {
    const { data: pr } = await this.octokit.rest.pulls.get({
      owner: this.owner,
      repo: this.repo,
      pull_number: prNumber,
    });

    let reviewers: string[] = [];
    let reviewCount = 0;
    try {
      const { data: reviews } = await this.octokit.rest.pulls.listReviews({
        owner: this.owner,
        repo: this.repo,
        pull_number: prNumber,
        per_page: 100,
      });
      reviewCount = reviews.length;
      const seen = new Set<string>();
      for (const r of reviews) {
        const login = r.user?.login;
        if (login && !login.endsWith('[bot]') && !seen.has(login)) {
          seen.add(login);
          reviewers.push(login);
        }
      }
    } catch { /* non-fatal */ }

    return {
      number: pr.number,
      title: pr.title,
      url: pr.html_url,
      state: pr.state,
      headBranch: pr.head.ref,
      baseBranch: pr.base.ref,
      additions: pr.additions ?? 0,
      deletions: pr.deletions ?? 0,
      changedFiles: pr.changed_files ?? 0,
      mergeCommitSha: pr.merge_commit_sha ?? null,
      mergedBy: pr.merged_by?.login ?? null,
      mergedAt: pr.merged_at ?? null,
      reviewers,
      reviewCount,
    };
  }

  // Get deployments for a ref (branch or commit)
  async getDeployments(ref: string): Promise<Array<{ url: string; environment: string }>> {
    const { data: deployments } = await this.octokit.rest.repos.listDeployments({
      owner: this.owner,
      repo: this.repo,
      ref,
      per_page: 5,
    });

    const results: Array<{ url: string; environment: string }> = [];

    for (const deployment of deployments) {
      const { data: statuses } = await this.octokit.rest.repos.listDeploymentStatuses({
        owner: this.owner,
        repo: this.repo,
        deployment_id: deployment.id,
        per_page: 1,
      });

      if (statuses[0]?.environment_url) {
        results.push({
          url: statuses[0].environment_url,
          environment: deployment.environment || 'unknown',
        });
      }
    }

    return results;
  }

  // Check if there are uncommitted changes
  hasUncommittedChanges(): boolean {
    const status = execSync('git status --porcelain', {
      cwd: this.cwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    return status.length > 0;
  }

  // Get the repo owner and name
  getRepoDetails(): { owner: string; repo: string } {
    return { owner: this.owner, repo: this.repo };
  }

  // Search for a PR associated with a task ID
  async findPullRequestForTask(taskId: string): Promise<PullRequest | null> {
    const { data } = await this.octokit.rest.search.issuesAndPullRequests({
      q: `repo:${this.owner}/${this.repo} is:pr ${taskId} in:title,body`,
      sort: 'updated',
      order: 'desc',
      per_page: 1,
    });

    if (data.items.length === 0) {
      return null;
    }

    const item = data.items[0];
    // Fetch full PR details to get head/base branch info
    return this.getPullRequest(item.number);
  }

  // Get the merge commit SHA for a merged PR
  async getMergeCommitSha(prNumber: number): Promise<string | null> {
    const { data } = await this.octokit.rest.pulls.get({
      owner: this.owner,
      repo: this.repo,
      pull_number: prNumber,
    });

    if (!data.merged || !data.merge_commit_sha) {
      return null;
    }

    return data.merge_commit_sha;
  }

  // Revert a commit with squash-merge fallback
  revertCommit(sha: string, mainline: number = 1): { success: boolean; conflict: boolean; error?: string } {
    try {
      execSync(`git revert ${sha} --no-edit -m ${mainline}`, {
        cwd: this.cwd,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      return { success: true, conflict: false };
    } catch (e: any) {
      const err = e?.stderr?.toString() || '';
      if (err.includes('is not a merge')) {
        // Squash merge: retry without -m
        try {
          execSync(`git revert ${sha} --no-edit`, {
            cwd: this.cwd,
            encoding: 'utf-8',
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          return { success: true, conflict: false };
        } catch (e2: any) {
          const status = execSync('git status --porcelain', { cwd: this.cwd, encoding: 'utf-8' }).trim();
          const conflict = /^(UU|AA|DD|AU|UA|DU|UD) /m.test(status) || existsSync(join(this.cwd, '.git', 'REVERT_HEAD'));
          return { success: false, conflict, error: e2?.stderr?.toString() || e2?.message };
        }
      }
      const status = execSync('git status --porcelain', { cwd: this.cwd, encoding: 'utf-8' }).trim();
      const conflict = /^(UU|AA|DD|AU|UA|DU|UD) /m.test(status) || existsSync(join(this.cwd, '.git', 'REVERT_HEAD'));
      return { success: false, conflict, error: e?.stderr?.toString() || e?.message };
    }
  }

  // Abort an in-progress revert
  abortRevert(): void {
    try {
      execSync('git revert --abort', {
        cwd: this.cwd,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      // Ignore errors if no revert in progress
    }
  }

  // Delete a local branch
  deleteLocalBranch(branchName: string): void {
    try {
      execSync(`git branch -D ${branchName}`, {
        cwd: this.cwd,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      // Ignore errors if branch doesn't exist
    }
  }

  // Delete a remote branch
  async deleteRemoteBranch(branchName: string): Promise<void> {
    try {
      await this.octokit.rest.git.deleteRef({
        owner: this.owner,
        repo: this.repo,
        ref: `heads/${branchName}`,
      });
    } catch {
      // Ignore errors if branch doesn't exist on remote
    }
  }
}
