// People > Offboarding (Exits until Neil, 12/28/2026: "Close exit is confusing
// ... it doesn't work and it needs to be improved a lot"). Who is leaving, what
// is left for each and who has it.
//
// The offboarding checklist is the ONE list of what is left. What Nexus knows
// itself (the mailbox, an item still out, the final pay) stands on the step or
// beside the list, never as a second job to tick. An offboarding FINISHES BY
// ITSELF when nothing is left - the rule is the server's (exit_statement.
// standing) and nothing is worked out again here. Finish Now is for the odd
// one that never will. The final pay PDF is optional and nothing waits on it.
//
// A manager (not HR) sees their own direct reports here: the list and the
// steps, ticking only their own - never pay, the package or HR's notes (the
// server checks every row). Server side: routers/exit_statements.py.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Ban, CalendarClock, Check, CheckCircle2, ChevronDown, Circle, ExternalLink, FileText, ListChecks, Play, RefreshCw, RotateCcw, Send, User } from 'lucide-react';
import { api } from '../api';
import { SkeletonBlocks } from './AsyncState';
import { formatDate, formatDateTime } from '../lib/datetime';
import { openNotificationTarget } from '../lib/openTarget';
import { openPersonProfile } from '../lib/personNav';
import { Modal, Avatar } from '../tasks/components';
import { Avatar as PhotoAvatar } from './ShiftScheduleExtras';
import { formatHoursWords } from '../lib/hoursText';
import { dialog } from '../ui/dialog';
import HoldButton from '../ui/HoldButton';
import LoadingButton from '../ui/LoadingButton';
import ProgressTrack from '../ui/ProgressTrack';
import NewButton from './NewButton';
import PersonSearchSelect from './PersonSearchSelect';
import { ensureStepUp, isStepUpRequired } from '../stepup/StepUp';
import { ReturnPendingButtons } from './ReturnPending';
import { ChangeLastDayModal, EXIT_TYPES, MailboxHandoverSteps, OffboardModal, SeparationPackageModal, sayOffboarded } from './HrPersonActions';
import './offboarding.css';

const MAILBOX_STEP = 'OFF-15';    // exit_statement.MAILBOX_STEP
const LICENSE_STEP = 'OFF-20';

const day = (iso) => (iso ? formatDate(`${iso.slice(0, 10)}T12:00:00`) : '-');
const many = (n, one, more) => `${n} ${n === 1 ? one : more || `${one}s`}`;
const money = (n, cur) => {
  // date-ok: money, not a date
  try { return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur || 'USD' }).format(n || 0); }
  catch { return `${(n || 0).toFixed(2)} ${cur || ''}`; }
};
const dayDiff = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
function whenWords(lastDay, today) {
  if (!lastDay || !today) return '';
  const n = dayDiff(today, lastDay);
  if (n > 1) return `in ${n} days`;
  return { 1: 'tomorrow', 0: 'today', '-1': 'yesterday' }[n] || `${-n} days ago`;
}

const Warn = ({ children }) => <div className="nx-off-warn"><AlertTriangle size={14} aria-hidden="true" /><span>{children}</span></div>;

function Head({ title, children }) {
  return <div className="nx-off-head"><h3>{title}</h3>{children}</div>;
}

