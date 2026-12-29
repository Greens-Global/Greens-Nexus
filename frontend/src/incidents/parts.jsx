// Corrective Action: the small pieces the list, the case and the New Incident
// sheet share (12/09/2026 rework). Looks only - the "Incidents" block in
// style.css (.nx-inc-*); nothing here decides anything.
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, AlertTriangle, Search } from 'lucide-react';
import { Avatar } from '../tasks/components';

/** A captioned field. `group` makes it a captioned group instead of a <label>:
 * a <label> around buttons (Yes / No, a date box) names every button after the
 * whole caption, so a screen reader hears the question instead of "Yes".
 * `error` marks the field itself and says what to fix (12/09/2026: "highlight
 * what is missing"); `name` is what the sheet jumps to. */
export function Field({ label, hint, error, name, children, style, group = false }) {
  const Tag = group ? 'div' : 'label';
  return (
    <Tag className={`nx-inc-field${error ? ' is-bad' : ''}`} style={style} data-field={name || undefined}
      {...(group ? { role: 'group', 'aria-label': label } : {})}>
      <span className="nx-inc-label">{label}</span>
      {children}
      {error ? <span className="nx-inc-err" role="alert"><AlertCircle size={13} aria-hidden="true" />{error}</span>
        : hint ? <span className="nx-inc-hint">{hint}</span> : null}
    </Tag>
  );
}

/** Yes / No (or any short either-or) as one joined control. */
export function Seg({ value, onChange, name, options = [['yes', 'Yes'], ['no', 'No']], disabled = false }) {
  return (
    <div role="radiogroup" aria-label={name} className="nx-inc-seg">
      {options.map(([v, text]) => (
        <button key={v} type="button" role="radio" aria-checked={value === v} disabled={disabled} onClick={() => onChange(v)}>{text}</button>
      ))}
    </div>
  );
}

export function Warn({ children }) {
  return (
    <div className="nx-inc-warn">
      <AlertTriangle size={15} aria-hidden="true" />
      <span>{children}</span>
    </div>
  );
}

/** Short facts side by side: a quiet label over its value. Empty ones are left out. */
export function Facts({ rows }) {
  const shown = rows.filter(([, v]) => v != null && v !== '' && v !== false);
  if (!shown.length) return null;
  return (
    <dl className="nx-inc-facts">
      {shown.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
    </dl>
  );
}

/** The stages a case passes through: green behind it, the live accent on the one in hand. */
export function Ladder({ stages }) {
  if (!stages.length) return null;
  const now = stages.find((s) => s.state === 'now' || s.state === 'stop');
  return (
    <div className="nx-inc-ladder" role="img" aria-label={`Stage: ${now ? now.name : 'Closed'}. ${stages.filter((s) => s.state === 'done').length} of ${stages.length} done.`}>
      {stages.map((s) => (
        <div key={s.name} className={`nx-inc-ladder-seg is-${s.state}`} aria-hidden="true"><i /><span>{s.name}</span></div>
      ))}
    </div>
  );
}

const line = (p) => [p.jobTitle, p.site].filter(Boolean).join(' - ');

/** Who the report is about: a search box whose matches open under it. It
 * lists only the people the caller may report on and never the caller - and
 * says so, because a missing name read as a bug (12/09/2026: "it isn't
 * pulling everybody"). */
export function PersonPicker({ people, value, onChange }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [changing, setChanging] = useState(!value);
  const [at, setAt] = useState(0);
  const box = useRef(null);
  const picked = people.find((p) => p.id === value);
  const list = useMemo(() => {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return people.filter((p) => words.every((w) => `${p.name} ${p.jobTitle} ${p.site} ${p.email}`.toLowerCase().includes(w)));
  }, [people, q]);
  useEffect(() => {
    if (!open) return undefined;
    const away = (e) => { if (box.current && !box.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);
  const pick = (p) => { onChange(p.id); setOpen(false); setChanging(false); setQ(''); };

  if (picked && !changing) {
    return (
      <div>
        <div className="nx-inc-picked">
          <Avatar email={picked.email} name={picked.name} size={36} card={false} />
          <span style={{ minWidth: 0 }}>
            <span className="nx-inc-l1 is-strong">{picked.name}</span>
            <span className="nx-inc-l2">{[picked.jobTitle, picked.site, picked.state && `Works in ${picked.state}`].filter(Boolean).join(' - ')}</span>
          </span>
          <button type="button" className="link-btn" style={{ marginTop: 0, marginLeft: 4 }} onClick={() => { setChanging(true); setOpen(true); }}>Change</button>
        </div>
        {picked.blocked && <span className="nx-inc-err" role="alert"><AlertCircle size={13} aria-hidden="true" />{picked.blocked}</span>}
      </div>
    );
  }
  return (
    <div className="nx-inc-picker" ref={box}>
      <div className="nx-inc-picker-in">
        <Search size={14} aria-hidden="true" />
        <input className="form-input" placeholder="Search by name, job title or site" value={q} aria-label="Employee"
          role="combobox" aria-expanded={open} aria-controls="nx-inc-people" aria-autocomplete="list"
          onChange={(e) => { setQ(e.target.value); setAt(0); setOpen(true); }} onFocus={() => setOpen(true)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setAt((i) => Math.min(i + 1, list.length - 1)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setAt((i) => Math.max(i - 1, 0)); }
            else if (e.key === 'Enter' && open && list[at]) { e.preventDefault(); pick(list[at]); }
            else if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false); }
          }} />
      </div>
      {open && (
        <div className="nx-inc-picker-pop">
          <div id="nx-inc-people" role="listbox" aria-label="People">
            {list.map((p, i) => (
              <button key={p.id} type="button" role="option" aria-selected={p.id === value} className={`nx-inc-picker-opt${i === at ? ' is-active' : ''}`}
                onMouseEnter={() => setAt(i)} onClick={() => pick(p)}>
                <Avatar email={p.email} name={p.name} size={28} card={false} />
                <span style={{ minWidth: 0, flex: 1 }}>
                  <span className="nx-inc-l1 is-strong">{p.name}</span>
                  {line(p) && <span className="nx-inc-l2">{line(p)}</span>}
                </span>
                {p.contractor && <span className="nx-inc-l2" style={{ flexShrink: 0 }}>Contractor</span>}
              </button>
            ))}
          </div>
          <div className="nx-inc-picker-note">
            {list.length ? 'Only the people you may report on are listed. You are never on your own list.'
              : 'Nobody matches. Only the people you may report on are listed - your reporting line, or everyone in your companies if you are HR - and never yourself.'}
          </div>
        </div>
      )}
    </div>
  );
}
