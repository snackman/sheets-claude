import {
  GVizTable,
  GVizRow,
  GVizCell,
  getCellValue,
  extractHyperlink,
} from './gviz.js';

export interface ParsedTask {
  id: string;           // TaskID from sheet (UUID like "sc-xxx" or "xxx-xxx-xxx") - primary identifier
  task: string;
  taskHyperlink?: string;
  stage: string;
  priority: string;
  priorityValue: number;
  due: string;
  dueDate: Date | null;
  lead: string;
  leadId: string;
  notes: string;
  tags: string[];
  blockedBy: string[];  // TaskIDs this task is blocked by
}

export interface TaskTableConfig {
  taskColumn?: string;
  stageColumn?: string;
  priorityColumn?: string;
  dueColumn?: string;
  leadColumn?: string;
  leadIdColumn?: string;
  notesColumn?: string;
  tagsColumn?: string;
}

// Default column name mappings - ordered array to control matching priority
// leadId must come before lead to avoid false matches on "lead id" -> "lead"
const DEFAULT_COLUMN_MAPPINGS: [string, string[]][] = [
  ['task', ['task', 'tasks', 'title', 'name', 'description', 'item', 'todo']],
  ['stage', ['stage', 'status', 'state', 'progress']],
  ['priority', ['priority', 'pri', 'p', 'importance', 'urgent']],
  ['due', ['due', 'due date', 'deadline', 'date', 'target']],
  ['leadId', ['lead id', 'leadid', 'member id', 'memberid', '# lead', 'user id']], // Before 'lead'!
  ['lead', ['lead', 'owner', 'assignee', 'assigned', 'responsible', 'who']],
  ['notes', ['notes', 'note', 'comments', 'comment', 'details', 'info']],
  ['tags', ['tags', 'tag', 'labels', 'label', 'category', 'categories', 'type']],
  // TaskID column for unique task identifiers
  ['rowId', ['taskid']],
  // Blocked By column for task dependencies
  ['blockedBy', ['blocked by', 'blockedby', 'blocked-by', 'blockers', 'depends on', 'dependencies', 'deps']],
];

// Helper to get all column keys
const COLUMN_KEYS = DEFAULT_COLUMN_MAPPINGS.map(([key]) => key);

/**
 * Get cell value as string (handles null cells)
 */
function getCellText(cell: GVizCell | null | undefined): string {
  if (!cell) return '';
  return getCellValue(cell);
}

/**
 * Find a "Tasks" table anchor in the sheet and locate the header row
 * Returns { headerRowIndex, columnIndices } or null if not found
 */
