// The daily log sheet and its writes, with and without signal (12/29/2026).
// What these pin, each one a way a day's log used to be lost, doubled or stuck:
//   * a second Start for the same job and day with no signal opens the log
//     this phone already holds - it used to make a second, empty one whose
//     blank notes were sent over the first one's words;
//   * a photo whose answer was lost is uploaded ONCE and resent as the same
//     request under the same key; a Start whose answer was lost likewise;
//   * a log started offline that landed under another id (the server already
//     held the day's draft) is still written to from the open sheet;
//   * an edit carries only what changed and says which save it follows; when
//     somebody else saved since, the person chooses;
//   * after an offline Submit the sheet is locked - closing queues nothing;
//   * a sheet closed with nothing typed and nothing attached discards its draft;
//   * the signature starts as the person's People name, never the address;
//   * the sheet is a dialog and says in words what Submit still needs.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

vi.mock('../msalInstance', () => ({ msalInstance: { getActiveAccount: () => null, getAllAccounts: () => [] }, msalReady: Promise.resolve() }));
vi.mock('../api', () => ({
  getActAsSessionId: () => null,
  api: {
    startConstructionLog: vi.fn(), updateConstructionLog: vi.fn(), createConstructionMedia: vi.fn(),
    submitConstructionLogSigned: vi.fn(), getLogPrefill: vi.fn(), getConstructionMedia: vi.fn(async () => []),
    getConstructionLogs: vi.fn(), discardConstructionLog: vi.fn(async () => null), getPeopleDirectory: vi.fn(async () => []),
    deleteConstructionMedia: vi.fn(), removeConstructionMedia: vi.fn(),
  },
}));
let uploads = 0;
vi.mock('./lib/upload', () => ({
  uploadConstructionMedia: vi.fn(async (file) => { uploads += 1; return { error: null, payload: { kind: 'photo', url: `https://s/construction-media/construction/j1/up${uploads}-${file.name}`, mime_type: file.type, size_bytes: file.size, storage_path: `construction/j1/up${uploads}-${file.name}` } }; }),
  validate: () => '', kindOf: () => 'photo', filesFromPaste: () => [],
}));
let me = 'crew@greensglobal.com';
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ can: () => true, myEmail: me }) }));
vi.mock('../lib/offline/kinds', () => ({ loadKind: async () => { (await import('./constructionOffline')).registerConstructionKinds(); return true; } }));

const idb = await import('../lib/offline/idb');
const ob = await import('../lib/offline/outbox');
const store = await import('../lib/offline/store');
const status = await import('../lib/offline/status');
const { _setIdentity } = await import('../lib/offline/identity');
const { api } = await import('../api');
const co = await import('./constructionOffline');
const { default: DailyLogCapture } = await import('./DailyLogCapture');
const { DialogHost } = await import('../ui/dialog');

let online = true;
const project = { id: 'j1', name: 'Gate Motor Repair', today: '2026-11-03' };
const prefill = { date: '2026-11-03', weather: { text: 'Sunny', temperatureF: 68 }, crew: { count: 3, hours: 21 }, photos: [], punch: { done: [], verified: [] }, forms: [], suggestedDelays: [] };
const photo = (n) => new File([`bytes-${n}`], `${n}.jpg`, { type: 'image/jpeg' });
const lost = () => Object.assign(new Error('Failed to fetch'), { isNetworkError: true });
const serverLog = { id: 'srv-9', projectId: 'j1', logDate: '2026-11-03', status: 'draft', authorEmail: 'crew@greensglobal.com', notes: '', tags: [], delays: [], subs: [], modifiedAt: 'S0' };
const notesBox = () => screen.getByPlaceholderText(/Anything the photos do not show/i);
const closeBtn = () => screen.getAllByRole('button', { name: /Save and close|Save & Close/ })[0];

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory(); localStorage.clear();
  idb._resetDb(); ob._resetOutbox(); co.registerConstructionKinds(); status._resetStatus();
  uploads = 0; online = true; me = 'crew@greensglobal.com';
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online });
  _setIdentity({ email: 'crew@greensglobal.com' });
  vi.clearAllMocks();
  api.getConstructionMedia.mockImplementation(async () => []);
  api.getPeopleDirectory.mockImplementation(async () => []);
  api.discardConstructionLog.mockImplementation(async () => null);
});
afterEach(() => { cleanup(); ob._resetOutbox(); _setIdentity(undefined); });

