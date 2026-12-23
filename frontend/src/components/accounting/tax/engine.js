// Accounting > Tax Returns: one company's books on the lines of the form it
// files (Neil, 12/22/2026; plan in the pull request). Pure functions - the
// screens, the export and the tests all read `buildReturn`.
//
// A form is one data file (forms/*.json): its sections in the form's order,
// each line either read from accounts (`sign` +1 income / -1 deduction, `off`
// = on the books but not on the return, `memo` = part of another line) or
// worked out (`calc`: line ids, "-" to subtract, "@net" the books' net income,
// "@half" the meals that are not deductible, "@income" / "@llcfee" / "@llctax"
// for California). `find` is how the CPA's PDF names the line (readReturn.js).
import form1065 from './forms/form_1065.json';
import form1120s from './forms/form_1120s.json';
import form1120 from './forms/form_1120.json';
import ca568 from './forms/ca_568.json';
import { GREENS_MAP, HALF, balanceLine, mapKey } from './accountMap';

export const FORMS = Object.fromEntries([form1065, form1120s, form1120, ca568].map((f) => [f.form, f]));
export const SKIP = 'skip';
const INCOME = new Set(['revenue', 'other_income']);
export const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
/** Forms take whole dollars; a line within this many dollars of the CPA's is the same line, rounded. */
export const ROUNDING = 2;

/** What a company files, in words: "Form 1065 with Form 8825". */
export function formWords(profile = {}) {
  if (!profile?.form) return '';
  if (profile.form === 'form_1065') return profile.activity === 'business' ? 'Form 1065' : 'Form 1065 with Form 8825';
  return profile.form === 'ca_568' ? 'CA Form 568, on the owner\'s return' : FORMS[profile.form]?.title || '';
}
export const BOOK_WORDS = { cash: 'Cash', accrual: 'Accrual' };

const byId = new WeakMap();
export function linesOf(form) {
  if (!byId.has(form)) byId.set(form, new Map(form.sections.flatMap((s) => s.lines.map((l) => [l.id, { ...l, section: s.key, sectionTitle: s.title }]))));
  return byId.get(form);
}
export const lineName = (form, id) => { const l = linesOf(form).get(id); return l ? `${l.sectionTitle}, line ${l.num}` : ''; };
/** The lines an account may be put on: [{ title, lines }], income statement lines only. */
export const lineChoices = (form) => form.sections.filter((s) => s.basis !== 'bs')
  .map((s) => ({ title: s.title, lines: s.lines.filter((l) => l.sign && !l.memo).map((l) => ({ id: l.id, num: l.num, label: l.label })) })).filter((s) => s.lines.length);

/** The saved rows (GET /accounting/tax-lines) as { entity, all } maps of account -> line. */
export function savedMaps(rows, entity = '') {
  const maps = { entity: {}, all: {} };
  (rows || []).forEach((r) => {
    if (!r?.accountNo || !r.line) return;
    if (!r.entity) maps.all[r.accountNo] = r.line;
    else if (r.entity === entity) maps.entity[r.accountNo] = r.line;
  });
  return maps;
}
/** Where one income statement account goes and who said so: 'entity' | 'all' | 'greens' | ''. */
export function placeAccount(profile, code, maps = {}) {
  const form = FORMS[profile.form];
  const ok = (line) => line && (line === SKIP || linesOf(form).get(line)?.sign);
  if (ok(maps.entity?.[code])) return { line: maps.entity[code], source: 'entity' };
  if (ok(maps.all?.[code])) return { line: maps.all[code], source: 'all' };
  const line = GREENS_MAP.get(String(code))?.[mapKey(profile.form, profile.activity)];
  return ok(line) ? { line, source: 'greens' } : { line: '', source: '' };
}