function findTasksTable(
  table: GVizTable,
  config?: TaskTableConfig
): { headerRowIndex: number; columns: Record<string, number> } | null {
  const rows = table.rows || [];

  // Phase 1: Find the "Tasks" anchor cell
  let tasksAnchorRow = -1;

  for (let ri = 0; ri < rows.length; ri++) {
    const rowCells = rows[ri]?.c || [];
    for (let ci = 0; ci < rowCells.length; ci++) {
      const val = getCellText(rowCells[ci]).toLowerCase().trim();
      if (val === 'tasks' || val === 'task') {
        tasksAnchorRow = ri;
        break;
      }
    }
    if (tasksAnchorRow !== -1) break;
  }

  // If no anchor found, try to find headers directly in first 10 rows
  const searchStartRow = tasksAnchorRow !== -1 ? tasksAnchorRow : 0;
  const searchEndRow = Math.min(searchStartRow + 10, rows.length);

  // Phase 2: Find the header row with column names
  let headerRowIndex = -1;
  const columns: Record<string, number> = {};

  for (let ri = searchStartRow; ri < searchEndRow; ri++) {
    const row = rows[ri]?.c || [];
    const rowVals = row.map((c: GVizCell | null) => getCellText(c).toLowerCase().trim());

    // Debug: console.log(`[TaskParser] Checking row ${ri} for headers: ${rowVals.slice(0, 10).join(' | ')}`);

    // Look for key headers: task, lead, stage
    let taskIdx = -1;
    let leadIdx = -1;
    let stageIdx = -1;

    for (let ci = 0; ci < rowVals.length; ci++) {
      const val = rowVals[ci];

      // Check for task column
      if (taskIdx === -1 && (val === 'task' || val === 'tasks')) {
        taskIdx = ci;
      }

      // Check for lead column (could be "lead" or "lead id")
      if (leadIdx === -1 && (val === 'lead' || val.includes('lead id') || val.startsWith('# lead'))) {
        leadIdx = ci;
      }

      // Check for stage column
      if (stageIdx === -1 && (val === 'stage' || val === 'status')) {
        stageIdx = ci;
      }
    }

    // If we found at least task + one other key column, this is the header row
    if (taskIdx !== -1 && (leadIdx !== -1 || stageIdx !== -1)) {
      headerRowIndex = ri;
      columns.task = taskIdx;

      // Now map all columns - process in order to handle leadId before lead
      for (let ci = 0; ci < rowVals.length; ci++) {
        const val = rowVals[ci];

        for (const [key, possibleNames] of DEFAULT_COLUMN_MAPPINGS) {
          if (columns[key] !== undefined) continue;

          // Check config override first
          const configKey = `${key}Column` as keyof TaskTableConfig;
          const configuredName = config?.[configKey]?.toLowerCase();

          if (configuredName && val === configuredName) {
            columns[key] = ci;
          } else {
            // Check possible names - use includes() for most, but exact match for 'lead'
            for (const name of possibleNames) {
              const matches = key === 'lead'
                ? val === name  // Exact match for 'lead' to avoid matching 'lead id'
                : (val === name || val.includes(name));
              if (matches) {
                columns[key] = ci;
                break;
              }
            }
          }
        }
      }
      break;
    }
  }

  if (headerRowIndex === -1) {
    // Debug: console.log('[TaskParser] Could not find header row');
    return null;
  }

  // Set defaults for missing columns
  for (const key of COLUMN_KEYS) {
    if (columns[key] === undefined) {
      columns[key] = -1;
    }
  }

  // Fallback: If leadId not found but we have stage and lead, infer leadId position
  // This handles Google Sheets Tables where the header cell might be empty in GViz
  if (columns.leadId === -1 && columns.stage !== -1 && columns.lead !== -1) {
    const inferredLeadIdCol = columns.stage + 1;
    if (inferredLeadIdCol < columns.lead) {
      columns.leadId = inferredLeadIdCol;
      // Debug: console.log(`[TaskParser] Inferred leadId at column ${inferredLeadIdCol}`);
    }
  }

  return { headerRowIndex, columns };
}

// Priority value mapping
const PRIORITY_VALUES: Record<string, number> = {
  'p1': 10,
  'p2': 7,
  'p3': 4,
  'p4': 1,
  '1': 10,
  '2': 7,
  '3': 4,
  '4': 1,
  'critical': 10,
  'high': 8,
  'medium': 5,
  'low': 2,
  'urgent': 10,
  'important': 7,
  'normal': 4,
  '🔴': 10,
  '🟠': 7,
  '🟡': 5,
  '🟢': 2,
};

/**
 * Find column indices based on header labels (legacy method - uses table.cols)
 * Kept for backwards compatibility but prefer findTasksTable for complex sheets
 */
function findColumnsFromColsArray(
  table: GVizTable,
  config?: TaskTableConfig
): Record<string, number> {
  const columns: Record<string, number> = {};

  // First pass: exact label matching
  for (const [key, possibleNames] of DEFAULT_COLUMN_MAPPINGS) {
    const configKey = `${key}Column` as keyof TaskTableConfig;
    const configuredName = config?.[configKey];

    if (configuredName) {
      const idx = table.cols.findIndex(
        col => col.label.toLowerCase() === configuredName.toLowerCase()
      );
      columns[key] = idx;
    } else {
      for (const name of possibleNames) {
        const idx = table.cols.findIndex(
          col => col.label.toLowerCase() === name.toLowerCase()
        );
        if (idx !== -1) {
          columns[key] = idx;
          break;
        }
      }
    }

    if (columns[key] === undefined) {
      columns[key] = -1;
    }
  }

  // Second pass: Tables mode fallback - search for keywords in concatenated labels
  // Google Sheets Tables cause labels to be concatenated with metadata + header + data values
  if (columns.task === -1 || columns.stage === -1) {
    const assignedColumns = new Set<number>();

    // Mark already-found columns
    for (const key of COLUMN_KEYS) {
      if (columns[key] !== -1) {
        assignedColumns.add(columns[key]);
      }
    }

    for (let i = 0; i < table.cols.length; i++) {
      if (assignedColumns.has(i)) continue;

      const label = (table.cols[i].label || '').toLowerCase();

      // Check headers in specificity order (leadId before lead, etc.)
      for (const [colName, possibleHeaders] of DEFAULT_COLUMN_MAPPINGS) {
        if (columns[colName] !== -1) continue;

        let matched = false;
        for (const header of possibleHeaders) {
          // Use word boundary regex for accurate matching
          const headerPattern = new RegExp(`\\b${header.replace(/\s+/g, '\\s+')}\\b`, 'i');
          if (headerPattern.test(label)) {
            columns[colName] = i;
            assignedColumns.add(i);
            matched = true;
            break;
          }
        }
        if (matched) break;
      }
    }
  }

  return columns;
}

