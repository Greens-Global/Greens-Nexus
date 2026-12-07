// The quiet "away" line under an assignee (Neil, 12/05/2026): dates only,
// never a block, never about yourself.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

const { awayOn, people } = vi.hoisted(() => ({ awayOn: vi.fn(), people: vi.fn() }));
vi.mock('../api', () => ({ api: { getAwayOn: awayOn, getPeopleDirectory: people } }));

import AwayHint, { awayLine } from './AwayHint';

beforeEach(() => {
  awayOn.mockReset().mockResolvedValue({ away: { 'priya@x.com': { from: '2026-12-08', to: '2026-12-12' } } });
  people.mockReset().mockResolvedValue([{ email: 'priya@x.com', name: 'Priya Shah' }, { email: 'bo@x.com', name: 'Bo Lee' }]);
});

describe('awayLine', () => {
  it('says the dates in US format, and only the dates', () => {
    expect(awayLine('Priya', { from: '2026-12-08', to: '2026-12-12' }, { due: true })).toBe('Priya is away 12/08/2026 to 12/12/2026, over this due date.');
    expect(awayLine('Priya', { from: '2026-12-09', to: '2026-12-09' }, { due: true })).toBe('Priya is away on 12/09/2026, over this due date.');
    expect(awayLine('Priya', { from: '2026-12-04', to: '2026-12-12' }, { day: '2026-12-05' })).toBe('Priya is away through 12/12/2026.');
    expect(awayLine('Priya', { from: '2026-12-05', to: '2026-12-05' }, { day: '2026-12-05' })).toBe('Priya is away today.');
    expect(awayLine('Priya', null)).toBe('');
  });
});

describe('AwayHint', () => {
  it('asks about the due date and says who is away over it', async () => {
    render(<AwayHint emails={['Priya@x.com', 'bo@x.com', 'me@x.com']} due="2026-12-10" me="me@x.com" />);
    expect(await screen.findByText('Priya is away 12/08/2026 to 12/12/2026, over this due date.')).toBeTruthy();
    expect(awayOn).toHaveBeenCalledWith(['bo@x.com', 'priya@x.com'], '2026-12-10');   // never about yourself
    expect(screen.queryByText(/Bo/)).toBeNull();
  });

  it('draws nothing when nobody is away, for yourself alone, or when the answer does not come', async () => {
    awayOn.mockResolvedValue({ away: {} });
    const { container, rerender } = render(<AwayHint emails={['bo@x.com']} due="2026-12-10" me="me@x.com" />);
    await waitFor(() => expect(awayOn).toHaveBeenCalled());
    expect(container.textContent).toBe('');
    awayOn.mockClear();
    rerender(<AwayHint emails={['me@x.com']} due="2026-12-10" me="me@x.com" />);
    await new Promise((r) => setTimeout(r, 260));
    expect(awayOn).not.toHaveBeenCalled();
    awayOn.mockRejectedValue(new Error('down'));
    rerender(<AwayHint emails={['priya@x.com']} due="2026-12-10" me="me@x.com" />);
    await waitFor(() => expect(awayOn).toHaveBeenCalled());
    expect(container.textContent).toBe('');
  });

  it('with no due date it looks at today', async () => {
    render(<AwayHint emails="priya@x.com" nameOf={() => 'Priya Shah'} />);
    expect(await screen.findByText(/^Priya is away (through 12\/12\/2026|today)\.$/)).toBeTruthy();
    expect(people).not.toHaveBeenCalled();
  });
});
