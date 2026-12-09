import { supabase } from '../../lib/supabase';
import { uploadSigned } from '../../lib/signedUpload';
import { toViewUrl } from '../../lib/storageView';

// Single storage bucket for all Investor Relations files (subscription docs,
// K-1s, PPMs, notices). Paths namespace the content, e.g. commitments/<fundId>/…
export const IR_BUCKET = 'ir-documents';

// PDF / Word / Excel / images by default - callers can pass their own list.
export const DEFAULT_ALLOWED_TYPES = [
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'image/jpeg', 'image/png', 'image/gif', 'image/webp',
];

const MAX_BYTES = 25 * 1024 * 1024;

export function safeFileName(name) {
  return String(name || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');
}

// Same contract as the InventoryManagement.jsx helper: resolves { url, error }.
export async function uploadToSupabase(file, bucket, path, allowedTypes = DEFAULT_ALLOWED_TYPES) {
  if (!supabase) return { url: '', error: 'Supabase not configured' };
  if (allowedTypes && allowedTypes.length && !allowedTypes.includes(file.type)) {
    return { url: '', error: 'File type not allowed - use PDF, Word, Excel, or an image' };
  }
  if (file.size > MAX_BYTES) return { url: '', error: 'File must be under 25 MB' };
  // A signed upload (lib/signedUpload.js): cached 1 year, paths are unique.
  try {
    const { publicUrl } = await uploadSigned(bucket, path, file);
    return { url: toViewUrl(publicUrl), error: null };
  } catch (e) {
    return { url: '', error: e?.message || 'Upload failed' };
  }
}
