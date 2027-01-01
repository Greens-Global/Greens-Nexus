// The Employee Handbook, written in the SAME editor as Documents and Templates
// (Pranshu, 12/31/2026). This file only says where the editor loads and saves,
// its two Save buttons, and which commands a handbook has no place for: the
// contents and the place to sign are the reader's (HandbookView.jsx).
import { useEffect, useState } from 'react';
import { api } from '../../api';
import AsyncSection from '../../components/AsyncState';
import DocumentBuilder from '../../components/DocumentBuilder';
import { dialog } from '../../ui/dialog';
import { useToast, errText } from '../components/Toast';
import { goKb, readAsDataUrl } from '../lib';
import { HANDBOOK_ID } from './handbookModel';
import { readHandbookFile } from './importHandbook';
import { HandbookPreview } from './HandbookView';

const HIDES = new Set([
  'Design', 'Layout', 'References', 'Variables',                                                                              // tabs
  'Pages', 'Nexus', 'Comments', 'Tracking', 'Changes', 'Mode', 'Arrange',                                                     // groups
  'Drawing', 'Text Box', 'Bookmarks', 'Table of Contents', 'Header & Footer', 'Page Numbers', 'Crop', 'Ruler', 'Page Break',  // buttons, and menu rows of the same name
  'New Document', 'Version History', 'Download as Word (.docx)', 'Page Setup...', 'Print', 'Show Ruler', 'Show Comments',      // menu rows
  'Show Header & Footer', 'Bookmark', 'Comment', 'Signature Block...', 'Variable...', 'Columns', 'Track Changes', 'Detect Variables', 'Preview Results',
]);

/** The editor's pages as the one document employees read. */
const oneDocument = (content) => ({
  type: 'doc', content: (content?.pages || []).flatMap((p) => p.json?.content || []).filter((n) => n.type !== 'pageBreak'),
});

/** Where the editor loads and saves. Made once per opened draft: it carries the last save's stamp. */
function draftApi(rev, toast, setPreview) {
  let stamp = rev.updated_at;
  let unsaved = null;               // kept until the server has it: a save that failed goes again with the next one
  let sending = false;
  let savedLine = rev.summary || '';
  const live = rev.page?.status === 'approved';   // from here on every change says what it is
  let last = Promise.resolve();
  // One save at a time: each carries the stamp the one before it came back with.
  const send = () => {
    last = last.catch(() => {}).then(async () => {
      if (!unsaved) return;
      const body = unsaved;
      unsaved = null;
      sending = true;
      try { stamp = (await api.kbUpdateRevision(rev.id, { ...body, rev: stamp })).updated_at; }
      catch (e) { unsaved = { ...body, ...unsaved }; toast(errText(e, 'Could not save'), 'err'); throw e; }
      finally { sending = false; }
    });
    return last;
  };
  const update = (_id, { content, name, summary }) => {
    unsaved = { ...unsaved, ...(content && { blocks: oneDocument(content) }), ...(name && { title: name }), ...(summary !== undefined && { summary }) };
    return send();
  };
  // Save changes the words; Save and Get Acknowledged also asks every employee it covers to sign.
  const submit = async (kind) => {
    const major = kind === 'major';
    const note = await dialog.prompt(major
      ? 'A Super Administrator approves it first. Then every California employee gets an email, a bell and the yellow bar asking them to read the new handbook and sign it.'
      : 'A Super Administrator approves it first. Then employees read the new wording. Nobody is asked to sign.',
    { title: major ? 'Save and Get Acknowledged' : 'Save', confirmText: 'Send for Approval', placeholder: live ? 'Say what changed and why. Employees see this.' : 'What this version is (optional)', required: live, multiline: true });
    if (note === null) return;
    try { await send(); } catch { return; }   // send() has said why
    try {
      const sent = await api.kbSubmitRevision(rev.id, { change_kind: kind, change_note: note });
      toast(sent.can_review ? 'Saved. Approve it here, or leave it to another Super Administrator.' : 'Saved. A Super Administrator has been asked to approve it.');
      goKb(...(sent.can_review ? ['revision', rev.id] : ['page', HANDBOOK_ID]));
    } catch (e) { toast(errText(e, 'Could not save'), 'err'); }
  };
  return {
    nameKey: 'name', hides: HIDES, update, onPreview: (content) => setPreview(oneDocument(content)),
    get: async () => ({ id: HANDBOOK_ID, name: rev.title, status: 'active', content: { pages: [{ id: 'handbook', json: rev.blocks }] } }),
    saveLine: (summary) => { if (summary !== savedLine) { savedLine = summary; update('', { summary }).catch(() => {}); } },
    waiting: () => sending || !!unsaved,
    readFile: async (file, opts) => { const { blocks, warnings } = await readHandbookFile(file, opts); return { json: blocks, warnings }; },
    getVersions: async () => [],
    getVersion: async () => { throw new Error('Earlier versions are on the handbook page.'); },
    putPicture: async (file) => {
      try { return { url: (await api.kbUploadMedia(await readAsDataUrl(file), 'pages')).url }; } catch (e) { return { error: errText(e, 'Image upload failed') }; }
    },
    actions: [{ label: 'Save', run: () => submit('minor') }, { label: 'Save and Get Acknowledged', primary: true, run: () => submit('major') }],
    close: async () => {
      try { await send(); } catch {
        if (!(await dialog.confirm('Your last change is not saved. Close anyway?', { title: 'Not Saved', confirmText: 'Close', danger: true }))) return;
      }
      goKb('page', HANDBOOK_ID);
    },
  };
}