/** What the state and, for a C corporation, the IRS would ask of the company itself. Everything else is its owners' tax. */
export function companyTax(ret, name = '') {
  const { profile } = ret;
  const out = [];
  if (profile.form === 'form_1120') { const base = Math.max(0, ret.value('c28')); out.push({ key: 'us', label: 'Federal income tax, 21%', amount: round2(base * 0.21) }); }
  if (profile.state !== 'CA') return out;
  if (profile.form === 'form_1120s') out.push({ key: 'ca', label: 'California, 1.5% of income ($800 at least)', amount: Math.max(CA_MINIMUM, round2(Math.max(0, ret.value('s22')) * 0.015)) });
  else if (profile.form === 'form_1120') out.push({ key: 'ca', label: 'California, 8.84% of income ($800 at least)', amount: Math.max(CA_MINIMUM, round2(Math.max(0, ret.value('c28')) * 0.0884)) });
  else {
    out.push({ key: 'ca', label: 'California annual tax', amount: CA_MINIMUM });
    if (profile.form === 'ca_568' || /\bL\.?L\.?C\b/i.test(name)) out.push({ key: 'fee', label: 'California LLC fee', amount: llcFee(ret.income), why: `On ${Math.round(ret.income).toLocaleString('en-US')} of total income` });
  }
  return out;
}

/** California's LLC fee by total income (R&TC 17942). The $800 annual tax is on top. */
export const LLC_FEE = [[250000, 0], [500000, 900], [1000000, 2500], [5000000, 6000], [Infinity, 11790]];
export const llcFee = (income) => LLC_FEE.find(([limit]) => income < limit)[1];
export const CA_MINIMUM = 800;

/**
 * One return from the books.
 *   profile  { form, activity, state, book }
 *   pl       the income statement's sections [{ key, accounts: [{ account_no, title, amount }] }]
 *   bs       the balance sheet's sections on the last day (optional)
 *   maps     savedMaps(...)
 * -> { value(id), accounts(id), net, half, unplaced, placed, income }
 */
export function buildReturn(profile, pl, { bs = null, maps = {} } = {}) {
  const form = FORMS[profile.form];
  const defs = linesOf(form);
  const lines = new Map();
  const unplaced = [];
  const put = (id, row) => { if (!lines.has(id)) lines.set(id, []); lines.get(id).push(row); };
  let net = 0;
  let half = 0;
  let income = 0;
  let placed = 0;
  (pl || []).forEach((s) => (s.accounts || []).forEach((a) => {
    const amount = round2(a.amount);
    if (!amount) return;
    const code = String(a.account_no || '');
    const effect = INCOME.has(s.key) ? amount : -amount;
    net = round2(net + effect);
    if (INCOME.has(s.key)) income = round2(income + amount);
    const { line, source } = placeAccount(profile, code, maps);
    const row = { code, title: a.title || '', section: s.key, amount, effect, source };
    if (!line || line === SKIP) { unplaced.push({ ...row, skipped: line === SKIP }); return; }
    placed += 1;
    const def = defs.get(line);
    const meals = HALF.has(code) && !def.off;
    const used = meals ? round2(effect / 2) : effect;
    if (meals) half = round2(half + (used - effect));
    put(line, { ...row, meals, value: round2(def.sign * used) });
  }));
  (bs || []).forEach((s) => (s.accounts || []).forEach((a) => {
    const amount = round2(a.amount);
    if (!amount) return;
    const code = String(a.account_no || '');
    // A receivable or a prepaid with a credit balance is money owed: the return lists it with the liabilities.
    const owed = s.key === 'asset' && amount < 0 && /^1[34]/.test(code);
    const id = balanceLine(profile.form, { code: owed ? '' : code, title: a.title, section: owed ? 'liability' : s.key });
    if (owed) { put(id, { code, title: a.title || '', section: s.key, amount, value: -amount, source: 'greens' }); return; }
    // A contra line (accumulated depreciation) prints as a positive number the form subtracts.
    put(id, { code, title: a.title || '', section: s.key, amount, value: defs.get(id)?.contra ? -amount : amount, source: 'greens' });
  }));
  const special = { '@net': () => net, '@half': () => half, '@income': () => income, '@llcfee': () => (profile.state === 'CA' ? llcFee(income) : 0), '@llctax': () => (profile.state === 'CA' ? CA_MINIMUM : 0) };
  const memo = new Map();
  const value = (id) => {
    if (memo.has(id)) return memo.get(id);
    const def = defs.get(id);
    let v = 0;
    if (def?.calc) {
      v = def.calc.reduce((sum, tok) => {
        const neg = tok.startsWith('-');
        const t = neg ? tok.slice(1) : tok;
        const x = special[t] ? special[t]() : value(t) * (defs.get(t)?.contra ? -1 : 1);
        return sum + (neg ? -x : x);
      }, 0);
    } else if (def) v = (lines.get(id) || []).reduce((sum, r) => sum + r.value, 0);
    memo.set(id, round2(v));
    return memo.get(id);
  };
  const accounts = (id) => [...(lines.get(id) || [])].sort((x, y) => Math.abs(y.value) - Math.abs(x.value));
  return { form, profile, value, accounts, net, half, income, unplaced, placed, balance: !!bs };
}

