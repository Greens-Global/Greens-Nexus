// A job's money on the screen (Neil, 11/03/2026, plan phase 4). The figures
// and who may see them are the server's (backend/construction_money.py,
// routers/construction_money.py); this file only says them and builds the
// words - every POSTED figure opens its ledger lines through the
// Accounting side panel (LinesPanel, lineQuery from reportModel.js, with the
// job's Project-Job as `project`), and on to the source entry (EntryDetail).
// Worked-out figures (forecast, variance, percent) never drill. The
// drill-downs are moneyDrill.js, loaded only with the Money tab.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useRole } from '../../contexts/RoleContext';
import { useDraft } from '../../lib/useDraft';
import { api } from '../../api';
import { formatAmount } from '../../components/accounting/Amount';
import { useLoad } from './job';

/** "$51,300.00" / "($1,200.00)" - the accounting figure with its dollar sign. */
export function usd(value) {
  const v = Math.round((Number(value) || 0) * 100) / 100;
  return v < 0 ? `($${formatAmount(-v)})` : `$${formatAmount(v)}`;
}

/**
 * The job's Money read. Who may see a job's cost is the server's rule alone
 * (Neil, 12/29/2026: a job's managers keep the budget, commitments and labor
 * codes without the Accounting grant) - the job payload carries
 * `contractValue` only for them, so only their screens ask; a crew member's
 * never does. { data, error, reload }; data.allowed false = no tab, no line,
 * no figure. Figures read from the books come only when `data.books.allowed`.
 * The first read may come from the 60-second cache the dashboard shares; every
 * reload reads fresh, so Retry after "the books could not be read" asks again.
 */
export function useJobMoney(project) {
  const { can } = useRole() || {};
  const asks = project?.contractValue !== undefined || !!can?.('manager');
  const id = project?.id || '';
  const again = useRef(false);
  const out = useLoad(() => {
    if (!asks || !id) return { allowed: false };
    const fresh = again.current && api.getJobMoneyFresh;
    again.current = true;
    return fresh ? api.getJobMoneyFresh(id) : api.getJobMoney(id);
  }, `${id}:${asks}`);
  return out;
}

/** May this reader see what is read from the books (actual, billed)? Older answers carry no `books`. */
export const booksAllowed = (m) => m?.books?.allowed !== false;
export const NO_BOOKS = 'Actual cost needs Accounting access.';
/** Why the books' figures are not shown, in the server's words (no Accounting access, or an entity outside it). */
export const booksReason = (m) => m?.books?.reason || NO_BOOKS;
/** Who keeps the budget lines, the commitments and the labor codes: `canEdit` (12/29/2026). `canMap` is
 *  only "may map the job to the books" now; an answer from before the split carries it alone. */
export const canKeep = (m) => !!(m?.canEdit ?? m?.canMap);

/**
 * The progress track of Actual against Budget: red once the job is Over
 * Budget, else still moving. Over Budget and how far over are the server's
 * (`overBudget`, `overBy`: actual + requested, not yet billed + commitments
 * not billed yet, past the budget), so the Overview, the tab and the
 * dashboard card always agree. An older answer without `overBy` is worked
 * out the same way here, never below zero.
 */
export function spendTrack(m) {
  const budget = Number(m?.budget?.amount) || 0;
  const actual = Number(m?.actual?.amount) || 0;
  if (!budget || !m?.actual) return null;
  const over = !!m.overBudget;
  const committed = Number(m?.committed?.amount) || 0;
  const open = Number(m?.commitments?.open) || 0;
  const by = m.overBy != null ? Number(m.overBy) || 0 : Math.max(0, Math.round((actual + committed + open - budget) * 100) / 100);
  return { value: Math.min(actual / budget, 1), state: over ? 'overdue' : 'live', over, actual, budget, committed, by };
}

