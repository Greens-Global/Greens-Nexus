import { PDFDocument, StandardFonts } from 'pdf-lib';
import { formatDate } from '../../lib/datetime';
import { formatPhone } from '../../lib/phone';
import { BAND, BRAND, INK, MARGIN, MUTED, RULE, clean, fit } from './reportPdf';
import { conditionOf, refSuffix } from './pfsCondition';
import { pfsExtraPdf } from './pfsAffiliatedExport';
import { addressLine, normalizePfsDetails } from './pfsAddress';
import { showsZero } from '../../lib/numberText';

// A personal financial statement as a PDF (Neil, Sep 25: "an enterprise grade,
// a professional PFS that comes out in a beautiful PDF"). The order is the one
// a lender reads: who the borrower is, what they own, what they owe, the
// schedule of real estate, the standard questions, the executive profile, and
// a place to sign.
//
// Oct 6 (Charmi, 10/04): page 1 is the bank-style Statement of Financial
// Condition - the summary that ends in net worth, on the lines a bank's form
// uses - in place of the old cover and the Summary page at the end.
//
// Built in the browser from the statement the server computed, so the figures
// on paper are the figures that were kept on record when it was produced.

const W = 612;
const H = 792;
const ROW = 15;
const FLOOR = MARGIN + 8;
const KIND = { individual: 'Individual', joint: 'Joint', trust: 'Trust' };

const money = (n) => {
  const v = Number(n) || 0;
  const s = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return v < 0 && !showsZero(s) ? `(${s})` : s;
};
const pct = (n) => `${(Number(n) || 0).toLocaleString('en-US', { maximumFractionDigits: 2 })}%`;

function wrap(font, size, text, width) {
  const out = [];
  clean(text).split(/\n/).forEach((para) => {
    let line = '';
    para.split(/\s+/).filter(Boolean).forEach((w) => {
      const next = line ? `${line} ${w}` : w;
      if (font.widthOfTextAtSize(next, size) > width && line) { out.push(line); line = w; } else line = next;
    });
    out.push(line);
  });
  return out;
}

async function embedPhoto(doc, dataUrl) {
  try {
    const m = /^data:image\/(png|jpe?g);base64,(.+)$/i.exec(dataUrl || '');
    if (!m) return null;
    const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
    return m[1].toLowerCase() === 'png' ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
  } catch {
    return null;   // a photo that cannot be read is left out, the statement still prints
  }
}

/** statement: what /pfs/.../statements returned. photo: the profile's data URL.
 * coPhoto: the co-borrower's (Oct 7, item 38) - by default the one kept in
 * the statement's `details.coBorrower.photo`. */