/** The line that says how the year came out: rental income, business income, or the owner's rental income. */
export function headline(ret) {
  const { form, value, profile } = ret;
  const id = form.form === 'form_1065' ? (profile.activity === 'business' ? 'p23' : 'r23') : form.form === 'form_1120s' ? 's22' : form.form === 'form_1120' ? 'c28' : 'e21';
  return { id, label: linesOf(form).get(id).label, value: value(id) };
}
/** The return's own bottom line: Schedule M-1's income per return. */
export const perReturn = (ret) => ret.value({ form_1065: 'm9', form_1120s: 'm8', form_1120: 'm10', ca_568: 'e21' }[ret.form.form]);
export const perReturnId = (form) => ({ form_1065: 'm9', form_1120s: 'm8', form_1120: 'm10', ca_568: 'e21' }[form]);

// ── Against the CPA's return ─────────────────────────────────────────────────
const has = (cpa, id) => cpa && Object.prototype.hasOwnProperty.call(cpa, id) && cpa[id] !== null && cpa[id] !== '';
/**
 * Every line with ours, the CPA's and the difference:
 * [{ section, lines: [{ ...def, ours, cpa, diff, same, accounts }] }].
 * A line the CPA left blank counts as 0 once their return is in. `counted`
 * lines are the entries (not totals, not Schedule L) the "13 of 14" counts.
 */
export function compareReturn(ret, cpa = null) {
  const on = !!cpa && Object.keys(cpa).length > 0;
  const sections = ret.form.sections.filter((s) => s.basis !== 'bs' || ret.balance).map((s) => {
    // A blank form is an answer too (rent on page 1 = nothing on Form 8825); Schedule L and M-1 only when they were read.
    const read = on && (['L', 'M1', 'E'].includes(s.key) ? s.lines.some((l) => has(cpa, l.id)) : s.lines.some((l) => l.find));
    return { ...s, read, lines: s.lines.map((l) => {
      const ours = ret.value(l.id);
      const theirs = read && l.find ? Number(cpa[l.id]) || 0 : null;
      const diff = theirs === null ? null : round2(Math.round(ours) - theirs);
      return { ...l, section: s.key, ours, cpa: theirs, said: has(cpa, l.id), diff, same: theirs === null ? null : Math.abs(diff) <= ROUNDING, accounts: l.calc ? [] : ret.accounts(l.id), empty: !Math.round(ours) && !theirs };
    }) };
  });
  const entries = sections.filter((s) => s.read && s.basis !== 'bs').flatMap((s) => s.lines).filter((l) => (l.sign || l.section === '568') && !l.memo && l.cpa !== null && !l.empty);
  return { on, sections, count: entries.length, same: entries.filter((l) => l.same).length, differs: entries.filter((l) => !l.same) };
}

/** Up to three accounts of a line whose figures add to `amount` - what was put somewhere else. */
export function accountsFor(rows, amount, most = 3) {
  const list = rows.filter((r) => Math.sign(r.value) === Math.sign(amount) || !amount).slice(0, 40);
  const near = (n) => Math.abs(n - amount) <= ROUNDING;
  for (let i = 0; i < list.length; i += 1) if (near(list[i].value)) return [list[i]];
  if (most < 2) return [];
  for (let i = 0; i < list.length; i += 1) for (let j = i + 1; j < list.length; j += 1) if (near(list[i].value + list[j].value)) return [list[i], list[j]];
  if (most < 3) return [];
  for (let i = 0; i < list.length; i += 1) for (let j = i + 1; j < list.length; j += 1) for (let k = j + 1; k < list.length; k += 1) if (near(list[i].value + list[j].value + list[k].value)) return [list[i], list[j], list[k]];
  return [];
}
/** "Trash (Utilities)" reads "Trash" in a sentence; the account keeps its full name in the lists. */
export const plainName = (title) => String(title || '').replace(/\s*-?\s*\((?:Utilities|R&M|DS|T|SMC|NT|Coverage|Company|COGS[^)]*)\)\s*$/i, '').replace(/^Professional (?:Fees|Services) - /, '').trim();
const listed = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

