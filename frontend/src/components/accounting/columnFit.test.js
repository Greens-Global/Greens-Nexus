import { describe, it, expect } from 'vitest';
import { READ, dragWidth, fitOf, nextFit, tipFor } from './columnFit';

// The column-edge rules (Neil, 12/16/2026: "smarter than excel"), on measured
// widths - the DOM measuring is checked in a real browser (jsdom has no layout).

const words = (values, header = 100) => ({ header, values, longest: Math.max(0, ...values), figures: false, ...fitOf({ header, values, longest: Math.max(0, ...values), figures: false }) });
const figures = (values, header = 100) => ({ header, values, longest: Math.max(0, ...values), figures: true, ...fitOf({ header, values, longest: Math.max(0, ...values), figures: true }) });

describe('fitOf', () => {
  it('fits words to the longest line when it is short, never under the heading', () => {
    expect(words([80, 140, 210]).fit).toBe(210);
    expect(words([40, 60], 130).fit).toBe(130);
  });

  it('stops a column of words at the reading width when a few lines are very long, and says how many end in "..."', () => {
    const m = words([120, 140, 150, 160, 170, 950, 980]);
    expect(m.fit).toBe(READ);
    expect(m.full).toBe(980);
    expect(m.longer).toBe(2);
  });

  it('follows the lines when half of them are long', () => {
    const m = words([500, 520, 540, 900]);
    expect(m.fit).toBe(520);
    expect(m.full).toBe(900);
  });

  it('never cuts a figure: fit and floor are the widest figure', () => {
    const m = figures([70, 88, 96], 60);
    expect(m.fit).toBe(96);
    expect(m.floor).toBe(96);
    expect(m.longer).toBe(0);
  });

  it('a heading wider than its figures may give way to the figures only', () => {
    const m = figures([70, 80], 150);
    expect(m.fit).toBe(150);
    expect(m.floor).toBe(80);
  });

  it('an empty column fits its heading', () => {
    expect(words([], 120).fit).toBe(120);
  });
});

describe('dragWidth', () => {
  const m = words([120, 200, 230]);
  it('snaps onto the fit within a few px and never goes under the floor', () => {
    expect(dragWidth(226, m)).toBe(230);
    expect(dragWidth(300, m)).toBe(300);
    expect(dragWidth(10, m)).toBe(m.floor);
  });
  it('a column of figures stops where a figure would be cut', () => {
    expect(dragWidth(40, figures([96], 60))).toBe(96);
  });
});

describe('nextFit', () => {
  const m = words([120, 140, 150, 160, 950]);
  it('fits the same width every time (no creep), and from the fit shows every line', () => {
    expect(nextFit(600, m)).toBe(m.fit);
    expect(nextFit(80, m)).toBe(m.fit);
    expect(nextFit(m.fit, m)).toBe(m.full);
    expect(nextFit(m.full, m)).toBe(m.fit);
  });
  it('a column with nothing longer stays on its fit', () => {
    const short = words([120, 140]);
    expect(nextFit(short.fit, short)).toBe(short.fit);
  });
});

describe('tipFor', () => {
  it('says what the width does, in words', () => {
    const m = words([120, 140, 150, 160, 950]);
    expect(tipFor(m.fit, m, { fitted: true })).toBe('Fits most lines - 1 longer one ends in "...". Double-click again to show it in full.');
    expect(tipFor(m.full, m)).toBe('Every line in full');
    expect(tipFor(200, m)).toBe('200 px');
    expect(tipFor(140, words([120, 140]))).toBe('Fits the contents');
    const f = figures([70, 96], 150);
    expect(tipFor(96, f)).toBe('Narrowest with every figure in full');
  });
});
