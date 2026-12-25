import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import DepartmentTeamSheet, { DepartmentTeamLine, listWords, pickOf } from './DepartmentTeam';

// Settings > Companies > Departments: the department's team in Microsoft Teams
// (Neil, 12/24/2026, backend/department_teams.py).

const TEAM = { id: 't1', name: 'Operations', channels: [{ id: 'c9', name: 'Operations - Managers', titles: ['Area Manager', 'Technical Manager'] }] };
const DEPT = { id: 'd1', name: 'Operations', team: TEAM };
const VIEW = {
  mayChange: true, reason: '', paused: '', titles: ['Area Manager', 'Site Manager', 'Technical Manager'],
  teams: [{ id: 't0', name: 'Accounting', channels: [] },
    { id: 't1', name: 'Operations', channels: [{ id: 'a', name: 'GS Temecula', type: 'standard' }, { id: 'c9', name: 'Operations - Managers', type: 'private' }] }],
  people: [{ id: '1', name: 'Alex Romero', title: 'Area Manager I', state: 'in', words: 'In the team and Operations - Managers' },
    { id: '2', name: 'Nina Foster', title: 'Site Manager I', state: 'waiting', words: 'Waiting - Microsoft has no account for nina@example.com yet' }],
};
const get = vi.fn();
vi.mock('../../api', () => {
  const api = new Proxy({}, { get: (_, k) => (k === 'getDepartmentTeam' ? get : () => Promise.resolve([])) });
  return { api, default: api };
});
afterEach(() => { cleanup(); get.mockReset(); });

const sheet = (props = {}) => render(<DepartmentTeamSheet entity={{ id: 'co' }} dept={DEPT} onClose={() => {}} onSave={vi.fn()} {...props} />);

describe('a department in Microsoft Teams', () => {
  it('says it in one line, and offers a change to an Administrator only', () => {
    const { container, rerender } = render(<DepartmentTeamLine dept={DEPT} mayChange onOpen={() => {}} />);
    expect(container.textContent).toContain('New people join Operations in Microsoft Teams. Area Manager and Technical Manager also join Operations - Managers.');
    expect(screen.getByRole('button').textContent).toBe('Change');
    rerender(<DepartmentTeamLine dept={DEPT} onOpen={() => {}} />);
    expect(screen.getByRole('button').textContent).toBe('See Who Is In');
    rerender(<DepartmentTeamLine dept={{ id: 'd2', name: 'Medical', team: null }} onOpen={() => {}} />);
    expect(container.textContent).toBe('');
  });

  it('shows who is in and who is waiting, and saves another team without the old channels', async () => {
    get.mockResolvedValue(VIEW);
    const onSave = vi.fn(() => Promise.resolve());
    sheet({ onSave });
    expect(await screen.findByText('1 of 2 are in Operations.')).toBeTruthy();
    expect(screen.getByText(/no account for nina@example.com/)).toBeTruthy();
    expect(screen.getByText('Everyone in Operations joins it, and gets GS Temecula.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Save' }).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Microsoft team'), { target: { value: 't0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ id: 't0', channels: [] }));
  });

  it('keeps a team the reader is not in, and says why nobody is being added', async () => {
    get.mockResolvedValue({ ...VIEW, teams: [], paused: 'Microsoft has not given Nexus permission.' });
    sheet();
    expect(await screen.findByText(/Nobody is being added right now/)).toBeTruthy();
    expect(screen.getByLabelText('Microsoft team').value).toBe('t1');
    expect(document.querySelector('[data-private-channel="c9"]')).toBeTruthy();
  });

  it('is read only below Administrator', async () => {
    get.mockResolvedValue({ ...VIEW, mayChange: false, teams: [], titles: [] });
    sheet();
    expect(await screen.findByText('Alex Romero')).toBeTruthy();
    expect(screen.queryByLabelText('Microsoft team')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('says a failed load', async () => {
    get.mockRejectedValue(new Error('No answer'));
    sheet();
    expect(await screen.findByText(/No answer/)).toBeTruthy();
  });

  it('reads titles in any order as the same pick', () => {
    expect(listWords(['A', 'B', 'C'])).toBe('A, B and C');
    expect(pickOf({ id: 'x', channels: [{ id: 'c', titles: ['B', 'A'] }, { id: 'e', titles: [] }] })).toEqual({ id: 'x', channels: [{ id: 'c', titles: ['A', 'B'] }] });
  });
});