describe('a second Start for the same job and day with no signal', () => {
  it('opens the log this phone already holds, with its words - never a second empty one', async () => {
    online = false;
    const log1 = await co.startLog(project, '2026-11-03', prefill);
    let closed = 0;
    const first = render(<DailyLogCapture log={log1} project={project} onClose={() => { closed += 1; }} onSubmitted={() => {}} />);
    fireEvent.change(notesBox(), { target: { value: 'Footings poured on the north side' } });
    fireEvent.click(closeBtn());
    await waitFor(() => expect(closed).toBe(1));
    first.unmount();

    // Daily Logs lists it while it waits, and Start opens the same one.
    expect((await co.localLogs('j1')).map((l) => [l.id, l.notes])).toEqual([[log1.id, 'Footings poured on the north side']]);
    const log2 = await co.startLog(project, '2026-11-03', prefill);
    expect(log2.id).toBe(log1.id);
    const again = render(<DailyLogCapture log={log2} project={project} onClose={() => { closed += 1; }} onSubmitted={() => {}} />);
    expect(notesBox().value).toBe('Footings poured on the north side');
    fireEvent.click(closeBtn());
    await waitFor(() => expect(closed).toBe(2));
    again.unmount();

    const patches = [];
    api.startConstructionLog.mockImplementation(async () => ({ id: 'srv-log-1', status: 'draft', modifiedAt: 'S1' }));
    api.updateConstructionLog.mockImplementation(async (id, patch) => { patches.push([id, patch.notes_raw]); return { modifiedAt: 'S2' }; });
    online = true;
    await ob.flush({ manual: true });
    await ob.flush({ manual: true });
    expect(api.startConstructionLog).toHaveBeenCalledTimes(1);
    expect(patches).toEqual([['srv-log-1', 'Footings poured on the north side']]);   // nothing blank goes after it
  });

  it("opens the person's own draft from the list this phone saved", async () => {
    await store.putCached('construction:logs:j1', [{ ...serverLog, notes: 'Morning: forms set' }, { ...serverLog, id: 'other', authorEmail: 'someone@greensglobal.com' }]);
    online = false;
    const log = await co.startLog(project, '2026-11-03', prefill);
    expect(log.id).toBe('srv-9');
    expect(log.notes).toBe('Morning: forms set');
    expect(await ob.listEntries()).toHaveLength(0);
  });

  it('a day that is owed starts as that day', async () => {
    api.startConstructionLog.mockImplementation(async (pid, body) => ({ id: body.id, logDate: body.log_date, status: 'draft' }));
    const log = await co.startLog(project, '2026-11-02', () => { throw new Error('the prefill is not read when the server answers'); });
    expect(log.logDate).toBe('2026-11-02');
    expect(api.startConstructionLog.mock.calls[0][1]).toEqual({ id: log.id, log_date: '2026-11-02' });
  });
});

describe('a send that got no answer', () => {
  it('a photo is uploaded once and goes again as the same request under the same key', async () => {
    const posts = [];
    api.createConstructionMedia
      .mockImplementationOnce(async (id, body, opts) => { posts.push({ id, url: body.url, key: opts?.headers?.['Idempotency-Key'] || null }); throw lost(); })
      .mockImplementation(async (id, body, opts) => { posts.push({ id, url: body.url, key: opts?.headers?.['Idempotency-Key'] || null }); return { id: 'm1', url: body.url, kind: 'photo' }; });
    render(<DailyLogCapture log={serverLog} project={project} onClose={() => {}} onSubmitted={() => {}} />);
    fireEvent.change(document.querySelector('input[accept="image/*"][capture="environment"]'), { target: { files: [photo('gate')] } });
    await waitFor(() => expect(posts.length).toBe(2));
    expect(uploads).toBe(1);
    expect(posts[0].key).toBeTruthy();
    expect(posts[1]).toEqual(posts[0]);
  });

  it('a Start goes again as the same request under the same key', async () => {
    const sent = [];
    api.startConstructionLog
      .mockImplementationOnce(async (pid, body, opts) => { sent.push({ key: opts.headers['Idempotency-Key'], body: JSON.stringify(body) }); throw lost(); })
      .mockImplementation(async (pid, body, opts) => { sent.push({ key: opts.headers['Idempotency-Key'], body: JSON.stringify(body) }); return { id: body.id, status: 'draft' }; });
    const log = await co.startLog(project, '2026-11-03', async () => prefill);
    expect(log.local).toBe(true);
    expect(log.weather).toBe('Sunny');                       // the sheet still opens drafted from the phone's copy
    await ob.flush({ manual: true });
    await waitFor(() => expect(sent.length).toBe(2));
    expect(sent[1]).toEqual(sent[0]);
  });
});

