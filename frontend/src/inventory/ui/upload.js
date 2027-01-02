// Item Management - Photo upload to Supabase storage and Ctrl+V clipboard paste.
// Moved out of views/InventoryManagement.jsx unchanged (items split, Nov 2 2026).
import { supabase } from '../../lib/supabase';
import { toViewUrl } from '../../lib/storageView';
import { preparePhoto } from '../../lib/preparePhoto';

// First image on a paste event (screenshot Ctrl+V) as an upload-ready File -
// wire onto photo modals so every upload spot also accepts a pasted image.
export function imageFromPaste(e) {
  for (const it of e.clipboardData?.items || []) {
    if (it.type && it.type.startsWith('image/')) {
      const blob = it.getAsFile();
      if (blob) return blob.name ? blob : new File([blob], `paste-${Date.now()}.png`, { type: blob.type || 'image/png' });
    }
  }
  return null;
}

export async function uploadToSupabase(picked, bucket, pickedPath) {
  if (!supabase) return { url: '', error: 'Supabase not configured' };
  // Over 10 MB or HEIC: made a JPEG that fits, here in the browser.
  const { file, error: unfit } = await preparePhoto(picked);
  if (unfit) return { url: '', error: unfit };
  const path = file === picked ? pickedPath : `${pickedPath.replace(/\.[a-z0-9]+$/i, '')}.jpg`;
  // cacheControl 1 year: paths are unique and files never change, so browsers
  // should cache them immutably instead of revalidating every page visit
  const { data: uploaded, error } = await supabase.storage.from(bucket).upload(path, file, { contentType: file.type, upsert: false, cacheControl: '31536000' });
  if (error || !uploaded) return { url: '', error: error?.message || 'Upload failed' };
  const { data: urlData } = supabase.storage.from(bucket).getPublicUrl(uploaded.path);
  return { url: toViewUrl(urlData.publicUrl), error: null };
}
