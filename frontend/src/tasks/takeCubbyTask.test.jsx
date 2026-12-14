import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('../api', () => ({ api: {} }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ can: () => true, myEmail: 'amy@x.com' }) }));
const { default: TaskTitle } = await import('./TaskTitle');
const { TakeCubbyTask } = await import('./TaskDetailDrawer');

// A Cubby team's task is everybody's until one person takes it (Neil, 12/14/2026).
describe('Take This Task', () => {
  const task = { id: 't', cubbyTaskId: 'task_1', completed: false, assigneeIds: ['amy@x.com', 'bo@x.com'] };

  it('makes the person the only assignee', () => {
    const patch = vi.fn();
    render(<TakeCubbyTask task={task} me="Amy@x.com" patch={patch} />);
    fireEvent.click(screen.getByRole('button', { name: 'Take This Task' }));
    expect(patch).toHaveBeenCalledWith({ assigneeIds: ['amy@x.com'] });
  });

  it.each([
    ['not from Cubby', { cubbyTaskId: '' }, 'amy@x.com'],
    ['already completed', { completed: true }, 'amy@x.com'],
    ['already one person', { assigneeIds: ['amy@x.com'] }, 'amy@x.com'],
    ['not on it', {}, 'cy@x.com'],
  ])('is not offered when the task is %s', (_, over, me) => {
    render(<TakeCubbyTask task={{ ...task, ...over }} me={me} patch={() => {}} />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('TaskTitle', () => {
  it('keeps a Cubby task\'s unit apart so it is never cut off', () => {
    const { container } = render(<TaskTitle task={{ cubbyTaskId: 'c', title: '10th - Call Past Due Tenants - B123' }} />);
    expect(container.textContent).toBe('10th - Call Past Due Tenants - B123');
    expect(container.querySelector('[title] > span:last-child').textContent).toBe(' - B123');
  });
  it('leaves any other title alone', () => {
    const { container } = render(<TaskTitle task={{ title: 'Paint - blue' }} />);
    expect(container.innerHTML).toBe('Paint - blue');
  });
});
