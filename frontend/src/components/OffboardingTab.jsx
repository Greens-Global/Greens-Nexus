// SKETCH for review pictures (12/28/2026) - People > Offboarding, the tab that
// was Exits. One list of steps per leaver (the offboarding checklist), the
// facts Nexus knows standing on the step they belong to, and an offboarding
// that finishes by itself when nothing is left. Not for merge as it stands:
// the counts are worked out here from the reads that exist today.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Circle, ChevronDown, ExternalLink } from 'lucide-react';
import { api } from '../api';
import { SkeletonBlocks } from './AsyncState';
import { formatDate } from '../lib/datetime';
import { openPersonProfile } from '../lib/personNav';
import { Modal, Avatar } from '../tasks/components';
import { formatHoursWords } from '../lib/hoursText';
import LoadingButton from '../ui/LoadingButton';
import ProgressTrack from '../ui/ProgressTrack';
import NewButton from './NewButton';
import { MailboxHandoverSteps } from './HrPersonActions';

const day = (iso) => (iso ? formatDate(`${iso.slice(0, 10)}T12:00:00`) : '-');
const plus = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const diff = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 864e5);
const money = (n, cur) => new Intl.NumberFormat('en-US', { style: 'currency', currency: cur || 'USD' }).format(n || 0);
const many = (n, one, more) => `${n} ${n === 1 ? one : more || `${one}s`}`;
const muted = { fontSize: 13, color: 'var(--muted)' };
const MAILBOX = 'OFF-15';

function when(last, today) {
  const n = diff(today, last);
  if (n > 1) return `in ${n} days`;
  if (n === 1) return 'tomorrow';
  if (n === 0) return 'today';
  return n === -1 ? 'yesterday' : `${-n} days ago`;
}

// What is owed: open steps due within 30 days of the last day hold it open;
// a later one (Shared Mailbox Access Reviewed, 90 days on) is a follow-up.
function split(r, cl, today) {
  const steps = cl?.items || [];
  const live = steps.filter((s) => s.status !== 'na');
  const open = live.filter((s) => s.status !== 'done').sort((a, b) => (a.dueDate || '9').localeCompare(b.dueDate || '9'));
  const horizon = plus(r.lastDay, 30);
  const now = open.filter((s) => !s.dueDate || s.dueDate <= horizon);
  return { live, now, later: open.filter((s) => s.dueDate && s.dueDate > horizon), done: live.filter((s) => s.status === 'done'),
    late: now.filter((s) => s.dueDate && s.dueDate < today) };
}
function waitingOn(steps) {
  const by = new Map();
  steps.forEach((s) => { const k = s.ownerEmail || '-'; const v = by.get(k) || { email: s.ownerEmail, name: s.ownerName || 'Nobody', n: 0 }; v.n += 1; by.set(k, v); });
  return [...by.values()].sort((a, b) => b.n - a.n);
}

function Head({ title, children, first }) {
  return (
    <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, borderBottom: '1px solid var(--line)', paddingBottom: 8, marginTop: first ? 24 : 36 }}>
      <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700, color: 'var(--ink)', flex: 1 }}>{title}</h3>
      {children}
    </div>
  );
}

function Step({ s, today, onTick, extra }) {
  const [how, setHow] = useState(false);
  const late = s.status !== 'done' && s.dueDate && s.dueDate < today;
  const done = s.status === 'done';
  return (
    <div data-step={s.key} style={{ borderBottom: '1px solid var(--line)' }}>
      <div style={{ display: 'grid', gridTemplateColumns: '24px minmax(0, 1fr) 190px 150px', gap: 12, alignItems: 'center', minHeight: 48 }}>
        <button type="button" onClick={() => onTick(s)} aria-label={`${done ? 'Reopen' : 'Mark done'}: ${s.title}`}
          style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer', display: 'inline-flex', color: done ? 'var(--wk-green)' : 'var(--wk-faint)' }}>
          {done ? <CheckCircle2 size={20} /> : <Circle size={20} />}
        </button>
        <span style={{ fontSize: 14, color: done ? 'var(--muted)' : 'var(--ink)', fontWeight: done ? 400 : 600 }}>
          {s.title}
          {extra && !done && <button type="button" onClick={() => setHow((h) => !h)} aria-expanded={how}
            style={{ border: 'none', background: 'none', color: 'var(--pine)', font: 'inherit', fontSize: 13, fontWeight: 600, cursor: 'pointer', marginLeft: 10, padding: 0 }}>{how ? 'Hide' : 'Show Me How'}</button>}
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--ink)', minWidth: 0 }}>
          <Avatar email={s.ownerEmail} name={s.ownerName} size={22} card={false} /> {s.ownerName || 'Nobody yet'}
        </span>
        <span style={{ fontSize: 13, textAlign: 'right', color: late ? 'var(--wk-red)' : 'var(--muted)', fontWeight: late ? 600 : 400 }}>
          {done ? `Done ${day(s.doneAt)}` : late ? many(diff(s.dueDate, today), 'day') + ' late' : s.dueDate === today ? 'Due today' : `Due ${day(s.dueDate)}`}
        </span>
      </div>
      {how && <div style={{ padding: '0 0 16px 36px' }}>{extra}</div>}
    </div>
  );
}

