import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

// Manage > Reporting > Export CSV: a due date reads as a US date in the file
// (MM/DD/YYYY), like every other date in an export - never the stored
// 2026-12-16 form.
vi.mock('../api', () => ({ api: {} }));
vi.mock('../components/PersonHoverCard', () => ({ default: ({ children }) => children }));

const { ReportingTab } = await import('./ManageView');

const task = (id, extra = {}) => ({
  id, title: `Task ${id}`, status: 'not_started', priority: 'medium', projectId: '', parentTaskId: '',
  assigneeId: '', subtaskIds: [], completed: false, dueOn: '', ...extra,
});
const store = {
  tasks: [task('a', { dueOn: '2026-12-16', assigneeId: 'ana@x.com' }), task('b')],
  projects: [], nameOf: () => 'Ana Ruiz', projectName: () => '',
  statusOrder: ['not_started'], statusMeta: { not_started: { label: 'Not Started', color: '#64748b' } },
};

describe('Manage > Reporting > Export CSV', () => {
  it('writes the due date as MM/DD/YYYY and leaves a task with none blank', async () => {
    let blob = null;
    URL.createObjectURL = (b) => { blob = b; return 'blob:x'; };
    URL.revokeObjectURL = () => {};
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    render(<ReportingTab store={store} />);
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    expect(click).toHaveBeenCalled();
    // jsdom's Blob has no text() - read it the long way.
    const text = await new Promise((done) => { const r = new FileReader(); r.onload = () => done(r.result); r.readAsText(blob); });
    const lines = text.replace(/^\uFEFF/, '').split('\r\n');
    expect(lines).toEqual([
      'Title,Status,Priority,Assignee,Project,Due',
      'Task a,Not Started,Medium,Ana Ruiz,-,12/16/2026',
      'Task b,Not Started,Medium,Unassigned,-,',
    ]);
    click.mockRestore();
  });
});
