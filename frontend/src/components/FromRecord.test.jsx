import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// The From line (One Record Reference, 12/05/2026): the record a task was
// made from, named by the server for someone who may open it - and nothing
// at all for anyone else.
vi.mock('../api', () => ({ api: { resolveRecords: vi.fn() } }));

import { api } from '../api';
import FromRecord from './FromRecord';

beforeEach(() => { vi.clearAllMocks(); });

const frame = (body) => <div data-testid="row"><span>From</span>{body}</div>;

describe('FromRecord', () => {
  it('names the record and opens it', async () => {
    api.resolveRecords.mockResolvedValue({ records: { 'entry:en1': { kind: 'entry', id: 'en1', title: 'Vehicle Check', detail: 'Priya Shah · 12/03/2026' } } });
    const seen = [];
    const on = (e) => seen.push(e.detail);
    window.addEventListener('nexus:navigate', on);
    const onOpened = vi.fn();
    render(<FromRecord refKey="entry:en1" frame={frame} onOpened={onOpened} />);
    const btn = await screen.findByRole('button', { name: /Vehicle Check/ });
    expect(btn.textContent).toContain('Priya Shah · 12/03/2026');
    expect(api.resolveRecords).toHaveBeenCalledWith(['entry:en1']);
    fireEvent.click(btn);
    window.removeEventListener('nexus:navigate', on);
    expect(seen[0]).toMatchObject({ view: 'documents', sub: 'documents-forms:entry:en1' });
    expect(onOpened).toHaveBeenCalled();
  });

  it('draws nothing - no label either - for a record this person may not open', async () => {
    api.resolveRecords.mockResolvedValue({ records: { 'expense:mre1': null } });
    render(<FromRecord refKey="expense:mre1" frame={frame} />);
    await waitFor(() => expect(api.resolveRecords).toHaveBeenCalled());
    expect(screen.queryByTestId('row')).toBeNull();
  });

  it('draws nothing when the read fails, and never asks for something that is not a ref', async () => {
    api.resolveRecords.mockRejectedValue(new Error('down'));
    const { unmount } = render(<FromRecord refKey="kb:doc_1" frame={frame} />);
    await waitFor(() => expect(api.resolveRecords).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('row')).toBeNull();
    unmount();
    render(<FromRecord refKey="From the form" frame={frame} />);
    expect(api.resolveRecords).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('row')).toBeNull();
  });
});
