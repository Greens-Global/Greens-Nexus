// Asset "Media" card: a collapsible section showing an asset's photo(s), with an inline edit
// mode for uploading/removing pictures, and a fullscreen click-to-zoom lightbox.
//
// Supports the legacy single `image` field as well as the newer `images` array - reads whichever
// is present, always writes back through `images` via onSave.

import { useState, useEffect, useRef } from 'react';
import { ChevronDown, Upload, X } from 'lucide-react';
import { Card } from '../shared/Card.jsx';
import { storeAssetImage } from '../../lib/upload.js';
import { editGuard } from '../../lib/editGuard.js';

const THUMB_STYLE = {
  width: 132,
  height: 96,
  objectFit: 'cover',
  borderRadius: 8,
  border: '1px solid var(--border-color)',
  display: 'block',
};

/**
 * @param p        the asset record (reads p.images / p.image, p.name)
 * @param n        badge number shown next to the "Media" title (e.g. section index), or null to omit
 * @param onSave   (images: string[]) => void - called with the full new image list on Save
 */
export function PhotoGallery({ p, n: _n, onSave }) {   // eslint-disable-line no-unused-vars
  const currentImages = p.images && p.images.length ? p.images : p.image ? [p.image] : [];
  // One photo is the title's own photo again, so it starts folded (12/27/2026).
  const [expanded, setExpanded] = useState(currentImages.length !== 1);
  const [editing, setEditing] = useState(false);
  const [draftImages, setDraftImages] = useState([]);
  const [lightbox, setLightbox] = useState(null);
  // The lightbox is a dialog: Escape and the Close button shut it, focus goes to
  // Close while it is open and back to the thumbnail that opened it after.
  const closeRef = useRef(null);
  const triggerRef = useRef(null);
  const openLightbox = (src, e) => { triggerRef.current = e.currentTarget; setLightbox(src); };
  const closeLightbox = () => {
    setLightbox(null);
    const back = triggerRef.current;
    triggerRef.current = null;
    back?.focus?.();
  };
  useEffect(() => {
    if (!lightbox) return undefined;
    closeRef.current?.focus();
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeLightbox(); } };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lightbox]);
  // A thumbnail opens the lightbox: a real button while viewing (keyboard
  // reachable), the bare picture while editing (the red X is the only action).
  const zoomable = (src, label, node, radius) => (editing ? node : (
    <button type="button" onClick={(e) => openLightbox(src, e)} aria-label={label}
      style={{ display: 'block', width: '100%', padding: 0, border: 'none', background: 'none', cursor: 'zoom-in', borderRadius: radius, fontFamily: 'inherit' }}>
      {node}
    </button>
  ));
  // Feedback when an added file can't be used. The old silent skip meant an
  // unsupported picture (iPhone HEIC is the classic) just... didn't appear,
  // with no clue why - "I added an image and it's still not showing" (Aarav,
  // Sep 3). Cleared on the next successful add, save, or cancel.
  const [skipNote, setSkipNote] = useState('');
  // Pictures still on their way up: Save waits for them (a Save pressed early used to drop them).
  const [uploading, setUploading] = useState(0);
  const draftNow = useRef([]);              // the draft as it is now, for an upload that lands late
  const onTheWay = useRef(Promise.resolve());
  const putDraft = (next) => { draftNow.current = typeof next === 'function' ? next(draftNow.current) : next; setDraftImages(draftNow.current); };

  const startEdit = (e) => {
    e.stopPropagation();
    putDraft(currentImages);
    setSkipNote('');
    setEditing(true);
    setExpanded(true);
  };

  const addFiles = (files) => {
    setUploading((n) => n + 1);
    const run = storeFiles(files).finally(() => setUploading((n) => n - 1));
    onTheWay.current = Promise.all([onTheWay.current, run]);
    return run;
  };
  const storeFiles = async (files) => {
    const resized = [];
    let skipped = 0;
    for (const file of files) {
      if (file.type.startsWith('image/')) {
        try {
          resized.push(await storeAssetImage(file, p.id));
        } catch {
          skipped += 1; // unreadable/unsupported image - counted, never silent
        }
      } else {
        skipped += 1;   // not an image at all (PDF, video, ...)
      }
    }
    if (resized.length) putDraft((prev) => [...prev, ...resized]);
    setSkipNote(skipped
      ? `${skipped} file${skipped === 1 ? '' : 's'} couldn't be read - use a JPG or PNG (iPhone HEIC photos aren't supported)`
      : '');
  };

  const handleUpload = async (e) => {
    await addFiles([...(e.target.files || [])]);
    e.target.value = '';
  };

  const handlePaste = (e) => {
    const list = e.clipboardData?.items || [];
    for (const it of list) {
      if (it.type && it.type.startsWith('image/')) {
        const blob = it.getAsFile();
        if (blob) {
          e.preventDefault();
          addFiles([blob.name ? blob : new File([blob], `paste-${Date.now()}.png`, { type: blob.type || 'image/png' })]);
          return;
        }
      }
    }
  };

  // While editing, catch Ctrl+V anywhere on the page. The old onPaste sat on
  // the upload row and only fired when that row had focus, so pasting right
  // after opening Edit (the natural move) silently did nothing.
  useEffect(() => {
    if (!editing) return;
    document.addEventListener('paste', handlePaste);
    return () => document.removeEventListener('paste', handlePaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  const images = editing ? draftImages : currentImages;
  const changed = editing && (uploading > 0 || JSON.stringify(draftImages) !== JSON.stringify(currentImages));
  const close = () => { setEditing(false); putDraft([]); setSkipNote(''); };
  // Leaving with unsaved photos asks, like the spec sheet (lib/editGuard.js). Saved from there
  // while one is still uploading, the save goes in once it has landed - on this asset.
  const holdNow = useRef(null);
  useEffect(() => {
    holdNow.current = {
      save: () => { const id = p.id; onTheWay.current.then(() => onSave(draftNow.current, id)); setEditing(false); setSkipNote(''); },
      cancel: close,
    };
  });
  useEffect(() => (changed ? editGuard.hold('photos', { save: () => holdNow.current.save(), cancel: () => holdNow.current.cancel() }) : undefined), [changed]);

  return (
    <Card>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 9,
          marginBottom: expanded ? 14 : 0,
          paddingBottom: expanded ? 10 : 0,
          borderBottom: expanded ? '1px solid var(--border-color)' : 'none',
        }}
      >
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => !editing && setExpanded((v) => !v)}
          title={editing ? '' : expanded ? 'Collapse' : 'Expand'}
          style={{
            display: 'flex', alignItems: 'center', gap: 9, flex: 1, minWidth: 0,
            padding: 0, border: 'none', background: 'none', textAlign: 'left',
            fontFamily: 'inherit', color: 'inherit', cursor: editing ? 'default' : 'pointer', userSelect: 'none',
          }}
        >
        <span style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)' }}>Media</span>
        {images.length > 0 && <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{images.length} {images.length === 1 ? 'photo' : 'photos'}</span>}
        <ChevronDown
          size={18}
          aria-hidden="true"
          style={{
            marginLeft: 'auto',
            color: 'var(--text-secondary)',
            transition: 'transform 0.2s',
            transform: expanded ? 'rotate(0deg)' : 'rotate(-90deg)',
          }}
        />
        </button>
        {expanded && !editing && (
          <button
            className="secondary-btn"
            onClick={startEdit}
            style={{ padding: '4px 12px', fontSize: 12 }}
          >
            {images.length ? 'Edit' : 'Add Photos'}
          </button>
        )}
      </div>

      {expanded && (
        <>
          {images.length === 1 ? (
            <div style={{ position: 'relative', maxWidth: 480 }}>
              {zoomable(images[0], `Open the photo of ${p.name}`, (
                <img
                  src={images[0]}
                  alt={p.name}
                  loading="lazy"
                  onError={(e) => { e.currentTarget.style.display = 'none'; }}
                  style={{
                    width: '100%',
                    height: 280,
                    objectFit: 'cover',
                    borderRadius: 10,
                    border: '1px solid var(--border-color)',
                    display: 'block',
                    cursor: editing ? 'default' : 'zoom-in',
                  }}
                />
              ), 10)}
              {editing && (
                <button
                  onClick={() => putDraft([])}
                  title="Remove"
                  style={{
                    position: 'absolute',
                    top: 8,
                    right: 8,
                    width: 24,
                    height: 24,
                    borderRadius: '50%',
                    border: 'none',
                    cursor: 'pointer',
                    color: '#fff',
                    backgroundColor: 'hsl(var(--color-red-solid))',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <X size={14} />
                </button>
              )}
            </div>
          ) : images.length > 1 ? (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {images.map((src, i) => (
                <div key={i} style={{ position: 'relative' }}>
                  {zoomable(src, `Open photo ${i + 1} of ${images.length}`, (
                    <img
                      src={src}
                      alt={`${p.name} ${i + 1}`}
                      loading="lazy"
                      onError={(e) => { e.currentTarget.style.display = 'none'; }}
                      style={{ ...THUMB_STYLE, cursor: editing ? 'default' : 'zoom-in' }}
                    />
                  ), 8)}
                  {editing && (
                    <button
                      onClick={() => putDraft((imgs) => imgs.filter((_, idx) => idx !== i))}
                      title="Remove"
                      style={{
                        position: 'absolute',
                        top: -7,
                        right: -7,
                        width: 22,
                        height: 22,
                        borderRadius: '50%',
                        border: 'none',
                        cursor: 'pointer',
                        color: '#fff',
                        backgroundColor: 'hsl(var(--color-red-solid))',
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <p style={{ margin: 0, padding: '4px 0', color: 'var(--text-secondary)', fontSize: 13 }}>
              {editing ? 'Upload pictures below, or paste one.' : 'No photos yet. Add Photos puts the first one on the page.'}
            </p>
          )}

          {editing && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
              <label className="secondary-btn" style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6, margin: 0 }}>
                <Upload size={14} /> Upload Pictures
                <input type="file" accept="image/*" multiple style={{ display: 'none' }} onChange={handleUpload} />
              </label>
              <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>or press Ctrl+V to paste a screenshot</span>
              {skipNote && (
                <span style={{ fontSize: 12, fontWeight: 600, color: 'hsl(var(--color-red))' }}>{skipNote}</span>
              )}
              <button
                className="secondary-btn"
                onClick={close}
                style={{ marginLeft: 'auto' }}
              >
                Cancel
              </button>
              <button
                className="primary-btn"
                disabled={uploading > 0}
                onClick={() => { onSave(draftImages, p.id); setEditing(false); setSkipNote(''); }}
              >
                {uploading > 0 ? 'Uploading…' : 'Save'}
              </button>
            </div>
          )}
        </>
      )}

      {lightbox && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Photo"
          onClick={closeLightbox}
          // Close is the only control, so Tab stays on it (a one-button focus trap).
          onKeyDown={(e) => { if (e.key === 'Tab') { e.preventDefault(); closeRef.current?.focus(); } }}
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 9999,
            backgroundColor: 'rgba(0,0,0,0.9)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 24,
            cursor: 'zoom-out',
          }}
        >
          <button
            ref={closeRef}
            type="button"
            aria-label="Close"
            title="Close"
            onClick={(e) => { e.stopPropagation(); closeLightbox(); }}
            style={{
              position: 'absolute', top: 16, right: 16, width: 40, height: 40, borderRadius: '50%',
              border: 'none', cursor: 'pointer', color: '#fff', backgroundColor: 'rgba(255,255,255,0.16)',
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            }}
          >
            <X size={20} />
          </button>
          <img
            src={lightbox}
            alt={p.name}
            onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: '95%', maxHeight: '92%', objectFit: 'contain', borderRadius: 8, boxShadow: '0 8px 40px rgba(0,0,0,0.5)', cursor: 'default' }}
          />
        </div>
      )}
    </Card>
  );
}
