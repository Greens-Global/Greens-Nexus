import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import ReconnectBar from './ReconnectBar';

vi.mock('../status/OutsideStatus', () => ({ default: () => null }));

// The red line is fixed over the page, which moved down a set 34px. On a phone
// its words take two lines (53px), so it covered the menu, the bolt and the bell.
afterEach(cleanup);
const height = () => document.documentElement.style.getPropertyValue('--nx-down-h');

describe('ReconnectBar', () => {
  it('hands its measured height to the page, and takes it back', () => {
    const real = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 53 });
    try {
      const { rerender } = render(<ReconnectBar active />);
      expect(screen.getByRole('status').textContent).toMatch(/Service is reconnecting/);
      expect(height()).toBe('53px');
      rerender(<ReconnectBar active={false} />);
      expect(height()).toBe('');
    } finally { Object.defineProperty(HTMLElement.prototype, 'offsetHeight', real); }
  });

  it('is in the one height everything under the top bars follows', () => {
    const css = readFileSync('src/style.css', 'utf8');
    expect(css).toMatch(/--nx-announce-h: calc\(var\(--nx-down-h, 0px\)/);
  });
});
