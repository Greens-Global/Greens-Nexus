// One open deal. Its tabs take the module's header (Summary, Income,
// Expenses, Market, Build, Capital, Returns, Logic, Scenarios, Package); the page is
// the deal's name, the scenario on screen, and two columns - what you change
// on the left, what it comes to on the right. Every change saves by itself.
import { useEffect, useMemo, useState } from 'react';
import {
  ClipboardList, Copy, FileText, GitBranch, Hammer, Inbox, Landmark, LineChart, MapPin, Receipt, Redo2, SlidersHorizontal, Trash2, TrendingUp, Undo2, Layers, Unlink, Warehouse,
} from 'lucide-react';
import { api } from '../api';
import ModuleTabs, { ModuleActions } from '../components/ModuleTabs';
import { useTrailCrumbs } from '../components/PageTrail';
import { LoadingState } from '../components/AsyncState';
import { dialog } from '../ui/dialog';
import { FS } from '../lib/typeScale';
import { DEAL_KINDS, DEAL_STATUSES } from './engine/defaults';
import useDeal from './useDeal';
import ResultsRail from './ResultsRail';
import LibraryMenu from './LibraryMenu';
import OurPlaceSheet from './OurPlaceSheet';
import SummaryTab from './tabs/SummaryTab';
import IncomeTab from './tabs/IncomeTab';
import ExpensesTab from './tabs/ExpensesTab';
import MarketTab from './tabs/MarketTab';
import BuildTab from './tabs/BuildTab';
import CapitalTab from './tabs/CapitalTab';
import ReturnsTab from './tabs/ReturnsTab';
import LogicTab from './tabs/LogicTab';
import ScenariosTab from './tabs/ScenariosTab';
import PackageTab from './tabs/PackageTab';
import ReceivedTab from './tabs/ReceivedTab';
import { MenuButton, Pick } from './ui';
import { KindMark } from './marks';
import { dateWords, isLate, nextDate } from './dealDates';
import { ERR, HINT, TONE, problemOf, verdictWords } from './lib';

const TABS = [
  { key: 'summary', label: 'Summary', Icon: ClipboardList },
  { key: 'received', label: 'Received', Icon: Inbox },
  { key: 'income', label: 'Income', Icon: TrendingUp },
  { key: 'expenses', label: 'Expenses', Icon: Receipt },
  { key: 'market', label: 'Market', Icon: MapPin },
  { key: 'build', label: 'Build', Icon: Hammer },
  { key: 'capital', label: 'Capital', Icon: Landmark },
  { key: 'returns', label: 'Returns', Icon: LineChart },
  { key: 'logic', label: 'Logic', Icon: SlidersHorizontal },
  { key: 'scenarios', label: 'Scenarios', Icon: GitBranch },
  { key: 'package', label: 'Package', Icon: FileText },
];
const WIDE = new Set(['received', 'market', 'returns', 'scenarios', 'package']);     // tabs that take the whole width (Market: a column a size tracked)
const VIEWS = { summary: SummaryTab, received: ReceivedTab, income: IncomeTab, expenses: ExpensesTab, market: MarketTab, build: BuildTab, capital: CapitalTab, returns: ReturnsTab, logic: LogicTab, scenarios: ScenariosTab, package: PackageTab };

function SaveWords({ save, canEdit, onRetry, onKeepMine, onTakeTheirs }) {
  const base = { fontSize: FS.label, color: 'var(--muted)', whiteSpace: 'nowrap' };
  if (!canEdit) return save.state === 'local' ? <span style={base}>Your changes here are not saved</span> : null;
  if (save.state === 'conflict') {
    return (
      <span style={{ ...base, color: TONE.bad, whiteSpace: 'normal' }} role="alert">
        {save.theirs?.updatedByName ? `${save.theirs.updatedByName} changed this scenario while you were working.` : 'This scenario was changed somewhere else.'}{' '}
        <button type="button" className="uw-link" onClick={onKeepMine}>Keep Mine</button>{' - '}
        <button type="button" className="uw-link" onClick={onTakeTheirs}>Use Theirs</button>
      </span>
    );
  }
  if (save.state === 'conflict-market') {
    return (
      <span style={{ ...base, color: TONE.bad, whiteSpace: 'normal' }} role="alert">
        The market study was changed somewhere else while you were working.{' '}
        <button type="button" className="uw-link" onClick={onKeepMine}>Keep Mine</button>{' - '}
        <button type="button" className="uw-link" onClick={onTakeTheirs}>Use Theirs</button>
      </span>
    );
  }
  if (save.state === 'error') return <span style={{ ...base, color: TONE.bad, whiteSpace: 'normal' }} role="alert">{save.message} <button type="button" className="uw-link" onClick={onRetry}>Try Again</button></span>;
  return <span style={base} aria-live="polite">{{ saved: 'Saved', saving: 'Saving...', unsaved: 'Not saved yet' }[save.state] || ''}</span>;
}

