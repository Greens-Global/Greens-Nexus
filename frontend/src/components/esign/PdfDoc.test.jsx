import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';

// PdfDoc draws only the pages near the screen, one at a time over every
// document on it, and lets the far ones go (phone review, 01/01/2027: a pinch
// used to redraw every page of every document in a packet at once). Every page
// keeps its place and shape meanwhile, so a field never moves.
const work = vi.hoisted(() => ({ log: [], now: 0, most: 0, hold: null }));
vi.mock('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url', () => ({ default: 'worker.js' }));
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  GlobalWorkerOptions: {},
  getDocument: ({ data }) => {
    const name = data.name;
    return {
      destroy: async () => {},
      promise: Promise.resolve({
        numPages: data.pages,
        getPage: async (n) => ({
          getViewport: ({ scale }) => ({ width: 612 * scale, height: 792 * scale }),
          getAnnotations: async () => [],
          cleanup() {},
          render: ({ viewport }) => ({ promise: (async () => {
            work.now += 1; work.most = Math.max(work.most, work.now);
            work.log.push(`${name}${n}@${viewport.width / 612}`);
            if (work.hold) await work.hold; else await new Promise((r) => setTimeout(r, 2));
            work.now -= 1;
          })() }),
        }),
      }),
    };
  },
}));
const { PdfDoc } = await import('./PdfDoc');
const { scaleFor } = await import('./pageDrawer');

const fileOf = (name, pages) => ({ arrayBuffer: async () => ({ name, pages }) });
let observers;
// Tell each observer what is in its reach: `near` for the drawing, `sight` for what counts as read.
const reach = (o) => (o.opts.threshold === 0.35 ? 'sight' : o.opts.rootMargin ? 'near' : 'other');
const look = async (kind, names, on) => {
  // The pages are in the document a moment before anything watches them (an
  // effect): told too early, on a busy machine, nobody was listening.
  await waitFor(() => {
    const watched = observers.filter((o) => reach(o) === kind).flatMap((o) => [...o.els].map((el) => el.dataset.at));
    expect(watched).toEqual(expect.arrayContaining(names));
  });
  return act(async () => { tell(kind, names, on); });
};
const tell = (kind, names, on) => {
  for (const o of observers) {
    if (reach(o) !== kind) continue;
    const entries = [...o.els].filter((el) => names.includes(el.dataset.at)).map((target) => ({ target, isIntersecting: on, intersectionRatio: on ? 1 : 0 }));
    if (entries.length) o.cb(entries);
  }
};
const overlay = (doc) => (i) => <b data-testid={`${doc}${i + 1}`} ref={(el) => { if (el) el.parentElement.dataset.at = `${doc}${i + 1}`; }} />;

beforeEach(() => {
  Object.assign(work, { log: [], now: 0, most: 0, hold: null });
  observers = [];
  vi.stubGlobal('IntersectionObserver', class {
    constructor(cb, opts = {}) { this.cb = cb; this.opts = opts; this.els = new Set(); observers.push(this); }
    observe(el) { this.els.add(el); } disconnect() { this.els.clear(); }
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({});
  HTMLCanvasElement.prototype.toBlob = function toBlob(done) { done(new Blob(['x'])); };
  let n = 0;
  URL.createObjectURL = vi.fn(() => `blob:page-${++n}`);
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); delete HTMLCanvasElement.prototype.toBlob; });

describe('PdfDoc', () => {
  it('gives every page its place at once, draws the near ones and lets a far one go', async () => {
    const counted = vi.fn();
    render(<PdfDoc file={fileOf('a', 30)} renderOverlay={overlay('a')} onPageCount={counted} />);
    await screen.findByTestId('a30');                                    // its fields are there before any page is drawn
    expect(counted).toHaveBeenCalledWith(30);
    expect(work.log).toEqual([]);
    const box = screen.getByTestId('a30').parentElement.firstChild;
    expect(box.style.aspectRatio).toBe('612 / 792');
    await look('near', ['a1', 'a2'], true);
    await waitFor(() => expect(screen.getAllByRole('img')).toHaveLength(2));
    expect(work.log).toEqual(['a1@1.6', 'a2@1.6']);
    await look('near', ['a1'], false);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:page-1');
    expect(screen.queryByAltText('Page 1')).toBeNull();
    expect(screen.getByAltText('Page 2')).toBeTruthy();
    await look('near', ['a1'], true);                                    // back again, drawn again
    expect(await screen.findByAltText('Page 1')).toBeTruthy();
  });

  it('draws one page at a time across two documents, and a pinch redraws only the near pages', async () => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(748);
    vi.stubGlobal('devicePixelRatio', 3);
    const A = fileOf('a', 20), B = fileOf('b', 20);
    const both = (zoom, second = true) => <><PdfDoc file={A} zoom={zoom} renderOverlay={overlay('a')} />{second && <PdfDoc file={B} zoom={zoom} renderOverlay={overlay('b')} />}</>;
    const { rerender } = render(both(1, false));                          // one, then the other: vitest hands a second import made at the same moment the real library
    await screen.findByTestId('a20');
    rerender(both(1));
    await screen.findByTestId('b20');
    await look('near', ['a19', 'a20', 'b1', 'b2'], true);
    await waitFor(() => expect(work.log).toHaveLength(4));
    rerender(both(2));
    await waitFor(() => expect(work.log).toHaveLength(8), { timeout: 2000 });
    expect(work.log.slice(4).sort()).toEqual(['a19@4', 'a20@4', 'b1@4', 'b2@4']);   // not forty
    expect(work.most).toBe(1);
  });

  it('counts a page as read only once it is in sight and drawn', async () => {
    let land; work.hold = new Promise((r) => { land = r; });
    const seen = vi.fn();
    render(<PdfDoc file={fileOf('a', 3)} renderOverlay={overlay('a')} onPageSeen={seen} />);
    await screen.findByTestId('a3');
    await look('near', ['a1', 'a2'], true);
    await look('sight', ['a1'], true);
    expect(seen).not.toHaveBeenCalled();                                 // a white page is not a page read
    await act(async () => { land(); });
    await waitFor(() => expect(seen).toHaveBeenCalledWith(0, 3));
    expect(seen).toHaveBeenCalledTimes(1);                               // page 2 is drawn but not in sight
  });
});

describe('scaleFor', () => {
  const letter = { w: 612, h: 792 };
  it('is the base at 100%, sharper past it, and never a canvas an iPhone refuses', () => {
    expect(scaleFor(letter, 374, 3, 1)).toBe(1.6);
    expect(scaleFor(letter, 748, 3, 2)).toBe(4);
    for (const page of [letter, { w: 612, h: 1008 }, { w: 2448, h: 1584 }]) {
      const s = scaleFor(page, 4000, 3, 3);
      expect(page.w * s * page.h * s).toBeLessThanOrEqual(16000001);
      expect(page.w * s).toBeLessThanOrEqual(3200.01);
    }
  });
});
