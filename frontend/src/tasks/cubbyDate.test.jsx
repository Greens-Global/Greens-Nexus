import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import DueNegotiation from './DueNegotiation';

vi.mock('../api', () => ({ api: {} }));
vi.mock('./TasksContext', () => ({ useTasks: () => ({ myEmail: 'amy@x.com', nameOf: (e) => e, applyServerTask: () => {} }) }));
afterEach(cleanup);

const task = { id: 't1', assigneeIds: ['amy@x.com'], assigneeId: 'amy@x.com', requesterId: 'neil@x.com', dueOn: '2026-12-20', dueAgreement: 'pending' };

it('asks to confirm a date somebody in Nexus set', () => {
  render(<DueNegotiation task={task} />);
  expect(screen.getByText('Confirm Date')).toBeTruthy();
});

it('never asks on a Cubby task: there is nobody in Cubby to answer', () => {
  render(<DueNegotiation task={{ ...task, cubbyTaskId: 'task_1' }} />);
  expect(screen.queryByText('Confirm Date')).toBeNull();
  expect(screen.queryByText(/to confirm this date/)).toBeNull();
});

it('lets a facility\'s store manager change who has a Cubby task, and nothing else there', async () => {
  const { taskRoleFor } = await import('./lib');
  const projects = [{ id: 'p', accessLevel: 'restricted', ownerId: 'o@x.com', memberIds: [], memberRoles: {}, cubbyManagerIds: ['sm@x.com'] }];
  const t = { id: 't', projectId: 'p', cubbyTaskId: 'c', assigneeIds: ['amy@x.com'] };
  expect(taskRoleFor(t, { projects, email: 'sm@x.com' })).toBe('editor');
  expect(taskRoleFor(t, { projects, email: 'bo@x.com' })).toBe(null);
  expect(taskRoleFor({ ...t, cubbyTaskId: '' }, { projects, email: 'sm@x.com' })).toBe(null);
});

it('gives whoever answers for a requester who left the buttons on a proposed date', () => {
  const asked = { ...task, assigneeIds: ['bo@x.com'], assigneeId: 'bo@x.com', dueAgreement: 'proposed' };
  const proposal = { dueOn: '2026-12-28', by: 'bo@x.com', approvers: ['amy@x.com'] };
  const { rerender } = render(<DueNegotiation task={{ ...asked, dueProposal: proposal }} />);
  expect(screen.getByText(/^Accept /)).toBeTruthy();
  // Not the one who answers: told who does, by name. An older proposal names nobody.
  rerender(<DueNegotiation task={{ ...asked, dueProposal: { ...proposal, approvers: ['cy@x.com'] } }} />);
  expect(screen.queryByText(/^Accept /)).toBeNull();
  expect(screen.getByText(/waiting for cy@x.com to answer/)).toBeTruthy();
  rerender(<DueNegotiation task={{ ...asked, dueProposal: { ...proposal, approvers: undefined } }} />);
  expect(screen.getByText(/waiting for neil@x.com to answer/)).toBeTruthy();
});
