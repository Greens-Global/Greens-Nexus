// Underwriting: the inputs and layout pieces every tab is made of. A number
// box that reads "8.4m", an editable table of rows, a labeled field grid and
// plain hairline lists of figures - so each tab is only what it asks for.
import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, CalendarClock, CircleHelp, Copy, FileText, History, Lightbulb, MapPin, MoreHorizontal, Plus, Receipt, Trash2 } from 'lucide-react';
import AnchoredMenu from '../components/AnchoredMenu';
import { FS } from '../lib/typeScale';
import { H2, HINT } from './lib';

// ── Numbers ──────────────────────────────────────────────────────────────

/** "8.4m", "250k", "$1,200", "6.5%" -> a number, or null when it is not one. */
export function parseNumber(text) {
  const t = String(text ?? '').trim().toLowerCase().replace(/[$,%\sx]/g, '');
  if (!t) return null;
  const m = /^(-?\d*\.?\d+)(k|m|mm|b)?$/.exec(t);
  if (!m) return null;
  const n = Number(m[1]) * ({ k: 1e3, m: 1e6, mm: 1e6, b: 1e9 }[m[2]] || 1);
  return Number.isFinite(n) ? n : null;
}

const KINDS = {
  money: { pre: '$', digits: 0 },
  money2: { pre: '$', digits: 2 },
  pct: { post: '%', digits: 2 },
  x: { post: 'x', digits: 2 },
  int: { digits: 0 },
  num: { digits: 2 },
  months: { post: 'mo', digits: 0 },
  years: { post: 'yr', digits: 1 },
  sf: { post: 'sq ft', digits: 0 },
};
const shown = (v, digits) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? ''
  : Number(v).toLocaleString('en-US', { maximumFractionDigits: digits }));

/**
 * A number box. It shows the figure formatted and, while typed in, exactly
 * what is typed; every keystroke that reads as a number is handed up, so the
 * results follow the typing.
 */
export function Num({ value, onChange, kind = 'num', allowNull = false, disabled = false, ariaLabel, cell = false, placeholder = '', min, max, id, style }) {
  const k = KINDS[kind] || KINDS.num;
  const [text, setText] = useState(null);
  const clamp = (n) => Math.min(max ?? Infinity, Math.max(min ?? -Infinity, n));
  return (
    <span className={`uw-num${cell ? ' is-cell' : ''}${disabled ? ' is-off' : ''}`} style={style}>
      {k.pre && <i aria-hidden="true">{k.pre}</i>}
      <input id={id} inputMode="decimal" autoComplete="off" disabled={disabled} aria-label={ariaLabel} placeholder={placeholder}
        value={text !== null ? text : shown(value, k.digits)}
        onFocus={(e) => { setText(value === null || value === undefined ? '' : String(value)); const el = e.target; setTimeout(() => el.select?.(), 0); }}
        onBlur={() => setText(null)}
        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
        onChange={(e) => {
          const t = e.target.value;
          setText(t);
          if (!t.trim()) { onChange?.(allowNull ? null : 0); return; }
          const n = parseNumber(t);
          if (n !== null) onChange?.(clamp(n));
        }} />
      {k.post && <i aria-hidden="true">{k.post}</i>}
    </span>
  );
}

export function Txt({ value, onChange, disabled, ariaLabel, placeholder, formula = false, id, style }) {
  return (
    <input id={id} className={`uw-text${formula ? ' uw-formula' : ''}`} value={value ?? ''} disabled={disabled} aria-label={ariaLabel}
      placeholder={placeholder} spellCheck={!formula} autoComplete="off" style={style} onChange={(e) => onChange?.(e.target.value)} />
  );
}

export function Pick({ value, onChange, options, disabled, ariaLabel, id, field = false, style }) {
  return (
    <select id={id} className={field ? 'form-input' : 'uw-text'} value={value ?? ''} disabled={disabled} aria-label={ariaLabel} style={style}
      onChange={(e) => onChange?.(e.target.value)}>
      {options.map((o) => <option key={o.key ?? o} value={o.key ?? o}>{o.label ?? o}</option>)}
    </select>
  );
}

