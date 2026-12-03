import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

// The Act As bar (Neil, 12/02/2026): across the very top of the window while
// acting as someone - the name, the end time, Switch Person and Exit Act As,
// no close button - its height in --nx-actas-h, and the tab title prefixed.

const roleState = { value: null };
vi.mock('../contexts/RoleContext', () => ({ useRole: () => roleState.value, ROLES: { employee: { label: 'Employee' } } }));

// Switch Person asks for the list as the REAL person (AsSelf), never the
// plain call that answers as the person being acted as.
const plainList = vi.fn(() => Promise.resolve([]));
const selfList = vi.fn(() => Promise.resolve([
  { email: 'priya.shah@greensglobal.com', name: 'Priya Shah', role: 'employee' },
  { email: 'bo.diaz@greensglobal.com', name: 'Bo Diaz', role: 'employee' },
]));
vi.mock('../api', () => ({ api: {
  getActAsEligibleTargets: (...a) => plainList(...a),
  getActAsEligibleTargetsAsSelf: (...a) => selfList(...a),
  qaEnabled: () => Promise.resolve({ enabled: false }),
} }));
vi.mock('../lib/peoplePhotos', () => ({ usePhotoMap: () => ({}) }));

const { default: ActAsBar } = await import('./ActAsBar');
const { titleFor } = await import('../lib/actAsTitle');

const ACTING = {
  sessionId: 's1', targetEmail: 'priya.shah@greensglobal.com',
  targetName: 'Priya Shah', expiresAt: '2026-12-03T02:17:00Z',
};

function role(actingAs) {
  return {
    actingAs, stopActAs: vi.fn(() => Promise.resolve()),
    startActAs: vi.fn(() => Promise.resolve()), switchActAs: vi.fn(() => Promise.resolve()),
  };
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

  it('names the person and offers Switch Person and Exit, with no close button', () => {
    roleState.value = role(ACTING);
    render(<ActAsBar />);
    const bar = screen.getByRole('region', { name: 'Acting As' });
    expect(bar.textContent).toContain('Priya Shah');
    expect(bar.textContent).toContain('priya.shah@greensglobal.com');
    expect(bar.textContent).toContain("recorded as Priya's");
    expect(bar.textContent).toMatch(/Ends \d{1,2}:\d{2} (AM|PM)/);
    expect(bar.textContent).not.toContain('—');
    const buttons = [...bar.querySelectorAll(':scope > .nx-actas-row > button')].map((b) => b.getAttribute('aria-label'));
    expect(buttons).toEqual(['Switch Person', 'Exit Act As']);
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

  it('Switch Person lists people as the real person, without the one acted as, and switches on a pick', async () => {
    roleState.value = role(ACTING);
    render(<ActAsBar />);
    fireEvent.click(screen.getByRole('button', { name: 'Switch Person' }));
    const panel = screen.getByRole('dialog', { name: 'Switch Person' });
    expect(selfList).toHaveBeenCalled();
    expect(plainList).not.toHaveBeenCalled();
    fireEvent.change(panel.querySelector('input'), { target: { value: 'a' } });
    const bo = await screen.findByText('Bo Diaz');
    expect(screen.queryByText('Priya Shah', { selector: '.hud-person-text b' })).toBeNull();
    fireEvent.click(bo.closest('button'));
    await waitFor(() => expect(roleState.value.switchActAs).toHaveBeenCalledWith('bo.diaz@greensglobal.com'));
    expect(roleState.value.startActAs).not.toHaveBeenCalled();
  });

  it('Escape closes the Switch Person panel', () => {
    roleState.value = role(ACTING);
    render(<ActAsBar />);
    fireEvent.click(screen.getByRole('button', { name: 'Switch Person' }));
    expect(screen.getByRole('dialog', { name: 'Switch Person' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Switch Person' })).toBeNull();
  });
});
