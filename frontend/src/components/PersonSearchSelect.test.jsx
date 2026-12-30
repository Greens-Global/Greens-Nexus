import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import PersonSearchSelect from './PersonSearchSelect';

// Company Manager(s) picker (Sep 29): a dropdown you can also type into.

const groups = [
  { label: 'Nexus People', people: [{ email: 'charmi@greensglobal.com', name: 'Charmi Shah' }, { email: 'neil@greensglobal.com', name: 'Neil Kadakia' }] },
  { label: 'External Users', people: [{ email: 'owner@gmail.com', name: 'Pat Owner' }] },
];

const setup = () => {
  const onPick = vi.fn();
  render(<PersonSearchSelect groups={groups} onPick={onPick} placeholder="+ add a manager" />);
  return { onPick, input: screen.getByPlaceholderText('+ add a manager') };
};

describe('PersonSearchSelect', () => {
  // Neil, Oct 28 2026: "add profile picture to these dropdowns".
  it('shows each person photo, a plain glyph when there is none', () => {
    const onPick = vi.fn();
    render(<PersonSearchSelect groups={[{ label: 'Nexus People', people: [{ email: 'a@x.com', name: 'Ana Bell', photoUrl: 'https://p/a.png' }, { email: 'b@x.com', name: 'Bo Chu' }] }]} onPick={onPick} placeholder="pick" />);
    fireEvent.focus(screen.getByPlaceholderText('pick'));
    const [a, b] = screen.getAllByRole('option');
    expect(a.querySelector('img')?.getAttribute('src')).toBe('https://p/a.png');
    expect(b.querySelector('img')).toBeNull();
    expect(b.textContent).toBe('Bo Chub@x.com');
  });

  it('opens the whole list, grouped, like a dropdown', () => {
    const { input } = setup();
    fireEvent.focus(input);
    expect(screen.getByText('Nexus People')).toBeTruthy();
    expect(screen.getByText('External Users')).toBeTruthy();
    expect(screen.getAllByRole('option')).toHaveLength(3);
  });

  it('narrows by name or email as you type', () => {
    const { input } = setup();
    fireEvent.change(input, { target: { value: 'kadak' } });
    expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual(['Neil Kadakianeil@greensglobal.com']);
    fireEvent.change(input, { target: { value: 'gmail' } });
    expect(screen.getByText('Pat Owner')).toBeTruthy();
    expect(screen.queryByText('Nexus People')).toBeNull();   // an emptied group drops its caption
  });

  it('picks with the mouse or the keyboard', () => {
    const { input, onPick } = setup();
    fireEvent.focus(input);
    fireEvent.mouseDown(screen.getByText('Charmi Shah'));
    expect(onPick).toHaveBeenLastCalledWith('charmi@greensglobal.com');
    fireEvent.change(input, { target: { value: 'pat' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onPick).toHaveBeenLastCalledWith('owner@gmail.com');
  });

  // People review, 12/29/2026: past the eighth row the highlight used to
  // leave the list's window, and Enter picked someone out of sight.
  it('the arrow keys bring the highlighted person into view; the mouse does not move the list', () => {
    const real = Element.prototype.scrollIntoView;
    const shown = [];
    Element.prototype.scrollIntoView = function (opts) { shown.push([this.textContent, opts]); };
    try {
      const onPick = vi.fn();
      const many = Array.from({ length: 12 }, (_, i) => ({ email: `p${i}@x.com`, name: `Person ${String(i).padStart(2, '0')}` }));
      render(<PersonSearchSelect groups={[{ label: 'Nexus People', people: many }]} onPick={onPick} placeholder="pick one" />);
      const input = screen.getByPlaceholderText('pick one');
      fireEvent.focus(input);
      for (let i = 0; i < 10; i++) fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(shown.at(-1)).toEqual(['Person 10p10@x.com', { block: 'nearest' }]);
      expect(screen.getAllByRole('option')[10].getAttribute('aria-selected')).toBe('true');
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(shown.at(-1)[0]).toBe('Person 09p9@x.com');
      const before = shown.length;
      fireEvent.mouseEnter(screen.getAllByRole('option')[3]);       // the pointer's highlight never scrolls the list
      expect(shown.length).toBe(before);
      fireEvent.keyDown(input, { key: 'ArrowDown' });               // from where the mouse left it
      expect(shown.at(-1)[0]).toBe('Person 04p4@x.com');
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(onPick).toHaveBeenLastCalledWith('p4@x.com');
    } finally { Element.prototype.scrollIntoView = real; }
  });

  it('says so when nothing matches', () => {
    const { input } = setup();
    fireEvent.change(input, { target: { value: 'zzz' } });
    expect(screen.getByText('No one matches "zzz".')).toBeTruthy();
  });
});
