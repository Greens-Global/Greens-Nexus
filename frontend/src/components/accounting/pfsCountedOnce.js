// Every ledger account is counted once on the statement (Neil, 12/17/2026:
// "there is a personal residence that has a loan, so the loan was entered on
// the asset side and ALSO on the liabilities side ... build around it so these
// things can't happen again").
//
// The server decides (routers/pfs.py `ledger_claims`): a property's value and
// loan take their accounts first, an account another line already counts adds
// nothing to a later line, and a save that would count one twice is refused.
// This file only READS the lines the screen holds, so the picker and the forms
// can say so before anything is sent - it never changes a figure.

/** The side of the statement a figure adds to. */
function sidesOf(line) {
  if (line.section === 'real_estate') {
    const loan = line.details?.loan || {};
    return [
      { part: 'value', side: 'asset', source: line.source, entity: line.ledgerEntity, accounts: line.ledgerAccounts || [] },
      { part: 'loan', side: 'liability', source: loan.source || 'manual', entity: loan.entity || '', accounts: loan.accounts || [] },
    ];
  }
  if (line.section === 'liability' && line.category === 'contingent') return [];
  return [{ part: '', side: line.section, source: line.source, entity: line.ledgerEntity, accounts: line.ledgerAccounts || [] }];
}

function words(line, part) {
  if (part === 'loan') return `the loan on ${line.label}`;
  if (part === 'value') return `the market value of ${line.label}`;
  return line.label;
}

/**
 * The accounts of one entity already counted on a side, by the lines the
 * screen holds: Map(code -> what counts it, in words). `section` is the
 * section being added to: a property (real_estate) is kept only from other
 * properties' values (it takes an account from any other line); anything else
 * from every line of its side.
 */
export function countedAccounts(lines, section, entity) {
  const side = section === 'real_estate' ? 'asset' : section;
  const out = new Map();
  const ordered = [...(lines || [])].sort((a, b) => (a.section === 'real_estate' ? 0 : 1) - (b.section === 'real_estate' ? 0 : 1));
  ordered.forEach((l) => {
    sidesOf(l).forEach((s) => {
      if (s.side !== side || s.source !== 'ledger' || (s.entity || '').trim() !== (entity || '').trim()) return;
      if (section === 'real_estate' && l.section !== 'real_estate') return;
      s.accounts.forEach((c) => { if (!out.has(String(c).trim())) out.set(String(c).trim(), words(l, s.part)); });
    });
  });
  return out;
}

/** The properties whose loan is counted in liabilities (a loan read from the ledger, or one kept by hand that is not zero). */
export function propertyLoans(lines) {
  return (lines || []).filter((l) => l.section === 'real_estate' && (
    (l.details?.loan?.source === 'ledger' && (l.details.loan.accounts || []).length) || Number(l.details?.loan?.value || 0) !== 0));
}

/** "Counted with 31850 Paseo Navarra, as its loan" - the words for a row the statement left out of its group. */
export function countedWithWords(row) {
  const all = (row?.countedWith || []).map((c) => c.words).filter(Boolean);
  if (!all.length) return '';
  return `Counted once, as ${all.join(' and ')}`;
}
