import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { useState } from 'react';

// Passwords, 12/01/2026: the generator's options and the live strength line
// under every password box, the yearly "still right?" line in the login
// sheet, a revealed password hiding itself, and an 8-digit authenticator code.
const api = vi.hoisted(() => ({ cvAccess: vi.fn(), cvAccessReviewed: vi.fn(), cvTotp: vi.fn() }));
vi.mock('../api', () => ({ api }));

const { PasswordField } = await import('./vaultShared');
const { CredentialDetail } = await import('./CredentialDrawer');
const { HIDE_AFTER_MS } = await import('./useAutoHide');

const cred = {
  id: 'c1', name: 'Stripe', dept: 'Accounting', type: 'Password', tier: 'Standard', username: 'pay@x.com', url: '', note: '',
  owner: 'olive@x.com', backupOwner: '', rotatedAt: '', rotatedDays: 0, rotationMax: 90, expiresAt: '', hasPrevious: false,
  sharedWith: 1, deletedAt: null, createdAt: 1, access: 'owner', canReveal: true, canEdit: true, grantUntil: null, audiences: [],
};
const detail = ({ cred: over, ...props } = {}) => (
  <CredentialDetail cred={{ ...cred, ...over }} logs={[]} myEmail="olive@x.com" nameOf={(e) => e} revealed={null}
    onReveal={vi.fn()} onHide={vi.fn()} onEdit={vi.fn()} onTrash={vi.fn()} onRestore={vi.fn()} onShare={vi.fn()}
    onRequest={vi.fn()} onClose={vi.fn()} {...props} />
);

function Box() {
  const [v, setV] = useState('');
  return <><PasswordField value={v} onChange={setV} /><output data-testid="v">{v}</output></>;
}

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
  api.cvAccess.mockResolvedValue({ grants: [], pending: [], heads: [] });
  api.cvAccessReviewed.mockResolvedValue({ ok: true });
});

describe('the password box', () => {
  it('rates what is typed live, and Generate opens the options that remake it', () => {
    render(<Box />);
    const value = () => screen.getByTestId('v').textContent;
    fireEvent.change(document.querySelector('input'), { target: { value: 'password' } });
    expect(screen.getByText('Weak')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Generate/ }));
    expect(value()).toHaveLength(20);
    expect(screen.getByText('Strong')).toBeTruthy();
    fireEvent.change(screen.getByRole('slider', { name: 'Length' }), { target: { value: '40' } });
    expect(value()).toHaveLength(40);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Symbols' }));
    expect(value()).toMatch(/^[A-Za-z2-9]{40}$/);
    fireEvent.click(screen.getByRole('button', { name: 'Passphrase' }));
    expect(value().split('-')).toHaveLength(5);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: ' ' } });
    expect(value().split(' ')).toHaveLength(5);
  });
});

describe('the login sheet', () => {
  it('asks the yearly question when it is due, and Still Right answers it', async () => {
    const onChanged = vi.fn();
    const onEdit = vi.fn();
    const { rerender } = render(detail({ cred: { accessReviewDue: true, accessReviewedAt: null }, onChanged, onEdit }));
    expect(screen.getByText(/Access not reviewed yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Change/ }));
    expect(onEdit).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Still Right/ }));
    await waitFor(() => expect(api.cvAccessReviewed).toHaveBeenCalledWith('c1'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    rerender(detail({ cred: { accessReviewDue: false, accessReviewedAt: new Date(2026, 11, 1).getTime() } }));
    expect(screen.getByText('Access last reviewed 12/01/2026.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Still Right/ })).toBeNull();
  });

  it('hides a revealed password after 30 seconds, and shows an 8-digit code in two halves', () => {
    vi.useFakeTimers();
    try {
      const onHide = vi.fn();
      render(detail({ revealed: { secret: 'S3cret!', totp: { code: '12345678', left: 50, period: 60 } }, onHide }));
      expect(screen.getByText('S3cret!')).toBeTruthy();
      expect(screen.getByText('1234 5678')).toBeTruthy();
      act(() => { vi.advanceTimersByTime(HIDE_AFTER_MS); });
      expect(onHide).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
