// Leave year end and the second approval level (Neil, Oct 27 2026) - the
// rules live in backend/leave_year_end.py and routers/timeclock.py.
//   LeaveYearEndSettings   - Settings > Time Off & Leave > Leave Year-End: per
//                            bucket Use It Or Lose It (the default) / Carry
//                            Everything / Carry Up To a cap, and the leave
//                            year. Layered: the default, or one company's own.
//   TimeOffApprovalSettings - Settings > Time Off & Leave > Time Off Approval: the
//                            Second Approval By HR switch, per company.
//   LeaveYearEndPreview    - People > Time > Time Off (HR): what a company's
//                            next year end will do, or what the last one did
//                            and still owes, and Apply Year End.
import { useCallback, useEffect, useState } from 'react';
import { CalendarClock, Scale } from 'lucide-react';
import { api } from '../api';
import { dialog } from '../ui/dialog';
import { formatDate } from '../lib/datetime';
import { ErrorBanner, SkeletonBlocks, Spinner } from './AsyncState';
import { SettingCard, SettingRow, SwitchRow, NumberBox } from './settings/SettingsUI';
import { fmtLeave } from './LeaveBalances';
import SaveRow from './SaveRow';
import { useDraft } from '../lib/useDraft';
import { useGroupDirty } from '../lib/groupDirty';

const BUCKETS = [['vacation', 'Vacation'], ['sick', 'Sick / Personal']];
const MODES = [['reset', 'Use It Or Lose It'], ['carry_all', 'Carry Everything'], ['carry_cap', 'Carry Up To a Cap']];
const KEYS = ['vacationMode', 'vacationCap', 'vacationCapUnit', 'vacationYear', 'sickMode', 'sickCap', 'sickCapUnit'];
const day = (d) => (d ? formatDate(`${String(d).slice(0, 10)}T12:00:00`) : '');
const pick = (cfg) => Object.fromEntries(KEYS.map((k) => [k, cfg?.[k]]));
const modeLabel = (m) => (MODES.find(([k]) => k === m) || MODES[0])[1];

// ── Settings ────────────────────────────────────────────────────────────────

