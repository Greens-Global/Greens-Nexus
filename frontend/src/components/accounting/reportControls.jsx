import { Fragment, createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bookmark, BookmarkPlus, Building2, Check, ChevronDown, ChevronLeft, ChevronRight, Download, FileDown, FileSpreadsheet, Funnel, ListFilter, Loader2, MoreHorizontal, RefreshCw, Search, SlidersHorizontal, Users, X } from 'lucide-react';
import { api } from '../../api';
import { SkeletonBlocks } from '../AsyncState';
import AnchoredMenu from '../AnchoredMenu';
import { formatDate, formatTime } from '../../lib/datetime';
import { EMPTY_DIMS, JOURNAL_KINDS, NUM_OPS, POPOVER_DIMS, PRESETS, countDims, isHistorical, isHistoricalEntity, iso, presetRange, stepAsOf, stepRange } from './reportModel';
import { DateField } from '../../tasks/components';
import { MAX as MAX_COL, dragWidth, measureColumn, nextFit, tipFor } from './columnFit';
import HoldButton, { HOLD_RECORD_MS } from '../../ui/HoldButton';
import { useIsMobile } from '../../lib/useIsMobile';
import { syncLedger, useLedgerSync } from '../../lib/ledgerSync';

// The Reports toolbar's controls (Neil and Charmi, Sep 25): everything is a
// dropdown on ONE slim row, so the statement starts high on the page - no
// second and third row of filters. Entities is a searchable multi-select;
// Filters holds every other Intacct dimension behind one button with a
// count; Saved Reports lists the memorized views.
//
// Sep 29 (Visesh): the row carries what the accounting app's Reports page
// carries - the period stepper with its arrows, accounts as a dropdown, and
// Customize.
//
// Sep 30 (Charmi and Neil, call of 09/29): "Dimensions" is "Filters" and
// Department moved inside it; Entities and Accounts stay outside as the
// major filters; the pickers are wide enough for the whole name and number
// and run to the bottom of the screen; entities read in number order, with
// the historical (H) ones off unless Customize shows them; one Export
// button with a menu instead of two.
//
// Oct 2 (Charmi, Neil): the row reads Entities, Filters, then Accounts
// (Charmi: "keep accounts as the last tab"); Customize gets "Show historical
// accounts" for the Accounts and Filters lists (item 18 of 09/29); Filters
// gets Journals (Neil: AP, AR, user defined, statistical), grouped by kind,
// and says "Not available yet" until the accounting app lists them; the
// Flux Analysis thresholds sit under Customize too.

export const control = {
  height: 30, padding: '0 9px', borderRadius: 8, border: '1px solid var(--border-color)', fontSize: 13,
  fontFamily: 'inherit', background: 'var(--bg-card)', color: 'var(--text-primary)', boxSizing: 'border-box',
};
const button = (active) => ({
  ...control, display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', maxWidth: 300, whiteSpace: 'nowrap',
  border: `1px solid ${active ? 'var(--wk-brand, #2b45e1)' : 'var(--border-color)'}`,
  color: active ? 'var(--wk-brand-ink, #2b45e1)' : 'var(--text-primary)', fontWeight: active ? 600 : 400,
});
// Where it sits is PopoverPanel's job; this is only how it looks.
const panel = (width) => ({
  width,
  background: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 10,
  boxShadow: 'var(--shadow-md, 0 8px 24px rgba(0,0,0,0.12))', padding: 10,
});
// A picker panel whose list is its only scroller (chat 10/26, item 12 - Neil:
// "So it removes double scroll"): the panel is a column held to the room on
// screen, the list (OptionList `fill`) takes what is left of it.
const fillPanel = (width) => ({ ...panel(width), display: 'flex', flexDirection: 'column' });
const row = (on) => ({
  display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left', border: 'none', borderRadius: 6,
  background: on ? 'var(--wk-brand-tint, #e8ecfd)' : 'none', padding: '5px 8px', font: 'inherit', fontSize: 13,
  color: 'var(--text-primary)', cursor: 'pointer',
});
const link = { border: 'none', background: 'none', font: 'inherit', fontSize: '0.75rem', color: 'var(--text-muted)', cursor: 'pointer', textDecoration: 'underline', padding: 0 };
const count = { fontSize: 11, fontWeight: 700, padding: '1px 6px', borderRadius: 999, background: 'var(--wk-brand, #2b45e1)', color: '#fff' };

// A picker's list runs to the bottom of the screen (Charmi, 09/29 call);
// AnchoredMenu keeps the whole panel inside the viewport.
const LIST_HEIGHT = 'min(640px, calc(100vh - 230px))';

// Open / close state plus the anchor (the wrapper around the button).
// Escape and a tap outside are handled by PopoverPanel.
export function usePopover() {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  return [open, setOpen, ref];
}

// A toolbar dropdown's panel, pinned under its button. Portaled
// (AnchoredMenu): on a phone the toolbar row scrolls sideways, and a
// scroller clips an in-place panel at its bottom edge.
export function PopoverPanel({ anchor, open, setOpen, align, ...rest }) {
  return <AnchoredMenu anchorRef={anchor} open={open} onClose={() => setOpen(false)} align={align === 'right' ? 'end' : 'start'} {...rest} />;
}

// What a search leaves on a list: the rows that match, plus - for a tree
// (rows carrying `parent`) - every ancestor of a match, flagged `dim`, so the
// hierarchy still reads (Charmi, 10/06: "66001-1" alone says nothing about
// where it sits). Order is kept. Exported for the tests.
// 10/27 item 17 (Charmi: "pull a report by vendor name"): every word typed
// must be in the code or the name, in any order, punctuation aside - "depot
// home" and "home depot inc" both find "The Home Depot, Inc.".
const plainText = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9&]+/g, ' ');
export function filterOptions(options, query) {
  const s = (query || '').trim().toLowerCase();
  if (!s) return options;
  const words = plainText(s).split(' ').filter(Boolean);
  const hit = (o) => o.code.toLowerCase().includes(s) || (o.name || '').toLowerCase().includes(s)
    || (words.length > 0 && words.every((w) => plainText(`${o.code} ${o.name || ''}`).includes(w)));
  const matched = new Set(options.filter(hit).map((o) => o.code));
  const byCode = new Map(options.map((o) => [o.code, o]));
  const need = new Set(matched);
  matched.forEach((code) => {
    let p = byCode.get(code)?.parent;
    for (let guard = 0; p && !need.has(p) && guard < 50; guard += 1) { need.add(p); p = byCode.get(p)?.parent; }
  });
  return options.filter((o) => need.has(o.code)).map((o) => (matched.has(o.code) ? o : { ...o, dim: true }));
}

