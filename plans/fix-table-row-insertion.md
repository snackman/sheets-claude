# Fix: create_task should add rows inside Google Sheets Table

## Problem
When `create_task` adds a new task, it appears outside the Google Sheets Table (no dropdown styling in Priority/Stage columns). The row is added to the sheet but not to the Table structure.

## Root Cause
Google Sheets Tables have their own defined range with data validation rules (dropdowns). Using `insertDimension` with `inheritFromBefore: true` inherits cell formatting but NOT data validation or Table membership.

## Solution: Copy Data Validation After Row Insert

### Implementation Steps

1. **In `appendTaskRow()` method** (`src/clients/sheets.ts` ~line 697):
   - After inserting the new row with `insertDimension`
   - Get the data validation rules from the row above (last data row)
   - Copy those data validation rules to the newly inserted row

2. **API calls needed**:
   ```
   a) insertDimension (already implemented)
   b) spreadsheets.get with fields='sheets.data.rowData.values.dataValidation'
      - Get data validation from the source row
   c) spreadsheets.batchUpdate with 'setDataValidation' or 'repeatCell'
      - Apply data validation to the new row
   ```

3. **Key columns that need data validation copied**:
   - Priority column (columns.priority) - dropdown with "0. Top", "1. High", etc.
   - Stage column (columns.stage) - dropdown with "To Do", "Doing", "Done", etc.

### Code Changes

File: `src/clients/sheets.ts`

After the `insertDimension` batchUpdate call (~line 725), add:

```typescript
// Copy data validation from the row above to maintain Table structure
const sourceRow = insertAtRow; // 0-indexed row to copy from
const targetRow = insertAtRow + 1; // 0-indexed row we just inserted

// Get data validation from source row
const dvResponse = await client.spreadsheets.get({
  spreadsheetId,
  ranges: [`${sheetName}!${sourceRow + 1}:${sourceRow + 1}`],
  fields: 'sheets.data.rowData.values.dataValidation',
});

const sourceRowData = dvResponse.data.sheets?.[0]?.data?.[0]?.rowData?.[0]?.values || [];

// Build requests to copy data validation to new row
const dvRequests = sourceRowData
  .map((cell, colIndex) => {
    if (cell?.dataValidation) {
      return {
        setDataValidation: {
          range: {
            sheetId: sheetId,
            startRowIndex: targetRow,
            endRowIndex: targetRow + 1,
            startColumnIndex: colIndex,
            endColumnIndex: colIndex + 1,
          },
          rule: cell.dataValidation,
        },
      };
    }
    return null;
  })
  .filter(Boolean);

if (dvRequests.length > 0) {
  await client.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: { requests: dvRequests },
  });
}
```

### Testing

1. Run: `npm run build`
2. Run: `node test-insert.mjs` (creates test task)
3. Open sheet in browser, navigate to the new row
4. Verify Priority and Stage columns have dropdown arrows
5. Delete test task after verification

### Files to Modify
- `src/clients/sheets.ts` - `appendTaskRow()` method

### Verification Criteria
- [x] New task row has dropdown in Priority column
- [x] New task row has dropdown in Stage column
- [x] Dropdown values match existing table rows
- [x] Row is visually part of the Table (same styling)

## Solution Implemented (2026-02-01)

**Changed approach:** Instead of copying data validation after inserting at the bottom (which didn't work because the row was outside table boundaries), we now insert new rows right after the header row (inside the table).

**Code change in `appendTaskRow()` (~line 764):**
```typescript
// Insert the new row right after the header row (inside the table boundaries)
// This ensures the row is part of the Google Sheets Table and inherits dropdowns
// New tasks will appear at the top of the task list
const insertAtRow = tasksHeaderIndex; // 0-indexed header position
```

**Result:** New tasks are inserted at the TOP of the task list with proper dropdown styling.
