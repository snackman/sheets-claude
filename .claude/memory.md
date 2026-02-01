# Project Memory

Persistent learnings and decisions for sheets-claude.

## Decisions Made

### 2025-01-30: Preview URL Strategy
- **Decision**: Use polling (Vercel API) instead of webhooks
- **Reason**: Simpler, no public endpoint needed for daemon

### 2025-01-30: Question Handling
- **Decision**: Support batch questions (multiple at once)
- **Reason**: Claude often asks 2-4 questions in planning mode

## Key Insights

### Claude Code stdin/stdout
- Claude Code uses stdin for user input when in interactive mode
- Need to detect question patterns in stdout to know when to prompt
- `--dangerously-skip-permissions` bypasses tool approval prompts
- Questions from planning mode need to be detected and routed

### Worker Environment
- Sensitive env vars are stripped before spawning Claude
- GITHUB_TOKEN is explicitly allowed (needed for PRs)
- See `SAFE_ENV_ALLOWLIST` in worker.ts

## Blockers Encountered

_Log issues and their resolutions here_

## Session Log

### 2025-01-30
- Created plan.md with Ralph-style workflow
- Created CLAUDE.md for project context
- Created memory.md for persistent learnings
- **Implemented Phase 1: Question Passthrough**
  - Changed stdin from `'ignore'` to `'pipe'` in worker.ts
  - Added `detectQuestion()` with regex patterns for question detection
  - Added `parseQuestions()` to extract numbered questions
  - Added `checkForQuestions()` to route questions to Telegram
  - Added `waitForAnswers()` to poll for Telegram replies
  - Build passes ✅
- **Implemented Phase 2: Progress Updates**
  - Smart filtering in `sendProgressUpdate()` - file ops, errors, commands
  - Throttling: 5s for files/errors, 15s for commands
  - Stage notifications in runner.ts (branch, working, pushing, PR, preview)
  - Build passes ✅
- **Verified Phase 3: Preview & Confirm**
  - Already implemented in runner.ts + preview.ts
  - Vercel API polling with 2min timeout
  - Fallback URL generation
  - `/merge` and `/close` commands working