export default function HandbookEditor() {
  const toast = useToast();
  const [open, setOpen] = useState(null);     // { rev, kindApi }
  const [err, setErr] = useState(null);
  const [line, setLine] = useState('');       // the line under the title
  const [preview, setPreview] = useState(null);
  const [tries, setTries] = useState(0);

  useEffect(() => {
    let gone = false;
    (async () => {
      try {
        const rev = await api.kbOpenRevision(HANDBOOK_ID);
        if (gone) return;
        setLine(rev.summary || '');
        setOpen({ rev, kindApi: draftApi(rev, toast, setPreview) });
      } catch (e) { if (!gone) setErr(e); }
    })();
    return () => { gone = true; };
  }, [tries, toast]);
  const { rev, kindApi } = open || {};
  useEffect(() => {
    const warn = (e) => { if (kindApi?.waiting()) e.preventDefault(); };   // words the server does not have yet
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [kindApi]);

  const discard = async () => {
    if (!(await dialog.confirm('Discard this revision? The live page is untouched.', { title: 'Discard Revision', confirmText: 'Discard', danger: true }))) return;
    try { await api.kbDiscardRevision(rev.id); goKb('page', HANDBOOK_ID); } catch (e) { toast(errText(e), 'err'); }
  };

  if (rev?.status === 'in_review') {
    return (
      <div className="hb-edit-top">
        <span>This change is waiting for a Super Administrator to approve it. They can send it back to you to edit it again.</span>
        <button type="button" className="secondary-btn" onClick={() => goKb('page', HANDBOOK_ID)}>Back to the Handbook</button>
      </div>
    );
  }
  return (
    <AsyncSection loading={!kindApi && !err} error={err} errorMessage="Couldn't open the handbook for editing." onRetry={() => { setErr(null); setTries((n) => n + 1); }}>
      {kindApi && (
        <>
          {preview && (
            <>
              <div className="hb-edit-top"><button type="button" className="secondary-btn" onClick={() => setPreview(null)}>Back to Editing</button><span>This is how employees will read it.</span></div>
              <div style={{ background: 'var(--kb-card)', borderRadius: 12, padding: '28px clamp(16px, 3vw, 40px)' }}><HandbookPreview doc={preview} /></div>
            </>
          )}
          <div style={{ display: preview ? 'none' : undefined }}>
            <div className="hb-edit-top">
              <label>Line Under the Title<input value={line} maxLength={300} placeholder="Such as Revised January 2027" onChange={(e) => setLine(e.target.value)}
                onBlur={() => kindApi.saveLine(line)} /></label>
              <span>Heading 1 is a section, Heading 2 a policy, Heading 3 a small heading.</span>
              {rev.page?.status === 'approved' && <span>Employees still read v{rev.page.version}.</span>}
              {rev.status === 'changes_requested' && rev.review_note && <b>Reviewer asked: "{rev.review_note}"</b>}
              <button type="button" className="kb-btn sm ghost" style={{ marginLeft: 'auto' }} onClick={discard}>Discard Revision</button>
            </div>
            <DocumentBuilder docId={HANDBOOK_ID} kind="handbook" kindApi={kindApi} onClose={kindApi.close}
              toastOk={(m) => toast(m)} toastErr={(m) => toast(m, 'err')} />
          </div>
        </>
      )}
    </AsyncSection>
  );
}
