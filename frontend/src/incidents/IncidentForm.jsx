// New Incident (Neil, 12/07/2026): the manager's write-up AND the corrective
// action, one scrolling sheet - who and when, what happened, the facts and
// the evidence, the employee's side, then the level (Nexus suggests it from
// the 12 months before), what is expected and the follow-up date. Continue
// checks it (the server's rules, every problem listed at once) and the case
// opens ready to issue - nothing waits on HR, who get a copy when it is
// issued.
//
// The exceptions go to HR first, and the sheet says so the moment one is
// chosen: an item like harassment, threats or fitness for duty, sick
// call-ins, a yes to the screening question, a Final Written Warning, a
// suspension or a termination.
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Paperclip, Plus, Search, Trash2, X } from 'lucide-react';
import { api } from '../api';
import { Modal, DateField } from '../tasks/components';
import { SkeletonBlocks } from '../components/AsyncState';
import { uploadToSupabase } from '../investor/lib/upload';
import { filesFromPaste } from '../tasks/lib';
import { FS } from '../lib/typeScale';
import { BODY, ERR, H2, HAIR, HINT, LABEL, day, problemsOf } from './lib';

const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const FILE_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/gif'];

function YesNo({ value, onChange, name }) {
  return (
    <div role="radiogroup" aria-label={name} style={{ display: 'inline-flex', gap: 6 }}>
      {['yes', 'no'].map((v) => (
        <button key={v} type="button" role="radio" aria-checked={value === v}
          className={value === v ? 'primary-btn' : 'secondary-btn'} style={{ padding: '5px 14px', fontSize: FS.body }}
          onClick={() => onChange(v)}>{v === 'yes' ? 'Yes' : 'No'}</button>
      ))}
    </div>
  );
}

// A field's caption. `group` makes it a captioned group instead of a <label>:
// a <label> around buttons (Yes / No, a date box) names every button after the
// whole caption, so a screen reader hears the question instead of "Yes".
function Field({ label, hint, children, style, group = false }) {
  const Tag = group ? 'div' : 'label';
  return (
    <Tag style={{ display: 'block', marginBottom: 12, ...style }} {...(group ? { role: 'group', 'aria-label': label } : {})}>
      <span style={LABEL}>{label}</span>
      {children}
      {hint && <span style={{ ...HINT, display: 'block', marginTop: 4 }}>{hint}</span>}
    </Tag>
  );
}

function PersonPicker({ people, value, onChange }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(!value);
  const picked = people.find((p) => p.id === value);
  const list = useMemo(() => {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return people.filter((p) => words.every((w) => `${p.name} ${p.jobTitle} ${p.site} ${p.email}`.toLowerCase().includes(w))).slice(0, 8);
  }, [people, q]);
  if (picked && !open) {
    return (
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
        <span style={{ ...BODY, fontWeight: 600 }}>{picked.name}</span>
        <span style={HINT}>{[picked.jobTitle, picked.site, picked.state && `Works in ${picked.state}`].filter(Boolean).join(' - ')}</span>
        <button type="button" className="link-btn" style={{ fontSize: FS.label }} onClick={() => setOpen(true)}>Change</button>
        {picked.blocked && <div style={{ ...ERR, width: '100%' }}>{picked.blocked}</div>}
      </div>
    );
  }
  return (
    <div>
      <div style={{ position: 'relative' }}>
        <Search size={14} aria-hidden="true" style={{ position: 'absolute', left: 10, top: 10, color: 'var(--muted)' }} />
        <input className="form-input" autoFocus placeholder="Search your people by name, title or site" value={q}
          onChange={(e) => setQ(e.target.value)} style={{ paddingLeft: 30 }} aria-label="Employee" />
      </div>
      <div role="listbox" aria-label="People" style={{ marginTop: 4 }}>
        {list.map((p) => (
          <button key={p.id} type="button" role="option" aria-selected={p.id === value}
            onClick={() => { onChange(p.id); setOpen(false); setQ(''); }}
            style={{ display: 'flex', width: '100%', textAlign: 'left', gap: 10, alignItems: 'baseline', padding: '8px 4px',
              background: 'none', border: 0, ...HAIR, cursor: 'pointer' }}>
            <span style={{ ...BODY, fontWeight: 600 }}>{p.name}</span>
            <span style={HINT}>{[p.jobTitle, p.site].filter(Boolean).join(' - ')}</span>
            {p.blocked && <span style={{ ...HINT, marginLeft: 'auto' }}>Contractor</span>}
          </button>
        ))}
        {!list.length && <div style={{ ...HINT, padding: '8px 4px' }}>Nobody matches. You can report on the people in your reporting line; HR can report on anyone in their companies.</div>}
      </div>
    </div>
  );
}

