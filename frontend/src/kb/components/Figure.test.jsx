// Figures (11/07/2026): every kind draws from its data, an unknown kind draws
// nothing, and the reader's Blocks hands a figure node to it.
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import Figure, { FIGURE_TEMPLATES, FIGURE_KINDS } from './Figure';
import Blocks from './Blocks';

afterEach(cleanup);

describe('Figure', () => {
  it('draws every kind from its template', () => {
    for (const kind of FIGURE_KINDS) {
      const { unmount } = render(<Figure kind={kind} data={FIGURE_TEMPLATES[kind]} />);
      expect(screen.getByRole('group', { name: FIGURE_TEMPLATES[kind].title })).toBeTruthy();
      unmount();
    }
  });
  it('draws sizes to one scale and bars as a share of the max', () => {
    render(<Figure kind="sizes" data={{ title: 'Sizes', unit: 'ft', items: [{ name: '5x5', w: 5, h: 5 }, { name: '10x30', w: 10, h: 30 }] }} />);
    const boxes = document.querySelectorAll('.kb-fig-box');
    expect(boxes.length).toBe(2);
    // one scale: each floor lies on its long side as a share of the longest, with its own shape
    expect(parseFloat(boxes[0].style.width)).toBeCloseTo((5 / 30) * 100, 3);
    expect(boxes[1].style.width).toBe('100%');
    expect(boxes[0].style.aspectRatio).toBe('5 / 5');
    expect(boxes[1].style.aspectRatio).toBe('30 / 10');
    expect(screen.getByText('25 sq ft')).toBeTruthy();   // a size named for its own measurements shows its area, not the name twice
    cleanup();
    render(<Figure kind="bars" data={{ title: 'Bars', max: 100, items: [{ label: 'Half', value: 50 }, { label: 'Range', low: 25, value: 75 }] }} />);
    const fills = document.querySelectorAll('.kb-fig-track i');
    expect(fills[0].style.width).toBe('50%');
    expect(fills[1].style.left).toBe('25%');
    expect(fills[1].style.width).toBe('50%');
    expect(screen.getByText('25 to 75')).toBeTruthy();
  });
  it('lays numbered outlines over a real screenshot and explains each below', () => {
    const { container } = render(<Figure kind="shot" data={{ title: 'Menu', src: '/course-shots/a/b.webp', alt: 'The menu', w: 200, h: 100, callouts: [{ x: 50, y: 25, w: 100, h: 50, text: 'Press New.' }] }} />);
    expect(screen.getByAltText('The menu').getAttribute('src')).toBe('/course-shots/a/b.webp');
    const { left, top, width, height } = container.querySelector('.kb-shot-mark').style;
    expect([left, top, width, height]).toEqual(['25%', '25%', '50%', '50%']);
    expect(container.querySelector('.kb-fig-key li').textContent).toBe('1Press New.');
    cleanup();
    render(<Figure kind="shot" data={{ title: 'No picture', w: 200, h: 100 }} />);
    expect(document.querySelector('img')).toBeNull();
  });
  it('numbers the parts of a drawing and names each in the key', () => {
    const { container } = render(<Figure kind="drawing" data={{ title: 'Door', draw: 'door-roll-up', callouts: [{ label: 'Hood', note: 'Covers the drum.' }, { label: 'Guides' }, { label: 'Curtain' }] }} />);
    expect(container.querySelectorAll('.kb-drawing-marks text').length).toBe(3);
    expect([...container.querySelectorAll('.kb-fig-key li b')].map((b) => b.textContent)).toEqual(['Hood', 'Guides', 'Curtain']);
    cleanup();
    // a drawing with no marks of its own never shows a key it cannot point from
    const plain = render(<Figure kind="drawing" data={{ draw: 'rv-class-a', label: 'Class A', callouts: [{ label: 'Nose' }] }} />);
    expect(plain.container.querySelector('.kb-fig-key')).toBeNull();
    expect(screen.getByText('Class A')).toBeTruthy();
  });
  it('draws nothing for an unknown kind and renders through Blocks', () => {
    const { container } = render(<Figure kind="pie" data={{ title: 'No' }} />);
    expect(container.innerHTML).toBe('');
    render(<Blocks doc={{ type: 'doc', content: [{ type: 'figure', attrs: { kind: 'timeline', data: { title: 'Days', items: [{ at: 'Day 0', label: 'Rent is due' }, { at: 'Day 11', label: 'Late fee', tone: 'warn' }] } } }] }} />);
    expect(screen.getByText('Rent is due')).toBeTruthy();
    expect(screen.getByText('Day 11')).toBeTruthy();
  });
});
