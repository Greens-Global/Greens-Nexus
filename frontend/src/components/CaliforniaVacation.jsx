// California Vacation, the 2027 policy (backend/ca_vacation.py and
// ca_vacation_flow.py, docs/CA-Vacation.md). Four small surfaces:
//   caLine            - the line under a person's vacation hours.
//   CaVacationPanel   - Time Off > Balances (HR): who needs time off, a waiver
//                       decision or an answer. Nothing until the policy is saved.
//   CaRecordDialog    - HR's dated answers about one person.
//   CaVacationSettings - Settings > Time Off & Leave. Saving it is the switch.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { formatDate } from '../lib/datetime';
import { DateField, Modal } from '../tasks/components';
import { csvName, downloadCsv } from '../operations/csv';
import { useDraft } from '../lib/useDraft';
import { useGroupDirty } from '../lib/groupDirty';
import HoldButton from '../ui/HoldButton';
import LoadingButton from '../ui/LoadingButton';
import { ErrorBanner, SkeletonBlocks } from './AsyncState';
import { NumberBox, SettingCard, SettingRow } from './settings/SettingsUI';
import SaveRow from './SaveRow';
import { HoursBox, HoursReading } from './HoursBox';
import { formatHoursWords, parseHours } from '../lib/hoursText';

const day = (d) => (d ? formatDate(`${String(d).slice(0, 10)}T12:00:00`) : '');
const hrs = (n) => (Number(n) || 0).toFixed(2);
const span = (a, b) => (a === b ? day(a) : `${day(a)} to ${day(b)}`);
const RED = 'hsl(var(--color-red))';
const CARD = { background: 'var(--card)', border: '1px solid var(--wk-line2)', borderRadius: 16, padding: '16px 18px', marginBottom: 12, boxShadow: 'var(--wk-shadow)' };
const LBL = { display: 'grid', gap: 5, fontSize: 12, fontWeight: 600, color: 'var(--muted)' };

const BOX = { border: '1px solid var(--wk-line2)', borderRadius: 10, padding: '8px 10px', background: 'var(--card)', fontSize: 13 };

export function caLine(ca) {
  if (!ca) return '';
  if (!ca.annual) return ca.startsOn ? `You start earning vacation on ${day(ca.startsOn)}` : 'You are not earning vacation on your current schedule. You keep these hours.';
  const rate = `Earning ${ca.annual} hours a year`;
  if (ca.waiver) return rate;
  if (!ca.left) return `You reached your ${ca.cap}-hour limit and stopped earning. Use some to start earning again.`;
  return `${rate}. ${hrs(ca.left)} more hours until you stop earning at ${ca.cap}.${ca.near ? ' Schedule time off to keep earning.' : ''}`;
}

// ── HR ──────────────────────────────────────────────────────────────────────

const MISSING = { hireDate: 'no hire date', california: 'no California work state', exempt: 'no exempt answer',
  overtimeRule: 'overtime rule is not California', startDate: 'no balance start date' };
export const missingWords = (p) => { const s = p.missing.map((m) => MISSING[m] || m).join(', '); return s.charAt(0).toUpperCase() + s.slice(1); };

/** One list, the most urgent first: a decision owed, a waiver on, near the limit, an answer missing. */
export function rowsOf(d) {
  const declined = Object.fromEntries((d.denied || []).filter((x) => x.workNeeds).map((x) => [x.email, x]));
  const seen = new Set();
  const out = [];
  const add = (r) => { if (!seen.has(r.email)) { seen.add(r.email); out.push(r); } };
  (d.waivers || []).filter((w) => w.status === 'open').forEach((w) => {
    const x = declined[w.email];
    add({ ...w, act: 'start', label: 'Start Waiver', red: true, status: x ? `Request for ${span(x.from, x.to)} declined for work needs` : `Request declined for work needs on ${day(w.deniedOn)}` });
  });
  (d.waivers || []).filter((w) => w.status === 'active').forEach((w) => add({ ...w, act: 'end', label: 'End Waiver', status: `Waiver active since ${day(w.startsOn)}, still earning` }));
  (d.people || []).forEach((p) => add({ ...p, act: 'adjust', label: 'Adjust Balance', red: !p.left,
    status: p.left ? `${hrs(p.left)} hours until earning stops, nothing booked` : 'Stopped earning, nothing booked' }));
  (d.missing || []).forEach((p) => add({ ...p, act: 'answer', label: 'Answer', status: missingWords(p), noAction: !p.missing.includes('exempt') }));
  return out;
}

