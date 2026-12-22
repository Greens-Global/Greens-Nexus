// Accounting > Tax Returns: reading the CPA's PDF by RULES (Neil,
// 12/22/2026) - no AI, no tokens, and the file NEVER leaves the browser: a
// return carries Social Security numbers, so only the numbers on the form's
// lines are kept, after a person looks at them.
//
// Tested on returns from both programs our CPAs use. One prints a line's
// number and amount on one row ("7 Insurance . . . 7 31,480"), the other may
// break them over three ("9 9" / "Legal and other professional fees . . ." /
// "27,415."), so a line is a small ZONE: from its label to the next line's.
import { FORMS, linesOf } from './engine';

// 1,250,300  |  (42,150)  |  -96,410.  |  505.  - a bare "18." inside a sentence ("line 18. See") is not one.
const AMOUNT = /\(?-?\d{1,3}(?:,\d{3})+\)?\.?|\(?-?\d+\)?\.(?!\d)(?!\s+[A-Z(])/g;
const BARE = /^\(?-?[\d,]+\)?\.?$/;
const toNumber = (t) => { const n = Number(t.replace(/[(),]/g, '').replace(/\.$/, '')); return /^\(/.test(t) ? -Math.abs(n) : n; };
const tidy = (row) => String(row || '').replace(/(?:\s*\.){3,}/g, ' … ').replace(/\s+/g, ' ').trim();
// The next line of the form has begun: "10 Real estate taxes", "20aTotal rental ...", "c Total ...", "1 c 2,310,450."
const NEXT = /^(?:[A-Z]\s)?(?:\d{1,2}\s?[a-z]?|[a-z])\s*[A-Z("][A-Za-z]/;
const SUBLINE = /^\d{1,2}\s[a-z]\s/;

/** One row's amounts: what follows the line's own number when it is printed again, else what reads as money. */
function rowAmounts(row, num) {
  const cut = row.lastIndexOf('…');
  const text = (cut >= 0 ? row.slice(cut + 1) : row).trim();
  const tokens = text.split(/\s+/).filter(Boolean);
  const same = (t) => t.toLowerCase() === num.toLowerCase();
  // "7 31,480", "5 59", "2a 90,000. 1,500." - the number again, then only amounts.
  const at = tokens.findIndex((t, i) => same(t) || (num.length > 1 && same(`${t}${tokens[i + 1] || ''}`)));
  if (at >= 0) {
    const rest = tokens.slice(at + (same(tokens[at]) ? 1 : 2));
    if (rest.length && rest.every((t) => BARE.test(t) || t === '(' || t === ')')) {
      const found = rest.filter((t) => /\d/.test(t) && !same(t)).map(toNumber).filter(Number.isFinite);
      if (found.length) return found;
    }
  }
  return (text.match(AMOUNT) || []).map(toNumber).filter(Number.isFinite);
}

/** One page's lines for one section: { [lineId]: number }, with `<id>:open` for Schedule L's first column. */
function readSection(rows, section) {
  const wanted = section.lines.filter((l) => l.find).map((l) => ({ ...l, re: new RegExp(l.find, 'i') }));
  const starts = [];
  let from = 0;
  // The labels come in the form's order, so each is looked for after the one before it.
  wanted.forEach((l) => {
    for (let i = from; i < rows.length; i += 1) {
      const m = l.re.exec(rows[i]);
      if (!m) continue;
      const prev = starts[starts.length - 1];
      if (prev && prev.row === i && m.index <= prev.at) continue;
      starts.push({ line: l, row: i, at: m.index, end: m.index + m[0].length });
      from = i;
      return;
    }
  });
  const out = {};
  const single = [];
  starts.forEach((s, k) => {
    const next = starts[k + 1];
    const { num } = s.line;
    const tail = rows[s.row].slice(s.end, next && next.row === s.row ? next.at : undefined).replace(/\bc\s*Balance.*$/, '');
    let nums = [];
    if (section.key === 'M1') {
      // Two columns of lines share each row: this line's amount is the first one after its label.
      // ("$ 34 8 Add lines 6 and 7": 34 is the amount and 8 the next line's number; "$ 8 Add" is blank.)
      const first = /^[^A-Za-z]*?(\(?-?\d{1,3}(?:,\d{3})+\)?)|^[^A-Za-z\d]*(\d{1,3})\.?\s+\d{1,2}\s+[A-Z]/.exec(tail);
      nums = first ? [toNumber(first[1] || first[2])] : [];
      const below = rows[s.row + 1] || '';
      if (!nums.length && BARE.test(below.split(' ')[0]) && /,|\./.test(below.split(' ')[0])) nums = [toNumber(below.split(' ')[0])];
    } else {
      nums = rowAmounts(tail, num);
      // "9 9" stands over its label, or the amount ends a row or two under it.
      if (!nums.length && !(next && next.row === s.row)) {
        const up = rows[s.row - 1] || '';
        if (up.toLowerCase().startsWith(`${num.toLowerCase()} `) && !/[A-Za-z]{2}/.test(up)) nums = rowAmounts(up, num);
      }
      // Its number closes the label's own row and nothing follows: only a row of plain figures can still be its amount.
      const closed = new RegExp(`(?:^|[\\s…])${num.replace(/([a-z])$/, '\\s?$1')}$`, 'i').test(tail);
      for (let i = s.row + 1; !nums.length && !(next && next.row === s.row) && i < Math.min(rows.length, s.row + 4); i += 1) {
        if ((next && i >= next.row) || NEXT.test(rows[i]) || SUBLINE.test(rows[i]) || (closed && /[A-Za-z]{2}/.test(rows[i]))) break;
        nums = rowAmounts(rows[i], num);
        // A row of nothing but a small whole number, right under a finished label ("… 5" / "59").
        if (!nums.length && closed && rows[i].split(' ').every((t) => BARE.test(t) && /\d/.test(t)) && !/^\d{1,2}$/.test(rows[i + 1] || '')) nums = rows[i].split(' ').map(toNumber);
      }
    }
    if (!nums.length) return;
    const { id } = s.line;
    if (section.basis === 'bs') {
      if (nums.length === 1) { out[id] = Math.abs(nums[0]) * (s.line.contra ? 1 : Math.sign(nums[0]) || 1); if (!s.line.calc) single.push(id); return; }
      // "Less accumulated depreciation" prints (a) the amount and (b) what is left, for each year.
      out[id] = s.line.contra ? Math.abs(nums.length >= 4 ? nums[2] : nums[nums.length - 1]) : nums[nums.length - 1];
      out[`${id}:open`] = s.line.contra ? Math.abs(nums[0]) : nums[0];
      return;
    }
    // Form 8825 has a column a property: the line is what they add up to.
    out[id] = section.key === '8825' && s.line.sign ? nums.reduce((a, b) => a + b, 0) : nums[nums.length - 1];
    if (s.line.abs) out[id] = Math.abs(out[id]);
  });
  if (section.basis === 'bs') settle(section, out, single);
  return out;
}

// A Schedule L line with one amount is this year's or last year's - the row does
// not say. The section's own totals do: the choice that makes them add up wins.
function settle(section, out, single) {
  if (!single.length || single.length > 6) return;
  const totals = section.lines.filter((l) => l.calc);
  const contra = new Set(section.lines.filter((l) => l.contra).map((l) => l.id));
  const miss = (left) => totals.reduce((sum, t) => sum + (out[t.id] === undefined ? 0
    : Math.abs(out[t.id] - t.calc.reduce((s, id) => s + (left.has(id) ? 0 : (contra.has(id) ? -1 : 1) * (out[id] || 0)), 0))), 0);
  let best = new Set(); let least = miss(best);
  for (let bits = 1; bits < 2 ** single.length; bits += 1) {
    const left = new Set(single.filter((_, i) => bits & (1 << i)));
    const m = miss(left);
    if (m < least - 1) { least = m; best = left; }
  }
  best.forEach((id) => { out[`${id}:open`] = out[id]; delete out[id]; });
}

/** Which form a return is, from its first pages: form_1065 | form_1120s | form_1120 | ca_568 | ''. */
export function formOf(pages) {
  const all = pages.slice(0, 40).map((p) => p.slice(0, 40).join('\n')).join('\n');
  if (/U\.S\. Income Tax Return for an S Corporation/i.test(all)) return 'form_1120s';
  if (/U\.S\. Corporation Income Tax Return/i.test(all)) return 'form_1120';
  if (/U\.S\. Return of Partnership Income/i.test(all)) return 'form_1065';
  if (/Limited Liability Company Return of Income/i.test(all)) return 'ca_568';
  return '';
}
/** The preparer's firm, the year and the book the return says it is on. */
export function aboutReturn(pages) {
  const text = pages.slice(0, 40).map((p) => p.map(tidy).join('\n')).join('\n');
  const year = /(?:For calendar year|TAX YEAR|^\s*Your|\bForm \d+[A-Z-]* \()\s*(20\d\d)/im.exec(text)?.[1] || '';
  // The X may sit on the next row, where it no longer says which box; another page then does.
  const every = pages.map((p) => p.map(tidy).join('\n')).join('\n');
  const boxes = [...every.matchAll(/accounting method[^\n]*?(?:a|\(1\))\s*(X\s+)?Cash\s*(?:b|\(2\))\s*(X\s+)?Accrual/gi)].find((m) => m[1] || m[2]);
  const word = /accounting method\s*\{\d+\}[\s….]*(cash|accrual)/i.exec(every)?.[1] || '';
  return { year: year ? Number(year) : null, book: boxes ? (boxes[1] ? 'cash' : 'accrual') : word.toLowerCase() };
}

/**
 * pages = [[line, ...], ...] (underwriting's pdfLines). Returns
 * { form, year, book, lines: { [lineId]: number }, found } - `found` counts them.
 */
export function readReturn(pages, form = formOf(pages)) {
  const about = aboutReturn(pages);
  if (!FORMS[form]) return { ...about, form: '', lines: {}, found: 0 };
  const lines = {};
  FORMS[form].sections.filter((s) => s.page).forEach((s) => {
    const re = new RegExp(s.page, 'i');
    // The first page that carries the section and gives at least two of its lines (a cover sheet names it too).
    for (const page of pages) {
      const rows = page.map(tidy);
      const i = rows.findIndex((r) => re.test(r));
      if (i < 0) continue;
      const got = readSection(s.key === '8825' || s.key === 'p1' ? rows : rows.slice(i), s);
      if (Object.keys(got).length < (['K', 'M1', '568'].includes(s.key) ? 1 : 2)) continue;
      if (s.key === 'M1' && got.m1 === undefined) continue;
      Object.assign(lines, got);
      break;
    }
  });
  const known = linesOf(FORMS[form]);
  Object.keys(lines).forEach((id) => { if (!known.has(id.split(':')[0]) || !Number.isFinite(lines[id])) delete lines[id]; });
  return { ...about, form, lines, found: Object.keys(lines).filter((id) => !id.includes(':')).length };
}
