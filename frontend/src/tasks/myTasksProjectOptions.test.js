import { describe, it, expect } from 'vitest';
import { projectOptions } from './myTasksProjectOptions';

// The project cell's choices are built once per projects list (12/16/2026):
// every row used to sort every project again on every render.
describe('My Tasks project options', () => {
  const projects = [
    { id: 'b', name: 'beta' }, { id: 'z', name: 'Zeta', archived: true }, { id: 'a', name: 'Alpha' },
  ];

  it('lists live projects by name under No project', () => {
    expect(projectOptions(projects)).toEqual([
      { id: '', label: 'No project' }, { id: 'a', label: 'Alpha' }, { id: 'b', label: 'beta' },
    ]);
  });

  it('hands every row the same list for the same projects', () => {
    expect(projectOptions(projects)).toBe(projectOptions(projects));
  });

  it('builds a new list when the projects change', () => {
    const next = [...projects, { id: 'c', name: 'Gamma' }];
    expect(projectOptions(next)).not.toBe(projectOptions(projects));
    expect(projectOptions(next).map((o) => o.id)).toEqual(['', 'a', 'b', 'c']);
  });

  it('answers with only No project when there are none', () => {
    expect(projectOptions(null)).toEqual([{ id: '', label: 'No project' }]);
    expect(projectOptions([])).toEqual([{ id: '', label: 'No project' }]);
  });
});
