// The job description of ONE offer, reworded for this candidate alone (Neil,
// 12/09/2026: "you should have an option to edit that specific job description
// at the time of sending out ... you've hired someone, but you're asking them
// to do something slightly different"). The role's job description in
// Documents is never touched: the wording is kept on the offer.
//
// The editor is the Documents one - the same schema (lib/docBuilderSchema.js),
// so every variable, table and signature spot comes back exactly as it went
// in - with only the few tools a line or two of rewording needs.
import { useEffect, useRef, useState } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import { Bold, Italic, List, ListOrdered, Undo2, Redo2 } from 'lucide-react';
import { api } from '../../api';
import { Modal } from '../../tasks/components';
import { LoadingState, Spinner } from '../AsyncState';
import { BODY_EXTENSIONS, repairDocJson } from '../../lib/docBuilderSchema';

// Stored as {pages: [{id, json}], header, footer}; an older one is a bare doc.
export const pagesOf = (content) => (Array.isArray(content?.pages) && content.pages.length
  ? content.pages.map((p) => p.json)
  : [content?.type === 'doc' ? content : { type: 'doc', content: [{ type: 'paragraph' }] }]);
export const withPages = (content, pages) => (Array.isArray(content?.pages) && content.pages.length
  ? { ...content, pages: content.pages.map((p, i) => ({ ...p, json: pages[i] })) }
  : pages[0]);

function Page({ json, label, onChange, onFocus }) {
  const editor = useEditor({
    extensions: BODY_EXTENSIONS,
    content: repairDocJson(json),
    editorProps: { attributes: { 'aria-label': label, role: 'textbox', 'aria-multiline': 'true' } },
    onUpdate: ({ editor: ed }) => onChange(ed.getJSON()),
    onFocus: ({ editor: ed }) => onFocus(ed),
  });
  return <EditorContent editor={editor} className="doc-editor nx-own-wording-page" />;
}

const tool = { width: 32, height: 32, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', border: 'none',
  borderRadius: 6, background: 'transparent', color: 'var(--ink)', cursor: 'pointer' };

export default function OwnWordingSheet({ eventId, doc, firstName, onSaved, onClose, toastOk, toastErr }) {
  const [data, setData] = useState(null);           // { title, content, reworded, editable }
  const [pages, setPages] = useState(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState('');
  const active = useRef(null);
  const who = firstName || 'this candidate';

  useEffect(() => {
    api.getOwnWording(eventId, doc.documentId)
      .then((d) => { setData(d); setPages(pagesOf(d.content)); })
      .catch((e) => { toastErr?.(e?.message || 'Could not open the job description.'); onClose(); });
  }, [eventId, doc.documentId]);   // eslint-disable-line react-hooks/exhaustive-deps

  const run = (fn) => () => { const ed = active.current; if (ed) fn(ed.chain().focus()).run(); };
  async function save(content, ok) {
    setBusy(content ? 'save' : 'reset');
    try {
      const review = await api.saveOwnWording(eventId, doc.documentId, content);
      toastOk?.(ok);
      onSaved(review);
    } catch (e) { toastErr?.(e?.message || 'Could not save.'); setBusy(''); }
  }

  return (
    <Modal title={`Job Description For ${who}`} onClose={onClose} zIndex={4300} isDirty={dirty && !busy} saveText={null}
      confirmText="Your changes to this job description are not saved yet. Closing now will discard them."
      footer={(exit) => (<>
        {data?.reworded && (
          <button type="button" className="secondary-btn" disabled={!!busy} style={{ marginRight: 'auto' }}
            onClick={() => save(null, 'The role\'s own job description is back on this offer.')}>
            {busy === 'reset' ? <Spinner size={13} /> : null} Use The Role&apos;s Wording
          </button>
        )}
        <button type="button" className="secondary-btn" onClick={exit} disabled={!!busy}>Cancel</button>
        <button type="button" className="primary-btn" disabled={!!busy || !dirty || !pages}
          onClick={() => save(withPages(data.content, pages), `Saved - only ${who}'s job description changed.`)}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          {busy === 'save' ? <Spinner size={13} /> : null} Save For This Candidate
        </button>
      </>)}>
      <div style={{ fontSize: 13, color: 'var(--muted)', marginBottom: 12, lineHeight: 1.5 }}>
        Change the wording for {who} only - add a line, take one out, rewrite a duty. The role&apos;s job description in Documents
        stays as it is, and so does every other candidate&apos;s.
      </div>
      {!pages ? <LoadingState /> : (
        <>
          <div role="toolbar" aria-label="Formatting" style={{ display: 'flex', gap: 2, paddingBottom: 6, borderBottom: '1px solid var(--line)' }}>
            <button type="button" style={tool} aria-label="Bold" title="Bold" onMouseDown={(e) => e.preventDefault()} onClick={run((c) => c.toggleBold())}><Bold size={15} /></button>
            <button type="button" style={tool} aria-label="Italic" title="Italic" onMouseDown={(e) => e.preventDefault()} onClick={run((c) => c.toggleItalic())}><Italic size={15} /></button>
            <button type="button" style={tool} aria-label="Bulleted List" title="Bulleted List" onMouseDown={(e) => e.preventDefault()} onClick={run((c) => c.toggleBulletList())}><List size={15} /></button>
            <button type="button" style={tool} aria-label="Numbered List" title="Numbered List" onMouseDown={(e) => e.preventDefault()} onClick={run((c) => c.toggleOrderedList())}><ListOrdered size={15} /></button>
            <button type="button" style={tool} aria-label="Undo" title="Undo" onMouseDown={(e) => e.preventDefault()} onClick={run((c) => c.undo())}><Undo2 size={15} /></button>
            <button type="button" style={tool} aria-label="Redo" title="Redo" onMouseDown={(e) => e.preventDefault()} onClick={run((c) => c.redo())}><Redo2 size={15} /></button>
          </div>
          <div className="nx-fill" style={{ overflowY: 'auto', paddingTop: 12 }}>
            {pages.map((json, i) => (
              <Page key={i} json={json} label={pages.length > 1 ? `Job description, page ${i + 1}` : 'Job description'}
                onFocus={(ed) => { active.current = ed; }}
                onChange={(next) => { setPages((list) => list.map((p, j) => (j === i ? next : p))); setDirty(true); }} />
            ))}
          </div>
        </>
      )}
    </Modal>
  );
}