// ── Layout ───────────────────────────────────────────────────────────────

/** A section: its title, one quiet line of what it is, and its buttons on the right. */
// PROTOTYPE: a quiet brand-green icon before a section's title.
const SECTION_ICON = { Purchase: Receipt, Timing: CalendarClock, 'As Presented': FileText, Thesis: Lightbulb, 'Open Questions': CircleHelp, 'Deal Details': MapPin, Activity: History };
export function Section({ title, hint, actions, children, first = false, id }) {
  const Icon = SECTION_ICON[title];
  return (
    <section id={id} style={{ marginTop: first ? 0 : 6 }}>
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ flex: 1, minWidth: 220 }}>
          <h2 style={{ ...H2, marginTop: first ? 6 : H2.margin.split(' ')[0] }}>{Icon && <Icon size={18} className="uw-h-icon" aria-hidden="true" />}{title}</h2>
          {hint && <div style={{ ...HINT, maxWidth: 720 }}>{hint}</div>}
        </div>
        {actions && <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>{actions}</div>}
      </div>
      {children}
    </section>
  );
}

export const Fields = ({ children, min }) => (
  <div className="uw-fields" style={min ? { gridTemplateColumns: `repeat(auto-fill, minmax(${min}px, 1fr))` } : undefined}>{children}</div>
);

let fieldSeq = 0;
/** A labeled control. `children` is a function of the id, so the label points at the box. */
export function Field({ label, hint, children, span = 1 }) {
  const [id] = useState(() => { fieldSeq += 1; return `uwf${fieldSeq}`; });
  return (
    <div className="uw-field" style={span > 1 ? { gridColumn: `span ${span}` } : undefined}>
      <label htmlFor={id}>{label}</label>
      {typeof children === 'function' ? children(id) : children}
      {hint && <div className="uw-hint">{hint}</div>}
    </div>
  );
}

/** label -> value rows, parted by hairlines. `rows`: [label, value, tone?] (a falsy row is skipped). */
export function Lines({ rows, style }) {
  return (
    <div className="uw-lines" style={style}>
      {rows.filter(Boolean).map(([label, value, tone, title], i) => (
        <div className="uw-line" key={typeof label === 'string' ? label : i} title={title || undefined}>
          <span>{label}</span><span style={tone ? { color: tone } : undefined}>{value}</span>
        </div>
      ))}
    </div>
  );
}

// ── Menus ────────────────────────────────────────────────────────────────

/** A button that opens a short menu. `items`: { key, label, hint, Icon, sep, disabled, onPick }. */
export function MenuButton({ label, Icon = MoreHorizontal, items, className = 'secondary-btn', ariaLabel, align = 'end', iconOnly = false, disabled = false }) {
  const [open, setOpen] = useState(false);
  const btn = useRef(null);
  const list = items.filter(Boolean);
  if (!list.length) return null;
  return (
    <>
      <button ref={btn} type="button" className={iconOnly ? 'uw-icon-btn' : className} aria-haspopup="menu" aria-expanded={open} disabled={disabled}
        aria-label={ariaLabel || label} title={iconOnly ? (ariaLabel || label) : undefined} onClick={() => setOpen((o) => !o)}>
        {Icon && <Icon size={iconOnly ? 16 : 15} aria-hidden="true" />}{!iconOnly && label}
      </button>
      <AnchoredMenu anchorRef={btn} open={open} onClose={() => setOpen(false)} align={align} className="nx-new-menu" aria-label={ariaLabel || label}>
        <div role="none">
          {list.map((it) => (
            <div key={it.key} role="none">
              {it.sep && <div className="nx-new-sep" role="separator" />}
              <button type="button" role="menuitem" className="nx-new-item" disabled={it.disabled} onClick={() => { setOpen(false); it.onPick?.(); }}>
                {it.Icon && <it.Icon size={16} aria-hidden="true" />}
                <span className="nx-new-words"><span className="nx-new-label">{it.label}</span>{it.hint && <span className="nx-new-hint">{it.hint}</span>}</span>
              </button>
            </div>
          ))}
        </div>
      </AnchoredMenu>
    </>
  );
}