// The Settings save pattern (Oct 23 2026): the selects (what happens at year
// end, the cap's unit, the leave year) save as they are picked, with a toast,
// and go back if the save fails; the typed caps are a draft with one Save row
// at the foot. The draft rebases, so a pick saved on change never wipes a cap
// half typed beside it.
const CAP_KEYS = ['vacationCap', 'sickCap'];
export function LeaveYearEndSettings({ toastOk, toastErr, company = '', onOverride }) {
  const [cfg, setCfg] = useState(null);
  const saved = cfg ? pick(cfg) : null;
  const { draft, patch: edit, reset: discard } = useDraft(saved, { rebase: true });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);          // the Save row
  const [picking, setPicking] = useState('');       // a select saving on change
  const [resetting, setResetting] = useState(false);
  const load = useCallback(() => {
    setErr('');
    api.leaveYearEndSettings(company).then(setCfg)
      .catch((e) => setErr(e?.message || 'Could not load the year-end rule.'));
  }, [company]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (cfg && company) onOverride?.(!!cfg.hasOverride); }, [cfg, company, onOverride]);

  // Only the caps wait for Save.
  const dirty = !!saved && !!draft && CAP_KEYS.some((k) => String(draft[k] ?? '') !== String(saved[k] ?? ''));
  async function saveCaps() {
    setBusy(true);
    try {
      const body = { ...saved, ...Object.fromEntries(CAP_KEYS.map((k) => [k, draft[k] === '' ? saved[k] : draft[k]])) };
      setCfg(await api.leaveYearEndSettingsSave(body, company));
      toastOk?.('Year-end rule saved.');
      return true;
    } catch (e) { toastErr?.(e?.message || 'Could not save the year-end rule.'); return false; }
    finally { setBusy(false); }
  }
  useGroupDirty(dirty, saveCaps);

  if (err) return <div style={{ padding: 14 }}><ErrorBanner message={err} onRetry={load} /></div>;
  if (!cfg || !draft) return <div style={{ padding: 14 }}><SkeletonBlocks count={3} height={44} borderRadius={10} /></div>;
  // A select: saved at once with the other saved values (never a half-typed cap).
  async function pickNow(p) {
    const [k] = Object.keys(p);
    edit(p);
    setPicking(k);
    try {
      setCfg(await api.leaveYearEndSettingsSave({ ...saved, ...p }, company));
      toastOk?.('Year-end rule saved.');
    } catch (e) {
      edit({ [k]: saved[k] });
      toastErr?.(e?.message || 'Could not save the year-end rule.');
    }
    setPicking('');
  }
  async function useDefault() {
    setResetting(true);
    try {
      setCfg(await api.leaveYearEndSettingsSave({ reset: true }, company));
      discard();
      toastOk?.('Back to the default year-end rule.');
    } catch (e) { toastErr?.(e?.message || 'Could not save the year-end rule.'); }
    setResetting(false);
  }
  const capShown = BUCKETS.some(([b]) => draft[`${b}Mode`] === 'carry_cap');
  const legal = (cfg.legal || []).map((l) => l.note).join(' ');
  return (
    <SettingCard>
      {BUCKETS.map(([b, label]) => (
        <SettingRow key={b} title={`${label} At Year End`}
          desc={b === 'vacation'
            ? `What happens to unused vacation when the leave year ends. ${legal}`
            : 'What happens to unused sick time when the calendar year ends. A California-style lump grant starts fresh each year either way.'}
          control={(
            <select className="form-input" aria-label={`${label} at year end`} value={draft[`${b}Mode`]} disabled={!!picking} onChange={(e) => pickNow({ [`${b}Mode`]: e.target.value })}
              style={{ fontSize: 13, width: 'auto' }}>
              {MODES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          )}>
          {draft[`${b}Mode`] === 'carry_cap' && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 13, color: 'var(--muted)' }}>Carry up to</span>
              <NumberBox label={`${label} carry-over cap`} min={0} max={2000} value={draft[`${b}Cap`]} onChange={(v) => edit({ [`${b}Cap`]: v === '' ? '' : Number(v) })} />
              <select className="form-input" aria-label={`${label} cap unit`} value={draft[`${b}CapUnit`]} disabled={!!picking} onChange={(e) => pickNow({ [`${b}CapUnit`]: e.target.value })}
                style={{ fontSize: 13, width: 'auto' }}>
                <option value="hours">Hours</option>
                <option value="days">Days</option>
              </select>
              <span style={{ fontSize: 12, color: 'var(--muted)' }}>- the rest expires. Days use each person&apos;s policy hours a day.</span>
            </span>
          )}
        </SettingRow>
      ))}
      <SettingRow title="Vacation Leave Year"
        desc="The calendar year (January 1 - December 31), or each person's work anniversary - only for vacation granted on the anniversary (India). Everyone else stays on the calendar year."
        control={(
          <select className="form-input" aria-label="Vacation leave year" value={draft.vacationYear} disabled={!!picking} onChange={(e) => pickNow({ vacationYear: e.target.value })}
            style={{ fontSize: 13, width: 'auto' }}>
            <option value="calendar">Calendar Year</option>
            <option value="anniversary">Work Anniversary</option>
          </select>
        )} />
      <div className="nx-set-note">
        <Scale size={13} aria-hidden="true" />
        <span style={{ flex: 1, minWidth: 200 }}>
          {legal || 'Some states do not allow vacation to expire.'} What expires is written to each person&apos;s leave history - nothing is deleted. HR can preview the year end under People &gt; Time &gt; Time Off.
        </span>
        {picking && <Spinner size={12} />}
      </div>
      <SaveRow dirty={dirty} busy={busy} onSave={saveCaps} onDiscard={discard} saveDisabled={!!picking} style={{ margin: 0, padding: '12px 18px' }}
        onUseDefault={company && cfg.hasOverride ? useDefault : undefined} useDefaultBusy={resetting}
        note={capShown ? 'Save writes the carry-over caps. The choices above save as you pick them.' : 'The choices above save as you pick them.'} />
    </SettingCard>
  );
}

