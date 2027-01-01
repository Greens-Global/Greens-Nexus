// Mark Done in a basement (01/01/2027): with no signal a preventive ticket
// could not be finished at all, its photo could only come from the camera, and
// a photo that did not upload was thrown away.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

vi.mock('../msalInstance', () => ({ msalInstance: { getActiveAccount: () => null, getAllAccounts: () => [] }, msalReady: Promise.resolve() }));
const api = vi.hoisted(() => ({ finishMaintenanceWork: vi.fn(), getMyMaintenanceWork: vi.fn() }));
vi.mock('../api', () => ({ api, getActAsSessionId: () => null }));
const putObject = vi.hoisted(() => vi.fn());
vi.mock('../lib/storageUpload', () => ({ putObject }));
vi.mock('../lib/supabase', () => ({ supabase: { storage: { from: () => ({ getPublicUrl: (p) => ({ data: { publicUrl: `https://s/${p}` } }) }) } } }));
vi.mock('../lib/storageView', async (orig) => ({ ...(await orig()), toViewUrl: (u) => u }));
vi.mock('../lib/useIsMobile', () => ({ useIsMobile: () => true }));

const idb = await import('../lib/offline/idb');
const ob = await import('../lib/offline/outbox');
const { _setIdentity } = await import('../lib/offline/identity');
const { KIND, finishKind, finishWork, waitingDone } = await import('./maintenanceOffline');
const { default: FinishWork } = await import('./FinishWork');

let online = true;
const row = { id: 't1', codeLabel: 'Ticket #12', subject: 'HVAC Filter Change', preventive: true, checklist: [] };
const shot = (n = 'after.jpg') => new File(['x'], n, { type: 'image/jpeg' });
const library = () => document.querySelector('[data-photo-library]');

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  idb._resetDb(); ob._resetOutbox(); ob.registerKind(KIND, finishKind);
  _setIdentity({ email: 'tech@x.com' });
  online = true;
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online });
  URL.createObjectURL = () => 'blob:x'; URL.revokeObjectURL = () => {};
  putObject.mockReset().mockResolvedValue(); api.finishMaintenanceWork.mockReset().mockResolvedValue({});
});
afterEach(() => { cleanup(); ob._resetOutbox(); _setIdentity(undefined); });

describe('Mark Done on a phone', () => {
  it('with no signal keeps the note and a photo from the phone, and sends them once when it is back', async () => {
    online = false;
    render(<FinishWork row={row} onClose={() => {}} onDone={() => {}} />);
    expect(screen.getByRole('button', { name: 'Pick From This Phone' })).toBeTruthy();
    expect(library().hasAttribute('capture')).toBe(false);
    fireEvent.change(screen.getByPlaceholderText(/Replaced the filter/), { target: { value: 'Swapped the filter' } });
    fireEvent.change(library(), { target: { files: [shot()] } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Mark Done' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Mark Done' }));
    expect(await screen.findByText('Saved on This Phone')).toBeTruthy();
    expect(api.finishMaintenanceWork).not.toHaveBeenCalled();
    expect(Object.keys(await waitingDone())).toEqual(['t1']);
    online = true;
    await ob.flush({ manual: true });
    await ob.flush({ manual: true });
    expect(api.finishMaintenanceWork).toHaveBeenCalledTimes(1);
    const [id, body] = api.finishMaintenanceWork.mock.calls[0];
    expect(id).toBe('t1');
    expect(body).toMatchObject({ note: 'Swapped the filter' });
    expect(body.photos).toEqual([expect.stringMatching(/^https:\/\/s\/finished-.*\.jpg$/)]);
    expect(await waitingDone()).toEqual({});
  });

  it('a photo that is refused stays, with the reason and a Retry', async () => {
    putObject.mockRejectedValueOnce(Object.assign(new Error('mime type not allowed'), { status: 415 }));
    render(<FinishWork row={row} onClose={() => {}} onDone={() => {}} />);
    fireEvent.change(library(), { target: { files: [shot('wall.jpg')] } });
    expect(await screen.findByText(/wall\.jpg did not upload: mime type not allowed/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByAltText('wall.jpg')).toBeTruthy();
    expect(screen.queryByText(/did not upload/)).toBeNull();
  });

  it('a send whose answer was lost is not a second closing, and one somebody else closed says so', async () => {
    api.finishMaintenanceWork.mockRejectedValueOnce(Object.assign(new Error("Can't reach Nexus"), { isNetworkError: true }));
    const out = await finishWork(row, { note: 'x', photos: [], checklist: [] });
    const done = Object.assign(new Error('This ticket is already done.'), { status: 409 });
    api.finishMaintenanceWork.mockRejectedValue(done);
    await ob.flush({ manual: true });
    await waitFor(async () => expect((await ob.getEntry(out.queued.id)).state).toBe('sent'));
    online = false;
    const other = await finishWork({ ...row, id: 't2' }, { note: 'y', photos: [], checklist: [] });
    online = true;
    await ob.flush({ manual: true });
    expect(await ob.getEntry(other.queued.id)).toMatchObject({ state: 'failed', error: 'This ticket is already done.' });
  });
});