// ── An editable table of rows ────────────────────────────────────────────

function Cell({ col, row, i, set, disabled }) {
  const label = `${col.label}${row.label ? `, ${row.label}` : `, row ${i + 1}`}`;
  const off = disabled || (col.disabled ? col.disabled(row) : false);
  if (col.type === 'calc') return <td className={`uw-ro${col.align === 'left' ? '' : ' r'}`} style={col.tone ? { color: col.tone(row, i) } : undefined}>{col.render(row, i)}</td>;
  if (col.type === 'custom') return <td>{col.render(row, i, set, off)}</td>;
  if (col.type === 'select') {
    const options = typeof col.options === 'function' ? col.options(row) : col.options;
    return <td><Pick value={row[col.key]} options={options} disabled={off} ariaLabel={label} onChange={(v) => set(col.key, v)} /></td>;
  }
  if (col.type === 'check') {
    return (
      <td style={{ textAlign: 'center' }}>
        <input type="checkbox" checked={!!row[col.key]} disabled={off} aria-label={label} onChange={(e) => set(col.key, e.target.checked)} />
      </td>
    );
  }
  if (col.type === 'text') return <td><Txt value={row[col.key]} disabled={off} ariaLabel={label} placeholder={col.placeholder} onChange={(v) => set(col.key, v)} /></td>;
  const kind = typeof col.kind === 'function' ? col.kind(row) : (col.kind || col.type);
  if (kind === 'none') return <td className="uw-ro r" style={{ color: 'var(--muted)' }}>{col.noneText ? col.noneText(row) : ''}</td>;
  return (
    <td>
      <Num cell kind={kind} value={row[col.key]} allowNull={!!col.allowNull} disabled={off} ariaLabel={label} placeholder={col.placeholder}
        min={col.min} max={col.max} onChange={(v) => set(col.key, v)} />
    </td>
  );
}

const NAME_MIN = 150;

function RowMenu({ i, n, onMove, onCopy, onRemove }) {
  return (
    <MenuButton iconOnly ariaLabel="Row actions" items={[
      onCopy && { key: 'copy', label: 'Duplicate', Icon: Copy, onPick: onCopy },
      i > 0 && { key: 'up', label: 'Move Up', Icon: ArrowUp, onPick: () => onMove(-1) },
      i < n - 1 && { key: 'down', label: 'Move Down', Icon: ArrowDown, onPick: () => onMove(1) },
      { key: 'rm', label: 'Remove', Icon: Trash2, sep: true, onPick: onRemove },
    ]} />
  );
}

/**
 * Rows a person edits in place.
 *   columns: { key, label, type: text | money | pct | int | num | select | check | calc | custom, width, ... }
 *   onChange(nextRows), makeRow() for "Add", copyRow(row) for Duplicate,
 *   sub(row, i, set) -> a second line under the row (a formula box), foot -> cells of a totals row.
 * A removed row comes back with Undo, so removing asks nothing.
 */
