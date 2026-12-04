// The words on a property's job rows (Neil, 12/04/2026, PropertyJobs.jsx):
// kept out of the component file so it stays fast-refresh clean.

const DOLLARS = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const dollars = (v) => DOLLARS.format(Math.round(Number(v) || 0));

/** "42% complete" for an open job with a figure; '' otherwise. */
export function percentText(j) {
  const v = Math.round(Number(j?.percentComplete) || 0);
  return v > 0 ? `${Math.min(100, v)}% complete` : '';
}

/** "$120,400 of $300,000 spent" from the money flag; over budget says so. */
export function spendText(flag) {
  if (!flag || !(Number(flag.budget) > 0)) return '';
  return `${dollars(flag.actual)} of ${dollars(flag.budget)} spent${flag.overBudget ? ' - over budget' : ''}`;
}
