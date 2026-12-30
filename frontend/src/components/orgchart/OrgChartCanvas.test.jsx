import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, fireEvent, cleanup } from '@testing-library/react';
import OrgChartCanvas from './OrgChartCanvas';

// The chart's canvas (People review, 12/29/2026). On a phone the cards cover
// most of the chart, so in a read-only chart (`panFromCards`) a press that
// starts on a card moves the chart once it has traveled - and one that stays
// put is still the card's tap. A chart whose cards drag (People's) passes
// nothing and keeps "a press on a card belongs to the card".

const TREE = [{ id: 'a', kids: [{ id: 'b', kids: [] }] }];
const mount = (props = {}) => {
  const onOpen = vi.fn();
  render(<OrgChartCanvas roots={TREE} childrenOf={(n) => n.kids} keyOf={(n) => n.id} collapsed={new Set()}
    renderCard={(n) => <button type="button" onClick={() => onOpen(n.id)}>Card {n.id}</button>} {...props} />);
  const region = screen.getByRole('region', { name: 'Org chart' });
  return { onOpen, region, card: screen.getByText('Card a'), at: () => region.firstElementChild.style.transform };
};
// jsdom has no PointerEvent: a mouse event of the same name, with the pointer's id on it.
const pointer = (target, type, x, y, id = 1) => {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y });
  Object.defineProperty(e, 'pointerId', { value: id });
  act(() => { target.dispatchEvent(e); });
};
const START = 'translate(40px, 24px) scale(1)';

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('OrgChartCanvas - moving the chart', () => {
  it('a press on a card that does not move is a tap: no pan, and the card opens', () => {
    const { onOpen, card, at } = mount({ panFromCards: true });
    pointer(card, 'pointerdown', 100, 100);
    pointer(window, 'pointermove', 103, 102);                       // a finger never holds perfectly still
    pointer(window, 'pointerup', 103, 102);
    fireEvent.click(card);
    expect(at()).toBe(START);
    expect(onOpen).toHaveBeenCalledWith('a');
  });

  it('with panFromCards, a press on a card that moves 20 px becomes a pan and does not open the card', () => {
    vi.useFakeTimers();
    const { onOpen, card, at } = mount({ panFromCards: true });
    pointer(card, 'pointerdown', 100, 100);
    pointer(window, 'pointermove', 120, 100);                       // past the slop: the pan starts here, without a jump
    expect(at()).toBe(START);
    pointer(window, 'pointermove', 150, 130);
    expect(at()).toBe('translate(70px, 54px) scale(1)');
    pointer(window, 'pointerup', 150, 130);
    fireEvent.click(card);                                          // the click the browser sends when the mouse lifts
    expect(onOpen).not.toHaveBeenCalled();
    // The next tap is an ordinary one again.
    act(() => { vi.runAllTimers(); });
    pointer(card, 'pointerdown', 150, 130);
    pointer(window, 'pointerup', 150, 130);
    fireEvent.click(card);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('a pan that began on a card and drew no click does not swallow a later click', () => {
    vi.useFakeTimers();
    const { onOpen, card } = mount({ panFromCards: true });
    pointer(card, 'pointerdown', 100, 100);
    pointer(window, 'pointermove', 140, 100);
    pointer(window, 'pointerup', 140, 100);                         // a finger: no click follows a drag
    act(() => { vi.runAllTimers(); });
    fireEvent.click(card);                                          // Enter on a button in a card, say
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('without panFromCards a press on a card never moves the chart (People\'s cards have a drag of their own)', () => {
    const { onOpen, card, at } = mount();
    pointer(card, 'pointerdown', 100, 100);
    pointer(window, 'pointermove', 120, 100);
    pointer(window, 'pointermove', 150, 130);
    pointer(window, 'pointerup', 150, 130);
    expect(at()).toBe(START);
    fireEvent.click(card);
    expect(onOpen).toHaveBeenCalledWith('a');
  });

  it('a press on empty space pans at once, as before - with the prop or without', () => {
    for (const props of [{}, { panFromCards: true }]) {
      const { region, at } = mount(props);
      pointer(region, 'pointerdown', 10, 10);
      pointer(window, 'pointermove', 30, 15);
      expect(at()).toBe('translate(60px, 29px) scale(1)');
      pointer(window, 'pointerup', 30, 15);
      pointer(window, 'pointermove', 90, 90);                       // lifted: nothing follows the pointer now
      expect(at()).toBe('translate(60px, 29px) scale(1)');
      cleanup();
    }
  });
});

describe('OrgChartCanvas - focus', () => {
  it('never stays scrolled: the clipped box is put back when focus or a scroll moves it', () => {
    const { region, card } = mount();
    region.scrollLeft = 120; region.scrollTop = 40;
    act(() => card.focus());
    expect([region.scrollLeft, region.scrollTop]).toEqual([0, 0]);
    region.scrollLeft = 60;
    fireEvent.scroll(region);
    expect(region.scrollLeft).toBe(0);
  });

  it('pans to a card the keyboard focused out of sight, and leaves one in view alone', () => {
    const { region, card, at } = mount();
    const box = (left, top, width, height) => () => ({ left, top, width, height, right: left + width, bottom: top + height });
    region.getBoundingClientRect = box(0, 0, 600, 400);
    const wrap = card.closest('[data-orgkey]');
    wrap.getBoundingClientRect = box(100, 50, 200, 60);             // in view
    act(() => card.focus());
    expect(at()).toBe(START);
    act(() => card.blur());
    wrap.getBoundingClientRect = box(900, 50, 200, 60);             // off the right edge
    act(() => card.focus());
    expect(at()).not.toBe(START);
    expect(at()).toBe('translate(-660px, 77.33333333333334px) scale(1)');   // centered, a third of the way down
  });

  it('a focus that is not the keyboard\'s (a press on a card) puts the box back but does not move the chart', () => {
    const { region, card, at } = mount();
    const box = (left, top, width, height) => () => ({ left, top, width, height, right: left + width, bottom: top + height });
    region.getBoundingClientRect = box(0, 0, 600, 400);
    card.closest('[data-orgkey]').getBoundingClientRect = box(900, 50, 200, 60);
    region.scrollLeft = 80;
    fireEvent.focus(card);                                          // no real focus behind it: not :focus-visible
    expect(region.scrollLeft).toBe(0);
    expect(at()).toBe(START);
  });
});