// A searchable list with a tick per row. `options`: [{ code, name, depth?, group?, parent?, plain? }];
// a heading is drawn wherever `group` changes. `codeFirst` draws the code on
// the LEFT in a fixed, muted, tabular column (the entity pickers, Charmi
// 10/06); `plain` rows (a picker's extra top options) have no code shown.
// `onPick(code)` turns it into a single-select list: a click or Enter picks.
// Arrow keys move through the rows, Enter ticks / picks the highlighted one.
// `onFree(text)` (Oct 23) offers a typed code that is not on the list.
// `searchEnd` sits beside the search box (the entity picker's Done); `fill`
// lets the list take the panel's height and be its ONE scroller - the panel
// must be a flex column (fillPanel).
function OptionList({ options, value, onChange, onPick, onFree, placeholder, empty, loading, error, allLabel, codeFirst = false, maxHeight = LIST_HEIGHT, searchEnd = null, fill = false }) {
  const [q, setQ] = useState('');
  const [active, setActive] = useState(-1);
  const listRef = useRef(null);
  // What is ticked stands over the list (Neil, 12/31/2026), so it is unticked without hunting for
  // it. The list is scrolled by what it grew, so the row under the pointer does not move.
  const pinned = useMemo(() => (onPick ? [] : value.map((code) => options.find((o) => o.code === code) || { code, name: '' })), [onPick, value, options]);
  const pinRef = useRef(null);
  const pinHeight = useRef(0);
  const searchRef = useRef(null);
  useLayoutEffect(() => {
    const h = pinRef.current?.offsetHeight || 0;
    if (listRef.current && pinHeight.current !== h) listRef.current.scrollTop += h - pinHeight.current;
    pinHeight.current = h;
  }, [pinned.length]);
  const chosen = useMemo(() => new Set(value), [value]);
  const shown = useMemo(() => filterOptions(options, q).slice(0, 400), [options, q]);
  const toggle = (code) => {
    if (onPick) { onPick(code); return; }
    const next = new Set(chosen);
    if (next.has(code)) next.delete(code); else next.add(code);
    onChange([...next]);
  };
  const step = (from, dir) => {
    for (let i = from + dir; i >= 0 && i < shown.length; i += dir) if (!shown[i].dim) return i;
    return from;
  };
  useEffect(() => {
    if (active < 0) return;
    listRef.current?.querySelector(`[data-opt-index="${active}"]`)?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);
  const typed = q.trim();
  const free = onFree && typed && !options.some((o) => o.code.toLowerCase() === typed.toLowerCase()) ? typed : '';
  const onKeyDown = (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => step(a, e.key === 'ArrowDown' ? 1 : -1));
      return;
    }
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const target = active >= 0 ? shown[active] : q.trim() ? shown[step(-1, 1)] : null;
    if (target && !target.dim) toggle(target.code);
    else if (!target && free) onFree(free);
  };
  const search = (
    <div style={{ position: 'relative', flex: searchEnd ? '1 1 auto' : undefined, minWidth: 0 }}>
      <Search size={12} style={{ position: 'absolute', left: 8, top: 9, color: 'var(--text-muted)' }} />
      <input ref={searchRef} type="text" value={q} onChange={(e) => { setQ(e.target.value); setActive(-1); }} onKeyDown={onKeyDown} placeholder={placeholder} aria-label={placeholder} autoFocus
        style={{ ...control, width: '100%', paddingLeft: 26 }} />
    </div>
  );
  return (
    <>
      {searchEnd ? <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>{search}{searchEnd}</div> : search}
      {pinned.length > 0 && (
        <div ref={pinRef} role="group" aria-label="Selected" style={{ flexShrink: 0, paddingTop: 8, paddingBottom: 6, borderBottom: '1px solid var(--border-color)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', padding: '0 8px 2px', fontSize: 12, color: 'var(--text-secondary)' }}>
            <span style={{ fontWeight: 600 }}>{pinned.length} Selected</span>
            <button type="button" onClick={() => onChange([])} style={{ border: 'none', background: 'none', padding: '2px 0', font: 'inherit', color: 'var(--wk-brand-ink, #2b45e1)', cursor: 'pointer', textDecoration: 'underline', textUnderlineOffset: 3 }}>Clear All</button>
          </div>
          <div style={{ maxHeight: 150, overflowY: 'auto' }}>
            {pinned.map((o) => (
              <button key={o.code} type="button" style={row(true)} onClick={() => { toggle(o.code); searchRef.current?.focus(); }} aria-label={`Remove ${o.name || o.code}`} title="Remove">
                <span style={{ width: 14, flexShrink: 0, display: 'inline-flex', color: 'var(--wk-brand-ink, #2b45e1)' }}><Check size={14} /></span>
                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{o.name || o.code}</span>
                {o.name && !o.plain && o.name !== o.code && <span style={{ fontSize: 11, color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>{o.code}</span>}
                <X size={13} style={{ flexShrink: 0, color: 'var(--text-muted)' }} />
              </button>
            ))}
          </div>
        </div>
      )}
      <div ref={listRef} data-option-list="" style={{ maxHeight, overflowY: 'auto', overflowX: 'hidden', marginTop: 6, display: 'grid', alignContent: 'start', gap: 1, ...(fill ? { flex: '1 1 auto', minHeight: 96 } : null) }}>
        {error && <div style={{ fontSize: 13, color: 'var(--bad-fg, #dc2626)', padding: 6 }}>{error}</div>}
        {loading && <SkeletonBlocks count={3} />}
        {allLabel && !q.trim() && (
          <button type="button" style={row(!value.length)} onClick={() => onChange([])}>
            <span style={{ width: 14, display: 'inline-flex', color: 'var(--wk-brand-ink, #2b45e1)' }}>{!value.length ? <Check size={14} /> : null}</span>
            <span style={{ flex: 1, fontWeight: 600 }}>{allLabel}</span>
          </button>
        )}
        {free && (
          <button type="button" style={row(false)} onClick={() => onFree(free)}>
            <span style={{ width: 14 }} />
            <span style={{ flex: 1 }}>Use &quot;{free}&quot;</span>
          </button>
        )}
        {shown.map((o, i) => {
          const on = chosen.has(o.code);
          const indent = (o.depth || 0) * 14;
          return (
            <Fragment key={o.code}>
              {o.group && o.group !== shown[i - 1]?.group && (
                <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', padding: '6px 8px 2px', textTransform: 'uppercase', letterSpacing: '0.04em' }}>{o.group}</div>
              )}
              <button type="button" role="option" aria-selected={on} data-opt-index={i} disabled={o.dim} tabIndex={-1}
                style={{ ...row(on), ...(i === active ? { outline: '2px solid var(--wk-brand, #2b45e1)', outlineOffset: -2 } : {}), ...(o.dim ? { opacity: 0.5, cursor: 'default' } : {}) }}
                onClick={() => toggle(o.code)} onMouseMove={() => { if (!o.dim && active !== i && active >= 0) setActive(i); }}>
                <span style={{ width: 14, flexShrink: 0, display: 'inline-flex', color: 'var(--wk-brand-ink, #2b45e1)' }}>{on ? <Check size={14} /> : null}</span>
                {codeFirst ? (
                  <>
                    {!o.plain && <span style={{ width: 64, flexShrink: 0, fontSize: 12, color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{o.code}</span>}
                    <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', paddingLeft: indent, fontWeight: o.plain ? 600 : 400 }}>{o.name || (o.plain ? o.code : 'Unnamed')}</span>
                  </>
                ) : (
                  <>
                    <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', paddingLeft: o.depth ? 14 : 0 }}>{o.name || o.code}</span>
                    <span style={{ fontSize: 11, color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>{o.name ? o.code : ''}</span>
                  </>
                )}
              </button>
            </Fragment>
          );
        })}
        {!loading && !error && !shown.length && <div style={{ fontSize: 13, color: 'var(--text-muted)', padding: 6 }}>{options.length ? 'No match.' : empty}</div>}
      </div>
    </>
  );
}

const byCodeNumeric = (a, b) => a.code.localeCompare(b.code, 'en-US', { numeric: true });

// The entity tree, flattened for a picker (Oct 7, item 40): roots first, each
// followed by its sub-entities to ANY depth (66000 > 66001 > 66001-1), in
// NUMBER order at every level (Neil, 09/29 call: 30000 sat above 10000 when
// they read by name). Historical (H) entities are left out unless asked for
// or kept (`keep`: codes already picked, so an edit never blanks); the child
// of a hidden parent hangs under its nearest VISIBLE ancestor instead of
// falling to the end of the list.
//
// Returns [{ code, name, depth, parent }] - `parent` is the visible parent's
// code ('' for a root), which the search uses to keep ancestors on screen.
export function entityOptions(entities, { showHistorical = false, keep = [] } = {}) {
  const kept = new Set(keep);
  const all = new Map((entities || []).map((e) => [e.code, e]));
  const list = (entities || []).filter((e) => e?.code && (showHistorical || kept.has(e.code) || !isHistoricalEntity(e)));
  const visible = new Set(list.map((e) => e.code));
  const parentOf = (e) => {
    let p = e.parent_code;
    const seen = new Set([e.code]);
    while (p && !visible.has(p) && all.has(p) && !seen.has(p)) { seen.add(p); p = all.get(p).parent_code; }
    return p && visible.has(p) && p !== e.code ? p : '';
  };
  const kids = new Map();
  const roots = [];
  list.forEach((e) => {
    const p = parentOf(e);
    if (!p) roots.push(e);
    else { if (!kids.has(p)) kids.set(p, []); kids.get(p).push(e); }
  });
  const out = [];
  const done = new Set();
  const walk = (e, depth, parent) => {
    if (done.has(e.code)) return;      // a parent loop in the data: draw each entity once
    done.add(e.code);
    out.push({ code: e.code, name: e.name || '', depth, parent });
    (kids.get(e.code) || []).sort(byCodeNumeric).forEach((k) => walk(k, depth + 1, e.code));
  };
  roots.sort(byCodeNumeric).forEach((r) => walk(r, 0, ''));
  // Anything only reachable through a loop still gets a row.
  list.filter((e) => !done.has(e.code)).sort(byCodeNumeric).forEach((e) => walk(e, 0, ''));
  return out;
}

// One entity, several, or all of them - searchable from inside the dropdown
// (Charmi, Sep 25: "search the entity directly from the drop-down").
// `fold` false keeps the words on a crowded bar (Loans, 12/02/2026: the filters are the point of that bar).
export function EntitiesPicker({ entities, value, onChange, limited = false, showHistorical = false, align = 'left', fold = true }) {
  const [open, setOpen, ref] = usePopover();
  const options = useMemo(() => entityOptions(entities, { showHistorical, keep: value }), [entities, showHistorical, value]);
  const one = value.length === 1 ? entities.find((e) => e.code === value[0]) : null;
  const all = limited ? 'All My Entities' : 'All Entities';
  const label = !value.length ? all : value.length === 1 ? `${one?.name || 'Unnamed'} (${value[0]})` : `${value.length} entities`;
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button type="button" style={button(value.length > 0)} onClick={() => setOpen((v) => !v)} aria-haspopup="listbox" aria-expanded={open} aria-label="Entities" title={label}>
        <Building2 size={14} style={{ flexShrink: 0, color: 'var(--text-muted)' }} />
        {/* As wide as "All Entities" whatever is picked (10/27 call, item 09). */}
        <PickText text={label} base={all} fold={fold} />
        <ChevronDown size={13} style={{ flexShrink: 0, color: 'var(--text-muted)' }} />
      </button>
      {/* Chat 10/26, item 12 (Charmi: "Move the Done button on TOP"; Neil: "So
          it removes double scroll"): Done beside the search, the list the one
          thing that scrolls, the hint fixed under it. */}
      <PopoverPanel anchor={ref} open={open} setOpen={setOpen} align={align} role="listbox" aria-label="Entities" aria-multiselectable="true" style={fillPanel(540)}>
        <OptionList options={options} value={value} onChange={onChange} allLabel={all} codeFirst fill
          placeholder="Search entity by name or code" empty="No entities on the ledger yet."
          searchEnd={<button data-nx-keeps="" type="button" className="primary-btn" style={{ fontSize: '0.75rem', padding: '3px 12px', flexShrink: 0 }} onClick={() => setOpen(false)}>Done</button>} />
        <div style={{ marginTop: 8, flexShrink: 0, fontSize: 12, color: 'var(--text-muted)' }}>
          {value.length > 1 ? 'Several entities add together.' : showHistorical ? 'An entity includes its sub-entities.' : 'An entity includes its sub-entities. Customize > Show Historical Entities lists the (H) ones too.'}
        </div>
      </PopoverPanel>
    </div>
  );
}

// ONE entity, the module's standard single-select picker (Oct 7, items 12 +
// 14: "standardize this across the module as you have done in reports").
// Same list as EntitiesPicker: search by name or code, code on the left,
// the real tree, arrow keys + Enter, historical (H) entities hidden unless
// `showHistorical` (the current value always stays listed).
//
// Props:
//   entities        [{ code, name, parent_code? }] - the ledger's entity list
//   value           the picked code ('' = none)
//   onChange(code)  called with the new code (an extra's code, or '' for None)
//   extra           [{ code, name }] options drawn above the entities, e.g. the
//                   dashboard's ALL / CTL / NC scopes
//   groups          [{ label, match(entity) }] to split the entities under
//                   headings (each group is its own tree), e.g. Controllable / Partner
//   noneLabel       adds a top row that clears the value ('' ) - e.g. "None"
//   placeholder     the button text with nothing picked (default "Pick an Entity")
//   showHistorical, align ('left' | 'right'), disabled, ariaLabel (default "Entity"),
//   active          light the button (default: a value that is not extra[0])
//   style           merged over the button style (e.g. a width inside a table cell)
export function EntityPicker({ entities, value = '', onChange, extra = [], groups = null, noneLabel = '', placeholder = 'Pick an Entity', showHistorical = false, align = 'left', disabled = false, ariaLabel = 'Entity', active, style = null, base = '' }) {
  const [open, setOpen, ref] = usePopover();
  const options = useMemo(() => {
    const keep = value ? [value] : [];
    const top = [
      ...(noneLabel ? [{ code: '', name: noneLabel, plain: true, depth: 0 }] : []),
      ...extra.map((x) => ({ code: x.code, name: x.name, plain: true, depth: 0 })),
    ];
    const list = entities || [];
    const body = groups?.length
      ? groups.flatMap((g) => entityOptions(list.filter(g.match), { showHistorical, keep }).map((o) => ({ ...o, group: g.label })))
      : entityOptions(list, { showHistorical, keep });
    return [...top, ...body];
  }, [entities, value, extra, groups, noneLabel, showHistorical]);
  const x = extra.find((o) => o.code === value);
  const e = !x && value ? (entities || []).find((o) => o.code === value) : null;
  const label = x ? x.name : value ? `${e?.name || 'Unnamed'} (${value})` : (noneLabel || placeholder);
  const lit = active ?? (!!value && value !== extra[0]?.code);
  // In a control bar: as wide as its default words whatever is picked (10/27 call, item 09).
  const inBar = !!useContext(BarContext);
  return (
    <div ref={ref} style={{ position: 'relative', minWidth: 0 }}>
      <button type="button" style={{ ...button(lit), ...(disabled ? { opacity: 0.6, cursor: 'default' } : {}), ...(style || {}) }} disabled={disabled}
        onClick={() => setOpen((v) => !v)} aria-haspopup="listbox" aria-expanded={open} aria-label={ariaLabel} title={label}>
        <Building2 size={14} style={{ flexShrink: 0, color: 'var(--text-muted)' }} />
        {inBar ? <PickText text={label} base={base || extra[0]?.name || noneLabel || placeholder} />
          : <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', flex: 1, textAlign: 'left' }}>{label}</span>}
        <ChevronDown size={13} style={{ flexShrink: 0, color: 'var(--text-muted)' }} />
      </button>
      <PopoverPanel anchor={ref} open={open} setOpen={setOpen} align={align} role="listbox" aria-label={ariaLabel} style={fillPanel(500)}>
        <OptionList options={options} value={[value]} onPick={(code) => { setOpen(false); if (code !== value) onChange(code); }} codeFirst fill
          placeholder="Search entity by name or code" empty="No entities on the ledger yet." />
      </PopoverPanel>
    </div>
  );
}

// One choice from a short list, drawn like every other picker on the bar
// (Neil, 12/02/2026, AMA: "removing the chips and putting them into a
// dropdown" - and no native select beside the custom pickers). `options`:
// [{ value, label, count?, hint? }]; a count shows in the menu and after the
// picked label. In a control bar it is as wide as its widest label, so a pick
// never moves the row.
export function MenuPicker({ options, value, onChange, ariaLabel, Icon = null, align = 'left', active = false, title, style = null }) {
  const [open, setOpen, ref] = usePopover();
  const cur = options.find((o) => o.value === value) || options[0];
  const text = (o) => (o.count !== undefined && o.count !== null && o.count !== '' ? `${o.label} ${o.count}` : o.label);
  const inBar = !!useContext(BarContext);
  return (
    <div ref={ref} style={{ position: 'relative', minWidth: 0 }}>
      <button type="button" style={{ ...button(active), ...(style || {}) }} onClick={() => setOpen((v) => !v)}
        aria-haspopup="listbox" aria-expanded={open} aria-label={ariaLabel} title={title || text(cur || { label: '' })}>
        {Icon && <Icon size={14} style={{ flexShrink: 0, color: 'var(--text-muted)' }} />}
        {inBar ? <PickText text={text(cur || { label: '' })} base={widest(options.map(text))} fold={false} />
          : <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{text(cur || { label: '' })}</span>}
        <ChevronDown size={13} style={{ flexShrink: 0, color: 'var(--text-muted)' }} />
      </button>
      <PopoverPanel anchor={ref} open={open} setOpen={setOpen} align={align} role="listbox" aria-label={ariaLabel} style={{ ...panel(220), padding: 6 }}>
        {options.map((o) => (
          <button key={o.value} type="button" role="option" aria-selected={o.value === value} onClick={() => { setOpen(false); if (o.value !== value) onChange(o.value); }}
            style={{ ...row(o.value === value), padding: '7px 8px' }}>
            <span style={{ width: 14, display: 'inline-flex', flexShrink: 0, color: 'var(--wk-brand-ink, #2b45e1)' }}>{o.value === value && <Check size={14} />}</span>
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={{ display: 'block', fontWeight: o.value === value ? 600 : 400 }}>{o.label}</span>
              {o.hint && <span style={{ display: 'block', fontSize: 11, color: 'var(--text-muted)' }}>{o.hint}</span>}
            </span>
            {o.count !== undefined && o.count !== null && o.count !== '' && <span style={{ color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>{o.count}</span>}
          </button>
        ))}
      </PopoverPanel>
    </div>
  );
}

// ONE GL account, searchable by number or title (Charmi, 10/22 call on the
// Management Fees dialog: "I should be able to search it. It's not
// searchable."). The list loads on first open through `load()` (a promise of
// { accounts: [{ code, title }] }); a code with no activity yet can still be
// typed and used, and a saved code always stays listed.
// `name`: the picked account's name when the caller already knows it (the list loads on first open).
export function GlAccountPicker({ value = '', onChange, load, noneLabel = 'None', placeholder = 'Pick a GL Account', ariaLabel = 'GL Account', align = 'left', style = null, name = '' }) {
  const [open, setOpen, ref] = usePopover();
  const [list, setList] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open || list) return undefined;
    let alive = true;
    Promise.resolve().then(load)
      .then((d) => { if (alive) setList(d?.accounts || []); })
      .catch((e) => { if (alive) { setList([]); setError(e?.message || 'Could not read the GL accounts.'); } });
    return () => { alive = false; };
  }, [open, list, load]);
  const options = useMemo(() => {
    const body = (list || []).map((a) => ({ code: a.code, name: a.title || '' }));
    if (value && !body.some((o) => o.code === value)) body.unshift({ code: value, name: '' });
    return [...(noneLabel ? [{ code: '', name: noneLabel, plain: true }] : []), ...body];
  }, [list, value, noneLabel]);
  const title = (list || []).find((a) => a.code === value)?.title || name;
  const label = value ? (title ? `${value} ${title}` : value) : placeholder;
  const pick = (code) => { setOpen(false); if (code !== value) onChange(code); };
  return (
    <div ref={ref} style={{ position: 'relative', minWidth: 0 }}>
      <button type="button" style={{ ...button(!!value), ...(style || {}) }} onClick={() => setOpen((v) => !v)} aria-haspopup="listbox" aria-expanded={open} aria-label={ariaLabel} title={label}>
        <ListFilter size={14} style={{ flexShrink: 0, color: 'var(--text-muted)' }} />
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', flex: 1, textAlign: 'left' }}>{label}</span>
        <ChevronDown size={13} style={{ flexShrink: 0, color: 'var(--text-muted)' }} />
      </button>
      <PopoverPanel anchor={ref} open={open} setOpen={setOpen} align={align} role="listbox" aria-label={ariaLabel} style={panel(460)}>
        <OptionList options={options} value={[value]} onPick={pick} onFree={pick} codeFirst loading={list === null} error={error}
          placeholder="Search account by name or GL code" empty="No GL accounts with activity on the ledger yet." />
      </PopoverPanel>
    </div>
  );
}

// A header checkbox for a list of rows: ticked when every row is, a dash
// (indeterminate) when some are, empty when none (Oct 7, item 45). Clicking
// it ticks all when not all are ticked, else clears all.
//   checked   number of rows ticked        total   number of rows it acts on
//   onChange(all: boolean)                 label   aria-label (default "Select All")
export function SelectAllCheckbox({ checked, total, onChange, label = 'Select All', disabled = false, style = null }) {
  const ref = useRef(null);
  const all = total > 0 && checked >= total;
  const some = checked > 0 && !all;
  useEffect(() => { if (ref.current) ref.current.indeterminate = some; }, [some]);
  return (
    <input ref={ref} type="checkbox" checked={all} aria-checked={some ? 'mixed' : all} aria-label={label} title={all ? 'Clear All' : 'Select All'}
      disabled={disabled || !total} onChange={() => onChange(!all)} style={{ cursor: disabled || !total ? 'default' : 'pointer', ...(style || {}) }} />
  );
}

// Department, vendor, customer, employee, Project-Job and item behind one
// "Filters" button (Charmi, 09/29 call). The kinds are listed on the left
// with what is picked; the right side is the searchable list of the kind
// that is open. `kinds` (optional, Oct 7) narrows the list - Reports leaves
// Journals out while the accounting app lists none. `onNames` hands the names of each list up as it loads, so
// the chips under the report can say "Vendor: Amazon" instead of a code.
// `label` (round 3): a screen whose table has its own Filters names this one
// for what it picks (Manual JE: "Journals"), so the two never share a name.
export function FiltersButton({ dims, onChange, onNames, showHistorical = false, align = 'left', kinds = POPOVER_DIMS, label = 'Filters' }) {
  const [open, setOpen, ref] = usePopover();
  const [kind, setKind] = useState(kinds[0] || POPOVER_DIMS[0]);
  const [lists, setLists] = useState({});       // kind -> { values } | { error } | { unavailable }
  // One kind (Spend by Vendor's Vendors button, 10/27): just its list, and the count is its picks.
  const single = kinds.length === 1;
  const n = single ? (dims[kinds[0].key] || []).length : countDims(dims);
  // A picked kind loads its names even while the panel is closed, for the chips.
  const wanted = kinds.filter((k) => (dims[k.key] || []).length && !lists[k.kind]).map((k) => k.kind);
  const need = open && !lists[kind.kind] ? kind.kind : wanted[0];
  useEffect(() => {
    if (!need) return undefined;
    let alive = true;
    // Journals come from their own list (CONTRACT2 J1), grouped by kind; the
    // accounting app may not have it yet, and then the panel says so.
    const load = need === 'journal'
      ? api.getAccountingJournals().then((d) => (d?.available === false
        ? { values: [], unavailable: true }
        : { values: (d?.journals || []).map((j) => ({ code: j.symbol, name: j.title || '', group: JOURNAL_KINDS[j.kind] || JOURNAL_KINDS.user })) }))
      : api.getAccountingDimensionValues(need).then((d) => ({ values: d?.values || [] }));
    load
      .then((got) => {
        if (!alive) return;
        setLists((l) => ({ ...l, [need]: got }));
        onNames?.(need, Object.fromEntries(got.values.map((v) => [v.code, v.name || ''])));
      })
      .catch((e) => { if (alive) setLists((l) => ({ ...l, [need]: { values: [], error: e?.message || 'Could not load the list.' } })); });
    return () => { alive = false; };
  }, [need]); // eslint-disable-line react-hooks/exhaustive-deps
  const picked = dims[kind.key] || [];
  const options = useMemo(() => {
    const keep = new Set(picked);
    const values = lists[kind.kind]?.values || [];
    // Journals keep their order: by kind, the way the list is grouped.
    if (kind.kind === 'journal') return values.map((v) => ({ code: v.code, name: v.name, group: v.group }));
    return values
      .filter((v) => showHistorical || !isHistorical(v.name) || keep.has(v.code))
      .map((v) => ({ code: v.code, name: v.name || '', depth: v.parent_code ? 1 : 0 }))
      .sort((a, b) => (keep.has(b.code) - keep.has(a.code)) || (a.name || a.code).localeCompare(b.name || b.code, 'en-US', { numeric: true }));
  }, [lists, kind, picked, showHistorical]);
  const unavailable = !!lists[kind.kind]?.unavailable;
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button type="button" style={button(n > 0)} onClick={() => setOpen((v) => !v)} aria-haspopup="dialog" aria-expanded={open} aria-label={label} title={label}>
        <Funnel size={14} style={{ flexShrink: 0, color: n ? 'inherit' : 'var(--text-muted)' }} />
        {/* A one-kind button (Vendors) keeps its word, so it never reads as a second Filters funnel. */}
        <span className={single ? undefined : 'acct-bar-label-2'}>{label}</span>
        {n > 0 && <span style={count}>{n}</span>}
        <ChevronDown size={13} style={{ flexShrink: 0, color: 'var(--text-muted)' }} />
      </button>
      <PopoverPanel anchor={ref} open={open} setOpen={setOpen} align={align} role="dialog" aria-label={label} style={single ? panel(460) : { ...panel(640), display: 'grid', gridTemplateColumns: '170px 1fr', gap: 10 }}>
        {!single && <div style={{ display: 'grid', gap: 1, alignContent: 'start' }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', padding: '2px 8px 6px' }}>Filter this report by</div>
          {kinds.map((k) => {
            const c = (dims[k.key] || []).length;
            return (
              <button key={k.key} type="button" style={row(k.key === kind.key)} onClick={() => setKind(k)} aria-pressed={k.key === kind.key}>
                <span style={{ flex: 1 }}>{k.label}</span>
                {c > 0 ? <span style={count}>{c}</span> : <ChevronRight size={12} style={{ color: 'var(--text-muted)' }} />}
              </button>
            );
          })}
          {n > 0 && <button type="button" style={{ ...link, textAlign: 'left', padding: '8px 8px 0' }} onClick={() => onChange({ ...EMPTY_DIMS })}>Clear all</button>}
        </div>}
        <div style={{ minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
            <strong style={{ fontSize: 13 }}>{kind.label}{picked.length ? ` · ${picked.length} selected` : ''}</strong>
            <span style={{ display: 'inline-flex', gap: 10, alignItems: 'center' }}>
              {picked.length > 0 && <button type="button" style={link} onClick={() => onChange({ ...dims, [kind.key]: [] })}>Clear</button>}
              <button data-nx-keeps="" type="button" className="primary-btn" style={{ fontSize: '0.75rem', padding: '3px 12px' }} onClick={() => setOpen(false)}>Done</button>
            </span>
          </div>
          {unavailable ? (
            <div role="status" style={{ fontSize: 13, color: 'var(--text-secondary)', padding: '14px 6px' }}>
              <strong>Not available yet.</strong> Nexus Accounting does not list its journals yet; the filter switches on by itself once it does.
            </div>
          ) : (
            <OptionList key={kind.key} options={options} value={picked} onChange={(codes) => onChange({ ...dims, [kind.key]: codes })} codeFirst
              loading={!lists[kind.kind]} error={lists[kind.kind]?.error}
              placeholder={kind.kind === 'journal' ? 'Search journals by symbol or title' : `Search ${kind.label.toLowerCase()} by name or code`} empty={`No ${kind.plural} on the ledger yet.`} />
          )}
          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 6 }}>
            {kind.kind === 'journal' ? 'Statistical journals carry no money: their lines show in the drill-down and never add into a total.'
              : kind.key === 'departments' ? 'A department includes the departments under it.' : `Lines without a ${(kind.one || kind.label).toLowerCase()} are left out when one is picked.`}
            {kind.kind !== 'journal' && !showHistorical ? ' Customize > Show historical accounts lists the (H) entries too.' : ''}
          </div>
        </div>
      </PopoverPanel>
    </div>
  );
}

// Which accounts the statement shows: every account it could show, by
// section, with a tick per account. Nothing ticked = all of them.
// Oct 23 (Report Builder): `allLabel` names an empty pick ("Choose Accounts"
// on a row group) and `ariaLabel` tells several pickers on one screen apart.
export function AccountsPicker({ accounts, value, onChange, showHistorical = false, align = 'left', allLabel = 'All Accounts', ariaLabel = 'Accounts' }) {
  const [open, setOpen, ref] = usePopover();
  const options = useMemo(() => {
    const known = new Set(accounts.map((a) => a.code));
    const keep = new Set(value);
    // Historical (H) accounts are off the list until Customize shows them
    // (Charmi, item 18 of 09/29), unless already picked.
    const list = accounts.filter((a) => showHistorical || keep.has(a.code) || !isHistorical(a.title)).map((a) => ({ code: a.code, name: a.title, group: a.section }));
    // A picked account with nothing in this period still shows, so it can be unticked.
    value.forEach((code) => { if (!known.has(code)) list.push({ code, name: '', group: 'Not on this statement' }); });
    return list;
  }, [accounts, value, showHistorical]);
  const label = !value.length ? allLabel : value.length === 1 ? `Account ${value[0]}` : `${value.length} accounts`;
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button type="button" style={button(value.length > 0)} onClick={() => setOpen((v) => !v)} aria-haspopup="listbox" aria-expanded={open} aria-label={ariaLabel} title={label}>
        <ListFilter size={14} style={{ flexShrink: 0, color: 'var(--text-muted)' }} />
        <PickText text={label} base={allLabel} />
        <ChevronDown size={13} style={{ flexShrink: 0, color: 'var(--text-muted)' }} />
      </button>
      <PopoverPanel anchor={ref} open={open} setOpen={setOpen} align={align} role="listbox" aria-label={ariaLabel} aria-multiselectable="true" style={panel(480)}>
        <OptionList options={options} value={value} onChange={onChange} allLabel={allLabel} codeFirst
          placeholder="Search account by name or GL code" empty="No accounts with activity for this selection." />
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 8 }}>
          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Totals add up the picked accounts only.{showHistorical ? '' : ' Customize > Show historical accounts lists the (H) ones too.'}</span>
          <button data-nx-keeps="" type="button" className="primary-btn" style={{ fontSize: '0.75rem', padding: '3px 12px' }} onClick={() => setOpen(false)}>Done</button>
        </div>
      </PopoverPanel>
    </div>
  );
}

// A plain multi-select over a list of names, drawn like the Entities and
// Accounts pickers (Loans' Lender filter, Neil 12/02/2026: "it should just be
// a filter at the top bar"). `values` are the names to offer; a picked name no
// longer in the list still shows, so it can be unticked.
//   <ValuesPicker values={['Chase', 'Wells Fargo']} value={picked} onChange={setPicked} allLabel="All Lenders" noun="lenders" ariaLabel="Lenders" />
export function ValuesPicker({ values, value, onChange, allLabel, noun, ariaLabel, placeholder = 'Search', empty = 'Nothing to pick yet.', Icon = ListFilter, align = 'left', fold = true }) {
  const [open, setOpen, ref] = usePopover();
  const options = useMemo(() => {
    const list = [...new Set([...(values || []), ...value])].sort((a, b) => a.localeCompare(b, 'en-US', { sensitivity: 'base' }));
    return list.map((v) => ({ code: v, name: '' }));
  }, [values, value]);
  const label = !value.length ? allLabel : value.length === 1 ? value[0] : `${value.length} ${noun}`;
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button type="button" style={button(value.length > 0)} onClick={() => setOpen((v) => !v)} aria-haspopup="listbox" aria-expanded={open} aria-label={ariaLabel} title={label}>
        <Icon size={14} style={{ flexShrink: 0, color: 'var(--text-muted)' }} />
        <PickText text={label} base={allLabel} fold={fold} />
        <ChevronDown size={13} style={{ flexShrink: 0, color: 'var(--text-muted)' }} />
      </button>
      <PopoverPanel anchor={ref} open={open} setOpen={setOpen} align={align} role="listbox" aria-label={ariaLabel} aria-multiselectable="true" style={fillPanel(360)}>
        <OptionList options={options} value={value} onChange={onChange} allLabel={allLabel} fill placeholder={placeholder} empty={empty}
          searchEnd={<button data-nx-keeps="" type="button" className="primary-btn" style={{ fontSize: '0.75rem', padding: '3px 12px', flexShrink: 0 }} onClick={() => setOpen(false)}>Done</button>} />
      </PopoverPanel>
    </div>
  );
}

