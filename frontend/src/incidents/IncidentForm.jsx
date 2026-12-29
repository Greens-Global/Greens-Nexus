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
//
// 12/09/2026 rework: a section bar at the top says what is done and jumps to
// each part; a problem Continue finds is marked ON its field, with the words
// under it, and the sheet goes to the first one ("highlight what is missing
// so nobody hunts for it"). The rules stay the server's.
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Check, Paperclip, Plus, Trash2, X } from 'lucide-react';
import { api } from '../api';
import { Modal, DateField } from '../tasks/components';
import { SkeletonBlocks } from '../components/AsyncState';
import { uploadToSupabase } from '../investor/lib/upload';
import { filesFromPaste } from '../tasks/lib';
import { FS } from '../lib/typeScale';
import { BODY, ERR, HAIR, HINT, day, fieldProblemsOf, sectionOf } from './lib';
import { Field, PersonPicker, Seg, Warn } from './parts';

const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const FILE_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/gif'];

const FACTS_MIN = 40;       // the server's rule (hr_incidents.FACTS_MIN); here only to count down
const SECTIONS = [['who', 'Employee'], ['what', 'What Happened'], ['facts', 'Facts and Evidence'], ['side', 'Their Side'], ['action', 'Corrective Action']];

function DetailInput({ f, value, onChange }) {
  if (f.type === 'choice') {
    return (
      <select className="form-select" value={value ?? ''} onChange={(e) => onChange(e.target.value)} aria-label={f.label}>
        <option value="">Pick one</option>
        {f.options.map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
    );
  }
  if (f.type === 'yesno') return <Seg value={value || ''} onChange={onChange} name={f.label} />;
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

// Two short steps (Charmi, 12/29/2026: one list of 73 was too long): the kind
// of issue, then what happened. A related item stays in the main one's kind.
function ItemBlock({ catalog, row, onChange, onCategory, onRemove, lockCategory, related, error, detailsError, detailsName }) {
  const item = catalog.items.find((i) => i.code === row.code);
  const [kind, setKind] = useState('');
  const category = lockCategory || item?.category || kind;
  return (
    <div style={{ padding: '10px 0', ...(related ? HAIR : {}) }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end' }}>
        <div className="nx-inc-pick">
          {!related && (
            <Field label="Kind of issue" style={{ marginBottom: 8 }} error={category ? '' : error} name={category ? undefined : 'item'}>
              <select className="form-select" value={category} aria-label="Kind of issue"
                onChange={(e) => { setKind(e.target.value); onCategory(); }}>
                <option value="">Pick one</option>
                {catalog.categories.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
              </select>
            </Field>
          )}
          {category && (
            <Field label={related ? 'Related item' : 'What happened'} style={{ marginBottom: 8 }} error={error} name={related ? undefined : 'item'}>
              <select className="form-select" value={row.code} onChange={(e) => onChange({ code: e.target.value, details: {} })}
                aria-label={related ? 'Related item' : 'What happened'}>
                <option value="">Pick one</option>
                {catalog.items.filter((i) => i.category === category).map((i) => <option key={i.code} value={i.code}>{i.label}</option>)}
              </select>
            </Field>
          )}
        </div>
        {onRemove && (
          <button type="button" className="secondary-btn" aria-label="Remove this item" onClick={onRemove} style={{ marginBottom: 8, padding: '7px 9px' }}>
            <X size={14} />
          </button>
        )}
      </div>
      {item && (
        <>
          {item.note && <div style={{ ...HINT, marginBottom: 10 }}>{item.note}</div>}
          <div className="nx-inc-grid" data-field={detailsName}>
            {item.fields.map((f) => {
              // A required detail still empty carries the mark once Continue has asked for it.
              const empty = f.required && String(row.details?.[f.key] ?? '').trim() === '';
              return (
                <Field key={f.key} group={f.type === 'yesno'} label={`${f.label}${f.required ? '' : ' (optional)'}`}
                  error={detailsError && empty ? 'Needed.' : ''}>
                  <DetailInput f={f} value={row.details?.[f.key]} onChange={(v) => onChange({ ...row, details: { ...row.details, [f.key]: v } })} />
                </Field>
              );
            })}
          </div>
          {item.hold && <Warn><strong>This goes straight to HR.</strong> {item.holdText}</Warn>}
          {!!item.guidance?.length && (
            <>
              <span className="nx-inc-prose-label" style={{ marginTop: 6 }}>How to handle it</span>
              <ol style={{ ...BODY, margin: '2px 0 0', paddingLeft: 20, maxWidth: '82ch' }}>
                {item.guidance.map((g) => <li key={g} style={{ marginBottom: 3 }}>{g}</li>)}
              </ol>
            </>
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

// A coded row's required details still empty (display only - the server decides).
const detailsLeft = (catalog, row) => (catalog?.items.find((i) => i.code === row.code)?.fields || [])
  .filter((f) => f.required && String(row.details?.[f.key] ?? '').trim() === '').length;
// Which problem marks a change to one part of the form takes off again.
const CLEARS = {
  employeeId: ['employee'], incidentDate: ['incidentDate', 'discoveredDate'], discoveredDate: ['discoveredDate'], items: ['item'],
  facts: ['facts'], evidence: ['evidence'], employeeAsked: ['employeeAsked'], discussedDate: ['discussedDate'],
  screenAnswer: ['screenAnswer'], level: ['level', 'levelReason'], levelReason: ['levelReason'], expectations: ['expectations'],
  followUpDate: ['followUpDate'],
};

export default function IncidentForm({ existing, prefill, onClose, onSaved, toastOk, toastErr }) {
  const [catalog, setCatalog] = useState(null);
  const [people, setPeople] = useState(null);
  const [form, setForm] = useState(() => (existing ? fromCase(existing) : EMPTY(prefill)));
  const [id, setId] = useState(existing?.id || '');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState('');
  const [errs, setErrs] = useState({});          // { field: what to fix } - marked on the field itself
  const [other, setOther] = useState([]);        // a problem with no field of its own
  const [loadErr, setLoadErr] = useState('');
  const root = useRef(null);

  useEffect(() => {
    Promise.all([api.incidentCatalog(), api.incidentPeople()])
      .then(([c, p]) => { setCatalog(c); setPeople(p); })
      .catch((e) => setLoadErr(e?.message || 'Could not load the form'));
  }, []);

  const set = (patch) => {
    setForm((f) => ({ ...f, ...patch }));
    setDirty(true);
    // A mark comes off as soon as its field is touched; a details mark once that item has nothing left.
    setErrs((e) => {
      const gone = new Set(Object.keys(patch).flatMap((k) => CLEARS[k] || []));
      if (patch.items) {
        patch.items.filter((r) => r.code).forEach((r, n) => { if (!detailsLeft(catalog, r)) gone.add(`details:${n}`); });
        Object.keys(e).filter((k) => k.startsWith('details:') && Number(k.slice(8)) >= patch.items.filter((r) => r.code).length).forEach((k) => gone.add(k));
      }
      return Object.keys(e).some((k) => gone.has(k)) ? Object.fromEntries(Object.entries(e).filter(([k]) => !gone.has(k))) : e;
    });
  };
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
  // What is expected starts from the category's own words (and follows a change of category until
  // someone edits them); the follow-up from the level.
  useEffect(() => {
    if (!category?.expect) return;
    setForm((f) => (!f.expectations || catalog.categories.some((c) => c.expect === f.expectations) ? { ...f, expectations: category.expect } : f));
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

  // Bring a marked field into view and put the cursor in it.
  const goTo = (field) => setTimeout(() => {
    const el = root.current?.querySelector(`[data-field="${field}"]`);
    if (!el) return;
    el.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
    el.querySelector('input:not([type="hidden"]), select, textarea, button')?.focus?.({ preventScroll: true });
  }, 0);
  const goSection = (key) => root.current?.querySelector(`[data-section="${key}"]`)?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });

  const run = async (what) => {
    setErrs({});
    setOther([]);
    if (!form.employeeId) { setErrs({ employee: 'Pick the employee.' }); goTo('employee'); return; }
    setBusy(what);
    try {
      const saved = await save();
      if (what === 'draft') { toastOk?.('Draft saved.'); onSaved?.(saved, { keepOpen: true }); return; }
      const out = await api.incidentSubmit(saved.id);
      toastOk?.(out.result?.message || 'Ready to issue.');
      onSaved?.(out);
    } catch (e) {
      const found = fieldProblemsOf(e);
      setErrs(found.fields);
      setOther(found.other);
      if (Object.keys(found.fields).length) goTo(Object.keys(found.fields)[0]);
    } finally {
      setBusy('');
    }
  };

  const asked = form.employeeAsked === true || form.employeeAsked === 'yes' ? 'yes' : form.employeeAsked === false || form.employeeAsked === 'no' ? 'no' : '';
  const factsLeft = Math.max(0, FACTS_MIN - (form.facts || '').trim().length);
  // What each section still needs, for the bar at the top (a guide - Continue is the check).
  const done = {
    who: !!form.employeeId && !!form.incidentDate && !picked?.blocked,
    what: !!primary && form.items.filter((r) => r.code).every((r) => !detailsLeft(catalog, r)),
    facts: !factsLeft && (!category?.needsEvidence || form.evidence.length > 0),
    side: holdsAnyway || (asked === 'yes' && !!form.discussedDate && !!form.screenAnswer),
    action: !!hrFirst || (!!form.level && !!(form.expectations || '').trim()
      && (!sug || form.level === sug.suggested || (form.levelReason || '').trim().length >= 5)),
  };
  const marked = Object.keys(errs);
  const badIn = (key) => marked.filter((f) => sectionOf(f) === key).length;
  const codedIndex = (i) => form.items.slice(0, i).filter((r) => r.code).length;

  const footer = (
    <div className="nx-inc-foot">
      {marked.length || other.length ? (
        <div className="nx-inc-foot-msg" aria-live="polite">
          {marked.length ? (
            <>
              {marked.length === 1 ? '1 thing to fix before this can go on.' : `${marked.length} things to fix before this can go on.`}
              <button type="button" className="link-btn" style={{ marginTop: 0 }} onClick={() => goTo(marked[0])}>{marked.length === 1 ? 'Show Me' : 'Show the First'}</button>
            </>
          ) : null}
          {other.map((o) => <div key={o}>{o}</div>)}
        </div>
      ) : <span style={{ flex: 1 }} />}
      <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
      <button type="button" className="secondary-btn" disabled={!!busy || !catalog} onClick={() => run('draft')}>
        {busy === 'draft' ? 'Saving...' : 'Save Draft'}
      </button>
      <button type="button" className="primary-btn" disabled={!!busy || !catalog || !!picked?.blocked} onClick={() => run('submit')}>
        {busy === 'submit' ? 'Checking...' : hrFirst ? 'Send to HR First' : 'Continue to the Notice'}
      </button>
    </div>
  );

  return (
    <Modal title={existing ? `Incident Report - ${existing.caseNo}` : 'New Incident'} onClose={onClose} footer={footer} isDirty={dirty}>
      {loadErr ? <div style={ERR}>{loadErr}</div> : !catalog || !people ? <SkeletonBlocks count={4} height={56} /> : (
        <div ref={root}>
          <nav className="nx-inc-steps" aria-label="Sections of this report">
            {SECTIONS.map(([key, label], i) => {
              const bad = badIn(key);
              return (
                <button key={key} type="button" className={`nx-inc-step${bad ? ' is-bad' : done[key] ? ' is-done' : ''}`} onClick={() => goSection(key)}
                  aria-label={`${label}${bad ? `, ${bad} to fix` : done[key] ? ', done' : ''}`}>
                  {done[key] && !bad ? <Check size={14} aria-hidden="true" /> : <span className="nx-inc-step-n" aria-hidden="true">{i + 1}</span>}
                  {label}{bad ? ` - ${bad} to fix` : ''}
                </button>
              );
            })}
          </nav>
          <div className="nx-cascade">
            <p style={{ ...HINT, fontSize: FS.body, margin: '10px 0 0', maxWidth: '82ch' }}>
              Write down what you saw or checked, as it happened, then pick the corrective action. You issue it yourself; HR gets a copy.
            </p>

            <section className="nx-inc-sec" data-section="who" style={{ borderTop: 0, marginTop: 10, paddingTop: 8 }}>
              <h3>Employee and Dates</h3>
              <Field group label="Employee" name="employee" error={errs.employee}
                hint="Lists the people you may write a report about - your reporting line, or everyone in your companies if you are HR. You are not on it: a report about you is written by your manager or HR.">
                <PersonPicker people={people} value={form.employeeId} onChange={(v) => set({ employeeId: v })} />
              </Field>
              <div className="nx-inc-grid">
                <Field group label="Incident date" name="incidentDate" error={errs.incidentDate}>
                  <DateField value={form.incidentDate} onChange={(v) => set({ incidentDate: v })} max={todayIso()} />
                </Field>
                <Field label="Time (optional)">
                  <input className="form-input" type="time" value={form.incidentTime} onChange={(e) => set({ incidentTime: e.target.value })} aria-label="Time" />
                </Field>
                <Field group label="Date discovered" name="discoveredDate" error={errs.discoveredDate} hint="If you found it later, for example in the Time Sheet.">
                  <DateField value={form.discoveredDate || form.incidentDate} onChange={(v) => set({ discoveredDate: v })} max={todayIso()} />
                </Field>
              </div>
            </section>

            <section className="nx-inc-sec" data-section="what">
              <h3>What Happened</h3>
              <ItemBlock catalog={catalog} row={form.items[0]} error={errs.item} detailsName="details:0" detailsError={errs['details:0']}
                onCategory={() => set({ items: [{ code: '', details: {} }] })}
                onChange={(row) => set({ items: [row, ...form.items.slice(1)] })} />
              {form.items.slice(1).map((row, i) => (
                <ItemBlock key={i} related catalog={catalog} row={row} lockCategory={primary?.category}
                  detailsName={row.code ? `details:${codedIndex(i + 1)}` : undefined} detailsError={row.code ? errs[`details:${codedIndex(i + 1)}`] : ''}
                  onChange={(r) => set({ items: form.items.map((x, j) => (j === i + 1 ? r : x)) })}
                  onRemove={() => set({ items: form.items.filter((_, j) => j !== i + 1) })} />
              ))}
              {primary && form.items.length < 3 && (
                <button type="button" className="link-btn" style={{ fontSize: FS.body, display: 'inline-flex', alignItems: 'center', gap: 5 }}
                  onClick={() => set({ items: [...form.items, { code: '', details: {} }] })}>
                  <Plus size={14} /> Add a Related Item
                </button>
              )}
            </section>

            <section className="nx-inc-sec" data-section="facts">
              <h3>Facts and Evidence</h3>
              <Field label="What did you see or verify?" name="facts" error={errs.facts}
                hint={`Who, what, when, where - the facts, not how you feel about them.${factsLeft ? ` ${factsLeft} more ${factsLeft === 1 ? 'character' : 'characters'} needed.` : ''}`}>
                <textarea className="form-input" rows={5} value={form.facts} onChange={(e) => set({ facts: e.target.value })} aria-label="Facts" />
              </Field>
              {!!labelHits.length && <Warn>{labelHits.map((w) => `"${w}"`).join(', ')} describes the person. Say what they did instead.</Warn>}
              <div className={`nx-inc-field${errs.evidence ? ' is-bad' : ''}`} data-field="evidence">
                <span className="nx-inc-label">Evidence{category?.needsEvidence ? '' : ' (optional)'}</span>
                {category?.needsEvidence && <div style={{ ...HINT, marginBottom: 6 }}>At least one piece is needed for a conduct report - what you saw, a witness, a reference or a file.</div>}
                <EvidenceEditor catalog={catalog} rows={form.evidence} onChange={(ev) => set({ evidence: ev })} caseId={id} toastErr={toastErr} />
                {errs.evidence && <span className="nx-inc-err" role="alert"><AlertCircle size={13} aria-hidden="true" />{errs.evidence}</span>}
              </div>
            </section>

            <section className="nx-inc-sec" data-section="side">
              <h3>The Employee&apos;s Side</h3>
              {holdsAnyway && <div style={{ ...HINT, marginBottom: 8 }}>For this item, leave the conversation to HR if you have not had it yet.</div>}
              <Field group label="Did you ask the employee why it happened?" name="employeeAsked" error={errs.employeeAsked}>
                <Seg value={asked} onChange={(v) => set({ employeeAsked: v === 'yes', ...(v === 'yes' && !form.discussedDate ? { discussedDate: todayIso() } : {}) })} name="Did you ask the employee why it happened?" />
              </Field>
              {asked === 'yes' && (
                <>
                  <Field group label="When" name="discussedDate" error={errs.discussedDate}>
                    <DateField value={form.discussedDate} onChange={(v) => set({ discussedDate: v })} max={todayIso()} />
                  </Field>
                  <Field label="Their reason, in their words">
                    <textarea className="form-input" rows={3} value={form.employeeReason} onChange={(e) => set({ employeeReason: e.target.value })} aria-label="Their reason" />
                  </Field>
                  <Field group label={catalog.screenQuestion} name="screenAnswer" error={errs.screenAnswer}>
                    <Seg value={form.screenAnswer} onChange={(v) => set({ screenAnswer: v })} name="Screening question" />
                  </Field>
                  {form.screenAnswer === 'yes' && (
                    <>
                      <Warn>HR will check this first. Do not discuss discipline with the employee until HR has.</Warn>
                      <Field label="What they mentioned (optional)">
                        <input className="form-input" value={form.screenNote} onChange={(e) => set({ screenNote: e.target.value })} aria-label="What they mentioned" />
                      </Field>
                    </>
                  )}
                </>
              )}
            </section>

            <section className="nx-inc-sec" data-section="action">
              <h3>Corrective Action</h3>
              {sug && (
                <p className="nx-inc-prose" style={{ marginBottom: 10 }}>
                  {sug.priors.length ? (
                    <>Earlier in the last 12 months: {sug.priors.map((p) => `${day(p.date)} ${p.levelLabel || p.item}`).join(', ')}. </>
                  ) : <>No earlier incidents in this category in the last 12 months. </>}
                  Nexus suggests <strong>{catalog.levels.find((l) => l.key === sug.suggested)?.label}</strong>.
                </p>
              )}
              <div className={`nx-inc-field${errs.level ? ' is-bad' : ''}`} data-field="level">
                <div role="radiogroup" aria-label="Level" className="nx-inc-levels">
                  {catalog.levels.map((l) => (
                    <label key={l.key} className={form.level === l.key ? 'is-on' : ''}>
                      <input type="radio" name="incident-level" checked={form.level === l.key} onChange={() => pickLevel(l.key)} />
                      <span>{l.label}</span>
                      {sug?.suggested === l.key && <span className="is-suggested">Suggested</span>}
                      {l.hrFirst && <span className="is-note">Goes to HR first</span>}
                    </label>
                  ))}
                </div>
                {errs.level && <span className="nx-inc-err" role="alert"><AlertCircle size={13} aria-hidden="true" />{errs.level}</span>}
              </div>
              {form.level && sug && form.level !== sug.suggested && !hrFirst && (
                <Field label="Why this level instead of the suggested one?" name="levelReason" error={errs.levelReason}>
                  <input className="form-input" value={form.levelReason} onChange={(e) => set({ levelReason: e.target.value })} aria-label="Why this level" />
                </Field>
              )}
              {hrFirst ? (
                <Warn><strong>This one goes to HR first.</strong> {hrFirst} HR checks it, then hands it back to you to issue. Do not discuss discipline with the employee until then.</Warn>
              ) : (
                <>
                  <Field label="What is expected from here on" name="expectations" error={errs.expectations} hint="Printed on the notice as written.">
                    <textarea className="form-input" rows={3} value={form.expectations} onChange={(e) => set({ expectations: e.target.value })} aria-label="What is expected" />
                  </Field>
                  <Field group label="Follow-up review" name="followUpDate" error={errs.followUpDate}>
                    <div style={{ maxWidth: 200 }}><DateField value={form.followUpDate} onChange={(v) => set({ followUpDate: v })} /></div>
                  </Field>
                  <div style={HINT}>Next you will see the notice, then send it in Nexus Sign or print it. HR gets a copy when you issue it.</div>
                </>
              )}
            </section>
          </div>
        </div>
      )}
    </Modal>
  );
}
