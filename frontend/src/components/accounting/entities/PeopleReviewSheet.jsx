import { useMemo, useState } from 'react';
import { api } from '../../../api';
import { Modal } from '../../../tasks/components';
import { FS } from '../../../lib/typeScale';
import LoadingButton from '../../../ui/LoadingButton';
import { PERSON_TYPES, peopleOf } from './entityWords';

// Review Them (Neil, 12/17/2026: "We have several individual 'entities' that are
// just people"): the entities whose name reads as a person or a married couple
// and that have no type yet, each OFFERED - ticked, with what it looks like and
// who the people are. Only the rows left ticked are saved, each through the
// entity's own save (PUT /accounting/entities/{code}, its rev checked). A record
// that already names its people (Sahil & Charmi Desai had both as signers) keeps
// them. A person who has an entity of their own (Rajesh Kadakia) is linked to it
// inside their couple, so each page names the other.

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z]/g, '');

export default function PeopleReviewSheet({ rows, entities = [], onClose, onSaved }) {
  const [pick, setPick] = useState(() => Object.fromEntries(rows.map((r) => [r.code, { on: true, type: r.suggested }])));
  const [error, setError] = useState('');
  const individuals = useMemo(() => {
    const out = {};
    rows.forEach((r) => { if ((pick[r.code]?.type || r.suggested) === 'individual') out[norm(r.name)] = r.code; });
    entities.forEach((e) => { if (e.person === 'individual' || e.entityType === 'individual') out[norm(e.name)] = e.code; });
    return out;
  }, [rows, entities, pick]);
  const peopleFor = (r) => (r.signerNames?.length ? r.signerNames : peopleOf(r.name, pick[r.code]?.type));
  const picked = rows.filter((r) => pick[r.code]?.on);
  const set = (code, patch) => setPick((p) => ({ ...p, [code]: { ...p[code], ...patch } }));

  const [done, setDone] = useState(() => new Set());
  const save = async () => {
    setError('');
    if (!picked.length) return false;
    const failed = [];
    const saved = new Set(done);
    for (const r of picked) {
      if (saved.has(r.code)) continue; // saved on an earlier try - its rev has moved on
      const type = pick[r.code].type;
      const body = { rev: r.rev || 0, entityType: type };
      if (!r.signerNames?.length) {
        body.signers = peopleOf(r.name, type).map((name) => {
          const own = type === 'joint' ? individuals[norm(name)] : '';
          return { name, title: '', email: '', ...(own && own !== r.code ? { code: own } : {}) };
        });
      }
      try {
        await api.saveLegalEntity(r.code, body);
        saved.add(r.code);
      } catch (e) {
        failed.push(`${r.name}: ${e?.message || 'not saved'}`);
      }
    }
    setDone(saved);
    if (failed.length) {
      setError(failed.join(' '));
      throw new Error('some not saved');
    }
    return onSaved;
  };

  const footer = (
    <div className="modal-footer" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
      {error ? <span role="alert" style={{ color: 'var(--danger, #dc2626)', fontSize: FS.body, flex: 1 }}>{error}</span> : <span style={{ flex: 1 }} />}
      <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
      <LoadingButton className="primary-btn" onClick={save} disabled={!picked.length} busyLabel="Saving…" doneLabel="Saved">
        {picked.length === 1 ? 'Mark 1 as a Person' : `Mark ${picked.length} as People`}
      </LoadingButton>
    </div>
  );

  return (
    <Modal title="Entities That Look Like People" onClose={onClose} footer={footer} width="760px">
      <p className="ent-muted" style={{ fontSize: FS.body, margin: '0 0 10px' }}>
        Their names read as a person or a married couple, and no type is recorded for them yet. Untick any that is really a company.
        A person has no formation, registered agent or owners - what they own is recorded on each entity they own.
      </p>
      <div>
        {rows.map((r) => {
          const p = pick[r.code];
          return (
            <div key={r.code} className="ent-pick">
              <input type="checkbox" checked={p.on} onChange={(e) => set(r.code, { on: e.target.checked })} aria-label={`Mark ${r.name}`} style={{ marginTop: 3 }} />
              <div style={{ minWidth: 0, opacity: p.on ? 1 : 0.55 }}>
                <div style={{ color: 'var(--text-primary)' }}>{r.name}<span className="ent-code" style={{ display: 'inline', marginLeft: 8 }}>{r.code}</span></div>
                <div className="ent-muted" style={{ fontSize: FS.label }}>
                  {peopleFor(r).join(' and ')}
                  {r.signerNames?.length ? ' - already on its record' : ''}
                  {p.type === 'joint' && !r.signerNames?.length && peopleOf(r.name, 'joint').some((n) => individuals[norm(n)])
                    ? ` - linked to ${peopleOf(r.name, 'joint').filter((n) => individuals[norm(n)]).join(', ')}'s own entity` : ''}
                </div>
              </div>
              <select className="form-input" value={p.type} disabled={!p.on} aria-label={`What ${r.name} is`} onChange={(e) => set(r.code, { type: e.target.value })}>
                {PERSON_TYPES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select>
            </div>
          );
        })}
      </div>
    </Modal>
  );
}
