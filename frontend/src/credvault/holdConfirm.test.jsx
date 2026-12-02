import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';

// Hold to confirm in Credentials (Neil, Oct 30 2026): End Access and Delete
// Permanently in the drawer, and Delete on a Personal Vault row, are row
// holds of HOLD_RECORD_MS - no dialog in front of them any more.
const api = vi.hoisted(() => ({
  cvAccess: vi.fn(), cvRevokeGrant: vi.fn(), cvPersonal: vi.fn(), cvPersonalDelete: vi.fn(), cvTotp: vi.fn(), cvPersonalLockStatus: vi.fn(() => Promise.resolve({ hasPassword: true })),
}));
vi.mock('../api', () => ({ api }));
vi.mock('./vaultShared', async (importOriginal) => ({
  ...(await importOriginal()),
  // The unlock itself is its own flow; here it simply lets the vault open.
  PersonalLockGate: ({ onUnlocked }) => <button type="button" onClick={() => onUnlocked({ expiresInSec: 600 })}>Mock Unlock</button>,
}));

const { CredentialDetail } = await import('./CredentialDrawer');
const { default: PersonalVault } = await import('./PersonalVault');
const { DialogHost } = await import('../ui/dialog');
const { HOLD_RECORD_MS } = await import('../ui/HoldButton');

const cred = {
  id: 'c1', name: 'Stripe', dept: 'Accounting', type: 'Password', tier: 'Standard', username: 'pay@x.com', url: '', note: '',
  owner: 'olive@x.com', backupOwner: '', rotatedAt: '', rotatedDays: 0, rotationMax: 90, expiresAt: '', hasPrevious: false,
  sharedWith: 1, deletedAt: null, createdAt: 1, access: 'owner', canReveal: true, canEdit: true, grantUntil: null, audiences: [],
};
const detail = (over = {}) => (
  <CredentialDetail cred={{ ...cred, ...over }} logs={[]} myEmail="olive@x.com" nameOf={(e) => e} revealed={null}
    onReveal={vi.fn()} onHide={vi.fn()} onEdit={vi.fn()} onTrash={vi.fn()} onRestore={vi.fn()} onShare={vi.fn()}
    onRequest={vi.fn()} onClose={vi.fn()} {...over.props} />
);
const press = (el) => fireEvent.pointerDown(el, { button: 0, pointerId: 1 });

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
  api.cvAccess.mockResolvedValue({ grants: [{ id: 'g1', name: 'Ben Builder', expiresAt: Date.now() + 3600000 }], pending: [], heads: [] });
  api.cvPersonalLockStatus.mockResolvedValue({ hasPassword: true });
});
afterEach(() => { vi.useRealTimers(); });