function FinalPay({ st, contractor, onPdf }) {
  if (contractor) return (<><Head title="Final Pay" /><div style={{ ...muted, marginTop: 10 }}>A contractor - paid by their last invoice, so there is no final pay to work out.</div></>);
  const cur = st.finalPay?.currency || 'USD';
  const rows = [[`Hours ${day(st.timesheet.periodStart)} to ${day(st.timesheet.periodEnd)}`, st.finalPay ? money(st.finalPay.grossPay, cur) : '-', st.timesheet.status === 'finalized' ? 'Time Sheet finalized' : 'Time Sheet not finalized yet'],
    ...st.leave.payouts.map((p) => ['Unused vacation, owed by California law', money(p.amount, p.currency), formatHoursWords(p.hours)]),
    ...st.reimbursements.owed.map((r) => [`Reimbursement: ${r.item}`, money(r.amount, r.currency), 'Approved, not paid']),
    ...st.advances.toRecover.map((a) => ['Salary advance to take back', `-${money(a.balance, a.currency)}`, ''])];
  return (
    <>
      <Head title="Final Pay"><button type="button" className="secondary-btn" style={{ fontSize: 13 }}><ExternalLink size={13} /> Open Time Sheet</button></Head>
      {rows.map((r) => (
        <div key={r[0]} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 220px 120px', gap: 12, padding: '12px 0', borderBottom: '1px solid var(--line)', fontSize: 13 }}>
          <span style={{ color: 'var(--ink)' }}>{r[0]}</span>
          <span style={{ color: /not finalized/.test(r[2]) ? 'var(--warn-fg)' : 'var(--muted)' }}>{r[2]}</span>
          <span style={{ textAlign: 'right', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{r[1]}</span>
        </div>
      ))}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 12 }}>
        <span style={{ ...muted, flex: 1 }}>For payroll to pay from. Nexus does not run the pay itself.</span>
        <LoadingButton className="secondary-btn" onClick={onPdf} busyLabel="Saving…" doneLabel="Saved">Save As PDF</LoadingButton>
      </div>
    </>
  );
}

