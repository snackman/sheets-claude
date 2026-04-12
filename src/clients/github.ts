import { Octokit } from 'octokit';
import { execSync } from 'child_process';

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
    baseBranch?: string
  ): Promise<PullRequest> {
    const base = baseBranch || (await this.getDefaultBranch());

    const { data } = await this.octokit.rest.pulls.create({
      owner: this.owner,
      repo: this.repo,
      title,
      body,
      head: headBranch,
      base,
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
}
