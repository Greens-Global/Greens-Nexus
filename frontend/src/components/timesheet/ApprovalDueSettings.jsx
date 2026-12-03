// Settings > Time & Pay > Time Sheet Approval Due (Neil, 12/02/2026): how
// many days after a pay period ends its Time Sheet must be approved, and by
// what time of day - the default for every company and each company's own
// (backend timesheet_approve_due.py, layered through scoped_settings). The
// deadline runs on the employee's company clock; one landing on a weekend
// moves to Monday. It is shown to approvers only and never blocks a late
// approval; the approver gets a bell on the due day and one once overdue.
//
// The Settings save pattern (Oct 23 2026): the time is a select and saves
// as it is picked; the typed number of days is a draft with one Save row.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api';
import { formatHHMM } from '../../lib/datetime';
import { dueWeekdayAfterSaturday } from '../../lib/approveDue';
import { useDraft } from '../../lib/useDraft';
import { useGroupDirty } from '../../lib/groupDirty';
import { ErrorBanner, SkeletonBlocks } from '../AsyncState';
import { SettingCard, SettingRow, NumberBox } from '../settings/SettingsUI';
import SaveRow from '../SaveRow';

const MAX_DAYS = 14;
// Every half hour of the day, as the select offers them.
const TIMES = Array.from({ length: 48 }, (_, i) => `${String(Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`);

export default function ApprovalDueSettings({ toastOk, toastErr, company = '', onOverride }) {
  // What the server answered, and for which company: a company picked in the
  // Scope shows the skeleton until ITS setting is in, never the last one's.
  const [loaded, setLoaded] = useState(null);       // { company, cfg }
  const cfg = loaded && loaded.company === company ? loaded.cfg : null;
  const setCfg = useCallback((c) => setLoaded({ company, cfg: c }), [company]);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);          // the Save row
  const [picking, setPicking] = useState(false);    // the time select saving
  const [resetting, setResetting] = useState(false);
  const saved = cfg ? { days: cfg.days, time: cfg.time } : null;
  const { draft, patch, reset: discard } = useDraft(saved, { rebase: true });
  const load = useCallback(() => api.timeApprovalDueGet(company).then(setCfg)
    .catch((e) => setErr(e?.message || 'Could not load the approval deadline.')), [company, setCfg]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (cfg && company) onOverride?.(!!cfg.hasOverride); }, [cfg, company, onOverride]);

  const dirty = !!saved && !!draft && String(draft.days ?? '') !== String(saved.days ?? '');
  const daysOk = (v) => v !== '' && Number.isInteger(Number(v)) && Number(v) >= 0 && Number(v) <= MAX_DAYS;
  async function saveDays() {
    if (!daysOk(draft.days)) { toastErr?.(`Choose 0 to ${MAX_DAYS} days.`); return false; }
    setBusy(true);
    try {
      setCfg(await api.timeApprovalDueSet({ days: Number(draft.days), time: saved.time }, company));
      toastOk?.(company ? 'Approval deadline saved for this company.' : 'Approval deadline saved.');
      return true;
    } catch (e) { toastErr?.(e?.message || 'Could not save the approval deadline.'); return false; }
    finally { setBusy(false); }
  }
  useGroupDirty(dirty, saveDays);

  if (err) return <div style={{ padding: 14 }}><ErrorBanner message={err} onRetry={() => { setErr(''); load(); }} /></div>;
  if (!cfg || !draft) return <div style={{ padding: 14 }}><SkeletonBlocks count={2} height={44} borderRadius={10} /></div>;

  // The time: saved at once with the saved days (never a half-typed number).
  async function pickTime(time) {
    patch({ time });
    setPicking(true);
    try {
      setCfg(await api.timeApprovalDueSet({ days: saved.days, time }, company));
      toastOk?.(`Time sheets are now due by ${formatHHMM(time)}.`);
    } catch (e) {
      patch({ time: saved.time });
      toastErr?.(e?.message || 'Could not save the approval deadline.');
    }
    setPicking(false);
  }
  async function useDefault() {
    setResetting(true);
    try {
      setCfg(await api.timeApprovalDueSet({ reset: true }, company));
      discard();
      toastOk?.('Back to the default approval deadline.');
    } catch (e) { toastErr?.(e?.message || 'Could not save the approval deadline.'); }
    setResetting(false);
  }
  const days = daysOk(draft.days) ? Number(draft.days) : saved.days;
  return (
    <SettingCard>
      <SettingRow title="Days After the Period Ends" htmlFor="approval-due-days"
        desc="How long an approver has to review and approve a time sheet once its pay period is over."
        control={<NumberBox label="Days after the period ends" min={0} max={MAX_DAYS} unit={days === 1 ? 'day' : 'days'}
          value={draft.days} onChange={(v) => patch({ days: v === '' ? '' : Number(v) })} />} />
      <SettingRow title="Approve By"
        desc="The time of day it is due, on the clock of the employee's company."
        control={(
          <select className="form-input" aria-label="Approve by" value={draft.time} disabled={picking} onChange={(e) => pickTime(e.target.value)}
            style={{ fontSize: 13, width: 'auto' }}>
            {(TIMES.includes(draft.time) ? TIMES : [draft.time, ...TIMES]).map((t) => <option key={t} value={t}>{formatHHMM(t)}</option>)}
          </select>
        )} />
      <div className="nx-set-note">
        <span style={{ flex: 1, minWidth: 200 }}>
          A bi-weekly period ending Saturday is due {dueWeekdayAfterSaturday(days)} at {formatHHMM(draft.time)}. A deadline on a Saturday or Sunday moves to Monday.
          Approvers see it under the approval buttons and get a bell on the due day and one once it is overdue. Late approvals still go through.
        </span>
      </div>
      <SaveRow dirty={dirty} busy={busy} onSave={saveDays} onDiscard={discard} saveDisabled={picking} style={{ margin: 0, padding: '12px 18px' }}
        onUseDefault={company && cfg.hasOverride ? useDefault : undefined} useDefaultBusy={resetting}
        note={company ? 'Save writes the days as this company\'s own. The time saves as you pick it.' : 'Save writes the days. The time saves as you pick it.'} />
    </SettingCard>
  );
}
