// Ticket Module - small presentational pieces shared by the list, the create
// wizard and the drawer. Everything here is driven by ticketMeta.js.
import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, X } from 'lucide-react';
import { NX, FONT, chip, btn, input as inputStyle } from '../tasks/theme';
import { PersonSelect, PersonMultiSelect, DateField, SearchSelect, SelectMenu, Avatar, useIsMobile } from '../tasks/components';
import { StatusLabel } from '../components/StatusLabel';
import {
  TICKET_TYPE_META, TICKET_STATUS_META, SLA_META, slaState, toEmailList, fmtDueAt, fmtMoment,
  firstResponseState,
} from './ticketMeta';
import { DateInput, DateTimeInput } from '../ui/DateInput';

// The kit dropdown, shaped like the <select> it replaces (same value/onChange,
// options as [id, label] pairs) so a conversion is one line per call site.
//
// Why not a native <select>: its list is drawn by the browser, not the page.
// It cannot carry a search box - typing only jumps to a prefix - and it ignores
// the app's type scale, which is why phone dropdowns came up at system size
// beside 12.5px chrome (Sagar, Sept 1 2026). SearchSelect renders in-page, so
// it searches, matches the kit, and is one control on every browser.
//
// `command` = the bulk bar's "Set status…" shape: the trigger always reads as
// its placeholder because the pick is an action, not a stored value.
export function TicketSelect({
  value, onChange, options, placeholder = 'Select…', searchPlaceholder = 'Search…',
  emptyText = 'Nothing to choose from.', style, disabled = false, invalid = false,
  command = false, menuMinWidth = 240,
}) {
  const opts = (options || []).map((o) => (Array.isArray(o) ? { id: o[0], label: o[1] } : o));
  const base = {
    ...inputStyle, cursor: 'pointer', justifyContent: 'space-between', height: 'auto',
    fontWeight: 400, textAlign: 'left', gap: 8,
    ...(invalid ? { borderColor: NX.red } : null),
    ...style,
  };
  // Disabled reads as the value it holds, not as a dead control you can open -
  // the native `disabled` select this replaces did the same.
  if (disabled) {
    const chosen = opts.find((o) => o.id === (value ?? ''));
    return (
      <div style={{ ...base, display: 'flex', alignItems: 'center', overflow: 'hidden', opacity: 0.7, cursor: 'default', color: chosen ? NX.ink : NX.faint }}>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{chosen?.label || placeholder}</span>
      </div>
    );
  }
  // An option may carry `desc` - a one-line plain-English definition shown
  // under its label in the open list (Neil, Sep 30: people cannot tell a Bug
  // Report from an Incident unless each option says what it means).
  const withDesc = opts.some((o) => o.desc);
  const renderOption = withDesc ? (o) => (
    <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
      <span style={{ fontWeight: 600 }}>{o.label}</span>
      {o.desc && <span style={{ fontSize: 12, color: NX.dim, whiteSpace: 'normal', lineHeight: 1.35 }}>{o.desc}</span>}
    </span>
  ) : undefined;
  return (
    <SearchSelect options={withDesc ? opts.map((o) => ({ ...o, keywords: o.desc || '' })) : opts}
      value={command ? undefined : (value ?? '')}
      onPick={(id) => onChange(id)} placeholder={placeholder} searchPlaceholder={searchPlaceholder}
      emptyText={emptyText} menuMinWidth={withDesc ? Math.max(menuMinWidth, 320) : menuMinWidth} buttonStyle={base}
      renderOption={renderOption} />
  );
}

// Local-state text inputs for TypeFieldInput's free-text cases: `onChange`
// (the actual patch({ typeFields: ... }) save) fires on blur, never per
// keystroke. A field wired straight to onChange={(v) => patch(...)} - what
// this used to be - saves on every keystroke, and once activity logging
// started diffing typeFields (Sept 8 2026) that meant one "changed X from
// ... to ..." row per CHARACTER typed. This is the actual fix, not a
// workaround for the log after the fact - same blur-commit pattern
// TicketCustomFieldInput already uses below.
function DebouncedTextInput({ value, onChange, ...props }) {
  const [v, setV] = useState(value ?? '');
  useEffect(() => setV(value ?? ''), [value]);
  return (
    <input value={v} onChange={(e) => setV(e.target.value)}
      onBlur={() => { if (v !== (value ?? '')) onChange(v); }}
      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
      {...props} />
  );
}
function DebouncedTextarea({ value, onChange, ...props }) {
  const [v, setV] = useState(value ?? '');
  useEffect(() => setV(value ?? ''), [value]);
  return (
    <textarea value={v} onChange={(e) => setV(e.target.value)}
      onBlur={() => { if (v !== (value ?? '')) onChange(v); }}
      {...props} />
  );
}