function Reason({ value, onChange, label = 'Reason' }) {
  return (
    <label style={LBL}>{label}
      <textarea className="form-input" rows={3} maxLength={300} value={value} onChange={(e) => onChange(e.target.value)} style={{ width: '100%', fontSize: 14 }} />
    </label>
  );
}

function ActionDialog({ row, onClose, onDone, toastErr }) {
  const [f, setF] = useState({ reason: '', hours: '', ends: '', from: '', to: '' });
  const set = (k) => (v) => setF((x) => ({ ...x, [k]: v || '' }));
  const run = (call, close) => async () => {
    try { await call(); onDone(); return close; } catch (e) { toastErr?.(e?.message || 'Could not save it.'); return false; }
  };
  const decide = (action, more = {}) => () => api.caWaiverDecide(row.id, { action, reason: f.reason.trim(), ...more });
  const act = {
    start: { title: 'Start Waiver', text: `${row.name} keeps earning past ${row.cap} hours until you end it. It counts from ${day(row.deniedOn)}, the day the request was declined.`, call: decide('start'), ready: true },
    end: { title: 'End Waiver', text: `${row.name} keeps every hour earned. End it once you have offered time off, and enter the dates you offered.`, call: decide('end', { ends_on: f.ends, offered_from: f.from, offered_to: f.to || f.from }), ready: f.ends && f.from },
    adjust: { title: 'Adjust Balance', text: `${row.name} has ${formatHoursWords(row.balance)} of vacation. Type the hours to add, like 41:31, or -5:27 to take away. The change is permanent on the record.`, call: () => api.leaveAdjust({ email: row.email, bucket: 'vacation', hours: parseHours(f.hours), note: f.reason.trim() }), ready: !!parseHours(f.hours) },
  }[row.act];
  return (
    <Modal title={`${act.title}: ${row.name}`} placement="center" width={560} minHeight="auto" onClose={onClose}
      footer={(close) => (
        <>
          <button type="button" className="secondary-btn" onClick={() => close()}>Cancel</button>
          {row.act === 'start' && <LoadingButton className="secondary-btn" disabled={!f.reason.trim()} onClick={run(decide('dismiss'), close)} busyLabel="Saving…" doneLabel="Saved">No Waiver Needed</LoadingButton>}
          <LoadingButton className="primary-btn" disabled={!act.ready || !f.reason.trim()} onClick={run(act.call, close)} busyLabel="Saving…" doneLabel="Saved">{act.title}</LoadingButton>
        </>
      )}>
      <div style={{ display: 'grid', gap: 14 }}>
        <p style={{ margin: 0, fontSize: 14, color: 'var(--ink)' }}>{act.text}</p>
        {row.act === 'end' && (
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <div style={LBL}>Ends On<DateField style={BOX} placeholder="MM/DD/YYYY" value={f.ends} onChange={set('ends')} title="Ends on" /></div>
            <div style={LBL}>Offered From<DateField style={BOX} placeholder="MM/DD/YYYY" value={f.from} onChange={set('from')} title="Offered from" /></div>
            <div style={LBL}>Offered To<DateField style={BOX} placeholder="MM/DD/YYYY" value={f.to} onChange={set('to')} title="Offered to" /></div>
          </div>
        )}
        {row.act === 'adjust' && <label style={LBL}>Hours<HoursBox value={f.hours} onChange={set('hours')} /><HoursReading text={f.hours} have={Number(row.balance) || 0} /></label>}
        <Reason value={f.reason} onChange={set('reason')} />
      </div>
    </Modal>
  );
}

const ANSWERS = [['exempt', 'Exempt From Overtime'], ['forty', '40-Hour Schedule'], ['hours', 'Hours That Count as Worked'], ['waiver', 'Start a Waiver']];