function Sheet({ r, today, onClose, onChanged, toastOk, toastErr }) {
  const [st, setSt] = useState(null);
  const [cl, setCl] = useState(r.cl);
  const [showDone, setShowDone] = useState(false);
  useEffect(() => { api.exitStatement(r.employeeId).then((d) => setSt(d)).catch((e) => toastErr?.(e?.message)); }, [r.employeeId, toastErr]);
  const p = split(r, cl, today);
  const tick = async (s) => {
    try {
      const out = await api.updateChecklistItem(s.id, { status: s.status === 'done' ? 'open' : 'done' });
      setCl((c) => ({ ...c, items: c.items.map((x) => (x.id === s.id ? out.item : x)) })); onChanged?.();
    } catch (e) { toastErr?.(e?.message || 'Could not save'); }
  };
  const S = st?.statement;
  const how = S?.mailboxHandover && <MailboxHandoverSteps upn={S.email} trustees={S.mailboxHandover.delegateTo || []} toastOk={toastOk} toastErr={toastErr} />;
  const settled = [`access ended ${day(r.lastDay)}`, !r.itemsToReturn && 'no company items are out', !r.reportsToMove && 'nobody reports to them'].filter(Boolean).join(', ');
  const total = p.live.length - p.later.length;
  return (
    <Modal title={`Offboarding - ${r.name}`} onClose={onClose} footer={(
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, width: '100%' }}>
        <span style={{ ...muted, flex: 1, textAlign: 'left' }} data-finish-note>Finishes by itself when the last step is ticked.</span>
        <button type="button" className="secondary-btn" onClick={() => { openPersonProfile(r.email); onClose(); }}>Open Profile</button>
        <button type="button" className="secondary-btn">Finish Now...</button>
      </div>)}>
      <div data-off-sheet>
        <div data-off-top>
          <div style={{ fontSize: 15, color: 'var(--ink)' }}>Last day <strong>{day(r.lastDay)}</strong>, {when(r.lastDay, today)}</div>
          <div style={{ ...muted, marginTop: 4 }}>{[r.jobTitle, r.companyName, r.exitTypeLabel].filter(Boolean).join(' - ')}</div>
          <div style={{ marginTop: 18, maxWidth: 520 }}>
            <ProgressTrack value={total ? p.done.length / total : 0} state={p.late.length ? 'overdue' : 'live'} label="Offboarding progress"
              note={<><b>{many(p.now.length, 'step')} left</b>{p.late.length ? `, ${p.late.length} late` : ''} - {p.done.length} done</>} />
          </div>
        </div>
        <div data-off-left>
          <Head title="What Is Left" first />
          {p.now.map((s) => <Step key={s.id} s={s} today={today} onTick={tick} extra={s.key === MAILBOX ? how : null} />)}
        </div>
        <div data-off-done style={{ marginTop: 14 }}>
          <button type="button" onClick={() => setShowDone((x) => !x)} aria-expanded={showDone}
            style={{ border: 'none', background: 'none', padding: 0, font: 'inherit', fontSize: 13, color: 'var(--muted)', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <ChevronDown size={14} style={{ transform: showDone ? 'rotate(180deg)' : 'none' }} /> {many(p.done.length, 'step')} done
          </button>
          {p.later.length > 0 && <span style={{ ...muted, marginLeft: 16 }}>Later, does not hold this open: {p.later.map((s) => `${s.title}, ${day(s.dueDate)}`).join('; ')}</span>}
          {showDone && p.done.map((s) => <Step key={s.id} s={s} today={today} onTick={tick} />)}
        </div>
        {!S ? <SkeletonBlocks count={2} height={50} /> : (<>
          <div data-off-pay>{st.canSeeMoney && <FinalPay st={S} contractor={S.employmentType === 'contractor'} onPdf={async () => { await api.reviewExitStatement(r.employeeId); await api.generateExitStatement(r.employeeId); }} />}</div>
          <div data-off-settled style={{ ...muted, marginTop: 24 }}>Already settled: {settled}.</div>
        </>)}
      </div>
    </Modal>
  );
}

const GRID = { display: 'grid', gridTemplateColumns: 'minmax(220px, 1.2fr) 170px minmax(0, 1.8fr) minmax(200px, 1.1fr)', gap: 24, alignItems: 'center' };

