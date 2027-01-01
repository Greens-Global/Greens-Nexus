// The field sheets' shared logic (Construction plan phase 5, 11/03/2026):
// opening a ticket from anywhere, the photo uploads (the private
// ticket-evidence bucket, Ctrl+V on a computer) and the form styles. Plain
// calls only, so the offline layer (feat/field-offline) can wrap them later.
import { useEffect, useRef, useState } from 'react';
import { filesFromPaste } from '../tasks/lib';
import { uploadFieldPhoto, noAnswer } from './maintenanceOffline';
import { isOffline } from '../lib/offline/store';
import { setPendingOpen } from '../lib/pendingOpen';

export const OVERDUE_COLOR = '#dc2626';

/** Open a ticket in the Tickets desk from anywhere (the bell's own path). */
export function openTicket(id) {
  setPendingOpen('ticket', id);
  window.dispatchEvent(new CustomEvent('nexus:navigate', { detail: { view: 'tickets' } }));
  window.dispatchEvent(new CustomEvent('nexus:open-ticket', { detail: { ticketId: id } }));
}

/**
 * Photos for a report or a finished job: { photos, busy, error, failed, add,
 * retry, drop, remove, onPaste }. Each upload goes to the private
 * ticket-evidence bucket (the canonical URL comes back through the viewer, as
 * everywhere). A photo that did not upload stays here with the reason and a
 * Retry - it used to be dropped, and a picture taken through the camera button
 * is nowhere else on the phone (01/01/2027). `hold`: with no signal it is kept
 * as a file ({ url: a preview, file }) for a screen that can send it later
 * through the outbox (FinishWork).
 */
export function usePhotos(prefix = 'field', { hold = false } = {}) {
  const [photos, setPhotos] = useState([]);   // [{ url, name, file? }]
  const [failed, setFailed] = useState([]);   // [{ id, file, name, why }]
  const [busy, setBusy] = useState(0);
  const made = useRef([]);
  useEffect(() => () => { made.current.forEach((u) => { try { URL.revokeObjectURL(u); } catch { /* gone */ } }); }, []);
  const keep = (f) => {
    const url = URL.createObjectURL(f);
    made.current.push(url);
    setPhotos((p) => [...p, { url, name: f.name || 'Photo', file: f }]);
  };
  const add = async (files) => {
    const list = Array.from(files || []).filter((f) => (f.type || '').startsWith('image/'));
    if (!list.length) return;
    setBusy((n) => n + list.length);
    for (const f of list) {
      try {
        if (hold && isOffline()) keep(f);
        else {
          const url = await uploadFieldPhoto(f, prefix);
          setPhotos((p) => [...p, { url, name: f.name || 'Photo' }]);
        }
      } catch (e) {
        if (hold && noAnswer(e)) keep(f);
        else setFailed((l) => [...l, { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, file: f, name: f.name || 'Photo', why: e?.message || 'try again' }]);
      }
      setBusy((n) => n - 1);
    }
  };
  const drop = (id) => setFailed((l) => l.filter((x) => x.id !== id));
  const retry = (x) => { drop(x.id); return add([x.file]); };
  const onPaste = (e) => { const f = filesFromPaste(e); if (f.length) { e.preventDefault(); add(f); } };
  return { photos, failed, busy: busy > 0, add, retry, drop, onPaste, remove: (url) => setPhotos((p) => p.filter((x) => x.url !== url)) };
}

export const field = { display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13, fontWeight: 600, color: 'var(--ink)' };
export const box = { width: '100%', boxSizing: 'border-box', padding: '10px 12px', borderRadius: 10, border: '1px solid var(--line)', background: 'var(--card)', color: 'var(--ink)', fontSize: 16, fontFamily: 'inherit' }; // type-ok: iOS zooms a field under 16px
