import { describe, it, expect, afterEach } from 'vitest';
import { useState } from 'react';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import OtherPhones from './OtherPhones';

afterEach(cleanup);

// Neil, 12/24/2026: as many numbers as a person has; a home or personal one
// starts as HR Only.
describe('Other Numbers', () => {
  it('adds, names and removes a number, and keeps a home number to HR', () => {
    let now;
    const Box = () => { const [v, set] = useState([]); now = v; return <OtherPhones value={v} onChange={set} />; };
    render(<Box />);
    fireEvent.click(screen.getByRole('button', { name: /Add Number/ }));
    fireEvent.change(screen.getByPlaceholderText('(555) 123-4567'), { target: { value: '5550100142' } });
    expect(now).toEqual([{ kind: 'Work Mobile', number: '+1 (555) 010-0142', hrOnly: false }]);
    fireEvent.change(screen.getByLabelText('Kind of Number'), { target: { value: 'Home' } });
    expect(now[0].hrOnly).toBe(true);
    fireEvent.change(screen.getByLabelText('Who Sees It'), { target: { value: 'all' } });
    expect(now[0].hrOnly).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Home' }));
    expect(now).toEqual([]);
  });
});
