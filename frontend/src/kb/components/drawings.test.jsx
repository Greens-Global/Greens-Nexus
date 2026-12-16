// Drawings (11/07/2026): every drawing the server allows exists here and
// vice versa, each one renders, and an unknown name draws nothing.
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import fs from 'fs';
import path from 'path';
import Drawing, { DRAWING_NAMES, DRAWING_MARKS } from './drawings';
import Figure from './Figure';

afterEach(cleanup);

describe('drawings', () => {
  it('names match backend/kb_blocks.py DRAWING_NAMES', () => {
    const py = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'backend', 'kb_blocks.py'), 'utf8');
    const block = py.slice(py.indexOf('DRAWING_NAMES = ('), py.indexOf(')', py.indexOf('DRAWING_NAMES = (')));
    const server = [...block.matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1]);
    expect([...server].sort()).toEqual([...DRAWING_NAMES].sort());
  });
  it('every drawing renders as an SVG with an accessible name', () => {
    for (const name of DRAWING_NAMES) {
      const { container, unmount } = render(<Drawing name={name} title={name} />);
      const svg = container.querySelector('svg.kb-drawing');
      expect(svg, name).toBeTruthy();
      expect(svg.getAttribute('aria-label')).toBe(name);
      expect(svg.querySelectorAll('path, rect, circle, line').length, name).toBeGreaterThan(2);
      unmount();
    }
  });
  it('marks belong to drawings that exist, stand in the margin and are far enough apart to read', () => {
    for (const [name, rows] of Object.entries(DRAWING_MARKS)) {
      expect(DRAWING_NAMES, name).toContain(name);
      rows.forEach(([mx, my], i) => {
        expect(mx >= -12 && mx <= 212 && my >= -3 && my <= 108, `${name} mark ${i + 1} is inside the marked canvas`).toBe(true);
        rows.slice(i + 1).forEach(([nx, ny]) => expect(Math.hypot(nx - mx, ny - my), `${name}: two marks touch`).toBeGreaterThan(14));
      });
      const { container, unmount } = render(<Drawing name={name} marks={rows.length} />);
      expect(container.querySelectorAll('.kb-drawing-marks text').length, name).toBe(rows.length);
      unmount();
    }
  });
  it('no Academy lesson names more parts than its drawing has marks', () => {
    const root = path.join(__dirname, '..', '..', '..', '..', 'backend', 'kb_seed', 'academy');
    const files = fs.readdirSync(root, { recursive: true }).filter((f) => String(f).endsWith('.md'));
    let keyed = 0;
    for (const f of files) {
      const text = fs.readFileSync(path.join(root, String(f)), 'utf8');
      for (const m of text.matchAll(/```figure\n([\s\S]*?)\n```/g)) {
        const d = JSON.parse(m[1]);
        if (d.kind !== 'drawing' || !Array.isArray(d.callouts)) continue;
        keyed += 1;
        expect((DRAWING_MARKS[d.draw] || []).length, `${f}: ${d.draw} has ${d.callouts.length} callouts`).toBeGreaterThanOrEqual(d.callouts.length);
      }
    }
    expect(keyed).toBeGreaterThan(0);
  });
  it('an unknown drawing draws nothing, and the figure kinds carry drawings', () => {
    const { container } = render(<Drawing name="unicorn" />);
    expect(container.innerHTML).toBe('');
    cleanup();
    render(<Figure kind="drawings" data={{ title: 'RVs', items: [{ draw: 'rv-class-a', label: 'Class A', note: '25 to 45 ft' }, { draw: 'rv-pop-up', label: 'Pop-up' }] }} />);
    expect(document.querySelectorAll('.kb-fig-draw svg').length).toBe(2);
    cleanup();
    render(<Figure kind="drawing" data={{ title: 'Length', draw: 'measure-length', label: 'Hitch to bumper' }} />);
    expect(document.querySelectorAll('.kb-fig-drawing svg').length).toBe(1);
  });
});
