import { useEffect, useMemo, useState } from 'react';
import { Modal } from '../../tasks/components';
import { formatDate } from '../../lib/datetime';
import Amount, { formatAmount } from './Amount';
import LinesPanel from './LinesPanel';
import { ColumnResizer } from './reportControls';
import { useColumnWidths } from './tableHooks';

// Untracked Recurring (12/01/2026, the production pass): what posts to the
// ledger most months and has no line on MRE or MRI. MRE followed about 30% of
// the vendor dollars that recur, and nothing on the screen said the rest were
// there. One quiet line under the toolbar says how many and how much; Review
// opens the list, largest first, each amount opening its ledger lines and Add
// opening the screen's OWN editor already filled in. Nothing is added by
// code. Shared by MreTab ('mre', vendors) and LeasingTab ('mri', customers);
// the figures are the API's (recurring_coverage.untracked).

const WORDS = {
  mre: { party: 'Vendor', parties: 'vendors', kind: 'vendor', title: 'Untracked Recurring Expenses', verb: 'posted to expense accounts', typical: 'Typical Month' },
  mri: { party: 'Payer', parties: 'payers', kind: 'customer', title: 'Untracked Recurring Income', verb: 'posted to income accounts', typical: 'Typical Month' },
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthText = (key) => (key ? `${MONTHS[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}` : '');
const lastDay = (key) => `${key}-${String(new Date(Number(key.slice(0, 4)), Number(key.slice(5, 7)), 0).getDate()).padStart(2, '0')}`;
const drill = { border: 'none', background: 'none', padding: 0, font: 'inherit', color: 'inherit', cursor: 'pointer', textDecoration: 'underline dotted', textUnderlineOffset: 3 };
const DEFAULT_WIDTHS = { party: 220, entity: 220, months: 90, amount: 120, typical: 120, accounts: 150, add: 70 };

/** "135 recurring vendors are not tracked here - 7,556,558.00 over the last 12 months." Empty when there is nothing to say. */
export function untrackedText(kind, data) {
  const n = Number(data?.untracked?.count) || 0;
  if (!data?.available || !n) return '';
  const w = WORDS[kind] || WORDS.mre;
  return `${n} recurring ${n === 1 ? w.parties.slice(0, -1) : w.parties} ${n === 1 ? 'is' : 'are'} not tracked here - ${formatAmount(data.untracked.amount)} over the last 12 months.`;
}

/** The ledger-lines queries behind one row's amount: its accounts, for that party on that entity, over the window. */
export function untrackedQueries(kind, row, data) {
  const from = `${data.from}-01`;
  const to = lastDay(data.to);
  return (row.accounts || []).map((a) => ({ account: a.accountNo, party_kind: (WORDS[kind] || WORDS.mre).kind, party: row.partyId, location: row.entityCode, from, to }));
}

export default function UntrackedRecurring({ kind = 'mre', load, reloadKey = '', canEdit = false, onAdd }) {
  const w = WORDS[kind] || WORDS.mre;
  const [data, setData] = useState(null);
  const [open, setOpen] = useState(false);
  const [lines, setLines] = useState(null);
  const cw = useColumnWidths(`untracked-${kind}`, DEFAULT_WIDTHS, { min: 60 });

  useEffect(() => {
    let live = true;
    // A convenience line: a ledger that does not answer shows nothing, never an error on the screen.
    Promise.resolve().then(load).then((d) => { if (live) setData(d || null); }).catch(() => { if (live) setData(null); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `load` is the screen's own call; the key says when to ask again
  }, [reloadKey]);

  const text = untrackedText(kind, data);
  const rows = useMemo(() => data?.rows || [], [data]);
  if (!text) return null;
  const more = (Number(data.untracked.count) || 0) - rows.length;
  const th = (key, label, right = false) => (
    <th aria-label={label} style={{ position: 'relative', width: cw.width(key), textAlign: right ? 'right' : 'left', fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)', padding: '8px 10px', borderBottom: '1px solid var(--border-color)', whiteSpace: 'nowrap' }}>
      {label}<ColumnResizer {...cw.resizer(key, label)} />
    </th>
  );
  const td = { padding: '8px 10px', borderBottom: '1px solid var(--border-color)', fontSize: 13, verticalAlign: 'top' };
  const sub = { display: 'block', fontSize: 11, color: 'var(--text-muted)' };
  const num = { ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' };
  const textButton = { border: 'none', background: 'none', padding: 0, font: 'inherit', fontWeight: 700, color: 'var(--wk-brand-ink, #2b45e1)', cursor: 'pointer' };

  return (
    <>
      <p data-testid="untracked-recurring" style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)', display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
        <span>{text}</span>
        <button type="button" onClick={() => setOpen(true)} style={textButton}>Review</button>
      </p>
      {open && !lines && (
        <Modal title={w.title} onClose={() => setOpen(false)} width="72vw">
          <p style={{ margin: '0 0 12px', fontSize: 13, color: 'var(--text-secondary)' }}>
            Each of these {w.verb} in {data.minMonths} or more of the 12 months from {monthText(data.from)} through {monthText(data.to)} and has no active line here.
            {' '}Tracked the same way: {data.tracked.count} ({formatAmount(data.tracked.amount)}).{more > 0 ? ` The largest ${rows.length} of ${data.untracked.count} are listed.` : ''}
          </p>
          <div className="nx-fill" style={{ overflow: 'auto' }}>
            <table style={{ borderCollapse: 'collapse', width: '100%', tableLayout: 'fixed' }}>
              <thead>
                <tr>
                  {th('party', w.party)}{th('entity', 'Entity')}{th('months', 'Months Posted')}{th('amount', 'Last 12 Months', true)}{th('typical', w.typical, true)}{th('accounts', 'Accounts')}
                  {canEdit && onAdd && th('add', 'Add')}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={`${r.entityCode}|${r.partyId}`} data-testid="untracked-row">
                    <td style={td}>{r.partyName}<span style={sub}>{r.partyId}</span></td>
                    <td style={td}>{r.entityName}<span style={sub}>{r.entityCode}</span></td>
                    <td style={td}>{r.months} of {r.of}<span style={sub}>last in {monthText(r.lastMonth)}</span></td>
                    <td style={num}>
                      <button type="button" style={drill} onClick={() => setLines(r)} aria-label={`Ledger lines for ${r.partyName} at ${r.entityName}`}><Amount value={r.amount} /></button>
                    </td>
                    {/* Worked out, not posted (the most common of the last three posted months): no lines behind it. */}
                    <td style={num}><Amount value={r.typical} /></td>
                    <td style={td} title={(r.accounts || []).map((a) => `${a.accountNo} ${a.title}`).join('\n')}>{(r.accounts || []).slice(0, 3).map((a) => a.accountNo).join(', ')}{(r.accounts || []).length > 3 ? ` +${r.accounts.length - 3}` : ''}</td>
                    {canEdit && onAdd && (
                      <td style={td}><button type="button" style={textButton} onClick={() => { setOpen(false); onAdd(r); }} aria-label={`Add ${r.partyName} at ${r.entityName}`}>Add</button></td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Modal>
      )}
      {lines && (
        <LinesPanel label={`${lines.partyName}, last 12 months`} title={`${lines.partyName} - ${lines.entityName}`} widthsKey={`untracked-${kind}-lines`}
          queries={untrackedQueries(kind, lines, data)} onClose={() => setLines(null)}
          caption={`Posted to ${(lines.accounts || []).map((a) => a.accountNo).join(', ')} for ${w.kind} ${lines.partyId} in ${lines.entityName}, ${formatDate(`${data.from}-01`)} - ${formatDate(lastDay(data.to))}`} />
      )}
    </>
  );
}
