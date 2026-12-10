// Underwriting > Library: everything worth keeping from one deal for the
// next - playbooks, unit mixes, expense sets, build budgets, capital stacks,
// rule sets and our own numbers. Items are saved from inside a deal (the
// Library button on each tab); this page is where they are named, shared,
// made the default and removed.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { LoadingState } from '../components/AsyncState';
import { dialog } from '../ui/dialog';
import HoldButton from '../ui/HoldButton';
import { DEAL_KINDS } from './engine/defaults';
import { LIBRARY_KINDS, describe } from './library';
import { MenuButton } from './ui';
import { ERR, H2, HINT, problemOf, when } from './lib';

const kindOfDeal = (k) => DEAL_KINDS.find((x) => x.key === k)?.label || '';

function Item({ it, me, onChange, onRemove, toastErr }) {
  const mayChange = it.mine || (it.shared && me.canFull);
  const mayEdit = me.canEdit && mayChange;
  const save = async (patch, done) => {
    try { const out = await api.uwSaveLibraryItem(it.id, patch); onChange(out.item, done); } catch (e) { toastErr?.(problemOf(e)); }
  };
  const rename = async () => {
    const name = await dialog.prompt('What should it be called?', { title: 'Rename', defaultValue: it.name, confirmText: 'Rename', required: true });
    if (name && name.trim() !== it.name) save({ name: name.trim() }, 'Renamed');
  };
  const note = async () => {
    const text = await dialog.prompt('When should someone use this?', { title: it.name, defaultValue: it.description || '', confirmText: 'Save', multiline: true });
    if (text !== null && text.trim() !== (it.description || '')) save({ description: text.trim() }, 'Saved');
  };
  const state = [
    it.shared ? 'Shared with everyone in Underwriting' : 'Only you',
    it.isDefault ? (it.kind === 'playbook' ? `Default for ${it.defaultFor ? kindOfDeal(it.defaultFor) : 'every new deal'}` : 'Default') : '',
  ].filter(Boolean).join(' - ');
  return (
    <div style={{ display: 'flex', gap: 16, alignItems: 'center', borderTop: '1px solid var(--line)', padding: '11px 0' }} data-testid="uw-library-item">
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 'var(--fs-body)', fontWeight: 600 }}>{it.name}</div>
        <div style={HINT}>{[describe(it.kind, it.data), it.description].filter(Boolean).join(' - ')}</div>
        <div style={HINT}>{state} - {it.mine ? 'yours' : `from ${it.ownerName || 'someone else'}`}, changed {when(it.updatedAt)}</div>
      </div>
      {mayEdit && (
        <>
          <MenuButton iconOnly ariaLabel={`Actions for ${it.name}`} items={[
            { key: 'rename', label: 'Rename...', onPick: rename },
            { key: 'note', label: it.description ? 'Edit the Note...' : 'Add a Note...', onPick: note },
            { key: 'share', sep: true, label: it.shared ? 'Make It Only Mine' : 'Share With Everyone', hint: it.shared ? 'Others will no longer see it' : 'Everyone in Underwriting can use it', onPick: () => save({ shared: !it.shared }, it.shared ? 'Now only yours' : 'Shared') },
            it.kind === 'playbook' && !it.isDefault && { key: 'def', label: 'Make It the Default', hint: 'New deals start from it', onPick: () => save({ isDefault: true, defaultFor: '' }, 'New deals start from it now') },
            ...(it.kind === 'playbook' ? DEAL_KINDS.filter((k) => !(it.isDefault && it.defaultFor === k.key)).map((k) => ({ key: `def-${k.key}`, label: `Default for ${k.label}`, onPick: () => save({ isDefault: true, defaultFor: k.key }, `New ${k.label} deals start from it now`) })) : []),
            it.isDefault && { key: 'undef', label: 'Stop Using as the Default', onPick: () => save({ isDefault: false }, 'No longer the default') },
          ]} />
          <HoldButton label="Delete" doneLabel="Deleted" onConfirm={async () => { await api.uwDeleteLibraryItem(it.id); }} onDone={() => onRemove(it)} />
        </>
      )}
    </div>
  );
}

export default function LibraryPage({ me, toastOk, toastErr }) {
  const [items, setItems] = useState(null);
  const [error, setError] = useState('');
  const load = useCallback(() => {
    api.uwLibrary().then((r) => setItems(r.items || [])).catch((e) => setError(problemOf(e, "Couldn't load the Library.")));
  }, []);
  useEffect(() => { load(); }, [load]);
  if (error) return <div style={ERR} role="alert">{error}</div>;
  if (!items) return <LoadingState label="Loading the Library" />;
  // A default moves between items on the server, so re-read after one changes.
  const onChange = (item, done) => { setItems((list) => list.map((x) => (x.id === item.id ? item : x))); if (done) toastOk?.(done); load(); };
  const onRemove = (it) => { setItems((list) => list.filter((x) => x.id !== it.id)); toastOk?.(`${it.name} deleted`); };
  return (
    <div className="uw-page" style={{ maxWidth: 900 }}>
      <div style={{ fontSize: 'var(--fs-read)', marginBottom: 4 }}>
        {items.length
          ? 'What we have kept from past deals. Use any of it from the Library button inside a deal.'
          : 'Nothing saved yet. Inside a deal, every tab has a Library button: save a unit mix, an expense set, a build budget, a capital stack, your rules - or the whole model as a playbook that new deals start from.'}
      </div>
      {LIBRARY_KINDS.map((k) => {
        const mine = items.filter((i) => i.kind === k.key);
        if (!mine.length) return null;
        return (
          <section key={k.key}>
            <h2 style={H2}>{k.label}</h2>
            <div style={{ ...HINT, marginBottom: 6 }}>{k.hint}</div>
            {mine.map((it) => <Item key={it.id} it={it} me={me} onChange={onChange} onRemove={onRemove} toastErr={toastErr} />)}
          </section>
        );
      })}
    </div>
  );
}
