import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Neil, 12/09/2026: the job description may be reworded for one candidate at
// offer time - the role's own job description in Documents is never touched.
const para = (text) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const stored = { pages: [{ id: 'p1', json: { type: 'doc', content: [para('Opens the site at 9:00 AM.')] } }], header: null, footer: null };
const ctl = { reworded: false };
const saveOwnWording = vi.fn(() => Promise.resolve({ documents: [] }));
vi.mock('../../api', () => ({ api: {
  getOwnWording: () => Promise.resolve({ title: 'Job Description - Jane', content: stored, reworded: ctl.reworded, editable: true }),
  saveOwnWording: (...a) => saveOwnWording(...a),
} }));
vi.mock('../../tasks/components', () => ({
  Modal: ({ title, footer, children, onClose }) => (
    <div><h2>{title}</h2>{children}<footer>{typeof footer === 'function' ? footer(onClose) : footer}</footer></div>
  ),
}));
const { default: OwnWordingSheet, pagesOf, withPages } = await import('./OwnWordingSheet');

describe('the wording of one offer', () => {
  beforeEach(() => { saveOwnWording.mockClear(); ctl.reworded = false; });

  it('keeps the document\'s own shape: pages in, the same pages out with the new words', () => {
    expect(pagesOf(stored)).toEqual([stored.pages[0].json]);
    const next = { type: 'doc', content: [para('Opens the site at 7:00 AM.')] };
    expect(withPages(stored, [next])).toEqual({ ...stored, pages: [{ id: 'p1', json: next }] });
    // An older template is a bare document, and stays one.
    const bare = { type: 'doc', content: [para('Duties.')] };
    expect(pagesOf(bare)).toEqual([bare]);
    expect(withPages(bare, [next])).toEqual(next);
  });

  it('opens on the candidate\'s job description and saves nothing until something changed', async () => {
    render(<OwnWordingSheet eventId="e1" doc={{ documentId: 'd1', title: 'Job Description' }} firstName="Jane" onSaved={() => {}} onClose={() => {}} />);
    expect(await screen.findByText('Opens the site at 9:00 AM.')).toBeTruthy();
    expect(screen.getByText('Job Description For Jane')).toBeTruthy();
    expect(screen.getByText(/The template in Documents\s+stays as it is/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Save For This Candidate/ }).disabled).toBe(true);
    expect(screen.queryByText(/Use The Template's Wording/)).toBeNull();         // nothing reworded yet
  });

  it('a reworded one can be put back to the role\'s own wording', async () => {
    ctl.reworded = true;
    const onSaved = vi.fn();
    render(<OwnWordingSheet eventId="e1" doc={{ documentId: 'd1' }} firstName="Jane" onSaved={onSaved} onClose={() => {}} toastOk={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /Use The Template's Wording/ }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(saveOwnWording).toHaveBeenCalledWith('e1', 'd1', null);
  });
});
