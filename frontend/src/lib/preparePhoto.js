// A phone's photo made fit to store (01/01/2027): an item's handover or return
// photo over 10 MB, or a HEIC from a phone that hands those over, was refused
// and the handover stopped there. It is drawn again in the browser as a JPEG of
// a size anybody needs (2560 px on the long side). A photo that already fits is
// never touched.
export const PHOTO_MAX_BYTES = 10 * 1024 * 1024;
const PLAIN = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
const isHeic = (f) => /^image\/hei[cf]/i.test(f.type || '') || (!f.type && /\.(heic|heif)$/i.test(f.name || ''));

async function decode(blob) {
  if (typeof createImageBitmap === 'function') {
    try { return await createImageBitmap(blob, { imageOrientation: 'from-image' }); } catch { /* an older browser, or a kind it only draws in an <img> */ }
  }
  const url = URL.createObjectURL(blob);
  try {
    return await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('not readable'));
      img.src = url;
    });
  } finally { URL.revokeObjectURL(url); }
}

async function draw(src, edge, quality) {
  const w = src.naturalWidth || src.width, h = src.naturalHeight || src.height;
  if (!w || !h) throw new Error('not readable');
  const scale = Math.min(1, edge / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';                 // a JPEG has no see-through
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
  if (!blob) throw new Error('not readable');
  return blob;
}

/** { file } ready to upload, or { error } in words the person can act on. */
export async function preparePhoto(file) {
  const heic = isHeic(file);
  if (!heic && !PLAIN.includes(file.type)) return { error: 'Only photos can be added here (JPEG, PNG, GIF, WebP or HEIC).' };
  if (!heic && file.size <= PHOTO_MAX_BYTES) return { file };
  const sizeMb = (file.size / 1024 / 1024).toFixed(1);
  try {
    let src;
    try { src = await decode(file); } catch (e) {
      if (!heic) throw e;
      // Only Apple's browsers open HEIC themselves.
      const made = await (await import('heic2any')).default({ blob: file, toType: 'image/jpeg', quality: 0.9 });
      src = await decode(Array.isArray(made) ? made[0] : made);
    }
    let out = await draw(src, 2560, 0.85);
    if (out.size > PHOTO_MAX_BYTES) out = await draw(src, 1600, 0.75);
    src.close?.();
    const name = `${(file.name || 'photo').replace(/\.[a-z0-9]+$/i, '')}.jpg`;
    return { file: new File([out], name, { type: 'image/jpeg', lastModified: file.lastModified }) };
  } catch {
    return { error: heic
      ? 'This phone could not convert that HEIC photo. Take it again with the camera set to Most Compatible (JPEG), or attach a screenshot of it.'
      : `That photo is ${sizeMb} MB and this browser could not make it smaller. The limit is 10 MB - take it again at a lower resolution, or attach a screenshot of it.` };
  }
}
