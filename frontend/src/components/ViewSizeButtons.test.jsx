// Full Width and Full Screen on any big table (Neil, 12/14/2026): icons only.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import ViewSizeButtons from './ViewSizeButtons';

vi.mock('../api', () => ({
  api: { getTaskTablePrefs: vi.fn(() => Promise.resolve({ prefs: {} })), saveTaskTablePrefs: vi.fn(() => Promise.resolve({})) },
  getActAsSessionId: vi.fn(() => null),
}));

const root = () => document.documentElement.classList;

describe('ViewSizeButtons', () => {
  beforeEach(() => {
    localStorage.clear();
    root().remove('nx-fullscreen', 'nx-acct-fullscreen');
    window.matchMedia = vi.fn().mockImplementation((q) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {} }));
    document.body.innerHTML = '<div class="viewport"></div>';
  });

  it('two icons with no words; Full Screen names the page and leaves on Exit or Esc', () => {
    render(<ViewSizeButtons module="tickets" trail="Tickets" />, { container: document.querySelector('.viewport') });
    const width = screen.getByRole('button', { name: 'Full Width' });
    const full = screen.getByRole('button', { name: 'Full Screen' });
    expect(width.textContent.trim()).toBe('');
    expect(full.textContent.trim()).toBe('');
    fireEvent.click(full);
    expect(root().contains('nx-acct-fullscreen')).toBe(true);
    expect(screen.getByRole('region', { name: 'Full Screen' }).textContent).toContain('Tickets');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(root().contains('nx-acct-fullscreen')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Full Screen' }));
    fireEvent.click(within(screen.getByRole('region', { name: 'Full Screen' })).getByRole('button', { name: /Exit Full Screen/ }));
    expect(root().contains('nx-acct-fullscreen')).toBe(false);
  });

  it('draws nothing on a phone', () => {
    window.matchMedia = vi.fn().mockImplementation((q) => ({ matches: true, media: q, addEventListener: () => {}, removeEventListener: () => {} }));
    const { container } = render(<ViewSizeButtons module="tickets" trail="Tickets" />);
    expect(container.textContent).toBe('');
    expect(container.querySelector('button')).toBeNull();
  });
});
