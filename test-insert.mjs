// Test script to verify row insertion within Google Sheets Table
import { SheetsClient } from './dist/clients/sheets.js';

const SHEET_URL = 'https://docs.google.com/spreadsheets/d/1bRTR85CDHbTAsTG6sVi1jv6H-WjLyf-yvOerLCqeY2Q/edit?gid=0#gid=0';

async function test() {
  console.log('Testing appendTaskRow with insertDimension...');
  
  const client = new SheetsClient(SHEET_URL);
  
  // Create a test task
  const testTaskId = client.createTaskId();
  console.log('Generated TaskID:', testTaskId);
  
  const result = await client.appendTaskRow({
    taskId: testTaskId,
    task: 'TEST TASK - Delete me (testing table insertion)',
    stage: 'To Do',
    priority: '3. Low',
    notes: 'This is a test task to verify insertDimension works',
  });
  
  console.log('Task created at row:', result.rowNumber);
  console.log('TaskID:', result.taskId);
  console.log('\nNow check the sheet to verify the task is INSIDE the table (has dropdown styling)');
}

test().catch(console.error);
