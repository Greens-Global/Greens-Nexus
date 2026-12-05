import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Filing that follows the record (Neil, 12/05/2026): a record lists the form
// entries linked to it, and a record opens its papers in Documents.

const getFormEntries = vi.fn();
vi.mock('../api', () => ({ api: { getFormEntries: (...a) => getFormEntries(...a), resolveRecords: vi.fn() } }));
let hasDocuments = true;
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ canAccessModule: (m) => (m === 'documents' ? hasDocuments : true) }) }));
vi.mock('../operations/facilityChoice', () => ({ openFacility: vi.fn() }));

const RecordForms = (await import('./RecordForms')).default;
const PapersLink = (await import('./PapersLink')).default;
const { takePendingOpen } = await import('../lib/pendingOpen');
const { PAPERS_KIND } = await import('../lib/papersAbout');

const entry = (id, over) => ({ id, title: 'Vehicle Check', status: 'submitted', submittedByName: 'Sam Rivera', submittedAt: '2026-12-01T21:14:00Z', ...over });

beforeEach(() => { hasDocuments = true; getFormEntries.mockReset(); });

describe('RecordForms', () => {
  it('lists the entries linked to an asset: title, who, the US date and the state in words', async () => {
    getFormEntries.mockResolvedValue({ items: [entry('e1'), entry('e2', { title: 'Brake Inspection', status: 'follow_up' })], total: 2 });
    render(<RecordForms refKey="property:truck-4" papers />);
    expect(await screen.findByText('Forms (2)')).toBeTruthy();
    expect(getFormEntries).toHaveBeenCalledWith({ asset: 'truck-4', page: 1 });
    expect(screen.getByText('Brake Inspection')).toBeTruthy();
    expect(screen.getByText('Needs Follow-Up')).toBeTruthy();
    expect(screen.getAllByText(/Sam Rivera, 12\/01\/2026/).length).toBe(2);
    const nav = vi.fn();
    window.addEventListener('nexus:navigate', nav);
    fireEvent.click(screen.getByTitle('Open "Brake Inspection"'));
    expect(nav.mock.calls[0][0].detail).toEqual({ view: 'documents', sub: 'documents-forms:entry:e2' });
    fireEvent.click(screen.getByRole('button', { name: 'See All in Documents' }));
    expect(takePendingOpen(PAPERS_KIND)).toBe('property:truck-4');
    window.removeEventListener('nexus:navigate', nav);
  });

  it('a ticket asks by ticket, shows five and says how many more', async () => {
    getFormEntries.mockResolvedValue({ items: Array.from({ length: 7 }, (_, i) => entry(`e${i}`, { title: `Form ${i}` })), total: 7 });
    render(<RecordForms refKey="ticket:t1" />);
    expect(await screen.findByText('Forms (7)')).toBeTruthy();
    expect(getFormEntries).toHaveBeenCalledWith({ ticket: 't1', page: 1 });
    expect(screen.queryByText('Form 5')).toBeNull();
    expect(screen.getByText(/and 2 more/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'See All in Documents' })).toBeNull();
  });

  it('draws nothing when there are none, when the read fails, or for a kind with no forms', async () => {
    getFormEntries.mockResolvedValue({ items: [], total: 0 });
    const a = render(<RecordForms refKey="ticket:t1" />);
    await waitFor(() => expect(getFormEntries).toHaveBeenCalled());
    expect(a.container.textContent).toBe('');
    getFormEntries.mockReset().mockRejectedValue(new Error('down'));
    const b = render(<RecordForms refKey="property:p1" />);
    await waitFor(() => expect(getFormEntries).toHaveBeenCalled());
    expect(b.container.textContent).toBe('');
    getFormEntries.mockReset();
    render(<RecordForms refKey="person:e1" />);
    expect(getFormEntries).not.toHaveBeenCalled();
  });
});

describe('PapersLink', () => {
  it('sends Documents the record, and is not there for someone without Documents', () => {
    const a = render(<PapersLink refKey="job:pa" />);
    fireEvent.click(screen.getByRole('button', { name: 'Open Its Papers in Documents' }));
    expect(takePendingOpen(PAPERS_KIND)).toBe('job:pa');
    a.unmount();
    hasDocuments = false;
    const b = render(<PapersLink refKey="job:pa" />);
    expect(b.container.textContent).toBe('');
    b.unmount();
    hasDocuments = true;
    expect(render(<PapersLink refKey="person:not a ref" />).container.textContent).toBe('');
  });
});