describe('Credential drawer holds', () => {
  it('End Access ends the grant once the hold completes, and the row leaves', async () => {
    api.cvRevokeGrant.mockResolvedValue({ ok: true });
    const onChanged = vi.fn();
    render(detail({ props: { onChanged } }));
    const btn = await screen.findByRole('button', { name: 'End access for Ben Builder, press and hold' });
    vi.useFakeTimers();
    press(btn);
    await act(async () => { vi.advanceTimersByTime(HOLD_RECORD_MS); });
    expect(api.cvRevokeGrant).toHaveBeenCalledTimes(1);
    expect(api.cvRevokeGrant).toHaveBeenCalledWith('g1');
    expect(onChanged).toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(700); });
    expect(screen.queryByText(/Ben Builder/)).toBeNull();
  });

  it('a refused End Access rewinds with the reason and keeps the row', async () => {
    api.cvRevokeGrant.mockRejectedValue(new Error('Only the owner, backup owner or an admin can end this access'));
    render(detail());
    const btn = await screen.findByRole('button', { name: 'End access for Ben Builder, press and hold' });
    vi.useFakeTimers();
    press(btn);
    await act(async () => { vi.advanceTimersByTime(HOLD_RECORD_MS); });
    expect(screen.getByRole('alert').textContent).toMatch(/Only the owner/);
    expect(screen.getByText(/Ben Builder/)).toBeTruthy();
  });

  it('Delete Permanently in the Trash is a hold that calls the purge once', async () => {
    const onPurge = vi.fn().mockResolvedValue(undefined);
    render(detail({ deletedAt: '2026-10-29T00:00:00Z', props: { onPurge } }));
    const btn = await screen.findByRole('button', { name: 'Delete Permanently, press and hold' });
    vi.useFakeTimers();
    press(btn);
    await act(async () => { vi.advanceTimersByTime(HOLD_RECORD_MS - 200); });
    expect(onPurge).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(200); });
    expect(onPurge).toHaveBeenCalledTimes(1);
  });

  it('whoever moved it to the trash waits for the other owner to delete it for good (11/13/2026)', async () => {
    render(detail({ deletedAt: '2026-11-13T00:00:00Z', deletedBy: 'olive@x.com', backupOwner: 'bea@x.com' }));
    expect(await screen.findByText(/so bea@x.com or an admin confirms the permanent delete/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Delete Permanently, press and hold' })).toBeNull();
  });

  it('the other owner gets the hold', async () => {
    render(detail({ deletedAt: '2026-11-13T00:00:00Z', deletedBy: 'bea@x.com', backupOwner: 'bea@x.com' }));
    expect(await screen.findByRole('button', { name: 'Delete Permanently, press and hold' })).toBeTruthy();
  });

  it('a breached password says why, and Critical is a calm word, not red (states are words, never tags - 11/17/2026)', async () => {
    const { container } = render(detail({ breached: true, tier: 'Critical' }));
    expect(await screen.findByText(/This exact password is on public lists of leaked passwords/)).toBeTruthy();
    const words = container.querySelector('.cv-detail-words');
    expect(words.textContent).toMatch(/Owner - Critical - Accounting - Password - found in a breach/);
    expect(within(words).getByText(/found in a breach/).className).toContain('tone-bad');
    expect(words.querySelectorAll('.tone-bad')).toHaveLength(1);                     // the breach, not the tier
    expect(container.querySelector('.cv-chip')).toBeNull();
  });

  it('Copy Password works without a reveal, and a login with a code offers Copy Code (11/18/2026)', async () => {
    const onCopyPassword = vi.fn(), onCopyCode = vi.fn();
    render(detail({ hasTotp: true, props: { onCopyPassword, onCopyCode } }));
    fireEvent.click(await screen.findByRole('button', { name: 'Copy Password' }));
    expect(onCopyPassword).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Copy Code' }));
    expect(onCopyCode).toHaveBeenCalledTimes(1);
  });
});

describe('Personal Vault delete', () => {
  it('a click with no press (assistive tech) asks with the ordinary dialog, then deletes', async () => {
    api.cvPersonal.mockResolvedValue([{ id: 'p1', name: 'Home Wi-Fi', type: 'Password', username: '-', note: '' }]);
    api.cvPersonalDelete.mockResolvedValue({ ok: true });
    const flash = vi.fn();
    render(<><DialogHost /><PersonalVault myEmail="olive@x.com" flash={flash} /></>);
    fireEvent.click(await screen.findByRole('button', { name: /Unlock/ }));
    expect(api.cvPersonal).not.toHaveBeenCalled();             // locked: the list is not even asked for (12/01/2026)
    fireEvent.click(screen.getByRole('button', { name: 'Mock Unlock' }));
    const btn = await screen.findByRole('button', { name: 'Delete Home Wi-Fi, press and hold' });
    await act(async () => { fireEvent.click(btn); });
    const dlg = await screen.findByRole('dialog');
    expect(within(dlg).getByText(/There is no trash for personal logins/)).toBeTruthy();
    expect(api.cvPersonalDelete).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(within(dlg).getByRole('button', { name: 'Delete' })); });
    await act(async () => {});
    expect(api.cvPersonalDelete).toHaveBeenCalledTimes(1);
    expect(api.cvPersonalDelete).toHaveBeenCalledWith('p1');
    expect(flash).toHaveBeenCalledWith('Deleted.');
  });
});
