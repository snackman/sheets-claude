import { google, sheets_v4 } from 'googleapis';
import { loadGlobalConfig, loadProjectConfig } from '../config.js';
import { parseGVizResponse, GVizTable } from '../parser/gviz.js';

export interface SheetTask {
  rowIndex: number;
  task: string;
  taskHyperlink?: string;
  stage: string;
  priority: string;
  due: string;
  lead: string;
  leadId: string;
  notes: string;
  tags: string;
  blockedBy: string;
}

export interface SheetColumn {
  name: string;
  index: number;
}

export class SheetsClient {
  private sheets: sheets_v4.Sheets | null = null;
  private sheetUrl: string;

  constructor(sheetUrl?: string) {
    const projectConfig = loadProjectConfig();
    this.sheetUrl = sheetUrl || projectConfig?.sheet_url || '';

    if (!this.sheetUrl) {
      throw new Error('No sheet URL configured. Run "sheets-claude setup" or add .sheets-claude.json');
    }
  }

  private async getClient(): Promise<sheets_v4.Sheets> {
    if (this.sheets) {
      return this.sheets;
    }

    const config = loadGlobalConfig();
    if (!config.google?.serviceAccountKey) {
      throw new Error('Google service account not configured. Run "sheets-claude setup"');
    }

    const auth = new google.auth.GoogleAuth({
      credentials: config.google.serviceAccountKey as any,
      scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    });

    this.sheets = google.sheets({ version: 'v4', auth });
    return this.sheets;
  }

  // Extract spreadsheet ID from URL
  private getSpreadsheetId(): string {
    const match = this.sheetUrl.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
    if (!match) {
      throw new Error(`Invalid Google Sheets URL: ${this.sheetUrl}`);
    }
    return match[1];
  }

  // Extract GID from URL (sheet tab ID)
  private getGid(): string | null {
    const match = this.sheetUrl.match(/gid=(\d+)/);
    return match ? match[1] : null;
  }

