import { useEffect, useState } from 'react';
import { CircleCheck, CircleHelp, Lock } from 'lucide-react';
import { api } from '../../api';
import { formatDate } from '../../lib/datetime';
import './accountingEntry.css';

// Is this entry reconciled? Is its period closed? (Neil, 12/24/2026: "if it's
// clear on the entry that it is already reconciled or if it's from a period
// that's closed. If you haven't made it very clear let's make sure that it
// is".) One line of words under the entry's title, the same on every screen
// that opens an entry, and a word on each reconciled line itself. Intacct is
// asked, and what it did not say is said to be not known - never "open".

const UUID = /^[0-9a-f-]{36}$/i;

/** {st, state: '' | loading | failed}: what Intacct says about an entry being read. */
export function useEntryStatus({ entryId, entryNo = '', chargeLine = '', tick = 0, off = false }) {
  const key = off || !UUID.test(entryId || '') ? '' : [entryId, chargeLine, tick].join('|');
  const [got, setGot] = useState({ key: '', st: null });
  useEffect(() => {
    if (!key || !api.entryStatus) return undefined;
    let alive = true;
    Promise.resolve(api.entryStatus({ entryId, entryNo, chargeLine })).then((st) => { if (alive) setGot({ key, st: st?.period ? st : null }); })
      .catch(() => { if (alive) setGot({ key, st: null }); });
    return () => { alive = false; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!key) return { st: null, state: '' };
  return got.key === key ? { st: got.st, state: got.st ? '' : 'failed' } : { st: null, state: 'loading' };
}

/** The words on a reconciled (or the bank's own) line. */
export const markWords = (m) => (m.kind === 'reconciled' ? `Reconciled${m.on ? ` ${formatDate(m.on)}` : ''}` : m.text);
export function LineMark({ mark }) {
  if (!mark) return null;
  return <span className={`acct-line-mark is-${mark.kind}`} title={`${mark.text}. This line stays as it is.`}><Lock size={11} aria-hidden="true" /> {markWords(mark)}</span>;
}

const several = (n) => (n === 1 ? '1 line is' : `${n} lines are`);

/** `numbers`: {line record: its number on screen}. */
export default function EntryStatus({ st, state = '', numbers = {}, changing = false }) {
  if (state === 'loading') return <p className="acct-entry-status is-quiet" role="status">Asking Intacct if it is reconciled or closed.</p>;
  if (state === 'failed') return <p className="acct-entry-status is-quiet" role="status"><CircleHelp size={15} aria-hidden="true" /> Intacct did not say if this entry is reconciled or closed.</p>;
  if (!st) return null;
  const { period, charge } = st;
  const cleared = Object.entries(st.lines || {}).filter(([, m]) => m.kind === 'reconciled');
  const days = [...new Set(cleared.map(([, m]) => m.on).filter(Boolean))];
  const on = days.length === 1 ? ` on ${formatDate(days[0])}` : '';
  const no = cleared.map(([rec]) => numbers[rec]).filter(Boolean).sort((a, b) => a - b);
  const who = no.length === cleared.length && no.length && no.length < 4 ? `Line${no.length > 1 ? 's' : ''} ${no.join(' and ')} ${no.length > 1 ? 'were' : 'was'} reconciled in Intacct${on}` : `${several(cleared.length)} reconciled in Intacct${on}`;
  const stays = changing ? ' and stays as it is' : '';
  return (
    <p className="acct-entry-status" role="status" data-testid="entry-status">
      {period.state === 'closed' ? <span className="is-closed"><Lock size={15} aria-hidden="true" /><span><b>Closed Period.</b> {period.text} Nothing on this entry can change until the period is opened in Intacct.</span></span>
        : period.state === 'open' ? <span className="is-open"><CircleCheck size={15} aria-hidden="true" /><b>Open Period</b></span>
          : <span><CircleHelp size={15} aria-hidden="true" /><span><b>Period Not Known.</b> {period.text}</span></span>}
      {!st.known ? <span><CircleHelp size={15} aria-hidden="true" /><span><b>Reconciled Not Known.</b> Intacct did not answer.</span></span>
        : charge ? <span className={charge.reconciled ? 'is-cleared' : undefined}>{charge.reconciled ? <><Lock size={15} aria-hidden="true" /><span><b>Reconciled.</b> The card statement was reconciled{charge.on ? ` on ${formatDate(charge.on)}` : ''}, so its total stays.</span></> : <b>Not Reconciled</b>}</span>
          : cleared.length ? <span className="is-cleared"><Lock size={15} aria-hidden="true" /><span><b>Reconciled.</b> {who}{stays}.</span></span>
            : <span><b>Not Reconciled</b></span>}
    </p>
  );
}