/** One step: ticked here by HR or by whoever owns it. A press on its name opens what to know about it. */
function Step({ s, today, canEdit, onTick, onSkip, extra }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const done = s.status === 'done';
  const na = s.status === 'na';
  const late = s.status === 'open' && !!s.dueDate && s.dueDate < today;
  const may = canEdit || s.canTick;
  const more = !!(extra || s.hint || s.note || s.details?.length || (canEdit && !done && !na));
  const act = async (fn) => { setBusy(true); try { await fn(); } finally { setBusy(false); } };
  return (
    <div className="nx-off-step" data-step={s.key || s.id}>
      <div className="nx-off-step-line">
        <button type="button" className={`nx-off-tick${done ? ' is-done' : late ? ' is-late' : ''}`} disabled={!may || busy} aria-pressed={done}
          aria-label={`${done || na ? 'Reopen' : 'Mark done'}: ${s.title}`} title={may ? undefined : 'Only HR or its owner can tick this'} onClick={() => act(() => onTick(s))}>
          {done ? <CheckCircle2 size={20} /> : na ? <Ban size={18} /> : <Circle size={20} />}
        </button>
        {more ? (
          <button type="button" className={`nx-off-name${done || na ? ' is-done' : ''}`} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            <span>{s.title}</span><ChevronDown size={14} aria-hidden="true" />
          </button>
        ) : <span className={`nx-off-name${done || na ? ' is-done' : ''}`}>{s.title}</span>}
        <span className="nx-off-owner">
          <Avatar email={s.ownerEmail} name={s.ownerName} size={22} card={false} />
          <span>{s.ownerName || 'Nobody yet'}</span>
        </span>
        <span className={`nx-off-due${late ? ' is-late' : ''}`}>
          {done ? `Done ${s.doneAt ? formatDate(s.doneAt) : ''}` : na ? 'Does not apply' : late ? `${many(dayDiff(s.dueDate, today), 'day')} late`
            : !s.dueDate ? 'No date' : s.dueDate === today ? 'Due today' : `Due ${day(s.dueDate)}`}
        </span>
      </div>
      {open && (
        <div className="nx-off-more">
          {s.hint && <p>{s.hint}</p>}
          {s.details?.length > 0 && !done && <p>Still open: {s.details.join(', ')}</p>}
          {s.note && <p>{na ? 'Why it does not apply: ' : 'Note: '}{s.note}</p>}
          {extra}
          {canEdit && !done && !na && <button type="button" className="pr-quiet" disabled={busy} onClick={() => act(() => onSkip(s))}>Does Not Apply</button>}
        </div>
      )}
    </div>
  );
}

