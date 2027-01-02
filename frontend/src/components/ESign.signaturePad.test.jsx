import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// The Adopt Your Signature popup's button is Title Case like every button.
vi.mock('../api', () => ({ api: {} }));
const { SignaturePad } = await import('./ESign');
const { SIG_FONTS } = await import('./esign/signFonts');

// jsdom draws nothing: what the pad asks its canvas to do is kept instead.
let drawn;
const ctx = () => ({
  setTransform() {}, scale() {}, clearRect() {}, drawImage() {}, beginPath() {}, arc() {}, fill() {}, stroke() {}, quadraticCurveTo() {},
  measureText: () => ({ width: 200 }),
  moveTo(x, y) { drawn.push([x, y]); }, lineTo(x, y) { drawn.push([x, y]); },
  fillText(text) { drawn.push({ text, font: this.font }); },
});

describe('SignaturePad', () => {
  beforeEach(() => {
    drawn = [];
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(ctx);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,AA');
  });
  afterEach(() => { vi.restoreAllMocks(); delete document.fonts; });

  it('says Adopt & Sign', () => {
    render(<SignaturePad name="Jane Doe" onAdopt={() => {}} onClose={() => {}} />);
    expect(screen.getByRole('button', { name: /Adopt & Sign/ })).toBeTruthy();
  });

  it.each([[350, 'a phone'], [660, 'the old fixed width'], [1000, 'a computer']])(
    'keeps a drawn signature in the shape it was drawn, %i px wide (%s)', async (wide) => {
      vi.spyOn(HTMLCanvasElement.prototype, 'clientWidth', 'get').mockReturnValue(wide);
      vi.spyOn(HTMLCanvasElement.prototype, 'clientHeight', 'get').mockReturnValue(216);
      vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: wide, height: 216 });
      const onAdopt = vi.fn();
      const { container } = render(<SignaturePad name="Jane Doe" onAdopt={onAdopt} onClose={() => {}} />);
      fireEvent.click(screen.getByRole('button', { name: 'Draw' }));
      const c = (container.ownerDocument || document).querySelector('canvas');
      fireEvent(c, new MouseEvent('pointerdown', { bubbles: true, clientX: 50, clientY: 50 }));
      fireEvent(c, new MouseEvent('pointermove', { bubbles: true, clientX: 150, clientY: 150 }));
      fireEvent(c, new MouseEvent('pointerup', { bubbles: true, clientX: 150, clientY: 150 }));
      const points = drawn.filter(Array.isArray);
      const [a, b] = [points.at(-2), points.at(-1)];
      expect(b[0] - a[0]).toBeCloseTo(b[1] - a[1], 3);        // 100 across is 100 down
      fireEvent.click(screen.getByRole('button', { name: /Adopt & Sign/ }));
      await waitFor(() => expect(onAdopt).toHaveBeenCalledWith({ kind: 'drawn', data: 'data:image/png;base64,AA' }));
    });

  it('waits for the style the signer picked before drawing the typed name', async () => {
    let land;
    const load = vi.fn(() => new Promise((r) => { land = r; }));
    Object.defineProperty(document, 'fonts', { value: { load }, configurable: true });
    const onAdopt = vi.fn();
    render(<SignaturePad name="Jane Doe" onAdopt={onAdopt} onClose={() => {}} />);
    fireEvent.click(screen.getAllByText('Jane Doe')[1].closest('button'));      // the second of the three styles
    fireEvent.click(screen.getByRole('button', { name: /Adopt & Sign/ }));
    await waitFor(() => expect(load).toHaveBeenCalledWith(`52px ${SIG_FONTS[1]}`, 'Jane Doe'));
    expect(onAdopt).not.toHaveBeenCalled();
    land([{}]);
    await waitFor(() => expect(onAdopt).toHaveBeenCalled());
    expect(drawn.find((d) => d.text === 'Jane Doe').font).toContain('Nexus Sign Vibes');
  });

  it('has three styles of its own, never a font only some computers have', () => {
    expect(new Set(SIG_FONTS).size).toBe(3);
    for (const f of SIG_FONTS) expect(f).toMatch(/^"Nexus Sign /);
  });
});
