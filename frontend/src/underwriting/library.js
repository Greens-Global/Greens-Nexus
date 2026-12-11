// The Library: pieces of a model worth keeping - a whole playbook, a unit
// mix, an expense load, a build budget, a capital stack, the rules a deal is
// judged by. This file says what each kind TAKES from a model and how it is
// put back into another; the server only stores the result
// (backend/routers/underwriting.py, uw_library).
import { normalizeModel, uid, componentType } from './engine/defaults';
import { clone, plural } from './lib';
import { describeCompSet } from './engine/market';

export const LIBRARY_KINDS = [
  { key: 'playbook', label: 'Playbooks', one: 'Playbook', hint: 'A whole model to start a deal from - every assumption, rule and formula.' },
  { key: 'unit_mix', label: 'Unit Mixes', one: 'Unit Mix', hint: 'One kind of income: its units or leases and how it fills.' },
  { key: 'income', label: 'Other Income Sets', one: 'Other Income Set', hint: 'Fees, protection plans, merchandise and the like.' },
  { key: 'expenses', label: 'Expense Sets', one: 'Expense Set', hint: 'The expense lines and the property tax rule.' },
  { key: 'build', label: 'Build Budgets', one: 'Build Budget', hint: 'One phase: its budget, how long it takes and how the money goes out.' },
  { key: 'capital', label: 'Capital Stacks', one: 'Capital Stack', hint: 'The loans, the exit and the split with investors.' },
  { key: 'rules', label: 'Rule Sets', one: 'Rule Set', hint: 'The buy box: what a deal has to clear.' },
  { key: 'logic', label: 'Variables and Metrics', one: 'Logic Set', hint: 'Your own variables and the metrics built from them.' },
  // A market's piece, not a model's: saved from and brought in on a deal's Market tab (engine/market.js toCompSet / mergeCompetitors).
  { key: 'comp_set', market: true, label: 'Competitor Sets', one: 'Competitor Set', hint: 'The competitors of a market and their rate surveys, to bring into the next deal there.' },
];
export const libraryKind = (key) => LIBRARY_KINDS.find((k) => k.key === key) || LIBRARY_KINDS[0];

const fresh = (rows, p) => rows.map((r) => ({ ...r, id: uid(p) }));
const loose = (rows) => rows.map((r) => ({ ...r, phaseId: '' }));

/** What a kind keeps of a model. `pick` names the component or phase for the kinds that keep one. */
export function extract(kind, model, pick = {}) {
  const m = clone(model);
  switch (kind) {
    case 'playbook': return { model: { ...m, thesis: '', checklist: m.checklist.map((q) => ({ ...q, done: false })) } };
    case 'unit_mix': {
      const c = m.components.find((x) => x.id === pick.componentId) || m.components[0];
      return c ? { component: { ...c, units: loose(c.units), leases: loose(c.leases) } } : null;
    }
    case 'income': return { otherIncome: m.otherIncome.map((l) => ({ ...l, componentId: '' })) };
    case 'expenses': return { expenses: loose(m.expenses), tax: m.tax };
    case 'build': {
      const p = m.phases.find((x) => x.id === pick.phaseId) || m.phases[0];
      return p ? { phase: { ...p, start: { ...p.start, type: 'month', componentId: '' } } } : null;
    }
    case 'capital': return { loans: m.loans.map((l) => ({ ...l, phaseIds: [] })), exit: m.exit, equity: m.equity };
    case 'rules': return { criteria: m.criteria.filter((c) => !String(c.metric).startsWith('m:')) };
    case 'logic': return { variables: m.variables, metrics: m.metrics };
    default: return null;
  }
}

/**
 * Put a library item into a model. `mode`: replace what is there, or add to
 * it. Returns the new model (normalized). A playbook keeps what belongs to
 * THIS deal - its price, where and when it is, what the seller presented, the
 * thesis and the open questions.
 */