/**
 * Parse priority string to numeric value
 */
function parsePriority(priority: string): number {
  const normalized = priority.toLowerCase().trim();

  // Check direct mapping
  if (PRIORITY_VALUES[normalized] !== undefined) {
    return PRIORITY_VALUES[normalized];
  }

  // Check for P1, P2, etc. pattern
  const pMatch = normalized.match(/^p(\d)$/);
  if (pMatch) {
    const level = parseInt(pMatch[1], 10);
    return Math.max(1, 11 - level * 2); // P1=10, P2=8, P3=6, P4=4
  }

  // Check for numeric priority
  const numMatch = normalized.match(/^(\d+)$/);
  if (numMatch) {
    const num = parseInt(numMatch[1], 10);
    // Assume lower number = higher priority
    return Math.max(1, 11 - num);
  }

  // Default priority
  return 5;
}

/**
 * Parse date string to Date object
 */
function parseDate(dateStr: string): Date | null {
  if (!dateStr || dateStr.trim() === '') {
    return null;
  }

  // Try parsing as-is
  const parsed = new Date(dateStr);
  if (!isNaN(parsed.getTime())) {
    return parsed;
  }

  // Try common formats
  // MM/DD/YYYY
  const usMatch = dateStr.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (usMatch) {
    return new Date(
      parseInt(usMatch[3], 10),
      parseInt(usMatch[1], 10) - 1,
      parseInt(usMatch[2], 10)
    );
  }

  // DD/MM/YYYY
  const euMatch = dateStr.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (euMatch) {
    return new Date(
      parseInt(euMatch[3], 10),
      parseInt(euMatch[2], 10) - 1,
      parseInt(euMatch[1], 10)
    );
  }

  return null;
}

/**
 * Parse tags from a string (comma or semicolon separated)
 */
function parseTags(tagStr: string): string[] {
  if (!tagStr || tagStr.trim() === '') {
    return [];
  }

  return tagStr
    .split(/[,;]/)
    .map(t => t.trim())
    .filter(t => t.length > 0);
}

/**
 * Parse blocked-by string into array of TaskIDs (comma or semicolon separated)
 */
function parseBlockedBy(blockedByStr: string): string[] {
  if (!blockedByStr || blockedByStr.trim() === '') {
    return [];
  }

  return blockedByStr
    .split(/[,;]/)
    .map(t => t.trim())
    .filter(t => t.length > 0);
}


/**
 * Parse a GViz table into structured tasks
 * Uses anchor-based detection like the onboarding project to handle complex sheet layouts
 */
