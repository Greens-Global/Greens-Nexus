// The section editor for interview questionnaires (Neil, 12/08/2026) - the
// model and its rules are sectionModel.js; the look is the "Questionnaire
// editor" block in style.css (.nx-qs-*), so it reads right in light and dark.
import { useLayoutEffect, useRef, useState } from 'react';
import { Plus, X, ArrowUp, ArrowDown } from 'lucide-react';
import { SwitchRow } from '../settings/SettingsUI';
import { BUILT_IN, MAX_SECTIONS, MAX_GUIDE, newId, row } from './sectionModel';

const move = (list, i, by) => {
  const j = i + by;
  if (j < 0 || j >= list.length) return list;
  const next = [...list];
  [next[i], next[j]] = [next[j], next[i]];
  return next;
};
const oneLine = (text) => text.replace(/\s*[\r\n]+\s*/g, ' ');

// A text box as tall as its words, so a long question is read whole.
function GrowText({ boxRef, value, ...props }) {
  const el = useRef(null);
  useLayoutEffect(() => {
    const t = el.current;
    if (!t || !t.scrollHeight) return;      // not laid out (hidden, or a test) - the CSS height stands
    t.style.height = 'auto';
    t.style.height = `${t.scrollHeight + 2}px`;
  }, [value]);
  return <textarea ref={(n) => { el.current = n; boxRef?.(n); }} rows={1} value={value} {...props} />;
}

const Tool = ({ label, danger, children, ...props }) => (
  <button type="button" className={`nx-qs-ico${danger ? ' is-remove' : ''}`} aria-label={label} title={label} {...props}>{children}</button>
);

/** The editor: a name per section, one box per question, + and x on both,
 * and - when Expected Answers is on - what a good answer covers under each. */
export function SectionsEditor({ sections, onChange }) {
  const boxes = useRef({});
  // On by itself when the questionnaire already has answers; a question that
  // has one always shows it, so switching this off never hides saved words.
  const [guides, setGuides] = useState(() => sections.some(s => s.rows.some(r => (r.guide || '').trim())));
  const setSection = (si, patch) => onChange(sections.map((s, i) => (i === si ? { ...s, ...patch } : s)));
  const setRows = (si, rows) => setSection(si, { rows });
  const setRow = (si, ri, patch) => setRows(si, sections[si].rows.map((x, i) => (i === ri ? { ...x, ...patch } : x)));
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
    <div className="nx-qs">
      {/* Showing the answer boxes is not a change to save (data-nx-noguard). */}
      <div className="nx-qs-switches" data-nx-noguard="">
        <SwitchRow id="nx-qs-guides" title="Expected Answers" checked={guides} onChange={setGuides}
          desc="Optional. Write what a good answer covers under any question - the interviewer sees it in the Interview Room." />
      </div>
      {sections.map((s, si) => {
        const count = s.rows.filter(r => r.q.trim()).length;
        const unnamed = !s.name.trim() && count > 0;
        return (
          <section key={s.id} className="nx-qs-sec" aria-label={s.name.trim() || `Section ${si + 1}`}>
            <div className="nx-qs-head">
              <input ref={el => { boxes.current[`name-${s.id}`] = el; }} className="nx-qs-name" value={s.name} maxLength={80}
                aria-label={`Section ${si + 1} name`} aria-invalid={unnamed || undefined} placeholder="Name this section"
                onChange={e => setSection(si, { name: e.target.value })} />
              <span className="nx-qs-count">{count === 1 ? '1 question' : `${count} questions`}</span>
              <span className="nx-qs-tools">
                <Tool label={`Move section ${si + 1} up`} disabled={si === 0} onClick={() => onChange(move(sections, si, -1))}><ArrowUp size={15} /></Tool>
                <Tool label={`Move section ${si + 1} down`} disabled={si === sections.length - 1} onClick={() => onChange(move(sections, si, 1))}><ArrowDown size={15} /></Tool>
                <Tool label={`Remove section ${si + 1}`} danger onClick={() => onChange(sections.filter((_, i) => i !== si))}><X size={16} /></Tool>
              </span>
            </div>
            {BUILT_IN[s.id] && s.name.trim() === BUILT_IN[s.id][0] && <p className="nx-qs-help">{BUILT_IN[s.id][1]}</p>}
            {unnamed && <p className="nx-qs-help is-problem">Give this section a name.</p>}
            <div className="nx-qs-rows">
              {s.rows.map((r, ri) => (
                <div key={r.key} className="nx-qs-row">
                  <span className="nx-qs-num" aria-hidden="true">{ri + 1}</span>
                  <div className="nx-qs-fields">
                    <GrowText boxRef={el => { boxes.current[r.key] = el; }} className="form-input nx-qs-q" value={r.q} maxLength={500}
                      aria-label={`Section ${si + 1} question ${ri + 1}`} placeholder="Type a question"
                      onChange={e => setRow(si, ri, { q: oneLine(e.target.value) })}
                      onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addRow(si, ri + 1); } }}
                      onPaste={e => onPaste(si, ri, e)} />
                    {(guides || (r.guide || '').trim()) && (
                      <GrowText className="form-input nx-qs-guide" value={r.guide || ''} maxLength={MAX_GUIDE}
                        aria-label={`Expected answer for section ${si + 1} question ${ri + 1}`}
                        placeholder="Expected answer (optional) - what a good answer covers"
                        onChange={e => setRow(si, ri, { guide: e.target.value })} />
                    )}
                  </div>
                  <span className="nx-qs-tools">
                    <Tool label={`Move question ${ri + 1} up`} disabled={ri === 0} onClick={() => setRows(si, move(s.rows, ri, -1))}><ArrowUp size={14} /></Tool>
                    <Tool label={`Move question ${ri + 1} down`} disabled={ri === s.rows.length - 1} onClick={() => setRows(si, move(s.rows, ri, 1))}><ArrowDown size={14} /></Tool>
                    <Tool label={`Remove question ${ri + 1}`} danger onClick={() => removeRow(si, ri)}><X size={15} /></Tool>
                  </span>
                </div>
              ))}
            </div>
            <button type="button" className="secondary-btn nx-qs-add" onClick={() => addRow(si, s.rows.length)}>
              <Plus size={14} aria-hidden="true" /> Add Question
            </button>
          </section>
        );
      })}
      <div className="nx-qs-foot">
        <button type="button" className="secondary-btn nx-qs-add" disabled={sections.length >= MAX_SECTIONS} onClick={addSection}>
          <Plus size={14} aria-hidden="true" /> Add Section
        </button>
        {sections.length >= MAX_SECTIONS && <span className="nx-qs-help">A questionnaire can have at most {MAX_SECTIONS} sections.</span>}
      </div>
    </div>
  );
}
