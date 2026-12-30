import { useEffect, useMemo, useState } from 'react';
import { api } from '../../../api';
import { formatDate } from '../../../lib/datetime';
import { live, money, signed } from './entryModel';

const said = (c) => (c === 0 ? '0.00' : `${money(c)} ${c > 0 ? 'Dr' : 'Cr'}`);

/** What the entry does to each account it touches, before anything is posted
 *  (12/30/2026): the ledger's balance on the posting date, this entry, and
 *  what is left. Intacct shows it only once the entry is in. */
export default function EntryBalances({ draft, words, pairs = [] }) {
  const rows = useMemo(() => {
    const by = new Map();
    for (const l of [...live(draft), ...pairs]) {             // Intacct's own due-to / due-from lines move balances too
      if (!l.account || !l.location || !l.cents) continue;
      const key = `${l.account}|${l.location}`;
      by.set(key, { key, title: l.title || '', account: l.account, location: l.location, change: (by.get(key)?.change || 0) + signed(l) });
    }
    return [...by.values()];
  }, [draft, pairs]);
  const { date } = draft.header;
  const ask = rows.map((r) => r.key).sort().join(',');
  const [got, setGot] = useState({ key: '', balances: {} });
  const key = `${date}~${ask}`;
  useEffect(() => {
    if (!ask || !date) return undefined;
    let alive = true;
    const timer = setTimeout(() => api.entryBalances({ date, pairs: ask }).then((d) => { if (alive) setGot({ key: `${date}~${ask}`, balances: d.balances || {}, bank: new Set(d.bank || []), off: !!d.tooMany }); }).catch(() => { if (alive) setGot({ key: `${date}~${ask}`, balances: {}, off: true }); }), 400);
    return () => { alive = false; clearTimeout(timer); };
  }, [ask, date]);
  if (!rows.length) return null;
  return (
    <section className="ee-bal" aria-label="What this does to each account">
      <h4>What This Does To Each Account <span className="ee-dim">Accrual book</span></h4>
      <table>
        <thead><tr><th scope="col">Account</th><th scope="col">Location</th><th scope="col">Balance on {formatDate(date)}</th><th scope="col">This Entry</th><th scope="col">After</th></tr></thead>
        <tbody>{rows.map((r) => {
          const now = got.key === key ? got.balances[r.key] : undefined;
          const bank = got.key === key && got.bank?.has(r.account);     // one balance for the account, never one per location
          return (
            <tr key={r.key}>
              <td>{r.title ? `${r.account} ${r.title}` : words('account', r.account)}</td><td>{words('location', r.location)}</td>
              <td>{now == null ? (bank ? 'A bank balance is not split' : got.key === key ? 'Not known' : '...') : said(now)}</td><td>{said(r.change)}</td><td><b>{now == null ? '' : said(now + r.change)}</b></td>
            </tr>
          );
        })}</tbody>
      </table>
    </section>
  );
}