export function applyItem(kind, model, data, mode = 'replace') {
  const m = clone(model);
  const d = clone(data || {});
  const add = mode === 'add';
  switch (kind) {
    case 'playbook': {
      const p = normalizeModel(d.model || {});
      return normalizeModel({
        ...p,
        general: { ...p.general, state: m.general.state || p.general.state, startDate: m.general.startDate },
        purchase: { ...p.purchase, price: m.purchase.price || p.purchase.price },
        inPlace: m.inPlace, thesis: m.thesis, checklist: m.checklist.length ? m.checklist : p.checklist,
      });
    }
    case 'unit_mix': {
      if (!d.component) return m;
      const c = { ...d.component, id: uid('k'), units: fresh(d.component.units || [], 'u'), leases: fresh(d.component.leases || [], 'l') };
      m.components = add ? [...m.components, c] : [c];
      if (!add) {                                   // lines and triggers that pointed at a component now gone
        m.otherIncome.forEach((l) => { l.componentId = ''; });
        m.phases.forEach((p) => { p.start.componentId = ''; });
      }
      break;
    }
    case 'income': m.otherIncome = [...(add ? m.otherIncome : []), ...fresh(d.otherIncome || [], 'i')]; break;
    case 'expenses':
      m.expenses = [...(add ? m.expenses : []), ...fresh(d.expenses || [], 'e')];
      if (!add && d.tax) m.tax = { ...d.tax, currentTax: m.tax.currentTax };
      break;
    case 'build': {
      if (!d.phase) return m;
      const p = { ...d.phase, id: uid('p'), budget: fresh(d.phase.budget || [], 'b') };
      if (add) m.phases = [...m.phases, p];
      else if (m.phases.length) { const keep = m.phases[0]; m.phases = [{ ...p, id: keep.id, name: keep.name, start: keep.start }, ...m.phases.slice(1)]; } else m.phases = [p];
      break;
    }
    case 'capital':
      m.loans = [...(add ? m.loans : []), ...fresh(d.loans || [], 'n')];
      if (!add) { if (d.exit) m.exit = d.exit; if (d.equity) m.equity = { ...d.equity, tiers: fresh(d.equity.tiers || [], 't') }; }
      break;
    case 'rules': m.criteria = [...(add ? m.criteria : m.criteria.filter((c) => String(c.metric).startsWith('m:'))), ...fresh(d.criteria || [], 'c')]; break;
    case 'logic': {
      const names = new Set(add ? m.variables.map((v) => v.name) : []);
      m.variables = [...(add ? m.variables : []), ...fresh((d.variables || []).filter((v) => !names.has(v.name)), 'v')];
      m.metrics = [...(add ? m.metrics : []), ...fresh(d.metrics || [], 'm')];
      break;
    }
    default: return m;
  }
  return normalizeModel(m);
}

/** A few words for what an item holds, for its row in the Library. */
export function describe(kind, data) {
  const d = data || {};
  try {
    switch (kind) {
      case 'playbook': {
        const m = d.model || {};
        const parts = [(m.components || []).map((c) => componentType(c.type).label).filter((v, i, a) => a.indexOf(v) === i).join(', ')];
        if ((m.phases || []).length) parts.push(plural(m.phases.length, 'phase'));
        if ((m.loans || []).length) parts.push(plural(m.loans.length, 'loan'));
        parts.push(plural((m.criteria || []).length, 'rule'));
        return parts.filter(Boolean).join(' - ');
      }
      case 'comp_set': return describeCompSet(d);
      case 'unit_mix': {
        const c = d.component || {};
        const units = (c.units || []).reduce((s, u) => s + (Number(u.count) || 0), 0);
        return `${componentType(c.type).label} - ${c.mode === 'leases' ? plural((c.leases || []).length, 'lease') : `${plural((c.units || []).length, 'unit type')}, ${plural(units, 'unit')}`}`;
      }
      case 'income': return plural((d.otherIncome || []).length, 'line');
      case 'expenses': return `${plural((d.expenses || []).length, 'line')}${d.tax ? ` - tax at ${d.tax.ratePct}%` : ''}`;
      case 'build': return `${plural((d.phase?.budget || []).length, 'budget line')} - ${plural(d.phase?.durationMonths || 0, 'month')}`;
      case 'capital': return `${plural((d.loans || []).length, 'loan')} - exit at a ${d.exit?.capRatePct ?? '-'}% cap - investors put in ${d.equity?.lpPct ?? '-'}%`;
      case 'rules': return plural((d.criteria || []).length, 'rule');
      case 'logic': return `${plural((d.variables || []).length, 'variable')} - ${plural((d.metrics || []).length, 'metric')}`;
      default: return '';
    }
  } catch { return ''; }
}

/** Which kinds can be added to what is there (the rest only replace). */
export const canAdd = (kind) => ['unit_mix', 'income', 'expenses', 'build', 'capital', 'rules', 'logic'].includes(kind);

/** The playbook a new deal of `kind` starts from: the person's own default, else the shared one. */
export function defaultPlaybook(items, dealKind) {
  const books = (items || []).filter((i) => i.kind === 'playbook' && i.isDefault && (!i.defaultFor || i.defaultFor === dealKind));
  return books.find((i) => i.mine && !i.shared && i.defaultFor === dealKind) || books.find((i) => i.shared && i.defaultFor === dealKind)
    || books.find((i) => i.mine && !i.shared) || books.find((i) => i.shared) || null;
}