describe('a log started offline that landed under another id', () => {
  it('is still written to from the open sheet once there is signal', async () => {
    online = false;
    const log = await co.startLog(project, '2026-11-03', null);
    api.startConstructionLog.mockImplementation(async () => ({ id: 'srv-log-1', status: 'draft', modifiedAt: 'S1' }));   // the day's draft already existed
    online = true;
    await ob.flush({ manual: true });
    expect((await ob.getEntry(log.id)).state).toBe('sent');
    const calls = [];
    api.updateConstructionLog.mockImplementation(async (id, patch) => { calls.push([id, patch]); return { modifiedAt: 'S2' }; });
    const out = await co.saveLogPatch(log, { notes_raw: 'Poured the slab' }, { prevId: log.createEntryId });
    expect(out.result).toEqual({ modifiedAt: 'S2' });
    expect(calls).toEqual([['srv-log-1', { notes_raw: 'Poured the slab', expected_modified_at: 'S1' }]]);
  });
});

describe('an edit', () => {
  it('carries only what changed and the save it follows', async () => {
    api.updateConstructionLog.mockImplementation(async () => ({ modifiedAt: 'S1' }));
    let closed = 0;
    render(<DailyLogCapture log={{ ...serverLog, notes: 'Forms set', crewSize: 4, weather: 'Clear' }} project={project} onClose={() => { closed += 1; }} onSubmitted={() => {}} />);
    fireEvent.change(notesBox(), { target: { value: 'Forms set, rebar tied' } });
    fireEvent.click(closeBtn());
    await waitFor(() => expect(closed).toBe(1));
    expect(api.updateConstructionLog).toHaveBeenCalledTimes(1);
    expect(api.updateConstructionLog.mock.calls[0][1]).toEqual({ notes_raw: 'Forms set, rebar tied', expected_modified_at: 'S0' });
  });

  it("asks before saving over somebody else, and Keep Mine sends it again on top of the server's save", async () => {
    const bodies = [];
    api.updateConstructionLog
      .mockImplementationOnce(async (id, patch) => { bodies.push(patch); throw Object.assign(new Error('Someone else changed this log.'), { status: 409, body: { message: 'Someone else changed this log.', modifiedAt: 'S5', log: {} } }); })
      .mockImplementation(async (id, patch) => { bodies.push(patch); return { modifiedAt: 'S9' }; });
    let closed = 0;
    render(<><DailyLogCapture log={{ ...serverLog, notes: 'Forms set' }} project={project} onClose={() => { closed += 1; }} onSubmitted={() => {}} /><DialogHost /></>);
    fireEvent.change(notesBox(), { target: { value: 'Forms set and inspected' } });
    fireEvent.click(closeBtn());
    fireEvent.click(await screen.findByRole('button', { name: 'Keep Mine' }));
    await waitFor(() => expect(closed).toBe(1));
    expect(bodies).toEqual([
      { notes_raw: 'Forms set and inspected', expected_modified_at: 'S0' },
      { notes_raw: 'Forms set and inspected', expected_modified_at: 'S5' },
    ]);
  });

  it('a queued edit that meets a newer save is kept for Keep Mine, which resends it on that save', async () => {
    online = false;
    await co.saveLogPatch({ ...serverLog }, { notes_raw: 'Mine', expected_modified_at: 'S0' });
    const bodies = [];
    api.updateConstructionLog
      .mockImplementationOnce(async (id, patch) => { bodies.push(patch); throw Object.assign(new Error('Someone else changed this log.'), { status: 409, body: { message: 'Someone else changed this log.', modifiedAt: 'S5', log: { notes: 'Theirs' } } }); })
      .mockImplementation(async (id, patch) => { bodies.push(patch); return { modifiedAt: 'S6' }; });
    online = true;
    await ob.flush({ manual: true });
    const [entry] = await ob.listEntries();
    expect(entry.state).toBe('conflict');
    await ob.resolveConflict(entry.id, 'mine');
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]).toEqual({ notes_raw: 'Mine', expected_modified_at: 'S5' });
  });

  it('a log submitted since is refused in words and the sheet stays, with what was typed', async () => {
    api.updateConstructionLog.mockRejectedValue(Object.assign(new Error('This log has been submitted and can no longer be edited.'), { status: 409 }));
    const onClose = vi.fn();
    render(<DailyLogCapture log={{ ...serverLog, notes: 'Forms set' }} project={project} onClose={onClose} onSubmitted={() => {}} />);
    fireEvent.change(notesBox(), { target: { value: 'Late addition' } });
    fireEvent.click(closeBtn());
    expect(await screen.findByText(/can no longer be edited/)).toBeInTheDocument();
    expect(notesBox().value).toBe('Late addition');
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('after an offline Submit', () => {
  it('the sheet is locked: nothing more can be queued behind the Submit', async () => {
    online = false;
    const log = await co.startLog(project, '2026-11-03', prefill);
    const onClose = vi.fn();
    const onSubmitted = vi.fn();
    render(<DailyLogCapture log={log} project={project} onClose={onClose} onSubmitted={onSubmitted} />);
    fireEvent.change(notesBox(), { target: { value: 'Gate motor swapped' } });
    fireEvent.change(screen.getByLabelText('Sign With Your Name'), { target: { value: 'Crew Person' } });
    fireEvent.click(screen.getByRole('button', { name: /Submit/ }));
    await screen.findByText('Saved on This Phone');
    expect(screen.queryByRole('button', { name: /Submit/ })).toBeNull();
    expect(screen.queryByPlaceholderText(/Anything the photos do not show/i)).toBeNull();
    expect(screen.getByText('Gate motor swapped')).toBeInTheDocument();          // what was captured, read back
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(onSubmitted).toHaveBeenCalledTimes(1));
    expect(onClose).not.toHaveBeenCalled();
    const kinds = (await ob.listEntries()).map((e) => e.kind.replace('construction:', ''));
    expect(kinds).toEqual(['log-create', 'log-patch', 'log-submit']);
  });

  it('opened again while the Submit still waits, it is locked from the start', async () => {
    online = false;
    const log = await co.startLog(project, '2026-11-03', prefill);
    await co.saveLogPatch(log, { notes_raw: 'Gate motor swapped' });
    await co.submitLog(log, 'Crew Person');
    render(<DailyLogCapture log={(await co.localLogs('j1'))[0]} project={project} onClose={() => {}} onSubmitted={() => {}} />);
    expect(await screen.findByText('Saved on This Phone')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Submit/ })).toBeNull();
  });
});