/**
 * Why each line differs, by rules: { [lineId]: { text, moves } }. Money that is
 * over on one line and short on another was filed in a different place (`moves`
 * = the accounts to put on this line to follow the return: [{ code, line }]);
 * half of a meal was deducted in full; or the books moved since the CPA's
 * return was added (`was` = each account's figure that day).
 */
export function explain(ret, compared, was = null) {
  const out = {};
  const list = compared.differs;
  const names = (rows) => listed(rows.map((r) => plainName(r.title)));
  const where = (l) => `${ret.form.sections.find((s) => s.key === l.section)?.title || ''} line ${l.num}`;
  const is = (rows) => `${names(rows)} ${rows.length === 1 && !/s$/.test(names(rows)) ? 'is' : 'are'}`;
  const say = (l, text, moves = []) => { const cur = out[l.id]; out[l.id] = { text: cur ? `${cur.text} ${text}` : text, moves: [...(cur?.moves || []), ...moves] }; };
  const over = list.filter((l) => l.diff > 0);
  // The same money as income on one side and as a negative cost on the other (a recovered bad debt).
  const turned = new Set();
  list.filter((l) => l.sign === -1).forEach((l) => {
    const other = list.find((o) => o.sign === 1 && !out[o.id] && Math.abs(o.diff - l.diff) <= ROUNDING && Math.abs(o.diff) > ROUNDING);
    if (!other || out[l.id]) return;
    const [from, to] = Math.abs(l.ours) > Math.abs(l.cpa) ? [l, other] : [other, l];
    const rows = accountsFor(from.accounts, from.diff);
    say(to, `The return has ${rows.length ? names(rows) : 'it'} here. Our books have ${rows.length > 1 ? 'them' : 'it'} on ${where(from)}, the other way around.`, rows.map((r) => ({ code: r.code, line: to.id })));
    turned.add(from.id).add(to.id);
    say(from, `The return has this on ${where(to)}, the other way around.`);
  });
  // One account that explains a line comes before two, and two before three; an account moves to one place only.
  const used = new Set();
  [1, 2, 3].forEach((most) => over.forEach((l) => {
    if (turned.has(l.id)) return;
    for (const other of list.filter((o) => o.diff < 0 && !out[o.id])) {
      const moved = accountsFor(l.accounts.filter((r) => !used.has(r.code)), -other.diff, most);
      if (!moved.length) continue;
      moved.forEach((r) => used.add(r.code));
      say(other, `The return has ${names(moved)} here. Our books have ${moved.length === 1 ? 'it' : 'them'} on ${where(l)}.`, moved.map((r) => ({ code: r.code, line: other.id })));
      say(l, `${is(moved)} on ${where(other)} of the return.`);
    }
  }));
  // Two or three lines whose extra adds up to what one other line is short of.
  list.filter((o) => o.diff < 0 && !out[o.id]).forEach((o) => {
    const parts = accountsFor(over.filter((l) => !out[l.id]).map((l) => ({ value: l.diff, l })), -o.diff);
    if (parts.length < 2) return;
    const found = parts.map(({ l }) => ({ l, moved: accountsFor(l.accounts, l.diff) }));
    const all = found.every((f) => f.moved.length) ? found.flatMap((f) => f.moved) : [];
    say(o, all.length ? `The return has ${names(all)} here. Our books have them on ${listed(parts.map((p) => where(p.l)))}.` : `The return has part of ${listed(parts.map((p) => where(p.l)))} here.`, all.map((r) => ({ code: r.code, line: o.id })));
    found.forEach(({ l, moved }) => say(l, `${moved.length ? is(moved) : `${Math.round(l.diff).toLocaleString('en-US')} of this is`} on ${where(o)} of the return.`));
  });
  list.filter((l) => !out[l.id]).forEach((l) => {
    if (out[l.id]) return;
    const meals = l.accounts.filter((r) => r.meals);
    const hit = meals.length ? accountsFor(meals.map((r) => ({ ...r, value: -r.value })), l.diff) : [];
    if (hit.length) { say(l, `Half of ${names(hit)} is left off here, as meals are. The return deducts all of it.`); return; }
    if (was) {
      const moved = l.accounts.map((r) => ({ ...r, change: round2(r.amount - (Number(was[r.code]) || 0)) })).filter((r) => Math.abs(r.change) >= 1).sort((a, b) => Math.abs(b.change) - Math.abs(a.change));
      if (moved.length) { say(l, `${plainName(moved[0].title)} changed in the books after the return was added.`); return; }
    }
    // No single account explains it, but another line is off the other way by about as much.
    const twin = Math.abs(l.diff) > 100 && list.filter((o) => o.id !== l.id && Math.sign(o.diff) !== Math.sign(l.diff) && Math.abs(o.diff + l.diff) <= Math.abs(l.diff) * 0.05)[0];
    if (twin) {
      const swap = (a, b) => (a.diff > 0 ? `The return has about this much on ${where(b)} instead.` : `Our books have about this much on ${where(b)} instead.`);
      say(l, swap(l, twin));
      if (!out[twin.id]) say(twin, swap(twin, l));
      return;
    }
    if (!Math.round(l.ours)) say(l, 'Nothing in our books is on this line.');
  });
  // Schedule L: the same balance on another line, or cost and its depreciation both off by the same amount.
  const sheet = compared.sections.find((s) => s.basis === 'bs')?.lines.filter((l) => l.same === false && l.sign) || [];
  sheet.forEach((l) => {
    const other = sheet.find((o) => o.id !== l.id && !o.contra && !l.contra && Math.abs(o.diff + l.diff) <= ROUNDING);
    if (other) { say(l, `${l.diff > 0 ? 'The return has' : 'Our books have'} it on line ${other.num}.`); return; }
    if (sheet.some((o) => o.id !== l.id && !!o.contra !== !!l.contra && Math.abs(o.diff - l.diff) <= ROUNDING)) say(l, 'Cost and depreciation are off by the same amount, so the total is not affected.');
  });
  return out;
}
/**
 * How far our net income is from the return's: Schedule M-1 says it; a small
 * partnership's return has no M-1, so the lines that differ are added up, and
 * a Form 568 has neither unless every line agrees. null = the return does not say.
 */
