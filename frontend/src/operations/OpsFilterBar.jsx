// Operations: the ONE filter bar, on every page (Neil, 12/31/2026: "a really
// great filter bar like in accounting"). It IS Accounting's bar - the same
// ControlBar and the same Filters panel - in the same order: the period, the
// properties, Filters (what THIS page can be narrowed by, pageFilters.js) and
// the words of what is picked, then finding, Refresh and the view at the right
// end. The controls never change place; only what is inside Filters does.
import { createContext, useContext, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, ChevronLeft, ChevronRight, Funnel, Search } from 'lucide-react';
import { BarSummary, ControlBar, PopoverPanel, control, fitSelect, usePopover, widest } from '../components/accounting/reportControls';
import { stepRange } from '../components/accounting/reportModel';
import { DateField } from '../tasks/components';
import { formatDate } from '../lib/datetime';
import { PERIODS } from './model';
import { asProperties, CUSTOM } from './DashFilterBar';
import PropertyPicker from './PropertyPicker';
import FacilityPicker from './FacilityPicker';
import { PAGE_FILTERS, activeCount } from './pageFilters';

const arrow = { ...control, width: 26, padding: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: 'var(--text-secondary)', flexShrink: 0 };
const INK = 'var(--wk-brand-ink, #2b45e1)';
const line = (on) => ({ display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left', border: 'none', borderRadius: 6, background: on ? 'var(--wk-brand-tint, #e8ecfd)' : 'none', padding: '6px 8px', font: 'inherit', fontSize: 13, color: 'var(--text-primary)', cursor: 'pointer' });

// What the bar lends the page under it: `slot` (where a page draws its own
// Filters), and every page's picks (`all`, by page key) with `set(page, picks)`,
// so a saved view can hold any page's filters. A page rendered alone (a test)
// has no bar: it keeps its own picks and draws Filters where it stands.
export const OpsBarSlot = createContext(null);
const NONE = Object.freeze({});

/** [picks, setPicks] for the page on screen, or for the page named. */
export function usePageFilters(page) {
  const bar = useContext(OpsBarSlot);
  const [own, setOwn] = useState(NONE);
  const key = page || bar?.page;
  return bar ? [bar.all[key] || NONE, (v) => bar.set(key, v)] : [own, setOwn];
}

/** Two or three views of one page, side by side. */
export function Seg({ options, value, onChange, label }) {
  return (
    <div className="ob-seg" role="group" aria-label={label}>
      {options.map(([k, text]) => (
        <button key={k} type="button" aria-pressed={value === k} onClick={() => onChange(k)}>{text}</button>
      ))}
    </div>
  );
}

/** A page's own filters, in the bar: `defs` as in pageFilters.js, `value` { key: [choices] }. */
export function PageFilters({ defs, data, value, onChange }) {
  const slot = useContext(OpsBarSlot)?.slot;
  // A pick this property does not have (a unit type) still says its name, so an empty list explains itself.
  const words = defs.flatMap((d) => {
    const name = d.number ? null : new Map(d.options(data));
    return (value[d.key] || []).map((v) => (d.number ? `${d.label} ${v}${d.unit}` : name.get(v) || v));
  }).join(', ');
  const drawn = (
    <>
      <Filters defs={defs} data={data} value={value} onChange={onChange} />
      {words && <BarSummary>{words}</BarSummary>}
      {words && <button type="button" className="ops-linkbtn" onClick={() => onChange({})}>Clear Filters</button>}
    </>
  );
  return slot ? createPortal(drawn, slot) : drawn;
}

/** Accounting's Filters panel for the page's own filters: what to narrow by on the left, its choices on the right. */
function Filters({ defs, data, value, onChange }) {
  const [open, setOpen, ref] = usePopover();
  const [at, setAt] = useState('');
  const [q, setQ] = useState('');
  const n = activeCount(value);
  const def = defs.find((d) => d.key === at) || defs[0];
  const options = def.number ? [] : def.options(data);
  const long = options.length > 8;
  const shown = long && q ? options.filter(([, l]) => l.toLowerCase().includes(q.toLowerCase())) : options;
  const mine = value[def.key] || [];
  const toggle = (k) => onChange({ ...value, [def.key]: mine.includes(k) ? mine.filter((x) => x !== k) : def.one ? [k] : [...mine, k] });
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button type="button" onClick={() => setOpen((v) => !v)} aria-haspopup="dialog" aria-expanded={open} aria-label={n ? `Filters, ${n} set` : 'Filters'}
        style={{ ...control, display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', borderColor: n ? 'var(--wk-brand, #2b45e1)' : 'var(--border-color)', color: n ? INK : 'var(--text-primary)', fontWeight: n ? 600 : 400 }}>
        <Funnel size={14} aria-hidden="true" /> Filters{n ? ` (${n})` : ''} <ChevronDown size={13} aria-hidden="true" />
      </button>
      <PopoverPanel anchor={ref} open={open} setOpen={setOpen} role="dialog" aria-label="Filters"
        style={{ width: 'min(480px, calc(100vw - 24px))', display: 'grid', gridTemplateColumns: '160px minmax(0, 1fr)', gap: 12, padding: 10, background: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: 10, boxShadow: 'var(--shadow-md)' }}>
        <div style={{ display: 'grid', gap: 1, alignContent: 'start' }}>
          {defs.map((d) => (
            <button key={d.key} type="button" style={line(d.key === def.key)} aria-pressed={d.key === def.key} onClick={() => { setAt(d.key); setQ(''); }}>
              <span style={{ flex: 1 }}>{d.label}</span>
              {value[d.key]?.length ? <span style={{ color: INK, fontWeight: 600 }}>{value[d.key].length}</span> : <ChevronRight size={12} aria-hidden="true" style={{ color: 'var(--text-muted)' }} />}
            </button>
          ))}
        </div>
        <div style={{ minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6, minHeight: 26 }}>
            <strong style={{ fontSize: 13 }}>{def.label}</strong>
            <button data-nx-keeps="" type="button" className="primary-btn" style={{ fontSize: 12, padding: '3px 12px' }} onClick={() => setOpen(false)}>Done</button>
          </div>
          {long && (
            <label className="ops-search" style={{ maxWidth: 'none', marginBottom: 6 }}>
              <Search size={13} aria-hidden="true" />
              <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Search ${def.label.toLowerCase()}`} aria-label={`Search ${def.label.toLowerCase()}`} />
            </label>
          )}
          <div style={{ maxHeight: 320, overflowY: 'auto', display: 'grid', gap: 1 }}>
            {shown.map(([k, l]) => (
              <button key={k} type="button" role="checkbox" aria-checked={mine.includes(k)} style={line(mine.includes(k))} onClick={() => toggle(k)}>
                <span style={{ width: 14, flexShrink: 0, display: 'inline-flex', color: INK }}>{mine.includes(k) && <Check size={14} />}</span>{l}
              </button>
            ))}
            {def.number && (
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, padding: '6px 8px' }}>{def.before}
                <input className="form-input" type="number" min="0" value={mine[0] || ''} aria-label={def.aria} style={{ width: 80 }}
                  onChange={(e) => onChange({ ...value, [def.key]: e.target.value === '' ? [] : [e.target.value] })} />{def.after}</label>
            )}
            {!def.number && !shown.length && <div style={{ fontSize: 13, color: 'var(--text-muted)', padding: 6 }}>No match.</div>}
          </div>
        </div>
      </PopoverPanel>
    </div>
  );
}

// `first` and `last`: the days the figures cover. The arrows stop there - a day
// with no figures would read as a real zero.
function Period({ range, period, from, to, onChange, first, last }) {
  const custom = period === CUSTOM;
  const words = (p) => `${p.label}${p.key === range.key ? ` · ${formatDate(range.from)} - ${formatDate(range.to)}` : ''}`;
  const now = custom ? 'Custom Dates' : words(PERIODS.find((p) => p.key === period) || PERIODS[0]);
  const next = (dir) => stepRange(['this-month', 'this-year'].includes(period) ? period : 'custom', range.from, range.to, dir);
  const step = (dir) => { const [a, b] = next(dir); onChange({ period: CUSTOM, from: a, to: b }); };
  const atEnd = !!last && range.to >= last;
  const atStart = !!first && next(-1)[0] < first;
  const dim = (off) => ({ ...arrow, ...(off ? { opacity: 0.45, cursor: 'default' } : null) });
  return (
    <div role="group" aria-label="Period and Dates" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexWrap: custom ? 'wrap' : 'nowrap', minWidth: 0 }}>
      <button type="button" style={dim(atStart)} disabled={atStart} onClick={() => step(-1)} aria-label="Previous period" title={atStart ? `Daily figures start ${formatDate(first)}` : 'Previous period'}><ChevronLeft size={14} /></button>
      <select value={period} onChange={(e) => onChange(e.target.value === CUSTOM ? { period: CUSTOM, from: range.from, to: range.to } : { period: e.target.value })}
        aria-label="Period" style={{ ...control, ...fitSelect(now, { max: 300 }) }}>
        {PERIODS.map((p) => <option key={p.key} value={p.key}>{words(p)}</option>)}
        <option value={CUSTOM}>Custom Dates</option>
      </select>
      {custom && (
        <>
          <span style={{ ...control, display: 'flex', alignItems: 'center' }}><DateField value={from || ''} onChange={(v) => v && onChange({ from: v, to: !to || v > to ? v : to })} placeholder="MM/DD/YYYY" title="From" style={{ width: '100%' }} /></span>
          <span style={{ color: 'var(--text-muted)', fontSize: 13 }}>to</span>
          <span style={{ ...control, display: 'flex', alignItems: 'center' }}><DateField value={to || ''} onChange={(v) => v && onChange({ to: v, from: !from || v < from ? v : from })} placeholder="MM/DD/YYYY" title="To" style={{ width: '100%' }} /></span>
        </>
      )}
      <button type="button" style={dim(atEnd)} disabled={atEnd} onClick={() => step(1)} aria-label="Next period" title="Next period"><ChevronRight size={14} /></button>
    </div>
  );
}

/** The month, for the pages that read one month: the same arrows and box. `months` is [[key, words]], newest first. */
export function MonthStepper({ months, value, onChange }) {
  const at = months.findIndex(([k]) => k === value);
  const dim = (off) => ({ ...arrow, ...(off ? { opacity: 0.45, cursor: 'default' } : null) });
  const first = at < 0 || at >= months.length - 1;
  return (
    <div role="group" aria-label="Month and Arrows" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
      <button type="button" style={dim(first)} disabled={first} onClick={() => onChange(months[at + 1][0])} aria-label="Previous month" title="Previous month"><ChevronLeft size={14} /></button>
      <select value={value} onChange={(e) => onChange(e.target.value)} aria-label="Month" style={{ ...control, ...fitSelect(months[at]?.[1] || '', { base: widest(months.map(([, l]) => l)) }), minWidth: 116 }}>
        {months.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
      </select>
      <button type="button" style={dim(at <= 0)} disabled={at <= 0} onClick={() => onChange(months[at - 1][0])} aria-label="Next month" title="Next month"><ChevronRight size={14} /></button>
    </div>
  );
}

// `lead` replaces the period (a month), `properties` the list the picker offers.
export default function OpsFilterBar({ page, data, filters = {}, onFilters, facilities = [], properties = null, ids, onIds, one = null, onOne, showPeriod, range, period, from, to, first, last, onPeriod, lead = null, own = null, slotRef = null, trailing }) {
  const defs = PAGE_FILTERS[page] || [];
  return (
    <ControlBar className="ops-fbar" role="group" aria-label="Filters" trailing={<div className="acct-bar-end">{trailing}</div>}>
      {lead}
      {showPeriod && <Period range={range} period={period} from={from} to={to} first={first} last={last} onChange={onPeriod} />}
      {one !== null
        ? <FacilityPicker facilities={facilities} value={one} onChange={onOne} allowAll={false} />
        : <PropertyPicker properties={properties || asProperties(facilities)} ids={ids} onChange={onIds} note="Every Operations page follows this choice." />}
      {own}
      {defs.length > 0 && <PageFilters key={page} defs={defs} data={data} value={filters} onChange={onFilters} />}
      {slotRef && <div ref={slotRef} className="ops-fbar-slot" />}
    </ControlBar>
  );
}