// The period, with an arrow on each side (the accounting app's stepper): the
// dropdown names the period, the arrows move one month, quarter or year back
// or forward. A statement as of a date steps from month-end to month-end.
const periodLabel = (key) => {
  const p = PRESETS.find((x) => x.key === key);
  if (!p || key === 'custom') return 'Custom Dates';
  const r = presetRange(key).map(iso);
  return `${p.label} · ${formatDate(r[0])} - ${formatDate(r[1])}`;
};
const arrow = { ...control, width: 26, padding: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: 'var(--text-secondary)' };
export function PeriodStepper({ config, period, onChange }) {
  const group = { display: 'inline-flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' };
  if (period === 'asof') {
    const to = (asof) => onChange({ asof, asofToday: asof === iso(new Date()) });
    return (
      <div role="group" aria-label="Report period" style={group}>
        <button type="button" style={arrow} onClick={() => to(stepAsOf(config.asof, -1))} aria-label="Previous month-end" title="Previous month-end"><ChevronLeft size={14} /></button>
        <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>As of</span>
        <span style={{ ...control, display: 'flex', alignItems: 'center' }}><DateField value={config.asof} onChange={(picked) => { const v = picked || ''; return v && to(v); }} placeholder="MM/DD/YYYY" title="As of" style={{ width: '100%' }} /></span>
        <button type="button" style={arrow} onClick={() => to(stepAsOf(config.asof, 1))} aria-label="Next month-end" title="Next month-end"><ChevronRight size={14} /></button>
      </div>
    );
  }
  const step = (dir) => {
    const [from, end] = stepRange(config.preset, config.from, config.to, dir);
    onChange({ preset: 'custom', from, to: end });
  };
  // A preset keeps arrow - period - arrow on one row: on a phone the long
  // "Year-to-Date · dates" option narrows instead of pushing each arrow onto
  // a line of its own (QA, Sep 23). Custom dates still wrap.
  const custom = config.preset === 'custom';
  return (
    <div role="group" aria-label="Report period" style={custom ? group : { ...group, flexWrap: 'nowrap', minWidth: 0, maxWidth: '100%' }}>
      <button type="button" style={{ ...arrow, flexShrink: 0 }} onClick={() => step(-1)} aria-label="Previous period" title="Previous period"><ChevronLeft size={14} /></button>
      {/* Item 02 (10/23): as wide as the period picked - "Custom Dates" no longer holds the width of its longest option. */}
      {/* 10/27 call, item 09: as wide as Year-to-Date's whatever is picked, so a period never moves the bar's buttons. */}
      <select value={config.preset} onChange={(e) => onChange({ preset: e.target.value })} aria-label="Period" title={periodLabel(config.preset)} style={{ ...control, ...fitSelect(periodLabel(config.preset), { max: 300, base: periodLabel('ytd') }) }}>
        {PRESETS.map((p) => <option key={p.key} value={p.key}>{periodLabel(p.key)}</option>)}
      </select>
      {config.preset === 'custom' && (
        <>
          {/* No min / max on these: a calendar capped at the other date could not
              move to a later month at all (Charmi, Sep 25). Picking a start after
              the end moves the end with it. */}
          <span style={{ ...control, display: 'flex', alignItems: 'center' }}><DateField value={config.from} onChange={(picked) => { const v = picked || ''; return v && onChange({ from: v, to: v > config.to ? v : config.to }); }} placeholder="MM/DD/YYYY" title="From" style={{ width: '100%' }} /></span>
          <span style={{ color: 'var(--text-muted)', fontSize: 13 }}>to</span>
          <span style={{ ...control, display: 'flex', alignItems: 'center' }}><DateField value={config.to} onChange={(picked) => { const v = picked || ''; return v && onChange({ to: v, from: v < config.from ? v : config.from }); }} placeholder="MM/DD/YYYY" title="To" style={{ width: '100%' }} /></span>
        </>
      )}
      <button type="button" style={{ ...arrow, flexShrink: 0 }} onClick={() => step(1)} aria-label="Next period" title="Next period"><ChevronRight size={14} /></button>
    </div>
  );
}

