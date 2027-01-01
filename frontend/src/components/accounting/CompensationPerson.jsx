import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Printer } from 'lucide-react';
import { api } from '../../api';
import { ErrorBanner } from '../AsyncState';
import { formatAmount } from './Amount';
import { control, ExportMenu } from './reportControls';
import { linesFile } from './linesExport';
import { formatDate } from '../../lib/datetime';
import { printPdf } from '../../lib/printPdf';
import { formatHM, formatHoursHM } from '../../lib/hoursText';
import { openPersonProfile } from '../../lib/personNav';
import { isStepUpRequired, StepUpNeeded } from '../../stepup/StepUp';
import { Avatar } from '../../tasks/components';
import {
  changeText, combine, insight, isContractor, leftWords, moreOrLess, payMoney, payUnit, periodPhrase, periodShort, priorShort, priorWords,
  statementTable, tenureText, wholeDollars,
} from './compensationModel';
import {
  BONUS_MODES, bonusesByYear, bonusPeers, bonusWorkout, firstName, lifeTotals, monthBars, partAccounts, vendorsFor, yearRows,
} from './compensationPerson';
import { costPerHourExplain } from './compensationExplain';
import { ExplainFigure } from './ExplainPanel';
import { DrillAmount, linkBtn, LoadingDots, pctOf } from './CompensationPanels';
import { WarnMark } from './warnMark';
import SideScroll from '../../ui/SideScroll';

