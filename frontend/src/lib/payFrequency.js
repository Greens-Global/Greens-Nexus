// How often a salary is paid, wherever HR types pay in hiring, a promotion or a
// pay change (Neil, 12/22/2026: Bi-Weekly, then Per Month - nothing else).
// Someone already paid another way keeps it: `current` stays in their list.
const LABELS = { biweekly: 'Bi-Weekly', monthly: 'Per Month', annual: 'Per Year', semimonthly: 'Twice A Month', weekly: 'Per Week' };
const OFFERED = ['biweekly', 'monthly'];

export const payFrequencyLabel = (v) => LABELS[v] || '';

export const payFrequencyOptions = (current) => (
  LABELS[current] && !OFFERED.includes(current) ? [...OFFERED, current] : OFFERED).map(v => [v, LABELS[v]]);
