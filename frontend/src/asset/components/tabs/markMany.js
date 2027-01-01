// Mark Paid / Mark Renewed on a row that holds many dates: asked first, in words that say how
// many and where (12/27/2026: one click used to roll 45 properties' tax dates). The Dates tab and
// the Overview ask the same question.
import { dialog } from '../../../ui/dialog.jsx';
import { plural } from '../../lib/datesModel.js';

/** "Mark Paid" on many is "Mark All Paid". */
export const markAllLabel = (action) => action.replace('Mark ', 'Mark All ');

/** `row` = { items, action, where }. Resolves true when the person says yes. */
export function askMarkMany({ items, action, where }) {
  const verb = action === 'Mark Paid' ? 'paid' : 'renewed';
  const oldest = items.reduce((m, x) => Math.min(m, x.days), 0);
  return dialog.confirm(
    `This marks ${plural(items.length, 'date')} at ${where} as ${verb} and moves each one to next year.${oldest < -365 ? ' Some are more than a year old - open the row to look at them first.' : ''} Each one can be undone in Activity.`,
    { title: `${markAllLabel(action)}?`, confirmText: markAllLabel(action) });
}
