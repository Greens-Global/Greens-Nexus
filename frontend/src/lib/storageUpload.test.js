import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// One object to storage that never hangs (01/01/2027): a signal that died
// without the phone noticing used to hold a form's Send and the whole outbox.
vi.mock('./supabase', () => ({ supabaseUrl: 'https://p.supabase.co', supabaseAnonKey: 'k' }));
const { putObject, STALL_MS } = await import('./storageUpload');

let xhr;
class FakeXhr {
  constructor() { xhr = this; this.upload = {}; this.headers = {}; }
  open(m, url) { this.url = url; }
  setRequestHeader(k, v) { this.headers[k] = v; }
  send(f) { this.sent = f; }
  abort() { this.aborted = true; this.onabort?.(); }
}
const file = new File(['abc'], 'a.jpg', { type: 'image/jpeg' });
const real = globalThis.XMLHttpRequest;
beforeEach(() => { vi.useFakeTimers(); globalThis.XMLHttpRequest = FakeXhr; });
afterEach(() => { vi.useRealTimers(); globalThis.XMLHttpRequest = real; });

describe('putObject', () => {
  it('gives up as "no answer" once no bytes have moved for a while', async () => {
    const p = putObject({ bucket: 'task-files', path: 'x/a.jpg', file });
    const out = expect(p).rejects.toMatchObject({ isNetworkError: true });
    await vi.advanceTimersByTimeAsync(STALL_MS + 1);
    await out;
    expect(xhr.aborted).toBe(true);
    expect(xhr.url).toBe('https://p.supabase.co/storage/v1/object/task-files/x/a.jpg');
  });

  it('never cuts off a slow upload that keeps moving', async () => {
    const seen = [];
    const p = putObject({ bucket: 'b', path: 'x', file, onProgress: (v) => seen.push(v) });
    for (let i = 1; i <= 5; i += 1) {
      await vi.advanceTimersByTimeAsync(STALL_MS - 1000);
      xhr.upload.onprogress({ lengthComputable: true, loaded: i, total: 5 });
    }
    xhr.status = 200; xhr.onload();
    await expect(p).resolves.toBeUndefined();
    expect(seen).toEqual([0.2, 0.4, 0.6, 0.8, 1]);
    expect(xhr.aborted).toBeUndefined();
  });

  it('a refusal carries its status and the storage\'s words; Cancel says it was canceled', async () => {
    const no = putObject({ bucket: 'b', path: 'x', file });
    xhr.status = 400; xhr.responseText = JSON.stringify({ statusCode: '404', message: 'Bucket not found' }); xhr.onload();
    await expect(no).rejects.toMatchObject({ status: 400, statusCode: '404', message: 'Bucket not found' });
    const ctrl = new AbortController();
    const p = putObject({ bucket: 'b', path: 'x', file, signal: ctrl.signal });
    ctrl.abort();
    await expect(p).rejects.toMatchObject({ cancelled: true });
    expect(xhr.aborted).toBe(true);
  });
});