  // Fetch data using GViz API (public sheets, no auth needed)
  async fetchViaGViz(): Promise<GVizTable> {
    const spreadsheetId = this.getSpreadsheetId();
    const gid = this.getGid() || '0';

    const gvizUrl = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/gviz/tq?tqx=out:json&gid=${gid}`;

    const response = await fetch(gvizUrl);
    if (!response.ok) {
      throw new Error(`Failed to fetch sheet data: ${response.status}`);
    }

    const text = await response.text();
    return parseGVizResponse(text);
  }

  // Detect if we're in Google Sheets Tables mode and find the data start row
  // Returns the 1-indexed row number where data actually starts in the sheet
  async getDataStartRow(): Promise<number> {
    const client = await this.getClient();
    const spreadsheetId = this.getSpreadsheetId();
    const gid = this.getGid();

    // Get sheet metadata
    const sheetInfo = await client.spreadsheets.get({
      spreadsheetId,
      fields: 'sheets.properties,sheets.data.rowData.values.formattedValue',
      includeGridData: true,
    });

    // Find the right sheet by GID
    let sheetData = sheetInfo.data.sheets?.[0];
    if (gid && sheetInfo.data.sheets) {
      const matchingSheet = sheetInfo.data.sheets.find(
        s => s.properties?.sheetId?.toString() === gid
      );
      if (matchingSheet) sheetData = matchingSheet;
    }

    const rowData = sheetData?.data?.[0]?.rowData || [];

    // Look for the header row (contains "Task" and "Stage" or "Status")
    for (let ri = 0; ri < Math.min(rowData.length, 20); ri++) {
      const values = rowData[ri]?.values || [];
      const rowTexts = values.map((v: any) => (v?.formattedValue || '').toLowerCase().trim());

      const hasTask = rowTexts.some((t: string) => t === 'task' || t === 'tasks');
      const hasStage = rowTexts.some((t: string) => t === 'stage' || t === 'status');

      if (hasTask && hasStage) {
        // Header found at row ri (0-indexed), data starts at ri + 1
        // Return 1-indexed: ri + 2
        return ri + 2;
      }
    }

    // Default: assume data starts at row 2 (header at row 1)
    return 2;
  }

  // Fetch all tasks from the sheet
  async getTasks(): Promise<SheetTask[]> {
    const table = await this.fetchViaGViz();

    // Find column indices by header names (case-insensitive)
    const columns = this.findColumns(table);

    // Check if we're in Tables mode (columns found via fallback, meaning no header row in GViz data)
    // In Tables mode, GViz row 0 = first data row, which may not be sheet row 1
    const isTablesMode = columns.task !== -1 && this.isTablesModeDetected(table);
    let dataStartRow = 1; // Default: GViz row 0 = sheet row 1

    if (isTablesMode) {
      try {
        // Get actual data start row from Sheets API
        dataStartRow = await this.getDataStartRow();
      } catch (e) {
        // Fallback if Sheets API fails (no auth configured)
        console.error('[SheetsClient] Could not detect data start row:', e);
        dataStartRow = 1;
      }
    }

    const tasks: SheetTask[] = [];

    for (let rowIdx = 0; rowIdx < table.rows.length; rowIdx++) {
      const row = table.rows[rowIdx];

      // Get cell value helper
      const getValue = (colIdx: number): string => {
        if (colIdx < 0 || colIdx >= row.c.length) return '';
        const cell = row.c[colIdx];
        if (!cell) return '';
        return cell.f || (cell.v !== null ? String(cell.v) : '');
      };

      // Get hyperlink if present
      const getHyperlink = (colIdx: number): string | undefined => {
        if (colIdx < 0 || colIdx >= row.c.length) return undefined;
        const cell = row.c[colIdx];
        // GViz sometimes includes hyperlinks in formatted value or we need to check the v field
        return undefined; // Will be enhanced when we detect hyperlinks
      };

      const taskValue = getValue(columns.task);
      const stage = getValue(columns.stage).toLowerCase();

      // Skip empty rows or header rows
      if (!taskValue || taskValue.toLowerCase() === 'task') {
        continue;
      }

      // Get actual sheet row number:
      // 1. Prefer rowId column (contains =ROW() formula result) - most accurate
      // 2. Fall back to calculating from GViz index + data start row
      let actualSheetRow: number;
      const rowIdValue = getValue(columns.rowId);
      if (rowIdValue && !isNaN(parseInt(rowIdValue, 10))) {
        // Use the =ROW() formula result from the rowId/TaskID column
        actualSheetRow = parseInt(rowIdValue, 10);
      } else {
        // Fallback: calculate from GViz index (may be incorrect with Tables filtering)
        actualSheetRow = rowIdx + dataStartRow;
      }

      tasks.push({
        rowIndex: actualSheetRow,
        task: taskValue,
        taskHyperlink: getHyperlink(columns.task),
        stage: stage,
        priority: getValue(columns.priority),
        due: getValue(columns.due),
        lead: getValue(columns.lead),
        leadId: getValue(columns.leadId),
        notes: getValue(columns.notes),
        tags: getValue(columns.tags),
        blockedBy: getValue(columns.blockedBy),
      });
    }

    return tasks;
  }

  // Detect if GViz data is from a Google Sheets Table (no header row in rows array)
  private isTablesModeDetected(table: GVizTable): boolean {
    // In Tables mode, the first row of data is actual task data, not headers
    // Check if table.cols labels are concatenated (sign of Tables mode)
    if (table.cols.length > 0) {
      const firstLabel = table.cols[0].label || '';
      // Tables mode labels are long concatenated strings with multiple values
      if (firstLabel.length > 50 && firstLabel.includes(' ')) {
        return true;
      }
    }

    // Also check if first row looks like data (has priority-like values in first column)
    if (table.rows.length > 0 && table.rows[0].c) {
      const firstCell = table.rows[0].c[0];
      const val = (firstCell?.f || firstCell?.v || '').toString().toLowerCase();
      // Priority patterns
      if (val.match(/^\d+\.\s*(top|high|medium|low|urgent)/i) || val.match(/^p[1-4]$/i)) {
        return true;
      }
    }

    return false;
  }

  // Find column indices using anchor-based detection (like the onboarding project)
  private findColumns(table: GVizTable): Record<string, number> {
    const columns: Record<string, number> = {
      task: -1,
      stage: -1,
      priority: -1,
      due: -1,
      lead: -1,
      leadId: -1,
      notes: -1,
      tags: -1,
      rowId: -1, // For =ROW() formula column to get actual sheet row numbers
      blockedBy: -1, // For task dependencies
    };

    // Map of possible header names to our normalized column names
    // Order matters! leadId should be checked before lead to avoid false matches
    const headerMappings: [string, string[]][] = [
      ['task', ['task', 'tasks', 'title', 'name', 'description', 'item']],
      ['stage', ['stage', 'status', 'state']],
      ['priority', ['priority', 'pri', 'p', 'importance']],
      ['due', ['due', 'due date', 'deadline', 'date']],
      ['leadId', ['lead id', 'leadid', 'member id', 'memberid', '# lead']], // Check before 'lead'
      ['lead', ['lead', 'owner', 'assignee', 'assigned', 'responsible']],
      ['notes', ['notes', 'note', 'comments', 'comment', 'details']],
      ['tags', ['tags', 'tag', 'labels', 'label', 'category', 'categories', 'type']],
      // TaskID column for unique task identifiers
      ['rowId', ['taskid']],
      // Blocked By column for task dependencies
      ['blockedBy', ['blocked by', 'blockedby', 'blocked-by', 'blockers', 'depends on', 'dependencies', 'deps']],
    ];

    const rows = table.rows || [];

    // Helper to get cell value
    const getCellText = (cell: any): string => {
      if (!cell) return '';
      if (cell.f !== undefined && cell.f !== null) return String(cell.f);
      if (cell.v !== undefined && cell.v !== null) return String(cell.v);
      return '';
    };

    // Phase 1: Find the "Tasks" anchor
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

    // Phase 2: Find header row within a few rows of the anchor
    const searchStartRow = tasksAnchorRow !== -1 ? tasksAnchorRow : 0;
    const searchEndRow = Math.min(searchStartRow + 10, rows.length);

    for (let ri = searchStartRow; ri < searchEndRow; ri++) {
      const row = rows[ri]?.c || [];
      const rowVals = row.map((c: any) => getCellText(c).toLowerCase().trim());

      // Look for key headers
      let taskIdx = -1;
      let stageIdx = -1;

      for (let ci = 0; ci < rowVals.length; ci++) {
        const val = rowVals[ci];
        if (taskIdx === -1 && (val === 'task' || val === 'tasks')) taskIdx = ci;
        if (stageIdx === -1 && (val === 'stage' || val === 'status')) stageIdx = ci;
      }

      // If we found task + stage, this is the header row
      if (taskIdx !== -1 && stageIdx !== -1) {
        // Debug: console.log(`[SheetsClient] Found header row at ${ri}. Headers: ${rowVals.slice(0, 10).join(' | ')}`);

        // Map all columns - process in order to handle leadId before lead
        for (let ci = 0; ci < rowVals.length; ci++) {
          const val = rowVals[ci];
          for (const [colName, possibleHeaders] of headerMappings) {
            if (columns[colName] === -1) {
              for (const header of possibleHeaders) {
                // Use exact match or contains, but be careful with lead/leadId
                if (val === header || (colName !== 'lead' && val.includes(header))) {
                  columns[colName] = ci;
                  break;
                }
              }
            }
          }
        }
        // Fallback: If leadId not found but we have stage and lead, infer leadId position
        // This handles Google Sheets Tables where the header cell might be empty in GViz
        if (columns.leadId === -1 && columns.stage !== -1 && columns.lead !== -1) {
          // leadId is typically between stage and lead, or one column before lead
          const inferredLeadIdCol = columns.stage + 1;
          if (inferredLeadIdCol < columns.lead) {
            columns.leadId = inferredLeadIdCol;
            // Debug: console.log(`[SheetsClient] Inferred leadId at column ${inferredLeadIdCol} (between stage and lead)`);
          }
        }

        // Debug: console.log(`[SheetsClient] Column mapping:`, columns);
        break;
      }
    }

    // Fallback: Try using table.cols if anchor-based detection failed
    if (columns.task === -1) {
      const headerRow = table.cols;
      for (let i = 0; i < headerRow.length; i++) {
        const header = (headerRow[i].label || '').toLowerCase().trim();
        for (const [colName, possibleHeaders] of headerMappings) {
          if (possibleHeaders.includes(header) && columns[colName] === -1) {
            columns[colName] = i;
          }
        }
      }
    }

    // Fallback 2: Handle Google Sheets Tables where headers get concatenated with data
    // The label may look like "Discord Bot: Incoming Site: Priority 0. Top 0. Top..."
    // We need to find the header keyword within the label
    //
    // Google Sheets Tables cause GViz API to concatenate:
    //   1. Metadata rows above the table (e.g., "Discord Bot:", "Incoming Site:")
    //   2. The actual header name (e.g., "Priority", "Stage", "Task")
    //   3. Data values from that column (e.g., "0. Top", "1. High", "Doing", "To Do")
    // The table.rows array contains ONLY data rows (no header row).
    if (columns.task === -1) {
      const headerRow = table.cols;
      const assignedColumns = new Set<number>(); // Track assigned columns to prevent double-matching

      for (let i = 0; i < headerRow.length; i++) {
        if (assignedColumns.has(i)) continue; // Column already assigned

        const label = (headerRow[i].label || '').toLowerCase();

        // Check headers in order of specificity (headerMappings has leadId before lead, etc.)
        for (const [colName, possibleHeaders] of headerMappings) {
          if (columns[colName] !== -1) continue; // Already found this header type

          let matched = false;
          for (const header of possibleHeaders) {
            // Use word boundary regex to find standalone header words
            // This handles labels like "Lead ID 123 456" matching "lead id" but not just "lead"
            const headerPattern = new RegExp(`\\b${header.replace(/\s+/g, '\\s+')}\\b`, 'i');
            if (headerPattern.test(label)) {
              columns[colName] = i;
              assignedColumns.add(i);
              matched = true;
              break;
            }
          }
          if (matched) break; // Column assigned, move to next column
        }
      }
    }

    return columns;
  }

  // Update a cell value using Sheets API
  async updateCell(rowIndex: number, column: string, value: string): Promise<void> {
    const client = await this.getClient();
    const spreadsheetId = this.getSpreadsheetId();

    // Get sheet name from GID
    const sheetInfo = await client.spreadsheets.get({
      spreadsheetId,
      fields: 'sheets.properties',
    });

    const gid = this.getGid();
    let sheetName = 'Sheet1';

    if (gid && sheetInfo.data.sheets) {
      const sheet = sheetInfo.data.sheets.find(
        s => s.properties?.sheetId?.toString() === gid
      );
      if (sheet?.properties?.title) {
        sheetName = sheet.properties.title;
      }
    }

    // Find column letter from column name
    const table = await this.fetchViaGViz();
    const columns = this.findColumns(table);
    const colIndex = columns[column];

    if (colIndex < 0) {
      throw new Error(`Column "${column}" not found in sheet. Available columns: ${JSON.stringify(columns)}`);
    }

    const colLetter = this.columnIndexToLetter(colIndex);
    const range = `${sheetName}!${colLetter}${rowIndex}`;

    await client.spreadsheets.values.update({
      spreadsheetId,
      range,
      valueInputOption: 'USER_ENTERED',
      requestBody: {
        values: [[value]],
      },
    });
  }

  // Convert column index to letter (0 = A, 1 = B, etc.)
  private columnIndexToLetter(index: number): string {
    let letter = '';
    while (index >= 0) {
      letter = String.fromCharCode((index % 26) + 65) + letter;
      index = Math.floor(index / 26) - 1;
    }
    return letter;
  }

  // Update task stage
  async updateTaskStage(rowIndex: number, stage: string): Promise<void> {
    await this.updateCell(rowIndex, 'stage', stage);
  }

  // Update task lead ID
  async updateTaskLeadId(rowIndex: number, leadId: string): Promise<void> {
    await this.updateCell(rowIndex, 'leadId', leadId);
  }

  // Append to task notes
  async appendTaskNotes(rowIndex: number, note: string): Promise<void> {
    const tasks = await this.getTasks();
    const task = tasks.find(t => t.rowIndex === rowIndex);
    const existingNotes = task?.notes || '';
    const newNotes = existingNotes
      ? `${existingNotes}\n${new Date().toISOString().split('T')[0]}: ${note}`
      : `${new Date().toISOString().split('T')[0]}: ${note}`;
    await this.updateCell(rowIndex, 'notes', newNotes);
  }

  /**
   * Generate a pizza-themed TaskID to avoid collision with GAS UUIDs
   * Format: {pizza-word}-{random-number}
   * Examples: pepperoni-42069, mozzarella-1337, margherita-8008
   */
  private generateTaskId(): string {
    const pizzaWords = [
      'pepperoni', 'mozzarella', 'margherita', 'marinara', 'calzone',
      'stromboli', 'sicilian', 'neapolitan', 'capricciosa', 'diavola',
      'quattro-formaggi', 'prosciutto', 'funghi', 'napoletana', 'romana',
      'buffalo', 'burrata', 'anchovy', 'artichoke', 'arugula',
      'basil', 'bellpepper', 'blackolive', 'capers', 'garlic',
      'jalapeno', 'mushroom', 'olive', 'onion', 'oregano',
      'parmesan', 'pineapple', 'ricotta', 'salami', 'sausage',
      'spinach', 'tomato', 'truffle', 'zucchini', 'forno',
      'brick-oven', 'woodfired', 'deep-dish', 'thin-crust', 'stuffed-crust',
      'slice', 'pie', 'pizzaiolo', 'dough', 'crust',
    ];

    const word = pizzaWords[Math.floor(Math.random() * pizzaWords.length)];
    const num = Math.floor(Math.random() * 90000) + 10000; // 5-digit number

    return `${word}-${num}`;
  }

  /**
   * Populate missing TaskIDs in the sheet
   * Uses Sheets API directly to get accurate row numbers
   * If TaskID column doesn't exist, creates it automatically
   * Returns the number of TaskIDs added and whether column was created
   */
  async populateMissingTaskIds(): Promise<{ added: number; rows: number[]; columnCreated?: boolean }> {
    const client = await this.getClient();
    const spreadsheetId = this.getSpreadsheetId();
    const gid = this.getGid();

    // Get sheet metadata to find sheet name and ID
    const sheetInfo = await client.spreadsheets.get({
      spreadsheetId,
      fields: 'sheets.properties',
    });

    let sheetName = 'Sheet1';
    let sheetId = 0;
    if (gid && sheetInfo.data.sheets) {
      const sheet = sheetInfo.data.sheets.find(
        s => s.properties?.sheetId?.toString() === gid
      );
      if (sheet?.properties?.title) {
        sheetName = sheet.properties.title;
      }
      if (sheet?.properties?.sheetId !== undefined && sheet.properties.sheetId !== null) {
        sheetId = sheet.properties.sheetId;
      }
    }

    // Find the TaskID and Task column indices
    let table = await this.fetchViaGViz();
    let columns = this.findColumns(table);

    if (columns.task === -1) {
      throw new Error('Task column not found.');
    }

    let columnCreated = false;

    // If TaskID column doesn't exist, create it
    if (columns.rowId === -1) {
      // Find the rightmost column used in the Tasks table
      const usedColumnIndices = Object.values(columns).filter(idx => idx >= 0);
      const maxColumnIndex = Math.max(...usedColumnIndices, 0);
      const newColumnIndex = maxColumnIndex + 1; // Insert after the last used column

      // Insert a new column after the last used column
      await client.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [
            {
              insertDimension: {
                range: {
                  sheetId: sheetId,
                  dimension: 'COLUMNS',
                  startIndex: newColumnIndex,
                  endIndex: newColumnIndex + 1,
                },
                inheritFromBefore: true,
              },
            },
          ],
        },
      });

      // Find the Tasks table header row to add the "TaskID" header
      const taskColLetter = this.columnIndexToLetter(columns.task);
      const taskRange = `${sheetName}!${taskColLetter}:${taskColLetter}`;
      const taskResponse = await client.spreadsheets.values.get({
        spreadsheetId,
        range: taskRange,
      });
      const taskValues = taskResponse.data.values || [];

      // Find header row (contains "Task" or "Tasks")
      let headerRowNum = 1; // Default to row 1
      for (let i = 0; i < taskValues.length; i++) {
        const val = (taskValues[i]?.[0] || '').toString().trim().toLowerCase();
        if (val === 'task' || val === 'tasks') {
          headerRowNum = i + 1; // 1-indexed
          break;
        }
      }

      // Write "TaskID" header to the new column (at the right side of the table)
      const newColLetter = this.columnIndexToLetter(newColumnIndex);
      await client.spreadsheets.values.update({
        spreadsheetId,
        range: `${sheetName}!${newColLetter}${headerRowNum}`,
        valueInputOption: 'RAW',
        requestBody: {
          values: [['TaskID']],
        },
      });

      columnCreated = true;

      // Re-fetch table data with the new column
      table = await this.fetchViaGViz();
      columns = this.findColumns(table);

      // Verify the column was created
      if (columns.rowId === -1) {
        throw new Error('Failed to create TaskID column.');
      }
    }

    const taskIdColLetter = this.columnIndexToLetter(columns.rowId);
    const taskColLetter = this.columnIndexToLetter(columns.task);

    // Read Task and TaskID columns separately using Sheets API
    // This gives us actual row numbers that work with Tables mode
    const taskRange = `${sheetName}!${taskColLetter}:${taskColLetter}`;
    const taskIdRange = `${sheetName}!${taskIdColLetter}:${taskIdColLetter}`;

    const [taskResponse, taskIdResponse] = await Promise.all([
      client.spreadsheets.values.get({ spreadsheetId, range: taskRange }),
      client.spreadsheets.values.get({ spreadsheetId, range: taskIdRange }),
    ]);

    const taskValues = taskResponse.data.values || [];
    const taskIdValues = taskIdResponse.data.values || [];
    const rowsToUpdate: { row: number; taskId: string }[] = [];

    // Find the Tasks table header row first
    // This is needed because the sheet may have multiple tables (Members, Goals, Tasks)
    // and we only want to add TaskIDs to the Tasks table, not other tables
    let tasksHeaderIndex = -1;
    for (let i = 0; i < taskValues.length; i++) {
      const val = (taskValues[i]?.[0] || '').toString().trim().toLowerCase();
      if (val === 'task' || val === 'tasks') {
        tasksHeaderIndex = i;
        break;
      }
    }

    // Only process rows AFTER the Tasks header
    // If no header found, start from 0 (legacy behavior for simple sheets)
    const startIndex = tasksHeaderIndex !== -1 ? tasksHeaderIndex + 1 : 0;
    const maxRows = Math.max(taskValues.length, taskIdValues.length);

    for (let i = startIndex; i < maxRows; i++) {
      const taskValue = (taskValues[i]?.[0] || '').toString().trim();
      const taskIdValue = (taskIdValues[i]?.[0] || '').toString().trim();

      // Skip if no task content
      if (!taskValue) continue;

      // Skip header rows (redundant but safe)
      const taskLower = taskValue.toLowerCase();
      if (taskLower === 'task' || taskLower === 'tasks' || taskLower === 'title' || taskLower === 'priority') continue;

      // Skip if TaskID already exists
      if (taskIdValue) continue;

      // Row number is i + 1 (1-indexed)
      const rowNum = i + 1;
      rowsToUpdate.push({
        row: rowNum,
        taskId: this.generateTaskId(),
      });
    }

    if (rowsToUpdate.length === 0) {
      return { added: 0, rows: [], columnCreated };
    }

    // Write TaskIDs to the sheet
    const requests = rowsToUpdate.map(({ row, taskId }) => ({
      range: `${sheetName}!${taskIdColLetter}${row}`,
      values: [[taskId]],
    }));

    await client.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: {
        valueInputOption: 'RAW',
        data: requests,
      },
    });

    return {
      added: rowsToUpdate.length,
      rows: rowsToUpdate.map(r => r.row),
      columnCreated,
    };
  }

  /**
   * Append a new row to the Tasks table in the sheet
   * Returns the row number of the newly added row
   */
  async appendTaskRow(taskData: {
    taskId: string;
    task: string;
    stage?: string;
    priority?: string;
    due?: string;
    lead?: string;
    leadId?: string;
    notes?: string;
    tags?: string;
    blockedBy?: string;
  }): Promise<{ rowNumber: number; taskId: string }> {
    const client = await this.getClient();
    const spreadsheetId = this.getSpreadsheetId();
    const gid = this.getGid();

    // Get sheet metadata to find sheet name
    const sheetInfo = await client.spreadsheets.get({
      spreadsheetId,
      fields: 'sheets.properties',
    });

    let sheetName = 'Sheet1';
    if (gid && sheetInfo.data.sheets) {
      const sheet = sheetInfo.data.sheets.find(
        s => s.properties?.sheetId?.toString() === gid
      );
      if (sheet?.properties?.title) {
        sheetName = sheet.properties.title;
      }
    }

    // Find column indices
    const table = await this.fetchViaGViz();
    const columns = this.findColumns(table);

    // Check required columns exist
    if (columns.task === -1) {
      throw new Error('Task column not found in sheet.');
    }

    // Find the last row with data to determine where to append
    // We need to find the Tasks table specifically
    const taskColLetter = this.columnIndexToLetter(columns.task);
    const taskRange = `${sheetName}!${taskColLetter}:${taskColLetter}`;

    const taskResponse = await client.spreadsheets.values.get({
      spreadsheetId,
      range: taskRange,
    });

    const taskValues = taskResponse.data.values || [];

    // Find the Tasks header row and the last data row
    let tasksHeaderIndex = -1;
    let lastDataRow = -1;

    for (let i = 0; i < taskValues.length; i++) {
      const val = (taskValues[i]?.[0] || '').toString().trim().toLowerCase();
      if (val === 'task' || val === 'tasks') {
        tasksHeaderIndex = i;
      }
      // If we're after the Tasks header and have a value, update lastDataRow
      if (tasksHeaderIndex !== -1 && i > tasksHeaderIndex) {
        const cellVal = (taskValues[i]?.[0] || '').toString().trim();
        // Stop if we hit another section header
        if (cellVal.toLowerCase() === 'crew members' ||
            cellVal.toLowerCase() === 'about the crew' ||
            cellVal.toLowerCase() === 'members') {
          break;
        }
        if (cellVal) {
          lastDataRow = i;
        }
      }
    }

    // Insert the new row right after the header row (inside the table boundaries)
    // This ensures the row is part of the Google Sheets Table and inherits dropdowns
    // New tasks will appear at the top of the task list
    const insertAtRow = tasksHeaderIndex; // 0-indexed header position

    // The new row number (1-indexed) will be header row + 2
    // (header is at tasksHeaderIndex+1 in 1-indexed, new row goes right after)
    const newRowNumber = tasksHeaderIndex + 2;

    // Get the sheet ID for the batchUpdate request
    const sheetId = gid ? parseInt(gid, 10) : 0;

    // Insert a new row right after the header (inside the table)
    // This keeps the new row within the Google Sheets Table boundaries
    await client.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            insertDimension: {
              range: {
                sheetId: sheetId,
                dimension: 'ROWS',
                startIndex: insertAtRow + 1, // Insert right after header row (0-indexed)
                endIndex: insertAtRow + 2,   // Insert 1 row
              },
              inheritFromBefore: true, // Inherit formatting from the row above
            },
          },
        ],
      },
    });

    // Copy data validation from the row below (first data row) to maintain Table structure
    // The insertDimension inherits formatting but NOT data validation (dropdowns)
    // Since we inserted after header, the row below us has the dropdowns
    const sourceRowIndex = insertAtRow + 2; // 0-indexed: the row that was pushed down (has dropdowns)
    const targetRowIndex = insertAtRow + 1; // 0-indexed: the row we just inserted

    // Get data validation from source row
    const dvResponse = await client.spreadsheets.get({
      spreadsheetId,
      ranges: [`${sheetName}!${sourceRowIndex + 1}:${sourceRowIndex + 1}`], // 1-indexed for range
      fields: 'sheets.data.rowData.values.dataValidation',
    });

    const sourceRowData = dvResponse.data.sheets?.[0]?.data?.[0]?.rowData?.[0]?.values || [];

    // Build requests to copy data validation to new row
    const dvRequests: any[] = [];
    sourceRowData.forEach((cell: any, colIndex: number) => {
      if (cell?.dataValidation) {
        dvRequests.push({
          setDataValidation: {
            range: {
              sheetId: sheetId,
              startRowIndex: targetRowIndex,
              endRowIndex: targetRowIndex + 1,
              startColumnIndex: colIndex,
              endColumnIndex: colIndex + 1,
            },
            rule: cell.dataValidation,
          },
        });
      }
    });

    // Apply data validation to the new row if any was found
    if (dvRequests.length > 0) {
      await client.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: dvRequests },
      });
    }

    // Build the row data - create an array with values at the correct column positions
    const maxColIndex = Math.max(
      columns.task,
      columns.stage,
      columns.priority,
      columns.due,
      columns.lead,
      columns.leadId,
      columns.notes,
      columns.tags,
      columns.rowId,
      columns.blockedBy
    );

    const rowData: (string | null)[] = new Array(maxColIndex + 1).fill(null);

    // Set values at their column positions
    if (columns.task !== -1) rowData[columns.task] = taskData.task;
    if (columns.stage !== -1) rowData[columns.stage] = taskData.stage || '';
    if (columns.priority !== -1) rowData[columns.priority] = taskData.priority || '';
    if (columns.due !== -1) rowData[columns.due] = taskData.due || '';
    if (columns.lead !== -1) rowData[columns.lead] = taskData.lead || '';
    if (columns.leadId !== -1) rowData[columns.leadId] = taskData.leadId || '';
    if (columns.notes !== -1) rowData[columns.notes] = taskData.notes || '';
    if (columns.tags !== -1) rowData[columns.tags] = taskData.tags || '';
    if (columns.rowId !== -1) rowData[columns.rowId] = taskData.taskId;
    if (columns.blockedBy !== -1) rowData[columns.blockedBy] = taskData.blockedBy || '';

    // Write data to the newly inserted row
    const writeRange = `${sheetName}!A${newRowNumber}`;

    await client.spreadsheets.values.update({
      spreadsheetId,
      range: writeRange,
      valueInputOption: 'USER_ENTERED',
      requestBody: {
        values: [rowData.map(v => v ?? '')],
      },
    });

    return {
      rowNumber: newRowNumber,
      taskId: taskData.taskId,
    };
  }

  /**
   * Generate a pizza-themed TaskID (public method for external use)
   */
  public createTaskId(): string {
    return this.generateTaskId();
  }

  /**
   * Ensure the "Blocked By" column exists in the sheet.
   * If it doesn't exist, creates it automatically (mirrors populateMissingTaskIds pattern).
   * Returns whether the column was created.
   */
  async ensureBlockedByColumn(): Promise<{ columnCreated: boolean }> {
    const client = await this.getClient();
    const spreadsheetId = this.getSpreadsheetId();
    const gid = this.getGid();

    // Get sheet metadata
    const sheetInfo = await client.spreadsheets.get({
      spreadsheetId,
      fields: 'sheets.properties',
    });

    let sheetName = 'Sheet1';
    let sheetId = 0;
    if (gid && sheetInfo.data.sheets) {
      const sheet = sheetInfo.data.sheets.find(
        s => s.properties?.sheetId?.toString() === gid
      );
      if (sheet?.properties?.title) {
        sheetName = sheet.properties.title;
      }
      if (sheet?.properties?.sheetId !== undefined && sheet.properties.sheetId !== null) {
        sheetId = sheet.properties.sheetId;
      }
    }

    let table = await this.fetchViaGViz();
    let columns = this.findColumns(table);

    if (columns.blockedBy !== -1) {
      return { columnCreated: false }; // Already exists
    }

    // Find the rightmost column used in the Tasks table
    const usedColumnIndices = Object.values(columns).filter(idx => idx >= 0);
    const maxColumnIndex = Math.max(...usedColumnIndices, 0);
    const newColumnIndex = maxColumnIndex + 1;

    // Insert a new column
    await client.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            insertDimension: {
              range: {
                sheetId: sheetId,
                dimension: 'COLUMNS',
                startIndex: newColumnIndex,
                endIndex: newColumnIndex + 1,
              },
              inheritFromBefore: true,
            },
          },
        ],
      },
    });

    // Find the Tasks table header row
    const taskColLetter = this.columnIndexToLetter(columns.task);
    const taskRange = `${sheetName}!${taskColLetter}:${taskColLetter}`;
    const taskResponse = await client.spreadsheets.values.get({
      spreadsheetId,
      range: taskRange,
    });
    const taskValues = taskResponse.data.values || [];

    let headerRowNum = 1;
    for (let i = 0; i < taskValues.length; i++) {
      const val = (taskValues[i]?.[0] || '').toString().trim().toLowerCase();
      if (val === 'task' || val === 'tasks') {
        headerRowNum = i + 1;
        break;
      }
    }

    // Write "Blocked By" header
    const newColLetter = this.columnIndexToLetter(newColumnIndex);
    await client.spreadsheets.values.update({
      spreadsheetId,
      range: `${sheetName}!${newColLetter}${headerRowNum}`,
      valueInputOption: 'RAW',
      requestBody: {
        values: [['Blocked By']],
      },
    });

    return { columnCreated: true };
  }

  /**
   * Update the "Blocked By" cell for a task at the given row index.
   * Value should be comma-separated TaskIDs or empty string to clear.
   */
  async updateTaskBlockedBy(rowIndex: number, blockedBy: string): Promise<void> {
    await this.updateCell(rowIndex, 'blockedBy', blockedBy);
  }

  /**
   * Find a task by its TaskID (UUID) and return its actual row number
   * This is more reliable than using GViz row indices
   */
  async findRowByTaskId(taskId: string): Promise<number | null> {
    const client = await this.getClient();
    const spreadsheetId = this.getSpreadsheetId();
    const gid = this.getGid();

    // Get sheet name
    const sheetInfo = await client.spreadsheets.get({
      spreadsheetId,
      fields: 'sheets.properties',
    });

    let sheetName = 'Sheet1';
    if (gid && sheetInfo.data.sheets) {
      const sheet = sheetInfo.data.sheets.find(
        s => s.properties?.sheetId?.toString() === gid
      );
      if (sheet?.properties?.title) {
        sheetName = sheet.properties.title;
      }
    }

    // Find TaskID column
    const table = await this.fetchViaGViz();
    const columns = this.findColumns(table);

    if (columns.rowId === -1) {
      return null;
    }

    const taskIdColLetter = this.columnIndexToLetter(columns.rowId);

    // Read TaskID column
    const range = `${sheetName}!${taskIdColLetter}:${taskIdColLetter}`;
    const response = await client.spreadsheets.values.get({
      spreadsheetId,
      range,
    });

    const values = response.data.values || [];

    for (let i = 0; i < values.length; i++) {
      const cellValue = (values[i]?.[0] || '').toString().trim();
      if (cellValue === taskId) {
        return i + 1; // 1-indexed row number
      }
    }

    return null;
  }
}