export function parseTaskTable(
  table: GVizTable,
  config?: TaskTableConfig
): ParsedTask[] {
  const tasks: ParsedTask[] = [];

  // Try anchor-based detection first (handles complex sheets with multiple sub-tables)
  const tableInfo = findTasksTable(table, config);

  let columns: Record<string, number>;
  let dataStartRow: number;

  if (tableInfo) {
    columns = tableInfo.columns;
    dataStartRow = tableInfo.headerRowIndex + 1;
    // Debug: console.log(`[TaskParser] Using anchor-based parsing. Data starts at row ${dataStartRow}`);
  } else {
    // Fall back to legacy column detection from table.cols
    columns = findColumnsFromColsArray(table, config);
    dataStartRow = 0;
    // Debug: console.log('[TaskParser] Falling back to legacy column detection');

    // If still no task column, try to detect from first non-empty column
    if (columns.task === -1) {
      for (let i = 0; i < table.cols.length; i++) {
        const values = table.rows.map(r => getCellValue(r.c[i]));
        const nonEmpty = values.filter(v => v.length > 0);
        if (nonEmpty.length > 0 && nonEmpty.some(v => v.length > 10)) {
          columns.task = i;
          break;
        }
      }
    }
  }

  if (columns.task === -1) {
    throw new Error('Could not find task column in sheet. Make sure your sheet has a "Task" or "Tasks" column header.');
  }

  // Debug: console.log(`[TaskParser] Parsing rows ${dataStartRow} to ${table.rows.length}`);

  for (let rowIdx = dataStartRow; rowIdx < table.rows.length; rowIdx++) {
    const row = table.rows[rowIdx];
    if (!row || !row.c) continue;

    const getValue = (colKey: string): string => {
      const colIdx = columns[colKey];
      if (colIdx === -1 || colIdx >= row.c.length) return '';
      return getCellValue(row.c[colIdx]);
    };

    const getCell = (colKey: string): GVizCell | null => {
      const colIdx = columns[colKey];
      if (colIdx === -1 || colIdx >= row.c.length) return null;
      return row.c[colIdx];
    };

    const taskValue = getValue('task');

    // Skip empty rows
    if (!taskValue || taskValue.trim() === '') continue;

    // Skip header rows (task column contains "task" or "tasks")
    const taskLower = taskValue.toLowerCase().trim();
    if (taskLower === 'task' || taskLower === 'tasks' || taskLower === 'title') continue;

    // Safety break: stop if we hit another table section
    const firstFewCells = row.c.slice(0, 3).map((c: GVizCell | null) => getCellText(c).toLowerCase().trim());
    if (firstFewCells.includes('crew members') || firstFewCells.includes('about the crew')) {
      // Debug: console.log(`[TaskParser] Stopping at row ${rowIdx} - hit new section`);
      break;
    }

    const priority = getValue('priority');
    const due = getValue('due');
    const tags = getValue('tags');
    const stage = getValue('stage');
    const blockedByRaw = getValue('blockedBy');

    // Get TaskID from the sheet (UUID format like "sc-xxx" or GAS-generated UUID)
    const taskIdValue = getValue('rowId');

    // Use TaskID as the primary identifier
    // If no TaskID exists, generate a temporary slug (will be replaced when TaskID is auto-populated)
    const taskId = taskIdValue || `temp-${rowIdx}-${taskValue.substring(0, 20).replace(/[^a-z0-9]/gi, '-').toLowerCase()}`;

    tasks.push({
      id: taskId, // TaskID from sheet (UUID) or temporary slug
      task: taskValue,
      taskHyperlink: extractHyperlink(getCell('task')) || undefined,
      stage: stage,
      priority: priority,
      priorityValue: parsePriority(priority),
      due: due,
      dueDate: parseDate(due),
      lead: getValue('lead'),
      leadId: getValue('leadId'),
      notes: getValue('notes'),
      tags: parseTags(tags),
      blockedBy: parseBlockedBy(blockedByRaw),
    });
  }

  // Debug: console.log(`[TaskParser] Parsed ${tasks.length} tasks`);
  return tasks;
}

/**
 * Filter tasks by stage
 */
export function filterTasksByStage(
  tasks: ParsedTask[],
  stages: string[]
): ParsedTask[] {
  const normalizedStages = stages.map(s => s.toLowerCase());
  return tasks.filter(t => normalizedStages.includes(t.stage));
}

/**
 * Filter tasks to only TODO items (not done, not in progress, not stuck/blocked)
 */
export function getTodoTasks(tasks: ParsedTask[]): ParsedTask[] {
  const doneStages = ['done', 'completed', 'finished', 'closed'];
  const inProgressStages = ['doing', 'in progress', 'in-progress', 'wip'];
  const blockedStages = ['stuck', 'blocked', 'waiting', 'on hold'];
  const testStages = ['test', 'testing', 'review', 'qa'];
  const skipStages = ['skip', 'skipped'];

  return tasks.filter(t => {
    const stage = t.stage.toLowerCase();
    return !doneStages.includes(stage) &&
           !inProgressStages.includes(stage) &&
           !blockedStages.includes(stage) &&
           !testStages.includes(stage) &&
           !skipStages.includes(stage);
  });
}

/**
 * Get tasks that are currently in progress
 */
export function getInProgressTasks(tasks: ParsedTask[]): ParsedTask[] {
  const inProgressStages = ['doing', 'in progress', 'in-progress', 'wip'];
  return tasks.filter(t => inProgressStages.includes(t.stage.toLowerCase()));
}

