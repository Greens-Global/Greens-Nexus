// The asset's manager is a person in People (One Person, Neil, 12/05/2026):
// the match is OFFERED, linked only on Confirm, and someone else can be picked.
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('../../../lib/contactNav', () => ({ openContact: vi.fn() }));

import { ContactCell } from './ContactCell.jsx';

const PEOPLE = [
  { email: 'jordan@x.com', name: 'Jordan Avery', title: 'Site Lead', department: 'Operations' },
  { email: 'priya@x.com', name: 'Priya Shah', title: 'Asset Manager' },
];
const open = (props) => {
  const onSave = vi.fn();
  render(<ContactCell name="Jordan Avery" label="PM / Asset Manager" contacts={{}} onSave={onSave} people={PEOPLE} {...props} />);
  fireEvent.click(screen.getByTitle('Contact details'));
  return onSave;
};

describe('ContactCell with People', () => {
  it('offers the one person of that name and links them only on Confirm', () => {
    const onSave = open();
    expect(screen.getByText(/Jordan Avery is in People - Site Lead, Operations\./)).toBeTruthy();
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm It Is Them' }));
    expect(onSave).toHaveBeenCalledWith('PM / Asset Manager', { email: 'jordan@x.com', phone: '' }, undefined);
  });

  it('says who it is once the contact carries their email', () => {
    open({ contacts: { 'pm / asset manager': { email: 'Jordan@x.com', phone: '555' } } });
    expect(screen.getByText(/In People:/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm It Is Them' })).toBeNull();
  });

  it('a name nobody in People has says so, and someone can be picked - the name goes with them', () => {
    const onSave = open({ name: 'J. Avery' });
    expect(screen.getByText(/Not matched to anyone in People yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Pick From People' }));
    fireEvent.change(screen.getByLabelText('Search People'), { target: { value: 'pri' } });
    fireEvent.click(screen.getByRole('button', { name: /Priya Shah/ }));
    expect(onSave).toHaveBeenCalledWith('PM / Asset Manager', { email: 'priya@x.com', phone: '' }, 'Priya Shah');
  });

  it('every other contact field is as it was: no People line', () => {
    open({ label: 'General Contractor', people: null });
    expect(screen.queryByText(/People/)).toBeNull();
  });
  // The one self-formatting phone box (Neil, 12/29/2026).
  it('the phone is one box that formats as it is typed, and a number nobody typed in is saved as stored', () => {
    const onSave = open({ contacts: { 'pm / asset manager': { email: 'jordan@x.com', phone: '7605550101' } } });
    const box = screen.getByPlaceholderText('Phone number');
    expect(box.value).toBe('+1 (760) 555-0101');                 // shown the standard way
    expect(screen.getByText(/Call/).getAttribute('href')).toBe('tel:+17605550101');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenLastCalledWith('PM / Asset Manager', { email: 'jordan@x.com', phone: '7605550101' });
    fireEvent.click(screen.getByTitle('Contact details'));
    fireEvent.change(screen.getByPlaceholderText('Phone number'), { target: { value: '7605550102' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenLastCalledWith('PM / Asset Manager', { email: 'jordan@x.com', phone: '+1 (760) 555-0102' });
  });
});
