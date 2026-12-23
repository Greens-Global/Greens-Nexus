// PDF template fields (Pranshu, 12/18/2026). A PDF opened in PDF Tools is
// saved as a Documents template WITH its page as it is - the file is kept
// byte for byte, so nothing about its format can move - and the blanks on it
// become fields: boxes the person fills while signing (text, a number, a
// date, a checkbox, a choice, a signature) and Variable boxes Nexus prints
// from the packet ({{full_name}}, {{job_title}}, a custom one). In an HR
// packet the template is picked like any other; each box reaches the new
// hire as a Nexus Sign field (backend/pdf_templates.py).
//
// One sheet for both doors: Save As Template in PDF Tools (`file`) and Edit
// Fields on a PDF template in Documents > Templates (`template`). A field's
// place is a fraction of its page, exactly what Nexus Sign's own placed
// fields use, so what is drawn here is where the signer's box sits.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ALargeSmall, Braces, CalendarCheck, CalendarDays, CheckSquare, ChevronDown, CircleDot, Hash, PenTool, Trash2, Type, User, X } from 'lucide-react';
import { api } from '../api';
import { Modal } from '../tasks/components';
import { PdfDoc } from './esign/PdfDoc';
import { Spinner } from './AsyncState';
import { TEMPLATE_CATEGORIES } from '../lib/templateCategories';
import { slugifyToken } from '../lib/mergeFieldTypes';
import { FS } from '../lib/typeScale';

const PERSON = 'employee';
const SIGNERS = [[PERSON, 'The Person'], ['company', 'Company']];
const COLOR = {
  [PERSON]: { solid: '#166534', soft: 'rgba(22,101,52,0.10)' },
  company: { solid: '#1d4ed8', soft: 'rgba(29,78,216,0.10)' },
  merge: { solid: '#0f766e', soft: 'rgba(15,118,110,0.10)' },
};

// What can be placed. `make` is what the field carries; w / h its first size.
export const KINDS = [
  { key: 'text', label: 'Text And Numbers', hint: 'Letters, numbers or both: a name, an address, a phone number', Icon: ALargeSmall, w: 0.2, h: 0.024, make: { type: 'text' } },
  { key: 'number', label: 'Number', hint: 'Digits only', Icon: Hash, w: 0.1, h: 0.024, make: { type: 'text', format: 'number' } },
  { key: 'date', label: 'Date', hint: 'Typed as MM/DD/YYYY', Icon: CalendarDays, w: 0.12, h: 0.024, make: { type: 'text', format: 'date_mmddyyyy' } },
  { key: 'check', label: 'Checkbox', hint: 'Yes or no: ticked or left empty', Icon: CheckSquare, w: 0.018, h: 0.014, make: { type: 'check', required: false } },
  { key: 'dropdown', label: 'Dropdown', hint: 'One answer from a list', Icon: ChevronDown, w: 0.16, h: 0.026, make: { type: 'dropdown', options: ['Option 1', 'Option 2'] } },
  { key: 'radio', label: 'Choice', hint: 'One answer, every choice shown', Icon: CircleDot, w: 0.16, h: 0.06, make: { type: 'radio', options: ['Option 1', 'Option 2'] } },
  { key: 'sign', label: 'Signature', hint: 'Where they sign', Icon: PenTool, w: 0.24, h: 0.045, make: { type: 'sign' } },
  { key: 'initials', label: 'Initials', hint: 'Their initials', Icon: Type, w: 0.07, h: 0.03, make: { type: 'initials' } },
  { key: 'name', label: 'Their Name', hint: 'Fills itself with the signer\'s name', Icon: User, w: 0.18, h: 0.024, make: { type: 'name' } },
  { key: 'signed', label: 'Date Signed', hint: 'Fills itself when they sign', Icon: CalendarCheck, w: 0.12, h: 0.024, make: { type: 'date' } },
  { key: 'merge', label: 'Variable', hint: 'Printed by Nexus: name, job title, start date', Icon: Braces, w: 0.2, h: 0.024, make: { type: 'merge', merge: 'full_name' } },
];
const KIND = Object.fromEntries(KINDS.map(k => [k.key, k]));

// A text box may be held to a shape; the server checks it when they sign.
const FORMATS = [
  ['', 'Text And Numbers'], ['number', 'Number'], ['date_mmddyyyy', 'Date (MM/DD/YYYY)'], ['money', 'Dollar Amount'],
  ['percent', 'Percent'], ['zip', 'ZIP Code'], ['ssn', 'Social Security Number'], ['ein', 'Employer ID Number (EIN)'],
  ['routing', 'Bank Routing Number'], ['account', 'Bank Account Number'],
];
const PRIVATE_FORMATS = ['ssn', 'routing', 'account'];
const AUTO = ['name', 'date'];     // filled by Nexus Sign itself, so never "required"

