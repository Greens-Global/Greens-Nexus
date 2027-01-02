import { describe, it, expect, afterEach } from 'vitest';
import { render } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import SideScroll from './SideScroll';

const real = window.matchMedia;
const width = (px) => { window.matchMedia = (q) => ({ matches: px <= Number(/max-width: (\d+)px/.exec(q)?.[1] || 0), media: q, addEventListener() {}, removeEventListener() {} }); };
afterEach(() => { window.matchMedia = real; });

describe('SideScroll', () => {
  it('scrolls a wide table on a phone and is not there on a computer', () => {
    width(390);
    const a = render(<SideScroll><table /></SideScroll>).container.firstChild;
    expect(a.style.overflowX).toBe('auto');
    expect(a.style.minWidth).toBe('0');
    width(1440);
    const b = render(<SideScroll><table /></SideScroll>).container.firstChild;
    expect(b.style.display).toBe('contents');
    expect(b.style.overflowX).toBe('');
  });

  // The page never moves sideways on a phone (style.css .viewport), so a table
  // here outside a scrolling box loses its last columns (01/01/2027).
  it.each([
    ['kb/library/SignaturesView.jsx', /<table/], ['kb/training/MyTraining.jsx', /<table/], ['kb/training/CourseBuilder.jsx', /<table/],
    ['kb/manage/TrainingReport.jsx', /<table/], ['kb/manage/CollectionsAdmin.jsx', /<table/], ['kb/manage/Health.jsx', /<table/],
    ['components/HiringPacket.jsx', /<table/], ['components/accounting/AmaReclass.jsx', /<EdgeTable/],
    ['components/accounting/AllocationsTab.jsx', /<EdgeTable/], ['components/accounting/PfsTab.jsx', /<EdgeTable/],
    ['components/accounting/CompensationPerson.jsx', /<table/],
  ])('%s: every table has a box of its own to scroll in', (file, tag) => {
    const lines = readFileSync(join(__dirname, '..', file), 'utf8').split('\n');
    const bare = lines.filter((l, i) => tag.test(l) && !/^\s*(\/\/|\*)/.test(l) && !/<SideScroll>/.test(l) && !/acct-lines-wrap|overflow(X)?: 'auto'/.test(lines[i - 1] || ''));
    expect(bare).toEqual([]);
  });
});