describe('closing with nothing typed and nothing attached', () => {
  it("discards the server's draft", async () => {
    const onClose = vi.fn();
    render(<DailyLogCapture log={serverLog} project={project} onClose={onClose} onSubmitted={() => {}} />);
    await waitFor(() => expect(api.getConstructionMedia).toHaveBeenCalled());
    await screen.findByText(/Nothing attached yet/);
    await waitFor(() => expect(document.querySelector('[data-dl-status]').textContent).toMatch(/Add a photo or a note/));
    fireEvent.click(closeBtn());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(api.discardConstructionLog).toHaveBeenCalledWith('srv-9');
    expect(api.updateConstructionLog).not.toHaveBeenCalled();
  });

  it('drops a log only this phone held', async () => {
    online = false;
    const log = await co.startLog(project, '2026-11-03', prefill);
    const onClose = vi.fn();
    render(<DailyLogCapture log={log} project={project} onClose={onClose} onSubmitted={() => {}} />);
    fireEvent.click(closeBtn());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(await ob.listEntries()).toHaveLength(0);
    expect(api.discardConstructionLog).not.toHaveBeenCalled();
  });

  it('keeps a draft that already holds words or files', async () => {
    api.getConstructionMedia.mockImplementation(async () => [{ id: 'm1', kind: 'photo', url: 'https://s/x.jpg' }]);
    const onClose = vi.fn();
    render(<DailyLogCapture log={serverLog} project={project} onClose={onClose} onSubmitted={() => {}} />);
    await waitFor(() => expect(document.querySelector('[data-capture-item="m1"]')).toBeTruthy());
    fireEvent.click(closeBtn());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(api.discardConstructionLog).not.toHaveBeenCalled();
  });
});

