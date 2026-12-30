// A budget line on the Money tab (Neil, 11/28/2026): its cost code, its name
// and its amount. A new amount asks why, kept with before and after on the
// job's activity. Void takes the line out of the budget - held to confirm,
// because a void line cannot be brought back. Add Several takes a budget
// pasted from a spreadsheet and saves all of it or none.
import { useMemo, useState } from 'react';
import { api } from '../../api';
import { Modal } from '../../tasks/components';
import { SettingRow, SettingCard } from '../../components/settings/SettingsUI';
import SaveRow from '../../components/SaveRow';
import { ErrorBanner } from '../../components/AsyncState';
import HoldButton, { HOLD_RECORD_MS } from '../../ui/HoldButton';
import { useDraft } from '../../lib/useDraft';
import { usd } from '../lib/money';
import { parseBudgetPaste } from '../lib/budget';
import { CostCodeRow } from './CommitmentSheet';
import { RecordHistory } from './HistoryTab';

const quiet = { fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5 };
const blank = { costCode: '', label: '', amount: '', notes: '', reason: '' };
const savedOf = (b) => (b ? { costCode: b.code || '', label: b.label || '', amount: String(b.amount), notes: b.notes || '', reason: '' } : blank);

function Several({ project, onClose, onSaved }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const parsed = useMemo(() => parseBudgetPaste(text), [text]);
  const ready = parsed.rows.length > 0 && parsed.errors.length === 0;
  const save = async () => {
    if (busy || !ready) return;
    setBusy(true); setError('');
    try {
      await api.addBudgetLines(project.id, parsed.rows);
      setBusy(false);
      onSaved();
      onClose();
    } catch (e) {
      setBusy(false);
      setError(e?.message || 'Could not add those lines.');
    }
  };
  return (
    <Modal title="Add Several Budget Lines" onClose={onClose} width={720} isDirty={!!text.trim()} onSave={save}>
      {error && <ErrorBanner message={error} onRetry={() => setError('')} />}
      <div style={{ ...quiet, flexShrink: 0 }}>
        Paste the budget from a spreadsheet, or type it, one line per row: the cost code, the name and the amount - or just the name and the amount - with a tab or a comma between them. All of it is added, or none.
      </div>
      <div className="nx-fill" style={{ display: 'flex', minHeight: 180 }}>
        <textarea aria-label="Pasted budget lines" className="form-input" value={text} onChange={(e) => setText(e.target.value)}
          placeholder={'02-100\tSitework\t420,000\n03-300\tConcrete\t615,000\nContingency\t150,000'}
          style={{ width: '100%', flex: 1, resize: 'none', fontVariantNumeric: 'tabular-nums' }} />
      </div>
      {parsed.errors.length > 0 && (
        <div role="alert" style={{ fontSize: 13, color: 'hsl(var(--color-red))', flexShrink: 0 }}>
          {parsed.errors.slice(0, 6).map((e) => <div key={e}>{e}</div>)}
          {parsed.errors.length > 6 && <div>{`And ${parsed.errors.length - 6} more.`}</div>}
        </div>
      )}
      {/* Its own line: the Save row says "Unsaved changes" while something is typed. */}
      {parsed.rows.length > 0 && (
        <div role="status" style={{ ...quiet, flexShrink: 0 }}>{`${parsed.rows.length === 1 ? '1 line' : `${parsed.rows.length} lines`}, ${usd(parsed.total)} in all.`}</div>
      )}
      <SaveRow dirty={!!text.trim()} busy={busy} onSave={save} onDiscard={() => setText('')} saveDisabled={!ready}
        label={parsed.rows.length > 1 ? `Add ${parsed.rows.length} Lines` : 'Add Line'} note="Nothing to add yet." />
    </Modal>
  );
}

