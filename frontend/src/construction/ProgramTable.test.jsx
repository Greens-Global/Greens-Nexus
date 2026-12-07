// The Program table fits the Jobs card (Neil, 12/03/2026): no sideways
// scroll. The table is the card's width with fixed layout and weighted
// columns, never pixel widths that add up past the card.
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('../api', () => ({ api: {} }));
vi.mock('../tasks/tableCols', async () => {
  const { useState } = await import('react');
  return { useTableValue: (_t, _k, init) => useState(init) };
});

import ProgramTable from './ProgramTable';

const job = {
  id: 'j1', name: 'Valley Center East', jobType: 'work_order', percentComplete: 40,
  targetFinishOn: '2026-11-20', today: '2026-12-03', squareFeet: 48000, units: 420, targetMoves: [],
  health: { state: 'late', overdueRfis: 2, lastLogDate: '2026-12-01', daysSinceLog: 2 },
};

describe('ProgramTable', () => {
  it('fills the card with fixed layout and percentage columns', () => {
    const { container } = render(<ProgramTable projects={[job]} onOpen={() => {}} />);
    const table = container.querySelector('[data-program-table]');
    expect(table.style.tableLayout).toBe('fixed');
    expect(table.style.width).toBe('100%');
    const cols = [...container.querySelectorAll('col')];
    expect(cols).toHaveLength(6);
    cols.forEach((c) => expect(c.style.width).toMatch(/%$/));
    const sum = cols.reduce((a, c) => a + parseFloat(c.style.width), 0);
    expect(Math.round(sum)).toBe(100);
  });

  it('keeps type, RFIs and the last log inside the Job and Health cells', () => {
    render(<ProgramTable projects={[job]} onOpen={() => {}} />);
    expect(screen.getByText('Work Order')).toBeTruthy();
    expect(screen.getByText('2 overdue RFIs')).toBeTruthy();
    expect(screen.getByText('No log in 2 days')).toBeTruthy();
  });

  it('says No Property in the Health cell for a job not linked to one', () => {
    render(<ProgramTable projects={[{ ...job, health: { ...job.health, noProperty: true } }]} onOpen={() => {}} />);
    expect(screen.getByText('No Property')).toBeTruthy();
  });

  it('shows money in whole dollars with ten columns at most', () => {
    const flags = { j1: { budget: 2450000.5, actual: 1210000, forecast: 2610000 } };
    const { container } = render(<ProgramTable projects={[job]} flags={flags} onOpen={() => {}} />);
    expect(container.querySelectorAll('col')).toHaveLength(10);
    expect(screen.getByText('$2,450,001')).toBeTruthy();
    expect(screen.getByText('$6,214 / unit')).toBeTruthy();
  });
});
