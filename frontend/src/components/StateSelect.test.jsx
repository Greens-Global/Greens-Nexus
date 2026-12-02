import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import StateSelect from './StateSelect';

const names = (sel) => [...sel.options].map(o => o.textContent);
const show = (props) => render(<label>State<StateSelect onChange={() => {}} value="" {...props} /></label>);
const loaded = async () => { await waitFor(() => expect(screen.getByLabelText('State').disabled).toBe(false)); return screen.getByLabelText('State'); };

// The State box on a person (Pranshu, 12/02/2026): the picked country's states.
describe('StateSelect', () => {
  it('lists the states of the picked country and stores the two-letter code for the US', async () => {
    const onChange = vi.fn();
    show({ country: 'US', onChange });
    const sel = await loaded();
    expect(names(sel)).toEqual(expect.arrayContaining(['California', 'Texas']));
    expect(names(sel)).not.toContain('West Bengal');
    fireEvent.change(sel, { target: { value: 'CA' } });
    expect(onChange).toHaveBeenCalledWith('CA');
  });

  it('stores the name outside the US, for any country', async () => {
    const onChange = vi.fn();
    show({ country: 'IN', onChange });
    const sel = await loaded();
    fireEvent.change(sel, { target: { value: 'West Bengal' } });
    expect(onChange).toHaveBeenCalledWith('West Bengal');
    expect(names(sel)).not.toContain('California');
  });

  it('reads a state typed in full, or by its code, as the one on the list', async () => {
    show({ country: 'US', value: 'california' });
    expect((await loaded()).value).toBe('CA');
  });

  it('keeps a value that is not on the list instead of dropping it', async () => {
    show({ country: 'IN', value: 'Gujrat' });
    const sel = await loaded();
    expect(sel.value).toBe('Gujrat');
    expect(names(sel)).toContain('Gujrat');
  });

  it('waits for a country', () => {
    show({ country: '' });
    const sel = screen.getByLabelText('State');
    expect(sel.disabled).toBe(true);
    expect(names(sel)).toEqual(['Choose a country first']);
  });
});
