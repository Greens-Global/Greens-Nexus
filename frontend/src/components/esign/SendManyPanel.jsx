// Send To Many (Neil, 12/01/2026): the Send wizard's recipient list when one
// document goes to a list of people, one envelope each. People come from
// Nexus (type a name) or from a pasted list; the fields are placed once, for
// Each Person. Rows are plain lines parted by hairlines - no cards, no bars.
import { useMemo, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { Modal } from '../../tasks/components';
import { addPeople, kindOf, parsePeople, personOk, MAX_PEOPLE } from './sendMany';

function PasteList({ onAdd, onClose }) {
  const [text, setText] = useState('');
  const read = useMemo(() => parsePeople(text), [text]);
  const n = read.people.length;
  return (
    <Modal title="Paste a List" onClose={onClose} isDirty={!!text.trim()} zIndex={1300}
      footer={(
        <>
          <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
          <button type="button" className="primary-btn" disabled={!n} onClick={() => { onAdd(read.people); onClose(); }}>
            {n ? `Add ${n} ${n === 1 ? 'Person' : 'People'}` : 'Add People'}
          </button>
        </>
      )}>
      <p style={{ fontSize: 13, color: 'var(--muted)', margin: '0 0 10px' }}>
        One person a line: a name and an email, in either order. Rows copied from a spreadsheet work as they are, and anything after
        the name and email (a unit, an account) is kept beside the person and added to their envelope's name.
      </p>
      <div className="nx-fill" style={{ flex: 1, minHeight: 160, display: 'flex' }}>
        <textarea className="form-input" value={text} onChange={e => setText(e.target.value)} aria-label="People, one a line" autoFocus
          placeholder={'Jordan Avery, jordan.avery@example.com, Unit 214\nMarcus Lee, marcus.lee@example.com, Unit 118'}
          style={{ flex: 1, width: '100%', resize: 'none', fontSize: 13, lineHeight: 1.6 }} />
      </div>
      <p aria-live="polite" style={{ fontSize: 13, color: 'var(--muted)', margin: '10px 0 0' }}>
        {text.trim() ? `${n} ${n === 1 ? 'person' : 'people'} read${read.skipped.length ? ` - ${read.skipped.length} ${read.skipped.length === 1 ? 'line has' : 'lines have'} no email and will be left out` : ''}.` : 'Nothing pasted yet.'}
      </p>
    </Modal>
  );
}

// `NameBox`: the wizard's own name box (type a teammate's name, pick one).
export default function SendManyPanel({ people, onChange, employees = [], NameBox, toastOk, toastErr }) {
  const [adding, setAdding] = useState(false);
  const [paste, setPaste] = useState(false);
  const [draft, setDraft] = useState({ name: '', email: '' });
  const add = (more) => {
    const out = addPeople(people, more.map(p => ({ ...p, kind: kindOf(p.email, employees) })));
    onChange(out.list);
    const left = [out.repeats && `${out.repeats} already on the list`, out.over && `${out.over} past the limit of ${MAX_PEOPLE}`].filter(Boolean).join(', ');
    if (out.added) toastOk?.(`${out.added} ${out.added === 1 ? 'person' : 'people'} added${left ? ` - ${left}` : ''}.`);
    else if (left) toastErr?.(`Nobody added - ${left}.`);
    return out.added;
  };
  const addDraft = () => {
    if (!personOk(draft)) { toastErr?.('A person needs a name and a valid email.'); return; }
    if (add([draft])) setDraft({ name: '', email: '' });
  };
  const n = people.length;
  return (
    <div data-send-many>
      <p style={{ fontSize: 13, color: 'var(--muted)', margin: '0 0 6px', lineHeight: 1.5 }}>
        {n ? `${n} ${n === 1 ? 'person' : 'people'}. ` : ''}Each gets a separate envelope with the same fields, and signs without seeing the others.
      </p>
      {people.map((p, i) => (
        <div key={p.email} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, padding: '9px 0', borderTop: '1px solid var(--line)' }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink)', overflowWrap: 'anywhere' }}>{p.name}</div>
            <div style={{ fontSize: 12, color: 'var(--muted)', overflowWrap: 'anywhere' }}>{p.email}</div>
            {p.error && <div role="alert" style={{ fontSize: 12, color: 'hsl(var(--color-red))', marginTop: 2 }}>Not sent - {p.error}</div>}
          </div>
          {p.note && <span style={{ fontSize: 12, color: 'var(--muted)', flexShrink: 0, maxWidth: '40%', textAlign: 'right', overflowWrap: 'anywhere' }}>{p.note}</span>}
          <button type="button" aria-label={`Remove ${p.name}`} title="Remove" onClick={() => onChange(people.filter((_, j) => j !== i))}
            style={{ background: 'none', border: 'none', color: 'var(--muted)', cursor: 'pointer', display: 'flex', padding: 2, flexShrink: 0 }}><X size={13} /></button>
        </div>
      ))}
      {adding && (
        <div style={{ display: 'grid', gap: 6, padding: '10px 0', borderTop: '1px solid var(--line)' }}>
          {NameBox
            ? <NameBox value={draft.name} employees={employees} placeholder="Full name - type to search"
                onChange={(v) => setDraft(d => ({ ...d, name: v }))}
                onPick={(emp) => { if (add([{ name: `${emp.firstName || ''} ${emp.lastName || ''}`.trim(), email: emp.workEmail || emp.personalEmail || '' }])) setDraft({ name: '', email: '' }); }} />
            : <input className="form-input" placeholder="Full name" value={draft.name} onChange={e => setDraft(d => ({ ...d, name: e.target.value }))} style={{ width: '100%', fontSize: 12 }} />}
          <div style={{ display: 'flex', gap: 6 }}>
            <input className="form-input" placeholder="email@…" value={draft.email} aria-label="Email"
              onChange={e => setDraft(d => ({ ...d, email: e.target.value }))} onKeyDown={e => { if (e.key === 'Enter') addDraft(); }}
              style={{ flex: 1, minWidth: 0, fontSize: 12 }} />
            <button type="button" className="primary-btn" onClick={addDraft} style={{ fontSize: 12, padding: '5px 12px' }}>Add</button>
          </div>
        </div>
      )}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', padding: '10px 0 0', borderTop: n || adding ? '1px solid var(--line)' : 'none' }}>
        <button type="button" className="secondary-btn" onClick={() => setAdding(a => !a)} aria-expanded={adding}
          style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}><Plus size={11} /> Add People</button>
        <button type="button" className="secondary-btn" onClick={() => setPaste(true)} style={{ fontSize: 12 }}>Paste a List</button>
      </div>
      {paste && <PasteList onAdd={add} onClose={() => setPaste(false)} />}
    </div>
  );
}
