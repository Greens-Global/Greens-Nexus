// Test helper. The desk lands on Mine (Neil, 12/05/2026), which reads as the
// whose-move list; the tests written about the TABLE - columns, sorting, bulk
// changes, the Next Clock cell - open the queue they were written against
// first, exactly as a person would.
import { render, screen, fireEvent } from '@testing-library/react';
import TicketsView from './TicketsView';

export function renderOn(queue = 'Needs Reply') {
  const view = render(<TicketsView />);
  fireEvent.click(screen.getAllByRole('button', { name: new RegExp(`^${queue}`) })[0]);
  return view;
}
