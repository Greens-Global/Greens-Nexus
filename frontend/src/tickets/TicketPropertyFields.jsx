// Every property-related ticket lands on the property and its unit (Neil,
// Ops review Oct 20 2026: "it should sit with the user AND the property").
// The pieces the ticket form and drawer show (the hooks are in
// ticketPropertyLink.js; backend/ticket_property_link.py is the server half):
//   * TicketPropertyIntake - Property + Unit on Create a Ticket, with "Looks
//     like ..." from the title and description;
//   * TicketPropertyDetail - Unit + View Property on the ticket drawer; at a
//     Cubby store, "Tenant: <name>" for staff with Operations read (Oct 20 2026);
//   * SuggestPropertyLinks - the manager's backfill: proposals, one approval each.
import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { NX, btn, input as inputStyle } from '../tasks/theme';
import { Modal } from '../tasks/components';
import { label, field, requiredHint } from './ticketMeta';
import { TicketSelect } from './TicketAtoms';
import { PropertySelect, PROPERTY_NONE } from './PropertySelect';
import { formatDate } from '../lib/datetime';
import { useRole } from '../contexts/RoleContext';
import { COMMON_AREA, NO_UNITS, usePropertySuggestion, usePropertyUnits, openProperty } from './ticketPropertyLink';

const hint = (text) => <div style={{ fontSize: 12, color: NX.faint, marginTop: 4 }}>{text}</div>;
/** A typed unit is kept here and handed over when the box is left (or Enter):
 * on a computer each change is a save, and one per letter also lost the
 * spaces to the server's trimmed answer. */
function UnitText({ value, onCommit, ...props }) {
  const [v, setV] = useState({ from: value, text: value });
  if (v.from !== value) setV({ from: value, text: value });   // it changed underneath
  return (
    <input value={v.text} onChange={(e) => setV((x) => ({ ...x, text: e.target.value }))} {...props}
      onBlur={() => { const next = v.text.trim(); if (next !== value) onCommit(next); else if (next !== v.text) setV((x) => ({ ...x, text: next })); }}
      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
  );
}

/** The Unit control: a Cubby store's units (searchable, plus Common Area),
 * else free text with the property's own units offered. `commitOnLeave`: the
 * ticket screen, where a change is a save. */
function UnitInput({ value, onChange, units, invalid, style, listId, commitOnLeave = false }) {
  if (units.strict) {
    return (
      <TicketSelect value={value || ''} onChange={onChange} invalid={invalid} style={style}
        placeholder={units.loading ? 'Loading units…' : 'Select unit'} searchPlaceholder="Search units…"
        emptyText="No units at this property."
        options={[{ id: '', label: 'No Unit' }, { id: COMMON_AREA, label: COMMON_AREA }, ...units.units.map((u) => ({ id: u, label: u }))]} />
    );
  }
  const box = { 'aria-label': 'Unit', list: listId, placeholder: 'Unit, suite or Common Area', maxLength: 60,
    style: { ...inputStyle, ...(invalid ? { borderColor: NX.red } : null) } };
  return (<>
    {commitOnLeave
      ? <UnitText {...box} value={value || ''} onCommit={onChange} />
      : <input {...box} value={value || ''} onChange={(e) => onChange(e.target.value)} />}
    <datalist id={listId}>
      {[COMMON_AREA, ...units.units].map((u) => <option key={u} value={u} />)}
    </datalist>
  </>);
}

/**
 * Create a Ticket: Property (+ Unit once a property is picked).
 * `fixed` = raised from the property in Asset Management ({ id, name }).
 */
export function TicketPropertyIntake({ value, unit, onChange, onUnitChange, fixed = null, required = false,
  unitRequired = false, invalidProperty = false, invalidUnit = false, text = '', units = NO_UNITS, style, none = false, onNone }) {
  const suggestion = usePropertySuggestion(text, !value && !fixed && !none);
  const req = <span style={{ color: NX.redInk }}>*</span>;
  return (<>
    <div style={field}>
      <label style={label}>Property {required && req}</label>
      {fixed ? (
        <div style={{ ...inputStyle, display: 'flex', alignItems: 'center', background: NX.surface2, color: NX.ink }}>{fixed.name}</div>
      ) : (
        <PropertySelect value={none ? PROPERTY_NONE : value} invalid={invalidProperty} style={style} noneOption={!!onNone}
          onChange={(v) => { if (v === PROPERTY_NONE) { onNone?.(true); onChange(''); } else { onNone?.(false); onChange(v); } }} />
      )}
      {invalidProperty && <div style={requiredHint}>Pick the property, or None / Other</div>}
      {suggestion && (
        <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 6, padding: '6px 10px', borderRadius: 8, background: NX.surface2, fontSize: 13, color: NX.ink }}>
          <span>Looks like <b>{suggestion.name}</b>{suggestion.unit ? <> - Unit <b>{suggestion.unit}</b></> : null}</span>
          <span style={{ color: NX.faint }}>({suggestion.reason})</span>
          <button type="button" style={{ ...btn('outline'), padding: '3px 10px', fontSize: 12, marginLeft: 'auto' }}
            onClick={() => { onChange(suggestion.id); if (suggestion.unit) onUnitChange(suggestion.unit); }}>Use It</button>
        </div>
      )}
      {hint(fixed
        ? `Shows on ${fixed.name}'s Maintenance in Asset Management.`
        : none
          ? 'Not at one of our properties - say where in the description.'
          : required
            ? "Required for building and maintenance tickets - it shows on that property's Maintenance in Asset Management, and stays your ticket too. Not at one of ours? Pick None / Other."
            : 'Optional - pick it and the ticket shows on that property in Asset Management.')}
    </div>
    {(value || fixed) && (
      <div style={field}>
        <label style={label}>Unit {unitRequired && req}</label>
        <UnitInput value={unit} onChange={onUnitChange} units={units} invalid={invalidUnit} style={style} listId="ticket-intake-units" />
        {invalidUnit && <div style={requiredHint}>Required - pick the unit, or Common Area</div>}
        {hint(units.strict ? 'From the store\'s units in Cubby. Common Area for gates, lots, offices and halls.'
          : 'Optional - the unit, suite or room, or Common Area.')}
      </div>
    )}
  </>);
}


