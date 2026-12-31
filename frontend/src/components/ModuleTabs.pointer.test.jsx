import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { TabGroupButton } from './ModuleTabs';

// The header menus under a mouse (Neil, 12/31/2026: "it's hard to click on things").
beforeEach(() => vi.useFakeTimers());
afterEach(() => { cleanup(); vi.useRealTimers(); });
const wait = (ms) => act(() => { vi.advanceTimersByTime(ms); });
const group = (key, label, ...leaves) => ({ key, label, items: leaves.map((l) => ({ key: l, label: l })) });
const RATES = { key: 'rm', label: 'Revenue', items: [group('a', 'Rate Management', 'CMA', 'Trends'), group('b', 'ECRI Management', 'Strategies')] };
const REPORTS = group('rep', 'Reports', 'Scheduled');
const row = (name) => screen.queryByRole('menuitem', { name });
const setup = () => {
  render(<><TabGroupButton tab={RATES} active="x" className="hdr-tab" /><TabGroupButton tab={REPORTS} active="x" className="hdr-tab" /></>);
  fireEvent.click(screen.getByRole('button', { name: 'Revenue' }));
};

describe('header menus with a mouse', () => {
  it('clicking a row whose side menu is open keeps it open', () => {
    setup();
    fireEvent.mouseEnter(row('Rate Management'));
    fireEvent.click(row('Rate Management'));
    wait(500);
    expect(row('Trends')).toBeTruthy();
  });
  it('crossing the next row on the way to the side menu does not swap it; resting there does', () => {
    setup();
    fireEvent.mouseEnter(row('Rate Management'));
    fireEvent.mouseEnter(row('ECRI Management'));
    wait(100);
    fireEvent.mouseEnter(row('Trends').closest('[role="menu"]'));
    wait(600);
    expect(row('Trends')).toBeTruthy();
    fireEvent.mouseEnter(row('ECRI Management'));
    wait(300);
    expect(row('Strategies')).toBeTruthy();
  });
  it('with a menu open, pointing at the next tab opens its menu, and a click there keeps it', () => {
    setup();
    const reports = screen.getByRole('button', { name: 'Reports' });
    fireEvent.pointerEnter(reports);
    expect(row('Scheduled')).toBeTruthy();
    fireEvent.click(reports);
    wait(500);
    expect(row('Scheduled')).toBeTruthy();
    expect(row('Rate Management')).toBeNull();
  });
  it('a tab with columns shows every page at once, one click from its own', () => {
    const pick = vi.fn();
    render(<TabGroupButton tab={{ ...RATES, columns: true }} active="x" className="hdr-tab" onSelect={pick} />);
    fireEvent.click(screen.getByRole('button', { name: 'Revenue' }));
    expect(['CMA', 'Trends', 'Strategies'].every(row)).toBe(true);
    fireEvent.click(row('Strategies'));
    expect(pick).toHaveBeenCalledWith('Strategies');
  });
  it('pointing at a tab opens nothing while every menu is closed', () => {
    render(<TabGroupButton tab={REPORTS} active="x" className="hdr-tab" />);
    fireEvent.pointerEnter(screen.getByRole('button', { name: 'Reports' }));
    expect(row('Scheduled')).toBeNull();
  });
});
