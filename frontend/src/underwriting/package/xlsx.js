// The deal as an Excel workbook: the summary, the cash flow by year and by
// month, the unit mix, expenses, the build, debt, assumptions, the market, the
// comparable sales and what was received. Figures are values (the model lives
// in Nexus), written as numbers so they can be added up, charted and pulled
// into a lender's or partner's own sheet.
import { BUDGET_CATEGORIES, EXPENSE_BASES, INCOME_BASES, LOAN_FUNDINGS, componentType, statusLabel } from '../engine/defaults';
import { day, monthWords, verdictWords } from '../lib';
import { cashFlowRows } from './cashflow';
import { receivedView } from './received';
import { whenToSell } from '../engine/whenToSell';
import { dateLabel, datedRows } from '../dealDates';

const MONEY = '#,##0;[Red]-#,##0';
const MONEY2 = '#,##0.00';
const PCT = '0.0%';
const X = '0.00"x"';
const n = (v, z = MONEY) => (typeof v === 'number' && Number.isFinite(v) ? { v, z } : '');
const catLabel = (k) => BUDGET_CATEGORIES.find((c) => c.key === k)?.label || 'Other';

/** aoa whose cells may be { v, z } -> a worksheet with number formats and column widths. */
function sheet(XLSX, aoa, widths) {
  const ws = XLSX.utils.aoa_to_sheet(aoa.map((r) => r.map((c) => (c && typeof c === 'object' ? c.v : c))));
  aoa.forEach((r, i) => r.forEach((c, j) => {
    if (c && typeof c === 'object' && c.z) { const cell = ws[XLSX.utils.encode_cell({ r: i, c: j })]; if (cell) cell.z = c.z; }
  }));
  const cols = Math.max(...aoa.map((r) => r.length));
  ws['!cols'] = Array.from({ length: cols }, (_, j) => ({ wch: widths?.[j] ?? (j === 0 ? 34 : 15) }));
  return ws;
}

