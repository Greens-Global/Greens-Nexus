import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// A handover photo over 10 MB, or a HEIC, was refused and the handover stopped
// there (01/01/2027). It is made a JPEG that fits, in the browser.
const upload = vi.hoisted(() => vi.fn(async (path) => ({ data: { path }, error: null })));
vi.mock('../../lib/supabase', () => ({ supabase: { storage: { from: () => ({ upload, getPublicUrl: (p) => ({ data: { publicUrl: `https://s/${p}` } }) }) } } }));
vi.mock('../../lib/storageView', () => ({ toViewUrl: (u) => u }));
const heic2any = vi.hoisted(() => vi.fn());
vi.mock('heic2any', () => ({ default: heic2any }));
const { uploadToSupabase } = await import('./upload');

const MB = 1024 * 1024;
const photo = (size, type = 'image/jpeg', name = 'gate.jpeg') => { const f = new File(['x'], name, { type }); Object.defineProperty(f, 'size', { value: size }); return f; };
const real = { bitmap: globalThis.createImageBitmap, ctx: HTMLCanvasElement.prototype.getContext, blob: HTMLCanvasElement.prototype.toBlob };
let drawn;
beforeEach(() => {
  upload.mockClear(); heic2any.mockReset(); drawn = null;
  globalThis.createImageBitmap = vi.fn(async () => ({ width: 8000, height: 6000, close() {} }));
  HTMLCanvasElement.prototype.getContext = () => ({ fillRect() {}, drawImage() {} });
  HTMLCanvasElement.prototype.toBlob = function toBlob(cb, type) { drawn = [this.width, this.height]; cb(new Blob(['small'], { type })); };
});
afterEach(() => {
  globalThis.createImageBitmap = real.bitmap;
  HTMLCanvasElement.prototype.getContext = real.ctx; HTMLCanvasElement.prototype.toBlob = real.blob;
});

describe('uploadToSupabase', () => {
  it('leaves a photo that fits exactly as it is', async () => {
    const f = photo(4 * MB);
    expect(await uploadToSupabase(f, 'checkout-photos', 'c/gate.jpeg')).toEqual({ url: 'https://s/c/gate.jpeg', error: null });
    expect(upload.mock.calls[0][1]).toBe(f);
  });

  it('makes one over 10 MB smaller and stores it as a JPEG', async () => {
    expect((await uploadToSupabase(photo(18 * MB, 'image/png', 'gate.png'), 'checkout-photos', 'c/gate.png')).url).toBe('https://s/c/gate.jpg');
    expect(drawn).toEqual([2560, 1920]);
    expect(upload.mock.calls[0][1]).toMatchObject({ type: 'image/jpeg', name: 'gate.jpg' });
  });

  it('converts a HEIC the browser cannot open itself', async () => {
    globalThis.createImageBitmap = vi.fn(async (b) => { if (b.type !== 'image/jpeg') throw new Error('no'); return { width: 100, height: 50 }; });
    const img = globalThis.Image; globalThis.Image = class { set src(_) { setTimeout(() => this.onerror(), 0); } };
    URL.createObjectURL = () => 'blob:x'; URL.revokeObjectURL = () => {};
    heic2any.mockResolvedValue(new Blob(['j'], { type: 'image/jpeg' }));
    expect((await uploadToSupabase(photo(2 * MB, 'image/heic', 'IMG_1.HEIC'), 'return-photos', 'left/1.heic')).url).toBe('https://s/left/1.jpg');
    // And says what to do when nothing here can.
    heic2any.mockRejectedValue(new Error('no'));
    const no = await uploadToSupabase(photo(2 * MB, 'image/heic', 'IMG_1.HEIC'), 'return-photos', 'left/1.heic');
    expect(no.url).toBe('');
    expect(no.error).toMatch(/could not convert that HEIC photo/);
    globalThis.Image = img;
  });

  it('still refuses what is not a photo', async () => {
    expect((await uploadToSupabase(photo(1, 'application/pdf', 'a.pdf'), 'b', 'a.pdf')).error).toMatch(/Only photos/);
    expect(upload).not.toHaveBeenCalled();
  });
});