export async function buildPfsPdf({ statement, photo = '', coPhoto = null, preparedBy = '' }) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const { profile, asOf } = statement;
  const name = profile.displayName || profile.name || 'Guarantor';
  doc.setTitle(clean(`Personal Financial Statement - ${name}`));
  doc.setCreator('Greens Nexus');
  const today = formatDate(new Date());
  const asOfText = formatDate(asOf);

  let page;
  let y;
  const newPage = (title) => {
    page = doc.addPage([W, H]);
    y = H - MARGIN;
    page.drawText('PERSONAL FINANCIAL STATEMENT', { x: MARGIN, y, size: 8, font: bold, color: BRAND });
    const who = fit(font, 8, `${name}  ${String.fromCharCode(0xb7)}  As of ${asOfText}`, 300);
    page.drawText(who, { x: W - MARGIN - font.widthOfTextAtSize(who, 8), y, size: 8, font, color: MUTED });
    y -= 24;
    if (title) { page.drawText(clean(title), { x: MARGIN, y, size: 16, font: bold, color: INK }); y -= 22; }
  };
  const room = (need, title) => { if (y - need < FLOOR) newPage(title ? `${title} (continued)` : ''); };
  const heading = (text) => {
    room(ROW * 3);
    y -= 6;
    page.drawText(clean(text).toUpperCase(), { x: MARGIN, y, size: 8.5, font: bold, color: MUTED });
    y -= 5;
    page.drawLine({ start: { x: MARGIN, y }, end: { x: W - MARGIN, y }, thickness: 0.9, color: INK });
    y -= ROW - 2;
  };
  // A table: cols = [{ label, width, num }], rows = arrays of text. A row may
  // carry `sub`, a second, quieter line under it (a property's address).
  const table = (cols, rows, total, section) => {
    const draw = (cells, f, color) => {
      let x = MARGIN;
      cols.forEach((c, i) => {
        const t = fit(f, 9, cells[i] ?? '', c.width - 8);
        page.drawText(t, { x: c.num ? x + c.width - f.widthOfTextAtSize(t, 9) : x, y, size: 9, font: f, color });
        x += c.width;
      });
    };
    room(ROW * 3, section);
    let x = MARGIN;
    cols.forEach((c) => {
      const t = fit(bold, 7.5, c.label.toUpperCase(), c.width - 8);
      page.drawText(t, { x: c.num ? x + c.width - bold.widthOfTextAtSize(t, 7.5) : x, y, size: 7.5, font: bold, color: MUTED });
      x += c.width;
    });
    y -= 4;
    page.drawLine({ start: { x: MARGIN, y }, end: { x: W - MARGIN, y }, thickness: 0.5, color: RULE });
    y -= ROW - 3;
    rows.forEach((r) => {
      room(r.sub ? 11 : 0, section);
      draw(r, font, INK);
      if (r.sub) {
        y -= 11;
        page.drawText(fit(font, 8, r.sub, W - MARGIN * 2 - 8), { x: MARGIN, y, size: 8, font, color: MUTED });
      }
      page.drawLine({ start: { x: MARGIN, y: y - 4 }, end: { x: W - MARGIN, y: y - 4 }, thickness: 0.3, color: RULE });
      y -= ROW;
    });
    if (total) {
      room(4, section);
      page.drawRectangle({ x: MARGIN, y: y - 4, width: W - MARGIN * 2, height: ROW, color: BAND });
      draw(total, bold, INK);
      y -= ROW + 8;
    }
  };

  // ── Page 1: Statement of Financial Condition (Charmi, 10/04) ──────────────
  // The page a bank's own PFS form opens with: who, as of when, every asset
  // and liability line of the form with the share owned and the amount, the
  // totals, net worth, contingent liabilities, and the year's income from the
  // schedules. It replaces the old cover and the Summary page at the end.
  const cond = conditionOf(statement);
  page = doc.addPage([W, H]);
  page.drawRectangle({ x: 0, y: H - 10, width: W, height: 10, color: BRAND });
  y = H - MARGIN;
  // Oct 7 (item 38): the borrower's photo and the co-borrower's, side by
  // side at the top right, each captioned with the person's name; one photo
  // alone when there is one.
  const coDetails = normalizePfsDetails(profile.details).coBorrower || {};
  const photos = [
    { img: await embedPhoto(doc, photo), name: profile.name || '' },
    { img: await embedPhoto(doc, coPhoto ?? coDetails.photo ?? ''), name: coDetails.name || '' },
  ].filter((p) => p.img);
  const PHOTO = 64;
  const SLOT = 84;
  photos.forEach((p, i) => {
    const scale = Math.min(PHOTO / p.img.width, PHOTO / p.img.height);
    const w = p.img.width * scale;
    const h = p.img.height * scale;
    const left = W - MARGIN - (photos.length - 1 - i) * SLOT - PHOTO;
    page.drawImage(p.img, { x: left + (PHOTO - w) / 2, y: y - h + 8, width: w, height: h });
    if (photos.length > 1 && p.name) {
      const cap = fit(font, 7, p.name, SLOT - 6);
      page.drawText(cap, { x: left + (PHOTO - font.widthOfTextAtSize(cap, 7)) / 2, y: y - PHOTO, size: 7, font, color: MUTED });
    }
  });
  const textWidth = W - MARGIN * 2 - (photos.length ? 12 + PHOTO + (photos.length - 1) * SLOT : 0);
  page.drawText('PERSONAL FINANCIAL STATEMENT', { x: MARGIN, y, size: 8.5, font: bold, color: BRAND });
  y -= 22;
  page.drawText('Statement of Financial Condition', { x: MARGIN, y, size: 17, font: bold, color: INK });
  y -= 20;
  wrap(bold, 12, name, textWidth).slice(0, 2).forEach((t) => { page.drawText(t, { x: MARGIN, y, size: 12, font: bold, color: INK }); y -= 15; });
  page.drawText(fit(font, 9, `As of ${asOfText}  ${String.fromCharCode(0xb7)}  ${KIND[profile.kind] || 'Individual'} statement  ${String.fromCharCode(0xb7)}  Prepared ${today}${preparedBy ? ` by ${preparedBy}` : ''}`, textWidth), { x: MARGIN, y, size: 9, font, color: MUTED });
  y -= 22;
  const firstCols = [{ label: '', width: 330 }, { label: 'Ownership', width: 74, num: true }, { label: 'Amount', width: 100, num: true }];
  const condRows = (list) => list.map((x) => [x.label, x.count ? x.ownership : '', x.count || x.amount ? money(x.amount) : '-']);
  heading('Assets');
  table(firstCols, condRows(cond.assets), ['Total Assets', '', money(cond.totals.assets)], 'Statement of Financial Condition');
  heading('Liabilities');
  table(firstCols, condRows(cond.liabilities), ['Total Liabilities', '', money(cond.totals.liabilities)], 'Statement of Financial Condition');
  room(ROW * 3);
  page.drawLine({ start: { x: MARGIN, y: y + 13 }, end: { x: W - MARGIN, y: y + 13 }, thickness: 0.8, color: INK });
  page.drawLine({ start: { x: MARGIN, y: y + 10.5 }, end: { x: W - MARGIN, y: y + 10.5 }, thickness: 0.8, color: INK });
  page.drawText('Net Worth', { x: MARGIN, y, size: 11.5, font: bold, color: INK });
  const nwText = money(statement.totals.netWorth);
  page.drawText(nwText, { x: W - MARGIN - bold.widthOfTextAtSize(nwText, 11.5), y, size: 11.5, font: bold, color: INK });
  y -= ROW;
  const tlnw = 'Total Liabilities and Net Worth';
  const tlnwText = money(cond.totals.liabilities + statement.totals.netWorth);
  page.drawText(tlnw, { x: MARGIN, y, size: 9, font, color: MUTED });
  page.drawText(tlnwText, { x: W - MARGIN - font.widthOfTextAtSize(tlnwText, 9), y, size: 9, font, color: MUTED });
  y -= ROW + 6;
  heading('Contingent Liabilities');
  if (cond.contingent.length) {
    table([{ label: 'Guarantee', width: 230 }, { label: 'Lender', width: 100 }, { label: 'Ownership', width: 74, num: true }, { label: 'Amount', width: 100, num: true }],
      cond.contingent.map((x) => [x.label, x.institution || '', pct(x.ownershipPct), money(x.amount)]),
      ['Total Contingent Liabilities', '', '', money(cond.contingent.reduce((s, x) => s + (Number(x.amount) || 0), 0))], 'Statement of Financial Condition');
  } else {
    room(ROW);
    const a = cond.contingentAnswer;
    const said = a?.answer === 'Yes' ? `Yes${a.note ? ` - ${a.note}` : ''}` : a?.answer === 'No' ? 'None.' : 'None listed.';
    page.drawText(fit(font, 9, `Guarantor, co-maker or endorser on any debt: ${said}`, W - MARGIN * 2), { x: MARGIN, y, size: 9, font, color: INK });
    y -= ROW + 6;
  }
  if (cond.income) {
    heading(`Annual Income ${cond.income.year || ''}`.trim());
    table([{ label: '', width: 404 }, { label: 'Amount', width: 100, num: true }], cond.income.lines.map((x) => [x.label, money(x.amount)]),
      ['Total Annual Income', money(cond.income.total)], 'Statement of Financial Condition');
    room(ROW);
    page.drawText('At the share owned, from each entity\'s ledger for the calendar year (the schedules that follow).', { x: MARGIN, y, size: 8, font, color: MUTED });
    y -= ROW;
  }
  room(ROW);
  page.drawText('Amounts are at the share owned. Confidential: prepared for the lender named by the borrower; not to be shared further.', { x: MARGIN, y: Math.max(y, FLOOR), size: 8, font, color: MUTED });

  // ── Borrower ──────────────────────────────────────────────────────────────
  newPage('Borrower Information');
  const d = normalizePfsDetails(profile.details);
  const facts = [
    ['Name', name], ['Statement Type', KIND[profile.kind] || 'Individual'], ['Address', addressLine(d)],
    ['Phone', formatPhone(d.phone)], ['Email', d.email], ['Date of Birth', d.date_of_birth ? formatDate(d.date_of_birth) : ''], ['Marital Status', d.marital_status],
    ['Employer', d.employer], ['Title', d.title], ['Social Security Number', d.ssn_last4 ? `XXX-XX-${d.ssn_last4}` : ''],
  ].filter(([, v]) => v);
  facts.forEach(([k, v]) => {
    room(0);
    page.drawText(clean(k), { x: MARGIN, y, size: 9.5, font, color: MUTED });
    page.drawText(fit(font, 9.5, v, W - MARGIN * 2 - 170), { x: MARGIN + 170, y, size: 9.5, font, color: INK });
    y -= ROW + 1;
  });
  // The co-borrower (Charmi, 10/01), mirroring the borrower's facts.
  const co = d.coBorrower || {};
  if (co.name) {
    heading('Co-Borrower');
    [
      ['Name', co.name], ['Address', addressLine(co)], ['Phone', formatPhone(co.phone)], ['Email', co.email],
      ['Date of Birth', co.date_of_birth ? formatDate(co.date_of_birth) : ''], ['Marital Status', co.marital_status], ['Employer', co.employer], ['Title', co.title],
      ['Social Security Number', co.ssn_last4 ? `XXX-XX-${co.ssn_last4}` : ''],
    ].filter(([, v]) => v).forEach(([k, v]) => {
      room(0);
      page.drawText(clean(k), { x: MARGIN, y, size: 9.5, font, color: MUTED });
      page.drawText(fit(font, 9.5, v, W - MARGIN * 2 - 170), { x: MARGIN + 170, y, size: 9.5, font, color: INK });
      y -= ROW + 1;
    });
  }
  if ((d.members || []).length) {
    heading('Parties to This Statement');
    d.members.forEach((m) => { room(0); page.drawText(fit(font, 9.5, `${m.name}${m.role ? ` - ${m.role}` : ''}`, W - MARGIN * 2), { x: MARGIN, y, size: 9.5, font, color: INK }); y -= ROW; });
  }

  // ── Assets ────────────────────────────────────────────────────────────────
  const figures = [{ label: 'Description', width: 190 }, { label: 'Institution', width: 124 }, { label: 'Balance', width: 80, num: true }, { label: 'Owned', width: 40, num: true }, { label: 'Adjusted', width: 70, num: true }];
  // Oct 7 (Charmi): the account number once - not again when the label already ends in it.
  const lineRows = (g) => g.rows.map((r) => { const ref = refSuffix(r.label, r.accountRef); return [`${r.label}${ref ? `  (${ref})` : ''}`, r.institution, money(r.balance), pct(r.ownershipPct), money(r.adjusted)]; });
  // Oct 7 (Charmi, 10/03): Investments - Investment Accounts, Business
  // Interests and Real Estate at equity, with a subtotal - in the place
  // Investment Accounts held. Real estate's value and loans stay counted once
  // in the totals; here it is shown, not added again. A statement kept before
  // Oct 7 has no `investments` and prints as it did.
  const inv = statement.investments?.groups?.length ? statement.investments : null;
  const invKeys = new Set(inv?.assetKeys || []);
  const reEquityCols = [{ label: 'Property', width: 190 }, { label: 'Market Value', width: 84, num: true }, { label: 'Loan Balance', width: 84, num: true }, { label: 'Owned', width: 46, num: true }, { label: 'Equity', width: 100, num: true }];
  const bandTotal = (label, amount) => {
    room(ROW);
    page.drawRectangle({ x: MARGIN, y: y - 4, width: W - MARGIN * 2, height: ROW, color: BAND });
    page.drawText(clean(label), { x: MARGIN, y, size: 9.5, font: bold, color: INK });
    const t = money(amount);
    page.drawText(t, { x: W - MARGIN - bold.widthOfTextAtSize(t, 9.5), y, size: 9.5, font: bold, color: INK });
    y -= ROW + 8;
  };
  const drawInvestments = () => {
    inv.groups.forEach((g) => {
      heading(`${inv.label || 'Investments'} - ${g.label}`);
      if (g.key === 'real_estate_equity') {
        table(reEquityCols, g.rows.map((r) => [r.label, money(r.valueAdjusted), money(r.loanAdjusted), pct(r.ownershipPct), money(r.equity)]),
          ['Total Real Estate Equity', '', '', '', money(g.total)], 'Assets');
      } else {
        table(figures, lineRows(g), [`Total ${g.label}`, '', '', '', money(g.total)], 'Assets');
      }
    });
    bandTotal(`Total ${inv.label || 'Investments'}`, inv.total);
    if (inv.note) wrap(font, 8, inv.note, W - MARGIN * 2).forEach((t) => { room(0, 'Assets'); page.drawText(t, { x: MARGIN, y, size: 8, font, color: MUTED }); y -= 11; });
    y -= 6;
  };
  if (statement.assets.length || inv) {
    newPage('Assets');
    let invDone = !inv;
    statement.assets.forEach((g) => {
      if (invKeys.has(g.key)) {
        if (!invDone) { drawInvestments(); invDone = true; }
        return;
      }
      heading(g.label); table(figures, lineRows(g), [`Total ${g.label}`, '', '', '', money(g.total)], 'Assets');
    });
    if (!invDone) drawInvestments();
  }
  if (statement.liabilities.length) {
    newPage('Liabilities');
    statement.liabilities.forEach((g) => { heading(g.label); table(figures, lineRows(g), [`Total ${g.label}`, '', '', '', money(g.total)], 'Liabilities'); });
  }

  // ── Schedule of real estate ───────────────────────────────────────────────
  if (statement.realEstate.length) {
    newPage('Schedule of Real Estate');
    const cols = [{ label: 'Property', width: 130 }, { label: 'Legal Owner', width: 130 }, { label: 'Owned', width: 38, num: true }, { label: 'Market Value', width: 72, num: true }, { label: 'Loan Balance', width: 72, num: true }, { label: 'Equity', width: 62, num: true }];
    statement.realEstate.forEach((g) => {
      heading(g.label);
      const rows = g.rows.map((r) => {
        const cells = [r.label, r.details?.legal_owner || '', pct(r.ownershipPct), money(r.valueAdjusted), money(r.loanAdjusted), money(r.equity)];
        cells.sub = [r.details?.address, r.details?.property_type, r.details?.lender ? `Lender: ${r.details.lender}` : '', r.details?.interest_rate ? `Rate: ${r.details.interest_rate}` : ''].filter(Boolean).join('  -  ');
        return cells;
      });
      table(cols, rows, [`Total ${g.label}`, '', '', money(g.value), money(g.loan), money(g.value - g.loan)], 'Schedule of Real Estate');
    });
    room(ROW);
    page.drawText('Market value and loan balance are shown at the share owned.', { x: MARGIN, y, size: 8.5, font, color: MUTED });
  }

  // ── Schedule E and Schedule C (Charmi, 10/01) ─────────────────────────────
  const sch = statement.schedules || { e: [], c: [] };
  const schedule = (title, blocks, income, net, withCogs) => {
    newPage(title);
    const cols = [{ label: 'IRS Line', width: 384 }, { label: 'Amount', width: 120, num: true }];
    blocks.forEach((b) => {
      heading(`${b.label}${b.entity ? `  (entity ${b.entity})` : ''}`);
      if (b.address) { room(0); page.drawText(fit(font, 8.5, b.address, W - MARGIN * 2), { x: MARGIN, y, size: 8.5, font, color: MUTED }); y -= ROW - 2; }
      const rows = [[income, money(b.income)]];
      if (withCogs) { rows.push(['Cost of Goods Sold', money(b.cogs)]); rows.push(['Gross Profit', money(b.income - b.cogs)]); }
      b.lines.forEach((x) => rows.push([x.label, money(x.amount)]));
      rows.push(['Total Expenses', money(b.expenses)]);
      table(cols, rows, [net, money(b.net)], title);
      room(ROW);
      page.drawText(`At ${pct(b.ownershipPct)} owned: ${money(b.netAtShare)}`, { x: MARGIN, y, size: 8.5, font, color: MUTED });
      y -= ROW;
    });
    room(ROW);
    page.drawText(`From the entity's ledger for the calendar year ${sch.year || ''}. Lines follow the IRS form; account titles decide the line.`.trim(), { x: MARGIN, y, size: 8.5, font, color: MUTED });
  };
  if ((sch.e || []).length) schedule('Schedule E - Rental Real Estate', sch.e, 'Rents Received', 'Net Income (Loss)', false);
  if ((sch.c || []).length) schedule('Schedule C - Profit or Loss From Business', sch.c, 'Gross Receipts', 'Net Profit (Loss)', true);

  // (The summary that ends in net worth is page 1 now - Oct 6.)

  // ── History, profile, signature ───────────────────────────────────────────
  const answered = (profile.history || []).filter((h) => h.answer);
  if (answered.length) {
    newPage('Financial History');
    answered.forEach((h) => {
      const lines = wrap(font, 9.5, h.question, W - MARGIN * 2 - 70);
      room(ROW * lines.length + (h.note ? ROW : 0));
      lines.forEach((t, i) => {
        page.drawText(t, { x: MARGIN, y, size: 9.5, font, color: INK });
        if (i === 0) { const a = clean(h.answer); page.drawText(a, { x: W - MARGIN - bold.widthOfTextAtSize(a, 9.5), y, size: 9.5, font: bold, color: INK }); }
        y -= ROW;
      });
      if (h.note) wrap(font, 9, h.note, W - MARGIN * 2 - 20).forEach((t) => { room(0); page.drawText(t, { x: MARGIN + 12, y, size: 9, font, color: MUTED }); y -= ROW - 2; });
      y -= 4;
    });
  }
  if ((profile.executiveProfile || '').trim()) {
    // Oct 7 (item 15): headed with the person's name, like the co-borrower's.
    const execTitle = `Executive Profile - ${profile.name || name}`;
    newPage(execTitle);
    wrap(font, 10, profile.executiveProfile, W - MARGIN * 2).forEach((t) => { room(0, execTitle); if (t) page.drawText(t, { x: MARGIN, y, size: 10, font, color: INK }); y -= ROW; });
  }
  // Oct 6 (Charmi, 10/04): Affiliated Entities and the co-borrower's executive profile (pfsAffiliatedExport.js).
  pfsExtraPdf(statement, W - MARGIN * 2).forEach((x) => {
    newPage(x.title);
    if (x.cols) table(x.cols, x.rows, null, x.title);
    if (x.text) wrap(font, 10, x.text, W - MARGIN * 2).forEach((t) => { room(0, x.title); if (t) page.drawText(t, { x: MARGIN, y, size: 10, font, color: INK }); y -= ROW; });
  });
  room(150);
  y -= 24;
  wrap(font, 9, 'I certify that the information in this statement is true, correct and complete as of the date shown, and I authorize the lender to verify it.', W - MARGIN * 2)
    .forEach((t) => { page.drawText(t, { x: MARGIN, y, size: 9, font, color: INK }); y -= ROW - 2; });
  y -= 44;
  const signers = (d.members || []).length && profile.kind !== 'individual' ? d.members.map((m) => m.name) : co.name ? [profile.name, co.name] : [name];
  signers.slice(0, 4).forEach((who) => {
    room(60);
    page.drawLine({ start: { x: MARGIN, y }, end: { x: MARGIN + 260, y }, thickness: 0.6, color: INK });
    page.drawLine({ start: { x: MARGIN + 300, y }, end: { x: W - MARGIN, y }, thickness: 0.6, color: INK });
    page.drawText(fit(font, 9, who, 260), { x: MARGIN, y: y - 12, size: 9, font, color: MUTED });
    page.drawText('Date', { x: MARGIN + 300, y: y - 12, size: 9, font, color: MUTED });
    y -= 56;
  });

  // ── Footers ───────────────────────────────────────────────────────────────
  const total = doc.getPageCount();
  doc.getPages().forEach((p, i) => {
    p.drawLine({ start: { x: MARGIN, y: MARGIN - 8 }, end: { x: W - MARGIN, y: MARGIN - 8 }, thickness: 0.4, color: RULE });
    p.drawText('Confidential', { x: MARGIN, y: MARGIN - 22, size: 8, font, color: MUTED });
    const n = `Page ${i + 1} of ${total}`;
    p.drawText(n, { x: W - MARGIN - font.widthOfTextAtSize(n, 8), y: MARGIN - 22, size: 8, font, color: MUTED });
  });
  return doc.save();
}
