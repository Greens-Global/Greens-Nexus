// Paid leave balances (Neil / Charmi call, Oct 19 2026) - the rules live in
// backend/leave_balances.py. Two surfaces:
//   LeaveBalanceCard   - an employee's own vacation and sick time (Workday >
//                        Time Off), plus balanceFor() for the request form.
//   LeaveBalancesAdmin - People > Time > Time Off (HR; it was People > Leave
//                        until Oct 27 2026): the start date, the one-time import of
//                        the QuickBooks balances, everyone's balance, a
//                        person's policy, corrections, and the policies.
import { useCallback, useEffect, useState } from 'react';
import { CalendarClock, ChevronDown, ChevronRight, Plus, RefreshCw, Search, Upload, X } from 'lucide-react';
import { api } from '../api';
import { formatDate, formatDateTime } from '../lib/datetime';
import { formatHoursWords, parseHours } from '../lib/hoursText';
import { DateField } from '../tasks/components';
import { SkeletonBlocks, Spinner } from './AsyncState';
import SaveRow from './SaveRow';
import { useDraft } from '../lib/useDraft';
import { useGroupDirty } from '../lib/groupDirty';
import { showsZero } from '../lib/numberText';
import { caLine, CaRecordDialog } from './CaliforniaVacation';
import { HoursBox, HoursReading } from './HoursBox';

// Which balance a leave type draws from - the same rule as the server's
// leave_balances.bucket_of (sick and personal are one balance). Phase 1D:
// with a balance payload, each extra type's drawFromReasons checks first -
// a request whose type matches one draws from that type's bucket; the
// keyword matching stays the fallback for the built-in two.
export function bucketOf(name, balance) {
  const n = String(name || '').trim().toLowerCase();
  if (!n) return '';
  for (const t of balance?.extraTypes || []) {
    const reasons = (t?.drawFromReasons || []).map(r => String(r || '').trim().toLowerCase());
    if (t?.id && reasons.some(r => r && n.includes(r))) return t.id;
  }
  if (/vacation|pto|paid time off|annual/.test(n)) return 'vacation';
  if (/sick|personal|medical/.test(n)) return 'sick';
  return '';
}

const day = (d) => (d ? formatDate(`${String(d).slice(0, 10)}T12:00:00`) : '');
const round = (n) => Math.round((Number(n) || 0) * 100) / 100;

// "12h 30m" (hours and minutes, never "12.5 h" - Neil, 11/04/2026), or
// "2 days" on a policy kept in days (India salaried).
export function fmtLeave(hours, policy) {
  const h = Number(hours) || 0;
  if (policy?.unit === 'days') {
    const d = round(h / (Number(policy.hoursPerDay) || 8));
    return `${d} day${d === 1 ? '' : 's'}`;
  }
  return formatHoursWords(h);
}

const LABEL = { vacation: 'Vacation', sick: 'Sick / Personal' };

// Phase 1D: one line for the HR table - the extra types that carry a
// balance right now ("Bereavement 24 h · Floating Holiday 16 h").
function extrasSummary(b, policy) {
  const parts = (b?.extraTypes || [])
    .filter(t => t && t.method !== 'tracked_only' && t.method !== 'none'
      && ((t.available || 0) !== 0 || (t.upcoming || 0) > 0 || (t.pending || 0) > 0))
    .map(t => `${t.name} ${fmtLeave(t.available, policy)}`);
  return parts.join(' · ');
}

// Phase 1D: bucket -> display name, the built-in two plus the person's
// extra types (ledger lines and the Adjust picker).
function bucketNames(b) {
  return { ...LABEL, ...Object.fromEntries((b?.extraTypes || []).map(t => [t.id, t.name])) };
}

const KIND = { opening: 'Opening Balance', accrual: 'Earned', used: 'Used', adjust: 'Adjustment',
  expire: 'Expired At Year End', carryover: 'Carried Over' };

// What the year end does to a bucket (leave_year_end.py, Oct 27 2026): Use
// It Or Lose It by default; California vacation never expires.
function yearEndHint(b, bucket, policy) {
  const y = b?.yearEnd?.[bucket];
  if (!y) return bucket === 'sick' ? `Use by ${day(b?.sick?.expiresOn)} - it doesn't carry over.` : '';
  if (y.exempt) return 'Unused time carries over.';
  if (y.effectiveMode === 'carry_all') return 'Unused time carries over.';
  if (y.effectiveMode === 'carry_cap') return `Up to ${fmtLeave(y.capHours, policy)} carries past ${day(y.nextClosing)}; the rest expires.`;
  return `Use by ${day(y.nextClosing)} - unused time expires.`;
}

function bucketHint(b, bucket, policy) {
  const x = b?.[bucket];
  if (!x) return '';
  if (bucket === 'sick') {
    if (x.method === 'none') return 'Not part of your policy.';
    if (!x.eligible && x.eligibleOn) return `Starts ${day(x.eligibleOn)}.`;
    return yearEndHint(b, 'sick', policy);
  }
  if (x.method === 'none') return 'Not part of your policy.';
  const end = yearEndHint(b, 'vacation', policy);
  if (x.method === 'per_hour') {
    if (x.accrualPerHour > 0) return `You earn ${round(x.accrualPerHour * 60)} min for every hour you work. ${end}`.trim();
    return x.next?.date ? `You start earning on ${day(x.next.date)}.` : 'You start earning after your first year.';
  }
  if (x.next?.date) return `${fmtLeave(x.next.hours, policy)} added on ${day(x.next.date)}. ${end}`.trim();
  return end;
}

// The vacation rate and why (11/20/2026, Charmi: balances did not match
// QuickBooks - QuickBooks keeps a typed rate, the policy moves on the
// anniversary): "80h a year since 10/20/2026".
export function rateLine(x, policy) {
  if (!x || x.method === 'none' || !x.method) return '-';
  if (x.method === 'per_hour') {
    if (x.hoursPerYear > 0) return `${x.hoursPerYear}h a year${x.tierSince ? ` since ${day(x.tierSince)}` : ''}`;
    return x.next?.date ? `Starts ${day(x.next.date)}` : '-';
  }
  return x.next?.date ? `${fmtLeave(x.next.hours, policy)} on ${day(x.next.date)}` : '-';
}

// Closed pay periods not finalized (11/20/2026: a vacation day missing from a balance):
// their hours are not in the balance yet, and the row says so.
export function openPeriodsLine(periods) {
  const list = periods || [];
  if (!list.length) return '';
  const first = `${day(list[0].start)} - ${day(list[0].end)} Not Finalized`;
  return list.length > 1 ? `${first} and ${list.length - 1} more` : first;
}

// ── Employee ────────────────────────────────────────────────────────────────

export function useMyLeaveBalance() {
  const [bal, setBal] = useState(null);
  // A failed load says so, with Retry - it used to read as "not set up" and
  // the card vanished (12/29/2026). A balance already on screen stays.
  const load = useCallback(() => {
    api.leaveMyBalance().then(setBal)
      .catch(() => setBal(b => (b?.live ? b : { live: false, retry: () => { setBal(null); load(); } })));
  }, []);
  useEffect(() => { load(); }, [load]);
  return [bal, load];
}