/** What payroll pays from, one row each. */
function FinalPay({ d, onSaved, toastOk, toastErr, onLeave }) {
  const st = d.statement, rv = d.review || {};
  const contractor = st.employmentType === 'contractor';
  const ts = st.timesheet || {}, fp = st.finalPay, lv = st.leave || {};
  const rows = [];
  if (!contractor) {
    if (ts.periodStart) {
      rows.push([`Hours ${day(ts.periodStart)} to ${day(ts.periodEnd)}`, ts.finalized ? 'Time Sheet finalized' : `Time Sheet: ${ts.statusLabel}`, fp ? money(fp.grossPay, fp.currency) : '-', !ts.finalized]);
      (ts.earlierOpen || []).forEach((p) => rows.push([`Hours ${day(p.periodStart)} to ${day(p.periodEnd)}`, 'Earlier Time Sheet not finalized', '', true]));
      if (fp?.advanceRepayment) rows.push(['Salary advance taken from these hours', `Leaves ${money(fp.netPay, fp.currency)}`, `-${money(fp.advanceRepayment, fp.currency)}`]);
    } else rows.push(['Hours', ts.statusLabel || 'No Time Sheet', '']);
    (lv.payouts || []).forEach((p) => rows.push(['Unused vacation, owed by law', `${formatHoursWords(p.hours)}${p.rate ? ` at ${money(p.rate, p.currency)} an hour` : ''}${p.dueOn ? `, due ${day(p.dueOn)}` : ''}`, p.amount !== undefined ? money(p.amount, p.currency) : '-']));
    if (!lv.live && lv.payoutLaw) rows.push(['Unused vacation, owed by law', 'Not worked out - no leave balance in Nexus', '', true]);
  }
  (st.reimbursements?.owed || []).forEach((r) => rows.push([`Reimbursement: ${r.item}`, 'Approved, not paid yet', r.amount !== undefined ? money(r.amount, r.currency) : '-']));
  (st.advances?.toRecover || []).filter((a) => a.balance === undefined || a.balance > 0).forEach((a) => rows.push(['Salary advance to take back', `Paid out ${day(a.paidOn)}`, a.balance !== undefined ? `-${money(a.balance, a.currency)}` : '-']));
  const waiting = [st.reimbursements?.openCount > 0 && `${many(st.reimbursements.openCount, 'reimbursement')} still waiting for approval`,
    st.advances?.notPaidOutCount > 0 && `${many(st.advances.notPaidOutCount, 'salary advance')} asked for but never paid out - cancel ${st.advances.notPaidOutCount === 1 ? 'it' : 'them'} before the final pay`].filter(Boolean);
  const openSheet = () => {
    openNotificationTarget(ts.link);
    window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: ts.link.view, sub: ts.link.sub } }));
    onLeave();
  };
  // The final pay PDF is a pay paper: the server may ask for a fresh Microsoft
  // sign-in first (a 403 "stepup_required"). As People > Documents does:
  // confirm it is them, then open it again - once (People review, 12/29/2026).
  const openPdf = async (checked = false) => {
    try { const r = await api.getDocUrl(rv.documentId); if (r?.url) window.open(r.url, '_blank', 'noopener'); }
    catch (e) {
      if (!isStepUpRequired(e)) { toastErr?.(e?.message || 'Could not open the PDF'); return; }
      const up = checked ? { ok: false } : await ensureStepUp();
      if (up.ok) { await openPdf(true); return; }
      // `redirecting`: the page is on its way to Microsoft - nothing failed.
      if (!up.cancelled && !up.redirecting) toastErr?.('Identity check did not complete.');
    }
  };
  const save = async () => {
    try { await api.generateExitStatement(st.employeeId, d.figures); toastOk?.('Final pay saved as a PDF in their documents.'); await onSaved(); return true; }
    catch (e) { toastErr?.(e?.message || 'Could not save the PDF'); await onSaved(); return false; }
  };
  const retry = async () => {
    try { await api.retryExitEgnyte(st.employeeId); toastOk?.('Copied to Egnyte.'); await onSaved(); return true; }
    catch (e) { toastErr?.(e?.message || 'Could not copy it'); return false; }
  };
  // California 2027 policy: the payout goes on their vacation record.
  const owed = st.stage === 'Left' && (lv.payouts || []).find((p) => p.dueOn && p.hours > 0);
  const vacationPaid = async () => { await api.caVacationPaid(st.email); toastOk?.('Vacation payout recorded.'); await onSaved(); };
  const saved = !!rv.documentId && !!rv.generatedAt;
  return (
    <section data-off-pay>
      <Head title="Final Pay">
        {!contractor && ts.link && <button type="button" className="pr-quiet" onClick={openSheet}><ExternalLink size={13} aria-hidden="true" /> Open Time Sheet</button>}
      </Head>
      {contractor && <p className="nx-off-quiet">A contractor is paid by their last invoice{rows.length ? '. These are still open with them:' : ', so there is no final pay to work out.'}</p>}
      {rows.map((r, i) => (
        <div key={i} className="nx-off-pay"><span>{r[0]}</span><span className={r[3] ? 'is-open' : undefined}>{r[1]}</span><b>{r[2]}</b></div>
      ))}
      {owed && !owed.estimate && (
        <div className="nx-off-foot">
          <span className="nx-off-quiet">Once payroll has paid the vacation, record it. Their balance goes to zero for good.</span>
          <HoldButton label="Record Vacation Paid" doneLabel="Recorded" icon={Check} onConfirm={vacationPaid} />
        </div>
      )}
      {waiting.map((w) => <p key={w} className="nx-off-quiet">{w}.</p>)}
      {rv.egnyteFailed && <Warn>The PDF is in their documents in Nexus, but the Egnyte copy failed: {rv.egnyteError}</Warn>}
      {(!contractor || rows.length > 0) && rv.status !== 'closed' && (
        <div className="nx-off-foot">
          <span className="nx-off-quiet">
            {!saved ? 'For payroll to pay from - Nexus does not run the pay itself. Saving a PDF is optional.'
              : rv.reviewStale ? 'The figures changed since the PDF was saved.' : `PDF saved ${formatDate(rv.generatedAt)}${rv.reviewedByName ? ` by ${rv.reviewedByName}` : ''}.`}
          </span>
          {rv.egnyteFailed && <LoadingButton className="secondary-btn" onClick={retry} busyLabel="Copying…" doneLabel="Copied"><RefreshCw size={13} aria-hidden="true" /> Retry Egnyte</LoadingButton>}
          {saved && <button type="button" className="secondary-btn" onClick={() => openPdf()}><FileText size={13} aria-hidden="true" /> Open PDF</button>}
          {(!saved || rv.reviewStale) && <LoadingButton className="secondary-btn" onClick={save} busyLabel="Saving…" doneLabel="Saved">{saved ? 'Save Again' : 'Save As PDF'}</LoadingButton>}
        </div>
      )}
    </section>
  );
}