/**
 * A year or a month stepped one at a time ("< 2026 >", "< Nov 2026 >"),
 * drawn like the period stepper above: boxed arrows and the value in a box
 * of its own (step 2 of the 12/06/2026 plan - each form of the period
 * picker is drawn one way). `noun`: "year", "month".
 */
export function ValueStepper({ value, noun, onPrev, onNext, nextDisabled = false, minWidth = 56 }) {
  return (
    <div role="group" aria-label={noun[0].toUpperCase() + noun.slice(1)} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
      <button type="button" style={arrow} onClick={onPrev} aria-label={`Previous ${noun}`} title={`Previous ${noun}`}><ChevronLeft size={14} /></button>
      <strong style={{ ...control, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minWidth, fontWeight: 600, whiteSpace: 'nowrap' }}>{value}</strong>
      <button type="button" style={{ ...arrow, ...(nextDisabled ? { opacity: 0.45, cursor: 'default' } : null) }} onClick={onNext} disabled={nextDisabled} aria-label={`Next ${noun}`} title={`Next ${noun}`}><ChevronRight size={14} /></button>
    </div>
  );
}

// Row density, the finance app's three steps.
export const DENSITIES = [
  { key: 'comfortable', label: 'Comfortable', py: '10px', title: 'Roomy rows' },
  { key: 'compact', label: 'Compact', py: '5px', title: 'Tight rows, like Intacct' },
  { key: 'condensed', label: 'Condensed', py: '2px', title: 'As many rows on screen as possible' },
];

// Rows per page (Oct 7, item 21): Off is one long list, as before.
export const PAGE_SIZES = [
  { key: 0, label: 'Off' },
  { key: 50, label: '50' },
  { key: 100, label: '100' },
  { key: 150, label: '150' },
];

const sectionHead = { fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 6 };
const segGroup = { display: 'inline-flex', border: '1px solid var(--border-color)', borderRadius: 8, overflow: 'hidden' };
const seg = (on) => ({ border: 'none', borderRight: '1px solid var(--border-color)', background: on ? 'var(--wk-brand-tint, #e8ecfd)' : 'var(--bg-card)', color: on ? 'var(--wk-brand-ink, #2b45e1)' : 'var(--text-secondary)', font: 'inherit', fontSize: 12, fontWeight: 600, padding: '5px 10px', cursor: 'pointer' });

export function Toggle({ checked, onChange, label, hint }) {
  return (
    <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 13, cursor: 'pointer' }}>
      <input type="checkbox" checked={!!checked} onChange={(e) => onChange(e.target.checked)} style={{ marginTop: 2 }} />
      <span>
        {label}
        {hint && <span style={{ display: 'block', fontSize: 11, color: 'var(--text-muted)' }}>{hint}</span>}
      </span>
    </label>
  );
}

function PageSizeChoice({ pageSize, onPageSize }) {
  const n = Number(pageSize) || 0;
  const standard = PAGE_SIZES.some((p) => p.key === n);
  const [other, setOther] = useState(!standard);
  const [text, setText] = useState(standard ? '' : String(n));
  const pick = (k) => { setOther(false); onPageSize(k); };
  return (
    <div>
      <div style={sectionHead}>Rows per Page</div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <div role="group" aria-label="Rows per Page" style={segGroup}>
          {PAGE_SIZES.map((p) => (
            <button key={p.key} type="button" onClick={() => pick(p.key)} aria-pressed={!other && n === p.key} style={seg(!other && n === p.key)}>{p.label}</button>
          ))}
          <button type="button" onClick={() => setOther(true)} aria-pressed={other} style={{ ...seg(other), borderRight: 'none' }}>Other</button>
        </div>
        {other && (
          <input type="number" min={1} step={1} value={text} placeholder="Rows" aria-label="Rows per page" className="num" autoFocus
            onChange={(e) => { setText(e.target.value); const v = Math.floor(Number(e.target.value)); if (v >= 1) onPageSize(Math.min(v, 10000)); }}
            style={{ ...control, width: 80 }} />
        )}
      </div>
      <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>Off shows one long list. Exports always include every row.</div>
    </div>
  );
}

