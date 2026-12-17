import { describe, it, expect } from 'vitest';
import { countedAccounts, countedWithWords, propertyLoans } from './pfsCountedOnce';

// 12/17/2026 (Neil): one ledger account is counted once - a property's loan is
// a liability already, so the screen says so before it is entered twice.
const home = { id: 'h', section: 'real_estate', category: 'domestic_residential', label: '31850 Paseo Navarra', source: 'ledger', ledgerEntity: '30000', ledgerAccounts: ['16199'],
  details: { loan: { source: 'ledger', entity: '30000', accounts: ['27019'] } } };
const card = { id: 'c', section: 'liability', category: 'credit_card', label: 'Amex', source: 'ledger', ledgerEntity: '30000', ledgerAccounts: ['23000'], details: {} };
const guarantee = { id: 'g', section: 'liability', category: 'contingent', label: 'Guarantee', source: 'ledger', ledgerEntity: '30000', ledgerAccounts: ['29000'], details: {} };

describe('pfsCountedOnce', () => {
  it('a liability picked from the ledger cannot be a property loan or another liability', () => {
    const m = countedAccounts([home, card, guarantee], 'liability', '30000');
    expect(m.get('27019')).toBe('the loan on 31850 Paseo Navarra');
    expect(m.get('23000')).toBe('Amex');
    expect(m.has('29000')).toBe(false);        // a guarantee is never added in, so it counts nothing
    expect(m.has('16199')).toBe(false);        // the value is the asset side
    expect(countedAccounts([home], 'liability', '30001').size).toBe(0);   // another entity's 27019 is another account
  });

  it('an asset cannot be a property value; a property takes accounts from any other line', () => {
    expect(countedAccounts([home], 'asset', '30000').get('16199')).toBe('the market value of 31850 Paseo Navarra');
    const bank = { id: 'b', section: 'asset', category: 'bank', label: 'Checking', source: 'ledger', ledgerEntity: '30000', ledgerAccounts: ['10100'], details: {} };
    expect(countedAccounts([bank, card], 'real_estate', '30000').size).toBe(0);
    expect(countedAccounts([home], 'real_estate', '30000').get('16199')).toBe('the market value of 31850 Paseo Navarra');
  });

  it('names the properties whose loan liabilities already count, and words a row counted elsewhere', () => {
    const noLoan = { ...home, id: 'n', label: 'Lot', details: { loan: { source: 'manual', value: 0 } } };
    const byHand = { ...home, id: 'm', label: 'Cabin', details: { loan: { source: 'manual', value: 250000 } } };
    expect(propertyLoans([home, noLoan, byHand, card]).map((l) => l.label)).toEqual(['31850 Paseo Navarra', 'Cabin']);
    expect(countedWithWords({ countedWith: [{ words: 'the loan on 31850 Paseo Navarra' }] })).toBe('Counted once, as the loan on 31850 Paseo Navarra');
    expect(countedWithWords({})).toBe('');
  });
});