function DetailInput({ f, value, onChange }) {
  if (f.type === 'choice') {
    return (
      <select className="form-select" value={value ?? ''} onChange={(e) => onChange(e.target.value)} aria-label={f.label}>
        <option value="">Pick one</option>
        {f.options.map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
    );
  }
  if (f.type === 'yesno') return <YesNo value={value || ''} onChange={onChange} name={f.label} />;
  if (f.type === 'number' || f.type === 'money') {
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        {f.type === 'money' && <span style={HINT}>$</span>}
        <input className="form-input" type="number" min="0" step={f.type === 'money' ? '0.01' : '1'} value={value ?? ''}
          onChange={(e) => onChange(e.target.value)} style={{ maxWidth: 140 }} aria-label={f.label} />
        {f.unit && <span style={HINT}>{f.unit}</span>}
      </div>
    );
  }
  return <input className="form-input" value={value ?? ''} onChange={(e) => onChange(e.target.value)} aria-label={f.label} />;
}

function ItemBlock({ catalog, row, onChange, onRemove, lockCategory, related }) {
  const item = catalog.items.find((i) => i.code === row.code);
  const items = catalog.items.filter((i) => !lockCategory || i.category === lockCategory);
  return (
    <div style={{ padding: '10px 0', ...(related ? HAIR : {}) }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end' }}>
        <Field label={related ? 'Related item' : 'What happened'} style={{ flex: 1, marginBottom: 8 }}>
          <select className="form-select" value={row.code} onChange={(e) => onChange({ code: e.target.value, details: {} })}
            aria-label={related ? 'Related item' : 'What happened'}>
            <option value="">Pick an item</option>
            {catalog.categories.map((c) => {
              const its = items.filter((i) => i.category === c.key);
              return its.length ? (
                <optgroup key={c.key} label={c.label}>
                  {its.map((i) => <option key={i.code} value={i.code}>{i.label}</option>)}
                </optgroup>
              ) : null;
            })}
          </select>
        </Field>
        {onRemove && (
          <button type="button" className="secondary-btn" aria-label="Remove this item" onClick={onRemove} style={{ marginBottom: 8, padding: '7px 9px' }}>
            <X size={14} />
          </button>
        )}
      </div>
      {item && (
        <>
          {item.note && <div style={{ ...HINT, marginBottom: 8 }}>{item.note}</div>}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', columnGap: 16 }}>
            {item.fields.map((f) => (
              <Field key={f.key} group={f.type === 'yesno'} label={`${f.label}${f.required ? '' : ' (optional)'}`}>
                <DetailInput f={f} value={row.details?.[f.key]} onChange={(v) => onChange({ ...row, details: { ...row.details, [f.key]: v } })} />
              </Field>
            ))}
          </div>
          {item.hold && (
            <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', ...BODY, margin: '4px 0 6px' }}>
              <AlertTriangle size={15} aria-hidden="true" style={{ color: '#ca8a04', flexShrink: 0, marginTop: 2 }} />
              <span><strong>This goes straight to HR.</strong> {item.holdText}</span>
            </div>
          )}
          {!!item.guidance?.length && (
            <ol style={{ ...BODY, margin: '4px 0 0', paddingLeft: 20 }}>
              {item.guidance.map((g) => <li key={g} style={{ marginBottom: 2 }}>{g}</li>)}
            </ol>
          )}
        </>
      )}
    </div>
  );
}

function EvidenceEditor({ catalog, rows, onChange, caseId, toastErr }) {
  const [draft, setDraft] = useState({ kind: 'observation', note: '', reference: '', witness: '' });
  const [busy, setBusy] = useState(false);
  const fileRef = useRef(null);
  const labelOf = (k) => catalog.evidenceKinds.find((x) => x.key === k)?.label || k;
  const add = () => {
    if (!(draft.note.trim() || draft.reference.trim() || draft.witness.trim())) return;
    onChange([...rows, { ...draft }]);
    setDraft({ kind: draft.kind, note: '', reference: '', witness: '' });
  };
  const attach = async (files) => {
    const file = files?.[0];
    if (!file) return;
    setBusy(true);
    const safe = file.name.replace(/[^\w.-]+/g, '-');
    const up = await uploadToSupabase(file, 'task-files', `incidents/${caseId || 'new'}/${Date.now()}-${safe}`, FILE_TYPES);
    setBusy(false);
    if (up.error) { toastErr?.(up.error); return; }
    onChange([...rows, { kind: draft.kind, note: draft.note, reference: draft.reference, witness: draft.witness, fileUrl: up.url, fileName: file.name }]);
    setDraft({ kind: draft.kind, note: '', reference: '', witness: '' });
  };
  return (
    <div onPaste={(e) => { const f = filesFromPaste(e); if (f.length) { e.preventDefault(); attach(f); } }}>
      {rows.map((r, i) => (
        <div key={r.id || i} style={{ display: 'flex', gap: 10, alignItems: 'baseline', padding: '7px 0', ...HAIR }}>
          <span style={{ ...BODY, fontWeight: 600, minWidth: 120 }}>{labelOf(r.kind)}</span>
          <span style={{ ...BODY, flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
            {[r.note, r.reference && `Ref ${r.reference}`, r.witness && `Witness: ${r.witness}`, r.fileName].filter(Boolean).join(' - ')}
          </span>
          <button type="button" className="link-btn" aria-label="Remove this evidence" onClick={() => onChange(rows.filter((_, j) => j !== i))}>
            <Trash2 size={14} />
          </button>
        </div>
      ))}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(160px, 200px) 1fr', gap: 10, alignItems: 'start', paddingTop: 10, ...(rows.length ? HAIR : {}) }}>
        <select className="form-select" value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value })} aria-label="Kind of evidence">
          {catalog.evidenceKinds.map((k) => <option key={k.key} value={k.key}>{k.label}</option>)}
        </select>
        <input className="form-input" placeholder="What it shows" value={draft.note} onChange={(e) => setDraft({ ...draft, note: e.target.value })} aria-label="What it shows" />
        <span />
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <input className="form-input" style={{ flex: 1, minWidth: 160 }} placeholder="Reference (Cubby, gate log, unit)" value={draft.reference}
            onChange={(e) => setDraft({ ...draft, reference: e.target.value })} aria-label="Reference" />
          <input className="form-input" style={{ flex: 1, minWidth: 160 }} placeholder="Witness name" value={draft.witness}
            onChange={(e) => setDraft({ ...draft, witness: e.target.value })} aria-label="Witness" />
        </div>
        <span />
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <button type="button" className="secondary-btn" onClick={add} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Plus size={14} /> Add Evidence
          </button>
          <button type="button" className="secondary-btn" disabled={busy} onClick={() => fileRef.current?.click()}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Paperclip size={14} /> {busy ? 'Attaching...' : 'Attach a File'}
          </button>
          <input ref={fileRef} type="file" hidden accept={FILE_TYPES.join(',')} onChange={(e) => { attach(e.target.files); e.target.value = ''; }} />
          <span style={HINT}>or press Ctrl+V to paste a picture</span>
        </div>
      </div>
    </div>
  );
}

