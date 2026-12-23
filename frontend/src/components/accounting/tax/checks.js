// Accounting > Tax Returns: what is out of the ordinary on a return (Neil,
// 12/22/2026: "Anything that seems out of the ordinary bring up and flag").
// Rules over the lines and accounts - no AI. Each one is a QUESTION for the
// preparer, never a verdict and never a change to a figure; a person writes
// the answer on it or marks it settled (kept with the return by its key).
import { FORMS, linesOf, round2 } from './engine';
import { ASK_ACCOUNT } from './accountMap';

const money = (n) => `$${Math.abs(Math.round(n)).toLocaleString('en-US')}`;
const of = (n) => `${n < 0 ? 'loss' : 'income'} of ${money(n)}`;
/** What a set of accounts adds up to on the return, as the books show it. */
function spent(ret, codes) {
  const want = new Set(codes);
  let sum = 0;
  linesOf(ret.form).forEach((l, id) => { if (l.sign && l.section !== 'L') ret.accounts(id).forEach((a) => { if (want.has(a.code)) sum += a.amount; }); });
  return round2(sum);
}
/** The CPA's entries on a total line do not add up to it: a misread PDF or a slip on the return. */
export function sumsOff(form, cpa) {
  if (!cpa) return [];
  const defs = linesOf(FORMS[form]);
  const own = (id) => (cpa[id] === undefined || cpa[id] === null || cpa[id] === '' ? null : Number(cpa[id]));
  const val = (id) => own(id) ?? (defs.get(id)?.calc && !defs.get(id).calc.some((t) => t.includes('@')) ? add(id) : 0);
  const add = (id) => defs.get(id).calc.reduce((s, tok) => { const t = tok.replace(/^-/, ''); return s + (tok.startsWith('-') ? -1 : 1) * val(t) * (defs.get(t)?.contra ? -1 : 1); }, 0);
  return [...defs.values()].filter((l) => l.calc && own(l.id) !== null && !l.calc.some((t) => t.includes('@')) && l.section !== 'M1')
    .map((l) => ({ line: l, says: own(l.id), adds: round2(add(l.id)) })).filter((x) => Math.abs(x.says - x.adds) > 12);
}

/**
 * [{ key, title, text }] for one return. `cpa` = the CPA's lines (or null),
 * `prior` = last year's return from the books (a projection compares with it).
 */
