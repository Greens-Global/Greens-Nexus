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

export default function OwnWordingBuilder({ eventId, doc, firstName, onSaved, onClose, toastOk }) {
  const typed = useRef(null);            // the wording as it stands in the editor, once it differs from how it opened
  // What "changed" means: the editor reports the document in its own normal form, sometimes right after
  // opening with nothing typed. That first report is the document as it opened - unless a key or a tool
  // was pressed before it came, in which case everything counts as a change (never a silent loss).
  const opened = useRef(null);
  const touched = useRef(false);
  const touch = () => { touched.current = true; };
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);     // { refused } | { unsaved: true } - said here, on top of everything
  const who = firstName || 'this candidate';
  const saveLabel = `Save For ${firstName || 'This Candidate'}`;
  // The editor is given its load and save once; they read the latest callbacks from here.
  const live = useRef({});
  // An offer's own document (the letter, the job description), or one added for this hire (`doc.added`).
  const [read, write] = doc.added ? [api.getAddedWording, api.saveAddedWording] : [api.getOwnWording, api.saveOwnWording];
  useEffect(() => { live.current = { onSaved, onClose, toastOk }; });

  const kindApi = useMemo(() => {
    const save = async () => {
      if (!typed.current) { live.current.onClose(); return; }           // nothing was changed
      setBusy(true);
      try {
        const review = await write(eventId, doc.documentId, typed.current);
        live.current.toastOk?.(`Saved - changed for ${who} only.`);
        live.current.onSaved(review);
      } catch (e) {
        setNotice({ refused: e?.message || 'Could not save.' });
        setBusy(false);
      }
    };
    return {
      nameKey: 'name', saveLabel, save,
      get: () => read(eventId, doc.documentId).then((d) => ({
        id: doc.documentId, name: `${doc.templateName || doc.title || 'Document'} - For ${who} Only`, status: 'active', content: d.content })),
      // The editor autosaves; the offer hears once, on Save.
      update: (_id, body) => {
        if (body?.content) {
          const now = JSON.stringify(body.content);
          if (opened.current === null) opened.current = touched.current ? '' : now;
          typed.current = now === opened.current ? null : body.content;
          setNotice(null);
        }
        return Promise.resolve({});
      },
      getVersions: () => Promise.resolve([]),
      getVersion: () => Promise.reject(new Error('This document has no earlier versions.')),
    };
  }, [eventId, doc.documentId, doc.templateName, doc.title, who, saveLabel, read, write]);

  // The X: straight out when nothing changed, else it asks - never a silent loss, never a silent save.
  const close = () => (typed.current ? setNotice({ unsaved: true }) : onClose());

  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={`Edit for ${who}`} aria-busy={busy || undefined} data-own-wording=""
      onKeyDownCapture={touch} onPointerDownCapture={touch} onPasteCapture={touch} onDropCapture={touch}
      style={{ position: 'fixed', inset: 0, zIndex: 4300, background: 'var(--bg, #f4f5f7)', overflow: 'auto', padding: '12px clamp(8px, 2vw, 24px)' }}>
      {notice && (
        <div role="alert" style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', fontSize: 13, fontWeight: 600, padding: '2px 4px 10px',
          color: notice.refused ? 'hsl(var(--color-red))' : 'var(--ink)' }}>
          <span style={{ flex: '1 1 320px', minWidth: 0 }}>{notice.refused
            ? `Not saved - ${notice.refused} Undo the change (Ctrl+Z) and save again.`
            : `Your changes for ${who} are not saved yet.`}</span>
          {notice.unsaved && <button type="button" className="primary-btn" disabled={busy} onClick={kindApi.save} style={{ fontSize: 13 }}>{saveLabel}</button>}
          <button type="button" className="secondary-btn" disabled={busy} onClick={onClose} style={{ fontSize: 13 }}>Close Without Saving</button>
        </div>
      )}
      <DocumentBuilder docId={doc.documentId} kind="wording" kindApi={kindApi} onClose={close} toastOk={toastOk} />
    </div>, document.body);
}