function Row({ r, today, finished, onOpen }) {
  const p = split(r, r.cl, today);
  const who = waitingOn(p.now);
  return (
    <button type="button" data-off-row onClick={onOpen} style={{ ...GRID, width: '100%', textAlign: 'left', border: 'none', borderBottom: '1px solid var(--line)', background: 'none', font: 'inherit', color: 'inherit', padding: '14px 0', cursor: 'pointer' }}>
      <span style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
        <Avatar email={r.email} name={r.name} size={36} card={false} />
        <span style={{ minWidth: 0 }}>
          <span style={{ display: 'block', fontSize: 14, fontWeight: 700 }}>{r.name}</span>
          <span style={{ display: 'block', fontSize: 12, color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{[r.jobTitle, r.companyName].filter(Boolean).join(', ')}</span>
        </span>
      </span>
      <span style={{ fontSize: 13 }}>{day(r.lastDay)}<span style={{ display: 'block', fontSize: 12, color: 'var(--muted)' }}>{when(r.lastDay, today)}</span></span>
      {finished ? <span style={{ fontSize: 13, color: 'var(--muted)', gridColumn: '3 / -1' }}>{r.cl ? `All ${p.done.length} steps done` : 'No checklist was run'}</span> : (<>
        <span style={{ minWidth: 0, fontSize: 13 }}>
          <span style={{ fontWeight: 600 }}>{many(p.now.length, 'step')} left</span>{p.late.length > 0 && <span style={{ color: 'var(--wk-red)', fontWeight: 600 }}>, {p.late.length} late</span>}
          <span style={{ display: 'block', fontSize: 12, color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>Next: {p.now[0]?.title}</span>
        </span>
        <span style={{ fontSize: 13, lineHeight: 1.5 }}>{who.slice(0, 3).map((w) => `${w.name} ${w.n}`).join(', ')}{who.length > 3 ? ` and ${who.length - 3} more` : ''}</span>
      </>)}
    </button>
  );
}

export default function OffboardingTab({ toastOk, toastErr }) {
  const [rows, setRows] = useState(null);
  const [today, setToday] = useState('');
  const [seg, setSeg] = useState('open');
  const [open, setOpen] = useState(null);
  const load = useCallback(async () => {
    const d = await api.exitStatements(true);
    const out = await Promise.all((d.exits || []).map(async (r) => {
      const c = await api.getEmployeeChecklists(r.employeeId).catch(() => null);
      const list = (c?.checklists || c || []).find?.((x) => x.kind === 'offboarding' && x.status !== 'cancelled');
      return { ...r, cl: list || null };
    }));
    setToday(d.today); setRows(out);
  }, []);
  useEffect(() => { load().catch((e) => toastErr?.(e?.message)); }, [load, toastErr]);
  const parts = useMemo(() => {
    const isOpen = (r) => !r.closed && !!r.cl && split(r, r.cl, today).now.length > 0;
    const by = (a, b) => b.lastDay.localeCompare(a.lastDay) || a.name.localeCompare(b.name);
    return { open: (rows || []).filter(isOpen).sort(by), done: (rows || []).filter((r) => !isOpen(r)).sort(by) };
  }, [rows, today]);
  const shown = seg === 'open' ? parts.open : parts.done;
  const sum = parts.open.reduce((a, r) => { const p = split(r, r.cl, today); return { left: a.left + p.now.length, late: a.late + p.late.length }; }, { left: 0, late: 0 });
  return (
    <div className="nx-sheet" data-off-tab>
      <div data-off-bar style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: 16 }}>
        <div className="wk-seg" role="group" aria-label="Offboarding">
          {[['open', 'In Progress'], ['done', 'Finished']].map(([k, l]) => <button key={k} type="button" className={seg === k ? 'on' : undefined} aria-pressed={seg === k} onClick={() => setSeg(k)}>{l}</button>)}
        </div>
        <span data-off-sum style={{ ...muted, flex: 1 }}>{!rows ? '' : seg === 'open' ? <>{many(parts.open.length, 'person', 'people')} with {many(sum.left, 'step')} left{sum.late > 0 && <span style={{ color: 'var(--wk-red)', fontWeight: 600 }}>, {sum.late} late</span>}</> : `${many(parts.done.length, 'person', 'people')} in the last 6 months`}</span>
        <NewButton items={[{ key: 'person', label: 'Offboarding' }]} onPick={() => {}} title="Offboard someone" />
      </div>
      {!rows ? <SkeletonBlocks count={4} height={56} /> : (<>
        <div data-off-head style={{ ...GRID, fontSize: 12, fontWeight: 700, color: 'var(--muted)', paddingBottom: 8, borderBottom: '1px solid var(--line)' }}>
          <span>Person</span><span>Last Day</span><span>{seg === 'open' ? 'What Is Left' : 'How It Ended'}</span><span>{seg === 'open' ? 'Waiting On' : ''}</span>
        </div>
        {shown.map((r) => <Row key={r.employeeId} r={r} today={today} finished={seg === 'done'} onOpen={() => setOpen(r)} />)}
      </>)}
      {open && <Sheet r={open} today={today} onClose={() => setOpen(null)} onChanged={load} toastOk={toastOk} toastErr={toastErr} />}
    </div>
  );
}