export default function BudgetLineSheet({ project, line: b = null, several = false, onClose, onSaved }) {
  const saved = savedOf(b);
  const { draft, patch, dirty, reset } = useDraft(saved);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (several && !b) return <Several project={project} onClose={onClose} onSaved={onSaved} />;

  const amountMoved = !!b && draft.amount !== '' && Number(draft.amount) !== Number(saved.amount);
  const missing = !draft.label.trim() && !draft.costCode.trim() ? 'Give the line a name or a cost code.'
    : draft.amount === '' || !(Number(draft.amount) >= 0) ? 'Enter the budget.'
      : amountMoved && draft.reason.trim().length < 3 ? 'Say why the budget changed.' : '';

  const save = async () => {
    if (busy || missing) return;
    setBusy(true); setError('');
    const body = { cost_code: draft.costCode.trim(), label: draft.label.trim(), amount: Number(draft.amount), notes: draft.notes };
    try {
      if (b) await api.updateBudgetLine(b.id, { ...body, reason: draft.reason.trim() });
      else await api.addBudgetLine(project.id, body);
      setBusy(false);
      onSaved();
      onClose();
    } catch (e) {
      setBusy(false);
      setError(e?.message || 'Could not save that.');
    }
  };
  const voidLine = () => api.updateBudgetLine(b.id, { status: 'void' }).then(() => { onSaved(); onClose(); });

  return (
    <Modal title={b ? b.label : 'Add a Budget Line'} onClose={onClose} width={640} isDirty={dirty} onSave={save}>
      {error && <ErrorBanner message={error} onRetry={() => setError('')} />}
      <div style={{ flexShrink: 0, display: 'flex', flexDirection: 'column' }}>
        <SettingCard>
          <CostCodeRow projectId={project.id} value={draft.costCode} onChange={(v) => patch({ costCode: v })}
            desc="The Intacct item its costs post to, so Actual sits beside the line. Left empty (Contingency), the line has a budget and no actual." />
          <SettingRow title="Name" htmlFor="bl-label">
            <input id="bl-label" aria-label="Name" className="form-input" style={{ width: '100%' }} value={draft.label} maxLength={120}
              onChange={(e) => patch({ label: e.target.value })} placeholder="e.g. Sitework" />
          </SettingRow>
          <SettingRow title="Budget" htmlFor="bl-amount" desc={b && b.originalAmount !== b.amount ? `Originally ${usd(b.originalAmount)}.` : 'What this line is budgeted at.'}
            control={(
              <span className="nx-set-number">
                <span className="nx-set-number-unit">$</span>
                <input id="bl-amount" aria-label="Budget" className="form-input" type="number" min={0} step="0.01" style={{ width: 160 }}
                  value={draft.amount} onChange={(e) => patch({ amount: e.target.value })} />
              </span>
            )} />
          {amountMoved && (
            <SettingRow title="Why Did It Change?" htmlFor="bl-reason" desc="Kept on the job's record with the budget before and after.">
              <input id="bl-reason" aria-label="Why Did It Change?" className="form-input" style={{ width: '100%' }} value={draft.reason} maxLength={300}
                onChange={(e) => patch({ reason: e.target.value })} placeholder="e.g. Rock found at the north pad" />
            </SettingRow>
          )}
          <SettingRow title="Notes" htmlFor="bl-notes">
            <textarea id="bl-notes" aria-label="Notes" className="form-input" rows={3} style={{ width: '100%' }} value={draft.notes} maxLength={1000}
              onChange={(e) => patch({ notes: e.target.value })} />
          </SettingRow>
          {b && (
            <SettingRow title="Void This Line" desc="Takes it out of the budget. It stays on the job's record and cannot be brought back."
              control={<HoldButton label="Void Line" ariaLabel={`Void ${b.label}`} doneLabel="Void" holdMs={HOLD_RECORD_MS} size="sm"
                onConfirm={voidLine} fallbackMessage={`Void the budget line ${b.label}? It cannot be brought back.`} />} />
          )}
        </SettingCard>
      </div>
      {/* Who changed this line, when and why (12/29/2026): the reason asked for above is read here. */}
      {b && <RecordHistory jobId={project.id} entityId={b.id} />}
      {/* What still stops the save, on its own line: the Save row says "Unsaved changes" while dirty. */}
      {missing && dirty && <div role="status" style={{ ...quiet, flexShrink: 0, marginTop: 10 }}>{missing}</div>}
      <SaveRow dirty={dirty} busy={busy} onSave={save} onDiscard={reset} saveDisabled={!!missing}
        note={b ? undefined : 'Actual is read from the books by this cost code.'} />
    </Modal>
  );
}
