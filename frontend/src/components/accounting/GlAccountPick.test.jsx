import { useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../api', () => ({ api: {} }));
vi.mock('../../egnyte/EgnyteFolderPick', () => ({ default: () => null }));

import GlAccountPick, { accountsFor } from './GlAccountPick';
import { principalAccounts } from './LoanDialogs';

const ACCOUNTS = { principal: [
  { code: '27100', title: 'F&M Loan', section: 'liability', balance: 10 }, { code: '10100', title: 'Operating Bank', section: 'asset', balance: 5 },
  { code: '13503', title: 'Greens Global (AR)', section: 'asset', receivable: true, unused: true, balance: 0 }, { code: '13000', title: 'Accounts Receivable', section: 'asset', receivable: true, balance: 7 },
  { code: '15708', title: 'GPK Investments - (NR)', section: 'asset', receivable: true, balance: 3 },
] };

describe('principalAccounts', () => {
  it('liabilities, then every AR and NR code by number; other assets only for a loan given', () => {
    expect(principalAccounts(ACCOUNTS).map((a) => a.code)).toEqual(['27100', '13000', '13503', '15708']);
    expect(principalAccounts(ACCOUNTS, '', { given: true }).map((a) => a.code)).toEqual(['27100', '13000', '13503', '15708', '10100']);
    expect(principalAccounts(null, '999')[0].code).toBe('999');
  });
  it('a typed number leads; a typed name finds it too', () => {
    const list = [{ code: '41350', title: 'x' }, { code: '13503', title: 'Greens Global (AR)' }];
    expect(accountsFor(list, '135').map((a) => a.code)).toEqual(['13503', '41350']);
    expect(accountsFor(list, 'global ar').map((a) => a.code)).toEqual(['13503']);
  });
});

function Box({ onPick, onEscape }) {
  const [v, setV] = useState('');
  return <div onKeyDown={(e) => e.key === 'Escape' && onEscape()}><label htmlFor="gl">Account</label><GlAccountPick id="gl" accounts={principalAccounts(ACCOUNTS, v)} value={v} none="None - kept by hand" onChange={(x) => { setV(x); onPick(x); }} /></div>;
}

describe('GlAccountPick', () => {
  it('type the number, press Enter; None takes it off; typed words alone pick nothing', () => {
    const onPick = vi.fn(); const onEscape = vi.fn();
    render(<Box onPick={onPick} onEscape={onEscape} />);
    const box = screen.getByLabelText('Account');
    fireEvent.focus(box);
    expect(screen.getByText('Owed to the Entity (AR and NR)')).toBeTruthy();
    fireEvent.change(box, { target: { value: '13503' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onPick).toHaveBeenLastCalledWith('13503');
    expect(box.value).toBe('13503 Greens Global (AR)');
    fireEvent.click(box);
    fireEvent.change(box, { target: { value: 'zzz' } });
    expect(screen.getByText(/No account here matches/)).toBeTruthy();
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(onEscape).not.toHaveBeenCalled();
    expect(box.value).toBe('13503 Greens Global (AR)');
    fireEvent.click(box);
    fireEvent.click(screen.getByRole('option', { name: 'None - kept by hand' }));
    expect(onPick).toHaveBeenLastCalledWith('');
  });
});