export function TimeOffApprovalSettings({ toastOk, toastErr, company = '', onOverride }) {
  const [cfg, setCfg] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    setErr('');
    api.timeOffApprovalGet(company).then(setCfg).catch((e) => setErr(e?.message || 'Could not load the approval setting.'));
  }, [company]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (cfg && company) onOverride?.(!!cfg.hasOverride); }, [cfg, company, onOverride]);
  if (err) return <div style={{ padding: 14 }}><ErrorBanner message={err} onRetry={load} /></div>;
  if (!cfg) return <div style={{ padding: 14 }}><SkeletonBlocks count={1} height={44} borderRadius={10} /></div>;
  async function save(body) {
    setBusy(true);
    try {
      const d = await api.timeOffApprovalSet(body, company);
      setCfg(d);
      toastOk?.(body.reset ? 'Back to the default.' : d.secondHr ? 'Time off now needs HR approval after the manager.' : 'The manager\'s approval is final again.');
    } catch (e) { toastErr?.(e?.message || 'Could not save.'); }
    setBusy(false);
  }
  return (
    <SettingCard>
      <SwitchRow id={`timeoff-second-hr-${company || 'default'}`} title="Second Approval By HR" disabled={busy}
        desc="After the manager approves, a time off request waits for HR (the company's HR contact, an administrator or Full HR access) before it is approved. The employee sees Awaiting HR Approval. Off by default."
        checked={!!cfg.secondHr} onChange={(on) => save({ secondHr: on })} />
      {company && cfg.hasOverride && (
        <div className="nx-set-note">
          <span style={{ flex: 1 }}>This company has its own setting.</span>
          <button type="button" className="secondary-btn" disabled={busy} onClick={() => save({ secondHr: false, reset: true })} style={{ fontSize: 12 }}>Use the Default</button>
        </div>
      )}
    </SettingCard>
  );
}

// Time Off in Outlook (Neil, 12/05/2026, backend timeoff_calendar.py): one
// switch, OFF until a company turns it on. Approved time off goes on the
// person's own Outlook calendar as an all-day Out of Office event; the event
// never says why. Saves on change, like the approval switch above.
export function TimeOffOutlookSettings({ toastOk, toastErr, company = '', onOverride }) {
  const [cfg, setCfg] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    setErr('');
    api.timeOffOutlookGet(company).then(setCfg).catch((e) => setErr(e?.message || 'Could not load the Outlook setting.'));
  }, [company]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (cfg && company) onOverride?.(!!cfg.hasOverride); }, [cfg, company, onOverride]);
  if (err) return <div style={{ padding: 14 }}><ErrorBanner message={err} onRetry={load} /></div>;
  if (!cfg) return <div style={{ padding: 14 }}><SkeletonBlocks count={1} height={44} borderRadius={10} /></div>;
  async function save(body) {
    setBusy(true);
    try {
      const d = await api.timeOffOutlookSet(body, company);
      setCfg(d);
      toastOk?.(body.reset ? 'Back to the default.' : !d.on ? 'Time off no longer goes to Outlook. Upcoming events are being taken off.'
        : d.outlook?.ready === false ? 'Saved. It starts once Nexus can write to Outlook calendars.' : 'Approved time off now shows in Outlook.');
    } catch (e) { toastErr?.(e?.message || 'Could not save.'); }
    setBusy(false);
  }
  const waiting = cfg.outlook && cfg.outlook.ready === false ? (cfg.outlook.reason || 'Nexus cannot reach Microsoft 365 right now.') : '';
  return (
    <SettingCard>
      <SwitchRow id={`timeoff-outlook-${company || 'default'}`} title="Show Approved Time Off in Outlook" disabled={busy}
        desc="An approved time off request goes on the person's Outlook calendar as an all-day Out of Office event, so Outlook and Teams show them as out of office on those days. The event never says why, and cancelling the request takes it off. No automatic email reply is set. Off until a company turns it on."
        checked={!!cfg.on} onChange={(on) => save({ on })} />
      {waiting && (
        <div className="nx-set-note">
          <span style={{ flex: 1 }}>Nexus cannot write to Outlook calendars yet, so nothing is added until it can. {waiting}</span>
        </div>
      )}
      {company && cfg.hasOverride && (
        <div className="nx-set-note">
          <span style={{ flex: 1 }}>This company has its own setting.</span>
          <button type="button" className="secondary-btn" disabled={busy} onClick={() => save({ on: false, reset: true })} style={{ fontSize: 12 }}>Use the Default</button>
        </div>
      )}
    </SettingCard>
  );
}