// Customize - the ONE standard customize button of the Accounting module
// (Oct 7, items 9 / 21 / 34: Neil, "standardize Customize across the entire
// module"): the SlidersHorizontal icon used all across Nexus, then a panel
// of sections. Every section draws only when its handler is passed, so a
// screen offers just what applies to it:
//   density / onDensity                     Row Density (Comfortable / Compact / Condensed)
//   pageSize / onPageSize                   Rows per Page (Off = 0, 50, 100, 150, Other n)
//   showZero / onShowZero                   Show Zero Balances
//   showHistorical / onShowHistorical       Show Historical Entities
//   showHistoricalAccounts / onShowHistoricalAccounts   Show Historical Accounts
//   showInactiveAccounts / onShowInactiveAccounts       Show Inactive Accounts (off by default)
//   flux / onFlux                           the Flux Analysis thresholds
//   children                                the screen's own options, under the shared ones
//   active                                  light the button for a screen option that is on
// `useCustomizePrefs` (./tableHooks) hands back the person's saved values and
// handlers for the shared ones, ready to spread onto this button.
export function CustomizeButton({ density, onDensity, pageSize = 0, onPageSize, showZero, onShowZero, showHistorical, onShowHistorical, showHistoricalAccounts, onShowHistoricalAccounts, showInactiveAccounts, onShowInactiveAccounts, flux = null, onFlux, align = 'right', active = false, children = null }) {
  const [open, setOpen, ref] = usePopover();
  const on = !!showZero || !!showHistorical || !!showHistoricalAccounts || !!showInactiveAccounts || !!active;
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button type="button" style={button(on)} onClick={() => setOpen((v) => !v)} aria-haspopup="dialog" aria-expanded={open} title="Customize">
        <SlidersHorizontal size={14} style={{ flexShrink: 0, color: on ? 'inherit' : 'var(--text-muted)' }} /> <span className="acct-bar-label acct-bar-label-keep">Customize</span>
      </button>
      <PopoverPanel anchor={ref} open={open} setOpen={setOpen} align={align} role="dialog" aria-label="Customize" style={{ ...panel(340), display: 'grid', gap: 12 }}>
        {onDensity && (
          <div>
            <div style={sectionHead}>Row Density</div>
            <div role="group" aria-label="Row Density" style={segGroup}>
              {DENSITIES.map((d, i) => (
                <button key={d.key} type="button" onClick={() => onDensity(d.key)} title={d.title} aria-pressed={density === d.key}
                  style={{ ...seg(density === d.key), ...(i === DENSITIES.length - 1 ? { borderRight: 'none' } : {}) }}>
                  {d.label}
                </button>
              ))}
            </div>
          </div>
        )}
        {onPageSize && <PageSizeChoice pageSize={pageSize} onPageSize={onPageSize} />}
        {onShowZero && <Toggle checked={showZero} onChange={onShowZero} label="Show Zero Balances"
          hint="Accounts with 0.00 in every column are hidden until this is on. One column with activity keeps a line." />}
        {onShowHistorical && <Toggle checked={showHistorical} onChange={onShowHistorical} label="Show Historical Entities"
          hint="The (H) entities Intacct keeps for old books, in the entity lists." />}
        {onShowHistoricalAccounts && <Toggle checked={showHistoricalAccounts} onChange={onShowHistoricalAccounts} label="Show Historical Accounts"
          hint="The (H) accounts, departments, vendors and the rest, in the Accounts and Filters lists." />}
        {onShowInactiveAccounts && <Toggle checked={showInactiveAccounts} onChange={onShowInactiveAccounts} label="Show Inactive Accounts"
          hint="Accounts marked inactive in Intacct are hidden until this is on. Totals still include them." />}
        {flux && onFlux && (
          <div>
            <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 6 }}>Flux Thresholds</div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, color: 'var(--text-secondary)' }}>
                Variance %
                <input type="number" min={0} step={0.5} value={flux.fluxPct} aria-label="Flux variance percent threshold" onChange={(e) => onFlux({ fluxPct: Math.max(0, Number(e.target.value) || 0) })} style={{ ...control, width: 72 }} className="num" />
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, color: 'var(--text-secondary)' }}>
                Variance $
                <input type="number" min={0} step={100} value={flux.fluxAmount} aria-label="Flux variance amount threshold" onChange={(e) => onFlux({ fluxAmount: Math.max(0, Number(e.target.value) || 0) })} style={{ ...control, width: 96 }} className="num" />
              </label>
            </div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>A line is flagged when its variance passes both. Memorized with the report.</div>
          </div>
        )}
        {children}
      </PopoverPanel>
    </div>
  );
}

// Previous / "Page 2 of 7 · Rows 51-100 of 312" / Next, under a long table
// (Oct 7, item 21). Takes what `usePaged` (./tableHooks) returns - spread it:
// <Pager {...paged} />. Draws nothing while everything fits on one page.
//   page, pages, from, to (1-based, inclusive), total, setPage(n)
export function Pager({ page, pages, from, to, total, setPage, style = null }) {
  if (!pages || pages <= 1) return null;
  const n = (v) => Number(v).toLocaleString('en-US');
  const btn = (disabled) => ({ ...control, display: 'inline-flex', alignItems: 'center', gap: 4, cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.45 : 1, color: 'var(--text-secondary)' });
  return (
    <nav aria-label="Pages" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 12, padding: '10px 0', flexWrap: 'wrap', ...(style || {}) }}>
      <button type="button" style={btn(page <= 1)} disabled={page <= 1} onClick={() => setPage(page - 1)}><ChevronLeft size={14} /> Previous</button>
      <span role="status" style={{ fontSize: 13, color: 'var(--text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
        Page {n(page)} of {n(pages)} · Rows {n(from)}-{n(to)} of {n(total)}
      </span>
      <button type="button" style={btn(page >= pages)} disabled={page >= pages} onClick={() => setPage(page + 1)}>Next <ChevronRight size={14} /></button>
    </nav>
  );
}

// One quiet line over a table, the how-to one link away (Neil, 12/06/2026
// plan, step 3: "how-to text moves behind a help link"). It is a report's
// own note look (.acct-notes, the 12/09 readability pass) - never a boxed
// strip, never a paragraph that stays on screen.
export function TableNote({ children, how, howLabel = 'How This Table Works', className = 'acct-notes', style }) {
  const [open, setOpen] = useState(false);
  if (!children && !how) return null;
  return (
    <div role="note" className={className} style={style}>
      <div className="acct-note-line">
        {children}
        {how && <>{children ? ' ' : null}<button type="button" className="acct-note-why" aria-expanded={open} onClick={() => setOpen((v) => !v)}>{howLabel}</button></>}
        {how && open && <div className="acct-note-more">{how}</div>}
      </div>
    </div>
  );
}

// The drag handle on a report column's right edge (Oct 7, item 32). Put it
// inside the <th> (which needs position: relative) and spread what
// `useColumnWidths(...).resizer(key)` (./tableHooks) or a table view's
// `view.resizer(key)` returns:
//   <th style={{ position: 'relative', width: cols.width('memo') }}>Memo <ColumnResizer {...cols.resizer('memo')} /></th>
//
// It works the way Excel's column edge does, with the rules in ./columnFit
// (Neil, 12/16/2026: "smarter than excel ... consistent ... a great UX"):
//   Drag            resize, drawn live and saved on release. The width shows
//                   beside the edge; within a few px of the contents' width it
//                   snaps there ("Fits the contents"); a column of figures
//                   stops where a figure would be cut. Escape puts it back.
//   Double-click    fit to the contents - narrower or wider, the same width
//                   every time. A column of words with a few very long lines
//                   fits most of them; double-click again for every line.
//   Shift + double-click   fit every column of the table.
//   Keyboard        Tab to the edge, Left / Right resize (Shift: in bigger
//                   steps), Enter fits.
export function ColumnResizer({ label = 'Resize the column', onStart, onDrag, onEnd, onFit }) {
  const ref = useRef(null);
  const [hover, setHover] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [tip, setTip] = useState(null);     // { text, x, y, fit }
  const tipTimer = useRef(null);
  const latest = useRef({});
  latest.current = { onStart, onDrag, onEnd, onFit };
  // The heading it sits in (directly, or through a holder of its own - useColumnEdges).
  const cellOf = () => ref.current?.closest('th, td') || null;
  const widthOf = (cell) => Math.round(cell?.getBoundingClientRect().width || 0);
  const showTip = useCallback((text, { hold = false, fit = false } = {}) => {
    const el = ref.current;
    clearTimeout(tipTimer.current);
    if (!el || !text) { setTip(null); return; }
    const r = el.getBoundingClientRect();
    setTip({ text, x: r.left + r.width / 2, y: r.top, fit });
    if (!hold) tipTimer.current = setTimeout(() => setTip(null), text.length > 40 ? 3600 : 1400);
  }, []);
  useEffect(() => () => clearTimeout(tipTimer.current), []);
  // One width, applied the way a drag applies it (live, then saved).
  const set = (cell, w) => {
    const { onStart: start, onDrag: drag, onEnd: end } = latest.current;
    start?.(widthOf(cell));
    drag?.(w);
    end?.();
  };
  const fit = useCallback(({ quiet = false } = {}) => {
    const cell = cellOf();
    const m = measureColumn(cell);
    if (!m) { latest.current.onFit?.(0); return; }
    const w = nextFit(widthOf(cell), m);
    latest.current.onFit?.(w);
    if (!quiet) showTip(tipFor(w, m, { fitted: true }), { fit: true });
  }, [showTip]);
  // Shift + double-click on any edge asks every edge of the row to fit itself.
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const onFitEvent = () => fit({ quiet: true });
    el.addEventListener('acct-col-fit', onFitEvent);
    return () => el.removeEventListener('acct-col-fit', onFitEvent);
  }, [fit]);
  const fitEvery = () => {
    const row = cellOf()?.parentElement;
    if (!row) return;
    row.querySelectorAll(':scope > th .acct-col-resizer, :scope > td .acct-col-resizer').forEach((el) => el.dispatchEvent(new CustomEvent('acct-col-fit')));
    showTip('Fitted every column', { fit: true });
  };

  const onPointerDown = (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const cell = cellOf();
    const startX = e.clientX;
    const startW = cell ? cell.getBoundingClientRect().width : 0;
    const m = measureColumn(cell);
    latest.current.onStart?.(startW);
    setDragging(true);
    let moved = false;
    const move = (ev) => {
      if (!moved && Math.abs(ev.clientX - startX) < 2) return;
      moved = true;
      const w = dragWidth(startW + ev.clientX - startX, m);
      latest.current.onDrag?.(w);
      showTip(tipFor(w, m), { hold: true, fit: !!m && (w === m.fit || w === m.full) });
    };
    const end = (cancel) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', back);
      window.removeEventListener('keydown', key, true);
      setDragging(false);
      if (cancel && moved) latest.current.onDrag?.(Math.round(startW));
      latest.current.onEnd?.();
      showTip(moved && !cancel ? tipFor(widthOf(cell), m) : '', {});
    };
    const up = () => end(false);
    const back = () => end(true);
    const key = (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); end(true); } };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', back);
    window.addEventListener('keydown', key, true);
  };
  const onDoubleClick = (e) => {
    e.stopPropagation();
    e.preventDefault();
    if (e.shiftKey) fitEvery(); else fit();
  };
  const onKeyDown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); if (e.shiftKey) fitEvery(); else fit(); return; }
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    e.stopPropagation();
    const cell = cellOf();
    const m = measureColumn(cell);
    const step = (e.shiftKey ? 32 : 8) * (e.key === 'ArrowRight' ? 1 : -1);
    const w = Math.max(m?.floor || 40, Math.min(MAX_COL, widthOf(cell) + step));
    set(cell, w);
    showTip(tipFor(w, m));
  };
  // Neil, 12/01/2026 ("Description was not" resizable): 12px wide and marked -
  // the line shows while the header is hovered (.acct-col-resizer in
  // style.css) and turns green on the contents' width. It sits INSIDE its own
  // heading, on the edge (12/16/2026): half of it used to lie under the next
  // heading, so a press from that side opened the next column's menu.
  return (
    <>
      <span ref={ref} role="separator" aria-orientation="vertical" aria-label={label} tabIndex={0}
        title="Drag to resize · Double-click to fit · Shift + double-click fits every column"
        className={`acct-col-resizer${hover || dragging ? ' is-on' : ''}${tip?.fit ? ' is-fit' : ''}`}
        onPointerDown={onPointerDown} onDoubleClick={onDoubleClick} onClick={(e) => e.stopPropagation()} onKeyDown={onKeyDown}
        onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
        style={{ position: 'absolute', top: 0, right: 0, width: 12, height: '100%', cursor: 'col-resize', touchAction: 'none', zIndex: 2 }} />
      {tip && typeof document !== 'undefined' && createPortal(
        <div className={`acct-fit-tip${tip.fit ? ' is-fit' : ''}`} role="status" style={{ left: tip.x, top: tip.y }}>{tip.text}</div>,
        document.body,
      )}
    </>
  );
}

