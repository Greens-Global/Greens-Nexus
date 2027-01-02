// Passwords - Change Password (Neil, 12/11/2026): copy a new strong password,
// change it on the site, save it here. Nothing is sent until Save.
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ChangePassword from './ChangePassword';
import { DialogHost } from '../ui/dialog';

const cred = { id: 'c1', name: 'GoDaddy', url: 'https://dcc.godaddy.com/x', breached: true, strength: 'weak', canReveal: true, rotatedDays: 10, rotationMax: 90 };

describe('ChangePassword', () => {
  it('copies through the vault clipboard, opens the site and saves only on Save', async () => {
    const clip = vi.fn((_text, _key, then) => then?.());
    const onSave = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    render(<ChangePassword cred={cred} clip={clip} onSave={onSave} onClose={onClose} />);
    const masked = document.querySelector('[data-new-password]').textContent;
    expect(masked).toMatch(/^•+$/);                                                  // never on screen until Show
    fireEvent.click(screen.getByRole('button', { name: 'Show' }));
    const pw = document.querySelector('[data-new-password]').textContent;
    expect(pw.length).toBeGreaterThanOrEqual(16);
    fireEvent.click(screen.getByRole('button', { name: /^Copy$/ }));
    expect(clip).toHaveBeenCalledWith(pw, 'change:c1', expect.any(Function), { what: 'The new password' });                              // wiped after 30 seconds like every copy
    fireEvent.click(screen.getByRole('button', { name: /Open dcc\.godaddy\.com/ }));
    expect(open).toHaveBeenCalledWith(cred.url, '_blank', 'noopener,noreferrer');
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Yes, Save New Password' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(pw));
    open.mockRestore();
  });

  it('a refused save stays open with the reason and the same password', async () => {
    const onSave = vi.fn().mockRejectedValue(new Error("That is the password it has now."));
    render(<ChangePassword cred={cred} clip={vi.fn((_text, _key, then) => then?.())} onSave={onSave} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Yes, Save New Password' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/password it has now/);
  });

  it('closing after a copy asks first, so a password the site took is not lost', async () => {
    const onClose = vi.fn();
    render(<><DialogHost /><ChangePassword cred={cred} clip={vi.fn((_text, _key, then) => then?.())} onSave={vi.fn()} onClose={onClose} /></>);
    fireEvent.click(screen.getByRole('button', { name: 'Not Now' }));
    expect(onClose).toHaveBeenCalledTimes(1);                                        // nothing copied: it just closes
    fireEvent.click(screen.getByRole('button', { name: /^Copy$/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Not Now' }));
    expect(await screen.findByText(/have not saved it here/)).toBeTruthy();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
