// Accounting's Full Screen (Neil, 12/14/2026): a clear way out - one line with
// Exit Full Screen, and Esc once nothing is open on top.
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { FullScreenLine, useFullScreenEffects } from './fullScreen';

function Host({ on, exit }) {
  useFullScreenEffects(on, exit);
  return on ? <FullScreenLine trail="Accounting · Reports · Income Statement" onExit={exit} /> : null;
}

describe('Accounting Full Screen', () => {
  it('names the page, exits from its button and on Esc, and leaves nothing behind', () => {
    const exit = vi.fn();
    const { rerender } = render(<Host on exit={exit} />);
    expect(document.documentElement.classList.contains('nx-acct-fullscreen')).toBe(true);
    expect(screen.getByText('Accounting · Reports · Income Statement')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Exit Full Screen/ }));
    expect(exit).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(exit).toHaveBeenCalledTimes(2);
    rerender(<Host on={false} exit={exit} />);
    expect(document.documentElement.classList.contains('nx-acct-fullscreen')).toBe(false);
  });

  it('lets Esc close a menu first', () => {
    const exit = vi.fn();
    render(<><Host on exit={exit} /><div role="menu">open</div></>);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(exit).not.toHaveBeenCalled();
  });
});