// One "Export" button with a menu (Charmi, 09/29 call): the file formats
// first, then the ways to send the statement somewhere. `items`:
// [{ key, label, hint?, Icon?, onPick, disabled?, busy?, group? }]. A divider
// is drawn before the first item whose `group` is 'send'.
export function ExportMenu({ items, disabled = false, align = 'right' }) {
  const [open, setOpen, ref] = usePopover();
  const [error, setError] = useState('');
  const busy = items.some((i) => i.busy);
  // One catch for every screen's export: a failed file says why instead of nothing.
  const pick = (it) => {
    setOpen(false);
    setError('');
    try {
      Promise.resolve(it.onPick()).catch((err) => setError(err?.message || 'Could not export the report.'));
    } catch (err) { setError(err?.message || 'Could not export the report.'); }
  };
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      {/* Green and white, as Export is everywhere else in Nexus (Neil, 12/02/2026; operations/ColumnsMenu.jsx). */}
      <button type="button" className="primary-btn" onClick={() => setOpen((v) => !v)} disabled={disabled} aria-haspopup="menu" aria-expanded={open} title="Export"
        style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, height: 30, padding: '0 12px', boxSizing: 'border-box' }}>
        {busy ? <Loader2 size={14} className="spin" /> : <Download size={14} />} <span>Export</span> <ChevronDown size={13} />
      </button>
      {error && (
        <div role="alert" style={{ position: 'absolute', top: 'calc(100% + 4px)', right: align === 'right' ? 0 : undefined, left: align === 'right' ? undefined : 0, zIndex: 5, width: 280,
          padding: '6px 10px', borderRadius: 8, border: '1px solid var(--border-color)', background: 'var(--bg-card)', fontSize: 12, color: 'var(--bad-fg, #dc2626)', display: 'flex', gap: 6, alignItems: 'flex-start' }}>
          <span style={{ flex: 1 }}>{error}</span>
          <button type="button" onClick={() => setError('')} aria-label="Dismiss" style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer', color: 'var(--text-muted)', display: 'inline-flex' }}><X size={13} /></button>
        </div>
      )}
      <PopoverPanel anchor={ref} open={open} setOpen={setOpen} align={align} role="menu" aria-label="Export" style={{ ...panel(270), padding: 6 }}>
        {items.map((it, i) => {
          const Icon = it.Icon || (it.key === 'pdf' ? FileDown : it.key === 'excel' ? FileSpreadsheet : Download);
          return (
            <Fragment key={it.key}>
              {it.group === 'send' && items[i - 1]?.group !== 'send' && <div style={{ borderTop: '1px solid var(--border-color)', margin: '4px 0' }} />}
              <button type="button" role="menuitem" disabled={it.disabled || it.busy} onClick={() => pick(it)}
                style={{ ...row(false), opacity: it.disabled ? 0.5 : 1, cursor: it.disabled ? 'default' : 'pointer', padding: '7px 8px' }}>
                {it.busy ? <Loader2 size={14} className="spin" style={{ color: 'var(--text-muted)' }} /> : <Icon size={14} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />}
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: 'block', fontWeight: 600 }}>{it.label}</span>
                  {it.hint && <span style={{ display: 'block', fontSize: 11, color: 'var(--text-muted)' }}>{it.hint}</span>}
                </span>
              </button>
            </Fragment>
          );
        })}
      </PopoverPanel>
    </div>
  );
}

// "Memorize": name the view on screen and keep it (Neil, Sep 25: "she's going
// to pull the same report 50 times").
// `mine`: the caller's own saved reports - a name already in use starts the
// share box from that report, so re-saving a shared report keeps it shared.
export function MemorizeButton({ onSave, suggestion, mine = [], align = 'right' }) {
  const [open, setOpen, ref] = usePopover();
  const [name, setName] = useState('');
  const [shared, setShared] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const match = (n) => mine.find((r) => r.name === n.trim());
  const replaces = match(name);
  const pickName = (n) => { setName(n); const m = match(n); if (m) setShared(!!m.shared); };
  useEffect(() => { if (open) { setName(suggestion || ''); setShared(!!match(suggestion || '')?.shared); setError(''); } }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = (e) => {
    e.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    setError('');
    Promise.resolve(onSave(name.trim(), shared))
      .then(() => setOpen(false))
      .catch((err) => setError(err?.message || 'Could not save the report.'))
      .finally(() => setBusy(false));
  };
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button type="button" style={button(false)} onClick={() => setOpen((v) => !v)} aria-haspopup="dialog" aria-expanded={open} title="Memorize">
        <BookmarkPlus size={14} style={{ flexShrink: 0, color: 'var(--text-muted)' }} /> <span className="acct-bar-label acct-bar-label-keep">Memorize</span>
      </button>
      <PopoverPanel anchor={ref} open={open} setOpen={setOpen} align={align} role="dialog" aria-label="Memorize this report" style={panel(330)}>
        <form onSubmit={save} style={{ display: 'grid', gap: 8 }}>
          <label style={{ fontSize: 13, fontWeight: 600 }} htmlFor="acct-memorize-name">What would you like to name it?</label>
          <input id="acct-memorize-name" type="text" value={name} onChange={(e) => pickName(e.target.value)} maxLength={120} autoFocus
            placeholder="Income Statement - GG Inc - YTD" style={{ ...control, width: '100%' }} />
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--text-secondary)', cursor: 'pointer' }}>
            <input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} /> Share with the accounting team
          </label>
          <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
            Saves the report, period, columns, book, entities and filters - not the figures. {replaces ? <strong style={{ color: 'var(--text-secondary)' }}>Replaces your saved report {replaces.name}.</strong> : 'A name you already use is replaced.'}
          </div>
          {error && <div style={{ fontSize: 13, color: 'var(--bad-fg, #dc2626)' }}>{error}</div>}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="button" className="secondary-btn" style={{ fontSize: '0.75rem', padding: '4px 12px' }} onClick={() => setOpen(false)}>Cancel</button>
            <button type="submit" className="primary-btn" style={{ fontSize: '0.75rem', padding: '4px 12px' }} disabled={!name.trim() || busy}>{busy ? 'Saving...' : 'Save'}</button>
          </div>
        </form>
      </PopoverPanel>
    </div>
  );
}

// The memorized reports: one click opens one. The person who saved a report
// can share it with the team or delete it.
export function SavedReportsMenu({ reports, loading, error, activeId, onOpen, onDelete, onShare, onManage, nameOf, align = 'right' }) {
  const [open, setOpen, ref] = usePopover();
  const [q, setQ] = useState('');
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return s ? reports.filter((r) => r.name.toLowerCase().includes(s)) : reports;
  }, [reports, q]);
  const active = reports.find((r) => r.id === activeId);
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button type="button" style={button(!!active)} onClick={() => setOpen((v) => !v)} aria-haspopup="menu" aria-expanded={open} title={active ? active.name : 'Saved Reports'}>
        <Bookmark size={14} style={{ flexShrink: 0, color: active ? 'inherit' : 'var(--text-muted)' }} />
        <span className={active ? undefined : 'acct-bar-label acct-bar-label-keep'} style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{active ? active.name : 'Saved Reports'}</span>
        {!active && reports.length > 0 && <span style={{ ...count, background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}>{reports.length}</span>}
        <ChevronDown size={13} style={{ flexShrink: 0, color: 'var(--text-muted)' }} />
      </button>
      <PopoverPanel anchor={ref} open={open} setOpen={setOpen} align={align} role="menu" aria-label="Saved Reports" style={panel(480)}>
        {reports.length > 6 && (
          <input type="text" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search saved reports" aria-label="Search saved reports" style={{ ...control, width: '100%', marginBottom: 6 }} />
        )}
        <div style={{ maxHeight: LIST_HEIGHT, overflowY: 'auto', display: 'grid', gap: 1 }}>
          {error && <div style={{ fontSize: 13, color: 'var(--bad-fg, #dc2626)', padding: 6 }}>{error}</div>}
          {loading && <SkeletonBlocks count={2} />}
          {!loading && !error && !reports.length && (
            <div style={{ fontSize: 13, color: 'var(--text-secondary)', padding: '8px 6px' }}>Nothing saved yet. Set up a report, then press Memorize.</div>
          )}
          {shown.map((r) => (
            <div key={r.id} style={{ ...row(r.id === activeId), cursor: 'default', padding: 0 }}>
              <button type="button" role="menuitem" onClick={() => { onOpen(r); setOpen(false); }}
                style={{ flex: 1, minWidth: 0, border: 'none', background: 'none', padding: '6px 8px', font: 'inherit', fontSize: 13, color: 'inherit', textAlign: 'left', cursor: 'pointer' }}>
                <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 }}>{r.name}</div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  {r.mine ? (r.shared ? 'Shared with the team' : 'Only you') : `Shared by ${nameOf ? nameOf(r.owner) : 'a teammate'}`}
                </div>
              </button>
              {r.mine && (
                <span style={{ display: 'inline-flex', gap: 2, alignItems: 'center', paddingRight: 4 }}>
                  <button type="button" onClick={() => onShare(r, !r.shared)} aria-pressed={r.shared} aria-label={r.shared ? `Stop sharing ${r.name}` : `Share ${r.name} with the team`}
                    title={r.shared ? 'Shared with the team - click to make it yours only' : 'Share with the accounting team'}
                    style={{ border: 'none', background: 'none', padding: 5, cursor: 'pointer', display: 'inline-flex', color: r.shared ? 'var(--wk-brand-ink, #2b45e1)' : 'var(--text-muted)' }}>
                    <Users size={14} />
                  </button>
                  <HoldButton size="sm" label="Delete" doneLabel="Deleted" holdMs={HOLD_RECORD_MS} ariaLabel={`Delete ${r.name}`}
                    fallbackMessage={`Delete the saved report ${r.name}?`} onConfirm={() => onDelete(r)} />
                </span>
              )}
            </div>
          ))}
          {!loading && reports.length > 0 && !shown.length && <div style={{ fontSize: 13, color: 'var(--text-muted)', padding: 6 }}>No saved report matches.</div>}
        </div>
        {onManage && (
          <div style={{ borderTop: '1px solid var(--border-color)', marginTop: 6, paddingTop: 6 }}>
            <button type="button" role="menuitem" onClick={() => { setOpen(false); onManage(); }} style={{ ...row(false), fontWeight: 600, color: 'var(--wk-brand-ink, #2b45e1)' }}>
              Manage Saved Reports...
            </button>
          </div>
        )}
      </PopoverPanel>
    </div>
  );
}

