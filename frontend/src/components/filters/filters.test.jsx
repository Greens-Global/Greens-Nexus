import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import FilterSelect from './FilterSelect';
import FilterCount from './FilterCount';

// Neil, 12/10/2026: a filter must change the count shown and show itself in an
// obvious color that can be clicked off.

describe('FilterSelect', () => {
  const mount = (value, onChange = vi.fn()) => render(
    <FilterSelect value={value} onChange={onChange} allValue="All" label="Status">
      <option value="All">All Statuses</option>
      <option value="active">Active</option>
    </FilterSelect>);

  it('is plain with no X while it shows everything', () => {
    mount('All');
    expect(screen.getByLabelText('Status').className).not.toMatch(/is-on/);
    expect(screen.queryByRole('button', { name: 'Clear Status' })).toBeNull();
  });

  it('turns on and its X puts it back to All', () => {
    const onChange = vi.fn();
    mount('active', onChange);
    expect(screen.getByLabelText('Status').className).toMatch(/is-on/);
    fireEvent.click(screen.getByRole('button', { name: 'Clear Status' }));
    expect(onChange).toHaveBeenCalledWith('All');
  });

  it('hands back the value, not the event', () => {
    const onChange = vi.fn();
    mount('All', onChange);
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'active' } });
    expect(onChange).toHaveBeenCalledWith('active');
  });
});

describe('FilterCount', () => {
  it('says the plain count when nothing is filtered', () => {
    const { container } = render(<FilterCount shown={18} total={18} one="person" many="people" filtered={false} onClear={() => {}} />);
    expect(container.textContent).toBe('18 people');
    expect(screen.queryByRole('button', { name: 'Clear Filters' })).toBeNull();
  });

  it('says "5 of 18" and clears every filter at once', () => {
    const onClear = vi.fn();
    const { container } = render(<FilterCount shown={5} total={18} one="person" many="people" filtered onClear={onClear} />);
    expect(container.textContent).toMatch(/^5 of 18 people/);
    fireEvent.click(screen.getByRole('button', { name: 'Clear Filters' }));
    expect(onClear).toHaveBeenCalled();
  });

  it('uses the singular for one', () => {
    const { container } = render(<FilterCount shown={1} total={1} one="person" many="people" filtered={false} />);
    expect(container.textContent).toBe('1 person');
  });
});
