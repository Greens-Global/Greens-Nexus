// Full Width (Neil, 10/31/2026 as Full Screen; renamed and reworked 12/14/2026).
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import FullScreenButton, { useFullScreen, exitFullWidth } from './FullScreenButton';
import { api } from '../api';

vi.mock('../api', () => ({
  api: { getTaskTablePrefs: vi.fn(() => Promise.resolve({ prefs: { 'view-size': { tickets: true } } })), saveTaskTablePrefs: vi.fn(() => Promise.resolve({})) },
  getActAsSessionId: vi.fn(() => null),
}));

function Host({ module = 'workflows', defaultOn = false }) {
  const [on, toggle] = useFullScreen(module, { defaultOn });
  return <FullScreenButton on={on} onToggle={toggle} />;
}

function desktop() {
  window.matchMedia = vi.fn().mockImplementation((q) => ({
    matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {},
  }));
}
const root = () => document.documentElement.classList;

describe('Full Width', () => {
  beforeEach(() => {
    localStorage.clear();
    root().remove('nx-fullscreen', 'nx-rail-peek');
    desktop();
    vi.useRealTimers();
  });

  it('folds the navigation away, remembers it per module, and puts it back on leaving', () => {
    const { unmount } = render(<Host />);
    fireEvent.click(screen.getByRole('button', { name: /^Full Width/ }));
    expect(root().contains('nx-fullscreen')).toBe(true);
    expect(screen.getByRole('button', { name: /Exit Full Width/ })).toHaveAttribute('aria-pressed', 'true');
    expect(localStorage.getItem('nexus.fullScreen.workflows')).toBe('1');
    expect(localStorage.getItem('nexus.fullScreen.operations')).toBeNull();
    unmount();
    expect(root().contains('nx-fullscreen')).toBe(false);
    render(<Host />);
    expect(root().contains('nx-fullscreen')).toBe(true);
  });

  it('Exit Full Width brings the navigation back and forgets the choice', () => {
    localStorage.setItem('nexus.fullScreen.operations', '1');
    render(<Host module="operations" />);
    fireEvent.click(screen.getByRole('button', { name: /Exit Full Width/ }));
    expect(root().contains('nx-fullscreen')).toBe(false);
    expect(localStorage.getItem('nexus.fullScreen.operations')).toBeNull();
  });

  it('starts on where a module asks (Accounting) and remembers being turned off', () => {
    const { unmount } = render(<Host module="accounting" defaultOn />);
    expect(root().contains('nx-fullscreen')).toBe(true);
    expect(localStorage.getItem('nexus.fullScreen.accounting')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Exit Full Width/ }));
    expect(localStorage.getItem('nexus.fullScreen.accounting')).toBe('0');
    unmount();
    render(<Host module="accounting" defaultOn />);
    expect(root().contains('nx-fullscreen')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /^Full Width/ }));
    expect(localStorage.getItem('nexus.fullScreen.accounting')).toBeNull();     // back to the module's default
  });

  it("the header's menu button brings the navigation back and leaves Full Width", () => {
    render(<Host module="accounting" defaultOn />);
    act(() => exitFullWidth());
    expect(root().contains('nx-fullscreen')).toBe(false);
    expect(localStorage.getItem('nexus.fullScreen.accounting')).toBe('0');
  });

  it('slides the navigation in at the left edge and away when the mouse leaves it, or on Escape', () => {
    vi.useFakeTimers();
    render(<Host module="peek" defaultOn />);     // its own module: the account copy of earlier tests stays theirs
    fireEvent.mouseMove(document, { clientX: 3, clientY: 300 });
    expect(root().contains('nx-rail-peek')).toBe(false);          // a pass on the way does not open it
    act(() => { vi.advanceTimersByTime(200); });
    expect(root().contains('nx-rail-peek')).toBe(true);
    fireEvent.mouseMove(document, { clientX: 600, clientY: 300 });
    expect(root().contains('nx-rail-peek')).toBe(false);
    fireEvent.mouseMove(document, { clientX: 2, clientY: 300 });
    act(() => { vi.advanceTimersByTime(200); });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(root().contains('nx-rail-peek')).toBe(false);
    fireEvent.mouseMove(document, { clientX: 2, clientY: 300 });
    fireEvent.mouseMove(document, { clientX: 400, clientY: 300 });   // moved on before the wait
    act(() => { vi.advanceTimersByTime(200); });
    expect(root().contains('nx-rail-peek')).toBe(false);
  });

  it('shows nothing on a phone, which is full width already', () => {
    localStorage.setItem('nexus.fullScreen.workflows', '1');
    window.matchMedia = vi.fn().mockImplementation((q) => ({
      matches: true, media: q, addEventListener: () => {}, removeEventListener: () => {},
    }));
    render(<Host />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(root().contains('nx-fullscreen')).toBe(false);
  });
});

describe('Full Width follows the account (12/14/2026)', () => {
  beforeEach(() => { localStorage.clear(); root().remove('nx-fullscreen'); desktop(); });

  it("opens the way the person's account says, and saves a change there too", async () => {
    render(<Host module="tickets" />);
    expect(await screen.findByRole('button', { name: /Exit Full Width/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Exit Full Width/ }));
    expect(root().contains('nx-fullscreen')).toBe(false);
    expect(api.saveTaskTablePrefs).toHaveBeenCalledWith('view-size', { tickets: false });
  });
});