// A small "x" for a text box.
// The operator box for an amount: =, >, <, >=, <=, Between and a value
// ({ op, a, b }) - under an amount column on the Reports tables and the
// ledger lines (item 26d), and in the Flux toolbar (Charmi, 10/15).
export function OpFilter({ label, value, onChange, placeholder = '0.00' }) {
  const v = value && typeof value === 'object' ? value : { op: '=', a: '', b: '' };
  return (
    <span className="acct-op-filter">
      <select value={v.op || '='} onChange={(e) => onChange({ ...v, op: e.target.value })} aria-label={`Operator for ${label}`} title="Compare with">
        {NUM_OPS.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
      </select>
      <input type="text" inputMode="decimal" value={v.a || ''} onChange={(e) => onChange({ ...v, a: e.target.value })} aria-label={`Filter ${label}`} placeholder={placeholder} className="acct-num" />
      {v.op === 'between' && (
        <input type="text" inputMode="decimal" value={v.b || ''} onChange={(e) => onChange({ ...v, b: e.target.value })} aria-label={`Filter ${label} up to`} placeholder="and" className="acct-num" />
      )}
    </span>
  );
}

export function ClearButton({ onClick, label }) {
  return (
    <button type="button" onClick={onClick} aria-label={label}
      style={{ position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)', border: 'none', background: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'inline-flex', padding: 2 }}>
      <X size={14} />
    </button>
  );
}

// ── The control bar (10/23 meeting, item 02) ────────────────────────────────
// Viral: "whenever we select the custom date, actually it became two line
// control bar"; Neil: "basic responsiveness ... based on the size of the
// screen". Every Accounting screen's filters, search, Sync, Export and the
// rest sit in ONE ControlBar. It keeps them on one line by folding words
// away before anything wraps: first the action words (Saved Reports,
// Memorize, Customize, Export, Sync - `acct-bar-label`), then the words of
// pickers still at their default (All Entities, Filters, All Accounts -
// `acct-bar-label-2`). The icon, the count and the tooltip stay, so no
// control is lost. Only on a window too narrow for even that does the row
// wrap - cleanly, as whole controls, never on top of each other. The fold is
// measured on the real row (no guessed breakpoints) whenever its width or
// content changes. Put the right-hand group in `<div className="acct-bar-end">`.
//
// Fix 10/24 (UI test: still two lines on 7 screens at 1366 / 1440, wrapping
// instead of folding at 1100): when the icons alone still do not fit, the
// controls a screen marks as less used (<BarMore level={1}>, then level 2...)
// move into a More menu (...) at the end of the row, one level at a time, and
// come back out when the row is wide enough again. Nothing gets smaller and
// nothing is lost: the More menu holds the same live controls, with their
// words. <BarSearch> is a search that stays an icon until it is used.
//
// Round 3 (UI test 10/24: Loans, Management Fees, MRE, Flux Analysis and
// Allocations still two lines at 1366 / 1440; most list screens wrapping at
// 1100): the order is now words, then the summary, then the More levels -
//   1. the action words fold, then the default picker words (as before);
//   2. a <BarSummary> ("Loans 14 · Balance ...") shortens with "..." down to
//      SUMMARY_MIN, its full text in the tooltip;
//   3. the More levels move, as many at once as the row needs (measured on
//      the row, so the sidebar opening or closing counts), and come back,
//      as many as fit, when it widens again.
// While a menu opened from the bar is open nothing moves (a panel never loses
// the button it hangs from); the bar fits itself again once it closes.
// '0' folds every action word but the kept ones (.acct-bar-label-keep: Saved Reports, Memorize, Customize).
const FOLDS = ['', '0', '1', '2'];
const SUMMARY_MIN = 120;   // px a summary keeps before a control moves into More
// Room a level needs beyond its own width to come back. 12 until 12/10/2026:
// the first fit runs before the font has loaded (wider text), so on the Income
// Statement at a 1280 window Refresh left the row and then stayed in More with
// 7 px to spare. A level that comes back and has to leave again is not tried
// twice at one width (`blocked`), so the margin only has to cover rounding.
const SLACK = 4;
const LINE = 46;           // a box taller than this has wrapped inside itself (a control is 30 px)
const MORE_W = 38;         // the More button and its gap, before it is drawn
const BarContext = createContext(null);
/** The boxes on the row, in order (the More menu's own box is not on it). */
function barBoxes(el) {
  const boxes = [];
  const collect = (node) => {
    for (const kid of node.children) {
      const d = getComputedStyle(kid).display;
      if (d === 'none' || kid.tagName === 'STYLE' || kid.hidden || kid.classList.contains('acct-bar-more-panel') || kid.classList.contains('acct-bar-break')) continue;
      if (d === 'contents') collect(kid);
      else if (kid.classList.contains('acct-bar-end')) collect(kid);
      else boxes.push(kid);
    }
  };
  collect(el);
  return boxes;
}
const isSummary = (k) => k.classList.contains('acct-bar-summary');
/** Does the row hold its controls on more than one line? Exported for the tests. */
export function barWraps(el) {
  const sized = barBoxes(el).map((k) => k.getBoundingClientRect()).filter((b) => b.width > 0 || b.height > 0);
  // A box twice a control's height has wrapped inside itself (custom dates).
  if (sized.some((b) => b.height > LINE)) return true;
  if (sized.length < 2) return false;
  const firstBottom = Math.min(...sized.map((b) => b.bottom));
  return sized.some((b) => b.top >= firstBottom - 1);
}
const px = (v) => parseFloat(v) || 0;
const gapOf = (el) => px(getComputedStyle(el).columnGap) || 8;
/** A box's width; `short`: a summary counted at the most it shortens to. */
const boxWidth = (k, short) => { const w = k.getBoundingClientRect().width; return short && isSummary(k) ? Math.min(w, SUMMARY_MIN) : w; };
/** How wide the row would have to be for its boxes on one line. */
function barNeed(el, short = false) {
  const widths = barBoxes(el).map((k) => boxWidth(k, short)).filter((w) => w > 0);
  const cs = getComputedStyle(el);
  // The right-hand group still stands on the row when everything in it has
  // moved into More, and so still costs a gap (12/10/2026: uncounted, a
  // summary was shortened 8 px too little and the row folded its words).
  const emptyEnds = [...el.children].filter((k) => k.classList.contains('acct-bar-end') && !barBoxes(k).length).length;
  return widths.reduce((s, w) => s + w, 0) + gapOf(el) * (Math.max(0, widths.length - 1) + emptyEnds) + px(cs.paddingLeft) + px(cs.paddingRight);
}
/** How much of the row the controls of one More level take while they are on it (a summary at its shortest). */
function groupWidth(el, level) {
  let sum = 0;
  const add = (k) => {
    if (getComputedStyle(k).display === 'contents') { [...k.children].forEach(add); return; }
    const w = boxWidth(k, true);
    if (w > 0) sum += w + gapOf(el);
  };
  el.querySelectorAll(`.acct-bar-more[data-more-level="${level}"]`).forEach((g) => [...g.children].forEach(add));
  return sum;
}
/**
 * Shortens the summaries on the row (last first, never below SUMMARY_MIN) by
 * what the row is over. True when the row then holds one line; else the
 * summaries are put back as they were.
 */
function shortenSummaries(el) {
  const sums = barBoxes(el).filter(isSummary);
  if (!sums.length) return false;
  const over = barNeed(el) - el.clientWidth + 2;
  const room = sums.reduce((s, k) => s + Math.max(0, k.getBoundingClientRect().width - SUMMARY_MIN), 0);
  if (over > 0 && over <= room) {
    let left = over;
    [...sums].reverse().forEach((k) => {
      const w = k.getBoundingClientRect().width;
      const take = Math.min(left, Math.max(0, w - SUMMARY_MIN));
      if (take > 0) { k.style.maxWidth = `${Math.floor(w - take)}px`; left -= take; }
    });
    if (!barWraps(el)) return true;
  }
  sums.forEach((k) => { k.style.maxWidth = ''; });
  return false;
}
/** A menu opened from the bar (or the More menu itself) is open: leave the row as it is. */
const menuOpen = (el) => !!el.querySelector('[aria-haspopup][aria-expanded="true"]');
// Where the Accounting ledger search docks (Neil, 11/06/2026: "find the best
// spot for this within the module"): the right end of the screen's own
// toolbar. Accounting provides { add, remove } and portals the search into
// the first slot on the page; a screen with no slot keeps it in the page's
// first row. Outside Accounting (no provider) a slot draws nothing.
export const BarSearchSlotContext = createContext(null);
export function BarSearchSlot() {
  const slots = useContext(BarSearchSlotContext);
  const el = useRef(null);
  useLayoutEffect(() => {
    const node = el.current;
    if (!slots || !node) return undefined;
    slots.add(node);
    return () => slots.remove(node);
  }, [slots]);
  return slots ? <span ref={el} className="acct-bar-search" /> : null;
}

// `keepWords` (AMA, Neil 12/02/2026: "the buttons look like shit ... it
// doesn't look finished"): the row keeps every control's words and moves
// controls into More first; words fold only when nothing is left to move.
// Without it a wide row brought every More control back and dropped the
// words of the rest - a row of bare icons beside a few words.
//
// Step 2 of the 12/06/2026 plan (Neil: "One Toolbar"): that is now how EVERY
// Accounting toolbar behaves on a computer - a button never drops to a bare
// icon while there is something left to move into More. A phone keeps the
// fold (its row has no room for words). A screen may still pass `keepWords`
// itself to say otherwise.
export function ControlBar({ children, trailing = null, keepWords: keepWordsProp, className = '', style = null, ...rest }) {
  const phone = useIsMobile('(max-width: 640px)');
  const keepWords = keepWordsProp ?? !phone;
  const ref = useRef(null);
  const moreRef = useRef(null);
  const [level, setLevel] = useState(0);       // BarMore groups up to this level are in the More menu
  const levelRef = useRef(0);
  const [panel, setPanel] = useState(null);    // the More menu's box; BarMore portals into it
  const [open, setOpen] = useState(false);
  const groups = useRef(new Map());            // BarMore id -> { level, active }
  const [groupList, setGroupList] = useState([]);   // the same, for drawing the More button
  const groupW = useRef([]);                   // groupW[l]: what level l took on the row
  const flips = useRef(0);                     // fold / unfold turns this frame (a guard, never a loop)
  const tried = useRef(null);                  // the last unfold: { from, width, need }
  // `${level}@${width}` -> the room the row needed (folded) when bringing that
  // level back did not fit there. Call of 10/27 with Charmi, item 09: it was
  // forgotten on every render, so a pick (an entity, a category, a view) made
  // the row try again and settle the other way - Sync and Export losing their
  // words while a More control came out. Now it is forgotten only when the row
  // needs less room than it did: a pick, whose picker keeps its width, changes
  // nothing on the row.
  const blocked = useRef(new Map());
  const fit = useCallback(() => {
    const el = ref.current;
    const width = el?.clientWidth || 0;
    // Not laid out (a hidden tab, or a test with no layout): nothing to measure.
    if (!el || !width || flips.current > 8 || menuOpen(el)) return;
    const setLvl = (l) => {
      flips.current += 1;
      if (flips.current === 1) requestAnimationFrame(() => { flips.current = 0; });
      levelRef.current = l;
      setLevel(l);
    };
    el.querySelectorAll('.acct-bar-summary').forEach((k) => { k.style.maxWidth = ''; });
    const lvl = levelRef.current;
    const top = Math.max(0, ...[...groups.current.values()].map((g) => g.level));
    // The screen dropped the controls of the deepest levels (another tab).
    if (lvl > top) { setLvl(top); return; }
    // 1. Room again for what moved into More? Bring back as many levels as fit
    // AS THE ROW IS SHOWN NOW (item 09, UI test 10/28, Profitability at 1366:
    // measured with every word folded, a pick brought Compare On out of More
    // and took the words of Sync, Export and the entities - a pick must never
    // trade a control's words for a More control). A narrower row folds its
    // words first (2.), so this never makes it wrap.
    // The list's own search box (.acct-bar-find) is counted at its narrow
    // width: it narrows before a control moves into More, so a control comes
    // back as soon as it fits beside the narrow box.
    const hasFind = !!el.querySelector('.acct-bar-find');
    const unfoldedNeed = () => {
      const f = el.dataset.fold;
      const t = el.dataset.find;
      delete el.dataset.fold;
      if (hasFind) el.dataset.find = 'tight';
      const n = barNeed(el, true);
      if (f) el.dataset.fold = f;
      if (t) el.dataset.find = t; else delete el.dataset.find;
      return n;
    };
    const folded = keepWords ? unfoldedNeed() : barNeed(el, true);
    const failed = blocked.current.get(`${lvl}@${width}`);
    if (lvl > 0 && !(failed !== undefined && folded >= failed - 1)) {
      const more = moreRef.current ? moreRef.current.getBoundingClientRect().width + gapOf(el) : MORE_W;
      let need = folded;
      let to = lvl;
      while (to > 0 && groupW.current[to] !== undefined) {
        const add = groupW.current[to] - (to === 1 ? more : 0);
        if (need + add + SLACK > width) break;
        need += add;
        to -= 1;
      }
      if (to < lvl) { tried.current = { from: lvl, width, need: folded }; setLvl(to); return; }
    }
    // keepWords: with every word shown, move the next levels into More first.
    if (keepWords) {
      delete el.dataset.fold;
      delete el.dataset.find;
      if (!barWraps(el)) return;
      // A box can give up width where a word cannot: the search box narrows first.
      if (hasFind) { el.dataset.find = 'tight'; if (!barWraps(el)) return; }
      // Then a summary shortens with "..." - before any control moves, as on a row that folds.
      if (shortenSummaries(el)) return;
      if (lvl < top) {
        if (tried.current && tried.current.width === width && tried.current.from > lvl) blocked.current.set(`${tried.current.from}@${width}`, tried.current.need);
        tried.current = null;
        let need = barNeed(el, true) + (lvl === 0 ? MORE_W : 0);
        let to = lvl;
        while (to < top) {
          to += 1;
          groupW.current[to] = groupWidth(el, to);
          need -= groupW.current[to];
          if (need <= width) break;
        }
        setLvl(to);
        return;
      }
    }
    // 2. Fold the words - but first the list's own search box narrows
    // (.acct-bar-find, step 2 of the 12/06 plan: it is a box now, and a box
    // can give up width where a word cannot).
    delete el.dataset.fold;
    delete el.dataset.find;
    if (!barWraps(el)) return;
    if (hasFind) { el.dataset.find = 'tight'; if (!barWraps(el)) return; }
    for (const f of FOLDS) {
      if (f === '0' && !el.querySelector('.acct-bar-label-keep')) continue;
      if (f) el.dataset.fold = f; else delete el.dataset.fold;
      if (!barWraps(el)) return;
    }
    // 3. Shorten the summary.
    if (shortenSummaries(el)) return;
    // 4. Move the next levels into More - as many as the row needs.
    if (lvl < top) {
      // An unfold that has to go straight back: not again at this width.
      if (tried.current && tried.current.width === width && tried.current.from > lvl) blocked.current.set(`${tried.current.from}@${width}`, tried.current.need);
      tried.current = null;
      let need = barNeed(el, true) + (lvl === 0 ? MORE_W : 0);
      let to = lvl;
      while (to < top) {
        to += 1;
        groupW.current[to] = groupWidth(el, to);
        need -= groupW.current[to];
        if (need <= width) break;
      }
      setLvl(to);
      return;
    }
    // 5. Nothing left to move (a phone): the summary at its shortest, and the
    // row wraps as whole controls.
    barBoxes(el).filter(isSummary).forEach((k) => { k.style.maxWidth = `${SUMMARY_MIN}px`; });
  }, [keepWords]);
  // After every render (a picker's label or a new button changes the width
  // the row needs) and whenever the row itself is resized.
  useLayoutEffect(fit);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    let w = el.clientWidth;
    const ro = new ResizeObserver(() => { if (el.clientWidth !== w) { w = el.clientWidth; fit(); } });
    ro.observe(el);
    return () => ro.disconnect();
  }, [fit]);
  // The web font arrives after the first measure (item 09, browser check at
  // 1366, Profitability): words drawn in the fallback font are wider, so the
  // row settled with a control in More that fits once Inter is in - and moved
  // the first time anything else redrew, a pick included. Measure again,
  // afresh, when the fonts are in.
  useEffect(() => {
    const fonts = typeof document !== 'undefined' ? document.fonts : null;
    if (!fonts) return undefined;
    let alive = true;
    const again = () => { if (!alive) return; blocked.current.clear(); fit(); };
    fonts.ready?.then(again).catch(() => {});
    fonts.addEventListener?.('loadingdone', again);
    return () => { alive = false; fonts.removeEventListener?.('loadingdone', again); };
  }, [fit]);
  // A control that changes on its own (a menu closing, a label, Syncing...)
  // without the screen drawing the bar again: fit on the next frame.
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof MutationObserver === 'undefined') return undefined;
    let frame = 0;
    const mo = new MutationObserver(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; fit(); });
    });
    mo.observe(el, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['aria-expanded'] });
    return () => { mo.disconnect(); if (frame) cancelAnimationFrame(frame); };
  }, [fit]);
  // The More menu closes on a click outside it (a dropdown opened from inside
  // it counts as inside) and on Escape.
  const inMore = level > 0 && groupList.some((g) => g.level <= level);
  const shown = open && inMore;
  useEffect(() => {
    if (!shown) return undefined;
    const onDown = (e) => {
      if (ref.current?.contains(e.target) || e.target.closest?.('.nx-anchored')) return;
      setOpen(false);
    };
    const onKey = (e) => { if (e.key === 'Escape') { setOpen(false); moreRef.current?.focus(); } };
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown); window.removeEventListener('keydown', onKey); };
  }, [shown]);
  const register = useCallback((id, l, active) => { groups.current.set(id, { level: l, active }); setGroupList([...groups.current.values()]); }, []);
  const unregister = useCallback((id) => { groups.current.delete(id); setGroupList([...groups.current.values()]); }, []);
  const ctx = useMemo(() => ({ level, panel, refit: fit, register, unregister }), [level, panel, fit, register, unregister]);
  // What is changed inside the More menu shows as a count on its button.
  const changed = groupList.reduce((s, g) => s + (g.level <= level ? g.active || 0 : 0), 0);
  return (
    <BarContext.Provider value={ctx}>
      <div ref={ref} className={`acct-controlbar${className ? ` ${className}` : ''}`} style={style || undefined} data-more-open={shown || undefined} {...rest}
        onClick={(e) => {
          rest.onClick?.(e);
          // In the More menu, a plain action closes it; one that opens its own
          // dropdown keeps it, and so does a click inside such a dropdown
          // drawn in place. (The menu's controls are portaled, so their
          // clicks reach this row, not the menu's own box.)
          const b = shown ? e.target.closest?.('button') : null;
          if (b && b.closest('.acct-bar-more-panel') && !b.closest('[role="listbox"], [role="dialog"], [role="menu"]')
            && !b.hasAttribute('aria-haspopup') && !b.hasAttribute('aria-expanded') && b.getAttribute('role') !== 'switch') setOpen(false);
        }}>
        {children}
        {inMore && (
          <button ref={moreRef} type="button" className="acct-bar-more-btn" onClick={() => setOpen((v) => !v)} aria-haspopup="true" aria-expanded={shown}
            aria-label={changed ? `More (${changed} changed)` : 'More'} title="More controls" style={button(changed > 0)}>
            <MoreHorizontal size={14} style={{ flexShrink: 0 }} />{changed > 0 && <span>{changed}</span>}
          </button>
        )}
        <BarSearchSlot />
        {/* `trailing` stays on the row, past More and the docked search, at the far right (Neil, 12/02/2026: Export on the far right). */}
        {trailing}
        <div ref={setPanel} className="acct-bar-more-panel" role="group" aria-label="More controls" hidden={!shown} style={{ position: 'absolute' }} />
      </div>
    </BarContext.Provider>
  );
}

