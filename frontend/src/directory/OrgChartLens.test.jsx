import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import OrgChartLens from './OrgChartLens';

// The directory reloads every minute and hands the chart new objects with the
// same shape. That must not refold what the viewer opened or closed; a filter
// change (a new shape) starts again from the default folding.
const P = (email, name, managerEmail = '') => ({
  email, name, firstName: name.split(' ')[0], lastName: name.split(' ')[1], jobTitle: 'Analyst', department: 'Accounting',
  departmentRole: '', company: 'co1', companyName: 'Greens Co', managerEmail, managerName: '', mobile: '', officePhone: '',
  photoUrl: '', status: 'active', availability: null, division: '', tier: '',
});
const people = () => [P('bo@x', 'Bo Boss'), P('sam@x', 'Sam Staff', 'bo@x'), P('kim@x', 'Kim Kay', 'sam@x'), P('lee@x', 'Lee Leave', 'bo@x')];
const onChart = () => [...screen.getByRole('region', { name: 'Organization chart' }).querySelectorAll('[data-orgkey]')].map((n) => n.getAttribute('data-orgkey')).sort();

describe('Org Chart lens', () => {
  it('keeps the viewer folding through a refresh and resets it on a new shape', () => {
    const props = { query: '', me: 'lee@x', selected: '', onSelect: vi.fn(), mobile: false, canOpenPeople: false };
    const { rerender } = render(<OrgChartLens {...props} people={people()} />);
    expect(onChart()).toEqual(['bo@x', 'lee@x', 'sam@x']);
    fireEvent.click(screen.getByRole('button', { name: "Show Sam Staff's team (1)" }));
    expect(onChart()).toContain('kim@x');

    rerender(<OrgChartLens {...props} people={people()} />);          // the minute refresh
    expect(onChart()).toContain('kim@x');

    rerender(<OrgChartLens {...props} people={[...people(), P('ann@x', 'Ann Able', 'bo@x')]} />);   // a new shape
    expect(onChart()).toEqual(['ann@x', 'bo@x', 'lee@x', 'sam@x']);
  });

  it('does not reopen a team the viewer folded when a refresh arrives during a search', () => {
    const props = { query: 'kim', me: '', selected: '', onSelect: vi.fn(), mobile: false, canOpenPeople: false };
    const { rerender } = render(<OrgChartLens {...props} people={people()} />);
    expect(onChart()).toContain('kim@x');                               // the search unfolded Sam's team
    fireEvent.click(screen.getByRole('button', { name: "Hide Sam Staff's team (1)" }));
    expect(onChart()).not.toContain('kim@x');
    rerender(<OrgChartLens {...props} people={people()} />);
    expect(onChart()).not.toContain('kim@x');
  });

  // People review, 12/29/2026.
  it('brings a search hit among Not Connected into view - it is under the canvas, not on it', async () => {
    const real = Element.prototype.scrollIntoView;
    const shown = [];
    Element.prototype.scrollIntoView = function (opts) { shown.push([this.getAttribute('data-orgkey'), opts]); };
    try {
      const props = { query: 'solo', me: '', selected: '', onSelect: vi.fn(), mobile: false, canOpenPeople: false };
      render(<OrgChartLens {...props} people={[...people(), P('solo@x', 'Sol Solo')]} />);
      expect(screen.getByRole('region', { name: 'Organization chart' }).querySelector('[data-orgkey="solo@x"]')).toBeNull();
      await waitFor(() => expect(shown).toEqual([['solo@x', { block: 'nearest' }]]));
    } finally { Element.prototype.scrollIntoView = real; }
  });

  it('a hit on the chart is the canvas\'s to show: the page is not scrolled for it', async () => {
    const real = Element.prototype.scrollIntoView;
    const shown = vi.fn();
    Element.prototype.scrollIntoView = shown;
    try {
      const props = { query: 'sam', me: '', selected: '', onSelect: vi.fn(), mobile: false, canOpenPeople: false };
      render(<OrgChartLens {...props} people={[...people(), P('solo@x', 'Sol Solo')]} />);
      await act(() => new Promise((r) => setTimeout(r, 150)));
      expect(shown).not.toHaveBeenCalled();
    } finally { Element.prototype.scrollIntoView = real; }
  });

  it('your own card has no Teams chat or call, like your own row in the list', () => {
    const props = { query: '', me: 'lee@x', selected: '', onSelect: vi.fn(), mobile: false, canOpenPeople: false };
    render(<OrgChartLens {...props} people={[...people(), P('solo@x', 'Sol Solo')]} />);
    expect(screen.getByRole('link', { name: 'Chat with Bo Boss on Teams' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Call Sol Solo on Teams' })).toBeTruthy();        // a Not Connected card too
    expect(screen.queryByRole('link', { name: 'Chat with Lee Leave on Teams' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Call Lee Leave on Teams' })).toBeNull();
    expect(screen.getByRole('button', { name: /^Lee Leave/ }).textContent).toContain('(you)');
  });

  it('Enter on a card\'s Chat or Call link is the link\'s, not the card\'s', () => {
    const onSelect = vi.fn();
    const props = { query: '', me: '', selected: '', onSelect, mobile: false, canOpenPeople: false };
    render(<OrgChartLens {...props} people={people()} />);
    for (const name of ['Chat with Sam Staff on Teams', 'Call Sam Staff on Teams']) {
      // Not prevented, so the browser follows the link; the contact card does not open.
      expect(fireEvent.keyDown(screen.getByRole('link', { name }), { key: 'Enter' })).toBe(true);
    }
    expect(onSelect).not.toHaveBeenCalled();
    // The card itself still answers Enter and Space.
    const card = screen.getByRole('button', { name: /^Sam Staff/ });
    expect(fireEvent.keyDown(card, { key: 'Enter' })).toBe(false);
    fireEvent.keyDown(card, { key: ' ' });
    expect(onSelect.mock.calls).toEqual([['sam@x'], ['sam@x']]);
  });

  it('a finger that lands on a card can still move the chart, and a tap still opens the card', () => {
    const onSelect = vi.fn();
    const props = { query: '', me: '', selected: '', onSelect, mobile: true, canOpenPeople: false };
    render(<OrgChartLens {...props} people={people()} />);
    const region = screen.getByRole('region', { name: 'Organization chart' });
    const card = screen.getByRole('button', { name: /^Sam Staff/ });
    // jsdom has no PointerEvent: a mouse event of the same name, with the pointer's id on it.
    const pointer = (target, type, x, y) => {
      const e = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y });
      Object.defineProperty(e, 'pointerId', { value: 1 });
      act(() => { target.dispatchEvent(e); });
    };
    const before = region.firstElementChild.style.transform;
    pointer(card, 'pointerdown', 100, 100);
    pointer(window, 'pointermove', 100, 130);
    pointer(window, 'pointermove', 100, 180);
    pointer(window, 'pointerup', 100, 180);
    expect(region.firstElementChild.style.transform).not.toBe(before);
    expect(onSelect).not.toHaveBeenCalled();
    pointer(card, 'pointerdown', 100, 180);
    pointer(window, 'pointerup', 100, 180);
    fireEvent.click(card);
    expect(onSelect).toHaveBeenCalledWith('sam@x');
  });

  it('a card carries the tier mark after the name, never the tier word (Neil, 11/02/2026)', () => {
    const props = { query: '', me: '', selected: '', onSelect: vi.fn(), mobile: false, canOpenPeople: false };
    const ppl = people();
    ppl[0].tier = 'admin';
    render(<OrgChartLens {...props} people={ppl} />);
    const card = screen.getByRole('button', { name: /^Bo Boss/ });
    expect(card.querySelector('[aria-label="Administrator"]')).toBeTruthy();
    expect(card.textContent).not.toContain('Administrator');
    expect(screen.getByRole('button', { name: /^Sam Staff/ }).querySelector('[aria-label="Manager"], [aria-label="Administrator"], [aria-label="Super Administrator"]')).toBeNull();
  });
});