export function EditTable({ columns, rows, onChange, makeRow, copyRow, addLabel = 'Add Row', disabled = false, sub, foot, empty, minWidth, extraAdd }) {
  const cols = columns.filter(Boolean);
  // Every column with no width of its own (the one that names the row) keeps room to be read;
  // a window too narrow for that scrolls the table sideways instead of cropping the names.
  const floor = cols.reduce((sum, c) => sum + (c.width || NAME_MIN), 0) + (disabled ? 0 : 34);
  const setAt = (i) => (key, v) => onChange(rows.map((r, j) => (j === i ? { ...r, [key]: v } : r)));
  const patchAt = (i) => (patch) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const move = (i, d) => { const next = rows.slice(); const [r] = next.splice(i, 1); next.splice(i + d, 0, r); onChange(next); };
  return (
    <div>
      {rows.length > 0 ? (
        <div className="uw-scroll">
          <table className="uw-table" style={{ minWidth: Math.max(minWidth || 0, floor) }}>
            <thead>
              <tr>
                {cols.map((c) => <th key={c.key} className={c.type === 'text' || c.type === 'select' || c.align === 'left' ? '' : (c.type === 'check' ? '' : 'r')} style={{ width: c.width, textAlign: c.type === 'check' ? 'center' : undefined }} title={c.title}>{c.label}</th>)}
                {!disabled && <th style={{ width: 34 }} aria-label="Actions" />}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => {
                const extra = sub ? sub(row, i, setAt(i), patchAt(i)) : null;
                return [
                  <tr key={row.id || i} className={extra ? 'uw-has-sub' : ''}>
                    {cols.map((c) => <Cell key={c.key} col={c} row={row} i={i} set={c.patch ? patchAt(i) : setAt(i)} disabled={disabled} />)}
                    {!disabled && (
                      <td style={{ textAlign: 'right' }}>
                        <RowMenu i={i} n={rows.length} onMove={(d) => move(i, d)} onCopy={copyRow ? () => { const next = rows.slice(); next.splice(i + 1, 0, copyRow(row)); onChange(next); } : null}
                          onRemove={() => onChange(rows.filter((_, j) => j !== i))} />
                      </td>
                    )}
                  </tr>,
                  extra ? <tr key={`${row.id || i}-sub`} className="uw-sub"><td colSpan={cols.length + (disabled ? 0 : 1)}>{extra}</td></tr> : null,
                ];
              })}
            </tbody>
            {foot && <tfoot><tr>{foot.map((f, i) => (f && typeof f === 'object' && 'span' in f
              ? <td key={i} colSpan={f.span} className={i === 0 ? '' : 'r'}>{f.text}</td>
              : <td key={i} className={i === 0 ? '' : 'r'}>{f}</td>))}{!disabled && <td />}</tr></tfoot>}
          </table>
        </div>
      ) : (empty && <div style={{ ...HINT, fontSize: FS.body, padding: '10px 0' }}>{empty}</div>)}
      {!disabled && (makeRow || extraAdd) && (
        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
          {makeRow && <button type="button" className="uw-add" onClick={() => onChange([...rows, makeRow()])}><Plus size={14} aria-hidden="true" />{addLabel}</button>}
          {extraAdd}
        </div>
      )}
    </div>
  );
}

/** A read-only table: `head` cells, `rows` of cells; a row may be { cells, total, quiet }. */
export function DataTable({ head, rows, align = [], minWidth, foot }) {
  const cls = (i) => ((align[i] || (i === 0 ? 'left' : 'right')) === 'right' ? 'uw-ro r' : 'uw-ro');
  return (
    <div className="uw-scroll">
      <table className="uw-table" style={minWidth ? { minWidth } : undefined}>
        {head && <thead><tr>{head.map((h, i) => <th key={i} className={(align[i] || (i === 0 ? 'left' : 'right')) === 'right' ? 'r' : ''}>{h}</th>)}</tr></thead>}
        <tbody>
          {rows.filter(Boolean).map((r, j) => {
            const cells = Array.isArray(r) ? r : r.cells;
            return (
              <tr key={j} className={`${r.total ? 'uw-total' : ''}${r.quiet ? ' uw-quiet' : ''}`}>
                {cells.map((c, i) => <td key={i} className={cls(i)} style={r.tones?.[i] ? { color: r.tones[i] } : undefined}>{c}</td>)}
              </tr>
            );
          })}
        </tbody>
        {foot && <tfoot><tr>{foot.map((f, i) => <td key={i} className={i === 0 ? '' : 'r'}>{f}</td>)}</tr></tfoot>}
      </table>
    </div>
  );
}

/** Autosizing notes box. */
export function Notes({ value, onChange, disabled, placeholder, ariaLabel, rows = 4 }) {
  const ref = useRef(null);
  useEffect(() => { const el = ref.current; if (el) { el.style.height = 'auto'; el.style.height = `${Math.max(el.scrollHeight, rows * 20)}px`; } }, [value, rows]);
  return (
    <textarea ref={ref} className="form-input" value={value || ''} disabled={disabled} placeholder={placeholder} aria-label={ariaLabel} rows={rows}
      style={{ resize: 'none', lineHeight: 1.55, fontSize: FS.body }} onChange={(e) => onChange?.(e.target.value)} />
  );
}