// ── HR preview ──────────────────────────────────────────────────────────────

function BucketCell({ r, policy }) {
  if (!r) return <span>-</span>;
  if (r.skip) return <span style={{ color: 'var(--muted)' }}>{r.skip}</span>;
  const owed = Object.values(r.toWrite || {}).some((v) => Math.abs(v) >= 0.005);
  return (
    <span style={{ display: 'grid', gap: 2 }}>
      <span style={{ fontWeight: 700, color: 'var(--ink)' }}>{fmtLeave(r.closing, policy)} left</span>
      <span>
        {r.carried > 0 ? `${fmtLeave(r.carried, policy)} carries` : 'Nothing carries'}
        {r.expired > 0 ? ` · ${fmtLeave(r.expired, policy)} expires` : ''}
      </span>
      {/* No law line under each person (Charmi / Neil, 11/17/2026): "N carries" already says it. */}
      {!r.projected && (
        <span style={{ color: owed ? 'hsl(var(--color-orange))' : 'hsl(var(--color-green))', fontWeight: 600 }}>
          {owed ? 'Not Applied Yet' : 'Applied'}
        </span>
      )}
    </span>
  );
}

export function LeaveYearEndPreview({ toastOk, toastErr }) {
  const [company, setCompany] = useState('');
  const [period, setPeriod] = useState('next');
  const [data, setData] = useState(undefined);   // undefined loading, false hidden (not HR / not set up)
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    setErr(''); setData(undefined);
    api.leaveYearEndPreview(company, period).then((d) => { setData(d); if (!company && d.company) setCompany(d.company); })
      .catch((e) => {
        if (e?.status === 403 || e?.status === 400) setData(false);
        else setErr(e?.message || 'Could not load the year-end preview.');
      });
  }, [company, period]);
  useEffect(() => { load(); }, [load]);
  if (data === false) return null;

  const people = Array.isArray(data?.people) ? data.people : [];
  const companies = Array.isArray(data?.companies) ? data.companies : [];
  const owed = people.some((p) => Object.values(p.buckets || {}).some((r) => !r.skip && Object.values(r.toWrite || {}).some((v) => Math.abs(v) >= 0.005)));
  const closes = [...new Set(people.flatMap((p) => Object.values(p.buckets || {}).map((r) => r.closesOn).filter(Boolean)))].sort();
  async function apply() {
    const ok = await dialog.confirm('Write the year-end rows for everyone shown: what expires and what carries over. Nothing is deleted, and running it again changes nothing.',
      { title: 'Apply Year End', confirmText: 'Apply Year End' });
    if (!ok) return;
    setBusy(true);
    try {
      const r = await api.leaveYearEndApply(company);
      toastOk?.(`Year end applied - ${r.rows} row${r.rows === 1 ? '' : 's'} written for ${r.people} ${r.people === 1 ? 'person' : 'people'}.${r.failed?.length ? ` ${r.failed.length} could not be read.` : ''}`);
      setData(r.preview ? { ...data, ...r.preview } : data);
    } catch (e) { toastErr?.(e?.message || 'Could not apply the year end.'); }
    setBusy(false);
  }
  const seg = (on) => ({ padding: '6px 12px', fontSize: 13, fontWeight: 700, borderRadius: 8, cursor: 'pointer', fontFamily: 'var(--wk-font)',
    border: `1px solid ${on ? 'var(--wk-brand)' : 'var(--wk-line2)'}`, background: on ? 'var(--wk-brand-tint)' : 'var(--card)', color: on ? 'var(--wk-brand-ink)' : 'var(--muted)' });

  return (
    <section aria-label="Year End" style={{ background: 'var(--card)', border: '1px solid var(--wk-line2)', borderRadius: 16, padding: '14px 16px', margin: '14px 0', boxShadow: 'var(--wk-shadow)', fontFamily: 'var(--wk-font)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 6 }}>
        <span className="wkc-chip"><CalendarClock size={14} /></span>
        <span style={{ fontSize: 14, fontWeight: 700, color: 'var(--ink)' }}>Year End</span>
        <span style={{ flex: 1 }} />
        {companies.length > 0 && (
          <select className="form-input" aria-label="Company" value={company} onChange={(e) => setCompany(e.target.value)}
            style={{ fontSize: 13, padding: '4px 8px', width: 'auto', maxWidth: '100%' }}>
            {data.canAll && <option value="">All Companies</option>}
            {companies.map((c) => <option key={c.id} value={c.id}>{c.name || c.id}</option>)}
          </select>
        )}
        <span role="group" aria-label="Which year end" style={{ display: 'inline-flex', gap: 6 }}>
          <button type="button" aria-pressed={period === 'next'} style={seg(period === 'next')} onClick={() => setPeriod('next')}>Next Year End</button>
          <button type="button" aria-pressed={period === 'last'} style={seg(period === 'last')} onClick={() => setPeriod('last')}>Last Year End</button>
        </span>
      </div>
      <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 10 }}>
        {data?.settings ? `Vacation: ${modeLabel(data.settings.vacationMode)}. Sick: ${modeLabel(data.settings.sickMode)}. ` : ''}
        {period === 'next'
          ? 'Projected from today\'s balances - what is earned and used before the year ends changes it.'
          : 'What the last year end wrote, and anything still owed (a pay period finalized after it settles as a correction). The daily run applies it for 45 days after the year ends.'}
        {closes.length > 0 && ` Closes ${closes.map(day).join(', ')}.`} Change the rule in Settings &gt; Time Off &amp; Leave &gt; Leave Year-End.
      </div>
      {err ? <ErrorBanner message={err} onRetry={load} />
        : data === undefined ? <SkeletonBlocks count={3} height={30} borderRadius={8} />
        : people.length === 0 ? <div style={{ fontSize: 13, color: 'var(--muted)', padding: '10px 0' }}>Nobody with a balance here yet.</div>
        : (
          <>
            <div style={{ border: '1px solid var(--wk-line2)', borderRadius: 12, overflow: 'hidden' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'minmax(140px, 1.2fr) minmax(0, 1fr) minmax(0, 1fr)', gap: 10, padding: '8px 12px', background: 'var(--wk-hover)', fontSize: 12, color: 'var(--wk-dim)', fontWeight: 600 }}>
                <span>Person</span><span>Vacation</span><span>Sick / Personal</span>
              </div>
              <div style={{ maxHeight: 420, overflowY: 'auto' }}>
                {people.map((p) => (
                  <div key={p.email} style={{ display: 'grid', gridTemplateColumns: 'minmax(140px, 1.2fr) minmax(0, 1fr) minmax(0, 1fr)', gap: 10, padding: '9px 12px', borderTop: '1px solid var(--line)', fontSize: 12, color: 'var(--muted)', alignItems: 'start' }}>
                    <span style={{ minWidth: 0 }}>
                      <span style={{ display: 'block', fontWeight: 700, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis' }}>{p.name}</span>
                      <span>{p.policy?.name}{p.state ? ` · ${p.state}` : ''}</span>
                    </span>
                    <BucketCell r={p.buckets?.vacation} policy={p.policy} />
                    <BucketCell r={p.buckets?.sick} policy={p.policy} />
                  </div>
                ))}
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginTop: 10, fontSize: 12, color: 'var(--muted)' }}>
              <span style={{ flex: 1, minWidth: 200 }}>
                Expires: vacation {fmtLeave(data.totals?.vacation?.expired || 0)}, sick {fmtLeave(data.totals?.sick?.expired || 0)} across {people.length} {people.length === 1 ? 'person' : 'people'}.
              </span>
              {period === 'last' && owed && (
                <button type="button" className="primary-btn" disabled={busy} onClick={apply} style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  {busy && <Spinner size={12} />} Apply Year End
                </button>
              )}
            </div>
          </>
        )}
    </section>
  );
}