export async function packageXlsx({ deal, scenario, model, result, received = null }) {
  const XLSX = await import('xlsx');
  const wb = XLSX.utils.book_new();
  const k = result.metrics; const wf = result.waterfall; const v = result.verdict;
  const add = (name, aoa, widths) => XLSX.utils.book_append_sheet(wb, sheet(XLSX, aoa, widths), name);
  const dates = datedRows(deal.dates);

  add('Summary', [
    [deal.name],
    [[deal.address, deal.city, deal.state].filter(Boolean).join(', ')],
    [`Scenario: ${scenario?.name || ''}`, statusLabel(deal.status)],
    [],
    ['Verdict', verdictWords(v.verdict, v.targetPrice)],
    ['', v.line],
    [],
    ['Purchase Price', n(k.price)], ['Total Cost', n(k.total_cost)], ['Equity Needed', n(k.equity)],
    ['Year 1 NOI', n(k.noi_y1)], ['Stabilized NOI', n(k.stabilized_noi)],
    ['Going-In Cap Rate', n(k.cap_in, '0.00%')], ['Yield on Cost', n(k.yoc, '0.00%')],
    ['Levered IRR', n(k.levered_irr, PCT)], ['Unlevered IRR', n(k.unlevered_irr, PCT)], ['Equity Multiple', n(k.equity_multiple, X)], ['Profit', n(k.profit)],
    ['Lowest DSCR', n(k.dscr_min, X)], ['Stabilized DSCR', n(k.dscr_stab, X)], ['Loan to Cost', n(k.ltc, PCT)], ['Breakeven Occupancy', n(k.breakeven_occ, PCT)],
    ['Investor IRR', n(wf.lpIrr, PCT)], ['Investor Multiple', n(wf.lpMultiple, X)], ['Sponsor Promote', n(wf.promote)],
    ['Sale Price', n(result.exit.value)], ['Rentable Sq Ft', n(k.nrsf, '#,##0')], ['Units', n(k.units, '#,##0')], ['Hold, Years', model.general.holdYears],
    [],
    ['Rule', 'Needs', 'Is', 'Result', 'Must-Have'],
    ...v.checks.map((c) => [c.label, `${c.op} ${c.target}`, c.value === null ? '' : Number(c.value.toFixed(4)), c.value === null ? 'No answer' : c.pass ? 'Passes' : 'Misses', c.must ? 'Yes' : 'No']),
    [],
    ...(result.warnings.length ? [['To Check'], ...result.warnings.map((w) => [w.text])] : []),
    [],
    ...(dates.length ? [['Key Dates'], ['What', 'Date', 'Done', 'Note'], ...dates.map((r) => [dateLabel(r), day(r.on), r.done ? 'Yes' : 'No', r.note || '']), []] : []),
    ['A screening model built from the assumptions shown. Not an appraisal, an offer or investment advice.'],
  ], [34, 26, 16, 14, 12]);

  const cf = cashFlowRows(result);
  const z = (kind) => (kind === 'pct' || kind === 'pct0' ? PCT : kind === 'x' ? X : MONEY);
  add('Annual Cash Flow', [
    ['', ...cf.cols.map((c) => c.label)],
    ...cf.rows.map((r) => (r.gap ? [] : [`${r.indent ? '   ' : ''}${r.label}`, ...r.cells.map((c) => n(c, z(r.kind)))])),
  ], [34, ...cf.cols.map(() => 14)]);

  // When to Sell: the model run again with the sale in each year. Left out if it cannot be worked out.
  let sell = null;
  try { sell = whenToSell(model, { market: result.market?.market || null }); } catch { /* the workbook still builds */ }
  if (sell?.best) {
    const judged = sell.rows.some((r) => r.passes !== null);
    add('When to Sell', [
      ['Sell at the End of Year', 'The Plan', 'Sale Price', 'Cash to Equity at the Sale', 'Levered IRR', 'Equity Multiple', 'Profit', 'Investor IRR', ...(judged ? ['Must-Have Rules'] : [])],
      ...sell.rows.map((r) => [r.y, r.plan ? 'Yes' : '', n(r.value), n(r.net), n(r.irr, PCT), n(r.multiple, X), n(r.profit), n(r.lpIrr, PCT), ...(judged ? [r.passes ? 'Pass' : 'Miss'] : [])]),
      [],
      ['Each row is the whole model run again with the sale moved to that year; nothing else changes.'],
    ], [22, 10, 16, 22, 14, 16, 16, 14, 16]);
  }

  const M = result.months; const H = result.H;
  const series = [
    ['Potential Rent', M.gpr], ['Rent Collected', M.netRent], ['Other Income', M.otherIncome], ['Income', M.egi], ['Operating Expenses', M.opex],
    ['Net Operating Income', M.noi], ['Reserves', M.reserves], ['Construction', M.cons], ['Scheduled Capital', M.capex], ['Loan Proceeds', M.proceeds],
    ['Interest', M.interest], ['Principal', M.principal], ['Loan Fees', M.fees], ['Loans Paid Off', M.payoff], ['Asset Management Fee', M.amFee],
    ['Cash to and From Equity', M.lev], ['Cash Before Debt', M.unl], ['Loan Balance', M.debtBal],
  ];
  add('Monthly Cash Flow', [
    ['Month', 'When', ...series.map((s) => s[0]), 'Units Open', 'Units Rented', 'Sq Ft Open', 'Sq Ft Rented'],
    ...Array.from({ length: H + 1 }, (_, t) => [t, t === 0 ? 'Closing' : monthWords(model, t), ...series.map((s) => n(s[1][t] || 0)),
      n(M.availUnits[t] || 0, '#,##0'), n(M.occUnits[t] || 0, '#,##0.0'), n(M.availSf[t] || 0, '#,##0'), n(M.occSf[t] || 0, '#,##0')]),
    [],
    ['The sale and the return of working capital are in the last month.'],
  ], [8, 12, ...series.map(() => 16), 12, 12, 12, 12]);

  const phaseName = (id) => (id ? model.phases.find((p) => p.id === id)?.name || 'A phase' : 'Existing');
  const mix = [['Income', 'Kind', 'Type or Tenant', 'Units', 'Sq Ft Each', 'Occupied Now', 'In-Place Rent', 'Street Rate or Rent', 'Opens With']];
  for (const c of model.components) {
    for (const u of c.units) mix.push([c.name, componentType(c.type).label, u.label, u.count, u.sf, u.occupied ?? '', u.inPlaceRate === null ? '' : n(u.inPlaceRate, MONEY2), n(u.streetRate, MONEY2), phaseName(u.phaseId)]);
    for (const l of c.leases) mix.push([c.name, componentType(c.type).label, l.label, 1, l.sf, '', '', n(l.monthlyRent, MONEY2), phaseName(l.phaseId)]);
  }
  mix.push([], ['Other Income', 'Figured As', 'Amount', 'Growth a Year, %', 'Year 1']);
  for (const l of model.otherIncome) mix.push([l.label, INCOME_BASES.find((b) => b.key === l.basis)?.label || '', l.basis === 'formula' ? l.formula : l.amount, l.growthPct, n(result.years[0]?.income?.[l.id] || 0)]);
  add('Income', mix, [26, 20, 26, 10, 12, 14, 14, 18, 16]);

  add('Expenses', [
    ['Line', 'Category', 'Figured As', 'Amount', 'Growth a Year, %', 'Below NOI', 'Year 1'],
    ...model.expenses.map((e) => [e.label, e.category, EXPENSE_BASES.find((b) => b.key === e.basis)?.label || '', e.basis === 'formula' ? e.formula : e.basis === 'property_tax' ? '' : e.amount,
      e.growthPct, e.belowNoi ? 'Yes' : '', n(result.years[0]?.expense?.[e.id] || 0)]),
    [],
    ['Property Tax Rule'],
    ['How It Is Set', model.tax.method === 'reassess' ? 'Reassessed at the sale' : "Today's tax, grown"],
    ['Tax Rate, %', model.tax.ratePct], ['Assessed at, % of Price', model.tax.assessedPctOfPrice], ['Growth a Year, %', model.tax.growthPct],
    ['Tax Today', n(model.tax.currentTax)], ['Direct Assessments', n(model.tax.directAssessments)],
  ], [28, 16, 28, 16, 16, 10, 14]);

  if (result.phases.length || model.capex.length) {
    const rows = [['Phase', 'Line', 'Category', 'Amount', 'Starts', 'Opens']];
    for (const p of result.phases) {
      for (const l of p.lines) rows.push([p.name, l.label, catLabel(l.category), n(l.amount), '', '']);
      rows.push([p.name, 'Total', '', n(p.total), p.resolved ? monthWords(model, p.start) : 'Never during the hold', p.resolved ? monthWords(model, p.end + 1) : '']);
      rows.push([]);
    }
    if (model.capex.length) { rows.push(['Scheduled Capital', 'Item', '', 'Amount', 'When']); for (const c of model.capex) rows.push(['', c.label, '', n(c.amount), monthWords(model, c.month)]); }
    add('Build', rows, [22, 30, 22, 16, 16, 16]);
  }

  const su = result.su; const len = Math.max(su.sources.length, su.uses.length);
  const debtRows = [
    ['Sources', '', 'Uses', ''],
    ...Array.from({ length: len }, (_, i) => [su.sources[i]?.label || '', su.sources[i] ? n(su.sources[i].amount) : '', su.uses[i]?.label || '', su.uses[i] ? n(su.uses[i].amount) : '']),
    ['Total', n(su.sources.reduce((s, r) => s + r.amount, 0)), 'Total', n(su.uses.reduce((s, r) => s + r.amount, 0))],
    [],
    ['Loan', 'Funds', 'Amount', 'Rate, %', 'Interest Only, Months', 'Amortization, Years', 'Term, Months', 'First Month', 'Paid Off Month', 'Interest Paid'],
    ...result.loans.map((l) => {
      const d = model.loans.find((x) => x.id === l.id);
      return [l.name, LOAN_FUNDINGS.find((f) => f.key === l.funding)?.label || '', n(l.amount + l.capInt), l.ratePct, d?.ioMonths ?? '', d?.amortYears ?? '', d?.termMonths ?? '', l.firstMonth ?? '', l.payoffMonth ?? '', n(l.interestPaid)];
    }),
    [],
    ['', 'Put In', 'Gets Back', 'Multiple', 'IRR'],
    ['Investors', n(wf.lpIn), n(wf.lpOut), n(wf.lpMultiple, X), n(wf.lpIrr, PCT)],
    ['Sponsor', n(wf.gpIn), n(wf.gpOut), n(wf.gpMultiple, X), n(wf.gpIrr, PCT)],
  ];
  add('Capital', debtRows, [30, 18, 30, 16, 20, 20, 14, 12, 14, 14]);

  const P = model.purchase; const G = model.general;
  add('Assumptions', [
    ['Purchase Price', n(P.price)], ['Closing Costs, %', P.closingPct], ['Other Closing Costs', n(P.closingFixed)], ['Due Diligence', n(P.dueDiligence)],
    ['Acquisition Fee, %', P.acquisitionFeePct], ['Day-One Repairs and Capital', n(P.initialCapex)], ['Working Capital', n(P.workingCapital)],
    ...P.otherCosts.map((o) => [o.label || 'Other cost', n(o.amount)]),
    [],
    ['Closing', G.startDate ? monthWords(model, 0) : 'Not set'], ['Hold, Years', G.holdYears], ['Construction Cost Inflation, %', G.costInflationPct], ['Discount Rate, %', G.discountRatePct],
    ['Exit Cap Rate, %', model.exit.capRatePct], ['Selling Costs, %', model.exit.sellingCostPct], ['Investors Put In, %', model.equity.lpPct], ['Asset Management Fee, % of Income', model.equity.assetMgmtPctEgi],
    [],
    ['Income', 'Stabilized Occupancy, %', 'Rent Growth, %', 'Concessions, %', 'Bad Debt, %', 'Lease-Up, Months'],
    ...model.components.map((c) => [c.name, c.mode === 'units' ? c.stabilizedOccPct : '', c.rentGrowthPct, c.concessionPct, c.badDebtPct, c.mode === 'units' ? c.leaseUp.months : '']),
    [],
    ['Our Own Numbers', 'Value', 'What It Is'],
    ...model.variables.filter((x) => x.name).map((x) => [x.name, x.value, x.note]),
    [],
    ['Our Own Figures', 'Formula', 'Comes To'],
    ...result.custom.filter((c) => c.label).map((c) => [c.label, model.metrics.find((m) => m.id === c.id)?.formula || '', c.value ?? '']),
  ], [34, 24, 18, 16, 14, 18]);

  // The market study, as rows that can be sorted and charted: every rate of every survey.
  const mk = result.market;
  if (mk && mk.market.competitors.length) {
    const lineName = new Map(mk.market.lines.map((l) => [l.id, l]));
    add('Market', [
      ['Size', 'Sq Ft', 'Ours', 'Competitor Average', 'Low', 'High', 'Surveyed', 'Ours vs. Average', 'Change Since the Survey Before'],
      ...mk.lines.map((l) => [l.label, l.sf || '', n(l.ours, MONEY2), n(l.avg, MONEY2), n(l.low, MONEY2), n(l.high, MONEY2), l.n, n(l.gap, PCT), n(l.change, PCT)]),
      [],
      ['Storage in the Area Today, Sq Ft', n(mk.supply.now, '#,##0')], ['Coming Nearby, Sq Ft', n(mk.supply.comingSf, '#,##0')], ['This Deal Adds, Sq Ft', n(mk.supply.ourNew, '#,##0')],
      ['Population', n(mk.market.area.population, '#,##0')], ['Sq Ft a Person Today', n(mk.supply.perPersonNow, '0.0')], ['Sq Ft a Person With All of It', n(mk.supply.perPersonAll, '0.0')],
      ['Competitor Occupancy', n(mk.occ, PCT)],
      [],
      ['Competitor', 'Status', 'Operator', 'Address', 'Miles', 'Sq Ft', 'Units', 'Year Built', 'Website'],
      ...mk.market.competitors.map((c) => [c.name, c.status, c.operator, c.address, c.distanceMiles ?? '', c.nrsf ?? '', c.units ?? '', c.yearBuilt ?? '', c.website]),
    ], [30, 16, 18, 26, 12, 12, 12, 16, 28]);
    add('Rate Surveys', [
      ['Competitor', 'Surveyed On', 'Source', 'Size', 'Sq Ft', 'Rate a Month', 'Occupied, %', 'Special Offered'],
      ...mk.market.competitors.flatMap((c) => c.surveys.flatMap((s) => {
        const rates = Object.entries(s.rates).filter(([id]) => lineName.has(id));
        const base = [c.name, day(s.date), s.source];
        return rates.length ? rates.map(([id, rate]) => [...base, lineName.get(id).label, lineName.get(id).sf || '', n(rate, MONEY2), s.occupancyPct ?? '', s.promo])
          : [[...base, '', '', '', s.occupancyPct ?? '', s.promo]];
      })),
    ], [30, 14, 14, 22, 10, 14, 12, 30]);
  }

  // The comparable sales, one row a sale, with what each comes to a sq ft and a unit.
  const sold = mk?.sales;
  if (sold) {
    add('Sales', [
      ['Property', 'Place', 'Miles', 'Sold On', 'Price', 'Sq Ft', 'Units', 'Price a Sq Ft', 'Price a Unit', 'Cap Rate, %', 'Occupied, %', 'Year Built', 'Buyer', 'Seller', 'Source', 'Notes'],
      ...sold.rows.map((r) => [r.name, r.place, r.miles ?? '', r.soldOn ? day(r.soldOn) : '', n(r.price), r.nrsf ?? '', r.units ?? '', n(r.psf, MONEY2), n(r.perUnit),
        r.capRatePct ?? '', r.occupancyPct ?? '', r.yearBuilt || '', r.buyer, r.seller, r.source, r.notes]),
      [],
      ['Average Price a Sq Ft', n(sold.psf.avg, MONEY2)], ['Lowest', n(sold.psf.low, MONEY2)], ['Highest', n(sold.psf.high, MONEY2)],
      ['Our Price a Sq Ft', n(sold.ours, MONEY2)], ['Ours vs. the Average', n(sold.priceGap, PCT)],
      ['Average Cap Rate, %', sold.cap.avg === null ? '' : Number(sold.cap.avg.toFixed(2))], ['Sales With a Cap Rate', sold.cap.n], ['Our Exit Cap Rate, %', sold.ourCap ?? ''],
    ], [30, 26, 8, 12, 14, 10, 8, 14, 14, 12, 12, 10, 20, 20, 22, 40]);
  }

  // What was received: the packages, the seller's lines as printed and every kept figure with its
  // source - numbers a lender can add up, never mixed into our own income or expenses.
  const rc = receivedView(received);
  if (rc) {
    const sum = (rows) => rows.reduce((s, x) => s + x.amount, 0);
    const asRead = (x) => (typeof x.value !== 'number' || !Number.isFinite(x.value) ? String(x.value ?? '')
      : x.fmt === 'money' ? n(x.value) : x.fmt === 'pct' ? n(x.value / 100, PCT) : x.fmt === 'year' ? x.value : n(x.value, x.fmt === 'num' ? '#,##0.00' : '#,##0'));
    const sl = rc.seller;
    add('Received', [
      ['Package', 'From', 'Received On', 'Files', 'What Was Done'],
      ...rc.packages.map((p) => [p.name, p.ours ? p.oursFrom : p.sender, day(p.createdAt), p.ours ? '' : p.files, p.done]),
      ...(sl ? [
        [],
        ["The Seller's Trailing Twelve Months, as Printed", 'A Year', 'Where It Says So'],
        ...sl.income.map((x) => [x.label, n(x.amount), x.source || '']),
        ...(sl.income.length ? [['Income', n(sum(sl.income))]] : []),
        ...sl.expenses.map((x) => [x.label, n(x.amount), x.source || '']),
        ...(sl.expenses.length ? [['Expenses', n(sum(sl.expenses))]] : []),
        ...(sl.income.length && sl.expenses.length ? [['Net Operating Income', n(sum(sl.income) - sum(sl.expenses))]] : []),
        [`As printed in ${sl.pkgName}. The seller's lines, never put into our expenses.`],
      ] : []),
      ...(rc.kept.length ? [
        [],
        ['Figure Kept', 'As Read', 'Where It Says So', 'Package'],
        ...rc.kept.map((x) => [x.label, asRead(x), x.source, x.pkgName]),
        ['Each was ticked by a person on the Received tab. A figure changed in the model since then is the model\'s, not the package\'s.'],
      ] : []),
    ], [44, 22, 30, 30, 44]);
  }

  return XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
}
