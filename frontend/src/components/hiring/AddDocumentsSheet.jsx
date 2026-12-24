// Additional Documents for ONE hire (Neil, 12/18/2026: "do you want to add
// anything else?" - an accommodation addendum, anything outside the role's
// usual documents). Picked on the offer's review (Pranshu, 12/18/2026): every
// template in Documents, searched and by category, as many as wanted. They go
// out with the hiring packet once the offer is signed; the role's own
// documents are never changed.
import { useEffect, useState } from 'react';
import { api } from '../../api';
import { Modal } from '../../tasks/components';
import { LoadingState, Spinner } from '../AsyncState';
import { TemplateList } from '../roleDocs/TemplatePicker';

export default function AddDocumentsSheet({ chosen, inOffer, inPacket, firstName, packetName, goesWith = '', onDone, onClose, toastErr }) {
  const [templates, setTemplates] = useState(null);
  const [ticked, setTicked] = useState(chosen);
  const [busy, setBusy] = useState(false);
  const who = firstName || 'this hire';

  useEffect(() => {
    api.getDocTemplates({ status: 'active' })
      .then(r => setTemplates(Array.isArray(r) ? r : []))
      .catch(e => { toastErr?.(e?.message || 'Could not load the templates.'); onClose(); });
  }, []);   // eslint-disable-line react-hooks/exhaustive-deps

  const changed = ticked.length !== chosen.length || ticked.some(id => !chosen.includes(id));
  async function done() {
    if (!changed) { onClose(); return; }
    setBusy(true);
    try { await onDone(ticked); } finally { setBusy(false); }
  }

  return (
    <Modal title="Add a Document" onClose={onClose} width="620px" minHeight="70vh" zIndex={4250} isDirty={changed && !busy} saveText={null}
      confirmText="The documents you ticked are not added yet. Closing now will discard them."
      footer={(exit) => (<>
        <span style={{ flex: 1, fontSize: 13, color: 'var(--muted)' }}>{ticked.length ? `${ticked.length} for ${who}` : 'Nothing ticked'}</span>
        <button type="button" className="secondary-btn" onClick={exit} disabled={busy}>Cancel</button>
        <button data-nx-keeps="" type="button" className="primary-btn" onClick={done} disabled={busy} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          {busy ? <Spinner size={13} /> : null} Done
        </button>
      </>)}>
      <div style={{ fontSize: 13, color: 'var(--muted)', marginBottom: 14, lineHeight: 1.5 }}>
        Tick every document {who} should also get. {goesWith ? `They go out with the ${goesWith}, to ${who} only.` : <>{packetName ? `They go out with ${packetName}` : 'They go out with the hiring packet'}, once the offer is signed. It is for this hire only.</>}
      </div>
      {!templates ? <LoadingState /> : (
        <TemplateList templates={templates}
          dim={t => (inOffer.includes(t.id) ? `already goes with the ${goesWith || 'offer'}` : inPacket.includes(t.id) ? 'already in the hiring packet'
            : !t.publishedVersion ? 'a draft - publish it in Documents before it can go out' : '')}
          action={t => (
            <input type="checkbox" aria-label={`Add ${t.name}`} checked={ticked.includes(t.id)}
              style={{ accentColor: 'hsl(var(--color-green))', width: 16, height: 16, flex: 'none', cursor: 'pointer' }}
              onChange={e => setTicked(l => (e.target.checked ? [...l, t.id] : l.filter(x => x !== t.id)))} />
          )} />
      )}
    </Modal>
  );
}
