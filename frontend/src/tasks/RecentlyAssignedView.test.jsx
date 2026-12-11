import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('../api', () => ({ api: { getRecentHandoffs: vi.fn() } }));
vi.mock('./waitingWords', () => ({ nudgeDraft: vi.fn(() => true) }));
import { api } from '../api';
import { nudgeDraft } from './waitingWords';
import RecentlyAssignedView from './RecentlyAssignedView';

const BEN = 'ben@greensglobal.com';
const nameOf = (e) => (e === BEN ? 'Ben Cho' : e);
const now = new Date();

describe('RecentlyAssignedView', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('lists what I handed out, by day, with where each stands and Nudge on the open ones', async () => {
    api.getRecentHandoffs.mockResolvedValue({ items: [
      { taskId: 'a', at: now.toISOString(), how: 'created', to: [BEN], heardAt: '', heardBy: '' },
      { taskId: 'b', at: now.toISOString(), how: 'assigned', to: [BEN], heardAt: '', heardBy: '' },
      { taskId: 'not-in-store', at: now.toISOString(), how: 'created', to: [BEN], heardAt: '', heardBy: '' },
    ] });
    const onOpen = vi.fn();
    const tasks = [
      { id: 'a', title: 'Order gate keypads', status: 'not_started', assigneeIds: [BEN] },
      { id: 'b', title: 'Repaint office', status: 'not_started', completed: true, assigneeIds: [BEN] },
    ];
    render(<RecentlyAssignedView tasks={tasks} nameOf={nameOf} statusMeta={{}} onOpen={onOpen} />);
    expect(await screen.findByText('Order gate keypads')).toBeTruthy();
    expect(screen.getByText(/2 tasks you handed to someone since/)).toBeTruthy();
    expect(screen.getByText(/1 with no word yet/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: /Today/ })).toBeTruthy();
    expect(screen.getByText('No word yet')).toBeTruthy();
    expect(screen.getByText('Done')).toBeTruthy();
    const nudges = screen.getAllByRole('button', { name: /Nudge/ });
    expect(nudges).toHaveLength(1);
    fireEvent.click(nudges[0]);
    expect(nudgeDraft).toHaveBeenCalled();
    expect(onOpen).toHaveBeenCalledWith('a');
    expect(api.getRecentHandoffs.mock.calls[0][0]).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('says so when nothing was handed out', async () => {
    api.getRecentHandoffs.mockResolvedValue({ items: [] });
    render(<RecentlyAssignedView tasks={[]} nameOf={nameOf} statusMeta={{}} onOpen={() => {}} />);
    expect(await screen.findByText(/You haven't handed a task to anyone since/)).toBeTruthy();
  });

  it('names a failed load and offers Try Again - never an empty list', async () => {
    api.getRecentHandoffs.mockRejectedValueOnce(new Error('boom')).mockResolvedValue({ items: [] });
    render(<RecentlyAssignedView tasks={[]} nameOf={nameOf} statusMeta={{}} onOpen={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Try Again' }));
    expect(await screen.findByText(/You haven't handed a task/)).toBeTruthy();
    expect(api.getRecentHandoffs).toHaveBeenCalledTimes(2);
  });
});