/**
 * Find a task by its TaskID (UUID) or partial task name
 */
export function findTask(
  tasks: ParsedTask[],
  identifier: string
): ParsedTask | undefined {
  // Try as TaskID first (exact match)
  let task = tasks.find(t => t.id === identifier);
  if (task) return task;

  // Try as partial task name match
  const lower = identifier.toLowerCase();
  return tasks.find(t => t.task.toLowerCase().includes(lower));
}

// ============================================================================
// Dependency helpers
// ============================================================================

/** Stages considered "satisfied" — blockers in these stages don't block */
const SATISFIED_STAGES = ['done', 'completed', 'finished', 'closed', 'skip', 'skipped'];

/**
 * Check if a task is currently blocked (has at least one active blocker)
 */
export function isTaskBlocked(task: ParsedTask, allTasks: ParsedTask[]): boolean {
  return getActiveBlockers(task, allTasks).length > 0;
}

/**
 * Get the list of active (unsatisfied) blocker tasks.
 * A blocker is active unless its stage is Done/Skip or it doesn't exist in the sheet.
 * Unknown blockers (IDs not found in the task list) are treated as active.
 */
export function getActiveBlockers(task: ParsedTask, allTasks: ParsedTask[]): string[] {
  if (task.blockedBy.length === 0) return [];

  const active: string[] = [];

  for (const blockerId of task.blockedBy) {
    const blocker = allTasks.find(t => t.id === blockerId);
    if (!blocker) {
      // Unknown blocker — treat as active (conservative)
      active.push(blockerId);
      continue;
    }
    if (!SATISFIED_STAGES.includes(blocker.stage.toLowerCase())) {
      active.push(blockerId);
    }
  }

  return active;
}

/**
 * Get blocker IDs that don't correspond to any known task
 */
export function getUnknownBlockers(task: ParsedTask, allTasks: ParsedTask[]): string[] {
  return task.blockedBy.filter(id => !allTasks.find(t => t.id === id));
}

/**
 * Detect dependency cycles via DFS.
 * Returns an array of cycles, where each cycle is an array of TaskIDs forming the loop.
 * Example: [['A', 'B', 'A']] means A -> B -> A
 */
export function detectCycles(tasks: ParsedTask[]): string[][] {
  const cycles: string[][] = [];
  const visited = new Set<string>();
  const inStack = new Set<string>();

  // Build adjacency: task.id -> task.blockedBy (edges point from dependent to blocker)
  // We want to detect cycles in the "blocked by" graph direction
  const taskMap = new Map<string, ParsedTask>();
  for (const t of tasks) {
    taskMap.set(t.id, t);
  }

  function dfs(taskId: string, path: string[]): void {
    if (inStack.has(taskId)) {
      // Found a cycle — extract the cycle portion from path
      const cycleStart = path.indexOf(taskId);
      if (cycleStart !== -1) {
        cycles.push([...path.slice(cycleStart), taskId]);
      }
      return;
    }

    if (visited.has(taskId)) return;

    visited.add(taskId);
    inStack.add(taskId);
    path.push(taskId);

    const task = taskMap.get(taskId);
    if (task) {
      for (const blockerId of task.blockedBy) {
        dfs(blockerId, path);
      }
    }

    path.pop();
    inStack.delete(taskId);
  }

  for (const task of tasks) {
    if (!visited.has(task.id)) {
      dfs(task.id, []);
    }
  }

  return cycles;
}

/**
 * Find tasks that become unblocked when the given task is marked as done/skip.
 * Returns TaskIDs of newly unblocked tasks.
 */
export function findNewlyUnblockedTasks(
  completedTaskId: string,
  allTasks: ParsedTask[]
): string[] {
  const unblocked: string[] = [];

  for (const task of allTasks) {
    // Skip if this task doesn't depend on the completed task
    if (!task.blockedBy.includes(completedTaskId)) continue;

    // Check if all other blockers are also satisfied
    const remainingActiveBlockers = task.blockedBy.filter(blockerId => {
      if (blockerId === completedTaskId) return false; // This one is now done
      const blocker = allTasks.find(t => t.id === blockerId);
      if (!blocker) return true; // Unknown blockers still active
      return !SATISFIED_STAGES.includes(blocker.stage.toLowerCase());
    });

    if (remainingActiveBlockers.length === 0) {
      unblocked.push(task.id);
    }
  }

  return unblocked;
}
