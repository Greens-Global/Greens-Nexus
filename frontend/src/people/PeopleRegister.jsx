// The People register (Neil, 12/27/2026): one row a person across the whole
// page - who they are, where they sit, who they report to, since when, and
// in WORDS what is going on with them - in place of the 330px strip that
// showed twelve names a page. Hairlines between rows, no card, no pill, no
// dot (the 11/17 rule); a heading sorts its column; a row opens the person's
// own page. The rules are people/registerModel.js - this file only draws.
import { ArrowDown, ArrowUp } from 'lucide-react';
import { formatDate } from '../lib/datetime';
import TierMark from '../components/TierMark';
import { fullName } from './lib';
import { COLUMNS, subLine } from './registerModel';
import './peopleRegister.css';

/**
 * rows      the people, already filtered and sorted (registerModel.sortPeople)
 * lookups   registerModel.registerLookups(...)
 * sort      { key, dir } and onSort(next)
 * extra     an optional column before Status: { label, get(e) } (a More Details field)
 * avatar    (e) => node
 * onOpen    (e) => open the person; onState(e, state) when a state's words are pressed
 */
export default function PeopleRegister({ rows, lookups, sort, onSort, extra = null, avatar, onOpen, onState, empty = 'Nobody matches.' }) {
  const cols = extra ? [...COLUMNS.slice(0, -1), { key: 'extra', label: extra.label }, COLUMNS[COLUMNS.length - 1]] : COLUMNS;
  // Every cell carries its column's class (c-<key>): the widths are the
  // column's own, so rows line up, and a narrow page drops columns by name.
  const dash = <span className="ppl-reg-none">-</span>;
  const press = (key) => onSort?.({ key, dir: sort?.key === key ? -sort.dir : 1 });
  const keyOpen = (ev, e) => { if (ev.target === ev.currentTarget && (ev.key === 'Enter' || ev.key === ' ')) { ev.preventDefault(); onOpen(e); } };
  return (
    <div className="ppl-reg-wrap nx-sheet is-list">
    <div className="ppl-reg" role="table" aria-label="People" aria-rowcount={rows.length + 1}>
      <div className="ppl-reg-head" role="row">
        {cols.map(c => {
          const on = sort?.key === c.key;
          return (
            <span key={c.key} className={`c-${c.key}`} role="columnheader" aria-sort={on ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}>
              <button type="button" className={on ? 'ppl-reg-th is-on' : 'ppl-reg-th'} onClick={() => press(c.key)} title={`Sort by ${c.label}`}>
                {c.label}
                {on && sort.dir === -1 ? <ArrowDown size={12} aria-hidden="true" /> : <ArrowUp size={12} className={on ? undefined : 'ppl-reg-ghost'} aria-hidden="true" />}
              </button>
            </span>
          );
        })}
      </div>
      {!rows.length && <div className="ppl-reg-empty">{empty}</div>}
      {rows.map(e => {
        const states = lookups.stateOf(e);
        return (
          <div key={e.id} role="row" tabIndex={0} className="ppl-reg-row" data-person={e.id} onClick={() => onOpen(e)} onKeyDown={ev => keyOpen(ev, e)}>
            <span role="cell" className="c-name ppl-reg-who">
              {avatar(e)}
              <span className="ppl-reg-names">
                <span className="ppl-reg-name">{fullName(e)}<TierMark tier={e.tier} /></span>
                <span className="ppl-reg-sub">{subLine(e)}</span>
              </span>
            </span>
            <span role="cell" className="c-department" title={e.department || undefined}>{e.department || dash}</span>
            <span role="cell" className="c-company" title={lookups.companyOf(e) || undefined}>{lookups.companyOf(e) || dash}</span>
            <span role="cell" className="c-manager" title={lookups.managerOf(e) || undefined}>{lookups.managerOf(e) || dash}</span>
            <span role="cell" className="c-location" title={e.location || undefined}>{e.location || dash}</span>
            <span role="cell" className="c-started ppl-reg-num">{e.startDate ? formatDate(e.startDate) : dash}</span>
            {extra && <span role="cell" className="c-extra" title={extra.get(e) || undefined}>{extra.get(e) || dash}</span>}
            <span role="cell" className="c-state ppl-reg-state">
              {states.slice(0, 2).map(s => (s.open && onState ? (
                <button key={s.key} type="button" className={s.tone ? `ppl-reg-say tone-${s.tone}` : 'ppl-reg-say'}
                  onClick={ev => { ev.stopPropagation(); onState(e, s); }}>{s.words}</button>
              ) : <span key={s.key} className={s.tone ? `tone-${s.tone}` : undefined}>{s.words}</span>))}
              {states.length > 2 && <span title={states.slice(2).map(s => s.words).join('\n')}>and {states.length - 2} more</span>}
            </span>
          </div>
        );
      })}
    </div>
    </div>
  );
}
