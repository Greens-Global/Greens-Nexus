import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import LocationsPicker, { locationsText } from './LocationsPicker';

// Neil, 12/28/2026: "make that a multi-select dropdown so we don't have to
// keep selecting" - it stays open, and one close is one save.
const SITES = [{ id: 'a', name: 'North Yard', address: '1 Oak St' }, { id: 'b', name: 'South Yard', address: '2 Elm St' }, { id: 'c', name: 'Office', address: '3 Oak St' }, { id: 'd', name: 'Depot' }];
const box = () => screen.getByRole('button', { name: /^Locations:/ });
const row = (name) => screen.getByRole('option', { name: new RegExp(name) });

describe('LocationsPicker', () => {
  it('stays open while several are ticked and saves once, when it closes', () => {
    const onCommit = vi.fn();
    render(<LocationsPicker options={SITES} value={['a']} onCommit={onCommit} />);
    fireEvent.click(box());
    fireEvent.click(row('South Yard')); fireEvent.click(row('Office')); fireEvent.click(row('North Yard'));
    expect(onCommit).not.toHaveBeenCalled();
    expect(screen.getByText('2 of 4 picked')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onCommit.mock.calls).toEqual([[['b', 'c']]]);
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('a click outside, Escape and leaving the page keep the work too; no change saves nothing', () => {
    const onCommit = vi.fn();
    const { unmount } = render(<LocationsPicker options={SITES} value={[]} onCommit={onCommit} />);
    fireEvent.click(box()); fireEvent.click(row('Depot')); fireEvent.mouseDown(document.body);
    expect(onCommit).toHaveBeenLastCalledWith(['d']);
    fireEvent.click(box()); fireEvent.click(row('Office')); fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCommit).toHaveBeenLastCalledWith(['c']);
    fireEvent.click(box()); fireEvent.click(row('Office')); fireEvent.click(row('Office')); fireEvent.mouseDown(document.body);
    expect(onCommit).toHaveBeenCalledTimes(2);
    fireEvent.click(box()); fireEvent.click(row('North Yard')); unmount();
    expect(onCommit).toHaveBeenLastCalledWith(['a']);
    expect(onCommit).toHaveBeenCalledTimes(3);
  });

  it('searches name and address, and Select All takes what the search shows', () => {
    const onChange = vi.fn();
    render(<LocationsPicker options={SITES} value={['d']} onChange={onChange} />);
    fireEvent.click(box());
    fireEvent.change(screen.getByLabelText('Search locations'), { target: { value: 'oak' } });
    expect(within(screen.getAllByRole('listbox').at(-1)).getAllByRole('option').length).toBe(2);
    fireEvent.click(screen.getByRole('button', { name: 'Select These 2' }));
    expect(onChange).toHaveBeenLastCalledWith(['d', 'a', 'c']);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(onChange).toHaveBeenLastCalledWith(['d']);
  });

  it('says two names, then how many more', () => {
    expect(locationsText(SITES, [], 'Any')).toBe('Any');
    expect(locationsText(SITES, ['a', 'c'])).toBe('North Yard, Office');
    expect(locationsText(SITES, ['a', 'b', 'c'])).toBe('North Yard, South Yard and 1 more');
    expect(locationsText(SITES, ['a', 'b', 'c', 'd'])).toBe('All 4 locations');
  });
});