describe('the sheet', () => {
  it('is a dialog, and says in words what Submit still needs', async () => {
    render(<DailyLogCapture log={serverLog} project={{ ...project, names: { 'crew@greensglobal.com': 'Marco Diaz' } }} onClose={() => {}} onSubmitted={() => {}} />);
    expect(screen.getByRole('dialog', { name: 'Daily Log' })).toBeInTheDocument();
    const say = document.querySelector('[data-dl-status]');
    expect(say.textContent).toBe('Add a photo or a note to submit');
    fireEvent.change(notesBox(), { target: { value: 'Poured' } });
    await waitFor(() => expect(say.textContent).toBe('Signing as Marco Diaz'));
    expect(screen.getByRole('button', { name: /Submit/ })).not.toBeDisabled();
    fireEvent.change(screen.getByLabelText('Sign With Your Name'), { target: { value: '' } });
    expect(say.textContent).toBe('Type your name at the bottom to sign');
    expect(screen.getByRole('button', { name: /Submit/ })).toBeDisabled();
  });

  it("signs with the person's People name from the directory, never one made from the address", async () => {
    me = 'mdiaz2@greensglobal.com';
    api.getPeopleDirectory.mockImplementation(async () => [{ email: 'mdiaz2@greensglobal.com', name: 'Marco Diaz' }]);
    render(<DailyLogCapture log={serverLog} project={project} onClose={() => {}} onSubmitted={() => {}} />);
    await waitFor(() => expect(screen.getByLabelText('Sign With Your Name').value).toBe('Marco Diaz'));
    cleanup();
    // Nobody by that address in People: the box is theirs to type.
    api.getPeopleDirectory.mockImplementation(async () => []);
    _setIdentity({ email: 'temp.worker@greensglobal.com' });
    me = 'temp.worker@greensglobal.com';
    render(<DailyLogCapture log={serverLog} project={project} onClose={() => {}} onSubmitted={() => {}} />);
    await waitFor(() => expect(api.getPeopleDirectory).toHaveBeenCalledTimes(2));
    expect(screen.getByLabelText('Sign With Your Name').value).toBe('');
  });

  it('says so when the files already on the log could not be read, and reads them again', async () => {
    api.getConstructionMedia.mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500 }));
    render(<DailyLogCapture log={serverLog} project={project} onClose={() => {}} onSubmitted={() => {}} />);
    expect(await screen.findByText(/could not be read/)).toBeInTheDocument();
    api.getConstructionMedia.mockImplementation(async () => [{ id: 'm1', kind: 'photo', url: 'https://s/x.jpg' }]);
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    await waitFor(() => expect(document.querySelector('[data-capture-item="m1"]')).toBeTruthy());
  });
});

// 01/01/2027: the phone closes the app with the log half written (the camera
// open, another app, a tapped notification) - it used to be on the screen alone.
describe('an app closed with the log half written', () => {
  const open = (log, extra = {}) => render(<DailyLogCapture log={log} project={project} onClose={() => {}} onSubmitted={() => {}} {...extra} />);
  const kept = () => Object.keys(localStorage).filter((k) => k.startsWith('nexus.fieldDraft.'));

  it('brings back what was typed, says so, and saves it on top of the save it was typed over', async () => {
    const first = open(serverLog);
    await waitFor(() => expect(screen.queryByText(/could not be read/)).toBeNull());
    fireEvent.change(notesBox(), { target: { value: 'Poured the slab' } });
    fireEvent.change(screen.getByLabelText('Crew Size'), { target: { value: '6' } });
    await waitFor(() => expect(kept()).toHaveLength(1));
    first.unmount();                                                        // gone, nothing saved
    expect(api.updateConstructionLog).not.toHaveBeenCalled();

    let closed = 0;
    open({ ...serverLog, modifiedAt: 'LATER' }, { onClose: () => { closed += 1; } });      // somebody saved it since
    expect(await screen.findByText(/What you typed on this phone .* is back\./)).toBeTruthy();
    expect(notesBox().value).toBe('Poured the slab');
    expect(screen.getByLabelText('Crew Size').value).toBe('6');
    api.updateConstructionLog.mockResolvedValue({ modifiedAt: 'S3' });
    fireEvent.click(closeBtn());
    await waitFor(() => expect(closed).toBe(1));
    expect(api.updateConstructionLog.mock.calls[0][1]).toMatchObject({ notes_raw: 'Poured the slab', crew_size: 6, expected_modified_at: serverLog.modifiedAt });
    expect(kept()).toEqual([]);
  });

  it('keeps nothing once the log is sent, and never shows one person\'s words to the next', async () => {
    const first = open(serverLog);
    fireEvent.change(notesBox(), { target: { value: 'Mine' } });
    await waitFor(() => expect(kept()).toHaveLength(1));
    first.unmount();
    _setIdentity({ email: 'next@greensglobal.com' });
    const second = open(serverLog);
    await new Promise((r) => setTimeout(r, 40));
    expect(notesBox().value).not.toBe('Mine');
    second.unmount();
    _setIdentity({ email: 'crew@greensglobal.com' });
    api.updateConstructionLog.mockResolvedValue({ modifiedAt: 'S3' });
    api.submitConstructionLogSigned.mockResolvedValue({ status: 'submitted' });
    let sent = 0;
    open(serverLog, { onSubmitted: () => { sent += 1; } });
    await waitFor(() => expect(notesBox().value).toBe('Mine'));
    fireEvent.change(screen.getByLabelText('Sign With Your Name'), { target: { value: 'Crew Person' } });
    fireEvent.click(screen.getByRole('button', { name: /Submit/ }));
    await waitFor(() => expect(sent).toBe(1), { timeout: 4000 });
    expect(kept()).toEqual([]);
  });
});
