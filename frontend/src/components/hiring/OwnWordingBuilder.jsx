// A document of ONE offer - the letter or its job description - reworded for
// this candidate alone (Neil, 12/09/2026), in the SAME editor every other
// document uses (Neil, 12/18/2026: "please use the same editor that we have
// for all the docs" - the short sheet before this had six buttons).
//
// The template in Documents is never touched: the editor loads the offer's own
// copy and Save For <Name>, at the top, keeps the wording on the offer
// (Pranshu, 12/18/2026) - one save, one line in the candidate's history,
// never one per keystroke. Closing with changes not saved asks first. Who
// signs the document is the template's: the server refuses a wording that
// moved a signature spot, and the editor then stays open with that reason.
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../../api';
import DocumentBuilder from '../DocumentBuilder';
import { missingParts, newFixedWords } from '../../lib/letterParts';

// `letter` ({ read, write, name }): Edit Letter (Pranshu, 12/29/2026) - the letter every new one is made
// from, instead of one person's copy. Either way the parts that must match the profile stay in it.
export default function OwnWordingBuilder({ eventId, doc, firstName, letter = null, onSaved, onClose, toastOk }) {
  const typed = useRef(null);            // the wording as it stands in the editor, once it differs from how it opened
  // What "changed" means: the editor reports the document in its own normal form, sometimes right after
  // opening with nothing typed. That first report is the document as it opened - unless a key or a tool
  // was pressed before it came, in which case everything counts as a change (never a silent loss).
  const opened = useRef(null);
  const touched = useRef(false);
  const touch = () => { touched.current = true; };
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);     // { refused } | { unsaved: true } - said here, on top of everything
  const base = useRef({ parts: [], content: null });   // as it was loaded: what must stay, and what was already typed
  const accepted = useRef('');                         // fixed amounts and dates HR said to keep
  const who = firstName || 'this candidate';
  const saveLabel = letter ? 'Save Letter' : `Save For ${firstName || 'This Candidate'}`;
  // The editor is given its load and save once; they read the latest callbacks from here.
  const live = useRef({});
  // An offer's own document (the letter, the job description), or one added for this hire (`doc.added`).
  const [read, write] = letter ? [letter.read, letter.write] : doc.added ? [api.getAddedWording, api.saveAddedWording] : [api.getOwnWording, api.saveOwnWording];
  useEffect(() => { live.current = { onSaved, onClose, toastOk }; });

  const kindApi = useMemo(() => {
    const save = async () => {
      if (!typed.current) { live.current.onClose(); return; }           // nothing was changed
      const { parts, content } = base.current;
      const missing = missingParts(parts, typed.current);
      if (missing.length) { setNotice({ missing }); return; }
      const fixed = parts.length ? newFixedWords(content, typed.current) : [];
      if (fixed.length && accepted.current !== fixed.join('|')) { setNotice({ fixed }); return; }
      setBusy(true);
      try {
        const review = await write(eventId, doc.documentId, typed.current);
        live.current.toastOk?.(letter ? 'Saved - every new letter uses these words. Letters already sent do not change.' : `Saved - changed for ${who} only.`);
        live.current.onSaved(review);
      } catch (e) {
        setNotice({ refused: e?.message || 'Could not save.', undo: e?.status === 400 });
        setBusy(false);
      }
    };
    return {
      nameKey: 'name', saveLabel, save,
      get: () => read(eventId, doc.documentId).then((d) => {
        base.current = { parts: d.parts || [], content: d.content };
        return { id: doc.documentId, name: letter ? d.name : `${doc.templateName || doc.title || 'Document'} - For ${who} Only`, status: 'active', content: d.content };
      }),
      // The editor autosaves; the offer hears once, on Save.
      update: (_id, body) => {
        if (body?.content) {
          const now = JSON.stringify(body.content);
          if (opened.current === null) opened.current = touched.current ? '' : now;
          typed.current = now === opened.current ? null : body.content;
          // Said as it happens, while Undo still brings it back.
          const missing = typed.current ? missingParts(base.current.parts, typed.current) : [];
          setNotice(missing.length ? { missing } : null);
        }
        return Promise.resolve({});
      },
      getVersions: () => Promise.resolve([]),
      getVersion: () => Promise.reject(new Error('This document has no earlier versions.')),
    };
  }, [eventId, doc.documentId, doc.templateName, doc.title, who, saveLabel, read, write, letter]);

  // The X: straight out when nothing changed, else it asks - never a silent loss, never a silent save.
  const close = () => (typed.current ? setNotice({ unsaved: true }) : onClose());

  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={letter ? 'Edit Letter' : `Edit for ${who}`} aria-busy={busy || undefined} data-own-wording=""
      onKeyDownCapture={(e) => {
        touch();
        // More typing takes the question away: Save Letter asks again, with those last words in it.
        if ((notice?.fixed || notice?.unsaved) && !e.target.closest('[role="alert"]')) setNotice(null);
      }}
      onPointerDownCapture={touch} onPasteCapture={touch} onDropCapture={touch}
      style={{ position: 'fixed', inset: 0, zIndex: 4300, background: 'var(--bg, #f4f5f7)', overflow: 'auto', padding: '12px clamp(8px, 2vw, 24px)' }}>
      {notice && (
        <div role="alert" style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', fontSize: 13, fontWeight: 600, padding: '2px 4px 10px',
          color: notice.refused || notice.missing ? 'hsl(var(--color-red))' : 'var(--ink)' }}>
          <span style={{ flex: '1 1 320px', minWidth: 0 }}>{notice.refused
            ? `Not saved - ${notice.refused}${notice.undo ? ' Undo the change (Ctrl+Z) and save again.' : ''}`
            : notice.missing ? `The ${notice.missing.join(' and the ')} was taken out. Put it back with Undo (Ctrl+Z) - Nexus fills it in, so the letter and the profile say the same.`
              : notice.fixed ? `You typed ${notice.fixed.map((w) => `"${w}"`).join(', ')}. It prints exactly as typed${letter ? ' for everyone' : ''} and does not change the profile.`
                : letter ? 'Your changes are not saved yet.' : `Your changes for ${who} are not saved yet.`}</span>
          {notice.fixed && <button type="button" className="primary-btn" disabled={busy} onClick={() => { accepted.current = notice.fixed.join('|'); kindApi.save(); }} style={{ fontSize: 13 }}>Save Anyway</button>}
          {notice.fixed && <button type="button" className="secondary-btn" disabled={busy} onClick={() => setNotice(null)} style={{ fontSize: 13 }}>Keep Editing</button>}
          {notice.unsaved && <button type="button" className="primary-btn" disabled={busy} onClick={kindApi.save} style={{ fontSize: 13 }}>{saveLabel}</button>}
          {!notice.fixed && <button type="button" className="secondary-btn" disabled={busy} onClick={onClose} style={{ fontSize: 13 }}>Close Without Saving</button>}
        </div>
      )}
      <DocumentBuilder docId={doc.documentId} kind="wording" kindApi={kindApi} onClose={close} toastOk={toastOk} />
    </div>, document.body);
}