// The scenario and the market study save apart; the header says one thing for both.
// A problem with either leads, then whichever is still on its way.
const RANK = { conflict: 5, error: 4, saving: 3, unsaved: 2, local: 1, saved: 0 };
function bothSaves(d) {
  const m = d.marketSave;
  if ((RANK[m.state] || 0) <= (RANK[d.save.state] || 0)) return { save: d.save, onRetry: d.flush, onKeepMine: d.keepMine, onTakeTheirs: d.takeTheirs };
  const save = m.state === 'conflict' ? { ...m, theirs: null, state: 'conflict-market' } : m;
  return { save, onRetry: d.flushMarket, onKeepMine: d.keepMyMarket, onTakeTheirs: d.takeTheirMarket };
}

export default function DealWorkspace({ dealId, tab, me, toastOk, toastErr, onTab, onClose }) {
  const canEdit = !!me.canEdit;
  const d = useDeal(dealId, { canEdit });
  const { deal, model, result } = d;
  const active = TABS.some((t) => t.key === tab) ? tab : 'summary';
  // Readings waiting to be gone through: a plain number after Received, from the deal's own read and then the tab itself.
  const [received, setReceived] = useState(null);
  const [placing, setPlacing] = useState(false);
  const drafts = (received || deal?.received)?.drafts || 0;
  const tabs = useMemo(() => TABS.map((t) => (t.key === 'received' && drafts ? { ...t, count: drafts } : t)), [drafts]);
  useTrailCrumbs([{ label: 'Deals', onClick: onClose }]);

  // Ctrl+Z / Ctrl+Shift+Z outside a text box walk the model's own history.
  useEffect(() => {
    const onKey = (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'z') return;
      const el = document.activeElement;
      if (el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable)) return;
      e.preventDefault();
      if (e.shiftKey) d.redo(); else d.undo();
    };
    const onHide = () => { if (document.visibilityState === 'hidden') { d.flush(); d.flushMarket(); } };
    window.addEventListener('keydown', onKey);
    document.addEventListener('visibilitychange', onHide);
    return () => { window.removeEventListener('keydown', onKey); document.removeEventListener('visibilitychange', onHide); };
  }, [d.undo, d.redo, d.flush, d.flushMarket]);   // eslint-disable-line react-hooks/exhaustive-deps

  const open = d.scenarios.find((s) => s.isOpen);
  const newScenario = async () => {
    const name = await dialog.prompt('Name the new scenario. It starts as a copy of the one on screen.', {
      title: 'New Scenario', defaultValue: open ? `${open.name} - Copy` : 'Scenario', confirmText: 'Create', required: true });
    if (!name) return;
    try { await d.addScenario(name.trim()); toastOk?.(`${name.trim()} created`); } catch (e) { toastErr?.(problemOf(e)); }
  };
  const trash = async () => {
    try {
      await d.flush();
      await api.uwTrashDeal(dealId);
      onClose();
      dialog.undo(`${deal.name} moved to the Trash`, async () => { try { await api.uwRestoreDeal(dealId); toastOk?.(`${deal.name} is back`); } catch (e) { toastErr?.(problemOf(e)); } });
    } catch (e) { toastErr?.(problemOf(e)); }
  };
  // One of ours: which facility or property the deal is about. No number changes with it.
  const tied = !!(deal?.facilityId || deal?.propertyAssetId);
  const tie = async (patch, name) => {
    await d.patchDeal(patch);
    setPlacing(false);
    toastOk?.(`Tied to ${name}`);
  };
  const untie = async () => {
    const was = { facilityId: deal.facilityId || '', propertyAssetId: deal.propertyAssetId || '' };
    try {
      await d.patchDeal({ facilityId: '', propertyAssetId: '' });
      dialog.undo(`${deal.name} is no longer tied to a place of ours`, async () => { try { await d.patchDeal(was); } catch (e) { toastErr?.(problemOf(e)); d.reload(); } });
    } catch (e) { toastErr?.(problemOf(e)); d.reload(); }
  };
  const setStatus = async (status) => {
    try { await d.patchDeal({ status }); } catch (e) { toastErr?.(problemOf(e)); d.reload(); }
  };

  const ctx = useMemo(() => ({
    deal, model, result, update: d.update, replace: d.replace, canEdit, me, toastOk, toastErr, onTab,
    market: d.market, updateMarket: d.updateMarket,
    scenarios: d.scenarios, activity: d.activity, patchDeal: d.patchDeal, addScenario: d.addScenario, switchTo: d.switchTo,
    saveScenarioMeta: d.saveScenarioMeta, makeBase: d.makeBase, removeScenario: d.removeScenario, reload: d.reload, onReceived: setReceived,
    flush: d.flush,
  }), [deal, model, result, d.update, d.replace, canEdit, me, toastOk, toastErr, onTab, d.market, d.updateMarket, d.scenarios, d.activity, d.patchDeal, d.addScenario, d.switchTo, d.saveScenarioMeta, d.makeBase, d.removeScenario, d.reload, d.flush]);

  if (d.error) {
    return (
      <div>
        <ModuleTabs tabs={tabs} active={active} onChange={onTab} overflow />
        <div style={{ ...ERR, padding: '24px 4px' }}>{d.error} <button type="button" className="uw-link" onClick={onClose}>Back to Deals</button></div>
      </div>
    );
  }
  if (!deal || !model || !result) return <div><ModuleTabs tabs={tabs} active={active} onChange={onTab} overflow /><LoadingState label="Opening the deal" /></div>;

  const View = VIEWS[active];
  const kind = DEAL_KINDS.find((k) => k.key === deal.kind)?.label || '';
  const where = [deal.city, deal.state].filter(Boolean).join(', ');
  const trashed = !!deal.deletedAt;
  const stage = DEAL_STATUSES.find((x) => x.key === deal.status)?.label || '';
  const upNext = DEAL_STATUSES.find((x) => x.key === deal.status)?.open ? nextDate(deal.dates) : null;

  return (
    <div data-testid="uw-deal">
      <ModuleTabs tabs={tabs} active={active} onChange={onTab} overflow />
      <ModuleActions>
        <button type="button" className="uw-icon-btn" onClick={d.undo} disabled={!d.canUndo} aria-label="Undo" title="Undo (Ctrl+Z)" style={{ opacity: d.canUndo ? 1 : 0.35 }}><Undo2 size={16} aria-hidden="true" /></button>
        <button type="button" className="uw-icon-btn" onClick={d.redo} disabled={!d.canRedo} aria-label="Redo" title="Redo (Ctrl+Shift+Z)" style={{ opacity: d.canRedo ? 1 : 0.35 }}><Redo2 size={16} aria-hidden="true" /></button>
        <MenuButton label={open ? open.name : 'Scenario'} Icon={Layers} ariaLabel="Scenario" items={[
          ...d.scenarios.map((s) => ({
            key: s.id, label: `${s.name}${s.isOpen ? ' (open)' : ''}`,
            hint: [s.isBase ? 'Base case' : '', verdictWords(s.results?.verdict, s.results?.targetPrice)].filter(Boolean).join(' - '),
            onPick: () => d.switchTo(s.id),
          })),
          canEdit && { key: 'new', sep: true, label: 'New Scenario From This One...', Icon: Copy, onPick: newScenario },
          { key: 'all', sep: !canEdit, label: 'Compare and Manage Scenarios', Icon: GitBranch, onPick: () => onTab('scenarios') },
        ]} />
        <LibraryMenu kind="playbook" label="Playbook" model={model} dealKind={deal.kind} canEdit={canEdit} onApply={d.replace} toastOk={toastOk} />
        {canEdit && !trashed && <MenuButton iconOnly ariaLabel="More" items={[
          // A demo is made up, so it is never tied to one of our places (the server refuses it too).
          !deal.demo && { key: 'ours', label: tied ? 'Change Which Place This Is...' : 'This Is One of Ours...', hint: 'Tie the deal to its facility or property', Icon: Warehouse, onPick: () => setPlacing(true) },
          tied && { key: 'untie', label: 'Not One of Ours', hint: 'Take the tie off. No number changes', Icon: Unlink, onPick: untie },
          { key: 'trash', sep: !deal.demo, label: 'Move to Trash', hint: 'It can be restored from the Trash', Icon: Trash2, onPick: trash },
        ].filter(Boolean)} />}
      </ModuleActions>

      <div style={{ display: 'flex', alignItems: 'center', gap: 14, margin: '2px 0 14px' }}>
      <KindMark kind={deal.kind} size={46} />
      <div style={{ minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 16, flexWrap: 'wrap', margin: '0 0 2px' }}>
        <h1 style={{ fontSize: FS.page, fontWeight: 700, margin: 0, letterSpacing: '-0.02em', color: 'var(--ink)' }}>{deal.name}</h1>
        <SaveWords {...bothSaves(d)} canEdit={canEdit} />
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', ...HINT, fontSize: FS.body }}>
        {(kind || where) && <span>{[deal.demo ? `${kind} Demo` : kind, where].filter(Boolean).join(' - ')} -</span>}
        {canEdit && !trashed ? (
          <Pick value={deal.status} onChange={setStatus} options={DEAL_STATUSES} ariaLabel="Stage"
            style={{ width: `calc(${(stage || '').length}ch + 26px)`, fontWeight: 600, padding: '2px 6px', marginLeft: -6 }} />
        ) : <span>{stage}</span>}
        {d.scenarios.length > 1 && open && <span>- {open.name}{open.isBase && !/base/i.test(open.name) ? ', the base case' : ''}</span>}
        {upNext && <span style={isLate(upNext) ? { color: TONE.bad } : undefined} data-testid="uw-next-date">- {dateWords(upNext)}</span>}
        {trashed && <span style={{ color: TONE.bad }}>- In the Trash</span>}
      </div>
      </div>
      </div>
      {!canEdit && <div style={{ ...HINT, marginBottom: 10 }}>You have Viewer access: you can change any number here to see what it does, and nothing you change is saved.</div>}

      {WIDE.has(active) ? <View {...ctx} /> : (
        <div className="uw-work">
          <div style={{ minWidth: 0 }}><View {...ctx} /></div>
          <ResultsRail result={result} model={model} onGo={onTab} />
        </div>
      )}
      {placing && <OurPlaceSheet deal={deal} onTie={tie} onClose={() => setPlacing(false)} />}
    </div>
  );
}
