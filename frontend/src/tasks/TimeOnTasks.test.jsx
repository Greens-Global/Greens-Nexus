import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

// Time on Tasks (Neil, 12/07/2026): the week by billed-to, project and person,
// with the clock beside it.
vi.mock('../api', () => ({ api: { getTimeOnTasks: vi.fn(async () => ({
  totalMinutes: 90,
  byBilledTo: [{ billedTo: 'Greens Fairfield LLC', minutes: 90 }],
  byProject: [{ projectId: 'p1', name: 'Fairfield build', billedTo: 'Greens Fairfield LLC', minutes: 90, billableMinutes: 90 }],
  byPerson: [{ email: 'p@x.com', name: 'Priya Shah', taskMinutes: 90, clockMinutes: 480, noTaskMinutes: 390 }],
})) } }));

import { TimeOnTasks } from './TimeSheetView';

describe('Time on Tasks', () => {
  it('totals the week and says what was on no task', async () => {
    render(<TimeOnTasks from="2026-12-07" to="2026-12-13" />);
    expect(await screen.findByText('Greens Fairfield LLC')).toBeTruthy();
    expect(screen.getByText('Fairfield build')).toBeTruthy();
    expect(screen.getByText('8h on the clock, 6h 30m on no task')).toBeTruthy();
  });
});