/**
 * What is left to set up before Money says anything (12/29/2026): each step
 * in plain words with the place that does it - `do`: 'edit' (Edit Job),
 * 'budget' (Add Several), 'commitment' (Add Commitment). Only steps this
 * reader can take; nothing once the job is set up. The server's own list
 * (`setup: [{key, text}]`) is used when it sends one - its words, the place
 * by its key.
 */
const STEP_DO = { contract: 'edit', books: 'edit', client: 'edit', budget: 'budget', commitments: 'commitment' };
export function leftToSetUp(m, project) {
  if (!m?.allowed) return [];
  if (Array.isArray(m.setup)) return m.setup.map((x) => ({ key: x.key, text: x.text, do: STEP_DO[x.key] || '' }));
  const out = [];
  const keeps = canKeep(m);
  const lines = (m.budgetLines?.rows || []).length;
  if (!Number(m.budget?.contractValue ?? project?.contractValue) && !lines) out.push({ key: 'contract', text: 'Set the contract value', do: 'edit' });
  if (m.canMap && booksAllowed(m) && !m.mapped) out.push({ key: 'books', text: 'Map the job to its Project-Job in the books', do: 'edit' });
  if (keeps && !lines) out.push({ key: 'budget', text: 'Add the budget lines', do: 'budget' });
  if (keeps && !(m.commitments?.rows || []).length) out.push({ key: 'commitments', text: 'Add the signed subcontracts and purchase orders', do: 'commitment' });
  if (m.canMap && !project?.clientId) out.push({ key: 'client', text: 'Pick the client', do: 'edit' });
  return out;
}

// Lien waivers (Round Two item 8) - the four kinds every state's forms come in.
export const WAIVER_KIND = {
  conditional_progress: 'Conditional Progress',
  unconditional_progress: 'Unconditional Progress',
  conditional_final: 'Conditional Final',
  unconditional_final: 'Unconditional Final',
};

export const REQUEST_STAGE = {
  requested: 'Requested, Not Yet Billed',
  posting: 'Approved, Posting Soon',
  received: 'Received',
  paid: 'Paid',
};

/**
 * The Edit Job sheet's Books rows (managers with Accounting access): the
 * job's Project-Job code and entity as a draft beside the saved mapping, saved
 * with the sheet's one Save (PUT .../books). `show` false = no rows at all.
 * `edit`: the reader keeps the job's budget, commitments and labor codes
 * (`canEdit`, with or without the books) - the labor codes' rows follow it.
 */
export function useBooksDraft(project, money) {
  const m = money?.data;
  const show = !!(m?.allowed && m?.canMap);
  const saved = useMemo(() => ({ intacctProjectId: m?.link?.project || '', intacctEntity: m?.link?.entity || '' }), [m]);
  const { draft, patch, dirty, reset } = useDraft(saved);
  const save = () => api.mapJobBooks(project.id, { intacctProjectId: draft.intacctProjectId.trim(), intacctEntity: draft.intacctEntity });
  const half = !!draft.intacctProjectId.trim() !== !!draft.intacctEntity;
  const invalid = show && dirty && half ? 'Pick both the Project-Job and the entity it books to.' : '';
  return { show, edit: !!(m?.allowed && canKeep(m)), draft, patch, dirty: show && dirty, reset, save, invalid };
}

/** The picker's lists: the entities the caller reads and that entity's Project-Job codes. */
export function useBookChoices(entity, on) {
  const [state, setState] = useState({ key: null, data: null, error: '' });
  const key = on ? entity || '-' : null;
  useEffect(() => {
    if (!on) return undefined;
    let live = true;
    api.getBookProjects(entity)
      .then((data) => { if (live) setState({ key: entity || '-', data, error: '' }); })
      .catch((e) => { if (live) setState({ key: entity || '-', data: null, error: e?.message || 'Could not read the books.' }); });
    return () => { live = false; };
  }, [entity, on]);
  return state.key === key ? state : { key, data: null, error: '' };
}
