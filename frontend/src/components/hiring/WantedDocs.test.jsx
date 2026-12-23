import React, { useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Documents We Need From Them (12/22/2026): one list to edit, one card for HR.
const api = vi.hoisted(() => ({ saveWantedDocs: vi.fn(() => Promise.resolve({})), hireFileUrl: vi.fn(), retryHireFiles: vi.fn(() => Promise.resolve({})),
  documentsWanted: vi.fn(), documentsWantedSave: vi.fn() }));
vi.mock('../../api', () => ({ api }));
const { default: WantedDocsCard, WantedDocsList, namedDocs } = await import('./WantedDocs');
const { default: DocumentsWantedSettings } = await import('../DocumentsWantedSettings');

const LICENSE = { id: 'dl', label: 'License', required: true, swap: true };

describe('Documents We Need From Them', () => {
  it('switches, removes and adds; an unnamed row is not sent', () => {
    let rows;
    const Host = () => { const [r, set] = useState([LICENSE, { id: 'c', label: 'Check', required: true }]); rows = r; return <WantedDocsList rows={r} onChange={set} />; };
    render(<Host />);
    fireEvent.change(screen.getByLabelText('License is'), { target: { value: 'no' } });
    fireEvent.click(screen.getByLabelText('Remove Check'));
    fireEvent.click(screen.getByText('Add Document'));
    expect(namedDocs(rows)).toEqual([{ ...LICENSE, required: false }]);
    fireEvent.change(screen.getByLabelText('Document 2'), { target: { value: 'Visa' } });
    expect(namedDocs(rows)[1]).toMatchObject({ label: 'Visa', required: true, swap: false });
  });

  it('the card says what came in and what did not reach Egnyte', async () => {
    const ev = { id: 'e', kind: 'hire', status: 'sent', documentsWanted: [{ ...LICENSE, state: 'another' },
      { id: 'c', label: 'Check', required: true, state: 'received', fileId: 'f', filing: 'failed', filingError: 'Egnyte is busy.' }] };
    render(<WantedDocsCard ev={ev} />);
    expect(screen.getByText('Will Show Another')).toBeTruthy();
    expect(screen.queryByText('Change List')).toBeNull();                    // sent: the list is closed
    fireEvent.click(screen.getByText('Retry Filing'));
    await waitFor(() => expect(api.retryHireFiles).toHaveBeenCalledWith('e'));
  });

  it('nothing asked and nothing to ask: no card', () => {
    const { container } = render(<WantedDocsCard ev={{ id: 'e', kind: 'separation', status: 'sent', documentsWanted: [] }} />);
    expect(container.innerHTML).toBe('');
  });

  it('Settings keeps a list per country and saves them together', async () => {
    api.documentsWanted.mockResolvedValue({ canEdit: true, lists: { US: [LICENSE], IN: [] } });
    api.documentsWantedSave.mockImplementation(lists => Promise.resolve({ canEdit: true, lists }));
    render(<DocumentsWantedSettings />);
    expect(await screen.findByText('United States')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('License is'), { target: { value: 'no' } });
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(api.documentsWantedSave).toHaveBeenCalledWith({ US: [{ ...LICENSE, required: false }], IN: [] }));
  });
});