export function questions(ret, { cpa = null, prior = null, projected = false, year = 0 } = {}) {
  const { profile } = ret;
  const out = [];
  const ask = (key, title, text) => out.push({ key, title, text });
  const v = ret.value;
  const partnership = profile.form === 'form_1065';
  const filed = cpa && Object.keys(cpa).length ? (id) => Number(cpa[id]) || 0 : null;

  const amort = spent(ret, ['69101']);
  if (partnership && profile.activity !== 'business' && amort >= 1000 && !v('p8')) ask('amortization', `${money(amort)} of amortization is apart from the rent`, 'It goes on Form 1065 page 1 as a business loss, while the income it belongs to is on Form 8825. Ask whether it should be a rental cost, and whether it counts as self-employment.');
  const loan = spent(ret, ['61104', '62514', '62703', '62704']);
  if (loan >= 5000) ask('loan-costs', `${money(loan)} of loan costs is deducted in one year`, 'Financing, title and escrow costs of a loan are normally spread over the life of the loan.');
  const built = spent(ret, ['61106', '61109', '61111']);
  if (built >= 50000) ask('construction', `${money(built)} of construction and design fees is deducted in full`, 'Anything that built or improved property is depreciated instead. Ask what this paid for.');
  const bad = spent(ret, ['63502']);
  if (bad >= 1000 && profile.book === 'cash') ask('bad-debt', `${money(bad)} of bad debt on a cash-basis return`, 'A company on the cash book usually cannot deduct income it never received. A loan that went bad has its own rules.');
  const solar = spent(ret, ['69106']);
  if (solar >= 1000) ask('m1', `${money(solar)} is kept off the return as not deductible`, 'If this is the basis reduction for a solar credit, check that the credit itself is on the K-1.');
  const late = spent(ret, ['62705']);
  if (late >= 1000) ask('penalties', `${money(late)} of finance charges may include penalties`, 'Late fees and interest are deductible. Penalties to a government are not.');
  const paid = spent(ret, ['61202']);
  if (paid >= 50000) ask('commissions', `${money(paid)} was paid in commissions and referrals`, `Check that each person or company paid ${year >= 2026 ? '$2,000' : '$600'} or more was sent a Form 1099.`);
  if (profile.form === 'form_1120s' && v('s22') > 10000 && !v('s7')) ask('officer-pay', 'The company made money and paid its officers nothing', 'An S corporation that has profits is expected to pay an officer who works there a reasonable salary.');
  if (filed) {
    const guaranteed = partnership ? filed('k4c') : 0;
    if (guaranteed >= 1000 && Math.round(v('k4c')) === 0) {
      const twin = [...linesOf(ret.form).values()].find((l) => l.sign && l.section !== 'K' && Math.abs(filed(l.id) - guaranteed) <= 1);
      ask('guaranteed', `The return reports ${money(guaranteed)} of guaranteed payments, and the books have none`, `The partners are taxed on guaranteed payments as income.${twin ? ` It is the same figure as ${twin.sectionTitle} line ${twin.num}, so it may be a data entry slip.` : ''} Ask the CPA who was paid.`);
    }
    if (filed('m1') && Math.abs(filed('m1') - ret.net) > 50 && !projected) ask('net', `The return starts from a net ${of(filed('m1'))}, and our books say ${Math.sign(ret.net) === Math.sign(filed('m1')) ? money(ret.net) : `a net ${of(ret.net)}`}`, 'Either the books changed after the return was prepared, or it was prepared from something else.');
    if (partnership && profile.activity !== 'business' && filed('p1a') > 0 && !filed('r2a')) ask('rent-page-1', 'The return has the rent on page 1, not on Form 8825', 'Rent is normally rental real estate. Ask why this company\'s is reported as a business.');
    const due = partnership ? ['l16', 'l19b'] : ['l17', 'l20'];
    if (filed(due[0]) >= 100000 && !filed(due[1])) ask('mortgage', `The return lists ${money(filed(due[0]))} of loans as due within a year`, `If the mortgage matures later than that, it belongs on Schedule L line ${due[1].slice(1)}.`);
    sumsOff(profile.form, cpa).forEach((x) => ask(`sum-${x.line.id}`, `The return's own lines do not add up to ${x.line.sectionTitle} line ${x.line.num}`, `The line says ${money(x.says)} and the lines above it come to ${money(x.adds)}. Check the numbers under CPA's Return first.`));
  }
  if (projected && prior) {
    // What moves the year most: a line well away from last year's, the largest first.
    [...linesOf(ret.form).values()].filter((l) => l.sign && !l.memo && l.section !== 'L')
      .map((l) => ({ l, was: prior.value(l.id), now: v(l.id) })).filter((x) => Math.abs(x.now - x.was) >= 10000 && Math.abs(x.now - x.was) > Math.abs(x.was) * 0.25)
      .sort((a, b) => Math.abs(b.now - b.was) - Math.abs(a.now - a.was)).slice(0, 3)
      .forEach(({ l, was, now }) => {
        const by = new Map(prior.accounts(l.id).map((a) => [a.code, -a.value])); ret.accounts(l.id).forEach((a) => by.set(a.code, (by.get(a.code) || 0) + a.value));
        const [code] = [...by].sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))[0] || [];
        const title = [...ret.accounts(l.id), ...prior.accounts(l.id)].find((a) => a.code === code)?.title.trim();
        ask(`change-${l.id}`, `${l.label} ${/s$/.test(l.label) ? 'are' : 'is'} ${money(now - was)} ${now > was ? 'more' : 'less'} than last year`, `${money(now)} against ${money(was)}.${title ? ` Most of it is in ${title}.` : ''} Check that this year is right, and that last year did not have something unusual.`);
      });
    const dep = { form_1065: profile.activity === 'business' ? 'p16a' : 'r14', form_1120s: 's14', form_1120: 'c20', ca_568: 'e18' }[profile.form];
    if (prior.value(dep) >= 1000 && !v(dep)) ask('depreciation', 'Depreciation is not in this projection', `Last year's was ${money(prior.value(dep))}, and nothing is posted or expected for this year.`);
  }
  // What the return itself got wrong comes first, then what moved most, then what to ask on any return.
  const rank = (k) => (['guaranteed', 'net', 'rent-page-1', 'mortgage'].includes(k) || k.startsWith('sum-') ? 0 : k.startsWith('change-') || k === 'depreciation' ? 1 : 2);
  return out.sort((a, b) => rank(a.key) - rank(b.key));
}
/** Accounts on no line yet, in one sentence, or '' - the return is not finished while there are any. */
export function notPlaced(ret) {
  const rows = ret.unplaced.filter((r) => !r.skipped && Math.abs(r.amount) >= 1);
  if (!rows.length) return '';
  const ama = rows.filter((r) => r.code === ASK_ACCOUNT);
  if (rows.length === ama.length) return `${money(ama[0].amount)} is still in Ask My Accountant, so it is on no line.`;
  return `${rows.length === 1 ? `${rows[0].title.trim()} is` : `${rows.length} accounts are`} on no line yet.`;
}
