# Sheets-Claude

An MCP (Model Context Protocol) server that reads tasks from project-specific Google Sheets, prioritizes them, asks clarifying questions via Telegram, completes the work, deploys to preview builds, and merges on confirmation.

## Features

- **Task Management**: Read tasks from Google Sheets with automatic priority scoring
- **Telegram Integration**: Receive clarifying questions and grant permissions via Telegram
- **Git Workflow**: Automatic branch creation, PR creation, and merging
- **Preview Deployments**: Support for Vercel and GitHub Pages preview URLs
- **Remote Permissions**: Approve/deny Claude Code actions from your phone

## Installation

```bash
npm install -g sheets-claude
```

Or install locally:

```bash
npm install
npm run build
```

## Setup

Run the interactive setup wizard:

```bash
sheets-claude setup
```

This guides you through:
1. Creating a Telegram bot with BotFather
2. Configuring Google Sheets service account
3. Setting your member ID for task claiming

### Project Configuration

Create `.sheets-claude.json` in your project root:

```json
{
  "sheet_url": "https://docs.google.com/spreadsheets/d/YOUR_SHEET_ID/edit",
  "preview_deployment": {
    "type": "vercel",
    "project_id": "prj_xxx"
  },
  "branch_prefix": "task/",
  "member_id": "your-member-id"
}
```

### Claude Code Configuration

Add to `~/.claude.json`:

```json
{
  "mcpServers": {
    "sheets-claude": {
      "command": "sheets-claude",
      "env": {
        "GITHUB_TOKEN": "ghp_..."
      }
    }
  }
}
```

### Remote Permission Hook (Optional)

Add to `~/.claude/settings.json` for Telegram-based permission approvals:

```json
{
  "hooks": {
    "PreToolUse": [{
      "matcher": "",
      "hooks": [{
        "type": "command",
        "command": "sheets-claude permission-check"
      }]
    }]
  }
}
```

## MCP Tools

### `get_project_tasks`

Reads and prioritizes all tasks from the project's Google Sheet.

```
Priority Score = (importance × 0.4) + (ease × 0.4) + (urgency × 0.2)
```

- **Importance**: From priority column (P1=10, P2=7, P3=4, P4=1)
- **Ease**: Default medium (5) - can be enhanced with AI analysis
- **Urgency**: +10 for due within 3 days, +5 for within 7 days

### `ask_clarifying_questions`

Sends targeted questions to Telegram and waits for answers.

- Analyzes task description for ambiguities
- Generates 2-4 specific questions
- Polls for Telegram replies
- Returns answers for implementation

### `start_task`

Claims a task and creates a feature branch.

- Updates sheet: sets Lead ID, Stage → "doing"
- Creates branch: `task/{id}-{slug}`
- Notifies via Telegram

### `complete_task`

Pushes changes and creates a preview deployment.

- Commits and pushes to feature branch
- Creates Pull Request
- Waits for preview URL (Vercel/GitHub Pages)
- Returns preview for review

### `confirm_and_merge`

Merges the PR after confirmation.

- Merges PR to main
- Updates sheet: Stage → "done"
- Cleans up task state

### `update_task_status`

Manually update a task's status or add notes.

## Telegram Commands

- `/tasks` - List current tasks with priorities
- `/status` - Show active task being worked on
- `/skip` - Skip current question (use default)
- `/cancel` - Cancel current task workflow
- `/approve` - Approve a pending permission request
- `/deny` - Deny a pending permission request

Reply to numbered questions with: `/1 your answer here`

## Sheet Structure

Your Google Sheet should have these columns (case-insensitive):

| Column | Description |
|--------|-------------|
| Task | Task description |
| Stage | Status (todo, doing, done) |
| Priority | P1, P2, P3, P4 or High, Medium, Low |
| Due | Due date |
| Lead | Person responsible |
| Lead ID | Member ID for claiming |
| Notes | Additional context |
| Tags | Categories (comma-separated) |

## Environment Variables

- `GITHUB_TOKEN` - GitHub personal access token (required for git operations)
- `VERCEL_TOKEN` - Vercel token (optional, for preview detection)

## Development

```bash
# Install dependencies
npm install

# Build
npm run build

# Watch mode
npm run dev
```

## License

MIT
