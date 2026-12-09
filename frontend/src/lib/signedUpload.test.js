import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Every browser upload asks the API for a one-time token for its one path
// (POST /storage/upload-url) and uploads with it - never with the anon key alone.
const state = { client: null, signed: [], uploads: [], link: null, signError: null, uploadError: null };
vi.mock('./supabase', () => ({
  get supabase() { return state.client; },
  supabaseUrl: 'https://proj.supabase.co',
  supabaseAnonKey: 'anon',
}));
vi.mock('../api', () => ({
  api: {
    storageUploadUrl: vi.fn(async (bucket, path, contentType, size) => {
      state.signed.push({ bucket, path, contentType, size });
      if (state.signError) throw state.signError;
      return state.link || { bucket, path, token: 'TOK', contentType };
    }),
  },
}));

const fakeClient = () => ({
  storage: {
    from: (bucket) => ({
      upload: () => { throw new Error('never the anon-key upload'); },
      uploadToSignedUrl: async (path, token, body, opts) => {
        state.uploads.push({ bucket, path, token, type: body.type, opts });
        return state.uploadError ? { data: null, error: state.uploadError } : { data: { path }, error: null };
      },
      getPublicUrl: (path) => ({ data: { publicUrl: `https://proj.supabase.co/storage/v1/object/public/${bucket}/${path}` } }),
    }),
  },
});

describe('uploadSigned', () => {
  beforeEach(() => {
    Object.assign(state, { client: fakeClient(), signed: [], uploads: [], link: null, signError: null, uploadError: null });
  });

  it('asks the API to sign the path, uploads with the token and returns the canonical URL', async () => {
    const { uploadSigned } = await import('./signedUpload.js');
    const file = new File(['abc'], 'shot.png', { type: 'image/png' });
    const out = await uploadSigned('ticket-evidence', 'image-1-ab.png', file);
    expect(state.signed).toEqual([{ bucket: 'ticket-evidence', path: 'image-1-ab.png', contentType: 'image/png', size: 3 }]);
    expect(state.uploads[0]).toMatchObject({ bucket: 'ticket-evidence', path: 'image-1-ab.png', token: 'TOK', type: 'image/png' });
    expect(state.uploads[0].opts).toMatchObject({ cacheControl: '31536000', upsert: false, contentType: 'image/png' });
    expect(out).toEqual({ path: 'image-1-ab.png', publicUrl: 'https://proj.supabase.co/storage/v1/object/public/ticket-evidence/image-1-ab.png' });
  });

  it('sends HTML, SVG and script as a plain download, and types a typeless file by its extension', async () => {
    const { uploadSigned, uploadType } = await import('./signedUpload.js');
    await uploadSigned('task-files', 'tasks/1-a.svg', new File(['<svg/>'], 'a.svg', { type: 'image/svg+xml' }));
    expect(state.signed[0].contentType).toBe('application/octet-stream');
    expect(state.uploads[0].type).toBe('application/octet-stream');
    expect(uploadType(new File(['x'], 'clip.MOV', { type: '' }))).toBe('video/quicktime');
    expect(uploadType(new File(['x'], 'noext', { type: '' }))).toBe('application/octet-stream');
    expect(uploadType(new File(['x'], 'a.html', { type: 'text/html' }))).toBe('application/octet-stream');
  });

  it('passes the API refusal through with its status and uploads nothing', async () => {
    const { uploadSigned } = await import('./signedUpload.js');
    state.signError = Object.assign(new Error("That file path is not allowed"), { status: 400 });
    await expect(uploadSigned('task-files', 'x/../y.png', new File(['a'], 'y.png', { type: 'image/png' })))
      .rejects.toMatchObject({ status: 400, message: 'That file path is not allowed' });
    expect(state.uploads).toHaveLength(0);
  });

  it('a storage refusal carries its status; no answer is a network error (the outbox waits)', async () => {
    const { uploadSigned } = await import('./signedUpload.js');
    state.uploadError = { message: 'The resource already exists', statusCode: '409' };
    await expect(uploadSigned('task-files', 'tasks/a.png', new File(['a'], 'a.png', { type: 'image/png' })))
      .rejects.toMatchObject({ status: 409 });
    state.uploadError = { message: 'Failed to fetch' };
    await expect(uploadSigned('task-files', 'tasks/a.png', new File(['a'], 'a.png', { type: 'image/png' })))
      .rejects.toMatchObject({ isNetworkError: true });
  });

  it('refuses with no storage configured, without asking the API', async () => {
    const { uploadSigned } = await import('./signedUpload.js');
    state.client = null;
    await expect(uploadSigned('task-files', 'tasks/a.png', new File(['a'], 'a.png'))).rejects.toThrow(/not configured/);
    expect(state.signed).toHaveLength(0);
  });

  describe('with progress', () => {
    let sent;
    const RealXHR = globalThis.XMLHttpRequest;
    beforeEach(() => {
      sent = [];
      globalThis.XMLHttpRequest = class {
        constructor() { this.headers = {}; this.upload = {}; }
        open(method, url) { this.method = method; this.url = url; }
        setRequestHeader(k, v) { this.headers[k] = v; }
        send(body) {
          sent.push(this);
          this.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 2 });
          this.status = 200; this.body = body; this.onload();
        }
      };
    });
    afterEach(() => { globalThis.XMLHttpRequest = RealXHR; });

    it('PUTs to the signed endpoint with the token and reports progress', async () => {
      const { uploadSigned } = await import('./signedUpload.js');
      const seen = [];
      const out = await uploadSigned('task-files', 'notes/1-a.webm', new File(['ab'], 'a.webm', { type: 'video/webm' }), { onProgress: (p) => seen.push(p) });
      expect(sent[0].method).toBe('PUT');
      expect(sent[0].url).toBe('https://proj.supabase.co/storage/v1/object/upload/sign/task-files/notes/1-a.webm?token=TOK');
      expect(sent[0].headers).toMatchObject({ 'x-upsert': 'false', 'content-type': 'video/webm', 'cache-control': 'max-age=31536000' });
      expect(seen).toEqual([0.5]);
      expect(out.publicUrl).toBe('https://proj.supabase.co/storage/v1/object/public/task-files/notes/1-a.webm');
    });
  });
});