/** Nobody started one: start it here, dated from their last day. */
function StartChecklist({ row, onStarted, toastErr }) {
  const [type, setType] = useState(row.exitType || '');
  const go = async () => {
    try { await api.startChecklist(row.employeeId, { kind: 'offboarding', anchor_date: row.lastDay, exit_type: type }); await onStarted(); return true; }
    catch (e) { toastErr?.(e?.message || 'Could not start the checklist.'); return false; }
  };
  return (
    <div className="nx-off-foot">
      {!row.exitType && (
        <select className="form-input" aria-label="Why they left" value={type} onChange={(e) => setType(e.target.value)} style={{ width: 230, fontSize: 13 }}>
          <option value="">Why they left...</option>
          {EXIT_TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
      )}
      <LoadingButton className="secondary-btn" disabled={!type} onClick={go} busyLabel="Starting…" doneLabel="Started"><Play size={13} aria-hidden="true" /> Start Checklist</LoadingButton>
    </div>
  );
}

/** One person's offboarding: what is left, then what payroll needs, then what is settled. */
function OffboardingSheet({ row, today, onClose, onChanged, toastOk, toastErr }) {
  const [d, setD] = useState(null);
  const [err, setErr] = useState('');
  const [showDone, setShowDone] = useState(false);
  const [showActivity, setShowActivity] = useState(false);
  const [modal, setModal] = useState('');            // 'lastday' | 'package'
  const load = useCallback(() => api.exitStatement(row.employeeId)
    .then((x) => { setD(x); setErr(''); })
    .catch((e) => setErr(e?.message || 'Could not load this offboarding')), [row.employeeId]);
  useEffect(() => { load(); }, [load]);
  const reload = async () => { await load(); onChanged?.(); };

  const tr = d?.tracker?.employeeId ? d.tracker : row;
  const st = d?.statement;
  const canEdit = !!d?.canEdit;
  const canMoney = !!d?.canSeeMoney;
  const rv = d?.review || {};
  const first = row.firstName || row.name;
  const person = { id: row.employeeId, firstName: row.firstName || row.name, lastName: row.lastName || '', workEmail: row.email };
  const steps = d?.checklist?.steps || [];
  const open = steps.filter((s) => s.status === 'open').sort((a, b) => (a.dueDate || '9').localeCompare(b.dueDate || '9'));
  const left = open.filter((s) => !s.later);
  const later = open.filter((s) => s.later);
  const settledSteps = steps.filter((s) => s.status !== 'open');
  const mbx = st?.mailboxHandover;
  const n = tr.steps || { total: 0, done: 0, left: 0, late: 0 };

  const patch = async (s, body) => {
    try { await api.updateChecklistItem(s.id, body); await reload(); }
    catch (e) { toastErr?.(e?.message || 'Could not save'); }
  };
  // The mailbox step IS the mailbox handover: ticking it here says so to
  // Nexus, which then lets the license go - so that one asks first.
  const mailbox = async (done) => {
    const say = async () => { await api.exitMailboxHandover(row.employeeId, done); };
    if (done && mbx.releases && !mbx.releasedAt) {
      await dialog.confirm(`Is ${first}'s mailbox already shared in Exchange? Nexus releases their license next, and a mailbox that was not converted would be deleted with it.`, {
        title: 'Mailbox Is Shared?', hold: true, confirmText: 'It Is Shared', doneText: 'Done', holdIcon: CheckCircle2, danger: false,
        onConfirm: async () => { try { await say(); } catch (e) { throw new Error(e?.message || 'Could not save', { cause: e }); } },
      });
    } else {
      try { await say(); } catch (e) { toastErr?.(e?.message || 'Could not save'); }
    }
    await reload();
  };
  const tick = (s) => {
    const done = s.status === 'open';
    if (s.key === MAILBOX_STEP && mbx && canEdit) return mailbox(done);
    return patch(s, { status: done ? 'done' : 'open' });
  };
  const skip = async (s) => {
    const why = await dialog.prompt(`Why does "${s.title}" not apply?`, { title: 'Does Not Apply', required: true, placeholder: 'e.g. No severance was offered' });
    if (why) await patch(s, { status: 'na', note: why });
  };
  const finish = async () => {
    const openWords = [n.left > 0 && `${many(n.left, 'step')} still open`, ...(tr.facts || []).map((f) => f.label)].filter(Boolean).join(', ');
    const note = await dialog.prompt(`${openWords ? `Still open: ${openWords}. ` : ''}${n.left > 0 ? `Finishing cancels the open steps - their tasks go to the Recycle Bin. ` : ''}Reopen brings it back.`,
      { title: `Finish ${first}'s Offboarding`, required: true, minLength: 3, placeholder: 'Why it is finished', confirmText: 'Finish Now' });
    if (!note) return;
    try { await api.closeExitStatement(row.employeeId, note); toastOk?.(`${first}'s offboarding is finished.`); onChanged?.(); onClose(); }
    catch (e) { toastErr?.(e?.message || 'Could not finish it.'); }
  };
  const reopen = async () => {
    try { await api.reopenExitStatement(row.employeeId); toastOk?.(`${first}'s offboarding is open again.`); await reload(); return true; }
    catch (e) { toastErr?.(e?.message || 'Could not reopen it.'); return false; }
  };
  const settleItem = (x) => async (outcome, body) => {
    await api.exitItemOutcome(row.employeeId, x.rowKind, x.rowId, outcome, body);
    toastOk?.(outcome === 'lost' ? `${x.name} marked Lost.` : `${x.name} received.`);
  };

  const how = mbx && <MailboxHandoverSteps upn={st.email} trustees={mbx.delegateTo || []} toastOk={toastOk} toastErr={toastErr} />;
  const licenseWords = mbx && (mbx.releasedAt ? `License ${mbx.released || 'released'} and the account renamed ${formatDate(mbx.releasedAt)}.`
    : mbx.releases ? 'Nexus does this by itself once the mailbox is shared - it checks every hour and ticks this step.' : '');
  const extraOf = (s) => (s.key === MAILBOX_STEP ? how : s.key === LICENSE_STEP && licenseWords ? <p>{licenseWords}</p> : null);
  const held = st?.items?.held || [];
  const pkg = tr.package || {};
  const showPackage = st && (st.packageReady || !['none', undefined].includes(pkg.state));
  const canSend = canEdit && st?.packageReady && ['none', 'declined'].includes(pkg.state);
  const settled = st && [st.stage === 'Left' && !(st.issues || []).length && `access ended ${day(st.lastDay)}`, !held.length && 'no company items are out',
    !tr.reportsToMove && 'nobody reports to them', pkg.state === 'signed' && 'the separation package is signed'].filter(Boolean).join(', ');
  const footNote = !d ? '' : tr.finishedByHand ? `Finished by hand${rv.closedAt ? ` ${formatDate(rv.closedAt)}` : ''}.` : tr.finished ? 'Finished - nothing is left.'
    : tr.scheduled ? 'Finishes by itself after their last day, once the last step is ticked.' : n.left > 0 ? 'Finishes by itself when the last step is ticked.' : 'Still open for what is listed above.';

  const footer = d && (
    <div className="nx-off-sheetfoot">
      <span className="nx-off-quiet" data-finish-note>{footNote}</span>
      {canEdit && tr.hasChecklist && row.email && <button type="button" className="secondary-btn" onClick={() => { openPersonProfile(row.email, 'checklist'); onClose(); }}><ListChecks size={13} aria-hidden="true" /> Full Checklist</button>}
      {!d.managerView && row.email && <button type="button" className="secondary-btn" onClick={() => { openPersonProfile(row.email); onClose(); }}><User size={13} aria-hidden="true" /> Open Profile</button>}
      {canEdit && canMoney && !tr.finished && !tr.scheduled && <button type="button" className="secondary-btn" onClick={finish}>Finish Now...</button>}
      {canEdit && canMoney && tr.canReopen && <LoadingButton className="secondary-btn" onClick={reopen} busyLabel="Reopening…" doneLabel="Reopened"><RotateCcw size={13} aria-hidden="true" /> Reopen</LoadingButton>}
    </div>);

  return (
    <Modal title={`Offboarding - ${row.name}`} onClose={onClose} footer={footer} noguard>
      {err ? <div role="alert" className="nx-off-err">{err} <button type="button" className="secondary-btn" onClick={() => { setErr(''); load(); }}>Try Again</button></div>
        : !d ? <SkeletonBlocks count={5} height={48} /> : (
          <div className="nx-off" data-off-sheet>
            <div data-off-top>
              <div className="nx-off-last">
                <span>Last day <strong>{day(tr.lastDay)}</strong>, {whenWords(tr.lastDay, today)}</span>
                {canEdit && tr.scheduled && <button type="button" className="pr-quiet" onClick={() => setModal('lastday')}><CalendarClock size={13} aria-hidden="true" /> Change Last Day</button>}
              </div>
              <div className="nx-off-quiet">{[tr.jobTitle, tr.companyName, tr.exitTypeLabel].filter(Boolean).join(' - ')}</div>
              {tr.hasChecklist && (
                <div className="nx-off-track">
                  <ProgressTrack value={n.total ? n.done / n.total : 1} state={tr.finished ? 'done' : n.late ? 'overdue' : 'live'} label="Offboarding progress"
                    note={n.left ? <><b>{many(n.left, 'step')} left</b>{n.late ? `, ${n.late} late` : ''} - {n.done} done</> : <b>{many(n.done, 'step')} done</b>} />
                </div>
              )}
              {(st?.issues || []).map((x) => <Warn key={x.code}>{x.message}</Warn>)}
              {mbx?.releaseError && <Warn>The license or the name could not be changed in Microsoft 365: {mbx.releaseError}</Warn>}
            </div>

            {tr.hasChecklist ? (
              <section data-off-left>
                {left.length > 0 && <Head title="What Is Left" />}
                {left.map((s) => <Step key={s.id} s={s} today={today} canEdit={canEdit} onTick={tick} onSkip={skip} extra={extraOf(s)} />)}
                <div className="nx-off-done" data-off-done>
                  {settledSteps.length > 0 && (
                    <button type="button" className="pr-quiet" aria-expanded={showDone} onClick={() => setShowDone((v) => !v)}>
                      <ChevronDown size={14} aria-hidden="true" style={{ transform: showDone ? 'rotate(180deg)' : 'none' }} /> {showDone ? 'Hide' : 'Show'} {many(settledSteps.length, 'finished step')}
                    </button>
                  )}
                  {later.length > 0 && <span className="nx-off-quiet">Later, does not hold this open: {later.map((s) => `${s.title}, ${day(s.dueDate)}`).join('; ')}</span>}
                </div>
                {showDone && settledSteps.map((s) => <Step key={s.id} s={s} today={today} canEdit={canEdit} onTick={tick} onSkip={skip} extra={extraOf(s)} />)}
              </section>
            ) : (
              <section data-off-left>
                <Head title="What Is Left" />
                <p className="nx-off-quiet">{tr.finishedByHand ? 'Finished by hand, so the steps left were canceled.' : tr.finished ? `${tr.how}.` : 'No offboarding checklist was started for them.'}</p>
                {canEdit && !tr.finishedByHand && <StartChecklist row={tr} onStarted={reload} toastErr={toastErr} />}
              </section>
            )}

            {/* A company whose own steps leave the mailbox out still has it to do. */}
            {mbx?.pending && tr.hasChecklist && !steps.some((s) => s.key === MAILBOX_STEP) && (
              <section><Head title="Mailbox" />{how}{canEdit && <div className="nx-off-foot"><button type="button" className="secondary-btn" onClick={() => mailbox(true)}>Mailbox Is Done</button></div>}</section>
            )}

            {held.length > 0 && (
              <section data-off-items>
                <Head title="Company Items" />
                {held.map((x) => (
                  <div key={`${x.itemId}-${x.rowId}`} className="nx-off-item">
                    <span>{x.name}{x.serial ? <small>{x.serial}</small> : null}</span>
                    {x.returnPending && x.rowId && canEdit ? <ReturnPendingButtons item={x} holder={row.name} settle={settleItem(x)} onDone={reload} toastErr={toastErr} />
                      : <span className="nx-off-quiet">{x.returnPending ? 'Return Pending' : 'Still with them'}</span>}
                  </div>
                ))}
              </section>
            )}

            {st && tr.reportsToMove > 0 && (
              <section>
                <Head title="Who Reports To Them" />
                <p className="nx-off-quiet">{tr.scheduled ? `${many(tr.reportsToMove, 'person reports', 'people report')} to them. They move to the manager picked on Offboard once ${first} has left.`
                  : `${many(tr.reportsToMove, 'person still reports', 'people still report')} to them - change their Reports To in People.`}</p>
              </section>
            )}

            {showPackage && (
              <section>
                <Head title="Separation Package">
                  {canSend && <button type="button" className="pr-quiet" onClick={() => setModal('package')}><Send size={13} aria-hidden="true" /> {pkg.state === 'declined' ? 'Send Again' : 'Send'}</button>}
                </Head>
                <p className="nx-off-quiet">{{ none: 'Not sent.', declined: 'They declined it.', review: 'Waiting for HR to check it - open their profile to review and send it.',
                  waiting_person: `With ${first} to sign first; the company signs after.`, waiting_company: 'They signed. The company signs now, from their profile.',
                  signed: 'Signed by everyone and filed with their documents.' }[pkg.state]}</p>
              </section>
            )}

            {st && canMoney && <FinalPay d={d} onSaved={reload} toastOk={toastOk} toastErr={toastErr} onLeave={onClose} />}
            {st && !canMoney && <p className="nx-off-quiet nx-off-gap">The final pay figures need Pay &amp; Benefits access.</p>}
            {settled && <p className="nx-off-quiet nx-off-gap" data-off-settled>Already settled: {settled}.</p>}
            {canMoney && (rv.history || []).length > 0 && (
              <div className="nx-off-gap">
                <button type="button" className="pr-quiet" aria-expanded={showActivity} onClick={() => setShowActivity((v) => !v)}>{showActivity ? 'Hide Activity' : 'Show Activity'}</button>
                {showActivity && <ul className="nx-off-log">{rv.history.slice().reverse().slice(0, 20).map((h, i) => (
                  <li key={i}>{formatDateTime(h.at)} - {h.note || h.action.replace(/_/g, ' ')}{h.byName ? ` (${h.byName})` : ''}</li>))}</ul>}
              </div>
            )}
          </div>
        )}
      {modal === 'lastday' && <ChangeLastDayModal employee={person} current={tr.lastDay} toastErr={toastErr} onClose={() => setModal('')}
        onDone={(ev) => { setModal(''); toastOk?.(ev.applyStatus === 'applied' ? `${first} is offboarded.` : `Last day moved to ${day(ev.effectiveDate)}.`); reload(); }} />}
      {modal === 'package' && <SeparationPackageModal employee={person} toastErr={toastErr} onClose={() => setModal('')}
        onSent={() => { setModal(''); toastOk?.('Separation package sent - they sign first.'); reload(); }} />}
    </Modal>
  );
}

/** One person on the list. */
function Row({ r, today, onOpen }) {
  const n = r.steps || {};
  const facts = r.facts || [];
  const who = r.waitingOn || [];
  return (
    <button type="button" className="nx-off-row" data-off-row onClick={onOpen}>
      <span className="nx-off-who">
        <PhotoAvatar name={r.name} photoUrl={r.photoUrl} size={36} />
        <span><b>{r.name}</b><small>{[r.jobTitle, r.companyName].filter(Boolean).join(', ') || '-'}</small></span>
      </span>
      <span className="nx-off-when">{day(r.lastDay)}<small className={r.scheduled ? 'is-ahead' : undefined}>{whenWords(r.lastDay, today)}</small></span>
      {r.finished ? <span className="nx-off-how">{r.how}</span> : (<>
        <span className="nx-off-left">
          <span>
            {n.left > 0 && <b>{many(n.left, 'step')} left</b>}{n.late > 0 && <b className="is-late">, {n.late} late</b>}
            {!r.hasChecklist && <b>No checklist yet</b>}
            {facts.map((f, i) => <span key={f.key} className="is-owed">{i || n.left > 0 || !r.hasChecklist ? ', ' : ''}{f.label}</span>)}
            {r.hasChecklist && !n.left && !facts.length && <b>Every step done</b>}
          </span>
          {r.next && <small>Next: {r.next}</small>}
        </span>
        <span className="nx-off-names">{who.slice(0, 3).map((w) => `${w.name} (${w.steps})`).join(', ')}{who.length > 3 ? ` and ${who.length - 3} more` : ''}{!who.length && (r.hasChecklist ? '-' : 'HR')}</span>
      </>)}
    </button>
  );
}

export default function OffboardingTab({ employees = [], entityName, onPeopleChanged, toastOk, toastErr }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [seg, setSeg] = useState('open');            // 'open' | 'done'
  const [openRow, setOpenRow] = useState(null);
  const [picking, setPicking] = useState(false);
  const [leaver, setLeaver] = useState(null);
  const load = useCallback(() => api.exitStatements(true)
    .then((d) => { setData(d || { exits: [] }); setErr(''); })
    .catch((e) => { setData(null); setErr(e?.message || 'Could not load them'); }), []);
  useEffect(() => { load(); }, [load]);
  const rows = data?.exits, today = data?.today || '';
  const parts = useMemo(() => ({ open: (rows || []).filter((r) => !r.finished), done: (rows || []).filter((r) => r.finished) }), [rows]);
  const shown = parts[seg];
  const sum = parts.open.reduce((a, r) => ({ left: a.left + (r.steps?.left || 0), late: a.late + (r.steps?.late || 0) }), { left: 0, late: 0 });
  // Whoever still works here and is not on their way out already.
  const pickable = useMemo(() => {
    const going = new Set((rows || []).filter((r) => r.scheduled).map((r) => r.employeeId));
    return employees.filter((e) => e.status !== 'offboarded' && !going.has(e.id))
      .map((e) => ({ email: (e.workEmail || e.id).toLowerCase(), name: [e.firstName, e.lastName].filter(Boolean).join(' ') || e.workEmail, title: e.jobTitle, photoUrl: e.photoUrl, e }));
  }, [employees, rows]);

  return (
    <div className="nx-sheet nx-off-tab" data-off-tab>
      {/* The tab is named in the module bar (Neil, 11/06/2026) - no second title here. */}
      <div className="nx-off-bar" data-off-bar>
        <div className="wk-seg" role="group" aria-label="Offboarding">
          {[['open', 'In Progress'], ['done', 'Finished']].map(([k, l]) => (
            <button key={k} type="button" className={seg === k ? 'on' : undefined} aria-pressed={seg === k} onClick={() => setSeg(k)}>{l}</button>
          ))}
        </div>
        <span className="nx-off-quiet" data-off-sum>
          {!rows ? '' : seg === 'done' ? `${many(parts.done.length, 'person', 'people')} in the last 6 months`
            : parts.open.length > 0 && <><span>{many(parts.open.length, 'person', 'people')}{sum.left > 0 ? `, ${many(sum.left, 'step')} left` : ''}</span>{sum.late > 0 && <b className="is-late">, {sum.late} late</b>}</>}
        </span>
        {data?.canEdit && <NewButton items={[{ key: 'offboarding', label: 'Offboarding' }]} onPick={() => setPicking(true)} title="Offboard someone" testId="offboarding-new" />}
      </div>
      {err ? (
        <div role="alert" className="nx-off-err"><AlertTriangle size={14} aria-hidden="true" /> Could not load who is leaving: {err}
          <button type="button" className="secondary-btn" onClick={() => { setErr(''); load(); }}>Try Again</button></div>
      ) : !rows ? <SkeletonBlocks count={4} height={56} />
        : shown.length === 0 ? <p className="nx-off-quiet">{seg === 'done' ? 'Nobody has finished in the last 6 months.' : 'Nothing is left to do for anyone who is leaving.'}</p> : (
          <div className={`nx-off-list${seg === 'done' ? ' is-done' : ''}`}>
            <div className="nx-off-row nx-off-cols" aria-hidden="true"><span>Person</span><span>Last Day</span><span>{seg === 'done' ? 'How It Ended' : 'What Is Left'}</span>{seg === 'open' && <span>Waiting On</span>}</div>
            {shown.map((r) => <Row key={r.employeeId} r={r} today={today} onOpen={() => setOpenRow(r)} />)}
          </div>
        )}
      {openRow && <OffboardingSheet row={openRow} today={today} onClose={() => setOpenRow(null)} onChanged={load} toastOk={toastOk} toastErr={toastErr} />}
      {picking && (
        <Modal title="Offboard Someone" placement="center" width={460} onClose={() => setPicking(false)} noguard>
          <p className="nx-off-quiet" style={{ marginTop: 0 }}>Who is leaving? The next step asks for their last day, and nothing happens until you confirm it.</p>
          <PersonSearchSelect groups={[{ label: 'People', people: pickable }]} placeholder="Pick a person"
            onPick={(em) => { const hit = pickable.find((p) => p.email === em); if (hit) { setPicking(false); setLeaver(hit.e); } }} />
        </Modal>
      )}
      {leaver && <OffboardModal employee={leaver} companyName={entityName?.(leaver.company) || ''} toastErr={toastErr} onClose={() => setLeaver(null)}
        onSent={(ev) => { sayOffboarded(leaver, ev, toastOk, toastErr); setLeaver(null); load(); onPeopleChanged?.(); if (ev.status === 'review' || ev.senderPartyId) openPersonProfile(leaver.workEmail); }} />}
    </div>
  );
}