const isRequired = (f) => f.type !== 'merge' && !AUTO.includes(f.type) && f.required !== false;

/** Which palette row a stored field is. */
export function kindOf(f) {
  if (f.type === 'merge') return 'merge';
  if (f.type === 'date') return 'signed';
  if (f.type === 'text' && f.format === 'number') return 'number';
  if (f.type === 'text' && f.format === 'date_mmddyyyy') return 'date';
  return KIND[f.type] ? f.type : 'text';
}

const words = (token) => String(token || '').replace(/[._]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
/** The words a box shows on the page and in the list. */
export const fieldName = (f, labels = {}) => (f.type === 'merge'
  ? (labels[f.merge] || words(f.merge) || 'Variable')
  : (f.label || KIND[kindOf(f)].label));
const choices = (f) => [...new Set((f.options || []).map(o => String(o).trim()).filter(Boolean))];

/** Why the template cannot be saved yet, in words, or ''. */
export function saveProblem(name, fields) {
  if (!String(name || '').trim()) return 'Give the template a name.';
  const few = fields.find(f => (f.type === 'dropdown' || f.type === 'radio') && choices(f).length < 2);
  if (few) return `"${fieldName(few)}" needs at least two choices.`;
  if (fields.some(f => f.type === 'merge' && !f.merge)) return 'Pick which variable each Variable box prints.';
  return '';
}

const newId = () => `f${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const LABEL = { fontSize: FS.label, fontWeight: 600, color: 'var(--ink)', display: 'block', margin: '12px 0 5px' };
const HEAD = { fontSize: FS.title, fontWeight: 700, color: 'var(--ink)', margin: 0 };
const NOTE = { fontSize: FS.label, color: 'var(--muted)', lineHeight: 1.5, margin: '4px 0 0' };
const RULE = { border: 0, borderTop: '1px solid var(--line)', margin: '16px 0' };

export default function PdfTemplateSheet({ file = null, template = null, defaultName = '', onClose, onSaved, toastErr }) {
  const [pdf, setPdf] = useState(file);
  const [loadError, setLoadError] = useState('');
  const [name, setName] = useState(template?.name || defaultName);
  const [category, setCategory] = useState(template?.category || 'hr');
  const [fields, setFields] = useState(() => template?.content?.fields || []);
  const [initial] = useState(() => JSON.stringify([template?.name || defaultName, template?.category || 'hr', template?.content?.fields || []]));
  const [tool, setTool] = useState('');          // the palette row in hand; a click on the page places it
  const [signer, setSigner] = useState(PERSON);
  const [mustFill, setMustFill] = useState(true);   // Required or Optional, for the next field placed
  const [sel, setSel] = useState('');
  const [variables, setVariables] = useState([]);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState('');
  const dragState = useRef(null);
  const settingsRef = useRef(null);

  // An existing template: its own file, as it is (never the outlined preview).
  const templateId = template?.id || '';
  const storedName = template?.content?.file?.name || 'template.pdf';
  useEffect(() => {
    if (file || !templateId) return undefined;
    let live = true;
    api.docTemplatePdfFile(templateId)
      .then(r => { if (live) setPdf(new File([r.blob], storedName, { type: 'application/pdf' })); })
      .catch(e => { if (live) setLoadError(e?.message || 'Could not open the template\'s PDF.'); });
    return () => { live = false; };
  }, [file, templateId, storedName]);

  useEffect(() => {
    let live = true;
    api.getDocVariables().then(v => { if (live) setVariables(Array.isArray(v) ? v : []); }).catch(() => {});
    return () => { live = false; };
  }, []);
  const varLabels = useMemo(() => Object.fromEntries(variables.map(v => [v.token, v.label])), [variables]);
  const varGroups = useMemo(() => {
    const groups = new Map();
    // A variable about the template itself is not something a form prints in a box.
    for (const v of variables) {
      if (v.group === 'Template') continue;
      if (!groups.has(v.group)) groups.set(v.group, []);
      groups.get(v.group).push(v);
    }
    return [...groups.entries()];
  }, [variables]);

  const selected = fields.find(f => f.id === sel) || null;
  const patch = useCallback((id, change) => setFields(fs => fs.map(f => (f.id === id ? { ...f, ...change } : f))), []);
  const remove = useCallback((id) => { setFields(fs => fs.filter(f => f.id !== id)); setSel(s => (s === id ? '' : s)); }, []);

  function place(page, x, y, key = tool) {
    const kind = KIND[key];
    if (!kind) return;
    const id = newId();
    // The click is where the answer starts: its left edge, on the line.
    const field = { id, page, w: kind.w, h: kind.h, x: clamp(x, 0, 1 - kind.w), y: clamp(y - kind.h / 2, 0, 1 - kind.h),
      label: '', required: mustFill && !AUTO.includes(kind.make.type), ...kind.make };
    if (field.type !== 'merge') field.role = signer;
    setFields(fs => [...fs, field]);
    setSel(id);
  }

  // One move per frame, as the Nexus Sign placer does: a mouse reports far
  // more moves than the page can draw, and the last position always lands.
  const moveField = useCallback((s) => {
    const dx = (s.x - s.startX) / s.rect.width, dy = (s.y - s.startY) / s.rect.height;
    patch(s.id, s.mode === 'move'
      ? { x: clamp(s.orig.x + dx, 0, 1 - s.orig.w), y: clamp(s.orig.y + dy, 0, 1 - s.orig.h) }
      : { w: clamp(s.orig.w + dx, 0.008, 1 - s.orig.x), h: clamp(s.orig.h + dy, 0.008, 1 - s.orig.y) });
  }, [patch]);
  const onDrag = useCallback((e) => {
    const s = dragState.current;
    if (!s) return;
    s.x = e.clientX; s.y = e.clientY;
    if (!s.raf) s.raf = requestAnimationFrame(() => { s.raf = 0; if (dragState.current === s) moveField(s); });
  }, [moveField]);
  const endDrag = useCallback(() => {
    const s = dragState.current;
    if (s?.raf) { cancelAnimationFrame(s.raf); moveField(s); }
    dragState.current = null;
    window.removeEventListener('pointermove', onDrag);
  }, [onDrag, moveField]);
  useEffect(() => endDrag, [endDrag]);
  const startDrag = (e, f, mode) => {
    e.stopPropagation(); e.preventDefault();
    const pageEl = e.currentTarget.closest('[data-ptpage]');
    if (!pageEl) return;
    setSel(f.id);
    e.currentTarget.closest('[data-field]')?.focus({ preventScroll: true });
    dragState.current = { id: f.id, mode, rect: pageEl.getBoundingClientRect(), startX: e.clientX, startY: e.clientY, x: e.clientX, y: e.clientY, orig: { ...f } };
    window.addEventListener('pointermove', onDrag);
    window.addEventListener('pointerup', endDrag, { once: true });
    window.addEventListener('pointercancel', endDrag, { once: true });
  };

  // A focused box by keyboard: arrows nudge it onto its line, Delete removes it.
  // Only the box's own keys - anywhere else the arrows still scroll the page.
  const onFieldKey = (e, f) => {
    if (e.target !== e.currentTarget) return;
    const step = e.shiftKey ? 0.01 : 0.002;
    const move = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (move) {
      e.preventDefault();
      patch(f.id, { x: clamp(f.x + move[0], 0, 1 - f.w), y: clamp(f.y + move[1], 0, 1 - f.h) });
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      remove(f.id);
    }
  };

  const overlay = (pageIdx) => (
    <div data-ptpage style={{ position: 'absolute', inset: 0, cursor: tool ? 'crosshair' : 'default' }}
      onClick={(e) => {
        if (!tool) { setSel(''); return; }
        const r = e.currentTarget.getBoundingClientRect();
        place(pageIdx, (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
      }}
      onDragOver={e => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        const key = e.dataTransfer.getData('pdf-field');
        const r = e.currentTarget.getBoundingClientRect();
        if (key) place(pageIdx, (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height, key);
      }}>
      {fields.filter(f => f.page === pageIdx).map(f => {
        const c = f.type === 'merge' ? COLOR.merge : (COLOR[f.role] || COLOR.company);
        const on = f.id === sel;
        const Icon = KIND[kindOf(f)].Icon;
        return (
          <div key={f.id} data-field={f.id} data-on={on ? '' : undefined} role="group" tabIndex={0}
            aria-label={`${fieldName(f, varLabels)} field${on ? ', selected' : ''}`}
            onPointerDown={(e) => startDrag(e, f, 'move')} onClick={e => e.stopPropagation()}
            onFocus={() => {
              setSel(f.id);
              // Its settings sit under the list of fields, often below the fold.
              requestAnimationFrame(() => settingsRef.current?.scrollIntoView?.({ block: 'nearest' }));
            }} onKeyDown={(e) => onFieldKey(e, f)}
            style={{ position: 'absolute', left: `${f.x * 100}%`, top: `${f.y * 100}%`, width: `${f.w * 100}%`, height: `${f.h * 100}%`,
              boxSizing: 'border-box', border: `${on ? 2 : 1.5}px ${f.type === 'merge' ? 'dashed' : 'solid'} ${c.solid}`, background: c.soft,
              borderRadius: 3, cursor: 'grab', touchAction: 'none', display: 'flex', alignItems: 'center', overflow: 'visible',
              zIndex: on ? 2 : 1, fontFamily: 'Inter,sans-serif' }}>
            <span style={{ fontSize: FS.meta, fontWeight: 600, color: c.solid, display: 'inline-flex', alignItems: 'center', gap: 3, paddingLeft: 2,
              pointerEvents: 'none', whiteSpace: 'nowrap', overflow: 'hidden', maxWidth: '100%', lineHeight: 1 }}>
              {f.h >= 0.02 && <Icon size={10} aria-hidden="true" style={{ flexShrink: 0 }} />}
              {isRequired(f) && <span aria-hidden="true" style={{ color: 'hsl(var(--color-red))' }}>*</span>}
              {f.w >= 0.05 ? fieldName(f, varLabels) : ''}
            </span>
            {on && (
              <>
                <button type="button" aria-label="Remove field" onPointerDown={e => e.stopPropagation()}
                  onClick={(e) => { e.stopPropagation(); remove(f.id); }}
                  style={{ position: 'absolute', top: -10, right: -10, width: 18, height: 18, borderRadius: '50%', background: c.solid, color: '#fff',
                    border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 0 }}>
                  <X size={11} aria-hidden="true" />
                </button>
                <span onPointerDown={(e) => startDrag(e, f, 'resize')} aria-hidden="true"
                  style={{ position: 'absolute', bottom: -6, right: -6, width: 11, height: 11, borderRadius: 2, background: '#fff',
                    border: `2px solid ${c.solid}`, cursor: 'nwse-resize', touchAction: 'none' }} />
              </>
            )}
          </div>
        );
      })}
    </div>
  );

  const save = async () => {
    const why = saveProblem(name, fields);
    if (why) { setProblem(why); return false; }
    setSaving(true); setProblem('');
    const clean = fields.map(f => ((f.type === 'dropdown' || f.type === 'radio') ? { ...f, options: choices(f) } : f));
    try {
      let saved;
      if (template) {
        await api.updateDocTemplate(template.id, { name: name.trim(), category, content: { ...template.content, fields: clean } });
        // Saving its fields is releasing them: packets read the published version.
        saved = await api.publishDocTemplate(template.id);
      } else {
        const form = new FormData();
        form.append('file', pdf, pdf.name || 'document.pdf');
        form.append('name', name.trim());
        form.append('category', category);
        form.append('fields', JSON.stringify(clean));
        saved = await api.createPdfTemplate(form);
      }
      onSaved?.(saved);
      return true;
    } catch (e) {
      const text = e?.message || 'Could not save the template.';
      setProblem(text); toastErr?.(text);
      return false;
    } finally {
      setSaving(false);
    }
  };

  const dirty = JSON.stringify([name, category, fields]) !== initial;
  const people = fields.filter(f => f.type !== 'merge').length;
  const vars = fields.length - people;
  const selKind = selected ? KIND[kindOf(selected)] : null;
  const listed = selected?.type === 'merge' && variables.some(v => v.token === selected.merge && v.group !== 'Template');
  // Until the list arrives, the variable a box already names stands as its own row.
  const pending = selected?.type === 'merge' && !variables.length && !!selected.merge;

  return (
    <Modal zIndex={4200} width={1400} onClose={onClose} isDirty={dirty && !saving}
      onSave={async () => { if (await save()) onClose(); }}
      title={template ? `Fields On ${template.name}` : 'Save As Template'}
      footer={(close) => (
        <>
          {problem && <span role="alert" style={{ marginRight: 'auto', fontSize: FS.body, color: 'hsl(var(--color-red))' }}>{problem}</span>}
          <button type="button" className="secondary-btn" onClick={() => close()}>Cancel</button>
          <button type="button" className="primary-btn" disabled={saving || !pdf} onClick={async () => { if (await save()) close(); }}>
            {saving ? 'Saving...' : template ? 'Save Fields' : 'Save Template'}
          </button>
        </>
      )}>
      {/* The page and the panel take the whole body (the negative margin undoes the sheet's padding); each scrolls itself. */}
      <div className="nx-fill" style={{ flexDirection: 'row', margin: -20, background: 'var(--bg, #f3f4f6)' }}>
        <div style={{ flex: 1, minWidth: 0, overflowY: 'auto', padding: '26px 20px' }}>
          {loadError ? <p role="alert" style={{ fontSize: FS.body, color: 'hsl(var(--color-red))', textAlign: 'center' }}>{loadError}</p>
            : pdf ? <PdfDoc file={pdf} renderOverlay={overlay} />
              : <div style={{ padding: 40, textAlign: 'center' }}><Spinner size="section" /></div>}
        </div>

        <div style={{ width: 340, flexShrink: 0, overflowY: 'auto', background: 'var(--card)', borderLeft: '1px solid var(--line)', padding: '16px 18px 24px' }}>
          <label style={{ ...LABEL, marginTop: 0 }} htmlFor="pt-name">Template Name</label>
          <input id="pt-name" className="form-input" value={name} maxLength={200} placeholder="Form W-4" style={{ width: '100%' }}
            onChange={e => { setName(e.target.value); setProblem(''); }} />
          <label style={LABEL} htmlFor="pt-category">Category</label>
          <select id="pt-category" className="form-input" value={category} style={{ width: '100%' }} onChange={e => setCategory(e.target.value)}>
            {!TEMPLATE_CATEGORIES.some(([k]) => k === category) && <option value={category}>{category}</option>}
            {TEMPLATE_CATEGORIES.filter(([k]) => k !== 'letterhead').map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
          <p style={NOTE}>The pages stay exactly as they are in PDF Tools. Only the fields below are added on top.</p>

          <hr style={RULE} />
          <h3 style={HEAD}>Add A Field</h3>
          <p style={NOTE}>Pick a field, then click the page where the answer starts. Drag a field to move it, pull its corner to size it.</p>
          <label style={LABEL} htmlFor="pt-signer">Filled By</label>
          <select id="pt-signer" className="form-input" value={signer} style={{ width: '100%' }} onChange={e => setSigner(e.target.value)}>
            {SIGNERS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
          <label style={LABEL} htmlFor="pt-must">New Fields Are</label>
          <select id="pt-must" className="form-input" value={mustFill ? 'required' : 'optional'} style={{ width: '100%' }} onChange={e => setMustFill(e.target.value === 'required')}>
            <option value="required">Required</option>
            <option value="optional">Optional</option>
          </select>
          <p style={NOTE}>A required field shows a red *. A checkbox starts optional. Click any field on the page to change it.</p>
          <div style={{ marginTop: 10 }}>
            {KINDS.map(k => {
              const on = tool === k.key;
              return (
                <button key={k.key} type="button" draggable aria-pressed={on} data-kind={k.key}
                  onDragStart={e => e.dataTransfer.setData('pdf-field', k.key)}
                  // Picking one up lets go of the box in hand: its handles would sit over the next blank.
                  onClick={() => { setTool(on ? '' : k.key); if (!on) setSel(''); }}
                  style={{ display: 'flex', alignItems: 'center', gap: 10, width: '100%', padding: '7px 6px', background: on ? 'var(--mist)' : 'transparent',
                    border: 0, borderTop: '1px solid var(--line)', cursor: 'pointer', textAlign: 'left', fontFamily: 'Inter,sans-serif', color: 'var(--ink)' }}>
                  <k.Icon size={15} aria-hidden="true" style={{ flexShrink: 0, color: k.key === 'merge' ? COLOR.merge.solid : 'var(--pine)' }} />
                  <span style={{ minWidth: 0 }}>
                    <span style={{ display: 'block', fontSize: FS.body, fontWeight: on ? 700 : 600 }}>{k.label}</span>
                    <span style={{ display: 'block', fontSize: FS.meta, color: 'var(--muted)' }}>{k.hint}</span>
                  </span>
                </button>
              );
            })}
          </div>
          {tool && <p style={{ ...NOTE, color: 'var(--ink)' }}>Click the page to place a {KIND[tool].label}. Click its row again to put it down.</p>}

          {selected && (
            <div ref={settingsRef}>
              <hr style={RULE} />
              <h3 style={HEAD}>{selKind.label}</h3>
              {selected.type === 'merge' ? (
                <>
                  <label style={LABEL} htmlFor="pt-var">Prints</label>
                  <select id="pt-var" className="form-input" value={listed || pending ? selected.merge : '__new'} style={{ width: '100%' }}
                    onChange={e => patch(selected.id, { merge: e.target.value === '__new' ? '' : e.target.value })}>
                    {pending && <option value={selected.merge}>{words(selected.merge)}</option>}
                    {varGroups.map(([group, list]) => (
                      <optgroup key={group} label={group}>
                        {list.map(v => <option key={v.token} value={v.token}>{v.label}</option>)}
                      </optgroup>
                    ))}
                    <option value="__new">A New Variable...</option>
                  </select>
                  {!listed && !pending && (
                    <>
                      <label style={LABEL} htmlFor="pt-newvar">Variable Name</label>
                      <input id="pt-newvar" key={selected.id} className="form-input" style={{ width: '100%' }} placeholder="Shirt Size"
                        defaultValue={words(selected.merge)}
                        onChange={e => { patch(selected.id, { merge: e.target.value.trim() ? slugifyToken(e.target.value) : '' }); setProblem(''); }} />
                    </>
                  )}
                  <p style={NOTE}>Nexus prints this from the packet. A variable nothing fills is left for the person to type while signing.</p>
                </>
              ) : (
                <>
                  <label style={LABEL} htmlFor="pt-label">Field Name</label>
                  <input id="pt-label" className="form-input" value={selected.label || ''} maxLength={120} style={{ width: '100%' }}
                    placeholder={selKind.key === 'check' ? 'Single Or Married Filing Separately' : 'First Name'}
                    onChange={e => patch(selected.id, { label: e.target.value })} />
                  <p style={NOTE}>Shown in the empty box, and named if they leave it blank.</p>
                  <label style={LABEL} htmlFor="pt-role">Filled By</label>
                  <select id="pt-role" className="form-input" value={selected.role || PERSON} style={{ width: '100%' }}
                    onChange={e => patch(selected.id, { role: e.target.value })}>
                    {SIGNERS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                    {!SIGNERS.some(([k]) => k === selected.role) && selected.role && <option value={selected.role}>{words(selected.role)}</option>}
                  </select>
                  {!AUTO.includes(selected.type) && (
                    <>
                      <label style={LABEL} htmlFor="pt-required">Required Or Optional</label>
                      <select id="pt-required" className="form-input" value={isRequired(selected) ? 'required' : 'optional'} style={{ width: '100%' }}
                        onChange={e => patch(selected.id, { required: e.target.value === 'required' })}>
                        <option value="required">{selected.type === 'check' ? 'Required - it must be ticked to finish' : 'Required - they cannot finish with it empty'}</option>
                        <option value="optional">Optional - they may leave it empty</option>
                      </select>
                    </>
                  )}
                  {selected.type === 'text' && (
                    <>
                      <label style={LABEL} htmlFor="pt-format">Answer</label>
                      <select id="pt-format" className="form-input" value={selected.format || ''} style={{ width: '100%' }}
                        onChange={e => patch(selected.id, { format: e.target.value, sensitive: PRIVATE_FORMATS.includes(e.target.value) })}>
                        {FORMATS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                      </select>
                      {PRIVATE_FORMATS.includes(selected.format) && <p style={NOTE}>Kept private: masked on every screen and printed only in the signed copy.</p>}
                    </>
                  )}
                  {(selected.type === 'dropdown' || selected.type === 'radio') && (
                    <>
                      <label style={LABEL} htmlFor="pt-options">Choices</label>
                      <textarea id="pt-options" className="form-input" rows={4} style={{ width: '100%', resize: 'vertical' }}
                        value={(selected.options || []).join('\n')} onChange={e => { patch(selected.id, { options: e.target.value.split('\n') }); setProblem(''); }} />
                      <p style={NOTE}>One on each line, at least two.</p>
                    </>
                  )}
                </>
              )}
              <button type="button" className="secondary-btn" onClick={() => remove(selected.id)}
                style={{ marginTop: 14, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Trash2 size={13} aria-hidden="true" /> Remove Field
              </button>
            </div>
          )}

          <hr style={RULE} />
          <p style={{ ...NOTE, margin: 0 }}>
            {fields.length === 0 ? 'No fields yet.'
              : `${people} to fill${vars ? `, ${vars} printed by Nexus` : ''}.`}
          </p>
        </div>
      </div>
    </Modal>
  );
}