// An employee's own balances (Neil, 12/01/2026: "shown very poorly ...
// simplify it further"): ONE look on Workday's Overview and its Time Off
// tab - a row per balance, the name, the figure and at most one quiet line,
// hairlines between. No tiles, no eyebrows, no policy name, no hint lines
// (Neil, 11/02/2026). The figure is what the person can still TAKE: the
// balance less approved time off not yet taken - the same number
// RequestBalanceHint checks a request against. `requests` (the person's own
// time-off requests) names the booked days; `history` adds the folded
// ledger (Time Off tab only); `onRequest` puts Request beside the title.
const BAL_ROW = { display: 'grid', gridTemplateColumns: 'minmax(0,1fr) auto', columnGap: 16, padding: '12px 0', borderTop: '1px solid var(--line)' };
const ROW_NAME = { fontSize: 14, fontWeight: 600, color: 'var(--ink)' };
const ROW_FIG = { fontSize: 18, fontWeight: 600, color: 'var(--ink)', whiteSpace: 'nowrap', textAlign: 'right', fontVariantNumeric: 'tabular-nums' };
const ROW_LINE = { gridColumn: '1 / -1', fontSize: 13, color: 'var(--muted)', marginTop: 2 };
const SHORT = { vacation: 'Vacation', sick: 'Sick' };

// "8h 00m already booked for 12/22/2026" - the dates from the person's own
// approved requests that draw from this bucket and have not ended.
function bookedLine(hours, bucket, balance, requests, policy) {
  if (!(hours > 0)) return '';
  const today = new Date().toISOString().slice(0, 10);
  // Sick is one year's: a day booked next year is not in this figure.
  const last = bucket === 'sick' ? balance.sick?.expiresOn || '9999' : '9999';
  const dates = (requests || [])
    .filter(r => r && r.status === 'approved' && bucketOf(r.type, balance) === bucket
      && String(r.endDate ?? r.end_date ?? r.startDate ?? r.start_date ?? '').slice(0, 10) >= today)
    .map(r => String(r.startDate ?? r.start_date ?? '').slice(0, 10))
    .filter(d => d && d <= last).sort();
  const when = dates.length === 1 ? ` for ${day(dates[0])}`
    : dates.length > 1 ? ` for ${day(dates[0])} and ${dates.length - 1} more` : '';
  return `${fmtLeave(hours, policy)} already booked${when}`;
}

// "38h 00m booked in 2027, from your 2027 sick time".
const laterLine = (x, policy) => Object.entries(x.later || {})
  .filter(([, v]) => v.upcoming > 0)
  .map(([y, v]) => `${fmtLeave(v.upcoming, policy)} booked in ${y}, from your ${y} sick time`).join(' · ');

// "Use by 12/31/2026" - only when unused time expires at the year end, and
// never under Sick (Neil, 12/12/2026: "We aren't encouraging people to use
// sick pay"). The balance stays; HR's views keep the year-end words.
function expiryLine(balance, bucket) {
  if (bucket === 'sick') return '';
  const y = balance?.yearEnd?.[bucket];
  if (y) return !y.exempt && y.effectiveMode === 'reset' && y.nextClosing ? `Use by ${day(y.nextClosing)}` : '';
  return bucket === 'sick' && balance?.sick?.expiresOn ? `Use by ${day(balance.sick.expiresOn)}` : '';
}

function BalanceRow({ name, figure, line, first }) {
  return (
    <div role="group" aria-label={name} style={{ ...BAL_ROW, ...(first ? { borderTop: 'none', paddingTop: 2 } : null) }}>
      <span style={ROW_NAME}>{name}</span>
      <span style={ROW_FIG}>{figure}</span>
      {line && <span style={ROW_LINE}>{line}</span>}
    </div>
  );
}

// The folded ledger: "12/05/2026  Vacation earned  +2h 40m", newest first.
const HIST_WORD = { opening: 'starting balance', accrual: 'earned', used: 'taken', adjust: 'adjusted',
  expire: 'expired at year end', carryover: 'carried over' };
