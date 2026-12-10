// The Library button on a deal's tab: bring a saved piece into this model,
// or keep this tab's piece for the next deal. `kind` is one of library.js's
// kinds; `pick` names the component or phase for the kinds that keep one.
import { useEffect, useState } from 'react';
import { BookmarkPlus, Download, Library } from 'lucide-react';
import { api } from '../api';
import { Modal } from '../tasks/components';
import { LoadingState } from '../components/AsyncState';
import { FS } from '../lib/typeScale';
import { applyItem, canAdd, describe, extract, libraryKind } from './library';
import { Field, Fields, MenuButton, Pick } from './ui';
import { DEAL_KINDS } from './engine/defaults';
import { BODY, ERR, HINT, day, problemOf } from './lib';

function ApplySheet({ kind, model, onApply, onClose }) {
  const K = libraryKind(kind);
  const [items, setItems] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    let on = true;
    api.uwLibrary(kind).then((d) => { if (on) setItems(d.items || []); }).catch((e) => { if (on) setErr(problemOf(e, 'Could not load the Library.')); });
    return () => { on = false; };
  }, [kind]);
  const use = (item, mode) => { onApply(applyItem(kind, model, item.data, mode), item, mode); onClose(); };
  return (
    <Modal title={`${K.label} in the Library`} onClose={onClose} footer={(close) => <button type="button" className="secondary-btn" onClick={() => close()}>Close</button>}>
      {err ? <div style={ERR}>{err}</div> : !items ? <LoadingState label="Loading the Library" /> : items.length === 0 ? (
        <div style={{ ...HINT, fontSize: FS.body, maxWidth: 560 }}>
          Nothing saved here yet. When this part of a deal is the way you like it, use Library, then Save to Library, and it will be here for the next one.
        </div>
      ) : (
        <div className="nx-fill">
          <div style={{ ...HINT, marginBottom: 8 }}>
            {kind === 'playbook'
              ? 'A playbook replaces this scenario\'s assumptions. The price, the place, what the seller presented, your thesis and your open questions stay.'
              : `${K.hint} Undo brings back what was here.`}
          </div>
          {items.map((it) => (
            <ItemRow key={it.id} it={it} kind={kind} onUse={(mode) => use(it, mode)} />
          ))}
        </div>
      )}
    </Modal>
  );
}

function ItemRow({ it, kind, onUse }) {
  return (
    <div style={{ display: 'flex', gap: 12, alignItems: 'center', borderTop: '1px solid var(--line)', padding: '10px 0', flexWrap: 'wrap' }}>
      <div style={{ flex: 1, minWidth: 220 }}>
        <div style={{ ...BODY, fontWeight: 600 }}>{it.name}{it.isDefault ? <span style={{ fontWeight: 500, color: 'var(--muted)' }}> - default</span> : null}</div>
        <div style={HINT}>{[it.description || describe(kind, it.data), it.shared ? `shared by ${it.mine ? 'you' : it.ownerName}` : 'only you', day(it.updatedAt)].filter(Boolean).join(' - ')}</div>
      </div>
      {canAdd(kind) && <button type="button" className="secondary-btn" onClick={() => onUse('add')}>Add to What Is Here</button>}
      <button type="button" className="primary-btn" onClick={() => onUse('replace')}>{canAdd(kind) ? 'Replace With This' : 'Use This'}</button>
    </div>
  );
}

export function SaveSheet({ kind, data, dealKind, canShare, onClose, toastOk }) {
  const K = libraryKind(kind);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [shared, setShared] = useState(false);
  const [isDefault, setIsDefault] = useState(false);
  const [defaultFor, setDefaultFor] = useState(dealKind || 'acquisition');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const save = async (close) => {
    if (!name.trim()) { setErr('Give it a name.'); return; }
    setBusy(true); setErr('');
    try {
      await api.uwAddLibraryItem({ kind, name: name.trim(), description: description.trim(), data, shared, isDefault: kind === 'playbook' && isDefault, defaultFor: kind === 'playbook' && isDefault ? defaultFor : '' });
      toastOk?.(`${name.trim()} saved to the Library`);
      close();
    } catch (e) { setErr(problemOf(e, 'Could not save it.')); } finally { setBusy(false); }
  };
  return (
    <Modal title={`Save ${K.one} to the Library`} onClose={onClose} isDirty={!!name} saveText={null} minHeight="0" width="560px"
      footer={(close) => (
        <>
          <button type="button" className="secondary-btn" onClick={() => close()} disabled={busy}>Cancel</button>
          <button type="button" className="primary-btn" onClick={() => save(close)} disabled={busy}>{busy ? 'Saving...' : 'Save to Library'}</button>
        </>
      )}>
      <div style={{ ...HINT, marginBottom: 6 }}>{K.hint} This keeps: {describe(kind, data) || 'what is on this tab'}.</div>
      <Fields min={240}>
        <Field label="Name" span={2}>{(id) => <input id={id} className="form-input" value={name} autoFocus onChange={(e) => setName(e.target.value)} placeholder={`Our standard ${K.one.toLowerCase()}`} />}</Field>
        <Field label="What It Is For" span={2}>{(id) => <input id={id} className="form-input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional - a line the next person will read" />}</Field>
      </Fields>
      {canShare && (
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', ...BODY, margin: '10px 0 0' }}>
          <input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} />Share with everyone in Underwriting
        </label>
      )}
      {kind === 'playbook' && (
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginTop: 8 }}>
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', ...BODY }}>
            <input type="checkbox" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)} />Start new deals of this kind from it:
          </label>
          <span style={{ width: 240 }}><Pick field value={defaultFor} onChange={setDefaultFor} options={DEAL_KINDS} disabled={!isDefault} ariaLabel="Kind of deal" /></span>
        </div>
      )}
      {err && <div style={{ ...ERR, marginTop: 10 }} role="alert">{err}</div>}
    </Modal>
  );
}

export default function LibraryMenu({ kind, model, pick, dealKind, canEdit, onApply, toastOk, label = 'Library' }) {
  const [sheet, setSheet] = useState('');
  const K = libraryKind(kind);
  const data = sheet === 'save' ? extract(kind, model, pick) : null;
  return (
    <>
      <MenuButton label={label} Icon={Library} ariaLabel={`${K.label} in the Library`} items={[
        { key: 'apply', label: 'Apply From Library...', hint: `Bring in a saved ${K.one.toLowerCase()}`, Icon: Download, onPick: () => setSheet('apply') },
        canEdit && { key: 'save', label: 'Save to Library...', hint: 'Keep this for the next deal', Icon: BookmarkPlus, onPick: () => setSheet('save') },
      ]} />
      {sheet === 'apply' && (
        <ApplySheet kind={kind} model={model} onClose={() => setSheet('')}
          onApply={(next, item, mode) => { onApply(next); toastOk?.(`${item.name} ${mode === 'add' ? 'added' : 'applied'}. Undo brings back what was here.`); }} />
      )}
      {sheet === 'save' && data && <SaveSheet kind={kind} data={data} dealKind={dealKind} canShare={canEdit} onClose={() => setSheet('')} toastOk={toastOk} />}
    </>
  );
}
