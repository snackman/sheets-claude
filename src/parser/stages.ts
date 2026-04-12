/**
 * Stage normalization utilities for sheets-claude.
 *
 * Maps user-provided stage strings (case-insensitive) to the canonical
 * stage values that match the Google Sheets dropdown options.
 */

export const CANONICAL_STAGES = ['To Do', 'Doing', 'Stuck', 'Test', 'Done', 'Skip'] as const;

export type CanonicalStage = (typeof CANONICAL_STAGES)[number];

export const STAGE_MAPPINGS: Record<string, string> = {
  // To Do variations
  'to do': 'To Do',
  'todo': 'To Do',
  'to-do': 'To Do',
  'pending': 'To Do',
  // Doing variations
  'doing': 'Doing',
  'in progress': 'Doing',
  'in-progress': 'Doing',
  'wip': 'Doing',
  'working': 'Doing',
  // Stuck variations
  'stuck': 'Stuck',
  'blocked': 'Stuck',
  'waiting': 'Stuck',
  'on hold': 'Stuck',
  // Test variations
  'test': 'Test',
  'testing': 'Test',
  'review': 'Test',
  'qa': 'Test',
  // Done variations
  'done': 'Done',
  'complete': 'Done',
  'completed': 'Done',
  'finished': 'Done',
  // Skip variations
  'skip': 'Skip',
  'skipped': 'Skip',
  'wont do': 'Skip',
  "won't do": 'Skip',
  'cancelled': 'Skip',
  'canceled': 'Skip',
};

/**
 * Normalize stage value to match Google Sheets dropdown options.
 * Returns the canonical form if a mapping exists, otherwise returns the input unchanged.
 */
export function normalizeStage(stage: string): string {
  const lower = stage.toLowerCase().trim();
  return STAGE_MAPPINGS[lower] || stage;
}