// One person on a page of their own (Neil, 12/17/2026: "see an individual
// employee in a very clear manner. Maybe a table is not the best way once we
// select the employee or contractor ... I want everything as it relates to
// our relationship financially to be shown ... analyze and calculate how much
// of a bonus we want to give and what they've earned to date as well as what
// may have been spent on their behalf or in support of them"; he approved the
// pictures). Top to bottom, each part a title over hairlines - no tiles, no
// boxes (the 11/17 rule):
//   the sentence     what the person has cost in the period, its three parts
//                    as one thin bar, and the same since they started
//   Pay Today        the pay setup in People, beside it
//   Bonus            what they have been given, year by year, and a worksheet
//                    for one being thought about - a scratchpad
//   Year by Year     every year the ledger carries them
//   Line by Line     the period and the same days a year before, in three
//                    columns: paid to them, paid on top, spent in support
//   Month by Month   the period's months as bars
//   Open With        what each side still holds or owes - shown, not counted
// This page is Accounting's and management's reading of the person: People
// stays HR's (the pay setup is read from it, never changed here).
//
// The PERIOD figures are the list's own row for the person (so the page and
// the list can never disagree); the years, months, vendors and what is open
// come from GET /accounting/compensation/person. Every posted amount opens
// its ledger lines and every worked-out figure how it is made. The worksheet
// saves nothing to anybody: what is typed is the Bonuses view's own entry for
// the person, kept in this browser.

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const num = (n) => Number(n) || 0;
const r2 = (n) => Math.round(num(n) * 100) / 100;
const share = (part, whole) => (whole > 0 ? `${Math.round(part / whole * 100)}%` : '');
const monthEnd = (m) => `${m}-${String(new Date(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0).getDate()).padStart(2, '0')}`;
const nextMonth = (m) => { const d = new Date(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
const listWords = (names, max = 3) => (names.length <= 1 ? names.join('') : names.length <= max ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : `${names.slice(0, max).join(', ')} and ${names.length - max} more`);
const FAILED = { bonuses: 'bonus reasons', advances: 'cash advances', leave: 'time off balances', reimbursements: 'reimbursements', equipment: 'equipment', 'payroll journal': 'the payroll journal', months: 'the months', vendors: 'the vendors' };

/** One column of Line by Line: a title with its total, the period and the prior side by side, a total row. */
function LineColumn({ title, total, prior, curHead, priorHead, rows, empty, children }) {
  return (
    <div className="acct-cp-col">
      <h3><span>{title}</span><span>{formatAmount(total)}</span></h3>
      <div className="acct-cp-colhead"><span>{curHead}</span><span>{priorHead}</span></div>
      {!rows.length && <p className="acct-cp-after">{empty}</p>}
      {rows.map((r) => (
        <div className="acct-cp-ln" key={r.key}>
          <span className="lb">{r.label}{r.note && <small>{r.note}</small>}</span>
          <span className="a">{r.curNode ?? <DrillAmount value={r.cur} label={`${r.label}, ${curHead}`} onOpen={r.onCur} />}</span>
          <span className="b">{r.curNode ? '' : <DrillAmount value={r.prior} label={`${r.label}, ${priorHead}`} onOpen={r.onPrior} />}</span>
        </div>
      ))}
      {rows.length > 0 && (
        <div className="acct-cp-ln tot"><span className="lb">Total</span><span className="a">{formatAmount(total)}</span><span className="b">{formatAmount(prior)}</span></div>
      )}
      {children}
    </div>
  );
}

export default function CompensationPerson({
  who, row, report, loading, error, stepUp, onRetry, asked, syncTick, payMeta, payPending, peers, hoursPending, lastYear, lastYearBonus,
  draft, onDraft, periodControl, refresh, onBack, onRange, onLines, onHours, onExplain, onNetPay, goFor, onStatement, onPayHistory, exportItems, curLabel, priorLabel,
}) {
  // The years, months, vendors and what is open: this person's own read. The last answer stays while the next one loads.
  const [data, setData] = useState(null);
  const [read, setRead] = useState({ loading: !!who.code, error: '', stepUp: false });
  // Counted up when the identity check this read asked for has been given: the read runs again
  // (the list's own reads never bring this one back, so the page stood on the check for good).
  const [again, setAgain] = useState(0);
  useEffect(() => {
    if (!who.code) return undefined;
    let alive = true;
    setRead((s) => ({ ...s, loading: true, error: '', stepUp: false }));
    api.getCompensationPerson(who.code, asked[0], asked[1])
      .then((d) => { if (alive) { setData(d); setRead({ loading: false, error: '', stepUp: false }); } })
      .catch((e) => { if (alive) setRead({ loading: false, error: isStepUpRequired(e) ? '' : (e?.message || 'Could not read this person from the ledger.'), stepUp: isStepUpRequired(e) }); });
    return () => { alive = false; };
  }, [who.code, asked[0], asked[1], syncTick, again]); // eslint-disable-line react-hooks/exhaustive-deps

  const annualHours = payMeta?.annualHours || 2080;
  // The list's row; with nothing on the ledger in this period, the person's pay alone.
  const subject = useMemo(() => {
    if (row) return row;
    const p = (payMeta?.people || []).find((x) => (who.email ? x.email === who.email : who.code && x.code === who.code)) || null;
    return { ...combine([]), people: 1, code: who.code, codes: [who.code].filter(Boolean), name: who.name, email: who.email, pay: p,
      companyName: p?.companyName || '', department: p?.department || '', title: p?.title || '', blank: true };
  }, [row, payMeta, who]);
  const name = subject.name || data?.name || who.name || who.code;
  const first = firstName(name);
  const pay = subject.pay || null;
  const contractor = isContractor(subject);
  const usd = !pay?.currency || pay.currency === 'USD';
  const cur = subject.cur || {};
  const prior = subject.prior || {};
  const job = contractor ? 'work' : 'job';

  const years = useMemo(() => yearRows(data, pay, { annualHours }), [data, pay, annualHours]);
  const life = useMemo(() => lifeTotals(years), [years]);
  const months = useMemo(() => {
    const by = new Map(monthBars(data).map((m) => [m.key, m]));
    const out = [];
    if (!data?.from) return out;
    const last = (data.through || data.to).slice(0, 7);
    for (let m = data.from.slice(0, 7); m <= last && out.length < 36; m = nextMonth(m)) out.push(by.get(m) || { key: m, values: {}, accounts: {}, parts: [0, 0, 0], share: [0, 0, 0] });
    return out;
  }, [data]);
  const peersLine = useMemo(() => bonusPeers(peers, subject), [peers, subject]);
  const held = data?.openWith || null;
  const recorded = useMemo(() => bonusesByYear(held?.bonuses), [held]);

  const heading = `${name}${subject.code ? ` (${subject.code})` : ''}`;
  const table = () => statementTable(subject, { name: heading, curLabel, priorLabel, annualHours });
  const [printing, setPrinting] = useState(false);
  const [printError, setPrintError] = useState('');
  const print = async () => {
    setPrinting(true);
    setPrintError('');
    try { await printPdf(() => linesFile(table(), 'pdf')); } catch (e) { setPrintError(e?.message || 'Could not build the page to print.'); } finally { setPrinting(false); }
  };

  // ── What an amount opens.
  const lines = (key, period, account = null) => onLines(subject, name, key, period, account);
  // A year or a month of this person: its own figures, accounts and days.
  const slice = (s, from, to) => ({ subject: { codes: subject.codes, code: subject.code, hasRate: data?.hasRate, cur: s.values, accounts: { cur: s.accounts }, workersComp: { cur: s.workersComp || [] } }, range: { from, to } });
  const sliceLines = (s, from, to, key, title) => { const x = slice(s, from, to); onLines(x.subject, name, key, 'cur', null, null, { range: x.range, title }); };

  // ── The worksheet: one bonus being thought about. Nothing is saved to anybody.
  // The AMOUNT is what is kept: typed as a percent or as weeks it is worked out once, and
  // switching how it is entered only changes how the same amount reads - never the amount.
  const [mode, setMode] = useState('amount');
  const [amount, setAmount] = useState(num(draft));
  const [typed, setTyped] = useState(draft ? String(draft) : '');
  const work = bonusWorkout({ value: amount, pay, cur, lastYearBonus });
  const type = (text) => {
    const clean = text.replace(/[^0-9.,]/g, '');
    const next = bonusWorkout({ mode, value: num(clean.replace(/,/g, '')), pay }).amount;
    setTyped(clean);
    setAmount(next);
    onDraft(next);
  };
  const switchMode = (m) => {
    const base = work.base;
    const v = m === 'amount' ? amount : !base ? 0 : m === 'pct' ? amount / base * 100 : amount / (base / 52);
    setMode(m);
    setTyped(v ? String(r2(v)) : '');
  };
  const sym = payMoney(0, pay?.currency || 'USD').replace(/[0-9.,]/g, '') || '$';
  const money = (n) => payMoney(n, pay?.currency || 'USD');

  if (stepUp || read.stepUp) return <StepUpNeeded label="Payroll, benefits and taxes by person." onVerified={() => { setAgain((n) => n + 1); onRetry(); }} />;

  const allIn = num(cur.allIn);
  const than = moreOrLess(allIn, prior.allIn);
  const phrase = periodPhrase(report);
  const short = periodShort(report) || 'This Period';
  const beforeShort = priorShort(report);
  const hoursMin = num(subject.regMin) + num(subject.overtimeMin);
  const perHour = insight(subject).costPerHour;
  const lc = pay?.lastChange;
  const historyCount = (pay?.history || []).length;
  const hasPayroll = !!num(cur.totalPayroll) || !!num(prior.totalPayroll);
  const showOnTop = hasPayroll || !!num(cur.onTop) || !!num(prior.onTop);
  const both = (k) => !!num(cur[k]) || !!num(prior[k]);
  const lineRow = (key, label, note = '') => ({ key, label, note, cur: cur[key], prior: prior[key], onCur: () => lines(key, 'cur'), onPrior: () => lines(key, 'prior') });
  const accountRow = (a, line, part) => {
    // The person's own name as the vendor says nothing: only ANOTHER vendor is named.
    const through = vendorsFor(data, a.account, part, name);
    return {
      key: `${part}-${a.account}`, label: part === 'fees' ? `Fees - ${a.title || a.account}` : a.title || a.account,
      note: [a.account, through && (part === 'fees' ? `paid through ${through}` : through)].filter(Boolean).join(' · '),
      cur: a.amount, prior: a.prior, onCur: () => lines(part, 'cur', a.account), onPrior: () => lines(part, 'prior', a.account),
    };
  };
  const paidRows = [
    ...[['regular', 'Regular Pay'], ['overtime', 'Overtime'], ['sick', 'Sick Pay'], ['vacation', 'Vacation Pay'], ['bonus', 'Bonuses']].filter(([k]) => both(k)).map(([k, l]) => lineRow(k, l)),
    ...partAccounts(subject, 'otherBenefits', 'fees').map((a) => accountRow(a, 'otherBenefits', 'fees')),
  ];
  const noRate = subject.hasRate === false && !!num(cur.totalPayroll);
  const onTopRows = [
    lineRow('totalTaxes', 'Employer Payroll Taxes', 'Social Security, Medicare, FUTA, SUTA, ETT'),
    lineRow('health', 'Health Insurance', `The premium on the company's books. What ${first} pays toward it comes off the paycheck.`),
    lineRow('k401', '401(k)', 'Company contribution'),
    noRate ? { key: 'workersComp', label: "Workers' Comp", note: 'HR or payroll adds the rate on People > Pay, Benefits & Bank.', curNode: <span style={{ color: 'var(--warn-fg)' }}>No rate set</span> }
      : lineRow('workersComp', "Workers' Comp", (subject.workersComp?.cur || []).map((w) => `${pctOf(w.ratePct)} of ${formatAmount(w.gross)} gross wages`).join('; ')),
  ].filter((r) => r.curNode || both(r.key));
  const supportRows = partAccounts(subject, 'otherBenefits', 'support').map((a) => accountRow(a, 'otherBenefits', 'support'));
  const taxesOut = Math.abs(num(cur.totalWithheld));
  const dedOut = Math.abs(num(cur.totalDeductions));
  const gap = Math.abs(num(cur.netPayGap)) >= 0.01;

  const bonusYears = [...years].reverse();
  const anyBonus = bonusYears.some((y) => num(y.values.bonus)) || (held?.bonuses || []).length > 0;
  const openRows = [];
  if (held) {
    const adv = held.advances || [];
    const owed = adv.reduce((s, a) => s + num(a.balance), 0);
    openRows.push({ key: 'adv', label: 'Cash advance still owed', note: adv.map((a) => `${payMoney(a.amount, a.currency)} advanced${a.paidOn ? ` ${formatDate(a.paidOn)}` : ''}, ${payMoney(a.repaid, a.currency)} repaid through payroll`).join('; '),
      value: owed ? payMoney(owed, adv[0]?.currency) : null });
    if (num(cur.advancesGiven) || num(cur.advancesRepaid)) {
      openRows.push({ key: 'advLedger', label: `Cash advances on the ledger ${phrase}, given less repaid`, note: `${formatAmount(cur.advancesGiven)} given, ${formatAmount(cur.advancesRepaid)} repaid`,
        node: <DrillAmount value={cur.advances} label="Cash advances on the ledger" onOpen={() => lines('advances', 'cur')} /> });
    }
    const vac = held.leave ? num(held.leave.vacation) : 0;
    if (held.leave) {
      const hourly = pay && num(pay.rate) > 0 ? (pay.payType === 'salary' ? num(pay.rate) * 12 / annualHours : num(pay.rate)) : 0;
      openRows.push({ key: 'vac', label: 'Vacation earned and not taken', note: vac > 0 ? `${formatHoursHM(vac)} hours${hourly ? ", at today's rate" : ''}` : '',
        value: vac > 0 ? (hourly ? money(r2(vac * hourly)) : `${formatHoursHM(vac)} hours`) : null });
    }
    const re = held.reimbursements || [];
    openRows.push({ key: 're', label: 'Reimbursements waiting', note: listWords(re.map((x) => x.item).filter(Boolean)),
      value: re.length ? [...new Set(re.map((x) => x.currency || 'USD'))].map((c) => payMoney(re.filter((x) => (x.currency || 'USD') === c).reduce((s, x) => s + num(x.amount), 0), c)).join(' and ') : null });
    const eq = held.equipment || [];
    const worth = eq.reduce((s, x) => s + num(x.value), 0);
    openRows.push({ key: 'eq', label: 'Company equipment in hand', note: eq.length ? `${listWords(eq.map((x) => x.name).filter(Boolean))}, from Item Management` : '',
      value: eq.length ? (worth ? payMoney(worth, 'USD') : `${eq.length} ${eq.length === 1 ? 'item' : 'items'}`) : null });
  }
  const failed = (data?.failed || []).map((f) => FAILED[f] || f);

  return (
    <div className="acct-cp" data-testid="compensation-person">
      <div className="acct-cp-top">
        <div className="acct-cp-who">
          <button type="button" className="acct-cp-back" onClick={onBack}><ArrowLeft size={13} aria-hidden="true" />Employee Compensation</button>
          <div className="acct-cp-id">
            <Avatar email={subject.email} name={name} size={48} card={false} />
            <div>
              <h2>{name}</h2>
              <p>
                {[subject.title, subject.department, subject.companyName, pay ? `${contractor ? 'Contractor' : 'Employee'}${pay.payType ? `, paid ${pay.payType === 'salary' ? 'monthly' : 'hourly'}` : ''}` : ''].filter(Boolean).join(' · ') || subject.code}
                {pay?.startDate && <><br />{contractor ? 'Started' : 'Hired'} {formatDate(pay.startDate)}{pay.tenureMonths != null ? `, ${tenureText(pay.tenureMonths).toLowerCase()} with us` : ''}</>}
                {leftWords(subject) && <><br />{leftWords(subject)}</>}
              </p>
            </div>
          </div>
        </div>
        <div className="acct-cp-tools">
          {periodControl}
          <span className="acct-cp-btns">
            {refresh}
            <button type="button" style={{ ...control, cursor: 'pointer' }} onClick={() => onStatement(subject, name)} title="Intacct's Employee Compensation Report for this person, line for line">Intacct Layout</button>
            <button type="button" style={{ ...control, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6 }} onClick={print} disabled={printing || loading} aria-busy={printing}><Printer size={14} aria-hidden="true" />Print</button>
            <ExportMenu items={exportItems(table)} disabled={loading} />
          </span>
        </div>
      </div>
      {printError && <ErrorBanner message={printError} />}
      {subject.nameMismatch && (
        <p role="alert" className="acct-cp-alert"><WarnMark />In People, {subject.code} is on {subject.nameMismatch}&apos;s record, so no pay setup is shown here. Fix the employee code on People &gt; Job.</p>
      )}

      {loading ? <LoadingDots hint="Reading the ledger for the period." /> : error ? <ErrorBanner message={error} onRetry={onRetry} /> : (
        <>
          <div className="acct-cp-lead">
            <div className="l">
              {allIn > 0 ? (
                <p className="acct-cp-big">{first} has cost the company <strong>{wholeDollars(allIn)}</strong> {phrase}{than ? `, ${than} ${priorWords(report)}` : ''}.</p>
              ) : (
                <p className="acct-cp-big">Nothing on the ledger carries {first} {phrase}.</p>
              )}
              {allIn > 0 && (
                <>
                  <div className="acct-cp-split" role="img" aria-label={`Paid to ${first} ${share(cur.paid, allIn)}, company paid on top ${share(cur.onTop, allIn) || '0%'}, spent in support ${share(cur.support, allIn) || '0%'}`}>
                    {num(cur.paid) > 0 && <i className="c1" style={{ flex: num(cur.paid) }} />}
                    {num(cur.onTop) > 0 && <i className="c2" style={{ flex: num(cur.onTop) }} />}
                    {num(cur.support) > 0 && <i className="c3" style={{ flex: num(cur.support) }} />}
                  </div>
                  <div className="acct-cp-legend">
                    <span><i className="dot c1" />Paid to {first} <strong><DrillAmount value={cur.paid} label={`Paid to ${first}`} onOpen={() => lines('paid', 'cur')} /></strong> ({share(cur.paid, allIn)})</span>
                    {num(cur.onTop) > 0 && <span><i className="dot c2" />Company paid on top <strong><DrillAmount value={cur.onTop} label="Company paid on top" onOpen={() => lines('onTop', 'cur')} /></strong> ({share(cur.onTop, allIn)})</span>}
                    {num(cur.support) > 0 && <span><i className="dot c3" />Spent in support of the {job} <strong><DrillAmount value={cur.support} label="Spent in support" onOpen={() => lines('support', 'cur')} /></strong> ({share(cur.support, allIn)})</span>}
                  </div>
                </>
              )}
              {years.length > 0 && (
                <p className="acct-cp-since">
                  {pay?.startDate ? `Since ${formatDate(pay.startDate)}` : `On the ledger since ${years[0].year}`}: <strong>{wholeDollars(life.paid)}</strong> paid to {first}
                  {life.bonus > 0 && <>, <strong>{wholeDollars(life.bonus)}</strong> of it in bonuses</>}, and <strong>{wholeDollars(life.allIn)}</strong> all in.
                </p>
              )}
            </div>
            <div className="r">
              <h3>Pay Today</h3>
              {payPending ? <p className="acct-cp-after">Reading the pay setup from People...</p> : pay && num(pay.rate) > 0 ? (
                <>
                  <div className="acct-cp-rate"><span>{money(pay.rate)}</span> {payUnit(pay.payType)}</div>
                  <p className="acct-cp-facts">
                    Annualized base {money(pay.annualBase)} ({pay.payType === 'salary' ? 'x 12 months' : `x ${annualHours.toLocaleString('en-US')} hours`})
                    <br />{lc ? `Last change ${changeText(lc)} on ${formatDate(lc.effectiveDate)}` : 'No pay change on record'}
                    {pay.upcoming && <><br />Already entered: {payMoney(pay.upcoming.rate, pay.upcoming.currency)} {payUnit(pay.upcoming.payType)} from {formatDate(pay.upcoming.effectiveDate)}</>}
                    {!contractor && (hoursPending ? <><br />Reading Time Clock hours...</> : hoursMin > 0 && (
                      <><br /><button type="button" className="acct-drill" onClick={() => onHours(subject, 'regMin')} title={`Open the days behind ${first}'s hours`}>{formatHM(hoursMin)} hours worked</button> {phrase}
                        {perHour != null && <>, <ExplainFigure label="Cost per hour worked" onOpen={() => onExplain(() => costPerHourExplain(subject, name, curLabel, goFor(subject, name)))}>${formatAmount(perHour)}</ExplainFigure> an hour worked</>}</>
                    ))}
                  </p>
                </>
              ) : (
                <p className="acct-cp-after">{subject.nameMismatch ? 'Not shown: the employee code is on another person in People.' : 'No pay rate is set for this person in People > Pay & Benefits.'}</p>
              )}
              <p className="acct-cp-after">
                {pay && <button type="button" style={linkBtn} onClick={() => onPayHistory(subject)}>Pay History{historyCount ? ` (${historyCount})` : ''}</button>}
                {pay && subject.email && ' · '}
                {subject.email && <button type="button" style={linkBtn} onClick={() => openPersonProfile(subject.email)}>Open {first} in People</button>}
              </p>
            </div>
          </div>

          <section className="acct-cp-sect" aria-label="Bonus">
            <h2>Bonus</h2>
            <div className="acct-cp-two">
              <div>
                <h3>What {first} Has Been Given</h3>
                {read.loading && !data ? <LoadingDots compact hint="Reading every year on the ledger." /> : read.error && !data ? (
                  // A failed read never reads as "none" (the period above may hold a bonus).
                  <p className="acct-cp-after">Past bonuses could not be read.</p>
                ) : !anyBonus ? (
                  <p className="acct-cp-after">No bonus has been paid to {first}.</p>
                ) : (
                  <SideScroll><table className="acct-cp-table">
                    <thead><tr><th style={{ width: 150 }}>Year</th><th>Reason, Where Nexus Has One</th><th className="num">Amount</th>{usd && <th className="num" style={{ width: 150 }}>Of Base Pay Then</th>}</tr></thead>
                    <tbody>
                      {bonusYears.flatMap((y) => {
                        const own = recorded.get(y.year) || [];
                        const b = num(y.values.bonus);
                        return [
                          <tr key={y.year} className={y.now ? 'now' : undefined}>
                            <td>{y.label}</td>
                            <td className="quiet">{own.length ? `${own.length} added on a Time Sheet` : ''}</td>
                            <td className="num"><DrillAmount value={b} label={`Bonuses in ${y.year}`} onOpen={() => sliceLines(y, y.from, y.to, 'bonus', `Bonus, ${y.label}`)} /></td>
                            {usd && <td className="num quiet">{b && y.base > 0 ? pctOf(b / y.base * 100, 1) : ''}</td>}
                          </tr>,
                          ...own.map((o, i) => (
                            <tr key={`${y.year}-${o.date}-${i}`} className="subrow">
                              <td>{o.date ? formatDate(o.date) : ''}</td>
                              <td>{o.description || <span className="quiet">No reason on record</span>}{o.by && <span className="quiet"> · Added by {o.by}</span>}</td>
                              <td className="num">{money(o.amount)}</td>
                              {usd && <td />}
                            </tr>
                          )),
                        ];
                      })}
                    </tbody>
                  </table></SideScroll>
                )}
                {anyBonus && <p className="acct-cp-after">An amount is the ledger&apos;s and opens its lines. A reason is there when the bonus was added on a Time Sheet in Nexus.</p>}
                {peersLine && (
                  <p className="acct-cp-after">
                    {peersLine.department}, {peersLine.people} people: {!peersLine.given ? `no bonuses ${phrase}.`
                      : peersLine.given === 1 || peersLine.low === peersLine.high ? `${peersLine.given} with a bonus ${phrase}, of ${wholeDollars(peersLine.high)}.`
                        : `${peersLine.given} with a bonus ${phrase}, from ${wholeDollars(peersLine.low)} to ${wholeDollars(peersLine.high)}. The middle is ${wholeDollars(peersLine.middle)}.`}
                  </p>
                )}
              </div>
              <div className="acct-cp-work">
                <h3>Work Out a Bonus</h3>
                <div className="ask">
                  <div className="acct-cp-seg" role="group" aria-label="Enter the bonus as">
                    {BONUS_MODES.map((m) => <button key={m.key} type="button" aria-pressed={mode === m.key} className={mode === m.key ? 'on' : undefined} disabled={m.key !== 'amount' && !work.base} onClick={() => switchMode(m.key)}>{m.label}</button>)}
                  </div>
                  <span className="acct-cp-add lg on">
                    {mode === 'amount' && <span aria-hidden="true">{sym}</span>}
                    <input type="text" inputMode="decimal" value={typed} onChange={(e) => type(e.target.value)} placeholder="0"
                      aria-label={mode === 'amount' ? 'Bonus amount' : mode === 'pct' ? 'Bonus as a percent of base pay' : 'Bonus as weeks of pay'} />
                    {mode !== 'amount' && <span aria-hidden="true">{mode === 'pct' ? '%' : 'wk'}</span>}
                  </span>
                </div>
                {mode !== 'amount' && <div className="acct-cp-fact"><span>The bonus</span><span className="num">{money(work.amount)}</span></div>}
                <div className="acct-cp-fact"><span>Share of annualized base</span><span className="num">{work.pctOfBase == null ? 'No pay rate in People' : !work.amount ? '-' : `${pctOf(work.pctOfBase, 1)}, about ${Number(work.weeks).toLocaleString('en-US', { maximumFractionDigits: 1 })} ${Number(work.weeks) === 1 ? 'week' : 'weeks'}`}</span></div>
                <div className="acct-cp-fact">
                  <span>Payroll taxes the company adds{work.taxRate > 0 ? `, at ${first}'s rate ${phrase} (${pctOf(work.taxRate * 100, 1)})` : ''}</span>
                  <span className="num">{work.taxRate > 0 ? money(work.taxes) : contractor ? 'None for a contractor' : usd ? 'No payroll taxes on the ledger yet' : 'None'}</span>
                </div>
                <div className="acct-cp-fact strong"><span>Cost to the company</span><span className="num">{money(work.cost)}</span></div>
                {work.periodBonuses != null && work.amount > 0 && (
                  <>
                    <div className="acct-cp-fact gap"><span>Bonuses {phrase} would come to</span><span className="num">{wholeDollars(work.periodBonuses)}{work.base > 0 ? `, ${pctOf(work.periodBonuses / work.base * 100, 1)} of base` : ''}</span></div>
                    {work.vsLastYear != null && <div className="acct-cp-fact"><span>Against all of {lastYear}</span><span className="num">{work.vsLastYear === 0 ? 'The same' : `${wholeDollars(Math.abs(work.vsLastYear))} ${work.vsLastYear > 0 ? 'more' : 'less'}`}</span></div>}
                    <div className="acct-cp-fact"><span>All in {phrase} would be</span><span className="num">{wholeDollars(work.allIn)}</span></div>
                  </>
                )}
                <p className="acct-cp-after">
                  {!usd && `Worked in ${pay.currency}, the currency ${first} is paid in, and never converted. `}
                  A scratchpad: nothing is saved to {first}, sent or paid. What you type stays in this browser and shows in the Bonuses view. To pay it, add the bonus on {first}&apos;s Time Sheet, as today.
                </p>
              </div>
            </div>
          </section>

          <section className="acct-cp-sect" aria-label="Year by Year">
            <h2>Year by Year</h2>
            {read.error ? <ErrorBanner message={read.error} /> : read.loading && !data ? <LoadingDots compact hint="Reading every year on the ledger." /> : !years.length ? (
              <p className="acct-cp-after">{who.code ? `The ledger carries nothing for ${first} in any year.` : `${first} has no employee ID yet, so the ledger cannot be read for them.`}</p>
            ) : (
              <>
                <SideScroll><table className="acct-cp-table" aria-busy={read.loading}>
                  <thead><tr><th style={{ width: 190 }}>Year</th><th className="num">Rate at Year End</th><th className="num">Paid to {first}</th><th className="num">Of Which Bonuses</th><th className="num">Company Paid on Top</th><th className="num">Spent in Support</th><th className="num">All In</th></tr></thead>
                  <tbody>
                    {years.map((y) => {
                      const cell = (k, label) => <td className="num"><DrillAmount value={y.values[k]} label={`${label}, ${y.label}`} onOpen={() => sliceLines(y, y.from, y.to, k, `${label}, ${y.label}`)} /></td>;
                      return (
                        <tr key={y.year} className={y.now ? 'now' : undefined}>
                          <td><button type="button" style={linkBtn} onClick={() => onRange([`${y.year}-01`, `${y.year}-12`])} title={`Show ${y.year} on this page`}>{y.label}</button></td>
                          <td className="num quiet">{y.rate ? `${payMoney(y.rate.rate, y.rate.currency)} ${payUnit(y.rate.payType)}` : ''}</td>
                          {cell('paid', `Paid to ${first}`)}{cell('bonus', 'Bonuses')}{cell('onTop', 'Company Paid on Top')}{cell('support', 'Spent in Support')}{cell('allIn', 'All In')}
                        </tr>
                      );
                    })}
                    <tr className="total"><td>{pay?.startDate ? (contractor ? 'Since Start' : 'Since Hire') : 'Every Year'}</td><td />
                      <td className="num">{formatAmount(life.paid)}</td><td className="num">{life.bonus ? formatAmount(life.bonus) : ''}</td><td className="num">{life.onTop ? formatAmount(life.onTop) : ''}</td><td className="num">{formatAmount(life.support)}</td><td className="num">{formatAmount(life.allIn)}</td></tr>
                  </tbody>
                </table></SideScroll>
                <p className="acct-cp-after">A year shows that year on this page; an amount opens its ledger lines. Each figure is the ledger&apos;s for the lines that carry {first}.{!usd ? ` The rate is in ${pay.currency} and the ledger in dollars; neither is converted.` : ''}</p>
              </>
            )}
          </section>

          <section className="acct-cp-sect" aria-label="Line by Line">
            <h2>{short}, Line by Line</h2>
            <div className={`acct-cp-tri${showOnTop ? '' : ' duo'}`}>
              <LineColumn title={`Paid to ${first}`} total={cur.paid} prior={prior.paid} curHead={short} priorHead={beforeShort} rows={paidRows} empty={`Nothing was paid to ${first} ${phrase}.`}>
                {!!num(cur.totalPayroll) && (
                  <p className="acct-cp-after">
                    {cur.netPay == null ? 'Take-home is not known for this period: the payroll journal could not be read. Refresh reads it again.' : (
                      <>Take-home was <strong>{wholeDollars(cur.netPay)}</strong>: {wholeDollars(taxesOut)} of taxes withheld{dedOut > 0 ? ` and ${wholeDollars(dedOut)} of ${first}'s own deductions` : ''} came out of the gross first.{' '}
                        {gap && <span style={{ color: 'var(--warn-fg)' }}>Payroll credited a different amount to Payroll Liability. </span>}
                        <button type="button" style={linkBtn} onClick={() => onNetPay(subject, name, 'cur')}>Show What Came Out</button></>
                    )}
                  </p>
                )}
              </LineColumn>
              {showOnTop && (
                <LineColumn title="Company Paid on Top" total={cur.onTop} prior={prior.onTop} curHead={short} priorHead={beforeShort} rows={onTopRows} empty={`The company paid nothing on top ${phrase}.`} />
              )}
              <LineColumn title={`Spent in Support of the ${contractor ? 'Work' : 'Job'}`} total={cur.support} prior={prior.support} curHead={short} priorHead={beforeShort} rows={supportRows} empty={`Nothing was spent in support of ${first}'s ${job} ${phrase}.`}>
                <p className="acct-cp-after">Not pay. Company money spent through or for {first}: every other expense line in Intacct that carries {first}.</p>
              </LineColumn>
            </div>
          </section>

          {months.length > 0 && (
            <section className="acct-cp-sect" aria-label="Month by Month">
              <h2>Month by Month</h2>
              <div className="acct-cp-months">
                {months.map((m) => {
                  const total = num(m.values.allIn);
                  const label = `${MON[Number(m.key.slice(5, 7)) - 1]} ${m.key.slice(0, 4)}`;
                  const to = monthEnd(m.key) > (data.through || data.to) ? (data.through || data.to) : monthEnd(m.key);
                  return (
                    <button key={m.key} type="button" className="m" disabled={!total} title={total ? `${label}: ${formatAmount(total)} all in - paid ${formatAmount(m.values.paid)}, on top ${formatAmount(m.values.onTop)}, in support ${formatAmount(m.values.support)}` : `${label}: nothing posted`}
                      aria-label={`${label}: ${formatAmount(total)} all in${total ? ' - open the ledger lines' : ''}`} onClick={() => sliceLines(m, `${m.key}-01`, to, 'allIn', `All In, ${label}`)}>
                      <span className="bars">
                        {m.share[2] > 0 && <i className="c3" style={{ height: `${m.share[2] * 100}%` }} />}
                        {m.share[1] > 0 && <i className="c2" style={{ height: `${m.share[1] * 100}%` }} />}
                        {m.share[0] > 0 && <i className="c1" style={{ height: `${m.share[0] * 100}%` }} />}
                      </span>
                      <span className="lbl">{MON[Number(m.key.slice(5, 7)) - 1]}</span>
                    </button>
                  );
                })}
              </div>
              <p className="acct-cp-after">A month opens its ledger lines.{data.through < data.to ? ` The last month is through ${formatDate(data.through)}.` : ''}</p>
            </section>
          )}

          <section className="acct-cp-sect" aria-label={`Open With ${first}`}>
            <h2>Open With {first}</h2>
            <p className="acct-cp-sub">What each side still holds or owes. Shown here, not counted as cost above.</p>
            {read.loading && !data ? <LoadingDots compact hint="Reading what is open." /> : !held ? (
              <p className="acct-cp-after">{read.error ? 'Could not be read.' : 'Nothing to show.'}</p>
            ) : (
              <div className="acct-cp-open">
                {openRows.map((r) => (
                  <div className="acct-cp-ln" key={r.key}>
                    <span className="lb">{r.label}{r.note && <small>{r.note}</small>}</span>
                    <span className="a">{r.node || r.value || <span className="quiet">None</span>}</span>
                  </div>
                ))}
              </div>
            )}
            {failed.length > 0 && <p role="alert" className="acct-cp-alert"><WarnMark />Couldn&apos;t load {listWords(failed)}. Refresh reads them again.</p>}
          </section>
        </>
      )}
    </div>
  );
}
