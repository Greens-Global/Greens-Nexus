import { useMemo, useState } from 'react';
import { api } from '../../api';
import { formatDate } from '../../lib/datetime';
import { PersonSelect as TaskPersonSelect } from '../../tasks/components';
import { lineBody } from './AmaReclass';
import { control } from './reportControls';

// Ask My Accountant: Who Should Answer (Neil, 12/21/2026, Charmi agreed: "one
// more column that says who should answer. And then it gets literally
// assigned to the individual"). A person per line from the curated Nexus
// People list; the server takes only someone with AMA access to the line's
// entity, keeps who set it and when, and rings that person ONE bell per
// assigner. Kept in Nexus only - never sent to Intacct, never in a push.

/** The keys a saved answer brings to a row (ama_review.ANSWER_KEYS). */
export const ANSWER_KEYS = ['answerBy', 'answerByName', 'answerSetBy', 'answerSetByName', 'answerSetAt'];

const nameOf = (name, email) => name || email || '';

/** The Who Should Answer filter: anyone (the default, named for the column), Me, Nobody Yet, then each person a line on screen names. */
export function answerOptions(rows, me = '') {
  const seen = new Map();
  (rows || []).forEach((r) => { if (r.answerBy && r.answerBy !== me && !seen.has(r.answerBy)) seen.set(r.answerBy, nameOf(r.answerByName, r.answerBy)); });
  const people = [...seen].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label, 'en-US'));
  return [
    { value: 'all', label: 'Who Should Answer' },
    { value: 'me', label: 'Me' },
    { value: 'nobody', label: 'Nobody Yet' },
    ...people,
  ];
}

/** Whether a row is let through by the Who Should Answer pick. */
export function answerMatches(r, pick = 'all', me = '') {
  if (!pick || pick === 'all') return true;
  const who = (r.answerBy || '').toLowerCase();
  if (pick === 'me') return !!me && who === me;
  if (pick === 'nobody') return !who;
  return who === String(pick).toLowerCase();
}

/** The quiet line under the picker: who named the person and when. */
export function answerSetText(r) {
  if (!r.answerBy || !r.answerSetAt) return '';
  const by = nameOf(r.answerSetByName, r.answerSetBy);
  return `Set by ${by || 'someone'} ${formatDate(r.answerSetAt)}`;
}

/** The cell: the picker (Nobody Yet clears it), then who set it and when. */
export function AnswerByCell({ row, people, onSaved }) {
  const [state, setState] = useState('');
  const list = useMemo(() => {
    const out = (people || []).map((p) => ({ email: p.email, name: p.name || p.email }));
    return row.answerBy && !out.some((p) => p.email === row.answerBy) ? [{ email: row.answerBy, name: nameOf(row.answerByName, row.answerBy) }, ...out] : out;
  }, [people, row.answerBy, row.answerByName]);
  const pick = (email) => {
    const next = (email || '').toLowerCase();
    if (next === (row.answerBy || '')) return;
    setState('saving');
    api.saveAskAnswerBy({ ...lineBody(row), person: next })
      .then((rv) => { setState(''); onSaved?.(row, rv); })
      .catch((e) => setState(`error:${e?.message || 'Could not save who should answer.'}`));
  };
  const err = state.startsWith('error:') ? state.slice(6) : '';
  const set = answerSetText(row);
  return (
    <span role="presentation" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}
      style={{ display: 'grid', gap: 2, minWidth: 180, ...(state === 'saving' ? { opacity: 0.6 } : {}) }}>
      <TaskPersonSelect people={list} value={row.answerBy || null} onChange={pick} placeholder="Nobody Yet" noneLabel="Nobody Yet"
        ariaLabel={`Who should answer ${row.entryNo || row.accountNo || 'line'}`}
        style={{ ...control, height: 26, fontSize: 13, fontWeight: 400, ...(err ? { borderColor: 'var(--bad-fg, #dc2626)' } : {}) }} />
      {err ? <span role="alert" style={{ fontSize: 11, color: 'var(--bad-fg, #dc2626)', whiteSpace: 'normal' }}>{err}</span>
        : set ? <span style={{ fontSize: 11, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{set}</span> : null}
    </span>
  );
}
