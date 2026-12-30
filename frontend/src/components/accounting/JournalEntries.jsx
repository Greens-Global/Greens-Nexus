import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../../api';
import { formatDate, formatDateTime } from '../../lib/datetime';
import { useIsMobile } from '../../lib/useIsMobile';
import { SkeletonBlocks } from '../AsyncState';
import EntryDetail from './EntryDetail';
import { BarSearch, ControlBar } from './reportControls';
import NewEntryButton from './entryEditor/NewEntryButton';
import { EntryEditorSheet } from './entryEditor/EntryEditor';
import { money } from './entryEditor/entryModel';
import './journalEntries.css';

// Accounting > Tools > Journal Entries (Neil, 12/30/2026: "create a place to
// make a new general journal entry just like Intacct with the default book of
// GJCA selected"). One place for the people who may post: what they have not
// posted yet, the entries they make again and again, and what went to Intacct
// from here. Every entry is written in the ONE editor (entryEditor/).

const has = (words, r, keys) => words.every((w) => keys.some((k) => String(r[k] ?? '').toLowerCase().includes(w)));
const REPEAT = { month: 'Every month', quarter: 'Every quarter', year: 'Every year' };

export default function JournalEntries() {
  const phone = useIsMobile('(max-width: 640px)');
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [q, setQ] = useState('');
  const [fresh, setFresh] = useState(null);                // what the editor starts from
  const [entry, setEntry] = useState(null);                // a posted entry being read
  const read = useCallback(() => api.journalEntryHome().then((d) => { setData(d); setError(''); }).catch((e) => setError(e?.message || 'Could not read the journal entries.')), []);
  useEffect(() => { read(); }, [read]);

  const words = useMemo(() => q.trim().toLowerCase().split(/\s+/).filter(Boolean), [q]);
  const drafts = (data?.drafts || []).filter((r) => has(words, r, ['description', 'journal']));
  const templates = (data?.templates || []).filter((r) => has(words, r, ['name', 'journal']));
  const posted = (data?.posted || []).filter((r) => has(words, r, ['description', 'journal', 'number', 'byName']));
  const waiting = data ? [data.drafts.length ? `${data.drafts.length} ${data.drafts.length === 1 ? 'draft' : 'drafts'} not posted yet` : 'Nothing waiting to be posted', data.templates.length && `${data.templates.length} saved ${data.templates.length === 1 ? 'template' : 'templates'}`].filter(Boolean).join(', ') : '';

  return (
    <div className="je">
      <ControlBar keepWords>
        <span className="je-said">{waiting && `${waiting}.`}</span>
        <BarSearch value={q} onChange={setQ} label="Search the entries" placeholder="Search description, number, person..." width={260} />
        <div className="acct-bar-end">
          <NewEntryButton backTo="Journal Entries" onPosted={read} onLeft={read} templates={data?.templates || []} />
        </div>
      </ControlBar>
      {error && <p className="is-bad" role="alert">{error}</p>}
      {!data && !error && <SkeletonBlocks count={5} />}
      {data && phone && <p className="je-dim">A journal entry is written on a computer. You can read the posted ones here.</p>}

      {data && drafts.length > 0 && (
        <section aria-label="Not Posted Yet">
          <h2>Not Posted Yet</h2>
          <table className="je-rows">
            <thead><tr><th scope="col">Description</th><th scope="col">Journal</th><th scope="col">Posting Date</th><th scope="col" className="is-num">Amount</th><th scope="col">Last Saved</th><th scope="col" aria-label="Actions" /></tr></thead>
            <tbody>{drafts.map((d) => (
              <tr key={d.id}>
                <td><b>{d.description || 'No description yet'}</b>{d.state === 'check' && <span className="is-bad"> Check it in Intacct</span>}{d.owed ? <span className="is-warn"> Out by {money(d.owed)}</span> : null}{d.fromTemplate && <span className="je-dim"> From a template</span>}</td>
                <td>{d.journal}</td><td>{formatDate(d.date)}</td><td className="is-num">{money(d.cents)}</td><td className="je-dim">{formatDateTime(d.savedAt)}</td>
                <td className="je-do">{!phone && <button type="button" className="ee-quiet is-set" onClick={() => setFresh({ draftId: d.id })}>Finish It</button>}</td>
              </tr>
            ))}</tbody>
          </table>
        </section>
      )}

      {data && templates.length > 0 && (
        <section aria-label="Templates">
          <h2>Templates</h2>
          <table className="je-rows">
            <thead><tr><th scope="col">Name</th><th scope="col">Journal</th><th scope="col">Repeats</th><th scope="col" className="is-num">Lines</th><th scope="col">Last Used</th><th scope="col" aria-label="Actions" /></tr></thead>
            <tbody>{templates.map((t) => (
              <tr key={t.id}>
                <td><b>{t.name}</b></td><td>{t.journal}</td>
                <td>{t.repeats ? <>{REPEAT[t.repeats]}, <span className="je-dim">next draft {formatDate(t.next)}</span></> : <span className="je-dim">When you use it</span>}</td>
                <td className="is-num">{t.lines}</td><td className="je-dim">{t.lastUsed ? formatDate(t.lastUsed) : 'Not used yet'}</td>
                <td className="je-do">{!phone && <button type="button" className="ee-quiet is-set" onClick={() => setFresh({ templateId: t.id })}>Use It</button>}</td>
              </tr>
            ))}</tbody>
          </table>
        </section>
      )}

      {data && (
        <section aria-label="Posted From Nexus">
          <h2>Posted From Nexus</h2>
          {!posted.length ? <p className="je-dim">{words.length ? 'No entry matches the search.' : 'Nothing has been posted from here yet.'}</p> : (
            <table className="je-rows">
              <thead><tr><th scope="col">Description</th><th scope="col">Journal</th><th scope="col">Posting Date</th><th scope="col" className="is-num">Amount</th><th scope="col">Posted By</th><th scope="col" aria-label="Actions" /></tr></thead>
              <tbody>{posted.map((p) => (
                <tr key={p.id}>
                  <td><button type="button" className="je-open" onClick={() => setEntry(p)}>{p.description}</button> <span className="je-dim">{p.number}</span>{p.reverseOn && <span className="je-dim">, reverses {formatDate(p.reverseOn)}</span>}{p.reversedBy && <span className="je-dim">, reversed by {p.reversedBy}</span>}</td>
                  <td>{p.journal}</td><td>{formatDate(p.date)}</td><td className="is-num">{money(p.cents)}</td><td className="je-dim" title={formatDateTime(p.at)}>{p.byName}, {formatDate(p.at)}</td>
                  <td className="je-do">{!phone && <><button type="button" className="ee-quiet is-set" onClick={() => setFresh({ copyOf: p.entryId })}>Copy</button>{!p.reversedBy && !p.reverseOn && <button type="button" className="ee-quiet is-set" onClick={() => setFresh({ reverseOf: p.entryId })}>Reverse</button>}</>}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
        </section>
      )}
      {fresh && <EntryEditorSheet fresh={fresh} backTo="Journal Entries" onClose={() => { setFresh(null); read(); }} onPosted={read} />}
      {entry && <EntryDetail entryId={entry.entryId} entryNo={entry.entryNo} onClose={() => setEntry(null)} panel />}
    </div>
  );
}
