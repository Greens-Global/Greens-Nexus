import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Pages are put in order with Move Up / Move Down too: a finger cannot drag a
// thumbnail (phone review, 01/01/2027).
vi.mock('../api', () => ({ api: {} }));
vi.mock('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url', () => ({ default: 'worker.js' }));
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  GlobalWorkerOptions: {},
  getDocument: () => ({ promise: Promise.resolve({
    numPages: 3,
    getPage: async (n) => ({ view: [0, 0, 100 * n, 200], rotate: 0, getViewport: () => ({ width: 1, height: 1 }), render: () => ({ promise: Promise.resolve() }),
      getTextContent: async () => ({ items: [] }) }),
  }) }),
}));
const { PdfEditor } = await import('./PdfEditor');

describe('PdfEditor - page order', () => {
  it('moves a page up and down without a drag', async () => {
    HTMLCanvasElement.prototype.getContext = () => ({});
    HTMLCanvasElement.prototype.toDataURL = () => 'data:image/png;base64,x';
    const file = { name: 'a.pdf', arrayBuffer: async () => new ArrayBuffer(8) };
    render(<PdfEditor file={file} fileName="a.pdf" onSave={vi.fn()} onClose={vi.fn()} toastErr={vi.fn()} />);
    await screen.findByRole('button', { name: 'Move page 3 up' });
    // Each page here is 100 wider than the last, so its shape says which one it is.
    const order = () => [...document.querySelectorAll('[draggable="true"]')].map((el) => el.firstChild.style.aspectRatio.split(' ')[0]);
    expect(order()).toEqual(['100', '200', '300']);
    expect(screen.getByRole('button', { name: 'Move page 1 up' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Move page 3 up' }));
    await waitFor(() => expect(order()).toEqual(['100', '300', '200']));
    fireEvent.click(screen.getByRole('button', { name: 'Move page 1 down' }));
    await waitFor(() => expect(order()).toEqual(['300', '100', '200']));
  });
});