export function netGap(ret, compared) {
  const line = compared.sections.find((s) => s.key === 'M1')?.lines.find((l) => l.id === 'm1');
  if (line?.said) return line.diff;
  if (!compared.differs.length) return 0;
  const signed = compared.differs.filter((l) => l.sign);
  return signed.length === compared.differs.length ? round2(signed.reduce((n, l) => n + l.sign * l.diff, 0)) : null;
}
/** Net income is the same on both and only the places differ. */
export const sameTotal = (ret, compared) => { const gap = netGap(ret, compared); return gap !== null && Math.abs(gap) <= ROUNDING; };
/**
 * A company with no rent of its own whose CPA puts everything on page 1 (a
 * holding company): its costs are page 1's here too, once someone says so.
 * Rent on page 1 is another matter - that is a question for the CPA (checks.js).
 */
export function filesOnPage1(ret, cpa) {
  if (!cpa || ret.form.form !== 'form_1065' || ret.profile.activity === 'business') return false;
  const some = (key) => ret.form.sections.find((s) => s.key === key).lines.some((l) => Math.abs(Number(cpa[l.id]) || 0) >= 1);
  return !some('8825') && some('p1') && !Math.round(ret.value('r2a')) && !Math.round(ret.value('r2b')) && !!Math.round(ret.value('r20b'));
}
/** Nothing at all in the books for the year. */
export const noActivity = (ret) => !ret.placed && !ret.unplaced.length;
/** The CPA's lines kept for a company's year, when they are the form it files (its form may have been changed since). */
export const cpaOf = (kept, profile) => (kept?.cpa && Object.keys(kept.cpa).length && (!kept.form || kept.form === profile?.form) ? kept.cpa : null);
/** Each account's figure, kept with the CPA's return so a later change in the books can be named. */
export const snapshotOf = (pl) => Object.fromEntries((pl || []).flatMap((s) => (s.accounts || []).map((a) => [String(a.account_no), round2(a.amount)])).filter(([code, v]) => code && v));
