// Test helper: tick a choice in the bar's Filters panel, as a person does.
import { fireEvent, screen, within } from '@testing-library/react';

export function openFilter(group) {
  fireEvent.click(screen.getByRole('button', { name: /^Filters/ }));
  const box = screen.getByRole('dialog', { name: 'Filters' });
  fireEvent.click(within(box).getByRole('button', { name: new RegExp(`^${group}`) }));
  return box;
}
export function tickFilter(group, choice) {
  const box = openFilter(group);
  fireEvent.click(within(box).getByRole('checkbox', { name: choice }));
  fireEvent.click(within(box).getByRole('button', { name: 'Done' }));
}
