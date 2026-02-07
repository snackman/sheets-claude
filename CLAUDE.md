# sheets-claude

Daemon that picks tasks from Google Sheets, executes them via Claude Code, and communicates via Telegram.

## Tech Stack
- **Runtime**: Node.js 18+ / TypeScript (ES2022, NodeNext modules)
- **Interface**: CLI tool (globally installed via npm link)
- **Telegram**: grammY bot framework
- **Google**: googleapis for Sheets access
- **GitHub**: Octokit for PRs and branches
- **Validation**: Zod schemas

## Setup

1. Configure Google service account in `~/.sheets-claude/config.json`
2. Add `.sheets-claude.json` to project root with `sheet_url`
3. Install globally: `npm link` (from this directory)

## Architecture

```
src/
  daemon/              # Main daemon loop
    index.ts           # Entry, starts bot + loop
    runner.ts          # Orchestrates task lifecycle
    worker.ts          # Spawns Claude Code subprocess
    telegram-handler.ts # Claude <-> Telegram bridge
    state.ts           # Runtime state management

  telegram/            # Telegram bot layer
    bot.ts             # Bot setup
    commands.ts        # Command handlers
    permissions.ts     # Remote permission grants
    state.ts           # Question/approval state

  clients/             # External service clients
    sheets.ts          # Google Sheets via GViz
    github.ts          # GitHub via Octokit
    telegram.ts        # Telegram client wrapper
    preview.ts         # Vercel/GH Pages preview detection

  parser/              # Task parsing
    task-table.ts      # Sheet -> ParsedTask[]
    gviz.ts            # GViz query API

  tools/               # Legacy MCP handlers (see backup.md)
    get-tasks.ts
    clarify.ts
    start-task.ts
    complete-task.ts
    merge-task.ts
    update-status.ts

  cli.ts               # CLI command implementations
  config.ts            # Config loading (global + project)
  server.ts            # Legacy MCP server (deprecated)
  index.ts             # Entry point
```

## Google Sheets Tables Compatibility

### The Problem

Google Sheets "Tables" feature (the filter dropdowns on column headers) breaks the standard GViz API response format. Instead of returning clean data:

**Normal GViz response:**
- `table.cols[].label` = Column header (e.g., "Task", "Stage")
- `table.rows[]` = All rows including header row

**With Tables enabled:**
- `table.cols[].label` = Concatenated mess of metadata + header + sample data values
- `table.rows[]` = Data rows ONLY (no header row)

Example malformed label:
```
"Discord Bot: Incoming Site: Priority 0. Top 0. Top 1. High 1. High"
```
This contains: metadata ("Discord Bot:", "Incoming Site:") + header ("Priority") + data values ("0. Top", "1. High")

### The Solution

The `SheetsClient.findColumns()` method in `src/clients/sheets.ts` has three fallback detection strategies:

1. **Anchor-based detection**: Looks for "Tasks" anchor cell, then finds header row with both "task" and "stage" columns
2. **Clean label matching**: Uses `table.cols[].label` for exact header matches
3. **Tables-compatible parsing**: Searches for header keywords within concatenated labels using word-boundary regex

Key implementation details:
- Headers are checked in specificity order (e.g., "lead id" before "lead")
- Tracks assigned columns to prevent double-matching
- Uses `\b` word boundaries for accurate keyword detection

### If Header Detection Fails

Check that your sheet has:
- A "Tasks" label somewhere above the data (optional but helps anchor detection)
- Standard header names: `task`, `stage`, `priority`, `due`, `lead id`, `lead`, `notes`, `tags`
- Headers in a single row immediately above data

### TaskID System (IMPORTANT)

**Problem:** With Tables + filtering, GViz row indices don't correspond to actual sheet rows. The API returns filtered rows in order, but doesn't tell you their original row numbers.

**Solution:** The `TaskID` column stores a unique pizza-themed identifier for each task. When `get_project_tasks` runs, it automatically generates TaskIDs for any rows that have a Task but no TaskID.

**TaskID Format:**
- **sheets-claude generated:** `{pizza-word}-{5-digit-number}` (e.g., `pepperoni-42069`, `mozzarella-13579`)
- **Google Apps Script generated:** Standard UUID (e.g., `36370069-e20b-46cb-9b20-667649ac582b`)

The pizza-themed format prevents collisions with UUIDs from the google-apps-scripts TaskSync system and makes IDs fun and memorable.

**How it works:**
1. When fetching tasks, sheets-claude auto-populates empty TaskID cells with pizza slugs
2. When updating tasks, it looks up the actual row number via Sheets API using the TaskID
3. This bypasses the GViz row indexing issues entirely

**Supported column names:** `taskid`, `task id`, `rowid`, `row id`, `row`, `id`, `#`

**Finding tasks:** Tasks can be found by:
- TaskID (e.g., `pepperoni-42069` or `xxx-xxx-xxx-xxx`)
- Partial task name match

## CLI Commands

```bash
sheets-claude tasks              # List tasks (human-readable)
sheets-claude tasks --json       # List tasks (JSON output)
sheets-claude tasks --all        # Include completed tasks

sheets-claude create "Task"      # Create new task
  --priority P1                  # Set priority
  --due 2024-12-31               # Set due date
  --tags "tag1,tag2"             # Add tags

sheets-claude update <id>        # Update task
  --stage doing                  # Change stage
  --notes "Note text"            # Append notes

sheets-claude start <id>         # Claim task, create branch
sheets-claude done <id> -m "msg" # Commit, push, create PR
sheets-claude merge <id> <pr#>   # Merge PR, mark done
```

## Development

```bash
npm install
npm run build    # Compile TypeScript
npm run dev      # Watch mode
npm link         # Install globally
```

After changes, rebuild:
```bash
npm run build
```

## Testing the Daemon

1. Start daemon: `npm start daemon`
2. Approve a task via Telegram
3. Watch Claude work, answer questions via `/1 answer`
4. Review preview URL when ready
5. `/merge <n>` to complete

## Future Work

- **Session persistence** - Resume tasks across daemon restarts
- **End-to-end testing** - Full integration test with real task
