// Settings > Construction > Change Order Limit (Neil, 12/29/2026).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../api', () => ({ api: { changeOrderLimit: vi.fn(), changeOrderLimitSave: vi.fn() } }));
import { api } from '../api';
import ChangeOrderLimit from './ChangeOrderLimit';

beforeEach(() => vi.clearAllMocks());

describe('Change Order Limit', () => {
  it('is empty until it is set, and one Save sends the amount', async () => {
    api.changeOrderLimit.mockResolvedValue({ amount: 0, company: '', hasOverride: false });
    api.changeOrderLimitSave.mockResolvedValue({ amount: 25000, company: '', hasOverride: false });
    const ok = vi.fn();
    render(<ChangeOrderLimit toastOk={ok} />);
    const box = await screen.findByLabelText('Change order limit in dollars');
    expect(box.value).toBe('');
    fireEvent.change(box, { target: { value: '25000' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save/ }));
    await waitFor(() => expect(api.changeOrderLimitSave).toHaveBeenCalledWith({ amount: 25000 }, ''));
    await waitFor(() => expect(ok).toHaveBeenCalledWith('Change order limit saved.'));
  });

  it("a company's own can go back to the default", async () => {
    api.changeOrderLimit.mockResolvedValue({ amount: 5000, company: 'c1', hasOverride: true });
    api.changeOrderLimitSave.mockResolvedValue({ amount: 25000, company: 'c1', hasOverride: false });
    render(<ChangeOrderLimit company="c1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Use the Default' }));
    await waitFor(() => expect(api.changeOrderLimitSave).toHaveBeenCalledWith({ reset: true }, 'c1'));
    await waitFor(() => expect(screen.getByLabelText('Change order limit in dollars').value).toBe('25000'));
  });
});