export function TypeFieldInput({ field: f, value, onChange, people, projects, invalid }) {
  // `invalid` only tints the border - the "Required" text is rendered by the caller.
  const iStyle = invalid ? { ...inputStyle, borderColor: NX.red } : inputStyle;
  if (f.type === 'textarea') return <DebouncedTextarea value={value} onChange={onChange} rows={3} placeholder={f.placeholder || ''} style={{ ...iStyle, resize: 'vertical', fontFamily: FONT }} />;
  if (f.type === 'select') return (
    <TicketSelect value={value ?? ''} onChange={onChange} invalid={invalid}
      options={[['', 'Select…'], ...f.options.map((o) => [o, o])]} placeholder="Select…" />
  );
  if (f.type === 'radio') return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
      {f.options.map((o) => {
        const on = value === o;
        return <button type="button" key={o} onClick={() => onChange(on ? '' : o)} style={{
          ...btn('ghost'), padding: '5px 11px', fontSize: 13, borderRadius: 20, border: `1px solid ${on ? NX.blue : NX.border}`,
          background: on ? 'rgba(37,99,235,0.10)' : 'transparent', color: on ? NX.blueInk : NX.dim, fontWeight: on ? 700 : 600,
        }}>{o}</button>;
      })}
    </div>
  );
  if (f.type === 'number') return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
      {f.prefix && <span style={{ color: NX.dim, fontWeight: 600 }}>{f.prefix}</span>}
      <DebouncedTextInput type="number" value={value} onChange={onChange} placeholder={f.placeholder || ''} style={{ ...iStyle, flex: 1, minWidth: 0 }} />
    </div>
  );
  if (f.type === 'date') return <DateField value={value || ''} onChange={(v) => onChange(v || '')} placeholder="Pick a date" style={iStyle} />;
  if (f.type === 'datetime') return <DateTimeInput ariaLabel={f.label} keep={false} value={value || ''} onChange={onChange} />;
  if (f.type === 'person') return <PersonSelect value={value || null} onChange={(v) => onChange(v || '')} people={people} placeholder="Select person" />;
  if (f.type === 'multiperson') return <PersonMultiSelect value={toEmailList(value)} onChange={onChange} people={people} placeholder="Select people" />;
  // Projects are alphabetical and searchable: a ticket desk sees the whole
  // workspace's project list, which is far past what a native select can show.
  if (f.type === 'project') return (
    <SearchSelect value={value ?? ''} placeholder="No project" searchPlaceholder="Search projects…"
      emptyText="No projects yet." onPick={(id) => onChange(id)}
      buttonStyle={{ ...iStyle, cursor: 'pointer', justifyContent: 'space-between' }}
      options={[{ id: '', label: 'No project' },
                ...(projects || []).slice()
                  .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'en', { sensitivity: 'base' }))
                  .map((p) => ({ id: p.id, label: p.name }))]} />
  );
  if (f.type === 'multiselect') {
    const arr = Array.isArray(value) ? value : [];
    return (
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {f.options.map((o) => {
          const on = arr.includes(o);
          return <button type="button" key={o} onClick={() => onChange(on ? arr.filter((x) => x !== o) : [...arr, o])} style={{
            ...btn('ghost'), padding: '5px 11px', fontSize: 13, borderRadius: 20, border: `1px solid ${on ? NX.blue : NX.border}`,
            background: on ? 'rgba(37,99,235,0.10)' : 'transparent', color: on ? NX.blueInk : NX.dim, fontWeight: on ? 700 : 600,
          }}>{o}</button>;
        })}
      </div>
    );
  }
  if (f.type === 'checklist') {
    const items = Array.isArray(value) && value.length ? value : (f.items || []).map((l) => ({ label: l, done: false }));
    const setItem = (i, done) => onChange(items.map((it, x) => (x === i ? { ...it, done } : it)));
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
        {items.map((it, i) => (
          <label key={it.label} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, cursor: 'pointer' }}>
            <input type="checkbox" checked={!!it.done} onChange={(e) => setItem(i, e.target.checked)} />
            <span style={{ color: it.done ? NX.faint : NX.ink, textDecoration: it.done ? 'line-through' : 'none' }}>{it.label}</span>
          </label>
        ))}
      </div>
    );
  }
  return <DebouncedTextInput value={value} onChange={onChange} placeholder={f.placeholder || ''} style={iStyle} />;
}

