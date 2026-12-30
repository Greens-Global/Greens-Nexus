import { useState } from 'react';
import { Pencil } from 'lucide-react';
import SaveRow from '../components/SaveRow';
import { FL, HINT, maskLast4 } from './lib';

// Small pieces every tab of the person record shares (11/03/2026). The look
// is the record's (pass of 11/08/2026): a label column in the canon - 12px,
// normal case, muted - beside the value, hairline rows, no icon per row,
// section titles in Title Case. An email or a phone number is a link.

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^\+?[\d\s().-]{7,}$/;

// One read row: label, value. `children` in place of `value` puts a control
// in the value cell (a section being edited in place). An empty value says
// "Not set" - every field still reads on the main screen (Neil, Oct 12).
function shownValue(label, value) {
  if (value != null && typeof value === 'object') return value; // an element, as is
  const v = value == null ? '' : String(value);
  if (!v.trim()) return <span style={{ color: 'var(--muted)' }}>Not set</span>;
  if (EMAIL.test(v.trim())) return <a href={`mailto:${v.trim()}`} className="pr-link">{v}</a>;
  if (/phone|mobile/i.test(String(label)) && PHONE.test(v.trim())) return <a href={`tel:${v.replace(/[^\d+]/g, '')}`} className="pr-link">{v}</a>;
  return v;
}

export function Row({ label, value, children, htmlFor }) {
  const shown = children ?? shownValue(label, value);
  const Label = htmlFor ? 'label' : 'span';
  return (
    <div className="pr-row">
      <Label htmlFor={htmlFor} className="pr-row-label">{label}</Label>
      <div className="pr-row-value">{shown}</div>
    </div>
  );
}

// A section heading in Overview's language (round 2, Neil 12/27-28/2026): the
// title over one hairline, what it carries (an Edit, a count in words) quiet
// at the line's end. Every tab on a person's page uses it.
export function TabHead({ title, children, first = false }) {
  return (
    <div className="pr-ov-head pr-tab-head" style={{ marginTop: first ? 0 : 32 }}>
      <h3>{title}</h3>
      {children}
    </div>
  );
}

// A labelled field; `wide` spans the whole grid row.
export function Field({ label, htmlFor, hint, wide = false, children }) {
  return (
    <div style={wide ? { gridColumn: '1 / -1' } : undefined}>
      <label style={FL} htmlFor={htmlFor}>{label}</label>
      {children}
      {hint && <div style={HINT}>{hint}</div>}
    </div>
  );
}

// The tab's one Save row (components/SaveRow.jsx): Save disabled until
// something changed, Discard Changes beside it; Cancel leaves an untouched edit.
export function TabSaveRow({ t, note, saveDisabled = false }) {
  return (
    <SaveRow dirty={t.dirty} busy={t.busy} onSave={t.save} onDiscard={t.discard} saveDisabled={saveDisabled} note={note}>
      {!t.dirty && <button type="button" className="secondary-btn" onClick={t.discard} disabled={t.busy} style={{ fontSize: 13 }}>Cancel</button>}
    </SaveRow>
  );
}

// Edit as quiet words at the end of a TabHead's line, as on Overview.
export function EditWords({ onClick, label = 'Edit' }) {
  return <button type="button" className="pr-quiet" onClick={onClick}><Pencil size={13} aria-hidden="true" />{label}</button>;
}

// Overview's look (Neil, 12/16/2026: "still disjointed"): every section is
// a title over one hairline with ONE quiet Edit at its end, and its facts are
// a grid of label-over-value cells - read and edit in the same places.
export function OvSection({ title, aside, children, label }) {
  return (
    <section className="pr-ov-sec" aria-label={label || title}>
      <div className="pr-ov-head">
        <h3>{title}</h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

// One fact: the label above, the value under it. `span` 2 or 'all' widens it.
export function Fact({ label, value, children, htmlFor, span, note }) {
  const Label = htmlFor ? 'label' : 'span';
  const cls = span === 'all' ? 'pr-fact is-all' : span === 2 ? 'pr-fact is-2' : 'pr-fact';
  return (
    <div className={cls}>
      <Label htmlFor={htmlFor} className="pr-fact-label">{label}</Label>
      <div className="pr-fact-value">{children ?? shownValue(label, value)}</div>
      {note && <div className="pr-fact-note">{note}</div>}
    </div>
  );
}

// The quiet button a section head ends in (Edit, Sync Now): words, no box.
export function QuietButton({ onClick, children, disabled, title, icon: Icon }) {
  return (
    <button type="button" className="pr-quiet" onClick={onClick} disabled={disabled} title={title}>
      {Icon && <Icon size={13} aria-hidden="true" />}{children}
    </button>
  );
}

// A section's facts as read. `compact`: the ones on file are cells, the ones
// that are not are named together in one quiet line.
export function ReadFacts({ compact = true, items }) {
  const list = items.filter(Boolean);
  const blank = (it) => !it.node && !String(it.value ?? '').trim();
  // Keyed by label and place: a label can repeat (two "Work Mobile" numbers).
  if (!compact) return <div className="pr-facts">{list.map((it, i) => <Fact key={`${it.label}-${i}`} label={it.label} value={it.value} span={it.span} note={it.note}>{it.node}</Fact>)}</div>;
  const have = list.filter(it => !blank(it) || it.keep), missing = list.filter(it => blank(it) && !it.keep);
  return (
    <div className="pr-facts">
      {have.map((it, i) => <Fact key={`${it.label}-${i}`} label={it.label} value={it.value} span={it.span} note={it.note}>{it.node}</Fact>)}
      {missing.length > 0 && <div className="pr-missing">{have.length ? 'Not on file: ' : 'Nothing on file yet: '}{missing.map(it => it.label.toLowerCase().replace(/\b(id|ssn|sow|pan)\b/g, m => m.toUpperCase())).join(', ')}.</div>}
    </div>
  );
}

// A number the server keeps to itself (Neil, 12/29/2026: national ID, bank
// account): the last four, and a quiet Show that asks for the whole of it -
// the server records each Show. `reveal()` resolves { value }; a refusal
// (Act As, no grant) is toasted in the server's words. It is hidden again by
// Hide, and whenever the row is drawn for someone else (key it by the record).
export function SecretValue({ last4, reveal, name, toastErr }) {
  const [whole, setWhole] = useState(null);   // the number while it is showing
  const [busy, setBusy] = useState(false);
  const show = async () => {
    if (busy) return;
    setBusy(true);
    try { setWhole(String((await reveal())?.value ?? '')); }
    catch (err) { toastErr?.(err?.message || 'Could not show the number.'); }
    setBusy(false);
  };
  const showing = whole !== null;
  return (
    <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 8 }}>
      <span>{showing ? whole : maskLast4(last4)}</span>
      <button type="button" className="pr-quiet" disabled={busy} aria-label={`${showing ? 'Hide' : 'Show'} ${name}`}
        onClick={showing ? () => setWhole(null) : show}>{showing ? 'Hide' : 'Show'}</button>
    </span>
  );
}

// One choice of a few, as one joined control (the Incidents switch's look).
export function Choice({ value, onChange, name, options, disabled = false }) {
  return (
    <div role="radiogroup" aria-label={name} className="nx-inc-seg">
      {options.map(([v, text]) => (
        <button key={v} type="button" role="radio" aria-checked={value === v} disabled={disabled} onClick={() => onChange(v)}>{text}</button>
      ))}
    </div>
  );
}
