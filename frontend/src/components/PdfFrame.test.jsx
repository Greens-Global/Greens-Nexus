import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';

// A framed PDF is page one on an iPhone and nothing on Android (01/01/2027):
// a touch screen draws every page, a computer keeps the browser's viewer.
vi.mock('./esign/PdfDoc', () => ({ default: ({ file }) => <div data-testid="pages">{file.size} bytes</div> }));
const { default: PdfFrame } = await import('./PdfFrame');

const real = window.matchMedia;
const finger = (on) => { window.matchMedia = (q) => ({ matches: on && /pointer: coarse/.test(q), media: q, addEventListener() {}, removeEventListener() {} }); };
beforeEach(() => { URL.createObjectURL = vi.fn(() => 'blob:x'); URL.revokeObjectURL = vi.fn(); });
afterEach(() => { window.matchMedia = real; });

describe('PdfFrame', () => {
  it('draws the pages on a phone, from the file itself', async () => {
    finger(true);
    render(<PdfFrame blob={new Blob(['12345'])} title="Letter" />);
    expect((await screen.findByTestId('pages')).textContent).toBe('5 bytes');
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('keeps the browser viewer on a computer and lets the file go on close', () => {
    finger(false);
    const { unmount } = render(<PdfFrame blob={new Blob(['12345'])} title="Letter" hash="#toolbar=0" />);
    expect(screen.getByTitle('Letter').getAttribute('src')).toBe('blob:x#toolbar=0');
    unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:x');
  });
});