// Inline "Required" note shown under a field after a failed submit.

// `boxed` (Neil, 11/02/2026: the bare colored glyphs on the phone list "are
// kind of shit"): the glyph sits in a soft tinted rounded square the way the
// Help Center tiles and the Quick Actions dock draw theirs, so every type
// reads as the same kind of mark whatever its glyph's shape. The box is 28px
// at the default size and scales with `size`.
export function TicketTypeIcon({ type, size = 15, boxed = false }) {
  const m = TICKET_TYPE_META[type] || TICKET_TYPE_META.request;
  const Icon = m.icon;
  if (!boxed) return <Icon size={size} style={{ color: m.color, flexShrink: 0 }} title={m.label} />;
  const box = Math.round(size * 1.85);
  return (
    <span title={m.label} aria-label={m.label} role="img" data-ticket-type={type}
      style={{ width: box, height: box, borderRadius: Math.round(box * 0.3), flexShrink: 0, display: 'inline-grid', placeItems: 'center',
        background: `color-mix(in srgb, ${m.color} 13%, transparent)`, color: m.color }}>
      <Icon size={size} strokeWidth={2} />
    </span>
  );
}


export function SlaBadge({ t, compact = false }) {
  const s = slaState(t);
  const m = SLA_META[s];
  if (!m) return null;
  // Waiting on the requester: a soft label, not an alarm - the clock is stopped.
  if (s === 'paused') {
    return <StatusLabel label={m.label} color={m.color} size="sm"
      title={t.approvalStatus === 'pending' ? 'SLA paused - awaiting approval' : 'SLA paused - waiting on the requester'} />;
  }
  return (
    // A step down from the status/priority chip it sits beside - it qualifies
    // that chip rather than competing with it (Sagar, Sept 1 2026).
    <span title={`SLA due ${fmtDueAt(t)}`} style={{ ...chip(m.color, m.tint), display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, padding: '1px 7px' }}>
      <m.Icon size={11} />{compact ? '' : m.label}
    </span>
  );
}

// The first-response clock, for the drawer (Honest SLA, Oct 2026):
// "Respond By ..." while it runs, "Responded ..." once someone other than the
// requester replied where they can see it, "Response Overdue" past the target.
export function FirstResponseIndicator({ t }) {
  const s = firstResponseState(t);
  if (s === 'none') return null;
  const text = s === 'responded' ? `Responded ${fmtMoment(t.firstResponseAt)}`
    : s === 'overdue' ? `Response Overdue - Due ${fmtMoment(t.firstResponseDueAt)}`
    : s === 'paused' ? 'Response Clock Paused'
    : `Respond By ${fmtMoment(t.firstResponseDueAt)}`;
  const color = s === 'overdue' ? NX.red : s === 'responded' ? NX.green : s === 'paused' ? '#64748b' : NX.dim;
  return (
    <div data-testid="ticket-first-response" style={{ fontSize: 12, color, fontWeight: s === 'overdue' ? 700 : 500, marginTop: 4 }}>
      {text}
    </div>
  );
}

export function TicketStatusChip({ status, size }) {
  const m = TICKET_STATUS_META[status] || { label: status, color: '#64748b' };
  return <StatusLabel className="nx-label-flat" label={m.label} color={m.color} size={size} />;
}


// Saved-views dropdown - apply a saved filter set, save the current one, or delete.

// ── Custom field input (reuses the Manage custom-field definitions) ───────────
export function TicketCustomFieldInput({ field, value, onChange }) {
  const [v, setV] = useState(value ?? '');
  useEffect(() => setV(value ?? ''), [value]);
  const style = { ...inputStyle, width: 'auto', minWidth: 180, padding: '6px 9px', fontSize: 13 };
  if (field.type === 'select' && Array.isArray(field.options)) {
    return (
      <TicketSelect value={v} onChange={(id) => { setV(id); onChange(id); }} style={style}
        options={[['', '-'], ...field.options.map((o) => [o, o])]} placeholder="-" />
    );
  }
  if (field.type === 'date') return <DateInput ariaLabel={field.name || field.label} className="" value={v} onChange={(d) => { setV(d); onChange(d); }} style={style} />;
  return (
    <input type={field.type === 'number' ? 'number' : 'text'} value={v}
      onChange={(e) => setV(e.target.value)} onBlur={() => onChange(v)} style={style} />
  );
}