export function CaRecordDialog({ email, name, only = '', onClose, onDone, toastErr }) {
  const [f, setF] = useState({ what: only || 'exempt', yes: '', from: '', hours: '', note: '' });
  const set = (k) => (v) => setF((x) => ({ ...x, [k]: v || '' }));
  const yesNo = f.what === 'exempt' || f.what === 'forty';
  const ready = f.note.trim() && (yesNo ? f.yes : f.from && (f.what === 'waiver' || parseHours(f.hours) > 0));
  const save = (close) => async () => {
    const note = f.note.trim();
    try {
      if (f.what === 'exempt') await api.caVacationExempt({ email, exempt: f.yes === 'yes', from_date: f.from, note });
      else if (f.what === 'forty') await api.caVacationSchedule({ email, forty_hours: f.yes === 'yes', from_date: f.from, note });
      else if (f.what === 'hours') await api.caVacationHours({ email, date: f.from, hours: parseHours(f.hours), note });
      else await api.caWaiverStart({ email, starts_on: f.from, reason: note });
      onDone();
      return close;
    } catch (e) { toastErr?.(e?.message || 'Could not save it.'); return false; }
  };
  return (
    <Modal title={`California Vacation: ${name}`} placement="center" width={480} minHeight="auto" onClose={onClose}
      footer={(close) => (
        <>
          <button type="button" className="secondary-btn" onClick={() => close()}>Cancel</button>
          <LoadingButton className="primary-btn" disabled={!ready} onClick={save(close)} busyLabel="Saving…" doneLabel="Saved">Save</LoadingButton>
        </>
      )}>
      <div style={{ display: 'grid', gap: 14 }}>
        {!only && (
          <label style={LBL}>What Changed
            <select className="form-input" value={f.what} onChange={(e) => set('what')(e.target.value)}>
              {ANSWERS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </label>
        )}
        {yesNo && (
          <label style={LBL}>{f.what === 'exempt' ? 'Does payroll treat them as exempt from overtime?' : 'Are they scheduled for 40 hours a week?'}
            <select className="form-input" value={f.yes} onChange={(e) => set('yes')(e.target.value)}>
              <option value="">Pick one</option><option value="yes">Yes</option><option value="no">No</option>
            </select>
          </label>
        )}
        {f.what === 'hours' && (
          <>
            <p style={{ margin: 0, fontSize: 13, color: 'var(--muted)' }}>For leave the law counts as time worked, such as organ or bone marrow donor leave. One day at a time.</p>
            <label style={LBL}>Hours<HoursBox value={f.hours} onChange={set('hours')} placeholder="Like 8:00" /><HoursReading text={f.hours} /></label>
          </>
        )}
        <div style={LBL}>{f.what === 'hours' ? 'Day' : f.what === 'waiver' ? 'Starts On' : 'From (leave empty for always)'}<DateField style={BOX} placeholder="MM/DD/YYYY" value={f.from} onChange={set('from')} title="Date" /></div>
        <Reason value={f.note} onChange={set('note')} />
      </div>
    </Modal>
  );
}

const GRID = { display: 'grid', gridTemplateColumns: 'minmax(140px,1.2fr) 80px 80px minmax(180px,2.4fr) 140px', columnGap: 16, alignItems: 'center' };
const NUM = { textAlign: 'right', fontVariantNumeric: 'tabular-nums' };

export default function CaVacationPanel({ toastOk, toastErr, onChanged }) {
  const [d, setD] = useState(null);
  const [err, setErr] = useState('');
  const [open, setOpen] = useState(null);
  const load = useCallback(() => {
    setErr('');
    return api.caVacationReport().then(setD).catch((e) => (e?.status === 403 ? setD({ on: false }) : setErr(e?.message || 'Could not load California vacation.')));
  }, []);
  useEffect(() => { load(); }, [load]);
  if (err) return <ErrorBanner message={err} onRetry={load} />;
  if (!d?.on) return null;               // not saved yet, or not theirs: nothing to show
  const rows = rowsOf(d);
  const done = () => { toastOk?.('Saved.'); load(); onChanged?.(); };
  const download = () => downloadCsv(csvName('California Vacation', '', d.asOf), ['Person', 'Balance', 'Stops At', 'Status', 'Declined Request', 'Reason'],
    [...rows.map((r) => [r.name, r.balance == null ? '' : hrs(r.balance), r.cap == null ? '' : hrs(r.cap), r.status, '', r.reason || '']),
      ...d.denied.map((x) => [x.name, hrs(x.balance), hrs(x.cap), x.workNeeds ? 'Declined for work needs' : 'Declined for another reason', span(x.from, x.to), x.note])]);
  return (
    <section style={CARD} aria-label="California Vacation">
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <h3 style={{ flex: 1, margin: 0, fontSize: 15, fontWeight: 700, color: 'var(--ink)' }}>California Vacation</h3>
        <button type="button" className="secondary-btn" onClick={download} style={{ fontSize: 12 }}>Download Report</button>
      </div>
      <p style={{ margin: '4px 0 14px', fontSize: 13, color: 'var(--muted)' }}>{d.summary}{d.missing.length > 0 && ` ${d.missing.length} cannot earn until something missing is filled in.`}</p>
      {rows.length > 0 && (
        <div role="table" aria-label="Who needs attention" style={{ fontSize: 13, overflowX: 'auto' }}>
          <div role="row" style={{ ...GRID, fontSize: 12, fontWeight: 600, color: 'var(--muted)', paddingBottom: 8 }}>
            <span role="columnheader">Person</span><span role="columnheader" style={NUM}>Balance</span><span role="columnheader" style={NUM}>Stops At</span><span role="columnheader">Status</span><span />
          </div>
          {rows.map((r) => (
            <div role="row" key={r.email} style={{ ...GRID, padding: '10px 0', borderTop: '1px solid var(--line)' }}>
              <span role="cell" style={{ fontWeight: 600, color: 'var(--ink)' }}>{r.name}</span>
              <span role="cell" style={NUM}>{r.balance == null ? '-' : hrs(r.balance)}</span>
              <span role="cell" style={{ ...NUM, color: 'var(--muted)' }}>{r.cap == null ? '-' : hrs(r.cap)}</span>
              <span role="cell" style={{ color: r.red ? RED : 'var(--muted)' }}>{r.status}</span>
              <span role="cell">{!r.noAction && <button type="button" className="secondary-btn" aria-label={`${r.label}: ${r.name}`} onClick={() => setOpen(r)} style={{ fontSize: 12, width: '100%', justifyContent: 'center' }}>{r.label}</button>}</span>
            </div>
          ))}
        </div>
      )}
      {open && (open.act === 'answer'
        ? <CaRecordDialog email={open.email} name={open.name} only="exempt" onClose={() => setOpen(null)} onDone={done} toastErr={toastErr} />
        : <ActionDialog row={open} onClose={() => setOpen(null)} onDone={done} toastErr={toastErr} />)}
    </section>
  );
}

/** Declining California vacation: why, and whether it was for work needs. */
export function DeclineVacationDialog({ request, onDecide, onClose }) {
  const [note, setNote] = useState('');
  const go = (workNeeds, close) => async () => ((await onDecide(note.trim(), workNeeds)) ? close : false);
  return (
    <Modal title={`Decline Vacation: ${request.name || request.email}`} placement="center" width={520} minHeight="auto" onClose={onClose}
      footer={(close) => (
        <>
          <button type="button" className="secondary-btn" onClick={() => close()}>Cancel</button>
          <LoadingButton className="secondary-btn" disabled={!note.trim()} onClick={go(false, close)} busyLabel="Declining…" doneLabel="Declined">Another Reason</LoadingButton>
          <LoadingButton className="primary-btn" disabled={!note.trim()} onClick={go(true, close)} busyLabel="Declining…" doneLabel="Declined">Work Needs</LoadingButton>
        </>
      )}>
      <div style={{ display: 'grid', gap: 14 }}>
        <p style={{ margin: 0, fontSize: 14, color: 'var(--ink)' }}>Is this because of work needs? If it is and they are near their vacation limit, HR decides whether they keep earning.</p>
        <Reason value={note} onChange={setNote} label="Why (they see this)" />
      </div>
    </Modal>
  );
}

// ── Settings ────────────────────────────────────────────────────────────────

export function CaVacationSettings({ toastOk, toastErr }) {
  const [d, setD] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => { setErr(''); return api.caVacation().then(setD).catch((e) => setErr(e?.message || 'Could not load the policy.')); }, []);
  useEffect(() => { load(); }, [load]);
  const on = !!d?.policies?.length;
  const { draft, patch, dirty, reset } = useDraft(d ? (on ? d.policies[d.policies.length - 1] : d.template) : null);
  const save = async () => {
    setBusy(true);
    try { await api.caVacationSave(draft); toastOk?.('California vacation saved.'); await load(); return true; }
    catch (e) { toastErr?.(e?.message || 'Could not save the policy.'); return false; }
    finally { setBusy(false); }
  };
  useGroupDirty(dirty, save);
  if (err) return <div style={{ padding: 14 }}><ErrorBanner message={err} onRetry={load} /></div>;
  if (!d || !draft) return <div style={{ padding: 14 }}><SkeletonBlocks count={4} height={44} borderRadius={10} /></div>;
  const level = (i, k) => (v) => patch({ levels: draft.levels.map((x, n) => (n === i ? { ...x, [k]: v === '' ? '' : Number(v) } : x)) });
  const lock = !d.canEdit;
  // Start dates still to come can be taken back; one in force never moves.
  const ahead = d.ahead || [];
  const inForce = d.policies.filter((p) => !ahead.includes(p.effectiveDate));
  const withdraw = async (start) => { await api.caVacationWithdraw(start); toastOk?.(`The policy starting ${day(start)} was withdrawn.`); await load(); };
  const missing = d.people.filter((p) => p.missing.length);
  const count = (k) => missing.filter((p) => p.missing.includes(k)).length;
  const words = [['california', 'with no California work state'], ['exempt', 'salaried with no exempt answer'], ['hireDate', 'with no hire date'],
    ['overtimeRule', 'on another overtime rule'], ['startDate', 'with no balance start date']].filter(([k]) => count(k)).map(([k, w]) => `${count(k)} ${w}`).join(', ');
  return (
    <>
      <SettingCard>
        <SettingRow title="Starts On" desc={inForce.length ? `On since ${day(inForce[0].effectiveDate)}. A change needs a later date, so past pay periods never move.`
            : on ? 'Saved, not in force yet. Saving another date adds a second policy - withdraw the first to move it.' : 'Not on yet: nothing changes until this is saved.'}
          control={<DateField style={BOX} placeholder="MM/DD/YYYY" value={draft.effectiveDate} onChange={(v) => patch({ effectiveDate: v || '' })} title="Starts on" disabled={lock} />} />
        {ahead.map((start) => (
          <SettingRow key={start} title={`Starts ${day(start)}`} desc="Not in force yet, so it can still be taken back. Balances do not change."
            control={lock ? null : <HoldButton label="Withdraw" doneLabel="Withdrawn" size="sm" ariaLabel={`Withdraw the policy starting ${day(start)}`} onConfirm={() => withdraw(start)} />} />
        ))}
        <SettingRow title="First Year" desc="Earns nothing. The date earning starts is shown instead." />
        {draft.levels.map((x, i) => (
          <SettingRow key={x.fromYears} title={`From ${x.fromYears} Year${x.fromYears === 1 ? '' : 's'}`} desc={`Stops earning at ${(Number(x.annualHours) || 0) * draft.capMultiplier} hours`}
            control={(
              <span style={{ display: 'inline-flex', gap: 16, flexWrap: 'wrap' }}>
                <NumberBox value={x.annualHours} onChange={level(i, 'annualHours')} unit="hours a year" label={`Hours a year from ${x.fromYears} years`} disabled={lock} />
                <NumberBox value={x.warningHours} onChange={level(i, 'warningHours')} unit="hours to warn at" label={`Hours to warn at from ${x.fromYears} years`} disabled={lock} />
              </span>
            )} />
        ))}
        <SettingRow title="Still Missing" desc="People who cannot earn under the policy until HR fills this in."
          control={<span style={{ fontSize: 13, color: words ? 'var(--dk-amber-ink, #b45309)' : 'var(--muted)' }}>{words || 'Nothing'}</span>}>
          {missing.length > 0 && (
            <details><summary style={{ cursor: 'pointer', fontSize: 13, color: 'var(--muted)' }}>Show Names</summary>
              {missing.map((p) => <div key={p.email} style={{ display: 'flex', gap: 12, padding: '7px 0', borderTop: '1px solid var(--line)', fontSize: 13 }}><span style={{ flex: '0 0 200px', color: 'var(--ink)' }}>{p.name}</span><span style={{ color: 'var(--muted)' }}>{missingWords(p)}</span></div>)}
            </details>
          )}
        </SettingRow>
      </SettingCard>
      {lock ? <p style={{ fontSize: 13, color: 'var(--muted)', padding: '0 14px' }}>Only a Super Administrator can change this.</p>
        : (
          <SaveRow dirty={dirty || !on} busy={busy} onSave={save} onDiscard={dirty ? reset : undefined} label={on ? 'Save' : 'Turn On'} style={{ margin: 14 }} />
        )}
    </>
  );
}
