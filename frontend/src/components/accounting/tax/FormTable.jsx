import { useRef, useState } from 'react';
import { Check, ChevronRight } from 'lucide-react';

// The form itself: each section of the return in its own order, a line's
// number, what it asks for, and the figures (Neil, 12/22/2026). A line opens to
// the accounts on it; an account's amount opens its ledger lines. Totals are
// worked out, so they open nothing.
//   columns  [{ key, label, value(line), tone?, edit? }] - `cpa` is drawn muted, red-brown where it differs
//   why      { [lineId]: { text, moves } } - the sentence under a line that differs
export const fig = (n) => { const r = Math.round(Number(n) || 0); return r === 0 ? '-' : r < 0 ? `(${Math.abs(r).toLocaleString('en-US')})` : r.toLocaleString('en-US'); };
const TOTAL_KEYS = new Set(['r23', 'p23', 's22', 'c28', 'e21', 'm9', 'm8', 'm10', 'l14', 'l22', 'l15', 'l27', 'l28']);

function Estimate({ value, label, onSave, onClose }) {
  const [text, setText] = useState(String(Math.round(value || 0)));
  const sent = useRef(false);   // Enter saves, and the box leaving the page must not save again
  const save = () => { if (sent.current) return; sent.current = true; const t = text.replace(/[$,\s]/g, ''); if (t === '') onSave(null); else if (Number.isFinite(Number(t))) onSave(Number(t)); else onClose(); };
  return <input className="txr-est" autoFocus inputMode="numeric" aria-label={label} value={text} onChange={(e) => setText(e.target.value)} onFocus={(e) => e.target.select()} onBlur={save}
    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } if (e.key === 'Escape') { e.stopPropagation(); sent.current = true; onClose(); } }} />;
}

export default function FormTable({ sections, columns, compare = false, why = {}, showAll = false, onAmount, onMove, onFollow, caption }) {
  const [open, setOpen] = useState(() => new Set());
  const [editing, setEditing] = useState('');
  const toggle = (id) => setOpen((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const span = 2 + columns.length + (compare ? 1 : 0);
  const shown = sections.map((s) => ({ ...s, lines: s.lines.filter((l) => showAll || !l.empty) })).filter((s) => s.lines.some((l) => !l.empty) || showAll);
  return (
    <table className="txr-form">
      <caption className="dk-sr-only">{caption}</caption>
      <colgroup><col className="c-num" /><col />{columns.map((c) => <col key={c.key} className={`c-fig${c.hide ? ' txr-hide' : ''}`} />)}{compare && <col className="c-mark" />}</colgroup>
      <thead><tr><th scope="col"><span className="dk-sr-only">Line</span></th><th scope="col"><span className="dk-sr-only">What it asks for</span></th>{columns.map((c) => <th key={c.key} scope="col" className={c.hide ? 'txr-hide' : undefined}>{c.label}</th>)}{compare && <th scope="col"><span className="dk-sr-only">Agrees</span></th>}</tr></thead>
      {shown.map((s) => (
        <tbody key={s.key}>
          <tr className="txr-sec"><th colSpan={span} scope="colgroup">{s.title}{s.name && s.name !== s.title && <span>{s.name}</span>}</th></tr>
          {s.lines.map((l) => {
            const total = !!l.calc && (s.key !== 'M1' || TOTAL_KEYS.has(l.id)); const isOpen = open.has(l.id); const canOpen = l.accounts?.length > 0; const off = l.same === false; const said = why[l.id];
            return [
              <tr key={l.id} className={`txr-line${total ? ' is-total' : ''}${TOTAL_KEYS.has(l.id) ? ' is-key' : ''}`}>
                <td className="txr-num">{l.num}</td>
                <td>
                  <div className="txr-ask">
                    <span>{canOpen ? <button type="button" className="txr-open" aria-expanded={isOpen} onClick={() => toggle(l.id)}>{l.label}<ChevronRight size={14} aria-hidden="true" /></button> : l.label}</span><i aria-hidden="true" />
                  </div>
                </td>
                {columns.map((c) => {
                  const v = c.value(l); const key = `${l.id}|${c.key}`; const can = c.edit && l.sign && !l.memo;
                  return (
                    <td key={c.key} className={`txr-fig${c.quiet ? ' is-cpa' : ''}${c.key === 'cpa' && off ? ' is-off' : ''}${c.hide ? ' txr-hide' : ''}`}>
                      {editing === key ? <Estimate value={v} label={`${l.label}, ${c.label}`} onClose={() => setEditing('')} onSave={(n) => { setEditing(''); if (n === null || n !== Math.round(v || 0)) c.edit(l, n); }} />
                        : v === null || v === undefined ? '' : can ? <button type="button" className="txr-edit" title={c.typed?.(l) ? 'Typed here. Click to change it, or empty it to go back to the estimate.' : 'Estimated from last year. Click to type your own.'} onClick={() => setEditing(key)}>{fig(v)}{c.typed?.(l) ? '*' : ''}</button> : fig(v)}
                    </td>
                  );
                })}
                {compare && <td className={`txr-st${off ? ' is-off' : ''}`}>{l.same && !l.empty && <Check size={15} strokeWidth={2.4} aria-label="Agrees" />}{off && <span className="dk-sr-only">Differs</span>}</td>}
              </tr>,
              off && (said || l.sign) && (
                <tr key={`${l.id}-why`} className="txr-why"><td /><td colSpan={span - 1}>
                  <p>{Math.abs(Math.round(l.diff)).toLocaleString('en-US')} {l.diff > 0 ? 'more' : 'less'} than the CPA&apos;s. {said?.text || ''}
                    {onFollow && said?.moves?.length > 0 && <> <button type="button" className="txr-link" onClick={() => onFollow(said.moves, l)}>Put {said.moves.length === 1 ? 'It' : 'Them'} Here Too</button></>}
                  </p></td></tr>
              ),
              ...(isOpen ? l.accounts.map((a, i) => (
                <tr key={`${l.id}-${a.code}-${i}`} className="txr-acct"><td />
                  <td>{a.code && <span className="txr-code">{a.code}</span>}{a.title.trim()}{a.meals ? ' (half)' : ''}{onMove && a.code && s.basis !== 'bs' && <button type="button" className="txr-move" onClick={() => onMove(a, l)}>Change Line</button>}</td>
                  <td className="txr-fig">{a.code && onAmount ? <button type="button" className="txr-amt" title="See the ledger lines" onClick={() => onAmount(a, s, l)}>{fig(a.value)}</button> : fig(a.value)}</td>
                  {span > 3 && <td colSpan={span - 3} />}
                </tr>
              )) : []),
            ];
          })}
        </tbody>
      ))}
    </table>
  );
}
