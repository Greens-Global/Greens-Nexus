// Test data for the Employee Compensation tests: one period of one person's
// lines the way the server sends them. `totals` is with_totals in
// routers/accounting_compensation.py, line for line - the ONE place the sums
// of the 12/17/2026 pass are worked out (paid / onTop / support / allIn), so
// a test never hand-types a total the server would not send.
const LEDGER = ['bonus', 'payroll', 'overtime', 'k401', 'health', 'futa', 'medicare', 'socsec', 'suta', 'ett', 'otherTaxes', 'otherBenefits',
  'dedHealth', 'ded401k', 'dedOther', 'fedWh', 'medicareWh', 'socsecWh', 'sdi', 'stateWh'];
const PARTS = ['sick', 'vacation', 'fees', 'support', 'advances', 'advancesGiven', 'advancesRepaid'];
const PAYCHECK = ['pjGross', 'paycheckOther', 'netPayBooked'];
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const sum = (v, keys) => r2(keys.reduce((s, k) => s + v[k], 0));

/**
 * Every line and total of one period. Other Benefits is made of its parts
 * (fees, support, advances): give the parts and it is their sum; give Other
 * Benefits alone and it is all spend in support. `paycheck` = the payroll
 * journal carried lines for the person (default: when `pjGross` is given) -
 * without it Net Pay is null when there was payroll, 0 when there was none.
 * `netPayBooked` defaults to what the lines come to (no gap).
 */
export function totals(o = {}, { workersComp = 0, paycheck = o.pjGross != null } = {}) {
  const v = Object.fromEntries([...LEDGER, ...PARTS, ...PAYCHECK].map((k) => [k, r2(o[k])]));
  if (o.otherBenefits == null) v.otherBenefits = r2(v.fees + v.support + v.advances);
  else if (o.fees == null && o.support == null && o.advances == null) v.support = v.otherBenefits;
  v.workersComp = r2(workersComp);
  v.regular = r2(v.payroll - v.sick - v.vacation);
  v.totalPayroll = sum(v, ['bonus', 'payroll', 'overtime']);
  v.totalBenefits = sum(v, ['k401', 'health']);
  v.totalTaxes = sum(v, ['futa', 'medicare', 'socsec', 'suta', 'ett', 'otherTaxes']);
  v.totalEmployer = r2(v.totalPayroll + v.totalBenefits + v.totalTaxes + v.otherBenefits + v.workersComp);
  v.paid = r2(v.totalPayroll + v.fees);
  v.onTop = r2(v.totalBenefits + v.totalTaxes + v.workersComp);
  v.allIn = r2(v.paid + v.onTop + v.support);
  v.totalDeductions = sum(v, ['dedHealth', 'ded401k', 'dedOther']);
  v.totalWithheld = sum(v, ['fedWh', 'medicareWh', 'socsecWh', 'sdi', 'stateWh']);
  v.netPayGap = 0;
  if (paycheck) {
    v.netPay = r2(v.pjGross + v.totalDeductions + v.totalWithheld + v.paycheckOther);
    if (o.netPayBooked == null) v.netPayBooked = v.netPay;
    v.netPayGap = r2(v.netPayBooked - v.netPay);
  } else {
    v.netPay = v.totalPayroll ? null : 0;
  }
  return v;
}

/** One account row behind a line: { account, title, side, amount, part }. */
export const acct = (account, title, amount, part = '', side = '') => ({ account, title, side, amount, part });
