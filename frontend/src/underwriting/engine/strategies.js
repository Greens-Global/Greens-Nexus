// Strategies: one click that makes a scenario from the one on screen - the
// same deal with the phases built another way, with no debt, or with the
// numbers leaned on. Each is a plain change to the model, so the scenario it
// makes can be opened and changed like any other.
import { normalizeModel } from './defaults.js';
import { driverDef } from './analyze.js';

const clone = (m) => JSON.parse(JSON.stringify(m));
const firstStart = (m) => {
  const p = m.phases[0];
  if (!p) return 0;
  return p.start.type === 'month' ? p.start.month : p.start.notBeforeMonth;
};
/** The unit-mix component most of a phase's units sit in (what a trigger watches). */
function componentOf(m, phaseId) {
  let best = null; let most = -1;
  for (const c of m.components) {
    const n = c.units.reduce((s, u) => s + (u.phaseId === phaseId ? u.count : 0), 0);
    if (n > most) { most = n; best = c; }
  }
  return best && most > 0 ? best.id : (m.components.find((c) => c.mode === 'units')?.id || '');
}
const move = (m, key, d) => driverDef(key)?.apply(m, d);

export const STRATEGIES = [
  {
    key: 'all_at_once', label: 'Build Everything at Once', name: 'All Phases at Once', group: 'phasing',
    hint: 'Every phase starts with the first one.',
    applies: (m) => m.phases.length > 1,
    apply: (m) => { const at = firstStart(m); m.phases.forEach((p) => { p.start = { ...p.start, type: 'month', month: at }; }); },
  },
  {
    key: 'back_to_back', label: 'Phases Back to Back', name: 'Phases Back to Back', group: 'phasing',
    hint: 'Each phase starts the month the one before it finishes.',
    applies: (m) => m.phases.length > 1,
    apply: (m) => {
      let at = firstStart(m);
      m.phases.forEach((p) => { p.start = { ...p.start, type: 'month', month: at }; at += p.durationMonths; });
    },
  },
  {
    key: 'on_demand', label: 'Build as It Fills', name: 'Build as It Fills', group: 'phasing',
    hint: 'Each later phase starts three months after what is open reaches 85% occupied.',
    applies: (m) => m.phases.length > 1 && m.components.some((c) => c.mode === 'units'),
    apply: (m) => {
      m.phases.forEach((p, i) => {
        if (i === 0) return;
        p.start = { ...p.start, type: 'trigger', componentId: componentOf(m, m.phases[i - 1].id), thresholdPct: 85, lagMonths: 3, notBeforeMonth: 0 };
      });
    },
  },
  {
    key: 'delay_12', label: 'Start a Year Later', name: 'Construction a Year Later', group: 'phasing',
    hint: 'Every phase, and any refinance, moves out 12 months.',
    applies: (m) => m.phases.length > 0,
    apply: (m) => {
      const last = m.general.holdYears * 12 - 1;
      m.phases.forEach((p) => { if (p.start.type === 'month') p.start.month += 12; else p.start.notBeforeMonth += 12; });
      m.loans.forEach((l) => { if (l.funding === 'refi') l.startMonth = Math.min(last, l.startMonth + 12); });
    },
  },
  {
    key: 'no_build', label: 'Do Not Build', name: 'As It Stands, No Construction', group: 'phasing',
    hint: 'Leaves out every phase, what it would add and the loan that pays for it.',
    applies: (m) => m.phases.length > 0 && m.components.some((c) => c.units.some((u) => !u.phaseId) || c.leases.some((l) => !l.phaseId)),
    apply: (m) => {
      m.phases = [];
      m.components.forEach((c) => { c.units = c.units.filter((u) => !u.phaseId); c.leases = c.leases.filter((l) => !l.phaseId); });
      m.expenses = m.expenses.filter((e) => !e.phaseId);
      m.loans = m.loans.filter((l) => l.funding !== 'draws');
    },
  },
  {
    key: 'no_debt', label: 'No Debt', name: 'All Equity', group: 'capital',
    hint: 'Pays for everything with equity, to see the deal without the loan.',
    applies: (m) => m.loans.length > 0,
    apply: (m) => { m.loans = []; },
  },
  {
    key: 'downside', label: 'Downside Case', name: 'Downside', group: 'stress',
    hint: 'Rents 10% lower, lease-up half again as long, construction 10% over, the exit cap half a point higher.',
    applies: () => true,
    apply: (m) => { move(m, 'rent', -10); move(m, 'lease_up', 50); move(m, 'build_cost', 10); move(m, 'exit_cap', 0.5); },
  },
  {
    key: 'upside', label: 'Upside Case', name: 'Upside', group: 'stress',
    hint: 'Rents 5% higher, lease-up a quarter faster, the exit cap a quarter point lower.',
    applies: () => true,
    apply: (m) => { move(m, 'rent', 5); move(m, 'lease_up', -25); move(m, 'exit_cap', -0.25); },
  },
];

export const strategiesFor = (model) => STRATEGIES.filter((s) => s.applies(model));

/** The model a strategy makes from `model`, and the name its scenario starts with. */
export function applyStrategy(key, model) {
  const s = STRATEGIES.find((x) => x.key === key);
  if (!s) return null;
  const m = clone(model);
  s.apply(m);
  return { name: s.name, model: normalizeModel(m) };
}
