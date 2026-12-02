import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

// The Act As bar (Neil, 12/02/2026): across the very top of the window while
// acting as someone - the name, the end time, ONE Exit Act As, no close
// button - its height in --nx-actas-h, and the tab title prefixed.

const roleState = { value: null };
vi.mock('../contexts/RoleContext', () => ({ useRole: () => roleState.value }));

const { default: ActAsBar, titleFor } = await import('./ActAsBar');

const ACTING = {
  sessionId: 's1', targetEmail: 'priya.shah@greensglobal.com',
  targetName: 'Priya Shah', expiresAt: '2026-12-03T02:17:00Z',
};

function role(actingAs) {
  return { actingAs, stopActAs: vi.fn(() => Promise.resolve()) };
}

afterEach(() => {
  cleanup();
  document.title = 'Nexus';
  document.documentElement.style.removeProperty('--nx-actas-h');
});

describe('the Act As bar', () => {
  it('renders nothing when not acting as anyone', () => {
    roleState.value = role(null);
    document.title = 'Nexus';
    render(<ActAsBar />);
    expect(screen.queryByRole('region', { name: 'Acting As' })).toBeNull();
    expect(document.title).toBe('Nexus');
  });

  it('names the person and offers one way out, with no close button', () => {
    roleState.value = role(ACTING);
    render(<ActAsBar />);
    const bar = screen.getByRole('region', { name: 'Acting As' });
    expect(bar.textContent).toContain('Priya Shah');
    expect(bar.textContent).toContain('priya.shah@greensglobal.com');
    expect(bar.textContent).toContain("recorded as Priya's");
    expect(bar.textContent).toMatch(/Ends \d{1,2}:\d{2} (AM|PM)/);
    expect(bar.textContent).not.toContain('—');
    const buttons = bar.querySelectorAll('button');
    expect(buttons).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Exit Act As' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /dismiss|close/i })).toBeNull();
  });

  it('Exit Act As ends the session', async () => {
    roleState.value = role(ACTING);
    render(<ActAsBar />);
    fireEvent.click(screen.getByRole('button', { name: 'Exit Act As' }));
    await waitFor(() => expect(roleState.value.stopActAs).toHaveBeenCalledTimes(1));
  });

  it('gives its height to the page and takes it back when it goes', () => {
    roleState.value = role(ACTING);
    const { unmount } = render(<ActAsBar />);
    expect(document.documentElement.style.getPropertyValue('--nx-actas-h')).toMatch(/px$/);
    unmount();
    expect(document.documentElement.style.getPropertyValue('--nx-actas-h')).toBe('');
  });

  it('prefixes the tab title while it shows and restores it after', () => {
    document.title = 'Nexus';
    roleState.value = role(ACTING);
    const { unmount } = render(<ActAsBar />);
    expect(document.title).toBe('Acting As Priya Shah - Nexus');
    unmount();
    expect(document.title).toBe('Nexus');
  });

  it('never doubles the prefix', () => {
    expect(titleFor('Priya Shah', 'Acting As Priya Shah - Nexus')).toBe('Acting As Priya Shah - Nexus');
    expect(titleFor('Priya Shah', 'Nexus')).toBe('Acting As Priya Shah - Nexus');
  });
});