function BalanceHistory({ balance }) {
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const names = { ...SHORT, ...Object.fromEntries((balance?.extraTypes || []).map(t => [t.id, t.name])) };
  const rows = (balance?.entries || []).filter(e => e && Number(e.hours));
  if (!rows.length) return null;
  const shown = all ? rows : rows.slice(0, 10);
  return (
    <div style={{ marginTop: 6 }}>
      <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open}
        style={{ display: 'inline-flex', alignItems: 'center', gap: 4, border: 'none', background: 'none', padding: '4px 0', cursor: 'pointer', font: 'inherit', fontSize: 13, fontWeight: 600, color: 'hsl(var(--color-green))' }}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />} History
      </button>
      {open && (
        <div role="table" aria-label="Balance history" style={{ fontSize: 13, fontVariantNumeric: 'tabular-nums' }}>
          {shown.map(e => {
            const h = Number(e.hours) || 0;
            return (
              <div role="row" key={e.id} style={{ display: 'grid', gridTemplateColumns: 'auto minmax(0,1fr) auto', columnGap: 14, padding: '7px 0', borderTop: '1px solid var(--line)' }}>
                <span role="cell" style={{ color: 'var(--muted)', whiteSpace: 'nowrap' }}>{day(e.date)}</span>
                <span role="cell" style={{ color: 'var(--ink)' }}>{names[e.bucket] || e.bucket} {HIST_WORD[e.kind] || 'changed'}</span>
                <span role="cell" style={{ whiteSpace: 'nowrap', textAlign: 'right', color: h > 0 ? 'hsl(var(--color-green))' : 'var(--ink)' }}>
                  {showsZero(fmtLeave(Math.abs(h), balance.policy)) ? '' : h > 0 ? '+' : '-'}{fmtLeave(Math.abs(h), balance.policy)}
                </span>
              </div>
            );
          })}
          {rows.length > shown.length && (
            <button type="button" onClick={() => setAll(true)}
              style={{ border: 'none', background: 'none', padding: '8px 0 0', cursor: 'pointer', font: 'inherit', fontSize: 13, color: 'var(--muted)' }}>
              Show All {rows.length}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function LeaveBalanceCard({ balance, requests = null, history = false, onRequest = null, className = '', style = null }) {
  const frame = className ? { ...style } : { ...CARD, ...style };
  if (balance === null) {
    return <div className={className} style={frame}><SkeletonBlocks count={2} height={22} /></div>;
  }
  if (balance?.retry) {
    return (
      <section className={className} style={frame} aria-label="Time Off">
        <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--ink)', marginBottom: 10 }}>Time Off</div>
        <div role="alert" style={{ display: 'flex', alignItems: 'center', gap: 12, fontSize: 13, color: 'var(--ink)' }}>
          <span style={{ flex: 1 }}>Your vacation and sick hours could not be loaded. Nothing has changed in your balance.</span>
          <button type="button" className="secondary-btn" onClick={balance.retry} style={{ fontSize: 12, padding: '5px 12px' }}>Retry</button>
        </div>
      </section>
    );
  }
  if (!balance?.live) return null;      // HR hasn't set balances up yet
  // US-based contractors are benefit exempt (Visesh, Teams 11/02/2026) -
  // no paid-leave balances at all, instead of zeros they can never earn.
  if (balance.benefitExempt) return null;
  const pol = balance.policy;
  const rows = [];
  for (const k of ['vacation', 'sick']) {
    const x = balance[k];
    if (!x || x.method === 'none') continue;
    const upcoming = Number(x.upcoming) || 0;
    const line = [bookedLine(upcoming, k, balance, requests, pol),
      x.pending > 0 ? `${fmtLeave(x.pending, pol)} waiting for approval` : '',
      laterLine(x, pol), expiryLine(balance, k), k === 'vacation' ? caLine(balance.ca) : ''].filter(Boolean).join(' · ');
    const left = (Number(x.available) || 0) - upcoming;
    // The California policy counts in hundredths of an hour, never minutes.
    rows.push({ key: k, name: SHORT[k], figure: k === 'vacation' && balance.ca ? `${left.toFixed(2)} hours` : fmtLeave(left, pol), line });
  }
  // Extra leave types (bereavement, floating holiday, jury duty, ...): the
  // same rows, shown exactly when they were before (Phase 1C) - a
  // tracked-only type always ("As taken", so the person knows the day is
  // covered), the rest once they hold time, a grant, or time booked.
  for (const t of balance.extraTypes || []) {
    if (!t || t.method === 'none') continue;
    const tracked = t.method === 'tracked_only';
    if (!(tracked || (t.available || 0) > 0 || (t.upcoming || 0) > 0 || (t.pending || 0) > 0
          || t.grant || t.eligible)) continue;
    const upcoming = Number(t.upcoming) || 0;
    const line = [tracked ? '' : bookedLine(upcoming, t.id, balance, requests, pol),
      t.pending > 0 ? `${fmtLeave(t.pending, pol)} waiting for approval` : ''].filter(Boolean).join(' · ');
    rows.push({ key: t.id, name: `${t.name}${t.paid === false ? ' (Unpaid)' : ''}`,
      figure: tracked ? 'As taken' : fmtLeave((Number(t.available) || 0) - upcoming, pol), line });
  }
  if (!rows.length) return null;
  return (
    <section className={className} style={frame} aria-label="Time Off">
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
        <span style={{ flex: 1, fontSize: 15, fontWeight: 700, color: 'var(--ink)' }}>Time Off</span>
        {onRequest && (
          <button type="button" className="secondary-btn" onClick={onRequest} style={{ fontSize: 12, padding: '5px 12px' }}>Request</button>
        )}
      </div>
      {/* A reading width, so a figure never sits a screen away from its name. */}
      <div style={{ maxWidth: 640 }}>
        {rows.map((r, i) => <BalanceRow key={r.key} name={r.name} figure={r.figure} line={r.line} first={i === 0} />)}
        {history && <BalanceHistory balance={balance} />}
      </div>
    </section>
  );
}

// The line under the request form's Reason: what this type draws from and
// whether the request fits (the rest would be unpaid). Phase 1D: an extra
// leave type (bereavement, floating holiday, jury duty, ...) answers too.
export function RequestBalanceHint({ balance, type, hours, start = '', end = '' }) {
  const bucket = bucketOf(type, balance);
  if (!balance?.live || !bucket) return null;
  if (balance.benefitExempt) {
    return <div style={{ fontSize: 12, color: 'var(--muted)' }}>US contractors are benefit exempt - this time off would be unpaid.</div>;
  }
  const extra = bucket in LABEL ? null : (balance.extraTypes || []).find(t => t.id === bucket);
  if (!extra && !balance[bucket]) return null;
  if (extra) {
    if (extra.method === 'tracked_only') {
      return <div style={{ fontSize: 12, color: 'var(--muted)' }}>{extra.name} days are logged - no balance to run down.</div>;
    }
    if (!extra.paid) {
      return <div style={{ fontSize: 12, color: 'var(--muted)' }}>{extra.name} is unpaid - it has no balance to draw from.</div>;
    }
  }
  const x = extra || balance[bucket];
  // Sick time is one calendar year's: next year's days use next year's hours.
  const y0 = start.slice(0, 4);
  const y1 = (end || start).slice(0, 4);
  const thisYear = bucket === 'sick' ? (balance.sick.expiresOn || '').slice(0, 4) : '';
  if (thisYear && y0 && y1 > y0) {
    return <div style={{ fontSize: 12, color: 'var(--muted)' }}>This request runs into {y1}. The {y0} days use {y0} sick time and the {y1} days use {y1} sick time.</div>;
  }
  const ahead = thisYear && y0 > thisYear;
  const have = ahead ? (Number(x.nextYearHours) || 0) - (Number(x.later?.[y0]?.upcoming) || 0)
    : (Number(x.available) || 0) - (Number(x.upcoming) || 0);
  const over = hours > 0 && hours > have + 0.001;
  return (
    <div style={{ fontSize: 12, color: over ? 'var(--dk-amber-ink, #b45309)' : 'var(--muted)' }}>
      {extra ? extra.name : SHORT[bucket]} balance{ahead ? ` for ${y0}` : ''}: {fmtLeave(have, balance.policy)} available.
      {over && (bucket === 'vacation' && balance.ca
        ? <> This request is {fmtLeave(hours, balance.policy)}. What you earn before then counts too, and Nexus checks it when you send.</>
        : <> This request is {fmtLeave(hours, balance.policy)} - the part over your balance would be unpaid.</>)}
    </div>
  );
}

// ── HR ──────────────────────────────────────────────────────────────────────

function parseCsv(text) {
  // email, vacation, sick - a header row is skipped; commas or tabs.
  const rows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const cells = line.split(/[,\t]/).map(c => c.trim().replace(/^"|"$/g, ''));
    if (!cells[0] || !cells[0].includes('@')) continue;
    const num = (v) => (v === undefined || v === '' ? null : Number(v));
    rows.push({ email: cells[0].toLowerCase(), vacation: num(cells[1]), sick: num(cells[2]) });
  }
  return rows;
}

const EMP_TYPES = [['full_time', 'Full Time'], ['part_time', 'Part Time'], ['contractor', 'Contractor'], ['intern', 'Intern']];

export default function LeaveBalancesAdmin({ toastOk, toastErr }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [cut, setCut] = useState('');
  const [cutCo, setCutCo] = useState('');          // '' = the organization's start date; else a company's own (Oct 23)
  const [busy, setBusy] = useState('');
  const [open, setOpen] = useState('');            // 'import' | 'policies' | ''
  const [q, setQ] = useState('');
  const [person, setPerson] = useState(null);      // expanded email
  // As Of (Charmi, 11/17/2026): balances as they stood at the end of a day -
  // the last pay date matches the QuickBooks pay stub while the newest
  // finalized period is not paid yet. '' = today.
  const [asOf, setAsOf] = useState('');

  const load = useCallback(() => {
    setErr('');
    return api.leaveAdmin(asOf).then(d => { setData(d); setCut(d.cutover || ''); setCutCo(''); })
      .catch(e => { setErr(e?.status === 403 ? '' : (e?.message || 'Could not load leave balances.')); setData(e?.status === 403 ? false : null); });
  }, [asOf]);
  useEffect(() => { load(); }, [load]);

  if (data === false) return null;                 // not HR - nothing to show
  if (err) return <div style={{ ...CARD, color: 'hsl(var(--color-red))', fontSize: 13 }}>{err} <button className="secondary-btn" onClick={load} style={{ marginLeft: 8, fontSize: 12 }}>Retry</button></div>;
  if (data === null) return <div style={CARD}><SkeletonBlocks count={3} height={18} /></div>;

  const pols = data.policies || [];
  const polName = Object.fromEntries(pols.map(p => [p.id, p.name]));

  // Live once ANY start date is set - the organization's or a company's own
  // (11/18/2026: prod has only Oversite's and Aarav's, so the list, Search
  // and As Of never showed).
  const live = !!data.cutover || (data.companies || []).some(c => c.cutover);
  const cutRow = cutCo ? (data.companies || []).find(c => c.id === cutCo) : null;
  const savedCut = cutRow ? cutRow.cutover : (data.cutover || '');
  function pickCutCo(id) { setCutCo(id); const row = (data.companies || []).find(c => c.id === id); setCut((row ? row.cutover : data.cutover) || ''); }
  async function saveCutover(reset = false) {
    if (!cut && !reset) return;
    setBusy('cut');
    try {
      await api.leaveSetCutover(cut, cutCo, reset);
      toastOk?.(reset ? `${cutRow?.name || 'The company'} follows the organization's start date again.` : 'Start date saved.');
      await load();
    } catch (e) { toastErr?.(e?.message || 'Could not save the start date.'); }
    setBusy('');
  }
  async function recalc() {
    setBusy('recalc');
    try {
      const r = await api.leaveRecalculate();
      toastOk?.(`Recalculated ${r.periods} finalized pay period${r.periods === 1 ? '' : 's'}.${r.failed?.length ? ` ${r.failed.length} could not be read.` : ''}`);
      await load();
    } catch (e) { toastErr?.(e?.message || 'Could not recalculate.'); }
    setBusy('');
  }
  async function assign(email, pid) {
    try { await api.leaveAssign(email, pid); toastOk?.('Policy updated.'); await load(); }
    catch (e) { toastErr?.(e?.message || 'Could not change the policy.'); }
  }

  const needle = q.trim().toLowerCase();
  const people = (data.people || []).filter(p => !needle || p.name.toLowerCase().includes(needle) || p.email.includes(needle));

  return (
    <div style={{ ...CARD, marginBottom: 18 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 9, marginBottom: 6, flexWrap: 'wrap' }}>
        <span className="wkc-chip"><CalendarClock size={14} /></span>
        <span style={HD}>Leave Balances</span>
        <span style={{ flex: 1 }} />
        {data.canSetup && live && (
          <button className="secondary-btn" onClick={recalc} disabled={busy === 'recalc'} title="Rebuild earned and used hours from every finalized pay period since the start date"
            style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            {busy === 'recalc' ? <Spinner size={12} /> : <RefreshCw size={12} />} Recalculate
          </button>
        )}
      </div>
      <div style={{ fontSize: 13, color: 'var(--muted)', marginBottom: 12, maxWidth: 760 }}>
        Vacation and sick time in hours. Import what each person had in QuickBooks on the start date once; after that Nexus keeps it from finalized pay periods - vacation earned per hour worked, and the sick and vacation hours paid on the time sheet.
      </div>

      {data.canSetup && (
        <div style={{ display: 'flex', alignItems: 'flex-end', gap: 10, flexWrap: 'wrap', marginBottom: 12 }}>
          {(data.companies || []).length > 0 && (
            <label style={{ display: 'grid', gap: 5 }}>
              <span style={LBL}>For</span>
              <select className="form-input" value={cutCo} onChange={e => pickCutCo(e.target.value)} style={{ fontSize: 13 }} aria-label="Start date for">
                <option value="">Every company</option>
                {data.companies.map(c => <option key={c.id} value={c.id}>{c.name}{c.own ? ' (its own)' : ''}</option>)}
              </select>
            </label>
          )}
          <div style={{ display: 'grid', gap: 5 }}>
            <span style={LBL}>Start Date</span>
            <DateField value={cut} onChange={(v) => setCut(v || '')} title="Start date"
              style={{ border: '1px solid var(--wk-line2)', borderRadius: 10, padding: '8px 10px', background: 'var(--card)', fontSize: 13 }} />
          </div>
          <button className="primary-btn" onClick={() => saveCutover(false)} disabled={!cut || cut === savedCut || busy === 'cut'} style={{ fontSize: 13 }}>
            {busy === 'cut' ? <Spinner size={12} /> : 'Save Start Date'}
          </button>
          {cutRow?.own && (
            <button className="secondary-btn" onClick={() => saveCutover(true)} disabled={busy === 'cut'} style={{ fontSize: 13 }}>Use the Organization's</button>
          )}
          <span style={{ fontSize: 12, color: 'var(--muted)', paddingBottom: 9 }}>
            {cutCo
              ? (cutRow?.own ? `${cutRow.name} counts from ${day(cutRow.cutover)}, its own date.` : `${cutRow?.name || 'This company'} follows the organization's date${data.cutover ? ` (${day(data.cutover)})` : ''}.`)
              : (data.cutover ? `Balances count from ${day(data.cutover)}. A company can have a date of its own: pick it under For.` : 'Nothing shows to employees until a start date is set.')}
          </span>
        </div>
      )}
      {!data.canSetup && !live && (
        <div style={{ fontSize: 13, color: 'var(--muted)', marginBottom: 12 }}>An administrator sets the start date before balances can be loaded.</div>
      )}

      {data.cutover && (
        <Section title="Import Opening Balances" open={open === 'import'} onToggle={() => setOpen(open === 'import' ? '' : 'import')}>
          <ImportPanel onDone={load} toastOk={toastOk} toastErr={toastErr} cutover={data.cutover} />
        </Section>
      )}
      {live && (
        <Section title="Compare With QuickBooks" open={open === 'compare'} onToggle={() => setOpen(open === 'compare' ? '' : 'compare')}>
          <ComparePanel toastErr={toastErr} />
        </Section>
      )}
      {data.canSetup && (
        <div style={{ fontSize: 12, color: 'var(--muted)', margin: '6px 0 10px' }}>The policies themselves are under Settings &gt; Time Off &amp; Leave &gt; Leave Policies.</div>
      )}

      {live && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '14px 0 8px' }}>
            <div style={{ position: 'relative', flex: '0 1 260px' }}>
              <Search size={13} style={{ position: 'absolute', left: 10, top: 9, color: 'var(--muted)' }} />
              <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search by name" aria-label="Search people"
                style={{ width: '100%', padding: '7px 10px 7px 30px', borderRadius: 10, border: '1px solid var(--line)', fontSize: 13, background: 'var(--card)', color: 'var(--ink)', fontFamily: 'inherit' }} />
            </div>
            <span style={{ fontSize: 12, color: 'var(--muted)' }}>{people.length} people</span>
            <span style={{ flex: 1 }} />
            <span style={LBL}>As Of</span>
            <DateField value={asOf} onChange={(v) => setAsOf(v || '')} title="Balances as of" placeholder="Today" />
            {asOf && <button className="secondary-btn" onClick={() => setAsOf('')} style={{ fontSize: 12 }}>Today</button>}
          </div>
          <div style={{ border: '1px solid var(--line)', borderRadius: 12, overflow: 'hidden' }}>
            <div style={{ ...ROW, fontSize: 11, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.04em', background: 'var(--mist)' }}>
              <span style={{ flex: '1 1 180px' }}>Person</span>
              <span style={{ flex: '0 0 170px' }}>Policy</span>
              <span style={{ flex: '0 0 100px', textAlign: 'right' }}>Vacation</span>
              <span style={{ flex: '0 0 100px', textAlign: 'right' }}>Sick</span>
              <span style={{ flex: '0 0 170px' }}>Vacation Earns</span>
              <span style={{ flex: '1 1 150px' }}>Other Leave</span>
              <span style={{ flex: '0 0 120px' }}>Sick Starts</span>
            </div>
            {people.length === 0 && <div style={{ padding: 16, fontSize: 13, color: 'var(--muted)', textAlign: 'center' }}>No one matches.</div>}
            {people.map(p => (
              <div key={p.email} style={{ borderTop: '1px solid var(--line)' }}>
                <div style={{ ...ROW, cursor: 'pointer' }} onClick={() => setPerson(person === p.email ? null : p.email)}>
                  <span style={{ flex: '1 1 180px', minWidth: 0, display: 'flex', alignItems: 'center', gap: 6 }}>
                    {person === p.email ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <span style={{ minWidth: 0, display: 'grid' }}>
                      <span style={{ fontWeight: 600, color: 'var(--ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.name}</span>
                      {openPeriodsLine(p.openPeriods) && (
                        <span style={{ fontSize: 12, color: WARN }} title="Its earned and used hours are not in the balance until the Time Sheet is finalized">
                          {openPeriodsLine(p.openPeriods)}
                        </span>
                      )}
                    </span>
                  </span>
                  <span style={{ flex: '0 0 170px' }} onClick={e => e.stopPropagation()}>
                    <select className="form-input" value={p.policy?.assigned ? p.policy.id : ''} onChange={e => assign(p.email, e.target.value)}
                      aria-label={`Leave policy for ${p.name}`} style={{ fontSize: 12, padding: '4px 6px' }}>
                      <option value="">{p.policy?.assigned ? 'Default' : `Default (${polName[p.policy?.id] || p.policy?.name})`}</option>
                      {pols.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}
                    </select>
                  </span>
                  <span style={{ flex: '0 0 100px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{fmtLeave(p.vacation?.available, p.policy)}</span>
                  <span style={{ flex: '0 0 100px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{fmtLeave(p.sick?.available, p.policy)}</span>
                  <span style={{ flex: '0 0 170px', color: 'var(--muted)', fontSize: 12 }}>{rateLine(p.vacation, p.policy)}</span>
                  <span style={{ flex: '1 1 150px', color: 'var(--muted)', fontSize: 12, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                    title={extrasSummary(p, p.policy) || undefined}>{extrasSummary(p, p.policy) || '-'}</span>
                  <span style={{ flex: '0 0 120px', color: 'var(--muted)', fontSize: 12 }}>
                    {p.benefitExempt ? 'Benefit Exempt'
                      : !p.startDate ? 'No start date' : p.sick?.eligible ? 'Eligible' : p.sick?.eligibleOn ? day(p.sick.eligibleOn) : '-'}
                  </span>
                </div>
                {person === p.email && <PersonDetail email={p.email} onChanged={load} toastOk={toastOk} toastErr={toastErr} />}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function Section({ title, open, onToggle, children }) {
  return (
    <div style={{ border: '1px solid var(--line)', borderRadius: 12, marginBottom: 8 }}>
      <button onClick={onToggle} aria-expanded={open}
        style={{ width: '100%', display: 'flex', alignItems: 'center', gap: 6, background: 'none', border: 'none', padding: '10px 12px', cursor: 'pointer', fontSize: 13, fontWeight: 700, color: 'var(--ink)', fontFamily: 'inherit' }}>
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />} {title}
      </button>
      {open && <div style={{ padding: '0 12px 12px' }}>{children}</div>}
    </div>
  );
}

// Compare With QuickBooks (11/20/2026, Neil: "Need a real solution not a bug
// fix manual"): QuickBooks' Time Off report against every balance, each
// difference with its cause - backend/leave_qb_compare.py. A read only.
function readBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(new Error('That file could not be read.'));
    r.readAsDataURL(file);
  });
}

const BUCKET_WORD = { vacation: 'Vacation', sick: 'Sick' };
const RULE = { borderTop: '1px solid var(--line)', padding: '10px 0', fontSize: 12, color: 'var(--muted)' };

export function ComparePanel({ toastErr }) {
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState(null);
  const [fileName, setFileName] = useState('');

  async function pick(file) {
    if (!file) return;
    setBusy(true); setFileName(file.name);
    try {
      setRes(await api.leaveCompareQuickbooks(await readBase64(file), file.name));
    } catch (e) { setRes(null); toastErr?.(e?.message || 'Could not compare the report.'); }
    setBusy(false);
  }

  const people = res?.people || [];
  const differ = people.filter(p => p.state === 'differs' || p.state === 'error');
  const match = people.filter(p => p.state === 'matches');
  const notLive = people.filter(p => p.state === 'not_live');
  const words = [
    `${differ.length} ${differ.length === 1 ? 'differs' : 'differ'}`,
    `${match.length} ${match.length === 1 ? 'matches' : 'match'}`,
    ...(res?.unmatched?.length ? [`${res.unmatched.length} not found in Nexus`] : []),
  ];
  return (
    <div style={{ display: 'grid', gap: 10 }}>
      <div style={{ fontSize: 13, color: 'var(--muted)', maxWidth: 760 }}>
        Choose the QuickBooks Time Off report (Excel). Nexus lines up each person&apos;s vacation and sick balance as of the report&apos;s last pay period and says why any differ - a rate QuickBooks was not moved to, paid versus worked hours, a Time Sheet not finalized, an adjustment. Nothing is changed and the file is not kept.
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <label className="secondary-btn" style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 6, cursor: busy ? 'default' : 'pointer' }}>
          {busy ? <Spinner size={12} /> : <Upload size={12} />} {res ? 'Choose Another Report' : 'Choose the Report'}
          <input type="file" accept=".xlsx,.xlsm" disabled={busy} aria-label="QuickBooks Time Off report"
            onChange={e => { pick(e.target.files?.[0]); e.target.value = ''; }} style={{ display: 'none' }} />
        </label>
        {fileName && <span style={{ fontSize: 12, color: 'var(--muted)' }}>{fileName}</span>}
      </div>
      {res && (
        <div style={{ display: 'grid' }}>
          <div style={{ fontSize: 13, color: 'var(--ink)', marginBottom: 6 }}>
            {words.join(' - ')}{res.periodEnd ? `, as of the pay period ending ${day(res.periodEnd)}` : ''}.
          </div>
          {differ.map(p => (
            <div key={p.email} style={{ ...RULE, color: 'var(--ink)', display: 'grid', gap: 4 }}>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'baseline' }}>
                <span style={{ fontWeight: 600, fontSize: 13 }}>{p.name}</span>
                {p.asOf && <span style={{ color: 'var(--muted)' }}>as of {day(p.asOf)}</span>}
              </div>
              {p.state === 'error'
                ? <div style={{ color: WARN }}>Could not be compared: {p.error}</div>
                : ['vacation', 'sick'].filter(k => p[k] && Math.abs(p[k].difference) > 0.05).map(k => (
                  <div key={k}>
                    {BUCKET_WORD[k]}: Nexus {formatHoursWords(p[k].nexus)}, QuickBooks {formatHoursWords(p[k].quickbooks)}
                    <span style={{ color: WARN }}> ({formatHoursWords(p[k].difference, { sign: true })} in Nexus)</span>
                  </div>
                ))}
              {(p.lines || []).map((l, i) => (
                <div key={i} style={{ display: 'flex', gap: 10 }}>
                  <span style={{ flex: '0 0 76px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: l.kind === 'other' ? WARN : 'var(--muted)' }}>
                    {l.hours ? formatHoursWords(l.hours, { sign: true }) : ''}
                  </span>
                  <span style={{ flex: '0 0 62px', color: 'var(--muted)' }}>{BUCKET_WORD[l.bucket] || l.bucket}</span>
                  <span style={{ flex: 1, minWidth: 160, color: l.kind === 'other' ? WARN : 'var(--ink)' }}>{l.text}</span>
                </div>
              ))}
            </div>
          ))}
          {match.length > 0 && <div style={RULE}>Match: {match.map(p => p.name).join(', ')}.</div>}
          {notLive.length > 0 && <div style={RULE}>Not compared (no start date for their company yet, or the report ends before it): {notLive.map(p => p.name).join(', ')}.</div>}
          {(res.unmatched || []).length > 0 && (
            <div style={RULE}>
              In the report but not found in Nexus: {res.unmatched.map(u => (u.code ? `${u.name} (${u.code})` : u.name)).join(', ')}. Give them the same employee code in People, or they are not on your Leave Balances list.
            </div>
          )}
          {(res.notInReport || []).length > 0 && <div style={RULE}>In Nexus but not in this report: {res.notInReport.join(', ')}.</div>}
        </div>
      )}
    </div>
  );
}

function ImportPanel({ onDone, toastOk, toastErr, cutover }) {
  const [text, setText] = useState('');
  const [unit, setUnit] = useState('hours');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const rows = parseCsv(text);

  async function readFile(e) {
    const f = e.target.files?.[0];
    if (f) setText(await f.text());
    e.target.value = '';
  }
  async function run() {
    if (!rows.length) return;
    setBusy(true);
    try {
      const r = await api.leaveImport({ unit, rows });
      setResult(r);
      toastOk?.(`Imported ${r.imported} ${r.imported === 1 ? 'person' : 'people'}.`);
      if (!r.errors?.length) setText('');
      onDone?.();
    } catch (e) { toastErr?.(e?.message || 'Could not import.'); }
    setBusy(false);
  }
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <div style={{ fontSize: 13, color: 'var(--muted)' }}>
        One row per person: work email, vacation, sick - what they had left in QuickBooks on {day(cutover)}. Paste it or choose a CSV file. Importing someone again replaces their opening numbers.
      </div>
      <textarea className="form-input" rows={6} value={text} onChange={e => setText(e.target.value)} aria-label="Opening balances"
        placeholder={'email,vacation,sick\nmiranda@greensglobal.com,32,16'} style={{ fontFamily: 'ui-monospace, monospace', fontSize: 12, resize: 'vertical' }} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <label className="secondary-btn" style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
          <Upload size={12} /> Choose CSV
          <input type="file" accept=".csv,text/csv,text/plain" onChange={readFile} style={{ display: 'none' }} />
        </label>
        <select className="form-input" value={unit} onChange={e => setUnit(e.target.value)} aria-label="Numbers are in" style={{ fontSize: 12, width: 'auto' }}>
          <option value="hours">Numbers Are Hours</option>
          <option value="days">Numbers Are Days</option>
        </select>
        <span style={{ fontSize: 12, color: 'var(--muted)' }}>{rows.length} {rows.length === 1 ? 'row' : 'rows'} read</span>
        <span style={{ flex: 1 }} />
        <button className="primary-btn" onClick={run} disabled={!rows.length || busy} style={{ fontSize: 13 }}>
          {busy ? <Spinner size={12} /> : 'Import'}
        </button>
      </div>
      {result?.errors?.length > 0 && (
        <div style={{ fontSize: 12, color: 'var(--dk-amber-ink, #b45309)' }}>
          {result.errors.length} {result.errors.length === 1 ? 'row was' : 'rows were'} skipped:
          {result.errors.slice(0, 20).map(e => <div key={`${e.row}-${e.email}`}>Row {e.row} ({e.email || 'no email'}): {e.error}</div>)}
        </div>
      )}
    </div>
  );
}

function PersonDetail({ email, onChanged, toastOk, toastErr }) {
  const [b, setB] = useState(null);
  const [form, setForm] = useState({ bucket: 'vacation', hours: '', note: '' });
  const [busy, setBusy] = useState(false);
  const [record, setRecord] = useState(false);
  const load = useCallback(() => api.leavePersonBalance(email).then(setB).catch(() => setB(false)), [email]);
  useEffect(() => { load(); }, [load]);

  async function add() {
    const hours = parseHours(form.hours);
    if (!hours) { toastErr?.('Type the hours to add, like 41:31, or -5:27 to take away.'); return; }
    if (!form.note.trim()) { toastErr?.('Add a note saying why.'); return; }
    setBusy(true);
    try {
      await api.leaveAdjust({ email, bucket: form.bucket, hours, note: form.note.trim() });
      toastOk?.('Balance adjusted.');
      setForm({ bucket: form.bucket, hours: '', note: '' });
      await load(); onChanged?.();
    } catch (e) { toastErr?.(e?.message || 'Could not adjust the balance.'); }
    setBusy(false);
  }

  if (b === null) return <div style={{ padding: 12 }}><SkeletonBlocks count={2} height={14} /></div>;
  if (b === false) return <div style={{ padding: 12, fontSize: 13, color: 'var(--muted)' }}>Could not load this person's balance.</div>;
  const pol = b.policy;
  const haveNow = Number((b[form.bucket] || (b.extraTypes || []).find(t => t.id === form.bucket))?.available) || 0;
  const lines = [
    ...(b.sick?.grant ? [{ id: 'g-sick', bucket: 'sick', kind: 'Yearly Grant', hours: b.sick.grant.hours, date: b.sick.grant.date, note: `Policy ${pol.name}` }] : []),
    ...((b.vacation?.grants || []).map((g, i) => ({ id: `g-vac-${i}`, bucket: 'vacation', kind: 'Anniversary Grant', hours: g.hours, date: g.date, note: g.note }))),
    ...((b.entries || []).map(e => ({ ...e, kind: KIND[e.kind] || e.kind }))),
  ].sort((x, y) => String(y.date).localeCompare(String(x.date)));
  return (
    <div style={{ padding: '4px 14px 14px 32px', background: 'var(--mist)' }}>
      <div style={{ fontSize: 12, color: 'var(--muted)', margin: '6px 0 8px' }}>
        {pol.name} - started {b.startDate ? day(b.startDate) : 'date not on file'}, {(EMP_TYPES.find(([v]) => v === b.employmentType) || ['', b.employmentType || 'type not set'])[1]}.
        {' '}Vacation: {bucketHint(b, 'vacation', pol)} Sick: {bucketHint(b, 'sick', pol)}
        {b.vacation?.method === 'per_hour' && b.vacation.hoursPerYear > 0 && (
          <> Earns {rateLine(b.vacation, pol)}, on {b.vacation.basis === 'paid' ? 'every paid hour' : 'hours worked'}. From 11/29/2026: regular hours worked only - no sick, vacation or overtime hours.</>
        )}
      </div>
      {(b.openPeriods || []).map(op => (
        <div key={op.start} style={{ fontSize: 12, color: WARN, margin: '0 0 6px' }}>
          {day(op.start)} - {day(op.end)} is not finalized, so it is not in this balance yet.
          {(op.entries || []).length > 0
            ? ` Finalizing it adds ${op.entries.map(e => `${formatHoursWords(e.hours, { sign: true })} ${String(bucketNames(b)[e.bucket] || e.bucket).toLowerCase()} ${e.kind === 'used' ? 'used' : 'earned'}`).join(', ')}.`
            : ''}
        </div>
      ))}
      {(b.extraTypes || []).filter(t => t.method !== 'none').length > 0 && (
        <div style={{ fontSize: 12, color: 'var(--muted)', margin: '0 0 8px' }}>
          {(b.extraTypes || []).filter(t => t.method !== 'none').map(t => (
            <span key={t.id} style={{ marginRight: 12 }}>
              {t.name}{!t.paid && ' (unpaid)'}: {t.method === 'tracked_only' ? 'as taken' : fmtLeave(t.available, pol)}{t.eligibleOn && !t.eligible ? ` from ${day(t.eligibleOn)}` : ''}.
            </span>
          ))}
        </div>
      )}
      {b.canEdit && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap', marginBottom: 10 }}>
          <select className="form-input" value={form.bucket} onChange={e => setForm(f => ({ ...f, bucket: e.target.value }))} aria-label="Balance" style={{ fontSize: 12, width: 'auto' }}>
            <option value="vacation">Vacation</option>
            <option value="sick">Sick / Personal</option>
            {(b.extraTypes || []).filter(t => t.method !== 'none' && t.method !== 'tracked_only').map(t => (
              <option key={t.id} value={t.id}>{t.name}{!t.paid ? ' (unpaid)' : ''}</option>
            ))}
          </select>
          <HoursBox value={form.hours} onChange={v => setForm(f => ({ ...f, hours: v }))} aria-label="Hours" width={110} style={{ fontSize: 12 }} />
          <input className="form-input" placeholder="Why (required)" value={form.note} maxLength={300} onChange={e => setForm(f => ({ ...f, note: e.target.value }))} aria-label="Note" style={{ fontSize: 12, flex: '1 1 200px' }} />
          <button className="secondary-btn" onClick={add} disabled={busy} style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            {busy ? <Spinner size={11} /> : <Plus size={12} />} Adjust
          </button>
          {b.caPolicy && <button type="button" className="secondary-btn" onClick={() => setRecord(true)} style={{ fontSize: 12 }}>California Vacation...</button>}
          {record && (
            <CaRecordDialog email={email} name={b.name || email} onClose={() => setRecord(false)} toastErr={toastErr}
              onDone={() => { toastOk?.('Saved.'); load(); onChanged?.(); }} />
          )}
          <HoursReading text={form.hours} have={haveNow} show={h => fmtLeave(h, pol)} style={{ flex: '1 0 100%' }} />
        </div>
      )}
      {lines.length === 0
        ? <div style={{ fontSize: 12, color: 'var(--muted)' }}>No changes yet. Import an opening balance or finalize a pay period.</div>
        : (
          <div style={{ display: 'grid', gap: 3, fontSize: 12 }}>
            {lines.slice(0, 60).map(l => (
              <div key={l.id} style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                <span style={{ width: 82, color: 'var(--muted)' }}>{day(l.date)}</span>
                <span style={{ width: 110, fontWeight: 600 }}>{bucketNames(b)[l.bucket] || l.bucket}</span>
                <span style={{ width: 120 }}>{l.kind}</span>
                <span style={{ width: 70, textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: l.hours < 0 ? 'var(--dk-amber-ink, #b45309)' : 'var(--ink)' }}>{formatHoursWords(l.hours, { sign: true })}</span>
                <span style={{ flex: 1, minWidth: 140, color: 'var(--muted)' }}>{l.note}{l.by && l.by !== 'system' ? ` - ${l.by}` : ''}{l.at ? ` (${formatDateTime(l.at)})` : ''}</span>
              </div>
            ))}
          </div>
        )}
    </div>
  );
}

// The policy list is one draft beside the saved list with one Save row at its
// foot (the Settings save pattern, Oct 23 2026): every box, select and
// checkbox here is part of a policy, written together by one Save.
function PoliciesEditor({ policies, builtIn, onSaved, toastOk, toastErr }) {
  const { draft, setDraft: setList, dirty, reset } = useDraft(policies);
  const list = draft || [];
  const [busy, setBusy] = useState(false);
  const upd = (i, fn) => setList(l => l.map((p, j) => (j === i ? fn(JSON.parse(JSON.stringify(p))) : p)));

  async function save() {
    setBusy(true);
    try {
      const body = Object.fromEntries(list.map(p => { const { assigned, ...rest } = p; void assigned; return [p.id, rest]; }));
      await api.leaveSavePolicies(body);
      toastOk?.('Policies saved.');
      await onSaved?.();
      return true;
    } catch (e) { toastErr?.(e?.message || 'Could not save the policies.'); return false; }
    finally { setBusy(false); }
  }
  useGroupDirty(dirty, save);
  function addPolicy() {
    const id = `custom-${Date.now().toString(36)}`;
    setList(l => [...l, { id, name: 'New Policy', unit: 'hours', hoursPerDay: 8, eligibleTypes: ['full_time'],
      sick: { method: 'lump', hours: 0, afterDays: 90 }, vacation: { method: 'none' } }]);
  }

  return (
    <div style={{ display: 'grid', gap: 10 }}>
      <div style={{ fontSize: 13, color: 'var(--muted)' }}>
        Hours throughout. Sick time is given at once after the waiting period, for the calendar year, and does not carry over. Vacation is earned per hour (hours worked, or every paid hour as QuickBooks counts it - Earned On says which; by years of service) or added on each work anniversary, and carries over. After a change, use Recalculate.
      </div>
      {list.map((p, i) => (
        <div key={p.id} style={{ border: '1px solid var(--wk-line2)', borderRadius: 10, padding: 10, display: 'grid', gap: 8 }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <label style={FIELD}><span style={LBL}>Name</span>
              <input className="form-input" value={p.name} onChange={e => upd(i, x => ({ ...x, name: e.target.value }))} style={{ fontSize: 12 }} /></label>
            <label style={FIELD}><span style={LBL}>Show In</span>
              <select className="form-input" value={p.unit} onChange={e => upd(i, x => ({ ...x, unit: e.target.value }))} style={{ fontSize: 12 }}>
                <option value="hours">Hours</option><option value="days">Days</option>
              </select></label>
            <label style={{ ...FIELD, width: 90 }}><span style={LBL}>Hours a Day</span>
              <input className="form-input" type="number" value={p.hoursPerDay} onChange={e => upd(i, x => ({ ...x, hoursPerDay: e.target.value }))} style={{ fontSize: 12 }} /></label>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', paddingBottom: 8 }}>
              {EMP_TYPES.map(([v, l]) => (
                <label key={v} style={{ fontSize: 12, display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                  <input type="checkbox" checked={(p.eligibleTypes || []).includes(v)}
                    onChange={e => upd(i, x => ({ ...x, eligibleTypes: e.target.checked ? [...(x.eligibleTypes || []), v] : (x.eligibleTypes || []).filter(t => t !== v) }))} /> {l}
                </label>
              ))}
            </div>
            {!builtIn.includes(p.id) && (
              <button onClick={() => setList(l => l.filter((_, j) => j !== i))} title="Remove this policy" aria-label={`Remove ${p.name}`}
                style={{ marginLeft: 'auto', border: 'none', background: 'none', cursor: 'pointer', color: 'var(--muted)', paddingBottom: 8 }}><X size={14} /></button>
            )}
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <label style={FIELD}><span style={LBL}>Sick</span>
              <select className="form-input" value={p.sick?.method || 'none'} onChange={e => upd(i, x => ({ ...x, sick: e.target.value === 'lump' ? { method: 'lump', hours: x.sick?.hours || 0, afterDays: x.sick?.afterDays ?? 90 } : { method: 'none' } }))} style={{ fontSize: 12 }}>
                <option value="none">None</option><option value="lump">Given Each Year</option>
              </select></label>
            {p.sick?.method === 'lump' && <>
              <label style={{ ...FIELD, width: 100 }}><span style={LBL}>Hours a Year</span>
                <input className="form-input" type="number" value={p.sick.hours} onChange={e => upd(i, x => ({ ...x, sick: { ...x.sick, hours: e.target.value } }))} style={{ fontSize: 12 }} /></label>
              <label style={{ ...FIELD, width: 110 }}><span style={LBL}>After Days</span>
                <input className="form-input" type="number" value={p.sick.afterDays} onChange={e => upd(i, x => ({ ...x, sick: { ...x.sick, afterDays: e.target.value } }))} style={{ fontSize: 12 }} /></label>
            </>}
            <label style={FIELD}><span style={LBL}>Vacation</span>
              <select className="form-input" value={p.vacation?.method || 'none'} onChange={e => upd(i, x => ({ ...x, vacation: e.target.value === 'none' ? { method: 'none' } : { method: e.target.value, tiers: x.vacation?.tiers?.length ? x.vacation.tiers : [{ fromYears: 1, hoursPerYear: 40 }], ...(e.target.value === 'per_hour' ? { baseHoursPerYear: x.vacation?.baseHoursPerYear || 2080 } : {}) } }))} style={{ fontSize: 12 }}>
                <option value="none">None</option><option value="per_hour">Earned Per Hour</option><option value="anniversary">Added Each Anniversary</option>
              </select></label>
            {p.vacation?.method === 'per_hour' && (
              <label style={{ ...FIELD, width: 130 }}><span style={LBL}>Full-Time Hours a Year</span>
                <input className="form-input" type="number" value={p.vacation.baseHoursPerYear} onChange={e => upd(i, x => ({ ...x, vacation: { ...x.vacation, baseHoursPerYear: e.target.value } }))} style={{ fontSize: 12 }} /></label>
            )}
            {/* What a per-hour policy earns on (11/20/2026): QuickBooks counts every paid hour. */}
            {p.vacation?.method === 'per_hour' && (
              <label style={FIELD}><span style={LBL}>Earned On</span>
                <select className="form-input" value={p.vacation.basis || 'worked'} onChange={e => upd(i, x => ({ ...x, vacation: { ...x.vacation, basis: e.target.value } }))} style={{ fontSize: 12 }}>
                  <option value="worked">Hours Worked</option><option value="paid">Every Paid Hour (Days Before 11/29/2026 Only)</option>
                </select></label>
            )}
          </div>
          {p.vacation?.method && p.vacation.method !== 'none' && (
            <div style={{ display: 'grid', gap: 6 }}>
              {(p.vacation.tiers || []).map((t, k) => (
                <div key={k} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, flexWrap: 'wrap' }}>
                  After
                  <input className="form-input" type="number" value={t.fromYears} aria-label="Years of service" onChange={e => upd(i, x => { x.vacation.tiers[k].fromYears = e.target.value; return x; })} style={{ fontSize: 12, width: 64 }} />
                  years:
                  <input className="form-input" type="number" value={t.hoursPerYear} aria-label="Hours a year" onChange={e => upd(i, x => { x.vacation.tiers[k].hoursPerYear = e.target.value; return x; })} style={{ fontSize: 12, width: 80 }} />
                  hours a year
                  <button type="button" onClick={() => upd(i, x => { x.vacation.tiers.splice(k, 1); return x; })} aria-label={`Remove the tier after ${t.fromYears || 0} years`} title="Remove Tier"
                    style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--muted)', width: 28, height: 28, borderRadius: 6, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', padding: 0 }}><X size={14} /></button>
                </div>
              ))}
              <button className="secondary-btn" onClick={() => upd(i, x => { x.vacation.tiers = [...(x.vacation.tiers || []), { fromYears: 1, hoursPerYear: 40 }]; return x; })} style={{ fontSize: 12, justifySelf: 'start', display: 'inline-flex', gap: 5, alignItems: 'center' }}><Plus size={11} /> Add Tier</button>
            </div>
          )}
        </div>
      ))}
      <SaveRow dirty={dirty} busy={busy} onSave={save} onDiscard={reset} style={{ marginTop: 6 }}
        note="A new or changed policy counts from the next Recalculate.">
        <button type="button" className="secondary-btn" onClick={addPolicy} disabled={busy} style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}><Plus size={12} /> Add Policy</button>
      </SaveRow>
    </div>
  );
}

// Settings > Time Off & Leave > Leave Policies (Oct 23; Time & Pay until 11/02/2026): the policy library HR >
// Leave used to hold in an accordion. The start date stays with the import on
// HR > Leave; this shows it.
export function LeaveSetup({ toastOk, toastErr }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const load = useCallback(() => {
    setErr('');
    return api.leaveAdmin().then(setData)
      .catch(e => { setErr(e?.status === 403 ? '' : (e?.message || 'Could not load the leave policies.')); setData(e?.status === 403 ? false : null); });
  }, []);
  useEffect(() => { load(); }, [load]);
  if (data === false) return <div style={{ fontSize: 13, color: 'var(--muted)' }}>Only HR can see the leave policies.</div>;
  if (err) return <div style={{ color: 'hsl(var(--color-red))', fontSize: 13 }}>{err} <button className="secondary-btn" onClick={load} style={{ marginLeft: 8, fontSize: 12 }}>Retry</button></div>;
  if (data === null) return <SkeletonBlocks count={3} height={18} />;
  return (
    <div>
      <div style={{ fontSize: 13, color: 'var(--muted)', marginBottom: 12 }}>
        {data.cutover ? `Balances count from ${day(data.cutover)}${(data.companies || []).some(c => c.own) ? ' (some companies have a date of their own)' : ''}.` : 'No start date yet - nothing shows to employees until one is set.'} The start dates and the opening balances are on People &gt; Time &gt; Time Off.
      </div>
      {/* Every company shares the policies (Neil, 11/02/2026): a Super Administrator's (canEditPolicies). */}
      {(data.canEditPolicies ?? data.canSetup)
        ? <PoliciesEditor policies={data.policies || []} builtIn={data.defaults || []} onSaved={load} toastOk={toastOk} toastErr={toastErr} />
        : <div style={{ fontSize: 13, color: 'var(--muted)' }}>Only a Super Administrator can change this.</div>}
    </div>
  );
}

const WARN = '#b45309';
const CARD = { background: 'var(--card)', border: '1px solid var(--wk-line2)', borderRadius: 16, padding: '16px 18px', marginBottom: 12, boxShadow: 'var(--wk-shadow)' };
const HD = { fontSize: 14, fontWeight: 700, color: 'var(--ink)' };
const LBL = { fontSize: 12, fontWeight: 600, color: 'var(--muted)' };
const FIELD = { display: 'grid', gap: 4, minWidth: 0 };
const ROW = { display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', fontSize: 13, flexWrap: 'wrap' };
