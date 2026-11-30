// Render-smoke for the shared loading pieces (Sep 29): every screen's loader
// now comes from here, so a crash in Spinner or LoadingState would take the
// whole app's waiting states with it. Pins the sizes, the 150 ms silent wait,
// the 8 s long-wait note and the modal scrim.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { Spinner, LoadingState, ModalLoading, SkeletonBlocks, LOADER_SIZES } from './AsyncState';

describe('Spinner', () => {
  it('renders the ring at a named size', () => {
    render(<Spinner size="view" label="Loading Tasks" />);
    const ring = screen.getByRole('img', { name: 'Loading Tasks' });
    expect(ring.className).toContain('nxl');
    expect(ring.style.getPropertyValue('--s')).toBe(`${LOADER_SIZES.view}px`);
    expect(ring.querySelectorAll('circle')).toHaveLength(2);
  });

  it('accepts a pixel size for an icon slot and marks small rings', () => {
    render(<Spinner size={14} />);
    const ring = screen.getByRole('img', { name: 'Loading' });
    expect(ring.style.getPropertyValue('--s')).toBe('14px');
    expect(ring.className).toContain('nxl-sm');
  });
});

describe('LoadingState', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('shows nothing for the first 150 ms, then the skeleton, then the long-wait note', () => {
    const onRetry = vi.fn();
    const { container } = render(<LoadingState label="Loading Checkouts" onRetry={onRetry} />);
    expect(container.querySelector('.nx-skel')).toBeNull();
    act(() => vi.advanceTimersByTime(160));
    // The label is what a screen reader hears; the screen shows rows, not a ring.
    expect(screen.getByRole('status', { name: 'Loading Checkouts' })).toBeTruthy();
    expect(container.querySelectorAll('.nx-skel').length).toBeGreaterThan(3);
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.queryByText(/taking longer than usual/)).toBeNull();
    act(() => vi.advanceTimersByTime(8000));
    expect(screen.getByText(/taking longer than usual/)).toBeTruthy();
    screen.getByRole('button', { name: 'Try Again' }).click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('draws a label that says what is being done, never one that only says Loading', () => {
    const { rerender } = render(<LoadingState label="Loading Checkouts" />);
    act(() => vi.advanceTimersByTime(160));
    expect(screen.queryByText('Loading Checkouts')).toBeNull();
    rerender(<LoadingState label="Scanned 3 folders - Egnyte is busy, waiting 6 seconds" />);
    expect(screen.getByText(/waiting 6 seconds/)).toBeTruthy();
    rerender(<LoadingState compact label="Checking the rows" />);
    expect(screen.getByText('Checking the rows')).toBeTruthy();
  });

  it('leads with a title only where there is room for one', () => {
    const { container, rerender } = render(<LoadingState minHeight={120} />);
    act(() => vi.advanceTimersByTime(160));
    expect(container.querySelector('[data-skel-title]')).toBeNull();
    rerender(<LoadingState minHeight="60vh" />);
    expect(container.querySelector('[data-skel-title]')).toBeTruthy();
  });

  it('compact form is two lines, named for a screen reader', () => {
    const { container } = render(<LoadingState compact label="Loading folders…" />);
    act(() => vi.advanceTimersByTime(160));
    expect(screen.getByRole('status', { name: 'Loading folders…' })).toBeTruthy();
    expect(container.querySelectorAll('.nx-skel')).toHaveLength(2);
  });
});

describe('ModalLoading and SkeletonBlocks', () => {
  it('dims the screen at once and adds a white ring after the wait', () => {
    vi.useFakeTimers();
    render(<ModalLoading />);
    const scrim = screen.getByRole('status');
    expect(scrim.style.position).toBe('fixed');
    expect(screen.queryByRole('img')).toBeNull();
    act(() => vi.advanceTimersByTime(160));
    expect(screen.getByRole('img').style.color).toMatch(/fff|white|255, 255, 255/i);
    vi.useRealTimers();
  });

  it('a short block is one bar, a row gets a square and its lines, rows are ruled apart', () => {
    const bars = render(<SkeletonBlocks count={4} height={18} />).container;
    expect(bars.querySelectorAll('.nx-skel')).toHaveLength(4);
    const rows = render(<SkeletonBlocks count={3} height={56} />).container;
    expect(rows.querySelectorAll('.nx-skel')).toHaveLength(3 * 4);   // a square and three lines each
    expect(rows.querySelectorAll('[data-skel-rule]')).toHaveLength(2);
  });

  it('keeps the height the caller asked for, so the page does not jump', () => {
    const total = (el) => [...el.querySelectorAll('[data-skel-row]')].reduce((sum, r) => sum + parseFloat(r.style.height), 0)
      + el.querySelectorAll('[data-skel-rule]').length * 14;
    expect(total(render(<SkeletonBlocks count={3} height={56} />).container)).toBe(3 * 56 + 2 * 14);
    // A tall block reads as a short list, never one giant row.
    const tall = render(<SkeletonBlocks count={1} height={220} />).container;
    expect(tall.querySelectorAll('[data-skel-row]').length).toBeGreaterThan(1);
    expect(total(tall)).toBe(220);
  });
});