const EMPTY = (prefill) => ({
  employeeId: '', incidentDate: todayIso(), incidentTime: '', discoveredDate: '', discussedDate: '',
  items: [{ code: '', details: {} }], facts: '', employeeAsked: null, employeeReason: '', screenAnswer: '',
  screenNote: '', level: '', levelReason: '', expectations: '', followUpDate: '', evidence: [], ...(prefill || {}),
});
const addDays = (iso, n) => {
  const d = new Date(`${iso}T12:00:00`);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function fromCase(c) {
  return {
    employeeId: c.employee.id, incidentDate: c.incidentDate, incidentTime: c.incidentTime, discoveredDate: c.discoveredDate,
    discussedDate: c.discussedDate, items: c.items.length ? c.items.map((i) => ({ code: i.code, details: i.details || {} })) : [{ code: '', details: {} }],
    facts: c.facts, employeeAsked: c.status === 'draft' && !c.employeeAsked && !c.employeeReason && !c.discussedDate ? null : c.employeeAsked,
    employeeReason: c.employeeReason, screenAnswer: c.screenAnswer, screenNote: c.screenNote,
    level: c.level, levelReason: c.levelReason, expectations: c.expectations, followUpDate: c.followUpDate,
    evidence: c.evidence.map((e) => ({ id: e.id, kind: e.kind, note: e.note, reference: e.reference, witness: e.witness, fileUrl: e.fileUrl, fileName: e.fileName })),
  };
}

export default function IncidentForm({ existing, prefill, onClose, onSaved, toastOk, toastErr }) {
  const [catalog, setCatalog] = useState(null);
  const [people, setPeople] = useState(null);
  const [form, setForm] = useState(() => (existing ? fromCase(existing) : EMPTY(prefill)));
  const [id, setId] = useState(existing?.id || '');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState('');
  const [problems, setProblems] = useState([]);
  const [loadErr, setLoadErr] = useState('');

  useEffect(() => {
    Promise.all([api.incidentCatalog(), api.incidentPeople()])
      .then(([c, p]) => { setCatalog(c); setPeople(p); })
      .catch((e) => setLoadErr(e?.message || 'Could not load the form'));
  }, []);

  const set = (patch) => { setForm((f) => ({ ...f, ...patch })); setDirty(true); };
  const picked = people?.find((p) => p.id === form.employeeId);
  const primary = catalog?.items.find((i) => i.code === form.items[0]?.code);
  const category = catalog?.categories.find((c) => c.key === primary?.category);
  const holdsAnyway = form.items.some((r) => catalog?.items.find((i) => i.code === r.code)?.hold);
  // The exceptions that go to HR first, as the sheet can tell them (the server decides).
  const hrFirst = useMemo(() => {
    if (!catalog) return '';
    for (const r of form.items) {
      const it = catalog.items.find((i) => i.code === r.code);
      if (!it) continue;
      if (it.hold) return it.holdText;
      if (it.sick) return 'Sick call-ins go to HR first - time within the protected paid sick balance can never count.';
      if (it.code === 'ncns' && Number(r.details?.days) >= 3) return 'Three days in a row of no call / no show go to HR first.';
      if (it.code === 'punch_issue' && ['Punched for someone else', 'Edited the time'].includes(r.details?.what)) return 'An honesty question goes to HR first.';
    }
    if ((form.employeeAsked === true || form.employeeAsked === 'yes') && form.screenAnswer === 'yes') return 'The employee mentioned a reason the law may protect, so HR checks it first.';
    const lv = catalog.levels.find((l) => l.key === form.level);
    if (lv?.hrFirst) return `A ${lv.label} goes to HR first.`;
    return '';
  }, [catalog, form.items, form.employeeAsked, form.screenAnswer, form.level]);
  // Nexus's suggestion from the 12 months before (the server's rule).
  const [sug, setSug] = useState(null);
  useEffect(() => {
    if (!form.employeeId || !primary?.category) { setSug(null); return undefined; }
    let live = true;
    api.incidentSuggest(form.employeeId, primary.category, form.incidentDate, id)
      .then((r) => { if (live) setSug(r); }).catch(() => { if (live) setSug(null); });
    return () => { live = false; };
  }, [form.employeeId, primary?.category, form.incidentDate, id]);
  // What is expected starts from the category's own words; the follow-up from the level.
  useEffect(() => {
    if (category?.expect && !form.expectations) setForm((f) => (f.expectations ? f : { ...f, expectations: category.expect }));
  }, [category?.key]);   // eslint-disable-line react-hooks/exhaustive-deps
  const pickLevel = (key) => {
    const lv = catalog.levels.find((l) => l.key === key);
    set({ level: key, followUpDate: lv?.followUpDays ? addDays(todayIso(), lv.followUpDays) : '' });
  };
  const labelHits = useMemo(() => {
    const words = catalog?.labelWords || [];
    const low = (form.facts || '').toLowerCase();
    return words.filter((w) => new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(low));
  }, [catalog, form.facts]);

  const body = () => ({
    ...form,
    employeeAsked: form.employeeAsked === 'yes' || form.employeeAsked === true,
    items: form.items.filter((r) => r.code),
    evidence: form.evidence.map((e) => ({ ...e })),
  });

  const save = async () => {
    const data = body();
    const out = id ? await api.incidentSave(id, data) : await api.incidentCreate(data);
    setId(out.id);
    setDirty(false);
    // Rows the server stored now carry ids, so a second save does not add them again.
    setForm((f) => ({ ...f, evidence: out.evidence.map((e) => ({ id: e.id, kind: e.kind, note: e.note, reference: e.reference, witness: e.witness, fileUrl: e.fileUrl, fileName: e.fileName })) }));
    return out;
  };

  const run = async (what) => {
    setProblems([]);
    if (!form.employeeId) { setProblems(['Pick the employee.']); return; }
    setBusy(what);
    try {
      const saved = await save();
      if (what === 'draft') { toastOk?.('Draft saved.'); onSaved?.(saved, { keepOpen: true }); return; }
      const out = await api.incidentSubmit(saved.id);
      toastOk?.(out.result?.message || 'Ready to issue.');
      onSaved?.(out);
    } catch (e) {
      setProblems(problemsOf(e));
    } finally {
      setBusy('');
    }
  };

  const footer = (
    <div style={{ width: '100%' }}>
      {!!problems.length && (
        <ul style={{ ...ERR, margin: '0 0 10px', paddingLeft: 18 }} aria-live="polite">
          {problems.map((p) => <li key={p}>{p}</li>)}
        </ul>
      )}
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
        <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
        <button type="button" className="secondary-btn" disabled={!!busy || !catalog} onClick={() => run('draft')}>
          {busy === 'draft' ? 'Saving...' : 'Save Draft'}
        </button>
        <button type="button" className="primary-btn" disabled={!!busy || !catalog || !!picked?.blocked} onClick={() => run('submit')}>
          {busy === 'submit' ? 'Checking...' : hrFirst ? 'Send to HR First' : 'Continue to the Notice'}
        </button>
      </div>
    </div>
  );

  const asked = form.employeeAsked === true || form.employeeAsked === 'yes' ? 'yes' : form.employeeAsked === false || form.employeeAsked === 'no' ? 'no' : '';

  return (
    <Modal title={existing ? `Incident Report - ${existing.caseNo}` : 'New Incident'} onClose={onClose} footer={footer} isDirty={dirty}>
      {loadErr ? <div style={ERR}>{loadErr}</div> : !catalog || !people ? <SkeletonBlocks count={4} height={56} /> : (
        <div className="nx-cascade">
          <div style={{ ...HINT, marginBottom: 4 }}>
            Write down what you saw or checked, as it happened, then pick the corrective action. You issue it yourself; HR gets a copy.
          </div>

          <h3 style={H2}>Employee and Dates</h3>
          <Field group label="Employee">
            <PersonPicker people={people} value={form.employeeId} onChange={(v) => set({ employeeId: v })} />
          </Field>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))', columnGap: 16 }}>
            <Field group label={"Incident date"}><DateField value={form.incidentDate} onChange={(v) => set({ incidentDate: v })} max={todayIso()} /></Field>
            <Field label="Time (optional)">
              <input className="form-input" type="time" value={form.incidentTime} onChange={(e) => set({ incidentTime: e.target.value })} aria-label="Time" />
            </Field>
            <Field group label={"Date discovered"} hint="If you found it later, for example in the Time Sheet.">
              <DateField value={form.discoveredDate || form.incidentDate} onChange={(v) => set({ discoveredDate: v })} max={todayIso()} />
            </Field>
          </div>

          <h3 style={H2}>What Happened</h3>
          <ItemBlock catalog={catalog} row={form.items[0]} onChange={(row) => set({ items: [row, ...form.items.slice(1)] })} />
          {form.items.slice(1).map((row, i) => (
            <ItemBlock key={i} related catalog={catalog} row={row} lockCategory={primary?.category}
              onChange={(r) => set({ items: form.items.map((x, j) => (j === i + 1 ? r : x)) })}
              onRemove={() => set({ items: form.items.filter((_, j) => j !== i + 1) })} />
          ))}
          {primary && form.items.length < 3 && (
            <button type="button" className="link-btn" style={{ fontSize: FS.body, display: 'inline-flex', alignItems: 'center', gap: 5 }}
              onClick={() => set({ items: [...form.items, { code: '', details: {} }] })}>
              <Plus size={14} /> Add a Related Item
            </button>
          )}

          <h3 style={H2}>Facts and Evidence</h3>
          <Field label="What did you see or verify?" hint={`Who, what, when, where - the facts, not how you feel about them. ${Math.max(0, 40 - (form.facts || '').trim().length) ? `${Math.max(0, 40 - (form.facts || '').trim().length)} more characters needed.` : ''}`}>
            <textarea className="form-input" rows={5} value={form.facts} onChange={(e) => set({ facts: e.target.value })} aria-label="Facts" />
          </Field>
          {!!labelHits.length && (
            <div style={{ display: 'flex', gap: 8, ...BODY, marginTop: -4, marginBottom: 10 }}>
              <AlertTriangle size={15} aria-hidden="true" style={{ color: '#ca8a04', flexShrink: 0, marginTop: 2 }} />
              <span>{labelHits.map((w) => `"${w}"`).join(', ')} describes the person. Say what they did instead.</span>
            </div>
          )}
          <span style={LABEL}>Evidence{category?.needsEvidence ? '' : ' (optional)'}</span>
          {category?.needsEvidence && <div style={{ ...HINT, marginBottom: 6 }}>At least one piece is needed for a conduct report - what you saw, a witness, a reference or a file.</div>}
          <EvidenceEditor catalog={catalog} rows={form.evidence} onChange={(ev) => set({ evidence: ev })} caseId={id} toastErr={toastErr} />

          <h3 style={H2}>The Employee's Side</h3>
          {holdsAnyway && <div style={{ ...HINT, marginBottom: 8 }}>For this item, leave the conversation to HR if you have not had it yet.</div>}
          <Field group label={"Did you ask the employee why it happened?"}>
            <YesNo value={asked} onChange={(v) => set({ employeeAsked: v === 'yes', ...(v === 'yes' && !form.discussedDate ? { discussedDate: todayIso() } : {}) })} name="Did you ask the employee why it happened?" />
          </Field>
          {asked === 'yes' && (
            <>
              <Field group label={"When"}>
                <DateField value={form.discussedDate} onChange={(v) => set({ discussedDate: v })} max={todayIso()} />
              </Field>
              <Field label="Their reason, in their words">
                <textarea className="form-input" rows={3} value={form.employeeReason} onChange={(e) => set({ employeeReason: e.target.value })} aria-label="Their reason" />
              </Field>
              <Field group label={catalog.screenQuestion}>
                <YesNo value={form.screenAnswer} onChange={(v) => set({ screenAnswer: v })} name="Screening question" />
              </Field>
              {form.screenAnswer === 'yes' && (
                <>
                  <div style={{ display: 'flex', gap: 8, ...BODY, marginBottom: 10 }}>
                    <AlertTriangle size={15} aria-hidden="true" style={{ color: '#ca8a04', flexShrink: 0, marginTop: 2 }} />
                    <span>HR will check this first. Do not discuss discipline with the employee until HR has.</span>
                  </div>
                  <Field label="What they mentioned (optional)">
                    <input className="form-input" value={form.screenNote} onChange={(e) => set({ screenNote: e.target.value })} aria-label="What they mentioned" />
                  </Field>
                </>
              )}
            </>
          )}

          <h3 style={H2}>Corrective Action</h3>
          {sug && (
            <div style={{ ...BODY, marginBottom: 8 }}>
              {sug.priors.length ? (
                <>Earlier in the last 12 months: {sug.priors.map((p) => `${day(p.date)} ${p.levelLabel || p.item}`).join(', ')}. </>
              ) : <>No earlier incidents in this category in the last 12 months. </>}
              Nexus suggests <strong>{catalog.levels.find((l) => l.key === sug.suggested)?.label}</strong>.
            </div>
          )}
          <div role="radiogroup" aria-label="Level" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))', columnGap: 16, marginBottom: 6 }}>
            {catalog.levels.map((l) => (
              <label key={l.key} style={{ display: 'flex', gap: 8, alignItems: 'baseline', padding: '5px 0', ...BODY }}>
                <input type="radio" name="incident-level" checked={form.level === l.key} onChange={() => pickLevel(l.key)} />
                <span>{l.label}{sug?.suggested === l.key ? ' (suggested)' : ''}{l.hrFirst ? <span style={HINT}> - HR first</span> : null}</span>
              </label>
            ))}
          </div>
          {form.level && sug && form.level !== sug.suggested && !hrFirst && (
            <Field label="Why this level instead of the suggested one?">
              <input className="form-input" value={form.levelReason} onChange={(e) => set({ levelReason: e.target.value })} aria-label="Why this level" />
            </Field>
          )}
          {hrFirst ? (
            <div style={{ display: 'flex', gap: 8, ...BODY, margin: '6px 0 4px' }}>
              <AlertTriangle size={15} aria-hidden="true" style={{ color: '#ca8a04', flexShrink: 0, marginTop: 2 }} />
              <span><strong>This one goes to HR first.</strong> {hrFirst} HR checks it, then hands it back to you to issue. Do not discuss discipline with the employee until then.</span>
            </div>
          ) : (
            <>
              <Field label="What is expected from here on" hint="Printed on the notice as written.">
                <textarea className="form-input" rows={3} value={form.expectations} onChange={(e) => set({ expectations: e.target.value })} aria-label="What is expected" />
              </Field>
              <Field group label={"Follow-up review"}>
                <div style={{ maxWidth: 200 }}><DateField value={form.followUpDate} onChange={(v) => set({ followUpDate: v })} /></div>
              </Field>
              <div style={HINT}>Next you will see the notice, then send it in Nexus Sign or print it. HR gets a copy when you issue it.</div>
            </>
          )}
        </div>
      )}
    </Modal>
  );
}
