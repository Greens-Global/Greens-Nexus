import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

// Act As never shows more than the actor's own access (Neil, 12/09/2026): a
// module the person being acted as can open and the actor cannot says so
// plainly - never a blank screen or a generic "no access" - with Exit Act As.

const roleState = { value: null };
vi.mock('../contexts/RoleContext', () => ({
  useRole: () => roleState.value,
  MODULES: [{ id: 'accounting', label: 'Accounting' }],
}));

const { default: ActAsLockedPanel, isActAsRefusal } = await import('./ActAsLocked');
const { default: AsyncSection } = await import('./AsyncState');

const ACTING = { sessionId: 's1', targetEmail: 'priya.shah@greensglobal.com', targetName: 'Priya Shah' };

afterEach(() => { cleanup(); roleState.value = null; });

describe('ActAsLockedPanel', () => {
  it('says the actor lacks the access, not the person, and offers Exit Act As', () => {
    const stopActAs = vi.fn();
    const onNavigate = vi.fn();
    roleState.value = { actingAs: ACTING, stopActAs };
    render(<ActAsLockedPanel moduleId="accounting" onNavigate={onNavigate} />);
    expect(screen.getByText('Accounting Is Not Open to You')).toBeTruthy();
    expect(screen.getByText('You are acting as Priya. Priya can open Accounting, but you do not have Accounting '
      + 'access yourself - Act As never shows more than your own access.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Exit Act As' }));
    expect(stopActAs).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Go to Dashboard' }));
    expect(onNavigate).toHaveBeenCalledWith('dashboard');
  });

  it('shows an API refusal marked act-as-own-access in place of the error banner', () => {
    roleState.value = { actingAs: ACTING, stopActAs: vi.fn() };
    const err = Object.assign(new Error('x'), {
      status: 403, detail: { reason: 'act-as-own-access', message: 'You are acting as Priya. Priya can open Accounting, but...' },
    });
    expect(isActAsRefusal(err)).toBe(true);
    expect(isActAsRefusal(Object.assign(new Error('x'), { status: 403, detail: 'No' }))).toBe(false);
    render(<AsyncSection error={err}>content</AsyncSection>);
    expect(screen.getByTestId('act-as-locked')).toBeTruthy();
    expect(screen.getByText(/Priya can open Accounting/)).toBeTruthy();
  });

  it('keeps the ordinary error banner for any other failure', () => {
    render(<AsyncSection error={new Error('boom')}>content</AsyncSection>);
    expect(screen.queryByTestId('act-as-locked')).toBeNull();
    expect(screen.getByText(/couldn't be loaded/)).toBeTruthy();
  });
});