/** The ticket drawer: Unit (editable with the property) and View Property. */
/** The tenant renting this unit at a Cubby store - name only, and only asked for
 *  by someone with Operations read (the same door as Collections; the endpoint
 *  refuses everyone else). Blank for a vacant unit, Common Area or a non-store. */
function useUnitTenant(propertyId, unit) {
  const role = useRole();
  const staff = !!role?.canAccessModule?.('operations', 'supervisor', 'viewer');
  const [tenant, setTenant] = useState({ key: '', name: '' });
  const u = String(unit || '').trim();
  const key = staff && propertyId && u && u !== COMMON_AREA ? `${propertyId}|${u}` : '';
  useEffect(() => {
    if (!key) return undefined;
    let live = true;
    Promise.resolve(api.getOpsTicketTenant?.(propertyId, u)).then((r) => { if (live) setTenant({ key, name: r?.tenant || '' }); }).catch(() => {});
    return () => { live = false; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return key && tenant.key === key ? tenant.name : '';
}

/** The other open tickets at a ticket's property, from the tickets this
 * person already holds (TasksContext) - never a new read, so it shows
 * nothing they could not already open. Newest first. */
export function alsoOpenHere(v, tickets = []) {
  if (!v?.propertyAssetId) return [];
  return tickets.filter((x) => x && x.id !== v.id && x.propertyAssetId === v.propertyAssetId
    && !['resolved', 'closed'].includes(x.status) && !x.confidentialDesk)
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

const ALSO_SHOWN = 3;

/** `others` (alsoOpenHere) adds one quiet line under the property: what else
 * is open there, each a way in (the integration pass, 12/05/2026). */
export function TicketPropertyDetail({ v, canEdit = false, stage, style, others = [], onOpenTicket }) {
  const units = usePropertyUnits(v?.propertyAssetId || null);
  const tenant = useUnitTenant(v?.propertyAssetId, v?.propertyUnit);
  if (!v?.propertyAssetId) return null;
  const closed = ['resolved', 'closed'].includes(v.status);
  return (
    <div style={field}>
      <label style={label}>Unit</label>
      {canEdit && !closed ? (
        <UnitInput commitOnLeave value={v.propertyUnit || ''} units={units} style={style} listId={`ticket-units-${v.id}`}
          onChange={(u) => { if (u !== (v.propertyUnit || '')) stage({ propertyUnit: u }); }} />
      ) : (
        <div style={{ fontSize: 13, color: NX.ink, minHeight: 34, display: 'flex', alignItems: 'center' }}>{v.propertyUnit || '-'}</div>
      )}
      {tenant && <div style={{ fontSize: 13, color: NX.ink, marginTop: 6 }}><span style={{ color: NX.faint }}>Tenant:</span> {tenant}</div>}
      <button type="button" onClick={() => openProperty(v.propertyAssetId)}
        style={{ border: 'none', background: 'none', padding: 0, marginTop: 6, cursor: 'pointer', color: NX.blueInk, fontSize: 13, fontWeight: 600 }}>
        View Property{v.propertyName ? ` - ${v.propertyName}` : ''} {'↗'}
      </button>
      {others.length > 0 && (
        <div data-also-open="" style={{ fontSize: 13, color: NX.ink, marginTop: 8, lineHeight: 1.5 }}>
          <span style={{ color: NX.faint }}>Also open here:</span>{' '}
          {others.slice(0, ALSO_SHOWN).map((x, i) => (
            <span key={x.id}>{i > 0 && ', '}
              <button type="button" onClick={() => onOpenTicket?.(x.id)} title={x.subject || ''}
                style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer', color: NX.blueInk, fontSize: 13, fontFamily: 'inherit', textAlign: 'left' }}>
                {x.code ? `${x.code} ` : ''}{x.subject || 'Ticket'}
              </button>
            </span>
          ))}
          {others.length > ALSO_SHOWN && <span style={{ color: NX.faint }}> and {others.length - ALSO_SHOWN} more</span>}
        </div>
      )}
    </div>
  );
}

/** Suggest Property Links (managers): open tickets with no property whose
 * words point at one. Each proposal is approved - or dismissed - one at a
 * time; nothing is linked automatically. */
export function SuggestPropertyLinks({ onClose, onLinked }) {
  const [state, setState] = useState({ loading: true, error: '', items: [] });
  const [picked, setPicked] = useState({});        // ticketId -> propertyId (when not the top proposal)
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  useEffect(() => {
    let live = true;
    api.getPropertyLinkSuggestions()
      .then((r) => { if (live) setState({ loading: false, error: '', items: r?.items || [] }); })
      .catch((e) => { if (live) setState({ loading: false, error: e?.message || 'Could not load suggestions.', items: [] }); });
    return () => { live = false; };
  }, []);
  const drop = (id) => setState((s) => ({ ...s, items: s.items.filter((i) => i.ticket.id !== id) }));
  const link = async (item) => {
    const pid = picked[item.ticket.id] || item.suggestions[0].id;
    const unit = pid === item.suggestions[0].id ? (item.suggestions[0].unit || '') : '';
    setBusy(item.ticket.id); setMsg('');
    try {
      await api.applyPropertyLinkSuggestion(item.ticket.id, { property_asset_id: pid, property_unit: unit });
      drop(item.ticket.id);
      onLinked?.(pid);
      window.dispatchEvent(new CustomEvent('nexus:tickets-changed', { detail: { propertyId: pid } }));
    } catch (e) { setMsg(e?.message || 'Could not link that ticket.'); }
    setBusy('');
  };
  const dismiss = async (item) => {
    setBusy(item.ticket.id); setMsg('');
    try { await api.dismissPropertyLinkSuggestion(item.ticket.id); drop(item.ticket.id); }
    catch (e) { setMsg(e?.message || 'Could not dismiss that suggestion.'); }
    setBusy('');
  };
  const rows = useMemo(() => state.items, [state.items]);
  return (
    <Modal title="Suggest Property Links" onClose={onClose} minHeight="60vh"
      footer={<button style={btn('outline')} onClick={onClose}>Close</button>}>
      <div style={{ fontSize: 13, color: NX.dim, marginBottom: 12 }}>
        Open tickets with no property whose title or description names one. Check each and click Link - nothing is linked until you do.
      </div>
      {msg && <div role="alert" style={{ ...requiredHint, marginBottom: 10 }}>{msg}</div>}
      {state.loading ? <div style={{ color: NX.faint, fontSize: 13 }}>Looking through open tickets…</div>
        : state.error ? <div role="alert" style={requiredHint}>{state.error}</div>
        : !rows.length ? <div style={{ color: NX.faint, fontSize: 13 }}>No suggestions - every open ticket that names a property is linked.</div>
        : rows.map((item) => {
          const top = item.suggestions[0];
          const pid = picked[item.ticket.id] || top.id;
          return (
            <div key={item.ticket.id} style={{ border: `1px solid ${NX.border2}`, borderRadius: 10, padding: '10px 12px', marginBottom: 8, display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
              <div style={{ flex: '1 1 260px', minWidth: 0 }}>
                <div style={{ fontWeight: 600, fontSize: 13, color: NX.ink }}>{item.ticket.codeLabel} · {item.ticket.subject}</div>
                <div style={{ fontSize: 12, color: NX.faint }}>{[item.ticket.application, formatDate(item.ticket.createdAt)].filter(Boolean).join(' · ')}</div>
                <div style={{ fontSize: 12, color: NX.dim, marginTop: 2 }}>{pid === top.id ? `${top.reason}${top.unit ? ` - Unit ${top.unit}` : ''}` : ''}</div>
              </div>
              <div style={{ flex: '0 1 240px', minWidth: 180 }}>
                <TicketSelect value={pid} onChange={(v) => setPicked((p) => ({ ...p, [item.ticket.id]: v }))}
                  options={item.suggestions.map((s) => ({ id: s.id, label: s.name }))} />
              </div>
              <button style={btn('primary')} disabled={busy === item.ticket.id} onClick={() => link(item)}>Link</button>
              <button style={btn('outline')} disabled={busy === item.ticket.id} onClick={() => dismiss(item)}>Not a Property</button>
            </div>
          );
        })}
    </Modal>
  );
}

/** The toolbar button that opens it. */
export function SuggestPropertyLinksButton({ style }) {
  const [open, setOpen] = useState(false);
  return (<>
    <button onClick={() => setOpen(true)} style={style} title="Find open tickets that name a property but aren't linked to it">
      Suggest Property Links
    </button>
    {open && <SuggestPropertyLinks onClose={() => setOpen(false)} />}
  </>);
}
