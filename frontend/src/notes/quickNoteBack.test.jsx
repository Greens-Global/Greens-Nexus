// Quick Note on a phone (phone review, 01/01/2027): Back closes the note, not
// the screen under it, which stays still meanwhile.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import { __resetBackToClose } from '../lib/useBackToClose';

vi.mock('../api', () => ({ api: { noteDaily: vi.fn(async () => ({ note: null })), noteGet: vi.fn(), noteCreate: vi.fn(), noteUpdate: vi.fn(), getPeopleDirectory: vi.fn(async () => []) } }));
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ myEmail: 'me@x.com' }) }));
vi.mock('./NoteEditor', () => ({ default: () => <div>editor</div> }));
import QuickNoteButton from './QuickNoteButton';
import { MediaViewer } from './noteMedia';

const before = window.matchMedia;
beforeEach(async () => {
  await new Promise((r) => setTimeout(r, 20));   // the last test's history step lands first
  __resetBackToClose();
  window.scrollTo = vi.fn();
  window.matchMedia = (q) => ({ matches: /max-width|coarse/.test(q), media: q, addEventListener() {}, removeEventListener() {} });
  window.history.replaceState({ depth: 1 }, '', '/tickets');
});
afterEach(() => { window.matchMedia = before; });

it('Back from a photo in a note closes the photo', async () => {
  const onClose = vi.fn();
  render(<MediaViewer items={[{ kind: 'image', src: 'https://x/a.png', alt: 'gate' }]} onClose={onClose} />);
  await act(async () => { window.history.back(); await new Promise((r) => setTimeout(r, 60)); });
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(window.location.pathname).toBe('/tickets');
});

describe('Quick Note on a phone', () => {
  it('closes on Back and leaves the screen where it was', async () => {
    render(<QuickNoteButton />);
    act(() => { window.dispatchEvent(new CustomEvent('nexus:quick-note')); });
    expect(await screen.findByRole('dialog', { name: 'Quick Note' })).toBeTruthy();
    await waitFor(() => expect(document.body.style.overflow).toBe('hidden'));
    await act(async () => { window.history.back(); await new Promise((r) => setTimeout(r, 60)); });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Quick Note' })).toBeNull());
    expect(window.location.pathname).toBe('/tickets');
    expect(window.history.state).toEqual({ depth: 1 });
    expect(document.body.style.overflow).toBe('');
  });
});
