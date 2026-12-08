// The section editor for interview questionnaires (Neil, 12/08/2026) - the
// model and its rules are sectionModel.js.
import { useRef } from 'react';
import { Plus, X, ArrowUp, ArrowDown } from 'lucide-react';
import { BUILT_IN, MAX_SECTIONS, newId, row } from './sectionModel';

const move = (list, i, by) => {
  const j = i + by;
  if (j < 0 || j >= list.length) return list;
  const next = [...list];
  [next[i], next[j]] = [next[j], next[i]];
  return next;
};

const iconBtn = { background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'inline-flex', padding: 4, borderRadius: 6 };
const addBtn = { background: 'none', border: 'none', cursor: 'pointer', color: 'var(--pine)', fontWeight: 600, fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 4, padding: '6px 0', fontFamily: 'inherit' };
const bare = { flex: 1, minWidth: 0, border: 'none', outline: 'none', background: 'transparent', fontFamily: 'inherit' };

/** The editor: a name per section, one box per question, + and x on both. */
export function SectionsEditor({ sections, onChange }) {
  const boxes = useRef({});
  const setSection = (si, patch) => onChange(sections.map((s, i) => (i === si ? { ...s, ...patch } : s)));
  const setRows = (si, rows) => setSection(si, { rows });
  const focusSoon = (key) => setTimeout(() => boxes.current[key]?.focus(), 0);

  const addRow = (si, at) => {
    const fresh = row();
    const rows = [...sections[si].rows];
    rows.splice(at, 0, fresh);
    setRows(si, rows);
    focusSoon(fresh.key);
  };
  const removeRow = (si, ri) => {
    const rows = sections[si].rows.filter((_, i) => i !== ri);
    setRows(si, rows.length ? rows : [row()]);
  };
  const onPaste = (si, ri, e) => {
    // Several lines pasted at once become several questions.
    const lines = (e.clipboardData?.getData('text') || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (lines.length < 2) return;
    e.preventDefault();
    const rows = [...sections[si].rows];
    const fresh = lines.map(t => row(t));
    if (rows[ri].q.trim()) rows.splice(ri + 1, 0, ...fresh); else rows.splice(ri, 1, ...fresh);
    setRows(si, rows);
  };
  const addSection = () => {
    const s = { id: newId('s-'), name: '', rows: [row()] };
    onChange([...sections, s]);
    focusSoon(`name-${s.id}`);
  };

  return (
    <div>
      {sections.map((s, si) => (
        <div key={s.id} style={{ marginTop: 18 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, borderBottom: '1px solid var(--line)', paddingBottom: 4 }}>
            <input ref={el => { boxes.current[`name-${s.id}`] = el; }} value={s.name} maxLength={80}
              aria-label={`Section ${si + 1} name`} placeholder="Section name"
              onChange={e => setSection(si, { name: e.target.value })}
              style={{ ...bare, fontSize: 15, fontWeight: 700, color: 'var(--ink)', padding: '4px 0' }} />
            <button type="button" style={iconBtn} aria-label={`Move section ${si + 1} up`} disabled={si === 0} onClick={() => onChange(move(sections, si, -1))}><ArrowUp size={14} /></button>
            <button type="button" style={iconBtn} aria-label={`Move section ${si + 1} down`} disabled={si === sections.length - 1} onClick={() => onChange(move(sections, si, 1))}><ArrowDown size={14} /></button>
            <button type="button" style={iconBtn} aria-label={`Remove section ${si + 1}`} onClick={() => onChange(sections.filter((_, i) => i !== si))}><X size={15} /></button>
          </div>
          {BUILT_IN[s.id] && s.name.trim() === BUILT_IN[s.id][0] && (
            <div style={{ fontSize: 12, color: 'var(--muted)', margin: '4px 0 2px' }}>{BUILT_IN[s.id][1]}</div>
          )}
          {s.rows.map((r, ri) => (
            <div key={r.key} style={{ display: 'flex', alignItems: 'center', gap: 4, borderBottom: '1px solid var(--line)' }}>
              <span style={{ width: 22, fontSize: 12, color: 'var(--muted)', flexShrink: 0, textAlign: 'right' }}>{ri + 1}.</span>
              <input ref={el => { boxes.current[r.key] = el; }} value={r.q} maxLength={500}
                aria-label={`Section ${si + 1} question ${ri + 1}`} placeholder="Type a question"
                onChange={e => setRows(si, s.rows.map((x, i) => (i === ri ? { ...x, q: e.target.value } : x)))}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addRow(si, ri + 1); } }}
                onPaste={e => onPaste(si, ri, e)}
                style={{ ...bare, fontSize: 13, padding: '9px 6px' }} />
              <button type="button" style={iconBtn} aria-label={`Move question ${ri + 1} up`} disabled={ri === 0} onClick={() => setRows(si, move(s.rows, ri, -1))}><ArrowUp size={13} /></button>
              <button type="button" style={iconBtn} aria-label={`Move question ${ri + 1} down`} disabled={ri === s.rows.length - 1} onClick={() => setRows(si, move(s.rows, ri, 1))}><ArrowDown size={13} /></button>
              <button type="button" style={iconBtn} aria-label={`Remove question ${ri + 1}`} onClick={() => removeRow(si, ri)}><X size={14} /></button>
            </div>
          ))}
          <button type="button" style={addBtn} onClick={() => addRow(si, s.rows.length)}><Plus size={13} /> Add Question</button>
        </div>
      ))}
      <button type="button" className="secondary-btn" style={{ marginTop: 16, display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}
        disabled={sections.length >= MAX_SECTIONS} onClick={addSection}>
        <Plus size={14} /> Add Section
      </button>
    </div>
  );
}
