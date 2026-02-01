/**
 * Google Visualization API (GViz) response parser
 *
 * GViz returns JSON wrapped in a function call:
 * google.visualization.Query.setResponse({...})
 *
 * The response contains a table with columns and rows.
 */

export interface GVizCell {
  v: string | number | boolean | null; // Value
  f?: string; // Formatted value (optional)
}

export interface GVizRow {
  c: (GVizCell | null)[]; // Array of cells
}

export interface GVizColumn {
  id: string;
  label: string;
  type: string;
  pattern?: string;
}

export interface GVizTable {
  cols: GVizColumn[];
  rows: GVizRow[];
  parsedNumHeaders?: number;
}

export interface GVizResponse {
  version: string;
  reqId: string;
  status: string;
  sig: string;
  table: GVizTable;
}

/**
 * Parse a GViz response string into structured data
 *
 * @param response - Raw GViz response (e.g., "google.visualization.Query.setResponse({...})")
 * @returns Parsed GViz table
 */
export function parseGVizResponse(response: string): GVizTable {
  // Remove the function wrapper
  // Format: google.visualization.Query.setResponse({...})
  // or: /*O_o*/\ngoogle.visualization.Query.setResponse({...});

  let jsonStr = response;

  // Remove leading comment if present
  if (jsonStr.startsWith('/*')) {
    const commentEnd = jsonStr.indexOf('*/');
    if (commentEnd !== -1) {
      jsonStr = jsonStr.substring(commentEnd + 2).trim();
    }
  }

  // Remove function wrapper
  const functionStart = 'google.visualization.Query.setResponse(';
  if (jsonStr.startsWith(functionStart)) {
    jsonStr = jsonStr.substring(functionStart.length);
  }

  // Remove trailing );
  if (jsonStr.endsWith(');')) {
    jsonStr = jsonStr.slice(0, -2);
  } else if (jsonStr.endsWith(')')) {
    jsonStr = jsonStr.slice(0, -1);
  }

  // Parse JSON
  const parsed = JSON.parse(jsonStr) as GVizResponse;

  if (parsed.status !== 'ok') {
    throw new Error(`GViz query failed: ${parsed.status}`);
  }

  return parsed.table;
}

/**
 * Get a cell value as a string
 */
export function getCellValue(cell: GVizCell | null): string {
  if (!cell) return '';
  // Prefer formatted value if available
  if (cell.f !== undefined && cell.f !== null) {
    return String(cell.f);
  }
  if (cell.v !== undefined && cell.v !== null) {
    return String(cell.v);
  }
  return '';
}

/**
 * Get a cell's raw value
 */
export function getCellRawValue(cell: GVizCell | null): string | number | boolean | null {
  if (!cell) return null;
  return cell.v;
}

/**
 * Find a column index by header name (case-insensitive)
 */
export function findColumnIndex(table: GVizTable, headerName: string): number {
  const lowerHeader = headerName.toLowerCase();
  return table.cols.findIndex(
    col => col.label.toLowerCase() === lowerHeader
  );
}

/**
 * Get all values from a column
 */
export function getColumnValues(table: GVizTable, columnIndex: number): string[] {
  return table.rows.map(row => getCellValue(row.c[columnIndex]));
}

/**
 * Extract hyperlink from a cell if present
 * GViz may encode hyperlinks in the formatted value or as a special type
 */
export function extractHyperlink(cell: GVizCell | null): string | null {
  if (!cell) return null;

  // Check if the formatted value contains a hyperlink pattern
  const formatted = cell.f;
  if (formatted && typeof formatted === 'string') {
    // Check for markdown-style link: [text](url)
    const mdMatch = formatted.match(/\[([^\]]+)\]\(([^)]+)\)/);
    if (mdMatch) {
      return mdMatch[2];
    }
  }

  // Check if the raw value is a URL
  const raw = cell.v;
  if (typeof raw === 'string' && raw.startsWith('http')) {
    return raw;
  }

  return null;
}

/**
 * Detect if a row appears to be a header row
 */
export function isHeaderRow(row: GVizRow, expectedHeaders: string[]): boolean {
  const rowValues = row.c.map(cell => getCellValue(cell).toLowerCase());
  const lowerExpected = expectedHeaders.map(h => h.toLowerCase());

  // Check if this row contains expected header values
  const matches = lowerExpected.filter(h =>
    rowValues.some(v => v.includes(h) || h.includes(v))
  );

  // If more than half the expected headers match, it's likely a header row
  return matches.length >= expectedHeaders.length / 2;
}

/**
 * Find the header row index in a table
 */
export function findHeaderRowIndex(
  table: GVizTable,
  expectedHeaders: string[]
): number {
  for (let i = 0; i < Math.min(10, table.rows.length); i++) {
    if (isHeaderRow(table.rows[i], expectedHeaders)) {
      return i;
    }
  }
  return -1;
}
