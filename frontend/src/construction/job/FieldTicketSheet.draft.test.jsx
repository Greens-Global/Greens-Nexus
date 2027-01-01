// A Field Ticket the phone closed half written (01/01/2027): the words, the
// photos and the customer's signature were on the screen alone. Kept as it
// goes now, offered back, and gone once it is sent or thrown away.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

vi.mock('../../msalInstance', () => ({ msalInstance: { getActiveAccount: () => null, getAllAccounts: () => [] }, msalReady: Promise.resolve() }));
vi.mock('../../api', () => ({ getActAsSessionId: () => null, api: { createFieldTicket: vi.fn(async () => ({ id: 'x' })) } }));
vi.mock('../lib/upload', () => ({
  uploadConstructionMedia: vi.fn(async (file) => ({ error: null, payload: { url: `https://s/${file.name}` } })), validate: () => '', filesFromPaste: () => [],
}));
vi.mock('../../components/ESign', () => ({ SignaturePad: ({ onAdopt }) => <button onClick={() => onAdopt({ data: `data:image/png;base64,${btoa('sig')}`, typedName: 'Dana Owens' })}>Adopt</button> }));

const idb = await import('../../lib/offline/idb');
const ob = await import('../../lib/offline/outbox');
const { _setIdentity } = await import('../../lib/offline/identity');
const { api } = await import('../../api');
const { registerConstructionKinds } = await import('../constructionOffline');
const { default: FieldTicketSheet } = await import('./FieldTicketSheet');

const project = { id: 'j1', name: 'Gate Motor Repair', today: '2026-11-03' };
const kept = () => Object.keys(localStorage).filter((k) => k.startsWith('nexus.fieldDraft.'));
const draft = () => JSON.parse(localStorage.getItem(kept()[0]) || 'null');
const words = () => screen.getByLabelText('What Was Done');
const open = (extra = {}) => render(<FieldTicketSheet project={project} onClose={() => {}} onSent={() => {}} {...extra} />);
const fill = async () => {
  fireEvent.change(words(), { target: { value: 'Moved the gas line' } });
  fireEvent.change(document.querySelector('input[capture]'), { target: { files: [new File(['p'], 'p.jpg', { type: 'image/jpeg' })] } });
  fireEvent.click(screen.getByRole('button', { name: /Hand to Customer to Sign/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Adopt' }));
  await waitFor(() => { expect(draft().photos).toHaveLength(1); expect(draft().signature.blob).toBeTruthy(); });
};

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory(); localStorage.clear();
  idb._resetDb(); ob._resetOutbox(); registerConstructionKinds(); _setIdentity({ email: 'crew@x.com' }); api.createFieldTicket.mockClear();
  URL.createObjectURL = () => 'blob:x'; URL.revokeObjectURL = () => {};
});
afterEach(() => { cleanup(); ob._resetOutbox(); _setIdentity(undefined); });

describe('a field ticket the phone closed', () => {
  it('comes back with its words, photo and signature, and is sent as the same ticket', async () => {
    const first = open();
    await fill();
    const id = draft().id;
    first.unmount();

    const onSent = vi.fn();
    open({ onSent });
    expect(screen.getByText(/An unsent field ticket from .* is on this phone, signed\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Continue It' }));
    await waitFor(() => expect(words().value).toBe('Moved the gas line'));
    await waitFor(() => expect(screen.getByAltText('Customer signature')).toBeTruthy());
    expect(screen.getByAltText('Photo 1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Send Field Ticket/ }));
    await waitFor(() => expect(api.createFieldTicket).toHaveBeenCalledTimes(1));
    const body = api.createFieldTicket.mock.calls[0][1];
    expect(body).toMatchObject({ id, description: 'Moved the gas line', customer_name: 'Dana Owens', photo_urls: ['https://s/p.jpg'] });
    expect(body.signature_url).toMatch(/signature-/);
    await waitFor(() => expect(kept()).toEqual([]));
    await waitFor(async () => expect(await idb.getAll('blobs')).toEqual([]));
  });

  it('is never offered to the next person, and Start a New One throws it away', async () => {
    const first = open();
    await fill();
    first.unmount();
    _setIdentity({ email: 'next@x.com' });
    const second = open();
    expect(screen.queryByText(/An unsent field ticket/)).toBeNull();
    second.unmount();
    _setIdentity({ email: 'crew@x.com' });
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Start a New One' }));
    expect(words().value).toBe('');
    expect(kept()).toEqual([]);
    await waitFor(async () => expect(await idb.getAll('blobs')).toEqual([]));
  });
});