/**
 * Controls that may move into the bar's More menu when the row runs out of
 * room - level 1 first, then 2. `active`: how many of them are changed from
 * their default (shown on the More button while they are in it).
 *   <BarMore level={1}><SavedReportsButton .../><MemorizeButton .../></BarMore>
 */
export function BarMore({ level = 1, active = 0, children }) {
  const bar = useContext(BarContext);
  const id = useId();
  const register = bar?.register;
  const unregister = bar?.unregister;
  useLayoutEffect(() => {
    if (!register) return undefined;
    register(id, level, active);
    return () => unregister(id);
  }, [register, unregister, id, level, active]);
  if (!bar) return children;
  if (bar.level >= level && bar.panel) {
    return createPortal(<div className="acct-bar-more-group" data-more-level={level}>{children}</div>, bar.panel);
  }
  return <span className="acct-bar-more" data-more-level={level} style={{ display: 'contents' }}>{children}</span>;
}

/**
 * The figures a screen sums up in its bar ("Loans 14 · Balance 16,975,000.00",
 * round 3 of item 02). When the row is short it shortens with "..." before
 * any control moves into More, the full text in its tooltip; `level` (with
 * `active`, as BarMore) moves it into the More menu, in full, on a row too
 * narrow even for that.
 */
const fullText = (el) => { if (el) el.title = (el.textContent || '').replace(/\s+/g, ' ').trim(); };
export function BarSummary({ level = 0, active = 0, children, style = null, ...rest }) {
  const ref = useRef(null);
  // The tooltip follows the text, and is there again when the summary moves into More.
  useLayoutEffect(() => { fullText(ref.current); });
  const attach = useCallback((el) => { ref.current = el; fullText(el); }, []);
  const body = <span ref={attach} className="acct-bar-summary" style={style || undefined} {...rest}>{children}</span>;
  return level ? <BarMore level={level} active={active}>{body}</BarMore> : body;
}

/**
 * A list's own search: a box that says what it searches ("Search loans").
 * It was an icon until used (10/23 meeting); step 2 of the 12/06/2026 plan
 * made it a box, because a bare magnifier beside the ledger search's
 * magnifier read as the same button twice. Escape clears it. `label` names
 * it; `placeholder` is what the empty box reads (the label when none).
 */
export function BarSearch({ value, onChange, label, placeholder = '', width = 200 }) {
  return (
    <div className="acct-bar-find" style={{ position: 'relative', flex: `0 1 ${width}px`, minWidth: 130 }}>
      <Search size={14} aria-hidden="true" style={{ position: 'absolute', left: 9, top: 8, color: 'var(--text-muted)', pointerEvents: 'none' }} />
      <input type="text" value={value} onChange={(e) => onChange(e.target.value)} aria-label={label} placeholder={placeholder || label} title={placeholder || label}
        onKeyDown={(e) => { if (e.key === 'Escape' && value) { e.stopPropagation(); onChange(''); } }}
        style={{ ...control, width: '100%', paddingLeft: 28, paddingRight: value ? 26 : 9, textOverflow: 'ellipsis' }} />
      {value && <ClearButton onClick={() => onChange('')} label={`Clear ${label.toLowerCase()}`} />}
    </div>
  );
}

/**
 * A select as wide as the option picked, not its longest option (item 02):
 * the period list's "This Quarter · 10/01/2026 - 12/31/2026" no longer holds
 * 280px of the row while it reads "Custom Dates". The list still opens with
 * every option in full. `label` is the picked option's text.
 *
 * `base` (call of 10/27 with Charmi, item 09: "Anytime I select a filter, it
 * should say stagnant"): as wide as `base` WHATEVER is picked - the default
 * words of an open list ("All Categories"), or the widest of a short one
 * (widest(...)) - so a pick never widens the select and the bar never folds
 * its buttons' words over it. A longer pick is cut with "..." (give the
 * select a `title` with it in full).
 */
export function fitSelect(label, { min = 64, max = 320, base = null } = {}) {
  const chars = String(base ?? label ?? '').length;
  return { width: `clamp(${min}px, calc(${chars}ch + 34px), ${max}px)`, minWidth: 0, ...(base != null ? { textOverflow: 'ellipsis' } : {}) };
}

/** The longest of some option labels - a short list's `base` for fitSelect. */
export const widest = (labels) => (labels || []).reduce((a, b) => (String(b || '').length > a.length ? String(b) : a), '');

/**
 * A picker's words in the control bar (call of 10/27 with Charmi, item 09:
 * "Any time we give a filter, the tab changes. It should not be changing").
 * As wide as `base` - what the picker reads at its default ("All Entities",
 * "Built-in Default") - whatever is picked: a longer pick is cut with "..."
 * and the button's tooltip has it in full. So picking a long entity, a
 * category or a saved view never widens the picker, and the bar never folds
 * Sync, Customize, Export, Settings or Columns down to icons over it. The
 * width comes from `base` through CSS (.acct-pick::before reads data-base),
 * so the picked text is still the only text on the button.
 *
 * `fold` (default on): on a row short enough to fold the pickers' default
 * words (data-fold 2), a pick folds with them - the picker stays an icon,
 * lit, the pick in its tooltip - so a pick never brings words back that
 * push the bar's buttons into More (browser check at 1440 with the side
 * menu open, MRE: picking an entity moved Columns and Settings into More).
 */
export function PickText({ text, base, fold = true }) {
  return (
    <span className={`acct-pick${fold ? ' acct-bar-label-2' : ''}`} data-base={base || text}>
      <span className="acct-pick-text">{text}</span>
    </span>
  );
}

/**
 * One table's own Sync (10/23 meeting, item 13; Neil in the chat: "sync should
 * be table level and not just overall"). Reads only this table again, past the
 * server's short cache (useTableSync in ./tableSync); what is open - a popup,
 * a side panel, the filters, the search, the sort, where the table is scrolled
 * - stays as it is, because the rows are swapped in place, never cleared.
 * `what` names the table in the tooltip and, when a screen has several tables,
 * in the button's name ("Refresh Runs").
 *
 * It also reads Intacct itself (Neil, 12/29/2026): the table is read at once,
 * the button keeps turning while the sync runs, and the table is read again
 * when it is done (lib/ledgerSync.js; LedgerSyncNote says how it went).
 * `ledger={false}` for a table with nothing from Intacct in it.
 */
export function SyncButton({ onSync, busy: reading = false, syncedAt = null, what = '', title = '', ledger = true }) {
  const syncing = useLedgerSync().phase === 'syncing' && ledger;
  const busy = reading || syncing;
  // The last one drawn: the period may have changed since the press, and the
  // button may have gone back into the More menu.
  const again = useRef(onSync);
  useEffect(() => { again.current = onSync; }, [onSync]);
  const press = () => {
    if (busy) return;
    onSync();
    if (ledger) syncLedger().then((newer) => { if (newer) again.current(); });
  };
  // Step 2 of the 12/06/2026 plan: the button reads "Refresh" on every
  // Accounting screen (the Dashboard's said Refresh, the tables said Sync).
  const name = what ? `Refresh ${what}` : 'Refresh';
  const when = syncedAt ? ` Last refreshed ${formatTime(syncedAt)}.` : '';
  // Neil, 12/15/2026: "remove the word Refresh and just show the icon" - on a
  // row the button is its icon alone (the name and the tooltip still say
  // Refresh, and the icon turns while it reads); the More menu, a list of
  // words, still says it (.acct-refresh-word in style.css).
  return (
    <button type="button" style={{ ...button(false), cursor: busy ? 'default' : 'pointer' }} onClick={press} aria-busy={busy || undefined}
      aria-label={name} title={syncing ? 'Syncing from Intacct...' : busy ? 'Refreshing...' : title || `${name} - read ${what ? `the ${what.toLowerCase()}` : 'this table'} again${ledger ? ', with the latest from Intacct' : ''}. Nothing else on the screen reloads.${when}`}>
      <RefreshCw size={14} className={busy ? 'spin' : undefined} style={{ flexShrink: 0, color: 'var(--text-muted)' }} />
      <span className="acct-refresh-word">Refresh</span>
    </button>
  );
}
