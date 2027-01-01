import { useEffect, useMemo, useRef, useState } from 'react';
import { Lock, FileText, Trash2, Plus } from 'lucide-react';
import { api } from '../api';
import { formatDate } from '../lib/datetime';
import { currencyOptions, moneyPrefix } from '../asset/lib/currency';
import { timeTrackingText } from '../lib/timeTracking';
import { useNameResolver } from '../lib/useNameResolver';
import { DateField } from '../tasks/components';
import { SkeletonBlocks, ErrorBanner } from '../components/AsyncState';
import LoadingButton from '../ui/LoadingButton';
import HoldButton, { HOLD_RECORD_MS } from '../ui/HoldButton';
import { ensureStepUp, isStepUpRequired, StepUpNeeded } from '../stepup/StepUp';
import MealWaiverCard from '../components/MealWaiverCard';
import { useTabDraft } from './useTabDraft';
import { Row, TabHead, Field, EditWords, TabSaveRow, ReadFacts, SecretValue } from './shared';
import { BOX, DATE_BOX, GRID, HINT, maskId } from './lib';
import { formatHoursWords } from '../lib/hoursText';
import { openFile } from '../lib/openFile';

// ── Pay & Benefits (HR Section B - gated by hr_comp grant / owner) ───────────
// Read and edited in place (11/03/2026; it was the Pay, Benefits & Bank
// popup). Pay & Benefits is the one writer of PayrollRate (Charmi, Sep 30) -
// the time sheet only reads. The PAN is shown here read only; Compliance is
// its one editable home. `readOnly` (Oct 7): a manager viewing a direct
// report - no Edit, no upload or delete, and no bank accounts (the server
// sends none to them either).
const PAY_BASIS = [['salary', 'Salary'], ['hourly', 'Hourly'], ['daily', 'Daily'], ['fixed_fee', 'Fixed Fee']];
const PAY_FREQ = [['monthly', 'Monthly'], ['semimonthly', 'Semi-Monthly'], ['biweekly', 'Bi-Weekly'], ['weekly', 'Weekly']];
// Default pay frequency by pay type (Charmi, Aug 4): hourly and US salary ->
// biweekly; India (INR) salary -> monthly.
const defaultPayFreq = (payBasis, currency) => (payBasis === 'hourly' ? 'biweekly' : (currency === 'INR' ? 'monthly' : 'biweekly'));
const BANK_TYPES = [['checking', 'Checking'], ['savings', 'Savings'], ['current', 'Current']];
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const BENEFIT_TYPES = [['health', 'Health'], ['dental', 'Dental'], ['vision', 'Vision'], ['life', 'Life'], ['disability', 'Disability'], ['retirement', 'Retirement / 401k / PF'], ['other', 'Other']];
// "California (Work site: GS Temecula, CA)" - the person's work state and why (work_state.py, Oct 20 2026).
const workStateText = (w) => (w?.state ? `${w.stateName || w.state} (${w.label})` : `Unknown - ${w?.label || 'no work site'}`);
const OT_RULES = [['ca', 'California (daily 8h / 12h, 7th day, weekly 40h)'], ['federal', 'Federal (weekly 40h only)'], ['none', 'None (no US overtime premium)']];
const COMP_DEFAULTS = { base: '', payBasis: 'salary', frequency: 'biweekly', currency: 'USD', effectiveDate: '', history: [], benefits: [], overtimeRule: '', fullDayHours: '8' };
const label = (list, v) => (list.find(([x]) => x === v) || [])[1] || v || '';
const money = (v, cur) => (v ? `${moneyPrefix(cur)}${Number(v).toLocaleString('en-US', Number.isInteger(Number(v)) ? {} : { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '-');
// "$24.50 an hour", "$3,000 every two weeks" - the pay as a person would say it.
// A salary is stored per pay period (routers/hr.py: "base is per the pay
// frequency"), so it is said with its frequency and never as "a month"
// whatever it is (People review, 12/29/2026). One with no frequency is
// monthly, as the server reads it - a Pay History row is the monthly figure.
const PAY_PER = { hourly: 'an hour', daily: 'a day', fixed_fee: 'fixed fee' };
const SALARY_PER = { monthly: 'a month', semimonthly: 'twice a month', biweekly: 'every two weeks', weekly: 'a week' };
const payPer = (c) => (c?.payBasis === 'salary' ? SALARY_PER[c.frequency] || SALARY_PER.monthly : PAY_PER[c?.payBasis] || '');
const payWords = (c) => (c?.base ? `${money(c.base, c.currency)} ${payPer(c)}`.trim() : '');
// What the Base Amount box is asking for, so nobody types a yearly figure.
const BASE_ASKS = { hourly: 'Amount per hour.', daily: 'Amount per day.', fixed_fee: 'Amount of the fixed fee.' };
const baseAsks = (c) => (c?.payBasis === 'salary' ? `Amount per pay period - ${SALARY_PER[c.frequency] || SALARY_PER.monthly}.` : BASE_ASKS[c?.payBasis] || '');
// A box that cannot be changed looks it (review pictures, 12/29/2026):
// style.css has no look for a disabled field, so a locked box drew exactly
// like the live ones beside it. One look for every locked box on this tab -
// the page's quiet surface, muted ink that still reads, no pointer.
// (The color alone, not `background`: a select keeps its arrow.)
const LOCKED_LOOK = { backgroundColor: 'var(--mist)', color: 'var(--muted)', WebkitTextFillColor: 'var(--muted)', opacity: 1, cursor: 'not-allowed' };
const boxStyle = (isLocked) => (isLocked ? { ...BOX, ...LOCKED_LOOK } : BOX);
// What locks with the amount once pay is on file (Neil, 12/29/2026).
const LOCKED_WITH_PAY = ['payBasis', 'frequency', 'currency'];
// The parts of one line with a middle dot between them; a part may be an element.
const dotted = (parts) => parts.filter(Boolean).flatMap((p, i) => (i ? [' · ', p] : [p]));
const otName = (k) => label(OT_RULES, k).split(' (')[0];
/** "CA 8810 · " for a workers' comp entry with a state / class code, else ''. */
const wcClassText = (r) => { const s = [r?.state, r?.classCode].filter(Boolean).join(' '); return s ? `${s} · ` : ''; };

// A section's read that failed, said in the section's own line with a way to
// try again - never "None" over a read that did not answer.
function ReadFailed({ what, onRetry }) {
  return (
    <div role="alert" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 13, color: 'hsl(var(--color-red))', padding: '6px 0' }}>
      <span>Couldn&apos;t load {what}.</span>
      <button type="button" className="pr-quiet" onClick={onRetry}>Retry</button>
    </div>
  );
}

export default function PayTab({ employee, readOnly = false, onGoCompliance, toastOk, toastErr }) {
  const [data, setData] = useState(null);
  const [wc, setWc] = useState({ rates: [], history: [] });
  const [stubs, setStubs] = useState([]);
  const [stubPeriod, setStubPeriod] = useState('');
  const [stubBusy, setStubBusy] = useState(false);
  const [stubDone, setStubDone] = useState(false);
  const [stubOpen, setStubOpen] = useState(false);   // the upload row opens from the title's line
  const [stepLocked, setStepLocked] = useState(false);   // comp/bank need a fresh step-up
  // A failed read is an error with Retry, never an empty record (11/11/2026):
  // an empty record offered Edit, and a save from it replaced the real pay
  // and bank accounts with blanks.
  const [loadError, setLoadError] = useState('');
  const [reload, setReload] = useState(0);
  // The two smaller reads say when they fail too (People review, 12/29/2026):
  // "No rate set yet." over a failed read let a new rate save with no class,
  // state or description over the ones in force.
  const [wcFailed, setWcFailed] = useState(false);
  const [stubsFailed, setStubsFailed] = useState(false);
  const [wcTry, setWcTry] = useState(0);
  const [stubTry, setStubTry] = useState(0);
  const stubFileRef = useRef(null);
  const nameOf = useNameResolver();   // "Changed by" shows a name, never a raw email
  const thisYear = new Date().getFullYear();

  useEffect(() => {
    let live = true;
    api.getCompensation(employee.id)
      .then(r => {
        if (!live) return;
        setStepLocked(false);
        setLoadError('');
        setData({ comp: r.compensation || {}, bank: r.bank || [], payroll: r.payroll || {}, rateHistory: r.rateHistory || [], gstin: r.gstin || '', pan: r.pan || '', ownPayLocked: !!r.ownPayLocked });
      })
      .catch(e => {
        // Compensation/bank require a fresh step-up MFA - show the Verify gate.
        if (isStepUpRequired(e)) { if (live) setStepLocked(true); return; }
        if (live) { setData(null); setLoadError(e?.message || 'Could not load pay and benefits.'); }
      });
    return () => { live = false; };
  }, [employee.id, reload]);
  useEffect(() => {
    if (readOnly) return undefined;
    let live = true;
    api.getWorkersCompRates(employee.id)
      .then(r => { if (live) { setWc(r || { rates: [], history: [] }); setWcFailed(false); } })
      .catch(() => { if (live) setWcFailed(true); });
    return () => { live = false; };
  }, [employee.id, reload, readOnly, wcTry]);
  useEffect(() => {
    let live = true;
    api.hrPaystubs(employee.id)
      .then(r => { if (live) { setStubs(Array.isArray(r) ? r : []); setStubsFailed(false); } })
      .catch(() => { if (live) setStubsFailed(true); });
    return () => { live = false; };
  }, [employee.id, reload, stubTry]);

  // The draft: what the Save row writes (pay, time clock, benefits, bank,
  // GSTIN) plus a new workers' comp rate for a year.
  // Pay already on file changes only through Change Pay (Neil, 12/18/2026) - the
  // server refuses it here too. The basis, frequency and currency lock with
  // the amount (Neil, 12/29/2026).
  const payOnFile = Number(data?.comp?.base) > 0;
  const saved = useMemo(() => {
    if (!data) return null;
    const comp = { ...COMP_DEFAULTS, ...data.comp };
    // A salary on file with no frequency is monthly, as the server reads it -
    // never COMP_DEFAULTS' bi-weekly, which the locked box would then show.
    if (Number(data.comp.base) > 0 && !data.comp.frequency && comp.payBasis === 'salary') comp.frequency = 'monthly';
    if (comp.overtimeRule === undefined || comp.overtimeRule === null) comp.overtimeRule = '';
    // A record saved before Sep 30 has no hours of its own - start from what the time sheet uses today.
    if (!data.comp.fullDayHours && data.payroll?.fullDayHours) comp.fullDayHours = String(data.payroll.fullDayHours);
    return { comp, bank: data.bank, gstin: data.gstin || '', wcYear: String(thisYear), wcRate: '', wcClass: '', wcState: '', wcDesc: '' };
  }, [data, thisYear]);

  const t = useTabDraft(saved, {
    label: 'Pay & Benefits',
    onSave: async (draft) => {
      // The insurer's sheet (Charmi / Neil, 11/05/2026): State | Class Code |
      // Description | Rate Per $100. A box left empty keeps what is in force
      // for that year, so a new year's rate keeps its class and a new class
      // keeps its rate.
      const base = (wc.rates || []).find(r => r.year <= Number(draft.wcYear));
      const classTyped = [draft.wcClass, draft.wcState, draft.wcDesc].some(v => (v || '').trim());
      // The rates could not be read, so there is nothing in force to build a
      // new one on: the pay still saves, the workers' comp boxes wait for Retry.
      const wcBlocked = wcFailed && (draft.wcRate !== '' || classTyped);
      let wcRate = draft.wcRate === '' || wcBlocked ? null : Number(draft.wcRate);
      if (wcRate === null && classTyped && !wcBlocked) {
        if (!base) { toastErr("Enter the workers' comp Rate Per $100 of Wages too."); return false; }
        wcRate = base.ratePct;
      }
      if (wcRate !== null && !(wcRate >= 0 && wcRate <= 100)) { toastErr("The workers' comp rate is per $100 of wages, from 0 to 100."); return false; }
      const wcState = (draft.wcState || '').trim().toUpperCase();
      if (!wcBlocked && wcState && !/^[A-Z]{2}$/.test(wcState)) { toastErr('The workers\' comp state is its two-letter code, e.g. CA.'); return false; }
      // A new account needs its number; one on file keeps its own (Neil, 12/29/2026).
      if (draft.bank.some(a => !a.id && !String(a.number || '').trim())) { toastErr('Enter the account number for the new bank account.'); return false; }
      const payDirty = JSON.stringify({ comp: draft.comp, bank: draft.bank, gstin: draft.gstin }) !== JSON.stringify({ comp: saved.comp, bank: saved.bank, gstin: saved.gstin });
      if (wcBlocked && !payDirty) { toastErr("Workers' comp could not be loaded - retry before changing it."); return false; }
      const up = await ensureStepUp();
      if (!up.ok) { if (!up.cancelled) toastErr('Identity check did not complete.'); return false; }
      let paySaved = false;
      try {
        if (payDirty) {
          const clean = { ...draft.comp }; delete clean.history;   // the server owns history
          // Pay on file: the three locked with it go back exactly as they are
          // stored - one the record never had is left out - so a default
          // drawn in a locked box is never saved as a change.
          if (payOnFile) for (const k of LOCKED_WITH_PAY) { if (k in data.comp) clean[k] = data.comp[k]; else delete clean[k]; }
          // An account on file goes back by its id with no number, which keeps
          // the stored one; a number is sent only when one was typed. The
          // last four are the server's to send, never ours.
          const bankOut = draft.bank.map(acc => {
            const out = { ...acc }; delete out.numberLast4;
            if (out.id && !String(out.number || '').trim()) delete out.number;
            return out;
          });
          // The PAN is left out: Compliance is where it changes (null = unchanged on the server).
          await api.saveCompensation(employee.id, { compensation: clean, bank: bankOut, gstin: draft.gstin });
          paySaved = true;
        }
        if (wcRate !== null) {
          await api.addWorkersCompRate(employee.id, {
            year: Number(draft.wcYear), ratePct: wcRate,
            classCode: (draft.wcClass || '').trim() || base?.classCode || '',
            state: wcState || base?.state || '',
            description: (draft.wcDesc || '').trim() || base?.description || '',
          });
        }
        if (wcBlocked) {
          // The re-read asks for the rates again too, so Save can be pressed once they answer.
          setReload(n => n + 1);
          toastErr("Pay saved. Workers' comp could not be loaded - retry before changing it.");
          return false;
        }
        toastOk('Pay & Benefits saved.');
        setReload(n => n + 1);
        return true;
      } catch (e) {
        // Pay that saved is never reported as unsaved, and the screen re-reads
        // it so Discard does not show the old figures (People review, 11/16/2026).
        if (paySaved) {
          setReload(n => n + 1);
          toastErr(`Pay saved, but the workers' comp rate was not: ${e?.message || 'it could not be saved.'}`);
        } else {
          toastErr(e?.message || 'Could not save compensation.');
        }
        return false;
      }
    },
  });

  if (stepLocked) return <StepUpNeeded label="Compensation, bank and paystub details are confidential." onVerified={() => setReload(n => n + 1)} />;

  const uploadStub = async (file) => {
    if (!file) return;
    setStubBusy(true); setStubDone(false);
    try {
      const form = new FormData();
      form.append('file', file);
      form.append('period', stubPeriod);
      const created = await api.hrPaystubUpload(employee.id, form);
      setStubs(s => [created, ...s]);
      setStubPeriod(''); setStubDone(true);
    } catch (e) { toastErr?.(e?.message || 'Could not upload the paystub.'); }
    finally { setStubBusy(false); if (stubFileRef.current) stubFileRef.current.value = ''; }
  };
  const openStub = async (id) => {
    try { await openFile(() => api.getDocUrl(id)); }
    catch (e) { toastErr?.(e?.message || 'Could not open the paystub.'); }
  };
  // One record, gone for good: held on its row (HOLD_RECORD_MS); a refusal shows under the button.
  const deleteStub = async (id) => {
    await api.deleteEmployeeDoc(id);
    setStubs(s => s.filter(x => x.id !== id));
  };

  const d = t.draft || saved;
  const comp = d?.comp || {};
  const setC = (k, v) => t.patch({ comp: { ...comp, [k]: v } });
  const benefits = comp.benefits || [];
  const setBenefits = (list) => t.patch({ comp: { ...comp, benefits: list } });
  const bank = d?.bank || [];
  const setBank = (list) => t.patch({ bank: list });
  const gstinBad = !!d?.gstin && !GSTIN_RE.test(d.gstin);
  // GSTIN and PAN are Indian tax IDs: shown for people in India (or paid in INR),
  // and wherever one is already on file so nothing saved is hidden (Neil, 11/12/2026).
  const india = data?.payroll?.country === 'IN' || comp.currency === 'INR' || !!data?.gstin || !!data?.pan;
  const wcNow = (wc.rates || []).find(r => r.year <= thisYear);
  const payroll = data?.payroll || {};
  const locked = !!data?.ownPayLocked;
  // The four pay boxes are locked by pay on file, or by the lock on one's own pay.
  const payLocked = payOnFile || locked;
  const sel = (id, value, onChange, opts, disabled = false) => (
    <select id={id} className="form-input" style={boxStyle(disabled)} value={value} disabled={disabled} onChange={ev => onChange(ev.target.value)}>
      {opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
    </select>
  );

  return (
    <div className="pr-ov-wrap">
      {loadError ? <ErrorBanner message={loadError} onRetry={() => { setLoadError(''); setReload(n => n + 1); }} />
        : !data ? <SkeletonBlocks count={4} height={44} /> : (
        <div className="pr-ov has-rail">
        <div className="pr-ov-main pr-tab-col">
          <TabHead title="Pay" first>
            <span className="pr-ov-meta"><Lock size={12} /> {readOnly ? 'Read only · your direct report' : 'Restricted · compensation grant'}</span>
            {!readOnly && !t.editing && <EditWords onClick={t.startEdit} />}
          </TabHead>
          {t.editing && locked && (
            <div data-testid="own-pay-hint" style={{ fontSize: 12, color: 'var(--muted)', padding: '8px 0', display: 'flex', alignItems: 'center', gap: 6 }}>
              <Lock size={12} /> Another administrator or HR sets your pay - you can still update your bank accounts.
            </div>
          )}

          {/* One line for the four boxes that lock together once pay is on file (Neil, 12/29/2026). */}
          {t.editing && payOnFile && (
            <div data-testid="pay-on-file-hint" style={{ fontSize: 12, color: 'var(--muted)', padding: '8px 0', display: 'flex', alignItems: 'center', gap: 6 }}>
              <Lock size={12} /> On file - change it with Change Pay on their profile: they sign a letter and the history is kept.
            </div>
          )}

          {t.editing ? (
            <fieldset disabled={locked} data-testid="comp-pay-fields" style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
              <div style={GRID}>
                <Field label="Base Amount" htmlFor="pay-base" hint={payOnFile ? undefined : baseAsks(comp)}><input id="pay-base" className="form-input" style={boxStyle(payLocked)} type="number" value={comp.base} disabled={payOnFile} onChange={ev => setC('base', ev.target.value)} /></Field>
                <Field label="Currency" htmlFor="pay-currency">
                  <select id="pay-currency" className="form-input" style={boxStyle(payLocked)} value={comp.currency} disabled={payOnFile} onChange={ev => { const cur = ev.target.value; t.patch({ comp: { ...comp, currency: cur, frequency: defaultPayFreq(comp.payBasis, cur) } }); }}>
                    {currencyOptions().map(o => <option key={o.code} value={o.code}>{o.label}</option>)}
                  </select>
                </Field>
                <Field label="Pay Basis" htmlFor="pay-basis">{sel('pay-basis', comp.payBasis, b => t.patch({ comp: { ...comp, payBasis: b, frequency: defaultPayFreq(b, comp.currency) } }), PAY_BASIS, payLocked)}</Field>
                <Field label="Pay Frequency" htmlFor="pay-frequency">{sel('pay-frequency', comp.frequency, v => setC('frequency', v), PAY_FREQ, payLocked)}</Field>
                <Field label="Effective Date" hint="A changed base applies from this date; days before it keep the old rate. Leave the date as it is to correct the current record.">
                  <DateField value={comp.effectiveDate || ''} onChange={v => setC('effectiveDate', v || '')} title="Effective Date" placeholder="Pick a date" disabled={locked} color={locked ? LOCKED_LOOK.color : undefined} style={locked ? { ...DATE_BOX, background: LOCKED_LOOK.backgroundColor, cursor: LOCKED_LOOK.cursor } : DATE_BOX} />
                </Field>
              </div>
            </fieldset>
          ) : (
            <ReadFacts items={[
              { label: 'Base Pay', value: payWords(data.comp) },
              { label: 'Pay Frequency', value: data.comp.base ? label(PAY_FREQ, data.comp.frequency) : '' },
              { label: 'Effective', value: formatDate(data.comp.effectiveDate) },
            ]} />
          )}

          <TabHead title="Pay History" />
          {(data.rateHistory || []).length === 0
            ? <div style={{ fontSize: 13, color: 'var(--muted)', padding: '6px 0' }}>No pay recorded yet.</div>
            : (
              <table className="pr-table">
                <thead><tr>{['Pay', 'From', 'Changed By'].map(h => <th key={h}>{h}</th>)}</tr></thead>
                <tbody>
                  {data.rateHistory.map((h, i) => (
                    <tr key={h.id || i} style={{ fontWeight: i === 0 ? 600 : 400 }}>
                      <td>{payWords(h)}{i === 0 ? <span style={{ fontWeight: 400, color: 'var(--muted)' }}> - today</span> : ''}</td>
                      <td>{h.effectiveDate ? formatDate(h.effectiveDate) : 'The start'}</td>
                      <td style={{ color: 'var(--muted)' }}>{[h.changedBy ? nameOf(h.changedBy) : '', h.changedAt ? formatDate(h.changedAt) : ''].filter(Boolean).join(', ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

          <TabHead title="Benefits & Deductions" />
          {t.editing ? (
            <>
              {benefits.map((bn, i) => (
                <div key={i} style={{ borderBottom: '1px solid var(--line)', padding: '4px 0 12px' }}>
                  <div style={GRID}>
                    <Field label="Type" htmlFor={`bn-type-${i}`}>{sel(`bn-type-${i}`, bn.type, v => setBenefits(benefits.map((x, j) => (j === i ? { ...x, type: v } : x))), BENEFIT_TYPES)}</Field>
                    <Field label="Plan / Provider" htmlFor={`bn-plan-${i}`}><input id={`bn-plan-${i}`} className="form-input" style={BOX} value={bn.plan || ''} onChange={ev => setBenefits(benefits.map((x, j) => (j === i ? { ...x, plan: ev.target.value } : x)))} /></Field>
                    <Field label="Per-Paycheck Deduction" htmlFor={`bn-ded-${i}`}><input id={`bn-ded-${i}`} className="form-input" style={BOX} type="number" value={bn.deduction ?? ''} onChange={ev => setBenefits(benefits.map((x, j) => (j === i ? { ...x, deduction: ev.target.value } : x)))} placeholder={`in ${comp.currency}`} /></Field>
                    <Field label="Note" htmlFor={`bn-note-${i}`}><input id={`bn-note-${i}`} className="form-input" style={BOX} value={bn.note || ''} onChange={ev => setBenefits(benefits.map((x, j) => (j === i ? { ...x, note: ev.target.value } : x)))} /></Field>
                  </div>
                  <button type="button" aria-label={`Remove ${label(BENEFIT_TYPES, bn.type) || 'this'} benefit`} onClick={() => setBenefits(benefits.filter((_, j) => j !== i))} style={{ marginTop: 8, background: 'none', border: 'none', color: 'hsl(var(--color-red))', fontSize: 12, fontWeight: 600, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 5, padding: 0 }}><Trash2 size={12} /> Remove</button>
                </div>
              ))}
              <button type="button" className="secondary-btn" onClick={() => setBenefits([...benefits, { type: 'health', plan: '', deduction: '', note: '' }])} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginTop: 8 }}><Plus size={13} /> Add Benefit / Deduction</button>
            </>
          ) : (data.comp.benefits || []).length === 0
            ? <div style={{ fontSize: 13, color: 'var(--muted)', padding: '6px 0' }}>None recorded.</div>
            : data.comp.benefits.map((bn, i) => <Row key={`bn${i}`} label={label(BENEFIT_TYPES, bn.type)} value={[bn.plan, bn.deduction && `${money(bn.deduction, data.comp.currency)}/paycheck`, bn.note].filter(Boolean).join(' · ')} />)}

          {!readOnly && (
            <>
              <TabHead title="Bank Accounts" />
              {t.editing ? (
                <>
                  {bank.map((acc, i) => {
                    // An account on file starts with an empty number box: empty = keep
                    // the stored one, so clearing what was typed is no change at all.
                    const setAcc = (k, v) => setBank(bank.map((x, j) => {
                      if (j !== i) return x;
                      const next = { ...x, [k]: v };
                      if (k === 'number' && !v && x.id) delete next.number;
                      return next;
                    }));
                    return (
                      <div key={i} style={{ borderBottom: '1px solid var(--line)', padding: '4px 0 12px' }}>
                        <div style={GRID}>
                          <Field label="Account Holder" htmlFor={`bk-holder-${i}`}><input id={`bk-holder-${i}`} className="form-input" style={BOX} value={acc.holder || ''} onChange={ev => setAcc('holder', ev.target.value)} /></Field>
                          <Field label="Bank Name" htmlFor={`bk-name-${i}`}><input id={`bk-name-${i}`} className="form-input" style={BOX} value={acc.bankName || ''} onChange={ev => setAcc('bankName', ev.target.value)} /></Field>
                          <Field label="Account Number" htmlFor={`bk-number-${i}`}><input id={`bk-number-${i}`} className="form-input" style={BOX} value={acc.number || ''} onChange={ev => setAcc('number', ev.target.value)} autoComplete="off"
                            placeholder={acc.id && acc.numberLast4 ? `Ending ${acc.numberLast4} - type to replace` : undefined} /></Field>
                          <Field label="Routing / IFSC" htmlFor={`bk-routing-${i}`}><input id={`bk-routing-${i}`} className="form-input" style={BOX} value={acc.routingOrIfsc || ''} onChange={ev => setAcc('routingOrIfsc', ev.target.value)} /></Field>
                          <Field label="Type" htmlFor={`bk-type-${i}`}>{sel(`bk-type-${i}`, acc.type || 'checking', v => setAcc('type', v), BANK_TYPES)}</Field>
                        </div>
                        <button type="button" aria-label={`Remove bank account ${i + 1}`} onClick={() => setBank(bank.filter((_, j) => j !== i))} style={{ marginTop: 8, background: 'none', border: 'none', color: 'hsl(var(--color-red))', fontSize: 12, fontWeight: 600, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 5, padding: 0 }}><Trash2 size={12} /> Remove</button>
                      </div>
                    );
                  })}
                  <button type="button" className="secondary-btn" onClick={() => setBank([...bank, { holder: '', bankName: '', number: '', routingOrIfsc: '', type: 'checking' }])} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginTop: 8 }}><Plus size={13} /> Add Bank Account</button>
                  {india && <div style={GRID}>
                    <Field label="GSTIN" htmlFor="comp-gstin">
                      <input id="comp-gstin" className="form-input" style={{ ...BOX, textTransform: 'uppercase', borderColor: gstinBad ? 'hsl(var(--color-red))' : undefined }} value={d.gstin} maxLength={15}
                        onChange={ev => t.patch({ gstin: ev.target.value.toUpperCase().replace(/\s/g, '') })} placeholder="e.g. 27ABCDE1234F1Z5" aria-invalid={gstinBad} />
                      <div style={{ ...HINT, color: gstinBad ? 'hsl(var(--color-red))' : 'var(--muted)' }}>
                        {gstinBad ? 'Not a valid GSTIN - 15 characters, like 27ABCDE1234F1Z5.' : "Printed on the person's invoices when set."}
                      </div>
                    </Field>
                  </div>}
                </>
              ) : (
                <>
                  {data.bank.length === 0
                    ? <div style={{ fontSize: 13, color: 'var(--muted)', padding: '6px 0' }}>None recorded.</div>
                    : data.bank.map((acc, i) => {
                      // The number is its last four with Show beside it (Neil, 12/29/2026).
                      const parts = dotted([acc.holder,
                        acc.numberLast4 && <SecretValue key="number" last4={acc.numberLast4} name="account number" toastErr={toastErr}
                          reveal={() => api.revealPersonSecret(employee.id, { what: 'bank', id: acc.id })} />,
                        acc.routingOrIfsc, label(BANK_TYPES, acc.type)]);
                      return <Row key={`${employee.id}-${acc.id || i}`} label={acc.bankName || 'Account'} value="">{parts.length ? parts : null}</Row>;
                    })}
                  {data.gstin && <Row label="GSTIN" value={maskId(data.gstin)} />}
                </>
              )}
              {/* PAN: one editable home - Compliance (11/03/2026). */}
              {india && <div data-testid="pay-pan" style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 0', borderBottom: '1px solid var(--line)', flexWrap: 'wrap' }}>
                <span className="pr-row-label" style={{ width: 170, flexShrink: 0 }}>PAN</span>
                <span style={{ fontSize: 13, color: data.pan ? 'var(--ink)' : 'var(--muted)', flex: 1 }}>{data.pan ? maskId(data.pan) : '-'}</span>
                {onGoCompliance && (
                  <button type="button" className="secondary-btn" onClick={onGoCompliance} style={{ fontSize: 12 }}>Edit in Compliance</button>
                )}
              </div>}
            </>
          )}

          {t.editing && <TabSaveRow t={t} saveDisabled={gstinBad} note="Saves pay, time clock, workers' comp, benefits and bank accounts." />}

          <TabHead title="Paystubs">
            {!readOnly && !stubOpen && <button type="button" className="pr-quiet" onClick={() => setStubOpen(true)}><Plus size={13} aria-hidden="true" />Upload</button>}
          </TabHead>
          {!readOnly && stubOpen && (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', margin: '8px 0', flexWrap: 'wrap' }}>
              <input className="form-input" placeholder='Pay period, e.g. "Jun 16 - Jun 30, 2026"' value={stubPeriod} data-nx-noguard=""
                onChange={ev => setStubPeriod(ev.target.value)} style={{ flex: 1, minWidth: 200, fontSize: 13 }} aria-label="Pay Period" />
              <input ref={stubFileRef} type="file" accept="application/pdf" style={{ display: 'none' }} onChange={ev => uploadStub(ev.target.files?.[0])} />
              <LoadingButton className="secondary-btn" busy={stubBusy} done={stubDone} onClick={() => stubFileRef.current?.click()}
                busyLabel="Uploading…" doneLabel="Uploaded" style={{ fontSize: 13 }}>Upload PDF</LoadingButton>
            </div>
          )}
          {stubsFailed && <ReadFailed what="paystubs" onRetry={() => setStubTry(n => n + 1)} />}
          {stubs.length === 0
            ? !stubsFailed && <div style={{ fontSize: 13, color: 'var(--muted)', padding: '6px 0' }}>{readOnly ? 'None uploaded.' : 'None uploaded. The employee sees these under Workday.'}</div>
            : stubs.map(s => (
              <div key={s.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '7px 0', borderBottom: '1px solid var(--line)' }}>
                <FileText size={14} style={{ color: 'var(--muted)', flexShrink: 0 }} />
                <button type="button" onClick={() => openStub(s.id)} style={{ flex: 1, textAlign: 'left', background: 'none', border: 'none', cursor: 'pointer', fontSize: 13, fontWeight: 600, color: 'var(--ink)', fontFamily: 'Inter,sans-serif', padding: 0 }}>
                  {s.fileName}
                </button>
                <span style={{ fontSize: 12, color: 'var(--muted)' }}>{formatDate(s.createdAt)}</span>
                {!readOnly && (
                  <HoldButton label="Delete" doneLabel="Deleted" size="sm" holdMs={HOLD_RECORD_MS}
                    ariaLabel="Delete Paystub" onConfirm={() => deleteStub(s.id)} />
                )}
              </div>
            ))}
        </div>
        <aside className="pr-ov-rail pr-tab-col" aria-label="Time clock and workers' comp">
          <TabHead title="Time Clock" />
          {t.editing ? (
            <fieldset disabled={locked} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
              <div style={GRID}>
                <Field label="Overtime Rule" htmlFor="pay-ot" hint={payroll.workState?.byWorkState
                  ? `The default follows where they work: California is the California rule, another US state is Federal, India is None. ${payroll.workState.state ? `Work state: ${workStateText(payroll.workState)}.` : 'Work state unknown - give them a work site, or pick a rule here.'} The time sheet only reads this.`
                  : "The default follows the company's country: US is California, India is None. The time sheet only reads this."}>
                  <select id="pay-ot" className="form-input" style={boxStyle(locked)} value={comp.overtimeRule || ''} onChange={ev => setC('overtimeRule', ev.target.value)}>
                    <option value="">Company Default{payroll.defaultOvertimeRule ? ` (${otName(payroll.defaultOvertimeRule)})` : ''}</option>
                    {OT_RULES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  </select>
                </Field>
                <Field label="Full Day Hours" htmlFor="pay-fullday" hint="Salaried: a full day is this minus an hour, a half day is 4 hours; weekend pay is pro-rated against it. Hourly: the paid holiday credit.">
                  <input id="pay-fullday" className="form-input" type="number" min="1" max="24" step="0.5" style={boxStyle(locked)} value={comp.fullDayHours} onChange={ev => setC('fullDayHours', ev.target.value)} placeholder="8" />
                </Field>
              </div>
            </fieldset>
          ) : (
            <div data-testid="comp-time-tracking">
              <ReadFacts items={[
                { label: 'Overtime Rule', value: `${otName(payroll.overtimeRule) || '-'}${data.comp.overtimeRule ? ''
                  : (payroll.defaultOvertimeRule && payroll.defaultOvertimeRule !== payroll.overtimeRule
                    ? ` (the company default is now ${otName(payroll.defaultOvertimeRule)} - not applied yet)`
                    : ' (company default)')}` },
                /* Where they work decides the default rule (Charmi, Oct 20): California work state -> California rule. */
                payroll.workState?.byWorkState && { label: 'Work State', value: workStateText(payroll.workState) },
                { label: 'Full Day Hours', value: payroll.fullDayHours ? formatHoursWords(payroll.fullDayHours, { compact: true }) : '' },
                /* Read only: set on the person's role in Settings > Access, beside the screen-share exemption (Visesh, 10/02). */
                { label: 'Time Tracking', value: timeTrackingText(payroll) },
              ]} />
            </div>
          )}
          {t.editing && <div data-testid="comp-time-tracking" style={{ marginTop: 12 }}><ReadFacts items={[{ label: 'Time Tracking', value: timeTrackingText(payroll) }]} /></div>}
          {/* CA-rule hourly staff only (Oct 17 2026): the meal period waiver in Nexus Sign. */}
          <MealWaiverCard email={employee.workEmail} fact />

          {!readOnly && (
            <>
              <TabHead title="Workers' Comp" />
              {t.editing && (
                <fieldset disabled={locked} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
                  <div style={GRID} data-testid="comp-workers-comp">
                    <Field label="Effective Year" htmlFor="comp-wc-year">
                      <input id="comp-wc-year" className="form-input" type="number" min="2000" max={thisYear + 1} step="1" style={boxStyle(locked)} value={d.wcYear} onChange={ev => t.patch({ wcYear: ev.target.value })} />
                    </Field>
                    <Field label="State" htmlFor="comp-wc-state">
                      <input id="comp-wc-state" className="form-input" maxLength={2} style={boxStyle(locked)} value={d.wcState} onChange={ev => t.patch({ wcState: ev.target.value.toUpperCase() })} placeholder={wcNow?.state || 'e.g. CA'} />
                    </Field>
                    <Field label="Class Code" htmlFor="comp-wc-class">
                      <input id="comp-wc-class" className="form-input" maxLength={20} style={boxStyle(locked)} value={d.wcClass} onChange={ev => t.patch({ wcClass: ev.target.value })} placeholder={wcNow?.classCode || 'e.g. 8810'} />
                    </Field>
                    <Field label="Rate Per $100 of Wages" htmlFor="comp-wc-rate">
                      <input id="comp-wc-rate" className="form-input" type="number" min="0" max="100" step="0.01" style={boxStyle(locked)} value={d.wcRate} onChange={ev => t.patch({ wcRate: ev.target.value })} placeholder={wcNow ? `In force: ${wcNow.ratePct}` : 'e.g. 0.84'} />
                    </Field>
                  </div>
                  <div style={{ marginTop: 10 }}>
                    <Field label="Description" htmlFor="comp-wc-desc">
                      <input id="comp-wc-desc" className="form-input" maxLength={300} style={boxStyle(locked)} value={d.wcDesc} onChange={ev => t.patch({ wcDesc: ev.target.value })} placeholder={wcNow?.description || 'The insurer\'s class description, e.g. Clerical Office Employees-NOC'} />
                    </Field>
                  </div>
                </fieldset>
              )}
              {/* One line as read; how it works is a click away, and open while it is being edited. */}
              {wcFailed
                ? <ReadFailed what="workers' comp" onRetry={() => setWcTry(n => n + 1)} />
                : <div className="pr-missing">{wcNow ? `In force now: ${wcClassText(wcNow)}$${wcNow.ratePct} per $100 (from ${wcNow.year}).` : 'No rate set yet.'}</div>}
              <details className="pr-how" open={t.editing || undefined}>
                <summary>How This Works</summary>
                As on the insurer&apos;s sheet: State, Class Code, Description and Rate Per $100 of Wages. Accounting &gt; Compensation charges this rate on every $100 of Bonus plus Salaried / Hourly Payroll from the effective year on, until a later year has its own rate. A new entry for a year replaces it there (a box left empty keeps what is in force); every earlier entry stays below.
              </details>
              {wc.history?.length > 0 && wc.history.map((h, i) => {
                const inForce = wc.rates.some(r => r.year === h.year && r.setAt === h.setAt);
                return (
                  <div key={`${h.year}-${h.setAt}-${i}`} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 12, padding: '5px 0', borderBottom: '1px solid var(--line)', color: inForce ? 'var(--ink)' : 'var(--muted)' }}>
                    <span>{h.year} · {wcClassText(h)}${h.ratePct} per $100{h.description ? ` · ${h.description}` : ''}{inForce ? '' : ' (replaced)'}</span>
                    <span>{h.setBy ? nameOf(h.setBy) : ''}{h.setAt ? ` · ${formatDate(h.setAt)}` : ''}</span>
                  </div>
                );
              })}
            </>
          )}

        </aside>
        </div>
      )}
    </div>
  );
}
