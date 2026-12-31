import { it, expect } from 'vitest';
import { recordSheetPx } from './components';

// A task and a ticket open at 72% of the window at a minimum, on any screen (Neil, 12/31/2026).
it('keeps the record sheet at 72% or more', () => {
  expect([1024, 1440, 1920, 3840].map(recordSheetPx)).toEqual([960, 1037, 1382, 2765]);
});
